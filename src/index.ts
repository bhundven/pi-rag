/**
 * pi-rag — semantic code search and related tools for the pi coding agent.
 *
 * This module is the package entry point. Feature modules land per the build
 * order in `docs/SPEC.md` §12; configuration (step 1) is here, and the tools
 * that consume it are tracked as issues rather than shipped early.
 */
export const VERSION = "0.0.0";

export {
  ConfigError,
  KEYS,
  describeConfig,
  findKey,
  layerName,
  loadConfigFile,
  nearestKey,
  resolveConfig,
  type ConfigFile,
  type ConfigLayerName,
  type ConfigLayers,
  type ConfigValue,
  type KeySpec,
  type ResolvedConfig,
  type ValueType,
} from "./config/index.js";

export {
  CHARS_PER_TOKEN,
  EmbeddingsError,
  createEmbeddingsClient,
  embeddingsClientFrom,
  estimateTokens,
  planBatches,
  type EmbedPurpose,
  type EmbeddingsClient,
  type EmbeddingsClientOptions,
  type EmbeddingsErrorCode,
  type EmbeddingsResult,
  type HttpRequestInit,
  type HttpResponseLike,
  type RequestFn,
} from "./embed/index.js";

export {
  chunk,
  chunkOptionsFrom,
  contentKind,
  type Chunk,
  type ChunkOptions,
  type ContentKind,
} from "./chunk/index.js";

export {
  IndexerError,
  indexWorkspace,
  listCandidateFiles,
  stateDir,
  STATE_DIR,
  type IndexOptions,
  type IndexProgress,
  type IndexReport,
  type IndexerErrorCode,
} from "./indexer/index.js";

export {
  rankable,
  searchOptionsFrom,
  type SearchOptions,
} from "./search/index.js";

export {
  applyQueryTemplate,
  createReranker,
  rerankerFor,
  RerankError,
  resetRerankers,
  truncateDocument,
  type Reranker,
  type RerankerOptions,
  type RerankErrorCode,
  type RerankStats,
} from "./rerank/index.js";

export {
  capPerFile,
  DEFAULT_MERGE_GAP,
  DEFAULT_PER_FILE_CAP,
  DEFAULT_RANK_CONSTANT,
  fuse,
  mergeAdjacent,
  reciprocalRankFusion,
  type FusedHit,
  type FusionOptions,
  type Leg,
  type LegMatch,
} from "./search/fusion.js";

export {
  matchesScope,
  retrieve,
  type Retrieval,
  type RetrievalOptions,
  type Scope,
} from "./search/retrieval.js";

export {
  DEFAULT_K,
  formatHit,
  MAX_K,
  semanticSearch,
  staleNotice,
  type SemanticHit,
  type SemanticSearchDetails,
  type SemanticSearchOptions,
  type SemanticSearchResult,
} from "./search/semantic.js";

export {
  extensionOf,
  isCorpusExcluded,
  isTestFile,
  languageFromHint,
  languageOf,
  LANGUAGES,
  LANGUAGE_BY_EXTENSION,
  scopeNotice,
  type CorpusOptions,
} from "./corpus/index.js";

export {
  StoreError,
  openStore,
  type ChunkRecord,
  type SearchHit,
  type Store,
  type StoreErrorCode,
  type StoreHealth,
  type StoreOptions,
} from "./store/index.js";

export {
  fileSkeleton,
  formatDeclaration,
  MAX_BYTES,
  MAX_DECLARATIONS,
  MAX_DEPTH,
  type SkeletonDetails,
  type SkeletonKind,
  type SkeletonOptions,
  type SkeletonResult,
} from "./skeleton/index.js";

export {
  findGrammarsByWalk,
  GRAMMAR_FILE,
  GrammarError,
  grammarDirectory,
  grammarFor,
  hasGrammars,
  loadedGrammars,
  loadGrammar,
  resetGrammars,
  type GrammarChoice,
  type GrammarDirectory,
  type GrammarSource,
} from "./skeleton/grammars.js";

export {
  declarationsIn,
  formatLines,
  rulesFor,
  RULE_GRAMMARS,
  type Declaration,
  type OutlineRules,
} from "./skeleton/outline.js";

export {
  FLAVOR_DESCRIPTION,
  flavorOf,
  regexOutline,
  type FallbackFlavor,
} from "./skeleton/fallback.js";
