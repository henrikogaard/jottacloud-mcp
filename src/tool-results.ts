import type { CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { StaleCursorError } from "./operations.js";

export function ok(data: object): CallToolResult {
  const text = JSON.stringify(data, null, 2);
  // Strip optional undefined properties in both representations, including in-memory hosts.
  return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
}

export function fail(err: unknown, sanitize = false): CallToolResult {
  const message =
    sanitize && !(err instanceof StaleCursorError)
      ? "Unable to access this item. Check your connection, sign-in, arguments, and allowed folders, then retry."
      : err instanceof Error
        ? err.message
        : String(err);
  return { content: [{ type: "text", text: message }], isError: true };
}

const n = z.number().int().nonnegative();
const source = { path: z.string(), uri: z.string(), revision: n.optional() };
const entry = z.looseObject({ ...source, kind: z.enum(["file", "folder"]), name: z.string() });
const nextCursor = z.string().optional();
const listing = z.looseObject({ ...source, count: n, entries: z.array(entry), nextCursor });
export const readSchema = z.looseObject({
  ...source,
  encoding: z.enum(["utf8", "base64"]),
  content: z.string().optional(),
  size: n,
  truncated: z.boolean(),
  nextOffset: n.optional(),
  startLine: n.optional(),
  endLine: n.optional(),
  startPage: n.optional(),
  endPage: n.optional(),
  sheets: z.array(z.string()).optional(),
  sections: z
    .array(
      z.looseObject({
        firstLine: n,
        page: n.optional(),
        slide: n.optional(),
        sheet: z.string().optional(),
        ocr: z.boolean().optional(),
      }),
    )
    .optional(),
});

export const resultSchemas = {
  login: z.looseObject({ loggedIn: z.boolean() }),
  list_roots: z.looseObject({ roots: z.array(z.string()), rootUris: z.array(z.string()), readOnly: z.boolean() }),
  get_account_info: z.looseObject({
    configuredRoots: z.array(z.string()),
    readOnly: z.boolean(),
    device: z.string(),
    quota: z.looseObject({}),
    devices: z.array(z.looseObject({})),
    mounts: z.array(z.string()),
  }),
  list_directory: listing,
  list_trash: listing,
  directory_tree: z.looseObject({ path: z.string(), entriesReturned: n, truncated: z.boolean(), tree: entry }),
  get_file_info: entry,
  search_files: z.looseObject({
    path: z.string(),
    totalMatches: n,
    matches: z.array(entry),
    truncated: z.boolean(),
    nextCursor,
  }),
  search_content: z.looseObject({
    path: z.string(),
    query: z.string(),
    filesScanned: n,
    filesSkipped: n,
    candidateFiles: n,
    regexLinesSkipped: n,
    truncated: z.boolean(),
    nextCursor,
    coverage: z.object({
      complete: z.boolean(),
      remainingFiles: n,
      previousGaps: z.boolean(),
      partialFiles: n,
      emptyPages: n,
      readErrors: n,
      listingIncomplete: z.boolean(),
      skipped: z.object({ size: n, unsupported: n, binary: n }),
    }),
    matches: z.array(
      z.looseObject({
        ...source,
        line: n,
        lineKind: z.enum(["source", "extracted"]),
        text: z.string(),
        page: n.optional(),
        slide: n.optional(),
        sheet: z.string().optional(),
      }),
    ),
    errors: z.array(z.object({ path: z.string(), error: z.string() })).optional(),
  }),
  read_file: readSchema,
  read_multiple_files: z.looseObject({
    count: n,
    totalBytesReturned: n,
    totalSourceBytes: n,
    files: z.array(z.union([readSchema, z.object({ path: z.string(), error: z.string() })])),
  }),
  download_to_local: z.looseObject({ remotePath: z.string(), relativePath: z.string(), bytes: n }),
};
