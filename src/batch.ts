import type { AppConfig } from "./config.js";
import type { Operation } from "./operations.js";
import { readFilePayload, type ReadClient, type ReadFilePayload } from "./read-file.js";

export async function readBatch(
  client: ReadClient,
  config: AppConfig,
  args: { paths: string[]; max_bytes_per_file?: number; total_max_bytes?: number; extract_text?: boolean },
  op: Operation,
  sanitize = false,
) {
  const perFile = Math.min(args.max_bytes_per_file ?? 65536, config.limits.readMaxBytes);
  const limit = Math.min(args.total_max_bytes ?? 262144, config.limits.batchReadMaxTotalBytes);
  const files: (ReadFilePayload | { path: string; error: string })[] = [];
  let totalBytesReturned = 0;
  let totalSourceBytes = 0;
  // A short read, extraction or failure can change how many bytes are available
  // to the next path. Allocate in caller order before issuing any requests.
  for (const path of args.paths) {
    op.signal?.throwIfAborted();
    const remaining = limit - totalBytesReturned;
    if (!remaining) {
      files.push({ path, error: "Skipped: shared total_max_bytes budget reached" });
      continue;
    }
    try {
      const file = await readFilePayload(client, config, path, {
        max_bytes: Math.min(remaining, perFile),
        extract_text: args.extract_text,
        thumbnail: false,
        signal: op.signal,
      });
      const used = Buffer.byteLength(file.content, file.encoding);
      totalSourceBytes += file.sourceBytes ?? used;
      if (file.encoding === "base64" && file.truncated) {
        files.push({ path, error: "Skipped: binary file exceeds remaining batch budget" });
      } else if (used > remaining) {
        files.push({ path, error: "Skipped: decoded content exceeds remaining batch budget" });
      } else {
        totalBytesReturned += used;
        files.push(file);
      }
    } catch (err) {
      op.signal?.throwIfAborted();
      files.push({
        path,
        error: sanitize ? "Unable to read this file." : err instanceof Error ? err.message : String(err),
      });
    }
    await op.progress?.(files.length, args.paths.length);
  }
  return { count: files.length, totalBytesReturned, totalSourceBytes, files };
}
