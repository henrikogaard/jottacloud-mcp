# Jottacloud capabilities for agents

Research reviewed on 2026-12-31. This assessment describes the source branch. A feature marked implemented has code and local tests. Live service behavior, especially for unpublished interfaces, needs separate verification.

## Recommendation

Keep the remote file tools as the default. Use the existing read-only tools to find, read and summarize files under configured roots. For large libraries, prototype a local SQLite index and measure coverage and freshness. For backup status and photo downloads, evaluate the official CLI on a machine that already runs it.

The sources below describe JFS XML, JSON upload and account endpoints, and an official end-user CLI. I found no published third-party contract for account-wide search, webhooks, a change cursor, or the complete photo library API. Treat behavior observed by third-party clients as evidence to test, especially before enabling writes.

## Capability map

| Capability | What agents can use now | Remaining work |
| --- | --- | --- |
| Archive, Sync and backup files | List, read, search and navigate configured paths such as `/Archive` and `/@Laptop/Backup`. `get_account_info` reports available devices, mounts and quota. | Check mount discovery and access on each extra device. Backup-file access does not configure backups. |
| Text and documents | Byte and line reads, batch reads, PDF and PowerPoint page ranges, DOCX, XLSX and ODF extraction. | OCR for image-only pages. Expose any new preview support separately in the browser. |
| Pictures | Native MCP image blocks and a bounded thumbnail fallback for oversized raster images. | Verify format-specific previews before promising HEIC or RAW support. EXIF and location extraction would need explicit scope. |
| File and content search | Cached recursive listings, path and metadata filters, directory trees and bounded content search. | Add an optional persistent index for large roots. Report scan completeness, stale results and skipped documents. |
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

[Published JottaFS sharing tests](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md#public-share-links-checked-2026-11-24) report that ordinary JFS `?mode=enableShare` and `?mode=disableShare` work on files and folders. A plain metadata read can return `publicSharePath` for an existing share. A folder implementation should preserve that field and build the web link against the Jottacloud web origin. The current file download URL derived from `publicURI` serves a different purpose. Enabling and disabling shares change access even though the requests use GET. Both are excluded from a read-only smoke test.

The [jafs client](https://github.com/albertony/jafs) provides leads on revisions, special mounts and hash-based copy. Confirm the actual revision selector and access rules before offering historical downloads or a restore fallback. No special mount should automatically broaden a configured root.

### Uploads and simultaneous edits

The client hashes the entire source and calls `files/v1/allocate`. An allocation can finish immediately when content already exists. Otherwise the client uses the upload URL and server-provided resume position. The local staging limit defaults to 100 MiB and is configurable.

[JottaFS upload experiments](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) distinguish an interrupted stream from an intentionally short request. Reallocating after interruption can yield a resume position. Submitting a partial body as a complete request produced HTTP 421. The client's bounded retry for HTTP 420 does not establish support for arbitrary multipart uploads. Validate progress, resumption, checksums and the final remote revision before increasing transfer limits.

The local write lock coordinates processes using the same token store. Rechecking `expected_md5` reduces stale writes. I found no documented atomic compare-and-swap guarantee across unrelated clients. A transfer with `overwrite=true` also has separate trash and transfer steps. The destination may need recovery if the second step fails.

### Official CLI and private interfaces

The [official CLI documentation](https://docs.jottacloud.com/en/collections/178055-our-command-line-tool) and [release notes](https://docs.jottacloud.com/en/articles/1461561-release-notes-for-jottacloud-cli) describe JSON status, backup management and photo downloads. Use `Photos/Timeline` or supported album paths under `Photos/Albums` instead of downloading the Photos root. Check the installed CLI's version, help and account before relying on command output. The daemon may use a different account from the MCP token store.

[JottaFS research into internal services](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) describes device, file, customer and content-location services. That evidence does not establish a supported integration contract. Prefer documented CLI behavior where it covers an agent's task.

## Proposed next steps

1. **Read-only verification.** Run the metadata smoke test against an authorized root. Check live responses for special views, an already-shared item and versioned files only within separately authorized scope. Keep private paths and payloads out of fixtures and logs.
2. **Optional index.** Partition large listings by subtree. Store only authorized metadata and selected extracted text outside the workspace. Compare complete snapshots by path, checksum, time and size. Record scan errors, avoid inferring deletions from partial scans, discard inaccessible records on scope changes and expose the last successful scan. Benchmark disk use, update time and query latency on representative data. SQLite FTS5 provides lexical search. Semantic search, OCR and image captions are separate options.
3. **Optional local CLI adapter.** Start with `jotta-cli status --json` and return only scoped fields. Test photo listings and explicitly requested downloads into the staging directory. Use fixed command arguments and distinguish downloads from daemon controls. Keep the adapter disabled by default.
4. **Write verification.** Separately authorize tests using disposable data for interrupted uploads, sharing, restore and transfer recovery. Do not include those actions in a live read-only test.

The index and CLI adapter are proposals. No new daemon, background job, public connector or account permissions are needed for the current tools.
