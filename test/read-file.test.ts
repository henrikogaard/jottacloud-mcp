import assert from "node:assert/strict";
import { it } from "node:test";
import { looksText, readFilePayload, trimUtf8Boundaries } from "../src/read-file.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";
import { TokenStore } from "../src/auth/token-store.ts";

it("does not decode invalid UTF-8 binary or Office openxml archives as text", () => {
  assert.equal(looksText("application/octet-stream", Buffer.from([0xff, 0xfe, 0xfd])), false);
  assert.equal(
    looksText(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]),
    ),
    false,
  );
  assert.equal(looksText("application/xml", Buffer.from("<a/>")), true);
  assert.equal(looksText("application/atom+xml", Buffer.from("<feed/>")), true);
});

it("enforces read limit when the server ignores Range", async () => {
  const config = loadConfig();
  const store = new TokenStore("/not-used");
  store.read = async () => ({
    access_token: "test",
    refresh_token: "test",
    expires_at: Date.now() + 3600000,
    username: "test",
  });
  const client = new JottaClient(config, store);
  const prev = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(10000), {
      headers: { "content-type": "application/octet-stream" },
    });
  try {
    const result = await client.readBytes(`${config.roots[0]}/large.bin`, {
      start: 0,
      end: 63,
    });
    assert.equal(result.bytes.length, 64);
  } finally {
    globalThis.fetch = prev;
  }
});

it("handles 0-byte files without issuing a Range request", async () => {
  const config = loadConfig();
  let readCalls = 0;
  const payload = await readFilePayload(
    {
      extraRootsFor: () => [],
      getNode: async (path) => ({
        kind: "file",
        name: "empty.txt",
        path,
        size: 0,
        mime: "text/plain",
      }),
      readBytes: async () => {
        readCalls += 1;
        return { bytes: Buffer.alloc(0), mime: "text/plain" };
      },
    },
    config,
    "/Archive/empty.txt",
  );
  assert.equal(readCalls, 0);
  assert.equal(payload.content, "");
  assert.equal(payload.truncated, false);
  assert.equal(payload.encoding, "utf8");
});

it("supports offset pagination with clean UTF-8 boundary trimming and line-range reads", async () => {
  const config = loadConfig();
  const text = "Linje 1: æøå\nLinje 2: 🚀 test\nLinje 3: slutt\n";
  const raw = Buffer.from(text, "utf8");

  const stub = {
    extraRootsFor: () => [],
    getNode: async (path: string) => ({
      kind: "file" as const,
      name: "utf8.txt",
      path,
      size: raw.length,
      mime: "text/plain",
    }),
    readBytes: async (_path: string, range?: { start: number; end: number }) => ({
      bytes: Buffer.from(range ? raw.subarray(range.start, range.end + 1) : raw),
      mime: "text/plain",
    }),
  };

  // Byte offset slicing across multi-byte characters reconstructs the exact original string losslessly
  let reconstructed = "";
  let offset: number | undefined = 0;
  let pages = 0;
  while (offset !== undefined && pages < 20) {
    const page = await readFilePayload(stub, config, "/Archive/utf8.txt", { offset, max_bytes: 7 });
    assert.equal(page.encoding, "utf8");
    assert.ok(!page.content.includes("\uFFFD"), `corrupt UTF-8 at offset=${offset}`);
    reconstructed += page.content;
    offset = page.nextOffset;
    pages += 1;
  }
  assert.equal(reconstructed, text);

  // Line-range read
  const lines = await readFilePayload(stub, config, "/Archive/utf8.txt", { start_line: 2, end_line: 2 });
  assert.equal(lines.content, "Linje 2: 🚀 test");
  assert.equal(lines.startLine, 2);
  assert.equal(lines.endLine, 2);
  assert.equal(lines.totalLines, 4);
  assert.equal(lines.hasMoreLines, true);

  // Direct boundary helper check
  const emoji = Buffer.from("🚀a", "utf8"); // 4-byte emoji + 'a'
  assert.equal(trimUtf8Boundaries(emoji.subarray(1), true, false).toString("utf8"), "a");
  assert.equal(trimUtf8Boundaries(emoji.subarray(0, 3), false, true).toString("utf8"), "");
});

it("percent-encodes ? and # in JFS paths to prevent query-string injection", async () => {
  const config = loadConfig();
  const store = new TokenStore("/not-used");
  store.read = async () => ({
    access_token: "test",
    refresh_token: "test",
    expires_at: Date.now() + 3_600_000,
    username: "user1",
  });
  const client = new JottaClient(config, store);
  const seenUrls: string[] = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (input) => {
    seenUrls.push(String(input));
    return new Response(
      `<file name="secret.pdf?mode=enableShare"><path>/user1/Jotta/Archive</path><currentRevision><size>1</size><mime>application/pdf</mime></currentRevision></file>`,
      { status: 200, headers: { "content-type": "application/xml" } },
    );
  };
  try {
    await client.getNode("/Archive/secret.pdf?mode=enableShare");
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0]!.includes("%3Fmode%3DenableShare"));
    assert.ok(!seenUrls[0]!.includes("?mode=enableShare"));
  } finally {
    globalThis.fetch = prev;
  }
});
