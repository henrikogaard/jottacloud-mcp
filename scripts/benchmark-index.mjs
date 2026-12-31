import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";
import { indexDirectory, searchIndex } from "../src/local-index.ts";
import { searchContent } from "../src/search.ts";

// Synthetic metadata and file bytes. No network calls, credentials or workstation files.
const dir = await mkdtemp(join(tmpdir(), "jotta-index-benchmark-"));
const path = "/Archive";
const config = {
  ...loadConfig(),
  roots: [path],
  loginToken: undefined,
  tokenStorePath: join(dir, "unused"),
  localStagingDir: undefined,
  indexDir: dir,
  indexText: true,
};
const client = new JottaClient(config);
const notes = new Map();
const digest = (body) => createHash("md5").update(body).digest("hex");
for (let i = 0; i < 120; i++) {
  const name = "note-" + String(i).padStart(3, "0") + ".md";
  const key = path + "/" + name;
  const body = Buffer.from((i === 0 ? "Ærøya INV-012345 Ålesund puffin" : "harbor").padEnd(4096, " "));
  const entry = {
    path: key,
    name,
    kind: "file",
    mime: "text/markdown",
    size: body.length,
    md5: digest(body),
    modified: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  };
  notes.set(key, { entry, body });
}
let downloads = 0;
let byteCount = 0;
let metadata = 0;
client.ensureReady = async () => {};
client.getUsername = () => "example";
client.liststreamCached = async () => ({ entries: Array.from(notes.values(), (n) => n.entry), cached: false });
client.getNode = async (path) => {
  metadata++;
  return notes.get(path).entry;
};
client.readBytes = async (path) => {
  const bytes = notes.get(path).body;
  downloads++;
  byteCount += bytes.length;
  return { bytes };
};
const results = [];
async function measure(label, fn) {
  downloads = byteCount = metadata = 0;
  const start = performance.now();
  const result = await fn();
  const ms = Number((performance.now() - start).toFixed(2));
  const db = (await readdir(dir)).find((file) => file.endsWith(".sqlite"));
  results.push({
    label,
    ms,
    downloads,
    byteCount,
    metadata,
    diskBytes: db ? (await stat(join(dir, db))).size : 0,
    result,
  });
}
async function rebuild() {
  let step;
  do {
    step = await indexDirectory(client, config, { path, cursor: step?.nextCursor });
  } while (step.nextCursor);
  assert.equal(step.scanComplete, true);
  assert.equal(step.errors, 0);
  return step.indexed + " indexed";
}
try {
  await measure("paged scan", async () => {
    let step;
    let found = 0;
    do {
      step = await searchContent(client, config, { path, query: "puffin", cursor: step?.nextCursor });
      found += step.matches.length;
    } while (step.nextCursor);
    assert.equal(found, 1);
    assert.equal(step.coverage.complete, true);
    return "1 hit";
  });
  for (const tokenizer of ["unicode61", "trigram"]) {
    config.indexTokenizer = tokenizer;
    await measure(tokenizer + " build", rebuild);
    await measure(tokenizer + " search", async () => {
      let hits = 0;
      for (const query of ["Ærøya", "Ålesund", "INV-012345", "puffin", "0123"]) {
        const result = await searchIndex(client, config, { path, query });
        hits += result.matches.length;
      }
      assert.equal(hits, tokenizer === "trigram" ? 5 : 4);
      return hits + " of 5 queries matched";
    });
    const changed = notes.get("/Archive/note-002.md");
    const originalBody = changed.body;
    changed.body = Buffer.from("Updated content");
    changed.entry.md5 = digest(changed.body);
    changed.entry.size = changed.body.length;
    await measure(tokenizer + " refresh", rebuild);
    assert.equal(downloads, 1);
    changed.body = originalBody;
    changed.entry.md5 = digest(originalBody);
    changed.entry.size = originalBody.length;
  }
  console.table(results);
} finally {
  await rm(dir, { recursive: true, force: true });
}
