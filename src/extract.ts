import { inflateRawSync } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { PdfAssets } from "./pdf-assets.js";

export type ExtractedFormat = "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";

export type ExtractOptions = {
  name: string;
  mime?: string;
  /** Output budget in UTF-8 bytes, including page headers. */
  maxChars: number;
  startPage?: number;
  endPage?: number;
  sheet?: string;
  signal?: AbortSignal;
  ocr?: (pdf: Buffer, page: number) => Promise<string>;
};

export type SourceSection = {
  firstLine: number;
  page?: number;
  slide?: number;
  sheet?: string;
  ocr?: boolean;
};

export type ExtractedDocument = {
  format: ExtractedFormat;
  text: string;
  truncated: boolean;
  totalPages?: number;
  startPage?: number;
  endPage?: number;
  sheets?: string[];
  sections?: SourceSection[];
  emptyPages?: number[];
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

function clampText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
  const bytes = Buffer.from(text);
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), truncated: true };
}

async function extractPdf(bytes: Buffer, opts: ExtractOptions): Promise<ExtractedDocument> {
  // unpdf installs Iterator.prototype.join, but Node 20 only exposes the
  // intrinsic iterator prototype through concrete iterators.
  if (!("Iterator" in globalThis)) {
    const prototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
    const shim = { prototype };
    Object.defineProperty(globalThis, "Iterator", { value: shim, configurable: true, writable: true });
    try {
      await getResolvedPDFJS();
    } finally {
      if (Reflect.get(globalThis, "Iterator") === shim) Reflect.deleteProperty(globalThis, "Iterator");
    }
  }
  const pdf = await getDocumentProxy(new Uint8Array(bytes), {
    BinaryDataFactory: PdfAssets,
    useSystemFonts: true,
    useWorkerFetch: false,
    verbosity: 0,
  });
  try {
    const totalPages = pdf.numPages;
    if (totalPages === 0) {
      return { format: "pdf", text: "", truncated: false, totalPages: 0 };
    }
    const startPage = Math.max(1, Math.min(opts.startPage ?? 1, totalPages));
    const endPage = Math.max(startPage, Math.min(opts.endPage ?? totalPages, totalPages));

    const parts: string[] = [];
    const sections: SourceSection[] = [];
    const emptyPages: number[] = [];
    let firstLine = 1;
    let ocrPages = 0;
    let totalLen = 0;
    let charTruncated = false;
    let lastExtractedPage = startPage - 1;

    for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
      opts.signal?.throwIfAborted();
      const page = await pdf.getPage(pageNum);
      const tc = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = "";
      for (const item of tc.items) {
        if (!("str" in item)) continue;
        // PDF.js already inserts whitespace for geometric gaps. A font change
        // alone can split a word or amount across adjacent runs.
        currentLine += item.str;
        if ("hasEOL" in item && item.hasEOL) {
          lines.push(currentLine.trimEnd());
          currentLine = "";
        }
      }
      if (currentLine.trim()) lines.push(currentLine.trimEnd());
      let text = lines.join("\n").trim();
      const sepLen = parts.length > 0 ? 2 : 0;
      if (totalLen + sepLen >= opts.maxChars) {
        charTruncated = true;
        break;
      }
      const useOcr = !text && opts.ocr !== undefined;
      if (useOcr) {
        if (ocrPages >= 10) {
          charTruncated = true;
          break;
        }
        text = await opts.ocr!(bytes, pageNum);
        ocrPages++;
      }
      if (!text) emptyPages.push(pageNum);
      sections.push({ firstLine, page: pageNum, ocr: useOcr || undefined });
      const block = `--- Page ${pageNum} ---${useOcr ? " [OCR]" : ""}\n${text}`;
      firstLine += block.split("\n").length + 1;
      const clipped = clampText(block, opts.maxChars - totalLen - sepLen);
      if (clipped.truncated) {
        if (clipped.text) {
          parts.push(clipped.text);
          lastExtractedPage = pageNum;
        }
        charTruncated = true;
        break;
      }
      parts.push(block);
      totalLen += sepLen + Buffer.byteLength(block);
      lastExtractedPage = pageNum;
    }

    const pageTruncated = startPage > 1 || lastExtractedPage < totalPages;
    return {
      format: "pdf",
      sections,
      emptyPages: emptyPages.length ? emptyPages : undefined,
      text: parts.join("\n\n"),
      truncated: charTruncated || pageTruncated,
      totalPages,
      startPage,
      endPage: Math.max(startPage, lastExtractedPage),
    };
  } finally {
    await pdf.loadingTask.destroy();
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

function collectXmlText(
  nodes: unknown,
  opts: { paraTags: Set<string>; cellTag?: string; rowTag?: string; textTag?: string },
  maxChars = MAX_ZIP_TOTAL_BYTES,
): { text: string; truncated: boolean } {
  const output = new OfficeText(maxChars);
  const excluded = new Set([":@", "w:del", "w:moveFrom", "w:delText", "w:instrText", "w:delInstrText"]);
  let omittedCells = false;

  const extractInline = (nodeList: unknown, parent?: string): string => {
    if (!Array.isArray(nodeList)) return "";
    let out = "";
    for (const item of nodeList as OrderedNode[]) {
      if ("#text" in item) {
        if (!opts.textTag || opts.textTag === parent) out += String(item["#text"] ?? "");
        continue;
      }
      for (const [tag, value] of Object.entries(item)) {
        if (excluded.has(tag)) continue;
        if (tag === "w:tab" || tag === "text:tab") {
          out += "\t";
        } else if (tag === "w:br" || tag === "w:cr" || tag === "text:line-break" || tag === "a:br") {
          out += "\n";
        } else if (tag === "text:s") {
          out += " ";
        } else {
          out += extractInline(value, tag);
        }
      }
    }
    return out;
  };

  function* tableCells(children: unknown): Generator<OrderedNode> {
    if (!Array.isArray(children)) return;
    for (const item of children as OrderedNode[]) {
      for (const [tag, value] of Object.entries(item)) {
        if (excluded.has(tag) || tag === "#text") continue;
        if (tag === opts.cellTag || tag === "table:covered-table-cell") yield item;
        else yield* tableCells(value);
      }
    }
  }

  const appendRow = (row: OrderedNode, tag: string): void => {
    const cells: string[] = [];
    let column = 0;
    for (const cell of tableCells(row[tag])) {
      if (tag === "w:tr") {
        cells.push(extractInline(cell["w:tc"]).replace(/\s+/g, " ").trim());
        continue;
      }
      const attrs = (cell[":@"] ?? {}) as OrderedNode;
      const repeat = odfRepeat(attrs["@_table:number-columns-repeated"]);
      const displayed = extractInline(cell["table:table-cell"]).trim();
      const value = "table:covered-table-cell" in cell ? "" : displayed || odfValue(attrs);
      // Keep gaps between populated cells without expanding trailing blank padding.
      const end = column + repeat;
      if (value) {
        if (end > MAX_XLSX_COLS) omittedCells = true;
        if (column < MAX_XLSX_COLS) {
          const text = value.replace(/\s+/g, " ");
          while (cells.length < column) cells.push("");
          while (cells.length < Math.min(end, MAX_XLSX_COLS)) cells.push(text);
        }
      }
      column = Math.min(end, MAX_XLSX_COLS);
    }
    const attrs = row[":@"] as OrderedNode | undefined;
    const rows = tag === "table:table-row" ? odfRepeat(attrs?.["@_table:number-rows-repeated"]) : 1;
    output.appendRow(cells, rows);
  };

  const walk = (nodeList: unknown): void => {
    if (!Array.isArray(nodeList)) return;
    for (const item of nodeList as OrderedNode[]) {
      if (output.clipped) return;
      for (const [tag, value] of Object.entries(item)) {
        if (excluded.has(tag) || tag === "#text") continue;
        if (opts.rowTag && tag === opts.rowTag) {
          appendRow(item, tag);
          continue;
        }
        if (opts.paraTags.has(tag)) {
          const text = extractInline(value).trimEnd();
          if (text.trim().length > 0) output.append((output.text ? "\n" : "") + text);
          continue;
        }
        walk(value);
      }
    }
  };

  walk(nodes);
  return { text: output.text, truncated: omittedCells || output.clipped };
}

function odfRepeat(value: unknown): number {
  return Math.max(1, Number.parseInt(String(value), 10) || 1);
}

function odfValue(attrs: OrderedNode): string {
  return String(
    attrs["@_office:value"] ??
    attrs["@_office:string-value"] ??
    attrs["@_office:date-value"] ??
    attrs["@_office:time-value"] ??
    attrs["@_office:boolean-value"] ??
    "",
  );
}

// Repeated ODS cells and XLSX shared strings can expand well beyond the XML size.
// Derive locations at extraction time. Document text can itself contain fake headings.
class SectionMap {
  readonly items: SourceSection[] = [];
  private offset = 0;
  private line = 1;

  record(text: string, location: Omit<SourceSection, "firstLine">) {
    if (text) this.line += text.slice(this.offset).split("\n").length + 1;
    this.offset = text.length;
    this.items.push({ firstLine: this.line, ...location });
  }
}

class OfficeText {
  text = "";
  clipped = false;

  constructor(public remaining: number) {}

  append(value: string): boolean {
    if (this.clipped) return false;
    const part = clampText(value, this.remaining);
    this.text += part.text;
    this.remaining -= Buffer.byteLength(part.text);
    this.clipped = part.truncated;
    return !this.clipped;
  }

  appendRow(cells: string[], repeats = 1): void {
    if (!cells.some(Boolean)) return;
    for (let row = 0; row < repeats; row++) {
      if (this.text && !this.append("\n")) return;
      for (let i = 0; i < cells.length; i++) {
        if (!this.append((i ? "\t" : "") + cells[i]!)) return;
      }
    }
  }
}

function extractDocx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const parts = ["word/document.xml"];
  for (const name of [...zip.keys()].sort()) {
    if (/^word\/(header|footer)\d*\.xml$/i.test(name)) {
      parts.push(name);
    }
  }
  const output = new OfficeText(opts.maxChars);
  for (const part of parts) {
    const read = zip.get(part);
    if (!read) continue;
    const parsed = orderedXml.parse(assertSafeXml(read().toString("utf8")));
    const result = collectXmlText(parsed, {
      paraTags: new Set(["w:p"]),
      textTag: "w:t",
      rowTag: "w:tr",
      cellTag: "w:tc",
    }, output.remaining);
    if (result.text) output.append((output.text ? "\n\n" : "") + result.text);
    if (result.truncated || output.clipped) return { format: "docx", text: output.text, truncated: true };
  }
  return { format: "docx", text: output.text, truncated: false };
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
  return items.map((si) => xmlScalar(si).replace(/[\r\n\t]+/g, " "));
}

function officeRelationships(zip: Map<string, () => Buffer>, dir: string, part: string): Map<string, string> {
  const relMap = new Map<string, string>();
  const relsRead = zip.get(`${dir}/_rels/${part}.rels`);
  if (relsRead) {
    const relsData = plainXml.parse(assertSafeXml(relsRead().toString("utf8"))) as {
      Relationships?: { Relationship?: unknown };
    };
    for (const rel of asArray(relsData.Relationships?.Relationship) as Record<string, unknown>[]) {
      if (rel["@_TargetMode"] === "External") continue;
      const id = String(rel["@_Id"] ?? "");
      let target = String(rel["@_Target"] ?? "").replace(/^(?:\.?\/)+/, "");
      if (target && !target.startsWith(`${dir}/`)) target = `${dir}/${target}`;
      if (id && target) relMap.set(id, target);
    }
  }
  return relMap;
}

function extractXlsx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const shared = extractSharedStrings(zip);
  const relMap = officeRelationships(zip, "xl", "workbook.xml");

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

  const output = new OfficeText(opts.maxChars);
  let truncated = selected.length < sheetDefs.length;
  const sections = new SectionMap();

  for (const sheet of selected) {
    if (output.clipped || output.remaining <= (output.text ? 2 : 0)) {
      truncated = true;
      break;
    }
    const read = zip.get(sheet.path);
    if (!read) continue;
    const data = plainXml.parse(assertSafeXml(read().toString("utf8"))) as {
      worksheet?: { sheetData?: { row?: unknown } };
    };
    const rows = asArray(data.worksheet?.sheetData?.row) as Record<string, unknown>[];
    sections.record(output.text, { sheet: sheet.name });
    output.append(`${output.text ? "\n\n" : ""}--- Sheet: ${sheet.name} ---`);

    for (const row of rows) {
      if (output.clipped) break;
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
        let text = xmlScalar(type === "inlineStr" ? cell.is : cell.v);
        if (!text && cell.f !== undefined) {
          const formula = xmlScalar(cell.f);
          if (formula) text = formula.startsWith("=") ? formula : `=${formula}`;
          else truncated = true;
        } else if (type === "s") {
          const idx = Number.parseInt(text, 10);
          values[targetIdx] = Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx]! : "";
          continue;
        } else if (type === "b" && text) {
          const raw = text.trim().toLowerCase();
          text = raw === "1" || raw === "true" ? "TRUE" : "FALSE";
        }
        values[targetIdx] = text.replace(/[\r\n\t]+/g, " ");
      }
      output.appendRow(values);
    }
  }

  return {
    format: "xlsx",
    text: output.text,
    truncated: truncated || output.clipped,
    sheets: allSheetNames,
    sections: sections.items,
  };
}

function pptxSlidePaths(zip: Map<string, () => Buffer>): (string | undefined)[] {
  const read = zip.get("ppt/presentation.xml");
  if (!read) {
    return [...zip.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }
  const data = plainXml.parse(assertSafeXml(read().toString("utf8"))) as {
    "p:presentation"?: { "p:sldIdLst"?: { "p:sldId"?: OrderedNode | OrderedNode[] } };
  };
  const slides = asArray(data["p:presentation"]?.["p:sldIdLst"]?.["p:sldId"]);
  const rels = officeRelationships(zip, "ppt", "presentation.xml");
  // Retain the page number of each entry, even when a relationship is missing.
  return slides.map((slide) => {
    const target = rels.get(String(slide["@_r:id"] ?? ""));
    return target && /^ppt\/slides\/[^/]+\.xml$/i.test(target) ? target : undefined;
  });
}

function extractPptx(bytes: Buffer, opts: ExtractOptions): ExtractedDocument {
  const zip = readZipEntries(bytes);
  const slidePaths = pptxSlidePaths(zip);
  const totalPages = slidePaths.length;
  if (!totalPages) return { format: "pptx", text: "", truncated: false, totalPages };
  const startPage = Math.max(1, Math.min(opts.startPage ?? 1, totalPages));
  const endPage = Math.max(startPage, Math.min(opts.endPage ?? totalPages, totalPages));

  const output = new OfficeText(opts.maxChars);
  const sections = new SectionMap();
  let lastPage: number | undefined;
  let truncated = startPage > 1 || endPage < totalPages;
  for (let i = startPage - 1; i < endPage; i++) {
    const separator = output.text ? "\n\n" : "";
    if (output.remaining <= separator.length) {
      truncated = true;
      break;
    }
    const path = slidePaths[i];
    const read = path && zip.get(path);
    if (!read) {
      truncated = true;
      continue;
    }
    const parsed = orderedXml.parse(assertSafeXml(read().toString("utf8")));
    const slide = collectXmlText(parsed, { paraTags: new Set(["a:p"]), textTag: "a:t" });
    sections.record(output.text, { slide: i + 1 });
    output.append(`${separator}--- Slide ${i + 1} ---\n${slide.text.trim()}`);
    truncated ||= slide.truncated;
    lastPage = i + 1;
    if (output.clipped) break;
  }
  return {
    format: "pptx",
    text: output.text,
    truncated: truncated || output.clipped,
    totalPages,
    startPage,
    endPage: lastPage,
    sections: sections.items,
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
  const result = collectXmlText(parsed, {
    paraTags: new Set(["text:p", "text:h"]),
    rowTag: "table:table-row",
    cellTag: "table:table-cell",
  }, Math.min(opts.maxChars, MAX_ZIP_TOTAL_BYTES));
  return { format, ...result };
}
