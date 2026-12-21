import { describe, expect, it } from "vitest";

import { resolveConfig } from "../src/config/index.js";
import {
  CHARS_PER_TOKEN,
  EmbeddingsError,
  createEmbeddingsClient,
  embeddingsClientFrom,
  estimateTokens,
  planBatches,
  type EmbeddingsClientOptions,
  type HttpResponseLike,
  type RequestFn,
} from "../src/embed/index.js";

/** Never answers; only an abort settles it, which is what a hang looks like. */
const hangingRequest: RequestFn = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });

const refusingRequest: RequestFn = async () => {
  throw new Error("connect ECONNREFUSED");
};

const OPTIONS: EmbeddingsClientOptions = {
  baseUrl: "http://embeddings.test/v1",
  model: "test-model",
  dimension: 4,
  maxTextsPerRequest: 32,
  maxTokensPerRequest: 4096,
  timeoutMs: 1000,
};

/** The fake owns the body, so a malformed one is a bug in the client. */
function parseBody(text: string): { input: string[]; model: string } {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error("body is not an object");
  const input = parsed["input"];
  const model = parsed["model"];
  if (!Array.isArray(input) || typeof model !== "string")
    throw new Error(`unexpected body: ${text}`);
  return { input: input.map((value) => String(value)), model };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Call {
  url: string;
  body: { input: string[]; model: string };
  headers: Readonly<Record<string, string>>;
}

/** A transport that records calls and answers with whatever the handler returns. */
function fakeTransport(
  handler: (body: { input: string[]; model: string }) => {
    status?: number;
    json?: unknown;
    text?: string;
  },
): { request: RequestFn; calls: Call[] } {
  const calls: Call[] = [];
  const request: RequestFn = async (url, init) => {
    const body = parseBody(init.body);
    calls.push({ url, body, headers: init.headers });
    const result = handler(body);
    const text = result.text ?? JSON.stringify(result.json ?? {});
    return {
      ok: (result.status ?? 200) < 400,
      status: result.status ?? 200,
      statusText: "",
      text: async () => text,
    } satisfies HttpResponseLike;
  };
  return { request, calls };
}

/** Vectors of a chosen size, one per input, indexed so order can be asserted. */
function vectorsFor(input: string[], size: number, reverse = false) {
  const data = input.map((text, index) => ({
    embedding: Array.from({ length: size }, () => index + 0.5),
    index,
  }));
  return { data: reverse ? data.toReversed() : data };
}

async function failure(promise: Promise<unknown>): Promise<EmbeddingsError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EmbeddingsError);
    if (!(error instanceof EmbeddingsError)) throw error;
    return error;
  }
  throw new Error("expected an EmbeddingsError, but the call succeeded");
}

describe("the dimension check", () => {
  it("accepts vectors of the configured size", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    const result = await createEmbeddingsClient({ ...OPTIONS, request }).embed(
      ["a", "b"],
      "document",
    );
    expect(result.dimension).toBe(4);
    expect(result.vectors).toHaveLength(2);
    expect(result.vectors[0]).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it("rejects a substituted model by naming both sizes", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 8),
    }));
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request }).embed(["a"], "document"),
    );
    expect(error.code).toBe("dimension_mismatch");
    expect(error.message).toContain("8-dimensional");
    expect(error.message).toContain("expects 4");
    expect(error.hint).toContain("cannot be searched");
  });

  it("rejects a response that disagrees with itself", async () => {
    const { request } = fakeTransport(() => ({
      json: { data: [{ embedding: [1, 2, 3] }, { embedding: [1, 2] }] },
    }));
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request }).embed(
        ["a", "b"],
        "document",
      ),
    );
    expect(error.code).toBe("dimension_mismatch");
    expect(error.message).toContain("within one response");
  });

  it("accepts any size when no dimension is configured, and reports what it got", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 1024),
    }));
    const result = await createEmbeddingsClient({
      ...OPTIONS,
      dimension: 0,
      request,
    }).embed(["a"], "query");
    expect(result.dimension).toBe(1024);
  });
});

describe("the endpoint is configuration, not an assumption", () => {
  it("refuses to work without an endpoint, and says how to set one", async () => {
    const client = createEmbeddingsClient({ ...OPTIONS, baseUrl: "" });
    const error = await failure(client.embed(["a"], "query"));
    expect(error.code).toBe("not_configured");
    expect(error.hint).toContain("PI_RAG_EMBED_BASE_URL");
  });

  it("posts to <base>/embeddings and sends the configured model", async () => {
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    await createEmbeddingsClient({
      ...OPTIONS,
      baseUrl: "http://host:8080/v1/",
      request,
    }).embed(["a"], "document");
    expect(calls[0]?.url).toBe("http://host:8080/v1/embeddings");
    expect(calls[0]?.body.model).toBe("test-model");
  });

  it("joins a base URL that ends in many slashes without backtracking", async () => {
    // `/\\/+$/` would retry its anchored quantifier at every offset here.
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    const messy = `http://host:8080/v1${"/".repeat(5000)}`;
    await createEmbeddingsClient({ ...OPTIONS, baseUrl: messy, request }).embed(
      ["a"],
      "document",
    );
    expect(calls[0]?.url).toBe("http://host:8080/v1/embeddings");
  });

  it("sends a bearer token only when one is configured", async () => {
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    await createEmbeddingsClient({ ...OPTIONS, request }).embed(
      ["a"],
      "document",
    );
    expect(calls[0]?.headers.authorization).toBeUndefined();

    await createEmbeddingsClient({
      ...OPTIONS,
      apiKey: "secret",
      request,
    }).embed(["a"], "document");
    expect(calls[1]?.headers.authorization).toBe("Bearer secret");
  });

  it("reports each batch with its purpose, so §6 can tell queries from documents", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    const seen: {
      purpose: string;
      texts: number;
      batch: number;
      batches: number;
    }[] = [];
    const client = createEmbeddingsClient({
      ...OPTIONS,
      maxTextsPerRequest: 2,
      request,
      onBatch: (event) => seen.push(event),
    });

    await client.embed(["a", "b", "c"], "query");
    expect(seen).toEqual([
      {
        purpose: "query",
        texts: 2,
        estimatedTokens: expect.any(Number),
        batch: 0,
        batches: 2,
      },
      {
        purpose: "query",
        texts: 1,
        estimatedTokens: expect.any(Number),
        batch: 1,
        batches: 2,
      },
    ]);
  });

  it("accepts both purposes", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    const client = createEmbeddingsClient({ ...OPTIONS, request });
    await expect(client.embed(["a"], "query")).resolves.toBeDefined();
    await expect(client.embed(["a"], "document")).resolves.toBeDefined();
  });
});

describe("batching splits on either limit", () => {
  const texts = Array.from({ length: 10 }, (_, index) => `text ${index}`);

  it("splits on the text count", () => {
    expect(planBatches(texts, { maxTexts: 4, maxTokens: 1_000_000 })).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8, 9],
    ]);
  });

  it("splits on the token budget even when the text count would allow more", () => {
    // 300 chars is 100 estimated tokens at three characters per token.
    const big = texts.map(() => "x".repeat(300));
    expect(planBatches(big, { maxTexts: 100, maxTokens: 250 })).toEqual([
      [0, 1],
      [2, 3],
      [4, 5],
      [6, 7],
      [8, 9],
    ]);
  });

  it("sends a single text larger than the budget alone rather than dropping it", () => {
    const batches = planBatches(["x".repeat(900), "small"], {
      maxTexts: 8,
      maxTokens: 100,
    });
    expect(batches).toEqual([[0], [1]]);
  });

  it("estimates tokens on the safe side of the measured ratio", () => {
    // Spike #43 measured 3.25 chars/token for C, the densest corpus sampled.
    expect(CHARS_PER_TOKEN).toBeLessThan(3.25);
    expect(estimateTokens("x".repeat(300))).toBe(100);
  });

  it("takes one request per batch and keeps every vector in input order", async () => {
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4, true),
    }));
    const result = await createEmbeddingsClient({
      ...OPTIONS,
      maxTextsPerRequest: 4,
      request,
    }).embed(texts, "document");
    expect(result.requests).toBe(3);
    expect(calls.map((call) => call.body.input.length)).toEqual([4, 4, 2]);
    // The fake returns batches reversed; the client must restore input order.
    expect(result.vectors.map((vector) => vector[0])).toEqual([
      0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5, 0.5, 1.5,
    ]);
  });

  it("makes no request for no texts", async () => {
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 4),
    }));
    const result = await createEmbeddingsClient({ ...OPTIONS, request }).embed(
      [],
      "document",
    );
    expect(result.requests).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe("failures are named", () => {
  it("reports a timeout when the endpoint hangs", async () => {
    const error = await failure(
      createEmbeddingsClient({
        ...OPTIONS,
        timeoutMs: 5,
        request: hangingRequest,
      }).embed(["a"], "document"),
    );
    expect(error.code).toBe("timeout");
    expect(error.message).toContain("5 ms");
  });

  it("reports a server error with the status and what it said", async () => {
    const { request } = fakeTransport(() => ({
      status: 500,
      text: "boom: model not loaded",
    }));
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request }).embed(["a"], "document"),
    );
    expect(error.code).toBe("http");
    expect(error.message).toContain("500");
    expect(error.message).toContain("model not loaded");
  });

  it("reports an unreachable endpoint", async () => {
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request: refusingRequest }).embed(
        ["a"],
        "document",
      ),
    );
    expect(error.code).toBe("http");
    expect(error.message).toContain("ECONNREFUSED");
  });

  it("rejects JSON that is not embeddings", async () => {
    const { request } = fakeTransport(() => ({
      text: "<html>not this route</html>",
    }));
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request }).embed(["a"], "document"),
    );
    expect(error.code).toBe("invalid_response");
    expect(error.hint).toContain("/embeddings");
  });

  it("rejects a response with the wrong number of vectors", async () => {
    const { request } = fakeTransport(({ input }) => ({
      json: { data: vectorsFor(input, 4).data.slice(0, 1) },
    }));
    const error = await failure(
      createEmbeddingsClient({ ...OPTIONS, request }).embed(
        ["a", "b"],
        "document",
      ),
    );
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("asked for 2");
  });
});

describe("configuration is applied, not only validated", () => {
  it("takes the endpoint, model and limits from the resolved config", async () => {
    const config = resolveConfig({
      env: {
        PI_RAG_EMBED_BASE_URL: "http://configured.test/v1",
        PI_RAG_EMBED_MODEL: "configured-model",
        PI_RAG_EMBED_DIMENSION: "3",
        PI_RAG_EMBED_MAX_TEXTS_PER_REQUEST: "2",
      },
    });
    const { request, calls } = fakeTransport(({ input }) => ({
      json: vectorsFor(input, 3),
    }));
    const result = await embeddingsClientFrom(config, request).embed(
      ["a", "b", "c"],
      "document",
    );

    expect(result.requests).toBe(2);
    expect(calls[0]?.url).toBe("http://configured.test/v1/embeddings");
    expect(calls[0]?.body.model).toBe("configured-model");
    expect(result.dimension).toBe(3);
  });
});
