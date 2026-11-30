import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BantamError } from "../errors.js";
import type { GameAdapterV1 } from "../types.js";

// Reads a mounted directory of compiled adapter modules and returns a map
// from each module's declared `id` to its `GameAdapterV1` instance.
//
// Authoring contract:
//   - Module's default export (or named export `adapter`) implements GameAdapterV1.
//   - `id` and `version` are required strings. `boards` is a readonly array.
//   - `validateAndDerive(payload, ctx)` returns `{ normalized, values }`.
//
// Rescanning is supported through rescanDirectory: a file that is new or has a
// newer mtime is re-imported (the ESM cache is busted with a query), so an
// adapter can be dropped in and reloaded without restarting the container.
// `.ts` runtime is NOT supported — authors ship compiled `.js`/`.mjs`.
export type LoadedAdapter = { adapter: GameAdapterV1; file: string };

export async function loadFromDirectory(dir: string): Promise<Map<string, LoadedAdapter>> {
  // Keyed by basename: a single directory has at most one file per basename,
  // and the spec's `source` field is itself a basename, so lookups are direct.
  const map = new Map<string, LoadedAdapter>();
  // Tracks ids seen across files so duplicate ids throw even if filenames differ.
  const idOwners = new Map<string, string>();
  if (!existsSync(dir)) return map;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name.endsWith(".js") && !name.endsWith(".mjs")) continue;
    const file = join(dir, name);
    const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const candidate =
      (module.default as GameAdapter | undefined) ??
      (module.adapter as GameAdapter | undefined) ??
      (module as unknown as GameAdapter);
    validateContract(candidate, file);
    const existingOwner = idOwners.get(candidate.id);
    if (existingOwner)
      throw new BantamError(
        "adapter-duplicate",
        `Adapter id ${candidate.id} is registered by both ${existingOwner} and ${file}`,
        500,
      );
    idOwners.set(candidate.id, file);
    map.set(name, { adapter: candidate, file });
  }
  return map;
}

function validateContract(candidate: unknown, file: string): asserts candidate is GameAdapter {
  if (!candidate || typeof candidate !== "object")
    throw new BantamError("adapter-invalid", `Adapter at ${file}: default export must be an object`, 500);
  const a = candidate as Record<string, unknown>;
  if (typeof a.id !== "string" || a.id.length === 0)
    throw new BantamError("adapter-invalid", `Adapter at ${file}: missing or empty id`, 500);
  if (typeof a.version !== "string" || a.version.length === 0)
    throw new BantamError("adapter-invalid", `Adapter at ${file}: missing or empty version`, 500);
  if (!Array.isArray(a.boards))
    throw new BantamError("adapter-invalid", `Adapter at ${file}: boards must be an array`, 500);
  for (const [index, board] of a.boards.entries()) {
    if (!board || typeof board !== "object")
      throw new BantamError("adapter-invalid", `Adapter at ${file}: board[${index}] must be an object`, 500);
    const b = board as Record<string, unknown>;
    if (typeof b.id !== "string" || b.id.length === 0)
      throw new BantamError(
        "adapter-invalid",
        `Adapter at ${file}: board[${index}].id must be a non-empty string`,
        500,
      );
    if (b.direction !== "higher" && b.direction !== "lower")
      throw new BantamError(
        "adapter-invalid",
        `Adapter at ${file}: board[${index}].direction must be "higher" or "lower"`,
        500,
      );
    if (b.period !== "all_time" && b.period !== "daily")
      throw new BantamError(
        "adapter-invalid",
        `Adapter at ${file}: board[${index}].period must be "all_time" or "daily"`,
        500,
      );
  }
  if (typeof a.validateAndDerive !== "function")
    throw new BantamError("adapter-invalid", `Adapter at ${file}: validateAndDerive must be a function`, 500);
}

type GameAdapter = GameAdapterV1;

/**
 * Loads one adapter from source text instead of a file on disk, so an operator
 * can upload it through the service API. The module is imported as a data: URL,
 * which keeps the same contract checks the directory loader applies. Adapter
 * modules are self-contained (no imports), which is what makes this work.
 */
export async function loadFromSource(file: string, source: string): Promise<LoadedAdapter> {
  const encoded = Buffer.from(source, "utf8").toString("base64");
  const url = `data:text/javascript;base64,${encoded}#${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const module = (await import(url)) as Record<string, unknown>;
  const candidate =
    (module.default as GameAdapter | undefined) ??
    (module.adapter as GameAdapter | undefined) ??
    (module as unknown as GameAdapter);
  validateContract(candidate, file);
  return { adapter: candidate, file };
}

export type RescanResult = {
  /** Files that loaded cleanly, keyed by basename. */
  loaded: Map<string, LoadedAdapter>;
  /** Files that failed to load or failed the contract. They are not in `loaded`. */
  failed: { file: string; error: string }[];
};

/**
 * Re-reads a directory the way boot does, but a bad file fails on its own
 * instead of taking the whole scan down, and every module is imported with a
 * cache-busting query so a changed file is really re-read.
 */
export async function rescanDirectory(dir: string): Promise<RescanResult> {
  const loaded = new Map<string, LoadedAdapter>();
  const failed: { file: string; error: string }[] = [];
  const idOwners = new Map<string, string>();
  if (!existsSync(dir)) return { loaded, failed };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name.endsWith(".js") && !name.endsWith(".mjs")) continue;
    const file = join(dir, name);
    try {
      const url = `${pathToFileURL(file).href}?reload=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const module = (await import(url)) as Record<string, unknown>;
      const candidate =
        (module.default as GameAdapter | undefined) ??
        (module.adapter as GameAdapter | undefined) ??
        (module as unknown as GameAdapter);
      validateContract(candidate, file);
      const owner = idOwners.get(candidate.id);
      if (owner)
        throw new BantamError(
          "adapter-duplicate",
          `Adapter id ${candidate.id} is registered by both ${owner} and ${file}`,
          500,
        );
      idOwners.set(candidate.id, file);
      loaded.set(name, { adapter: candidate, file });
    } catch (error) {
      failed.push({ file: name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { loaded, failed };
}
