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
  /** `search.rankTests`; default rank tests, as §5 measured. */
  readonly ranking?: SearchOptions;
  /** Ladder growth factor; default 4, and it must be > 1 or the ladder cannot climb. */
  readonly overscan?: number;
}

export interface Retrieval {
  /** At most `k`, best first, and *every* match in scope whenever `exhaustive`. */
  readonly hits: readonly SearchHit[];
  /** `k` as asked, so a short answer can be read as short. */
  readonly requested: number;
  /** Candidates the store was asked for at the deepest rung — the cost of the scope. */
  readonly scanned: number;
  /** Of `scanned`, how many the scope or `search.rankTests` removed. */
  readonly dropped: number;
  /** True when the ladder read the whole store: `hits` is complete, not a sample. */
  readonly exhaustive: boolean;
  /** `vectorSearch` calls the ladder made. One is the loose-scope case. */
  readonly queries: number;
  /**
   * What the caller must tell the user, or `undefined` when there is nothing to say.
   * A short result, an empty index, an empty query and an unrecognised language hint
   * each produce one; none of them is a thrown error, so the agent is never blocked.
   */
  readonly notice?: string;
}

const DEFAULT_K = 10;
const DEFAULT_OVERSCAN = 4;

/** A scope with its hints resolved to the forms matching compares. */
interface PreparedScope {
  readonly pathHints: readonly string[];
  readonly languages: readonly string[];
  readonly extensions: readonly string[];
  /** Hints naming a language this build does not index; a non-empty list means "nothing to search". */
  readonly unknownLanguages: readonly string[];
}

function normalizePathHint(hint: string): string {
  return hint
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "");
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
      : `; ${dropped} of the ${scanned} nearest were excluded by ${filters}`;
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

  const ranking = options.ranking ?? { rankTests: true };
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

  let depth = Math.min(total, k);
  let queries = 0;
  for (;;) {
    const rows = store.vectorSearch(vector, depth);
    queries += 1;
    const kept = rows.filter(
      (hit) =>
        preparedMatches(hit.path, prepared) && rankable(hit.path, ranking),
    );
    if (kept.length >= k || depth >= total) {
      const hits = kept.slice(0, k);
      const exhaustive = depth >= total;
      return {
        hits,
        requested: k,
        scanned: rows.length,
        dropped: rows.length - kept.length,
        exhaustive,
        queries,
        ...(hits.length < k
          ? {
              notice: shortfallNotice(
                k,
                hits.length,
                rows.length,
                rows.length - kept.length,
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
