import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { applyMigrations } from "./migrations.js";

export type AdminRow = {
  id: string;
  username: string;
  password_hash: string;
  password_salt: string;
  created_at: number;
  last_login_at: number | null;
};

export type AdminSessionRow = {
  token_hash: string;
  admin_id: string;
  family_id: string;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  created_at: number;
};

export type AdminAuditRow = {
  id: number;
  admin_id: string | null;
  admin_username: string;
  action: string;
  game_id: string | null;
  target: string | null;
  details: string;
  created_at: number;
};

export type ServiceTokenRow = {
  id: string;
  name: string;
  token_hash: string;
  scopes: string;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

export type AdapterFileRow = {
  file: string;
  source: string;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
};

export type GameSecretRow = {
  game_id: string;
  name: string;
  key_id: string;
  nonce: Buffer;
  ciphertext: Buffer;
  created_at: number;
  updated_at: number;
};

export type AdminAuditEntry = {
  adminId: string | null;
  adminUsername: string;
  action: string;
  gameId: string | null;
  target: string | null;
  details: string;
  now: number;
};

export class AdminDatabase {
  readonly db: Database.Database;

  constructor(
    readonly path: string,
    migrationsDirectory: string,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { timeout: 5_000 });
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("wal_autocheckpoint = 1000");
    try {
      applyMigrations(this.db, migrationsDirectory);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  ready(): boolean {
    return (this.db.prepare("SELECT 1 value").pluck().get() as number) === 1;
  }

  countAdmins(): number {
    return (this.db.prepare("SELECT count(*) value FROM admins").pluck().get() as number) ?? 0;
  }

  findAdminByUsername(username: string): AdminRow | undefined {
    return this.db
      .prepare(
        "SELECT id, username, password_hash, password_salt, created_at, last_login_at FROM admins WHERE username=?",
      )
      .get(username) as AdminRow | undefined;
  }

  findAdminById(id: string): AdminRow | undefined {
    return this.db
      .prepare(
        "SELECT id, username, password_hash, password_salt, created_at, last_login_at FROM admins WHERE id=?",
      )
      .get(id) as AdminRow | undefined;
  }

  insertAdmin(id: string, username: string, passwordHash: string, passwordSalt: string, now: number): void {
    this.db
      .prepare(
        "INSERT INTO admins(id, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, username, passwordHash, passwordSalt, now);
  }

  updateAdminLastLogin(id: string, now: number): void {
    this.db.prepare("UPDATE admins SET last_login_at=? WHERE id=?").run(now, id);
  }

  insertSession(tokenHash: string, adminId: string, familyId: string, expiresAt: number, now: number): void {
    this.db
      .prepare(
        "INSERT INTO admin_sessions(token_hash, admin_id, family_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(tokenHash, adminId, familyId, expiresAt, now);
  }

  findSession(tokenHash: string): AdminSessionRow | undefined {
    return this.db
      .prepare(
        "SELECT token_hash, admin_id, family_id, expires_at, used_at, revoked_at, created_at FROM admin_sessions WHERE token_hash=?",
      )
      .get(tokenHash) as AdminSessionRow | undefined;
  }

  revokeSession(tokenHash: string, now: number): void {
    this.db
      .prepare("UPDATE admin_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL")
      .run(now, tokenHash);
  }

  revokeSessionFamily(familyId: string, now: number): void {
    this.db
      .prepare("UPDATE admin_sessions SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL")
      .run(now, familyId);
  }

  getGameSecret(gameId: string, name: string): GameSecretRow | undefined {
    return this.db.prepare("SELECT * FROM game_secrets WHERE game_id=? AND name=?").get(gameId, name) as
      | GameSecretRow
      | undefined;
  }

  listGameSecrets(gameId: string): GameSecretRow[] {
    return this.db
      .prepare("SELECT * FROM game_secrets WHERE game_id=? ORDER BY name")
      .all(gameId) as GameSecretRow[];
  }

  listAllGameSecrets(): GameSecretRow[] {
    return this.db.prepare("SELECT * FROM game_secrets ORDER BY game_id, name").all() as GameSecretRow[];
  }

  putGameSecret(row: {
    game_id: string;
    name: string;
    key_id: string;
    nonce: Buffer;
    ciphertext: Buffer;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO game_secrets(game_id, name, key_id, nonce, ciphertext, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(game_id, name) DO UPDATE SET key_id=excluded.key_id, nonce=excluded.nonce,
           ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`,
      )
      .run(row.game_id, row.name, row.key_id, row.nonce, row.ciphertext, row.now, row.now);
  }

  removeGameSecrets(gameId: string): void {
    this.db.prepare("DELETE FROM game_secrets WHERE game_id=?").run(gameId);
  }

  insertServiceToken(row: Omit<ServiceTokenRow, "last_used_at" | "revoked_at">): void {
    this.db
      .prepare(
        "INSERT INTO service_tokens(id, name, token_hash, scopes, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.name, row.token_hash, row.scopes, row.created_by, row.created_at, row.expires_at);
  }

  // ─── Allowed origins (SORT-366) ───────────────────────────────────────────

  listAllowedOrigins(): string[] {
    const rows = this.db.prepare("SELECT origin FROM allowed_origins ORDER BY origin").all() as {
      origin: string;
    }[];
    return rows.map((row) => row.origin);
  }

  /** Replaces the whole list. Returns the list as stored. */
  replaceAllowedOrigins(origins: readonly string[], now = Date.now()): string[] {
    const unique = [...new Set(origins.map((value) => value.trim()).filter((value) => value.length > 0))];
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM allowed_origins").run();
      const insert = this.db.prepare("INSERT INTO allowed_origins(origin, created_at) VALUES (?, ?)");
      for (const origin of unique) insert.run(origin, now);
    });
    tx();
    return this.listAllowedOrigins();
  }

  /** Seeds the table from the environment the first time it is empty. */
  seedAllowedOrigins(origins: readonly string[], now = Date.now()): string[] {
    if (this.listAllowedOrigins().length > 0) return this.listAllowedOrigins();
    if (origins.length === 0) return [];
    return this.replaceAllowedOrigins(origins, now);
  }

  // ─── Stored adapters (SORT-366) ───────────────────────────────────────────

  /** Every adapter uploaded through the service API, newest edit first. */
  listAdapterFiles(): AdapterFileRow[] {
    return this.db.prepare("SELECT * FROM adapter_files ORDER BY file").all() as AdapterFileRow[];
  }

  getAdapterFile(file: string): AdapterFileRow | undefined {
    return this.db.prepare("SELECT * FROM adapter_files WHERE file=?").get(file) as
      | AdapterFileRow
      | undefined;
  }

  /** Inserts or replaces one adapter's source. Returns the stored row. */
  putAdapterFile(file: string, source: string, updatedBy: string | null, now = Date.now()): AdapterFileRow {
    this.db
      .prepare(
        `INSERT INTO adapter_files(file, source, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(file) DO UPDATE SET source=excluded.source, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
      )
      .run(file, source, updatedBy, now, now);
    return this.getAdapterFile(file)!;
  }

  /** Removes one stored adapter. Returns whether a row was deleted. */
  deleteAdapterFile(file: string): boolean {
    return this.db.prepare("DELETE FROM adapter_files WHERE file=?").run(file).changes > 0;
  }

  findServiceTokenByHash(tokenHash: string): ServiceTokenRow | undefined {
    return this.db.prepare("SELECT * FROM service_tokens WHERE token_hash=?").get(tokenHash) as
      | ServiceTokenRow
      | undefined;
  }

  listServiceTokens(): ServiceTokenRow[] {
    return this.db
      .prepare("SELECT * FROM service_tokens ORDER BY created_at DESC, id DESC")
      .all() as ServiceTokenRow[];
  }

  touchServiceToken(id: string, now: number): void {
    this.db.prepare("UPDATE service_tokens SET last_used_at=? WHERE id=?").run(now, id);
  }

  /** Returns false when the token does not exist or was already revoked. */
  revokeServiceToken(id: string, now: number): boolean {
    return (
      this.db.prepare("UPDATE service_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(now, id)
        .changes > 0
    );
  }

  // Append-only. Nothing in the server updates or deletes an audit row.
  insertAudit(entry: AdminAuditEntry): void {
    this.db
      .prepare(
        `INSERT INTO admin_audit(admin_id, admin_username, action, game_id, target, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.adminId,
        entry.adminUsername,
        entry.action,
        entry.gameId,
        entry.target,
        entry.details,
        entry.now,
      );
  }

  listAudit(limit: number, filter: { action?: string; gameId?: string } = {}): AdminAuditRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.action) {
      where.push("action=?");
      params.push(filter.action);
    }
    if (filter.gameId) {
      where.push("game_id=?");
      params.push(filter.gameId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);
    return this.db
      .prepare(
        `SELECT id, admin_id, admin_username, action, game_id, target, details, created_at
         FROM admin_audit ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as AdminAuditRow[];
  }

  countAudit(filter: { action?: string; gameId?: string } = {}): number {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.action) {
      where.push("action=?");
      params.push(filter.action);
    }
    if (filter.gameId) {
      where.push("game_id=?");
      params.push(filter.gameId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return (
      (this.db
        .prepare(`SELECT count(*) value FROM admin_audit ${clause}`)
        .pluck()
        .get(...params) as number) ?? 0
    );
  }
}
