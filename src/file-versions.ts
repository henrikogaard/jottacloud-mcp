import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AppConfig } from "./config.js";
import type { JottaClient } from "./jotta/client.js";
import type { JfsNode } from "./jotta/xml.js";
import { assertAllowedPath, fileUri } from "./jotta/paths.js";
import { readFilePayload } from "./read-file.js";
import { fail, ok, readSchema } from "./tool-results.js";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true };
const revision = z.number().int().nonnegative();

export function shareInfo(node: JfsNode, includeLink: boolean) {
  const path = node.publicSharePath;
  const webUrl = path && /^\/s\/[a-z0-9_-]+\/?$/i.test(path) ? "https://www.jottacloud.com" + path : undefined;
  const download = node.kind === "file" ? node.shareUrl : undefined;
  return {
    path: node.path,
    uri: fileUri(node.path),
    kind: node.kind,
    shared: !!(path || node.publicURI || download),
    link: includeLink ? (webUrl ?? download) : undefined,
  };
}

// History is a separate stdio capability. Never silently read today's file if
// the service ignores the revision selector or returns an incomplete response.
export async function readVersion(
  client: JottaClient,
  config: AppConfig,
  path: string,
  number: number,
  signal?: AbortSignal,
) {
  const version = (await client.listVersions(path, signal)).find((v) => v.revision === number);
  if (!version) throw new Error("Revision not found. Refresh list_file_versions.");
  const { size, md5, mime } = version;
  if (
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > config.limits.extractMaxBytes ||
    !md5 ||
    !/^[a-f0-9]{32}$/i.test(md5) ||
    (version.state && version.state !== "COMPLETED")
  ) {
    throw new Error("Revision must be complete, have a checksum and fit the 10 MiB verification limit.");
  }
  const { bytes } = await client.readBytes(path, undefined, [], Math.max(size, 1), signal, number);
  if (bytes.length !== size || createHash("md5").update(bytes).digest("hex") !== md5.toLowerCase()) {
    throw new Error("The downloaded revision did not match its size and checksum. No content returned.");
  }
  const result = await readFilePayload(
    {
      getNode: async () => ({ ...version, path, kind: "file", name: path.split("/").pop()! }),
      readBytes: async (_, range) => ({ bytes: range ? bytes.subarray(range.start, range.end + 1) : bytes, mime }),
      extraRootsFor: () => [],
    },
    config,
    path,
    { signal, thumbnail: false },
  );
  return { ...result, verified: true, sourceBytes: size };
}

export function registerFileHistory(server: McpServer, client: JottaClient, config: AppConfig) {
  server.registerTool(
    "list_file_versions",
    {
      description:
        "List current and historical revisions reported by Jottacloud for a file. Retention varies by mount.",
      inputSchema: z.object({ path: z.string() }),
      outputSchema: z.object({
        path: z.string(),
        uri: z.string(),
        versions: z.array(
          z.looseObject({
            revision,
            current: z.boolean(),
            size: z.number().optional(),
            modified: z.string().optional(),
          }),
        ),
      }),
      annotations,
    },
    async ({ path }, ctx) => {
      try {
        path = assertAllowedPath(path, config.roots);
        return ok({ path, uri: fileUri(path), versions: await client.listVersions(path, ctx.mcpReq.signal) });
      } catch (e) {
        return fail(e);
      }
    },
  );
  server.registerTool(
    "read_file_version",
    {
      description:
        "Read a specific verified revision without restoring it. Cite its revision number with the URI. Up to 10 MiB of source, 512 KiB of output.",
      inputSchema: z.object({ path: z.string(), revision }),
      outputSchema: readSchema,
      annotations,
    },
    async (args, ctx) => {
      try {
        return ok(
          await readVersion(
            client,
            config,
            assertAllowedPath(args.path, config.roots),
            args.revision,
            ctx.mcpReq.signal,
          ),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );
  server.registerTool(
    "get_share_info",
    {
      description:
        "Inspect existing public file or folder sharing without changing access. Only set include_link when the user explicitly requests the link.",
      inputSchema: z.object({ path: z.string(), include_link: z.boolean().optional() }),
      outputSchema: z.object({
        path: z.string(),
        uri: z.string(),
        kind: z.enum(["file", "folder"]),
        shared: z.boolean(),
        link: z.string().optional(),
      }),
      annotations,
    },
    async (args, ctx) => {
      try {
        const node = await client.getNode(assertAllowedPath(args.path, config.roots), [], ctx.mcpReq.signal);
        return ok(shareInfo(node, !!args.include_link));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
