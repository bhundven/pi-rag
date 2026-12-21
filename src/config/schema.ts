/**
 * Every configuration key this build reads, with its neutral default.
 *
 * Two rules from `docs/SPEC.md` §2 govern this table:
 *
 * 1. **No machine in the defaults.** No paths, hostnames, hardware, model names
 *    or ports. A key whose value is a machine detail defaults to empty, which
 *    means "not configured" and is reported as such rather than guessed.
 * 2. **Any OpenAI-compatible endpoint.** Nothing here assumes a server, a model
 *    or a dimension.
 *
 * Keys are added by the issue that needs them, together with the default it can
 * justify. Deliberately absent, because their values are decisions this project
 * has not made yet — inventing a default here would be the "default by omission"
 * §5 criticises:
 *
 * - `rerank.*` — lands with #25, whose `maxDocChars` default is measured
 *   (prefill-bound: ~652 ms at 400 chars/doc);
 * - `includeTests` — #47 sets two different defaults, one for indexing and one
 *   for ranking;
 * - the stale-index policy (#44) and the `ast.grammarDir` override (#28).
 */

/** A leaf value in a config layer. Layers are JSON, so only these are legal. */
export type ConfigValue = string | number | boolean;

/** How a value is written in a config file, and what env/CLI strings parse to. */
export type ValueType = "string" | "url" | "integer";

export interface KeySpec {
  /** Dotted path, the only name a user or an error ever sees. */
  readonly path: string;
  readonly type: ValueType;
  /**
   * The value used when no layer sets the key. Empty string means "not
   * configured" for every key whose real value is a machine detail.
   */
  readonly fallback: ConfigValue;
  /** Environment variable that sets this key. */
  readonly env: string;
  /** Smallest legal value for an integer key. */
  readonly minimum?: number;
  /** True when an empty value disables a feature, so a report must say so. */
  readonly requiresValue?: boolean;
  /** One line for `describeConfig`, phrased so a user can act on it. */
  readonly summary: string;
}

/**
 * The keys, in reporting order. Sorted by section so `describeConfig` reads as
 * a document rather than a dump.
 */
export const KEYS: readonly KeySpec[] = [
  {
    path: "embed.baseUrl",
    type: "url",
    fallback: "",
    env: "PI_RAG_EMBED_BASE_URL",
    requiresValue: true,
    summary:
      "OpenAI-compatible embeddings endpoint; unset means semantic search is unavailable",
  },
  {
    path: "embed.model",
    type: "string",
    fallback: "",
    env: "PI_RAG_EMBED_MODEL",
    requiresValue: true,
    summary: "Model name sent to the embeddings endpoint",
  },
  {
    path: "embed.apiKey",
    type: "string",
    fallback: "",
    env: "PI_RAG_EMBED_API_KEY",
    summary:
      "Bearer token for the embeddings endpoint; prefer the env var over a file",
  },
  {
    path: "embed.dimension",
    type: "integer",
    fallback: 0,
    minimum: 0,
    env: "PI_RAG_EMBED_DIMENSION",
    summary:
      "Expected vector size; 0 accepts whatever the endpoint reports (#20 checks it)",
  },
  {
    path: "embed.maxTokensPerRequest",
    type: "integer",
    fallback: 4096,
    minimum: 1,
    env: "PI_RAG_EMBED_MAX_TOKENS_PER_REQUEST",
    summary:
      "Estimated tokens per embed request; 4,096 is the previous measured default (§4)",
  },
  {
    path: "embed.maxTextsPerRequest",
    type: "integer",
    fallback: 32,
    minimum: 1,
    env: "PI_RAG_EMBED_MAX_TEXTS_PER_REQUEST",
    summary:
      "Texts per embed request; a policy, and the token budget usually binds first",
  },
  {
    path: "embed.timeoutMs",
    type: "integer",
    fallback: 30000,
    minimum: 1,
    env: "PI_RAG_EMBED_TIMEOUT_MS",
    summary: "Per-request timeout; a policy, not a measurement",
  },
  {
    path: "chunk.maxChars",
    type: "integer",
    fallback: 2000,
    minimum: 1,
    env: "PI_RAG_CHUNK_MAX_CHARS",
    summary:
      "Chunk size in characters; 2,000/200 measured well, re-sized in tokens by #43",
  },
  {
    path: "chunk.overlapChars",
    type: "integer",
    fallback: 200,
    minimum: 0,
    env: "PI_RAG_CHUNK_OVERLAP_CHARS",
    summary: "Overlap between adjacent chunks in characters",
  },
  {
    path: "index.dir",
    type: "string",
    fallback: "",
    env: "PI_RAG_INDEX_DIR",
    summary:
      "Where the index is written; unset derives it from the project, never from the machine",
  },
];

/** Look a key up by its dotted path. */
export function findKey(path: string): KeySpec | undefined {
  return KEYS.find((key) => key.path === path);
}
