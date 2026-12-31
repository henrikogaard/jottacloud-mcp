# Jottacloud capabilities for agents

Reviewed 2026-12-31 against the source merged in [PR #8](https://github.com/henrikogaard/jottacloud-mcp/pull/8). See the [agent guide](../docs/agent-capabilities.md) for available tools and the [HTTP guide](../docs/chatgpt-integration.md) for the narrower remote permissions. The enhancements below are proposals.

## Recommendation

**Make content search resumable first.** A search of 120 synthetic notes missed the only match even at the 100-file maximum. A cursor would let an agent cover a folder without guessing how to split it. Add explicit reasons for skipped files alongside the cursor. These changes can improve coverage without storing private document text on disk.

Before the next release, address the sign-in prompt and verify what users actually install. Then reduce unnecessary downloads, make tool results easier to consume and measure whether a persistent index is worth its storage and privacy costs.

## What the current limits mean

The following checks used an in-memory MCP client and the real server, search code and Jottacloud client with synthetic JFS responses. Request counts measure client behavior in this fixture. They do not predict network latency or service throughput.

| Check | Observed result | Consequence for the agent |
| --- | --- | --- |
| Search 120 Markdown notes with one hit in the oldest file | Default scan read 30 files. Setting `max_files` to 100 read 100. Both returned zero matches, `truncated: true` and no cursor. | A broader request can keep missing the same file. Searching just its 30-file folder found the match. |
| Repeat the default scan within the cache lifetime | Listing requests dropped from one to zero. Both scans still made 30 metadata and 30 file-body requests. | The listing cache helps navigation. Repeated text searches still pay for file reads. |
| Search a 300 KiB Markdown file with the match at the start | The default 256 KiB ceiling yielded `filesSkipped: 1`, `filesScanned: 0` and `truncated: false`. Setting `max_file_bytes` to 1 MiB found the match. | Check skipped files even when the result looks complete. |
| Batch-read four 16-byte notes with a 16-byte total limit | Four metadata calls and four body downloads returned 64 bytes to the server. Only 16 bytes reached the result, with three budget errors. | The response budget does not cap upstream traffic. Put the most useful paths first. |

**Reproduce the checks offline.** Connect the server over `InMemoryTransport` as in the [agent tool tests](../test/agent-tools.test.ts). Mock `fetch` below [JottaClient](../src/jotta/client.ts) and count recursive listings, file metadata and binary reads separately. Put 30 notes in each of four sibling folders with distinct modification dates, oldest group first. Pad each note to 16 ASCII bytes, with `puffin` in just the oldest and `harbor` in the rest. Search for `puffin` at the parent and in the oldest group. Use a separate folder for the 300 KiB file. For the batch set both `max_bytes_per_file` and `total_max_bytes` to 16.

## Priorities and acceptance checks

### Before the next release

- **Keep credentials outside MCP forms.** [The current login helper](../src/login.ts) can request a personal login token in a form. The [MCP elicitation specification](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) prohibits collecting credentials in form mode. Prefer the existing [one-time CLI login](../README.md#setup). Change the signed-out tool to return setup instructions or use URL mode for a separate sign-in flow. Test hosts with and without elicitation and verify that no prompt, tool argument or error contains a credential.
- **Check the package users receive.** The [npm 0.1.1 archive](https://registry.npmjs.org/@henrikogard/jottacloud-mcp/-/jottacloud-mcp-0.1.1.tgz) lacks seven agent tools in the merged source, which still reports `0.1.1`. Compare `tools/list` from a clean installation of a packed candidate with the source in default, writable and staging modes. Verify the bundled browser, plugin packages and documentation links from outside the checkout. Keep release approval separate.

### 1. Continue a search without losing matches

[Content search](../src/search.ts) selects the newest eligible files and scans up to four at a time. Give results a deterministic order by modification time, path and line before issuing a continuation cursor. Bind the cursor to the account, allowed roots, filters and listing snapshot. Resume within a file when the match limit cuts a file in two. Expire stale cursors with a clear restart instruction.

Return separate counts for size exclusions, unsupported formats, read errors, incomplete listings and unfinished scans. Preserve the per-call byte limits. The 120-note fixture should return the oldest match exactly once across pages. Also test tied dates, a file with more matches than one page, changed roots and a listing that stops early.

### 2. Spend the read budget before scheduling more work

[Batch reads](../src/create-server.ts) fetch files concurrently before allocating the result budget. Reserve bytes in caller order and release unused capacity when a file is short or fails. With known 16-byte files and a 16-byte budget, one successful body should suffice. Preserve per-file errors, binary integrity and UTF-8 boundaries. Track input bytes separately for document extraction.

For long scans, honor client [progress requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/progress) and propagate [cancellation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation) to pending reads where the negotiated protocol and transport support it. Verify that cancelled calls stop scheduling files and that progress reports counts without exposing private paths.

### 3. Make results easier for agents to verify

Most agent tools return serialized JSON in a text block. The [browser tools](../src/browser-tools.ts) already use structured results. Add [MCP output schemas and structured content](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) to discovery, search and read tools, keeping the text representation for older hosts. Test that the two representations agree and that HTTP still withholds account details.

Return the private URI, revision when available and exact line, page, slide or sheet for each excerpt. Label extracted-text line numbers separately from source page numbers. Make clipped resource reads detectable so a client can switch to `read_file` for continuation. Check a multipage PDF, a workbook with two sheets and a partial UTF-8 line.

### 4. Benchmark an optional local index

If repeated scans remain expensive, prototype [SQLite FTS5](https://www.sqlite.org/fts5.html) for lexical ranking and snippets. Compare word and trigram tokenization on Norwegian names, partial filenames and invoice identifiers. Measure indexing time, disk use, bytes downloaded, query latency, recall and update lag against a complete paged scan.

Start with user-selected subtrees. Keep extracted text opt-in and store it outside the workspace. Partition by account, device and roots. Track revision, extractor version and last complete scan. Recheck access before returning excerpts and remove inaccessible records after scope changes. Never infer deletion from a partial listing. Expose stale or missing coverage to callers. Snapshot differences cannot reconstruct every intermediate change.

## Other product opportunities

- **Scanned PDFs.** Offer opt-in local OCR for pages without usable text. [OCRmyPDF's sidecar](https://ocrmypdf.readthedocs.io/en/latest/cookbook.html) omits existing digital text. Merge page-by-page with native extraction, mark OCR output and test mixed Norwegian and English documents without modifying the source.
- **Version history.** Jottacloud [documents up to five versions for synced files](https://docs.jottacloud.com/en/articles/1394144-the-difference-between-the-backup-and-sync-folders). Validate a read-only revision listing and one historical read before promising restore or the same retention on other mounts.
- **Existing shares.** Start by reporting whether an allowed item already has a link. Reveal an access-bearing URL only when explicitly requested. Jottacloud [supports folder links across Sync, Backup and Archive](https://docs.jottacloud.com/en/articles/1292948-how-do-i-share-a-folder), while invitation-based folder access is limited to Sync. Test those workflows separately.
- **Backup and photos.** Evaluate the [official CLI](#official-cli-and-private-interfaces) for read-only status and scoped photo browsing. [AI photo search](https://docs.jottacloud.com/en/articles/7262803-ai-powered-photo-search) is a documented user feature. A supported agent interface for it remains unverified.

## Capability map

| Capability | What agents can use now | Remaining work |
| --- | --- | --- |
| Archive, Sync and backup files | List, read, search and navigate configured paths such as `/Archive` and `/@Laptop/Backup`. On stdio, `get_account_info` reports available devices, mounts and quota. | Check mount discovery and access on each extra device. Backup-file access does not configure backups. |
| Text and documents | Byte and line reads, batch reads, PDF and PowerPoint page ranges, DOCX, XLSX and ODF extraction. | OCR for image-only pages. Expose any new preview support separately in the browser. |
| Pictures | Native MCP image blocks and a bounded thumbnail fallback for oversized raster images. | Verify format-specific previews before promising HEIC or RAW support. EXIF and location extraction would need explicit scope. |
| File and content search | Cached recursive listings, path and metadata filters, directory trees and bounded content search. | Add resumable scans and explain skipped files. Benchmark an optional index for large roots. |
| Upload and editing | Opt-in stdio writes, text edits, checksum preconditions, local staging, deduplication and resume. | Preserve modification times and test interruptions. Another client may write after the last metadata check. |
| Trash and recovery | Stdio can list trash. Opt-in write tools soft-delete and restore by moving items to an allowed destination. | Verify cross-mount restore with disposable data and explicit authorization. Keep purge outside the tool set. |
| Public links | File share and revoke tools use JFS. | Parse folder share metadata and test the returned link format before advertising folder links. Password and expiry controls remain unverified. |
| Versions and special views | File metadata includes a current revision when available. | Verify historical reads and the response shapes for `/Latest`, `/Links` and `/Shared` before adding dedicated tools. |
| Photos, albums and AI search | Agents can inspect individual images in allowed file roots. | Test CLI access to timeline and albums. AI photo search has no verified integration here. |
| Backup and Sync control | File operations stay separate from daemon configuration. | Consider a local read-only status adapter first. Any later control actions need independent write authorization. |
| Change tracking | Modification-time filters and explicit cache refresh. | Snapshot comparisons can report observed differences. They cannot guarantee a complete event history. |

## Evidence and implementation constraints

### File access, listings and sharing

The [rclone Jottacloud backend](https://rclone.org/jottacloud/) and its [recursive listing code](https://github.com/rclone/rclone/blob/master/backend/jottacloud/jottacloud.go#L1142-L1239) illustrate the distinction between the device, mount and file path. `?mode=liststream` can represent empty folders by path alone. Files supply a parent path and a filename. Populated parent folders may need to be inferred. Preserve explicit device prefixes and filter deleted subtrees before deriving parents.

This server caps XML responses at 8 MiB and uses a bounded walk when listing fails. That cap is local. The in-memory cache belongs to each server process. Successful writes invalidate local listings. Processes that share the token directory also check for lock-directory changes. Use explicit refresh for changes from other clients or on filesystems with coarse timestamps. File reads use `?mode=bin`, and thumbnails use `?mode=thumb`. The [mifi client](https://github.com/mifi/jotta) provides additional examples.

[Published JottaFS sharing tests](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md#public-share-links-checked-2026-11-24) report that ordinary JFS `?mode=enableShare` and `?mode=disableShare` work on files and folders. A plain metadata read can return `publicSharePath` for an existing share. A folder implementation should preserve that field and build the web link against the Jottacloud web origin. The download URL derived from `publicURI` serves a different purpose. Enabling and disabling shares change access even though the requests use GET. Both are excluded from a read-only smoke test.

The [jafs client](https://github.com/albertony/jafs) provides leads on revisions, special mounts and hash-based copy. Confirm the actual revision selector and access rules before offering historical downloads or a restore fallback. No special mount should automatically broaden a configured root.

### Uploads and simultaneous edits

The client hashes the entire source and calls `files/v1/allocate`. An allocation can finish immediately when content already exists. Otherwise the client uses the upload URL and server-provided resume position. The local staging limit defaults to 100 MiB and is configurable.

[JottaFS upload experiments](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) distinguish an interrupted stream from an intentionally short request. Reallocating after interruption can yield a resume position. Submitting a partial body as a complete request produced HTTP 421. The client's bounded retry for HTTP 420 does not establish support for arbitrary multipart uploads. Validate progress, resumption, checksums and the final remote revision before increasing transfer limits.

The local write lock coordinates processes using the same token store. Rechecking `expected_md5` reduces stale writes. Atomic compare-and-swap across unrelated clients remains unverified. A transfer with `overwrite=true` also has separate trash and transfer steps. The destination may need recovery if the second step fails.

### Official CLI and private interfaces

The [official CLI documentation](https://docs.jottacloud.com/en/collections/178055-our-command-line-tool) and [release notes](https://docs.jottacloud.com/en/articles/1461561-release-notes-for-jottacloud-cli) describe `jotta-cli status --json`, backup management and [photo downloads](https://docs.jottacloud.com/en/articles/2750360-downloading-using-jottacloud-cli). Use `Photos/Timeline` or supported album paths under `Photos/Albums` instead of downloading the Photos root. Check the installed CLI's version, help and account before relying on command output. The daemon may use a different account from the MCP token store.

[JottaFS research into internal services](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) describes device, file, customer and content-location services. That evidence does not establish a supported integration contract. Prefer documented CLI behavior where it covers an agent's task.

## Live verification boundaries

The earlier [read-only smoke test](../test/live.test.ts) exercised sign-in, mounts, a listing, metadata search and a shallow tree on an authorized Archive root. It did not validate document contents, other devices, revision reads, links or a ChatGPT session. The experiments above used synthetic files exclusively.

Verify special views, an existing share and historical reads only with an authorized set of test items. Keep personal paths, links and file bytes out of logs and fixtures. Test interrupted uploads, link changes, restore and transfer recovery separately with explicit permission and disposable data. None belongs in the metadata smoke test.
