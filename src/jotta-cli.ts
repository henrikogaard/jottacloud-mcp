import { stripVTControlCharacters } from "node:util";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AppConfig } from "./config.js";
import { runLocal } from "./local-command.js";
import { continuation, textFingerprint } from "./operations.js";
import { fail, ok } from "./tool-results.js";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true };
const source = "Local jotta-cli daemon (independent session)" as const;
const statusFields = z.record(z.string(), z.union([z.number(), z.boolean(), z.string()]));

function statusSummary(value: unknown) {
  const summary: Record<string, number | boolean | string> = {};
  if (!value || typeof value !== "object") return summary;
  for (const [key, v] of Object.entries(value)) {
    if (
      /^(Enabled|Automatic|Running|Paused|Connected|Active|Scanning|Syncing|UpToDate|IsPaused|IsRunning|IsEnabled|Uploading)$/i.test(
        key,
      ) &&
      typeof v === "boolean"
    )
      summary[key] = v;
    if (
      /^(Files|Folders|Size|Bytes|Pending|Errors|FileCount|FolderCount|TotalFiles|TotalSize|FilesPending|BytesPending|FilesLeft|BytesLeft|FilesUploaded|BytesUploaded|FilesTotal|BytesTotal)$/i.test(
        key,
      ) &&
      typeof v === "number" &&
      Number.isFinite(v)
    )
      summary[key] = v;
    if (
      /^(State|Status)$/i.test(key) &&
      (typeof v === "number" ||
        (typeof v === "string" &&
          /^(idle|paused|running|complete[d]?|syncing|scanning|backing up|up to date|connected|disconnected|disabled|uploading|listening to events|error|stopped|starting|active|enabled)$/i.test(
            v,
          )))
    ) {
      summary[key] = v;
    }
    if (
      /^(LastBackup|LastSync|LastScan|LastScanTime|LastBackupTime)$/i.test(key) &&
      typeof v === "string" &&
      /^\d{4}-\d\d-\d\dT/.test(v) &&
      Number.isFinite(Date.parse(v))
    ) {
      summary[key] = new Date(v).toISOString();
    }
  }
  return summary;
}

export function parseStatus(raw: Buffer) {
  let data: Record<string, unknown>;
  try {
    const output = raw.toString("utf8");
    const start = output.search(/^[ \t]*\{/m);
    if (start < 0) throw new Error();
    data = JSON.parse(output.slice(start));
  } catch {
    throw new Error("The local CLI returned an unsupported status response.");
  }
  if (data == null || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid CLI status.");
  const backup = data.Backup ?? data.backup ?? data.Backups ?? data.backups;
  const nested = z.object({
    Backup: z.object({ State: z.object({ Enabled: z.object({ Backups: z.unknown() }) }) }).optional(),
    Sync: z.looseObject({}).optional(),
  });
  const enabled = nested.shape.Backup.safeParse(data.Backup).data?.State.Enabled;
  const rawFolders =
    enabled?.Backups ?? (Array.isArray(backup) ? backup : (backup as { Folders?: unknown })?.Folders);
  const folders = rawFolders && typeof rawFolders === "object" ? Object.values(rawFolders) : undefined;
  const sync = nested.shape.Sync.safeParse(data.Sync ?? data.sync).data;
  const result = {
    daemon: statusSummary(data),
    backup: statusSummary(backup),
    sync: statusSummary(sync),
    backupFolders: folders?.length,
  };
  if (enabled) result.backup.Enabled = true;
  const addCounts = (target: ReturnType<typeof statusSummary>, prefix: string, counts: unknown) => {
    const row = counts as Record<string, unknown> | undefined;
    for (const key of ["Files", "Bytes"]) {
      const value = row?.[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        target[prefix + key] = Number(target[prefix + key] ?? 0) + value;
      }
    }
  };
  for (const folder of folders ?? []) {
    addCounts(result.backup, "Total", folder?.Count);
    addCounts(result.backup, "Uploading", folder?.Uploading);
  }
  addCounts(result.sync, "Local", sync?.Count);
  addCounts(result.sync, "Remote", sync?.RemoteCount);
  const progress = sync?.WorkingProgress as Record<string, unknown> | undefined;
  for (const key of ["CompletedUpload", "TotalUpload", "CompletedDownload", "TotalDownload"]) {
    addCounts(result.sync, key, progress?.[key]);
  }
  return {
    source,
    ...result,
    recognized:
      result.backupFolders !== undefined ||
      [result.daemon, result.backup, result.sync].some((part) => Object.keys(part).length > 0),
  };
}

function photoPath(input: string) {
  const path = input.replace(/^\/|\/$/g, "");
  const parts = path.split("/");
  if (
    parts[0] !== "Photos" ||
    !["Timeline", "Albums"].includes(parts[1]!) ||
    parts.some((p) => !p || p === "." || p === ".." || p.trim() !== p || /[\\%\x00-\x1f\x7f]/.test(p))
  ) {
    throw new Error("Choose a path under Photos/Timeline or Photos/Albums.");
  }
  return path;
}

export function registerCli(server: McpServer, config: AppConfig) {
  const cli = config.cliPath;
  if (!cli) return;
  if (config.cliStatus) {
    server.registerTool(
      "get_backup_status",
      {
        description:
          "Read selected backup and sync status fields from the local CLI daemon. Its account may differ from the file tools.",
        inputSchema: z.strictObject({}),
        outputSchema: z.object({
          source: z.string(),
          recognized: z.boolean(),
          daemon: statusFields,
          backup: statusFields,
          sync: statusFields,
          backupFolders: z.number().optional(),
        }),
        annotations,
      },
      async (_, ctx) => {
        try {
          return ok(parseStatus(await runLocal(cli, ["status", "--json"], 1024 * 1024, ctx.mcpReq.signal)));
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  const roots = config.photoRoots?.map(photoPath) ?? [];
  if (!roots.length) return;
  server.registerTool(
    "list_photos",
    {
      description:
        "List the separately configured local CLI photo timeline or albums. Omit path to see allowed roots. Returns CLI listing lines, never downloads.",
      inputSchema: z.object({
        path: z.string().max(1024).optional(),
        cursor: z.string().min(1).max(128).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      outputSchema: z.object({
        source: z.string(),
        roots: z.array(z.string()),
        path: z.string().optional(),
        lines: z.array(z.string()),
        nextCursor: z.string().optional(),
      }),
      annotations,
    },
    async (args, ctx) => {
      try {
        if (!args.path) return ok({ source, roots, lines: [] });
        const path = photoPath(args.path);
        if (!roots.some((root) => path === root || path.startsWith(root + "/"))) {
          throw new Error("Outside the configured photo roots.");
        }
        const raw = await runLocal(cli, ["ls", path], 1024 * 1024, ctx.mcpReq.signal);
        const output = stripVTControlCharacters(raw.toString("utf8"));
        const lines = output.split(/\r?\n/).filter(Boolean);
        if (lines.some((l) => l.length > 2048)) throw new Error("Photo listing too large. Select a smaller folder.");
        const page = continuation(server, textFingerprint(JSON.stringify([roots, path, output])), args.cursor);
        const offset = page.start.file;
        const end = offset + (args.limit ?? 50);
        return ok({
          source,
          roots,
          path,
          lines: lines.slice(offset, end),
          nextCursor: end < lines.length ? page.next({ file: end, line: 0 }) : undefined,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
