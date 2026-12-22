/**
 * Fusion: two legs ranked by different scoring functions, combined by **rank** (#25).
 *
 * A cosine similarity in `[-1, 1]` and an FTS5 `-bm25` score are not comparable — one is a direction,
 * the other an unbounded negative log-odds that moves with corpus statistics — so adding them, or
 * averaging them, would mean something only by accident. Their **ranks** are comparable: "third best by
 * vector, first by keyword" is a statement about this query and this corpus, which is exactly what
 * reciprocal rank fusion consumes and why `docs/SPEC.md` §4 chose it.
 *
 * Three post-processing rules live here too, because each is a ranking decision rather than a storage
 * one and all three are judged on the same golden set:
 *
 * - **a per-file cap**, so one file with many chunks cannot fill the results (§5: "stops one file filling
 *   the results");
 * - **adjacent merge**, so a function whose body was cut into three chunks comes back as the range it
 *   occupies instead of three neighbours the caller has to reassemble;
 * - **the leg a result came from, and its rank in that leg**, which §5 asks for instead of a
 *   `structuredContent` payload: an agent can reason about "matched by vector at rank 1, keyword at rank
 *   7" and cannot reason about two numbers on different scales.
 *
 * This module is deliberately free of the store, the embedder and the filesystem. The retrieval path and
 * `scripts/bench-retrieval.mts` both call it, so a measurement of the ranking is a measurement of the
 * code that ships — the previous arrangement scored a bench-only cosine loop, which would have made
 * every number here describe a different system.
 */
import type { SearchHit } from "../store/index.js";

/** Which search produced a candidate. Named, because a result has to say why it matched. */
export type Leg = "vector" | "keyword";

/** One leg's contribution to a result: where it ranked there, and that leg's own score. */
export interface LegMatch {
  readonly leg: Leg;
  /** 1-based rank within that leg. Two legs' scores are not comparable; their ranks are. */
  readonly rank: number;
  /** The leg's raw score, kept for diagnosis. Never summed with another leg's. */
  readonly score: number;
}

/** A result after fusion: the location, the fused score, and what matched it. */
export interface FusedHit {
  readonly key: string;
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
  /** Reciprocal rank fusion score. Comparable within one query's results, and nothing else. */
  readonly score: number;
  /** Every leg that produced this chunk, best rank first. Never empty. */
  readonly matches: readonly LegMatch[];
  /** Recorded at index time: the chunk opens a declaration (#25's boost ranks on it). */
  readonly declares: boolean;
  /**
   * The chunk keys this result is made of. One for an unmerged hit; several when `mergeAdjacent` joined
   * neighbours. It exists because `key` for a merged range is synthetic — no such row exists — so anything
   * that needs the text (the reranker, #25) must ask for the parts, not for the range.
   */
  readonly parts: readonly string[];
}

export interface FusionOptions {
  /** Results wanted. The cap and the merge can only reduce what is returned. */
  readonly k: number;
  /** At most this many chunks per file, before merging. `undefined` means no cap. */
  readonly perFileCap?: number | undefined;
  /** Merge same-file neighbours whose gap is at most this many characters. `undefined` disables it. */
  readonly mergeGap?: number | undefined;
  /** RRF's rank constant. 60 is the value in the literature and the default here. */
  readonly rankConstant?: number | undefined;
  /**
   * Multiply the fused score of a declaration chunk by `1 + declarationBoost`. `0` (the default) turns
   * the boost off. It is a **multiplier on the fused score** rather than a rank adjustment, so it moves a
   * result past its neighbours without renumbering everybody, and a result found by two legs still beats a
   * result found by one.
   */
  readonly declarationBoost?: number | undefined;
}

/**
 * Defaults, stated once so the tool and the bench cannot disagree about them.
 *
 * The cap is 3 because a file's chunks are its best answer three times over at most; the merge gap
 * (200) is `chunk.overlapChars`' default, so two chunks that were adjacent in the file rejoin, and
 * chunks separated by a deleted region do not.
 */
export const DEFAULT_PER_FILE_CAP = 3;
export const DEFAULT_MERGE_GAP = 200;
export const DEFAULT_RANK_CONSTANT = 60;

/**
 * Reciprocal rank fusion: `score = Σ 1 / (rankConstant + rank)` over the legs that returned a chunk.
 *
 * The constant is what makes the top ranks matter without making them absolute: with 60, rank 1 scores
 * 0.0164 and rank 2 0.0161, so a chunk both legs agree on always beats a chunk only one leg found, and
 * within a leg the ordering still counts. That is the property that matters here — agreement is
 * evidence, and a raw score difference between legs is not.
 */
export function reciprocalRankFusion(
  legs: readonly { readonly leg: Leg; readonly hits: readonly SearchHit[] }[],
  rankConstant: number = DEFAULT_RANK_CONSTANT,
): FusedHit[] {
  const fused = new Map<
    string,
    { hit: SearchHit; matches: LegMatch[]; score: number }
  >();
  for (const { leg, hits } of legs) {
    for (const [index, hit] of hits.entries()) {
      const rank = index + 1;
      const contribution = 1 / (rankConstant + rank);
      const entry = fused.get(hit.key);
      const match: LegMatch = { leg, rank, score: hit.score };
      if (entry === undefined) {
        fused.set(hit.key, { hit, matches: [match], score: contribution });
      } else {
        entry.matches.push(match);
        entry.score += contribution;
      }
    }
  }

  return [...fused.values()]
    .map(({ hit, matches, score }) => ({
      key: hit.key,
      path: hit.path,
      start: hit.start,
      end: hit.end,
      startLine: hit.startLine,
      endLine: hit.endLine,
      score,
      matches: matches.toSorted((left, right) => left.rank - right.rank),
      declares: hit.declares,
      parts: [hit.key],
    }))
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        // A tie is common with RRF (two legs, equal ranks). Break it by the best rank either leg gave,
        // then by path and offset, so a run is reproducible rather than dependent on map insertion.
        (left.matches[0]?.rank ?? 0) - (right.matches[0]?.rank ?? 0) ||
        left.path.localeCompare(right.path) ||
        left.start - right.start,
    );
}

/** Keep at most `cap` results per file, preserving order. */
export function capPerFile(
  hits: readonly FusedHit[],
  cap: number | undefined,
): FusedHit[] {
  if (cap === undefined || cap <= 0) return [...hits];
  const seen = new Map<string, number>();
  const kept: FusedHit[] = [];
  for (const hit of hits) {
    const count = seen.get(hit.path) ?? 0;
    if (count >= cap) continue;
    seen.set(hit.path, count + 1);
    kept.push(hit);
  }
  return kept;
}

/**
 * Join same-file neighbours whose gap is at most `gap` characters.
 *
 * The merged result keeps the **best** fused score of its parts, because the merged range is offered as
 * one answer and its confidence is the confidence of its strongest evidence; the union of `matches` is
 * kept so the result still says which legs found it. `key` becomes the merged range's identity, which
 * is a real chunk key only if the indexer produced that exact range — so it is written as a range, not
 * pretended to be one.
 */
export function mergeAdjacent(
  hits: readonly FusedHit[],
  gap: number | undefined,
): FusedHit[] {
  if (gap === undefined || gap < 0) return [...hits];
  const merged: FusedHit[] = [];
  for (const hit of hits) {
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      previous.path === hit.path &&
      hit.start - previous.end <= gap
    ) {
      const matches = [...previous.matches];
      for (const match of hit.matches)
        if (!matches.some((entry) => entry.leg === match.leg))
          matches.push(match);
      merged[merged.length - 1] = {
        key: `${hit.path}:${String(Math.min(previous.start, hit.start))}:${String(Math.max(previous.end, hit.end))}`,
        path: hit.path,
        start: Math.min(previous.start, hit.start),
        end: Math.max(previous.end, hit.end),
        startLine: Math.min(previous.startLine, hit.startLine),
        endLine: Math.max(previous.endLine, hit.endLine),
        score: Math.max(previous.score, hit.score),
        matches: matches.toSorted((left, right) => left.rank - right.rank),
        declares: previous.declares || hit.declares,
        parts: [...previous.parts, ...hit.parts],
      };
    } else {
      merged.push(hit);
    }
  }
  return merged;
}

/**
 * Fuse, cap, merge, then take `k`.
 *
 * The order is not cosmetic: the cap before the merge (so a file's chunk count is judged before its
 * neighbours become one result) and the truncation last (so a merge can free a slot for a lower-ranked
 * file rather than leaving a hole). Both are decisions a golden-set run can overturn, which is why they
 * are options with measured defaults rather than constants.
 */
export function fuse(
  legs: readonly { readonly leg: Leg; readonly hits: readonly SearchHit[] }[],
  options: FusionOptions,
): FusedHit[] {
  const fused = reciprocalRankFusion(legs, options.rankConstant);
  const boost = options.declarationBoost ?? 0;
  const boosted =
    boost === 0
      ? fused
      : fused.map((hit) =>
          hit.declares ? { ...hit, score: hit.score * (1 + boost) } : hit,
        );
  // Re-sorted after the boost: the multiplier only means anything if the order follows it, and a boost
  // large enough to matter always reorders something.
  const ordered =
    boost === 0
      ? boosted
      : boosted.toSorted(
          (left, right) =>
            right.score - left.score || left.path.localeCompare(right.path),
        );
  const capped = capPerFile(ordered, options.perFileCap);
  const merged = mergeAdjacent(capped, options.mergeGap);
  return merged.slice(0, Math.max(0, options.k));
}
