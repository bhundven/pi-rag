import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type EmbeddingsClient,
  type EmbeddingsClientOptions,
  type EmbedPurpose,
} from "../src/embed/index.js";
import {
  DEFAULT_MERGE_GAP,
  DEFAULT_PER_FILE_CAP,
} from "../src/search/fusion.js";
import { RerankError, type Reranker } from "../src/rerank/index.js";
import { matchesScope, retrieve } from "../src/search/retrieval.js";
import { openStore, type ChunkRecord, type Store } from "../src/store/index.js";

/**
 * A real file in a throwaway directory and a hand-written embeddings client: the ladder
 * is a property of the store's exact scan and of how many queries it takes, so an
 * in-memory stand-in or a mocked store would test a different component.
 *
 * Rows are laid out on an arc away from the query vector, so **rank order is the order
 * they were written** and a scoped result is predictable rather than merely plausible.
 */
const DIMENSION = 2;

/** The ranking the config resolves by default, so each test names only the part it is about. */
const DEFAULT_RANKING = {
  rankTests: true,
  perFileCap: DEFAULT_PER_FILE_CAP,
  mergeGapChars: DEFAULT_MERGE_GAP,
  declarationBoost: 0,
};
const QUERY_VECTOR = [1, 0];

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pi-rag-retrieval-"));
  store = await openStore(join(dir, "store.db"), { dimension: DIMENSION });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const CLIENT_OPTIONS: EmbeddingsClientOptions = {
  baseUrl: "http://embeddings.test/v1",
  model: "test-model",
  dimension: DIMENSION,
  maxTextsPerRequest: 32,
  maxTokensPerRequest: 4096,
  timeoutMs: 1000,
};

function fakeClient(): EmbeddingsClient & {
  calls: number;
  purposes: EmbedPurpose[];
} {
  const client = {
    calls: 0,
    purposes: [] as EmbedPurpose[],
    options: CLIENT_OPTIONS,
    async embed(texts: readonly string[], purpose: EmbedPurpose) {
      client.calls += 1;
      client.purposes.push(purpose);
      return {
        vectors: texts.map(() => QUERY_VECTOR),
        dimension: DIMENSION,
        requests: 1,
      };
    },
  };
  return client;
}

/** A vector `angle` radians off the query: bigger angle, worse rank. */
function atAngle(index: number): number[] {
  const angle = (index + 1) * 0.01;
  return [Math.cos(angle), Math.sin(angle)];
}

function indexPath(index: number): string {
  return `src/file-${index}.ts`;
}

/** `count` chunks in `src/`, then `docs`, then `test` — in rank order, so the scope cuts a suffix. */
function seed(
  count: number,
  pathFor: (index: number) => string = indexPath,
): void {
  const rows: ChunkRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    const path = pathFor(index);
    rows.push({
      key: `${path}:0:4`,
      path,
      start: 0,
      end: 4,
      startLine: 1,
      endLine: 1,
      text: `chunk ${index}`,
      declares: false,
      vector: atAngle(index),
    });
  }
  store.upsert(rows);
}

/** A reranker whose HTTP is a function, so the retrieval path is tested without a server. */
function createTestReranker(
  score: (query: string, documents: readonly string[]) => Promise<number[]>,
): Reranker {
  return {
    options: {
      baseUrl: "http://rerank.test/v1",
      model: "bge",
      candidates: 3,
      timeoutMs: 1000,
      queryTemplate: "{query}",
      maxDocChars: 400,
      cooldownThreshold: 3,
      cooldownMs: 30_000,
    },
    async rerank(query, documents) {
      return score(query, documents);
    },
    stats: () => ({
      requests: 1,
      failures: 0,
      cacheHits: 0,
      coolingDown: false,
    }),
  };
}

describe("scoped retrieval", () => {
  it("returns k, embeds once, and asks the store once when the scope is loose", async () => {
    seed(50);
    const client = fakeClient();
    const result = await retrieve({ store, client, query: "the parser", k: 5 });

    expect(result.hits).toHaveLength(5);
    expect(result.hits.map((hit) => hit.path)).toEqual([
      "src/file-0.ts",
      "src/file-1.ts",
      "src/file-2.ts",
      "src/file-3.ts",
      "src/file-4.ts",
    ]);
    expect(result.notice).toBeUndefined();
    expect(result.queries).toBe(1);
    expect(result.exhaustive).toBe(false);
    expect(client.calls).toBe(1);
    // §6 schedules interactive work by purpose; a query embedded as a document would be
    // queued behind batch work instead of preempting it.
    expect(client.purposes).toEqual(["query"]);
  });

  it("climbs the ladder until a narrow scope yields k, without re-embedding", async () => {
    // 200 chunks, the last 5 of which are the only ones under src/chunk/: rank 195..199.
    seed(200, (index) =>
      index >= 195 ? `src/chunk/file-${index}.ts` : `src/file-${index}.ts`,
    );
    const client = fakeClient();
    const result = await retrieve({
      store,
      client,
      query: "chunk boundaries",
      k: 5,
      scope: { pathHints: ["src/chunk"] },
    });

    expect(result.hits.map((hit) => hit.path)).toEqual([
      "src/chunk/file-195.ts",
      "src/chunk/file-196.ts",
      "src/chunk/file-197.ts",
      "src/chunk/file-198.ts",
      "src/chunk/file-199.ts",
    ]);
    expect(result.notice).toBeUndefined();
    // The number #23 asks for: 5, 20, 80, 200 — four rungs, and the last is the whole
    // store, which is why the answer is complete rather than a hopeful sample.
    expect(result.queries).toBe(4);
    // Both legs are read to the end of the store: 200 vector candidates and 200 keyword ones, of
    // which the scope keeps five from each leg — the same five chunks, found by both.
    expect(result.scanned).toBe(400);
    expect(result.exhaustive).toBe(true);
    expect(result.dropped).toBe(390);
    expect(client.calls).toBe(1);
  });

  it("treats a scope whose hints agree as one filter, and a full result as no shortfall", async () => {
    seed(30, (index) => `src/chunk/file-${index}.ts`);
    const result = await retrieve({
      store,
      client: fakeClient(),
      query: "chunk boundaries",
      k: 10,
      scope: { pathHints: ["src/chunk"], fileExtensions: [".TS"] },
    });

    expect(result.hits).toHaveLength(10);
    expect(result.notice).toBeUndefined();
    expect(result.exhaustive).toBe(false);
    expect(result.queries).toBe(1);
  });

  it("a short result is exact, and says what it is", async () => {
    const narrow = mkdtempSync(join(tmpdir(), "pi-rag-retrieval-narrow-"));
    const small = await openStore(join(narrow, "store.db"), {
      dimension: DIMENSION,
    });
    try {
      small.upsert(
        Array.from({ length: 3 }, (_, index) => ({
          key: `docs/guide-${index}.ts:0:4`,
          path: `docs/guide-${index}.ts`,
          start: 0,
          end: 4,
          startLine: 1,
          endLine: 1,
          text: `guide ${index}`,
          declares: false,
          vector: atAngle(index),
        })),
      );

      const short = await retrieve({
        store: small,
        client: fakeClient(),
        query: "the guide",
        k: 10,
        scope: { pathHints: ["docs"] },
      });
      expect(short.hits).toHaveLength(3);
      expect(short.exhaustive).toBe(true);
      expect(short.notice).toBe(
        "asked for 10, found 3: the index holds 3 chunks, so there is nothing else to return",
      );
    } finally {
      small.close();
      rmSync(narrow, { recursive: true, force: true });
    }
  });

  it("names the filter that emptied a result rather than reporting a bare zero", async () => {
    // 20 source files and no docs: the scope is legal, the answer is empty, and a zero with
    // no sentence is the silent miss the tool exists to prevent.
    seed(20);
    const result = await retrieve({
      store,
      client: fakeClient(),
      query: "the guide",
      k: 5,
      scope: { pathHints: ["docs"] },
    });
    expect(result.hits).toEqual([]);
    expect(result.exhaustive).toBe(true);
    expect(result.scanned).toBe(20);
    expect(result.dropped).toBe(20);
    expect(result.notice).toContain("asked for 5, found 0");
    expect(result.notice).toContain("pathHints docs");
  });

  it("filters by language and by extension, and neither can be widened by a typo", async () => {
    seed(20, (index) =>
      index % 2 === 0 ? `src/file-${index}.ts` : `src/file-${index}.md`,
    );

    const markdown = await retrieve({
      store,
      client: fakeClient(),
      query: "anything",
      k: 5,
      scope: { languageHints: ["markdown"] },
    });
    expect(markdown.hits).toHaveLength(5);
    expect(markdown.hits.every((hit) => hit.path.endsWith(".md"))).toBe(true);

    // `md` is an extension the markdown language owns, so the two spellings agree.
    const byExtensionName = await retrieve({
      store,
      client: fakeClient(),
      query: "anything",
      k: 5,
      scope: { languageHints: ["md"] },
    });
    expect(byExtensionName.hits.map((hit) => hit.path)).toEqual(
      markdown.hits.map((hit) => hit.path),
    );

    const unknown = await retrieve({
      store,
      client: fakeClient(),
      query: "anything",
      k: 5,
      scope: { languageHints: ["cobol"] },
    });
    expect(unknown.hits).toEqual([]);
    expect(unknown.queries).toBe(0);
    expect(unknown.notice).toContain("cobol");
    expect(unknown.notice).toContain("typescript");
  });

  it("keeps a test chunk from taking a slot when search.rankTests is false", async () => {
    // Five test chunks rank above five source chunks, so a filter applied after the cut
    // would return nothing at all.
    seed(10, (index) =>
      index < 5 ? `test/file-${index}.test.ts` : `src/file-${index}.ts`,
    );

    const kept = await retrieve({
      store,
      client: fakeClient(),
      query: "the setting",
      k: 5,
      ranking: { ...DEFAULT_RANKING, rankTests: true },
    });
    expect(kept.hits.every((hit) => hit.path.startsWith("test/"))).toBe(true);

    const dropped = await retrieve({
      store,
      client: fakeClient(),
      query: "the setting",
      k: 5,
      ranking: { ...DEFAULT_RANKING, rankTests: false },
    });
    expect(dropped.hits).toHaveLength(5);
    expect(dropped.hits.every((hit) => hit.path.startsWith("src/"))).toBe(true);
    // Two rungs, not one: the ranking filter removes candidates after the store has
    // chosen them, so a full result may cost an over-fetch exactly like a scope does.
    expect(dropped.queries).toBe(2);
    expect(dropped.dropped).toBe(5);
  });

  it("says so instead of blocking when there is nothing to search", async () => {
    const client = fakeClient();
    const empty = await retrieve({ store, client, query: "anything" });
    expect(empty.hits).toEqual([]);
    expect(empty.notice).toContain("index holds no chunks");
    expect(empty.queries).toBe(0);

    seed(4);
    const blank = await retrieve({ store, client, query: "   " });
    expect(blank.hits).toEqual([]);
    expect(blank.notice).toContain("query is empty");

    // Neither of those reached the endpoint: a search that cannot answer must not cost a
    // GPU call, and must not fail the agent either.
    expect(client.calls).toBe(0);
  });

  it("matches a path hint on a segment boundary, not on a string prefix", () => {
    expect(matchesScope("src/a.ts", { pathHints: ["src"] })).toBe(true);
    expect(matchesScope("src/a.ts", { pathHints: ["src/"] })).toBe(true);
    expect(matchesScope("src/a.ts", { pathHints: ["./src"] })).toBe(true);
    expect(matchesScope("src/a.ts", { pathHints: ["src/a.ts"] })).toBe(true);
    // The trap: a prefix compare without the separator would silently widen every scope.
    expect(matchesScope("srcfoo/a.ts", { pathHints: ["src"] })).toBe(false);
    expect(matchesScope("srcfoo/a.ts", { pathHints: ["srcfoo"] })).toBe(true);
    // No hints is not a filter.
    expect(matchesScope("docs/a.md", {})).toBe(true);
  });

  it("reranks the fused window, keeps the tail in fusion order, and reports it", async () => {
    seed(10);
    const asked: (readonly string[])[] = [];
    const reranker = createTestReranker(async (query, documents) => {
      asked.push(documents);
      // Score in reverse: the reranker's order, not its magnitude, is what reorders the results.
      return documents.map((_document, index) => index);
    });
    const result = await retrieve({
      store,
      client: fakeClient(),
      query: "the parser",
      k: 3,
      ranking: DEFAULT_RANKING,
      reranker,
    });

    expect(result.rerank).toEqual({ applied: true, candidates: 3 });
    // The window was three chunks of four-ish lines; reversed by the reranker, then truncated to k.
    expect(result.hits).toHaveLength(3);
    expect(result.hits.map((hit) => hit.path)).not.toEqual([
      "src/file-0.ts",
      "src/file-1.ts",
      "src/file-2.ts",
    ]);
    expect(asked[0]).toHaveLength(3);
    // The documents are the indexed text, not a re-read of the file: the store is the one source.
    expect(asked[0]?.[0]).toBe("chunk 0");
  });

  it("keeps fusion order and says so when the reranker fails", async () => {
    seed(5);
    const reranker = createTestReranker(async () => {
      throw new RerankError(
        "timeout",
        "did not answer within 1000 ms",
        "raise it",
      );
    });
    const result = await retrieve({
      store,
      client: fakeClient(),
      query: "the parser",
      k: 3,
      ranking: DEFAULT_RANKING,
      reranker,
    });

    expect(result.rerank).toEqual({
      applied: false,
      reason: "error",
      message: "results are in fusion order: did not answer within 1000 ms",
    });
    expect(result.hits.map((hit) => hit.path)).toEqual([
      "src/file-0.ts",
      "src/file-1.ts",
      "src/file-2.ts",
    ]);
  });

  it("reports a cooling reranker as a cooldown, distinctly from a defect", async () => {
    seed(5);
    const reranker = createTestReranker(async () => {
      throw new RerankError("cooldown", "cooling down for 30 s", "wait");
    });
    const result = await retrieve({
      store,
      client: fakeClient(),
      query: "the parser",
      k: 2,
      ranking: DEFAULT_RANKING,
      reranker,
    });
    expect(result.rerank).toMatchObject({ applied: false, reason: "cooldown" });
  });

  it("rejects k and overscan that cannot mean what they say", async () => {
    seed(1);
    await expect(
      retrieve({ store, client: fakeClient(), query: "x", k: 0 }),
    ).rejects.toThrow(/k must be a positive integer/u);
    await expect(
      retrieve({ store, client: fakeClient(), query: "x", overscan: 1 }),
    ).rejects.toThrow(/overscan must be a number greater than 1/u);
  });
});
