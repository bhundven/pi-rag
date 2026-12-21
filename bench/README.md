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

## How many queries, and why that number

**Fifty.** The size is chosen from the smallest delta the project has acted on, not from roundness.

One query is `1/N` of every metric, so at `N` the set can only resolve differences larger than that
step. The chunk-window comparison in `docs/SPEC.md` §4 moved recall@3 by **+0.059**. At the previous
`N = 17` a single flipped query was worth **5.9 points**, which is the same size as the effect being
measured — the result could not be read. At `N = 50` one query is worth **2.0 points**, so a delta of
three-or-more queries is visible and a delta under two queries is not a claim.

That is also how the floors are set: **measured minus three flipped queries** (0.06 for recall@3 and
recall@5) and **measured minus 0.05 for MRR**, which is 2.5 queries at this size. A floor closer than
that fails on noise; a floor further away lets a real regression through.

| metric | measured | floor | headroom |
|---|---|---|---|
| recall@3 | 0.780 | 0.72 | 3 queries |
| recall@5 | 0.880 | 0.82 | 3 queries |
| mrr | 0.676 | 0.61 | ~3 queries |

**A query that cannot pass is worse than no query.** One label expected `.gitignore`, which is
extensionless and outside the indexed scope below, so it could never be satisfied. It was replaced
rather than left as a permanent miss.

## What counts as corpus

`src/corpus/index.ts` holds both rules, because the bench and the indexer have to agree on what
a file is — a number measured by one says nothing about the other. `test/corpus-scope.test.ts` pins
them.

**File types** are the deliberate current scope. Named exclusions, because a silent one is a bug:

- **`.rs`** — tree-sitter's own implementation is 105 such files under `crates/`. Adding a language
  changes scope, and the golden set has to follow it.
- **Extensionless** — `.gitignore`, `Makefile`. Questions about them cannot be answered, so their
  files may not appear in a label.
- **Lockfiles and binary assets** — nothing to embed. `package-lock.json` was **109 of 290 chunks
  (38%)** of this corpus before it was measured; removing it halved index time (45.9 s → 21.7 s) and
  changed **no metric and no rank**, so it is an index-cost problem rather than a ranking one.

**The whole `bench/` directory is excluded: it is the instrument, not the corpus.** A benchmark that
indexes its own README is circular — editing this file changed the corpus and moved `recall@5` by a
query (0.880 -> 0.860), invalidating the baseline the same commit had just recorded.

Inside it, the golden sets are answer keys and `bench/baseline.json` is a recorded answer, and neither
is ever corpus whatever `BENCH_GOLDEN` or `BENCH_BASELINE` point at. Pointing them at a file outside
the corpus used to un-exclude the real golden set, which then entered the corpus as text and changed
the chunk count. That is measured in the tests, not just asserted.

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

**Regenerate after staging, not before.** The corpus is built from `git ls-files`, which reads the
index, so a file that exists but is untracked is invisible to the bench. Regenerating while your own
new files are still untracked produces a baseline that describes a tree without them — it commits
cleanly and then reports `INPUTS CHANGED` for the very commit that added it. Stage first, then
regenerate, then commit.

## A second corpus

`BENCH_CORPUS` names the repository to index and `BENCH_GOLDEN` names its set, so a corpus with real
syntax variety needs no code change — only a golden file beside this one.

The candidate that motivated it, `~/Models/test/tree-sitter`, **does not work yet and the reason is
scope, not the bench**: its implementation is Rust, and Rust is not indexed. Of 706 tracked files,
389 are in scope and the large body among them is vendored libc C (30 files) plus grammar fixtures, so
a set written against it would measure fixture grammars rather than the project. Until `.rs` is in
scope, a tree-sitter set would be a benchmark of the wrong thing.

## Profiles and platforms

Thresholds in the golden set are **host-profile** numbers: a run against the stub embedder carries
hash vectors that cannot rank, so it reports numbers without meaning. The output names the model, the
GPU load sampled during the run, and the OS release, so a result always says what produced it
(`test/e2e/README.md` step 4).

## What it is not

It is not in `npm run check`: it needs an embedding endpoint. Wiring the stub profile in is #32's job,
and `docs/SPEC.md` §9's store evaluation runs on this same corpus and golden set.
