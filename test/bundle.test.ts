import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildJapanesePdf } from "./helpers.ts";

test("the bundled stdio server starts from an empty folder with no node_modules", async () => {
  execFileSync(process.execPath, ["scripts/build-bundle.mjs"], { stdio: "inherit" });
  const dir = mkdtempSync(join(tmpdir(), "jotta-bundle-"));
  try {
    copyFileSync("dist/stdio.bundle.mjs", join(dir, "stdio.bundle.mjs"));
    const child = spawn(process.execPath, ["stdio.bundle.mjs"], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", JOTTACLOUD_TOKEN_STORE: join(dir, "tokens.json") },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const reply = new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", (chunk) => resolve(String(chunk)));
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      })}\n`,
    );
    try {
      assert.equal(JSON.parse((await reply).split("\n")[0] ?? "").result.serverInfo.name, "jottacloud-mcp");
    } finally {
      child.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const entry of ["dist/stdio.bundle.mjs", "artifacts/plugins/claude/server/index.mjs", "artifacts/plugins/openai/server/index.mjs"]) {
  test(`${entry} decodes PDFs without network assets, node_modules or a global Iterator`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "jotta-pdf-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await copyFile(entry, join(directory, "server.mjs"));
    await writeFile(join(directory, "session.json"), JSON.stringify({
      username: "user", access_token: "test", refresh_token: "test", expires_at: Date.now() + 3_600_000,
    }));
    const pdf = buildJapanesePdf();
    await writeFile(join(directory, "fixture.mjs"), `
      delete globalThis.Iterator;
      const pdf = Buffer.from("${pdf.toString("base64")}", "base64");
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        if (path !== "/jfs/user/Jotta/Archive/sample.pdf") throw new Error("Unexpected request");
        if (new URL(url).search === "?mode=bin") return new Response(pdf);
        return new Response('<file name="sample.pdf"><path>/user/Jotta/Archive</path><currentRevision><size>${pdf.length}</size><mime>application/pdf</mime></currentRevision></file>');
      };
    `);
    const client = new Client({ name: "pdf-check", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "./fixture.mjs", "./server.mjs"],
        cwd: directory,
        env: { JOTTACLOUD_TOKEN_STORE: join(directory, "session.json"), JOTTACLOUD_READ_ONLY: "1" },
        stderr: "pipe",
      }));
      const result = await client.callTool({ name: "read_file", arguments: { path: "/Archive/sample.pdf" } });
      assert.match(JSON.stringify(result.content), /日本語/);
    } finally {
      await client.close();
    }
  });
}
