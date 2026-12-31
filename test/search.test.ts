import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { assertSafeRegex, buildDirectoryTree, compileGlob, searchContent, searchFiles, sortEntries } from "../src/search.ts";
import { parseListstreamXml, type JfsEntry, type JfsNode } from "../src/jotta/xml.ts";
import { buildZip } from "./helpers.ts";

const config = {
  ...loadConfig(),
  roots: ["/Archive"],
  limits: { ...loadConfig().limits, searchMaxVisits: 50, searchMaxMatches: 25 },
};

const sampleEntries: JfsEntry[] = [
  { kind: "folder", name: "2026", path: "/Archive/2026" },
  { kind: "folder", name: "notes", path: "/Archive/notes" },
  { kind: "folder", name: "node_modules", path: "/Archive/node_modules" },
  {
    kind: "file",
    name: "invoice-jan.pdf",
    path: "/Archive/2026/invoice-jan.pdf",
    size: 50_000,
    mime: "application/pdf",
    modified: "2026-01-15T10:00:00Z",
  },
  {
    kind: "file",
    name: "todo.md",
    path: "/Archive/notes/todo.md",
    size: 120,
    mime: "text/markdown",
    modified: "2026-12-20T08:00:00Z",
  },
  {
    kind: "file",
    name: "spec.docx",
    path: "/Archive/notes/spec.docx",
    size: 500,
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    modified: "2026-12-18T08:00:00Z",
  },
  {
    kind: "file",
    name: "deleted-old.md",
    path: "/Archive/notes/deleted-old.md",
    size: 80,
    mime: "text/markdown",
    modified: "2025-01-01T00:00:00Z",
    deleted: true,
  },
  {
    kind: "file",
    name: "pkg.json",
    path: "/Archive/node_modules/pkg.json",
    size: 40,
    mime: "application/json",
    modified: "2026-01-01T00:00:00Z",
  },
];

function createStubClient(entries = sampleEntries) {
  const docxBytes = buildZip([
    {
      name: "word/document.xml",
      data: `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Architecture milestone: Q4 launch</w:t></w:r></w:p></w:body></w:document>`,
    },
  ]);

  const fileContents: Record<string, { bytes: Buffer; mime: string }> = {
    "/Archive/notes/todo.md": {
      bytes: Buffer.from("# Tasks\n- Review Q4 launch plan\n- Ship MCP improvements\n", "utf8"),
      mime: "text/markdown",
    },
    "/Archive/notes/spec.docx": {
      bytes: docxBytes,
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    "/Archive/node_modules/pkg.json": {
      bytes: Buffer.from('{"name":"ignored"}', "utf8"),
      mime: "application/json",
    },
  };

  let liststreamCalls = 0;
  return {
    get liststreamCalls() {
      return liststreamCalls;
    },
    extraRootsFor: () => [],
    liststream: async () => {
      liststreamCalls += 1;
      return entries;
    },
    liststreamCached: async (_path: string, _extra?: string[], opts?: { refresh?: boolean }) => {
      if (opts?.refresh || liststreamCalls === 0) {
        liststreamCalls += 1;
        return { entries, cached: false };
      }
      return { entries, cached: true };
    },
    getNode: async (path: string): Promise<JfsNode> => {
      const found = entries.find((e) => e.path === path && e.kind === "file");
      if (found && found.kind === "file") {
        const buf = fileContents[path]?.bytes;
        return { ...found, kind: "file", size: buf ? buf.length : found.size };
      }
      const folders = entries.filter(
        (e) => e.kind === "folder" && e.path.startsWith(`${path}/`) && !e.path.slice(path.length + 1).includes("/"),
      );
      const files = entries.filter(
        (e) => e.kind === "file" && e.path.startsWith(`${path}/`) && !e.path.slice(path.length + 1).includes("/"),
      );
      return { kind: "folder", name: path.split("/").pop() ?? "root", path, folders, files };
    },
    readBytes: async (path: string, range?: { start: number; end: number }) => {
      const entry = fileContents[path];
      if (!entry) throw new Error(`Missing fixture ${path}`);
      const slice = range ? entry.bytes.subarray(range.start, range.end + 1) : entry.bytes;
      return { bytes: Buffer.from(slice), mime: entry.mime };
    },
  };
}

function textClient(text: string, size = Buffer.byteLength(text)) {
  const bytes = Buffer.from(text);
  return {
    ...createStubClient([{ kind: "file", name: "test.txt", path: "/Archive/test.txt", size }]),
    readBytes: async (
      _path: string,
      range?: { start: number; end: number },
      _extra?: string[],
      cap = config.limits.readMaxBytes,
    ) => ({
      bytes: bytes.subarray(range?.start ?? 0, Math.min((range?.end ?? bytes.length) + 1, cap)),
      mime: "text/plain",
    }),
  };
}

describe("search, directory tree, and content grep", () => {
  it("supports multi-token full-path search, filters, deleted exclusion, and pagination", async () => {
    const client = createStubClient();

    // Multi-token across folder + filename
    const invoice = await searchFiles(client, config, { query: "2026 invoice" });
    assert.equal(invoice.totalMatches, 1);
    assert.equal(invoice.matches[0]?.path, "/Archive/2026/invoice-jan.pdf");
    assert.equal(invoice.matches[0]?.uri, "jotta:///Archive/2026/invoice-jan.pdf");

    // Deleted entries are excluded by default
    const notes = await searchFiles(client, config, { path: "/Archive/notes", extensions: ["md"] });
    assert.equal(notes.totalMatches, 1);
    assert.equal(notes.matches[0]?.name, "todo.md");

    // Glob + date filter + pagination
    const recent = await searchFiles(client, config, {
      kind: "file",
      modified_after: "2026-12-01T00:00:00Z",
      sort_by: "modified",
      limit: 1,
    });
    assert.equal(recent.totalMatches, 2);
    assert.equal(recent.matches[0]?.name, "todo.md");
    assert.equal(recent.nextCursor, "1");

    const page2 = await searchFiles(client, config, {
      kind: "file",
      modified_after: "2026-12-01T00:00:00Z",
      sort_by: "modified",
      limit: 1,
      cursor: recent.nextCursor,
    });
    assert.equal(page2.matches[0]?.name, "spec.docx");
    assert.equal(page2.nextCursor, undefined);
    assert.equal(page2.cached, true);
  });

  it("builds a bounded directory_tree honoring exclusions and max_depth", async () => {
    const client = createStubClient();
    const res = await buildDirectoryTree(client, config, {
      path: "/Archive",
      max_depth: 2,
      exclude: ["node_modules"],
    });
    assert.equal(res.method, "liststream");
    const topNames = (res.tree.children ?? []).map((c) => c.name);
    assert.ok(topNames.includes("2026"));
    assert.ok(topNames.includes("notes"));
    assert.ok(!topNames.includes("node_modules"));
    const notesFolder = res.tree.children?.find((c) => c.name === "notes");
    assert.ok(notesFolder?.children?.some((c) => c.name === "todo.md"));
    assert.ok(!notesFolder?.children?.some((c) => c.name === "deleted-old.md"));
  });

  it("finds explicit and implied folders once, without reviving deleted paths or leaking siblings", async () => {
    const client = createStubClient(parseListstreamXml(`<liststream>
      <folder><path>/Archive/docs</path></folder>
      <folder><path>/Archive/docs/empty</path></folder>
      <folder><path>/Archive/docs/projects</path><modified>2026-09-30-T00:00:00Z</modified></folder>
      <folder deleted="true"><path>/Archive/docs/old</path></folder>
      <file><path>/Archive/docs/old/hidden</path><filename>hidden.md</filename></file>
      <file deleted="true"><path>/Archive/docs/deleted</path><filename>gone.md</filename></file>
      <file><path>/Archive/docs/projects/2026/notes</path><filename>a.txt</filename></file>
      <file><path>/Archive/docs/projects/2026/notes</path><filename>b.txt</filename></file>
      <file><path>/Archive/docs-extra/private</path><filename>c.txt</filename></file>
    </liststream>`));
    const path = "/Archive/docs";
    const folders = await searchFiles(client, config, { path, kind: "folder" });
    assert.deepEqual(folders.matches.map((m) => m.path).sort(), [
      "/Archive/docs/empty", "/Archive/docs/projects", "/Archive/docs/projects/2026", "/Archive/docs/projects/2026/notes",
    ]);
    assert.equal(folders.matches.find((f) => f.name === "projects")?.modified, "2026-09-30T00:00:00Z");
    const tree = await buildDirectoryTree(client, config, { path, include_files: false, max_depth: 3 });
    assert.deepEqual(tree.tree.children?.map((n) => n.name), ["empty", "projects"]);
    assert.equal(tree.tree.children?.[1]?.children?.[0]?.children?.[0]?.name, "notes");
    assert.equal(tree.truncated, false);
    const files = await searchFiles(client, config, { path, kind: "file" });
    assert.equal(files.totalMatches, 2);
    const withDeleted = await searchFiles(client, config, { path, include_deleted: true });
    assert.ok(withDeleted.matches.some((m) => m.name === "old" && m.deleted));
    assert.ok(withDeleted.matches.some((m) => m.name === "gone.md" && m.deleted));
  });

  it("reports the next visible level when depth cuts off a liststream or walk", async () => {
    for (const method of ["liststream", "walk"]) {
      const client = createStubClient();
      if (method === "walk") {
        client.liststreamCached = async () => { throw new Error("No stream"); };
        const getNode = client.getNode;
        client.getNode = async (path) => {
          assert.notEqual(path, "/Archive/node_modules");
          return getNode(path);
        };
      }
      const opts = { max_depth: 1, exclude: ["node_modules", "*.docx", "*.pdf"] };
      const tree = await buildDirectoryTree(client, config, opts);
      assert.equal(tree.method, method);
      assert.equal(tree.truncated, true);
      assert.equal(tree.entriesReturned, 2);
      const notes = tree.tree.children?.find((n) => n.name === "notes");
      assert.equal(notes?.truncated, true);
      assert.equal(notes?.childCount, 1);
      assert.equal(notes?.children, undefined);
      assert.equal(tree.tree.children?.find((n) => n.name === "2026")?.truncated, undefined);
      const foldersOnly = await buildDirectoryTree(client, config, { ...opts, include_files: false });
      assert.equal(foldersOnly.truncated, false);
    }
  });

  it("greps text files and optionally extracted DOCX documents with context lines", async () => {
    const client = createStubClient();
    const textOnly = await searchContent(client, config, {
      path: "/Archive/notes",
      query: "Q4 launch",
      context_lines: 1,
    });
    assert.equal(textOnly.matches.length, 1);
    assert.equal(textOnly.matches[0]?.path, "/Archive/notes/todo.md");
    assert.equal(textOnly.matches[0]?.line, 2);
    assert.deepEqual(textOnly.matches[0]?.before, ["# Tasks"]);

    const withDocs = await searchContent(client, config, {
      path: "/Archive/notes",
      query: "Q4\\s+launch",
      regex: true,
      include_documents: true,
    });
    assert.equal(withDocs.matches.length, 2);
    assert.ok(withDocs.matches.some((m) => m.path === "/Archive/notes/spec.docx"));
  });

  it("searches the requested byte budget and returns an excerpt around late literal matches", async () => {
    const prefix = ("x".repeat(4095) + "\n").repeat(129);
    const text = prefix + "y".repeat(9000) + "Needle" + "z".repeat(900);
    const result = await searchContent(textClient(text), config, {
      path: "/Archive", query: "needle", max_file_bytes: Buffer.byteLength(text),
    });
    assert.equal(result.truncated, false);
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]?.line, 130);
    assert.match(result.matches[0]!.text, /Needle/);
    assert.ok(result.matches[0]!.text.length <= 400);
  });

  it("locates the original text when case folding expands characters before a match", async () => {
    const text = "İ".repeat(1000) + "MATCH" + "x".repeat(2000);
    const result = await searchContent(textClient(text), config, { path: "/Archive", query: "match" });
    assert.match(result.matches[0]!.text, /MATCH/);
  });

  it("skips oversized regex lines without matching an artificial line end and reports incompleteness", async () => {
    const result = await searchContent(textClient("a".repeat(8192) + "b\n" + "x".repeat(500) + "a"), config, {
      path: "/Archive", query: "a$", regex: true,
    });
    assert.equal(result.truncated, true);
    assert.equal(result.regexLinesSkipped, 1);
    assert.deepEqual(result.matches.map((m) => m.line), [2]);
    assert.match(result.matches[0]!.text, /a$/);
  });

  it("marks partial file reads and per-file errors incomplete and sanitizes only when requested", async () => {
    const opts = { path: "/Archive", query: "match" };
    const partial = await searchContent(textClient("match", 100), config, opts);
    assert.equal(partial.truncated, true);
    assert.equal(partial.matches.length, 1);
    const client = textClient("match");
    client.readBytes = async () => { throw new Error("private upstream detail"); };
    const local = await searchContent(client, config, opts);
    assert.equal(local.truncated, true);
    assert.equal(local.errors?.[0]?.error, "private upstream detail");
    const http = await searchContent(client, config, { ...opts, sanitizeErrors: true });
    assert.equal(http.truncated, true);
    assert.equal(http.errors?.[0]?.error, "Unable to read this file.");
    assert.doesNotMatch(JSON.stringify(http), /private upstream detail/);
  });

  it("sorts entries by modified date descending and size descending", () => {
    const files = sampleEntries.filter((e) => e.kind === "file" && !e.deleted);
    const byModified = sortEntries(files, "modified");
    assert.equal(byModified[0]?.name, "todo.md");
    const bySize = sortEntries(files, "size");
    assert.equal(bySize[0]?.name, "invoice-jan.pdf");
  });

  it("evaluates pathological globs in linear time and rejects ReDoS regexes", () => {
    const start = Date.now();
    const matcher = compileGlob("a*a*a*a*a*a*a*a*a*a*a*a*a*b");
    assert.equal(matcher("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaac", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaac"), false);
    assert.ok(Date.now() - start < 200);

    const globPdf = compileGlob("**/*.{pdf,md}");
    assert.equal(globPdf("2026/sub/invoice.pdf", "invoice.pdf"), true);
    assert.equal(globPdf("2026/sub/photo.jpg", "photo.jpg"), false);

    assert.throws(() => assertSafeRegex("(a+)+$"), /Unsafe regex/);
    assert.throws(() => assertSafeRegex("(a|aa)+b"), /Unsafe regex/);
    assertSafeRegex("Q4\\s+launch");
  });
});
