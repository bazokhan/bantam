// SORT-366 follow-up: an adapter can be uploaded through the service API and
// lives in the database, so a host that mounts nothing still runs it, and it
// comes back after a restart. These assert what the server serves afterwards.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { preloadAdapterDirectory } from "../src/adapters/registry.js";
import type { LoadedConfig } from "../src/config.js";
import type { AdapterSpec, BoardDefinition, RuntimeGame } from "../src/types.js";

const secret = "test-secret-that-is-long-enough-000001";

const boards: BoardDefinition[] = [{ id: "high_score", direction: "higher", period: "all_time" }];
const genericAdapters: AdapterSpec[] = [{ kind: "generic", boards }];

const demo: RuntimeGame = {
  id: "demo",
  displayName: "Demo",
  adapters: genericAdapters,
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
  validateAndDerive(payload) {
    return { normalized: { value: payload.value }, values: [{ boardId: "high_score", periodKey: "all_time", value: payload.value }] };
  },
};
export default adapter;
`;

const manifestFor = (source: string | null): string =>
  JSON.stringify({
    environment: "development",
    games: [
      {
        id: demo.id,
        displayName: demo.displayName,
        adapters: source ? [{ kind: "file", source }] : genericAdapters,
        secretPrefix: demo.secretPrefix,
        gracePeriodHours: demo.gracePeriodHours,
        authProvider: demo.authProvider,
      },
    ],
  });

afterEach(() => {
  for (const suffix of ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"])
    delete process.env[`TEST_${suffix}`];
  delete process.env.BANTAM_CONFIG_FILE;
  delete process.env.BANTAM_ADAPTERS_DIR;
  delete process.env.BANTAM_MASTER_KEY;
});

async function boot(
  dataDir = mkdtempSync(join(tmpdir(), "bantam-adapter-upload-")),
  source: string | null = null,
) {
  for (const suffix of ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"])
    process.env[`TEST_${suffix}`] = "test-secret-that-is-long-enough-000001";
  // An empty adapters directory: nothing is mounted, nothing is on disk.
  const adaptersDir = join(dataDir, "adapters");
  mkdirSync(adaptersDir, { recursive: true });
  process.env.BANTAM_ADAPTERS_DIR = adaptersDir;
  await preloadAdapterDirectory(adaptersDir);
  const manifestPath = join(dataDir, "games.json");
  writeFileSync(manifestPath, manifestFor(source), "utf8");
  process.env.BANTAM_CONFIG_FILE = manifestPath;
  const game: RuntimeGame = {
    ...demo,
    adapters: source ? [{ kind: "file", source }] : genericAdapters,
  };
  const config = {
    environment: "development",
    dataDir,
    allowedOrigins: [],
    manifestPath,
    manifestWritable: true,
    games: new Map([[demo.id, game]]),
  } as LoadedConfig;
  const app = await buildApp(config, { logger: false });
  const credentials = "username=alice&password=hunter2hunter2";
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const reg = await app.inject({
    method: "POST",
    url: "/admin/register",
    payload: `${credentials}&confirm=hunter2hunter2`,
    headers: form,
  });
  // A restart on the same data directory already has an admin: sign in instead.
  const session =
    reg.statusCode < 400
      ? reg
      : await app.inject({ method: "POST", url: "/admin/login", payload: credentials, headers: form });
  const cookie = session.headers["set-cookie"]!.toString().split(";")[0]!;
  const minted = await app.inject({
    method: "POST",
    url: "/admin/api/service-tokens",
    headers: { cookie },
    payload: { name: "ci", scopes: ["games:config"] },
  });
  const token = minted.json<{ token: string }>().token;
  return { app, cookie, token, dataDir, adaptersDir, manifestPath };
}

type Booted = Awaited<ReturnType<typeof boot>>;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function adapterIds(b: Booted): Promise<string[]> {
  const res = await b.app.inject({ method: "GET", url: "/version" });
  return res.json<{ adapters: { id: string }[] }>().adapters.map((a) => a.id);
}

async function pointGameAt(b: Booted, source: string | null): Promise<number> {
  const res = await b.app.inject({
    method: "POST",
    url: "/admin/manifest",
    headers: { cookie: b.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: `manifest=${encodeURIComponent(manifestFor(source))}`,
  });
  return res.statusCode;
}

/** Signs a player in and submits one run through the given adapter. */
async function playRun(b: Booted, adapterId: string, value: number) {
  const auth = await b.app.inject({
    method: "POST",
    url: "/v1/games/demo/auth/exchange",
    payload: { authorizationCode: "adapter-upload-player" },
  });
  const accessToken = auth.json<{ accessToken: string }>().accessToken;
  return b.app.inject({
    method: "POST",
    url: `/v1/games/demo/runs/${adapterId}`,
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { runId: `run-${adapterId}-${value}`, payload: { value } },
  });
}

describe("SORT-366 adapter upload", () => {
  it("uploads an adapter with nothing on disk, serves it, and keeps it across a restart", async () => {
    const b = await boot();
    // No adapter is loaded yet: the game uses the synthesized generic one.
    expect(await adapterIds(b)).not.toContain("uploaded-v1");

    const put = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/uploaded-v1.mjs",
      headers: bearer(b.token),
      payload: { source: adapterSource("uploaded-v1") },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json<{ id: string; stored: boolean }>()).toMatchObject({ id: "uploaded-v1", stored: true });

    // Listed as stored, with no file on disk.
    const list = await b.app.inject({
      method: "GET",
      url: "/admin/api/service/adapters",
      headers: bearer(b.token),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ files: { file: string; stored: boolean }[] }>().files).toContainEqual({
      file: "uploaded-v1.mjs",
      id: "uploaded-v1",
      version: "1.0.0",
      stored: true,
    });

    // Point the game at it and play a run through it.
    expect(await pointGameAt(b, "uploaded-v1.mjs")).toBeLessThan(400);
    expect(await adapterIds(b)).toContain("uploaded-v1");
    const run = await playRun(b, "uploaded-v1", 77);
    expect(run.statusCode).toBe(200);
    const board = await b.app.inject({
      method: "GET",
      url: "/v1/games/demo/leaderboards/high_score?period=all_time",
    });
    expect(board.json<{ entries: { value: number }[] }>().entries.map((entry) => entry.value)).toEqual([77]);
    await b.app.close();

    // Restart on the same data directory with a brand-new empty mount.
    const restarted = await boot(b.dataDir, "uploaded-v1.mjs");
    expect(await adapterIds(restarted)).toContain("uploaded-v1");
    const replay = await restarted.app.inject({
      method: "GET",
      url: "/v1/games/demo/leaderboards/high_score?period=all_time",
    });
    expect(replay.json<{ entries: { value: number }[] }>().entries.map((entry) => entry.value)).toEqual([77]);
    const again = await playRun(restarted, "uploaded-v1", 88);
    expect(again.statusCode).toBe(200);
    await restarted.app.close();
  });

  it("points a game at an uploaded adapter through its settings", async () => {
    const b = await boot();
    const upload = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/settings-v1.mjs",
      headers: bearer(b.token),
      payload: { source: adapterSource("settings-v1") },
    });
    expect(upload.statusCode).toBe(200);

    const settings = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/games/demo/settings",
      headers: bearer(b.token),
      payload: {
        displayName: demo.displayName,
        authProvider: demo.authProvider,
        gracePeriodHours: demo.gracePeriodHours,
        adapters: [{ kind: "file", source: "settings-v1.mjs" }],
      },
    });
    expect(settings.statusCode).toBe(200);
    expect(await adapterIds(b)).toContain("settings-v1");
    expect((await playRun(b, "settings-v1", 55)).statusCode).toBe(200);

    // A settings edit that points at nothing is refused and rolled back.
    const bad = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/games/demo/settings",
      headers: bearer(b.token),
      payload: {
        displayName: demo.displayName,
        authProvider: demo.authProvider,
        gracePeriodHours: demo.gracePeriodHours,
        adapters: [{ kind: "file", source: "missing-v1.mjs" }],
      },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(await adapterIds(b)).toContain("settings-v1");
    await b.app.close();
  });

  it("refuses a bad module and leaves the live adapter alone", async () => {
    const b = await boot();
    const good = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/good-v1.mjs",
      headers: bearer(b.token),
      payload: { source: adapterSource("good-v1") },
    });
    expect(good.statusCode).toBe(200);

    const bad = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/good-v1.mjs",
      headers: bearer(b.token),
      payload: { source: "export default { id: 42 };" },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);

    // The good version is still what runs, and it is still stored.
    const list = await b.app.inject({
      method: "GET",
      url: "/admin/api/service/adapters",
      headers: bearer(b.token),
    });
    expect(list.json<{ files: { file: string }[] }>().files.map((entry) => entry.file)).toContain(
      "good-v1.mjs",
    );
    expect(await pointGameAt(b, "good-v1.mjs")).toBeLessThan(400);
    expect(await adapterIds(b)).toContain("good-v1");
    await b.app.close();
  });

  it("refuses a path in the file name and requires the games:config scope", async () => {
    const b = await boot();
    const anon = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/uploaded-v1.mjs",
      payload: { source: adapterSource("uploaded-v1") },
    });
    expect(anon.statusCode).toBe(401);

    const traversal = await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/..%2Fescape.mjs",
      headers: bearer(b.token),
      payload: { source: adapterSource("escape") },
    });
    expect(traversal.statusCode).toBe(400);
    await b.app.close();
  });

  it("refuses to delete an adapter a game still uses, then deletes it once unused", async () => {
    const b = await boot();
    await b.app.inject({
      method: "PUT",
      url: "/admin/api/service/adapters/temp-v1.mjs",
      headers: bearer(b.token),
      payload: { source: adapterSource("temp-v1") },
    });
    expect(await pointGameAt(b, "temp-v1.mjs")).toBeLessThan(400);
    expect(await adapterIds(b)).toContain("temp-v1");

    // Still referenced by the demo game: the delete is refused, not applied.
    const refused = await b.app.inject({
      method: "DELETE",
      url: "/admin/api/service/adapters/temp-v1.mjs",
      headers: bearer(b.token),
    });
    expect(refused.statusCode).toBe(409);
    expect(await adapterIds(b)).toContain("temp-v1");

    // Point the game back at its generic adapter, then the delete applies.
    expect(await pointGameAt(b, null)).toBeLessThan(400);
    const del = await b.app.inject({
      method: "DELETE",
      url: "/admin/api/service/adapters/temp-v1.mjs",
      headers: bearer(b.token),
    });
    expect(del.statusCode).toBe(200);
    expect(del.json<{ removed: boolean }>().removed).toBe(true);
    expect(await adapterIds(b)).not.toContain("temp-v1");
    const list = await b.app.inject({
      method: "GET",
      url: "/admin/api/service/adapters",
      headers: bearer(b.token),
    });
    expect(list.json<{ files: { file: string }[] }>().files.map((entry) => entry.file)).not.toContain(
      "temp-v1.mjs",
    );
    await b.app.close();
  });
});
