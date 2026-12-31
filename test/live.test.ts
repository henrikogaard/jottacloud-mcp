import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import type { StoredTokens, TokenStore } from "../src/auth/token-store.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient, JottaError } from "../src/jotta/client.ts";
import { buildDirectoryTree, searchFiles } from "../src/search.ts";

const enabled = process.env.JOTTACLOUD_LIVE_TEST === "1";

// A one-off smoke test can sign in without touching the user's existing session.
function memoryStore(): Pick<TokenStore, "read" | "write" | "withLock"> {
  let tokens: StoredTokens | undefined;
  return {
    read: async () => tokens,
    write: async (next) => { tokens = next; },
    withLock: (fn) => fn(),
  };
}

it("live Jottacloud read-only metadata, search and tree", { skip: !enabled, timeout: 120_000 }, async (t) => {
  const config = { ...loadConfig(), readOnly: true, localStagingDir: undefined };
  config.limits.searchMaxVisits = 4;
  const loginFile = process.env.JOTTACLOUD_LIVE_LOGIN_FILE;
  let step = "sign-in";
  try {
    if (loginFile) config.loginToken = (await readFile(loginFile, "utf8")).trim();
    const client = new JottaClient(config, loginFile ? memoryStore() : undefined);
    await client.ensureReady();

    step = "mount discovery";
    const path = config.roots[0]!;
    const { device, mount } = client.map(path);
    assert.ok((await client.listMounts(device)).includes(`/${mount}`));

    step = "folder listing";
    const root = await client.getNode(path);
    assert.ok(root.kind === "folder" && root.path === path);
    const hasChildren = [...root.files, ...root.folders].some((entry) => !entry.deleted);

    step = "search";
    const search = await searchFiles(client, config, { path, limit: 5 });
    assert.ok(!hasChildren || search.totalMatches > 0);
    assert.ok(search.matches.every((entry) => entry.path.startsWith(`${path}/`)));
    t.diagnostic(`Search used ${search.method}.`);

    step = "directory tree";
    const tree = await buildDirectoryTree(client, config, { path, max_depth: 1, max_entries: 5 });
    assert.ok(!hasChildren || tree.entriesReturned > 0);
    assert.ok(tree.entriesReturned <= 5);
    t.diagnostic(`Tree used ${tree.method}${tree.cached ? " (cached)" : ""}.`);
  } catch (err) {
    // Never put response bodies, account details or private filenames in TAP logs.
    const hint = err instanceof JottaError && err.status ? ` (HTTP ${err.status})`
      : err instanceof Error && err.message.startsWith("Not logged in.") ? " (no session or login token)" : "";
    throw new Error(`Live check failed during ${step}${hint}.`);
  }
});
