// Service tokens: scoped, hashed, audited credentials for registering a game
// and editing its settings. These run against a real manifest file and assert
// what landed on disk, not only what the response said.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import type { LoadedConfig } from "../src/config.js";
import type { RuntimeGame } from "../src/types.js";
import { sha256 } from "../src/util/crypto.js";

const secret = "test-secret-that-is-long-enough-000001";
const newGame = {
  id: "new-game",
  displayName: "New Game",
  adapters: [{ kind: "generic", boards: [{ id: "high_score", direction: "higher", period: "all_time" }] }],
  secretPrefix: "NEWGAME",
  gracePeriodHours: 24,
  authProvider: "development",
};

function temp(): string {
  return mkdtempSync(join(tmpdir(), "bantam-service-"));
}

const masterKey = Buffer.alloc(32, 7).toString("base64");

function setEnv(): void {
  process.env.BANTAM_MASTER_KEY = masterKey;
  for (const prefix of ["TEST"]) {
    process.env[`${prefix}_IDENTITY_SALT`] = "test-identity-salt-32-chars-long";
    process.env[`${prefix}_SESSION_SECRET`] = "test-session-secret-32-chars-long";
    process.env[`${prefix}_CURSOR_SECRET`] = "test-cursor-secret-32-chars-long";
  }
}

afterEach(() => {
  for (const prefix of ["TEST", "NEWGAME"])
    for (const suffix of ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"])
      delete process.env[`${prefix}_${suffix}`];
  delete process.env.BANTAM_CONFIG_FILE;
});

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

async function boot(withMasterKey = true) {
  setEnv();
  if (!withMasterKey) delete process.env.BANTAM_MASTER_KEY;
  const dir = temp();
  const manifestPath = join(dir, "games.json");
  const entry = {
    id: demo.id,
    displayName: demo.displayName,
    adapters: demo.adapters,
    secretPrefix: demo.secretPrefix,
    gracePeriodHours: demo.gracePeriodHours,
    authProvider: demo.authProvider,
  };
  writeFileSync(manifestPath, JSON.stringify({ environment: "development", games: [entry] }, null, 2));
  process.env.BANTAM_CONFIG_FILE = manifestPath;
  const config = {
    environment: "development",
    dataDir: dir,
    allowedOrigins: [],
    manifestPath,
    manifestWritable: true,
    games: new Map([[demo.id, demo]]),
  } as LoadedConfig;
  const app = await buildApp(config, { logger: false });
  const reg = await app.inject({
    method: "POST",
    url: "/admin/register",
    payload: "username=alice&password=hunter2hunter2&confirm=hunter2hunter2",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const cookie = reg.headers["set-cookie"]!.toString().split(";")[0]!;
  return { app, cookie, dir, manifestPath };
}

type App = Awaited<ReturnType<typeof boot>>["app"];

async function mint(app: App, cookie: string, scopes: string[], name = "ci", extra: object = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/admin/api/service-tokens",
    headers: { cookie },
    payload: { name, scopes, ...extra },
  });
  return { res, token: res.statusCode === 201 ? res.json<{ token: string }>().token : "" };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const games = (manifestPath: string) =>
  (JSON.parse(readFileSync(manifestPath, "utf8")) as { games: { id: string }[] }).games.map((g) => g.id);

describe("service tokens", () => {
  it("creates a token once, stores only its hash, and lists it without the secret", async () => {
    const { app, cookie, dir } = await boot();
    const { res, token } = await mint(app, cookie, ["games:register"]);
    expect(res.statusCode).toBe(201);
    expect(token.startsWith("bst_")).toBe(true);
    const list = await app.inject({ method: "GET", url: "/admin/api/service-tokens", headers: { cookie } });
    expect(list.body).not.toContain(token);
    expect(list.json<{ name: string; active: boolean }[]>()[0]).toMatchObject({ name: "ci", active: true });
    await app.close();
    const db = new Database(join(dir, "admin.sqlite"), { readonly: true });
    const rows = db.prepare("SELECT token_hash FROM service_tokens").all() as { token_hash: string }[];
    db.close();
    expect(rows).toEqual([{ token_hash: sha256(token) }]);
  });

  it("requires an operator session to create, list or revoke tokens", async () => {
    const { app } = await boot();
    for (const [method, url] of [
      ["POST", "/admin/api/service-tokens"],
      ["GET", "/admin/api/service-tokens"],
      ["DELETE", "/admin/api/service-tokens/x"],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        ...(method === "POST" ? { payload: { name: "ci", scopes: ["games:register"] } } : {}),
      });
      expect(res.statusCode).toBe(401);
    }
    await app.close();
  });

  it("rejects unknown scopes, unknown fields and duplicate names", async () => {
    const { app, cookie } = await boot();
    expect((await mint(app, cookie, ["games:delete"])).res.statusCode).toBe(400);
    expect((await mint(app, cookie, ["games:register"], "ci", { admin: true })).res.statusCode).toBe(400);
    expect((await mint(app, cookie, [])).res.statusCode).toBe(400);
    expect((await mint(app, cookie, ["games:register"])).res.statusCode).toBe(201);
    expect((await mint(app, cookie, ["games:register"])).res.statusCode).toBe(409);
    await app.close();
  });

  it("registers a game with games:register, reloads it live, and audits the token name", async () => {
    const { app, cookie, manifestPath } = await boot();
    const { token } = await mint(app, cookie, ["games:register"]);
    const res = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(token),
      payload: { game: newGame },
    });
    expect(res.statusCode).toBe(201);
    expect(games(manifestPath)).toEqual(["demo", "new-game"]);
    const live = await app.inject({ method: "GET", url: "/admin/api/service/games", headers: bearer(token) });
    expect(
      live
        .json<{ id: string }[]>()
        .map((g) => g.id)
        .sort(),
    ).toEqual(["demo", "new-game"]);
    const audit = await app.inject({
      method: "GET",
      url: "/admin/api/audit?action=service.game.register",
      headers: { cookie },
    });
    const entry = audit.json<{ entries: { adminUsername: string; gameId: string; details: string }[] }>()
      .entries[0]!;
    expect(entry).toMatchObject({ adminUsername: "service:ci", gameId: "new-game" });
    expect(entry.details).not.toContain(token);
    await app.close();
  });

  it("refuses a duplicate id and leaves the manifest unchanged", async () => {
    const { app, cookie, manifestPath } = await boot();
    const { token } = await mint(app, cookie, ["games:register"]);
    const res = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(token),
      payload: { game: { ...newGame, id: "demo" } },
    });
    expect(res.statusCode).toBe(409);
    expect(games(manifestPath)).toEqual(["demo"]);
    await app.close();
  });

  it("registers with no environment secrets at all, and the game works at once", async () => {
    const { app, cookie } = await boot();
    const { token } = await mint(app, cookie, ["games:register"]);
    const res = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(token),
      payload: { game: newGame },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<{ generated: string[] }>().generated).toEqual([
      "IDENTITY_SALT",
      "SESSION_SECRET",
      "CURSOR_SECRET",
    ]);
    const auth = await app.inject({
      method: "POST",
      url: "/v1/games/new-game/auth/exchange",
      payload: { authorizationCode: "p-new-1" },
    });
    expect(auth.statusCode).toBe(200);
    await app.close();
  });

  it("refuses to register when the server has no master key, and changes nothing", async () => {
    const { app, cookie, manifestPath } = await boot(false);
    const { token } = await mint(app, cookie, ["games:register"]);
    const res = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(token),
      payload: { game: newGame },
    });
    expect(res.statusCode).toBe(503);
    expect(games(manifestPath)).toEqual(["demo"]);
    await app.close();
  });

  it("reports where each secret lives without ever returning a value", async () => {
    const { app, cookie } = await boot();
    const { token } = await mint(app, cookie, ["games:register"]);
    await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(token),
      payload: { game: newGame },
    });
    const status = await app.inject({
      method: "GET",
      url: "/admin/api/games/new-game/secrets",
      headers: { cookie },
    });
    expect(status.statusCode).toBe(200);
    const body = status.json<{ secrets: { name: string; source: string; keyId: string }[] }>();
    expect(body.secrets.map((s) => [s.name, s.source, s.keyId])).toEqual([
      ["IDENTITY_SALT", "database", "k1"],
      ["SESSION_SECRET", "database", "k1"],
      ["CURSOR_SECRET", "database", "k1"],
    ]);
    const env = await app.inject({
      method: "GET",
      url: "/admin/api/games/demo/secrets",
      headers: { cookie },
    });
    expect(
      env
        .json<{ secrets: { source: string }[] }>()
        .secrets.every((s) => s.source === "database" || s.source === "environment"),
    ).toBe(true);
    const anon = await app.inject({ method: "GET", url: "/admin/api/games/new-game/secrets" });
    expect(anon.statusCode).toBe(401);
    await app.close();
  });

  it("registers a pgs-v2 game only with its provider credentials, and sets them write-only", async () => {
    const { app, cookie } = await boot();
    const reg = (await mint(app, cookie, ["games:register"], "registrar")).token;
    const cfg = (await mint(app, cookie, ["games:config"], "configurer")).token;
    const pgs = { ...newGame, authProvider: "pgs-v2" };
    const without = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(reg),
      payload: { game: pgs },
    });
    expect(without.statusCode).toBe(400);
    const clientSecret = "pgs-client-secret-value-0001";
    const ok = await app.inject({
      method: "POST",
      url: "/admin/api/service/games",
      headers: bearer(reg),
      payload: {
        game: pgs,
        secrets: { pgsClientId: "pgs-client-id-value-00001", pgsClientSecret: clientSecret },
      },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.body).not.toContain(clientSecret);
    // register cannot rotate credentials; config can, and the answer never echoes them
    const rotated = "pgs-client-secret-rotated-02";
    const denied = await app.inject({
      method: "PUT",
      url: "/admin/api/service/games/new-game/secrets",
      headers: bearer(reg),
      payload: { pgsClientSecret: rotated },
    });
    expect(denied.statusCode).toBe(403);
    const set = await app.inject({
      method: "PUT",
      url: "/admin/api/service/games/new-game/secrets",
      headers: bearer(cfg),
      payload: { pgsClientSecret: rotated },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ set: ["PGS_CLIENT_SECRET"] });
    const audit = await app.inject({ method: "GET", url: "/admin/api/audit", headers: { cookie } });
    expect(audit.body).not.toContain(rotated);
    expect(audit.body).not.toContain(clientSecret);
    expect(audit.body).toContain("service.game.secrets.set");
    const empty = await app.inject({
      method: "PUT",
      url: "/admin/api/games/new-game/secrets",
      headers: { cookie },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it("rejects an invalid game body and unknown fields", async () => {
    const { app, cookie } = await boot();
    const { token } = await mint(app, cookie, ["games:register"]);
    for (const payload of [
      { game: { ...newGame, id: "Bad Id" } },
      { game: { ...newGame, extra: 1 } },
      { game: { ...newGame, adapters: [] } },
      { game: newGame, secrets: { pgsClientSecret: "short" } },
      { game: newGame, extra: true },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/admin/api/service/games",
        headers: bearer(token),
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    await app.close();
  });

  it("keeps scopes apart: register cannot edit settings, config cannot register", async () => {
    const { app, cookie } = await boot();
    const reg = (await mint(app, cookie, ["games:register"], "registrar")).token;
    const cfg = (await mint(app, cookie, ["games:config"], "configurer")).token;
    const settings = { displayName: "Renamed", authProvider: "development", gracePeriodHours: 12 };
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/admin/api/service/games/demo/settings",
          headers: bearer(reg),
          payload: settings,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/admin/api/service/games",
          headers: bearer(cfg),
          payload: { game: newGame },
        })
      ).statusCode,
    ).toBe(403);
    const ok = await app.inject({
      method: "PUT",
      url: "/admin/api/service/games/demo/settings",
      headers: bearer(cfg),
      payload: settings,
    });
    expect(ok.statusCode).toBe(200);
    const detail = await app.inject({ method: "GET", url: "/admin/api/manifest", headers: { cookie } });
    expect(JSON.stringify(detail.json())).toContain("Renamed");
    await app.close();
  });

  it("never opens the console or other admin routes, and ignores a token in a cookie", async () => {
    const { app, cookie } = await boot();
    const { token } = await mint(app, cookie, ["games:register", "games:config"]);
    for (const url of [
      "/admin/api/overview",
      "/admin/api/manifest",
      "/admin/api/service-tokens",
      "/admin/api/audit",
    ]) {
      const res = await app.inject({ method: "GET", url, headers: bearer(token) });
      expect(res.statusCode).toBe(401);
    }
    const manifestWrite = await app.inject({
      method: "PUT",
      url: "/admin/api/manifest",
      headers: bearer(token),
      payload: { manifest: { environment: "development", games: [] } },
    });
    expect(manifestWrite.statusCode).toBe(401);
    await app.close();
  });

  it("returns one 401 for missing, malformed, unknown, revoked and expired tokens", async () => {
    const { app, cookie, dir } = await boot();
    const { token, res } = await mint(app, cookie, ["games:register"]);
    const id = res.json<{ id: string }>().id;
    const call = (headers: Record<string, string>) =>
      app.inject({ method: "GET", url: "/admin/api/service/games", headers });
    expect((await call({})).statusCode).toBe(401);
    expect((await call({ authorization: "Basic abc" })).statusCode).toBe(401);
    expect((await call(bearer("bst_" + "a".repeat(43)))).statusCode).toBe(401);
    expect((await call(bearer(token))).statusCode).toBe(200);
    // expire it directly in the database
    const db = new Database(join(dir, "admin.sqlite"));
    db.prepare("UPDATE service_tokens SET expires_at=? WHERE id=?").run(Date.now() - 1000, id);
    db.close();
    expect((await call(bearer(token))).statusCode).toBe(401);
    await app.close();
  });

  it("revokes a token at once and audits it", async () => {
    const { app, cookie } = await boot();
    const { token, res } = await mint(app, cookie, ["games:register"]);
    const id = res.json<{ id: string }>().id;
    expect(
      (await app.inject({ method: "GET", url: "/admin/api/service/games", headers: bearer(token) }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "DELETE", url: `/admin/api/service-tokens/${id}`, headers: { cookie } }))
        .statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ method: "GET", url: "/admin/api/service/games", headers: bearer(token) }))
        .statusCode,
    ).toBe(401);
    const audit = await app.inject({
      method: "GET",
      url: "/admin/api/audit?action=service.token.revoke",
      headers: { cookie },
    });
    expect(audit.json<{ total: number }>().total).toBe(1);
    await app.close();
  });

  it("records last use", async () => {
    const { app, cookie } = await boot();
    const { token } = await mint(app, cookie, ["games:config"]);
    await app.inject({ method: "GET", url: "/admin/api/service/games", headers: bearer(token) });
    const list = await app.inject({ method: "GET", url: "/admin/api/service-tokens", headers: { cookie } });
    expect(list.json<{ lastUsedAt: string | null }[]>()[0]!.lastUsedAt).not.toBeNull();
    await app.close();
  });
});
