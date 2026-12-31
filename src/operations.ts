import { createHash, randomUUID } from "node:crypto";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { JfsEntry } from "./jotta/xml.js";

export type Operation = {
  signal?: AbortSignal;
  progress?: (completed: number, total: number) => Promise<void>;
};

export function operation(ctx: ServerContext, disconnect?: AbortSignal): Operation {
  const { signal, _meta } = ctx.mcpReq;
  const progressToken = _meta?.progressToken;
  return {
    signal: disconnect ? AbortSignal.any([signal, disconnect]) : signal,
    // The HTTP endpoint uses a single JSON response, with no notification stream.
    progress:
      progressToken === undefined || disconnect
        ? undefined
        : async (progress, total) => {
            signal.throwIfAborted();
            await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress, total } });
          },
  };
}

export function listingFingerprint(scope: unknown, files: JfsEntry[]) {
  const hash = createHash("sha256").update(JSON.stringify(scope));
  for (const f of files) hash.update(JSON.stringify([f.path, f.uuid, f.revision, f.size, f.modified, f.md5, f.mime]));
  return hash.digest("hex");
}

export function textFingerprint(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

type Position = { gap?: boolean; file: number; line: number; contentHash?: string };
type Bookmark = Position & { fingerprint: string; expires: number };
const bookmarks = new WeakMap<object, Map<string, Bookmark>>();

export class StaleCursorError extends Error {
  constructor() {
    super("Cursor is invalid, expired, or the listing changed. Restart without a cursor.");
  }
}

// HTTP creates a new MCP server on every request but shares the underlying client.
// Retain no paths, queries, file bodies or user names in this bounded store.
export function continuation(client: object, fingerprint: string, cursor?: string) {
  const cache = bookmarks.get(client) ?? new Map<string, Bookmark>();
  bookmarks.set(client, cache);
  const previous = cursor ? cache.get(cursor) : undefined;
  if (cursor && (!previous || previous.expires <= Date.now() || previous.fingerprint !== fingerprint)) {
    throw new StaleCursorError();
  }
  return {
    start: (previous ?? { file: 0, line: 0 }) as Position,
    next(position: Position) {
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      const id = randomUUID();
      cache.set(id, { ...position, fingerprint, expires: Date.now() + 10 * 60_000 });
      return id;
    },
  };
}
