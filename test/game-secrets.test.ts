// Encrypted per-game secrets: sealing, rotation, boot from the database,
// import from the environment, and the write-only API.

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { GameSecretVault, masterKeysFromEnv } from "../src/auth/game-secrets.js";
import { loadConfig } from "../src/config.js";
import { AdminDatabase } from "../src/db/admin-database.js";

const k1 = Buffer.alloc(32, 1).toString("base64");
const k2 = Buffer.alloc(32, 2).toString("base64");
const migrations = join(process.cwd(), "migrations");

function temp(): string {
  return mkdtempSync(join(tmpdir(), "bantam-secrets-"));
}
function vaultFor(keys: string | undefined, dir = temp()) {
  const db = new AdminDatabase(join(dir, "admin.sqlite"), migrations);
  const env = keys === undefined ? {} : { BANTAM_MASTER_KEYS: keys };
  return { db, dir, vault: new GameSecretVault(db, masterKeysFromEnv(env)) };
}

afterEach(() => {
  for (const key of [
    "BANTAM_MASTER_KEY",
    "BANTAM_MASTER_KEYS",
    "BANTAM_CONFIG_FILE",
    "BANTAM_DATA_DIR",
    "ENVG_IDENTITY_SALT",
    "ENVG_SESSION_SECRET",
    "ENVG_CURSOR_SECRET",
  ])
    delete process.env[key];
});

describe("master keys", () => {
  it("is off without keys, and rejects malformed keys", () => {
    expect(masterKeysFromEnv({})).toBeUndefined();
    expect(() => masterKeysFromEnv({ BANTAM_MASTER_KEY: "c2hvcnQ=" })).toThrow();
    expect(() => masterKeysFromEnv({ BANTAM_MASTER_KEYS: `a:${k1},a:${k2}` })).toThrow();
    expect(masterKeysFromEnv({ BANTAM_MASTER_KEYS: `k2:${k2},k1:${k1}` })?.active).toBe("k2");
  });
});

describe("GameSecretVault", () => {
  it("round-trips a secret and never stores plaintext", () => {
    const { db, dir, vault } = vaultFor(`k1:${k1}`);
    vault.set("g", "SESSION_SECRET", "a-very-long-session-secret-value");
    expect(vault.get("g", "SESSION_SECRET")).toBe("a-very-long-session-secret-value");
    db.close();
    const raw = readFileSync(join(dir, "admin.sqlite"));
    expect(raw.includes("a-very-long-session-secret-value")).toBe(false);
  });

  it("refuses short values and works as a no-op without a master key", () => {
    const { vault } = vaultFor(`k1:${k1}`);
    expect(() => vault.set("g", "IDENTITY_SALT", "short")).toThrow(/at least/);
    const off = vaultFor(undefined).vault;
    expect(off.enabled).toBe(false);
    expect(off.get("g", "IDENTITY_SALT")).toBeUndefined();
    expect(() => off.set("g", "IDENTITY_SALT", "x".repeat(32))).toThrow(/BANTAM_MASTER_KEY/);
  });

  it("binds a ciphertext to its game and name", () => {
    const { db, vault } = vaultFor(`k1:${k1}`);
    vault.set("game-a", "SESSION_SECRET", "x".repeat(32));
    const row = db.getGameSecret("game-a", "SESSION_SECRET")!;
    db.putGameSecret({
      game_id: "game-b",
      name: "SESSION_SECRET",
      key_id: row.key_id,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      now: 1,
    });
    expect(() => vault.get("game-b", "SESSION_SECRET")).toThrow(/Cannot open/);
    db.putGameSecret({
      game_id: "game-a",
      name: "CURSOR_SECRET",
      key_id: row.key_id,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      now: 1,
    });
    expect(() => vault.get("game-a", "CURSOR_SECRET")).toThrow(/Cannot open/);
  });

  it("fails closed on a wrong key, and rotates with rewrap", () => {
    const first = vaultFor(`k1:${k1}`);
    first.vault.set("g", "IDENTITY_SALT", "y".repeat(32));
    first.db.close();
    const wrong = vaultFor(`k9:${k2}`, first.dir);
    expect(() => wrong.vault.get("g", "IDENTITY_SALT")).toThrow(/not configured/);
    wrong.db.close();
    const rotated = vaultFor(`k2:${k2},k1:${k1}`, first.dir);
    expect(rotated.vault.get("g", "IDENTITY_SALT")).toBe("y".repeat(32));
    expect(rotated.vault.rewrap()).toBe(1);
    expect(rotated.vault.names("g")[0]!.keyId).toBe("k2");
    rotated.db.close();
    const onlyNew = vaultFor(`k2:${k2}`, first.dir);
    expect(onlyNew.vault.get("g", "IDENTITY_SALT")).toBe("y".repeat(32));
  });

  it("generates only what is missing and adopts env values without overwriting", () => {
    const { vault } = vaultFor(`k1:${k1}`);
    vault.set("g", "SESSION_SECRET", "keep-this-session-secret-123");
    const made = vault.generateMissing("g", ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"]);
    expect(made).toEqual(["IDENTITY_SALT", "CURSOR_SECRET"]);
    expect(vault.get("g", "SESSION_SECRET")).toBe("keep-this-session-secret-123");
    const env = {
      E_IDENTITY_SALT: "i".repeat(20),
      E_SESSION_SECRET: "s".repeat(20),
      E_CURSOR_SECRET: "c".repeat(20),
    };
    expect(vault.adoptEnv({ id: "e", secretPrefix: "E", authProvider: "development" }, env)).toHaveLength(3);
    env.E_SESSION_SECRET = "z".repeat(20);
    expect(vault.adoptEnv({ id: "e", secretPrefix: "E", authProvider: "development" }, env)).toHaveLength(0);
    expect(vault.get("e", "SESSION_SECRET")).toBe("s".repeat(20));
  });
});

describe("boot and existing games", () => {
  function manifest(dir: string, prefix: string): string {
    const path = join(dir, "games.json");
    writeFileSync(
      path,
      JSON.stringify({
        environment: "development",
        games: [
          {
            id: "envgame",
            displayName: "Env",
            adapters: [
              { kind: "generic", boards: [{ id: "high_score", direction: "higher", period: "all_time" }] },
            ],
            secretPrefix: prefix,
            gracePeriodHours: 24,
            authProvider: "development",
          },
        ],
      }),
    );
    return path;
  }

  it("imports an env game into the database, then boots from the database alone", async () => {
    const dir = temp();
    const path = manifest(dir, "ENVG");
    process.env.BANTAM_MASTER_KEY = k1;
    process.env.BANTAM_DATA_DIR = dir;
    process.env.ENVG_IDENTITY_SALT = "i".repeat(24);
    process.env.ENVG_SESSION_SECRET = "s".repeat(24);
    process.env.ENVG_CURSOR_SECRET = "c".repeat(24);
    const app = await buildApp(loadConfig(path), { logger: false });
    await app.close();
    const db = new Database(join(dir, "admin.sqlite"), { readonly: true });
    expect((db.prepare("SELECT count(*) AS n FROM game_secrets").get() as { n: number }).n).toBe(3);
    db.close();
    // the env values are gone: the game must come up from the encrypted rows
    for (const key of ["ENVG_IDENTITY_SALT", "ENVG_SESSION_SECRET", "ENVG_CURSOR_SECRET"])
      delete process.env[key];
    const again = await buildApp(loadConfig(path), { logger: false });
    const auth = await again.inject({
      method: "POST",
      url: "/v1/games/envgame/auth/exchange",
      payload: { authorizationCode: "p-1" },
    });
    expect(auth.statusCode).toBe(200);
    await again.close();
  });

  it("without a master key, missing env secrets still stop the boot as before", () => {
    const dir = temp();
    const path = manifest(dir, "ENVG");
    expect(() => loadConfig(path)).toThrow(/Missing or short secret/);
  });

  it("with a master key but no stored secret, boot fails with a clear error naming no value", async () => {
    const dir = temp();
    const path = manifest(dir, "ENVG");
    process.env.BANTAM_MASTER_KEY = k1;
    process.env.BANTAM_DATA_DIR = dir;
    await expect(buildApp(loadConfig(path), { logger: false })).rejects.toThrow(
      /Missing or short secret for envgame/,
    );
    expect(readdirSync(dir)).toContain("admin.sqlite");
  });
});
