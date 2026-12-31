import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { decodeLoginToken } from "../src/auth/login-token.ts";
import { TokenStore } from "../src/auth/token-store.ts";
import { loadConfig } from "../src/config.ts";
import { JottaClient } from "../src/jotta/client.ts";

describe("decodeLoginToken", () => {
  it("decodes base64url JSON from the web UI", () => {
    const payload = Buffer.from(
      JSON.stringify({
        username: "abc123",
        realm: "jottacloud",
        well_known_link: "https://id.jottacloud.com/auth/realms/jottacloud/.well-known/openid-configuration",
        auth_token: "secret-value",
      }),
      "utf8",
    ).toString("base64url");
    const token = decodeLoginToken(payload);
    assert.equal(token.username, "abc123");
    assert.equal(token.auth_token, "secret-value");
  });
});

describe("multi-process token refresh coordination", () => {
  it("waits on token lock and adopts fresh tokens written by a sibling process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jotta-token-lock-"));
    const tokenPath = join(dir, "tokens.json");
    try {
      const storeA = new TokenStore(tokenPath, { waitTimeoutMs: 2_000 });
      const storeB = new TokenStore(tokenPath, { waitTimeoutMs: 2_000 });

      // Seed an expired token on disk
      await storeA.write({
        access_token: "expired-access",
        refresh_token: "old-refresh",
        expires_at: Date.now() - 10_000,
        username: "user1",
      });

      const config = { ...loadConfig(), tokenStorePath: tokenPath };
      const clientB = new JottaClient(config, storeB);

      let tokenEndpointCalls = 0;
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.includes("/openid-connect/token")) {
          tokenEndpointCalls += 1;
          return new Response(
            JSON.stringify({
              access_token: "should-not-happen",
              refresh_token: "should-not-happen",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      };

      try {
        // Process A holds the lock while refreshing and writes fresh tokens before releasing.
        const refreshA = storeA.withLock(async () => {
          await new Promise((r) => setTimeout(r, 80));
          await storeA.write({
            access_token: "fresh-access-from-A",
            refresh_token: "rotated-refresh-from-A",
            expires_at: Date.now() + 3_600_000,
            username: "user1",
          });
        });

        // Process B starts slightly later and sees the expired token, waits for A's lock, then adopts A's token.
        await new Promise((r) => setTimeout(r, 15));
        await Promise.all([refreshA, clientB.ensureReady()]);

        assert.equal(tokenEndpointCalls, 0);
        assert.equal(clientB.getUsername(), "user1");
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
