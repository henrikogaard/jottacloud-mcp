# Jottacloud capabilities for agents

Updated 2026-12-31. The [agent guide](../docs/agent-capabilities.md) covers the source implementation. The [HTTP guide](../docs/chatgpt-integration.md) explains the narrower remote permissions.

## Results and verification

The [previous implementation](https://github.com/henrikogaard/jottacloud-mcp/pull/8) could miss older files even at the maximum search size. The following checks use synthetic files and local tools. They measure coverage and request counts, without assuming real network or service performance.

| Test | Baseline | Current source |
| --- | --- | --- |
| Search 120 notes, with a single match in the oldest note | At 100 files the result had zero matches and no continuation. | Following `nextCursor` covers all 120 notes and finds the oldest match once. |
| Limit matching lines inside a file | Subsequent calls could return the same first matches. | A test covering tied dates and six hits across two files delivers each hit once across three pages. |
| Skip a 300 KiB note with the default 256 KiB budget | The response could say `truncated: false` despite skipping the file. | The result reports a size exclusion and incomplete coverage. Raising the limit can include the file. |
| Read four 16-byte files with a 16-byte shared budget | Four bodies downloaded, one returned. | One body downloaded, three explicit budget skips. |
| Search for Norwegian names and parts of invoice identifiers | Repeating a content scan downloaded file bodies again. | The local index rechecks hit metadata without downloading bodies. A one-file edit requires one new body on refresh in the test set. |

Run `npm test` for regression coverage. Run `npm run benchmark:index` for the [offline index comparison](https://github.com/henrikogaard/jottacloud-mcp/blob/main/scripts/benchmark-index.mjs). The benchmark reports elapsed time, disk bytes, hit counts, metadata reads and downloaded bytes. It uses 120 small, highly repetitive synthetic notes. The word tokenizer matched four of five test queries. Trigrams also matched a partial numeric identifier and used more space. Benchmark a representative library before choosing a tokenizer.

## Implementation decisions

- **Search and cancellation.** Server-held cursors bind a position to the account, roots, filters and listing fingerprint. Mid-file continuations also check the returned content. The server reports [progress](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/progress) over stdio when requested and propagates [cancellation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation) to pending scans. The private HTTP endpoint uses one JSON response.
- **Citations.** [MCP structured results](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) accompany JSON text. Extractors record page, slide and sheet boundaries as they build output. Search never needs to trust a heading inside a document to establish its source.
- **Private index.** [SQLite FTS5](https://www.sqlite.org/fts5.html) provides lexical ranking and snippets. Only explicitly selected subtrees are indexed. Metadata-only mode is the default when enabled. Text indexing is separate. Complete snapshots can remove missing items. Partial scans preserve unseen records and report incomplete coverage.
- **OCR.** A combined [OCRmyPDF sidecar](https://ocrmypdf.readthedocs.io/en/latest/cookbook.html) can omit existing digital text and group skipped pages. The implementation instead renders individual pages with [pdftoppm](https://manpages.debian.org/stable/poppler-utils/pdftoppm.1.en.html) and recognizes blank-text pages with [Tesseract](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html). Native text remains in page order. Tests use substitute executables.
- **Versions.** Jottacloud [describes up to five versions for synced files](https://docs.jottacloud.com/en/articles/1394144-the-difference-between-the-backup-and-sync-folders). The [jotta-versions client](https://github.com/hl9020/jotta-versions/blob/main/src/api.ts) illustrates the JFS history response and `mode=bin&revision=N`. The MCP uses its existing JFS session and verifies length and checksum before exposing historical bytes.
- **Sharing.** Jottacloud [supports folder links across Sync, Backup and Archive](https://docs.jottacloud.com/en/articles/1292948-how-do-i-share-a-folder). Invitation-based folder access is limited to Sync. The new read tool reports public link metadata. Invitations and access controls are separate.
- **Sign-in.** The [MCP elicitation rules](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) prohibit collecting credentials in form mode. The `login` tool reports session status or points to the one-time local CLI setup. It requests no credentials.
- **Distribution.** `npm run verify:package` builds a local tarball from the existing build, installs it in a temporary directory, compares tools with source and checks packaged files and links. The CI workflow and pre-publish check run it. Publication and deployment remain separate.

## Capability map

| Capability | What agents can use now | Remaining work |
| --- | --- | --- |
| Archive, Sync and backup files | List, read, search and navigate configured paths such as `/Archive` and `/@Laptop/Backup`. On stdio, `get_account_info` reports available devices, mounts and quota. | Check mount discovery and access on each extra device. Backup-file access does not configure backups. |
| Text and documents | Byte and line reads, batch reads, PDF and PowerPoint page ranges, DOCX, XLSX and ODF extraction, optional local PDF OCR. | Verify recognition with real language packs. The browser still lacks document previews. |
| Pictures | Native MCP image blocks and a bounded thumbnail fallback for oversized raster images. | Verify format-specific previews before promising HEIC or RAW support. EXIF and location extraction would need explicit scope. |
| File and content search | Cached recursive listings, path and metadata filters, directory trees, resumable content scans and opt-in SQLite search. | Benchmark on less repetitive documents and measure update lag. |
| Upload and editing | Opt-in stdio writes, text edits, checksum preconditions, local staging, deduplication and resume. | Preserve modification times and test interruptions. Another client may write after the last metadata check. |
| Trash and recovery | Stdio can list trash. Opt-in write tools soft-delete and restore by moving items to an allowed destination. | Verify cross-mount restore with disposable data and explicit authorization. Keep purge outside the tool set. |
| Public links | Inspect sharing and request an existing link. Writable stdio can enable and revoke links. | Verify folder links on authorized items. Password and expiry controls remain unverified. |
| Versions and special views | List reported revisions and read verified content. | Verify retention by mount and the response shapes for `/Latest`, `/Links` and `/Shared` before adding dedicated tools. |
| Photos, albums and AI search | Inspect images and optionally browse scoped CLI timeline and album listings. | Check listing formats against a real CLI. [AI photo search](https://docs.jottacloud.com/en/articles/7262803-ai-powered-photo-search) has no verified agent interface here. |
| Backup and Sync control | A read-only CLI adapter reports selected backup and sync counters. | Check field coverage across CLI versions. Any later control actions need independent write authorization. |
| Change tracking | Modification-time filters and explicit cache refresh. | Snapshot comparisons can report observed differences. They cannot guarantee a complete event history. |

## Evidence and implementation constraints

### File access, listings and sharing

The [rclone Jottacloud backend](https://rclone.org/jottacloud/) and its [recursive listing code](https://github.com/rclone/rclone/blob/master/backend/jottacloud/jottacloud.go#L1142-L1239) illustrate the distinction between the device, mount and file path. `?mode=liststream` can represent empty folders by path alone. Files supply a parent path and a filename. Populated parent folders may need to be inferred. Preserve explicit device prefixes and filter deleted subtrees before deriving parents.

This server caps XML responses at 8 MiB and uses a bounded walk when listing fails. That cap is local. The in-memory cache belongs to each server process. Successful writes invalidate local listings. Processes that share the token directory also check for lock-directory changes. Use explicit refresh for changes from other clients or on filesystems with coarse timestamps. File reads use `?mode=bin`, and thumbnails use `?mode=thumb`. The [mifi client](https://github.com/mifi/jotta) provides additional examples.

[Published JottaFS sharing tests](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md#public-share-links-checked-2026-11-24) report that ordinary JFS `?mode=enableShare` and `?mode=disableShare` work on files and folders. A plain metadata read can return `publicSharePath` for an existing share. The folder parser preserves this field. The share tool recognizes `/s/` links on the Jottacloud web origin. The download URL derived from `publicURI` serves a different purpose. Enabling and disabling shares change access even though the requests use GET. Both are excluded from a read-only smoke test.

The [jafs client](https://github.com/albertony/jafs) provides leads on revisions, special mounts and hash-based copy. Verify the selector on authorized data before relying on it for recovery. No special mount should automatically broaden a configured root.

### Uploads and simultaneous edits

The client hashes the entire source and calls `files/v1/allocate`. An allocation can finish immediately when content already exists. Otherwise the client uses the upload URL and server-provided resume position. The local staging limit defaults to 100 MiB and is configurable.

[JottaFS upload experiments](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) distinguish an interrupted stream from an intentionally short request. Reallocating after interruption can yield a resume position. Submitting a partial body as a complete request produced HTTP 421. The client's bounded retry for HTTP 420 does not establish support for arbitrary multipart uploads. Validate progress, resumption, checksums and the final remote revision before increasing transfer limits.

The local write lock coordinates processes using the same token store. Rechecking `expected_md5` reduces stale writes. Atomic compare-and-swap across unrelated clients remains unverified. A transfer with `overwrite=true` also has separate trash and transfer steps. The destination may need recovery if the second step fails.

### Official CLI and private interfaces

The [official CLI documentation](https://docs.jottacloud.com/en/collections/178055-our-command-line-tool) and [release notes](https://docs.jottacloud.com/en/articles/1461561-release-notes-for-jottacloud-cli) describe `jotta-cli status --json`, backup management and [photo downloads](https://docs.jottacloud.com/en/articles/2750360-downloading-using-jottacloud-cli). Use `Photos/Timeline` or supported album paths under `Photos/Albums` instead of downloading the Photos root. Check the installed CLI's version, help and account before relying on command output. The daemon may use a different account from the MCP token store. The [jotta-buddy status reader](https://github.com/svandragt/jotta-canary/blob/main/jotta-buddy) illustrates nested backup counters and sync progress. The MCP exposes aggregate values without local folder names.

[JottaFS research into internal services](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) describes device, file, customer and content-location services. That evidence does not establish a supported integration contract. Prefer documented CLI behavior where it covers an agent's task.

## Live verification boundaries

The earlier [read-only smoke test](https://github.com/henrikogaard/jottacloud-mcp/blob/main/test/live.test.ts) exercised sign-in, mounts, a listing, metadata search and a shallow tree on an authorized Archive root. It did not validate document contents, other devices, revision reads, links or a ChatGPT session. The experiments above used synthetic files exclusively.

Verify special views, an existing share and historical reads only with an authorized set of test items. Keep personal paths, links and file bytes out of logs and fixtures. Test interrupted uploads, link changes, restore and transfer recovery separately with explicit permission and disposable data. None belongs in the metadata smoke test.
