import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

it("keeps live lock holders exclusive, even when the stale timeout has elapsed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jotta-exclusive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "test.json");
  const store = () => new TokenStore(path, { staleLockMs: 0 });
  let busy = false;
  await Promise.all(Array.from({ length: 8 }, () => store().withLock(async () => {
    assert.equal(busy, false);
    busy = true;
    await new Promise((resolve) => setTimeout(resolve, 18));
    busy = false;
  })));
  await assert.rejects(store().withLock(async () => { throw new Error("failed action"); }), /failed action/);
  await store().withLock(async () => assert.equal(busy, false));
});

it("exchanges one login token only once when clients bootstrap together", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jotta-bootstrap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    ...loadConfig(),
    tokenStorePath: join(dir, "test.json"),
    loginToken: Buffer.from(JSON.stringify({ username: "u", auth_token: "test" })).toString("base64url"),
  };
  let logins = 0;
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    if (String(input).endsWith("/token")) {
      logins++;
      return Response.json({ access_token: "test", refresh_token: "example", expires_in: 3600 });
    }
    return Response.json({ username: "u" });
  });
  const clients = [new JottaClient(config), new JottaClient(config)];
  await Promise.all(clients.flatMap((client) => [client.ensureReady(), client.ensureReady()]));
  assert.equal(logins, 1);
  assert.deepEqual(clients.map((client) => client.getUsername()), ["u", "u"]);
});

it("reclaims stopped owners without letting competing waiters replace a new lock", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jotta-reclaim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tokens.json");
  const store = new TokenStore(path);
  const lock = path + ".lock";
  await writeFile(lock, "2147483647");
  await store.withLock(async () => {});
  await mkdir(lock);
  await writeFile(join(lock, "2147483647-0123456789abcdef01234567"), "");
  let active = 0;
  await Promise.all(Array.from({ length: 6 }, () => store.withLock(async () => {
    assert.equal(++active, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
  })));
});
