/**
 * Scoped retrieval: embed the query, over-fetch, filter, and say when the answer is short.
 *
 * `docs/SPEC.md` §9 records the cost this module exists to pay. `vec0` **rejects a KNN
 * query restricted by a join** — *"A LIMIT or 'k = ?' constraint is required"* — so a
 * `pathHints`/`languageHints`/`fileExtensions` restriction cannot be pushed into the
 * vector query. It has to over-fetch and post-filter, and a filtered search can
 * legitimately return fewer than `k` results.
 *
 * ## The over-fetch ladder, and why the answer is still exact
 *
 * A fixed over-fetch factor is a guess: too small and a narrow scope returns three of
 * the ten results that exist, too large and every search pays the widest scope's cost.
 * So the depth is a **ladder** — `k`, then `k × overscan`, then that × `overscan`,
 * stopping when the scope has yielded `k` hits **or when the whole store has been
 * read** (`store.count()` is the ladder's ceiling, and the store is an exact scan
 * already, so reading all of it is the true answer at the worst-case cost of one
 * unfiltered search). Two consequences worth stating, because both are user-visible:
 *
 * - a **full** result is indistinguishable from an unscoped search's: the same `k`
 *   nearest chunks that match the scope, found in one query when the scope is loose;
 * - a **short** result is not a guess. `exhaustive` is `true` exactly when the ladder
 *   reached the end of the store, and a short result can only come from that rung — so
 *   `hits` is *every* chunk in scope, and the notice says so in those words. That is
 *   what §9 asks for: "a filtered search may return fewer than `k`, which the result
 *   has to make visible rather than paper over."
 *
 * `queries` and `scanned` are returned rather than kept private, and the tests assert
 * them: the ladder's cost is otherwise invisible, and #25's per-file cap will make
 * over-fetching routine.
 *
 * ## What is filtered, in what order
 *
 * The scope (path, language, extension) and `search.rankTests` both remove candidates
 * **before** the result is truncated to `k`, because a test chunk that outranks source
 * must not consume one of the `k` slots the setting exists to free. §5 measured that
 * ranking effect in queries, so applying it after the cut would measure something else.
 */
import {
  extensionOf,
  languageFromHint,
  languageOf,
  LANGUAGES,
} from "../corpus/index.js";
import type { EmbeddingsClient } from "../embed/index.js";
import type { SearchHit, Store } from "../store/index.js";

import type { Reranker } from "../rerank/index.js";
import { RerankError } from "../rerank/index.js";

import {
  DEFAULT_MERGE_GAP,
  DEFAULT_PER_FILE_CAP,
  fuse,
  type FusedHit,
  type Leg,
} from "./fusion.js";
import { rankable, type SearchOptions } from "./index.js";

/** What a search is restricted to. Every field is optional; none means "the whole index". */
export interface Scope {
  /** Workspace-relative path prefixes — `src`, `src/chunk/`, `src/chunk/index.ts`. Not globs. */
  readonly pathHints?: readonly string[];
  /** A language name (`typescript`) or one of its extensions (`ts`, `tsx`). Case-insensitive. */
  readonly languageHints?: readonly string[];
  /** `ts` or `.ts`; case-insensitive. */
  readonly fileExtensions?: readonly string[];
}

export interface RetrievalOptions {
  readonly store: Store;
  readonly client: EmbeddingsClient;
  /** The user's question, embedded with purpose `query` — interactive, so §6 can schedule it. */
  readonly query: string;
  /** Results asked for. Default 10. */
  readonly k?: number;
  readonly scope?: Scope;
  /** `search.rankTests`, `search.perFileCap`, `search.mergeAdjacentChars`. */
  readonly ranking?: SearchOptions;
  /** Ladder growth factor; default 4, and it must be > 1 or the ladder cannot climb. */
  readonly overscan?: number;
  /**
   * Include the keyword leg. Default true; `false` exists so a golden-set run can compare the fused
   * ranking against the vector-only one it replaced (#25), rather than comparing against memory.
   */
  readonly keywordLeg?: boolean;
  /** Reranker, when one is configured. Absent means fusion order is the answer. */
  readonly reranker?: Reranker | undefined;
}

export interface Retrieval {
  /**
   * At most `k`, best first, and *every* match in scope whenever `exhaustive`. Each result carries its
   * fused score and, for every leg that produced it, that leg's rank — a cosine and a BM25 score are not
   * comparable, but their ranks are (`docs/SPEC.md` §5).
   */
  readonly hits: readonly FusedHit[];
  /** `k` as asked, so a short answer can be read as short. */
  readonly requested: number;
  /** Candidates read at the deepest rung, summed over the legs — the cost of the scope. */
  readonly scanned: number;
  /** Of `scanned`, how many the scope or `search.rankTests` removed, summed over the legs. */
  readonly dropped: number;
  /** True when the ladder read the whole store: `hits` is complete, not a sample. */
  readonly exhaustive: boolean;
  /** `vectorSearch` calls the ladder made. One is the loose-scope case. */
  readonly queries: number;
  /**
   * What happened to the reranker, when one was configured. Absent when rerank is off, so "not reported"
   * cannot be confused with "reported as skipped" — §4's rule about degraded paths is that they say so.
   */
  readonly rerank?:
    | { readonly applied: true; readonly candidates: number }
    | {
        readonly applied: false;
        readonly reason: "cooldown" | "error" | "empty";
        readonly message: string;
      };
  /**
   * What the caller must tell the user, or `undefined` when there is nothing to say.
   * A short result, an empty index, an empty query and an unrecognised language hint
   * each produce one; none of them is a thrown error, so the agent is never blocked.
   */
  readonly notice?: string;
}

const DEFAULT_K = 10;
const DEFAULT_OVERSCAN = 4;

/** Used when a caller passes no ranking options at all, which only tests and the bench do. */
const DEFAULT_RANKING: SearchOptions = {
  rankTests: true,
  perFileCap: DEFAULT_PER_FILE_CAP,
  mergeGapChars: DEFAULT_MERGE_GAP,
  declarationBoost: 0,
};

/** A scope with its hints resolved to the forms matching compares. */
interface PreparedScope {
  readonly pathHints: readonly string[];
  readonly languages: readonly string[];
  readonly extensions: readonly string[];
  /** Hints naming a language this build does not index; a non-empty list means "nothing to search". */
  readonly unknownLanguages: readonly string[];
}

function normalizePathHint(hint: string): string {
  const unified = hint.trim().replaceAll("\\", "/");
  const withoutDot = unified.startsWith("./") ? unified.slice(2) : unified;
  // Trailing separators are stripped by index rather than by `/+$`: a regex anchored with a quantifier
  // on a user-supplied string is the polynomial-ReDoS shape CodeQL flags, and a loop cannot backtrack.
  let end = withoutDot.length;
  while (end > 0 && withoutDot[end - 1] === "/") end -= 1;
  return withoutDot.slice(0, end);
}

function normalizeExtension(hint: string): string {
  return hint.trim().toLowerCase().replace(/^\./u, "");
}

function prepareScope(scope: Scope): PreparedScope {
  const unknownLanguages: string[] = [];
  const languages: string[] = [];
  for (const hint of scope.languageHints ?? []) {
    const language = languageFromHint(hint);
    if (language === undefined) unknownLanguages.push(hint);
    else if (!languages.includes(language)) languages.push(language);
  }
  return {
    pathHints: (scope.pathHints ?? [])
      .map(normalizePathHint)
      .filter((hint) => hint !== ""),
    languages,
    extensions: (scope.fileExtensions ?? [])
      .map(normalizeExtension)
      .filter((hint) => hint !== ""),
    unknownLanguages,
  };
}

/**
 * True when `path` is inside a path hint: the hint itself, or a directory on a
 * **segment boundary**. `src` matches `src/a.ts` and not `srcfoo.ts`, because a
 * prefix that ignores the separator would silently widen every scope.
 */
function pathMatches(path: string, hint: string): boolean {
  return path === hint || path.startsWith(`${hint}/`);
}

/** True when a path passes every hint that was asked for. An empty scope passes everything. */
export function matchesScope(path: string, scope: Scope): boolean {
  return preparedMatches(path, prepareScope(scope));
}

/** The same question with the hints already resolved, so a per-candidate filter prepares once. */
function preparedMatches(path: string, prepared: PreparedScope): boolean {
  if (prepared.unknownLanguages.length > 0) return false;
  if (
    prepared.pathHints.length > 0 &&
    !prepared.pathHints.some((hint) => pathMatches(path, hint))
  )
    return false;
  if (
    prepared.languages.length > 0 &&
    !prepared.languages.includes(languageOf(path) ?? "")
  )
    return false;
  if (prepared.extensions.length > 0) {
    const extension = extensionOf(path);
    if (extension === undefined || !prepared.extensions.includes(extension))
      return false;
  }
  return true;
}

/** The filters in words, for a notice a user can act on. Empty when nothing is filtered. */
function describeFilters(scope: PreparedScope, ranking: SearchOptions): string {
  const bits: string[] = [];
  if (scope.pathHints.length > 0)
    bits.push(`pathHints ${scope.pathHints.join(", ")}`);
  if (scope.languages.length > 0)
    bits.push(`languageHints ${scope.languages.join(", ")}`);
  if (scope.extensions.length > 0)
    bits.push(
      `fileExtensions ${scope.extensions.map((hint) => `.${hint}`).join(", ")}`,
    );
  if (!ranking.rankTests)
    bits.push("search.rankTests is false, so test files are not ranked");
  return bits.join("; ");
}

function plural(count: number): string {
  return count === 1 ? "chunk" : "chunks";
}

function shortfallNotice(
  requested: number,
  hits: number,
  scanned: number,
  dropped: number,
  total: number,
  filters: string,
): string {
  const head = `asked for ${requested}, found ${hits}`;
  if (total <= hits)
    return `${head}: the index holds ${total} ${plural(total)}, so there is nothing else to return`;
  const why =
    filters === ""
      ? ""
      : `; ${dropped} of the ${scanned} candidates were excluded by ${filters}`;
  return `${head}: these are all the chunks in scope — the index holds ${total} ${plural(
    total,
  )}${why}`;
}

function emptyResult(requested: number, notice: string): Retrieval {
  return {
    hits: [],
    requested,
    scanned: 0,
    dropped: 0,
    exhaustive: true,
    queries: 0,
    notice,
  };
}

/**
 * Search the index for `query`, scoped, and never fail silently.
 *
 * Throws only for a programming error (`k` or `overscan` out of range): an embedding
 * failure is the client's `EmbeddingsError` and the caller decides, because §2's
 * fail-open rule is about the tool's answer, not about this layer inventing one.
 */
export async function retrieve(options: RetrievalOptions): Promise<Retrieval> {
  const k = options.k ?? DEFAULT_K;
  if (!Number.isInteger(k) || k < 1)
    throw new TypeError(
      `k must be a positive integer, not ${String(options.k)}`,
    );
  const overscan = options.overscan ?? DEFAULT_OVERSCAN;
  if (!Number.isFinite(overscan) || overscan <= 1)
    throw new TypeError(
      `overscan must be a number greater than 1, not ${String(options.overscan)}`,
    );

  const query = options.query.trim();
  if (query === "")
    return emptyResult(k, "the query is empty, so nothing was searched");

  const prepared = prepareScope(options.scope ?? {});
  if (prepared.unknownLanguages.length > 0) {
    // Closed on nonsense arguments, open on a broken endpoint: a hint this build does
    // not index returns nothing and names what it does index, rather than quietly
    // answering from outside the scope that was asked for.
    return emptyResult(
      k,
      `languageHints ${prepared.unknownLanguages.join(", ")}: not a language this build indexes, so nothing was searched — it reads ${LANGUAGES.join(", ")}`,
    );
  }

  const ranking = options.ranking ?? DEFAULT_RANKING;
  const { store, client } = options;
  const total = store.count();
  if (total === 0)
    return emptyResult(
      k,
      "the index holds no chunks, so there is nothing to search: index the workspace first, or check that index.dir points at the index you meant",
    );

  // Embedded once, before the ladder: the ladder reads the store, and §6 wants the one
  // interactive embed to be the query's, not one per rung.
  const { vectors } = await client.embed([query], "query");
  const vector = vectors[0];
  if (vector === undefined)
    throw new TypeError(
      "the embeddings client returned no vector for one text, which it promises never to do",
    );

  // Both legs read the same depth, and each is filtered *before* fusion: a scope means "search this
  // part of the corpus", so removing a candidate afterwards would let it consume a rank it never earned.
  let depth = Math.min(total, k);
  let queries = 0;
  for (;;) {
    const vectorRows = store.vectorSearch(vector, depth);
    // The keyword leg takes the same depth, because FTS5's `LIMIT` is the only place it can be bounded:
    // it returns matches by relevance, and asking for more is the only way to see further down.
    const keywordRows =
      options.keywordLeg === false ? [] : store.keywordSearch(query, depth);
    queries += 1;
    const keep = (rows: readonly SearchHit[]): SearchHit[] =>
      rows.filter(
        (hit) =>
          preparedMatches(hit.path, prepared) && rankable(hit.path, ranking),
      );
    const legs: { leg: Leg; hits: SearchHit[] }[] = [
      { leg: "vector", hits: keep(vectorRows) },
    ];
    if (options.keywordLeg !== false)
      legs.push({ leg: "keyword", hits: keep(keywordRows) });

    const fused = fuse(legs, {
      k,
      perFileCap: ranking.perFileCap,
      mergeGap: ranking.mergeGapChars,
      declarationBoost: ranking.declarationBoost / 100,
    });
    // The ladder stops when the fusion has produced enough, or when both legs have been read to the
    // end: `fuse` can return fewer than `k` from more than `k` candidates (the cap and the merge remove
    // results), so the test is on the fused count rather than on the candidates.
    if (fused.length >= k || depth >= total) {
      // The ladder is sequential by design — each rung's depth depends on what the previous rung found —
      // so there is nothing to run in parallel here.
      // eslint-disable-next-line no-await-in-loop -- see above
      const reranked = await maybeRerank({
        store,
        reranker: options.reranker,
        query,
        fused,
        k,
      });
      const exhaustive = depth >= total;
      // Summed over the legs, because "how much did the search read" is a cost the caller pays once.
      const scanned = vectorRows.length + keywordRows.length;
      const dropped =
        vectorRows.length -
        (legs[0]?.hits.length ?? 0) +
        (keywordRows.length - (legs[1]?.hits.length ?? 0));
      return {
        hits: reranked.hits,
        requested: k,
        scanned,
        dropped,
        exhaustive,
        queries,
        ...(reranked.report === undefined ? {} : { rerank: reranked.report }),
        ...(fused.length < k
          ? {
              notice: shortfallNotice(
                k,
                fused.length,
                scanned,
                dropped,
                total,
                describeFilters(prepared, ranking),
              ),
            }
          : {}),
      };
    }
    depth = Math.min(total, depth * overscan);
  }
}

/**
 * Reorder fused results with the reranker, or keep them and say why not.
 *
 * **Fail open, always** (§2 and §5): a reranker that is down, slow, cooling down or answering nonsense
 * leaves the fused order alone and the search still answers. The one thing it must never do is fail
 * silently — a result set in fusion order that *looks* reranked is the `rerank.*` trap §5 records — so the
 * reason travels on `Retrieval.rerank` and the tool repeats it.
 *
 * Only the first `candidates` are reranked: rerank is prefill-bound, so its cost is what it reads, and a
 * result that was going to be tenth by fusion is not worth 400 characters of prefill. The rest keep their
 * fused order *after* the reranked block, which is why the scores are never compared across the boundary.
 */
async function maybeRerank(input: {
  readonly store: Store;
  readonly reranker: Reranker | undefined;
  readonly query: string;
  readonly fused: readonly FusedHit[];
  readonly k: number;
}): Promise<{
  readonly hits: readonly FusedHit[];
  readonly report?: NonNullable<Retrieval["rerank"]>;
}> {
  const { store, reranker, query, fused, k } = input;
  if (reranker === undefined || fused.length === 0) return { hits: fused };

  const window = fused.slice(0, reranker.options.candidates);
  // A merged result's `key` names a range that has no row, so the text comes from the chunks it was made
  // of. Asking for the range is how the first version of this shipped a reranker that never ran: every
  // document came back empty and the step reported "no text" instead of scoring.
  const texts = store.texts(window.flatMap((hit) => hit.parts));
  const documents = window.map((hit) =>
    hit.parts
      .map((part) => texts.get(part) ?? "")
      .filter((text) => text !== "")
      .join("\n"),
  );
  if (documents.every((document) => document === ""))
    return {
      hits: fused,
      report: {
        applied: false,
        reason: "empty",
        message:
          "rerank was skipped: the store returned no text for the candidates, so there was nothing to score",
      },
    };

  try {
    const scores = await reranker.rerank(query, documents);
    const reranked = window
      .map((hit, index) => ({
        hit,
        // The reranker's order is the new order; its score is a logit and never mixed with a fused score.
        relevance: scores[index] ?? Number.NEGATIVE_INFINITY,
      }))
      .toSorted((left, right) => right.relevance - left.relevance)
      .map((entry) => entry.hit);
    return {
      hits: [...reranked, ...fused.slice(window.length)].slice(0, k),
      report: { applied: true, candidates: window.length },
    };
  } catch (error) {
    if (!(error instanceof RerankError)) throw error;
    return {
      hits: fused,
      report: {
        applied: false,
        reason: error.code === "cooldown" ? "cooldown" : "error",
        message: `results are in fusion order: ${error.message}`,
      },
    };
  }
}
