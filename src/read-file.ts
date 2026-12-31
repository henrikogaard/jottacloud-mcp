import type { AppConfig } from "./config.js";
import type { JottaClient, ThumbnailSize } from "./jotta/client.js";
import { fileUri } from "./jotta/paths.js";
import { detectDocumentFormat, extractDocumentText, type ExtractedFormat } from "./extract.js";

export type ReadFileOptions = {
  max_bytes?: number;
  head?: number;
  tail?: number;
  offset?: number;
  start_line?: number;
  end_line?: number;
  extract_text?: boolean;
  start_page?: number;
  end_page?: number;
  sheet?: string;
  thumbnail?: boolean;
  strict_utf8?: boolean;
  extraRoots?: string[];
};

export type ReadFilePayload = {
  path: string;
  uri: string;
  mime?: string;
  size: number;
  md5?: string;
  modified?: string;
  truncated: boolean;
  encoding: "utf8" | "base64";
  content: string;
  offset?: number;
  bytesRead?: number;
  nextOffset?: number;
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  totalLinesTruncated?: boolean;
  hasMoreLines?: boolean;
  extractedFrom?: ExtractedFormat;
  totalPages?: number;
  startPage?: number;
  endPage?: number;
  sheets?: string[];
  thumbnail?: boolean;
  thumbnailSize?: ThumbnailSize;
};

export type ReadClient = Pick<JottaClient, "getNode" | "readBytes" | "extraRootsFor"> &
  Partial<Pick<JottaClient, "readThumbnail">>;

export function isRasterImage(mime?: string, name?: string): boolean {
  if (mime && /^image\/(png|jpeg|jpg|gif|webp)$/i.test(mime)) return true;
  if (name && /\.(png|jpe?g|gif|webp)$/i.test(name)) return true;
  return false;
}

export function isTextMime(mime: string | undefined): boolean {
  if (!mime) return false;
  const lower = mime.split(";")[0]!.trim().toLowerCase();
  if (lower.startsWith("text/")) return true;
  if (lower === "application/json" || lower.endsWith("+json")) return true;
  if (lower === "application/xml" || lower.endsWith("+xml")) return true;
  if (lower === "application/javascript" || lower === "application/ecmascript") return true;
  if (lower === "application/x-yaml" || lower === "application/yaml" || lower === "application/toml") return true;
  return false;
}

export function looksText(mime: string | undefined, bytes: Buffer, allowTrailingPartial = false): boolean {
  if (isTextMime(mime)) {
    return true;
  }
  const sample = bytes.subarray(0, 1024);
  if (sample.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, {
      stream: allowTrailingPartial || bytes.length > sample.length,
    });
    return true;
  } catch {
    return false;
  }
}

export type TrimmedUtf8 = {
  slice: Buffer;
  droppedStart: number;
  droppedEnd: number;
};

/**
 * Trim partial UTF-8 lead/continuation bytes when slicing from arbitrary byte offsets
 * so UTF-8 decoding doesn't emit broken replacement characters and callers can rewind `nextOffset`.
 */
export function trimUtf8Slice(buf: Buffer, trimStart: boolean, trimEnd: boolean): TrimmedUtf8 {
  let start = 0;
  let end = buf.length;

  if (trimStart) {
    let skipped = 0;
    while (start < end && skipped < 3 && (buf[start]! & 0xc0) === 0x80) {
      start += 1;
      skipped += 1;
    }
  }

  if (trimEnd && end > start) {
    for (let back = 1; back <= Math.min(3, end - start); back++) {
      const byte = buf[end - back]!;
      if ((byte & 0x80) === 0) break;
      if ((byte & 0xc0) === 0xc0) {
        const expectedLen =
          (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
        if (back < expectedLen) {
          end -= back;
        }
        break;
      }
    }
  }

  return {
    slice: buf.subarray(start, end),
    droppedStart: start,
    droppedEnd: buf.length - end,
  };
}

export function trimUtf8Boundaries(buf: Buffer, trimStart: boolean, trimEnd: boolean): Buffer {
  return trimUtf8Slice(buf, trimStart, trimEnd).slice;
}

export async function readFilePayload(
  client: ReadClient,
  config: AppConfig,
  path: string,
  opts: ReadFileOptions = {},
): Promise<ReadFilePayload> {
  const extra = opts.extraRoots ?? [];
  const info = await client.getNode(path, extra);
  if (info.kind !== "file") {
    throw new Error(`${path} is a directory`);
  }

  const cap = Math.min(opts.max_bytes ?? config.limits.readMaxBytes, config.limits.readMaxBytes);
  const knownSize = info.size;
  const size = knownSize ?? 0;
  const uri = fileUri(info.path || path);
  const base = {
    path: info.path || path,
    uri,
    md5: info.md5,
    modified: info.modified,
    size,
  };

  if (knownSize === 0) {
    return {
      ...base,
      mime: info.mime,
      truncated: false,
      encoding: "utf8",
      content: "",
      offset: 0,
      bytesRead: 0,
    };
  }

  // Document text extraction (PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP).
  const docFormat = opts.extract_text !== false ? detectDocumentFormat(info.name, info.mime) : undefined;
  if (docFormat) {
    if (knownSize !== undefined && knownSize > config.limits.extractMaxBytes) {
      throw new Error(
        `Document is too large for inline text extraction (${knownSize} > ${config.limits.extractMaxBytes} bytes). Use download_to_local if configured.`,
      );
    }
    const { bytes, mime } = await client.readBytes(
      path,
      knownSize !== undefined ? { start: 0, end: knownSize - 1 } : { start: 0, end: config.limits.extractMaxBytes - 1 },
      extra,
      config.limits.extractMaxBytes,
    );
    const extracted = await extractDocumentText(bytes, {
      name: info.name,
      mime: info.mime ?? mime,
      maxChars: cap,
      startPage: opts.start_page,
      endPage: opts.end_page,
      sheet: opts.sheet,
    });
    return {
      ...base,
      size: knownSize ?? bytes.length,
      mime: info.mime ?? mime,
      truncated: extracted.truncated,
      encoding: "utf8",
      content: extracted.text,
      extractedFrom: extracted.format,
      totalPages: extracted.totalPages,
      startPage: extracted.startPage,
      endPage: extracted.endPage,
      sheets: extracted.sheets,
    };
  }

  // Oversized raster image: fall back to Jottacloud thumbnail when enabled.
  if (
    opts.thumbnail !== false &&
    opts.offset === undefined &&
    opts.head === undefined &&
    opts.tail === undefined &&
    isRasterImage(info.mime, info.name) &&
    knownSize !== undefined &&
    knownSize > cap &&
    client.readThumbnail
  ) {
    const thumbSize: ThumbnailSize = "WL";
    try {
      const thumb = await client.readThumbnail(path, thumbSize, extra);
      return {
        ...base,
        mime: thumb.mime ?? info.mime ?? "image/jpeg",
        truncated: true,
        encoding: "base64",
        content: thumb.bytes.toString("base64"),
        bytesRead: thumb.bytes.length,
        thumbnail: true,
        thumbnailSize: thumbSize,
      };
    } catch {
      // Fall through to standard bounded read if thumbnail isn't available.
    }
  }

  // Line-range reading for text files.
  if (opts.start_line !== undefined || opts.end_line !== undefined) {
    const startLine = Math.max(1, opts.start_line ?? 1);
    if (opts.end_line !== undefined && opts.end_line < startLine) {
      throw new Error(`end_line (${opts.end_line}) must be >= start_line (${startLine})`);
    }
    const readCap = config.limits.readMaxBytes;
    const rangeEnd = knownSize !== undefined ? Math.min(knownSize, readCap) - 1 : readCap - 1;
    const { bytes, mime } = await client.readBytes(path, { start: 0, end: rangeEnd }, extra);
    const actualSize = knownSize ?? bytes.length;
    const fileTruncated = knownSize !== undefined ? knownSize > bytes.length : bytes.length >= readCap;
    const trimmed = trimUtf8Slice(bytes, false, fileTruncated);
    if (!looksText(info.mime ?? mime, trimmed.slice, false)) {
      throw new Error(`${path} does not appear to be UTF-8 text; line-range reads only apply to text files.`);
    }
    const allLines = trimmed.slice.toString("utf8").split(/\r?\n/);
    const totalLines = allLines.length;
    const requestedEnd = opts.end_line ?? totalLines;
    const endLine = Math.min(requestedEnd, totalLines);
    const slice = startLine > totalLines ? [] : allLines.slice(startLine - 1, endLine);
    let content = slice.join("\n");
    let sliceTruncated = false;
    if (Buffer.byteLength(content, "utf8") > cap) {
      content = trimUtf8Boundaries(Buffer.from(content, "utf8").subarray(0, cap), false, true).toString("utf8");
      sliceTruncated = true;
    }
    const returnedLineCount = slice.length === 0 ? 0 : content.split("\n").length;
    const returnedEndLine = returnedLineCount === 0 ? startLine - 1 : startLine + returnedLineCount - 1;
    const hasMoreLines = returnedEndLine < totalLines || fileTruncated;
    return {
      ...base,
      size: actualSize,
      mime: info.mime ?? mime,
      truncated: fileTruncated || sliceTruncated || hasMoreLines,
      encoding: "utf8",
      content,
      bytesRead: Buffer.byteLength(content, "utf8"),
      startLine,
      endLine: returnedEndLine,
      totalLines,
      totalLinesTruncated: fileTruncated || undefined,
      hasMoreLines,
    };
  }

  // Byte-windowed reading (offset, tail, head, or default prefix).
  let start = 0;
  let end = knownSize !== undefined ? Math.min(knownSize, cap) - 1 : cap - 1;

  if (opts.offset !== undefined) {
    start = Math.max(0, opts.offset);
    if (knownSize !== undefined && start >= knownSize) {
      return {
        ...base,
        mime: info.mime,
        truncated: false,
        encoding: "utf8",
        content: "",
        offset: start,
        bytesRead: 0,
      };
    }
    const len = Math.min(opts.head ?? opts.max_bytes ?? cap, cap);
    end = knownSize !== undefined ? Math.min(knownSize - 1, start + len - 1) : start + len - 1;
  } else if (opts.tail !== undefined) {
    const len = Math.min(opts.tail, cap);
    if (knownSize !== undefined) {
      start = Math.max(0, knownSize - len);
      end = knownSize - 1;
    } else {
      start = 0;
      end = len - 1;
    }
  } else if (opts.head !== undefined) {
    const len = Math.min(opts.head, cap);
    start = 0;
    end = knownSize !== undefined ? Math.min(knownSize - 1, len - 1) : len - 1;
  }

  const { bytes, mime } = await client.readBytes(path, { start, end }, extra);
  const actualSize = knownSize ?? start + bytes.length;
  const rawEnd = start + bytes.length;
  const hasMoreAtEnd = knownSize !== undefined ? rawEnd < knownSize : bytes.length >= end - start + 1;

  if (opts.strict_utf8) {
    if (bytes.includes(0)) {
      throw new Error(`${path} contains binary NUL bytes and is not valid UTF-8 text.`);
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      ...base,
      size: actualSize,
      mime: info.mime ?? mime,
      truncated: start > 0 || hasMoreAtEnd,
      encoding: "utf8",
      content: decoded,
      offset: start,
      bytesRead: bytes.length,
      nextOffset: hasMoreAtEnd ? rawEnd : undefined,
    };
  }

  // Trim partial UTF-8 boundaries BEFORE classifying text so mid-codepoint offsets don't misclassify as binary.
  const trimmed = trimUtf8Slice(bytes, start > 0, hasMoreAtEnd);
  const textMode = looksText(info.mime ?? mime, trimmed.slice, false);

  if (textMode) {
    // Rewind nextOffset past any incomplete trailing UTF-8 sequence so the next page reads the complete character.
    const madeProgress = trimmed.slice.length > 0;
    const effectiveEnd = madeProgress ? rawEnd - trimmed.droppedEnd : rawEnd;
    const finalSlice = madeProgress ? trimmed.slice : bytes;
    const nextOffset =
      knownSize !== undefined
        ? effectiveEnd < knownSize
          ? effectiveEnd
          : undefined
        : hasMoreAtEnd
          ? effectiveEnd
          : undefined;
    const truncated = start > 0 || nextOffset !== undefined;
    return {
      ...base,
      size: actualSize,
      mime: info.mime ?? mime,
      truncated,
      encoding: "utf8",
      content: finalSlice.toString("utf8"),
      offset: start + (madeProgress ? trimmed.droppedStart : 0),
      bytesRead: finalSlice.length,
      nextOffset,
    };
  }

  const nextOffset = hasMoreAtEnd ? rawEnd : undefined;
  return {
    ...base,
    size: actualSize,
    mime: info.mime ?? mime,
    truncated: start > 0 || nextOffset !== undefined,
    encoding: "base64",
    content: bytes.toString("base64"),
    offset: start,
    bytesRead: bytes.length,
    nextOffset,
  };
}
