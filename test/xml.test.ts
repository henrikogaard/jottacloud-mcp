import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeJfsTimestamp,
  parseJfsXml,
  parseListstreamXml,
  parseMountPoints,
  parseUserDevices,
  publicDownloadUrl,
  toAgentPath,
  withShareUrls,
} from "../src/jotta/xml.ts";

const folderXml = `<?xml version="1.0" encoding="UTF-8"?>
<folder name="docs">
  <path xml:space="preserve">/user1/Jotta/Archive</path>
  <folders>
    <folder name="sub"/>
  </folders>
  <files>
    <file name="note.md" uuid="11111111-1111-1111-1111-111111111111">
      <currentRevision>
        <number>1</number>
        <state>COMPLETED</state>
        <created>2018-07-05-T15:08:02Z</created>
        <modified>2018-07-05-T15:08:02Z</modified>
        <mime>text/plain</mime>
        <size>12</size>
        <md5>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</md5>
      </currentRevision>
    </file>
  </files>
</folder>`;

const fileXml = `<?xml version="1.0" encoding="UTF-8"?>
<file name="note.md" uuid="11111111-1111-1111-1111-111111111111">
  <path xml:space="preserve">/user1/Jotta/Archive/docs</path>
  <currentRevision>
    <state>COMPLETED</state>
    <mime>text/plain</mime>
    <size>12</size>
    <md5>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</md5>
    <modified>2018-07-05-T15:08:02Z</modified>
  </currentRevision>
</file>`;

describe("parseJfsXml", () => {
  it("parses a folder listing into agent-style paths", () => {
    const node = parseJfsXml(folderXml);
    assert.equal(node.kind, "folder");
    if (node.kind !== "folder") return;
    assert.equal(node.folders[0]?.name, "sub");
    assert.equal(node.files[0]?.name, "note.md");
    assert.equal(node.files[0]?.path, "/Archive/docs/note.md");
    assert.equal(node.files[0]?.size, 12);
  });

  it("parses a single file", () => {
    const node = parseJfsXml(fileXml);
    assert.equal(node.kind, "file");
    assert.equal(node.name, "note.md");
    assert.equal(node.path, "/Archive/docs/note.md");
    assert.equal(node.mime, "text/plain");
  });

  it("parses enableShare publicURI", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<file name="note.md">
  <path xml:space="preserve">/user1/Jotta/Archive/docs</path>
  <publicURI>abc123public</publicURI>
  <publicSharePath>/user1/abc123public</publicSharePath>
  <currentRevision>
    <state>COMPLETED</state>
    <mime>text/plain</mime>
    <size>12</size>
  </currentRevision>
</file>`;
    const node = withShareUrls(parseJfsXml(xml), "user1");
    assert.equal(node.kind, "file");
    if (node.kind !== "file") return;
    assert.equal(node.publicURI, "abc123public");
    assert.equal(node.shareUrl, "https://www.jottacloud.com/opin/io/downloadPublic/user1/abc123public");
  });
});

describe("parseListstreamXml", () => {
  it("reads path-only folders and files in wrapped streams without inventing names", () => {
    const entries = parseListstreamXml(`<?xml version="1.0"?>
      <liststream>
        <folders>
          <folder><path xml:space="preserve">/user1/Jotta/Archive/Empty &amp; old/</path></folder>
          <folder deleted="true"><path>/Archive/removed</path></folder>
          <folder name="named"><path>/Archive</path></folder>
          <folder name="docs"><path>/Archive/docs</path></folder>
          <folder/>
        </folders>
        <files>
          <file><path>/Archive/docs</path><filename>readme.txt</filename></file>
          <file><path>/Archive/docs</path></file>
        </files>
      </liststream>`, { username: "user1" });
    assert.deepEqual(entries.map(({ name, path }) => [name, path]), [
      ["Empty & old", "/Archive/Empty & old"],
      ["removed", "/Archive/removed"],
      ["named", "/Archive/named"],
      ["docs", "/Archive/docs"],
      ["readme.txt", "/Archive/docs/readme.txt"],
    ]);
    assert.equal(entries[1]?.deleted, true);
  });

  it("preserves custom device roots on folders and surfaces wrapped JFS errors", () => {
    const entries = parseListstreamXml(
      "<result><folder><path>/user1/Laptop/Backup/photos</path></folder></result>",
      { username: "user1", device: "Laptop", devicePrefix: "/@Laptop" },
    );
    assert.equal(entries[0]?.path, "/@Laptop/Backup/photos");
    assert.throws(
      () => parseListstreamXml("<liststream><error><code>403</code><message>Denied</message></error></liststream>"),
      /403.*Denied/,
    );
  });

  it("parses concatenated file elements with mount-relative paths", () => {
    const xml = `<file>
  <path>/Archive/docs</path>
  <filename>a.md</filename>
  <md5>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</md5>
  <size>3</size>
</file>
<file>
  <path>/Archive/docs</path>
  <filename>b.md</filename>
  <size>4</size>
</file>`;
    const entries = parseListstreamXml(xml);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.path, "/Archive/docs/a.md");
    assert.equal(entries[0]?.name, "a.md");
    assert.equal(entries[0]?.size, 3);
    assert.equal(entries[1]?.path, "/Archive/docs/b.md");
  });

  it("strips user/device prefix when present (including non-Jotta devices)", () => {
    const xml = `<file>
      <path>/user1/Jotta/Archive/photos</path>
      <filename>x.jpg</filename>
      <size>9</size>
      <modified>2026-05-01-T10:15:00Z</modified>
    </file>`;
    const entries = parseListstreamXml(xml);
    assert.equal(entries[0]?.path, "/Archive/photos/x.jpg");
    assert.equal(entries[0]?.modified, "2026-05-01T10:15:00Z");

    const customXml = `<file>
      <path>/user1/MacBook/Backup/Docs</path>
      <filename>plan.md</filename>
      <size>15</size>
    </file>`;
    const customEntries = parseListstreamXml(customXml, {
      device: "MacBook",
      devicePrefix: "/@MacBook",
      username: "user1",
    });
    assert.equal(customEntries[0]?.path, "/@MacBook/Backup/Docs/plan.md");
  });
});

describe("parseUserDevices and normalizeJfsTimestamp", () => {
  it("parses account capacity, usage, and linked devices", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<user>
  <username>user1</username>
  <capacity>1000000</capacity>
  <usage>250000</usage>
  <devices>
    <device>
      <name>Jotta</name>
      <type>JOTTA</type>
      <size>200000</size>
    </device>
    <device>
      <name>MacBook</name>
      <display_name>Henrik MacBook</display_name>
      <type>MACBOOK</type>
      <size>50000</size>
    </device>
  </devices>
</user>`;
    const info = parseUserDevices(xml);
    assert.equal(info.capacity, 1000000);
    assert.equal(info.usage, 250000);
    assert.equal(info.devices.length, 2);
    assert.equal(info.devices[1]?.name, "MacBook");
    assert.equal(info.devices[1]?.displayName, "Henrik MacBook");
  });

  it("normalizes legacy JFS timestamps to ISO-8601", () => {
    assert.equal(normalizeJfsTimestamp("2018-07-05-T15:08:02Z"), "2018-07-05T15:08:02Z");
    assert.equal(normalizeJfsTimestamp("2026-12-31T00:00:00Z"), "2026-12-31T00:00:00Z");
    assert.ok(Number.isFinite(Date.parse(normalizeJfsTimestamp("2018-07-05-T15:08:02Z")!)));
  });
});

describe("parseMountPoints", () => {
  it("lists Archive, Sync, and Trash", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<device name="Jotta">
  <mountPoints>
    <mountPoint name="Archive"/>
    <mountPoint name="Sync"/>
    <mountPoint name="Trash"/>
  </mountPoints>
</device>`;
    assert.deepEqual(parseMountPoints(xml), ["/Archive", "/Sync", "/Trash"]);
  });
});

describe("toAgentPath / publicDownloadUrl", () => {
  it("joins filename onto a mount-relative folder", () => {
    assert.equal(toAgentPath("/Archive/docs", "a.md"), "/Archive/docs/a.md");
  });

  it("builds the public download URL", () => {
    assert.equal(
      publicDownloadUrl("user1", "abc"),
      "https://www.jottacloud.com/opin/io/downloadPublic/user1/abc",
    );
  });
});
