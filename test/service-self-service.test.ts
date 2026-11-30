// SORT-366: a game can be brought online without restarting the container.
// These run against a real adapters directory and a real manifest on disk, and
// assert what the running server serves afterwards, not only the response body.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { preloadAdapterDirectory } from "../src/adapters/registry.js";
import type { LoadedConfig } from "../src/config.js";
import type { RuntimeGame } from "../src/types.js";

const secret = "test-secret-that-is-long-enough-000001";

const demo: RuntimeGame = {
  id: "demo",
  displayName: "Demo",
  adapters: [{ kind: "generic", boards: [{ id: "high_score", direction: "higher", period: "all_time" }] }],
  secretPrefix: "TEST",
  gracePeriodHours: 24,
  authProvider: "development",
  identitySalt: secret,
  sessionSecret: secret,
  cursorSecret: secret,
};

const adapterSource = (id: string, version = "1.0.0"): string => `
const adapter = {
  id: ${JSON.stringify(id)},
  version: ${JSON.stringify(version)},
  boards: [{ id: "high_score", direction: "higher", period: "all_time" }],
  validateAndDerive(payload, context) {
    return { normalized: { value: payload.value }, values: [{ boardId: "high_score", periodKey: "all_time", value: payload.value }] };
  },
};
export default adapter;
`;

afterEach(() => {
  for (const prefix of ["TEST"])
    for (const suffix of ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"])
      delete process.env[`${prefix}_${suffix}`];
  delete process.env.BANTAM_CONFIG_FILE;
  delete process.env.BANTAM_ADAPTERS_DIR;
  delete process.env.BANTAM_MASTER_KEY;
});

async function boot(envOrigins: string[] = []) {
  for (const suffix of ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"])
    process.env[`TEST_${suffix}`] = "test-secret-that-is-long-enough-000001";
  const dir = mkdtempSync(join(tmpdir(), "bantam-self-service-"));
  const adaptersDir = join(dir, "adapters");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(adaptersDir, { recursive: true });
  process.env.BANTAM_ADAPTERS_DIR = adaptersDir;
  writeFileSync(join(adaptersDir, "live-v1.mjs"), adapterSource("live-v1"), "utf8");
  await preloadAdapterDirectory(adaptersDir);
  const manifestPath = join(dir, "games.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      environment: "development",
      games: [
        {
          id: demo.id,
          displayName: demo.displayName,
          adapters: [{ kind: "file", source: "live-v1.mjs" }],
          secretPrefix: demo.secretPrefix,
          gracePeriodHours: demo.gracePeriodHours,
          authProvider: demo.authProvider,
        },
      ],
    }),
    "utf8",
  );
  process.env.BANTAM_CONFIG_FILE = manifestPath;
  const fileGame: RuntimeGame = { ...demo, adapters: [{ kind: "file", source: "live-v1.mjs" }] };
  const config = {
    environment: "development",
    dataDir: dir,
    allowedOrigins: envOrigins,
    manifestPath,
    manifestWritable: true,
    games: new Map([[demo.id, fileGame]]),
  } as LoadedConfig;
  const app = await buildApp(config, { logger: false });
  const reg = await app.inject({
    method: "POST",
    url: "/admin/register",
    payload: "username=alice&password=hunter2hunter2&confirm=hunter2hunter2",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const cookie = reg.headers["set-cookie"]!.toString().split(";")[0]!;
  const minted = await app.inject({
    method: "POST",
    url: "/admin/api/service-tokens",
    headers: { cookie },
    payload: { name: "ci", scopes: ["games:config"] },
  });
  const token = minted.json<{ token: string }>().token;
  return { app, cookie, token, dir, adaptersDir, manifestPath };
}

type Booted = Awaited<ReturnType<typeof boot>>;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function adapterIds(b: Booted): Promise<string[]> {
  const res = await b.app.inject({ method: "GET", url: "/version" });
  return res.json<{ adapters: { id: string }[] }>().adapters.map((a) => a.id);
}

/** Points the demo game at a file adapter through the console manifest editor. */
async function pointGameAt(b: Booted, source: string): Promise<number> {
  const manifest = {
    environment: "development",
    games: [
      {
        id: demo.id,
        displayName: demo.displayName,
        adapters: [{ kind: "file", source }],
        secretPrefix: demo.secretPrefix,
        gracePeriodHours: demo.gracePeriodHours,
        authProvider: demo.authProvider,
      },
    ],
  };
  const res = await b.app.inject({
    method: "POST",
    url: "/admin/manifest",
    headers: { cookie: b.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: `manifest=${encodeURIComponent(JSON.stringify(manifest))}`,
  });
  return res.statusCode;
}

describe("SORT-366 self-service onboarding", () => {
  it("brings a new adapter live with no restart", async () => {
    const b = await boot();
    expect(await adapterIds(b)).toContain("live-v1");

    // Drop a new file in, reload the directory, point the game at it: no restart.
    writeFileSync(join(b.adaptersDir, "dropped-v1.mjs"), adapterSource("dropped-v1"), "utf8");
    const res = await b.app.inject({
      method: "POST",
      url: "/admin/api/service/adapters/reload",
      headers: bearer(b.token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ reloaded: { file: string; id: string }[]; failed: { file: string }[] }>();
    expect(body.reloaded.some((r) => r.file === "dropped-v1.mjs" && r.id === "dropped-v1")).toBe(true);
    expect(body.failed).toEqual([]);

    expect(await pointGameAt(b, "dropped-v1.mjs")).toBeLessThan(400);
    expect(await adapterIds(b)).toContain("dropped-v1");
    await b.app.close();
  });

  it("keeps the adapter that is already live when a file is broken", async () => {
    const b = await boot();
    expect(await adapterIds(b)).toContain("live-v1");

    // The file on disk is now broken. The running adapter must survive it.
    writeFileSync(join(b.adaptersDir, "live-v1.mjs"), "export default { id: 42 };", "utf8");
    const res = await b.app.inject({
      method: "POST",
      url: "/admin/api/service/adapters/reload",
      headers: bearer(b.token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ failed: { file: string; error: string }[] }>();
    expect(body.failed.map((f) => f.file)).toEqual(["live-v1.mjs"]);
    expect(body.failed[0]!.error.length).toBeGreaterThan(0);
    // The board is still served, and a manifest reload still succeeds on it.
    expect(await adapterIds(b)).toContain("live-v1");
    expect(await pointGameAt(b, "live-v1.mjs")).toBeLessThan(400);
    expect(await adapterIds(b)).toContain("live-v1");
    await b.app.close();
  });

  it("requires the games:config scope and answers 401 without a token", async () => {
    const b = await boot();
    const anon = await b.app.inject({ method: "POST", url: "/admin/api/service/adapters/reload" });
    expect(anon.statusCode).toBe(401);
    await b.app.close();
  });

  it("edits allowed origins at runtime and the CORS hook follows", async () => {
    const b = await boot(["https://seeded.example"]);
    const before = await b.app.inject({
      method: "GET",
      url: "/v1/games/demo/leaderboards/high_score",
      headers: { origin: "https://game.example" },
    });
    expect(before.headers["access-control-allow-origin"]).toBeUndefined();

    const put = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/origins",
      headers: bearer(b.token),
      payload: { origins: ["https://seeded.example", "https://game.example"] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json<{ origins: string[] }>().origins).toEqual([
      "https://game.example",
      "https://seeded.example",
    ]);

    const after = await b.app.inject({
      method: "GET",
      url: "/v1/games/demo/leaderboards/high_score",
      headers: { origin: "https://game.example" },
    });
    expect(after.headers["access-control-allow-origin"]).toBe("https://game.example");

    const bad = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/origins",
      headers: bearer(b.token),
      payload: { origins: ["not-an-origin"] },
    });
    expect(bad.statusCode).toBe(400);

    // A native webview origin is not http(s) and must still be accepted.
    const native = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/origins",
      headers: bearer(b.token),
      payload: { origins: ["capacitor://localhost", "https://game.example/path"] },
    });
    expect(native.statusCode).toBe(400);
    const ok = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/origins",
      headers: bearer(b.token),
      payload: { origins: ["capacitor://localhost", "https://game.example"] },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ origins: string[] }>().origins).toEqual([
      "capacitor://localhost",
      "https://game.example",
    ]);
    await b.app.close();
  });

  it("keeps an operator's origins across a restart instead of re-seeding from the environment", async () => {
    const b = await boot(["https://seeded.example"]);
    const put = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/origins",
      headers: bearer(b.token),
      payload: { origins: ["https://game.example"] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json<{ origins: string[] }>().origins).toEqual(["https://game.example"]);
    await b.app.close();
    {
      const Database = (await import("better-sqlite3")).default;
      const db = new Database(join(b.dir, "admin.sqlite"), { readonly: true });
      console.log("rows after close", db.prepare("SELECT origin FROM allowed_origins").all());
      db.close();
    }

    const config = {
      environment: "development",
      dataDir: b.dir,
      allowedOrigins: ["https://seeded.example"],
      manifestPath: b.manifestPath,
      manifestWritable: true,
      games: new Map([[demo.id, demo]]),
    } as LoadedConfig;
    const again = await buildApp(config, { logger: false });
    const reg = await again.inject({
      method: "POST",
      url: "/admin/login",
      payload: "username=alice&password=hunter2hunter2",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const cookie = reg.headers["set-cookie"]!.toString().split(";")[0]!;
    const listed = await again.inject({ method: "GET", url: "/admin/api/health", headers: { cookie } });
    expect(listed.json<{ allowedOrigins: string[] }>().allowedOrigins).toEqual(["https://game.example"]);
    await again.close();
  });
});
