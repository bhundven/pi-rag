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
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { chunk, type ChunkOptions } from "../chunk/index.js";
import {
  isCorpusExcluded,
  isIndexable,
  type CorpusOptions,
} from "../corpus/index.js";
import { EmbeddingsError, type EmbeddingsClient } from "../embed/index.js";
import { openStore, type ChunkRecord, type Store } from "../store/index.js";

/** Where the store and its manifest live, relative to the workspace root. Derived, never configured. */
export const STATE_DIR = join(".pi", "pi-rag");

export interface IndexOptions {
  /** Workspace root: the directory git is asked about. */
  readonly root: string;
  readonly client: EmbeddingsClient;
  readonly chunking: ChunkOptions;
  readonly corpus: CorpusOptions;
  /** Override for tests; the default is `<root>/.pi/pi-rag/store.db`. */
  readonly storePath?: string;
  /** Override for tests; the default is `<root>/.pi/pi-rag/manifest.json`. */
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
}

export type IndexerErrorCode =
  /** `root` is not a git repository, so "ignored" and "tracked" have no answer. */
  | "not-a-repository"
  /** Embedding failed; the message names the files in the pass and the client names the endpoint. */
  | "embed";

export class IndexerError extends Error {
  readonly code: IndexerErrorCode;
  readonly hint: string;

  constructor(code: IndexerErrorCode, message: string, hint: string) {
    super(message);
    this.name = "IndexerError";
    this.code = code;
    this.hint = hint;
  }
}

interface ManifestEntry {
  readonly hash: string;
  readonly chunks: number;
}

interface Manifest {
  readonly version: 1;
  /** Vector length this index was built with; a store is only openable with it. */
  readonly dimension: number;
  readonly files: Record<string, ManifestEntry>;
}

/** A content hash, not a git hash: 64 bits is ample for "did these bytes change". */
function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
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

function readManifest(path: string): Manifest {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // No manifest is the first run, not an error: every file is new.
    return { version: 1, dimension: 0, files: {} };
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || !("files" in parsed)) {
    throw badManifest(path);
  }
  const raw = parsed.files;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw badManifest(path);
  }
  // Validated entry by entry rather than asserted: this file is bookkeeping that decides what is
  // skipped, so a malformed entry must be an error and not a silently "current" file.
  const files: Record<string, ManifestEntry> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (typeof entry !== "object" || entry === null) throw badManifest(path);
    const hash = "hash" in entry ? entry.hash : undefined;
    const chunks = "chunks" in entry ? entry.chunks : undefined;
    if (typeof hash !== "string" || typeof chunks !== "number") {
      throw badManifest(path);
    }
    files[key] = { hash, chunks };
  }
  const dimension =
    "dimension" in parsed && typeof parsed.dimension === "number"
      ? parsed.dimension
      : 0;
  return { version: 1, dimension, files };
}

function badManifest(path: string): IndexerError {
  return new IndexerError(
    "not-a-repository",
    `${path} is not a manifest this build understands`,
    "delete it and re-index: the manifest is bookkeeping, not data",
  );
}

/** Atomic: a half-written manifest would silently claim files are current. */
function writeManifest(path: string, manifest: Manifest): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(temporary, path);
}

interface Pass {
  readonly paths: string[];
  readonly rows: ChunkRecord[];
}

export async function indexWorkspace(
  options: IndexOptions,
): Promise<IndexReport> {
  const { root, client, chunking, corpus } = options;
  const storePath = options.storePath ?? join(root, STATE_DIR, "store.db");
  const manifestPath =
    options.manifestPath ?? join(root, STATE_DIR, "manifest.json");
  const passSize = options.passSize ?? 512;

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
  const files: { path: string; hash: string; content: string }[] = [];
  const changed: typeof files = [];
  let unchanged = 0;
  for (const path of candidates) {
    let content: string;
    try {
      content = readFileSync(join(root, path), "utf8");
    } catch {
      // A file listed by git and unreadable (a broken symlink, a permission) is not an index failure.
      continue;
    }
    const hash = hashContent(content);
    files.push({ path, hash, content });
    if (manifest.files[path]?.hash === hash) unchanged += 1;
    else changed.push({ path, hash, content });
  }

  const seen = new Set(files.map((file) => file.path));
  const removed = Object.keys(manifest.files).filter((path) => !seen.has(path));

  const nextFiles: Record<string, ManifestEntry> = {};
  for (const file of files)
    nextFiles[file.path] = { hash: file.hash, chunks: 0 };

  let store: Store | undefined;
  let dimension = manifest.dimension;
  const open = async (known: number): Promise<Store> => {
    if (store === undefined)
      store = await openStore(storePath, { dimension: known });
    return store;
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
      nextFiles[file.path] = { hash: file.hash, chunks: 0 };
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
        nextFiles[path] = { hash: entry.hash, chunks: rows };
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
    writeManifest(manifestPath, { version: 1, dimension, files: nextFiles });
  }
  store?.close();
  options.onProgress?.({
    phase: "done",
    paths: [],
    filesTotal: candidates.length,
    chunks: chunksWritten,
  });

  return {
    filesSeen: files.length,
    filesIndexed: changed.length,
    filesUnchanged: unchanged,
    filesRemoved,
    chunksWritten,
    requests,
  };
}
