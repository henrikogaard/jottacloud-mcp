import { inflateRawSync } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import { getDocumentProxy } from "unpdf";

export type ExtractedFormat = "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";

export type ExtractOptions = {
  name: string;
  mime?: string;
  maxChars: number;
  startPage?: number;
  endPage?: number;
  sheet?: string;
};

export type ExtractedDocument = {
  format: ExtractedFormat;
  text: string;
  truncated: boolean;
  totalPages?: number;
  startPage?: number;
  endPage?: number;
  sheets?: string[];
};

const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_XLSX_COLS = 1024;

const entityLimits = {
  enabled: true,
  maxTotalExpansions: 5_000,
  maxExpandedLength: 262_144,
} as const;

const orderedXml = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: false,
  parseTagValue: false,
  htmlEntities: true,
  processEntities: entityLimits,
});

const plainXml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
  parseTagValue: false,
  htmlEntities: true,
  processEntities: entityLimits,
});

function assertSafeXml(xml: string): string {
  if (/<!\s*doctype\b/i.test(xml) || /<!\s*entity\b/i.test(xml)) {
    throw new Error("Refusing to parse untrusted XML containing DOCTYPE or ENTITY declarations");
  }
  return xml;
}

export function detectDocumentFormat(name: string, mime?: string): ExtractedFormat | undefined {
  const lower = name.toLowerCase();
  const m = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (lower.endsWith(".pdf") || m === "application/pdf") return "pdf";
  if (
    lower.endsWith(".docx") ||
    m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (
    lower.endsWith(".xlsx") ||
    m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (
    lower.endsWith(".pptx") ||
    m === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (lower.endsWith(".odt") || m === "application/vnd.oasis.opendocument.text") return "odt";
  if (lower.endsWith(".ods") || m === "application/vnd.oasis.opendocument.spreadsheet") return "ods";
  if (lower.endsWith(".odp") || m === "application/vnd.oasis.opendocument.presentation") return "odp";
  return undefined;
}

export async function extractDocumentText(
  bytes: Buffer,
  opts: ExtractOptions,
): Promise<ExtractedDocument> {
  const format = detectDocumentFormat(opts.name, opts.mime);
  if (!format) {
    throw new Error(`Unsupported document format: ${opts.name}`);
  }
  switch (format) {
    case "pdf":
      return extractPdf(bytes, opts);
    case "docx":
      return extractDocx(bytes, opts);
    case "xlsx":
      return extractXlsx(bytes, opts);
    case "pptx":
      return extractPptx(bytes, opts);
    case "odt":
    case "ods":
    case "odp":
      return extractOpenDocument(bytes, format, opts);
  }
}

function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

async function extractPdf(bytes: Buffer, opts: ExtractOptions): Promise<ExtractedDocument> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const totalPages = pdf.numPages;
    if (totalPages === 0) {
      return { format: "pdf", text: "", truncated: false, totalPages: 0 };
    }
    const startPage = Math.max(1, Math.min(opts.startPage ?? 1, totalPages));
    const endPage = Math.max(startPage, Math.min(opts.endPage ?? totalPages, totalPages));

    const parts: string[] = [];
    let totalLen = 0;
    let charTruncated = false;
    let lastExtractedPage = startPage - 1;

    for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const tc = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = "";
      for (const item of tc.items) {
        if (!("str" in item)) continue;
        const str = String(item.str);
        if (currentLine && str && !currentLine.endsWith(" ") && !str.startsWith(" ")) {
          currentLine += " ";
        }
        currentLine += str;
        if ("hasEOL" in item && item.hasEOL) {
          lines.push(currentLine.trimEnd());
          currentLine = "";
        }
      }
      if (currentLine.trim()) lines.push(currentLine.trimEnd());
      const block = `--- Page ${pageNum} ---\n${lines.join("\n").trim()}`;
      const sepLen = parts.length > 0 ? 2 : 0;

      if (totalLen + sepLen + block.length > opts.maxChars) {
        const allow = Math.max(0, opts.maxChars - totalLen - sepLen);
        if (allow > 0) {
          parts.push(block.slice(0, allow));
          lastExtractedPage = pageNum;
        }
        charTruncated = true;
        break;
      }
      parts.push(block);
      totalLen += sepLen + block.length;
      lastExtractedPage = pageNum;
    }

    const pageTruncated = startPage > 1 || lastExtractedPage < totalPages;
    return {
      format: "pdf",
      text: parts.join("\n\n"),
      truncated: charTruncated || pageTruncated,
      totalPages,
      startPage,
      endPage: Math.max(startPage, lastExtractedPage),
    };
  } finally {
    const disposable = pdf as { cleanup?: () => Promise<void>; destroy?: () => Promise<void> };
    await disposable.cleanup?.().catch(() => undefined);
    await disposable.destroy?.().catch(() => undefined);
  }
}

type ZipEntryMeta = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

/** Minimal bounded ZIP reader with strict zip-bomb caps, ZIP64 detection, and no external deps. */
export function readZipEntries(buf: Buffer): Map<string, () => Buffer> {
  const eocdOffset = findEocd(buf);
  if (eocdOffset < 0) {
    throw new Error("Invalid archive: missing ZIP end-of-central-directory");
  }
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Unsupported ZIP64 archive");
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive has too many entries (${entryCount} > ${MAX_ZIP_ENTRIES})`);
  }
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > buf.length || cdEnd > eocdOffset) {
    throw new Error("Invalid archive: central directory out of bounds");
  }

  const metas: ZipEntryMeta[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid archive: malformed central directory entry");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error("Unsupported ZIP64 entry");
    }
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new Error("Invalid archive: central directory entry exceeds bounds");
    }
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = nextCursor;

    if (name.includes("\0") || name.startsWith("/") || name.split("/").includes("..")) {
      continue;
    }
    metas.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
  }

  let totalInflated = 0;
  const entries = new Map<string, () => Buffer>();
  for (const meta of metas) {
    entries.set(meta.name, () => {
      const off = meta.localHeaderOffset;
      if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
        throw new Error(`Invalid archive: corrupt local header for ${meta.name}`);
      }
      const localNameLen = buf.readUInt16LE(off + 26);
      const localExtraLen = buf.readUInt16LE(off + 28);
      const dataStart = off + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + meta.compressedSize;
      if (dataEnd > buf.length) {
        throw new Error(`Invalid archive: truncated entry ${meta.name}`);
      }
      const slice = buf.subarray(dataStart, dataEnd);
      const remaining = Math.min(MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES - totalInflated);
      if (remaining <= 0) {
        throw new Error("Archive exceeds safe decompression limit");
      }
      let out: Buffer;
      if (meta.method === 0) {
        if (slice.length > remaining) throw new Error("Archive entry exceeds safe decompression limit");
        out = Buffer.from(slice);
      } else if (meta.method === 8) {
        out = inflateRawSync(slice, { maxOutputLength: remaining });
      } else {
        throw new Error(`Unsupported ZIP compression method ${meta.method} for ${meta.name}`);
      }
      totalInflated += out.length;
      return out;
    });
  }
  return entries;
}

function findEocd(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

type OrderedNode = Record<string, unknown>;

function collectXmlText(nodes: unknown, opts: { paraTags: Set<string>; cellTag?: string; rowTag?: string }): string {
  const lines: string[] = [];

  const extractInline = (nodeList: unknown): string => {
    if (!Array.isArray(nodeList)) return "";
    let out = "";
    for (const item of nodeList as OrderedNode[]) {
      if ("#text" in item) {
        out += String(item["#text"] ?? "");
        continue;
      }
      for (const [tag, value] of Object.entries(item)) {
        if (tag === ":@") continue;
        if (tag === "w:tab" || tag === "text:tab") {
          out += "\t";
        } else if (tag === "w:br" || tag === "w:cr" || tag === "text:line-break" || tag === "a:br") {
          out += "\n";
        } else if (tag === "text:s") {
          out += " ";
        } else {
          out += extractInline(value);
        }
      }
    }
    return out;
  };

  const walk = (nodeList: unknown): void => {
    if (!Array.isArray(nodeList)) return;
    for (const item of nodeList as OrderedNode[]) {
      for (const [tag, value] of Object.entries(item)) {
        if (tag === ":@" || tag === "#text") continue;
        if (opts.rowTag && tag === opts.rowTag) {
          const cells: string[] = [];
          const findCells = (children: unknown) => {
            if (!Array.isArray(children)) return;
            for (const c of children as OrderedNode[]) {
              for (const [ctag, cval] of Object.entries(c)) {
                if (ctag === ":@" || ctag === "#text") continue;
                if (ctag === opts.cellTag) {
                  cells.push(extractInline(cval).replace(/\s+/g, " ").trim());
                } else {
                  findCells(cval);
                }
              }
            }
          };
          findCells(value);
          if (cells.some(Boolean)) lines.push(cells.join("\t"));
          continue;
        }
        if (opts.paraTags.has(tag)) {
          const text = extractInline(value).trimEnd();
          if (text.trim().length > 0) lines.push(text);
          continue;
        }
        walk(value);
      }
    }
  };

  walk(nodes);
  return lines.join("\n");
}

function extractDocx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const parts = ["word/document.xml"];
  for (const name of [...zip.keys()].sort()) {
    if (/^word\/(header|footer)\d*\.xml$/i.test(name)) {
      parts.push(name);
    }
  }
  const chunks: string[] = [];
  for (const part of parts) {
    const read = zip.get(part);
    if (!read) continue;
    const parsed = orderedXml.parse(assertSafeXml(read().toString("utf8")));
    const text = collectXmlText(parsed, {
      paraTags: new Set(["w:p"]),
      rowTag: "w:tr",
      cellTag: "w:tc",
    });
    if (text) chunks.push(text);
  }
  const clipped = clampText(chunks.join("\n\n"), opts.maxChars);
  return { format: "docx", text: clipped.text, truncated: clipped.truncated };
}

function asArray<T>(val: T | T[] | undefined): T[] {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

function xmlScalar(node: unknown): string {
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(xmlScalar).join("");
  if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if ("#text" in rec) return String(rec["#text"] ?? "");
    if ("t" in rec) return xmlScalar(rec.t);
    if ("r" in rec) return xmlScalar(rec.r);
  }
  return "";
}

function colRefToIndex(ref: string): number {
  const match = ref.match(/^([A-Z]{1,3})(?:\d|$)/i);
  if (!match) return -1;
  const letters = match[1]!.toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  const zeroBased = idx - 1;
  return zeroBased >= 0 && zeroBased < MAX_XLSX_COLS ? zeroBased : -1;
}

function extractSharedStrings(zip: Map<string, () => Buffer>): string[] {
  const read = zip.get("xl/sharedStrings.xml");
  if (!read) return [];
  const data = plainXml.parse(assertSafeXml(read().toString("utf8"))) as { sst?: { si?: unknown } };
  const items = asArray(data.sst?.si);
  return items.map((si) => xmlScalar(si));
}

function extractXlsx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const shared = extractSharedStrings(zip);

  const relMap = new Map<string, string>();
  const relsRead = zip.get("xl/_rels/workbook.xml.rels");
  if (relsRead) {
    const relsData = plainXml.parse(assertSafeXml(relsRead().toString("utf8"))) as {
      Relationships?: { Relationship?: unknown };
    };
    for (const rel of asArray(relsData.Relationships?.Relationship) as Record<string, unknown>[]) {
      const id = String(rel["@_Id"] ?? "");
      let target = String(rel["@_Target"] ?? "").replace(/^\/+/, "");
      if (target && !target.startsWith("xl/")) target = `xl/${target}`;
      if (id && target) relMap.set(id, target);
    }
  }

  const sheetDefs: { name: string; path: string }[] = [];
  const wbRead = zip.get("xl/workbook.xml");
  if (wbRead) {
    const wbData = plainXml.parse(assertSafeXml(wbRead().toString("utf8"))) as {
      workbook?: { sheets?: { sheet?: unknown } };
    };
    const sheets = asArray(wbData.workbook?.sheets?.sheet) as Record<string, unknown>[];
    for (let i = 0; i < sheets.length; i++) {
      const s = sheets[i]!;
      const name = String(s["@_name"] ?? `Sheet${i + 1}`);
      const rid = String(s["@_r:id"] ?? s["@_id"] ?? "");
      const path = relMap.get(rid) ?? `xl/worksheets/sheet${i + 1}.xml`;
      if (zip.has(path)) sheetDefs.push({ name, path });
    }
  }

  if (sheetDefs.length === 0) {
    const fallback = [...zip.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = 0; i < fallback.length; i++) {
      sheetDefs.push({ name: `Sheet${i + 1}`, path: fallback[i]! });
    }
  }

  const allSheetNames = sheetDefs.map((s) => s.name);
  let selected = sheetDefs;
  if (opts.sheet) {
    const query = opts.sheet.trim();
    const byName = sheetDefs.filter((s) => s.name.toLowerCase() === query.toLowerCase());
    if (byName.length > 0) {
      selected = byName;
    } else {
      const idx = Number.parseInt(query, 10);
      if (Number.isInteger(idx) && idx >= 1 && idx <= sheetDefs.length) {
        selected = [sheetDefs[idx - 1]!];
      } else {
        throw new Error(`Sheet "${opts.sheet}" not found. Available sheets: ${allSheetNames.join(", ")}`);
      }
    }
  }

  const rendered: string[] = [];
  let truncated = selected.length < sheetDefs.length;
  let remaining = opts.maxChars;

  for (const sheet of selected) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const read = zip.get(sheet.path);
    if (!read) continue;
    const data = plainXml.parse(assertSafeXml(read().toString("utf8"))) as {
      worksheet?: { sheetData?: { row?: unknown } };
    };
    const rows = asArray(data.worksheet?.sheetData?.row) as Record<string, unknown>[];
    const header = `--- Sheet: ${sheet.name} ---`;
    const sheetLines: string[] = [header];
    let sheetChars = header.length;

    for (const row of rows) {
      if (sheetChars >= remaining) {
        truncated = true;
        break;
      }
      const cells = asArray(row.c) as Record<string, unknown>[];
      const values: string[] = [];
      for (const cell of cells) {
        const ref = typeof cell["@_r"] === "string" ? cell["@_r"] : undefined;
        let targetIdx: number;
        if (ref) {
          const parsedCol = colRefToIndex(ref);
          if (parsedCol < 0) {
            truncated = true;
            continue;
          }
          targetIdx = parsedCol;
        } else {
          if (values.length >= MAX_XLSX_COLS) {
            truncated = true;
            continue;
          }
          targetIdx = values.length;
        }
        while (values.length < targetIdx) values.push("");

        const type = cell["@_t"];
        let text = "";
        if (type === "s") {
          const idx = Number.parseInt(xmlScalar(cell.v), 10);
          text = Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx]! : "";
        } else if (type === "inlineStr") {
          text = xmlScalar(cell.is);
        } else if (type === "b") {
          const raw = xmlScalar(cell.v).trim().toLowerCase();
          text = raw === "1" || raw === "true" ? "TRUE" : "FALSE";
        } else if (cell.v !== undefined) {
          text = xmlScalar(cell.v);
        }
        values[targetIdx] = text.replace(/[\r\n\t]+/g, " ");
      }
      if (values.some((v) => v.length > 0)) {
        const line = values.join("\t");
        sheetLines.push(line);
        sheetChars += line.length + 1;
      }
    }

    const block = sheetLines.join("\n");
    if (block.length > remaining) {
      rendered.push(block.slice(0, remaining));
      truncated = true;
      remaining = 0;
      break;
    }
    rendered.push(block);
    remaining -= block.length + 2;
  }

  return {
    format: "xlsx",
    text: rendered.join("\n\n"),
    truncated,
    sheets: allSheetNames,
  };
}

function extractPptx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const slidePaths = [...zip.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const totalPages = slidePaths.length;
  const startPage = Math.max(1, Math.min(opts.startPage ?? 1, Math.max(1, totalPages)));
  const endPage = Math.max(startPage, Math.min(opts.endPage ?? totalPages, Math.max(1, totalPages)));

  const slides: string[] = [];
  for (let i = startPage - 1; i < endPage && i < slidePaths.length; i++) {
    const read = zip.get(slidePaths[i]!);
    if (!read) continue;
    const parsed = orderedXml.parse(assertSafeXml(read().toString("utf8")));
    const text = collectXmlText(parsed, { paraTags: new Set(["a:p"]) });
    slides.push(`--- Slide ${i + 1} ---\n${text.trim()}`);
  }
  const clipped = clampText(slides.join("\n\n"), opts.maxChars);
  return {
    format: "pptx",
    text: clipped.text,
    truncated: clipped.truncated || startPage > 1 || endPage < totalPages,
    totalPages,
    startPage,
    endPage,
  };
}

function extractOpenDocument(
  bytes: Buffer,
  format: "odt" | "ods" | "odp",
  opts: ExtractOptions,
): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const read = zip.get("content.xml");
  if (!read) {
    throw new Error(`Invalid ${format.toUpperCase()} document: missing content.xml`);
  }
  const parsed = orderedXml.parse(assertSafeXml(read().toString("utf8")));
  const text = collectXmlText(parsed, {
    paraTags: new Set(["text:p", "text:h"]),
    rowTag: "table:table-row",
    cellTag: "table:table-cell",
  });
  const clipped = clampText(text, opts.maxChars);
  return { format, text: clipped.text, truncated: clipped.truncated };
}
