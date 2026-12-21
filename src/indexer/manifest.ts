/**
 * What was indexed, and when — the bookkeeping a search needs to decide whether it can trust the index.
 *
 * Three facts per file, not one. The **hash** answers "same bytes?" and is what the indexer uses to
 * decide whether to re-embed. The **mtime** answers "has this file been touched since the pass?" and is
 * what makes the freshness check one `stat` per file instead of a hash sweep (spike #44: 2.5–2.7 µs per
 * file, 264 ms on a 96k-file tree, against `git status --porcelain` at 15–30× that). The **chunk count**
 * is what lets a file that became empty have its rows removed.
 *
 * The **directories** are here because adding or deleting a name bumps its parent's mtime, which is the
 * only cheap way to notice a file that did not exist when the pass ran. The **watermark** is the skew
 * margin: a file written in the same filesystem timestamp tick as the pass could otherwise look
 * unchanged, so anything at or after `watermarkMs - skewMs` is treated as possibly stale.
 *
 * This is deliberately not a cache. It is the evidence a check reads, and it is written atomically —
 * a half-written manifest would silently claim files are current, which is the one failure this file
 * exists to prevent.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { IndexerError } from "./errors.js";

export interface ManifestEntry {
  /** Content hash: the indexer's answer to "did these bytes change". */
  readonly hash: string;
  /** Chunks written for this file, so an emptied file can have exactly those rows removed. */
  readonly chunks: number;
  /** Modification time recorded at the pass, in ms since epoch: the freshness check's answer. */
  readonly mtimeMs: number;
}

export interface Manifest {
  readonly version: 2;
  /** Vector length the index was built with. A store is only openable with it. */
  readonly dimension: number;
  /** When the pass started. A file touched at or after it may not be in the index. */
  readonly watermarkMs: number;
  /** Allowance for filesystem timestamp granularity, subtracted from the watermark. */
  readonly skewMs: number;
  /** Directories holding indexed files, with their mtimes: an add or a delete bumps the parent. */
  readonly dirs: Record<string, number>;
  readonly files: Record<string, ManifestEntry>;
}

/** Filesystem timestamps are not always nanosecond-precise; 2 s covers a coarse 1 s tick with margin. */
export const DEFAULT_SKEW_MS = 2000;

/** No manifest yet: the first run, not an error. `watermarkMs: 0` means "nothing to trust yet". */
export const EMPTY_MANIFEST: Manifest = {
  version: 2,
  dimension: 0,
  watermarkMs: 0,
  skewMs: DEFAULT_SKEW_MS,
  dirs: {},
  files: {},
};

/** A content hash, not a git hash: 64 bits is ample for "did these bytes change". */
export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/** Read one file's content hash, or `undefined` when it cannot be read. */
export function hashFile(path: string): string | undefined {
  try {
    return hashContent(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function badManifest(path: string, why: string): IndexerError {
  return new IndexerError(
    "not-a-manifest",
    `${path} is not a manifest this build understands: ${why}`,
    "delete it and re-index: the manifest is bookkeeping, not data",
  );
}

/**
 * Read a manifest, validating it entry by entry rather than asserting its shape.
 *
 * This file decides what a search skips, so a malformed entry has to be an error. A file that parsed
 * as "current" because a field was missing would be exactly the silent staleness the check exists to
 * prevent.
 */
export function readManifest(path: string): Manifest {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return EMPTY_MANIFEST;
  }

  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null)
    throw badManifest(path, "not an object");
  if (!("version" in parsed) || parsed.version !== 2) {
    throw badManifest(
      path,
      `version ${String("version" in parsed ? parsed.version : "?")}, this build writes 2`,
    );
  }
  if (
    !("files" in parsed) ||
    typeof parsed.files !== "object" ||
    parsed.files === null
  ) {
    throw badManifest(path, "no files");
  }
  const rawDirs = "dirs" in parsed ? parsed.dirs : undefined;
  if (
    typeof rawDirs !== "object" ||
    rawDirs === null ||
    Array.isArray(rawDirs)
  ) {
    throw badManifest(path, "no directories");
  }

  const files: Record<string, ManifestEntry> = {};
  for (const [key, entry] of Object.entries(parsed.files)) {
    if (typeof entry !== "object" || entry === null)
      throw badManifest(path, `entry ${key} is not an object`);
    const hash = "hash" in entry ? entry.hash : undefined;
    const chunks = "chunks" in entry ? entry.chunks : undefined;
    const mtimeMs = "mtimeMs" in entry ? entry.mtimeMs : undefined;
    if (
      typeof hash !== "string" ||
      typeof chunks !== "number" ||
      typeof mtimeMs !== "number"
    ) {
      throw badManifest(path, `entry ${key} needs hash, chunks and mtimeMs`);
    }
    files[key] = { hash, chunks, mtimeMs };
  }

  const dirs: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawDirs)) {
    if (typeof value !== "number")
      throw badManifest(path, `directory ${key} is not an mtime`);
    dirs[key] = value;
  }

  const dimension =
    "dimension" in parsed && typeof parsed.dimension === "number"
      ? parsed.dimension
      : 0;
  const watermarkMs =
    "watermarkMs" in parsed && typeof parsed.watermarkMs === "number"
      ? parsed.watermarkMs
      : 0;
  const skewMs =
    "skewMs" in parsed && typeof parsed.skewMs === "number"
      ? parsed.skewMs
      : DEFAULT_SKEW_MS;

  return { version: 2, dimension, watermarkMs, skewMs, dirs, files };
}

/** Atomic: a half-written manifest would silently claim files are current. */
export function writeManifest(path: string, manifest: Manifest): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(temporary, path);
}
