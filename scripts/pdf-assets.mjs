import { cp, readFile, readdir } from "node:fs/promises";

const directory = new URL("./cmaps/", import.meta.resolve("pdfjs-dist/package.json"));
const maps = {};
for (const filename of (await readdir(directory)).sort()) {
  if (filename.endsWith(".bcmap")) {
    maps[filename] = await readFile(new URL(filename, directory), "base64");
  }
}

export const pdfDefines = { JOTTA_PDF_CMAPS: JSON.stringify(maps) };
export const pdfNotice = `/*!\n${await readFile(new URL("LICENSE", directory), "utf8")}\n*/`;
export const copyPdfAssets = () => cp(directory, new URL("../dist/cmaps/", import.meta.url), { recursive: true });
