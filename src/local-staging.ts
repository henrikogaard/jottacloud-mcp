import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AppConfig } from "./config.js";
import { JottaError, type JottaClient } from "./jotta/client.js";
import { assertAllowedPath, fileUri, normalizeAgentPath } from "./jotta/paths.js";

export class LocalStagingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalStagingError";
  }
}

function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve a local path inside `stagingDir`, rejecting traversal and ANY symlink
 * (including dangling symlinks or symlinks pointing inside `stagingDir`).
 */
export async function resolveStagingPath(
  stagingDir: string,
  localPath: string | undefined,
  fallbackRemotePath?: string,
): Promise<{ stagingRoot: string; resolvedPath: string; relativePath: string }> {
  await mkdir(stagingDir, { recursive: true });
  const stagingRoot = await realpath(stagingDir);

  let rawTarget: string;
  if (localPath && localPath.trim().length > 0) {
    rawTarget = localPath.trim();
  } else if (fallbackRemotePath) {
    rawTarget = normalizeAgentPath(fallbackRemotePath).replace(/^\/+/, "");
  } else {
    throw new LocalStagingError("local_path is required");
  }

  if (rawTarget.includes("\0")) {
    throw new LocalStagingError("Local path contains invalid characters");
  }

  const resolvedStagingInput = resolve(stagingDir);
  let candidate: string;
  if (isAbsolute(rawTarget)) {
    const absTarget = resolve(rawTarget);
    if (isInside(resolvedStagingInput, absTarget) && !isInside(stagingRoot, absTarget)) {
      candidate = join(stagingRoot, relative(resolvedStagingInput, absTarget));
    } else {
      candidate = absTarget;
    }
  } else {
    candidate = resolve(stagingRoot, rawTarget);
  }

  if (!isInside(stagingRoot, candidate)) {
    throw new LocalStagingError(`Local path escapes JOTTACLOUD_LOCAL_DIR (${stagingRoot}): ${rawTarget}`);
  }
  if (candidate === stagingRoot) {
    throw new LocalStagingError("Local path must reference a file inside JOTTACLOUD_LOCAL_DIR, not the root directory");
  }

  // Walk every component top-down from stagingRoot with lstat, refusing ALL symlinks (including dangling ones).
  const relPath = relative(stagingRoot, candidate);
  const parts = relPath.split(sep).filter(Boolean);
  let current = stagingRoot;
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new LocalStagingError(`Refusing to follow symlink inside JOTTACLOUD_LOCAL_DIR: ${current}`);
      }
    } catch (err) {
      if (err instanceof LocalStagingError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Remaining segments do not exist yet; safe since all existing ancestors are real directories inside stagingRoot.
        break;
      }
      throw err;
    }
  }

  return {
    stagingRoot,
    resolvedPath: candidate,
    relativePath: parts.join("/"),
  };
}

export async function downloadToLocal(
  client: Pick<JottaClient, "getNode" | "downloadToFile" | "extraRootsFor">,
  config: AppConfig,
  opts: { remote_path: string; local_path?: string; overwrite?: boolean },
) {
  if (!config.localStagingDir) {
    throw new LocalStagingError(
      "Local staging is disabled. Set JOTTACLOUD_LOCAL_DIR to an explicit staging directory to enable download_to_local.",
    );
  }
  const remotePath = assertAllowedPath(opts.remote_path, config.roots);
  const info = await client.getNode(remotePath);
  if (info.kind !== "file") {
    throw new LocalStagingError(`${remotePath} is a directory; download_to_local only downloads files.`);
  }
  if ((info.size ?? 0) > config.limits.localTransferMaxBytes) {
    throw new LocalStagingError(
      `Remote file exceeds local transfer limit (${info.size} > ${config.limits.localTransferMaxBytes} bytes).`,
    );
  }

  const target = await resolveStagingPath(config.localStagingDir, opts.local_path, remotePath);
  try {
    const existing = await lstat(target.resolvedPath);
    if (existing.isSymbolicLink()) {
      throw new LocalStagingError(`Refusing to overwrite symlink: ${target.resolvedPath}`);
    }
    if (existing.isDirectory()) {
      throw new LocalStagingError(`Local destination is a directory: ${target.resolvedPath}`);
    }
    if (!opts.overwrite) {
      throw new LocalStagingError(`Local file already exists (${target.resolvedPath}). Pass overwrite=true to replace it.`);
    }
  } catch (err) {
    if (err instanceof LocalStagingError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }

  await mkdir(dirname(target.resolvedPath), { recursive: true });
  const result = await client.downloadToFile(
    remotePath,
    target.resolvedPath,
    config.limits.localTransferMaxBytes,
    [],
    Boolean(opts.overwrite),
  );
  const verified = info.md5 ? result.md5.toLowerCase() === info.md5.toLowerCase() : undefined;
  return {
    remotePath,
    uri: fileUri(remotePath),
    localPath: target.resolvedPath,
    relativePath: target.relativePath,
    bytes: result.bytes,
    md5: result.md5,
    expectedMd5: info.md5,
    verified,
    mime: info.mime ?? result.mime,
  };
}

export async function uploadFromLocal(
  client: Pick<JottaClient, "getNode" | "mkdirParents" | "uploadFromFile">,
  config: AppConfig,
  opts: { local_path: string; remote_path: string; overwrite?: boolean; expected_md5?: string },
) {
  if (!config.localStagingDir) {
    throw new LocalStagingError(
      "Local staging is disabled. Set JOTTACLOUD_LOCAL_DIR to an explicit staging directory to enable upload_from_local.",
    );
  }
  const remotePath = assertAllowedPath(opts.remote_path, config.roots);
  const source = await resolveStagingPath(config.localStagingDir, opts.local_path);
  const linkInfo = await lstat(source.resolvedPath);
  if (linkInfo.isSymbolicLink()) {
    throw new LocalStagingError(`Refusing to upload symlink: ${source.resolvedPath}`);
  }
  const fileStat = await stat(source.resolvedPath);
  if (!fileStat.isFile()) {
    throw new LocalStagingError(`Local path is not a file: ${source.resolvedPath}`);
  }
  if (fileStat.size > config.limits.localTransferMaxBytes) {
    throw new LocalStagingError(
      `Local file exceeds local transfer limit (${fileStat.size} > ${config.limits.localTransferMaxBytes} bytes).`,
    );
  }

  let existed = false;
  let existingMd5: string | undefined;
  try {
    const node = await client.getNode(remotePath);
    if (node.kind === "folder") {
      throw new LocalStagingError(`${remotePath} is a directory`);
    }
    existed = true;
    existingMd5 = node.md5;
  } catch (err) {
    if (err instanceof LocalStagingError) throw err;
    if (!(err instanceof JottaError && err.status === 404)) throw err;
  }

  if (opts.expected_md5) {
    if (!existed) {
      throw new LocalStagingError(
        `Precondition failed: ${remotePath} does not exist (expected md5 ${opts.expected_md5}).`,
      );
    }
    if ((existingMd5 ?? "").toLowerCase() !== opts.expected_md5.toLowerCase()) {
      throw new LocalStagingError(
        `Precondition failed: ${remotePath} changed remotely (expected md5 ${opts.expected_md5}, current ${existingMd5 ?? "unknown"}).`,
      );
    }
  } else if (existed && !opts.overwrite) {
    throw new LocalStagingError(`Remote file exists (${remotePath}). Pass overwrite=true or expected_md5 to replace it.`);
  }

  const parent = remotePath.replace(/\/[^/]+$/, "") || "/";
  await client.mkdirParents(parent);
  const result = await client.uploadFromFile(remotePath, source.resolvedPath, config.limits.localTransferMaxBytes);
  return {
    localPath: source.resolvedPath,
    remotePath,
    uri: fileUri(remotePath),
    ...result,
  };
}
