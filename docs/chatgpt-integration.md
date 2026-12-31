# Jottacloud in ChatGPT

[Stdio setup](../README.md#setup) · [Agent tools and examples](agent-capabilities.md) · [Local plugin installation](#local-plugin-installation)

The repository includes a private HTTP service for **one owner's Jottacloud account** and two local stdio plugin packages. The HTTP service is read-only. A live ChatGPT connection, production deployment and public distribution remain unverified.

## What the browser and agent can read

| Connection | What the host can do |
| --- | --- |
| Private HTTP, default | Open the MCP Apps browser, list folders, search names and use the app's preview and selection flow. |
| Private HTTP with `JOTTACLOUD_HTTP_AGENT_TOOLS=1` | Also call nine read tools, read `jotta:///` resources and complete paths under the allowed roots. The connected agent can read file contents directly without a user selecting each file. |
| Local Claude or OpenAI package | Run the bundled read-only stdio server. This includes prompts, account discovery and trash listing. A host can also opt into [local indexing, OCR and CLI access](agent-capabilities.md#optional-local-tools) or staging for downloads. |

### Browser workflow

1. Open `browse_files` in a host supporting [MCP Apps and the ChatGPT UI](https://developers.openai.com/plugins/build/chatgpt-ui). The resource is `ui://jottacloud/browser.html`. Select a configured root and use breadcrumbs to move between folders. Listings show up to 100 entries per page.
2. Use `search_browser_files` to find a file or folder by a case-insensitive substring of its name. Queries accept 1–200 characters. Search returns up to 100 matches. Narrow the folder when results are incomplete.
3. Open a file. The app-only `preview_file` keeps preview bytes in the UI. Text previews display up to 64 KiB as plain text. Complete PNG, JPEG, GIF and WebP images up to 512 KiB can be previewed. Larger images, SVG, PDF and Office files have no visual preview here.
4. Choose **Use in conversation** to invoke the app-only `select_file`. The app supplies bounded content and source details through `ui/update-model-context` and sends a selection message through `ui/message`. Check for host errors. Opening a preview alone does not add its contents to the conversation.

### Optional direct reads

With the HTTP agent flag enabled, the client gains these tools in addition to the browser.

- `list_roots` and `get_account_info` expose configured roots, the default device and read-only policy. They withhold account identity, quota values, discovered devices and mounts.
- `list_directory`, `directory_tree` and `get_file_info` provide navigation, metadata and private source links.
- `search_files` and `search_content` provide metadata filtering and bounded text search. Set `include_documents` for extracted document text. Continue with `nextCursor` until absent and check `coverage.complete`. A cursor can span HTTP requests to the same service process.
- `read_file` and `read_multiple_files` read text, documents and other files. Use `read_file` for page, slide, sheet or line selection. Check the [read limits](agent-capabilities.md#reading-files).

Both HTTP modes exclude `login`, the trash tools, built-in prompts, history and share inspection, staging, SQLite indexing, OCR, local CLI commands and all cloud writes. Direct reads return structured results with the same scope as the JSON text. Disconnecting cancels scans. The HTTP endpoint returns a single JSON response without streaming progress. Changing the issuer, allowed roots or agent flag invalidates existing grants. Review the new scope on the consent page when reconnecting.

## Run locally

Use the [recommended Node version](../README.md#setup). The browser suite also needs Playwright Chromium.

```sh
npm ci
npm run build
npm run typecheck
npm test
npx playwright install chromium
npm run test:ui
```

For visual development, run `npm run dev:ui` and open `http://127.0.0.1:5173/qa.html`. This test host contains synthetic files and is excluded from the packaged app. Opening `ui/index.html` directly cannot sign in to Jottacloud. A real browser session requires an MCP Apps host.

## Private HTTP service

Provision an independent Jottacloud session on the service host using the [one-time sign-in procedure](../README.md#setup). Set the dedicated `JOTTACLOUD_TOKEN_STORE` for both sign-in and service startup. Remove the login token from the environment afterwards. Keep the service store separate from stdio clients. Use a single service process per pair of stores. The OAuth state store does not support replicas.

Supply configuration through the host's configuration and secret management facilities.

| Variable | Requirement |
| --- | --- |
| `JOTTACLOUD_PUBLIC_URL` | Exact HTTPS origin without a path, query, credentials or fragment. Local tests can use HTTP on `localhost` or `127.0.0.1`. |
| `JOTTACLOUD_ROOTS` | Smallest permitted roots, for example `/Sync/Documents`. Defaults to `/Archive`. |
| `JOTTACLOUD_TOKEN_STORE` | Dedicated persistent file for the owner's Jottacloud session. |
| `JOTTACLOUD_CONNECT_PASSWORD` | Separate random connection password of at least 32 characters. Keep it private to the owner. Never reuse a Jottacloud password or token. |
| `JOTTACLOUD_OAUTH_REDIRECTS` | Comma-separated exact callback URLs copied from ChatGPT's connection settings. Avoid guessed callbacks and wildcards. |
| `JOTTACLOUD_OAUTH_STORE` | Optional private OAuth state file. Defaults to the Jottacloud token filename with `.oauth.json` appended. Persist and protect both files. |
| `JOTTACLOUD_HTTP_AGENT_TOOLS` | Defaults to `0`. Set to `1` only when the client should have direct read access to all configured roots. |
| `HOST` and `PORT` | Default to `127.0.0.1` and `8787`. Bind to other interfaces only behind the intended private HTTPS proxy. |

After configuration, `npm run start:http` starts the service. `/healthz` reports process health only. To verify access, connect to `https://<your-host>/mcp` using [OAuth and dynamic client registration](https://developers.openai.com/plugins/build/auth) with the `jottacloud.read` scope. Check the roots and permissions on the consent page before entering the service connection password. Anyone with that password can authorize access to the owner's configured roots.

The service uses the authorization code flow with S256 PKCE and exact redirect matching. Access tokens are short-lived and bound to `/mcp`. The service rotates refresh tokens, rejects replay and supports revocation. It stores OAuth token hashes separately from upstream Jottacloud credentials in a file with mode `0600`. ChatGPT receives service tokens. The Jottacloud refresh token remains on the service host.

Deploy only with explicit authorization. The Dockerfile builds a single-process service that needs externally provisioned persistent credentials. Configure the HTTPS proxy to preserve the expected host and exclude form bodies, authorization headers and callback query strings from logs. The app ignores forwarded client IP headers, so clients behind a proxy can share a rate limit.

## Local plugin installation

`npm run build` creates `artifacts/plugins/claude` and `artifacts/plugins/openai`. Each includes a bundled Node server, `ui/index.html`, the license and `skills/find-and-read/SKILL.md`. Both packages force read-only cloud access and inherit roots from the host. The build leaves user marketplace settings untouched.

Validate and test the [Claude Code package](https://code.claude.com/docs/en/plugins/manifest-reference) before installation.

```sh
claude plugin validate ./artifacts/plugins/claude
claude --plugin-dir ./artifacts/plugins/claude
```

Expose the OpenAI folder through a local marketplace using the [OpenAI package guide](https://developers.openai.com/plugins/build/plugins). The root `plugin.json` and `mcp.json` use the Agent Plugins schemas and `${PLUGIN_ROOT}` for the bundled server. Installing a local package does not deploy the HTTP service or submit a public plugin.

Neither package contains credentials. Local stdio clients on the same host can share a token store and coordinate refresh. Provision separate sessions on different machines. Never copy a rotating refresh-token store between hosts.

## Verification and remaining work

Automated tests use synthetic data to check root restrictions, search and preview limits, OAuth consent and rotation, HTTP tool registration, standalone package execution and the preview-to-conversation flow. The [live metadata smoke test](../README.md#development) checks upstream file access separately. It does not exercise ChatGPT.

Before relying on a private ChatGPT connection, verify the following on the authorized host.

1. Check the HTTPS origin, callback, OAuth registration, consent and reconnect behavior with the intended roots and agent flag.
2. Inspect `tools/list`. Check navigation, sidebar and thread entrypoints, preview and **Use in conversation** against known test files. Confirm the host receives only the expected selection.
3. If direct reads are enabled, verify a document read and a denied path. Test signed-out and expired sessions in both modes. Keep file contents and credentials out of recorded evidence.

Public distribution would also require isolated user identities and stores, onboarding and removal, privacy and support information, and provider review. The private provider supplies no UserInfo endpoint or verified email claim.
