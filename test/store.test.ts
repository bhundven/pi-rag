import { mkdtempSync, rmSync } from "node:fs";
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
    vector,
  };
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
