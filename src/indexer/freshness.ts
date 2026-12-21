/**
 * The freshness check: one `stat` per indexed file, plus the directories, and no git.
 *
 * Spike #44 measured this at **2.5–2.7 µs per file** — 0.5 ms on this repository, 24.6 ms at 9,884
 * files, 264 ms on a 96k-file tree against the 1,348 ms interactive budget. `git status --porcelain`
 * costs 15–30× more and was rejected for that reason, not for principle: the check has to be cheap
 * enough to run before every search, because a watcher cannot replace it (pi starts a new process per
 * session, so changes made while no session ran are invisible to any watch).
 *
 * What it can and cannot know is stated rather than implied:
 *
 * - **changed**: a file whose mtime differs from the recorded one. Exact, one stat.
 * - **deleted**: a file that no longer stats. Exact.
 * - **a directory whose mtime moved**: files may have been **added**. A stat cannot count names, so
 *   this is reported as "a directory changed" rather than invented as a number.
 * - **invisible**: a write landing between this check and the search, and a filesystem whose timestamp
 *   granularity is coarser than the skew margin. Both are why the watermark exists: a file recorded at
 *   or after `watermarkMs - skewMs` may look unchanged when it is not (the write landed in the same
 *   timestamp tick as the read), so those files are **re-hashed** — an exact answer for the cost of
 *   reading a handful of files, rather than either trusting them or crying stale after every pass.
 */
import { statSync } from "node:fs";
import { join } from "node:path";

import { hashFile, type Manifest } from "./manifest.js";

export interface Freshness {
  /** True when anything the check can see has moved since the pass. */
  readonly stale: boolean;
  /** Files whose mtime differs from the recorded one, or that were written during the pass. */
  readonly changed: number;
  readonly deleted: number;
  /** A directory's mtime moved: files may have been added, which this check cannot count. */
  readonly directoryChanged: boolean;
  /** When the pass that wrote the manifest started; 0 when there is no manifest yet. */
  readonly watermarkMs: number;
  /** How long ago that was, in ms. */
  readonly ageMs: number;
}

/** The `code` of a thrown fs error, without an assertion on `unknown`. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** Nothing indexed yet: not stale, just empty. */
const NOTHING_INDEXED: Freshness = {
  stale: false,
  changed: 0,
  deleted: 0,
  directoryChanged: false,
  watermarkMs: 0,
  ageMs: 0,
};

export function checkFreshness(
  root: string,
  manifest: Manifest,
  now: number = Date.now(),
): Freshness {
  const paths = Object.keys(manifest.files);
  if (paths.length === 0 && manifest.watermarkMs === 0) return NOTHING_INDEXED;

  // The skew margin: a file written in the same timestamp tick as the pass can otherwise look
  // unchanged, so anything recorded at or after it is counted as changed rather than trusted.
  const trustedBefore = manifest.watermarkMs - manifest.skewMs;

  let changed = 0;
  let deleted = 0;
  for (const path of paths) {
    const entry = manifest.files[path];
    if (entry === undefined) continue;
    let stat;
    try {
      stat = statSync(join(root, path));
    } catch (error) {
      // "Gone" and "cannot read it" are different answers; only the first is a deletion.
      if (errorCode(error) === "ENOENT") deleted += 1;
      else changed += 1;
      continue;
    }
    if (stat.mtimeMs !== entry.mtimeMs) {
      changed += 1;
    } else if (entry.mtimeMs >= trustedBefore) {
      // Inside the skew margin: the mtime cannot be trusted, so the bytes have to be. Only files the
      // pass touched that recently are read, so this stays a handful of files rather than a sweep.
      if (hashFile(join(root, path)) !== entry.hash) changed += 1;
    }
  }

  let directoryChanged = false;
  for (const [directory, recorded] of Object.entries(manifest.dirs)) {
    try {
      if (statSync(join(root, directory)).mtimeMs !== recorded)
        directoryChanged = true;
    } catch {
      // A directory that vanished took its files with it; those are already counted as deleted.
      directoryChanged = true;
    }
  }

  return {
    stale: changed > 0 || deleted > 0 || directoryChanged,
    changed,
    deleted,
    directoryChanged,
    watermarkMs: manifest.watermarkMs,
    ageMs:
      manifest.watermarkMs === 0 ? 0 : Math.max(0, now - manifest.watermarkMs),
  };
}
