import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertAllowedPath, mapAgentPath, normalizeAgentPath, PathError } from "../src/jotta/paths.ts";
import { loadConfig } from "../src/config.ts";

describe("normalizeAgentPath", () => {
  it("collapses dots and duplicate slashes", () => {
    assert.equal(normalizeAgentPath("/Archive/./docs//a.md"), "/Archive/docs/a.md");
  });

  it("rejects relative paths", () => {
    assert.throws(() => normalizeAgentPath("Archive/docs"), PathError);
  });

  it("rejects escaping the root", () => {
    assert.throws(() => normalizeAgentPath("/Archive/../.."), PathError);
  });
});

describe("assertAllowedPath", () => {
  it("allows paths under a configured root", () => {
    assert.equal(assertAllowedPath("/Archive/docs/a.md", ["/Archive"]), "/Archive/docs/a.md");
  });

  it("rejects other mountpoints", () => {
    assert.throws(() => assertAllowedPath("/Sync/photos", ["/Archive"]), PathError);
  });

  it("rejects sibling escape via ..", () => {
    assert.throws(() => assertAllowedPath("/Archive/../Sync", ["/Archive"]), PathError);
  });
});

describe("mapAgentPath", () => {
  it("maps /Archive files onto JFS and allocate paths", () => {
    const mapped = mapAgentPath("/Archive/docs/a.md", ["/Archive"], "user1", "Jotta");
    assert.equal(mapped.jfsRelative, "user1/Jotta/Archive/docs/a.md");
    assert.equal(mapped.allocatePath, "/jfs/Jotta/Archive/docs/a.md");
    assert.equal(mapped.moveDest, "/user1/Jotta/Archive/docs/a.md");
  });

  it("maps trash when /Trash is an extra root", () => {
    const mapped = mapAgentPath("/Trash/note.md", ["/Archive", "/Trash"], "user1", "Jotta");
    assert.equal(mapped.jfsRelative, "user1/Jotta/Trash/note.md");
  });

  it("maps explicit /@DeviceName/Mount roots while enforcing sandbox", () => {
    const mapped = mapAgentPath("/@MacBook/Backup/Docs/a.md", ["/Archive", "/@MacBook/Backup"], "user1", "Jotta");
    assert.equal(mapped.device, "MacBook");
    assert.equal(mapped.devicePrefix, "/@MacBook");
    assert.equal(mapped.jfsRelative, "user1/MacBook/Backup/Docs/a.md");
    assert.equal(mapped.allocatePath, "/jfs/MacBook/Backup/Docs/a.md");

    // Explicit /@Jotta/Archive preserves /@Jotta prefix so returned paths stay under that configured root
    const explicitDefault = mapAgentPath("/@Jotta/Archive/a.md", ["/@Jotta/Archive"], "user1", "Jotta");
    assert.equal(explicitDefault.devicePrefix, "/@Jotta");

    // "/" root matches paths cleanly
    assert.equal(assertAllowedPath("/Archive/a.md", ["/"]), "/Archive/a.md");

    assert.throws(() => mapAgentPath("/@MacBook/Backup/Docs/a.md", ["/Archive"], "user1", "Jotta"), PathError);
    assert.throws(() => mapAgentPath("/@MacBook", ["/@MacBook"], "user1", "Jotta"), PathError);
  });

  it("loadConfig fails closed on unrecognized JOTTACLOUD_READ_ONLY values", () => {
    const prev = process.env.JOTTACLOUD_READ_ONLY;
    try {
      process.env.JOTTACLOUD_READ_ONLY = "ture";
      assert.equal(loadConfig().readOnly, true);
      process.env.JOTTACLOUD_READ_ONLY = "0";
      assert.equal(loadConfig().readOnly, false);
      process.env.JOTTACLOUD_READ_ONLY = "false";
      assert.equal(loadConfig().readOnly, false);
    } finally {
      if (prev === undefined) delete process.env.JOTTACLOUD_READ_ONLY;
      else process.env.JOTTACLOUD_READ_ONLY = prev;
    }
  });
});
