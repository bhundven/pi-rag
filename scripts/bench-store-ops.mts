/// <reference types="node" />
/**
 * Operational cost for the store candidates — `docs/SPEC.md` §9's fifth criterion.
 *
 * Three questions latency tables cannot answer:
 *
 * 1. **Crash safety.** A developer kills the indexer. Afterwards, is the store
 *    intact, empty, or half-written — and does it *say so*?
 * 2. **Read while indexing.** Can a search run during a pass, or does the user
 *    lose the ability to search exactly when the index is being rebuilt?
 * 3. **Filtering.** `pathHints`/`languageHints`/`fileExtensions` (§5) — can the
 *    store restrict the search, or must every hit be fetched and discarded?
 *
 * The vectors are synthetic: these are structural questions, so the embedder is
 * irrelevant and the run needs no endpoint.
 *
 * The three rejected candidates are not dependencies; install them on demand, as `bench-store.mts`
 * says, or their observations report the missing package.
 */
/* eslint-disable no-await-in-loop -- writes are sequential by design: the crash
   test needs the kill to land mid-pass, and parallel writes would defeat it. */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const DIM = 64;
const ROWS = 2000;
const ROOT = process.env["OPS_DIR"] ?? "/tmp/pi-rag-ops";
const CHILD = process.env["OPS_CHILD"] === "1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readId(row: unknown): number {
  if (!isRecord(row)) throw new Error("row is not an object");
  const id = row["id"];
  if (typeof id !== "number" && typeof id !== "bigint") throw new Error("row has no numeric id");
  return Number(id);
}

function isStoreName(value: string): value is StoreName {
  return Object.hasOwn(STORES, value);
}

function vector(seed: number): number[] {
  const values: number[] = [];
  let state = seed + 1;
  for (let index = 0; index < DIM; index += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    values.push(state / 2147483648 - 0.5);
  }
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  return values.map((value) => value / norm);
}

const rows = Array.from({ length: ROWS }, (_, index) => ({
  id: index + 1,
  path: index % 2 === 0 ? `src/code/file-${index}.ts` : `docs/prose/file-${index}.md`,
  text: `row ${index} describing chunk ${index}`,
  vector: vector(index),
}));

/**
 * What a store has to answer for these three questions, and nothing else. Stated once so
 * `search`/`filtered` return `number[]` at every call site instead of a per-candidate `any[]`.
 */
interface OpsStore {
  write(from: number, to: number): Promise<void>;
  count(): Promise<number>;
  search(query: number[], k: number): Promise<number[]>;
  filtered(query: number[], k: number, prefix: string): Promise<number[]>;
  close(): Promise<void>;
}

/** Each entry knows how to build itself, so a child process can do the writing. */
const STORES = {
  "sqlite-vec": async (dir: string) => {
    const { DatabaseSync } = await import("node:sqlite");
    const vec = await import("sqlite-vec");
    const db = new DatabaseSync(join(dir, "store.db"), { allowExtension: true });
    vec.load(db);
    db.exec("CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, text TEXT)");
    db.exec(`CREATE VIRTUAL TABLE vec USING vec0(embedding float[${DIM}])`);
    return {
      write: async (from: number, to: number) => {
        db.exec("BEGIN");
        const insertChunk = db.prepare("INSERT INTO chunks(id, path, text) VALUES (?, ?, ?)");
        const insertVec = db.prepare("INSERT INTO vec(rowid, embedding) VALUES (?, ?)");
        for (const row of rows.slice(from, to)) {
          insertChunk.run(row.id, row.path, row.text);
          insertVec.run(BigInt(row.id), new Uint8Array(Float32Array.from(row.vector).buffer));
        }
        db.exec("COMMIT");
      },
      count: async () => readNumber(db.prepare("SELECT count(*) AS n FROM chunks").get()),
      search: async (query: number[], k: number) => {
        const found = db
          .prepare("SELECT rowid AS id FROM vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?")
          .all(new Uint8Array(Float32Array.from(query).buffer), k);
        return found.map((row) => readId(row));
      },
      filtered: async (query: number[], k: number, prefix: string) => {
        // vec0 requires the KNN to be a plain LIMIT query — "A LIMIT or 'k = ?'
        // constraint is required" otherwise — so filtering is a post-filter and a
        // filtered search can legitimately return fewer than k hits.
        const found = db
          .prepare("SELECT rowid AS id FROM vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?")
          .all(new Uint8Array(Float32Array.from(query).buffer), k * 50);
        const ids = found.map((row) => readId(row));
        const allowed = new Set(
          db
            .prepare(`SELECT id FROM chunks WHERE path LIKE ? AND id IN (${ids.map(() => "?").join(",") || "NULL"})`)
            .all(`${prefix}%`, ...ids)
            .map((row) => readId(row)),
        );
        return ids.filter((id) => allowed.has(id)).slice(0, k);
      },
      close: async () => db.close(),
    };
  },

  lancedb: async (dir: string) => {
    const lancedb = await import("@lancedb/lancedb");
    const db = await lancedb.connect(dir);
    let table: Awaited<ReturnType<typeof db.createTable>> | undefined;
    return {
      write: async (from: number, to: number) => {
        const batch = rows.slice(from, to).map((row) => ({ id: row.id, path: row.path, text: row.text, vector: row.vector }));
        table = table === undefined ? await db.createTable("chunks", batch) : (await table.add(batch), table);
      },
      count: async () => (table === undefined ? 0 : await table.countRows()),
      search: async (query: number[], k: number) => {
        const hits = (await table?.search(query).limit(k).toArray()) ?? [];
        return hits.map((hit: unknown) => readId(hit));
      },
      filtered: async (query: number[], k: number, prefix: string) => {
        const hits = (await table?.search(query).where(`path LIKE '${prefix}%'`).limit(k).toArray()) ?? [];
        return hits.map((hit: unknown) => readId(hit));
      },
      close: async () => {},
    };
  },
} as const satisfies Record<string, (dir: string) => Promise<OpsStore>>;

type StoreName = keyof typeof STORES;

/** Reopen what is on disk *without* creating anything, which is the crash test. */
const REOPEN = {
  "sqlite-vec": async (dir: string) => {
    const { DatabaseSync } = await import("node:sqlite");
    const vec = await import("sqlite-vec");
    const db = new DatabaseSync(join(dir, "store.db"), { allowExtension: true });
    vec.load(db);
    return {
      count: () => readNumber(db.prepare("SELECT count(*) AS n FROM chunks").get()),
      searchable: () => {
        const hits = db
          .prepare("SELECT rowid FROM vec WHERE embedding MATCH ? ORDER BY distance LIMIT 3")
          .all(new Uint8Array(Float32Array.from(vector(1)).buffer));
        return hits.length;
      },
      close: async () => db.close(),
    };
  },
  lancedb: async (dir: string) => {
    const lancedb = await import("@lancedb/lancedb");
    const db = await lancedb.connect(dir);
    const table = await db.openTable("chunks");
    return {
      count: async () => await table.countRows(),
      searchable: async () => {
        const hits = await table.search(vector(1)).limit(3).toArray();
        return hits.length;
      },
      close: async () => {},
    };
  },
} as const;

function readNumber(row: unknown): number {
  if (!isRecord(row)) throw new Error("row is not an object");
  const value = row["n"];
  if (typeof value !== "number" && typeof value !== "bigint") throw new Error("no numeric count");
  return Number(value);
}

function report(line: string): void {
  // Machine-readable so the parent can parse one line per finding.
  process.stdout.write(`${line}\n`);
}

async function child(kind: string, dir: string): Promise<void> {
  if (!isStoreName(kind)) throw new Error(`unknown store ${kind}`);
  const store = await STORES[kind](dir);
  // Commit in small batches so a kill lands mid-pass rather than before or after.
  for (let from = 0; from < ROWS; from += 50) {
    await store.write(from, Math.min(from + 50, ROWS));
    if (from >= 200) report("child: reached 200 rows, waiting to be killed");
    if (from >= 200) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  report("child: finished before being killed");
}

/** Kill a writer mid-pass, then reopen and see what is actually there. */
async function crashSafety(kind: StoreName): Promise<string> {
  const dir = join(ROOT, `crash-${kind}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const childProcess = spawnSync(
    process.execPath,
    ["--experimental-strip-types", new URL(import.meta.url).pathname],
    { env: { ...process.env, OPS_CHILD: "1", OPS_STORE: kind, OPS_DIR: dir }, timeout: 4000, encoding: "utf8" },
  );
  const killed = childProcess.error !== undefined || childProcess.status === null;
  // What actually survived, and is it still usable? Declared without a value: the try and the catch both
  // assign it, so an initial "unreadable" was a value nothing could read (#4).
  let survived: string;
  try {
    const store = await REOPEN[kind](dir);
    const count = await store.count();
    const searchable = await store.searchable();
    survived = `${count} rows kept, ${searchable} searchable`;
    await store.close();
  } catch (error) {
    survived = `reopen failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
  }
  return `${killed ? "killed mid-pass" : `child exited ${childProcess.status}`}; ${survived}`;
}

/** Can a reader work while a writer is committing? */
async function readDuringWrite(kind: StoreName): Promise<string> {
  const dir = join(ROOT, `rw-${kind}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const store = await STORES[kind](dir);
  await store.write(0, 100);
  let reads = 0;
  let failures = 0;
  let worst = 0;
  const writer = (async () => {
    for (let from = 100; from < 700; from += 50) {
      await store.write(from, Math.min(from + 50, ROWS));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  const reader = (async () => {
    while (true) {
      const done = await Promise.race([
        writer.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
      ]);
      const started = process.hrtime.bigint();
      try {
        await store.search(vector(1), 5);
        reads += 1;
        worst = Math.max(worst, Number(process.hrtime.bigint() - started) / 1e6);
      } catch {
        failures += 1;
      }
      if (done) return;
    }
  })();
  await Promise.all([writer, reader]);
  await store.close();
  return `${reads} reads during the pass, ${failures} failed, slowest ${worst.toFixed(1)} ms`;
}

/** Does the store restrict the search, or must callers filter results? */
async function filtering(kind: StoreName): Promise<string> {
  const dir = join(ROOT, `filter-${kind}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // Annotated because `STORES[kind]` is a union of two concrete functions, so the call returns a union
  // of two object types and `filtered`'s parameter is contextually `any`.
  const store: OpsStore = await STORES[kind](dir);
  await store.write(0, ROWS);
  const started = process.hrtime.bigint();
  const hits = await store.filtered(vector(7), 10, "src/");
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  const expected = new Set(rows.filter((row) => row.path.startsWith("src/")).map((row) => row.id));
  const wrong = hits.filter((id) => !expected.has(id)).length;
  await store.close();
  return `${hits.length} hits in ${elapsed.toFixed(1)} ms, ${wrong} outside the filter`;
}

async function main(): Promise<void> {
  if (CHILD) {
    await child(process.env["OPS_STORE"] ?? "", process.env["OPS_DIR"] ?? "");
    return;
  }
  const kinds = (process.env["OPS_STORES"] ?? "sqlite-vec,lancedb")
    .split(",")
    .filter(isStoreName);
  for (const kind of kinds) {
    report(`store ${kind}`);
    report(`crash  ${await crashSafety(kind)}`);
    try {
      report(`read-write  ${await readDuringWrite(kind)}`);
      report(`filter  ${await filtering(kind)}`);
    } catch (error) {
      report(`read-write/filter  failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
}

await main();
