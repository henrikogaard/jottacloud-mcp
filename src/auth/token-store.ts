import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type StoredTokens = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  username?: string;
};

export type LockOptions = {
  waitTimeoutMs?: number;
  staleLockMs?: number;
};

export class TokenStore {
  constructor(
    private readonly path: string,
    private readonly lockOptions: LockOptions = {},
  ) {}

  async read(): Promise<StoredTokens | undefined> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as StoredTokens;
      if (!parsed.access_token || !parsed.refresh_token || !parsed.expires_at) {
        return undefined;
      }
      return parsed;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw err;
    }
  }

  async write(tokens: StoredTokens): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const payload = `${JSON.stringify(tokens, null, 2)}\n`;
    await writeFile(tmp, payload, { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withFileLock(`${this.path}.lock`, fn, this.lockOptions);
  }
}

// Publish a nonempty directory atomically. A reaper can only unlink the
// observed owner's unique marker, never the marker of a replacement owner.
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const owner = `${process.pid}-${randomBytes(12).toString("hex")}`;
  const staging = `${lockPath}.${owner}`;
  const deadline = Date.now() + (opts.waitTimeoutMs ?? 6_000);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  let held = false;
  try {
    await writeFile(join(staging, owner), "", { mode: 0o600 });
    for (;;) {
      try {
        await rename(staging, lockPath);
        held = true;
        return await fn();
      } catch (err) {
        if (held || !["ENOTEMPTY", "EEXIST", "EPERM", "ENOTDIR", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
          throw err;
        }
      }

      if (Date.now() >= deadline) throw new Error("Another Jottacloud operation still holds the lock. Please retry.");
      await reclaimStoppedOwner(lockPath, opts.staleLockMs ?? 60_000);
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)));
    }
  } finally {
    const directory = held ? lockPath : staging;
    await unlink(join(directory, owner)).catch(() => undefined);
    await rmdir(directory).catch(() => undefined);
  }
}

async function reclaimStoppedOwner(lockPath: string, staleLockMs: number) {
  try {
    const info = await stat(lockPath);
    if (info.isDirectory()) {
      const markers = await readdir(lockPath);
      if (markers.length === 0) {
        await rmdir(lockPath);
      } else if (markers.length === 1 && /^\d+-[a-f0-9]{24}$/.test(markers[0]!)) {
        const marker = markers[0]!;
        if (!pidAlive(Number.parseInt(marker, 10))) {
          await unlink(join(lockPath, marker));
          await rmdir(lockPath);
        }
      }
      return;
    }
    // Compatibility with a PID file from an older server. Age is only a
    // fallback for an interrupted initialization without a recorded PID.
    const pid = Number.parseInt(await readFile(lockPath, "utf8"), 10);
    if (Number.isInteger(pid) ? !pidAlive(pid) : Date.now() - info.mtimeMs > staleLockMs) {
      await unlink(lockPath);
    }
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EISDIR", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
