import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { setTimeout as delayMs } from "node:timers/promises";
import { dirname } from "node:path";
import type { AppConfig } from "../config.js";
import { decodeLoginToken } from "../auth/login-token.js";
import { TokenStore, type StoredTokens } from "../auth/token-store.js";
import { assertAllowedPath, encodeJfsPath, mapAgentPath, normalizeAgentPath, TRASH_ROOT, type JfsMapping } from "./paths.js";
import {
  parseJfsXml,
  parseListstreamXml,
  parseMountPoints,
  parseVersions,
  parseUserDevices,
  withShareUrls,
  type JfsDevice,
  type JfsEntry,
  type JfsNode,
} from "./xml.js";

const JFS_BASE = "https://jfs.jottacloud.com/jfs/";
const API_BASE = "https://api.jottacloud.com/";
const DEFAULT_TOKEN_URL =
  "https://id.jottacloud.com/auth/realms/jottacloud/protocol/openid-connect/token";
const CLIENT_ID = "jottacli";
const LISTSTREAM_CACHE_MAX_TREES = 16;
const LISTSTREAM_CACHE_MAX_TOTAL_ENTRIES = 50_000;

export type ThumbnailSize = "WS" | "WM" | "WL" | "WXL";

export class JottaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "JottaError";
  }
}

type WriteConditions = { overwrite?: boolean; expected_md5?: string; size?: number };

/** Re-read metadata as close to allocation as possible. JFS has no documented atomic compare-and-swap. */
export async function checkWriteTarget(
  client: Pick<JottaClient, "getNode">,
  path: string,
  conditions: WriteConditions,
): Promise<boolean> {
  let current: JfsNode;
  try {
    current = await client.getNode(path);
  } catch (err) {
    if (!(err instanceof JottaError && err.status === 404)) throw err;
    if (conditions.expected_md5 !== undefined) throw new JottaError(`Precondition failed: ${path} does not exist.`);
    return false;
  }
  if (current.kind === "folder") throw new JottaError(`${path} is a directory`);
  if (conditions.expected_md5 !== undefined) {
    if (current.deleted || !current.md5 || current.md5.toLowerCase() !== conditions.expected_md5.toLowerCase() ||
        (conditions.size !== undefined && current.size !== conditions.size)) {
      throw new JottaError(`Precondition failed: ${path} changed remotely. Read the file again before retrying.`);
    }
  } else if (!conditions.overwrite) {
    throw new JottaError("File exists. Pass overwrite=true or expected_md5 to replace it.");
  }
  return true;
}

type TokenResponse = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
};

type AllocateResponse = {
  name?: string;
  path?: string;
  state?: string;
  upload_id?: string;
  upload_url?: string;
  bytes?: number;
  resume_pos?: number;
};

type CustomerInfo = {
  username: string;
  email?: string;
  usage?: number;
  quota?: number;
  capacity?: number;
};

export type AccountInfo = {
  username?: string;
  email?: string;
  device: string;
  configuredRoots: string[];
  readOnly: boolean;
  localStagingDir?: string;
  quota: {
    usedBytes?: number;
    capacityBytes?: number;
    percentUsed?: number;
  };
  devices: JfsDevice[];
  mounts: string[];
};

function isTrustedJottaUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return (
      host === "jottacloud.com" ||
      host.endsWith(".jottacloud.com") ||
      host === "jotta.cloud" ||
      host.endsWith(".jotta.cloud")
    );
  } catch {
    return false;
  }
}

export class JottaClient {
  private readyInFlight?: Promise<void>;
  private refreshInFlight?: Promise<void>;
  private tokens?: StoredTokens;
  private username?: string;
  private liststreamCache = new Map<string, { fetchedAt: number; entries: JfsEntry[] }>();
  private cacheGeneration = 0;
  private liststreamInFlight = new Map<string, Promise<JfsEntry[]>>();
  private totalCachedEntries = 0;
  private lastLockDirectoryChange?: bigint;

  constructor(
    private readonly config: AppConfig,
    private readonly store: Pick<TokenStore, "read" | "write" | "withLock"> = new TokenStore(config.tokenStorePath),
  ) {}

  async loginWithPersonalToken(loginTokenRaw: string): Promise<void> {
    await this.store.withLock(() => this.exchangeAndSave(loginTokenRaw));
  }

  private async exchangeAndSave(loginTokenRaw: string): Promise<void> {
    const login = decodeLoginToken(loginTokenRaw);
    let tokenUrl = DEFAULT_TOKEN_URL;
    if (isTrustedJottaUrl(login.well_known_link)) {
      try {
        const wellKnown = await fetch(login.well_known_link, { signal: AbortSignal.timeout(15_000) });
        if (wellKnown.ok) {
          const body = (await wellKnown.json()) as { token_endpoint?: string };
          if (body.token_endpoint && isTrustedJottaUrl(body.token_endpoint)) {
            tokenUrl = body.token_endpoint;
          }
        }
      } catch {
        // fall back to default token URL
      }
    }

    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: "password",
      username: login.username,
      password: login.auth_token,
      scope: "openid offline_access",
    });
    const token = await postToken(tokenUrl, body);
    const username = await this.resolveUsername(token.access_token, login.username);
    const tokens = { ...token, username };
    await this.store.write(tokens);
    this.username = username;
    this.tokens = tokens;
    this.invalidateCache();
  }

  async hasSession(): Promise<boolean> {
    try {
      await this.ensureReady();
      return true;
    } catch {
      return false;
    }
  }

  async ensureReady(): Promise<void> {
    this.readyInFlight ??= this.prepareSession().finally(() => {
      this.readyInFlight = undefined;
    });
    return this.readyInFlight;
  }

  private async prepareSession(): Promise<void> {
    if (!this.tokens) {
      this.tokens = await this.store.read();
    }
    if (!this.tokens && this.config.loginToken) {
      const loginToken = this.config.loginToken;
      await this.store.withLock(async () => {
        this.tokens = await this.store.read();
        if (!this.tokens) await this.exchangeAndSave(loginToken);
      });
    }
    if (!this.tokens) {
      throw new Error(
        "Not logged in. Set JOTTACLOUD_LOGIN_TOKEN (from https://www.jottacloud.com/web/secure) or run with a populated token store.",
      );
    }
    if (this.tokens.expires_at - 60_000 < Date.now()) {
      await this.refresh();
    }
    if (!this.username) {
      this.username = this.tokens.username ?? (await this.resolveUsername(this.tokens.access_token));
      if (this.tokens.username !== this.username) {
        const resolved = this.username;
        await this.store.withLock(async () => {
          const latest = (await this.store.read()) ?? this.tokens;
          if (!latest) return;
          this.tokens = { ...latest, username: resolved };
          await this.store.write(this.tokens);
        });
      }
    }
  }

  getUsername(): string {
    if (!this.username) throw new Error("Client is not ready");
    return this.username;
  }

  map(path: string, extraRoots: string[] = []): JfsMapping {
    const roots = extraRoots.length === 0 ? this.config.roots : [...this.config.roots, ...extraRoots];
    return mapAgentPath(path, roots, this.getUsername(), this.config.device);
  }

  extraRootsFor(path: string, allowTrash = false): string[] {
    if (!allowTrash) return [];
    try {
      const normalized = normalizeAgentPath(path);
      return normalized === TRASH_ROOT || normalized.startsWith(`${TRASH_ROOT}/`) ? [TRASH_ROOT] : [];
    } catch {
      return [];
    }
  }

  invalidateCache(): void {
    // Outstanding responses predate this mutation. Never reuse them for a
    // subsequent request or let them repopulate the invalidated cache.
    this.cacheGeneration++;
    this.liststreamInFlight.clear();
    this.liststreamCache.clear();
    this.totalCachedEntries = 0;
  }

  private pruneExpiredCache(): void {
    const ttl = this.config.cacheTtlMs;
    if (ttl <= 0) return;
    const now = Date.now();
    for (const [key, entry] of this.liststreamCache.entries()) {
      if (now - entry.fetchedAt >= ttl) {
        this.totalCachedEntries = Math.max(0, this.totalCachedEntries - entry.entries.length);
        this.liststreamCache.delete(key);
      }
    }
  }

  private putCache(key: string, entries: JfsEntry[]): void {
    if (this.config.cacheTtlMs <= 0) return;
    if (entries.length > LISTSTREAM_CACHE_MAX_TOTAL_ENTRIES) return;
    this.pruneExpiredCache();

    const prev = this.liststreamCache.get(key);
    if (prev) {
      this.totalCachedEntries = Math.max(0, this.totalCachedEntries - prev.entries.length);
      this.liststreamCache.delete(key);
    }

    while (
      this.liststreamCache.size >= LISTSTREAM_CACHE_MAX_TREES ||
      this.totalCachedEntries + entries.length > LISTSTREAM_CACHE_MAX_TOTAL_ENTRIES
    ) {
      const oldestKey = this.liststreamCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.liststreamCache.get(oldestKey);
      if (oldest) {
        this.totalCachedEntries = Math.max(0, this.totalCachedEntries - oldest.entries.length);
      }
      this.liststreamCache.delete(oldestKey);
    }

    this.liststreamCache.set(key, { fetchedAt: Date.now(), entries });
    this.totalCachedEntries += entries.length;
  }

  async getNode(path: string, extraRoots: string[] = [], signal?: AbortSignal): Promise<JfsNode> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const xml = await this.jfs("GET", mapping.jfsRelative, undefined, signal);
    return withShareUrls(parseJfsXml(xml, { devicePrefix: mapping.devicePrefix }), this.getUsername());
  }

  async listVersions(path: string, signal?: AbortSignal) {
    await this.ensureReady();
    const mapping = this.map(path);
    const xml = await this.jfs("GET", mapping.jfsRelative, undefined, signal);
    return parseVersions(xml);
  }

  async listMounts(device = this.config.device): Promise<string[]> {
    await this.ensureReady();
    const xml = await this.jfs("GET", `${this.getUsername()}/${device}`);
    return parseMountPoints(xml);
  }

  async getAccountInfo(opts: {
    readOnly?: boolean;
    localStagingDir?: string;
    sanitized?: boolean;
  } = {}): Promise<AccountInfo> {
    await this.ensureReady();
    if (opts.sanitized) {
      return {
        device: this.config.device,
        configuredRoots: this.config.roots,
        readOnly: opts.readOnly ?? this.config.readOnly,
        quota: {},
        devices: [],
        mounts: [],
      };
    }

    const [customer, userXml, mounts] = await Promise.all([
      this.fetchCustomer().catch(() => undefined),
      this.jfs("GET", this.getUsername()).catch(() => undefined),
      this.listMounts().catch(() => [] as string[]),
    ]);

    const userInfo = userXml ? parseUserDevices(userXml) : undefined;
    const usedBytes = userInfo?.usage ?? customer?.usage;
    const capacityBytes = userInfo?.capacity ?? customer?.capacity ?? customer?.quota;
    const percentUsed =
      usedBytes !== undefined && capacityBytes !== undefined && capacityBytes > 0
        ? Math.round((usedBytes / capacityBytes) * 10_000) / 100
        : undefined;

    return {
      username: this.getUsername(),
      email: customer?.email,
      device: this.config.device,
      configuredRoots: this.config.roots,
      readOnly: opts.readOnly ?? this.config.readOnly,
      localStagingDir: "localStagingDir" in opts ? opts.localStagingDir : this.config.localStagingDir,
      quota: { usedBytes, capacityBytes, percentUsed },
      devices: userInfo?.devices ?? [],
      mounts,
    };
  }

  async liststreamCached(
    path: string,
    extraRoots: string[] = [],
    opts: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ entries: JfsEntry[]; cached: boolean }> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const ttl = this.config.cacheTtlMs;
    // Sibling stdio writers create and release their locks beside the token
    // store. A directory change is a conservative reason to drop our cache,
    // including reads that began before the sibling finished. External apps
    // still require an explicit refresh or TTL expiry.
    const directory = await stat(dirname(this.config.tokenStorePath), { bigint: true }).catch(() => undefined);
    if (this.lastLockDirectoryChange !== directory?.mtimeNs) {
      this.invalidateCache();
      this.lastLockDirectoryChange = directory?.mtimeNs;
    }
    const cacheKey = JSON.stringify([mapping.jfsRelative, mapping.devicePrefix]);

    if (!opts.refresh && ttl > 0) {
      this.pruneExpiredCache();
      const hit = this.liststreamCache.get(cacheKey);
      if (hit && Date.now() - hit.fetchedAt < ttl) {
        // Refresh insertion order for LRU eviction.
        this.liststreamCache.delete(cacheKey);
        this.liststreamCache.set(cacheKey, hit);
        return { entries: hit.entries, cached: true };
      }
    }

    if (!opts.refresh && !opts.signal) {
      const inflight = this.liststreamInFlight.get(cacheKey);
      if (inflight) {
        return { entries: await inflight, cached: false };
      }
    }

    const fetchPromise = (async () => {
      const xml = await this.jfs("GET", mapping.jfsRelative, { mode: "liststream" }, opts.signal);
      const entries = parseListstreamXml(xml, {
        device: mapping.device,
        devicePrefix: mapping.devicePrefix,
        username: this.getUsername(),
      });
      return entries;
    })();

    // An aborted caller must not cancel a sibling that shares a listing.
    if (opts.signal) {
      const generation = this.cacheGeneration;
      const entries = await fetchPromise;
      opts.signal.throwIfAborted();
      if (generation === this.cacheGeneration) this.putCache(cacheKey, entries);
      return { entries, cached: false };
    }
    this.liststreamInFlight.set(cacheKey, fetchPromise);
    try {
      const entries = await fetchPromise;
      if (this.liststreamInFlight.get(cacheKey) === fetchPromise) this.putCache(cacheKey, entries);
      return { entries, cached: false };
    } finally {
      if (this.liststreamInFlight.get(cacheKey) === fetchPromise) {
        this.liststreamInFlight.delete(cacheKey);
      }
    }
  }

  async liststream(path: string, extraRoots: string[] = [], opts: { refresh?: boolean } = {}): Promise<JfsEntry[]> {
    const result = await this.liststreamCached(path, extraRoots, opts);
    return result.entries;
  }

  async readBytes(
    path: string,
    range?: { start: number; end: number },
    extraRoots: string[] = [],
    maxCap?: number,
    signal?: AbortSignal,
    revision?: number,
  ): Promise<{ bytes: Buffer; mime?: string }> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const limitCap = maxCap ?? this.config.limits.readMaxBytes;
    if (range && range.end < range.start) {
      return { bytes: Buffer.alloc(0) };
    }
    const headers: Record<string, string> = {};
    if (range) {
      headers.Range = `bytes=${range.start}-${range.end}`;
    }
    const res = await this.jfsResponse("GET", mapping.jfsRelative, { headers, signal },
      revision === undefined ? { mode: "bin" } : { mode: "bin", revision: String(revision) });
    const mime = res.headers.get("content-type") ?? undefined;
    if (range && range.start > 0 && res.status === 200) {
      await res.body?.cancel();
      throw new JottaError("Server ignored the byte range; narrow the read to the file head.");
    }
    const cap = range ? Math.min(range.end - range.start + 1, limitCap) : limitCap;
    const bytes = await readBoundedResponse(res, cap, revision !== undefined);
    return { bytes, mime };
  }

  async readThumbnail(
    path: string,
    size: ThumbnailSize = "WL",
    extraRoots: string[] = [],
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; mime?: string }> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const res = await this.jfsResponse("GET", mapping.jfsRelative, { signal }, { mode: "thumb", ts: size });
    const mime = res.headers.get("content-type") ?? "image/jpeg";
    const bytes = await readBoundedResponse(res, this.config.limits.readMaxBytes, true);
    return { bytes, mime };
  }

  async downloadToFile(
    path: string,
    destPath: string,
    maxBytes: number,
    extraRoots: string[] = [],
    overwrite = true,
    expected?: { md5?: string; size?: number },
  ): Promise<{ bytes: number; md5: string; mime?: string }> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const res = await this.jfsResponse("GET", mapping.jfsRelative, {}, { mode: "bin" });
    const mime = res.headers.get("content-type") ?? undefined;
    const contentLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel();
      throw new JottaError(`File exceeds local transfer limit (${contentLength} > ${maxBytes} bytes).`);
    }

    await mkdir(dirname(destPath), { recursive: true });
    const tmp = `${destPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const handle = await open(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    const hash = createHash("md5");
    let total = 0;

    try {
      if (res.body) {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > maxBytes) {
              throw new JottaError(`File exceeds local transfer limit (> ${maxBytes} bytes).`);
            }
            hash.update(value);
            await handle.writeFile(value);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      }
      await handle.close();

      const md5 = hash.digest("hex");
      if ((expected?.size !== undefined && total !== expected.size) ||
          (expected?.md5 && md5 !== expected.md5.toLowerCase())) {
        throw new JottaError("Downloaded size or checksum changed. The local destination was left untouched.");
      }
      // Linking fails atomically if a competing download already won.
      if (!overwrite) {
        await link(tmp, destPath);
        await unlink(tmp);
        return { bytes: total, md5, mime };
      }
      try {
        const existing = await lstat(destPath);
        if (existing.isSymbolicLink()) {
          throw new JottaError(`Refusing to overwrite symlink: ${destPath}`);
        }
      } catch (err) {
        if (err instanceof JottaError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      await rename(tmp, destPath);
      return { bytes: total, md5, mime };
    } catch (err) {
      await handle.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  async uploadFromFile(
    remotePath: string,
    localPath: string,
    maxBytes: number,
    conditions?: WriteConditions,
  ): Promise<{ state: string; skippedUpload: boolean; bytes: number; md5: string }> {
    await this.ensureReady();
    const mapping = this.map(remotePath);
    // Open once with O_NOFOLLOW to prevent symlink-swap TOCTOU across stat -> md5 -> stream upload.
    const handle = await open(localPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new JottaError(`Local path is not a regular file: ${localPath}`);
      }
      if (info.size > maxBytes) {
        throw new JottaError(`Local file too large (${info.size} > ${maxBytes} bytes).`);
      }

      const md5 = await md5FileHandle(handle);
      const now = new Date().toISOString();

      for (let attempt = 0; attempt < 3; attempt++) {
        if (conditions) await checkWriteTarget(this, remotePath, conditions);
        const allocate = await this.apiJson<AllocateResponse>("POST", "files/v1/allocate", {
          bytes: info.size,
          created: now,
          modified: now,
          md5,
          path: mapping.allocatePath,
        });
        if (allocate.state === "COMPLETED") {
          this.invalidateCache();
          return { state: allocate.state, skippedUpload: true, bytes: info.size, md5 };
        }
        if (!allocate.upload_url) {
          throw new JottaError("Allocate did not return upload_url");
        }
        if (!isTrustedJottaUrl(allocate.upload_url)) {
          throw new JottaError("Refusing to upload to untrusted upload_url origin");
        }

        const resume = allocate.resume_pos ?? 0;
        const upload = await this.postUploadWithAuthRetry(allocate.upload_url, () => ({
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(Math.max(0, info.size - resume)),
            ...(resume > 0 && info.size > resume ? { Range: `bytes=${resume}-${info.size - 1}` } : {}),
          },
          body: handle.createReadStream({ start: resume, autoClose: false }) as unknown as BodyInit,
          duplex: "half",
        }));

        if (upload.status === 420 && attempt < 2) {
          await upload.body?.cancel().catch(() => undefined);
          continue;
        }
        if (!upload.ok) {
          throw new JottaError(`Upload failed: HTTP ${upload.status} ${await upload.text()}`, upload.status);
        }
        this.invalidateCache();
        return { state: allocate.state ?? "uploaded", skippedUpload: false, bytes: info.size, md5 };
      }
      throw new JottaError("Upload did not complete after retries (HTTP 420).");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async mkdir(path: string): Promise<JfsNode> {
    await this.ensureReady();
    const mapping = this.map(path);
    const xml = await this.jfs("POST", mapping.jfsRelative, { mkDir: "true" });
    this.invalidateCache();
    return parseJfsXml(xml, { devicePrefix: mapping.devicePrefix });
  }

  async mkdirParents(path: string): Promise<void> {
    await this.ensureReady();
    const mapping = this.map(path);
    let current = `${mapping.devicePrefix}/${mapping.mount}`;
    for (const seg of mapping.restSegments) {
      current += `/${seg}`;
      // Configured subfolders may have ancestors outside the allowed roots.
      try { assertAllowedPath(current, this.config.roots); } catch { continue; }
      try {
        await this.mkdir(current);
      } catch (err) {
        const node = await this.getNode(current).catch(() => undefined);
        if (node?.kind !== "folder") throw err;
      }
    }
  }

  async softDelete(path: string, kind: "file" | "folder", extraRoots: string[] = []): Promise<void> {
    await this.ensureReady();
    const mapping = this.map(path, extraRoots);
    const query: Record<string, string> = kind === "folder" ? { dlDir: "true" } : { dl: "true" };
    await this.jfs("POST", mapping.jfsRelative, query);
    this.invalidateCache();
  }

  async move(src: string, dest: string, extraSrcRoots: string[] = [], sourceKind?: JfsNode["kind"]): Promise<void> {
    await this.ensureReady();
    const from = this.map(src, extraSrcRoots);
    const to = this.map(dest);
    const isFolder = (sourceKind ?? (await this.getNode(src, extraSrcRoots)).kind) === "folder";
    const srcPath = isFolder ? `${from.jfsRelative}/` : from.jfsRelative;
    const query: Record<string, string> = isFolder ? { mvDir: to.moveDest } : { mv: to.moveDest };
    await this.jfs("POST", srcPath, query);
    this.invalidateCache();
  }

  async copy(src: string, dest: string, extraSrcRoots: string[] = [], sourceKind?: JfsNode["kind"]): Promise<void> {
    await this.ensureReady();
    const from = this.map(src, extraSrcRoots);
    const to = this.map(dest);
    const isFolder = (sourceKind ?? (await this.getNode(src, extraSrcRoots)).kind) === "folder";
    const srcPath = isFolder ? `${from.jfsRelative}/` : from.jfsRelative;
    const query: Record<string, string> = isFolder ? { cpDir: to.moveDest } : { cp: to.moveDest };
    await this.jfs("POST", srcPath, query);
    this.invalidateCache();
  }

  async setShare(path: string, enabled: boolean): Promise<JfsNode> {
    await this.ensureReady();
    const mapping = this.map(path);
    const xml = await this.jfs("GET", mapping.jfsRelative, {
      mode: enabled ? "enableShare" : "disableShare",
    });
    this.invalidateCache();
    return withShareUrls(parseJfsXml(xml, { devicePrefix: mapping.devicePrefix }), this.getUsername());
  }

  async writeFile(path: string, bytes: Buffer): Promise<{ state: string; skippedUpload: boolean; md5: string }> {
    await this.ensureReady();
    const mapping = this.map(path);
    const md5 = createHash("md5").update(bytes).digest("hex");
    const now = new Date().toISOString();
    const allocate = await this.apiJson<AllocateResponse>("POST", "files/v1/allocate", {
      bytes: bytes.length,
      created: now,
      modified: now,
      md5,
      path: mapping.allocatePath,
    });
    if (allocate.state === "COMPLETED") {
      this.invalidateCache();
      return { state: allocate.state, skippedUpload: true, md5 };
    }
    if (!allocate.upload_url) {
      throw new JottaError("Allocate did not return upload_url");
    }
    if (!isTrustedJottaUrl(allocate.upload_url)) {
      throw new JottaError("Refusing to upload to untrusted upload_url origin");
    }
    const resume = allocate.resume_pos ?? 0;
    const body = resume > 0 ? bytes.subarray(resume) : bytes;
    const upload = await this.postUploadWithAuthRetry(allocate.upload_url, () => ({
      headers: {
        "Content-Type": "application/octet-stream",
        ...(resume > 0 ? { Range: `bytes=${resume}-${bytes.length - 1}` } : {}),
      },
      body: new Uint8Array(body),
    }));
    if (!upload.ok) {
      throw new JottaError(`Upload failed: HTTP ${upload.status} ${await upload.text()}`, upload.status);
    }
    this.invalidateCache();
    return { state: allocate.state ?? "uploaded", skippedUpload: false, md5 };
  }

  private async postUploadWithAuthRetry(
    url: string,
    buildInit: () => { headers: Record<string, string>; body: BodyInit; duplex?: "half" },
  ): Promise<Response> {
    await this.ensureReady();
    const usedToken = this.requireAccessToken();
    const first = buildInit();
    let res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${usedToken}`, ...first.headers },
      body: first.body,
      ...(first.duplex ? { duplex: first.duplex } : {}),
      signal: AbortSignal.timeout(120_000),
    } as RequestInit);

    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      await this.refresh(usedToken);
      const retry = buildInit();
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.requireAccessToken()}`, ...retry.headers },
        body: retry.body,
        ...(retry.duplex ? { duplex: retry.duplex } : {}),
        signal: AbortSignal.timeout(120_000),
      } as RequestInit);
    }
    return res;
  }

  private requireAccessToken(): string {
    if (!this.tokens) throw new Error("Not authenticated");
    return this.tokens.access_token;
  }

  private async fetchCustomer(accessToken?: string): Promise<CustomerInfo> {
    const token = accessToken ?? this.requireAccessToken();
    const res = await fetch(`${API_BASE}account/v1/customer`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new JottaError(`Failed to fetch customer info: HTTP ${res.status}`, res.status);
    }
    return (await res.json()) as CustomerInfo;
  }

  private async resolveUsername(accessToken: string, fallback?: string): Promise<string> {
    try {
      const customer = await this.fetchCustomer(accessToken);
      return customer.username || fallback || "";
    } catch (err) {
      if (fallback) return fallback;
      throw err;
    }
  }

  private async refresh(failedAccessToken?: string): Promise<void> {
    if (this.refreshInFlight) {
      await this.refreshInFlight;
      return;
    }
    this.refreshInFlight = this.store.withLock(async () => {
      const latest = (await this.store.read()) ?? this.tokens;
      if (!latest) throw new Error("Cannot refresh: no tokens");

      const diskIsFresh = latest.expires_at - 60_000 >= Date.now();
      const alreadyRotated = !failedAccessToken || latest.access_token !== failedAccessToken;
      if (diskIsFresh && alreadyRotated) {
        this.tokens = latest;
        if (latest.username) this.username = latest.username;
        return;
      }

      const body = new URLSearchParams({
        client_id: CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: latest.refresh_token,
      });
      const token = await postToken(DEFAULT_TOKEN_URL, body);
      this.tokens = {
        ...token,
        username: latest.username ?? this.username,
      };
      await this.store.write(this.tokens);
    });
    try {
      await this.refreshInFlight;
    } finally {
      this.refreshInFlight = undefined;
    }
  }

  private async apiJson<T>(method: string, path: string, json?: unknown): Promise<T> {
    const res = await this.fetchWithAuth(`${API_BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: json == null ? undefined : JSON.stringify(json),
    });
    return (await res.json()) as T;
  }

  private async jfs(
    method: string,
    relativePath: string,
    query?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = await this.jfsResponse(method, relativePath, { signal }, query);
    return (await readBoundedResponse(res, this.config.limits.searchListstreamMaxBytes, true)).toString("utf8");
  }

  private async jfsResponse(
    method: string,
    relativePath: string,
    init: RequestInit = {},
    query?: Record<string, string>,
  ): Promise<Response> {
    // Always percent-encode the entire path so characters like `?` or `#` in filenames cannot inject JFS query params.
    const encodedPath = encodeJfsPath(relativePath);
    const qs = query ? new URLSearchParams(query).toString() : "";
    const url = qs ? `${JFS_BASE}${encodedPath}?${qs}` : `${JFS_BASE}${encodedPath}`;
    return this.fetchWithAuth(url, {
      ...init,
      method,
      headers: {
        Accept: "application/xml",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  private async fetchWithAuth(url: string, init: RequestInit, retry = true): Promise<Response> {
    await this.ensureReady();
    const usedToken = this.requireAccessToken();
    const res = await fetchWithRetry(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${usedToken}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (res.status === 401 && retry) {
      await res.body?.cancel().catch(() => undefined);
      await this.refresh(usedToken);
      return this.fetchWithAuth(url, init, false);
    }
    if (!res.ok) {
      const body = await res.text();
      let detail = body.slice(0, 400);
      try {
        const parsed = parseJfsXml(body);
        detail = JSON.stringify(parsed);
      } catch {
        // keep raw snippet
      }
      throw new JottaError(`Jottacloud HTTP ${res.status}: ${detail}`, res.status);
    }
    return res;
  }
}

async function md5FileHandle(handle: Awaited<ReturnType<typeof open>>): Promise<string> {
  const hash = createHash("md5");
  await new Promise<void>((resolve, reject) => {
    const stream = handle.createReadStream({ start: 0, autoClose: false });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

async function postToken(url: string, body: URLSearchParams): Promise<StoredTokens> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new JottaError(`Token request failed: HTTP ${res.status}`, res.status);
  }
  const json = (await res.json()) as TokenResponse;
  if (!json.access_token || !json.refresh_token) {
    throw new JottaError("Token response missing access or refresh token");
  }
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: Date.now() + (json.expires_in ?? 3600) * 1000,
  };
}

async function fetchWithRetry(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const idempotent = method === "GET" || method === "HEAD";
  let last: Response | undefined;
  for (let i = 0; i < attempts; i++) {
    init.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    last = await fetch(url, { ...init, signal });
    const retryable = last.status === 429 || (idempotent ? last.status >= 500 : last.status === 503);
    if (!retryable || i === attempts - 1) return last;
    await last.body?.cancel().catch(() => undefined);
    const delay = Math.min(2000, 50 * 2 ** i);
    await delayMs(delay, undefined, { signal: init.signal ?? undefined });
  }
  return last!;
}

/** Enforce caps while reading, including servers that ignore HTTP Range. */
export async function readBoundedResponse(
  response: Response,
  cap: number,
  rejectOverflow: boolean,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > cap - total && rejectOverflow) {
        throw new Error("Response exceeds the configured byte limit.");
      }
      const chunk = value.subarray(0, cap - total);
      chunks.push(chunk);
      total += chunk.length;
      if (total === cap && !rejectOverflow) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}
