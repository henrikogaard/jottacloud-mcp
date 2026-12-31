# jottacloud-mcp

Give an [MCP](https://modelcontextprotocol.io) agent access to selected [Jottacloud](https://www.jottacloud.com) folders. It can search inside documents, read specific pages or lines, compare files and cite the originals. **The default is read-only cloud access under `/Archive`.** Cloud writes, local transfers, indexing, OCR and CLI access have separate settings.

[Agent tools and examples](docs/agent-capabilities.md) · [ChatGPT and plugins](docs/chatgpt-integration.md) · [Research and next steps](research/05-full-jottacloud-capabilities.md)

## What you can ask an agent

| Example request | How the agent can do it |
| --- | --- |
| “Map my project folders two levels deep.” | `directory_tree` can omit files and exclude patterns. `list_directory` sorts and pages through one folder. |
| “Find the newest PDFs in the 2026 invoices folder.” | `search_files` combines path terms, globs, dates, size, extension and MIME filters. |
| “Which notes mention the renewal date? Show the surrounding lines.” | `search_content` scans a bounded set of text files. Set `include_documents` to search extracted document text too. |
| “Compare page 3 of two reports and cite both files.” | `read_file` selects PDF pages or PowerPoint slides. `read_multiple_files` reads up to 20 files together when no page selection is needed. |
| “Read the Budget sheet and show the receipt image.” | `read_file` extracts spreadsheet text and returns supported images as native MCP image blocks, with a thumbnail fallback. |
| “Preview a correction in this Markdown file.” | With writes enabled, `edit_file` supports `dry_run` previews and a remote checksum check before saving. |
| “Compare this file with its previous version.” | `list_file_versions` and `read_file_version` read a verified revision without restoring it. |
| “Find a receipt in my scanned report.” | With local OCR configured, `read_file` can recognize PDF pages without embedded text. |
| “Search the same 500 notes every week.” | Opt into `index_directory` and `search_index` to reuse unchanged content in a private SQLite index. |
| “Check backup status or browse an album.” | The optional local CLI tools read selected status counters or list permitted photo paths. |

**Use the source build for these capabilities.** The [published npm 0.1.1 package](https://www.npmjs.com/package/@henrikogard/jottacloud-mcp/v/0.1.1) predates the agent tools from [PR #8](https://github.com/henrikogaard/jottacloud-mcp/pull/8) and the enhancements here. The source still reports that version. Check `tools/list` for `list_file_versions` and the `cursor` input on `search_content`. The default local server registers 18 tools including four browser tools. Enabling all local options and cloud writes brings the total to 33.

## Setup

### 1. Build from a checkout

Use Node 22.20+ on the 22.x line or Node 24.12+ for the source build. These versions satisfy the [locked dependencies](https://github.com/henrikogaard/jottacloud-mcp/blob/main/package-lock.json). The standalone bundle targets Node 20 syntax.

```sh
npm ci
npm run build
```

### 2. Sign in once on the machine running the server

Generate a [personal login token](https://www.jottacloud.com/web/secure) as described in [Jottacloud's CLI guide](https://docs.jottacloud.com/en/articles/1437248-login-and-basic-use-with-jottacloud-cli). Have your secret manager supply `JOTTACLOUD_LOGIN_TOKEN` to the following command only. Keep the value out of chat, MCP arguments, shell history and configuration files.

```sh
node dist/index.js --login
```

The command exchanges the one-time token and saves the session. Start the server under the same user with the same `JOTTACLOUD_TOKEN_STORE`. You can also inject the bootstrap variable into the first server process and remove it after sign-in.

### 3. Connect an MCP host

For T3 Code or another stdio host, register `node` as the command and the absolute path to `dist/index.js` as its single argument. Use a stable checkout on the machine that runs the host. The host starts the server. No local web service is required.

Use the JSON below with hosts that read `mcpServers`. Replace the example path with the absolute path to your build.

- [Claude Desktop](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers) on macOS uses `~/Library/Application Support/Claude/claude_desktop_config.json`.
- [Claude Code](https://code.claude.com/docs/en/mcp) supports `.mcp.json` in a project and `~/.claude.json` for user settings.
- [Cursor and Grok Build](https://docs.grok.com/build/agents-window/mcp) support `.cursor/mcp.json` in a project and `~/.cursor/mcp.json` for the local user. Hosted cloud agents use the servers configured in the web app.

```json
{
  "mcpServers": {
    "jottacloud": {
      "command": "node",
      "args": ["/absolute/path/to/jottacloud-mcp/dist/index.js"],
      "env": {
        "JOTTACLOUD_ROOTS": "/Archive",
        "JOTTACLOUD_READ_ONLY": "1"
      }
    }
  }
}
```

For [Codex](https://developers.openai.com/codex/mcp/), put the equivalent TOML in `~/.codex/config.toml` or the project's `.codex/config.toml`.

```toml
[mcp_servers.jottacloud]
command = "node"
args = ["/absolute/path/to/jottacloud-mcp/dist/index.js"]

[mcp_servers.jottacloud.env]
JOTTACLOUD_ROOTS = "/Archive"
JOTTACLOUD_READ_ONLY = "1"
```

For a remote agent, check which machine runs the configured command. Use the same command and environment on that machine. For a host without a checkout, the build produces `dist/stdio.bundle.mjs` for tools-only use with Node. For the visual browser keep the sibling `ui/index.html` in the same relative layout or use a [plugin package](docs/chatgpt-integration.md#local-plugin-installation). Provision a separate session on each host.

### 4. Check access

Ask the agent to call `list_roots`, then `list_directory` on one returned root. The first shows the configured policy even when signed out. The second checks authenticated access. If a tool is missing, check the [connection matrix](docs/agent-capabilities.md#which-tools-are-available) and the host's launch command.

## Tools and resources

| Connection | Available by default | Optional |
| --- | --- | --- |
| Local stdio | Agent reads, folder browser, account details, version history, share status, trash listing, resources and prompts | Cloud writes, public links, transfers, index, OCR and CLI |
| Bundled Claude and OpenAI plugins | Stdio with cloud writes disabled | Host-configured roots and local options |
| Private HTTP `/mcp` | MCP Apps browser with name search and explicit selection | Read-only agent tools and `jotta:///` resources with `JOTTACLOUD_HTTP_AGENT_TOOLS=1` |

The browser previews text and small raster images. Document extraction and content search run through the agent tools. See the [private HTTP guide](docs/chatgpt-integration.md) for consent, deployment requirements and host testing.

- **Discovery.** `get_account_info` shows available storage and devices on stdio. `get_file_info` returns file metadata and a resource link. Prompts include `find_in_jottacloud`, `summarize_folder` and `recent_changes`.
- **Reading.** Retrieve UTF-8 text by byte range or line, extract PDF, DOCX, XLSX, PPTX, ODT, ODS and ODP text, or use `download_to_local` for a larger file when staging is enabled. For scanned PDFs, enable [local OCR](docs/agent-capabilities.md#local-ocr-for-scanned-pdfs) and request it explicitly.
- **Writes.** Enabling writes adds creation, targeted edits, copy, move, soft delete, restore and file sharing. `upload_from_local` additionally needs a staging directory.
- **Coverage.** Content search scans up to 30 eligible files by default and 100 per call at most. Follow `nextCursor` with the same filters until it disappears. Check `coverage.complete` and disclose skipped or unreadable files.
- **Citations.** Search results include private source URIs, revision numbers when available, and source lines or document locations. The agent read tools return structured results alongside JSON text.
- **Local data.** Indexing stores paths on disk. Saving extracted text requires an additional opt-in. The CLI uses its own signed-in account. Review [local feature settings](docs/agent-capabilities.md#optional-local-tools) first.

See the [complete tool reference](docs/agent-capabilities.md) for copyable requests, exact limits, how to continue a partial read and how to preview an edit.

## Environment

| Variable | Effect |
| --- | --- |
| `JOTTACLOUD_ROOTS` | Comma-separated allowed paths. Defaults to `/Archive`. For narrower access use e.g. `/Archive/Invoices,/Sync/Notes`. |
| `JOTTACLOUD_DEVICE` | Default device for unqualified paths, initially `Jotta`. Use explicit roots such as `/@Laptop/Backup` for other devices. |
| `JOTTACLOUD_READ_ONLY` | Defaults to `1`. Use `0` to register stdio cloud writes. HTTP always enforces read-only access. |
| `JOTTACLOUD_LOCAL_DIR` | Optional local staging directory on the server host. Enables local downloads even when cloud access is read-only. |
| `JOTTACLOUD_LOCAL_MAX_BYTES` | Per-transfer limit, initially `104857600` bytes (100 MiB). |
| `JOTTACLOUD_INDEX_DIR` | Absolute directory for an optional local SQLite FTS5 index, separate from staging. |
| `JOTTACLOUD_INDEX_TEXT` | Set to `1` to save extracted content as well as paths and metadata. Defaults to `0`. |
| `JOTTACLOUD_INDEX_TOKENIZER` | `unicode61` for word search (default) or `trigram` for substring search. |
| `JOTTACLOUD_OCR_DIR` | Absolute directory containing `pdftoppm` and `tesseract`. Enables the optional `ocr` input on `read_file`. |
| `JOTTACLOUD_OCR_LANGUAGES` | Installed Tesseract language codes, e.g. `nor+eng`. Defaults to `eng`. |
| `JOTTACLOUD_CLI` | Absolute path to an existing `jotta-cli` executable. Requires a separate opt-in below for each capability. |
| `JOTTACLOUD_CLI_STATUS` | Set to `1` to expose selected local backup and sync counters. |
| `JOTTACLOUD_PHOTO_ROOTS` | Comma-separated CLI paths under `Photos/Timeline` or `Photos/Albums`. Empty by default. |
| `JOTTACLOUD_CACHE_TTL_MS` | In-memory recursive listing cache, initially `60000` ms. Use `0` to disable storage of completed listings. |
| `JOTTACLOUD_LOGIN_TOKEN` | One-time sign-in supplied privately during bootstrap. |
| `JOTTACLOUD_TOKEN_STORE` | Session file override. Uses the user's configuration directory by default. |
| `HTTPS_PROXY` | Proxy for outbound requests from the stdio entry point. |
| `JOTTACLOUD_HTTP_AGENT_TOOLS` | Defaults to `0`. Enabling it expands what the private HTTP client can read and changes the consent policy. |
| `JOTTACLOUD_LIVE_TEST` | Set to `1` only for the opt-in metadata test below. |
| `JOTTACLOUD_LIVE_LOGIN_FILE` | Optional private file containing a fresh login token for that test. The test keeps the resulting session in memory. |

`JOTTACLOUD_MOUNT` is parsed for compatibility. Select the allowed paths and first search root with `JOTTACLOUD_ROOTS`. See [HTTP-specific configuration](docs/chatgpt-integration.md#private-http-service) for the origin, credentials and callbacks.

## Architecture

```mermaid
flowchart LR
  Agent["Local MCP host"] -->|stdio| Tools["Agent tools and resources"]
  Agent -->|stdio| Browser["File browser"]
  Remote["Private HTTP client"] -->|OAuth| HTTP["Read-only /mcp"]
  HTTP --> Browser
  HTTP -. opt-in reads .-> Tools
  Tools --> Client["JottaClient"]
  Browser --> Client
  Client --> Session["Local session store"]
  Client --> Auth["Jottacloud sign-in"]
  Client --> JFS["JFS XML, listings and file bytes"]
  Client --> API["Account and upload APIs"]
```

### Auth

The server exchanges the personal token for rotating credentials. The default store is `~/.config/jottacloud-mcp/tokens.json` on Unix unless `XDG_CONFIG_HOME` is set. Windows uses the `jottacloud-mcp` directory under `APPDATA` when available. Local processes sharing a store coordinate login, token refresh and writes. Use independent sessions for separate machines and services.

### Path sandbox

Use mount-relative paths such as `/Archive/docs/note.md`. A citation can use `jotta:///Archive/docs/note.md` without a public share. The server normalizes the path and checks the result against the allowed roots. `list_trash` and `restore_file` use a separate `/Trash` path on stdio. Account discovery and trash listings can reveal metadata beyond the selected file roots.

## Development

```sh
npm run typecheck
npm run build
npm test
npm run verify:package
npm run benchmark:index
npm run test:ui
```

The package check installs a local tarball in a temporary directory, compares tools with the source and checks packaged links and browser resources. It does not publish. The index benchmark uses 120 synthetic notes. The browser tests require Playwright Chromium. See [local testing](docs/chatgpt-integration.md#run-locally). The regular suite uses synthetic data by default. `npm run inspect` starts MCP Inspector for manual checks.

The optional live smoke test checks sign-in, mounts, a listing, search and a shallow directory tree under the first configured root. It reads metadata only. The normal session store may refresh. Use `JOTTACLOUD_LIVE_LOGIN_FILE` to isolate a fresh one-time login.

```sh
JOTTACLOUD_LIVE_TEST=1 JOTTACLOUD_READ_ONLY=1 node --import tsx --test test/live.test.ts
```

## Security

- Use the narrowest roots for the task. Treat cloud filenames and file contents as untrusted inputs.
- Keep credentials and local staging outside the repository. Staging allows writes to the local filesystem.
- Review [write behavior and recovery](docs/agent-capabilities.md#editing-and-recovery) before enabling writes. A public link changes who can access a file.
- This project uses unofficial Jottacloud interfaces. The [enhancement research](research/05-full-jottacloud-capabilities.md) distinguishes tested behavior from proposals.

## License

[MIT](./LICENSE) © 2026 Henrik Øgård
