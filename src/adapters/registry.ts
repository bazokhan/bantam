import { basename } from "node:path";
import { BantamError } from "../errors.js";
import { GenericAdapter } from "./built-in/generic.js";
import {
  loadFromDirectory,
  loadFromSource,
  rescanDirectory,
  type LoadedAdapter,
  type RescanResult,
} from "./loader.js";
import type { AdapterSpec, GameAdapterV1 } from "../types.js";

// One cache slot per directory the loader has scanned. Multiple games may
// point at the same directory; reusing the cache avoids re-importing modules.
const directoryCache = new Map<string, Map<string, LoadedAdapter>>();

// Per-game adapter map. Populated by buildApp via loadAdaptersForGame.
const gameAdapters = new Map<string, Map<string, GameAdapterV1>>();

// Absolute path of the module behind each loaded adapter, keyed by adapter id.
// The loader resolves it; the registry keeps it so the admin API can show an
// operator the exact file that is running. Synthesized adapters have no file.
const adapterFiles = new Map<string, string>();

// How each adapter came to be, keyed by adapter id. The manifest says which
// file a game points at; the adapter says what that file turned out to be.
// The admin API needs both to tell a file adapter from a synthesized one.
type AdapterOrigin = { kind: "file" | "generic"; source: string };
const adapterOrigins = new Map<string, AdapterOrigin>();

// Adapters uploaded through the service API, keyed by basename. They live in
// the database, not on a mounted volume, so they survive a restart on a host
// that mounts nothing. A stored adapter wins over a disk file of the same name.
const storedAdapters = new Map<string, LoadedAdapter>();

// One preload slot — the directory the runtime container mounts.
// `preloadAdapterDirectory` may be called once before `buildApp`.
let preloadedDir: string | undefined;

export async function preloadAdapterDirectory(
  dir = process.env.BANTAM_ADAPTERS_DIR ?? "/bantam/adapters",
): Promise<void> {
  if (preloadedDir === dir) return;
  if (!directoryCache.has(dir)) directoryCache.set(dir, await loadFromDirectory(dir));
  preloadedDir = dir;
}

// Returns the per-game adapter map. Called from main.ts / app.ts once
// the manifest has been validated and the directory preloaded.
export async function loadAdaptersForGame(
  gameId: string,
  specs: readonly AdapterSpec[],
): Promise<Map<string, GameAdapterV1>> {
  const map = new Map<string, GameAdapterV1>();
  for (const spec of specs) {
    if (spec.kind === "generic") {
      const adapter = new GenericAdapter(spec.boards);
      register(map, adapter, `synthesized[${gameId}]`);
      if (!adapterOrigins.has(adapter.id))
        adapterOrigins.set(adapter.id, { kind: "generic", source: `synthesized[${gameId}]` });
      continue;
    }
    const dir = preloadedDir;
    if (!dir) {
      throw new BantamError(
        "adapter-invalid",
        `Game ${gameId} references file adapter ${spec.source} but no adapter directory was preloaded`,
        500,
      );
    }
    const fileMap = directoryCache.get(dir);
    if (!fileMap) {
      throw new BantamError(
        "adapter-invalid",
        `Game ${gameId} references file adapter ${spec.source} but directory ${dir} was not preloaded`,
        500,
      );
    }
    const key = basename(spec.source);
    const loaded = fileMap.get(key);
    if (!loaded) {
      throw new BantamError(
        "adapter-not-found",
        `Game ${gameId} references file adapter ${spec.source} but no such file is loaded from ${dir}`,
        404,
      );
    }
    register(map, loaded.adapter, spec.source);
    if (!adapterFiles.has(loaded.adapter.id)) adapterFiles.set(loaded.adapter.id, loaded.file);
    if (!adapterOrigins.has(loaded.adapter.id))
      adapterOrigins.set(loaded.adapter.id, { kind: "file", source: spec.source });
  }
  gameAdapters.set(gameId, map);
  return map;
}

function register(map: Map<string, GameAdapterV1>, adapter: GameAdapterV1, source: string): void {
  const existing = map.get(adapter.id);
  if (existing) {
    throw new BantamError(
      "adapter-duplicate",
      `Adapter id ${adapter.id} appears twice in the same game (from ${source})`,
      500,
    );
  }
  map.set(adapter.id, adapter);
}

// Flat list of every adapter currently registered for at least one game.
// Deduplicates by id so a generic adapter shared by two games appears once.
// Used by /version. Read-only — callers must not mutate.
export function listLoadedAdapters(): readonly GameAdapterV1[] {
  const seen = new Set<string>();
  const out: GameAdapterV1[] = [];
  for (const map of gameAdapters.values())
    for (const adapter of map.values())
      if (!seen.has(adapter.id)) {
        seen.add(adapter.id);
        out.push(adapter);
      }
  return out;
}

// Test/admin helper. Returns the per-game adapter map for the given game id.
export function adaptersFor(gameId: string): ReadonlyMap<string, GameAdapterV1> | undefined {
  return gameAdapters.get(gameId);
}

// Source file of every adapter loaded from disk, keyed by adapter id.
// Adapters synthesized in-process (the built-in generic form) are absent.
export function listAdapterFiles(): ReadonlyMap<string, string> {
  return adapterFiles;
}

// How each loaded adapter came to be: a file the operator shipped, or one the
// server synthesized for a game that declared no adapter.
export function listAdapterOrigins(): ReadonlyMap<string, AdapterOrigin> {
  return adapterOrigins;
}

// The games each adapter is registered for, keyed by adapter id.
export function listAdapterGames(): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const [gameId, map] of gameAdapters) {
    for (const adapterId of map.keys()) {
      const list = out.get(adapterId) ?? [];
      list.push(gameId);
      out.set(adapterId, list);
    }
  }
  return out;
}

/**
 * SORT-366: re-reads the adapter directory without a restart. Files that load
 * cleanly replace the cached copy; files that fail keep the adapter that is
 * already running, so a typo in a new file can never drop a live board.
 */
export async function rescanAdapterDirectory(
  dir = preloadedDir ?? process.env.BANTAM_ADAPTERS_DIR ?? "/bantam/adapters",
): Promise<{
  reloaded: { file: string; id: string; version: string }[];
  failed: { file: string; error: string }[];
}> {
  const previous = directoryCache.get(dir) ?? new Map<string, LoadedAdapter>();
  const result: RescanResult = await rescanDirectory(dir);
  const merged = new Map(previous);
  for (const [file, entry] of result.loaded) merged.set(file, entry);
  // Stored adapters are the operator's latest word: they survive a disk rescan
  // and beat a same-named file on the mount.
  for (const [file, entry] of storedAdapters) merged.set(file, entry);
  directoryCache.set(dir, merged);
  preloadedDir = dir;
  return {
    reloaded: [...result.loaded].map(([file, entry]) => ({
      file,
      id: entry.adapter.id,
      version: entry.adapter.version,
    })),
    failed: result.failed,
  };
}

/** The directory the loader scans, for the admin surface. */
export function adaptersDirectory(): string {
  return preloadedDir ?? process.env.BANTAM_ADAPTERS_DIR ?? "/bantam/adapters";
}

// ─── Stored adapters (SORT-366 follow-up) ───────────────────────────────────

/**
 * Loads every adapter the database holds. Called once at boot before the games
 * are built, so an uploaded adapter is live again after a restart without any
 * file on disk. A stored source that no longer validates is reported, not
 * thrown: one bad upload must not stop the server from booting.
 */
export async function loadStoredAdapters(rows: readonly { file: string; source: string }[]): Promise<{
  loaded: { file: string; id: string; version: string }[];
  failed: { file: string; error: string }[];
}> {
  storedAdapters.clear();
  const loaded: { file: string; id: string; version: string }[] = [];
  const failed: { file: string; error: string }[] = [];
  for (const row of rows) {
    try {
      const entry = await loadFromSource(row.file, row.source);
      storedAdapters.set(row.file, entry);
      loaded.push({ file: row.file, id: entry.adapter.id, version: entry.adapter.version });
    } catch (error) {
      failed.push({ file: row.file, error: error instanceof Error ? error.message : String(error) });
    }
  }
  applyStoredToCache();
  return { loaded, failed };
}

/**
 * Validates and registers one uploaded adapter. Throws BantamError on a bad
 * contract or a duplicate id, so the caller can refuse the write before it is
 * persisted and leave the running adapter alone.
 */
export async function putStoredAdapter(file: string, source: string): Promise<LoadedAdapter> {
  let entry: LoadedAdapter;
  try {
    entry = await loadFromSource(file, source);
  } catch (error) {
    // An upload that does not load or does not meet the contract is the
    // caller's mistake, not a server fault: answer 400 and keep the running
    // adapter untouched.
    const detail = error instanceof Error ? error.message : String(error);
    throw new BantamError("adapter-invalid", `Adapter source rejected: ${detail}`, 400);
  }
  const clash = [...storedAdapters].find(
    ([name, other]) => name !== file && other.adapter.id === entry.adapter.id,
  );
  if (clash)
    throw new BantamError(
      "adapter-duplicate",
      `Adapter id ${entry.adapter.id} is already uploaded as ${clash[0]}`,
      409,
    );
  storedAdapters.set(file, entry);
  applyStoredToCache();
  return entry;
}

/** Forgets one uploaded adapter. Returns whether it was there. */
export function removeStoredAdapter(file: string): boolean {
  const had = storedAdapters.delete(file);
  const dir = adaptersDirectory();
  const cached = directoryCache.get(dir);
  if (cached) cached.delete(file);
  return had;
}

/** What the database holds, for the admin surface. */
export function listStoredAdapters(): { file: string; id: string; version: string }[] {
  return [...storedAdapters].map(([file, entry]) => ({
    file,
    id: entry.adapter.id,
    version: entry.adapter.version,
  }));
}

function applyStoredToCache(): void {
  const dir = adaptersDirectory();
  const cached = directoryCache.get(dir) ?? new Map<string, LoadedAdapter>();
  for (const [file, entry] of storedAdapters) cached.set(file, entry);
  directoryCache.set(dir, cached);
}
