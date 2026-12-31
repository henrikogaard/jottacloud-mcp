import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AppConfig = {
  loginToken?: string;
  tokenStorePath: string;
  roots: string[];
  readOnly: boolean;
  device: string;
  defaultMount: string;
  localStagingDir?: string;
  indexDir?: string;
  indexText?: boolean;
  indexTokenizer?: "unicode61" | "trigram";
  ocrDir?: string;
  ocrLanguages?: string;
  cliPath?: string;
  cliStatus?: boolean;
  photoRoots?: string[];
  httpAgentTools: boolean;
  cacheTtlMs: number;
  limits: {
    listDefault: number;
    listMax: number;
    readMaxBytes: number;
    extractMaxBytes: number;
    writeMaxBytes: number;
    localTransferMaxBytes: number;
    searchMaxVisits: number;
    searchMaxMatches: number;
    searchListstreamMaxBytes: number;
    treeMaxDepth: number;
    treeMaxEntries: number;
    contentSearchMaxFiles: number;
    contentSearchMaxFileBytes: number;
    batchReadMaxFiles: number;
    batchReadMaxTotalBytes: number;
  };
};

function falsy(value: string | undefined): boolean {
  if (!value) return false;
  return ["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

function truthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function csv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultTokenStore(): string {
  if (process.platform === "win32") {
    const base = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(base, "jottacloud-mcp", "tokens.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdg, "jottacloud-mcp", "tokens.json");
}

export function loadConfig(): AppConfig {
  const rootsRaw = csv(process.env.JOTTACLOUD_ROOTS);
  const roots = (rootsRaw.length ? rootsRaw : ["/Archive"]).map((root) =>
    root.startsWith("/") ? root.replace(/\/+$/, "") || "/" : `/${root.replace(/\/+$/, "")}`,
  );
  const localRaw = process.env.JOTTACLOUD_LOCAL_DIR?.trim();

  return {
    loginToken: process.env.JOTTACLOUD_LOGIN_TOKEN?.trim() || undefined,
    tokenStorePath: process.env.JOTTACLOUD_TOKEN_STORE?.trim() || defaultTokenStore(),
    roots,
    readOnly: !falsy(process.env.JOTTACLOUD_READ_ONLY),
    device: process.env.JOTTACLOUD_DEVICE?.trim() || "Jotta",
    defaultMount: process.env.JOTTACLOUD_MOUNT?.trim() || "Archive",
    localStagingDir: localRaw ? resolve(localRaw) : undefined,
    indexDir: process.env.JOTTACLOUD_INDEX_DIR?.trim() || undefined,
    indexText: truthy(process.env.JOTTACLOUD_INDEX_TEXT),
    indexTokenizer: process.env.JOTTACLOUD_INDEX_TOKENIZER === "trigram" ? "trigram" : "unicode61",
    ocrDir: process.env.JOTTACLOUD_OCR_DIR?.trim() || undefined,
    ocrLanguages: process.env.JOTTACLOUD_OCR_LANGUAGES?.trim() || "eng",
    cliPath: process.env.JOTTACLOUD_CLI?.trim() || undefined,
    cliStatus: truthy(process.env.JOTTACLOUD_CLI_STATUS),
    photoRoots: csv(process.env.JOTTACLOUD_PHOTO_ROOTS),
    httpAgentTools: truthy(process.env.JOTTACLOUD_HTTP_AGENT_TOOLS),
    cacheTtlMs: nonNegativeInt(process.env.JOTTACLOUD_CACHE_TTL_MS, 60_000),
    limits: {
      listDefault: 100,
      listMax: 500,
      readMaxBytes: 512 * 1024,
      extractMaxBytes: 10 * 1024 * 1024,
      writeMaxBytes: 4 * 1024 * 1024,
      localTransferMaxBytes: positiveInt(process.env.JOTTACLOUD_LOCAL_MAX_BYTES, 100 * 1024 * 1024),
      searchMaxVisits: 200,
      searchMaxMatches: 100,
      searchListstreamMaxBytes: 8 * 1024 * 1024,
      treeMaxDepth: 8,
      treeMaxEntries: 1000,
      contentSearchMaxFiles: 100,
      contentSearchMaxFileBytes: 1024 * 1024,
      batchReadMaxFiles: 20,
      batchReadMaxTotalBytes: 512 * 1024,
    },
  };
}
