import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { loadConfig } from "../src/config.ts";
import { createJottaMcpServer } from "../src/create-server.ts";
import { JottaClient } from "../src/jotta/client.ts";
import { indexDirectory, searchIndex } from "../src/local-index.ts";
import { readFilePayload } from "../src/read-file.ts";
import { parseStatus } from "../src/jotta-cli.ts";
import { buildMinimalPdf } from "./helpers.ts";

const path = "/Archive";
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "jotta-local-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const config = {
    ...loadConfig(),
    tokenStorePath: join(dir, "test-store"),
    roots: [path],
    readOnly: true,
    localStagingDir: undefined,
    loginToken: undefined,
    indexDir: join(dir, "index"),
    indexText: true,
    indexTokenizer: "unicode61" as const,
    cliPath: undefined,
    ocrDir: undefined,
  };
  const client = new JottaClient(config);
  client.ensureReady = async () => {};
  client.getUsername = () => "test";
  const docs = ["Invoice Ærøya 012-345", "Norwegian fjords", "Invoice Ålesund 678-901"];
  const bodies = docs.map((text) => Buffer.from(text));
  const entries = bodies.map((body, i) => ({
    path: path + "/note" + i + ".md",
    name: "note" + i + ".md",
    kind: "file" as const,
    size: body.length,
    md5: createHash("md5").update(body).digest("hex"),
    mime: "text/markdown",
    revision: i + 1,
  }));
  client.liststreamCached = async () => ({ entries, cached: false });
  client.getNode = async (p) => {
    const node = entries.find((e) => e.path === p);
    if (!node) throw new Error("Unavailable");
    return node;
  };
  client.readBytes = async (p) => ({ bytes: bodies[entries.findIndex((e) => e.path === p)]! });
  return { client, config, entries, bodies, dir };
}

it("persists scoped FTS pages, resumes safely, ranks terms, reuses unchanged text and suppresses stale excerpts", async (t) => {
  const { client, config, entries } = await fixture(t);
  const start = await indexDirectory(client, config, { path, max_files: 2 });
  assert.equal(start.scanComplete, false);
  assert.ok(start.nextCursor);
  const next = await indexDirectory(client, config, { path, cursor: start.nextCursor });
  assert.equal(next.scanComplete, true);
  assert.equal(next.indexed, 3);
  assert.ok(next.lastCompleteScan);
  const again = await indexDirectory(client, config, { path });
  assert.equal(again.reused, 3);
  assert.equal(again.sourceBytes, 0);
  await assert.rejects(indexDirectory(client, config, { path, cursor: start.nextCursor }), /Restart/);
  const a = await searchIndex(client, config, { path, query: "invoice", limit: 1 });
  assert.equal(a.matches.length, 1);
  assert.ok(a.nextCursor);
  const b = await searchIndex(client, config, { path, query: "invoice", cursor: a.nextCursor });
  assert.equal(b.matches.length, 1);
  assert.notEqual(a.matches[0]!.path, b.matches[0]!.path);
  assert.match((await searchIndex(client, config, { path, query: "ærøya" })).matches[0]!.excerpt!, /Ærøya/);
  entries[0]!.md5 = "changed";
  const stale = await searchIndex(client, config, { path, query: "ærøya" });
  assert.equal(stale.stale, 1);
  assert.deepEqual(stale.matches, []);
  entries.splice(0, 1);
  assert.equal((await indexDirectory(client, config, { path })).indexed, 2);
  assert.equal((await searchIndex(client, config, { path, query: "ærøya" })).stale, 0);
  const [db] = await readdir(config.indexDir);
  assert.equal((await stat(join(config.indexDir, db!))).mode & 0o077, 0);
});

it("isolates accounts, scopes and indexing choices, including metadata-only and trigram searches", async (t) => {
  const { client, config } = await fixture(t);
  const metadata = { ...config, indexText: false };
  client.readBytes = async () => assert.fail("metadata never downloads content");
  const run = await indexDirectory(client, metadata, { path });
  assert.equal(run.errors, 0);
  assert.equal((await searchIndex(client, metadata, { path, query: "invoice" })).matches.length, 0);
  assert.equal((await searchIndex(client, metadata, { path, query: "note1" })).matches.length, 1);
  await assert.rejects(
    searchIndex(client, { ...metadata, roots: ["/Archive/sub"] }, { path, query: "note1" }),
    /outside/,
  );
  await assert.rejects(
    searchIndex(client, { ...metadata, roots: [path, "/Sync"] }, { path, query: "note1" }),
    /index_directory/,
  );
  await assert.rejects(searchIndex(client, metadata, { path, query: "note1" }), /index_directory/);
  const sub = { ...metadata, indexTokenizer: "trigram" as const };
  await indexDirectory(client, sub, { path });
  assert.equal((await searchIndex(client, sub, { path, query: "ote" })).matches.length, 3);
  client.getUsername = () => "other";
  await assert.rejects(searchIndex(client, sub, { path, query: "ote" }), /index_directory/);
  await assert.rejects(indexDirectory(client, { ...config, localStagingDir: config.indexDir }, { path }), /separate/);
});

it("keeps the prior scan after cancellation and never infers deletion on incomplete walks", async (t) => {
  const { client, config, entries } = await fixture(t);
  await indexDirectory(client, config, { path });
  const ctrl = new AbortController();
  await assert.rejects(
    indexDirectory(client, config, { path }, { signal: ctrl.signal, progress: async () => ctrl.abort() }),
    /abort/i,
  );
  assert.equal((await searchIndex(client, config, { path, query: "invoice" })).matches.length, 2);
  const original = client.getNode;
  const listing = client.liststreamCached;
  client.liststreamCached = async () => {
    throw new Error("no listing");
  };
  client.getNode = async () => ({
    kind: "folder",
    name: "Archive",
    path,
    files: [entries[0]!],
    folders: [{ kind: "folder", name: "other", path: path + "/other" }],
  });
  const walk = await indexDirectory(
    client,
    { ...config, limits: { ...config.limits, searchMaxVisits: 1 } },
    { path },
  );
  assert.equal(walk.listingIncomplete, true);
  assert.equal(walk.scanComplete, false);
  assert.ok(walk.lastCompleteScan);
  client.getNode = original;
  client.liststreamCached = listing;
  assert.equal((await indexDirectory(client, config, { path })).reused, 3);
});

async function helper(dir: string, name: string, js: string) {
  const path = join(dir, name);
  await writeFile(path, "#!" + process.execPath + "\n" + js, { mode: 0o700 });
  return path;
}

it("OCR only processes pages without native text and keeps the PDF unchanged", async (t) => {
  const { client, config, dir, entries, bodies } = await fixture(t);
  const pdf = buildMinimalPdf(["Digital text", "", "Final page"]);
  const original = Buffer.from(pdf);
  const p = path + "/report.pdf";
  bodies[0] = pdf;
  Object.assign(entries[0]!, { path: p, name: "report.pdf", size: pdf.length, mime: "application/pdf" });
  await assert.rejects(readFilePayload(client, config, p, { ocr: true }), /disabled/);
  const ocr = { ...config, ocrDir: dir, ocrLanguages: "nor+eng" };
  await helper(
    dir,
    "pdftoppm",
    'if (process.argv[3]!=="2") process.exit(1);process.stdin.resume();process.stdout.write("page");',
  );
  await helper(
    dir,
    "tesseract",
    'if (!process.argv.includes("nor+eng")) process.exit(1);process.stdin.resume();process.stdout.write("Ærlig svar");',
  );
  const result = await readFilePayload(client, ocr, p, { ocr: true });
  assert.match(result.content, /Digital text[\s\S]*Page 2 --- \[OCR\]\nÆrlig svar[\s\S]*Final page/);
  assert.equal(result.sections?.[1]?.ocr, true);
  assert.deepEqual(original, pdf);
  const native = await readFilePayload(client, ocr, p, {});
  assert.deepEqual(native.emptyPages, [2]);
  assert.doesNotMatch(native.content, /Ærlig/);
});

it("uses only fixed CLI commands, aggregates counts privately, scopes and pages the separate photo library", async (t) => {
  const { client, config, dir } = await fixture(t);
  const status = {
    Sync: { Count: { Files: 12 }, Enabled: true, RootPath: "private" },
    Backup: {
      State: {
        Enabled: {
          Backups: [
            { Path: "private", Count: { Files: 11, Bytes: 400 } },
            { Path: "secret", Count: { Files: 5, Bytes: 100 } },
          ],
        },
      },
    },
    Username: "private",
  };
  const parsed = parseStatus(Buffer.from("CLI notice\n" + JSON.stringify(status)));
  assert.equal(parsed.backup.TotalFiles, 16);
  assert.equal(parsed.sync.LocalFiles, 12);
  assert.equal(parsed.backupFolders, 2);
  assert.doesNotMatch(JSON.stringify(parsed), /private|secret/);
  const cliPath = await helper(
    dir,
    "jotta-cli",
    'const args=process.argv.slice(2);if(args.join(" ")==="status --json")console.log(' +
      JSON.stringify(JSON.stringify(status)) +
      ");" +
      'else if(args.length===2&&args[0]==="ls"&&args[1]==="Photos/Albums/My trip")console.log("a.jpg\\nb.jpg");else process.exit(2);',
  );
  const server = createJottaMcpServer(client, {
    ...config,
    cliPath,
    cliStatus: true,
    photoRoots: ["Photos/Albums/My trip"],
  });
  const mcp = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await mcp.close();
    await server.close();
  });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  await mcp.listTools();
  const call = (args: object) => mcp.callTool({ name: "list_photos", arguments: args });
  const first = await call({ path: "Photos/Albums/My trip", limit: 1 });
  assert.deepEqual(first.structuredContent?.lines, ["a.jpg"]);
  const second = await call({ path: "Photos/Albums/My trip", cursor: first.structuredContent?.nextCursor });
  assert.deepEqual(second.structuredContent?.lines, ["b.jpg"]);
  for (const bad of [
    "Photos",
    "Photos/Albums/My trip2",
    "Photos/Timeline",
    "Photos/Albums/My trip/../hidden",
    "--help",
  ]) {
    assert.equal((await call({ path: bad })).isError, true);
  }
  const statusCall = await mcp.callTool({ name: "get_backup_status", arguments: {} });
  assert.equal(statusCall.structuredContent?.recognized, true);
  assert.doesNotMatch(JSON.stringify(statusCall), /private|secret/);
});
