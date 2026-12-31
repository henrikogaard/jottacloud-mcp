import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { TokenStore, withFileLock } from "../src/auth/token-store.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";
import { downloadToLocal, uploadFromLocal } from "../src/local-staging.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "jotta-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    ...loadConfig(), roots: ["/Archive", "/@Jotta/Archive"], device: "Jotta", cacheTtlMs: 60_000,
    tokenStorePath: join(dir, "unused.json"), localStagingDir: dir, loginToken: undefined,
  };
  const store = new TokenStore(config.tokenStorePath);
  store.read = async () => ({
    access_token: "sample", refresh_token: "sample", expires_at: Date.now() + 3_600_000, username: "user",
  });
  return { dir, config, client: new JottaClient(config, store) };
}

const digest = (text: string) => createHash("md5").update(text).digest("hex");
const paths = { remote_path: "/Archive/note.txt", local_path: "note.txt" };

it("verifies length and digest before publishing a staged download", async (t) => {
  const { client, config, dir } = await fixture(t);
  const target = join(dir, paths.local_path);
  await writeFile(target, "original");
  let data = "xxxx";
  t.mock.method(globalThis, "fetch", async () => new Response(data));
  client.getNode = async (path) => ({ kind: "file", path, name: "note.txt", size: 4, md5: digest("note") });
  for (data of ["xxxx", "not"]) {
    await assert.rejects(downloadToLocal(client, config, { ...paths, overwrite: true }), /size or checksum/);
    assert.equal(await readFile(target, "utf8"), "original");
    assert.deepEqual(await readdir(dir), ["note.txt"]);
  }
  data = "note";
  assert.equal((await downloadToLocal(client, config, { ...paths, overwrite: true })).verified, true);
  assert.equal(await readFile(target, "utf8"), "note");
  const simultaneous = await Promise.allSettled([1, 2].map(() =>
    client.downloadToFile(paths.remote_path, join(dir, "new.txt"), 1024, [], false)));
  assert.equal(simultaneous.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual((await readdir(dir)).sort(), ["new.txt", "note.txt"]);
});

it("revalidates the remote target after local hashing and before allocating an upload", async (t) => {
  const { client, config, dir } = await fixture(t);
  await writeFile(join(dir, paths.local_path), "local bytes");
  let metadataReads = 0;
  const requests = t.mock.method(globalThis, "fetch", async () => Response.json({ state: "COMPLETED" }));
  client.getNode = async (path) => ({
    kind: "file", path, name: "note.txt", md5: digest(metadataReads++ === 0 ? "old" : "new"),
  });
  await assert.rejects(uploadFromLocal(client, config, { ...paths, expected_md5: digest("old") }), /changed remotely/);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(metadataReads, 2);
  await uploadFromLocal(client, config, { ...paths, expected_md5: digest("new") });
  assert.equal(requests.mock.callCount(), 1);
});

it("keeps pre-write liststream responses out of the cache and separates device aliases", async (t) => {
  const { client } = await fixture(t);
  const xml = (name: string) => new Response(`<file><path>/Archive</path><filename>${name}</filename></file>`);
  let release!: (res: Response) => void;
  let started!: () => void;
  const firstRequest = new Promise<void>((resolve) => { started = resolve; });
  let streams = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/allocate")) return Response.json({ state: "COMPLETED" });
    if (streams++ === 0) {
      started();
      return new Promise<Response>((resolve) => { release = resolve; });
    }
    return xml("new");
  });
  const pending = client.liststream("/Archive");
  await firstRequest;
  await client.writeFile("/Archive/new", Buffer.from("example"));
  const current = client.liststream("/Archive");
  release(xml("old"));
  assert.equal((await pending)[0]?.path, "/Archive/old");
  assert.equal((await current)[0]?.path, "/Archive/new");
  assert.equal((await client.liststreamCached("/Archive")).cached, true);
  assert.equal((await client.liststream("/Archive"))[0]?.path, "/Archive/new");
  assert.equal((await client.liststream("/@Jotta/Archive"))[0]?.path, "/@Jotta/Archive/new");
  assert.equal(streams, 3);
});

it("initializes before mkdir and does not swallow failed creation", async (t) => {
  const { client } = await fixture(t);
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return new Response("denied", { status: 403 });
    return new Response("missing", { status: 404 });
  });
  await assert.rejects(client.mkdirParents("/Archive/notes"), /403/);
  client.getNode = async (path) => ({ kind: "folder", path, name: "notes", files: [], folders: [] });
  await client.mkdirParents("/Archive/notes");
});

it("drops cached listings after a sibling writer releases its local lock", async (t) => {
  const { client, config } = await fixture(t);
  let filename = "old";
  t.mock.method(globalThis, "fetch", async () =>
    new Response(`<file><path>/Archive</path><filename>${filename}</filename></file>`));
  await client.liststream("/Archive");
  assert.ok((await client.liststreamCached("/Archive")).cached);
  await withFileLock(`${config.tokenStorePath}.write.lock`, async () => {
    filename = "new";
    // Let directory timestamps advance on filesystems with coarse clocks.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const fresh = await client.liststreamCached("/Archive");
  assert.equal(fresh.cached, false);
  assert.equal(fresh.entries[0]?.name, "new");
});
