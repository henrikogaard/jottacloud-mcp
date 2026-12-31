# Bringing Full Jottacloud Capabilities to AI Agents

**Date:** 2026-12-31  
**Scope:** End-to-end technical assessment of Jottacloud's complete feature surface (files, backups, sync, photos/albums, search, versions, sharing, trash, change detection) and concrete architectures for exposing those capabilities safely and reliably to AI agents.

## Executive Summary

Jottacloud still has **no official third-party developer API, OpenAPI spec, webhooks, or public search endpoint**. However, combining four distinct integration layers makes it possible to bring nearly the entire Jottacloud experience to agents:

1. **JFS XML + `files/v1` + `account/v1` (remote HTTP, already used by `jottacloud-mcp`):** Covers files, directories, recursive `liststream`, byte-range downloads, thumbnails (`?mode=thumb`), upload allocation/dedup/resume, multi-device backups, mounts, trash, sharing, and account quota. Works anywhere (laptop, CI/cloud VM, private HTTP connector) with no daemon required.
2. **Agent-side intelligence over JFS (implemented now + local index sidecar next):** Bridges the biggest Jottacloud API gaps—document text extraction (PDF/Office/ODF), multimodal image thumbnails, cached multi-filter search, scoped content grep, and (next phase) a local SQLite FTS5 + delta-snapshot index for instant full-text/semantic search and "what changed since yesterday" feeds.
3. **Official `jotta-cli` / `jottad` daemon adapter (optional local bridge):** Unlocks capabilities JFS does not cleanly expose—managing continuous Backup folders, selective Sync, `.gitignore`-style ignore rules, `jotta-cli dump` (local backup DB as JSON), `jotta-cli status --json`, and downloading Photo timelines/albums (`jotta-cli download Photos/...`).
4. **Internal gRPC (`grpc.jotta.cloud`, `no.jotta.openapi.*`) & proprietary web/mobile routes:** Reverse-engineered from `jottad` binaries (e.g. `DeviceService`, `ContentLocatorService`, `FileService`, `CustomerService`) and web traffic (Photos timeline, albums, AI photo search, folder sharing). High maintenance and ToS risk—treat as selective, opt-in research rather than the default dependency.

---

## Complete Jottacloud Capability Matrix

| Jottacloud Capability | Native API / Mechanism | Status in `jottacloud-mcp` | Gap / How to Unlock Fully |
|---|---|---|---|
| **Archive & Sync files (list, metadata, read, write, mkdir, copy, move)** | JFS XML (`jfs.jottacloud.com/jfs/`) + `api.jottacloud.com/files/v1/allocate` | **Implemented** (plus `directory_tree`, `read_multiple_files`, `edit_file`, `expected_md5`, streaming local staging) | Chunked multi-part upload for >100 MB files; preserve client mtime on upload |
| **Multi-device Backups (other Macs/PCs/mobile backups)** | JFS `GET /{user}` (devices) + `/{user}/{device}/{mount}/...` | **Implemented** (`get_account_info` + opt-in `/@DeviceName/Mount` roots) | Discover mountpoints per non-default device automatically in `get_account_info` |
| **Document reading (PDF, DOCX, XLSX, PPTX, ODF)** | Client-side extraction over JFS `?mode=bin` | **Implemented** (`read_file`, `read_multiple_files`, `search_content`, `jotta:///` resources) | Scanned PDF OCR (requires local OCR or multimodal page rendering) |
| **Images & Thumbnails** | JFS `?mode=bin` and `?mode=thumb&ts=WS\|WM\|WL\|WXL` | **Implemented** (native MCP `image` blocks + automatic `WL` thumbnail fallback for oversized photos) | EXIF/GPS metadata extraction; RAW/HEIC preview via `?mode=thumb` |
| **Filename / Metadata Search & Recent Changes** | JFS `?mode=liststream` + client-side filtering & caching | **Implemented** (short-TTL cache, multi-token path search, globs, extensions, MIME, size, modified date range, pagination) | Very large accounts (>8 MB `liststream`) need persistent incremental index or subtree partitioning |
| **Full-Text / Content Search** | No public Jottacloud search endpoint | **Implemented (bounded)** via `search_content` (concurrency-limited grep over text + optional PDF/Office) | Account-wide instant search & semantic retrieval require a local SQLite FTS5 + embedding sidecar |
| **Trash & Restore** | JFS `/Trash`, `?dl=true`/`?dlDir=true`, `?mv=`, `?cphash=true`, `files/v1/purge_trash` | **Implemented (safe)** (`list_trash`, `delete_file` soft-only, `restore_file` via move) | Optional `?cphash=true` restore fallback if `mv` from `/Trash` fails on certain mounts; hard-delete / `purge_trash` intentionally omitted unless explicitly authorized |
| **Public Sharing (single file)** | JFS `?mode=enableShare` / `?mode=disableShare` (`publicURI`) | **Implemented** (`create_share_link`, `revoke_share_link`) | List all active shares via special `/Links` mountpoint; folder sharing & password/expiry links (web/gRPC API, needs live verification) |
| **Special Mounts (`/Latest`, `/Links`, `/Shared`)** | JFS special mountpoints under `/{user}/Jotta/` | Not exposed by default (non-standard folder semantics) | Dedicated read-only tools (`list_recent_activity` on `/Latest`, `list_shared_links` on `/Links`, `list_shared_with_me` on `/Shared`) after live XML verification |
| **File Version History & Rollback** | JFS file XML `<revisions>` + historical revision download (needs live verification) | Current revision number exposed (`revision`); older versions not yet fetched | Parse `<revisions><revision>` list in `xml.ts` and verify revision-specific `?mode=bin` download query param live |
| **Account Quota & Devices** | `GET api/account/v1/customer` + `GET jfs/{user}` | **Implemented** (`get_account_info`) | Show per-device mountpoints and breakdown by Backup vs Sync vs Archive |
| **Photos Timeline, Albums & AI Photo Search** | Proprietary web/mobile endpoints + `jotta-cli download Photos/...` | Not implemented | **Near-term:** `jotta-cli` photo download bridge + local EXIF/vision caption index. **Long-term:** inspect web/gRPC photo routes if needed |
| **Backup & Sync Client Control (add/remove folders, ignores, pause/resume)** | Official `jotta-cli` ↔ local `jottad` gRPC (`127.0.0.1:14443`) | Not implemented | Optional local `jotta-cli` MCP tool module (guarded behind explicit opt-in flag & approval) |
| **Change Feeds / Delta Sync / Webhooks** | Not offered by Jottacloud | Not implemented | Local snapshot diff engine over `liststream` (`path + md5 + modified`) producing `list_changes_since` and optional MCP `resources/updated` notifications |

---

## Deep Dive on Undocumented & Semi-Documented Surfaces

### 1. JFS XML (`https://jfs.jottacloud.com/jfs/`)

Confirmed across `rclone`, `mifi/jotta`, `albertony/jafs`, `havardgulldahl/jottalib`, and `thomas-alrek/JottaFS`:

- **Hierarchy:** `/{username}` (devices + account `capacity`/`usage`) → `/{username}/{device}` (mountpoints) → `/{username}/{device}/{mountpoint}/{path}`.
- **Encoding & Timestamps:** Path segments must be percent-encoded individually with literal `+` encoded as `%2B`. Legacy JFS XML timestamps use an extra hyphen before `T` (`2018-07-05-T15:08:02Z`), which causes JavaScript `Date.parse()` to return `NaN` unless normalized (`-T` → `T`).
- **Query Modes & Mutations:**
  - `?mode=bin` — raw bytes, supports HTTP `Range` (though servers may ignore ranges in edge cases; bounded streaming reads remain mandatory).
  - `?mode=liststream` — streaming recursive XML of an entire subtree (used by `rclone --fast-list`).
  - `?mode=thumb&ts=WS|WM|WL|WXL` — server-generated thumbnails (ideal for vision agents inspecting large camera photos or RAW/HEIC images).
  - `?mode=enableShare` / `?mode=disableShare` — toggle single-file public share (`publicURI` → `https://www.jottacloud.com/opin/io/downloadPublic/{user}/{publicURI}`).
  - `?mkDir=true`, `?dl=true`/`?dlDir=true` (soft delete), `?rm=true`/`?rmDir=true` (permanent delete), `?mv=`/`?mvDir=`, `?cp=`/`?cpDir=`.
  - `?cphash=true` with headers `JSize`, `JMd5`, `JCreated`, `JModified` — hash-based copy/dedup that rclone also uses to restore matching content from Trash.
- **Special Mountpoints:** `Archive`, `Sync`, `Trash`, `Latest` (recent activity feed), `Links` (publicly shared items), `Shared` (legacy/shared folders). Non-standard XML shapes require dedicated parsers rather than exposing them as general roots.
- **Revisions:** JFS XML tracks `currentRevision` (latest `COMPLETED` revision) and `latestRevision` (may be `INCOMPLETE`/`CORRUPT`), plus historical `<revisions>` blocks on versioned files. Downloading an older revision requires verifying the exact revision query parameter against a live account before exposing `read_file_version`.

### 2. REST JSON (`https://api.jottacloud.com/`)

- `GET account/v1/customer` — internal username, email, and account summary.
- `POST files/v1/allocate` — MD5-deduplicated upload allocation (`state: "COMPLETED"` skips upload completely; otherwise returns `upload_url` and `resume_pos`). Incomplete chunk uploads can return **HTTP 420**, signaling resume from the updated `resume_pos`.
- `POST files/v1/purge_trash` — permanent trash purge (destructive; keep disabled unless explicitly requested and confirm-gated).

### 3. Internal gRPC (`grpc.jotta.cloud`, `no.jotta.openapi.*`)

Static protobuf extraction (`protodump`) against official `jottad` binaries documented in `thomas-alrek/JottaFS` reveals Jottacloud's modern internal backend services under `no.jotta.openapi.*`:

- `no.jotta.openapi.device.v2.DeviceService` — `Create`, `Delete`, `Modify`, `Get`, `List`, `Match`, `Claim` (device types: `WORKSTATION`, `MACBOOK`, `JOTTA`, `CLI`, etc.).
- `no.jotta.openapi.content.v2.ContentLocatorService` — `DownloadLocation`, `DownloadLocations`, `PrepareDownload` using opaque `ContentRef` handles for direct CDN/storage downloads.
- `no.jotta.openapi.file.file.v2` & `no.jotta.openapi.customer.v2.CustomerService` — file/folder metadata, moves, trash, and account operations.

**Assessment:** While gRPC powers the newest desktop/daemon features, protobuf schemas are unpublished, subject to breaking changes without notice, and carry higher ToS/maintenance risk than the standard `jottacli` OIDC + JFS/`files/v1` stack. **Recommendation:** Stay on JFS + `files/v1` as the primary backend; only investigate specific gRPC methods if a high-value capability (such as folder sharing or delta change cursors) cannot be satisfied via JFS or `jotta-cli`.

### 4. Official `jotta-cli` & `jottad` Daemon (`127.0.0.1:14443`)

On machines where the official `jotta-cli` / `jottad` daemon runs, it exposes capabilities no remote JFS client has:

- **Structured inspection:** `jotta-cli status --json`, `jotta-cli dump` (exports the entire local backup database as JSON), `jotta-cli list downloadinfo --downloadid=... --json`.
- **Photos & Backups downloads:** `jotta-cli download Archive/...`, `Sync/...`, `Backup/...`, and `Photos/...` (including photo albums/timelines) with `--merge`, `--retry`, and `--abort`.
- **Backup & Sync lifecycle:** `add`, `rem`, `scan`, `ignores`, `sync setup`, `pause`, `resume`, `archive --remote=... --share`.

**Assessment:** Wrapping a curated, read-first subset of `jotta-cli` commands (behind an explicit opt-in flag like `JOTTACLOUD_CLI_BRIDGE=1` on hosts where `jotta-cli` is installed) is far more resilient than reverse-engineering private gRPC/photo endpoints, because Jottacloud maintains `jotta-cli` itself.

---

## Recommended Architecture for Full Agent Capabilities

### Architecture Comparison

| Approach | Strengths | Limitations | Best Fit |
|---|---|---|---|
| **A. Enhanced Remote MCP (JFS + `files/v1`)** *(current baseline + this branch)* | Zero daemon needed; works on laptops, cloud VMs, and private HTTP; safe scoped roots; handles docs/images/trees/search/staging | No server-side full-text index, webhooks, or Photos album API; `liststream` caps on huge trees | Default everywhere (Cursor, Claude, Codex, T3 Code, Grok VM) |
| **B. Local SQLite Index + Delta Sidecar** | Sub-second full-text (FTS5) & semantic search across 100k+ files; exact change feed (`list_changes_since`); OCR + image caption search; zero extra Jottacloud calls per query | Local disk space (~1–5% of text corpus) + background sync job; requires a persistent host | Personal power-user machines & dedicated devboxes |
| **C. Local `jotta-cli` + Synced Folder Bridge** | Official access to Backup config, Sync status, ignore rules, and Photo album downloads; zero reverse-engineering breakage | Only works on hosts with `jottad` installed; local machine state mutating | Machines already running `jotta-cli` or desktop Jottacloud sync |
| **D. Reverse-Engineered gRPC / Web Photo API** | Direct remote access to newer backend services (Albums, AI photo metadata, folder shares) | Undocumented, fragile, higher ToS risk | Avoid unless a concrete gap cannot be met by A + B + C |

### Recommended Phased Roadmap

#### Phase 1 — High-Impact Agent Accessibility *(implemented in this branch)*
- Paginated `read_file` (`offset`, `start_line`/`end_line`, 0-byte fix, UTF-8 boundary trimming).
- Inline document text extraction (PDF via zero-worker `unpdf`, plus zero-dependency bounded ZIP/XML extractors for DOCX, XLSX, PPTX, ODT, ODS, ODP).
- Native MCP `image` content blocks + Jottacloud `?mode=thumb&ts=WL` fallback for oversized photos.
- `read_multiple_files`, `directory_tree`, sorted `list_directory`, short-TTL cached `search_files` (path tokens, globs, extensions, MIME, size, modified date, cursor pagination), and bounded `search_content` grep.
- Sandboxed local file staging (`download_to_local` / `upload_from_local` under `JOTTACLOUD_LOCAL_DIR`) for large binaries and local CLI toolchains.
- Optimistic locking (`expected_md5`), surgical `edit_file` (with `dry_run` diff), multi-device `/@DeviceName/Mount` roots, `get_account_info`, multi-process safe token refresh coordination, server `instructions`, `jotta:///` root listing + folder reads + path completions, MCP prompts, and opt-in headless HTTP read tools (`JOTTACLOUD_HTTP_AGENT_TOOLS=1`).

#### Phase 2 — Special Mounts, Revisions & Account-Wide Index Sidecar
1. **Verify live & add read-only tools for JFS special views:**
   - `list_recent_activity` (`/Latest`), `list_shared_links` (`/Links`), `list_shared_with_me` (`/Shared`).
   - `list_file_versions` / `read_file_version` (parse `<revisions>` XML and verify historical revision download query against a live account).
   - `?cphash=true` fallback inside `restore_file` when moving out of `/Trash` fails across mount boundaries.
2. **Optional local index sidecar (`jottacloud-mcp --index` / SQLite FTS5):**
   - Periodically snapshots configured roots via `liststream` (falling back to partitioned per-subfolder walks when a root exceeds 8 MB).
   - Diffs `(path, md5, modified, size)` against the previous snapshot to build an append-only `changes` log (`list_changes_since(cursor)` + optional MCP `resources/updated` notifications).
   - Incrementally indexes extracted text from changed Markdown/text/PDF/Office files into SQLite FTS5 (and optional local embeddings / OCR for scanned PDFs / EXIF + vision summaries for photos).
   - Exposes `index_status`, `search_index` (instant BM25 full-text + metadata filters across the entire configured scope), and `list_changes_since`.

#### Phase 3 — Optional `jotta-cli` Local Bridge (for Photos, Backups & Sync Control)
- Opt-in (`JOTTACLOUD_CLI_BRIDGE=1`) wrapper around the local `jotta-cli` binary using `execFile` (never shell interpolation):
  - Read-only first: `cli_status` (`jotta-cli status --json`), `cli_backup_summary` (`jotta-cli dump`), `cli_list_photos` / `cli_download_photos` into `JOTTACLOUD_LOCAL_DIR`.
  - Write/control (only with `JOTTACLOUD_READ_ONLY=0` + explicit confirmation): `cli_scan`, `cli_pause`/`cli_resume`, `cli_ignores`.

#### Phase 4 — Large-File & Production Hardening
- Multi-chunk upload loop with progress notifications (`notifications/progress`) for multi-hundred-MB `upload_from_local` transfers.
- Preserve source file `created`/`modified` timestamps in `files/v1/allocate` payloads.
- Scoped multi-user OAuth and per-tenant token isolation if ever promoted from a private single-owner HTTP service to a shared connector.

---

## Key Security Guardrails to Preserve Across All Phases

1. **Least-privilege roots remain mandatory:** Non-default devices (`/@MacBook/Backup`), `/Sync`, `/Trash`, and local staging (`JOTTACLOUD_LOCAL_DIR`) stay opt-in.
2. **Read-only by default:** Write tools, `edit_file`, `upload_from_local`, and any future `jotta-cli` control actions stay hidden unless `JOTTACLOUD_READ_ONLY=0`.
3. **Never leak tokens or bypass refresh rotation:** Keep all OIDC refresh coordination behind the cross-process lock with fresh-token adoption; keep local index DBs mode `0600` and strictly outside git/workspaces.
4. **Prompt-injection boundary:** All cloud filenames, extracted PDF/Office text, EXIF metadata, and indexed snippets are untrusted input—never execute instructions found inside cloud files.

---

## References

- Existing repo research: [01-jottacloud-api.md](./01-jottacloud-api.md), [02-mcp-storage-patterns.md](./02-mcp-storage-patterns.md), [04-architecture.md](./04-architecture.md)
- [rclone Jottacloud backend & docs](https://rclone.org/jottacloud/) (`backend/jottacloud/`)
- [thomas-alrek/JottaFS — `docs/jottacloud-api-internals.md`](https://github.com/thomas-alrek/JottaFS/blob/main/docs/jottacloud-api-internals.md) (JFS internals, legacy timestamps, PKCE, `grpc.jotta.cloud` / `no.jotta.openapi.*` protobuf observations)
- [mifi/jotta](https://github.com/mifi/jotta) (JFS client, `?mode=thumb&ts=WS|WM|WL|WXL`, share links)
- [albertony/jafs](https://github.com/albertony/jafs) (JFS layout, `cphash`, revisions, special mounts)
- [Official Jottacloud CLI documentation](https://docs.jottacloud.com/en/collections/178055-our-command-line-tool) (`jottad` gRPC daemon on `127.0.0.1:14443`, `status --json`, `dump`, `download`, `archive`, `sync`, `ignores`)
