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
| mrr | 0.675 | 0.61 | ~3 queries |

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

## A second corpus, and its own answer key

`BENCH_CORPUS` names the repository to index, `BENCH_GOLDEN` names its answer key and `BENCH_BASELINE`
the run recorded against them, so a corpus with real syntax variety needs no code change — only a
golden file beside this one. `~/Models/test/tree-sitter` is that corpus (in scope since #47 added
`.rs`) and `golden/tree-sitter.json` is the set written against it (#68).

Three things about it are worth knowing before reading its numbers:

- **The corpus scope bites differently here.** Of 706 tracked files the bench indexes the types
  `TEXT_FILE` names — Rust, C and C headers, JavaScript and TypeScript, Markdown, JSON, YAML, shell,
  Python. The 115 `.txt` grammar corpora, the `.toml`/`.nix`/`.zig` files and the extensionless files
  are out, and the run prints the count per reason instead of measuring a corpus smaller than the one
  it names.
- **Its answers are regions of very large files.** `lib/binding_rust/lib.rs` is 4,159 lines and
  `crates/cli/src/test.rs` is 3,462, so a query's answer is often one function among a hundred. That
  is the property #43 item 3 needs: where the cut falls inside a file decides whether the chunk that
  answers the question exists at all.
- **The set is fifty queries**, the same quantum as the primary set: one flipped query is 2.0 points,
  and the chunk-window comparison in `docs/SPEC.md` §4 moved recall@3 by 5.9 — at `N = 17` the effect
  and one query were the same size. At 50 it is three. The floors are the same rule as above, measured
  minus three flipped queries, because the size is the same.

| metric | measured | floor | headroom |
|---|---|---|---|
| recall@3 | 0.460 | 0.40 | 3 queries |
| recall@5 | 0.600 | 0.54 | 3 queries |
| mrr | 0.466 | 0.41 | ~3 queries |

The floors are `0.06` below the measured recall — three of fifty queries — and `0.05` below the
measured MRR, truncated rather than rounded so a floor never climbs into the headroom it was derived
from.

**This set does not saturate at five the way the primary one does.** `recall@5 0.60` against
`recall@3 0.46` leaves fourteen queries found by rank 5 and missed by rank 3, where the pi-rag set has
three. At 499 files a fifth place still carries information, so `recall@5` is a metric to read on this
corpus rather than only a floor to fail.

**Most of what this corpus misses, it misses to its own tests.** Nine of the fifty queries are answered
at rank 1 by a test file, and eight of the twenty-seven misses lost rank 1 to one (`parser_test.rs`,
`query_test.rs`, `query.test.ts`) — the trade-off `search.rankTests` measures on the primary corpus,
larger here because tree-sitter's tests are about a third of its indexed files. Read this set with
`--compare-rank-tests` before concluding anything from a chunking change: a policy that hides tests
moves the ranking as well as the metric.

Measured, same corpus and the same vectors, only the result filter differing:

| policy | recall@3 | recall@5 | MRR |
|---|---|---|---|
| tests ranked (`search.rankTests: true`) | 0.460 | 0.600 | 0.466 |
| tests dropped | 0.560 | 0.700 | 0.535 |

Five queries come back when tests are dropped — `error-recovery`, `lexer-column`,
`incremental-reparse`, `rust-language-abi`, `rust-utf16` — and none are lost, which is the **opposite
direction** from the primary corpus (there, dropping tests costs 7 and gains 4). Two of the fifty
(`fixture-external-tokens`, `fixture-reserved-words`) are themselves under `test/`, so only a run
that ranks tests can ever hit them, and both are misses either way. The setting is per workspace and
this is the second measured direction; it is not a default to argue from.

### Was the boundary worth it?

`spike-boundaries.mts` in this directory is the cut #43 item 3 asked for: the same corpus, queries,
model and vectors, with only the choice of cut differing. **The overlap has to be its own control**,
because it moves these numbers by itself — the recorded baselines carry 200 characters of overlap and
the boundary cut has none.

Tree-sitter corpus (499 files, 50 queries):

| cut | chunks | recall@3 | recall@5 | MRR |
|---|---|---|---|---|
| character window 2000/200 — the recorded baseline | 2,593 | 0.460 | 0.600 | 0.466 |
| character window 2000/0 — control for the overlap | 2,395 | 0.480 | 0.560 | 0.461 |
| node boundaries 2000/0 | 2,720 | 0.480 | 0.560 | 0.472 |

pi-rag corpus (55 files, 50 queries, one tree, both runs):

| cut | chunks | recall@3 | recall@5 | MRR |
|---|---|---|---|---|
| character window 2000/0 | 182 | 0.800 | 0.880 | 0.695 |
| node boundaries 2000/0 | 196 | 0.800 | 0.860 | 0.676 |

Against its own control, boundaries move **no query** at recall@3 on either corpus, `recall@5` by 0
and −1 query, and MRR by +0.011 (0.55 of a query) and −0.019 (~1 query) — both below the ~2.5-query
resolution of a 50-query set. On tree-sitter, four queries cross the top-3 line **in opposite
directions**: `lexer-column` 0.17 → 1.00 and `node-types-json` 0.25 → 1.00 come in,
`minimize-table` 1.00 → 0.14 and `external-scanner` 0.50 → 0.20 go out. A chunker that trades one
query for another earns nothing and costs a parser. `docs/SPEC.md` §5 records the decision.

Two things the spike asserts, because either would have biased the result silently:

- **0 non-whitespace characters outside every chunk.** The first draft left anonymous tokens (`", "`,
  `"||"`, `"!"`) between named siblings outside every chunk — 587 characters across the corpus. A cut
  that loses text is a loss, not a cut.
- **the same file set as the bench.** Both instruments exclude their own source; without that the
  pi-rag corpus compared 56 files against 55 and the delta was unattributable.

`web-tree-sitter` and `@vscode/tree-sitter-wasm` are **runtime dependencies since #28** —
`get_file_skeleton` loads grammars from them — so `npm ci` provides them and this script inherits the
same pairing: `tree-sitter-wasms` does not load under web-tree-sitter 0.27, and
`@vscode/tree-sitter-wasm` has no plain C grammar, so `.c`/`.h` are parsed with the C++ grammar. The
grammar set has no Markdown, JSON or YAML grammar at all, which is why those files keep the character
window here and a regex outline in the tool. The gate lints this script, which it cannot do when the
modules are absent, because the dynamic-import type degrades to `any`.

### What this set can and cannot answer

Labels name **files**, and the metric is file rank: a query is hit when any chunk of an expected file
is in the top 3. That is the right instrument for the question #43 item 3 asks — the same queries and
the same labels, ranked twice, with only the choice of cut differing. It is *not* an instrument for
"did the chunker put the right function in the chunk", because no label names a region. A change that
only reorders chunks inside the answer file is invisible here, so a null result means "no movement at
file rank", not "identical chunks".

### Running it

```bash
PODMAN_COMPOSE_PROVIDER=/usr/bin/podman-compose \
  podman compose -f test/e2e/compose.e2e.yaml --profile host run --rm \
  -v "$PWD":/src \
  -v "$HOME/Models/test/tree-sitter":/corpus:ro \
  -e BENCH_CORPUS=/corpus \
  -e BENCH_GOLDEN=/src/bench/golden/tree-sitter.json \
  -e BENCH_BASELINE=/src/bench/baseline.tree-sitter.json \
  -e BENCH_PROFILE=host \
  -e PI_RAG_EMBED_BASE_URL=http://127.0.0.1:8100/v1 \
  -e PI_RAG_EMBED_MODEL=qwen3-embedding \
  -e PI_RAG_EMBED_DIMENSION=1024 \
  pi-e2e-host sh -c 'cd /src && npm run bench:retrieval'
```

The checkout is mounted because the bench builds `dist/` and the client image installs no
dependencies; the corpus is mounted read-only beside it, outside the checkout, so the answer key and
its baseline stay in this repository while `git ls-files` still reads the corpus's own git metadata.
Check the mount modes rather than assuming them: `podman inspect <id> --format '{{range
.Mounts}}{{.Source}} {{.Destination}} rw={{.RW}}{{println}}{{end}}'` must show `/corpus … rw=false`.

**Use podman for a recorded number.** The same command under Docker Desktop runs, but its client
container is a VM, so `/sys/class/drm` belongs to that VM and the bench prints `gpu: not visible`. A
run with no hardware load behind it is a smoke test, not a measurement (`test/e2e/README.md` step 4),
and the two runtimes hold separate builds of the same image, so a number has to name which produced
it. The numbers above came from podman: `gpu: mean 96%, max 98%, 1689 samples`.

## Reading these tables

Each table below names the **corpus digest** it was taken on, and they differ: every source file added
since changes chunk boundaries, so a run today cannot reproduce yesterday's absolute numbers. That is not a
defect to fix — it is why the numbers live here and not in `docs/SPEC.md`. Two consequences:

- **compare rows inside a table, never across tables.** Each table's rows share one corpus, so a delta
  within it is real; a delta between two tables is two changes at once.
- **the comparison that matters is a `--compare-*` flag**, which runs both sides on the same corpus in one
  invocation: `--compare-legs`, `--compare-boost`, `--compare-rerank`, `--compare-rank-tests`.

## Fusion: the keyword leg, measured (#25)

Fusion is reciprocal rank fusion over the two legs' **ranks**, with a per-file cap (3) and an adjacent
merge (200 characters). It is kept because it pays, not because it is standard: same corpus, same
vectors, one flag different (`npm run bench:retrieval -- --compare-legs`).

| ranking | recall@3 | recall@5 | MRR |
|---|---|---|---|
| vector + keyword, fused | **0.820** | **0.880** | **0.686** |
| vector only | 0.800 | 0.860 | 0.624 |

330 chunks from 78 files, 50 queries, `Qwen3-Embedding-0.6B-Q8_0.gguf` on the iGPU (gpu mean 93%,
max 97%, 208 samples), Fedora 45, corpus digest `fd0754cab04defb7`. Fusion is neutral at recall@3 and
gains **+0.020 recall@3, +0.020 recall@5 and +0.062 MRR**, which is the ordering of the tail a fused rank is supposed to
improve. Absolute numbers move with the corpus — every source file added since #100's table changed chunk
boundaries — which is why each table names its digest.

Two notes on trusting these numbers:

- the bench now scores by **calling `retrieve()`** — the code the tool runs — against a real store in a
  temporary directory. Before #25 it scored a bench-only cosine loop, so its numbers described a
  system nobody ran. That change is why this table exists at all: fusion lives in
  `src/search/fusion.ts`, and a reimplementation in the bench would have measured the reimplementation.
- `--compare-legs` also serves the next decision. The declaration boost and the rerank (#25's remainder)
  get the same treatment: a flag, one run, and a delta that either justifies them or does not.

## The reranker, measured: it works, and this set cannot say it pays (#25)

`rerank.*` reorders the top `candidates` after fusion. It is **implemented in full** — candidates,
timeout, query template, `maxDocChars`, a cooldown after repeated failures, a bounded `(query, document)`
score cache, and fail-open to fusion order — and it is **off unless `rerank.baseUrl` is set**, because this
is what it measured:

| ranking | recall@3 | recall@5 | MRR | rank |
|---|---|---|---|---|
| fused order | **0.860** | 0.900 | 0.679 | 98.7 ms |
| fused, then reranked (20 candidates, 400 chars/doc) | 0.840 | 0.900 | **0.711** | 7,853 ms |

344 chunks from 79 files, 50 queries, `Qwen3-Embedding-0.6B-Q8_0.gguf` for the legs and
`bge-reranker-v2-m3` on the iGPU (gpu mean 93%, max 96%, 218 samples), digest `ceb34acd325067e0`,
`rerank requests 50, failures 0`.

**Read it against the noise floor, not against zero.** Three flips is 0.06 on this golden set
(`bench/golden/pi-rag.json`'s floors are measured minus three flips), so a one-query move at recall@3 —
2 in, 3 out: `ci-gate` and `security-private-report` in; `embed-token-estimate`, `embed-purpose` and
`scheduling-preempt` out — is **inside the noise**. MRR moves +0.032 in the direction a reranker should,
and MRR is continuous rather than counted, so that half of the result is the more trustworthy one. What
the run does say clearly is the **cost**: ~155 ms per query on top of a 99 ms pass, which is 19% of §6's
1,348 ms interactive budget paid for a quality change this set cannot distinguish from noise.

Hence: **off by default, and honest about why**. A repository whose golden set shows a gain can turn it on
in one setting; a user who turns it on knowing the cost is making an informed trade rather than trusting a
feature that exists because rerankers are fashionable.

**Two bench bugs this measurement found, both fixed here:**

- **merged results had no text.** `mergeAdjacent` rewrites a result's key to a synthetic range that no row
  holds, so `Store.texts` returned nothing and every candidate was empty — the reranker reported
  `applied: false` and the comparison printed identical numbers, which reads as "no effect". `FusedHit.parts`
  now carries the chunks a result was made of, and the text is their join.
- **the bench fired 50 queries at once.** Against a single-slot llama-server that is a thundering herd:
  20 of 50 requests timed out at 5 s and the journal filled with `cancel task`. Scoring is now sequential
  when a reranker is configured — which is also what a user does — and the failures went to zero.

Both are the same lesson, and it is in `docs/LESSONS.md`: **a comparison must assert its subject was
present.** The bench now throws unless the reranker was reported *and* applied, so "no effect" cannot be
printed for a feature that did nothing.

## The declaration boost, measured: neutral here, so it defaults off (#25)

`search.declarationBoost` multiplies a declaration chunk's fused score by `1 + percent/100`. The boost is
kept only while it pays (§5), and on this corpus it does not pay:

| setting | recall@3 | recall@5 | MRR |
|---|---|---|---|
| off (default) | 0.800 | 0.900 | 0.679 |
| +100% on declaration chunks | 0.800 | 0.900 | 0.679 |

327 chunks from 77 files, 50 queries, same model and iGPU (gpu mean 93%, max 97%, 208 samples), digest
`3445a42cc3c0f738` — the run that measured the boost, kept at the corpus it was taken on rather than
re-taken after this file's own text changed the digest again. **No query moved**, at a weight that is a large reordering rather than a nudge: fused
scores are `1/(60+rank)` sums (~0.016), so doubling one lifts a declaration chunk over the whole tail of
the list. The conclusion is about the corpus, not the feature: this golden set's answers are either
already declarations or are found for reasons a declaration flag does not describe.

Two things follow:

- the default is **0**, so a repository gets fusion without an unmeasured nudge, and the knob is there for
  a corpus that measures a benefit;
- the quoted "+0.067 recall@5, +0.083 MRR" in #25 did not reproduce here. Recorded as a non-result
  because a number inherited from another project is exactly what this file exists to replace, and a
  feature that ships on someone else's measurement is the failure mode the spec's §5 rule names.

The classifier behind it is deliberately shallow — a line starting with a declaration keyword —
because the real answer is tree-sitter's. The parse landed (#28); classifying from it and running the
same `--compare-boost` again is [#105](https://github.com/bhundven/pi-rag/issues/105).

## The store's open, verify and repair cost (#24)

Measured here rather than in `docs/SPEC.md` for the reason this file exists: these numbers move with
the corpus, and a number that moves must not sit in prose. `npm run measure:store-open` produces them
(`scripts/measure-store-open.mts`); median of five runs, synthetic vectors, no embedding endpoint.

| what | 500 chunks | 10,000 chunks |
|---|---|---|
| open + schema + row-count check | 0.49 ms | 1.15 ms |
| reopen, row-count check only | 0.46 ms | 1.06 ms |
| reopen with `verifyKeywords` (FTS5 `integrity-check`) | 0.83 ms | 7.89 ms |
| repair: rebuild the keyword index from chunk text | 1.78 ms | 26.01 ms |

The two decisions they settle:

- **`search_semantic` opens the store per call and does not cache a handle.** §6's interactive budget
  is 1,348 ms; the open is 1.06 ms at 10,000 chunks, which is 0.08% of it. A session-long handle would
  buy nothing measurable and cost a lifetime question (a rebuild replaces the file under the handle).
- **The indexer verifies the keyword index at its open**, because 7.9 ms against a pass that spends
  seconds in the embedder is noise, and the FTS5 integrity check is the only thing that notices damage
  which leaves the row count unchanged. `search_semantic` will pass the same option when the keyword
  leg lands (#25); today it is the writer's job, since the writer is what can rebuild.

A repair is a **rebuild from `chunks.text`**, so it needs no embedding: 26 ms at 10,000 chunks against
a re-index that would re-embed the whole corpus.

## Profiles and platforms

Thresholds in the golden set are **host-profile** numbers: a run against the stub embedder carries
hash vectors that cannot rank, so it reports numbers without meaning. The output names the model, the
GPU load sampled during the run, and the OS release, so a result always says what produced it
(`test/e2e/README.md` step 4).

## What it is not

It is not in `npm run check`: it needs an embedding endpoint. Wiring the stub profile in is #32's job,
and `docs/SPEC.md` §9's store evaluation runs on this same corpus and golden set.
