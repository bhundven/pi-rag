//! Fixture: a second file, so search must choose between them.
export function reciprocalRankFusion(legs: number[][], k = 60): Map<number, number> {
  const scores = new Map<number, number>();
  for (const leg of legs) {
    leg.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  return scores;
}

export function adjacentMerge(gap: number): boolean {
  return gap <= 5;
}
