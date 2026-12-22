/**
 * The store: vectors and a keyword index behind an interface that names no backend.
 *
 * `docs/SPEC.md` §9 chose SQLite + `sqlite-vec` by measurement, and §12 step 5 is #18. This module is
 * the seam that decision is worth: only it imports `./sqlite-vec.js`, so replacing the backend is one
 * file plus this export, not a search for `vec0` across the tree.
 *
 * Three rules, each because of a failure this project has had:
 *
 * 1. **A dimension that disagrees is a named error, not a wrong answer.** The store records the
 *    dimension it was created with. Opening it with another one throws `StoreError`
 *    (`dimension-mismatch`), because a second model writing into an index produces vectors that are
 *    individually fine and mutually incomparable — the failure §20's check exists to catch one layer
 *    up, and this is the layer that would otherwise accept it.
 * 2. **The keyword index is persisted, not rebuilt.** FTS5 lives in the same file as the vectors, so
 *    `keywordSearch` after a restart reads an index instead of scanning the corpus again. A store that
 *    rebuilds on every process start is a store that makes `search_semantic` pay index cost per call
 *    (#24 is where the index is loaded; this is where it is kept).
 * 3. **Scores mean one thing each, and say which.** A vector search returns cosine similarity in
 *    `[-1, 1]`; a keyword search returns `-bm25`, where bigger is better but the two are not
 *    comparable. Fusion is #25's job, and it cannot fuse numbers whose meaning it has to guess.
 *
 * What is deliberately absent: `pathHints` filtering (§9 records that `vec0` rejects a KNN query
 * restricted by a join, so filtering is an over-fetch and post-filter — `../search/retrieval.ts` owns
 * that ladder, and this layer stays a search), per-file caps (#25), and any graph (#9: a parse, not a
 * schema).
 */

/** One chunk as the indexer (#22) hands it over. `key` is stable across re-indexing. */
export interface ChunkRecord {
  /** `path:start:end` — the indexer's identity for a chunk, so a re-embed replaces rather than adds. */
  readonly key: string;
  readonly path: string;
  /** Offset of the first code unit, as in `Chunk`. */
  readonly start: number;
  readonly end: number;
  /** 1-based line of the first character. */
  readonly startLine: number;
  /** 1-based line of the last character. */
  readonly endLine: number;
  readonly text: string;
  /** Embedding of `text`; its length must be the store's dimension. */
  readonly vector: readonly number[];
}

/** A result, with enough to locate it. No text: the caller reads the file it already indexed. */
export interface SearchHit {
  readonly key: string;
  readonly path: string;
  /** Byte offsets within the file. */
  readonly start: number;
  readonly end: number;
  /** 1-based lines, so a hit can be shown without reading the file. */
  readonly startLine: number;
  readonly endLine: number;
  /** Cosine similarity for a vector search, `-bm25` for a keyword search. Bigger is better in both. */
  readonly score: number;
}

export interface StoreOptions {
  /** Vector length, fixed for the life of the store. */
  readonly dimension: number;
}

export interface Store {
  readonly dimension: number;
  /** Insert or replace by `key`. One transaction, so a crash cannot leave half a chunk behind. */
  upsert(records: readonly ChunkRecord[]): void;
  /** Remove every chunk of one file; returns how many rows went. */
  deletePath(path: string): number;
  /** Nearest neighbours by cosine similarity. `k` results at most. */
  vectorSearch(vector: readonly number[], k: number): SearchHit[];
  /** Full-text search over chunk text, `k` results at most. An empty query returns nothing. */
  keywordSearch(query: string, k: number): SearchHit[];
  count(): number;
  close(): void;
}

export { StoreError, type StoreErrorCode } from "./errors.js";

/**
 * Open (or create) a store at `path`.
 *
 * Async because the extension is loaded on demand: a pi extension should start without paying for a
 * native module it may never use, and `sqlite-vec` is loaded by dynamic import inside the backend.
 */
export async function openStore(
  path: string,
  options: StoreOptions,
): Promise<Store> {
  // The one import of a backend in the tree. Everything above this line is backend-free.
  const { openSqliteVecStore } = await import("./sqlite-vec.js");
  return openSqliteVecStore(path, options);
}
