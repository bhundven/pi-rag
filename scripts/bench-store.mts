/// <reference types="node" />
/**
 * `bench:store` — the store evaluation from `docs/SPEC.md` §9.
 *
 * The question is not "which store is fastest" but "is the incumbent still the
 * right choice". LanceDB is the one to beat; it is measured on exactly the same
 * corpus, golden set and vectors as the challengers, and if it wins it wins on
 * numbers rather than on having been there first.
 *
 * Measured per candidate: index time, bytes on disk, vector-query latency,
 * keyword-query latency where the store has a keyword leg, and recall@3/@5 and
 * MRR against `bench/golden/pi-rag.json` — the store must not change what comes
 * back, only how fast.
 *
 * **Vectors are L2-normalised here, before they reach any store.** sqlite-vec's
 * `vec0` defaults to L2 while LanceDB and Turso are asked for cosine; on
 * normalised vectors those agree, so the comparison measures the stores rather
 * than the metrics. Saying it out loud matters more than the code: a store
 * comparison that silently compares two different distance functions is the
 * same class of mistake as a bench that indexes its own answer key.
 *
 * **The rejected candidates are not dependencies.** They stay in this file so the comparison can be
 * re-run — §9 names the condition that would reopen the decision — but `@lancedb/lancedb`,
 * `@libsql/client` and `@tursodatabase/database` are installed on demand: ~1 GB is not a cost every
 * clone should pay for a decided comparison. A candidate whose package is absent reports that in its
 * own row and `sqlite-vec` still measures, so a missing package degrades one line, not the run:
 *
 *   npm i --no-save @lancedb/lancedb@0.42.1 @libsql/client@0.18.0 @tursodatabase/database@0.8.4
 *
 * Usage: npm run bench:store -- [--update-baseline]
 */
/* eslint-disable no-await-in-loop -- inserts and queries are sequential by design:
   this measures store cost, and Promise.all would measure the event loop instead. */
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveConfig } from "../dist/config/index.js";
import { chunkOptionsFrom } from "../dist/chunk/index.js";
import { corpusOptionsFrom } from "../dist/corpus/index.js";
import { embeddingsClientFrom } from "../dist/embed/index.js";
import {
  buildCorpus,
  environment,
  metricsFor,
  osRelease,
  readGolden,
  reciprocalRank,
  startGpuSampler,
  type GoldenSet,
  type Metrics,
} from "./bench-retrieval.mts";

interface StoreRow {
  id: number;
  path: string;
  text: string;
  vector: number[];
}

interface Hit {
  id: number;
  score: number;
}

interface Store {
  write(rows: readonly StoreRow[], dimension: number): Promise<void>;
  vector(query: readonly number[], k: number): Promise<Hit[]>;
  keyword?(query: string, k: number): Promise<Hit[]>;
  close(): Promise<void>;
}

interface Candidate {
  name: string;
  open(dir: string): Promise<Store>;
}

const K = 10;
const RRF_K = 60;

/** Unit length, so L2 and cosine rank identically for every store. */
function normalise(vector: readonly number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm === 0 ? [...vector] : vector.map((value) => value / norm);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A row from any of these drivers, narrowed once instead of asserted six times. */
function readHit(row: unknown, score: (record: Record<string, unknown>) => number): Hit {
  if (!isRecord(row)) throw new Error(`unexpected row: ${JSON.stringify(row)}`);
  const id = row["id"];
  if (typeof id !== "number" && typeof id !== "bigint") throw new Error("row has no numeric id");
  return { id: Number(id), score: score(row) };
}

function numberOf(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number") throw new Error(`row column ${key} is not a number: ${String(value)}`);
  return value;
}

/**
 * A FTS5 query built from the words of the user's text.
 *
 * Passing prose straight to `MATCH` is a syntax error the moment a question ends
 * in "?" — FTS5 parses its argument as a query language. An OR of the words is
 * what a keyword leg means anyway.
 */
function ftsQuery(text: string): string {
  return (text.match(/[\p{L}\p{N}_]+/gu) ?? []).join(" OR ");
}

function bytesOnDisk(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += bytesOnDisk(path);
    else if (entry.isFile()) total += statSync(path).size;
  }
  return total;
}

/** LanceDB — the incumbent, with FTS as its keyword leg when indexable. */
const lancedb: Candidate = {
  name: process.env["LANCEDB_ANN"] === "0" ? "lancedb-flat" : "lancedb-ivf",
  async open(dir) {
    const lancedbModule = await import("@lancedb/lancedb");
    const db = await lancedbModule.connect(dir);
    let table: Awaited<ReturnType<typeof db.createTable>> | undefined;
    let keywordSupported = true;
    return {
      async write(rows) {
        table = await db.createTable(
          "chunks",
          rows.map((row) => ({ id: row.id, path: row.path, text: row.text, vector: row.vector })),
        );
        // Two questions need two rows. With its ANN index, LanceDB answers "what do
        // I get if I ship it". Without one it does the same exact scan as
        // sqlite-vec, which isolates the store from the approximation — and shows
        // what the ANN costs in recall as well as what it saves in time.
        // LANCEDB_ANN=0 measures the flat variant.
        if (process.env["LANCEDB_ANN"] !== "0") {
          await table.createIndex("vector", {
            config: lancedbModule.Index.ivfPq({ metricType: "cosine" }),
          });
        }
        try {
          await table.createIndex("text", { config: lancedbModule.Index.fts() });
        } catch {
          keywordSupported = false;
        }
      },
      async vector(query, k) {
        const hits = (await table?.search(query).limit(k).toArray()) ?? [];
        // `unknown`, because the module cannot be resolved here so its surface is `any`; `readHit` is
        // what knows the shape, and it narrows before reading a field.
        return hits.map((hit: unknown) => readHit(hit, (row) => 1 - numberOf(row, "_distance")));
      },
      // Always a function, never a conditional spread: the flag is only known after `write()` has run, so
      // a spread here is decided before it can change — CodeQL proved the condition constant and was right
      // (#3). A store whose full-text index failed now throws at the call, where the report names it.
      // `numberOf` for the score, as the vector path uses: a hit without a numeric score is a store bug
      // worth naming rather than a silent 0 that looks like a weak match (`#84`).
      async keyword(query: string, k: number): Promise<Hit[]> {
        if (!keywordSupported)
          throw new Error("full-text index unavailable: creating it failed");
        const hits = (await table?.search(query, "fts").limit(k).toArray()) ?? [];
        return hits.map((hit: unknown) => readHit(hit, (row) => numberOf(row, "_score")));
      },
      async close() {},
    };
  },
};

/** sqlite-vec over Node's built-in SQLite; FTS5 gives it a keyword leg for free. */
const sqliteVec: Candidate = {
  name: "sqlite-vec",
  async open(dir) {
    const { DatabaseSync } = await import("node:sqlite");
    const vec = await import("sqlite-vec");
    const db = new DatabaseSync(join(dir, "store.db"), { allowExtension: true });
    vec.load(db);
    return {
      async write(rows, dimension) {
        db.exec("CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, text TEXT)");
        db.exec(`CREATE VIRTUAL TABLE vec USING vec0(embedding float[${dimension}])`);
        db.exec("CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, text)");
        db.exec("BEGIN");
        const insertChunk = db.prepare("INSERT INTO chunks(id, path, text) VALUES (?, ?, ?)");
        const insertVec = db.prepare("INSERT INTO vec(rowid, embedding) VALUES (?, ?)");
        const insertFts = db.prepare("INSERT INTO fts(id, text) VALUES (?, ?)");
        for (const row of rows) {
          insertChunk.run(row.id, row.path, row.text);
          // vec0 requires integer rowids, and node:sqlite sends numbers as floats.
          insertVec.run(BigInt(row.id), new Uint8Array(Float32Array.from(row.vector).buffer));
          insertFts.run(row.id, row.text);
        }
        db.exec("COMMIT");
      },
      async vector(query, k) {
        const rows = db
          .prepare("SELECT rowid AS id, distance FROM vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?")
          .all(new Uint8Array(Float32Array.from(query).buffer), k);
        return rows.map((row) => readHit(row, (record) => 1 - numberOf(record, "distance")));
      },
      async keyword(query, k) {
        const match = ftsQuery(query);
        if (match === "") return [];
        const rows = db
          .prepare("SELECT id, bm25(fts) AS rank FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?")
          .all(match, k);
        return rows.map((row) => readHit(row, (record) => -numberOf(record, "rank")));
      },
      async close() {
        db.close();
      },
    };
  },
};

/** Turso — SQLite-compatible with a DiskANN index and FTS5 as the keyword leg. */
const turso: Candidate = {
  name: "turso-0.8.4 (no vector support — see libsql)",
  async open(dir) {
    const { connect } = await import("@tursodatabase/database");
    const db = await connect(join(dir, "store.db"));
    return {
      async write(rows, dimension) {
        await db.exec(
          `CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, text TEXT, embedding F32_BLOB(${dimension}))`,
        );
        await db.exec("CREATE INDEX chunks_vec ON chunks(libsql_vector_idx(embedding, 'metric=cosine'))");
        await db.exec("CREATE VIRTUAL TABLE fts USING fts5(path, text)");
        const insert = db.prepare("INSERT INTO chunks(id, path, text, embedding) VALUES (?, ?, ?, vector32(?))");
        const insertFts = db.prepare("INSERT INTO fts(rowid, path, text) VALUES (?, ?, ?)");
        // Sequential on purpose: this measures write cost, and parallel inserts
        // would measure the event loop instead.
        for (const row of rows) {
          /* eslint-disable-next-line no-await-in-loop */
          await insert.run(row.id, row.path, row.text, JSON.stringify(row.vector));
          /* eslint-disable-next-line no-await-in-loop */
          await insertFts.run(row.id, row.path, row.text);
        }
      },
      async vector(query, k) {
        const rows = await db
          .prepare(
            "SELECT c.id AS id FROM vector_top_k('chunks_vec', vector32(?), ?) v JOIN chunks c ON c.id = v.id",
          )
          .all(JSON.stringify(query), k);
        // vector_top_k does not return distances; order is what recall needs.
        return rows.map((row: unknown, position: number) => readHit(row, () => -position));
      },
      async keyword(query, k) {
        const rows = await db
          .prepare("SELECT id, bm25(fts) AS rank FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?")
          .all(query, k);
        return rows.map((row: unknown) => readHit(row, (record) => -numberOf(record, "rank")));
      },
      async close() {
        await db.close();
      },
    };
  },
};

/** libSQL — DiskANN via `libsql_vector_idx`, FTS5 for the keyword leg. */
const libsql: Candidate = {
  name: "libsql",
  async open(dir) {
    const { createClient } = await import("@libsql/client");
    const db = createClient({ url: `file:${join(dir, "store.db")}` });
    return {
      async write(rows, dimension) {
        await db.execute(
          `CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, text TEXT, embedding F32_BLOB(${dimension}))`,
        );
        await db.execute("CREATE INDEX chunks_vec ON chunks(libsql_vector_idx(embedding))");
        await db.execute("CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, text)");
        for (const row of rows) {
          await db.execute({
            sql: "INSERT INTO chunks(id, path, text, embedding) VALUES (?, ?, ?, vector32(?))",
            args: [row.id, row.path, row.text, JSON.stringify(row.vector)],
          });
          await db.execute({ sql: "INSERT INTO fts(id, text) VALUES (?, ?)", args: [row.id, row.text] });
        }
      },
      async vector(query, k) {
        const result = await db.execute({
          sql: "SELECT c.id AS id FROM vector_top_k('chunks_vec', vector32(?), ?) v JOIN chunks c ON c.id = v.id",
          args: [JSON.stringify(query), k],
        });
        return result.rows.map((row: unknown, position: number) => readHit(row, () => -position));
      },
      async keyword(query, k) {
        const match = ftsQuery(query);
        if (match === "") return [];
        const result = await db.execute({
          sql: "SELECT id, bm25(fts) AS rank FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?",
          args: [match, k],
        });
        return result.rows.map((row: unknown) => readHit(row, (record) => -numberOf(record, "rank")));
      },
      async close() {
        db.close();
      },
    };
  },
};

const CANDIDATES: readonly Candidate[] = [lancedb, sqliteVec, libsql, turso];

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
}

/** Reciprocal rank fusion over the two legs, as `src/search/fusion.ts` does it. */
function fuse(legs: readonly (readonly Hit[])[], k: number): Hit[] {
  const scores = new Map<number, number>();
  for (const leg of legs) {
    for (const [rank, hit] of leg.entries()) {
      scores.set(hit.id, (scores.get(hit.id) ?? 0) + 1 / (RRF_K + rank + 1));
    }
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .toSorted((left, right) => right.score - left.score)
    .slice(0, k);
}

interface CandidateResult {
  store: string;
  indexMs: number;
  diskBytes: number;
  vector: { p50: number; p95: number; metrics: Metrics };
  keyword: { p50: number; p95: number; metrics: Metrics } | "unsupported";
  fused: { metrics: Metrics } | "unsupported";
  error?: string;
}

async function measure(
  candidate: Candidate,
  rows: readonly StoreRow[],
  queries: readonly { text: string; expect: string[] }[],
  queryVectors: readonly (readonly number[])[],
  golden: GoldenSet,
  root: string,
): Promise<CandidateResult> {
  const dir = join(root, candidate.name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const store = await candidate.open(dir);
  const paths = new Map(rows.map((row) => [row.id, row.path]));

  const indexStart = process.hrtime.bigint();
  await store.write(rows, rows[0]?.vector.length ?? 0);
  const indexMs = Number(process.hrtime.bigint() - indexStart) / 1e6;
  const diskBytes = bytesOnDisk(dir);

  const vectorTimes: number[] = [];
  const keywordTimes: number[] = [];
  const vectorRanks: { path: string; score: number }[][] = [];
  const keywordRanks: { path: string; score: number }[][] = [];

  for (const [index, query] of queries.entries()) {
    const vectorStart = process.hrtime.bigint();
    const hits = await store.vector(queryVectors[index] ?? [], K);
    vectorTimes.push(Number(process.hrtime.bigint() - vectorStart) / 1e6);
    vectorRanks.push(hits.map((hit) => ({ path: paths.get(hit.id) ?? "?", score: hit.score })));

    if (store.keyword !== undefined) {
      const keywordStart = process.hrtime.bigint();
      const keywordHits = await store.keyword(query.text, K);
      keywordTimes.push(Number(process.hrtime.bigint() - keywordStart) / 1e6);
      keywordRanks.push(keywordHits.map((hit) => ({ path: paths.get(hit.id) ?? "?", score: hit.score })));
    }
  }

  const scoreLeg = (ranks: { path: string; score: number }[][]) =>
    metricsFor(
      ranks.map((ranked, index) => ({
        recall3: goldenRecall(ranked, queries[index]?.expect ?? [], 3),
        recall5: goldenRecall(ranked, queries[index]?.expect ?? [], 5),
        rr: reciprocalRank(ranked, queries[index]?.expect ?? []),
      })),
    );

  const vectorMetrics = scoreLeg(vectorRanks);
  const result: CandidateResult = {
    store: candidate.name,
    indexMs: Number(indexMs.toFixed(1)),
    diskBytes,
    vector: { p50: Number(percentile(vectorTimes, 0.5).toFixed(2)), p95: Number(percentile(vectorTimes, 0.95).toFixed(2)), metrics: vectorMetrics },
    keyword:
      store.keyword === undefined
        ? "unsupported"
        : {
            p50: Number(percentile(keywordTimes, 0.5).toFixed(2)),
            p95: Number(percentile(keywordTimes, 0.95).toFixed(2)),
            metrics: scoreLeg(keywordRanks),
          },
    fused: "unsupported",
  };

  if (store.keyword !== undefined) {
    const fusedRanks = queries.map((_, index) => {
      const vectorLeg = vectorRanks[index] ?? [];
      const keywordLeg = keywordRanks[index] ?? [];
      const fusedIds = fuse(
        [vectorLeg.map((hit, rank) => ({ id: rank, score: hit.score })), keywordLeg.map((hit, rank) => ({ id: rank, score: hit.score }))],
        K,
      );
      // `fuse` works on positions; map them back to paths through the two legs.
      const byPosition = [...vectorLeg, ...keywordLeg];
      return fusedIds.map((hit) => byPosition[hit.id] ?? { path: "?", score: 0 });
    });
    result.fused = { metrics: scoreLeg(fusedRanks) };
  }

  await store.close();
  return result;
}

function goldenRecall(ranked: readonly { path: string }[], expected: readonly string[], k: number): boolean {
  const top = new Set(ranked.slice(0, k).map((hit) => hit.path));
  return expected.some((path) => top.has(path));
}

async function main(): Promise<number> {
  const corpusRoot = process.env["BENCH_CORPUS"] ?? process.cwd();
  const storeRoot = process.env["STORE_DIR"] ?? "/tmp/pi-rag-stores";
  const golden = readGolden(process.env["BENCH_GOLDEN"] ?? join(corpusRoot, "bench/golden/pi-rag.json"));
  const config = resolveConfig({ env: environment() });
  const client = embeddingsClientFrom(config);

  const sampler = startGpuSampler();
  const started = Date.now();
  const { pieces } = buildCorpus({
    chunking: chunkOptionsFrom(config),
    corpus: corpusOptionsFrom(config),
  });
  const rows: StoreRow[] = [];
  const corpusVectors = (await client.embed(pieces.map((piece) => piece.text), "document")).vectors;
  for (const [index, piece] of pieces.entries()) {
    rows.push({ id: index + 1, path: piece.path, text: piece.text, vector: normalise(corpusVectors[index] ?? []) });
  }
  const queryVectors = (await client.embed(golden.queries.map((query) => query.query), "query")).vectors.map(normalise);
  const gpu = sampler.stop();

  process.stdout.write(
    `\nchunks ${rows.length}, queries ${golden.queries.length}, dimension ${rows[0]?.vector.length ?? 0}\n` +
      `os ${osRelease()}\n${gpu}\nmodel ${process.env["PI_RAG_EMBED_MODEL"] ?? "?"}\n\n`,
  );

  const queries = golden.queries.map((query) => ({ text: query.query, expect: query.expect }));
  const results: CandidateResult[] = [];
  for (const candidate of CANDIDATES) {
    process.stderr.write(`measuring ${candidate.name}…\n`);
    try {
      results.push(await measure(candidate, rows, queries, queryVectors, golden, storeRoot));
    } catch (error) {
      results.push({
        store: candidate.name,
        indexMs: 0,
        diskBytes: 0,
        vector: { p50: 0, p95: 0, metrics: { "recall@3": 0, "recall@5": 0, mrr: 0 } },
        keyword: "unsupported",
        fused: "unsupported",
        // `split` always yields a first line at runtime, but `[0]` is `string | undefined` to the checker.
        error: error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error),
      });
    }
  }

  const elapsed = Number(((Date.now() - started) / 1000).toFixed(1));
  const header =
    "| store | index ms | on disk | vector p50 | p95 | recall@3 | recall@5 | MRR | keyword p50 | RRF recall@5 |\n" +
    "|---|---|---|---|---|---|---|---|---|---|";
  const body = results.map((result) =>
    result.error === undefined
      ? `| ${result.store} | ${result.indexMs} | ${(result.diskBytes / 1048576).toFixed(1)} MB | ${result.vector.p50} ms | ${result.vector.p95} ms | ` +
        `${result.vector.metrics["recall@3"].toFixed(3)} | ${result.vector.metrics["recall@5"].toFixed(3)} | ${result.vector.metrics.mrr.toFixed(3)} | ` +
        `${typeof result.keyword === "string" ? "—" : `${result.keyword.p50} ms`} | ` +
        `${typeof result.fused === "string" ? "—" : result.fused.metrics["recall@5"].toFixed(3)} |`
      : `| ${result.store} | failed: ${result.error} | | | | | | | | |`,
  );
  process.stdout.write(`${header}\n${body.join("\n")}\n\n${elapsed}s total\n`);
  return 0;
}

try {
  process.exit(await main());
} catch (error) {
  process.stderr.write(`bench:store could not complete: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
