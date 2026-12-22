/**
 * A workspace's settings: which file, and how the layers combine.
 *
 * This lives in the config package rather than in the extension entry because two callers need the
 * same answer — the tool that reads a setting, and anything that reports one — and a second copy of
 * "where does the config live" is a second answer.
 *
 * Two decisions are applied here, both of them #14's:
 *
 * - **the file wins over the environment**, because the file is the record of intent and an ambient
 *   variable set by a shell profile should not silently override it;
 * - **a broken file is an error**, never a fall-back to defaults. A configuration that quietly ignores
 *   what it says is the `rerank.*` trap `docs/SPEC.md` §4 records.
 *
 * `.pi/` is where the path is derived from, not configured: it is the tool's own state directory, so a
 * settings file there is excluded from the corpus by the same rule as the store and the manifest, and
 * no machine-specific path is ever asked for (§2).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { loadConfigFile } from "./load.js";
import { resolveConfig, type ResolvedConfig } from "./resolve.js";

/** Where a workspace's settings live, relative to its root. Derived, never configured. */
export const CONFIG_FILE = join(".pi", "pi-rag.json");

/**
 * The resolved configuration for the workspace at `cwd`.
 *
 * `env` is a parameter rather than a global read so a test can supply a layer, and so the caller
 * decides whether the process environment is part of this run's configuration.
 */
export function configFor(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedConfig {
  const path = join(cwd, CONFIG_FILE);
  const file = existsSync(path)
    ? { path, values: loadConfigFile(path) }
    : undefined;
  return resolveConfig({ ...(file === undefined ? {} : { file }), env });
}
