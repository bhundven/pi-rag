/**
 * The indexer: walk, chunk, embed, write — incrementally (`docs/SPEC.md` §12 step 6, #22).
 *
 * **What decides that a file changed is its content, not git.** Git lists *which* files exist — that is
 * the only thing it is asked, and it is asked because it also answers "what is ignored", through the
 * project's own `.gitignore` rather than a hand-maintained list of directory names. Whether a listed
 * file is *current* is decided by hashing its bytes and comparing with the manifest. A file edited back
 * to its committed content is therefore unchanged, and a file whose bytes differ from the manifest is
 * re-indexed even when `git status` shows nothing — both are the same rule, and neither can drift from
 * the other.
 *
 * **Deleted is its own condition.** A path in the manifest that git no longer lists is deleted from the
 * store, because "not in the listing" is the only evidence a deletion leaves.
 *
 * **Batching is the embeddings client's job.** §3's token budget was the reason the client splits a
 * request; a second implementation here would be a second budget, and the measured failure (42k tokens
 * against an 8k context) would come back through whichever of the two was wrong. This module only
 * bounds how much it holds in memory and how many files one failure can name.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { chunk, type ChunkOptions } from "../chunk/index.js";
import { looksLikeDeclaration } from "../search/declaration.js";
import {
  isCorpusExcluded,
  isIndexable,
  type CorpusOptions,
} from "../corpus/index.js";
import { EmbeddingsError, type EmbeddingsClient } from "../embed/index.js";
import { openStore, type ChunkRecord, type Store } from "../store/index.js";

import { IndexerError } from "./errors.js";
import {
  DEFAULT_SKEW_MS,
  hashContent,
  readManifest,
  writeManifest,
  type ManifestEntry,
} from "./manifest.js";

export { IndexerError, type IndexerErrorCode } from "./errors.js";
export { checkFreshness, type Freshness } from "./freshness.js";
export {
  DEFAULT_SKEW_MS,
  EMPTY_MANIFEST,
  hashContent,
  readManifest,
  writeManifest,
  type Manifest,
  type ManifestEntry,
} from "./manifest.js";

/** Where the store and its manifest live, relative to the workspace root. Derived, never configured. */
export const STATE_DIR = join(".pi", "pi-rag");

/**
 * The directory holding the store and the manifest.
 *
 * `index.dir` is a setting a user applies, not one that is validated and reported while the indexer
 * quietly writes elsewhere — the `rerank.*` trap §4 forbids, and a trap the search side cannot even
 * detect: a tool reading a different directory than the indexer wrote says "nothing is indexed yet"
 * and looks like a working tool with an empty workspace. Unset derives `<root>/.pi/pi-rag`; a relative
 * value is resolved against the workspace root, and an absolute one is used as written.
 */
export function stateDir(root: string, indexDir = ""): string {
  if (indexDir === "") return join(root, STATE_DIR);
  return isAbsolute(indexDir) ? indexDir : resolve(root, indexDir);
}

export interface IndexOptions {
  /** Workspace root: the directory git is asked about. */
  readonly root: string;
  readonly client: EmbeddingsClient;
  readonly chunking: ChunkOptions;
  readonly corpus: CorpusOptions;
  /** `index.dir`; unset derives `<root>/.pi/pi-rag`. Resolved by `stateDir`. */
  readonly indexDir?: string;
  /** Override for tests; the default is `<stateDir>/store.db`. */
  readonly storePath?: string;
  /** Override for tests; the default is `<stateDir>/manifest.json`. */
  readonly manifestPath?: string;
  /** Chunks held in memory per pass. A failure then names a bounded set of files, not the whole run. */
  readonly passSize?: number;
  readonly onProgress?: (progress: IndexProgress) => void;
}

export interface IndexProgress {
  readonly phase: "scan" | "embed" | "delete" | "done";
  /** The files this pass covers, so a slow run says what it is doing. */
  readonly paths: readonly string[];
  readonly filesTotal: number;
  readonly chunks: number;
}

export interface IndexReport {
  readonly filesSeen: number;
  readonly filesIndexed: number;
  /** Files whose content hash matched the manifest: the incremental case that must do no work. */
  readonly filesUnchanged: number;
  readonly filesRemoved: number;
  readonly chunksWritten: number;
  /** Embedding requests the client made, summed over passes. */
  readonly requests: number;
  /**
   * What the keyword index needed when the pass opened the store (#24), or absent when it was intact.
   * Reported rather than logged: a repair is a fact about the index a user should see once, and the
   * keyword index is derived data, so the repair costs a rebuild from chunk text and no embedding.
   */
  readonly keywordIndexRepaired?: string;
  /**
   * Set when the store was empty although the manifest recorded chunks, so every file was re-indexed.
   * Absent otherwise. This is the case that would otherwise report "nothing changed" and answer every
   * search with silence.
   */
  readonly storeReset?: string;
}

function git(root: string, args: readonly string[]): string[] {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      // git's own stderr is captured rather than printed: "not a git repository" is the answer this
      // function turns into a named error, not noise for a caller to read twice.
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\n")
      .filter((line) => line !== "");
  } catch (error) {
    throw new IndexerError(
      "not-a-repository",
      `git ${args.join(" ")} failed in ${root}: ${error instanceof Error ? error.message : String(error)}`,
      "index a workspace that is a git repository; the ignore rules are git's, not a list of directory names",
    );
  }
}

/**
 * Every file worth considering: tracked, plus untracked and **not ignored**.
 *
 * `.gitignore` is honoured through git rather than reimplemented, which is what #22 asks of it: a
 * hand-maintained `excludeDirs` is what let `dist/` and vendored trees pollute the previous build.
 */
export function listCandidateFiles(root: string): string[] {
  const listed = new Set([
    ...git(root, ["ls-files"]),
    ...git(root, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  return [...listed].toSorted();
}

interface Pass {
  readonly paths: string[];
  readonly rows: ChunkRecord[];
}

export async function indexWorkspace(
  options: IndexOptions,
): Promise<IndexReport> {
  const { root, client, chunking, corpus } = options;
  const state = stateDir(root, options.indexDir);
  const storePath = options.storePath ?? join(state, "store.db");
  const manifestPath = options.manifestPath ?? join(state, "manifest.json");
  const passSize = options.passSize ?? 512;

  // The watermark is taken before anything is read: a file written after this instant may not be in the
  // index, and the freshness check treats anything at or after it as possibly stale rather than trusted.
  const passStartedMs = Date.now();
  const manifest = readManifest(manifestPath);
  const candidates = listCandidateFiles(root).filter(
    (path) => !isCorpusExcluded(path) && isIndexable(path, corpus),
  );

  options.onProgress?.({
    phase: "scan",
    paths: [],
    filesTotal: candidates.length,
    chunks: 0,
  });

  // Pass 1: what changed. One read per file, hashed — no stat shortcuts, because a hash is the only
  // thing that can answer "same bytes?" and mtime cannot.
  const files: {
    path: string;
    hash: string;
    content: string;
    mtimeMs: number;
  }[] = [];
  const changed: typeof files = [];
  let unchanged = 0;
  for (const path of candidates) {
    let content: string;
    let mtimeMs: number;
    try {
      content = readFileSync(join(root, path), "utf8");
      mtimeMs = statSync(join(root, path)).mtimeMs;
    } catch {
      // A file listed by git and unreadable (a broken symlink, a permission) is not an index failure.
      continue;
    }
    const hash = hashContent(content);
    files.push({ path, hash, content, mtimeMs });
    if (manifest.files[path]?.hash === hash) unchanged += 1;
    else changed.push({ path, hash, content, mtimeMs });
  }

  const seen = new Set(files.map((file) => file.path));
  const removed = Object.keys(manifest.files).filter((path) => !seen.has(path));

  let store: Store | undefined;
  let dimension = manifest.dimension;
  // `verifyKeywords` at the writer's open: the indexer is the process that can act on the answer, and
  // the FTS5 integrity check is what notices damage that leaves the row count unchanged. Measured at
  // 7.9 ms for 10,000 chunks (`scripts/measure-store-open.mts`).
  const open = async (known: number): Promise<Store> => {
    if (store === undefined)
      store = await openStore(storePath, {
        dimension: known,
        verifyKeywords: true,
      });
    return store;
  };

  // A manifest that claims chunks while the store holds none is the one staleness a hash comparison
  // cannot see: every file matches its recorded hash, so nothing would be re-embedded, and every
  // search would return nothing while the pass reports "nothing changed". The store is therefore
  // opened here — before the decision, not only when there is something to write — both to verify its
  // keyword index (#24) and to answer whether the index it describes still exists.
  let storeReset: string | undefined;
  if (manifest.dimension > 0) {
    const opened = await open(manifest.dimension);
    const claimed = Object.values(manifest.files).reduce(
      (total, entry) => total + entry.chunks,
      0,
    );
    if (opened.count() === 0 && claimed > 0) {
      storeReset = `the store held no chunks while the manifest recorded ${claimed}: every file is being indexed again`;
      unchanged = 0;
      changed.length = 0;
      changed.push(...files);
    }
  }

  const nextFiles: Record<string, ManifestEntry> = {};
  for (const file of files)
    nextFiles[file.path] = {
      hash: file.hash,
      chunks: 0,
      mtimeMs: file.mtimeMs,
    };

  // Pass 2: chunk the changed files and embed them in bounded passes.
  const passes: Pass[] = [];
  const cleared: string[] = [];
  let current: Pass = { paths: [], rows: [] };
  for (const file of changed) {
    const pieces = chunk(file.path, file.content, chunking);
    if (pieces.length === 0) {
      // A now-empty or binary file: its key stays current, and any chunks it had must go — otherwise a
      // file that becomes binary keeps answering searches with text it no longer contains.
      nextFiles[file.path] = {
        hash: file.hash,
        chunks: 0,
        mtimeMs: file.mtimeMs,
      };
      if ((manifest.files[file.path]?.chunks ?? 0) > 0) cleared.push(file.path);
      continue;
    }
    current.paths.push(file.path);
    for (const piece of pieces) {
      current.rows.push({
        key: `${piece.path}:${piece.start}:${piece.end}`,
        path: piece.path,
        start: piece.start,
        end: piece.end,
        startLine: piece.startLine,
        endLine: piece.endLine,
        text: piece.text,
        declares: looksLikeDeclaration(piece.text),
        vector: [],
      });
    }
    if (current.rows.length >= passSize) {
      passes.push(current);
      current = { paths: [], rows: [] };
    }
  }
  if (current.rows.length > 0) passes.push(current);

  let chunksWritten = 0;
  let requests = 0;
  for (const pass of passes) {
    options.onProgress?.({
      phase: "embed",
      paths: pass.paths,
      filesTotal: candidates.length,
      chunks: pass.rows.length,
    });
    let vectors: readonly (readonly number[])[];
    let passRequests: number;
    let passDimension: number;
    try {
      // Passes are sequential on purpose: they share one GPU with everything else the agent is doing
      // (§6's scheduling), and a failure must name one bounded set of files rather than all of them.
      // eslint-disable-next-line no-await-in-loop
      const result = await client.embed(
        pass.rows.map((row) => row.text),
        "document",
      );
      vectors = result.vectors;
      passRequests = result.requests;
      passDimension = result.dimension;
    } catch (error) {
      if (error instanceof EmbeddingsError) {
        throw new IndexerError(
          "embed",
          `embedding ${pass.paths.length} file(s) failed: ${error.message} — files: ${pass.paths.join(", ")}`,
          error.hint,
        );
      }
      throw error;
    }
    // The dimension is known only once the endpoint has answered, which is why the store is opened
    // here and not before: `embed.dimension: 0` means "whatever it reports".
    dimension = passDimension;
    // The store is opened once; `open` memoises it, so this await happens on the first pass only.
    // eslint-disable-next-line no-await-in-loop
    const target = await open(dimension);
    target.upsert(
      pass.rows.map((row, index) => ({ ...row, vector: vectors[index] ?? [] })),
    );
    for (const path of pass.paths) {
      const entry = nextFiles[path];
      if (entry !== undefined) {
        const rows = pass.rows.filter((row) => row.path === path).length;
        nextFiles[path] = {
          hash: entry.hash,
          chunks: rows,
          mtimeMs: entry.mtimeMs,
        };
      }
    }
    chunksWritten += pass.rows.length;
    requests += passRequests;
  }

  // Pass 3: deletions. "Not listed any more" is the only evidence a file is gone; an emptied file is
  // the same subtraction with its name still listed.
  let filesRemoved = 0;
  const deletions = [...removed, ...cleared];
  if (deletions.length > 0) {
    if (dimension === 0) {
      throw new IndexerError(
        "not-a-repository",
        `${manifestPath} lists files but records no dimension, so its chunks cannot be removed`,
        "delete the store and the manifest, then re-index: a manifest without a dimension is from an older build",
      );
    }
    // eslint-disable-next-line no-await-in-loop -- one open, then sequential SQLite deletes
    const target = await open(dimension);
    options.onProgress?.({
      phase: "delete",
      paths: deletions,
      filesTotal: candidates.length,
      chunks: 0,
    });
    for (const path of deletions) {
      target.deletePath(path);
      if (removed.includes(path)) filesRemoved += 1;
    }
  }

  if (dimension > 0) {
    // The directories are stat'd *after* the pass, so a directory created by writing state during it
    // (`.pi/`) is recorded as it is now rather than as it was before the pass began. Additions and
    // deletions bump a parent's mtime, which is the only cheap way to notice a file that was not in the
    // listing when the pass ran.
    const directories = new Map<string, number>();
    for (const path of Object.keys(nextFiles)) {
      const directory = dirname(path) === "." ? "." : dirname(path);
      if (directories.has(directory)) continue;
      try {
        directories.set(directory, statSync(join(root, directory)).mtimeMs);
      } catch {
        // A directory that is already gone needs no watermark; its files are removed as deletions.
      }
    }
    writeManifest(manifestPath, {
      version: 2,
      dimension,
      watermarkMs: passStartedMs,
      skewMs: DEFAULT_SKEW_MS,
      dirs: Object.fromEntries(
        [...directories.entries()].toSorted(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
      files: nextFiles,
    });
  }
  store?.close();
  options.onProgress?.({
    phase: "done",
    paths: [],
    filesTotal: candidates.length,
    chunks: chunksWritten,
  });

  const repaired = store?.health().report;
  return {
    filesSeen: files.length,
    filesIndexed: changed.length,
    filesUnchanged: unchanged,
    filesRemoved,
    chunksWritten,
    requests,
    ...(repaired === undefined ? {} : { keywordIndexRepaired: repaired }),
    ...(storeReset === undefined ? {} : { storeReset }),
  };
}
