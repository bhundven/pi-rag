import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  StoreError,
  openStore,
  type ChunkRecord,
  type Store,
} from "../src/store/index.js";

/**
 * A real file in a throwaway directory: the store's whole point is that it persists, so an in-memory
 * stand-in would test a different component. No embedding endpoint is involved — a vector is written
 * as it would come from the client, which is what "works with no endpoint configured" means.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-rag-store-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const DIMENSION = 3;

function record(
  key: string,
  text: string,
  vector: readonly number[],
  path = "src/a.ts",
): ChunkRecord {
  return {
    key,
    path,
    start: 0,
    end: text.length,
    startLine: 1,
    endLine: 1,
    text,
    declares: false,
    vector,
  };
}

/**
 * A second connection to the same file, so a test can damage the keyword index the way reality would:
 * behind the store's back. The store never opens a file with its keyword index missing, so the only
 * honest way to test the repair is to break it from outside.
 */
function damageKeywordIndex(
  path: string,
  work: (db: DatabaseSync) => void,
): void {
  const db = new DatabaseSync(path, { allowExtension: true });
  try {
    work(db);
  } finally {
    db.close();
  }
}

describe("the store", () => {
  it("writes, ranks by cosine, and finds by keyword", async () => {
    const store = await openStore(join(dir, "store.db"), {
      dimension: DIMENSION,
    });
    store.upsert([
      record("a:0:5", "the parser reads tokens", [1, 0, 0]),
      record("b:0:5", "the chunker cuts files", [0, 1, 0]),
    ]);
    expect(store.count()).toBe(2);

    const nearest = store.vectorSearch([0.9, 0.1, 0], 2);
    expect(nearest[0]?.key).toBe("a:0:5");
    // Cosine of a unit vector with itself is 1; the query is normalised too, so this is close.
    expect(nearest[0]?.score).toBeGreaterThan(0.95);
    expect(nearest[1]?.key).toBe("b:0:5");

    const keyword = store.keywordSearch("chunker", 2);
    expect(keyword.map((hit) => hit.key)).toEqual(["b:0:5"]);
    store.close();
  });

  it("replaces a chunk with the same key instead of duplicating it", async () => {
    const store = await openStore(join(dir, "store.db"), {
      dimension: DIMENSION,
    });
    store.upsert([record("a:0:5", "first version", [1, 0, 0])]);
    store.upsert([record("a:0:5", "second version", [0, 1, 0])]);
    expect(store.count()).toBe(1);
    expect(store.keywordSearch("second", 5).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    // The old text must be gone from FTS5, or the keyword leg would answer a stale chunk.
    expect(store.keywordSearch("first", 5)).toEqual([]);
    store.close();
  });

  it("keeps the keyword index across close and reopen", async () => {
    const path = join(dir, "store.db");
    const first = await openStore(path, { dimension: DIMENSION });
    first.upsert([record("a:0:5", "persisted words", [1, 0, 0])]);
    first.close();

    const reopened = await openStore(path, { dimension: DIMENSION });
    expect(reopened.count()).toBe(1);
    // Nothing rebuilt this: the index is read from the file the first store wrote.
    expect(
      reopened.keywordSearch("persisted", 5).map((hit) => hit.key),
    ).toEqual(["a:0:5"]);
    reopened.close();
  });

  it("removes a path's vectors and keyword rows together", async () => {
    const store = await openStore(join(dir, "store.db"), {
      dimension: DIMENSION,
    });
    store.upsert([
      record("a:0:5", "keep me", [1, 0, 0], "src/a.ts"),
      record("b:0:5", "drop me", [0, 1, 0], "src/b.ts"),
    ]);
    expect(store.deletePath("src/b.ts")).toBe(1);
    expect(store.count()).toBe(1);
    expect(store.vectorSearch([0, 1, 0], 5).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    expect(store.keywordSearch("drop", 5)).toEqual([]);
    // Deleting a path that is not there is not an error; it reports zero.
    expect(store.deletePath("src/missing.ts")).toBe(0);
    store.close();
  });

  it("repairs a keyword index that lost rows, without re-embedding anything", async () => {
    const path = join(dir, "store.db");
    const store = await openStore(path, { dimension: DIMENSION });
    store.upsert([
      record("a:0:5", "parser reads tokens", [1, 0, 0], "src/a.ts"),
      record("b:0:5", "chunker cuts files", [0, 1, 0], "src/b.ts"),
    ]);
    store.close();

    // A row removed from FTS5 alone: the chunk and its vector are still there, so nothing but the
    // keyword leg knows a chunk went missing — exactly the shape of a crash in an older writer.
    damageKeywordIndex(path, (db) => {
      db.exec("DELETE FROM fts WHERE rowid = (SELECT MIN(rowid) FROM fts)");
    });

    const reopened = await openStore(path, { dimension: DIMENSION });
    const health = reopened.health();
    expect(health.repaired).toBe(true);
    expect(health.chunks).toBe(2);
    expect(health.keywordRows).toBe(1);
    expect(health.report).toContain("held 1 rows for 2 chunks");
    expect(health.report).toContain("no re-embedding");
    // The repair is real: both chunks answer a keyword search again.
    expect(reopened.keywordSearch("parser", 5).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    expect(reopened.keywordSearch("chunker", 5).map((hit) => hit.key)).toEqual([
      "b:0:5",
    ]);
    reopened.close();
  });

  it("runs the backend's own integrity check when asked, and says nothing when it is clean", async () => {
    const path = join(dir, "store.db");
    const store = await openStore(path, { dimension: DIMENSION });
    store.upsert([record("a:0:5", "alpha beta", [1, 0, 0])]);
    store.close();

    // Damage that keeps the row count cannot be constructed from SQL: SQLite write-protects FTS5's
    // shadow tables ("table fts_data may not be modified"), and a test that patched the file bytes
    // would be testing SQLite's detection rather than this module's decision. So what is asserted
    // here is that the command is legal on this schema and that a clean index reports nothing to
    // repair; the repair path itself is the row-count test above, which drives the same rebuild.
    const verified = await openStore(path, {
      dimension: DIMENSION,
      verifyKeywords: true,
    });
    expect(verified.health()).toMatchObject({
      chunks: 1,
      keywordRows: 1,
      repaired: false,
    });
    expect(verified.keywordSearch("alpha", 5).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    verified.close();
  });

  it("refuses a store written by a newer schema, by name", async () => {
    const path = join(dir, "store.db");
    const store = await openStore(path, { dimension: DIMENSION });
    store.upsert([record("a:0:5", "alpha", [1, 0, 0])]);
    store.close();

    damageKeywordIndex(path, (db) => {
      db.exec("UPDATE meta SET value = '99' WHERE key = 'schema'");
    });

    await expect(openStore(path, { dimension: DIMENSION })).rejects.toThrow(
      /newer than this build/u,
    );
  });

  it("upgrades a store from before the schema was recorded, rebuilding only what is derived", async () => {
    const path = join(dir, "store.db");
    const store = await openStore(path, { dimension: DIMENSION });
    store.upsert([record("a:0:5", "alpha beta", [1, 0, 0])]);
    store.close();

    // A file written by the build that predates the `schema` key: vectors are fine, the derived
    // keyword index has to be brought forward, and no embedding is needed to do it.
    damageKeywordIndex(path, (db) => {
      db.exec("DELETE FROM meta WHERE key = 'schema'");
    });

    const upgraded = await openStore(path, { dimension: DIMENSION });
    expect(upgraded.count()).toBe(1);
    expect(upgraded.keywordSearch("alpha", 5).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    expect(upgraded.vectorSearch([1, 0, 0], 1).map((hit) => hit.key)).toEqual([
      "a:0:5",
    ]);
    upgraded.close();

    // And the schema is recorded now, so the next open is a plain open.
    const reopened = await openStore(path, { dimension: DIMENSION });
    expect(reopened.health().repaired).toBe(false);
    reopened.close();
  });

  it("refuses a store built for another dimension, by name", async () => {
    const path = join(dir, "store.db");
    const store = await openStore(path, { dimension: DIMENSION });
    store.close();

    await expect(openStore(path, { dimension: 4 })).rejects.toMatchObject({
      name: "StoreError",
      code: "dimension-mismatch",
    });
  });

  it("refuses a vector of the wrong length rather than storing it", async () => {
    const store = await openStore(join(dir, "store.db"), {
      dimension: DIMENSION,
    });
    expect(() => store.upsert([record("a:0:5", "short", [1, 0])])).toThrow(
      StoreError,
    );
    // The transaction rolled back, so nothing half-written is left behind.
    expect(store.count()).toBe(0);
    store.close();
  });

  it("returns nothing for a query with no words, instead of letting FTS5 throw", async () => {
    const store = await openStore(join(dir, "store.db"), {
      dimension: DIMENSION,
    });
    store.upsert([record("a:0:5", "anything at all", [1, 0, 0])]);
    expect(store.keywordSearch("", 5)).toEqual([]);
    expect(store.keywordSearch("!!! .,", 5)).toEqual([]);
    store.close();
  });

  it("opens the same file twice with the same dimension", async () => {
    const path = join(dir, "store.db");
    const store: Store = await openStore(path, { dimension: DIMENSION });
    store.upsert([record("a:0:5", "shared file", [1, 0, 0])]);
    store.close();
    const again = await openStore(path, { dimension: DIMENSION });
    expect(again.dimension).toBe(DIMENSION);
    expect(again.count()).toBe(1);
    again.close();
  });
});
