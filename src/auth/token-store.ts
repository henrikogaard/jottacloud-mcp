import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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
    const lockPath = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const handle = await acquireLock(lockPath, this.lockOptions);
    const lockStat = await handle.stat();
    try {
      await handle.writeFile(String(process.pid), { encoding: "utf8" });
      return await fn();
    } finally {
      await handle.close().catch(() => undefined);
      // Verify inode before unlinking so a stale-reclaimed lock held by another process is never clobbered.
      const current = await stat(lockPath).catch(() => undefined);
      if (current && current.ino === lockStat.ino && current.dev === lockStat.dev) {
        await unlink(lockPath).catch(() => undefined);
      }
    }
  }
}

async function acquireLock(lockPath: string, opts: LockOptions) {
  const waitTimeoutMs = opts.waitTimeoutMs ?? 6_000;
  const staleLockMs = opts.staleLockMs ?? 60_000;
  const deadline = Date.now() + waitTimeoutMs;
  let attempt = 0;

  while (true) {
    try {
      return await open(lockPath, "wx", 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      const info = await stat(lockPath).catch(() => undefined);
      const existing = await readFile(lockPath, "utf8").catch(() => "");
      const pid = Number.parseInt(existing.trim(), 10);
      const isStaleAge = info !== undefined && Date.now() - info.mtimeMs > staleLockMs;
      const isDeadPid = existing.trim().length > 0 && (!Number.isFinite(pid) || !pidAlive(pid));

      if (info && (isDeadPid || isStaleAge)) {
        // Atomically move the stale lock aside before unlinking so concurrent waiters cannot unlink a fresh live lock.
        const staleTmp = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
        try {
          await rename(lockPath, staleTmp);
          await unlink(staleTmp).catch(() => undefined);
        } catch {
          // Another process already moved or unlinked it; retry loop.
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Token store is locked (${lockPath}). Another jottacloud-mcp process is refreshing tokens and did not finish within ${waitTimeoutMs}ms.`,
        );
      }

      attempt += 1;
      const delay = Math.min(250, 25 * attempt) + Math.floor(Math.random() * 25);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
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
