# The retrieval benchmark

`npm run bench:retrieval` embeds this repository and a golden set, ranks by cosine, and prints
recall@3, recall@5 and MRR **as a difference from the recorded baseline**, naming every query that
moved. `docs/SPEC.md` §13 explains why a difference and not a score; §14 explains why recall@5 alone
cannot be trusted on a corpus this size.

## The two files

- **`golden/pi-rag.json`** — the queries, the files that answer each one, and the floors. Adding a
  query means writing down the answer *before* looking at what ranks first: a label taken from the
  output makes the bench a test that the model agrees with itself.
- **`baseline.json`** — the metrics, the per-query reciprocal ranks, the model, the corpus identity
  and the chunk window it was produced with.

## What the baseline is, and is not

It is a **reference point on one tree**. The bench hashes the contents of every file it indexes and
the golden set's labels; when that digest differs from the baseline's, the output says
`INPUTS CHANGED … the difference below is not a comparison` and stops naming queries. Thresholds still
apply, because they are absolute floors rather than deltas.

So a stored baseline is regenerated *deliberately* — when ranking behaviour changes, or when the tree
has moved far enough that the old reference is no longer interesting:

```bash
npm run bench:retrieval -- --update-baseline
```

Every edit to a tracked text file changes the corpus, which means a stale baseline is the normal
state, not a fault. That is why the mismatch is reported rather than silently diffed.

## Profiles and platforms

Thresholds in the golden set are **host-profile** numbers: a run against the stub embedder carries
hash vectors that cannot rank, so it reports numbers without meaning. The output names the model, the
GPU load sampled during the run, and the OS release, so a result always says what produced it
(`test/e2e/README.md` step 4).

## What it is not

It is not in `npm run check`: it needs an embedding endpoint. Wiring the stub profile in is #32's job,
and `docs/SPEC.md` §9's store evaluation runs on this same corpus and golden set.
