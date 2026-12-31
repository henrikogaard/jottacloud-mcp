import { XMLParser } from "fast-xml-parser";

export type JfsKind = "file" | "folder";

export type JfsEntry = {
  kind: JfsKind;
  name: string;
  path: string;
  size?: number;
  mime?: string;
  md5?: string;
  modified?: string;
  created?: string;
  state?: string;
  uuid?: string;
  revision?: number;
  deleted?: boolean;
  publicURI?: string;
  publicSharePath?: string;
  shareUrl?: string;
};

export type FileVersion = {
  revision: number;
  current: boolean;
  size?: number;
  md5?: string;
  state?: string;
  created?: string;
  modified?: string;
  mime?: string;
};

export type JfsListing = {
  publicURI?: string;
  publicSharePath?: string;
  kind: "folder";
  name: string;
  path: string;
  folders: JfsEntry[];
  files: JfsEntry[];
};

export type JfsFile = JfsEntry & { kind: "file" };
export type JfsNode = JfsListing | JfsFile;

export type JfsDevice = {
  name: string;
  displayName?: string;
  type?: string;
  size?: number;
  modified?: string;
  mountPoints?: string[];
};

export type JfsUserInfo = {
  username?: string;
  capacity?: number;
  usage?: number;
  devices: JfsDevice[];
};

export type ParsePathOptions = {
  device?: string;
  devicePrefix?: string;
  username?: string;
};

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
  parseTagValue: false,
  htmlEntities: true,
  processEntities: { enabled: true, maxTotalExpansions: 5_000, maxExpandedLength: 262_144 },
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function attr(node: Record<string, unknown>, key: string): string | undefined {
  const direct = node[key];
  if (typeof direct === "string") return direct;
  const prefixed = node[`@_${key}`];
  return typeof prefixed === "string" ? prefixed : undefined;
}

function text(node: unknown): string | undefined {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node && typeof node === "object" && "#text" in node) {
    const value = (node as { "#text"?: unknown })["#text"];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return undefined;
}

/**
 * Normalize legacy JFS timestamps like `2018-07-05-T15:08:02Z` to valid ISO-8601
 * (`2018-07-05T15:08:02Z`) so `Date.parse()` and chronological sorting work.
 */
export function normalizeJfsTimestamp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/^(\d{4}-\d{2}-\d{2})-T/, "$1T");
}

function withDevicePrefix(path: string, devicePrefix?: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (!devicePrefix) return normalized;
  const cleanPrefix = devicePrefix.startsWith("/") ? devicePrefix.replace(/\/+$/, "") : `/${devicePrefix.replace(/\/+$/, "")}`;
  if (normalized === cleanPrefix || normalized.startsWith(`${cleanPrefix}/`)) {
    return normalized;
  }
  return `${cleanPrefix}${normalized === "/" ? "" : normalized}`;
}

function stripUserDevice(jfsPath: string, devicePrefix?: string): string {
  const cleaned = jfsPath.startsWith("/") ? jfsPath : `/${jfsPath}`;
  const parts = cleaned.split("/").filter(Boolean);
  const stripped = parts.length >= 2 ? `/${parts.slice(2).join("/")}` : cleaned;
  return withDevicePrefix(stripped, devicePrefix);
}

function mapFile(
  raw: Record<string, unknown>,
  folderPath?: string,
  devicePrefix?: string,
  fromParentListing = false,
): JfsFile {
  const name = attr(raw, "name") ?? "unknown";
  const rev = (raw.currentRevision ?? {}) as Record<string, unknown>;
  const parent = folderPath ?? stripUserDevice(text(raw.path) ?? "", devicePrefix);
  const joined =
    !fromParentListing && (parent.endsWith(`/${name}`) || parent === `/${name}` || parent === name)
      ? parent.startsWith("/")
        ? parent
        : `/${parent}`
      : `${parent === "/" ? "" : parent}/${name}`.replace(/\/+/g, "/").replace(/^([^/])/, "/$1");
  const path = withDevicePrefix(joined, devicePrefix);
  return {
    kind: "file",
    name,
    path: path.startsWith("/") ? path : `/${path}`,
    uuid: attr(raw, "uuid"),
    size: numberish(text(rev.size) ?? text(raw.size)),
    mime: text(rev.mime) ?? text(raw.mime),
    md5: text(rev.md5) ?? text(raw.md5),
    modified: normalizeJfsTimestamp(text(rev.modified) ?? text(raw.modified)),
    created: normalizeJfsTimestamp(text(rev.created) ?? text(raw.created)),
    state: text(rev.state) ?? text(raw.state),
    revision: numberish(text(rev.number)),
    deleted: attr(raw, "deleted") != null,
    publicURI: text(raw.publicURI) ?? attr(raw, "publicURI"),
    publicSharePath: text(raw.publicSharePath) ?? attr(raw, "publicSharePath"),
  };
}

export function publicDownloadUrl(username: string, publicURI: string): string {
  const cleaned = publicURI.replace(/^\/+/, "");
  return `https://www.jottacloud.com/opin/io/downloadPublic/${encodeURIComponent(username)}/${cleaned}`;
}

function attachShareUrl(entry: JfsEntry, username: string): JfsEntry {
  if (!entry.publicURI) return entry;
  return { ...entry, shareUrl: publicDownloadUrl(username, entry.publicURI) };
}

export function withShareUrls<T extends JfsNode | JfsEntry>(node: T, username: string): T {
  if ("kind" in node && node.kind === "folder" && "files" in node) {
    const folder = node as JfsListing;
    return {
      ...folder,
      files: folder.files.map((f) => attachShareUrl(f, username)),
      folders: folder.folders.map((f) => attachShareUrl(f, username)),
    } as T;
  }
  return attachShareUrl(node as JfsEntry, username) as T;
}

function throwIfJfsError(data: Record<string, unknown>): void {
  if (!data.error) return;
  const err = data.error as Record<string, unknown>;
  const message = text(err.message) ?? "Jottacloud error";
  const code = text(err.code) ?? "";
  throw new Error(`Jottacloud error ${code}: ${message}`);
}

/** Convert JFS or liststream path text into an agent path (`/Archive/...` or `/@Device/Mount/...`). */
export function toAgentPath(rawPath: string, filename?: string, opts?: ParsePathOptions): string {
  let p = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const parts = p.split("/").filter(Boolean);
  const expectedDevice = (opts?.device ?? "Jotta").toLowerCase();
  const hasUserDevicePrefix =
    opts?.username != null
      ? parts.length >= 3 &&
        parts[0]?.toLowerCase() === opts.username.toLowerCase() &&
        parts[1]?.toLowerCase() === expectedDevice
      : parts.length >= 3 && parts[1]?.toLowerCase() === expectedDevice;
  if (hasUserDevicePrefix) {
    p = `/${parts.slice(2).join("/")}`;
  }
  if (filename) {
    p = `${p === "/" ? "" : p}/${filename}`;
  }
  p = p.replace(/\/+/g, "/");
  return withDevicePrefix(p.startsWith("/") ? p : `/${p}`, opts?.devicePrefix);
}

function mapListstreamFile(raw: Record<string, unknown>, opts?: ParsePathOptions): JfsEntry | undefined {
  const filename = text(raw.filename) ?? attr(raw, "name");
  const folder = text(raw.path);
  if (!folder || !filename || filename.includes("/") || filename === "." || filename === "..") return;
  const path = toAgentPath(folder, filename, opts);
  return {
    kind: "file",
    name: filename,
    path,
    size: numberish(text(raw.size)),
    md5: text(raw.md5),
    mime: text(raw.mime),
    modified: normalizeJfsTimestamp(text(raw.modified)),
    created: normalizeJfsTimestamp(text(raw.created)),
    state: text(raw.state),
    uuid: attr(raw, "uuid"),
    revision: numberish(text(raw.revision) ?? text(raw.number)),
    deleted: attr(raw, "deleted") != null,
  };
}

function mapListstreamFolder(raw: Record<string, unknown>, opts?: ParsePathOptions): JfsEntry | undefined {
  const rawPath = text(raw.path);
  if (!rawPath) return;
  // In mode=liststream, <path> already identifies the folder. Some listings
  // instead give the parent path and a separate name.
  const path = toAgentPath(rawPath, undefined, opts).replace(/\/+$/, "");
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const name = text(raw.name) || attr(raw, "name") || basename;
  if (!name || name.includes("/") || name === "." || name === "..") return;
  return {
    kind: "folder",
    name,
    path: name === basename ? path : `${path}/${name}`,
    modified: normalizeJfsTimestamp(text(raw.modified)),
    created: normalizeJfsTimestamp(text(raw.created)),
    deleted: attr(raw, "deleted") != null,
  };
}

/**
 * Parse rclone-style `?mode=liststream` XML (concatenated `<file>`/`<folder>`
 * elements, optionally wrapped). Paths are mount-relative (`/Archive/...`) or
 * device-prefixed (`/@Device/Backup/...`) for non-default devices.
 */
export function parseListstreamXml(xmlText: string, opts?: ParsePathOptions): JfsEntry[] {
  const stripped = xmlText.replace(/^\uFEFF/, "").trim();
  if (!stripped) return [];
  const inner = stripped.replace(/^<\?xml[^?]*\?>/i, "").trim();
  const wrapped = `<liststream>${inner}</liststream>`;
  const data = parser.parse(wrapped) as Record<string, unknown>;
  const files: JfsEntry[] = [];
  const folders: JfsEntry[] = [];
  const visit = (container: Record<string, unknown>): void => {
    throwIfJfsError(container);
    for (const [tag, value] of Object.entries(container)) {
      for (const item of asArray(value)) {
        if (!item || typeof item !== "object") continue;
        const node = item as Record<string, unknown>;
        if (tag === "file") {
          const file = mapListstreamFile(node, opts);
          if (file) files.push(file);
        } else if (tag === "folder") {
          const folder = mapListstreamFolder(node, opts);
          if (folder) folders.push(folder);
        } else {
          visit(node);
        }
      }
    }
  };
  visit(data);
  return [...folders, ...files];
}

export function parseMountPoints(xmlText: string): string[] {
  const data = parser.parse(xmlText) as Record<string, unknown>;
  throwIfJfsError(data);

  const devices = [
    ...asArray(data.device),
    ...asArray((data.user as { devices?: { device?: unknown } } | undefined)?.devices?.device),
    ...asArray((data.drive as { devices?: { device?: unknown } } | undefined)?.devices?.device),
  ];

  const mounts: string[] = [];
  const seen = new Set<string>();

  const collect = (node: Record<string, unknown> | undefined): void => {
    if (!node) return;
    const points = asArray((node.mountPoints as { mountPoint?: unknown } | undefined)?.mountPoint);
    for (const item of points) {
      const mp = item as Record<string, unknown>;
      const name = attr(mp, "name") ?? text(mp.name);
      if (!name) continue;
      const path = name.startsWith("/") ? name : `/${name}`;
      if (seen.has(path)) continue;
      seen.add(path);
      mounts.push(path);
    }
  };

  if (data.mountPoint) {
    collect({ mountPoints: { mountPoint: data.mountPoint } });
  }
  for (const device of devices) {
    collect(device as Record<string, unknown>);
  }
  if (mounts.length === 0 && data.mountPoints) {
    collect(data);
  }
  return mounts;
}

export function parseUserDevices(xmlText: string): JfsUserInfo {
  const data = parser.parse(xmlText) as Record<string, unknown>;
  throwIfJfsError(data);

  const root = (data.user ?? data.drive ?? data) as Record<string, unknown>;
  const rawDevices = asArray((root.devices as { device?: unknown } | undefined)?.device);

  const devices: JfsDevice[] = [];
  for (const item of rawDevices) {
    const dev = item as Record<string, unknown>;
    const name = text(dev.name) ?? attr(dev, "name");
    if (!name) continue;
    const points = asArray((dev.mountPoints as { mountPoint?: unknown } | undefined)?.mountPoint)
      .map((mp) => {
        const m = mp as Record<string, unknown>;
        const mName = attr(m, "name") ?? text(m.name);
        return mName ? (mName.startsWith("/") ? mName : `/${mName}`) : undefined;
      })
      .filter((v): v is string => Boolean(v));
    devices.push({
      name,
      displayName: text(dev.display_name) ?? attr(dev, "display_name"),
      type: text(dev.type) ?? attr(dev, "type"),
      size: numberish(text(dev.size)),
      modified: normalizeJfsTimestamp(text(dev.modified)),
      mountPoints: points.length ? points : undefined,
    });
  }

  return {
    username: text(root.username) ?? attr(root, "username"),
    capacity: numberish(text(root.capacity)),
    usage: numberish(text(root.usage)),
    devices,
  };
}

function numberish(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function parseVersions(xml: string): FileVersion[] {
  const data = parser.parse(xml) as Record<string, unknown>;
  throwIfJfsError(data);
  const file = data.file as Record<string, unknown> | undefined;
  if (!file || attr(file, "deleted") != null) throw new Error("Choose an active file for version history.");
  const history = file.revisions as { revision?: unknown } | undefined;
  const versions = new Map<number, FileVersion>();
  for (const item of [file.currentRevision, ...asArray(history?.revision)]) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const revision = numberish(text(row.number));
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 0 || versions.has(revision)) continue;
    versions.set(revision, {
      revision, current: item === file.currentRevision, size: numberish(text(row.size)), md5: text(row.md5),
      state: text(row.state), created: normalizeJfsTimestamp(text(row.created)),
      modified: normalizeJfsTimestamp(text(row.modified)), mime: text(row.mime),
    });
  }
  return [...versions.values()].sort((a, b) => b.revision - a.revision);
}

export function parseJfsXml(xmlText: string, opts?: { devicePrefix?: string }): JfsNode {
  const data = parser.parse(xmlText) as Record<string, unknown>;
  throwIfJfsError(data);

  if (data.file && !data.folder && !data.mountPoint) {
    const fileNode = data.file as Record<string, unknown>;
    return mapFile(fileNode, stripUserDevice(text(fileNode.path) ?? "", opts?.devicePrefix), opts?.devicePrefix, true);
  }

  const isMountPoint = Boolean(data.mountPoint && !data.folder);
  const root = (data.mountPoint ?? data.folder) as Record<string, unknown> | undefined;
  if (!root) {
    throw new Error("Unexpected JFS XML (neither file, folder, nor mountPoint)");
  }

  const name = attr(root, "name") ?? text(root.name) ?? "root";
  const rawParentPath = text(root.path);
  const folderPath = rawParentPath
    ? stripUserDevice(rawParentPath, opts?.devicePrefix)
    : withDevicePrefix(`/${name}`, opts?.devicePrefix);
  const selfPath =
    !rawParentPath || (isMountPoint && (folderPath === withDevicePrefix(`/${name}`, opts?.devicePrefix) || folderPath === `/${name}`))
      ? folderPath
      : `${folderPath === "/" ? "" : folderPath}/${name}`.replace(/\/+/g, "/");

  const folders = asArray((root.folders as { folder?: unknown } | undefined)?.folder).map((item) => {
    const f = item as Record<string, unknown>;
    const fname = attr(f, "name") ?? "folder";
    return {
      kind: "folder" as const,
      name: fname,
      path: `${selfPath}/${fname}`.replace(/\/+/g, "/"),
      deleted: attr(f, "deleted") != null,
    };
  });

  const files = asArray((root.files as { file?: unknown } | undefined)?.file).map((item) =>
    mapFile(item as Record<string, unknown>, selfPath, opts?.devicePrefix, true),
  );

  return {
    kind: "folder",
    name,
    publicURI: text(root.publicURI) ?? attr(root, "publicURI"),
    publicSharePath: text(root.publicSharePath) ?? attr(root, "publicSharePath"),
    path: selfPath.startsWith("/") ? selfPath : `/${selfPath}`,
    folders,
    files,
  };
}
