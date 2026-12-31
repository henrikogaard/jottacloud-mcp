import { continuation, listingFingerprint, StaleCursorError, textFingerprint, type Operation } from "./operations.js";
import type { AppConfig } from "./config.js";
import type { JottaClient } from "./jotta/client.js";
import { assertAllowedPath, fileUri } from "./jotta/paths.js";
import type { JfsEntry } from "./jotta/xml.js";
import { detectDocumentFormat } from "./extract.js";
import { isTextMime, readFilePayload } from "./read-file.js";

export type SortField = "name" | "modified" | "size";
export type SearchSortField = "relevance" | SortField;
export type SortOrder = "asc" | "desc";

export type EnrichedEntry = JfsEntry & { uri: string };

export type TreeNode = {
  kind: "file" | "folder";
  name: string;
  path: string;
  uri: string;
  size?: number;
  modified?: string;
  mime?: string;
  children?: TreeNode[];
  childCount?: number;
  truncated?: boolean;
};

export type SearchClient = Pick<
  JottaClient,
  "getNode" | "liststream" | "readBytes" | "extraRootsFor"
> &
  Partial<Pick<JottaClient, "liststreamCached" | "readThumbnail" | "getUsername">>;

const MAX_GLOB_LENGTH = 256;
const MAX_BRACE_ALTS = 16;
const MAX_REGEX_LENGTH = 128;
const MAX_REGEX_LINE_CHARS = 8_192;
const MAX_EXCERPT_CHARS = 400;

const DEFAULT_TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "mdx",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "tsx",
  "jsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "sh",
  "bash",
  "zsh",
  "sql",
  "log",
  "env",
  "org",
  "tex",
  "rst",
]);

export function enrichEntry(entry: JfsEntry): EnrichedEntry {
  // Public URLs grant access. They belong only in explicit share tools.
  const { publicURI, publicSharePath, shareUrl, ...safe } = entry;
  return { ...safe, uri: fileUri(entry.path) };
}

export function extensionOf(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

function parseEpoch(raw?: string): number {
  if (!raw) return 0;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

export function sortEntries<T extends Pick<JfsEntry, "kind" | "name" | "modified" | "size">>(
  entries: T[],
  sortBy: SortField = "name",
  sortOrder?: SortOrder,
): T[] {
  const copy = [...entries];
  const dir = sortOrder ? (sortOrder === "asc" ? 1 : -1) : sortBy === "name" ? 1 : -1;

  copy.sort((a, b) => {
    if (sortBy === "name") {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) * dir;
    }
    if (sortBy === "modified") {
      const diff = (parseEpoch(a.modified) - parseEpoch(b.modified)) * dir;
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    }
    const diff = ((a.size ?? 0) - (b.size ?? 0)) * dir;
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return copy;
}

/**
 * Guaranteed polynomial-time (non-backtracking) glob matcher supporting `*`, `**`, `?`,
 * and single-level `{a,b}` brace alternation. Patterns without `/` match the basename.
 */
export function compileGlob(pattern: string): (path: string, name: string) => boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return () => true;
  if (trimmed.length > MAX_GLOB_LENGTH) {
    throw new Error(`Glob pattern exceeds ${MAX_GLOB_LENGTH} character limit`);
  }

  const expanded = expandSingleBraces(trimmed.toLowerCase());
  const matchBasename = !trimmed.includes("/");
  const compiled = expanded.map((pat) => {
    const clean = pat.startsWith("/") ? pat.slice(1) : pat;
    return clean.split("/").filter((s, idx, arr) => !(s === "**" && arr[idx - 1] === "**"));
  });

  return (path: string, name: string) => {
    if (matchBasename) {
      const target = name.toLowerCase();
      return compiled.some((segs) => segs.length === 1 && matchSegment(segs[0]!, target));
    }
    const normalized = (path.startsWith("/") ? path.slice(1) : path).toLowerCase();
    const pathSegs = normalized.split("/").filter(Boolean);
    return compiled.some((patSegs) => matchSegments(patSegs, pathSegs));
  };
}

function expandSingleBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const alts = pattern.slice(open + 1, close).split(",").slice(0, MAX_BRACE_ALTS);
  return alts.map((alt) => `${prefix}${alt}${suffix}`);
}

/** O(P * S) two-pointer wildcard matcher for a single path segment (`*` and `?`). */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let s = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (s < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[s])) {
      p += 1;
      s += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/** O(P * S) DP segment matcher supporting `**` across zero or more directories. */
function matchSegments(patSegs: string[], pathSegs: string[]): boolean {
  const m = patSegs.length;
  const n = pathSegs.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let i = 1; i <= m; i++) {
    curr.fill(0);
    const pat = patSegs[i - 1]!;
    if (pat === "**") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j]! || curr[j - 1]! ? 1 : 0;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && matchSegment(pat, pathSegs[j - 1]!)) {
          curr[j] = 1;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] === 1;
}

function isWithinSubtree(entryPath: string, startPath: string, roots: string[]): boolean {
  try {
    const normalized = assertAllowedPath(entryPath, roots);
    return entryPath === normalized && normalized.startsWith(`${startPath}/`);
  } catch {
    return false;
  }
}

// JFS can omit populated folders from liststream. Infer ancestors inside the
// requested subtree before filtering on kind, retaining explicit folder metadata.
function withParentFolders(entries: JfsEntry[], start: string, maxDepth = Infinity): JfsEntry[] {
  const folders = new Map<string, JfsEntry>();
  const files: JfsEntry[] = [];
  for (const entry of entries) {
    const parts = entry.path.slice(start.length + 1).split("/");
    let path = start;
    for (let i = 0; i < parts.length - 1 && i < maxDepth; i++) {
      const name = parts[i]!;
      path += `/${name}`;
      if (!folders.has(path)) folders.set(path, { kind: "folder", name, path });
    }
    if (parts.length > maxDepth) continue;
    if (entry.kind === "folder") folders.set(entry.path, entry);
    else files.push(entry);
  }
  return [...folders.values(), ...files];
}

export async function collectSubtree(
  client: SearchClient,
  config: AppConfig,
  startInput: string,
  extraRoots: string[] = [],
  opts: {
    refresh?: boolean;
    signal?: AbortSignal;
    includeDeleted?: boolean;
    maxDepth?: number;
    exclude?: string[];
  } = {},
): Promise<{
  start: string;
  entries: JfsEntry[];
  method: "liststream" | "walk";
  cached: boolean;
  truncated: boolean;
}> {
  const allowedRoots = extraRoots.length ? [...config.roots, ...extraRoots] : config.roots;
  const start = assertAllowedPath(startInput, allowedRoots);
  const excludeMatchers = (opts.exclude ?? []).map((p) => compileGlob(p));
  const included = (entry: JfsEntry) =>
    !excludeMatchers.some((fn) => fn(entry.path.slice(start.length + 1), entry.name));
  const filterEntry = (entry: JfsEntry): boolean => {
    if (!opts.includeDeleted && entry.deleted) return false;
    return isWithinSubtree(entry.path, start, allowedRoots);
  };

  try {
    opts.signal?.throwIfAborted();
    const loaded = client.liststreamCached
      ? await client.liststreamCached(start, extraRoots, { refresh: opts.refresh, signal: opts.signal })
      : { entries: await client.liststream(start, extraRoots), cached: false };
    const deletedFolders = new Set(
      opts.includeDeleted ? [] : loaded.entries.filter((e) => e.kind === "folder" && e.deleted).map((e) => e.path),
    );
    const visible = loaded.entries.filter((entry) => {
      if (!filterEntry(entry)) return false;
      if (deletedFolders.size) {
        // Some descendants have no deletion flag of their own.
        for (let end = entry.path.lastIndexOf("/"); end >= start.length; end = entry.path.lastIndexOf("/", end - 1)) {
          if (deletedFolders.has(entry.path.slice(0, end))) return false;
        }
      }
      return true;
    });
    const entries = withParentFolders(visible, start, opts.maxDepth);
    return {
      start,
      entries: excludeMatchers.length ? entries.filter(included) : entries,
      method: "liststream",
      cached: loaded.cached,
      truncated: false,
    };
  } catch {
    const entries: JfsEntry[] = [];
    const queue: { path: string; depth: number }[] = [{ path: start, depth: 0 }];
    let visits = 0;
    let truncated = false;

    while (queue.length > 0) {
      opts.signal?.throwIfAborted();
      if (visits >= config.limits.searchMaxVisits) {
        truncated = true;
        break;
      }
      const { path: current, depth } = queue.shift()!;
      visits += 1;
      const node = await client.getNode(current, extraRoots, opts.signal);
      if (node.kind === "file") {
        if (filterEntry(node)) entries.push(node);
        continue;
      }
      const children = [...node.folders, ...node.files].filter((entry) => filterEntry(entry) && included(entry));
      entries.push(...children);
      if (opts.maxDepth === undefined || depth + 1 < opts.maxDepth) {
        for (const child of children) {
          if (child.kind === "folder") {
            queue.push({ path: child.path, depth: depth + 1 });
          }
        }
      }
    }

    return { start, entries, method: "walk", cached: false, truncated };
  }
}

export type SearchFilesOptions = Operation & {
  query?: string;
  path?: string;
  glob?: string;
  match_path?: boolean;
  kind?: "file" | "folder" | "all";
  extensions?: string[];
  mime_prefix?: string;
  modified_after?: string;
  modified_before?: string;
  min_size?: number;
  max_size?: number;
  include_deleted?: boolean;
  sort_by?: SearchSortField;
  sort_order?: SortOrder;
  limit?: number;
  cursor?: string;
  refresh?: boolean;
};

export async function searchFiles(
  client: SearchClient,
  config: AppConfig,
  opts: SearchFilesOptions,
) {
  const startInput = opts.path ?? config.roots[0]!;
  const { start, entries, method, cached, truncated: sourceTruncated } = await collectSubtree(
    client,
    config,
    startInput,
    [],
    { refresh: opts.refresh, signal: opts.signal, includeDeleted: opts.include_deleted },
  );

  const tokens = (opts.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const matchPath = opts.match_path !== false;
  const globMatcher = opts.glob ? compileGlob(opts.glob) : undefined;
  const extSet =
    opts.extensions && opts.extensions.length > 0
      ? new Set(opts.extensions.map((e) => e.replace(/^\./, "").toLowerCase()))
      : undefined;
  const mimePrefix = opts.mime_prefix?.toLowerCase();
  const afterMs = opts.modified_after ? Date.parse(opts.modified_after) : undefined;
  const beforeMs = opts.modified_before ? Date.parse(opts.modified_before) : undefined;
  if (opts.modified_after && !Number.isFinite(afterMs)) {
    throw new Error(`Invalid modified_after timestamp: ${opts.modified_after}`);
  }
  if (opts.modified_before && !Number.isFinite(beforeMs)) {
    throw new Error(`Invalid modified_before timestamp: ${opts.modified_before}`);
  }

  const scored: { entry: JfsEntry; score: number }[] = [];
  for (const entry of entries) {
    if (opts.kind && opts.kind !== "all" && entry.kind !== opts.kind) continue;

    if (extSet) {
      if (entry.kind !== "file" || !extSet.has(extensionOf(entry.name))) continue;
    }

    if (mimePrefix) {
      if (!entry.mime?.toLowerCase().startsWith(mimePrefix)) continue;
    }

    if (opts.min_size !== undefined && (entry.size ?? -1) < opts.min_size) continue;
    if (opts.max_size !== undefined && (entry.size ?? Number.POSITIVE_INFINITY) > opts.max_size) continue;

    if (afterMs !== undefined || beforeMs !== undefined) {
      const mtime = parseEpoch(entry.modified);
      if (mtime === 0) continue;
      if (afterMs !== undefined && mtime < afterMs) continue;
      if (beforeMs !== undefined && mtime > beforeMs) continue;
    }

    if (globMatcher) {
      const rel = entry.path.startsWith(`${start}/`) ? entry.path.slice(start.length + 1) : entry.name;
      if (!globMatcher(rel, entry.name) && !globMatcher(entry.path, entry.name)) continue;
    }

    let score = 0;
    if (tokens.length > 0) {
      const lowerName = entry.name.toLowerCase();
      const haystack = matchPath ? entry.path.toLowerCase() : lowerName;
      if (!tokens.every((tok) => haystack.includes(tok))) continue;

      const joined = tokens.join(" ");
      if (lowerName === joined) score = 100;
      else if (lowerName.startsWith(joined)) score = 80;
      else if (lowerName.includes(joined)) score = 60;
      else if (tokens.every((tok) => lowerName.includes(tok))) score = 40;
      else score = 20;
    }

    scored.push({ entry, score });
  }

  const sortBy: SearchSortField = opts.sort_by ?? (tokens.length > 0 ? "relevance" : "modified");
  if (sortBy === "relevance") {
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const mdiff = parseEpoch(b.entry.modified) - parseEpoch(a.entry.modified);
      if (mdiff !== 0) return mdiff;
      return a.entry.name.localeCompare(b.entry.name, undefined, { sensitivity: "base" });
    });
  } else {
    const sortedEntries = sortEntries(
      scored.map((s) => s.entry),
      sortBy,
      opts.sort_order,
    );
    scored.length = 0;
    for (const entry of sortedEntries) scored.push({ entry, score: 0 });
  }

  const limit = Math.min(opts.limit ?? 50, config.limits.searchMaxMatches * 2);
  const startOffset = opts.cursor ? Number.parseInt(opts.cursor, 10) : 0;
  const offset = Number.isFinite(startOffset) && startOffset > 0 ? startOffset : 0;
  const slice = scored.slice(offset, offset + limit).map((s) => enrichEntry(s.entry));
  const next = offset + slice.length;
  const nextCursor = next < scored.length ? String(next) : undefined;

  return {
    query: opts.query,
    path: start,
    method,
    cached,
    totalMatches: scored.length,
    truncated: sourceTruncated || nextCursor !== undefined,
    nextCursor,
    matches: slice,
  };
}

export type DirectoryTreeOptions = Operation & {
  path?: string;
  max_depth?: number;
  max_entries?: number;
  exclude?: string[];
  include_files?: boolean;
  sort_by?: SortField;
  sort_order?: SortOrder;
  refresh?: boolean;
};

export async function buildDirectoryTree(
  client: SearchClient,
  config: AppConfig,
  opts: DirectoryTreeOptions,
) {
  const startInput = opts.path ?? config.roots[0]!;
  const maxDepth = Math.max(1, Math.min(opts.max_depth ?? 3, config.limits.treeMaxDepth));
  const maxEntries = Math.max(1, Math.min(opts.max_entries ?? 200, config.limits.treeMaxEntries));
  const includeFiles = opts.include_files !== false;

  const { start, entries, method, cached, truncated: sourceTruncated } = await collectSubtree(
    client,
    config,
    startInput,
    [],
    // Inspect one additional level so depth-limited folders can report visible children.
    { refresh: opts.refresh, signal: opts.signal, maxDepth: maxDepth + 1, exclude: opts.exclude },
  );

  const childrenByParent = new Map<string, Map<string, JfsEntry>>();

  const rootName = start.split("/").filter(Boolean).pop() ?? start;
  const root: TreeNode = {
    kind: "folder",
    name: rootName,
    path: start,
    uri: fileUri(start),
    children: [],
  };

  for (const entry of entries) {
    if (!includeFiles && entry.kind === "file") continue;
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/"));
    let bucket = childrenByParent.get(parent);
    if (!bucket) {
      bucket = new Map();
      childrenByParent.set(parent, bucket);
    }
    bucket.set(entry.path, entry);
  }

  let emitted = 0;
  let truncated = sourceTruncated;

  const populate = (folderPath: string, depth: number): TreeNode[] => {
    const bucket = childrenByParent.get(folderPath);
    if (!bucket) return [];
    const sorted = sortEntries([...bucket.values()], opts.sort_by ?? "name", opts.sort_order);
    const out: TreeNode[] = [];
    for (const item of sorted) {
      if (emitted >= maxEntries) {
        truncated = true;
        break;
      }
      emitted += 1;
      const node: TreeNode = {
        kind: item.kind,
        name: item.name,
        path: item.path,
        uri: fileUri(item.path),
        size: item.size,
        modified: item.modified,
        mime: item.mime,
      };
      if (item.kind === "folder") {
        const subBucket = childrenByParent.get(item.path);
        const childCount = subBucket?.size ?? 0;
        if (depth < maxDepth) {
          node.children = populate(item.path, depth + 1);
          if (childCount > node.children.length) {
            node.truncated = true;
          }
        } else if (childCount > 0) {
          node.childCount = childCount;
          node.truncated = true;
          truncated = true;
        }
      }
      out.push(node);
    }
    return out;
  };

  root.children = populate(start, 1);

  return {
    path: start,
    method,
    cached,
    maxDepth,
    entriesReturned: emitted,
    truncated,
    tree: root,
  };
}

export type ContentSearchOptions = Operation & {
  cursor?: string;
  query: string;
  path: string;
  regex?: boolean;
  case_sensitive?: boolean;
  glob?: string;
  extensions?: string[];
  include_documents?: boolean;
  max_files?: number;
  max_file_bytes?: number;
  max_matches?: number;
  context_lines?: number;
  refresh?: boolean;
  sanitizeErrors?: boolean;
};

export type ContentMatch = {
  revision?: number;
  lineKind: "source" | "extracted";
  page?: number;
  slide?: number;
  sheet?: string;
  path: string;
  uri: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
};

/** Reject regex constructs prone to catastrophic backtracking (nested quantifiers, backreferences, lookarounds). */
export function assertSafeRegex(pattern: string): void {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex query exceeds ${MAX_REGEX_LENGTH} character limit`);
  }
  if (/\\[1-9]/.test(pattern) || /\(\?[<=!]/.test(pattern)) {
    throw new Error("Backreferences and lookarounds are not permitted in search_content regex");
  }
  // Track group stack to reject any quantified group containing an inner quantifier or alternation.
  const groupStack: { hasQuantifierOrAlt: boolean }[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      continue;
    }
    if (inClass) continue;

    if (ch === "(") {
      groupStack.push({ hasQuantifierOrAlt: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const next = pattern[i + 1];
      const quantified = next === "+" || next === "*" || next === "{";
      if (closed?.hasQuantifierOrAlt && quantified) {
        throw new Error("Unsafe regex: nested quantifiers or quantified alternations are rejected to prevent ReDoS");
      }
      if (quantified && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{" || ch === "|") {
      for (const frame of groupStack) frame.hasQuantifierOrAlt = true;
    }
  }
}

export async function searchContent(
  client: SearchClient,
  config: AppConfig,
  opts: ContentSearchOptions,
) {
  if (!opts.query) throw new Error("Search query is required");

  const matcher = buildLineMatcher(opts.query, Boolean(opts.regex), Boolean(opts.case_sensitive));
  const { start, entries, method, cached, truncated: listTruncated } = await collectSubtree(
    client,
    config,
    opts.path,
    [],
    { refresh: !!opts.cursor || opts.refresh, signal: opts.signal },
  );

  const globMatcher = opts.glob ? compileGlob(opts.glob) : undefined;
  const customExts =
    opts.extensions && opts.extensions.length > 0
      ? new Set(opts.extensions.map((e) => e.replace(/^\./, "").toLowerCase()))
      : undefined;

  const maxFiles = Math.max(1, Math.min(opts.max_files ?? 30, config.limits.contentSearchMaxFiles));
  const maxFileBytes = Math.max(
    1024,
    Math.min(opts.max_file_bytes ?? 256 * 1024, config.limits.contentSearchMaxFileBytes),
  );
  const maxMatches = Math.max(1, Math.min(opts.max_matches ?? 50, 200));
  const contextLines = Math.max(0, Math.min(opts.context_lines ?? 0, 2));

  const candidates: JfsEntry[] = [];
  const skipped = { size: 0, unsupported: 0, binary: 0 };
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (globMatcher) {
      const rel = entry.path.slice(start.length + 1);
      if (!globMatcher(rel, entry.name) && !globMatcher(entry.path, entry.name)) continue;
    }
    const doc = detectDocumentFormat(entry.name, entry.mime);
    if (customExts && !customExts.has(extensionOf(entry.name))) continue;
    if (doc ? !opts.include_documents : !customExts && !isIndexableText(entry)) {
      skipped.unsupported++;
      continue;
    }
    if ((entry.size ?? 0) > (doc ? config.limits.extractMaxBytes : maxFileBytes)) {
      skipped.size++;
      continue;
    }
    candidates.push(entry);
  }
  candidates.sort((a, b) => parseEpoch(b.modified) - parseEpoch(a.modified) || comparePaths(a, b));
  const fingerprint = listingFingerprint([
    "scan", client.getUsername?.(), config.device, config.roots, start, listTruncated, method,
    opts.query, !!opts.regex, !!opts.case_sensitive, opts.glob, [...(customExts ?? [])].sort(),
    !!opts.include_documents, maxFileBytes, contextLines, skipped, !!opts.sanitizeErrors,
  ], candidates);
  const page = continuation(client, fingerprint, opts.cursor);
  const first = page.start.file;
  const stop = Math.min(candidates.length, first + maxFiles);
  const matches: ContentMatch[] = [];
  const errors: { path: string; error: string }[] = [];
  let filesScanned = 0;
  let partialFiles = 0;
  let emptyPages = 0;
  let regexLinesSkipped = 0;
  let nextFile = first;
  let nextLine = 0;
  let contentHash: string | undefined;

  // Process bounded windows in listing order, independent of response timing.
  // Only advance a cursor through rows actually consumed by the caller.
  for (let from = first; from < stop && matches.length < maxMatches; from += 4) {
    opts.signal?.throwIfAborted();
    const batch = candidates.slice(from, Math.min(stop, from + 4));
    const results = await Promise.allSettled(batch.map((file) =>
      readFilePayload(client, config, file.path, {
        max_bytes: maxFileBytes, searchMaxBytes: maxFileBytes, extract_text: !!opts.include_documents,
        signal: opts.signal, thumbnail: false,
      })));
    for (let j = 0; j < results.length && matches.length < maxMatches; j++) {
      opts.signal?.throwIfAborted();
      const file = batch[j]!;
      const result = results[j]!;
      const index = from + j;
      const resumeLine = index === first ? page.start.line : 0;
      nextFile = index + 1;
      await opts.progress?.(nextFile - first, stop - first);
      if (result.status === "rejected") {
        if (resumeLine) throw new StaleCursorError();
        errors.push({ path: file.path, error: opts.sanitizeErrors ? "Unable to read this file."
          : result.reason instanceof Error ? result.reason.message : String(result.reason) });
        continue;
      }
      const payload = result.value;
      if (resumeLine && page.start.contentHash !== textFingerprint(payload.content)) throw new StaleCursorError();
      filesScanned++;
      if (payload.truncated) partialFiles++;
      emptyPages += payload.emptyPages?.length ?? 0;
      if (payload.encoding !== "utf8") {
        skipped.binary++;
        continue;
      }
      const lines = payload.content.split(/\r?\n/);
      let sectionIndex = -1;
      const sections = payload.sections ?? [];
      for (let i = resumeLine; i < lines.length; i++) {
        const rawLine = lines[i]!;
        // Clipping a line can manufacture a match for an end anchor.
        if (opts.regex && (rawLine.length > MAX_REGEX_LINE_CHARS || (payload.truncated && i === lines.length - 1))) {
          regexLinesSkipped++;
          continue;
        }
        const hit = matcher(rawLine);
        if (!hit) continue;
        while (sections[sectionIndex + 1]?.firstLine <= i + 1) sectionIndex++;
        const section = sections[sectionIndex];
        const match: ContentMatch = {
          path: file.path, uri: fileUri(file.path), revision: payload.revision ?? file.revision,
          line: i + 1, lineKind: payload.extractedFrom ? "extracted" : "source",
          page: section?.page, slide: section?.slide, sheet: section?.sheet,
          text: excerpt(rawLine, hit.index, hit.length),
        };
        if (contextLines > 0) {
          match.before = lines.slice(Math.max(0, i - contextLines), i).map(l => excerpt(l));
          match.after = lines.slice(i + 1, i + 1 + contextLines).map(l => excerpt(l));
        }
        matches.push(match);
        if (matches.length === maxMatches) {
          if (i + 1 < lines.length) {
            nextFile = index;
            nextLine = i + 1;
            contentHash = textFingerprint(payload.content);
          }
          break;
        }
      }
    }
  }

  const filesSkipped = skipped.size + skipped.unsupported + skipped.binary;
  const gap = listTruncated || filesSkipped > 0 || partialFiles > 0 || emptyPages > 0 ||
    regexLinesSkipped > 0 || errors.length > 0 || !!page.start.gap;
  const nextCursor = nextFile < candidates.length
    ? page.next({ file: nextFile, line: nextLine, contentHash, gap }) : undefined;
  return {
    query: opts.query, path: start, method, cached, filesScanned, filesSkipped, regexLinesSkipped,
    candidateFiles: candidates.length, nextCursor, truncated: gap || !!nextCursor,
    coverage: {
      skipped, partialFiles, emptyPages, readErrors: errors.length, listingIncomplete: listTruncated,
      remainingFiles: candidates.length - nextFile, previousGaps: !!page.start.gap, complete: !gap && !nextCursor,
    },
    matches, errors: errors.length ? errors : undefined,
  };
}

export function comparePaths(a: JfsEntry, b: JfsEntry) {
  return a.path < b.path ? -1 : a.path === b.path ? 0 : 1;
}

export function isIndexableText(entry: JfsEntry) {
  return DEFAULT_TEXT_EXTENSIONS.has(extensionOf(entry.name)) || isTextMime(entry.mime);
}

function excerpt(line: string, index = 0, length = 0): string {
  if (line.length <= MAX_EXCERPT_CHARS) return line;
  const before = Math.max(0, Math.floor((MAX_EXCERPT_CHARS - length) / 2));
  const start = Math.max(0, Math.min(index - before, line.length - MAX_EXCERPT_CHARS));
  return line.slice(start, start + MAX_EXCERPT_CHARS).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

function buildLineMatcher(query: string, useRegex: boolean, caseSensitive: boolean) {
  if (useRegex) {
    assertSafeRegex(query);
    const flags = caseSensitive ? "" : "i";
    const re = new RegExp(query, flags);
    return (line: string) => {
      const hit = re.exec(line);
      return hit && { index: hit.index, length: hit[0].length };
    };
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  return (line: string) => {
    const haystack = caseSensitive ? line : line.toLowerCase();
    const index = haystack.indexOf(needle);
    if (index < 0) return null;
    if (haystack.length === line.length) return { index, length: needle.length };

    // Lowercasing can expand a character (e.g. İ). Map the hit back to the
    // original string before slicing an excerpt.
    let original = 0;
    let folded = 0;
    for (const char of line) {
      folded += char.toLowerCase().length;
      if (folded > index) break;
      original += char.length;
    }
    return { index: original, length: needle.length };
  };
}
