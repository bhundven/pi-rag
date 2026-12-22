import { describe, expect, it } from "vitest";

import type { HttpRequestInit, HttpResponseLike } from "../src/embed/index.js";
import {
  applyQueryTemplate,
  createReranker,
  rerankerFor,
  resetRerankers,
  truncateDocument,
  type RerankerOptions,
} from "../src/rerank/index.js";

/**
 * The reranker with an injected `request`, so every branch is reachable without a server: the previous
 * build's failure was a `rerank.*` block that validated, reported and never ran, so "it runs" and "it
 * degrades" are the two things these tests exist for.
 */
const OPTIONS: RerankerOptions = {
  baseUrl: "http://rerank.test/v1",
  model: "bge",
  candidates: 20,
  timeoutMs: 1000,
  queryTemplate: "{query}",
  maxDocChars: 400,
  cooldownThreshold: 3,
  cooldownMs: 30_000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request body as an object, narrowed rather than asserted: `JSON.parse` returns `any`. */
function bodyOf(init: HttpRequestInit): Record<string, unknown> {
  const parsed: unknown = JSON.parse(init.body ?? "{}");
  if (!isRecord(parsed)) throw new Error("the request body is not an object");
  return parsed;
}

/** A string array from a body field, or an empty one — no assertion, so a shape change fails loudly. */
function stringsOf(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value)) return [];
  const strings = value.filter(
    (entry): entry is string => typeof entry === "string",
  );
  return strings.length === value.length ? strings : [];
}

function answer(results: unknown, status = 200): HttpResponseLike {
  return {
    ok: status < 400,
    status,
    statusText: String(status),
    async text() {
      return JSON.stringify(results);
    },
  };
}

/** A `results` body, in the shape llama.cpp's `/rerank` sends. */
function scoresFor(values: number[]): unknown {
  return {
    results: values.map((relevance_score, index) => ({
      index,
      relevance_score,
    })),
  };
}

describe("the reranker", () => {
  it("sends the templated query and the truncated documents, and returns scores by index", async () => {
    const seen: { url?: string; body?: string } = {};
    const reranker = createReranker({
      ...OPTIONS,
      queryTemplate: "Instruct: rank\n{query}",
      maxDocChars: 10,
      request: async (url, init) => {
        seen.url = url;
        seen.body = init.body;
        return answer(scoresFor([-1.2, 3.4]));
      },
    });

    const scores = await reranker.rerank("the freshness check", [
      "0123456789abcdef",
      "short",
    ]);
    expect(scores).toEqual([-1.2, 3.4]);
    expect(seen.url).toBe("http://rerank.test/v1/rerank");
    const body = bodyOf({
      method: "POST",
      headers: {},
      body: seen.body ?? "{}",
      signal: new AbortController().signal,
    });
    expect(body["query"]).toBe("Instruct: rank\nthe freshness check");
    expect(stringsOf(body, "documents")).toEqual(["0123456789", "short"]);
    expect(body["model"]).toBe("bge");
  });

  it("refuses a response it cannot align with the documents instead of scoring the rest", async () => {
    // One index missing means the answer is unusable: treating it as "worst" would reorder results on a
    // malformed response, which is worse than staying in fusion order and saying so.
    const reranker = createReranker({
      ...OPTIONS,
      request: async () =>
        answer({ results: [{ index: 0, relevance_score: 1 }] }),
    });
    await expect(reranker.rerank("q", ["a", "b"])).rejects.toThrow(
      /covered 1 of 2 documents/u,
    );
  });

  it("names an embeddings-shaped answer rather than reading its data array", async () => {
    const reranker = createReranker({
      ...OPTIONS,
      request: async () => answer({ data: [{ embedding: [1, 2] }] }),
    });
    await expect(reranker.rerank("q", ["a"])).rejects.toThrow(
      /no "results" array/u,
    );
  });

  it("caches by (query, document), so a repeat costs no prefill", async () => {
    let calls = 0;
    const reranker = createReranker({
      ...OPTIONS,
      request: async () => {
        calls += 1;
        return answer(scoresFor([1, 2]));
      },
    });
    await reranker.rerank("q", ["a", "b"]);
    await reranker.rerank("q", ["a", "b"]);
    expect(calls).toBe(1);
    expect(reranker.stats().cacheHits).toBe(2);
    // A different query is a different cache key: the score depends on both.
    await reranker.rerank("q2", ["a", "b"]);
    expect(calls).toBe(2);
  });

  it("asks only for the documents it does not already know", async () => {
    const asked: string[][] = [];
    const reranker = createReranker({
      ...OPTIONS,
      request: async (_url, init) => {
        const documents = stringsOf(bodyOf(init), "documents");
        asked.push(documents);
        return answer(scoresFor(documents.map(() => 1)));
      },
    });
    await reranker.rerank("q", ["a"]);
    await reranker.rerank("q", ["a", "b"]);
    expect(asked).toEqual([["a"], ["b"]]);
  });

  it("cools down after the threshold, then stops sending requests at all", async () => {
    let calls = 0;
    let clock = 1_000;
    const reranker = createReranker({
      ...OPTIONS,
      cooldownThreshold: 2,
      cooldownMs: 5_000,
      now: () => clock,
      request: async () => {
        calls += 1;
        return answer({ message: "boom" }, 500);
      },
    });

    await expect(reranker.rerank("q", ["a"])).rejects.toMatchObject({
      code: "http",
    });
    await expect(reranker.rerank("q", ["b"])).rejects.toMatchObject({
      code: "http",
    });
    expect(calls).toBe(2);

    // The threshold was reached: the next call is refused locally, with no request, and says how long.
    await expect(reranker.rerank("q", ["c"])).rejects.toMatchObject({
      code: "cooldown",
    });
    expect(calls).toBe(2);
    // `coolingDown` describes the last call, and the last call was refused locally: it is what the caller
    // reports, so `true` is the state worth asserting rather than the "nothing happened" default.
    expect(reranker.stats()).toMatchObject({
      requests: 2,
      failures: 2,
      coolingDown: true,
    });

    // After the cooldown one probe is allowed through again.
    clock += 5_001;
    await expect(reranker.rerank("q", ["d"])).rejects.toMatchObject({
      code: "http",
    });
    expect(calls).toBe(3);
  });

  it("resets the failure count when a request succeeds", async () => {
    let calls = 0;
    const reranker = createReranker({
      ...OPTIONS,
      cooldownThreshold: 2,
      request: async () => {
        calls += 1;
        return calls === 1
          ? answer({ message: "boom" }, 500)
          : answer(scoresFor([1]));
      },
    });
    await expect(reranker.rerank("q", ["a"])).rejects.toMatchObject({
      code: "http",
    });
    await expect(reranker.rerank("q", ["b"])).resolves.toEqual([1]);
    // The second failure must not be the one that opens a cooldown: the success cleared the count.
    await expect(reranker.rerank("q", ["c"])).resolves.toEqual([1]);
    expect(reranker.stats().failures).toBe(1);
  });

  it("is off when no endpoint is configured, and says which setting", async () => {
    const reranker = createReranker({ ...OPTIONS, baseUrl: "" });
    await expect(reranker.rerank("q", ["a"])).rejects.toMatchObject({
      code: "not_configured",
    });
    // An unset endpoint is off, not the string "undefined": §2's "an empty endpoint is not a default, it is
    // a feature that will not run".
    expect(rerankerFor({ values: {} })).toBeUndefined();
  });
});

describe("the reranker's small pieces", () => {
  it("templates the query, and appends rather than dropping it when the placeholder is missing", () => {
    expect(applyQueryTemplate("{query}", "x")).toBe("x");
    expect(applyQueryTemplate("Instruct: rank\n{query}", "x")).toBe(
      "Instruct: rank\nx",
    );
    // A template without the placeholder must not silently lose the query — the setting would then be a
    // no-op, which is the failure this file exists to avoid.
    expect(applyQueryTemplate("Instruct: rank", "x")).toBe("Instruct: rank x");
  });

  it("truncates to the character budget that sets the prefill cost", () => {
    expect(truncateDocument("abcdef", 3)).toBe("abc");
    expect(truncateDocument("abc", 3)).toBe("abc");
  });

  it("keeps one reranker per endpoint and settings, so a cooldown survives the call", () => {
    resetRerankers();
    const values = {
      "rerank.baseUrl": "http://rerank.test/v1",
      "rerank.model": "bge",
      "rerank.candidates": 20,
      "rerank.timeoutMs": 1000,
      "rerank.queryTemplate": "{query}",
      "rerank.maxDocChars": 400,
      "rerank.cooldownThreshold": 3,
      "rerank.cooldownMs": 30_000,
    };
    expect(rerankerFor({ values })).toBe(rerankerFor({ values }));
    // A different setting is a different reranker: mixing them would carry one config's cooldown into another.
    expect(
      rerankerFor({ values: { ...values, "rerank.candidates": 5 } }),
    ).not.toBe(rerankerFor({ values }));
    resetRerankers();
  });
});
