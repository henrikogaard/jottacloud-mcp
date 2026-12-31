import type { AppConfig } from "./config.js";
import type { JottaClient, ThumbnailSize } from "./jotta/client.js";
import { fileUri } from "./jotta/paths.js";
import { detectDocumentFormat, extractDocumentText, type ExtractedFormat, type SourceSection } from "./extract.js";

import { pdfOcr } from "./local-command.js";

export type ReadFileOptions = {
  signal?: AbortSignal;
  ocr?: boolean;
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
  /** Internal per-file scan limit, independent of the inline MCP response limit. */
  searchMaxBytes?: number;
  extraRoots?: string[];
};

export type ReadFilePayload = {
  path: string;
  uri: string;
  mime?: string;
  size: number;
  md5?: string;
  revision?: number;
  sourceBytes?: number;
  sections?: SourceSection[];
  emptyPages?: number[];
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
  partialLine?: boolean;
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
  opts.signal?.throwIfAborted();
  const info = await client.getNode(path, extra, opts.signal);
  opts.signal?.throwIfAborted();
  if (info.kind !== "file") {
    throw new Error(`${path} is a directory`);
  }

  const readLimit = opts.searchMaxBytes === undefined
    ? config.limits.readMaxBytes
    : Math.min(opts.searchMaxBytes, config.limits.contentSearchMaxFileBytes);
  const cap = Math.min(opts.max_bytes ?? readLimit, readLimit);
  const knownSize = info.size;
  const size = knownSize ?? 0;
  const uri = fileUri(info.path || path);
  const base = {
    path: info.path || path,
    uri,
    md5: info.md5,
    revision: info.revision,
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
  if (opts.ocr && docFormat !== "pdf") throw new Error("OCR requires PDF text extraction.");
  if (docFormat) {
    const ocr = opts.ocr ? pdfOcr(config, opts.signal) : undefined;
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
      opts.signal,
    );
    const extracted = await extractDocumentText(bytes, {
      name: info.name,
      mime: info.mime ?? mime,
      maxChars: cap,
      startPage: opts.start_page,
      endPage: opts.end_page,
      sheet: opts.sheet,
      signal: opts.signal,
      ocr,
    });
    return {
      ...base,
      size: knownSize ?? bytes.length,
      mime: info.mime ?? mime,
      truncated: extracted.truncated,
      encoding: "utf8",
      content: extracted.text,
      extractedFrom: extracted.format,
      sections: extracted.sections,
      emptyPages: extracted.emptyPages,
      sourceBytes: bytes.length,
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
      const thumb = await client.readThumbnail(path, thumbSize, extra, opts.signal);
      if (thumb.bytes.length > cap) throw new Error("Thumbnail exceeds the requested byte limit");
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
      opts.signal?.throwIfAborted();
      // Fall through to standard bounded read if thumbnail isn't available.
    }
  }

  // Line-range reading for text files.
  if (opts.start_line !== undefined || opts.end_line !== undefined) {
    const startLine = Math.max(1, opts.start_line ?? 1);
    if (opts.end_line !== undefined && opts.end_line < startLine) {
      throw new Error(`end_line (${opts.end_line}) must be >= start_line (${startLine})`);
    }
    // Scan bounded ranges for the start line. Discard earlier chunks and
    // count LF bytes directly so a split code point or CRLF is harmless.
    const scanLimit = Math.min(knownSize ?? Infinity, config.limits.extractMaxBytes);
    const chunks: Buffer[] = [];
    let offset = 0;
    let totalLines = 1;
    let firstByte = startLine === 1 ? 0 : undefined;
    let endByte: number | undefined;
    let mime = info.mime;
    let more = true;
    while (offset < scanLimit) {
      const length = Math.min(config.limits.readMaxBytes, scanLimit - offset);
      const result = await client.readBytes(path, { start: offset, end: offset + length - 1 }, extra, undefined, opts.signal);
      const bytes = result.bytes;
      mime ??= result.mime;
      if (!offset && !looksText(mime, bytes, true)) {
        throw new Error(`${path} does not appear to be UTF-8 text. Line ranges require a text file.`);
      }
      if (knownSize !== undefined && bytes.length !== length) {
        throw new Error("File changed or a range was incomplete while reading lines. Retry the read.");
      }
      if (!bytes.length) {
        more = false;
        break;
      }
      for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) {
        if (totalLines === opts.end_line) endByte = offset + i;
        if (++totalLines === startLine) firstByte = offset + i + 1;
      }
      if (firstByte !== undefined) chunks.push(bytes.subarray(Math.max(0, firstByte - offset)));
      offset += bytes.length;
      more = knownSize !== undefined ? offset < knownSize : bytes.length === length;
      // Even if every CRLF normalizes to a single LF, this fills the output.
      if (!more || endByte !== undefined || (firstByte !== undefined && offset - firstByte > 2 * cap)) break;
    }
    if (more && (firstByte === undefined || firstByte === offset)) {
      throw new Error(`Requested line is beyond the ${scanLimit}-byte scan limit. Use offset pagination.`);
    }

    const selected = Buffer.concat(chunks);
    let end = endByte === undefined ? selected.length : endByte - firstByte!;
    if (endByte !== undefined && selected[end - 1] === 13) end--;
    const incomplete = more && endByte === undefined;
    const normalized = trimUtf8Boundaries(selected.subarray(0, end), false, incomplete)
      .toString("utf8").replace(/\r\n/g, "\n");
    const clipped = Buffer.byteLength(normalized) > cap;
    let content = normalized;
    let partialLine = incomplete;
    if (clipped || incomplete) {
      const prefix = trimUtf8Boundaries(Buffer.from(normalized).subarray(0, cap), false, clipped);
      const lastBreak = prefix.lastIndexOf(10);
      partialLine = lastBreak < 0;
      content = (partialLine ? prefix : prefix.subarray(0, lastBreak)).toString("utf8");
      if (partialLine && !content) throw new Error("Byte limit cannot fit a UTF-8 character. Retry with at least 4 bytes.");
    }
    const bytesRead = Buffer.byteLength(content);
    const returnedEndLine = firstByte === undefined ? startLine - 1 : startLine + content.split("\n").length - 1;
    const hasMoreLines = returnedEndLine < totalLines || more;
    return {
      ...base,
      size: knownSize ?? offset,
      mime,
      truncated: clipped || hasMoreLines,
      encoding: "utf8",
      content,
      bytesRead,
      startLine,
      endLine: returnedEndLine,
      totalLines,
      totalLinesTruncated: more || undefined,
      hasMoreLines,
      partialLine: partialLine || undefined,
      nextOffset: partialLine ? firstByte! + bytesRead : undefined,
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

  const { bytes, mime } = await client.readBytes(path, { start, end }, extra, readLimit, opts.signal);
  const actualSize = knownSize ?? start + bytes.length;
  const windowMetadata = { ...base, sourceBytes: bytes.length };
  const rawEnd = start + bytes.length;
  const hasMoreAtEnd = knownSize !== undefined ? rawEnd < knownSize : bytes.length >= end - start + 1;

  if (!bytes.length && hasMoreAtEnd) {
    throw new Error("The server returned an empty byte range before the end of the file. Retry the read.");
  }

  if (opts.strict_utf8) {
    if (bytes.includes(0)) {
      throw new Error(`${path} contains binary NUL bytes and is not valid UTF-8 text.`);
    }
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return {
      ...windowMetadata,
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
    if (trimmed.droppedEnd && !trimmed.slice.length) {
      throw new Error("The byte window cannot fit the next UTF-8 character. Retry at the same offset with at least 4 bytes.");
    }
    const effectiveEnd = rawEnd - trimmed.droppedEnd;
    const finalSlice = trimmed.slice;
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
      ...windowMetadata,
      size: actualSize,
      mime: info.mime ?? mime,
      truncated,
      encoding: "utf8",
      content: finalSlice.toString("utf8"),
      offset: start + trimmed.droppedStart,
      bytesRead: finalSlice.length,
      nextOffset,
    };
  }

  const nextOffset = hasMoreAtEnd ? rawEnd : undefined;
  return {
    ...windowMetadata,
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
