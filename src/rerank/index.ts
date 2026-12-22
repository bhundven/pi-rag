/**
 * The reranker: a Cohere-style `/rerank` endpoint that reorders fused candidates (#25).
 *
 * `docs/SPEC.md` §5 is blunt about why this file exists at all: the previous build validated `rerank.*`,
 * reported it in `describeConfig()`, and **never applied it** — a silent no-op in a config file, which is
 * the worst kind of trap. So everything the setting promises is here, and every way it can fail is a
 * branch the caller can see:
 *
 * - **`maxDocChars` defaults low (400)** because rerank is *prefill-bound*: 20 candidates cost ~368 ms at
 *   200 chars/doc, ~652 at 400, ~1,058 at 800 and ~1,569 at 1,200, while batch/threads/ctx measured flat.
 *   The knob is the cost, so it is the setting that matters.
 * - **a cooldown after repeated failures**, so a dead reranker degrades to fusion order *once* rather than
 *   timing out on every query — the failure mode that makes users turn a feature off entirely.
 * - **a bounded cache** keyed on `(query, document)`, because an agent asks the same question repeatedly
 *   and prefill is the cost being paid. Bounded, so a long session cannot grow it without limit.
 * - **fail open**: `rerank()` only ever throws `RerankError`, and the caller keeps fusion order. Nothing
 *   here can stop a search from answering.
 *
 * Scores are **raw logits** (`1.99`, `-4.06`, `-7.39` from llama.cpp's `bge-reranker-v2-m3`), not a 0–1
 * relevance. They are only ever compared **within one response**, which is the only place they mean
 * anything; the fused score is recomputed from the order they produce, never from their magnitude.
 */
import type {
  HttpRequestInit,
  HttpResponseLike,
  RequestFn,
} from "../embed/index.js";

export type RerankErrorCode =
  /** No endpoint configured, so there is nothing to call. */
  | "not_configured"
  | "timeout"
  | "http"
  | "invalid_response"
  /** A previous failure opened the cooldown, so no request was made. Distinguishable because the caller
   * reports "cooling down" differently from "broken": one is expected, the other is a defect. */
  | "cooldown";

export class RerankError extends Error {
  readonly code: RerankErrorCode;
  readonly hint: string;

  constructor(code: RerankErrorCode, message: string, hint: string) {
    super(message);
    this.name = "RerankError";
    this.code = code;
    this.hint = hint;
  }
}

export interface RerankerOptions {
  /** Endpoint base, e.g. `http://host:8089/v1`; empty means rerank is off. */
  readonly baseUrl: string;
  readonly model: string;
  readonly candidates: number;
  readonly timeoutMs: number;
  /** Wrapped around the query before it is sent; `{query}` is replaced. */
  readonly queryTemplate: string;
  readonly maxDocChars: number;
  readonly cooldownThreshold: number;
  readonly cooldownMs: number;
  /** Cache entries kept. 1,024 scores is a few hundred kilobytes and covers a session's repeats. */
  readonly cacheSize?: number | undefined;
  readonly request?: RequestFn | undefined;
  /** Injected clock, so a cooldown is testable without waiting. */
  readonly now?: (() => number) | undefined;
}

/** What a run did, so a caller can report a degradation instead of hiding it (§4). */
export interface RerankStats {
  /** Requests actually sent: cache hits and cooling-down calls are not requests. */
  requests: number;
  failures: number;
  cacheHits: number;
  /** True when the last call was served in fusion order because of the cooldown. */
  coolingDown: boolean;
}

export interface Reranker {
  readonly options: RerankerOptions;
  /**
   * Reorder `documents` against `query`. Returns one score per input index, higher is more relevant.
   * Throws `RerankError` for every failure so the caller can degrade deliberately.
   */
  rerank(query: string, documents: readonly string[]): Promise<number[]>;
  stats(): RerankStats;
}

/**
 * Trailing `/` removed without a quantifier: `\/+$` on a configured URL is the polynomial-ReDoS shape
 * CodeQL flags, and a loop cannot backtrack. The same fix as `normalizePathHint` in `search/retrieval.ts`.
 */
function stripTrailingSeparators(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

/** The `{query}` placeholder, replaced once. A template without it would silently drop the query. */
export function applyQueryTemplate(template: string, query: string): string {
  return template.includes("{query}")
    ? template.replaceAll("{query}", query)
    : `${template} ${query}`.trim();
}

/** The first `maxDocChars` characters: the reranker's cost is the text it must prefill. */
export function truncateDocument(text: string, maxDocChars: number): string {
  return text.length <= maxDocChars ? text : text.slice(0, maxDocChars);
}

const defaultRequest: RequestFn = async (url, init) => {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    text: () => response.text(),
  } satisfies HttpResponseLike;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `{ results: [{ index, relevance_score }] }`, as llama.cpp's `/rerank` answers. */
function parseScores(text: string, expected: number): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RerankError(
      "invalid_response",
      `rerank response is not JSON: ${text.slice(0, 200)}`,
      "check that the endpoint is the rerank server and not the chat server",
    );
  }
  const results = isRecord(parsed) ? parsed["results"] : undefined;
  if (!Array.isArray(results))
    throw new RerankError(
      "invalid_response",
      'rerank response has no "results" array',
      "a Cohere-style /rerank answers { results: [ { index, relevance_score } ] }; a document list under 'data' is an embeddings response",
    );
  const scores = Array.from(
    { length: expected },
    () => Number.NEGATIVE_INFINITY,
  );
  for (const entry of results) {
    if (!isRecord(entry)) continue;
    const index = entry["index"];
    const score = entry["relevance_score"] ?? entry["score"];
    if (typeof index !== "number" || typeof score !== "number") continue;
    if (!Number.isInteger(index) || index < 0 || index >= expected) continue;
    scores[index] = score;
  }
  // A missing index is not "score zero": it means the response cannot be aligned with the documents, and
  // silently treating an unrereanked document as worst would reorder results on a malformed answer.
  if (scores.some((score) => score === Number.NEGATIVE_INFINITY))
    throw new RerankError(
      "invalid_response",
      `rerank response covered ${String(results.length)} of ${String(expected)} documents`,
      "check the endpoint's max-documents limit; a truncated response cannot be aligned with the input",
    );
  return scores;
}

/** `(query, document)`, joined with a NUL so no realistic query can forge another's key. */
function cacheKey(query: string, document: string): string {
  return `${query}\u0000${document}`;
}

export function createReranker(options: RerankerOptions): Reranker {
  const request = options.request ?? defaultRequest;
  const now = options.now ?? (() => Date.now());
  const cacheSize = options.cacheSize ?? 1024;
  const cache = new Map<string, number>();
  const stats = { requests: 0, failures: 0, cacheHits: 0, coolingDown: false };
  let consecutiveFailures = 0;
  let openUntil = 0;

  const remember = (key: string, score: number): void => {
    if (cache.size >= cacheSize) {
      // Oldest first: `Map` iterates in insertion order, and a hit re-inserts, so this is LRU enough for
      // a cache whose entries cost one prefill each to rebuild.
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, score);
  };

  const fail = (error: unknown): never => {
    consecutiveFailures += 1;
    stats.failures += 1;
    if (consecutiveFailures >= options.cooldownThreshold) {
      // Open the cooldown and reset the counter: the next probe happens after cooldownMs, and until then
      // every call answers in fusion order without touching the network.
      openUntil = now() + options.cooldownMs;
      consecutiveFailures = 0;
    }
    throw error instanceof RerankError
      ? error
      : new RerankError(
          "http",
          `rerank failed: ${error instanceof Error ? error.message : String(error)}`,
          "check the endpoint and model; results stay in fusion order until it answers",
        );
  };

  return {
    options,
    stats: () => ({ ...stats }),

    async rerank(query, documents): Promise<number[]> {
      if (options.baseUrl === "")
        throw new RerankError(
          "not_configured",
          "rerank.baseUrl is empty",
          "set rerank.baseUrl and rerank.model, or leave rerank off",
        );
      if (documents.length === 0) return [];

      const wrapped = applyQueryTemplate(options.queryTemplate, query);
      const trimmed = documents.map((text) =>
        truncateDocument(text, options.maxDocChars),
      );

      // Serve what the cache knows, and ask only for the rest — a miss on one document must not throw away
      // the scores of the others.
      const scores = Array.from({ length: documents.length }, () => 0);
      const missing: number[] = [];
      for (const [index, document] of trimmed.entries()) {
        const cached = cache.get(cacheKey(wrapped, document));
        if (cached === undefined) missing.push(index);
        else {
          scores[index] = cached;
          stats.cacheHits += 1;
        }
      }
      if (missing.length === 0) {
        stats.coolingDown = false;
        return scores;
      }

      if (now() < openUntil) {
        stats.coolingDown = true;
        throw new RerankError(
          "cooldown",
          `rerank is cooling down for another ${String(Math.ceil((openUntil - now()) / 1000))} s after ${String(options.cooldownThreshold)} consecutive failures`,
          "results stay in fusion order; the next probe happens when the cooldown ends",
        );
      }
      stats.coolingDown = false;

      const body = JSON.stringify({
        model: options.model,
        query: wrapped,
        documents: missing.map((index) => trimmed[index]),
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs);
      stats.requests += 1;

      // Only the request itself is inside the transport `catch`: a status or parse failure is already a
      // `RerankError`, and re-throwing it through `fail()` counted one failure twice — which opened the
      // cooldown at half the configured threshold. The tests found that; this shape is why.
      let response: HttpResponseLike;
      let text: string;
      try {
        response = await request(
          `${stripTrailingSeparators(options.baseUrl)}/rerank`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal: controller.signal,
          } satisfies HttpRequestInit,
        );
        text = await response.text();
      } catch (error) {
        clearTimeout(timer);
        if (controller.signal.aborted)
          return fail(
            new RerankError(
              "timeout",
              `rerank endpoint ${options.baseUrl} did not answer within ${String(options.timeoutMs)} ms`,
              "lower rerank.candidates or rerank.maxDocChars, or raise rerank.timeoutMs",
            ),
          );
        return fail(error);
      }
      clearTimeout(timer);

      if (!response.ok)
        return fail(
          new RerankError(
            "http",
            `rerank endpoint ${options.baseUrl} answered ${String(response.status)}: ${text.slice(0, 200)}`,
            "check rerank.model and that the server was started with --reranking",
          ),
        );

      let asked: number[];
      try {
        asked = parseScores(text, missing.length);
      } catch (error) {
        return fail(error);
      }
      for (const [position, index] of missing.entries()) {
        const score = asked[position] ?? Number.NEGATIVE_INFINITY;
        scores[index] = score;
        remember(cacheKey(wrapped, trimmed[index] ?? ""), score);
      }
      consecutiveFailures = 0;
      return scores;
    },
  };
}

/**
 * The rerank settings, read from the resolved configuration.
 *
 * `undefined` when no endpoint is configured — the setting is a feature that either runs or does not, and
 * an empty base URL is how it is off (§2's "an empty endpoint is not a default, it is a feature that will
 * not run").
 */
/**
 * One reranker per (endpoint, settings) for the life of the process.
 *
 * The cooldown and the score cache are the reason: a client built per call would reset both, so a dead
 * endpoint would be retried on every query and the cache would never hit — the two behaviours §5 asks for
 * exist only if the object outlives a call. `resetRerankers()` exists for tests.
 */
const registry = new Map<string, Reranker>();

export function rerankerFor(config: {
  readonly values: Readonly<Record<string, string | number | boolean>>;
}): Reranker | undefined {
  const endpoint = config.values["rerank.baseUrl"];
  if (endpoint === undefined || endpoint === "") return undefined;
  const key = JSON.stringify(
    [
      "rerank.baseUrl",
      "rerank.model",
      "rerank.candidates",
      "rerank.timeoutMs",
      "rerank.queryTemplate",
      "rerank.maxDocChars",
      "rerank.cooldownThreshold",
      "rerank.cooldownMs",
    ].map((path) => config.values[path]),
  );
  const existing = registry.get(key);
  if (existing !== undefined) return existing;
  const created = rerankerFrom(config);
  if (created !== undefined) registry.set(key, created);
  return created;
}

/** Drop every cached reranker. A test that checks cooldown or cache behaviour owns its own instance. */
export function resetRerankers(): void {
  registry.clear();
}

export function rerankerFrom(config: {
  readonly values: Readonly<Record<string, string | number | boolean>>;
}): Reranker | undefined {
  // An empty *or missing* value means off: `String(undefined)` is "undefined", which would have made an
  // unset endpoint look like a configured one — the failure mode §2 calls "an empty endpoint is not a
  // default, it is a feature that will not run".
  const raw = config.values["rerank.baseUrl"];
  if (raw === undefined || raw === "") return undefined;
  const baseUrl = String(raw);
  const number = (path: string): number => {
    const value = config.values[path];
    if (typeof value !== "number")
      throw new TypeError(`config value ${path} is not a number`);
    return value;
  };
  return createReranker({
    baseUrl,
    model: String(config.values["rerank.model"]),
    candidates: number("rerank.candidates"),
    timeoutMs: number("rerank.timeoutMs"),
    queryTemplate: String(config.values["rerank.queryTemplate"]),
    maxDocChars: number("rerank.maxDocChars"),
    cooldownThreshold: number("rerank.cooldownThreshold"),
    cooldownMs: number("rerank.cooldownMs"),
  });
}
