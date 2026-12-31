import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { withFileLock } from "./auth/token-store.js";
import type { AppConfig } from "./config.js";
import { detectDocumentFormat } from "./extract.js";
import type { JottaClient } from "./jotta/client.js";
import { assertAllowedPath, fileUri } from "./jotta/paths.js";
import type { JfsEntry } from "./jotta/xml.js";
import {
  continuation,
  listingFingerprint,
  operation,
  StaleCursorError,
  textFingerprint,
  type Operation,
} from "./operations.js";
import { readFilePayload } from "./read-file.js";
import { collectSubtree, comparePaths, isIndexableText } from "./search.js";
import { fail, ok } from "./tool-results.js";

const EXTRACTOR = 1;
const MAX_TEXT = 256 * 1024;
const MAX_DOCUMENT_INPUT = 32 * 1024 * 1024;
type IndexOptions = { path: string; cursor?: string; max_files?: number };
type QueryOptions = { path: string; query: string; limit?: number; cursor?: string };

function stamp(item: JfsEntry) {
  // liststream may provide fewer fields than a direct metadata query.
  if (item.md5) return "md5:" + item.md5.toLowerCase();
  if (item.uuid && item.revision !== undefined) return JSON.stringify([item.uuid, item.revision]);
  return "";
}

async function withIndex<T>(
  client: JottaClient,
  config: AppConfig,
  action: (db: DatabaseSync, policy: string) => Promise<T>,
) {
  if (!config.indexDir || !isAbsolute(config.indexDir))
    throw new Error("Configure an absolute JOTTACLOUD_INDEX_DIR.");
  await client.ensureReady();
  const { DatabaseSync } = await import("node:sqlite").catch(() => {
    throw new Error("The optional index requires Node with node:sqlite and FTS5.");
  });
  const dir = config.indexDir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const base = await realpath(dir);
  if (config.localStagingDir) {
    const staging = await realpath(config.localStagingDir).catch(() => resolve(config.localStagingDir!));
    if (base === staging || base.startsWith(staging + sep) || staging.startsWith(base + sep)) {
      throw new Error("Keep the search index and local staging in separate directories.");
    }
  }
  const name = textFingerprint(resolve(config.tokenStorePath));
  const file = join(base, "jotta-" + name + ".sqlite");
  const tokenizer = config.indexTokenizer === "trigram" ? "trigram" : "unicode61";
  const policy = textFingerprint(
    JSON.stringify([
      EXTRACTOR,
      client.getUsername(),
      config.device,
      [...config.roots].sort(),
      !!config.indexText,
      tokenizer,
    ]),
  );
  return withFileLock(file + ".lock", async () => {
    const fd = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    await fd.close();
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && stat.mode & 0o077)) {
      throw new Error("The search index must be a private regular file.");
    }
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
        CREATE TABLE IF NOT EXISTS policy (id TEXT PRIMARY KEY);`);
      // One private cache per credential store. A changed account or policy
      // invalidates the entire derived cache, including stored document text.
      if (!db.prepare("SELECT id FROM policy WHERE id = ?").get(policy)) {
        db.exec(`BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS docs;
          DROP TABLE IF EXISTS catalog;
          DROP TABLE IF EXISTS scans;
          DELETE FROM policy;
          CREATE TABLE scans (root TEXT PRIMARY KEY, run TEXT, offset INTEGER, complete INTEGER,
            lastComplete TEXT, expected INTEGER, incompleteListing INTEGER);
          CREATE TABLE catalog (id INTEGER PRIMARY KEY, root TEXT, path TEXT, stamp TEXT, seen TEXT,
            partial INTEGER, error INTEGER, UNIQUE(root,path));
          CREATE VIRTUAL TABLE docs USING fts5(path, body, tokenize='${tokenizer}');`);
        db.prepare("INSERT INTO policy(id) VALUES (?)").run(policy);
        db.exec("COMMIT");
      }
      return await action(db, policy);
    } finally {
      db.close();
    }
  });
}

function coverage(db: DatabaseSync, root: string) {
  const scan = db.prepare("SELECT * FROM scans WHERE root=?").get(root);
  if (!scan) throw new Error("Run index_directory on this exact folder first.");
  const counts = db
    .prepare(
      `SELECT count(*) AS indexed, coalesce(sum(partial),0) AS partial,
    coalesce(sum(error),0) AS errors FROM catalog WHERE root=? AND seen=?`,
    )
    .get(root, scan.run)!;
  return {
    indexed: Number(counts.indexed),
    candidates: Number(scan.expected),
    partial: Number(counts.partial),
    errors: Number(counts.errors),
    listingIncomplete: !!scan.incompleteListing,
    scanComplete: !!scan.complete,
    lastCompleteScan: scan.lastComplete ?? null,
  };
}

export async function indexDirectory(client: JottaClient, config: AppConfig, args: IndexOptions, op: Operation = {}) {
  const root = assertAllowedPath(args.path, config.roots);
  return withIndex(client, config, async (db, policy) => {
    const listing = await collectSubtree(client, config, root, [], { refresh: true, signal: op.signal });
    const files = listing.entries.filter((e) => e.kind === "file").sort(comparePaths);
    const fingerprint = listingFingerprint(["index", policy, root, listing.truncated], files);
    const previous = db.prepare("SELECT run, offset FROM scans WHERE root=?").get(root);
    const run = args.cursor ? String(previous?.run) : randomUUID();
    const page = continuation(client, fingerprint + run, args.cursor);
    const first = page.start.file;
    if (args.cursor && previous?.offset !== first) throw new StaleCursorError();
    const stop = Math.min(files.length, first + (args.max_files ?? (config.indexText ? 30 : 100)));
    const find = db.prepare("SELECT * FROM catalog WHERE root=? AND path=?");
    const retain = db.prepare("UPDATE catalog SET seen=? WHERE id=?");
    const remove = db.prepare("DELETE FROM docs WHERE rowid=?");
    const save = db.prepare(`INSERT INTO catalog(root,path,stamp,seen,partial,error) VALUES (?,?,?,?,?,?)
      ON CONFLICT(root,path) DO UPDATE SET stamp=excluded.stamp,seen=excluded.seen,partial=excluded.partial,error=excluded.error
      RETURNING id`);
    const insert = db.prepare("INSERT INTO docs(rowid,path,body) VALUES(?,?,?)");
    let reserved = 0;
    let sourceBytes = 0;
    let reused = 0;
    let i = first;

    // Readers never see a half-written page, even on cancellation or disk errors.
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!args.cursor) {
        db.prepare(
          `INSERT INTO scans(root,run,offset,complete,expected,incompleteListing) VALUES(?,?,0,0,?,?)
          ON CONFLICT(root) DO UPDATE SET run=excluded.run,offset=0,complete=0,
          expected=excluded.expected,incompleteListing=excluded.incompleteListing`,
        ).run(root, run, files.length, Number(listing.truncated));
      }
      for (; i < stop; i++) {
        op.signal?.throwIfAborted();
        const file = files[i]!;
        const old = find.get(root, file.path);
        const signature = stamp(file);
        if (old && signature && old.stamp === signature && !old.error) {
          retain.run(run, old.id);
          reused++;
        } else {
          let body = "";
          let partial = false;
          let error = false;
          let version = signature;
          const document = detectDocumentFormat(file.name, file.mime);
          if (config.indexText && (document || isIndexableText(file))) {
            // Reserve the worst case before fetching. Metadata may be stale and
            // extraction can fail after a full download.
            const cost = document ? config.limits.extractMaxBytes : MAX_TEXT;
            if (reserved + cost > MAX_DOCUMENT_INPUT) break;
            reserved += cost;
            try {
              const payload = await readFilePayload(client, config, file.path, {
                max_bytes: MAX_TEXT,
                thumbnail: false,
                signal: op.signal,
              });
              const downloaded = payload.sourceBytes ?? payload.bytesRead ?? 0;
              sourceBytes += downloaded;
              reserved -= cost - downloaded;
              version = payload.md5 ? "md5:" + payload.md5.toLowerCase() : signature;
              if (!version || (signature.startsWith("md5:") && signature !== version))
                throw new Error("File changed");
              if (payload.encoding === "utf8") body = payload.content;
              partial = payload.truncated || !!payload.emptyPages?.length || payload.encoding !== "utf8";
            } catch {
              op.signal?.throwIfAborted();
              error = true;
            }
          }
          if (old) remove.run(old.id);
          const saved = save.get(root, file.path, version, run, Number(partial), Number(error))!;
          insert.run(saved.id, file.path, body);
        }
        await op.progress?.(i + 1 - first, stop - first);
      }
      op.signal?.throwIfAborted();
      const complete = i === files.length && !listing.truncated;
      if (complete) {
        // Never infer deletion from a partial listing or interrupted scan.
        db.prepare("DELETE FROM docs WHERE rowid IN (SELECT id FROM catalog WHERE root=? AND seen!=?)").run(
          root,
          run,
        );
        db.prepare("DELETE FROM catalog WHERE root=? AND seen!=?").run(root, run);
      }
      db.prepare(`UPDATE scans SET offset=?, complete=?, lastComplete=coalesce(?,lastComplete) WHERE root=?`).run(
        i,
        Number(complete),
        complete ? new Date().toISOString() : null,
        root,
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return {
      path: root,
      ...coverage(db, root),
      reused,
      sourceBytes,
      contentEnabled: !!config.indexText,
      nextCursor: i < files.length ? page.next({ file: i, line: 0 }) : undefined,
    };
  });
}

export async function searchIndex(client: JottaClient, config: AppConfig, args: QueryOptions, op: Operation = {}) {
  const root = assertAllowedPath(args.path, config.roots);
  const terms = args.query.trim().split(/\s+/);
  if (!terms[0] || terms.length > 16 || args.query.includes("\0")) throw new Error("Enter 1–16 search terms.");
  if (config.indexTokenizer === "trigram" && terms.some((t) => [...t].length < 3)) {
    throw new Error("Substring searches require at least three characters per term.");
  }
  const expression = terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" AND ");
  return withIndex(client, config, async (db, policy) => {
    const status = coverage(db, root);
    const scan = db.prepare("SELECT run, offset FROM scans WHERE root=?").get(root)!;
    const page = continuation(
      client,
      textFingerprint(JSON.stringify(["query", policy, root, scan, expression])),
      args.cursor,
    );
    const limit = args.limit ?? 20;
    const rows = db
      .prepare(
        `SELECT c.path, c.stamp, c.partial, snippet(docs,1,'','','…',20) AS excerpt
      FROM docs JOIN catalog c ON c.id=docs.rowid
      WHERE docs MATCH ? AND c.root=? AND c.seen=? ORDER BY bm25(docs,4,1), c.path LIMIT ? OFFSET ?`,
      )
      .all(expression, root, scan.run, limit + 1, page.start.file);
    const matches = [];
    let stale = 0;
    for (const row of rows.slice(0, limit)) {
      op.signal?.throwIfAborted();
      const path = assertAllowedPath(String(row.path), [root]);
      try {
        const current = await client.getNode(path, [], op.signal);
        if (
          current.kind !== "file" ||
          current.deleted ||
          current.path !== path ||
          (row.stamp && stamp(current) !== row.stamp)
        ) {
          stale++;
          continue;
        }
        matches.push({
          path,
          uri: fileUri(path),
          revision: current.revision,
          partial: !!row.partial,
          excerpt: config.indexText && row.stamp ? String(row.excerpt).slice(0, 500) : undefined,
        });
      } catch {
        op.signal?.throwIfAborted();
        stale++;
      }
    }
    return {
      path: root,
      ...status,
      stale,
      matches,
      contentEnabled: !!config.indexText,
      nextCursor: rows.length > limit ? page.next({ file: page.start.file + limit, line: 0 }) : undefined,
    };
  });
}

export function registerIndex(server: McpServer, client: JottaClient, config: AppConfig) {
  if (!config.indexDir) return;
  const input = { path: z.string(), cursor: z.string().min(1).max(128).optional() };
  const output = {
    path: z.string(),
    indexed: z.number(),
    candidates: z.number(),
    errors: z.number(),
    partial: z.number(),
    scanComplete: z.boolean(),
    listingIncomplete: z.boolean(),
    lastCompleteScan: z.string().nullable(),
    nextCursor: z.string().optional(),
    contentEnabled: z.boolean(),
  };
  server.registerTool(
    "index_directory",
    {
      description:
        "Refresh a private local SQLite index for this exact folder. " +
        (config.indexText ? "Saves extracted text locally. " : "Stores paths and metadata only. ") +
        "Continue with nextCursor to finish. No cloud changes.",
      inputSchema: z.object({ ...input, max_files: z.number().int().min(1).max(100).optional() }),
      outputSchema: z.object({ ...output, reused: z.number(), sourceBytes: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      try {
        return ok(await indexDirectory(client, config, args, operation(ctx)));
      } catch (e) {
        return fail(e);
      }
    },
  );
  server.registerTool(
    "search_index",
    {
      description:
        "Search a previously indexed folder by ranked literal terms. Checks current metadata for each hit. Refresh the index to discover new files.",
      inputSchema: z.object({
        ...input,
        query: z.string().min(1).max(256),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      outputSchema: z.object({
        ...output,
        stale: z.number(),
        matches: z.array(
          z.looseObject({
            path: z.string(),
            uri: z.string(),
            excerpt: z.string().optional(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      try {
        return ok(await searchIndex(client, config, args, operation(ctx)));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
