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
| recall@3 | 0.740 | 0.68 | 3 queries |
| recall@5 | 0.860 | 0.80 | 3 queries |
| mrr | 0.665 | 0.61 | ~3 queries |

**A query that cannot pass is worse than no query.** One label expected `.gitignore`, which is
extensionless and outside the indexed scope below, so it could never be satisfied. It was replaced
rather than left as a permanent miss.

## What counts as corpus

`src/corpus/index.ts` holds both rules, because the bench and the indexer have to agree on what
a file is — a number measured by one says nothing about the other. `test/corpus-scope.test.ts` pins
them.

**File types** are the deliberate scope, `index.scope: text`. Named exclusions, because a silent one
is a bug:

- **Non-code** — pdf, docx, xlsx, images. No extractor, so nothing to embed. `scopeNotice()` names
the file and the decision, and a run prints a count per reason: a bench that quietly indexes less
than it claims is measuring a corpus nobody described.
- **Lockfiles** — generated, and measured: `package-lock.json` alone was **109 of 291 chunks (37%)**
of this corpus for **no metric and no rank**, so it is index cost with no answer behind it. It has a
text extension and is excluded for its own reason, which the skip notice gives.
- **Extensionless** — `.gitignore`, `Makefile`. Questions about them cannot be answered, so their
files may not appear in a label.
- **`.rs` is in scope** (#47): tree-sitter's own implementation is 105 Rust files, and a corpus with
its implementation excluded measures fixture grammars instead of the project. Adding a language is
still a scope decision, and `test/corpus-scope.test.ts` fails if one moves.

**Tests are indexed, and ranked.** `index.includeTests` and `search.rankTests` are separate keys
because they answer different questions: indexing a test chunk costs an embedding and buys an
answer `find_usages` needs, while ranking it costs nothing and can push source from rank 1 to rank
2. `docs/SPEC.md` §5 records the measurement behind each default; this reproduces it — same corpus,
same vectors, only the result filter differs:

```bash
npm run bench:retrieval -- --compare-rank-tests
```

**The whole `bench/` directory is excluded: it is the instrument, not the corpus.** A benchmark that
indexes its own README is circular — editing this file changed the corpus and moved `recall@5` by a
query (0.880 -> 0.860 at the time), invalidating the baseline the same commit had just recorded.

Inside it, the golden sets are answer keys and `bench/baseline.json` is a recorded answer, and neither
is ever corpus whatever `BENCH_GOLDEN` or `BENCH_BASELINE` point at. Pointing them at a file outside
the corpus used to un-exclude the real golden set, which then entered the corpus as text and changed
the chunk count. That is measured in the tests, not just asserted.

## Tests: indexed versus ranked

`index.includeTests` and `search.rankTests` are separate settings, and the second one is measured here
rather than argued about. `--compare-rank-tests` ranks the same corpus twice with the same vectors —
only the result filter differs — so the difference is readable:

| policy, same corpus and vectors | recall@3 | recall@5 | MRR | ranking, one sample |
|---|---|---|---|---|
| tests ranked (`search.rankTests: true`) | 0.740 | 0.860 | 0.675 | 10.1 ms |
| tests dropped from results | 0.680 | 0.780 | 0.661 | 7.4 ms |

Four queries come back when tests are dropped — `chunk-window`, `build-order`, `embed-error-codes`,
`chunk-overlap`, each a case where a test chunk had outranked the source — and **seven** are lost:
the four whose only answer is a test file, plus `config-unknown-key`, `pi-harness-run` and
`hardware-evidence`, where a test chunk was the useful hit. Net **−3 queries at recall@3**, so ranking
tests is the default and `docs/SPEC.md` §5 records the decision.

The indexing setting is a cost, and it is paid once:

| setting, same tree | files | chunks | one run |
|---|---|---|---|
| `index.includeTests: true` (the default) | 55 | 196 | 24 s |
| `index.includeTests: false` | 42 | 148 | 18 s |

Test files are 13 of the 55 and 48 of the 196 chunks — a quarter of the corpus and a quarter of the
index time. That is why the two settings are not one: the cost is paid at index time and the ranking
effect on every query, so a repository that wants the answer `find_usages` gives can keep the tests
indexed and decide about ranking separately.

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

The candidate that motivated it, `~/Models/test/tree-sitter`, is in scope since #47 added `.rs`:
706 tracked files of JavaScript, Rust and grammar test corpora. What that corpus still lacks is the
**set** — queries and labels written against it — which is #68 and not a change here; a set written
today would measure whatever ranks first rather than a labelled answer.

## Profiles and platforms

Thresholds in the golden set are **host-profile** numbers: a run against the stub embedder carries
hash vectors that cannot rank, so it reports numbers without meaning. The output names the model, the
GPU load sampled during the run, and the OS release, so a result always says what produced it
(`test/e2e/README.md` step 4).

## What it is not

It is not in `npm run check`: it needs an embedding endpoint. Wiring the stub profile in is #32's job,
and `docs/SPEC.md` §9's store evaluation runs on this same corpus and golden set.
