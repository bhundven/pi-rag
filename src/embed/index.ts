/**
 * Embeddings client for any OpenAI-compatible endpoint (`docs/SPEC.md` §12, step 3).
 *
 * Three requirements shape this module, and each is a failure the previous build
 * had:
 *
 * 1. **A wrong dimension is a named error, not a wrong answer.** A substituted
 *    model — a different size, a different quantisation, someone else's endpoint —
 *    otherwise writes vectors that are self-consistent and silently incomparable
 *    with the index. That is the check this step exists to land before storage.
 * 2. **No machine, no vendor.** Base URL, model and dimension are configuration
 *    with neutral defaults (§2); nothing here assumes a server, a port or a model.
 * 3. **Batch on either limit.** A text count cannot keep a request legal: 32 chunks
 *    of one large file reached 42k tokens and aborted a whole index pass (§4). A
 *    request is closed when the next text would exceed the text count *or* the
 *    token budget, whichever comes first.
 *
 * `purpose` is on the interface from the start because §6's scheduling policy
 * needs to tell an interactive query embed from a batch document embed, and no
 * layer below this one can know which is which. It is **carried, not sent**: the
 * wire protocol has no field for it.
 */
import type { ResolvedConfig } from "../config/index.js";

/** Who is asking. Interactive queries may preempt batch work (§6). */
export type EmbedPurpose = "query" | "document";

/**
 * Characters per token to assume when a request is budgeted.
 *
 * Measured (spike #43) at **3.25 for C source**, 4.18 for TypeScript and ~4.0 for
 * prose, so 4 is optimistic and 3 is the safe side of the floor. The number only
 * decides how many texts travel together; it never changes a vector.
 */
export const CHARS_PER_TOKEN = 3;

/** Estimated tokens for a text, erring high rather than low. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** A response, reduced to what this client needs so tests need no server. */
export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string | undefined;
  text(): Promise<string>;
}

export interface HttpRequestInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

/** The one call the client makes. Injected by tests; `fetch` in production. */
export type RequestFn = (
  url: string,
  init: HttpRequestInit,
) => Promise<HttpResponseLike>;

/**
 * Reported before each request, so an indexer can show progress and §6's
 * scheduler can record when an interactive embed starts. This is the one place
 * `purpose` has a consumer today: the wire protocol has no field for it.
 */
export interface EmbedBatchEvent {
  readonly purpose: EmbedPurpose;
  readonly texts: number;
  readonly estimatedTokens: number;
  /** 0-based batch number and how many there are in total. */
  readonly batch: number;
  readonly batches: number;
}

export interface EmbeddingsClientOptions {
  /** Endpoint base, e.g. `http://host:8080/v1`; empty means "not configured". */
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string | undefined;
  /** Expected vector size; 0 accepts whatever the endpoint reports. */
  readonly dimension?: number | undefined;
  readonly maxTextsPerRequest: number;
  readonly maxTokensPerRequest: number;
  readonly timeoutMs: number;
  readonly request?: RequestFn | undefined;
  readonly onBatch?: ((event: EmbedBatchEvent) => void) | undefined;
}

export interface EmbeddingsResult {
  /** One vector per input text, in input order. */
  readonly vectors: readonly (readonly number[])[];
  /** Vector size, as reported by the endpoint and checked against the config. */
  readonly dimension: number;
  /** How many HTTP requests the batch took, for a caller that reports progress. */
  readonly requests: number;
}

export type EmbeddingsErrorCode =
  | "not_configured"
  | "timeout"
  | "http"
  | "invalid_response"
  | "dimension_mismatch";

export class EmbeddingsError extends Error {
  readonly code: EmbeddingsErrorCode;
  readonly hint: string;

  constructor(code: EmbeddingsErrorCode, message: string, hint: string) {
    super(message);
    this.name = "EmbeddingsError";
    this.code = code;
    this.hint = hint;
  }
}

export interface EmbeddingsClient {
  /**
   * Embed `texts`, in order.
   *
   * Throws `EmbeddingsError` for every failure: no endpoint, timeout, a non-2xx
   * response, a response that is not embeddings, or a vector size that disagrees
   * with the configuration. It never returns a vector of the wrong size.
   */
  embed(
    texts: readonly string[],
    purpose: EmbedPurpose,
  ): Promise<EmbeddingsResult>;
  readonly options: EmbeddingsClientOptions;
}

export function createEmbeddingsClient(
  options: EmbeddingsClientOptions,
): EmbeddingsClient {
  const request = options.request ?? defaultRequest;

  async function embed(
    texts: readonly string[],
    purpose: EmbedPurpose,
  ): Promise<EmbeddingsResult> {
    if (options.baseUrl === "") {
      throw new EmbeddingsError(
        "not_configured",
        "no embeddings endpoint is configured",
        "set embed.baseUrl and embed.model, or PI_RAG_EMBED_BASE_URL and PI_RAG_EMBED_MODEL",
      );
    }
    if (texts.length === 0)
      return { vectors: [], dimension: expectedDimension(), requests: 0 };

    const batches = planBatches(texts, {
      maxTexts: options.maxTextsPerRequest,
      maxTokens: options.maxTokensPerRequest,
    });

    const vectors: (readonly number[])[] = [];
    let dimension = 0;
    for (const [position, batch] of batches.entries()) {
      const batchTexts = batch.map((index) => texts[index] ?? "");
      options.onBatch?.({
        purpose,
        texts: batchTexts.length,
        estimatedTokens: batchTexts.reduce(
          (sum, text) => sum + estimateTokens(text),
          0,
        ),
        batch: position,
        batches: batches.length,
      });
      // One request at a time on purpose: every batch shares one GPU (§2), and
      // parallel requests make each one slower without finishing sooner.
      // eslint-disable-next-line no-await-in-loop
      const batchVectors = await embedBatch(batchTexts);
      for (const vector of batchVectors) {
        if (dimension === 0) dimension = vector.length;
        // One response disagreeing with itself is a substituted model too.
        assertDimension(vector.length, dimension, "within one response");
        vectors.push(vector);
      }
    }

    assertDimension(
      dimension,
      expectedDimension(),
      "against the configured dimension",
    );
    return { vectors, dimension, requests: batches.length };
  }

  async function embedBatch(
    batch: readonly string[],
  ): Promise<(readonly number[])[]> {
    const body = JSON.stringify({ input: batch, model: options.model });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const response = await request(joinUrl(options.baseUrl, "embeddings"), {
        method: "POST",
        headers: requestHeaders(options),
        body,
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new EmbeddingsError(
          "http",
          `embeddings endpoint ${options.baseUrl} returned ${response.status} ${response.statusText ?? ""}`.trim() +
            `: ${shorten(text)}`,
          "check the endpoint and model name; a 404 usually means the base URL is missing or has an extra /v1",
        );
      }
      return parseEmbeddings(text, batch.length);
    } catch (error) {
      if (error instanceof EmbeddingsError) throw error;
      if (controller.signal.aborted) {
        throw new EmbeddingsError(
          "timeout",
          `embeddings endpoint ${options.baseUrl} did not answer within ${options.timeoutMs} ms`,
          "raise embed.timeoutMs, or check whether the server is overloaded",
        );
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new EmbeddingsError(
        "http",
        `cannot reach embeddings endpoint ${options.baseUrl}: ${reason}`,
        "check the host and port, and that the server speaks the OpenAI-compatible API",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function expectedDimension(): number {
    return options.dimension ?? 0;
  }

  function assertDimension(
    actual: number,
    expected: number,
    where: string,
  ): void {
    if (expected === 0 || actual === expected) return;
    throw new EmbeddingsError(
      "dimension_mismatch",
      `embeddings from ${options.baseUrl} are ${actual}-dimensional but the configuration expects ${expected} ${where}` +
        ` (model "${options.model}")`,
      "the configured model and the endpoint disagree — set embed.dimension to the model's real size, or point the " +
        "configuration at the model you meant; an index built across two sizes cannot be searched",
    );
  }

  return { embed, options };
}

/** Build a client from a resolved config; the settings are applied, not just validated. */
export function embeddingsClientFrom(
  config: ResolvedConfig,
  request?: RequestFn,
): EmbeddingsClient {
  return createEmbeddingsClient({
    baseUrl: stringValue(config, "embed.baseUrl"),
    model: stringValue(config, "embed.model"),
    apiKey: stringValue(config, "embed.apiKey"),
    dimension: numberValue(config, "embed.dimension"),
    maxTextsPerRequest: numberValue(config, "embed.maxTextsPerRequest"),
    maxTokensPerRequest: numberValue(config, "embed.maxTokensPerRequest"),
    timeoutMs: numberValue(config, "embed.timeoutMs"),
    ...(request === undefined ? {} : { request }),
  });
}

/**
 * Group text indexes into requests.
 *
 * A request closes before the text that would exceed either limit, so both limits
 * bind. A single text larger than the token budget travels alone: splitting it is
 * not this layer's job, and a server that rejects it names its own limit.
 */
export function planBatches(
  texts: readonly string[],
  limits: { readonly maxTexts: number; readonly maxTokens: number },
): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let tokens = 0;

  for (const [index, text] of texts.entries()) {
    const estimate = estimateTokens(text);
    const wouldExceedTokens =
      current.length > 0 && tokens + estimate > limits.maxTokens;
    const wouldExceedCount = current.length >= limits.maxTexts;
    if (wouldExceedTokens || wouldExceedCount) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
    current.push(index);
    tokens += estimate;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

function parseEmbeddings(
  text: string,
  expectedCount: number,
): (readonly number[])[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidResponse(`response is not JSON: ${shorten(text)}`);
  }
  return readEmbeddings(parsed, expectedCount);
}

function readEmbeddings(
  parsed: unknown,
  expectedCount: number,
): (readonly number[])[] {
  if (!isRecord(parsed)) throw invalidResponse("response is not a JSON object");
  const data = parsed["data"];
  if (!Array.isArray(data))
    throw invalidResponse(`response has no "data" array`);
  if (data.length !== expectedCount) {
    throw invalidResponse(
      `asked for ${expectedCount} embeddings, got ${data.length}`,
    );
  }

  const ordered: { index: number; vector: number[] }[] = [];
  for (const [position, item] of data.entries()) {
    if (!isRecord(item))
      throw invalidResponse(`entry ${position} is not an object`);
    const embedding = item["embedding"];
    if (!Array.isArray(embedding)) {
      throw invalidResponse(`entry ${position} has no "embedding" array`);
    }

    const vector: number[] = [];
    for (const value of embedding) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw invalidResponse(
          `entry ${position} is not a vector of finite numbers`,
        );
      }
      vector.push(value);
    }
    if (vector.length === 0)
      throw invalidResponse(`entry ${position} is an empty vector`);

    const index = typeof item["index"] === "number" ? item["index"] : position;
    ordered.push({ index, vector });
  }

  ordered.sort((left, right) => left.index - right.index);
  return ordered.map((entry) => entry.vector);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(detail: string): EmbeddingsError {
  return new EmbeddingsError(
    "invalid_response",
    `embeddings endpoint returned something that is not embeddings: ${detail}`,
    "point embed.baseUrl at an OpenAI-compatible /embeddings route; a chat-completions route will answer 200 here too",
  );
}

function requestHeaders(
  options: EmbeddingsClientOptions,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.apiKey !== undefined && options.apiKey !== "") {
    headers.authorization = `Bearer ${options.apiKey}`;
  }
  return headers;
}

const SLASH = 0x2f;

/**
 * Join a base URL and a route with exactly one slash between them.
 *
 * The trailing slashes are trimmed by scanning from the end rather than with
 * `/\/+$/`, which is polynomial on a base URL that is mostly slashes: the engine
 * retries the anchored `+` at every offset. CodeQL flagged exactly this line, and
 * it was right to — configuration is input, and a regex that degrades on it is a
 * defect even when the input is one person's typo.
 */
function joinUrl(baseUrl: string, route: string): string {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === SLASH) end -= 1;
  return `${baseUrl.slice(0, end)}/${route}`;
}

const defaultRequest: RequestFn = (url, init) => fetch(url, init);

function shorten(text: string, limit = 200): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  return collapsed.length <= limit
    ? collapsed
    : `${collapsed.slice(0, limit)}…`;
}

function stringValue(config: ResolvedConfig, path: string): string {
  const value = config.values[path];
  if (typeof value !== "string") {
    throw new TypeError(
      `config value ${path} is not a string: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function numberValue(config: ResolvedConfig, path: string): number {
  const value = config.values[path];
  if (typeof value !== "number") {
    throw new TypeError(
      `config value ${path} is not a number: ${JSON.stringify(value)}`,
    );
  }
  return value;
}
