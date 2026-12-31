import { readFile } from "node:fs/promises";

// esbuild embeds the maps in standalone servers. The npm and Docker builds
// ship them beside this module, while tsx uses the build dependency directly.
declare const JOTTA_PDF_CMAPS: Record<string, string> | undefined;

export class PdfAssets {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    if (kind !== "cMapUrl" || !/^[\w-]+\.bcmap$/.test(filename)) {
      throw new Error("Unsupported PDF asset");
    }
    if (typeof JOTTA_PDF_CMAPS !== "undefined") {
      const data = JOTTA_PDF_CMAPS[filename];
      if (!data) throw new Error("Unknown PDF character map");
      return Uint8Array.from(Buffer.from(data, "base64"));
    }
    const url = import.meta.url.endsWith(".ts")
      ? new URL(import.meta.resolve(`pdfjs-dist/cmaps/${filename}`))
      : new URL(`./cmaps/${filename}`, import.meta.url);
    return Uint8Array.from(await readFile(url));
  }
}
