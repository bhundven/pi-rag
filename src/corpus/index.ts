/**
 * What counts as corpus, in one place.
 *
 * Two rules live here, and they have the same audience: the retrieval bench and
 * the indexer must agree on what a file is, or a number measured by one says
 * nothing about the other.
 *
 * **File types.** `TEXT_FILE` is the deliberate, current scope — not a fallback.
 * A type is listed when the indexer is expected to read and chunk it. Notable
 * exclusions, named because a silent one is a bug:
 *
 * - `.rs` — tree-sitter's own implementation is 105 such files in `crates/`;
 *   adding one language is a scope decision, not a formatting detail.
 * - extensionless files — `.gitignore`, `.prettierrc`, `Makefile`. A question
 *   about `.gitignore` cannot be answered while it is out of scope, so a golden
 *   query may not expect one.
 * - `.lock` and binary assets — no prose to embed.
 *
 * ## Why the answer key is excluded by rule, not by path
 *
 * The bench used to exclude the golden set and the baseline by their *resolved*
 * paths. Point `BENCH_GOLDEN` at a file outside the corpus — the obvious way to
 * try a variant set — and the real `bench/golden/*.json` stopped being excluded
 * and entered the corpus as text. The answer key then competes with the answers.
 * Observed twice, and it changed the chunk count both times.
 *
 * So the exclusions below are relative paths inside the corpus, and they hold no
 * matter what the environment points at.
 */

export const TEXT_FILE =
  /\.(ts|tsx|mts|cts|js|mjs|cjs|md|json|ya?ml|sh|py|c|h)$/u;

/** Relative to the corpus root. Never corpus: a recorded answer is not an input. */
export const NEVER_CORPUS = ["bench/baseline.json"] as const;

/**
 * Directory prefixes, relative to the corpus root.
 *
 * `bench/` is the **instrument, not the corpus**: the golden sets (answer keys), the recorded
 * baseline, and this directory's own README. Leaving it indexed made the benchmark circular —
 * editing `bench/README.md` changed the corpus, so a documentation fix moved `recall@5` by a query
 * (0.880 -> 0.860) and invalidated the baseline that the same commit had just recorded. An
 * instrument cannot be part of the thing it measures.
 */
export const NEVER_CORPUS_DIRS = ["bench/", "bench/golden/"] as const;

/**
 * True when a corpus-relative path must not be indexed.
 *
 * `extra` carries paths that only matter for this run: the golden and baseline
 * files the environment named, and the bench script itself, which spells out
 * every query in its own source.
 */
export function isCorpusExcluded(
  path: string,
  extra: readonly string[] = [],
): boolean {
  if (NEVER_CORPUS.some((entry) => entry === path)) return true;
  if (NEVER_CORPUS_DIRS.some((prefix) => path.startsWith(prefix))) return true;
  return extra.includes(path);
}

/** True when the file type is in the indexed scope. */
export function isTextFile(path: string): boolean {
  return TEXT_FILE.test(path);
}
