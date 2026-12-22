/**
 * What counts as corpus, in one place.
 *
 * Two rules live here, and they have the same audience: the retrieval bench and
 * the indexer must agree on what a file is, or a number measured by one says
 * nothing about the other. `docs/SPEC.md` §5 states the decision; this module is
 * where it is applied, and `test/corpus-scope.test.ts` pins it.
 *
 * **File types.** `TEXT_FILE` is the deliberate scope — not a fallback. A type
 * is listed when the indexer is expected to read and chunk it. Named exclusions,
 * because a silent one is a bug:
 *
 * - **non-code content** — pdf, docx, xlsx and images. No extractor, so nothing
 *   to embed; `index.scope` says so in the configuration and `scopeNotice` says
 *   so for the file, because "indexed nothing and said nothing" is the silent
 *   fallback §4 forbids.
 * - **lockfiles** — generated, and measured: `package-lock.json` alone was 109
 *   of 291 chunks (37%) of this corpus for **no metric and no rank**, so it is
 *   index cost with no answer behind it.
 * - **extensionless files** — `.gitignore`, `.prettierrc`, `Makefile`. A question
 *   about `.gitignore` cannot be answered while it is out of scope, so a golden
 *   query may not expect one.
 * - `.rs` **is** in scope. tree-sitter's own implementation is 105 Rust files,
 *   and a syntax-variety corpus with its implementation out of scope measures
 *   fixture grammars instead of the project (#68). Adding a language is a scope
 *   decision, and this one was made with the corpus that needed it.
 *
 * **Tests** are indexed but may be kept out of *ranking* — two different
 * questions, two settings. `isTestFile` is the rule both the index setting
 * (`index.includeTests`) and the ranking setting (`search.rankTests`) read, so
 * "test" cannot mean one thing to the indexer and another to the search.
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
import type { ResolvedConfig } from "../config/index.js";

export const TEXT_FILE =
  /\.(ts|tsx|mts|cts|js|mjs|cjs|rs|md|json|ya?ml|sh|py|c|h)$/u;

/**
 * The language a file is written in, keyed by its extension.
 *
 * This is here, beside `TEXT_FILE`, for the same reason `isTestFile` is: a language
 * hint on a search (`languageHints`, `docs/SPEC.md` §5) and the extension the
 * indexer reads are two views of one fact, and two tables would let them disagree
 * — a `.mts` file indexed as corpus and a `languageHints: ["typescript"]` search
 * that cannot find it. `.tsx` is TypeScript, not a language of its own, because a
 * user scoping a search to TypeScript means both.
 *
 * Only extensions in `TEXT_FILE` appear: a language the indexer does not read
 * cannot be a language a search finds, and listing it would promise a result the
 * corpus decision refuses to produce.
 */
export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  md: "markdown",
  json: "json",
  yml: "yaml",
  yaml: "yaml",
  sh: "shell",
  py: "python",
  c: "c",
  h: "c",
};

/** Generated from a dependency resolver; no prose, and no answer of its own. */
const LOCKFILE_NAME =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum|[^/]+\.lock)$/u;

/** A directory that holds tests, as every ecosystem names one. */
const TEST_DIR = /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/u;

/** The last path segment, without a regex: the file name is what the rules below look at. */
function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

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
 *
 * `.pi/` is the **tool's own state**: the agent's sessions and quirks, and — from #18/#22 — the vector
 * store and its manifest. Indexing it is circular twice over (a store of the index, and a manifest
 * that changes whenever it is written) and it is not the user's source. Found in the wild: a checkout
 * indexed by an earlier build carried `.pi/pi-rag/manifest.json` as a corpus file, and the bench
 * reported it as an untracked corpus file that would change the digest the moment it was committed.
 */
export const NEVER_CORPUS_DIRS = ["bench/", "bench/golden/", ".pi/"] as const;

/**
 * What the settings say the corpus is.
 *
 * `scope` has one legal value today. A second one (`text+documents`, say) may
 * only arrive together with the extractor that implements it — a value that is
 * validated and reported but never applied is the `rerank.*` trap §5 records.
 */
export interface CorpusOptions {
  /** `index.scope`; the sentence a skip reports quotes this value. */
  readonly scope: string;
  /** `index.includeTests`: index test files. */
  readonly includeTests: boolean;
}

/** True when a corpus-relative path must not be indexed. */
export function isCorpusExcluded(
  path: string,
  extra: readonly string[] = [],
): boolean {
  if (NEVER_CORPUS.some((entry) => entry === path)) return true;
  if (NEVER_CORPUS_DIRS.some((prefix) => path.startsWith(prefix))) return true;
  return extra.includes(path);
}

/** True when the path has an extension the indexer reads. */
export function hasTextExtension(path: string): boolean {
  return TEXT_FILE.test(path);
}

/** The extension after the last dot of the last path segment, lower-cased. */
export function extensionOf(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot <= slash + 1) return undefined;
  return path.slice(dot + 1).toLowerCase();
}

/** The language a file is written in, or `undefined` when it is not one this build reads. */
export function languageOf(path: string): string | undefined {
  const extension = extensionOf(path);
  return extension === undefined ? undefined : LANGUAGE_BY_EXTENSION[extension];
}

/**
 * The canonical language behind a hint, or `undefined` when this build has none.
 *
 * A hint may be a name (`typescript`) or any extension that owns it (`ts`, `tsx`),
 * because both are what a person types and an unrecognised hint must produce no
 * results rather than unfiltered ones.
 */
export function languageFromHint(hint: string): string | undefined {
  const name = hint.trim().toLowerCase().replace(/^\./u, "");
  const byExtension = LANGUAGE_BY_EXTENSION[name];
  if (byExtension !== undefined) return byExtension;
  return Object.values(LANGUAGE_BY_EXTENSION).find((value) => value === name);
}

/** Every language this build can find, deduplicated and sorted, for an error to name. */
export const LANGUAGES: readonly string[] = [
  ...new Set(Object.values(LANGUAGE_BY_EXTENSION)),
].toSorted();

/** True when the path names a lockfile rather than something to read. */
export function isLockfile(path: string): boolean {
  return LOCKFILE_NAME.test(path);
}

/** True when the file type is in the indexed scope. */
export function isTextFile(path: string): boolean {
  return hasTextExtension(path) && !isLockfile(path);
}

/**
 * True when the path is a test: a test directory, a `test_` prefix, or a `.test.`/`.spec.` segment.
 *
 * Matched by splitting the file name rather than by one combined regex. The regex version —
 * `(?:^|/)(?:test_[^/]+|[^/]+\.(?:test|spec)\.[^/]+)$` — is the polynomial-ReDoS shape CodeQL flags: two
 * unbounded `[^/]+` groups with fixed literals between them backtrack quadratically on names built from
 * repeated `.test.`/`.spec.`. Splitting is linear and says the same thing.
 */
export function isTestFile(path: string): boolean {
  if (TEST_DIR.test(path)) return true;
  const name = baseName(path);
  if (name.startsWith("test_")) return true;
  const parts = name.split(".");
  // The marker must be a segment of its own with something after it: `chunk.test.ts`, not `chunk.test`.
  for (let index = 1; index < parts.length - 1; index += 1)
    if (parts[index] === "test" || parts[index] === "spec") return true;
  return false;
}

/** The corpus settings, read from the resolved configuration. */
export function corpusOptionsFrom(config: ResolvedConfig): CorpusOptions {
  return {
    scope: textValue(config, "index.scope"),
    includeTests: booleanValue(config, "index.includeTests"),
  };
}

/**
 * True when a file is indexed under these settings. Two separate reasons a file
 * is not: its type, and — for the indexing setting only — being a test.
 */
export function isIndexable(path: string, options: CorpusOptions): boolean {
  if (!isTextFile(path)) return false;
  return options.includeTests || !isTestFile(path);
}

/**
 * The sentence a user reads when a file is out of scope, or `undefined` when it
 * is in scope. A skip that says nothing is the silent fallback §4 forbids, and
 * "indexed nothing" for a `.pdf` is exactly what the previous build did.
 *
 * The instrument (`bench/`) is not reported here: it is not a file the tool
 * declined to read, it is a file that is not corpus at all.
 */
export function scopeNotice(
  path: string,
  options: CorpusOptions,
): string | undefined {
  if (isIndexable(path, options)) return undefined;
  if (isCorpusExcluded(path)) return undefined;
  if (isLockfile(path)) {
    return `${path}: skipped — a lockfile is generated and has no prose to embed (index.scope is ${options.scope})`;
  }
  if (hasTextExtension(path) && isTestFile(path)) {
    return `${path}: skipped — index.includeTests is false, so test files are not indexed (search.rankTests only affects ranking, and an unindexed file cannot be ranked)`;
  }
  return `${path}: skipped — index.scope is ${options.scope}: text files only, so pdf, docx, xlsx, images and other non-code files are not read`;
}

function textValue(config: ResolvedConfig, path: string): string {
  const value = config.values[path];
  if (typeof value !== "string") {
    throw new TypeError(
      `config value ${path} is not a string: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function booleanValue(config: ResolvedConfig, path: string): boolean {
  const value = config.values[path];
  if (typeof value !== "boolean") {
    throw new TypeError(
      `config value ${path} is not a boolean: ${JSON.stringify(value)}`,
    );
  }
  return value;
}
