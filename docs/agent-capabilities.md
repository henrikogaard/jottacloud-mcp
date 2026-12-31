# Jottacloud agent capabilities

[Setup](../README.md#setup) · [Search coverage](#how-to-interpret-a-search) · [Read limits](#reading-files) · [Editing and recovery](#editing-and-recovery) · [Research](../research/05-full-jottacloud-capabilities.md)

This guide covers the source build. The JSON examples are the `params` objects for MCP `tools/call`. Substitute a path under a root returned by `list_roots`. The examples use fictional data. Most agent tools return JSON in a text block. Check `isError` before parsing it and inspect all content blocks for images or resource links.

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
- Use the [one-time sign-in procedure](../README.md#setup). The stdio `login` tool checks an existing session and can request input when signed out. Keep credentials outside MCP forms and chat.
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
| `search_content` | 30 eligible files, 50 matching lines | 100 files, 200 matching lines | Narrow the path, glob or extensions |
| `search_content` text budget | 256 KiB per file | 1 MiB per file | Raise `max_file_bytes` within the limit or read the file separately |

**A zero-match result can be incomplete.** Check the following before reporting that a folder contains no matches.

1. For a paged result, follow `nextCursor` until absent. Keep the same filters and sort order. Cursors are offsets into the current result set, so restart after a folder changes.
2. For content search, compare `filesScanned` with `candidateFiles`. The newest eligible files are selected first. There is no content-search cursor. Repeating a capped request can scan the same files again.
3. Check `filesSkipped` even if `truncated` is false. A text file known to exceed the byte budget can be skipped entirely. For supported documents the input limit is 10 MiB and the search budget limits extracted text.
4. Inspect `errors`, `regexLinesSkipped` and `truncated`. Regex matching skips lines longer than 8,192 characters and incomplete final lines. Use a literal for very long lines. A clipped excerpt can still contain a match.
5. Check `method` and `cached`. A recursive `liststream` response is capped at 8 MiB. If it fails, a folder walk visits up to 200 locations. A truncated walk may miss whole subtrees. Search smaller folders separately.

Tree and search calls reuse recursive listings for 60 seconds by default. `refresh: true` bypasses that listing cache. The cache contains metadata. A repeated content search can still download the selected files again.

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

Inline document extraction accepts up to 10 MiB of input and returns up to 512 KiB of UTF-8 text. Archive expansion has separate limits of 500 entries, 4 MiB per entry and 16 MiB total. Scanned pages may contain no extractable text. OCR, layout reconstruction and editing binary Office documents are outside these tools.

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

A batch accepts 1–20 paths. Defaults are 64 KiB per file and 256 KiB overall. Both caps can be raised to 512 KiB. The shared budget limits returned content, so network reads can exceed it. Check each item in `files` for `error` or `truncated`. Earlier paths consume the budget first. Use individual `read_file` calls for native image blocks, page selection or per-file line ranges.

### Cite and revisit a result

Use the returned `uri` for a private citation such as `jotta:///Archive/Projects/meeting%20notes.md`. `resources/list` includes configured roots. Hosts with completion support can suggest paths. A folder resource returns JSON. A file resource can return text or a blob. Prefer `read_file` when you need truncation flags or a continuation offset. Do not create a public share to cite a private source.

Stdio also offers `find_in_jottacloud` with a required `topic`, `summarize_folder` and `recent_changes` with optional `days` as a string (default `"7"`). All accept an optional `path`. The last prompt uses modification dates and cannot reconstruct deleted or intermediate versions.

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
| `create_share_link`, `revoke_share_link` | Enable or disable public file sharing. Treat returned links as access-bearing information. Folder invitations have no dedicated tool. |

**Prefer a new destination.** For copy, move and restore, `overwrite: true` trashes an existing destination before transferring the source. A failure between those requests can require manual recovery from trash.

## Local transfers

Set `JOTTACLOUD_LOCAL_DIR` to a dedicated directory on the server machine. Use paths relative to that directory. Paths escaping the directory and symlink components are rejected. The default limit is 100 MiB per transfer, configurable with `JOTTACLOUD_LOCAL_MAX_BYTES`.

- `download_to_local` takes `remote_path` and optional `local_path`. It writes to disk even with cloud writes disabled. The default local path mirrors the remote path. Replacing a local file requires `overwrite: true`. Available size and checksum metadata are verified before replacement.
- `upload_from_local` additionally requires cloud writes. Supply `local_path` and `remote_path`. The server hashes the source, supports deduplication and uses a resume position when the service supplies one. A matching `expected_md5` can guard a remote replacement.

Neither tool is available over HTTP. Use a separate read to verify important transfers. Do not expose an entire home directory as staging.
