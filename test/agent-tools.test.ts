import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { createJottaMcpServer } from "../src/create-server.ts";
import { createHttpApp } from "../src/http-app.ts";
import { PrivateOAuth } from "../src/auth/private-oauth.ts";
import { JottaClient, JottaError } from "../src/jotta/client.ts";
import type { JfsNode } from "../src/jotta/xml.ts";
import { buildMinimalPdf } from "./helpers.ts";

function md5(buf: Buffer | string): string {
  return createHash("md5").update(buf).digest("hex");
}

function createFakeClient(config: AppConfig) {
  const files = new Map<string, { bytes: Buffer; mime: string; modified: string }>([
    [
      "/Archive/docs/note.md",
      {
        bytes: Buffer.from("Line 1\nHello world\nLine 3\n", "utf8"),
        mime: "text/markdown",
        modified: "2026-12-20T12:00:00Z",
      },
    ],
    [
      "/Archive/docs/space name.txt",
      {
        bytes: Buffer.from("Decoded space content", "utf8"),
        mime: "text/plain",
        modified: "2026-12-19T12:00:00Z",
      },
    ],
    [
      "/Archive/docs/report.pdf",
      {
        bytes: buildMinimalPdf(["Quarterly Revenue 2026"]),
        mime: "application/pdf",
        modified: "2026-12-18T12:00:00Z",
      },
    ],
    [
      "/Archive/photos/big.jpg",
      {
        bytes: Buffer.alloc(600 * 1024, 0xff),
        mime: "image/jpeg",
        modified: "2026-12-21T12:00:00Z",
      },
    ],
  ]);

  const client = new JottaClient(config);

  client.hasSession = async () => true;
  client.getUsername = () => "user1";
  client.listMounts = async () => ["/Archive", "/Sync", "/Trash"];
  client.getAccountInfo = async (opts) =>
    opts?.sanitized
      ? {
          device: config.device,
          configuredRoots: config.roots,
          readOnly: opts.readOnly ?? config.readOnly,
          quota: {},
          devices: [],
          mounts: [],
        }
      : {
          username: "user1",
          email: "user@example.com",
          device: config.device,
          configuredRoots: config.roots,
          readOnly: opts?.readOnly ?? config.readOnly,
          localStagingDir: opts && "localStagingDir" in opts ? opts.localStagingDir : config.localStagingDir,
          quota: { usedBytes: 1000, capacityBytes: 10_000, percentUsed: 10 },
          devices: [
            { name: "Jotta", type: "JOTTA" },
            { name: "MacBook", type: "MACBOOK" },
          ],
          mounts: ["/Archive", "/Sync"],
        };

  client.getNode = async (path: string): Promise<JfsNode> => {
    const file = files.get(path);
    if (file) {
      return {
        kind: "file",
        name: path.split("/").pop()!,
        path,
        size: file.bytes.length,
        mime: file.mime,
        md5: md5(file.bytes),
        modified: file.modified,
      };
    }
    const prefix = path.endsWith("/") ? path : `${path}/`;
    const childFolders = new Set<string>();
    const childFiles: JfsNode[] = [];
    for (const [fPath, data] of files.entries()) {
      if (!fPath.startsWith(prefix)) continue;
      const rest = fPath.slice(prefix.length);
      if (rest.includes("/")) {
        childFolders.add(rest.split("/")[0]!);
      } else {
        childFiles.push({
          kind: "file",
          name: rest,
          path: fPath,
          size: data.bytes.length,
          mime: data.mime,
          md5: md5(data.bytes),
          modified: data.modified,
        });
      }
    }
    if (path === "/Archive/docs") {
      childFiles.push({
        kind: "file",
        name: "ghost.md",
        path: "/Archive/docs/ghost.md",
        size: 10,
        mime: "text/markdown",
        deleted: true,
      });
    }
    if (path === "/Archive" || childFolders.size > 0 || childFiles.length > 0) {
      return {
        kind: "folder",
        name: path.split("/").pop() || "Archive",
        path,
        folders: [...childFolders].map((name) => ({ kind: "folder", name, path: `${prefix}${name}` })),
        files: childFiles as Extract<JfsNode, { kind: "file" }>[],
      };
    }
    throw new JottaError(`Not found: ${path}`, 404);
  };

  client.liststreamCached = async (start: string) => {
    const prefix = start.endsWith("/") ? start : `${start}/`;
    const entries = [...files.entries()]
      .filter(([p]) => p.startsWith(prefix))
      .map(([p, data]) => ({
        kind: "file" as const,
        name: p.split("/").pop()!,
        path: p,
        size: data.bytes.length,
        mime: data.mime,
        md5: md5(data.bytes),
        modified: data.modified,
      }));
    return { entries, cached: false };
  };
  client.liststream = async (start: string) => (await client.liststreamCached(start)).entries;

  client.readBytes = async (path: string, range?: { start: number; end: number }) => {
    const file = files.get(path);
    if (!file) throw new Error(`Not found: ${path}`);
    const slice = range ? file.bytes.subarray(range.start, range.end + 1) : file.bytes;
    return { bytes: Buffer.from(slice), mime: file.mime };
  };

  client.readThumbnail = async () => ({
    bytes: Buffer.from("fake-thumb-jpeg"),
    mime: "image/jpeg",
  });

  client.mkdirParents = async () => undefined;

  client.writeFile = async (path: string, bytes: Buffer) => {
    files.set(path, { bytes: Buffer.from(bytes), mime: "text/plain", modified: new Date().toISOString() });
    return { state: "COMPLETED", skippedUpload: false, md5: md5(bytes) };
  };

  client.downloadToFile = async (remotePath: string, destPath: string) => {
    const file = files.get(remotePath);
    if (!file) throw new Error(`Not found: ${remotePath}`);
    await writeFile(destPath, file.bytes);
    return { bytes: file.bytes.length, md5: md5(file.bytes), mime: file.mime };
  };

  client.uploadFromFile = async (remotePath: string, localPath: string) => {
    const data = await readFile(localPath);
    files.set(remotePath, { bytes: data, mime: "application/octet-stream", modified: new Date().toISOString() });
    return { state: "COMPLETED", skippedUpload: false, bytes: data.length, md5: md5(data) };
  };

  return { client, files };
}

describe("end-to-end MCP agent tools, resources, prompts, staging, and edits", () => {
  it("supports reading, images, batch reads, edits, local staging, resources, completions, and prompts", async () => {
    const stagingDir = await mkdtemp(join(tmpdir(), "jotta-staging-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "jotta-outside-"));
    try {
      const config: AppConfig = {
        ...loadConfig(),
        roots: ["/Archive"],
        readOnly: false,
        localStagingDir: stagingDir,
        tokenStorePath: join(stagingDir, "session.json"),
      };
      const { client, files } = createFakeClient(config);
      const server = createJottaMcpServer(client, config);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "agent-test", version: "1.0.0" });

      await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);

      try {
        // Server instructions exposed on initialize
        assert.ok(mcp.getInstructions()?.includes("/Archive"));
        assert.ok(mcp.getInstructions()?.includes("read-write"));

        // list_directory filters deleted entries, sorts, and adds URIs
        const listed = await mcp.callTool({
          name: "list_directory",
          arguments: { path: "/Archive/docs", sort_by: "modified", sort_order: "desc" },
        });
        const listJson = JSON.parse((listed.content as { text: string }[])[0]!.text);
        assert.ok(!listJson.entries.some((e: { name: string }) => e.name === "ghost.md"));
        assert.equal(listJson.entries[0].name, "note.md");
        assert.equal(listJson.entries[0].uri, "jotta:///Archive/docs/note.md");

        // get_file_info returns metadata + resource_link
        const info = await mcp.callTool({ name: "get_file_info", arguments: { path: "/Archive/docs/note.md" } });
        const contentBlocks = info.content as Array<{ type: string; uri?: string }>;
        assert.ok(contentBlocks.some((b) => b.type === "resource_link" && b.uri === "jotta:///Archive/docs/note.md"));

        // read_file returns native MCP image block with thumbnail fallback for oversized photo
        const photo = await mcp.callTool({ name: "read_file", arguments: { path: "/Archive/photos/big.jpg" } });
        const photoBlocks = photo.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        assert.equal(photoBlocks.length, 2);
        assert.equal(JSON.parse(photoBlocks[0]!.text!).thumbnail, true);
        assert.equal(photoBlocks[1]!.type, "image");
        assert.equal(photoBlocks[1]!.mimeType, "image/jpeg");

        // read_file extracts PDF text automatically
        const pdfRead = await mcp.callTool({ name: "read_file", arguments: { path: "/Archive/docs/report.pdf" } });
        const pdfJson = JSON.parse((pdfRead.content as { text: string }[])[0]!.text);
        assert.equal(pdfJson.extractedFrom, "pdf");
        assert.ok(pdfJson.content.includes("Quarterly Revenue 2026"));

        // read_multiple_files isolates missing file errors
        const batch = await mcp.callTool({
          name: "read_multiple_files",
          arguments: { paths: ["/Archive/docs/note.md", "/Archive/docs/missing.md"] },
        });
        const batchJson = JSON.parse((batch.content as { text: string }[])[0]!.text);
        assert.equal(batchJson.files[0].content, "Line 1\nHello world\nLine 3\n");
        assert.ok(batchJson.files[1].error.includes("Not found"));

        // get_account_info exposes quota and devices
        const acct = await mcp.callTool({ name: "get_account_info", arguments: {} });
        const acctJson = JSON.parse((acct.content as { text: string }[])[0]!.text);
        assert.equal(acctJson.quota.percentUsed, 10);
        assert.ok(acctJson.devices.some((d: { name: string }) => d.name === "MacBook"));

        // edit_file dry_run + optimistic lock + apply
        const originalMd5 = md5(files.get("/Archive/docs/note.md")!.bytes);
        const badEdit = await mcp.callTool({
          name: "edit_file",
          arguments: {
            path: "/Archive/docs/note.md",
            edits: [{ old_text: "Hello world", new_text: "Hello Jottacloud" }],
            expected_md5: "00000000000000000000000000000000",
          },
        });
        assert.equal(badEdit.isError, true);

        const dryRun = await mcp.callTool({
          name: "edit_file",
          arguments: {
            path: "/Archive/docs/note.md",
            edits: [{ old_text: "Hello world", new_text: "Hello Jottacloud" }],
            expected_md5: originalMd5,
            dry_run: true,
          },
        });
        const dryJson = JSON.parse((dryRun.content as { text: string }[])[0]!.text);
        assert.equal(dryJson.dryRun, true);
        assert.ok(dryJson.diff.includes("+Hello Jottacloud"));
        assert.equal(files.get("/Archive/docs/note.md")!.bytes.toString("utf8"), "Line 1\nHello world\nLine 3\n");

        const applied = await mcp.callTool({
          name: "edit_file",
          arguments: {
            path: "/Archive/docs/note.md",
            edits: [{ old_text: "Hello world", new_text: "Hello Jottacloud" }],
            expected_md5: originalMd5,
          },
        });
        assert.equal(applied.isError, undefined);
        assert.ok(files.get("/Archive/docs/note.md")!.bytes.toString("utf8").includes("Hello Jottacloud"));

        // write_file expected_md5 mismatch fails closed
        const conflict = await mcp.callTool({
          name: "write_file",
          arguments: {
            path: "/Archive/docs/note.md",
            content: "stale write",
            expected_md5: originalMd5,
          },
        });
        assert.equal(conflict.isError, true);

        // Local staging download + upload + traversal/symlink rejection
        const dl = await mcp.callTool({
          name: "download_to_local",
          arguments: { remote_path: "/Archive/docs/report.pdf", local_path: "downloads/report.pdf" },
        });
        const realStagingDir = await realpath(stagingDir);
        const dlJson = JSON.parse((dl.content as { text: string }[])[0]!.text);
        assert.equal(dlJson.verified, true);
        assert.ok(dlJson.localPath.startsWith(realStagingDir));

        const escapeDl = await mcp.callTool({
          name: "download_to_local",
          arguments: { remote_path: "/Archive/docs/report.pdf", local_path: "../../escape.pdf" },
        });
        assert.equal(escapeDl.isError, true);

        await writeFile(join(outsideDir, "secret.txt"), "top-secret");
        await symlink(join(outsideDir, "secret.txt"), join(stagingDir, "evil-link.txt"));
        const symlinkUpload = await mcp.callTool({
          name: "upload_from_local",
          arguments: { local_path: "evil-link.txt", remote_path: "/Archive/docs/stolen.txt" },
        });
        assert.equal(symlinkUpload.isError, true);

        // Dangling symlink and internal symlink are both rejected
        await symlink(join(outsideDir, "does-not-exist.txt"), join(stagingDir, "dangling.txt"));
        const danglingDl = await mcp.callTool({
          name: "download_to_local",
          arguments: { remote_path: "/Archive/docs/note.md", local_path: "dangling.txt", overwrite: true },
        });
        assert.equal(danglingDl.isError, true);

        await writeFile(join(stagingDir, "real-inside.txt"), "inside");
        await symlink(join(stagingDir, "real-inside.txt"), join(stagingDir, "inside-link.txt"));
        const insideLinkUpload = await mcp.callTool({
          name: "upload_from_local",
          arguments: { local_path: "inside-link.txt", remote_path: "/Archive/docs/from-link.txt" },
        });
        assert.equal(insideLinkUpload.isError, true);

        // Strict UTF-8 check on edit_file refuses Latin-1 bytes
        files.set("/Archive/docs/latin1.txt", {
          bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9]),
          mime: "text/plain",
          modified: "2026-12-20T12:00:00Z",
        });
        const latin1Edit = await mcp.callTool({
          name: "edit_file",
          arguments: {
            path: "/Archive/docs/latin1.txt",
            edits: [{ old_text: "caf", new_text: "tea" }],
          },
        });
        assert.equal(latin1Edit.isError, true);

        // Query strings in resource URIs are rejected (blocks ?mode=enableShare injection)
        await assert.rejects(() =>
          mcp.readResource({ uri: "jotta:///Archive/docs/note.md?mode=enableShare" }),
        );

        // /Trash is blocked for normal search/list/read tools
        const trashSearch = await mcp.callTool({ name: "search_files", arguments: { path: "/Trash" } });
        assert.equal(trashSearch.isError, true);

        await writeFile(join(stagingDir, "upload.txt"), "Uploaded via local staging");
        const up = await mcp.callTool({
          name: "upload_from_local",
          arguments: { local_path: "upload.txt", remote_path: "/Archive/docs/uploaded.txt" },
        });
        assert.equal(up.isError, undefined);
        assert.equal(files.get("/Archive/docs/uploaded.txt")!.bytes.toString("utf8"), "Uploaded via local staging");

        // Resources: list configured roots, decode URI spaces, read folder JSON, and complete paths
        const resList = await mcp.listResources();
        assert.ok(resList.resources.some((r) => r.uri === "jotta:///Archive"));

        const decodedFile = await mcp.readResource({ uri: "jotta:///Archive/docs/space%20name.txt" });
        assert.equal((decodedFile.contents[0] as { text?: string }).text, "Decoded space content");

        const folderRes = await mcp.readResource({ uri: "jotta:///Archive/docs" });
        assert.equal(folderRes.contents[0]?.mimeType, "application/json");
        assert.ok((folderRes.contents[0] as { text?: string }).text?.includes("note.md"));

        const completed = await mcp.complete({
          ref: { type: "ref/resource", uri: "jotta:///{+path}" },
          argument: { name: "path", value: "Archive/docs/re" },
        });
        assert.deepEqual(completed.completion.values, ["Archive/docs/report.pdf"]);

        // Prompts
        const prompts = await mcp.listPrompts();
        assert.ok(prompts.prompts.some((p) => p.name === "find_in_jottacloud"));
        assert.ok(prompts.prompts.some((p) => p.name === "summarize_folder"));
        assert.ok(prompts.prompts.some((p) => p.name === "recent_changes"));
        const prompt = await mcp.getPrompt({ name: "find_in_jottacloud", arguments: { topic: "revenue" } });
        assert.ok(JSON.stringify(prompt.messages).includes("revenue"));
      } finally {
        await mcp.close();
        await server.close();
      }
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("preserves concurrent changes, UTF-8 markers and transfer sources across path aliases", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "jotta-edit-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const config = {
      ...loadConfig(), roots: ["/Archive", "/@Jotta/Archive"], device: "Jotta",
      readOnly: false, tokenStorePath: join(dir, "session.json"),
    };
    const { client, files } = createFakeClient(config);
    const server = createJottaMcpServer(client, config);
    const [toServer, toClient] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "write-test", version: "1" });
    await Promise.all([server.connect(toClient), mcp.connect(toServer)]);
    t.after(async () => { await mcp.close(); await server.close(); });

    const path = "/Archive/docs/note.md";
    const file = files.get(path)!;
    file.bytes = Buffer.from("\uFEFFold\n");
    const edit = { path, expected_md5: md5(file.bytes), edits: [{ old_text: "old", new_text: "new" }] };
    const originalRead = client.readBytes;
    // The range comes from old metadata. Appended bytes lie outside it.
    client.readBytes = async (...args) => {
      file.bytes = Buffer.concat([file.bytes, Buffer.from("another writer\n")]);
      return originalRead(...args);
    };
    const changed = await mcp.callTool({ name: "edit_file", arguments: edit });
    assert.equal(changed.isError, true);
    assert.match(JSON.stringify(changed.content), /changed remotely/);
    assert.equal(files.get(path)!.bytes.toString(), "\uFEFFold\nanother writer\n");

    client.readBytes = async () => ({ bytes: Buffer.from("\uFEFFold\nother content!\n") });
    edit.expected_md5 = md5(file.bytes);
    assert.equal((await mcp.callTool({ name: "edit_file", arguments: edit })).isError, true);
    client.readBytes = originalRead;
    const results = await Promise.all([1, 2].map(() => mcp.callTool({ name: "edit_file", arguments: edit })));
    assert.equal(results.filter((r) => !r.isError).length, 1);
    assert.equal(files.get(path)!.bytes.toString(), "\uFEFFnew\nanother writer\n");

    const absent = "/Archive/new/note.md";
    client.mkdirParents = async () => { files.set(absent, file); };
    const create = await mcp.callTool({ name: "write_file", arguments: { path: absent, content: "mine" } });
    assert.equal(create.isError, true);
    assert.equal(files.get(absent), file);

    let mutations = 0;
    client.softDelete = client.copy = client.move = client.mkdirParents = async () => { mutations++; };
    for (const name of ["copy_file", "move_file"]) {
      for (const [from, to] of [
        ["/@Jotta/Archive/docs/note.md", path], [path, "/@Jotta/Archive/docs/note.md"],
        [path, "/Archive/docs"], ["/Archive/docs", path], ["/Archive/missing", path],
      ]) {
        const result = await mcp.callTool({ name, arguments: { from, to, overwrite: true } });
        assert.equal(result.isError, true);
      }
    }
    const restore = await mcp.callTool({ name: "restore_file", arguments: { from: "/Trash/missing", to: path, overwrite: true } });
    assert.equal(restore.isError, true);
    assert.equal(mutations, 0);
    const valid = await mcp.callTool({ name: "copy_file", arguments: { from: path, to: absent, overwrite: true } });
    assert.ok(!valid.isError);
    assert.equal(mutations, 2);
  });

  it("exposes read-only agent tools over HTTP only when JOTTACLOUD_HTTP_AGENT_TOOLS is enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jotta-http-agent-"));
    const issuer = new URL("http://127.0.0.1");
    const redirect = "http://127.0.0.1:9998/callback";
    const password = "synthetic-private-service-password-123456";
    const oauth = new PrivateOAuth(join(dir, "oauth.json"), issuer, password, [redirect], ["/Archive"], true);
    await oauth.load();

    const config: AppConfig = {
      ...loadConfig(),
      roots: ["/Archive"],
      readOnly: false,
      localStagingDir: dir,
      indexDir: dir, cliPath: join(dir, "unused"), cliStatus: true, photoRoots: ["Photos/Timeline"], ocrDir: dir,
      httpAgentTools: true,
    };
    const { client } = createFakeClient(config);

    const server = createServer();
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    issuer.port = String((server.address() as import("node:net").AddressInfo).port);
    const url = issuer.origin;
    server.on("request", createHttpApp(client, config, oauth));

    try {
      const reg = await (
        await fetch(`${url}/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            redirect_uris: [redirect],
            client_name: "Agent HTTP Test",
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code"],
            response_types: ["code"],
          }),
        })
      ).json();

      const verifier = "b".repeat(64);
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const auth = await fetch(
        `${url}/authorize?${new URLSearchParams({
          client_id: reg.client_id,
          redirect_uri: redirect,
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: "jottacloud.read",
          state: "s",
          resource: `${url}/mcp`,
        })}`,
      );
      const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
      const reqId = (await auth.text()).match(/name="request" value="([^"]+)"/)![1]!;
      const allowed = await fetch(`${url}/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: url },
        body: new URLSearchParams({ request: reqId, password, decision: "allow" }),
        redirect: "manual",
      });
      const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
      const tokens = await (
        await fetch(`${url}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: reg.client_id,
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
            resource: `${url}/mcp`,
          }),
        })
      ).json();

      const model = new Client({ name: "headless-http-agent", version: "1" });
      await model.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
        }),
      );
      try {
        const { tools } = await model.listTools();
        const names = tools.map((t) => t.name);
        assert.ok(names.includes("read_file"));
        assert.ok(names.includes("directory_tree"));
        assert.ok(names.includes("search_files"));
        assert.ok(names.includes("search_content"));
        // Never expose login, trash, local disk staging, or writes over HTTP
        assert.equal("ocr" in (tools.find(t => t.name === "read_file")?.inputSchema.properties ?? {}), false);
        for (const forbidden of ["login", "list_trash", "list_file_versions", "read_file_version", "get_share_info",
          "index_directory", "search_index", "get_backup_status", "list_photos", "download_to_local", "write_file", "edit_file", "delete_file"]) {
          assert.ok(!names.includes(forbidden), `HTTP must not expose ${forbidden}`);
        }
        const readRes = await model.callTool({ name: "read_file", arguments: { path: "/Archive/docs/note.md" } });
        assert.ok(JSON.stringify(readRes.content).includes("Hello world"));

        // HTTP creates a fresh protocol server per request. Search cursors must still work.
        const query = { path: "/Archive/docs", query: "e", max_files: 1 };
        const first = await model.callTool({ name: "search_content", arguments: query });
        assert.ok(first.structuredContent?.nextCursor);
        const second = await model.callTool({
          name: "search_content", arguments: { ...query, cursor: first.structuredContent.nextCursor },
        });
        assert.ok(!second.isError);
        assert.equal(second.structuredContent?.nextCursor, undefined);

        client.readBytes = async () => { throw new Error("private service detail"); };
        const grep = await model.callTool({ name: "search_content", arguments: { path: "/Archive/docs", query: "Hello" } });
        assert.ok(!grep.isError);
        assert.match(JSON.stringify(grep.content), /Unable to read this file/);
        assert.doesNotMatch(JSON.stringify(grep.content), /private service detail/);

        // Sanitized get_account_info in HTTP mode does not leak localStagingDir or email
        const acctRes = await model.callTool({ name: "get_account_info", arguments: {} });
        const acctJson = JSON.parse((acctRes.content as { text: string }[])[0]!.text);
        assert.equal(acctJson.localStagingDir, undefined);
        assert.equal(acctJson.email, undefined);
        assert.deepEqual(acctJson.devices, []);

        // Changing httpAgentTools policy invalidates previously issued tokens
        const uiOnlyPolicy = new PrivateOAuth(join(dir, "oauth.json"), issuer, password, [redirect], ["/Archive"], false);
        await uiOnlyPolicy.load();
        await assert.rejects(() => uiOnlyPolicy.verifyAccessToken(tokens.access_token));
      } finally {
        await model.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
