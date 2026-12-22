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
 * - the stale-index policy (#44).
 *
 * `skeleton.grammarDir` is the one key whose empty default is not a missing feature: empty means
 * "resolve the grammar directory from the installed package at runtime", never "disabled" (#28, §4).
 * It exists as an override for an unusual layout, and a value that holds no grammars is reported and
 * replaced by the resolved path rather than silently used.
 *
 * `index.includeTests` and `search.rankTests` are **two keys, not one**, and
 * deliberately so: tests are half the answer to "everywhere does this appear",
 * so they are indexed, while whether they may outrank source in a search result
 * is a separate measurement (`docs/SPEC.md` §5).
 */

/** A leaf value in a config layer. Layers are JSON, so only these are legal. */
export type ConfigValue = string | number | boolean;

/** How a value is written in a config file, and what env/CLI strings parse to. */
export type ValueType = "string" | "url" | "integer" | "boolean";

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
  /**
   * For a string key, the values it accepts. A key with one legal value is a
   * recorded decision, not a knob: the report shows it, and a typo is an error
   * that names what is supported rather than a silent default.
   */
  readonly oneOf?: readonly string[];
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
    path: "rerank.baseUrl",
    type: "url",
    fallback: "",
    env: "PI_RAG_RERANK_BASE_URL",
    requiresValue: true,
    summary:
      "Cohere-style `/rerank` endpoint; unset means results stay in fusion order and say so",
  },
  {
    path: "rerank.model",
    type: "string",
    fallback: "",
    env: "PI_RAG_RERANK_MODEL",
    requiresValue: true,
    summary: "Model name sent to the rerank endpoint",
  },
  {
    path: "rerank.candidates",
    type: "integer",
    fallback: 20,
    minimum: 1,
    env: "PI_RAG_RERANK_CANDIDATES",
    summary:
      "How many fused results to rerank; rerank is prefill-bound, so this and maxDocChars set the cost",
  },
  {
    path: "rerank.timeoutMs",
    type: "integer",
    fallback: 5000,
    minimum: 1,
    env: "PI_RAG_RERANK_TIMEOUT_MS",
    summary:
      "Per-request timeout; 20 candidates at 400 chars measured 652 ms, so this is several times the measured cost",
  },
  {
    path: "rerank.queryTemplate",
    type: "string",
    fallback: "{query}",
    env: "PI_RAG_RERANK_QUERY_TEMPLATE",
    summary:
      "How the query is wrapped before it is sent, e.g. an instruction-model prefix; `{query}` is replaced",
  },
  {
    path: "rerank.maxDocChars",
    type: "integer",
    fallback: 400,
    minimum: 1,
    env: "PI_RAG_RERANK_MAX_DOC_CHARS",
    summary:
      "Characters of each candidate sent to the reranker; the single highest-leverage knob, because rerank is prefill-bound (§5)",
  },
  {
    path: "rerank.cooldownThreshold",
    type: "integer",
    fallback: 3,
    minimum: 1,
    env: "PI_RAG_RERANK_COOLDOWN_THRESHOLD",
    summary:
      "Consecutive failures before rerank stops being called, so a dead reranker degrades once instead of timing out per query",
  },
  {
    path: "rerank.cooldownMs",
    type: "integer",
    fallback: 30000,
    minimum: 1,
    env: "PI_RAG_RERANK_COOLDOWN_MS",
    summary:
      "How long a cooldown lasts before one probe request is allowed through",
  },
  {
    path: "index.scope",
    type: "string",
    oneOf: ["text"],
    fallback: "text",
    env: "PI_RAG_INDEX_SCOPE",
    summary:
      "what is indexed — `text` reads text files only, so pdf, docx, xlsx, images and lockfiles are skipped and every skip is named",
  },
  {
    path: "index.includeTests",
    type: "boolean",
    fallback: true,
    env: "PI_RAG_INDEX_INCLUDE_TESTS",
    summary:
      "index test files; `find_usages` answers everywhere a symbol appears, and tests are half of that",
  },
  {
    path: "search.rankTests",
    type: "boolean",
    fallback: true,
    env: "PI_RAG_SEARCH_RANK_TESTS",
    summary:
      "let test files appear in search results; off is for a repository where tests crowd out source",
  },
  {
    path: "search.perFileCap",
    type: "integer",
    fallback: 3,
    minimum: 0,
    env: "PI_RAG_SEARCH_PER_FILE_CAP",
    summary:
      "at most this many chunks of one file in a result; 0 means no cap (§25's measurement sets the default)",
  },
  {
    path: "search.declarationBoost",
    type: "integer",
    fallback: 0,
    minimum: 0,
    env: "PI_RAG_SEARCH_DECLARATION_BOOST",
    summary:
      "percent added to a chunk's fused score when it opens a declaration; 0 disables it, and the default is what #25's golden-set run measured",
  },
  {
    path: "search.mergeAdjacentChars",
    type: "integer",
    fallback: 200,
    minimum: 0,
    env: "PI_RAG_SEARCH_MERGE_ADJACENT_CHARS",
    summary:
      "join same-file results whose gap is at most this many characters; 0 disables the merge",
  },
  {
    path: "skeleton.grammarDir",
    type: "string",
    fallback: "",
    env: "PI_RAG_SKELETON_GRAMMAR_DIR",
    summary:
      "Directory of tree-sitter `tree-sitter-*.wasm` grammars; empty resolves it from the installed package, and it is an override for an unusual layout rather than a way to turn grammars off",
  },
  {
    path: "index.dir",
    type: "string",
    fallback: "",
    env: "PI_RAG_INDEX_DIR",
    summary:
      "Where the index is written; unset derives it from the project, never from the machine",
  },
  {
    path: "index.freshness",
    type: "string",
    oneOf: ["check", "off"],
    fallback: "check",
    env: "PI_RAG_INDEX_FRESHNESS",
    summary:
      "`check` stats the indexed files before a search and says what changed; `off` skips it, which costs 264 ms per search on a 96k-file tree and risks a stale answer that says nothing",
  },
];

/** Look a key up by its dotted path. */
export function findKey(path: string): KeySpec | undefined {
  return KEYS.find((key) => key.path === path);
}
