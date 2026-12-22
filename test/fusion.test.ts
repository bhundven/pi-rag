import { describe, expect, it } from "vitest";

import {
  capPerFile,
  fuse,
  mergeAdjacent,
  reciprocalRankFusion,
  type FusedHit,
} from "../src/search/fusion.js";
import type { SearchHit } from "../src/store/index.js";

/**
 * Fusion is a pure ranking decision, so it is tested with hand-built legs: no store, no embedder, and
 * every expectation is a statement about *ranks*, which is the thing RRF consumes. The golden set
 * (`npm run bench:retrieval`) is what says whether the policy is any good; these say what it does.
 */
function hit(
  path: string,
  start: number,
  end: number,
  score: number,
): SearchHit {
  return {
    key: `${path}:${String(start)}:${String(end)}`,
    path,
    start,
    end,
    startLine: start / 10 + 1,
    endLine: end / 10 + 1,
    score,
    declares: false,
  };
}

/** A fused hit by hand, for the cap and merge tests. */
function fused(
  path: string,
  start: number,
  end: number,
  score: number,
): FusedHit {
  return {
    key: `${path}:${String(start)}:${String(end)}`,
    path,
    start,
    end,
    startLine: 1,
    endLine: 1,
    score,
    matches: [{ leg: "vector", rank: 1, score: 0.9 }],
    declares: false,
    parts: [`${path}:${String(start)}:${String(end)}`],
  };
}

describe("reciprocal rank fusion", () => {
  it("ranks agreement ahead of a single leg, whatever the raw scores say", () => {
    // The vector leg's best hit is a.ts (cosine 0.95) and the keyword leg's best is b.ts (bm25 -12.4).
    // b.ts is second by vector; a.ts is absent from the keyword leg. Agreement wins, and the score the
    // legs report never enters the comparison.
    const fusedHits = reciprocalRankFusion([
      {
        leg: "vector",
        hits: [hit("a.ts", 0, 9, 0.95), hit("b.ts", 0, 9, 0.8)],
      },
      { leg: "keyword", hits: [hit("b.ts", 0, 9, -12.4)] },
    ]);

    expect(fusedHits.map((entry) => entry.path)).toEqual(["b.ts", "a.ts"]);
    expect(
      fusedHits[0]?.matches.map(
        (match) => `${match.leg}#${String(match.rank)}`,
      ),
    ).toEqual(["keyword#1", "vector#2"]);
    // Each leg's own score is preserved for diagnosis, and never summed with the other's.
    expect(
      fusedHits[0]?.matches
        .map((match) => match.score)
        .toSorted((a, b) => a - b),
    ).toEqual([-12.4, 0.8].toSorted((a, b) => a - b));
  });

  it("uses ranks, so a huge raw difference in one leg cannot dominate", () => {
    // If scores were summed, the 0.99 cosine would swamp everything. Ranks are 1 apart at most.
    const withHugeScore = reciprocalRankFusion([
      {
        leg: "vector",
        hits: [hit("a.ts", 0, 9, 0.99), hit("b.ts", 0, 9, 0.98)],
      },
      { leg: "keyword", hits: [hit("b.ts", 0, 9, -9_999)] },
    ]);
    const withSmallScore = reciprocalRankFusion([
      {
        leg: "vector",
        hits: [hit("a.ts", 0, 9, 0.02), hit("b.ts", 0, 9, 0.01)],
      },
      { leg: "keyword", hits: [hit("b.ts", 0, 9, -0.5)] },
    ]);
    expect(withHugeScore.map((entry) => entry.path)).toEqual(
      withSmallScore.map((entry) => entry.path),
    );
  });

  it("is reproducible when the legs tie", () => {
    const legs = [
      { leg: "vector" as const, hits: [hit("b.ts", 10, 19, 0.5)] },
      { leg: "keyword" as const, hits: [hit("a.ts", 20, 29, -1)] },
    ];
    const first = reciprocalRankFusion(legs).map((entry) => entry.key);
    const second = reciprocalRankFusion([...legs].toReversed()).map(
      (entry) => entry.key,
    );
    // Both are unique results with identical fused scores: the tie break is by best rank, then path,
    // so the order does not depend on which leg was listed first.
    expect(first).toEqual(second);
    expect(first).toEqual(["a.ts:20:29", "b.ts:10:19"]);
  });
});

describe("the per-file cap", () => {
  it("stops one file filling the results, keeping its best chunks", () => {
    const hits = [
      fused("src/a.ts", 0, 9, 0.9),
      fused("src/a.ts", 10, 19, 0.8),
      fused("src/a.ts", 20, 29, 0.7),
      fused("src/b.ts", 0, 9, 0.6),
    ];
    expect(capPerFile(hits, 2).map((entry) => entry.key)).toEqual([
      "src/a.ts:0:9",
      "src/a.ts:10:19",
      "src/b.ts:0:9",
    ]);
    // No cap is not a cap of zero: an undefined cap keeps everything.
    expect(capPerFile(hits, undefined)).toHaveLength(4);
  });
});

describe("adjacent merge", () => {
  it("joins neighbours of one file and keeps the strongest evidence", () => {
    const hits = [
      { ...fused("src/a.ts", 0, 99, 0.9), endLine: 10 },
      { ...fused("src/a.ts", 299, 399, 0.5), startLine: 11, endLine: 20 },
    ];
    const merged = mergeAdjacent(hits, 200);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      path: "src/a.ts",
      start: 0,
      end: 399,
      startLine: 1,
      endLine: 20,
      score: 0.9,
    });
  });

  it("does not join chunks separated by a deleted region, or across files", () => {
    const farApart = [
      fused("src/a.ts", 0, 99, 0.9),
      fused("src/a.ts", 500, 599, 0.8),
    ];
    expect(mergeAdjacent(farApart, 200)).toHaveLength(2);

    const neighbouring = [
      fused("src/a.ts", 0, 99, 0.9),
      fused("src/b.ts", 100, 199, 0.8),
    ];
    expect(mergeAdjacent(neighbouring, 200)).toHaveLength(2);
  });

  it("keeps both legs when a merge joins chunks that matched differently", () => {
    const left = fused("src/a.ts", 0, 99, 0.9);
    const right: FusedHit = {
      ...fused("src/a.ts", 150, 249, 0.4),
      matches: [{ leg: "keyword", rank: 2, score: -3.2 }],
    };
    const merged = mergeAdjacent([left, right], 200);
    expect(merged[0]?.matches.map((match) => match.leg).toSorted()).toEqual([
      "keyword",
      "vector",
    ]);
  });
});

describe("the declaration boost", () => {
  it("is off by default, so nothing is nudged without a measurement", () => {
    const legs = [
      {
        leg: "vector" as const,
        hits: [
          { ...hit("a.ts", 0, 9, 0.9), declares: false },
          { ...hit("b.ts", 0, 9, 0.8), declares: true },
        ],
      },
    ];
    const plain = fuse(legs, { k: 2 });
    expect(plain.map((entry) => entry.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("lifts a declaration chunk over its neighbours when a weight is given", () => {
    const legs = [
      {
        leg: "vector" as const,
        hits: [
          { ...hit("a.ts", 0, 9, 0.9), declares: false },
          { ...hit("b.ts", 0, 9, 0.8), declares: true },
        ],
      },
    ];
    const boosted = fuse(legs, { k: 2, declarationBoost: 1 });
    expect(boosted.map((entry) => entry.path)).toEqual(["b.ts", "a.ts"]);
    // The multiplier is on the fused score, so the boosted result is still comparable to the unboosted one
    // within a run — and the flag that produced it travels with the result.
    expect(boosted[0]?.declares).toBe(true);
  });

  it("remembers the chunks a merged result was made of", () => {
    // The merged key names a range that has no row, so anything needing the text (the reranker) has to ask
    // for the parts. Without this the first reranker shipped scored empty documents and never ran.
    const left = fused("src/a.ts", 0, 99, 0.9);
    const right = fused("src/a.ts", 150, 249, 0.4);
    const merged = mergeAdjacent([left, right], 200);
    expect(merged[0]?.parts).toEqual(["src/a.ts:0:99", "src/a.ts:150:249"]);
    expect(merged[0]?.key).toBe("src/a.ts:0:249");
  });

  it("keeps the declaration flag through a merge if either side had it", () => {
    const left = { ...fused("src/a.ts", 0, 99, 0.9), declares: false };
    const right = { ...fused("src/a.ts", 150, 249, 0.4), declares: true };
    expect(mergeAdjacent([left, right], 200)[0]?.declares).toBe(true);
  });
});

describe("fuse", () => {
  it("caps before merging and truncates last, so a merge frees a slot", () => {
    // Four chunks of one file and two of another. With a cap of 2 and a merge gap that joins the first
    // two, the result is a merged range plus one chunk plus the other file — three results from a cap
    // that would otherwise have dropped b.ts entirely at k=2.
    const legs = [
      {
        leg: "vector" as const,
        hits: [
          hit("src/a.ts", 0, 99, 0.9),
          hit("src/a.ts", 250, 349, 0.8),
          hit("src/a.ts", 600, 699, 0.7),
          hit("src/a.ts", 900, 999, 0.6),
          hit("src/b.ts", 0, 99, 0.55),
          hit("src/b.ts", 5000, 5099, 0.5),
        ],
      },
    ];
    const fusedHits = fuse(legs, { k: 3, perFileCap: 2, mergeGap: 200 });
    expect(
      fusedHits.map((entry) => `${entry.path}@${String(entry.start)}`),
    ).toEqual(["src/a.ts@0", "src/b.ts@0", "src/b.ts@5000"]);
    // The first two a.ts chunks are one range now: 0..349.
    expect(fusedHits[0]?.end).toBe(349);
  });

  it("returns nothing for k = 0 rather than one result", () => {
    expect(
      fuse([{ leg: "vector", hits: [hit("a.ts", 0, 9, 1)] }], { k: 0 }),
    ).toEqual([]);
  });
});
