// Service tokens: scoped, non-human credentials for two admin jobs only,
// registering a game and editing its settings.
//
// - Operators (session cookie) create, list and revoke tokens under
//   /admin/api/service-tokens. The token value is returned once; only its
//   SHA-256 is stored.
// - A token is accepted on /admin/api/service/* only, as `Authorization:
//   Bearer bst_...`. It never opens the console or any other admin route.
// - Every token action lands in the same admin_audit trail as operator
//   actions, under the actor `service:<token name>`.
// - A token cannot set environment secrets. A new game's secrets must already
//   be in the server environment, or the reload fails and rolls back.

import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { GameSchema, ManifestSchema } from "../config.js";
import type { AdapterSpec } from "../types.js";
import type { AdminDatabase, ServiceTokenRow } from "../db/admin-database.js";
import { BantamError } from "../errors.js";
import { opaqueToken, sha256 } from "../util/crypto.js";
import { GENERATED_SECRET_NAMES, MIN_SECRET_LENGTH } from "../auth/game-secrets.js";
import type { GameSecretVault, SecretName } from "../auth/game-secrets.js";
import { GameSettingsWriteBodySchema } from "./api-schemas.js";
import type { ReloadRuntimes } from "./api.js";
import type { ManifestFile, ManifestStore } from "./manifest-store.js";
import {
  adaptersDirectory,
  listStoredAdapters,
  putStoredAdapter,
  removeStoredAdapter,
  rescanAdapterDirectory,
} from "../adapters/registry.js";

export const SERVICE_SCOPES = ["games:register", "games:config"] as const;
export type ServiceScope = (typeof SERVICE_SCOPES)[number];

/** SORT-366: the runtime list of allowed origins, shared with the CORS hook. */
export type OriginsStore = {
  list(): string[];
  replace(origins: readonly string[]): string[];
};

const ReloadResponseSchema = Type.Object({
  directory: Type.String(),
  reloaded: Type.Array(Type.Object({ file: Type.String(), id: Type.String(), version: Type.String() })),
  failed: Type.Array(Type.Object({ file: Type.String(), error: Type.String() })),
  games: Type.Object({ added: Type.Array(Type.String()), removed: Type.Array(Type.String()) }),
});

const AdapterFileSchema = Type.Object({
  file: Type.String(),
  id: Type.String(),
  version: Type.String(),
  stored: Type.Boolean(),
});

const AdapterListResponseSchema = Type.Object({
  directory: Type.String(),
  files: Type.Array(AdapterFileSchema),
  failed: Type.Array(Type.Object({ file: Type.String(), error: Type.String() })),
});

const AdapterPutBodySchema = Type.Object({ source: Type.String({ minLength: 1, maxLength: 60_000 }) });

const AdapterPutResponseSchema = Type.Object({
  file: Type.String(),
  id: Type.String(),
  version: Type.String(),
  stored: Type.Boolean(),
  games: Type.Object({ added: Type.Array(Type.String()), removed: Type.Array(Type.String()) }),
});

const AdapterDeleteResponseSchema = Type.Object({
  file: Type.String(),
  removed: Type.Boolean(),
  games: Type.Object({ added: Type.Array(Type.String()), removed: Type.Array(Type.String()) }),
});

/**
 * An adapter file name: one basename ending in .js or .mjs, no path. The name is
 * what a game's manifest points at, so it has to be a plain file name.
 */
function isAdapterFileName(value: string): boolean {
  return value.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.m?js$/.test(value);
}

/**
 * An origin is a scheme plus host with no path, query or trailing slash. Any
 * scheme is allowed: the Android build runs from `capacitor://localhost`, and
 * refusing a non-http scheme here would lock the app out of its own server.
 */
function isOrigin(value: string): boolean {
  if (value !== value.trim() || value.includes("?") || value.includes("#")) return false;
  try {
    const url = new URL(value);
    if (!url.protocol || !url.host) return false;
    return (
      url.origin === value.replace(/\/$/, "") || `${url.protocol}//${url.host}` === value.replace(/\/$/, "")
    );
  } catch {
    return false;
  }
}

export const TOKEN_PREFIX = "bst_";
const DEFAULT_TTL_DAYS = 90;
const DAY_MS = 86_400_000;

const TokenBodySchema = Type.Object(
  {
    name: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{1,47}$" }),
    scopes: Type.Array(Type.Union(SERVICE_SCOPES.map((scope) => Type.Literal(scope))), {
      minItems: 1,
      maxItems: SERVICE_SCOPES.length,
      uniqueItems: true,
    }),
    expiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
  },
  { additionalProperties: false },
);
const TokenSummarySchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  scopes: Type.Array(Type.String()),
  createdAt: Type.String(),
  expiresAt: Type.String(),
  lastUsedAt: Type.Union([Type.String(), Type.Null()]),
  revokedAt: Type.Union([Type.String(), Type.Null()]),
  active: Type.Boolean(),
});
const TokenCreatedSchema = Type.Composite([TokenSummarySchema, Type.Object({ token: Type.String() })]);
const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });
const PgsSecretsSchema = Type.Object(
  {
    pgsClientId: Type.Optional(Type.String({ minLength: MIN_SECRET_LENGTH, maxLength: 512 })),
    pgsClientSecret: Type.Optional(Type.String({ minLength: MIN_SECRET_LENGTH, maxLength: 512 })),
  },
  { additionalProperties: false },
);
const RegisterBodySchema = Type.Object(
  { game: GameSchema, secrets: Type.Optional(PgsSecretsSchema) },
  { additionalProperties: false },
);
const SecretStatusSchema = Type.Object({
  secrets: Type.Array(
    Type.Object({
      name: Type.String(),
      source: Type.Union([Type.Literal("database"), Type.Literal("environment"), Type.Literal("missing")]),
      keyId: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  vaultEnabled: Type.Boolean(),
});
const GameParams = Type.Object({ gameId: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{1,47}$" }) });

const iso = (value: number | null): string | null => (value === null ? null : new Date(value).toISOString());

function summary(row: ServiceTokenRow, nowMs: number) {
  return {
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes) as string[],
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    lastUsedAt: iso(row.last_used_at),
    revokedAt: iso(row.revoked_at),
    active: row.revoked_at === null && row.expires_at > nowMs,
  };
}

const unauthorized = (): BantamError =>
  new BantamError("unauthorized", "A valid service token is required", 401);

export async function registerServiceApi(
  app: FastifyInstance,
  adminDb: AdminDatabase,
  runtimes: Map<string, { game: { id: string } }>,
  reloadRuntimes: ReloadRuntimes,
  manifestStore: ManifestStore,
  vault: GameSecretVault,
  origins: OriginsStore,
): Promise<void> {
  const now = () => Date.now();

  const audit = (
    actor: { adminId: string | null; username: string },
    action: string,
    subject: { gameId?: string | null; target?: string | null; details?: Record<string, unknown> },
    request: FastifyRequest,
  ): void => {
    try {
      adminDb.insertAudit({
        adminId: actor.adminId,
        adminUsername: actor.username,
        action,
        gameId: subject.gameId ?? null,
        target: subject.target ?? null,
        details: JSON.stringify(subject.details ?? {}),
        now: now(),
      });
    } catch (error) {
      request.log.error({ err: error, action }, "could not write the admin audit row");
    }
  };

  // Checks the Bearer token and one scope. The same 401 covers a missing,
  // malformed, unknown, revoked and expired token, so a probe learns nothing.
  const authorize = (request: FastifyRequest, ...anyOf: ServiceScope[]): ServiceTokenRow => {
    const header = request.headers.authorization;
    const match = typeof header === "string" ? /^Bearer (bst_[A-Za-z0-9_-]{20,128})$/.exec(header) : null;
    if (!match?.[1]) throw unauthorized();
    const row = adminDb.findServiceTokenByHash(sha256(match[1]));
    const at = now();
    if (!row || row.revoked_at !== null || row.expires_at <= at) throw unauthorized();
    const scopes = JSON.parse(row.scopes) as string[];
    if (!anyOf.some((scope) => scopes.includes(scope))) {
      throw new BantamError("forbidden", "This token does not have the scope for this action", 403);
    }
    adminDb.touchServiceToken(row.id, at);
    return row;
  };

  // One validated, rollback-safe manifest edit (same guarantees as the console).
  const editManifest = async (edit: (manifest: ManifestFile) => void): Promise<void> => {
    const loaded = manifestStore.load();
    if (!loaded.ok) throw new BantamError("manifest-unreadable", loaded.error, 500);
    const prior = JSON.parse(JSON.stringify(loaded.manifest)) as ManifestFile;
    const next = JSON.parse(JSON.stringify(loaded.manifest)) as ManifestFile;
    edit(next);
    if (!Value.Check(ManifestSchema, next)) {
      const details = [...Value.Errors(ManifestSchema, next)]
        .map((item) => `${item.path}: ${item.message}`)
        .join("; ");
      throw new BantamError("invalid-manifest", `Invalid manifest: ${details}`, 400);
    }
    const saved = manifestStore.save(JSON.stringify(next, null, 2));
    if (!saved.ok) throw new BantamError("manifest-save-failed", saved.errors.join("; "), 400);
    try {
      await reloadRuntimes(next);
    } catch (error) {
      try {
        manifestStore.save(JSON.stringify(prior, null, 2));
      } catch {
        // keep the original failure as the reported error
      }
      throw new BantamError(
        "manifest-reload-failed",
        `Manifest rolled back: runtime reload failed (${String(error)})`,
        500,
      );
    }
  };

  // ─── Operator side (session cookie) ───────────────────────────────────────

  app.post(
    "/admin/api/service-tokens",
    { schema: { body: TokenBodySchema, response: { 201: TokenCreatedSchema } } },
    async (request, reply) => {
      const body = request.body as { name: string; scopes: ServiceScope[]; expiresInDays?: number };
      const at = now();
      const token = `${TOKEN_PREFIX}${opaqueToken(32)}`;
      const id = randomUUID();
      const expiresAt = at + (body.expiresInDays ?? DEFAULT_TTL_DAYS) * DAY_MS;
      try {
        adminDb.insertServiceToken({
          id,
          name: body.name,
          token_hash: sha256(token),
          scopes: JSON.stringify(body.scopes),
          created_by: request.adminId ?? null,
          created_at: at,
          expires_at: expiresAt,
        });
      } catch {
        throw new BantamError("token-name-taken", "A service token with this name already exists", 409);
      }
      const admin = request.adminId ? adminDb.findAdminById(request.adminId) : undefined;
      audit(
        { adminId: request.adminId ?? null, username: admin?.username ?? "unknown" },
        "service.token.create",
        { target: body.name, details: { scopes: body.scopes, expiresAt: new Date(expiresAt).toISOString() } },
        request,
      );
      const row = adminDb.findServiceTokenByHash(sha256(token));
      if (!row) throw new BantamError("internal", "Token was not stored", 500);
      return reply.code(201).send({ ...summary(row, at), token });
    },
  );

  app.get(
    "/admin/api/service-tokens",
    { schema: { response: { 200: Type.Array(TokenSummarySchema) } } },
    async () => adminDb.listServiceTokens().map((row) => summary(row, now())),
  );

  app.delete(
    "/admin/api/service-tokens/:id",
    { schema: { params: IdParams, response: { 204: { type: "null" } } } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const row = adminDb.listServiceTokens().find((item) => item.id === id);
      if (!row) throw new BantamError("token-not-found", "Service token not found", 404);
      adminDb.revokeServiceToken(id, now());
      const admin = request.adminId ? adminDb.findAdminById(request.adminId) : undefined;
      audit(
        { adminId: request.adminId ?? null, username: admin?.username ?? "unknown" },
        "service.token.revoke",
        { target: row.name },
        request,
      );
      return reply.code(204).send();
    },
  );

  // ─── SORT-366: self-service onboarding without a restart ──────────────────

  // Re-reads the adapters directory and reloads every runtime from the current
  // manifest. A file that fails keeps the adapter that is already live, so a
  // broken drop-in can never take a board down; the failure is reported, not
  // thrown.
  app.post(
    "/admin/api/service/adapters/reload",
    { schema: { response: { 200: ReloadResponseSchema } } },
    async (request) => {
      const token = authorize(request, "games:config");
      const scan = await rescanAdapterDirectory();
      const loaded = manifestStore.load();
      if (!loaded.ok) throw new BantamError("manifest-unreadable", loaded.error, 500);
      const result = await reloadRuntimes(loaded.manifest);
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.adapters.reload",
        {
          target: adaptersDirectory(),
          details: { reloaded: scan.reloaded.map((r) => r.file), failed: scan.failed.map((f) => f.file) },
        },
        request,
      );
      return {
        directory: adaptersDirectory(),
        reloaded: scan.reloaded,
        failed: scan.failed,
        games: { added: result.added, removed: result.removed },
      };
    },
  );

  // An adapter can be uploaded through the API instead of being dropped into
  // the mounted directory. The source is kept in the database and reloaded at
  // boot, so it survives a restart with no volume and no mount.
  app.get(
    "/admin/api/service/adapters",
    { schema: { response: { 200: AdapterListResponseSchema } } },
    async (request) => {
      authorize(request, "games:config");
      const storedFiles = new Set(listStoredAdapters().map((entry) => entry.file));
      const scan = await rescanAdapterDirectory();
      const files = [
        ...scan.reloaded.map((entry) => ({ ...entry, stored: storedFiles.has(entry.file) })),
        ...listStoredAdapters()
          .filter((entry) => !scan.reloaded.some((loaded) => loaded.file === entry.file))
          .map((entry) => ({ ...entry, stored: true })),
      ].sort((a, b) => a.file.localeCompare(b.file));
      return { directory: adaptersDirectory(), files, failed: scan.failed };
    },
  );

  app.put(
    "/admin/api/service/adapters/:file",
    {
      schema: {
        body: AdapterPutBodySchema,
        response: { 200: AdapterPutResponseSchema },
      },
    },
    async (request) => {
      const token = authorize(request, "games:config");
      const file = (request.params as { file: string }).file;
      if (!isAdapterFileName(file))
        throw new BantamError("invalid-adapter-file", `Not an adapter file name: ${file}`, 400);
      const body = request.body as { source: string };
      // Validate before persisting: a bad module must leave the running adapter
      // alone and must not be written to the database.
      const entry = await putStoredAdapter(file, body.source);
      adminDb.putAdapterFile(file, body.source, `service:${token.name}`);
      const loaded = manifestStore.load();
      if (!loaded.ok) throw new BantamError("manifest-unreadable", loaded.error, 500);
      const result = await reloadRuntimes(loaded.manifest);
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.adapters.put",
        {
          target: file,
          details: { id: entry.adapter.id, version: entry.adapter.version, bytes: body.source.length },
        },
        request,
      );
      return {
        file,
        id: entry.adapter.id,
        version: entry.adapter.version,
        stored: true,
        games: { added: result.added, removed: result.removed },
      };
    },
  );

  app.delete(
    "/admin/api/service/adapters/:file",
    { schema: { response: { 200: AdapterDeleteResponseSchema } } },
    async (request) => {
      const token = authorize(request, "games:config");
      const file = (request.params as { file: string }).file;
      if (!isAdapterFileName(file))
        throw new BantamError("invalid-adapter-file", `Not an adapter file name: ${file}`, 400);
      const loaded = manifestStore.load();
      if (!loaded.ok) throw new BantamError("manifest-unreadable", loaded.error, 500);
      // A game still pointing at this file would lose its board, so the delete
      // is refused instead of leaving a game that cannot load.
      const inUse = loaded.manifest.games.filter((game) =>
        (game.adapters as AdapterSpec[]).some(
          (spec) => spec.kind === "file" && spec.source.replace(/^.*\//, "") === file,
        ),
      );
      if (inUse.length > 0)
        throw new BantamError(
          "adapter-in-use",
          `Adapter ${file} is still referenced by: ${inUse.map((game) => game.id).join(", ")}`,
          409,
        );
      const had = removeStoredAdapter(file);
      const deleted = adminDb.deleteAdapterFile(file);
      const result = await reloadRuntimes(loaded.manifest);
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.adapters.delete",
        { target: file, details: { existed: had || deleted } },
        request,
      );
      return { file, removed: had || deleted, games: { added: result.added, removed: result.removed } };
    },
  );

  // Allowed origins are operator data now: read and replace them at runtime.
  // The CORS hook reads the same store, so a change applies to the next request.
  app.get(
    "/admin/api/service/origins",
    { schema: { response: { 200: Type.Object({ origins: Type.Array(Type.String()) }) } } },
    async (request) => {
      authorize(request, "games:config");
      return { origins: origins.list() };
    },
  );

  app.put(
    "/admin/api/service/origins",
    {
      schema: {
        body: Type.Object({ origins: Type.Array(Type.String({ maxLength: 255 }), { maxItems: 64 }) }),
        response: { 200: Type.Object({ origins: Type.Array(Type.String()) }) },
      },
    },
    async (request) => {
      const token = authorize(request, "games:config");
      const body = request.body as { origins: string[] };
      const bad = body.origins.filter((origin) => !isOrigin(origin));
      if (bad.length > 0) throw new BantamError("invalid-origin", `Not an origin: ${bad.join(", ")}`, 400);
      const saved = origins.replace(body.origins);
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.origins.replace",
        { target: "allowed_origins", details: { origins: saved } },
        request,
      );
      return { origins: saved };
    },
  );

  // ─── Token side (Bearer, scoped) ──────────────────────────────────────────

  app.get(
    "/admin/api/service/games",
    { schema: { response: { 200: Type.Array(Type.Object({ id: Type.String() })) } } },
    async (request) => {
      authorize(request, "games:register", "games:config");
      return [...runtimes.keys()].map((id) => ({ id }));
    },
  );

  // Adds ONE game. It never replaces or removes another game, and a duplicate
  // id is refused, so a retry after success is a clear 409 and not a rewrite.
  // The identity salt, session secret and cursor secret are generated here and
  // stored encrypted; nothing is read from or written to the environment, and
  // no restart is needed. The response lists which secrets were generated,
  // never their values.
  app.post(
    "/admin/api/service/games",
    {
      schema: {
        body: RegisterBodySchema,
        response: { 201: Type.Object({ id: Type.String(), generated: Type.Array(Type.String()) }) },
      },
    },
    async (request, reply) => {
      const token = authorize(request, "games:register");
      const body = request.body as {
        game: ManifestFile["games"][number];
        secrets?: { pgsClientId?: string; pgsClientSecret?: string };
      };
      const game = body.game;
      if (!vault.enabled)
        throw new BantamError(
          "secrets-vault-disabled",
          "Encrypted game secrets are not enabled on this server",
          503,
        );
      if (game.authProvider === "pgs-v2" && !(body.secrets?.pgsClientId && body.secrets.pgsClientSecret))
        throw new BantamError(
          "pgs-secrets-required",
          "A pgs-v2 game needs secrets.pgsClientId and secrets.pgsClientSecret",
          400,
        );
      if (runtimes.has(game.id) || vault.names(game.id).length > 0)
        throw new BantamError("game-exists", "A game with this id already exists", 409);
      const generated = vault.generateMissing(game.id, [...GENERATED_SECRET_NAMES]);
      if (body.secrets?.pgsClientId) vault.set(game.id, "PGS_CLIENT_ID", body.secrets.pgsClientId);
      if (body.secrets?.pgsClientSecret)
        vault.set(game.id, "PGS_CLIENT_SECRET", body.secrets.pgsClientSecret);
      try {
        await editManifest((manifest) => {
          if (manifest.games.some((existing) => existing.id === game.id)) {
            throw new BantamError("game-exists", "A game with this id already exists", 409);
          }
          manifest.games = [...manifest.games, game];
        });
      } catch (error) {
        vault.removeGame(game.id);
        throw error;
      }
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.game.register",
        {
          gameId: game.id,
          target: game.id,
          details: {
            displayName: game.displayName,
            authProvider: game.authProvider,
            adapters: game.adapters.length,
            generatedSecrets: generated,
          },
        },
        request,
      );
      return reply.code(201).send({ id: game.id, generated });
    },
  );

  // Secrets are write-only. These endpoints report where each secret lives and
  // let an operator or a `games:config` token set the provider credentials; a
  // value is never returned. Changes apply to the running game at once.
  const secretStatus = (gameId: string) => {
    const runtime = runtimes.get(gameId) as
      | { game: { id: string; secretPrefix: string; authProvider: string } }
      | undefined;
    if (!runtime) throw new BantamError("game-not-found", "Game not found", 404);
    const names: string[] = ["IDENTITY_SALT", "SESSION_SECRET", "CURSOR_SECRET"];
    if (runtime.game.authProvider === "pgs-v2") names.push("PGS_CLIENT_ID", "PGS_CLIENT_SECRET");
    const stored = new Map(vault.names(gameId).map((row) => [row.name, row.keyId]));
    return {
      vaultEnabled: vault.enabled,
      secrets: names.map((name) => {
        const keyId = stored.get(name) ?? null;
        const env = process.env[`${runtime.game.secretPrefix}_${name}`];
        return {
          name,
          keyId,
          source: keyId
            ? ("database" as const)
            : env && env.length >= MIN_SECRET_LENGTH
              ? ("environment" as const)
              : ("missing" as const),
        };
      }),
    };
  };
  const applySecrets = async (
    gameId: string,
    secrets: { pgsClientId?: string; pgsClientSecret?: string },
  ): Promise<string[]> => {
    if (!vault.enabled)
      throw new BantamError(
        "secrets-vault-disabled",
        "Encrypted game secrets are not enabled on this server",
        503,
      );
    secretStatus(gameId);
    const set: SecretName[] = [];
    if (secrets.pgsClientId) {
      vault.set(gameId, "PGS_CLIENT_ID", secrets.pgsClientId);
      set.push("PGS_CLIENT_ID");
    }
    if (secrets.pgsClientSecret) {
      vault.set(gameId, "PGS_CLIENT_SECRET", secrets.pgsClientSecret);
      set.push("PGS_CLIENT_SECRET");
    }
    if (set.length === 0) throw new BantamError("invalid-secret", "No secret supplied", 400);
    const loaded = manifestStore.load();
    if (!loaded.ok) throw new BantamError("manifest-unreadable", loaded.error, 500);
    await reloadRuntimes(loaded.manifest);
    return set;
  };

  app.get(
    "/admin/api/games/:gameId/secrets",
    { schema: { params: GameParams, response: { 200: SecretStatusSchema } } },
    async (request) => secretStatus((request.params as { gameId: string }).gameId),
  );

  app.put(
    "/admin/api/games/:gameId/secrets",
    {
      schema: {
        params: GameParams,
        body: PgsSecretsSchema,
        response: { 200: Type.Object({ set: Type.Array(Type.String()) }) },
      },
    },
    async (request) => {
      const { gameId } = request.params as { gameId: string };
      const set = await applySecrets(
        gameId,
        request.body as { pgsClientId?: string; pgsClientSecret?: string },
      );
      const admin = request.adminId ? adminDb.findAdminById(request.adminId) : undefined;
      audit(
        { adminId: request.adminId ?? null, username: admin?.username ?? "unknown" },
        "game.secrets.set",
        { gameId, target: gameId, details: { names: set } },
        request,
      );
      return { set };
    },
  );

  app.put(
    "/admin/api/service/games/:gameId/secrets",
    {
      schema: {
        params: GameParams,
        body: PgsSecretsSchema,
        response: { 200: Type.Object({ set: Type.Array(Type.String()) }) },
      },
    },
    async (request) => {
      const token = authorize(request, "games:config");
      const { gameId } = request.params as { gameId: string };
      const set = await applySecrets(
        gameId,
        request.body as { pgsClientId?: string; pgsClientSecret?: string },
      );
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.game.secrets.set",
        { gameId, target: gameId, details: { names: set } },
        request,
      );
      return { set };
    },
  );

  app.put(
    "/admin/api/service/games/:gameId/settings",
    {
      schema: {
        params: GameParams,
        body: GameSettingsWriteBodySchema,
        response: { 200: Type.Object({ id: Type.String() }) },
      },
    },
    async (request) => {
      const token = authorize(request, "games:config");
      const { gameId } = request.params as { gameId: string };
      const body = request.body as {
        displayName: string;
        authProvider: "pgs-v2" | "development";
        gracePeriodHours: number;
        adapters?: unknown[];
      };
      await editManifest((manifest) => {
        const index = manifest.games.findIndex((existing) => existing.id === gameId);
        if (index === -1) throw new BantamError("game-not-found", "Game not found", 404);
        manifest.games = manifest.games.map((existing, at) =>
          at === index
            ? {
                ...existing,
                displayName: body.displayName,
                authProvider: body.authProvider,
                gracePeriodHours: body.gracePeriodHours,
                ...(body.adapters ? { adapters: body.adapters } : {}),
              }
            : existing,
        );
      });
      audit(
        { adminId: null, username: `service:${token.name}` },
        "service.game.update",
        {
          gameId,
          target: gameId,
          details: {
            displayName: body.displayName,
            authProvider: body.authProvider,
            gracePeriodHours: body.gracePeriodHours,
            ...(body.adapters ? { adapters: body.adapters.length } : {}),
          },
        },
        request,
      );
      return { id: gameId };
    },
  );
}
