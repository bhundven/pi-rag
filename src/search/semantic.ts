/**
 * `search_semantic`: the tool body, with no pi import.
 *
 * The registration (`pi.registerTool`) is one thin layer on top of this, so everything that decides
 * what a user sees is testable without a harness, a model or an endpoint — and the harness then tests
 * what pi *does* with the result rather than re-testing this.
 *
 * `docs/SPEC.md` §1 says what this tool has to be, and each requirement is a branch here:
 *
 * 1. **File, line range and score.** A hit is `<path>:<startLine>-<endLine>  <score>`. A miss is
 *    therefore visible: an empty result says why it is empty, instead of returning silence that looks
 *    like "nothing in this corpus mentions it".
 * 2. **Never block the agent (§2, fail open).** Four different things can keep a search from running —
 *    no endpoint, no index, a dead endpoint, an index from another model — and every one of them
 *    returns advice plus a plain-search suggestion, not an exception. The two cases that are *not*
 *    fail-open are a caller mistake (`k` outside its bounds) and an index this build cannot read: an
 *    agent can fix the first by asking again, and no answer at all is better than a wrong one for the
 *    second.
 * 3. **Never silently use a stale index (§5).** `index.freshness` is `check` by default: the pass's
 *    watermark is compared with the files and directories the manifest recorded, and the results are
 *    returned with a sentence saying what moved. `off` exists for a very large tree and says so *every*
 *    time, because a stale answer with no sentence is the footgun the setting could otherwise be.
 *
 * The store is opened per call and closed again: pi starts a process per session, so there is no
 * long-lived handle to keep, and #24 is where a loaded-at-start-up index is measured.
 */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";

import type { ResolvedConfig } from "../config/index.js";
import { ConfigError, configFor } from "../config/index.js";
import { EmbeddingsError, embeddingsClientFrom } from "../embed/index.js";
import type { EmbeddingsClient } from "../embed/index.js";
import {
  checkFreshness,
  IndexerError,
  readManifest,
  stateDir,
  type Freshness,
} from "../indexer/index.js";
import { rerankerFor } from "../rerank/index.js";
import { openStore, StoreError } from "../store/index.js";

import { searchOptionsFrom } from "./index.js";
import { retrieve, type Retrieval, type Scope } from "./retrieval.js";

/** What an agent may ask for. A cap, because `k` is what the ladder's first rung costs. */
export const MAX_K = 50;
export const DEFAULT_K = 10;

export interface SemanticSearchOptions {
  /** The workspace root — pi's `cwd`, never a configured path (§2: no machine in the defaults). */
  readonly root: string;
  readonly query: string;
  readonly k?: number;
  readonly scope?: Scope;
  readonly config?: ResolvedConfig;
  /** Clock override, so the "12 minutes ago" in a stale notice is testable. */
  readonly now?: number;
  /** Client override, for tests and for a caller that already has one. */
  readonly client?: EmbeddingsClient;
  readonly storePath?: string;
  readonly manifestPath?: string;
}

/**
 * One result line's worth of detail, for a caller that wants the payload rather than the prose.
 *
 * `sources` is the part `docs/SPEC.md` §5 asks for: a cosine and a BM25 score are not comparable, but
 * their ranks are, so each leg that matched says at what rank. It is in `content` as well as here
 * because `details` is persisted for the UI and programmatic callers but is **not** what the model
 * reads — so a leg that only appeared there would be invisible to the agent that needs it.
 */
export interface SemanticHit {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Reciprocal rank fusion score. Orders this query's results, and means nothing across queries. */
  readonly score: number;
  readonly sources: readonly {
    readonly leg: string;
    readonly rank: number;
    readonly score: number;
  }[];
}

export interface SemanticSearchDetails {
  /**
   * Why the result is what it is. Every branch that is not `results` is a reason a user must be told
   * about; none of them is silence.
   */
  readonly kind:
    | "results"
    | "no-endpoint"
    | "no-index"
    | "endpoint-failed"
    | "invalid-arguments"
    | "invalid-config"
    | "invalid-index";
  readonly hits: readonly SemanticHit[];
  /** The sentence a user reads when the answer needs qualifying: stale, short, or unavailable. */
  readonly notice?: string;
  readonly freshness?: Freshness;
  /** The ladder's cost, so a narrow scope's over-fetch is visible rather than inferred. */
  readonly retrieval?: {
    readonly requested: number;
    readonly scanned: number;
    readonly dropped: number;
    readonly exhaustive: boolean;
    readonly queries: number;
    readonly rerank?: unknown;
  };
  /**
   * `index.freshness`, so an `off` answer can never be mistaken for a checked one. `"unknown"` when
   * the configuration itself could not be read, which is the one case where the setting is not known.
   */
  readonly freshnessSetting: string;
}

/** pi's tool result shape, structurally: `content` is what the model reads, `details` what it keeps. */
export interface SemanticSearchResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly details: SemanticSearchDetails;
  readonly isError: boolean;
}

function result(
  kind: SemanticSearchDetails["kind"],
  text: string,
  details: Omit<SemanticSearchDetails, "kind" | "hits"> &
    Partial<Pick<SemanticSearchDetails, "hits">>,
  isError = false,
): SemanticSearchResult {
  return {
    content: [{ type: "text", text }],
    details: { kind, hits: [], ...details },
    isError,
  };
}

/**
 * One line per hit: file, 1-based line range, fused score, and which legs found it at what rank.
 *
 * `src/store/index.ts:64-76  0.032  vector#1+keyword#3` — the score orders the results, and the legs
 * say why. The leg list is last so a reader can stop after the score, and `+` joins them because a
 * result found by both legs is one result, not two.
 */
export function formatHit(hit: {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly matches: readonly { readonly leg: string; readonly rank: number }[];
}): string {
  const lines =
    hit.startLine === hit.endLine
      ? `${hit.startLine}`
      : `${hit.startLine}-${hit.endLine}`;
  const legs = hit.matches
    .map((match) => `${match.leg}#${String(match.rank)}`)
    .join("+");
  return `${hit.path}:${lines}  ${hit.score.toFixed(3)}  ${legs}`;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** `14:02` in local time: what a person compares against their own clock. */
function clockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** `under a minute`, `12 minutes ago`, `3 hours ago` — the age a notice quotes. */
function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute ago";
  if (minutes < 60)
    return `${minutes} ${plural(minutes, "minute", "minutes")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${plural(hours, "hour", "hours")} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${plural(days, "day", "days")} ago`;
}

/**
 * §5's sentence, with the counts it promises.
 *
 * A directory whose mtime moved is reported as **a directory changed**, never as a count of added
 * files: a stat sweep cannot see names, and an invented number is worse than an honest one.
 */
export function staleNotice(freshness: Freshness): string {
  const parts: string[] = [];
  if (freshness.changed > 0)
    parts.push(
      `${freshness.changed} ${plural(freshness.changed, "file", "files")} changed`,
    );
  if (freshness.deleted > 0)
    parts.push(
      `${freshness.deleted} ${plural(freshness.deleted, "was", "were")} deleted`,
    );
  if (freshness.directoryChanged)
    parts.push("an indexed directory changed, so files may have been added");
  const pass =
    freshness.watermarkMs === 0
      ? "no pass is recorded"
      : `the last pass at ${clockTime(freshness.watermarkMs)} (${ageText(freshness.ageMs)})`;
  // §5's sentence, with its conjunction: "3 files changed and 1 was deleted", not a comma list.
  const what =
    parts.length <= 1
      ? parts.join("")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  return `the index is stale: ${what} since ${pass}; these results may predate them`;
}

const FRESHNESS_OFF =
  "index freshness checking is off — results may omit recent changes";

const PLAIN_SEARCH =
  "use grep or your file-search tool for this until the index is usable";

/**
 * Search the workspace's index, or say why it cannot.
 *
 * The order of the checks is the order of what a user can fix: an endpoint is configuration, an index
 * is a build step, staleness is a re-index, and a bad `k` is the caller's own argument. Checking in the
 * other order would report a missing endpoint for a workspace that has no index at all, which is true
 * and unhelpful.
 */
export async function semanticSearch(
  options: SemanticSearchOptions,
): Promise<SemanticSearchResult> {
  const k = options.k ?? DEFAULT_K;
  if (!Number.isInteger(k) || k < 1 || k > MAX_K) {
    return result(
      "invalid-arguments",
      `k must be a whole number between 1 and ${MAX_K}, not ${String(options.k)}`,
      { freshnessSetting: "check" },
      true,
    );
  }

  let config: ResolvedConfig;
  try {
    config = options.config ?? configFor(options.root);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // A broken configuration is the user's to fix, nobody can search until they do, and it names the
    // key and the layer rather than falling back to defaults.
    return result(
      "invalid-config",
      `pi-rag configuration is invalid, so nothing was searched: ${error.message}${error.hint === "" ? "" : ` — ${error.hint}`}`,
      { freshnessSetting: "unknown" },
      true,
    );
  }

  const freshnessSetting = String(config.values["index.freshness"]);
  if (config.values["embed.baseUrl"] === "") {
    return result(
      "no-endpoint",
      "semantic search is unavailable: no embeddings endpoint is configured (embed.baseUrl is empty), so nothing was searched — set embed.baseUrl and embed.model to turn it on; " +
        PLAIN_SEARCH,
      { freshnessSetting },
    );
  }

  const root = options.root;
  const state = stateDir(root, String(config.values["index.dir"]));
  const storePath = options.storePath ?? join(state, "store.db");
  const manifestPath = options.manifestPath ?? join(state, "manifest.json");
  const where = relative(root, storePath) || storePath;
  if (!existsSync(storePath)) {
    return result(
      "no-index",
      `no index has been built in this workspace yet: ${where} does not exist, so nothing was searched — index the workspace first; ${PLAIN_SEARCH}`,
      { freshnessSetting },
    );
  }

  let manifest;
  try {
    manifest = readManifest(manifestPath);
  } catch (error) {
    if (!(error instanceof IndexerError)) throw error;
    return result(
      "invalid-index",
      `${error.message} — ${error.hint}`,
      { freshnessSetting },
      true,
    );
  }

  // The freshness check runs before the search and only says what it can see: changed files, deleted
  // files, a directory whose mtime moved. A watcher cannot replace it (§5): pi starts a process per
  // session, so every change made while no session ran is invisible to a watch.
  const freshness =
    freshnessSetting === "off"
      ? undefined
      : checkFreshness(root, manifest, options.now ?? Date.now());

  if (manifest.dimension <= 0)
    return result(
      "invalid-index",
      `${where} exists but the manifest records no vector size, so the index cannot be read — delete ${where} and re-index the workspace`,
      { freshnessSetting },
      true,
    );

  let store;
  try {
    store = await openStore(storePath, { dimension: manifest.dimension });
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return result(
      "invalid-index",
      `${error.message} — ${error.hint}`,
      { freshnessSetting },
      true,
    );
  }
  let found: Retrieval;
  try {
    found = await retrieve({
      store,
      client: options.client ?? embeddingsClientFrom(config),
      query: options.query,
      k,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ranking: searchOptionsFrom(config),
      // One reranker per (endpoint, settings) for the life of the process: its cooldown and its score cache
      // are what make a dead endpoint degrade once rather than on every query (#25).
      reranker: rerankerFor(config),
    });
  } catch (error) {
    if (error instanceof EmbeddingsError) {
      // Fail open on a broken endpoint (§2): name it and its hint, suggest plain search, and do not
      // throw. A tool that blocks the agent on a stopped server is worse than one that says so.
      return result(
        "endpoint-failed",
        `the embeddings endpoint did not answer, so nothing was searched: ${error.message} — ${error.hint}; ${PLAIN_SEARCH}`,
        { freshnessSetting },
      );
    }
    if (error instanceof StoreError) {
      // Not fail-open: an index built by another model has vectors that are individually fine and
      // mutually incomparable, so any answer from it would be a wrong one that looks right.
      return result(
        "invalid-index",
        `${error.message} — ${error.hint}`,
        { freshnessSetting },
        true,
      );
    }
    throw error;
  } finally {
    store.close();
  }

  const notices: string[] = [];
  if (freshness === undefined) notices.push(FRESHNESS_OFF);
  else if (freshness.stale) notices.push(staleNotice(freshness));
  // A degraded rerank is stated, never inferred: results in fusion order that look reranked are the
  // `rerank.*` trap §5 records, and the only way to avoid it is to say so (§4).
  if (found.rerank !== undefined && !found.rerank.applied)
    notices.push(found.rerank.message);
  if (found.notice !== undefined) notices.push(found.notice);

  const hits: SemanticHit[] = found.hits.map((hit) => ({
    path: hit.path,
    startLine: hit.startLine,
    endLine: hit.endLine,
    score: hit.score,
    sources: hit.matches.map((match) => ({
      leg: match.leg,
      rank: match.rank,
      score: match.score,
    })),
  }));
  const body =
    hits.length === 0 ? "no results" : found.hits.map(formatHit).join("\n");

  return {
    content: [{ type: "text", text: [...notices, body].join("\n") }],
    details: {
      kind: "results",
      hits,
      ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
      ...(freshness === undefined ? {} : { freshness }),
      retrieval: {
        requested: found.requested,
        scanned: found.scanned,
        dropped: found.dropped,
        exhaustive: found.exhaustive,
        queries: found.queries,
      },
      freshnessSetting,
    },
    isError: false,
  };
}
