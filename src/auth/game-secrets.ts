// Encrypted per-game secrets.
//
// Envelope: every secret is sealed with AES-256-GCM under a master key from
// the server environment. The row's key id and (game id, secret name) are
// bound in as additional authenticated data, so a ciphertext copied to another
// game or another name fails to open. Master keys rotate: the first key in
// BANTAM_MASTER_KEYS seals new data, every listed key can still open old rows,
// and `rewrap()` reseals old rows under the active key.
//
//   BANTAM_MASTER_KEYS="k2:<base64 32 bytes>,k1:<base64 32 bytes>"
//   BANTAM_MASTER_KEY="<base64 32 bytes>"          (one key, id "k1")

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { AdminDatabase } from "../db/admin-database.js";
import { BantamError } from "../errors.js";
import { opaqueToken } from "../util/crypto.js";

export const SECRET_NAMES = [
  "IDENTITY_SALT",
  "SESSION_SECRET",
  "CURSOR_SECRET",
  "PGS_CLIENT_ID",
  "PGS_CLIENT_SECRET",
] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export const GENERATED_SECRET_NAMES = ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"] as const;
export const MIN_SECRET_LENGTH = 16;

export type MasterKeys = { readonly active: string; readonly keys: ReadonlyMap<string, Buffer> };

/** Parses the master keys from the environment; undefined when none are configured. */
export function masterKeysFromEnv(env: NodeJS.ProcessEnv = process.env): MasterKeys | undefined {
  const list = env.BANTAM_MASTER_KEYS?.trim();
  const single = env.BANTAM_MASTER_KEY?.trim();
  const entries: [string, string][] = [];
  if (list) {
    for (const part of list.split(",")) {
      const at = part.indexOf(":");
      if (at < 1) throw new BantamError("invalid-config", "BANTAM_MASTER_KEYS must be id:key pairs", 500);
      entries.push([part.slice(0, at).trim(), part.slice(at + 1).trim()]);
    }
  } else if (single) entries.push(["k1", single]);
  if (entries.length === 0) return undefined;
  const keys = new Map<string, Buffer>();
  for (const [id, value] of entries) {
    const key = Buffer.from(value, "base64");
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || key.length !== 32 || keys.has(id))
      throw new BantamError(
        "invalid-config",
        "A master key must have a unique short id and be 32 bytes, base64",
        500,
      );
    keys.set(id, key);
  }
  return { active: entries[0]![0], keys };
}

const aad = (gameId: string, name: string, keyId: string): Buffer =>
  Buffer.from(`${gameId}\u0000${name}\u0000${keyId}`);

export class GameSecretVault {
  constructor(
    private readonly db: AdminDatabase,
    private readonly master: MasterKeys | undefined,
  ) {}

  get enabled(): boolean {
    return this.master !== undefined;
  }

  private need(): MasterKeys {
    if (!this.master)
      throw new BantamError(
        "secrets-vault-disabled",
        "Encrypted game secrets need BANTAM_MASTER_KEY (or BANTAM_MASTER_KEYS) in the server environment",
        503,
      );
    return this.master;
  }

  private seal(gameId: string, name: string, value: string, keyId: string, key: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad(gameId, name, keyId));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { nonce, ciphertext };
  }

  private open(
    gameId: string,
    name: string,
    row: { key_id: string; nonce: Buffer; ciphertext: Buffer },
  ): string {
    const key = this.need().keys.get(row.key_id);
    if (!key) throw new BantamError("secret-decrypt", `Master key ${row.key_id} is not configured`, 500);
    try {
      const body = row.ciphertext.subarray(0, row.ciphertext.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
      decipher.setAAD(aad(gameId, name, row.key_id));
      decipher.setAuthTag(row.ciphertext.subarray(row.ciphertext.length - 16));
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      throw new BantamError("secret-decrypt", `Cannot open a stored secret for ${gameId}`, 500);
    }
  }

  has(gameId: string, name: string): boolean {
    return this.master !== undefined && this.db.getGameSecret(gameId, name) !== undefined;
  }

  get(gameId: string, name: string): string | undefined {
    if (!this.master) return undefined;
    const row = this.db.getGameSecret(gameId, name);
    return row ? this.open(gameId, name, row) : undefined;
  }

  set(gameId: string, name: SecretName, value: string, now = Date.now()): void {
    const master = this.need();
    if (value.length < MIN_SECRET_LENGTH)
      throw new BantamError(
        "invalid-secret",
        `${name} must be at least ${MIN_SECRET_LENGTH} characters`,
        400,
      );
    const key = master.keys.get(master.active)!;
    const sealed = this.seal(gameId, name, value, master.active, key);
    this.db.putGameSecret({ game_id: gameId, name, key_id: master.active, ...sealed, now });
  }

  /** Stores a fresh random value for each of the given names that is not stored yet. Returns the names it created. */
  generateMissing(gameId: string, names: readonly SecretName[]): SecretName[] {
    const made: SecretName[] = [];
    for (const name of names) {
      if (this.has(gameId, name)) continue;
      this.set(gameId, name, opaqueToken(32));
      made.push(name);
    }
    return made;
  }

  /** Copies secrets that exist only in the environment into the database. Never overwrites a stored value. */
  adoptEnv(
    game: { id: string; secretPrefix: string; authProvider: string },
    env: NodeJS.ProcessEnv = process.env,
  ): SecretName[] {
    if (!this.master) return [];
    const wanted: SecretName[] = [...GENERATED_SECRET_NAMES];
    if (game.authProvider === "pgs-v2") wanted.push("PGS_CLIENT_ID", "PGS_CLIENT_SECRET");
    const adopted: SecretName[] = [];
    for (const name of wanted) {
      const value = env[`${game.secretPrefix}_${name}`];
      if (!value || value.length < MIN_SECRET_LENGTH || this.has(game.id, name)) continue;
      this.set(game.id, name, value);
      adopted.push(name);
    }
    return adopted;
  }

  names(gameId: string): { name: string; keyId: string }[] {
    return this.db.listGameSecrets(gameId).map((row) => ({ name: row.name, keyId: row.key_id }));
  }

  removeGame(gameId: string): void {
    this.db.removeGameSecrets(gameId);
  }

  /** Reseals every stored secret under the active master key. Returns how many rows changed. */
  rewrap(now = Date.now()): number {
    const master = this.need();
    let changed = 0;
    for (const row of this.db.listAllGameSecrets()) {
      if (row.key_id === master.active) continue;
      const plain = this.open(row.game_id, row.name, row);
      const sealed = this.seal(row.game_id, row.name, plain, master.active, master.keys.get(master.active)!);
      this.db.putGameSecret({ game_id: row.game_id, name: row.name, key_id: master.active, ...sealed, now });
      changed += 1;
    }
    return changed;
  }
}
