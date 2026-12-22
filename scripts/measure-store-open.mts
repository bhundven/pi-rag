/// <reference types="node" />
/**
 * What verifying the keyword index costs, and what opening a store per call costs (#24).
 *
 * Two decisions need a number rather than an opinion:
 *
 * 1. **Should `verifyKeywords` be on by default?** The row-count comparison is two aggregate queries;
 *    FTS5's own `integrity-check` is a pass over the index. If the second is cheap enough at a realistic
 *    corpus, a corrupt-but-same-size index stops being a silent possibility.
 * 2. **Should `search_semantic` keep a store handle for the session, or open one per call?** `docs/SPEC.md`
 *    §6's interactive budget is 1,348 ms, so the answer depends only on whether the open is visible
 *    against it.
 *
 * Synthetic vectors and no embedder: both questions are about the store, and neither touches a model.
 * Run it with `npm run build && node --experimental-strip-types scripts/measure-store-open.mts`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openStore, type ChunkRecord } from "../dist/index.js";

const DIMENSION = 64;
const SIZES = [500, 10_000];
const RUNS = 5;

function vector(seed: number): number[] {
  let state = seed + 1;
  const values: number[] = [];
  for (let index = 0; index < DIMENSION; index += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    values.push(state / 2147483648 - 0.5);
  }
  return values;
}

function rows(count: number): ChunkRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `src/file-${index}.ts:0:1`,
    path: `src/file-${index}.ts`,
    start: 0,
    end: 1,
    startLine: 1,
    endLine: 1,
    text: `chunk ${index} describes the freshness check and the keyword index`,
    // Synthetic rows: nothing here declares, and the timing being measured does not read it.
    declares: false,
    vector: vector(index),
  }));
}

/* eslint-disable no-await-in-loop -- every await in this file is a timing sample; overlapping them
   would measure contention instead of the operation being timed. */
/**
 * Median of `RUNS` timings, in ms, so one slow run does not become the number quoted.
 */
async function time(work: () => Promise<unknown>): Promise<number> {
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const started = process.hrtime.bigint();
    await work();
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  samples.sort((left, right) => left - right);
  return samples[Math.floor(RUNS / 2)] ?? 0;
}

function report(label: string, ms: number): void {
  console.log(`  ${label.padEnd(46)}${ms.toFixed(2).padStart(9)} ms`);
}

const dir = mkdtempSync(join(tmpdir(), "pi-rag-measure-open-"));
try {
  for (const size of SIZES) {
    const path = join(dir, `store-${String(size)}.db`);
    const writer = await openStore(path, { dimension: DIMENSION });
    writer.upsert(rows(size));
    writer.close();

    console.log(`\n${String(size)} chunks, ${String(DIMENSION)}-dimensional`);

    report(
      "open + schema + row-count check (first)",
      await time(async () =>
        (await openStore(path, { dimension: DIMENSION })).close(),
      ),
    );
    report(
      "reopen, row-count check only",
      await time(async () =>
        (await openStore(path, { dimension: DIMENSION })).close(),
      ),
    );
    report(
      "reopen with verifyKeywords (integrity-check)",
      await time(async () =>
        (
          await openStore(path, {
            dimension: DIMENSION,
            verifyKeywords: true,
          })
        ).close(),
      ),
    );

    // A repair costs the same as a rebuild: clear the keyword index the way damage would leave it.
    const damage = (): void => {
      const db = new DatabaseSync(path, { allowExtension: true });
      try {
        db.exec("DELETE FROM fts");
      } finally {
        db.close();
      }
    };
    report(
      "repair (rebuild keyword index from chunks)",
      await time(async () => {
        damage();
        const store = await openStore(path, { dimension: DIMENSION });
        const healthy = store.health();
        if (!healthy.repaired) throw new Error("the damage did not take");
        store.close();
      }),
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
