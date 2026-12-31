import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createJottaMcpServer } from "../src/create-server.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const dir = await mkdtemp(join(tmpdir(), "jotta-package-"));
const npm = (cwd, args) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
  });
const client = () => new Client({ name: "package-check", version: "1" });

async function inspect(mcp) {
  assert.equal(mcp.getServerVersion()?.version, version, "MCP version must match package.json");
  const tools = (await mcp.listTools()).tools;
  const browser = await mcp.readResource({ uri: "ui://jottacloud/browser.html" });
  assert.ok(browser.contents[0]?.text?.includes("<html"));
  const login = await mcp.callTool({ name: "login", arguments: {} });
  assert.equal(login.structuredContent?.loggedIn, false);
  return tools.map((t) => t.name).sort();
}

async function source(config) {
  const server = createJottaMcpServer(new JottaClient(config), config);
  const mcp = client();
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), mcp.connect(b)]);
    return await inspect(mcp);
  } finally {
    await mcp.close();
    await server.close();
  }
}

async function packaged(entry, env) {
  const mcp = client();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: dir,
    env,
    stderr: "inherit",
  });
  try {
    await mcp.connect(transport);
    return await inspect(mcp);
  } finally {
    await mcp.close();
  }
}

try {
  const [pack] = JSON.parse(npm(root, ["pack", "--ignore-scripts", "--json", "--pack-destination", dir]));
  npm(dir, [
    "install",
    "--ignore-scripts",
    "--prefer-offline",
    "--no-fund",
    "--no-audit",
    "--omit=dev",
    "--no-package-lock",
    "--prefix",
    dir,
    join(dir, pack.filename),
  ]);
  const installed = join(dir, "node_modules", pack.name);
  const readme = join(installed, "README.md");
  for (const file of [
    readme,
    join(installed, "docs/agent-capabilities.md"),
    join(installed, "docs/chatgpt-integration.md"),
    join(installed, "research/05-full-jottacloud-capabilities.md"),
  ]) {
    const body = await readFile(file, "utf8");
    for (const [, link] of body.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (!link.includes("://")) await access(resolve(dirname(file), link));
    }
  }
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  for (const mode of ["default", "writable", "staging", "writable-staging", "all"]) {
    const writable = mode.includes("writable") || mode === "all";
    const staging = mode.includes("staging") || mode === "all";
    const config = {
      ...loadConfig(),
      roots: ["/Archive"],
      loginToken: undefined,
      tokenStorePath: join(dir, "unused.json"),
      readOnly: !writable,
      localStagingDir: staging ? join(dir, "staging") : undefined,
      indexDir: mode === "all" ? join(dir, "index") : undefined,
      ocrDir: mode === "all" ? dir : undefined,
      cliPath: mode === "all" ? join(dir, "unused-cli") : undefined,
      cliStatus: mode === "all",
      photoRoots: mode === "all" ? ["Photos/Timeline"] : [],
    };
    const env = {
      JOTTACLOUD_TOKEN_STORE: config.tokenStorePath,
      JOTTACLOUD_READ_ONLY: writable ? "0" : "1",
      ...(staging ? { JOTTACLOUD_LOCAL_DIR: config.localStagingDir } : {}),
      ...(mode === "all"
        ? {
            JOTTACLOUD_INDEX_DIR: config.indexDir,
            JOTTACLOUD_OCR_DIR: config.ocrDir,
            JOTTACLOUD_CLI: config.cliPath,
            JOTTACLOUD_CLI_STATUS: "1",
            JOTTACLOUD_PHOTO_ROOTS: "Photos/Timeline",
          }
        : {}),
    };
    const expected = await source(config);
    const docs = await readFile(join(installed, "docs/agent-capabilities.md"), "utf8");
    for (const tool of expected) assert.ok(docs.includes("`" + tool + "`"), "Undocumented tool: " + tool);
    assert.equal(expected.includes("index_directory"), mode === "all");
    assert.equal(expected.includes("get_backup_status"), mode === "all");
    assert.equal(expected.includes("download_to_local"), staging);
    assert.equal(expected.includes("upload_from_local"), staging && writable);
    assert.equal(expected.includes("edit_file"), writable);
    assert.deepEqual(await packaged(join(installed, manifest.bin["jottacloud-mcp"]), env), expected);
    assert.deepEqual(await packaged(join(installed, "dist/stdio.bundle.mjs"), env), expected);
    if (mode === "default") {
      for (const host of ["claude", "openai"]) {
        assert.deepEqual(await packaged(join(root, "artifacts/plugins", host, "server/index.mjs"), env), expected);
      }
    }
    console.log(mode, expected.length, "tools match source");
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
