import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createJottaMcpServer } from "../src/create-server.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";
import { searchContent } from "../src/search.ts";
import { readBatch } from "../src/batch.ts";
import { buildMinimalPdf, buildZip } from "./helpers.ts";

const config = {
  ...loadConfig(),
  device: "Jotta",
  readOnly: true,
  roots: ["/Archive"],
  loginToken: undefined,
  localStagingDir: undefined,
  indexDir: undefined,
  cliPath: undefined,
  ocrDir: undefined,
};
const path = "/Archive";
const digest = (bytes: Buffer) => createHash("md5").update(bytes).digest("hex");

function notes(count = 120) {
  const client = new JottaClient(config);
  const bodies = new Map<string, Buffer>();
  const reads: string[] = [];
  const entries = Array.from({ length: count }, (_, i) => {
    const name = "note-" + String(i).padStart(3, "0") + ".md";
    const p = path + "/" + name;
    const body = Buffer.from((i ? "harbor" : "puffin").padEnd(16, "."));
    bodies.set(p, body);
    return {
      kind: "file" as const,
      name,
      path: p,
      mime: "text/markdown",
      size: 16,
      revision: i + 1,
      md5: digest(body),
      modified: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    };
  });
  client.hasSession = async () => true;
  client.listMounts = async () => [path];
  client.getUsername = () => "test";
  client.liststreamCached = async () => ({ entries: [...entries], cached: false });
  client.getNode = async (p) => ({
    ...entries.find((e) => e.path === p)!,
    publicURI: "privateLink",
    shareUrl: "secret-url",
  });
  client.readBytes = async (p, range) => {
    reads.push(p);
    const body = bodies.get(p)!;
    return { bytes: range ? body.subarray(range.start, range.end + 1) : body };
  };
  return { client, bodies, entries, reads };
}

it("covers all 120 notes exactly once and rejects stale or mismatched cursors", async () => {
  const { client, entries, reads } = notes();
  const args = { path, query: "puffin", max_files: 100 };
  const a = await searchContent(client, config, args);
  assert.equal(a.matches.length, 0);
  assert.equal(a.coverage.remainingFiles, 20);
  assert.ok(a.nextCursor);
  entries.reverse();
  const next = { ...args, cursor: a.nextCursor };
  const b = await searchContent(client, config, next);
  assert.equal(b.matches.length, 1);
  assert.equal(b.matches[0]!.revision, 1);
  assert.equal(b.coverage.complete, true);
  assert.equal(b.nextCursor, undefined);
  assert.equal(new Set(reads).size, 120);
  assert.equal(reads.length, 120);
  await assert.rejects(searchContent(client, config, { ...next, query: "harbor" }), /Restart/);
  await assert.rejects(searchContent(client, { ...config, roots: [path, "/Sync"] }, next), /Restart/);
  client.getUsername = () => "other";
  await assert.rejects(searchContent(client, config, next), /Restart/);
  client.getUsername = () => "test";
  entries[0]!.revision++;
  await assert.rejects(searchContent(client, config, next), /Restart/);
});

it("resumes within files with tied timestamps and checks clipped content, gaps and changes", async () => {
  const { client, entries, bodies } = notes(3);
  for (const e of entries) {
    e.modified = "2026-01-01";
    bodies.set(e.path, Buffer.from("x\nx\nx"));
    e.size = 5;
  }
  entries[2]!.size = 300 * 1024;
  entries.reverse();
  const args = { path, query: "x", max_matches: 2 };
  const a = await searchContent(client, config, args);
  assert.equal(a.coverage.skipped.size, 1);
  const b = await searchContent(client, config, { ...args, cursor: a.nextCursor });
  const c = await searchContent(client, config, { ...args, cursor: b.nextCursor });
  assert.deepEqual(
    [...a.matches, ...b.matches, ...c.matches].map((m) => [m.revision, m.line]),
    [
      [1, 1],
      [1, 2],
      [1, 3],
      [2, 1],
      [2, 2],
      [2, 3],
    ],
  );
  assert.equal(c.coverage.complete, false);
  assert.equal(c.nextCursor, undefined);
  bodies.set(entries[2]!.path, Buffer.from("y\nx\nx"));
  await assert.rejects(searchContent(client, config, { ...args, cursor: a.nextCursor }), /Restart/);
});

it("stops before issuing excess batch reads and aborts a scan", async () => {
  const { client, entries, reads } = notes(10);
  const args = { paths: entries.slice(0, 4).map((e) => e.path), max_bytes_per_file: 16, total_max_bytes: 16 };
  const batch = await readBatch(client, config, args, {});
  assert.equal(reads.length, 1);
  assert.equal(batch.totalBytesReturned, 16);
  assert.equal(batch.totalSourceBytes, 16);
  assert.equal(batch.files.filter((f) => "error" in f).length, 3);
  const controller = new AbortController();
  const progress: number[] = [];
  await assert.rejects(
    searchContent(client, config, {
      path,
      query: "x",
      signal: controller.signal,
      progress: async (n) => {
        progress.push(n);
        controller.abort();
      },
    }),
    /aborted/i,
  );
  assert.deepEqual(progress, [1]);
  assert.equal(reads.length, 5);
});

it("returns true page and sheet positions even when text mimics generated headings", async () => {
  const { client, entries, bodies } = notes(2);
  const pdf = buildMinimalPdf(["--- Page 99 ---", "target"]);
  const xlsx = buildZip([
    {
      name: "xl/workbook.xml",
      data: '<workbook><sheets><sheet name="A" r:id="rId1"/><sheet name="B" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    },
    ...["first", "target"].map((value, i) => ({
      name: "xl/worksheets/sheet" + (i + 1) + ".xml",
      data:
        '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>' +
        value +
        "</t></is></c></row></sheetData></worksheet>",
    })),
  ]);
  for (const [i, body] of [pdf, xlsx].entries()) {
    const e = entries[i]!;
    e.name = i ? "report.xlsx" : "report.pdf";
    e.path = path + "/" + e.name;
    e.size = body.length;
    bodies.set(e.path, body);
  }
  const r = await searchContent(client, config, { path, query: "target", include_documents: true });
  assert.equal(r.matches[0]?.sheet, "B");
  assert.equal(r.matches[1]?.page, 2);
  assert.equal(r.matches[1]?.lineKind, "extracted");
});

it("publishes schemas, strips share URLs, keeps legacy JSON, reports progress and never requests credentials", async (t) => {
  const { client, entries } = notes(2);
  client.hasSession = async () => false;
  const server = createJottaMcpServer(client, config);
  const mcp = new Client({ name: "synthetic", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await mcp.close();
    await server.close();
  });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const tools = (await mcp.listTools()).tools;
  for (const tool of tools.filter((t) => !["preview_file", "select_file"].includes(t.name))) {
    assert.ok(tool.outputSchema, tool.name);
  }
  const login = await mcp.callTool({ name: "login", arguments: {} });
  assert.equal(login.structuredContent?.loggedIn, false);
  assert.match(String(login.structuredContent?.setup), /--login/);
  const p = entries[0]!.path;
  const info = await mcp.callTool({ name: "get_file_info", arguments: { path: p } });
  assert.doesNotMatch(JSON.stringify(info), /secret-url|privateLink/);
  const progress: number[] = [];
  const res = await mcp.callTool({ name: "search_content", arguments: { path, query: "puffin" } }, undefined, {
    onprogress: (p) => progress.push(p.progress),
  });
  assert.equal(res.isError, undefined);
  assert.deepEqual(res.structuredContent, JSON.parse((res.content as { text: string }[])[0]!.text));
  assert.deepEqual(progress, [1, 2]);
  const resource = await mcp.readResource({ uri: "jotta://" + p });
  assert.equal(resource.contents[0]!._meta?.revision, 1);
  const share = await mcp.callTool({ name: "get_share_info", arguments: { path: p } });
  assert.equal(share.structuredContent?.shared, true);
  assert.doesNotMatch(JSON.stringify(share), /secret-url|privateLink/);
});

it("checks historical bytes, never substitutes the current file and never enables a share", async (t) => {
  const client = new JottaClient(config, {
    read: async () => ({
      access_token: "sample",
      refresh_token: "sample",
      username: "test",
      expires_at: Date.now() + 360000,
    }),
    write: async () => assert.fail(),
    withLock: async (f) => f(),
  });
  let body = "old";
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    const u = new URL(url);
    assert.equal(opts.method, "GET");
    if (u.searchParams.has("mode")) {
      assert.equal(u.search, "?mode=bin&revision=1");
      return new Response(body);
    }
    return new Response(
      '<file name="memo.txt"><path>/test/Jotta/Archive</path><currentRevision><number>2</number></currentRevision><revisions><revision><number>1</number><size>3</size><md5>' +
        digest(Buffer.from("old")) +
        "</md5></revision></revisions></file>",
    );
  });
  const p = path + "/memo.txt";
  const { readVersion, shareInfo } = await import("../src/file-versions.ts");
  const { parseJfsXml } = await import("../src/jotta/xml.ts");
  assert.deepEqual(
    (await client.listVersions(p)).map((v) => v.revision),
    [2, 1],
  );
  assert.equal((await readVersion(client, config, p, 1)).content, "old");
  body = "new";
  await assert.rejects(readVersion(client, config, p, 1), /checksum/);
  await assert.rejects(readVersion(client, config, p, 99), /not found/);
  await assert.rejects(client.listVersions("/Sync/test"), /outside/);
  const folder = parseJfsXml(
    '<folder name="A"><path>/test/Jotta/Archive</path><publicSharePath>/s/ABC1</publicSharePath></folder>',
  );
  assert.equal(shareInfo(folder, false).link, undefined);
  assert.equal(shareInfo(folder, true).link, "https://www.jottacloud.com/s/ABC1");
});

it("allocates unused bytes in order and avoids torn characters and partial binaries", async () => {
  const { client, entries, bodies } = notes(4);
  const paths = entries.map((e) => e.path);
  const data = [Buffer.from("ok"), Buffer.from("aøz"), Buffer.from([0, 255, 0]), Buffer.from("!")];
  data.forEach((bytes, i) => {
    bodies.set(paths[i]!, bytes);
    entries[i]!.size = bytes.length;
  });
  entries[2]!.mime = "application/octet-stream";
  const result = await readBatch(client, config, { paths, total_max_bytes: 4 }, {});
  assert.equal(result.totalBytesReturned, 4);
  assert.equal(result.totalSourceBytes, 6);
  assert.deepEqual(
    result.files.map((f) => ("error" in f ? "skipped" : f.content)),
    ["ok", "a", "skipped", "!"],
  );
  assert.equal((result.files[1] as { nextOffset: number }).nextOffset, 1);
});

it("passes cancellation to in-flight metadata requests without a fallback walk", async (t) => {
  const client = new JottaClient(config, {
    read: async () => ({
      access_token: "sample",
      refresh_token: "sample",
      username: "fake",
      expires_at: Date.now() + 360000,
    }),
    write: async () => assert.fail(),
    withLock: async (f) => f(),
  });
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    calls++;
    controller.abort();
    assert.ok(init.signal?.aborted);
    init.signal.throwIfAborted();
  });
  await assert.rejects(searchContent(client, config, { path, query: "needle", signal: controller.signal }), /abort/i);
  assert.equal(calls, 1);
});

it("reports incomplete folders and each exclusion reason without inventing additional pages", async () => {
  const { client, entries, bodies } = notes(4);
  entries[0]!.size = 300 * 1024;
  entries[1]!.name = "image.png";
  entries[1]!.mime = "image/png";
  entries[2]!.mime = "application/octet-stream";
  bodies.set(entries[2]!.path, Buffer.alloc(16));
  client.liststreamCached = async () => {
    throw new Error("fallback");
  };
  const get = client.getNode;
  client.getNode = async (p) =>
    p === path
      ? {
          kind: "folder",
          name: "Archive",
          path,
          files: entries,
          folders: [{ kind: "folder", path: path + "/more", name: "more" }],
        }
      : get(p);
  const result = await searchContent(
    client,
    { ...config, limits: { ...config.limits, searchMaxVisits: 1 } },
    { path, query: "needle" },
  );
  assert.equal(result.nextCursor, undefined);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.listingIncomplete, true);
  assert.deepEqual(result.coverage.skipped, { size: 1, unsupported: 1, binary: 1 });
});
