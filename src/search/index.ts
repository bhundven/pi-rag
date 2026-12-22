/**
 * What a search may return — the ranking half of the corpus decision.
 *
 * Two settings, not one (`docs/SPEC.md` §5). Indexing a file and letting it
 * outrank source are different questions with different costs: indexing a test
 * file costs an embedding per chunk and buys an answer `find_usages` needs,
 * while ranking it costs nothing and can push the file a user wanted from rank 1
 * to rank 2. `index.includeTests` answers the first, `search.rankTests` the
 * second, and `docs/SPEC.md` §5 records the measurement behind each default.
 *
 * The test predicate itself lives in `../corpus/index.js`, so the indexer and the
 * ranking cannot disagree about what a test is.
 */
import type { ResolvedConfig } from "../config/index.js";
import { isTestFile } from "../corpus/index.js";

export interface SearchOptions {
  /** `search.rankTests`: let chunks from test files appear in results. */
  readonly rankTests: boolean;
  /** `search.perFileCap`: at most this many chunks of one file, before the adjacent merge. */
  readonly perFileCap: number;
  /** `search.mergeAdjacentChars`: join same-file results at most this many characters apart. */
  readonly mergeGapChars: number;
  /** `search.declarationBoost`: percent added to a declaration chunk's fused score; 0 disables it. */
  readonly declarationBoost: number;
}

/** The search settings, read from the resolved configuration. */
export function searchOptionsFrom(config: ResolvedConfig): SearchOptions {
  const rankTests = config.values["search.rankTests"];
  if (typeof rankTests !== "boolean") {
    throw new TypeError(
      `config value search.rankTests is not a boolean: ${JSON.stringify(rankTests)}`,
    );
  }
  return {
    rankTests,
    perFileCap: integerValue(config, "search.perFileCap"),
    mergeGapChars: integerValue(config, "search.mergeAdjacentChars"),
    declarationBoost: integerValue(config, "search.declarationBoost"),
  };
}

function integerValue(config: ResolvedConfig, path: string): number {
  const value = config.values[path];
  if (typeof value !== "number") {
    throw new TypeError(
      `config value ${path} is not an integer: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * True when a chunk from `path` may be ranked. A test file that was not indexed
 * has no chunks to rank, so this only ever removes files that were indexed.
 */
export function rankable(path: string, options: SearchOptions): boolean {
  return options.rankTests || !isTestFile(path);
}
