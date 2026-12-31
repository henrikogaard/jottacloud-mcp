import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import type { AppConfig } from "./config.js";

// Only server configuration selects executables. No shell, inherited cloud
// credentials, arbitrary flags, CLI stderr or disk copies of private PDFs.
export function runLocal(
  executable: string,
  args: string[],
  maxBuffer: number,
  signal?: AbortSignal,
  input?: Buffer,
) {
  if (!isAbsolute(executable)) throw new Error("Configure an absolute executable path on the server.");
  signal?.throwIfAborted();
  return new Promise<Buffer>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      "HOME",
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "SystemRoot",
      "XDG_CONFIG_HOME",
      "XDG_RUNTIME_DIR",
      "LANG",
      "TESSDATA_PREFIX",
      "TMPDIR",
      "TEMP",
      "PATH",
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const proc = execFile(
      executable,
      args,
      {
        env,
        maxBuffer,
        signal,
        timeout: 30_000,
        killSignal: "SIGKILL",
        windowsHide: true,
        encoding: "buffer",
      },
      (error, stdout) => {
        if (error)
          reject(
            signal?.reason ?? new Error("Local helper failed. Check installation, session, time and output limits."),
          );
        else resolve(stdout);
      },
    );
    proc.stdin?.on("error", () => {
      /* Early exit is reported by the callback. */
    });
    proc.stdin?.end(input);
  });
}

export function pdfOcr(config: AppConfig, signal?: AbortSignal) {
  const dir = config.ocrDir;
  const languages = config.ocrLanguages ?? "eng";
  if (!dir || !isAbsolute(dir))
    throw new Error("Local OCR is disabled. Configure JOTTACLOUD_OCR_DIR on the stdio host.");
  if (!/^[a-zA-Z0-9_]+(?:\+[a-zA-Z0-9_]+){0,4}$/.test(languages)) throw new Error("Invalid OCR language list.");
  const executable = (name: string) => join(dir, process.platform === "win32" ? name + ".exe" : name);
  return async (pdf: Buffer, page: number) => {
    const raster = await runLocal(
      executable("pdftoppm"),
      ["-f", String(page), "-l", String(page), "-singlefile", "-scale-to", "2400", "-gray", "-"],
      6 * 1024 * 1024,
      signal,
      pdf,
    );
    if (!raster.length) throw new Error("The selected page could not be rendered.");
    const text = await runLocal(
      executable("tesseract"),
      ["stdin", "stdout", "-l", languages],
      1024 * 1024,
      signal,
      raster,
    );
    return text.toString("utf8").trim();
  };
}
