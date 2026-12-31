# Jottacloud agent capabilities

[Setup](../README.md#setup) · [Search coverage](#how-to-interpret-a-search) · [Read limits](#reading-files) · [Editing and recovery](#editing-and-recovery) · [Research](../research/05-full-jottacloud-capabilities.md)

This guide covers version 0.2.0 from npm and the corresponding source build. The JSON examples are the `params` objects for MCP `tools/call`. Substitute a path under a root returned by `list_roots`. The examples use fictional data. The agent tools return `structuredContent` and legacy JSON text. Use one representation, check `isError` first and inspect all content blocks for images or resource links.

## Which tools are available

Check `tools/list` on the connected server. A client can hide app-only tools or omit support for resources and prompts.

| Capability | Local stdio | Default HTTP | HTTP with `JOTTACLOUD_HTTP_AGENT_TOOLS=1` |
| --- | --- | --- | --- |
| `browse_files`, `search_browser_files` | Yes | Yes | Yes |
| `preview_file`, `select_file` | App only | App only | App only |
| `list_roots`, `get_account_info` | Includes available account or mount metadata | No | Limited to configured policy and device |
| `list_directory`, `directory_tree`, `get_file_info` | Yes | No | Yes |
| `search_files`, `search_content` | Yes | No | Yes |
| `read_file`, `read_multiple_files` | Yes | No | Yes |
| `jotta:///` resources and path completion | Yes | No | Yes |
| Built-in prompts, `login`, `list_trash` | Yes | No | No |
| `list_file_versions`, `read_file_version`, `get_share_info` | Yes | No | No |
| `index_directory`, `search_index` | Requires a local index directory | No | No |
| `read_file` with `ocr: true` | Requires local OCR helpers | No | No |
| `get_backup_status`, `list_photos` | Separate opt-ins with the local CLI | No | No |
| `download_to_local` | Requires staging | No | No |
| Cloud writes, including `edit_file` | Requires write mode | No | No |
| `upload_from_local` | Requires write mode and staging | No | No |

The local plugin manifests set cloud access to read-only. The [browser and HTTP guide](chatgpt-integration.md) describes preview limits and the separate HTTP connection flow.

### Start with scope

```json
{"name":"list_roots","arguments":{}}
```

- Use `roots` and `rootUris` for navigation. Discovered mounts do not grant access. `readOnly` describes cloud writes and `localStagingEnabled` describes local transfers.
- On stdio, `get_account_info` can return the account name, email, quota, devices, default-device mounts and staging path. HTTP suppresses these details. An empty quota or mount list can mean unavailable metadata.
- The default root is `/Archive`. `/Sync/Notes` or `/@Laptop/Backup` must be allowed before use. The device name comes from the account. Do not include a Jottacloud username in an agent path.
- Use the [one-time sign-in procedure](../README.md#setup). The stdio `login` tool checks the session and returns local setup instructions when signed out. It takes no credentials. Keep credentials outside MCP forms and chat.
- For a known file, call `get_file_info` with `path` for metadata and a `resource_link`. A folder lookup can return all immediate children. Prefer `list_directory` when you need pagination.

## Finding files

Each search covers one subtree. If you omit `path`, `directory_tree` and `search_files` use the first configured root. `search_content` requires a folder path. To cover several roots, run separate searches and report coverage for each one.

For a quick map, start with folders only. Follow a truncated branch by setting `path` to that branch.

```json
{
  "name": "directory_tree",
  "arguments": {"path": "/Archive/Projects", "max_depth": 2, "include_files": false, "exclude": ["node_modules", ".git"]}
}
```

To list one folder, call `list_directory` with `path`. Use `sort_by` set to `name`, `modified` or `size` and optional `sort_order` set to `asc` or `desc`. Name sorting puts folders first. Soft-deleted entries are hidden by default.

To find documents by metadata, combine filters. Each space-separated term must occur somewhere in the path, ignoring case. Set `match_path` to `false` to match filenames alone.

```json
{
  "name": "search_files",
  "arguments": {
    "path": "/Archive/Invoices",
    "query": "2026 supplier",
    "kind": "file",
    "extensions": ["pdf"],
    "modified_after": "2026-01-01T00:00:00Z",
    "sort_by": "modified",
    "sort_order": "desc",
    "limit": 25
  }
}
```

`search_files` also accepts `glob`, `mime_prefix`, `modified_before`, `min_size` and `max_size`. Sizes are bytes. A document's modification date can differ from its invoice date. For dates printed inside a document, search the text.

```json
{
  "name": "search_content",
  "arguments": {
    "path": "/Archive/Invoices/2026",
    "query": "payment due",
    "include_documents": true,
    "extensions": ["md", "pdf", "docx"],
    "max_files": 50,
    "max_file_bytes": 1048576,
    "context_lines": 1
  }
}
```

`search_content` searches one line at a time. A query is a case-insensitive literal by default. Optional controls include `case_sensitive`, restricted `regex`, `glob`, `max_matches` and up to two lines of context on each side. A nonempty `extensions` list replaces the default file selection. Use `include_documents: true` when searching PDF, Office or OpenDocument text. Match lines refer to extracted text and may include generated page or sheet headings. Verify the source before quoting a page number or amount.

### How to interpret a search

| Operation | Default per call | Maximum per call | Continue by |
| --- | --- | --- | --- |
| `list_directory`, `list_trash` | 100 entries | 500 entries | Pass `nextCursor` back as `cursor` |
| `directory_tree` | 3 levels, 200 entries | 8 levels, 1,000 entries | Open a truncated subtree |
| `search_files` | 50 matches | 200 matches | Reuse the filters and pass `cursor` |
| `search_content` | 30 eligible files, 50 matching lines | 100 files, 200 matching lines | Pass `nextCursor` back as `cursor` with the same filters |
| `search_content` text budget | 256 KiB per file | 1 MiB per file | Raise `max_file_bytes` within the limit or read the file separately |

**A zero-match result can be incomplete.** Check the following before reporting that a folder contains no matches.

1. For listings and `search_files`, follow `nextCursor` until absent. These are offsets into the current result set. Keep filters and sort order fixed and restart after a folder changes.
2. For `search_content`, pass the returned `nextCursor` as `cursor` with the same path, query, document setting, filters, context and byte limit. Cursors can resume within a file. Page sizes may change. Keep the same server process. A restart, policy or listing change, expiry after ten minutes or eviction from the 256-entry cursor cache can require starting over.
3. A final page is complete only when `coverage.complete` is true. Check `coverage.skipped` for size, unsupported format and binary counts. Check `partialFiles`, `emptyPages`, `readErrors`, `listingIncomplete` and `previousGaps` inside `coverage`. A gap on an earlier page remains visible on the last page. Keep errors and counts from earlier calls. A retry of the same page may return the same hits.
4. A text file larger than `max_file_bytes` can be skipped entirely. For supported documents the input limit is 10 MiB and the search budget limits extracted text. Check `regexLinesSkipped` too. Regex skips lines longer than 8,192 characters and incomplete final lines.
5. Check `method` and `cached`. A recursive `liststream` response is capped at 8 MiB. If it fails, a folder walk visits up to 200 locations. Search smaller folders separately after an incomplete walk.

The server orders content matches by newest modification date, path and line. Use `lineKind` to distinguish source and extracted lines. Cite `page`, `slide` or `sheet` and `revision` when provided. Stdio hosts that send an MCP progress token can receive file counts for content searches, batches and index scans. Cancellation stops scheduling additional work.

Tree and search calls reuse recursive listings for 60 seconds by default. `refresh: true` bypasses that listing cache. The cache contains metadata. Content continuations refresh the listing to check the snapshot. Repeated scans can download the selected files again.

## Reading files

```json
{"name":"read_file","arguments":{"path":"/Archive/Projects/notes.md","start_line":40,"end_line":65}}
```

```json
{"name":"read_file","arguments":{"path":"/Archive/Invoices/2026/supplier.pdf","start_page":2,"end_page":3}}
```

```json
{"name":"read_file","arguments":{"path":"/Archive/Projects/budget.xlsx","sheet":"Budget"}}
```

| Input | What to expect |
| --- | --- |
| UTF-8 text | `offset` is a zero-based byte position. `max_bytes` caps a read at 512 KiB. Use `head` or `tail` for one end. Resume with the exact `nextOffset`, allowing at least four bytes for a UTF-8 character. |
| Line ranges | Use one-based, inclusive `start_line` and `end_line`. The scan stops at 10 MiB. If `partialLine` is set, resume with `offset: nextOffset` and omit line arguments. When `totalLinesTruncated` is true, the count is a lower bound. |
| PDF, PPTX | Use one-based, inclusive `start_page` and `end_page` for pages or slides. Inspect `startPage`, `endPage`, `totalPages` and `truncated`. A selected subset counts as truncated. Reread the last page alone if its text was cut off. |
| XLSX | `sheet` accepts a name or a one-based index as a string. Inspect `sheets` for available names. An uncached formula can appear as formula text. The server does not calculate formulas. |
| DOCX, ODT, ODS, ODP | Text extraction preserves useful reading order or table fields. It does not reproduce layouts. Page and sheet selectors above apply only to the indicated formats. |
| PNG, JPEG, GIF, WebP | A complete image or available thumbnail can appear as an MCP `image` block alongside metadata. Check `thumbnail`. A partial byte range is unsuitable as a full preview. |
| Other binary or raw reads | Use `extract_text: false` to bypass document extraction and `thumbnail: false` to suppress thumbnail fallback. Check `encoding` before decoding the returned `content`. |

Inline document extraction accepts up to 10 MiB of input and returns up to 512 KiB of UTF-8 text. Archive expansion has separate limits of 500 entries, 4 MiB per entry and 16 MiB total. Check `emptyPages` for PDF pages with no recognized text. See [local OCR](#local-ocr-for-scanned-pdfs). The server does not reconstruct layouts or edit binary Office documents.

### Read several files

```json
{
  "name": "read_multiple_files",
  "arguments": {
    "paths": ["/Archive/Projects/brief.md", "/Archive/Projects/notes.md"],
    "max_bytes_per_file": 65536,
    "total_max_bytes": 262144
  }
}
```

A batch accepts 1–20 paths. Defaults are 64 KiB per file and 256 KiB overall. Both caps can be raised to 512 KiB. The server allocates the remaining budget in request order and stops fetching when it runs out. Short reads leave room for the next file. Partial binary files are skipped. Document extraction can still require a larger download. Compare `totalSourceBytes` for successfully read inputs with `totalBytesReturned`. Check each item in `files` for `error` or `truncated`. Earlier paths consume the budget first. Use individual `read_file` calls for native image blocks, page selection or per-file line ranges.

### Cite and revisit a result

Use the returned `uri` for a private citation such as `jotta:///Archive/Projects/meeting%20notes.md`. `resources/list` includes configured roots. Hosts with completion support can suggest paths. A folder resource returns JSON. A file resource can return text or a blob. Check the resource block’s `_meta.truncated`, `nextOffset`, `endPage` and `revision`. Switch to `read_file` to continue a clipped read. Do not create a public share to cite a private source.

Stdio also offers `find_in_jottacloud` with a required `topic`, `summarize_folder` and `recent_changes` with optional `days` as a string (default `"7"`). All accept an optional `path`. The last prompt uses modification dates and cannot reconstruct deleted or intermediate versions.

## History and existing shares

- Use `list_file_versions` with `path` and select a `revision` from `versions`. Call `read_file_version` with that path and integer revision. The server checks the full download against the reported length and MD5 before returning a bounded read. Missing checksums, incomplete revisions, mismatches and inputs over 10 MiB are rejected. Cite the revision separately from the current file URI. These tools never restore or replace a file.
- `get_share_info` checks existing public link metadata on a file or folder. It returns `shared` without revealing a link by default. Set `include_link: true` only when the user requests the existing URL. An absent link does not rule out invitations or other kinds of access.

These stdio tools use unofficial JFS responses. Historical availability can vary by mount. See the [verification notes](../research/05-full-jottacloud-capabilities.md#live-verification-boundaries).

## Optional local tools

These features run on the stdio host, including locally installed plugins that inherit the corresponding settings. HTTP clients cannot invoke them. Cloud read-only mode still permits local index writes when configured.

### Search a private index

1. Set `JOTTACLOUD_INDEX_DIR` to a dedicated absolute directory outside the repository and staging. Use Node 22.20+ or 24.12+ with `node:sqlite` and FTS5. Paths and metadata are indexed by default. `JOTTACLOUD_INDEX_TEXT=1` also saves up to 256 KiB of text per supported file. The SQLite database contains readable private data. Protect the directory and its backups.
2. Call `index_directory` with the exact allowed folder in `path`. Follow `nextCursor` with the same folder. `max_files` accepts 1–100, defaulting to 100 for metadata and 30 with text. A byte budget can end the page earlier. Only complete listings can remove absent files. A repeat scan reuses unchanged entries when version metadata is available.
3. Call `search_index` with the same `path` and a `query` of 1–16 literal terms. All terms must match. Follow `nextCursor` for more results. The default `limit` is 20, maximum 50. Word search uses `unicode61`. For partial filenames or identifiers, set `JOTTACLOUD_INDEX_TOKENIZER=trigram` and rebuild. Each substring term needs at least three characters.
4. Inspect `lastCompleteScan`, `scanComplete`, `partial`, `errors` and `stale`. Each result is checked against current metadata. Changed or inaccessible matches are withheld. Refresh with `index_directory` to discover new files. A completed scan does not imply every document was extractable. Reopen a source with `read_file` before quoting it.

The index is local to a token store. On the next authorized index operation, a change of account, device, roots, extractor version, text setting or tokenizer invalidates the old cache and requires a rebuild. No background process runs. Disabling the directory setting leaves the existing database on disk.

### Local OCR for scanned PDFs

Set `JOTTACLOUD_OCR_DIR` to the absolute directory containing [Poppler's pdftoppm](https://manpages.debian.org/stable/poppler-utils/pdftoppm.1.en.html) and [Tesseract](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html). Choose installed languages with `JOTTACLOUD_OCR_LANGUAGES`, for example `nor+eng`.

Call `read_file` with `ocr: true` and an optional page range. Pages with embedded text keep that text. Up to ten pages without text are rendered and recognized per call. Continue with `start_page` after the last returned page. OCR results have an `[OCR]` label and `sections[].ocr`. Verify important numbers visually. The helpers use pipes and each subprocess has a 30-second timeout. No cloud file is modified. Searches and indexing use native extraction only.

### Local backup status and photo browsing

Configure `JOTTACLOUD_CLI` with the absolute path to an existing, signed-in `jotta-cli` executable. **The CLI has its own account and permissions.** Verify the daemon's account on the host first. The normal file roots do not grant CLI access.

- `JOTTACLOUD_CLI_STATUS=1` enables `get_backup_status`. It returns selected status fields and aggregate counters. `recognized: false` means the response had no recognized fields. Missing values do not establish that backups are healthy.
- `JOTTACLOUD_PHOTO_ROOTS` enables `list_photos` for a separate comma-separated allowlist, for example `Photos/Timeline/2026,Photos/Albums/Receipts`. Omit `path` to discover roots. Supply one of those paths or a descendant to get CLI listing lines. Use `cursor` and `limit` to page through them. Choose a smaller folder if the full listing exceeds 1 MiB.

The adapter issues only `status --json` and `ls`. It cannot download a photo, change daemon settings or search photos by visual similarity.

## Editing and recovery

These operations require a writable stdio server (`JOTTACLOUD_READ_ONLY=0`). Even a dry run requires the edit tool to be enabled. Omitting `dry_run` applies the edit.

```json
{
  "name": "edit_file",
  "arguments": {
    "path": "/Archive/Projects/brief.md",
    "edits": [{"old_text": "Review on Monday", "new_text": "Review on Tuesday"}],
    "dry_run": true
  }
}
```

1. Read the file. For a preview, use `dry_run: true` and inspect `diff`, `replacements` and `oldMd5`. Set `expected_md5` to the read result's `md5` to reject an outdated preview.
2. To apply an authorized change, send the same edits with `expected_md5` set to the preview's `oldMd5` and `dry_run: false`. On a conflict, reread the file and review the new diff. Avoid an unconditional overwrite.
3. Verify the saved content or compare the returned `newMd5` with current metadata. Writers sharing a local token store take turns. Another application can still write after the final check.

| Tool | Behavior |
| --- | --- |
| `edit_file` | Requires a complete UTF-8 source up to 512 KiB. Applies 1–50 ordered replacements. Each target must be unique unless `replace_all` is true. Saving requires a verifiable original checksum. |
| `write_file` | Creates UTF-8 or base64 content. The decoded write limit is 4 MiB, also applied to edited output. Replacing an existing file requires a matching `expected_md5` or explicit `overwrite: true`. |
| `create_directory` | Creates missing parent folders under an allowed root. |
| `copy_file`, `move_file` | Take `from` and `to` for a file or folder. Identical and overlapping paths are rejected. |
| `delete_file` | Moves an item to trash only with `confirm: true`. There is no permanent-delete tool. |
| `restore_file` | Use `list_trash` to identify the source under `/Trash` and choose a destination under an allowed root. |
| `create_share_link`, `revoke_share_link` | Enable or disable public file or folder sharing. Treat returned links as access-bearing information. Folder invitations have no dedicated tool. |

**Prefer a new destination.** For copy, move and restore, `overwrite: true` trashes an existing destination before transferring the source. A failure between those requests can require manual recovery from trash.

## Local transfers

Set `JOTTACLOUD_LOCAL_DIR` to a dedicated directory on the server machine. Use paths relative to that directory. Paths escaping the directory and symlink components are rejected. The default limit is 100 MiB per transfer, configurable with `JOTTACLOUD_LOCAL_MAX_BYTES`.

- `download_to_local` takes `remote_path` and optional `local_path`. It writes to disk even with cloud writes disabled. The default local path mirrors the remote path. Replacing a local file requires `overwrite: true`. Available size and checksum metadata are verified before replacement.
- `upload_from_local` additionally requires cloud writes. Supply `local_path` and `remote_path`. The server hashes the source, supports deduplication and uses a resume position when the service supplies one. A matching `expected_md5` can guard a remote replacement.

Neither tool is available over HTTP. Use a separate read to verify important transfers. Do not expose an entire home directory as staging.
