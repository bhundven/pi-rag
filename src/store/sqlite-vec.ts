/**
 * The `sqlite-vec` backend: `node:sqlite` plus the `vec0` extension and FTS5, in one file.
 *
 * `docs/SPEC.md` §9 chose it by measurement, and this file is the shape the measurement ran against in
 * `scripts/bench-store.mts` — `DatabaseSync(path, { allowExtension: true })`, `vec.load(db)`,
 * `vec0(embedding float[N])`, FTS5 for the keyword leg. Imported only by `./index.js`.
 *
 * Four details that are not obvious and would each produce a plausible wrong answer:
 *
 * 1. **Vectors are normalised before they reach `vec0`.** `vec0` defaults to L2 distance while the
 *    ranking is cosine; for unit vectors the ordering is the same, and `1 - d²/2` recovers the cosine
 *    exactly. Storing the raw vector and calling `1 - distance` a cosine would be off by a square.
 * 2. **`vec0` needs `BigInt` rowids, a byte buffer, and the `k = ?` form when joined.** `node:sqlite`
 *    sends numbers as floats, so a plain number binds as a float and `vec0` rejects it; and a KNN query
 *    that joins another table rejects `LIMIT` — *"A LIMIT or 'k = ?' constraint is required"*, which is
 *    the cost §9 recorded. `k = ?` with a join is the form that works, measured. The bench hit the
 *    first of these; the tests hit the second.
 * 3. **A `vec0` row cannot be updated in place.** Replacing a chunk deletes its vector and keyword
 *    rows and inserts them again, in one transaction, so a crash cannot keep a vector with no text.
 * 4. **An empty FTS5 `MATCH` is a syntax error, not no results.** A query with no word characters
 *    returns nothing rather than letting SQLite throw on `''`.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import type { ChunkRecord, SearchHit, Store, StoreOptions } from "./index.js";
import { StoreError } from "./errors.js";

/** Word characters only, OR-joined: `fts5` treats punctuation as operators. The bench's rule. */
function ftsQuery(text: string): string {
  return (text.match(/[\p{L}\p{N}_]+/gu) ?? []).join(" OR ");
}

function stringField(
  row: Record<string, SQLOutputValue>,
  name: string,
): string {
  const value = row[name];
  if (typeof value !== "string") {
    throw new StoreError(
      "not-a-store",
      `column ${name} is not text (${typeof value})`,
      "the file was written by another schema; delete the store and re-index",
    );
  }
  return value;
}

function numberField(
  row: Record<string, SQLOutputValue>,
  name: string,
): number {
  const value = row[name];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new StoreError(
    "not-a-store",
    `column ${name} is not a number (${typeof value})`,
    "the file was written by another schema; delete the store and re-index",
  );
}

/** Unit vector, or a named error: a zero vector has no direction and no cosine. */
function normalise(vector: readonly number[], dimension: number): Float32Array {
  if (vector.length !== dimension) {
    throw new StoreError(
      "dimension-mismatch",
      `vector has ${vector.length} values, the store holds ${dimension}`,
      "the embedder answered with a different size than the store was built for; check embed.dimension",
    );
  }
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) {
    throw new RangeError("refusing a zero vector: it has no direction to rank");
  }
  return Float32Array.from(vector, (value) => value / norm);
}

/** `vec0` binds a float32 blob; `node:sqlite` binds a `Uint8Array` as bytes. */
function vectorBytes(vector: readonly number[], dimension: number): Uint8Array {
  return new Uint8Array(normalise(vector, dimension).buffer);
}

export async function openSqliteVecStore(
  path: string,
  options: StoreOptions,
): Promise<Store> {
  const { dimension } = options;
  if (!Number.isInteger(dimension) || dimension < 1) {
    throw new RangeError(
      `dimension must be an integer >= 1, got ${String(dimension)}`,
    );
  }

  let sqliteVec: typeof import("sqlite-vec");
  try {
    sqliteVec = await import("sqlite-vec");
  } catch (error) {
    throw new StoreError(
      "extension-missing",
      `sqlite-vec could not be imported: ${error instanceof Error ? error.message : String(error)}`,
      "it is a dependency of this package; run `npm ci` and check that the platform package `sqlite-vec-*` installed",
    );
  }

  // A store is a file, and its directory is part of the default path (`<root>/.pi/pi-rag/store.db`):
  // making the caller create it would mean every caller knows the convention.
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { allowExtension: true });
  try {
    sqliteVec.load(db);
  } catch (error) {
    db.close();
    throw new StoreError(
      "extension-missing",
      `vec0 did not load: ${error instanceof Error ? error.message : String(error)}`,
      `no binary at ${sqliteVec.getLoadablePath()} — an install that skipped optional dependencies has none`,
    );
  }

  // Schema. `IF NOT EXISTS` everywhere, so opening an existing store is a no-op and creating one is
  // the same code path — two paths here would be two chances to disagree.
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL,
      start INTEGER NOT NULL,
      end INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chunks_by_path ON chunks(path);
    CREATE VIRTUAL TABLE IF NOT EXISTS vec USING vec0(embedding float[${dimension}]);
    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text);
  `);

  const meta = db
    .prepare("SELECT value FROM meta WHERE key = 'dimension'")
    .get();
  if (meta === undefined) {
    // A file with rows but no recorded dimension was not written by this module.
    const existing = db.prepare("SELECT COUNT(*) AS n FROM chunks").get();
    if (existing !== undefined && numberField(existing, "n") > 0) {
      db.close();
      throw new StoreError(
        "not-a-store",
        "chunks exist but no dimension is recorded",
        "this file was not written by this store; point the configuration at another path",
      );
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('dimension', ?)").run(
      String(dimension),
    );
  } else if (Number(stringField(meta, "value")) !== dimension) {
    db.close();
    throw new StoreError(
      "dimension-mismatch",
      `store holds ${stringField(meta, "value")}-dimensional vectors, opened with ${dimension}`,
      "a second model writing into an index built for another produces vectors that cannot be compared; rebuild the index or fix embed.dimension",
    );
  }

  const selectId = db.prepare("SELECT id FROM chunks WHERE key = ?");
  const insertChunk = db.prepare(
    "INSERT INTO chunks (key, path, start, end, start_line, end_line, text) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const deleteChunk = db.prepare("DELETE FROM chunks WHERE id = ?");
  const insertVector = db.prepare(
    "INSERT INTO vec (rowid, embedding) VALUES (?, ?)",
  );
  const deleteVector = db.prepare("DELETE FROM vec WHERE rowid = ?");
  const insertKeyword = db.prepare(
    "INSERT INTO fts (rowid, text) VALUES (?, ?)",
  );
  const deleteKeyword = db.prepare("DELETE FROM fts WHERE rowid = ?");
  const selectIdsByPath = db.prepare("SELECT id FROM chunks WHERE path = ?");
  const countRows = db.prepare("SELECT COUNT(*) AS n FROM chunks");
  const vectorKnn = db.prepare(
    `SELECT c.key AS key, c.path AS path, c.start AS start, c.end AS end,
            c.start_line AS start_line, c.end_line AS end_line, v.distance AS distance
       FROM vec v JOIN chunks c ON c.id = v.rowid
      WHERE v.embedding MATCH ? AND k = ? ORDER BY v.distance`,
  );
  const keywordRank = db.prepare(
    `SELECT c.key AS key, c.path AS path, c.start AS start, c.end AS end,
            c.start_line AS start_line, c.end_line AS end_line, bm25(fts) AS rank
       FROM fts JOIN chunks c ON c.id = fts.rowid
      WHERE fts MATCH ? ORDER BY rank LIMIT ?`,
  );

  const hit = (
    row: Record<string, SQLOutputValue>,
    score: number,
  ): SearchHit => ({
    key: stringField(row, "key"),
    path: stringField(row, "path"),
    start: numberField(row, "start"),
    end: numberField(row, "end"),
    startLine: numberField(row, "start_line"),
    endLine: numberField(row, "end_line"),
    score,
  });

  const removeRow = (id: number | bigint): void => {
    const rowid = BigInt(id);
    deleteVector.run(rowid);
    deleteKeyword.run(rowid);
    deleteChunk.run(rowid);
  };

  const transaction = (work: () => void): void => {
    db.exec("BEGIN");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  return {
    dimension,
    upsert(records: readonly ChunkRecord[]): void {
      if (records.length === 0) return;
      transaction(() => {
        for (const record of records) {
          const bytes = vectorBytes(record.vector, dimension);
          const existing = selectId.get(record.key);
          if (existing !== undefined) removeRow(numberField(existing, "id"));
          const inserted = insertChunk.run(
            record.key,
            record.path,
            record.start,
            record.end,
            record.startLine,
            record.endLine,
            record.text,
          );
          const rowid = BigInt(inserted.lastInsertRowid);
          insertVector.run(rowid, bytes);
          insertKeyword.run(rowid, record.text);
        }
      });
    },
    deletePath(filePath: string): number {
      const ids = selectIdsByPath
        .all(filePath)
        .map((row) => numberField(row, "id"));
      if (ids.length === 0) return 0;
      transaction(() => {
        for (const id of ids) removeRow(id);
      });
      return ids.length;
    },
    vectorSearch(vector: readonly number[], k: number): SearchHit[] {
      if (k < 1) return [];
      const rows = vectorKnn.all(vectorBytes(vector, dimension), k);
      return rows.map((row) => {
        // Cosine from L2 distance on unit vectors: d² = 2 - 2cos.
        const distance = numberField(row, "distance");
        const cosine = 1 - (distance * distance) / 2;
        return hit(row, Math.max(-1, Math.min(1, cosine)));
      });
    },
    keywordSearch(query: string, k: number): SearchHit[] {
      if (k < 1) return [];
      const match = ftsQuery(query);
      if (match === "") return [];
      return keywordRank
        .all(match, k)
        .map((row) => hit(row, -numberField(row, "rank")));
    },
    count(): number {
      const row = countRows.get();
      return row === undefined ? 0 : numberField(row, "n");
    },
    close(): void {
      db.close();
    },
  };
}
