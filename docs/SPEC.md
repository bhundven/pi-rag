# Build spec: pi-rag (rewrite)

You are building **pi-rag** from scratch: a pi extension that gives a coding agent semantic
search, code skeletons, usage lookup, a wiki kept in the repository, and a quirk memory — running
against local models over an OpenAI-compatible endpoint.

This spec records measured facts and decisions reached by experiment. Where it states a fact,
**do not re-derive it**; where it states a decision, **do not re-litigate it** unless a measurement
here contradicts it. Sections marked **Rejected** were researched, and are recorded so the time is
not spent twice.

**On prior art.** OpenCodeRAG and an earlier internal iteration inform this spec, but neither is a
target to match. This is a **pi** extension, and pi is a different agentic harness from OpenCode:
its tool surface, hooks and session model differ, so feature parity is not the goal and 1:1
correspondence should not be assumed. Where this spec cites prior work it is because something was
*measured* there, not because it is the reference design. Do not consult the old implementation for
direction unless this spec leaves a question genuinely open.

---

## 1. What it is, and what it replaces

pi has **no** `search_semantic`. Its built-in tools are `read`, `bash`, `edit`, `write`, `grep`,
`find`, `ls`, plus `codemode` and `tool_search`. The tools below reach pi only through
opencode-rag's MCP server today, so every tool you build **removes a dependency**, not adds a
capability pi never had.

| tool | replaces | what it does |
|---|---|---|
| `search_semantic` | opencode-rag MCP | vector + keyword search over an indexed workspace |
| `get_file_skeleton` | opencode-rag MCP | declarations with line ranges, no bodies |
| `find_usages` | opencode-rag MCP | every read/write of a symbol, with context |
| `describe_image` | opencode-rag MCP | description of a screenshot or diagram |
| `wiki_graph` / `wiki_lint` | nothing | read-only checks over the wiki pages in `wiki/` |
| `add_quirk` / `recall_quirks` / `update_quirk` / `delete_quirk` | nothing | a local memory of project facts |

**Milestone:** `search_semantic` working end to end is the first point where pi-rag makes the MCP
server unnecessary for a real task. Build to that first.

## 2. Constraints that shape everything

- **Local models, one shared GPU.** The stack is `linux <-> systemd <-> (llama.cpp <-> litellm)
  <-> agent`. The chat model runs on the discrete GPU; embedder, reranker, vision and a decision
  model share the integrated GPU. Assume the embedder may be a 0.6B model with **8k context**.
- **Any OpenAI-compatible endpoint.** Do not assume a specific server, model, dimension, or port.
  Every such value is a configuration key with a neutral default.
- **No machine in the defaults.** No paths, hostnames, hardware, model names, ports, or private
  corpus names. A single setup is one use case among many.
- **Three runtime dependencies maximum.** The previous version had three; treat growth as a cost. The
  three are `sqlite-vec` (the store), `web-tree-sitter` (the parser) and `@vscode/tree-sitter-wasm` (the
  grammars), so the budget is **spent**: a fourth has to displace one of them, not join them.

## 3. Measured facts — treat as given

These were measured on the reference machine. Reproduce them only if you suspect the environment
differs.

**Indexing is embed-bound.** `embed` is **96.3% of wall time**; writes are 3.4%; chunking, reading
and walking together are **0.005%**. Total headroom in the loop is about **1.26×**. So faster
indexing means a faster model, smaller chunks, or fewer files — **not loop surgery**.

**Batch size is not a lever.** The server is **flat from batch 1 to 16**. Do not trade batch size
for throughput.

**Chunks/s is not comparable across text sizes.** 2,000-character chunks: **9.2 chunks/s**. 100-
character texts: **92 chunks/s**. An earlier "78 chunks/s" compared short texts against a real
pass and made a 1.3× gap look like 10×.

**Benchmarks need distinct inputs.** The server reuses slots for identical prompts: the same text
repeated measured **13.7 chunks/s** against **9.2** for distinct text. Applies to rerank too.

**The embedder's context is a hard limit.** A realistic 100-line code chunk is **~2,850 tokens**.
A 2,048-token server context rejects it with `exceed_context_size_error`. Size `--ctx-size` from
real chunks, not from a guess: 2,048 looked generous and failed.

**A re-index collides with an interactive search.** Measured: rerank is **1,348 ms** alone and
**3,108 ms** while a re-index runs. This is the only contention that matters; vision and decision
are rare, and a query embed is **12 ms**.

**Desktop/terminal effects are real but separate from model contention.** Removing a terminal's
background blur cut idle GPU busy from 27–33% to 3–6% and halved desktop jitter, but did **not**
change model-vs-model contention ratios. Do not conflate the two.

## 4. Decisions to keep

**Storage: chosen by measurement, not inherited.** The store must hold vectors and support keyword
search. It is selected by the comparison in §9, not assumed — LanceDB is the incumbent to beat, not
the answer. Whatever wins goes behind a `types` interface so it stays replaceable. Persist the
keyword index rather than rebuilding it per process.

**Incremental indexing: git diff.** Three conditions make this correct — get them right and test
them:

1. an untracked file is new, and must be indexed;
2. a file whose hash changed is re-indexed, even if git shows no diff (a rewrite of identical
   content is not a change; a change in an unsaved file is not visible);
3. a deleted file's chunks are removed.

**Retrieval: reciprocal rank fusion plus a declaration boost.** Fusion over the vector and keyword
legs, a per-file cap so one file cannot fill the results, and an adjacent-chunk merge so a
function's parts come back together. A declaration boost ranks a *declaration* above an incidental
mention: measured **+0.067 recall@5, +0.083 MRR** on the golden set, which is what earns it.

**Chunking.** Deterministic, pure `(path, content, options) -> chunks`. The previous default was
**2,000 characters with 200 overlap**, and it worked well; the alternative (100 *lines*) produced
~2,850-token chunks that sat at the edge of an 8k embedder. Whichever you choose, **size from real
chunks and measure** — do not assume a line count is generous.

**Measured** (spike #43) on **6,442 chunks from three repositories** — `pi-rag`, `pi` and `linux`, up
to 200 files per class sampled through `git ls-files`, so `.gitignore` chose the corpus — tokenized
with the embedding model's own tokenizer: at **2,000 characters** a chunk is **p50 500–622, p95
546–850, max 1,715 tokens**. At p95 that is under **10% of an 8,192-token context**, so the context
is not what sizes a chunk. It is, however, the largest window tested that keeps *every* chunk inside
a **2,048-token** context: 3,000 characters reaches 2,545 on C source and 4,000 reaches 3,171. Keep
**2,000/200** — the ranking comparison that could justify moving it needs `bench:retrieval` (#35).

**Do not estimate tokens as `chars / 4`.** The measured ratio is **3.25 chars/token for C and 4.18
for TypeScript**, so a character-based estimate is 23% low at worst — which is how a 4,096-token
request budget becomes a 42k-token request. Budget a batch from the chunks' own token counts.

**The boundary rule is the same character window, and that is now a measurement.** Chunks are cut on
characters, never on syntax: #43 item 3 ran the comparison §5 asked for, against the control that
separates the cut from the overlap. Node boundaries moved **no query** at recall@3 on either corpus,
`recall@5` by 0 and −1 query, and MRR by +0.011 and −0.019 — below what fifty queries can resolve —
while four queries crossed the top-3 line in opposite directions. Cost was never the objection: parsing
386 files took under 1.5 s against a 315 s embed. The numbers are in [`bench/README.md`](../bench/README.md).
A chunk carries its path, its offsets and its 1-based line range, so a later boundary rule can replace
the cut without changing what a result says.

**Batch by tokens, not texts.** A server's context is measured in tokens, so a text count cannot
keep a request legal: **32 chunks of one large file reached 42k tokens and aborted a whole index
pass** against an 8,192-token context. Split requests on *either* limit; the previous default was
**4,096 estimated tokens per request**.

**Skeletons: tree-sitter, only for languages that occur.** Do not preload a grammar for every
language; load on first use, and only for languages actually in the workspace.

**Grammars resolve from the package — the user never configures a path.** A prior iteration exposed
`ast.grammarDir` and required the user to paste an absolute path into their config, e.g.
`/home/<user>/Models/pi-rag/node_modules/@vscode/tree-sitter-wasm/wasm`. That is a defect: the path
changes per install, per version, and per machine, and getting it wrong is silent — every outline
falls back to a regex, so a TypeScript file reports "no declarations" and looks like a parser bug.

`@vscode/tree-sitter-wasm` is a **dependency of this package**, so its location is derivable at
runtime. Resolve it, in this order, and cache the result:

1. `import.meta.resolve("@vscode/tree-sitter-wasm/package.json")`, then `../wasm` from it — honours
   an `exports` map and needs no guessing. Verified: returns the directory with 16 grammars.
2. `createRequire(import.meta.url).resolve(...)` and walk up to the package root — for a package
   that blocks `/package.json` in `exports`.
3. A `node_modules` walk from the module's own directory as a last resort.

All three are **cwd-independent**, which matters because pi may run the extension from any
workspace. A config key may remain as an **override for unusual layouts**, but its default is the
resolved path and an empty value means "resolve it" — never "disabled".

**Degrade loudly, not silently.** If no grammar directory is found, say so once, name the affected
languages, and state that outlines are regex-based — rather than returning "no declarations", which
is indistinguishable from a file that has none.

**The loader is `web-tree-sitter`, the grammars are `@vscode/tree-sitter-wasm`, and that pairing is
measured.** `tree-sitter-wasms@0.1.13` was tried first and does not load under web-tree-sitter 0.27 — it
fails in `getDylinkMetadata`, so its grammar ABI predates the loader. The VS Code package ships grammars
at language ABI 14–15 that do load. Both packages are **runtime** dependencies, because a tool that
needs them in a user's session cannot have them only in a checkout.

**A grammar is chosen by extension, not by the corpus's language name**, because the two are different
questions: a `.tsx` file is TypeScript to a search scope and the `tsx` grammar to a parser, and parsing
JSX with the plain TypeScript grammar gives a sparse outline. **`.c` and `.h` parse with the C++
grammar**, because no C grammar ships; C++ reads C source without errors, and the node types that
matter are the same. The package has **no Markdown, JSON or YAML grammar**, so those three are the
languages the regex fallback answers for — the case the loud notice exists for.

**The regex fallback lists something, and says what.** Markdown gets its headings, JSON and YAML their
keys, and anything else the lines that begin with a declaration keyword. It is deliberately weaker than
the parse and the answer says so on every result, because a user who believes a regex outline will
conclude a declaration is absent when it merely was not matched.

**Configuration: no machine in the defaults.** See §2.

**Quirks: a lexical store, no embeddings.** Deliberately not vector-retrieved: it would make the
quirk tools depend on an embedding endpoint, and the install most likely to be collecting quirks is
the one that has not configured one yet. A similarity threshold is the wrong tool for tens of
facts, where lexical overlap is already precise.

**Testing: three layers, because they fail differently.**

- **Unit** — pure functions, injected clock and model calls. Cheap enough to mutation-check.
- **pi harness** — the real CLI, the real extension, a stub provider answering `streamSimple`
  itself, throwaway agent/session dirs, assertions on the session JSONL. **The only automated layer
  that can see what pi does with a return value.** The spike that proved it runs headless recorded
  what it can and cannot assert in [`test/pi/README.md`](../test/pi/README.md); the script is #33.
- **Dogfood** — the installed build in a real session. A measurement, not a test.

The previous version shipped quirk injection with **900 passing unit tests** and still wrote its
block twice into a resumed session, because the fake context had no session manager to read. Do not
trust unit green.

## 5. Capabilities to include, and where they come from

**Every claim below was verified by experiment or against source, not inherited.** A prior gap
analysis was six-sevenths reliable: one of its seven claims was wrong (noted below). If you add to
this section, measure or check the code first.

Prior art in this area includes most of these; several were unimplemented or only partially so.
They are **requirements here**, judged on what a pi user notices. Each is marked **Adopt** (in scope from the
start), **Decide** (a judgement call this spec states), or **Reject** (deliberately still out).

### Adopt — a user notices these immediately

**Rerank must actually work, or the knob must not exist.** In the old build `rerank.*` was
validated, reported by `describeConfig()`, and **never applied** — a silent no-op in a config file,
which is the worst kind of trap. Implement it properly, including the parts that make it safe:

- `candidates` (how many to rerank), `timeoutMs`, `queryTemplate`;
- **a cooldown** after repeated failures (`cooldownThreshold`, `cooldownMs`) so a dead reranker
  degrades to fusion order instead of timing out every query;
- a bounded score cache keyed on `(query, document)`;
- **fail open**: any error keeps fusion order and logs, never fails the search.

Sizing warning, measured: rerank is **prefill-bound**, not candidate-bound. 20 candidates cost
~368 ms at 200 chars/doc, ~652 at 400, ~1,058 at 800, and ~1,569 at 1,200 — so **`maxDocChars` is
the single highest-leverage knob** and batch/ubatch/threads/ctx all measured flat. Default
`maxDocChars` low (about 400) and make it configurable.

**Index must honour `.gitignore`.** The old build indexed by hand-maintained `excludeDirs` only, so
`dist/`, vendored trees and build output polluted results and slowed indexing. Use git's own ignore
resolution. Also keep the existing behaviour of excluding obvious generated files (lockfiles.

**Search must be scoped.** Add `pathHints`, `languageHints`, `fileExtensions` to `search_semantic`.
Without them an agent on a large repo cannot say "only `src/`" or "only TypeScript" and must read
candidates to confirm — which is the cost the tool exists to remove. *Implemented with #23 as
`retrieve()` in `src/search/retrieval.ts`. Two rules the hints follow, because both are wrong answers
if missed: a path hint matches on a **segment boundary** (`src` finds `src/a.ts` and not `srcfoo.ts`),
and a scope that matches nothing returns nothing and names the filter — never an unfiltered result,
which would be an answer outside what was asked for (§9 records the over-fetch this needs).*

**Search must not silently use a stale index: an on-demand check, before the search.** Measured
(spike #44) in the container, median of five runs, one `stat` per indexed file:

| workspace | files | stat sweep | `git status --porcelain` |
|---|---|---|---|
| this repository | 55 | 0.5 ms | 4.1 ms |
| `pi` | 9,884 | 24.6 ms | 734 ms |
| `litellm` | 18,105 | 46.3 ms | 780 ms |
| `linux` | 96,108 | 264 ms | 4,000 ms |

A sweep costs **2.5–2.7 µs per file**: 264 ms on a 96k-file tree against §6's 1,348 ms interactive
budget, and under a millisecond on a normal repository. `git status --porcelain` is **15–30× more
expensive**, which settles the neighbouring question — **the check takes no git dependency**. It stats
the file list the index already stores.

**A watcher cannot replace the check**, because pi starts a new process per session: every change made
while no session was running is invisible to a watcher, so the first search of a session has to check
regardless. It would be an optimisation over a mechanism that must exist anyway, and it fails quietly
— inotify watches are consumed **per directory** (6,370 directories for the 96k-file tree against a
stock 8,192 limit; the error is `ENOSPC`, which reads as a disk problem), a network mount propagates
no remote change at all, and the container's `/workspace` is tmpfs.

Added files are caught by statting the **directories** stored with the index as well: creating or
deleting a name bumps its parent's mtime. Two things the check can miss are named rather than assumed
away — a write landing between the stat and the search, and a filesystem coarser than the watermark.
The pass stores the watermark with a skew margin and re-hashes anything at or after it, so both cost a
little more instead of returning a plausibly stale answer.

The setting is `index.freshness`, default `check`. `off` exists because 264 ms per search on a very
large repository is a real cost, and when it is off the search says so once: "index freshness checking
is off — results may omit recent changes." A stale index says what changed: "the index is stale: 3
files changed and 1 was deleted since the last pass at 14:02 (12 minutes ago); these results may
predate them." *Implemented with #23, which must not add a watcher.*

### Decide — this spec's position

**Language-aware chunking: measure it, and adopt it only if it moves the ranking.** The old build used
a deterministic line/char window and flagged tree-sitter boundaries as an unmeasured open question.
You are already building tree-sitter for `get_file_skeleton`, so the marginal cost is low — which is a
reason to measure it, not a reason to ship it. **Prove it with the benchmark**: if recall@5 and MRR do
not move on the golden set, keep the simple window and record why. Do not ship it on intuition. *Measured (#43), and not adopted for now. Against a no-overlap
control, on two corpora — tree-sitter (499 files) and this repository — node boundaries move no query
at recall@3, `recall@5` by 0 and −1 query, and MRR by +0.011 and −0.019, with four queries crossing
the top-3 line in opposite directions. The overlap was the variable that moved recall@5 (−0.040 on its
own), not the boundaries. So `chunk/index.ts` keeps the character window: a decision, not a fallback,
and one that a later corpus or grammar can reopen with the same comparison.*

**Chunk enrichment (per-chunk LLM description): reject for now.** It costs an extra model call per
chunk at index time — on a shared GPU that is exactly the load we are trying to reduce — and its
benefit is unmeasured. Revisit only if the benchmark shows poorly-named code failing to be found.

**Corpus scope: text files only, named in the configuration and reported per file.** The old build
excluded non-code content by omission, which the gap analysis correctly called out as
not-a-decision. `index.scope` defaults to `text`: the indexer reads the text file types
`src/corpus/index.ts` lists and nothing else. pdf, docx, xlsx and images have no extractor, so there
is nothing to embed. Lockfiles do have a text extension and are excluded for a measured reason
instead — `package-lock.json` alone was **109 of 291 chunks (37%)** of this corpus for **no metric
and no rank**, which is index cost with no answer behind it. `.rs` is **in** scope: tree-sitter's
own implementation is Rust, and a syntax-variety corpus that excludes its implementation measures
fixture grammars rather than the project (#68).

A skip is never silent. `scopeNotice()` is the sentence a user reads — `docs/paper.pdf: skipped —
index.scope is text: text files only, so pdf, docx, xlsx, images and other non-code files are not
read` — and `bench:retrieval` prints a count per reason, because a run that quietly indexes less
than it claims is measuring a corpus nobody described. A second value for `index.scope` may only
arrive with the extractor that reads it: a setting that is validated and reported but never applied
is exactly the `rerank.*` trap above.

**Quirk recall: keep lexical; do not copy OpenCodeRAG's vector approach.** OpenCodeRAG indexed
quirks as vector chunks and injected by similarity. The old build's reasoning stands: that would
make the quirk tools depend on an embedding endpoint, and the install most likely to be collecting
quirks is the one that has not configured one yet. A similarity threshold is also the wrong tool for
tens of facts, where lexical overlap is already precise.

**Quirk-on-failure is a requirement, and was already met once.** A prior gap analysis claimed quirks
were not pushed after a failed tool call; that claim was wrong — the behaviour existed. The
requirement stands: on `event.isError`, recall quirks relevant to the error, capped per session,
with a skip list, delivered on the next turn. The general lesson: **verify an inherited claim
against working code before building it again** — re-implementing a feature that already exists is
the most expensive way to be wrong.

**Fusion is over ranks, and it paid (#25).** Reciprocal rank fusion with rank constant 60, a per-file
cap of 3 (`search.perFileCap`) and an adjacent merge at 200 characters (`search.mergeAdjacentChars`).
Measured on the golden set against the vector-only ranking it replaced, same corpus and same vectors:
recall@5 and MRR both rise, recall@3 is neutral to within a query or two. **The numbers and the corpus
digest they belong to are in [`bench/README.md`](../bench/README.md), not here** — every source file
changes chunk boundaries, so a table in this file would be stale by the next commit. The run is
`npm run bench:retrieval -- --compare-legs`. The cap and the merge are settings rather than constants
because a corpus where one file crowds the results should measure its own number, the same argument
`search.rankTests` rests on.

**The declaration boost is measured and off (#25).** `search.declarationBoost` multiplies a declaration
chunk's fused score; at +100% — a large reordering, since fused scores are `1/(60+rank)` sums — it moved
**no query** on this corpus. The default is therefore **0**, and the figure previously quoted here
(+0.067 recall@5, +0.083 MRR) did not reproduce; the table and its digest are in
[`bench/README.md`](../bench/README.md).
The mechanism stays because it is a knob a corpus can measure, and because the parse now exists to replace
its shallow "line starts with a declaration keyword" test — [#105](https://github.com/bhundven/pi-rag/issues/105)
is that change, and the same run decides again.
Table in [`bench/README.md`](../bench/README.md).

The reranker is implemented (#25): `rerank.baseUrl`/`model`, `candidates` (20), `timeoutMs` (5,000),
`queryTemplate`, `maxDocChars` (400), a cooldown after `cooldownThreshold` (3) failures that lasts
`cooldownMs` (30,000), and a bounded `(query, document)` score cache. It is **off unless configured** — and this corpus is
the reason: reranking 20 candidates at 400 characters moved MRR by +0.032 but recall@3 by one query
*downward*, at ~155 ms per query, which is inside the noise floor of a 50-query set and 19% of §6's
budget. The numbers, with their digest, are in [`bench/README.md`](../bench/README.md); what is decided
here is the default. It reorders only the top `candidates` and leaves the tail in fusion order, and it **fails open**: a timeout, a
5xx, an unparseable body or an answer that does not cover every document leaves fusion order alone and
travels on `Retrieval.rerank`, which the tool repeats as a notice. Its documents come from the store (`Store.texts`), keyed by the chunks a
result was **made of** rather than by a merged range's synthetic key. The numbers are in
[`bench/README.md`](../bench/README.md) with the corpus digest they belong to; `--compare-rerank` is the
run. Both are ranking changes that must
justify themselves the same way, and both are still open in #25.

**Result richness: extend the breakdown, do not rebuild it.** Verified in source: `RetrievalResult`
already carries `score` (fused) and `sources: readonly ("vector" | "keyword")[]` — so a result
already says *which legs* matched. What is missing versus OpenCodeRAG is the **per-leg score**:
a cosine similarity and a BM25 score are not comparable, but their *ranks* are, so a rank plus the
leg name is enough for an agent to reason about why a hit placed where it did. Add that; do not add
`structuredContent`.

### Reject — still out of scope

Web UI / TUI, MCP server, and skills/tasks surfaces: pi has its own and MCP is the indirection this
package removes. A shell guard or decision model: that needs pi's `tool.on` hook and is a separate
extension. OpenCodeRAG's eval tuner/gate CLI: a golden set is workspace-specific, so ship the
*format* and a set for one repo, not a dependency that only works on the maintainer's corpus.

### Tests: indexed, and ranked — two settings, not one

`includeTests: false` was set for indexing cost. But `find_usages` exists to answer "everywhere this
appears", and tests are half the answer, so the two defaults should **not** be shared. They are two
keys now, and spike #47 measured each one separately: same corpus, same vectors, only the result
filter differing (`npm run bench:retrieval -- --compare-rank-tests`). `bench/README.md` carries the
table and [`bench/baseline.json`](../bench/baseline.json) the reference numbers; the outcome is
stable across runs:

- keeping tests out of **ranking** loses **7 queries** from the top 3 — `config-unknown-key`,
  `pi-harness-run`, `hardware-evidence`, and the four whose only answer is a test file — and gains
  **4**, exactly the ones where a test chunk had outranked the source: `chunk-window` (0.25 → 1.00),
  `build-order`, `embed-error-codes`, `chunk-overlap`. Net **−3 queries at recall@3**; recall@5 and
  MRR move the same way by the same handful of cases. Tests are therefore not noise to be filtered
  out: they are answers, and sometimes a competitor.
- **indexing** them costs about a quarter of the corpus (test files are 13 of 55 here, and their
  chunks are a quarter of the embeddings), which is why the two settings are separate: the cost is
  paid once at index time, the ranking effect is paid on every query.

| key | default | why |
|---|---|---|
| `index.includeTests` | `true` | it was set for the answer `find_usages` gives — but that tool scans the corpus itself and reads test files whatever this key says (#27), so **the benefit it was justified by is not this key's**. What remains is the cost, measured in `bench/README.md`, and whether an unindexed test file should still be searchable: [re-decide the key](https://github.com/bhundven/pi-rag/issues/143). |
| `search.rankTests` | `true` | 3 more queries at recall@3 on this repository, and **5 fewer** on tree-sitter's — a per-workspace setting with a measured direction on each corpus, not a default that generalises. A repository where tests drown out source can turn it off and keep the index whole. |

**The direction reverses on the second corpus.** tree-sitter's tests are about a third of its indexed
files, and dropping them from ranking gains five queries at recall@3 while losing none — the opposite
of the case counts above. So `search.rankTests: true` is the answer for the repository this tool is
developed against, measured, and a workspace whose tests crowd out source should measure its own set
(`bench/README.md`).

## 6. Scheduling — a new requirement, and the reason for this section

Scheduling belongs at **this layer**, and nowhere below it. Verified per layer:

| layer | why it cannot |
|---|---|
| linux | GPU priority classes exist, but promoting needs `CAP_SYS_NICE`, apps never request one, and the kernel cannot tell query from document work |
| systemd | orders *units*; the collision is between *requests inside one service* |
| llama.cpp | `--prio`/`--prio-batch` are **CPU thread** priority; no per-request GPU priority |
| litellm | **not in the path** — the client talks straight to the embed/rerank endpoints |

The embedder interface already carries the distinction:

```ts
async embed(texts: string[], purpose?: "query" | "document"): Promise<number[][]>
```

`purpose: "query"` **is** interactive; `"document"` **is** batch. The information exists only here.

**Required:**

1. **Two-tier admission.** Query embeds preempt document embeds at a chunk boundary.
2. **Interactive-since timestamp.** Record when a query embed or rerank starts; the indexer checks
   it before the next batch and defers if a search ran recently.
3. **Fail open.** If the policy throws, submit the batch. A guard must never stall an index.

**Success:** search stays near **1,348 ms** while a re-index runs, instead of 3,108 ms.

## 7. End-to-end testing in a container

A unit test proves what someone thought to assert. The pi harness proves what pi does with a return
value. **A container proves the tool works against services it did not write.** That third layer is
what this section specifies.

### Can a container reach the host's llama-servers? Verified, with one gotcha

Yes — but **not the way you would guess**. Every service binds loopback only:

```text
127.0.0.1:8088  llama-server (chat, dGPU)
127.0.0.1:8089  llama-server (rerank, iGPU)
127.0.0.1:8100  llama-server (embed,  iGPU)
127.0.0.1:8110  llama-server (vision, iGPU)
127.0.0.1:8111  llama-server (decision, iGPU)
127.0.0.1:4000  litellm
```

Measured in this environment:

| container networking | reaches `127.0.0.1:8100`? |
|---|---|
| `--network=host` (podman, rootless) | **yes** — `{"status":"ok"}` |
| default bridge, via `host.containers.internal` | **no** — that resolves to `169.254.1.2`, and a loopback-bound listener has nothing there |

So the default bridge **cannot** reach these services without either re-binding them to `0.0.0.0`
(needs unit edits and firewall thought) or proxying. **Do not require that.** Two compose profiles,
one per situation:

### Profile 1: `host` — developer, against the real GPU stack (podman or Docker)

For a person on the reference machine, run the client with host networking so it uses the actual
local models. Cheapest and most realistic. **Both runtimes support this** (see the table above) —
podman natively, Docker Desktop once host networking is enabled.

```yaml
# compose.e2e.yaml
services:
  pi-e2e:
    build: .
    network_mode: host          # reaches 127.0.0.1:8100 etc. unchanged
    environment:
      PI_RAG_EMBED_BASEURL: http://127.0.0.1:8100/v1
      PI_RAG_RERANK_BASEURL: http://127.0.0.1:8089/v1
    volumes:
      - ./test-fixtures/workspace:/workspace:ro
      - ./out:/out
    command: ["npm", "run", "test:e2e"]
```

**Works with both podman and Docker, but Docker needs one setting enabled.**

From Docker's own documentation (`docs.docker.com/engine/network/drivers/host`):

> If you use the `host` network mode for a container, that container's network stack isn't
> isolated from the Docker host (the container shares the host's networking namespace) …
> **This feature works in both directions.** This means you can access a server that is running
> in a container from your host and **you can access servers running on your host from any
> container that is started with host networking enabled.**

**Measured on the reference machine (2026-12-21), all four services on `127.0.0.1` only:**

| command | result |
|---|---|
| `podman run --rm --network=host … :8100/health` | ✅ `{"status":"ok"}` |
| `docker run --rm --network=host … :8100/health` | ✅ `{"status":"ok"}` (after enabling the setting) |
| `docker run --rm --network=host … :8088 :8089 :8110 :8111` | ✅ all `{"status":"ok"}` |
| `docker run --rm --network=host … :4000/health/liveliness` | ✅ `"I'm alive!"` (litellm) |
| `docker run --rm --network=host` **real POST** to `:8100/v1/embeddings` | ✅ returned 1024-dim vectors from the **actual iGPU model** |
| `docker compose -f … up` with `network_mode: host` | ✅ `{"status":"ok"}` |
| `podman compose -f … --profile stub up` | ✅ all three healthy, after the `podman-compose` package and the provider selection below |
| `podman run --network=host` (no compose) | ✅ |

Two conclusions the compose file must respect:

1. **`network_mode: host` in compose works on Docker.** Do not add `extra_hosts` or
   `host.docker.internal:host-gateway`; neither reaches a loopback-bound listener, and both are
   unnecessary once host networking is on.
2. **`podman compose` works, but it needs a provider selected and a valid compose file.** Both were
   required and both were found by testing:

   `podman compose` is by design a thin wrapper around an external provider. Per its own help text:
   *"The default compose providers are docker-compose and podman-compose. **If installed,
   docker-compose takes precedence** since it is the original implementation."* So it picks Docker's
   plugin and then fails on the inactive podman socket. Fix:

   ```bash
   sudo dnf install podman-compose            # Fedora: podman-compose-1.6.0-2.fc45
   export PODMAN_COMPOSE_PROVIDER=/usr/bin/podman-compose
   ```

   or set `compose_providers = ["/usr/bin/podman-compose"]` in the `[engine]` table of
   `containers.conf`. Installing the package alone is **not** enough.

   Separately, **`profiles: ["", "stub"]` is invalid** — Docker tolerated the empty string,
   `podman-compose` rejected the services as "missing". Declare one profile name per service and
   pass it explicitly:
   - stub profile: `--profile stub` (required on both runtimes once an empty default is gone)
   - host profile: `--profile host`

Consequence for the spec: **take the endpoint from an environment variable and never hardcode it.**
The compose file must work unchanged on both runtimes, and the docs must tell a Docker user to flip
that one setting before concluding it doesn't work.

```bash
# verification both runtimes should pass before running e2e
docker run --rm --network=host alpine wget -qO- http://127.0.0.1:8100/health
podman run --rm --network=host alpine wget -qO- http://127.0.0.1:8100/health
```

### Profile 2: `stub` — CI, no GPU, no host services

A GitHub runner has no 780M and no 5070. The e2e job must therefore run against **stub services in
the same compose project**, not the host:

- a tiny HTTP service implementing `/v1/embeddings`, `/v1/rerank` and `/v1/chat/completions` with
  deterministic, fixed-dimension vectors (a hash-based fake is enough);
- the client under test pointed at those by service name (`http://stub-embed:8100/v1`).

This is what makes the test CI-viable, and it tests the thing that actually breaks: **request
shapes, response parsing, batching, token budgeting, error handling** — not model quality.
Deliberately fake the *vectors*; do not fake the *protocol*.

### What each profile proves

| | host profile | stub profile |
|---|---|---|
| real model output quality | ✅ | ❌ |
| request/response contract | ✅ | ✅ |
| batching and token budget behaviour | ✅ | ✅ |
| dimension mismatch detection | ✅ | ✅ (stub can return the wrong dimension) |
| timeouts, cooldown, fail-open | partly | ✅ (stub can hang or 500 on demand) |
| runs on a GPU-less runner | ❌ | ✅ |

**Required test cases** (identical across profiles, so a failure means the same thing):

1. index a small fixture workspace, then `search_semantic` finds a known symbol;
2. a search returns file, line range and score, and reports what was withheld;
3. `get_file_skeleton` returns ranges that match the file;
4. `find_usages` finds a symbol in a fixture where it appears twice;
5. **the embedder returns the wrong dimension** → a named, actionable error, not a silent wrong answer;
6. **the reranker hangs** → the search still returns fusion order within the timeout (fail open);
7. **no embedding endpoint configured** → search says so and suggests a plain file search;
8. the quirk tools work with **no endpoint at all** (this is the design constraint from §4).

### Isolation requirements

- **A throwaway workspace per run.** Copy fixtures into a temp dir inside the container; never touch
  the host checkout.
- **No network egress except the declared endpoints.** The only tool that may leave the machine is
  `describe_image`, and it must ask first — assert that in a test.
- **The base image tag is the environment pin.** Digests are stricter but go stale silently; a
  reviewed Renovate PR on the `dockerfile` manager keeps the tag current *and reviewed*, which is the
  better trade for a stack that must track security fixes. A **numbered** tag is not proof of a
  release: measured, `fedora:46` and `fedora:rawhide` carried the same manifest digest while `latest`
  matched `45`, so 46 was the development branch under a release-looking tag. No linter or test can see
  that, so `renovate.json` caps the image at `allowedVersions: "<46"` and offers nothing above it —
  raising that ceiling by hand is the review.
- **The container must not need `/dev/dri`.** If the client needs a GPU, the design is wrong.

### The harness is also the experiment bench

Not only a regression net. The stub profile exists so a claim can be **tested** rather than assumed:

- measuring a ranking change means running the golden set before and after and printing the delta;
- choosing a store means benchmarking the candidates on the same corpus (§9);
- showing a scheduler policy works means running it under injected load.

The failure-injection knobs (wrong dimension, hang, 500, slow) are the mechanism: a falsifiable
claim is one that can be made to fail on purpose. **If a claim cannot be run here, record it as an
open question, not as a fact.**

### The honest limit

This tests a **client against an endpoint**, which is exactly the failure surface a plugin has. It
does not test the GPU, the scheduler, or model quality — those belong to the dogfood layer (§4) on
real hardware. State that in the docs so nobody mistakes a green e2e run for "the stack works".

### A working reference implementation

`test/e2e/` already contains the stack this section describes, verified end to end:

```text
test/e2e/
  compose.e2e.yaml    two profiles: stub (default, CI) and host (real GPU)
  stub_server.py      deterministic stand-in for embed / rerank / chat
  Dockerfile.stub     stub image (python:3.13-alpine + wget)
  Dockerfile.e2e      client image shape (the project supplies its own install)
  preflight.sh        fails fast when an endpoint is unreachable
  test-fixtures/      a two-file workspace copied into /workspace per run
  README.md           how to run each profile, and the failure-injection knobs
```

Verified on 2026-12-21:

- the stub stack builds, starts and reports **healthy**;
- each stub service answers its own route and **404s the others**, so a client wired to the wrong
  port fails loudly instead of getting plausible answers;
- `STUB_FAIL_MODE=error STUB_FAIL_ON=embeddings` returns 500 from that endpoint while rerank stays
  healthy — failure injection works through compose;
- `preflight.sh` reports each endpoint and **exits non-zero** on an unreachable one;
- the host profile resolves to `127.0.0.1:8100/:8089/:8088`, the stub profile to service names.

Reuse it rather than rewriting it; the stub is the part that takes longest to get right.

## 8. Engineering practice

### Commits and PRs

**Conventional Commits, small and blunt.** One type and scope per commit, an imperative subject, a
body only when the reason is not obvious from the diff. A commit that touches two concerns is two
commits.

- `feat(search): scope results by path hint`
- `fix(indexer): honour .gitignore on a resume pass`

PR descriptions are short and factual: what changed and why it matters. No self-justification, no
argument against approaches that were never taken. A reader has the diff.

**Every change is a pull request, with no exceptions.** Branch from `origin/main`, open the PR, let
`check` pass, squash-merge. A docs-only edit is still a PR, and so is a one-line CI fix. Branch
protection rejects a push to `main` for admins too, so there is no direct-commit path even for the
maintainer — and a workflow fix does not reach an open PR, because the PR runs the workflow from its
own head commit (rebuild the branch with `gh pr update-branch <n>`). The history this replaces, twenty
direct pushes in one session with six existing only to fix the previous one, is
[`LESSONS.md`](LESSONS.md#why-every-change-goes-through-a-pull-request).

**Every commit must be independently testable.** If a commit cannot pass the local gate below on its
own, it is not ready. This is what makes bisect useful and keeps a PR reviewable commit by commit.

### Waiting for CI without polling

Never `sleep` and re-check. GitHub has blocking and event-driven interfaces; use them.

| need | command |
|---|---|
| wait for one workflow run | `gh run watch <id> --exit-status` — blocks, exits non-zero on failure |
| wait for all checks on a PR | `gh pr checks <n> --watch --fail-fast --interval 10` |
| **no polling at all** | `gh event listen --resource <pr-url> --event com.github.pull_request.check_suite.status.changed.v1` |
| get the run id for a push | `gh run list --workflow <file>.yml --limit 1 --json databaseId --jq '.[0].databaseId'` |

`gh event listen` is the only option that does not poll — it streams server-sent events and exits after
the first one. Two caveats it states itself: *"Changes made before this point are not reported"*, so
read current state first, and it is a preview that needs the account enabled for event subscriptions.

`gh run watch --exit-status` still polls internally (3 s), but it is a single blocking command whose
exit code is the result — so it belongs in a background job, not in a `sleep` loop.

**Read the state before believing a summary.** `gh pr checks` reports the check suites already
recorded, which may be the *previous* commit's when a bot has just pushed:

```bash
gh pr view <n> --json headRefOid --jq '.headRefOid'   # then query that commit's check-runs
```

The same staleness affects the "Code scanning alerts" settings card, which reflects *default setup*
rather than a workflow file.

### Releases: release-please

Configured in `release-please-config.json` and `.release-please-manifest.json`, driven by
`.github/workflows/release-please.yml` on every push to `main`.

- **`release-type: node`** — bumps `package.json`, maintains `CHANGELOG.md`.
- **`changelog-type: github`** — notes come from the GitHub API (generated release notes, linked PRs
  and contributors) rather than the default grouping. Less to maintain by hand.
- **`bump-minor-pre-major: true`** — pre-1.0, a breaking change bumps the minor, not the major.

**Commit types decide the bump:**

| commit | effect |
|---|---|
| `feat` | minor |
| `fix`, `perf`, `docs`, `ci`, `chore`, `refactor`, `test`, `build` | patch |
| `!` or `BREAKING CHANGE:` footer | minor while pre-1.0 |
| no conventional type | **no release** |

So every merged conventional commit releases at least a patch, and a commit without a type is
invisible to the changelog. That is the practical reason the commit convention in this section is a
requirement rather than a preference.

A release PR is a normal PR: it must pass `check`, and merging it tags and publishes. Do not push a
version bump by hand.

### Branches and worktrees

**Use a worktree per branch, not a checkout switch.**

```bash
git fetch origin
git worktree add ../pi-rag-<topic> -b <type>/<topic> origin/main
```

Two reasons: a working tree that is never half-switched cannot lose an edit to a stash, and two
agents can work on different branches at once without fighting over one directory. Remove a tree
when its branch merges:

```bash
git worktree remove ../pi-rag-<topic>
```

**Always cut from `origin/main`, never from the previous branch.** PRs are squash-merged, so the
branch's original commits are **not** ancestors of `main`. A branch cut from another branch replays
those commits, and the next PR opens with several unrelated changes. `git fetch` first, every time.

**Prune merged branches; squash merges need a different check.** `git branch --merged` does **not**
work here, for the same reason: a squash-merged branch's commits were never in `main`. Compare the
merged PR head names instead:

```bash
gh pr list --state merged --limit 500 --json headRefName --jq '.[].headRefName' \
  | while read -r b; do git branch -D "$b" 2>/dev/null; done
git fetch --prune
```

`-D`, not `-d`; `-d` refuses because git cannot prove the branch was merged.

**This repository uses SHA-256**, so commit ids are **64 hex characters**. Anything matching a
40-character id (scripts, regexes, older tooling) will silently miss. GitHub does resolve
`/commit/<64-char-sha>` URLs.

### Test before push, verify in CI

Two layers, running the same commands, so a local failure predicts a CI failure. **Every gate below is
one npm script**, the workflow calls that script and nothing else, and `test/gate.test.ts` fails when
either list gains an entry the other lacks (#34). The one declared exception is the e2e pair, which
needs a container runtime and lands with the suite (#32).

| gate | local (`npm run check`) | CI |
|---|---|---|
| build | `tsc -p tsconfig.build.json` | same, and **first** |
| typecheck | `tsc --noEmit` | same |
| lint: ts | `oxlint --type-aware --deny-warnings` | same |
| lint: md | `markdownlint-cli2 "**/*.md"` | same |
| format | `prettier --check` on code and config | same |
| unit | `vitest --run` | same, node matrix |
| pi harness | `test:pi` | same |
| package contents | `package:verify` | same |
| lint: sh | `npm run lint:sh` | same |
| lint: docker | `npm run lint:docker` | same |
| lint: yaml | `npm run lint:yaml` | same |
| e2e | — (#32) | the stub stack starts and is healthy (#32) |
| security | `npm run codeql` — **not** in `check` | `github/codeql-action`, `security-and-quality` |

A gate that only works in CI is not a gate, and a gate that only works locally is not a check. #34
closed the four linters by moving their commands out of the workflow and into `package.json`, so the
two sides run one text; and it added the test that fails when the lists diverge, because a paragraph
cannot notice and a test can. A dash in the table is therefore a gap someone declared, not one nobody
saw.

**`tsc` reads `scripts/` too** — it used to check `src/` and `test/` only, which left the bench scripts
and the pi harness outside the typecheck half of the gate; adding them surfaced 24 type errors and one
command that could not run at all (#126). That is why **build comes first**: the scripts import
`../dist/…`, their real runtime target, so on a clean clone there is nothing for them to resolve until
`dist/` exists — and a stale local `dist/` hides exactly that. The two store benches are in the
program as well. Their candidates are installed on demand rather than shipped (#85), so
`scripts/types/optional-modules.d.ts` declares that each module exists and says nothing about its
surface; a bench narrows what a driver hands back at runtime, in `readHit` and `readId`. That ends
the `Cannot find module` errors and leaves 11 real ones — ten implicitly-`any` driver callbacks and a
`string | undefined` where `CandidateResult` wanted a `string` — which are fixed. A shorthand
declaration is not a shim: it cannot make the gate agree with an invented API, which is why #127
rejected describing the candidates instead. `test/gate.test.ts` refuses a `scripts/` entry in
`exclude`, so a bench cannot leave the program unannounced.

**The order is part of the gate.** `npm run check`, `check.yml` and `release.yml`'s `publish` job all
build before they typecheck, and `test/gate.test.ts` asserts it: every job of every workflow that runs
`typecheck` must run `build` before it. It asserts it per **job**, because a file-wide scan of
`release.yml` finds the `assets` job's build above `publish`'s typecheck and passes the file that
failed. Before #129 the test compared only *which* scripts each side runs: `release.yml` was a third
list, it ran `typecheck` first, and it failed the `v0.6.0` release with 14 errors, 12 of them
`Cannot find module '../dist/…'`.

**A commit cannot skip the gate.** `.pre-commit-config.yaml` runs `npm run check` on commit and
`npm run codeql` on a push that touches source, so the rule above is enforced rather than remembered.
It holds **one hook per gate, never one per linter**: a linter list there would be a third copy of the
gate, and `test/gate.test.ts` fails if a hook stops calling an npm script (#109). `--no-verify` is the
escape for work in progress, which costs nothing because squash-merge means only merged commits carry
the guarantee.

**The CodeQL suite matters.** CI runs `security-and-quality` on `javascript-typescript`. A bare
`codeql database create` defaults to `code-scanning.qls`, which omits medium-precision queries
including `js/file-system-race` — so a local run with the wrong suite reports "0 findings" on code
CI rejects. The local script must default to the CI suite. `codeql 2.27.7` is installed.

### Package manifest and lockfile

`package.json` and `package-lock.json` are committed. The lockfile is required — CI caches on it and
`npm ci` refuses without it.

**TypeScript 7.1, with `oxlint` for linting.** `typescript-eslint` requires the compiler API and
declares `typescript >=4.8.4 <6.1.0`, so it refuses TypeScript 7 outright:

```text
Error: typescript-eslint does not support TS 7.0.
```

**Do not pin TypeScript back to 6 to satisfy it.** Use `oxlint --type-aware`, which needs no compiler
API. Measured:

| stack | packages installed | works with TS 7.1 |
|---|---|---|
| `eslint` + `typescript-eslint` | **71** | ❌ refuses |
| `oxlint` + `oxlint-tsgolint` | **4** | ✅ type-aware rules fire |

`oxlint --type-aware` genuinely runs type-aware rules — verified by making `no-floating-promises`
fail, which cannot be detected without type information. `tsc` (7.1.2) still does typecheck.
Removing 67 transitive packages from a security-sensitive toolchain is the larger win.

**One runtime dependency is the measured store; three is the budget.** `dependencies` holds
`sqlite-vec`, `web-tree-sitter` and `@vscode/tree-sitter-wasm` (§2), which spends it: a fourth has to
displace one of them. The store was installed only once the comparison picked it (§9), and the parser
and its grammars only once `get_file_skeleton` needed them (#28) — neither arrived by default. The
platform binaries arrive as `sqlite-vec`'s own optional dependencies (`sqlite-vec-linux-x64` and
siblings); an install that skips optional dependencies has no extension, and `src/store/index.ts`
reports that as a named `StoreError` (`extension-missing`) rather than as an empty result set. Dev
dependencies carry the toolchain and the benchmarks.

`npm audit` counts **2 moderate** entries for **one** advisory: node-semver's ReDoS in range parsing,
reached through `@earendil-works/pi-coding-agent`. It is dev-only and `files` ships `dist` and the
changelog, so it never reaches the published package. Renovate surfaces it, and GitHub's Dependabot
alerts stay enabled for the same reason; do not run `npm audit fix --force`, which upgrades across a
major version to silence it.

### Toolchain on the reference machine

Global under nvm (`node v26.15.1`). These are **developer tools, not runtime dependencies**, so they
do not count against the three-dependency budget:

| tool | version |
|---|---|
| `node` | 26.15.1 (native type stripping, built-in test runner) |
| `tsc` | 7.1.2 (TypeScript 7.1.2) |
| `oxlint` | 1.98.0 |
| `oxlint-tsgolint` | 7.1.2000 (matches TS 7.1) |
| `prettier` | 3.10.3 |
| `markdownlint-cli2` | 0.25.0 (`markdownlint` 0.42.2) |
| `actionlint` | 1.7.12 |
| `shellcheck` | installed |
| `codeql` | 2.27.7 |
| `pre-commit` | 4.7.0 (`pip3 install --user pre-commit`) — runs the gate on commit |
| `gh`, `git` | current |

### Lint every file type, not just TypeScript

**Rule: when a new file type enters the repository, find its linter before the first commit of
that type.** A file that nothing checks is a file that drifts.

| file type | tool | status here |
|---|---|---|
| `.ts`, `.mts` | `oxlint --type-aware` + `oxlint-tsgolint` | installed |
| `.md` | `markdownlint-cli2` 0.25.0 | installed — already flags real issues in `test/e2e/README.md` |
| `Dockerfile*`, `*.dockerfile` | `hadolint` 2.15.1 | installed; `.hadolint.yaml` disables DL3018 |
| `.github/workflows/*.yml` | `actionlint` 1.7.12 | installed — needs `.github/workflows/` to exist |
| `.sh`, `.bash` | `shellcheck` | installed — `preflight.sh` is clean |
| other `.yml`/`.yaml` | `yamllint` 1.38.0 | installed |
| JSON (config, fixtures) | `prettier --check` | installed |
| everything else | `prettier --check` as a floor | installed |

`hadolint` and `yamllint` are installed. `hadolint` reads `.hadolint.yaml`, which disables
`DL3018` (pin `apk` versions) for the reason recorded there; the base image tag is the pin that
matters. `oxlint` is a devDependency rather than a global tool, so it always matches the lockfile.

Practical notes measured on this repo:

- **`markdownlint-cli2` needs a config or it enforces an 80-column limit** and flags every table
  pipe. Commit a `.markdownlint-cli2.yaml`; do not lint with defaults.
- **Markdown belongs to `markdownlint`, not `prettier`.** Running both on `.md` fights over line
  wrapping and table pipes. `prettier` is excluded from `*.md` via `.prettierignore`; markdownlint
  owns that file type. Verified: after the split, both pass with zero issues.
- **`actionlint` errors with "no project was found"** until `.github/workflows/` exists. Its CI
  check is therefore only meaningful once the first workflow is committed.
- **`shellcheck` covers the scripts we write**, which are the e2e helpers. `test/e2e/preflight.sh`
  passes clean.

### How each tool should be installed

Three categories, and the distinction matters for CI:

1. **System tools** (`codeql`, `hadolint`, `shellcheck`, `actionlint`): install via the distro or a
   pinned binary in CI. Not an npm dependency.
2. **Global npm tools under nvm** (`eslint`, `typescript-eslint`, `prettier`, `markdownlint-cli2`):
   developer convenience. **Not sufficient for a reproducible CI gate** — see below.
3. **Project `devDependencies`**: what CI installs from `package-lock.json` in one step. Use this
   for anything whose version affects a pass/fail result.

**Why `oxlint` rather than `eslint`.** `typescript-eslint` needs the compiler API, which TypeScript 7
does not expose compatibly, so it refuses TS 7. `oxlint` parses TypeScript itself and its companion
`oxlint-tsgolint` supplies type-aware rules — measured working on 7.1.2, and it is 4 packages against
71. That also removes the whole class of flat-config ESM resolution problems: there is no config
module importing parser packages.

Pin `typescript` in `devDependencies` so the local typecheck and CI use the same compiler.

**Rule: if a tool is needed and not installed, ask — do not add it silently.** A toolchain is a
maintenance cost. The distinction that matters: a **developer tool** (global, or a devDependency)
costs nothing at runtime and must still be justified; a **runtime dependency** ships to the user and
the budget is three.

### Tests are for establishing truth, not only for catching regression

The e2e layer exists to **test truths and validate falsities**. That means it is also the
experiment bench:

- To claim a ranking change helps, **measure it and print the difference** (see §13). A change that
  gains four cases and loses a different four is not an improvement.
- To claim a storage choice is right, **benchmark the alternatives** (see §9).
- To claim a scheduler policy works, **run it under load and show the numbers**.

Assumptions and guesses are not results. If a claim cannot be measured here, record it as an open
question rather than writing it as a fact.

**No test may be CI-only.** Anything asserted in CI must run locally with the same command, or the
feedback loop is too slow to be useful and commits thrash.

## 9. Storage and graph backends: decide by measurement, not by inheritance

The previous implementation used **LanceDB** and never evaluated alternatives. That is not a
decision, it is a default. This rewrite must choose deliberately.

**Candidates to evaluate** (at least these; add others if they earn a place):

| option | what it offers | why it might win |
|---|---|---|
| **LanceDB** (incumbent) | embedded, columnar, ANN + FTS, no server | no process to run; known-quantity |
| **SQLite** + `sqlite-vec` / FTS5 | embedded, one file, ubiquitous | far smaller surface; FTS5 is battle-tested; may be fast enough |
| **DuckDB** | embedded, analytical, FTS extension | strong at bulk scan/aggregation |
| **Qdrant / Weaviate** (server) | real ANN, filtering, graph-ish features | only if a single-file store cannot meet latency |
| **A graph store** (`gml`/`kuzu`-class, or SQLite with recursive CTEs) | symbol/import edges, call graphs | `find_usages` and a directory-summary graph want edges, not just vectors |

### Decided: SQLite + `sqlite-vec`, measured (spike #21)

Ranking is brute force cosine over ~10²–10⁴ vectors of 1,024 dimensions, keyword is FTS5, both in one
file. Measured by `npm run bench:store` on real corpora, with the losers' numbers kept because the next
person has to be able to re-run the comparison rather than trust this paragraph.

| | `sqlite-vec` | LanceDB | libSQL |
|---|---|---|---|
| ranking at 281 chunks | **exact, MRR 0.673 every run** | approximate, 0.654–0.673 and not reproducible | exact, 0.673 |
| install | **192 KB** | 962 MB | 20 MB |
| query p50 at 9,359 chunks | 14.24 ms | **1.30 ms** | 14.25 ms |
| index time at 9,359 chunks | **1.8 s** | 2.6 s | **208 s** |
| index size at 9,359 chunks | 92.1 MB | **51.5 MB** | 2,005 MB |
| read during a write pass | **1.3 ms** | 8–9 ms | not measured |
| `pathHints` filtering | post-filter, may return fewer than `k` | **native prefilter** | not measured |
| crash mid-pass | 250 rows kept | 250 rows kept | not measured |

**Why not LanceDB**, which is what the previous build used: it is eleven times faster at 9,359 chunks,
and that does not decide anything, because both are far inside the 1,348 ms interactive budget — the
exact scan answers in 1% of it. What decides is the columns where it loses. Its ANN index also cost
**recall** (MRR 0.654 against 0.673) and is **not deterministic**: two runs on unchanged input gave
0.654 and 0.661, because IVF clustering differs per training pass. A quality gate on such a store needs
a tolerance, and a user gets different answers from identical input.

**Why not libSQL**, the package that actually implements DiskANN (`@tursodatabase/database` 0.8.4 has
no vector support at all — no `F32_BLOB`, no `libsql_vector_idx`): 208 s to index 9,359 chunks and
**2 GB on disk**, with query latency no better than the exact scanner. Right design, wrong scale.

**The cost being accepted:** `vec0` rejects a KNN query restricted by a join — *"A LIMIT or 'k = ?'
constraint is required"* — so `pathHints`, `languageHints` and `fileExtensions` (#23) must over-fetch
and post-filter, and a filtered search can return fewer than `k` results. #25's per-file cap makes
over-fetching natural, but it has to over-fetch **enough**, and that is #23's implementation question,
not a detail to discover in production. The same constraint cost a query rewrite in #18: a KNN query
that joins `vec0` to the chunk table rejects `LIMIT` and accepts `k = ?`, which is the measured form.

**Decided (#23): the over-fetch is a ladder, not a factor.** `src/search/retrieval.ts` asks the store
for `k`, then `k × 4`, then that × 4 again, stopping when the scope has produced `k` hits **or when
`store.count()` is reached** — and the store is an exact scan already, so reading all of it is the true
answer at the worst-case cost of one unscoped search. That is what makes a short result trustworthy
rather than a guess: fewer than `k` can only come from the rung that read the whole store, so the
result says `exhaustive` and the notice states that these are every chunk in scope. A fixed factor
would have needed a corpus-specific number to be right, and would have been wrong twice — returning
three of ten for a narrow scope, and paying the widest scope's over-fetch on every query. `queries`
and `scanned` are returned with the result so the cost is visible, and `test/retrieval.test.ts` pins
the ladder: 200 chunks with a scope holding five of them are found in four rungs, the last of which is
the whole store.

**The keyword index is derived data, verified at open, and rebuilt from the chunk text (#24).** FTS5
holds its own copy of the text, and `chunks` holds the same text, so a damaged or out-of-step keyword
index can be rebuilt without touching the embedder. The store records a schema version, compares the
keyword row count with the chunk count at every open, and runs FTS5's `integrity-check` when asked —
the only check that notices damage which leaves the row count unchanged. A disagreement rebuilds the
index in one transaction and reports the sentence a user reads; a schema newer than this build is
refused by name rather than misread. Measured by `npm run measure:store-open` and recorded in
[`bench/README.md`](../bench/README.md): 1.06 ms to open and check 10,000 chunks, 7.89 ms with the
integrity check, 26 ms to rebuild. That is also why `search_semantic` opens the store per call instead
of keeping a handle: 0.08% of §6's interactive budget is not worth a lifetime question.

**A manifest that claims chunks while the store holds none is re-indexed, and says so.** Every file
matches its recorded hash in that state, so a content comparison would do no work and every search
would return nothing while the pass reported "nothing changed". The indexer now opens the store before
deciding what to do, which is what makes both this and the keyword check possible.

**Every number here is reproducible by a command, or it would not be worth quoting.** `npm run
bench:store` produces index time, query latency, footprint, recall@3/@5 and MRR, and records the missing
package in the row of any candidate that is not installed; `npm run bench:store:ops` produces the
operational rows — crash safety, read during a write pass, and whether the store can prefilter
`pathHints`. The harness is kept for exactly this reason: re-deciding the store should be a command plus
one `npm i --no-save`, not an archaeology exercise, and a table whose rows cannot be re-taken is prose.

**Re-decide when a real corpus exceeds ~10⁴ chunks and p95 approaches the interactive budget.** At
9,359 chunks the exact scan used 1% of it; the number that would change this is p95 in the hundreds of
milliseconds, and `npm run bench:store` is the command that would show it.

The three rejected candidates are **not dependencies** — LanceDB alone is ~962 MB installed, and that
is not a cost every clone should pay for a decided comparison. The harness stays, so re-deciding is a
command plus one install rather than an archaeology exercise. Each candidate reports the missing
package in its own row and `sqlite-vec` still measures:

```bash
npm i --no-save @lancedb/lancedb@0.42.1 @libsql/client@0.18.0 @tursodatabase/database@0.8.4
```

**What to measure, on a real corpus, with the harness in `test/e2e` or a sibling bench:**

1. **Index time and incremental update cost** — the previous project proved indexing is
   embed-bound, so this is mostly store write cost. Measure it anyway.
2. **Query latency** for vector, keyword, and fused retrieval, at realistic result counts.
3. **Recall@k and MRR against a golden set** — the store must not change ranking quality.
4. **Footprint**: on-disk size, memory, and whether it needs a process. An embedded store that
   needs no daemon is worth a lot for a plugin that must work with no setup.
5. **Operational cost**: crash safety, concurrent read while indexing, upgrade/migration story.

**Graph is a separate question from vectors, and it is not the question that was open.** A codebase is
a graph of declarations, references and imports, and no vector store models that. But measured on a
fixture built for the four awkward cases (spike #46), a lexical scan answers **one of four**:

| case | lexical scan |
|---|---|
| the same name in two files | ✗ — finds both, and also the `import` bindings, which are neither |
| a shadowed local | ✗ — cannot tell a parameter named `encode` from the exported one |
| a mention in a comment or string | ✓ — masking comments and strings is enough |
| a declaration vs a use | ✗ — a regex guesses, and guesses at the wrong binding |

Storing those same matches as rows changes latency, not a single answer: on 65k files a full scan is
**3,218 ms** and building the edge table over its 45,541 matches is **42 ms** (1.3%), after which one
lookup is **40 ms**. So edges make `find_usages` fast and leave it wrong. **What the four cases need is
a parse, not a schema.**

Therefore: **no graph engine.** Tree-sitter arrived with `get_file_skeleton` (#28) and supplies
declarations and their ranges — `declarationsIn` in `src/skeleton/outline.ts`, one table per grammar;
edges from that parse go into a plain SQLite table, and SQLite's recursive CTEs answer the transitive
questions a graph store would be bought for. `sqlite-vec` and its siblings stay candidates for the
vectors (§9's table), which is an independent choice.

So `find_usages` (#27) reads declarations from the parse, and its remaining hard case is a usage
versus a mention. For a language with no grammar the lexical scan remains — **with comment and string
masking, reported as a mention rather than a usage** — named as a degraded path in the tool's own
output, which §4 requires of any fallback.

**Do not adopt a server-backed store without a measured reason.** The install most likely to need
this tool has one machine and no daemon budget.

## 10. Rejected — do not re-research

- **Prompt caching / whole-corpus prompting.** Beats RAG under ~200k tokens; a real workspace is
  far larger.
- **HyDE / LLM query expansion.** An agent that can call `search_semantic` repeatedly already has a
  cheaper form of it. Revisit only if the eval harness shows a retrieval gap.
- **Late chunking.** A property of the embedding stack, not our code; incompatible with "any
  OpenAI-compatible endpoint".
- **GraphRAG-style entity graphs.** An LLM entity-extraction and community-detection pipeline whose
  numbers depend on its tuning corpus; `find_usages` + `search_semantic` already covers its
  local-search shape. The one cheap, separable idea is a generated directory summary.
  **Not the same as §9's graph option.** §9 allows storing *declaration, reference and import
  edges* — structural facts already in the source, no LLM involved. That is a data model, not a
  pipeline, and it is not rejected here.
- **Vector recall for quirks.** See §4.

## 11. Repository setup

The repo is live: `github.com/bhundven/pi-rag`, public, default branch `main`, pushed.

**This section states the decision and the reason. It does not record live state**, because a setting
applied through the API leaves no diff and a table of "live" values drifts without anything noticing
— it happened repeatedly, and [`LESSONS.md`](LESSONS.md) keeps the evidence. Read a value
back before relying on it:

```bash
gh api repos/bhundven/pi-rag/branches/main/protection \
  --jq '{required: .required_status_checks.contexts, admins: .enforce_admins.enabled,
         strict: .required_status_checks.strict, linear: .required_linear_history.enabled}'
gh api repos/bhundven/pi-rag --jq '.security_and_analysis'
gh repo view bhundven/pi-rag \
  --json squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed,deleteBranchOnMerge,hasWiki,hasDiscussions
```

Outstanding settings work is tracked in #15; #38 turns these reads into a check that fails on drift,
which is the durable fix.

### Branch protection and merge settings

Expected rules, and why each is set this way:

| rule | value | why |
|---|---|---|
| required status checks | `check` | one aggregate check, so adding a linter does not mean editing the rule |
| pull request required | **yes** | no direct pushes to `main`, including from the maintainer |
| require branches up to date (`strict`) | **no** | see below |
| linear history | **no** | see below |
| enforce for admins (`enforce_admins`) | **true** | protection the only committer can ignore is advisory |
| force pushes / deletions | blocked | |
| delete head branch on merge | yes | half the pruning problem solved |

`allow_squash_merge` true, `allow_merge_commit` false, `allow_rebase_merge` false,
`delete_branch_on_merge` true, `allow_update_branch` true. No signed-commit or reviewer requirement:
a single maintainer cannot approve their own PR and would block themselves.

**`enforce_admins.enabled` names the restriction, not the exemption.** `true` applies the rules to
administrators; `false` exempts them. During bootstrap it was `false`, because the required `check`
could not pass before a `package.json` existed and would have locked the only maintainer out.

**`strict` is off on purpose.** It makes every open PR go `BEHIND` on each push to `main`, and
release-please will not rebase its own PR, so every release needed a manual
`gh pr update-branch --rebase`. Squash-only merging already prevents the interleaving that `strict`
guards against.

**Linear history is off on purpose.** It is redundant: `allow_merge_commit` and `allow_rebase_merge`
are both off, so the only way to merge is a squash, and a squash always lands one commit on the base.

**Set these with `gh repo edit --<flag>=false`, not a raw `PATCH` body.** The JSON form can return
`200` and echo the change while not persisting it.

### Security and quality

Expected settings — read back with the command above. The two `disabled` rows are #36:

| setting | state |
|---|---|
| secret scanning | enabled |
| secret scanning push protection | **enabled** |
| Dependabot alerts | **enabled** |
| Dependabot security updates | **enabled** |
| private vulnerability reporting | **enabled** |
| CodeQL (workflow) | running; an analysis has uploaded |
| `secret_scanning_validity_checks` | **disabled — API refuses the change** (#36) |
| `secret_scanning_non_provider_patterns` | **disabled — API refuses the change** (#36) |

The last two persist as `disabled` even though `PATCH` echoes the new value back. Treat them as
tier-gated: try once from the repository Settings UI, and if it is unavailable there, leave it and
do not keep retrying the API.

**SHA-256 checkout needs `actions/checkout` >= v6.0.3.** This repository uses SHA-256 object ids.
`actions/checkout` creates its local repository with `git init`, which defaults to SHA-1, so fetching
a SHA-256 commit by id fails with a misleading error:

```text
fatal: couldn't find remote ref 265d682b22e9...
```

It happens on **every push event** (checkout fetches a commit id) and never on `pull_request`
(checkout fetches a merge ref by name), which makes the symptom look intermittent.

**Fixed upstream in v6.0.3** — "Fix checkout init for SHA-256 repositories" (#2439, merged
2026-06-01). Verified in the source: v7 passes `--object-format=sha256` to `git init`; v5 has no
reference to it. Workflows pin `@v7`, so **no workaround is needed**. If a workflow is ever pinned
below v6.0.3, it needs `GIT_DEFAULT_HASH: sha256` in job `env` — that is the manual form of the same
fix, not an alternative to it.

Issue #1843 remains open and is not the fix to watch; #2439 is the one that landed.

This also explains "Code scanning alerts: needs setup" on a repo where CodeQL is configured: the
workflow was failing at checkout, so **no analysis ever ran on `main`**. Check
`gh run list --workflow codeql.yml` before believing the settings card.

**No admin bypass:** `enforce_admins` is `true`, and a required check that is allowed to fail is not
a check — do not add `continue-on-error` to make a red step pass.

**CodeQL** — `.github/workflows/codeql.yml`, language `javascript-typescript`, query suite
`security-and-quality`, matching the local script that §8 requires (missing today: #34). A local run
with a different suite reports clean on code CI rejects.

**Dependency review** — `actions/dependency-review-action` on pull requests, against the committed
lockfile.

**Renovate** — `renovate.json`: npm, GitHub Actions, `dockerfile` and `docker-compose`, plus regex
managers over the three tool versions pinned in `.github/workflows/check.yml`, so CI's pins stay current
without a manifest to read. §8's toolchain table is a different record — what the *reference machine*
has installed — and a human keeps it in step, which is why that table names versions and this paragraph
names the workflow. Non-major updates group into one PR; at most **5 open** and **2 an hour**, because
each one runs the whole gate and an open PR is rebase work for Renovate too. `rebaseWhen: conflicted`
rather than behind-base-branch, since branch protection does not require an up-to-date branch.

**Nothing waits for a dashboard tick.** Every update arrives as a PR and CI judges it, which is the
rule this file already states about gates: a check that can fail beats a person remembering. Three
groups keep a red run attributable — the `web-tree-sitter` / `@vscode/tree-sitter-wasm` pair, the
TypeScript toolchain (`typescript`, `oxlint`, `oxlint-tsgolint`), and the runtime dependencies — because
a bump that can break the grammar load or the type-aware lint should arrive alone, not inside a wave of
twelve. The one thing no test can judge is a numbered docker tag, so `docker.io/library/fedora` is
capped at `<46` (§7) rather than offered and approved by reflex.

**Dependabot's updater is gone; its alerts are not.** `.github/dependabot.yml` was removed when
Renovate took over (#113), while *Dependabot alerts* and *Dependabot security updates* above stay
enabled: they feed the security tab, and Renovate does not replace them.

**The bootstrap phase is over, and its failures are history, not current defects.** Until
`package.json` and a lockfile landed, no PR could merge — `check` failed at `actions/setup-node` on the
missing cache key and `release-please` on the missing manifest — so several checks were red for a
reason unrelated to their change. The evidence is in [`LESSONS.md`](LESSONS.md); it is not repeated
here, where it would read as a live status.

### Release pull requests and required checks

**A release PR's checks arrive held for approval, so it starts `BLOCKED`.** GitHub throttles
workflows triggered by `GITHUB_TOKEN` to prevent recursion:

> When you use the repository's `GITHUB_TOKEN` to perform tasks, events triggered by the
> `GITHUB_TOKEN` will not create a new workflow run.

In practice on this repository the runs *are* created, with `actor: github-actions[bot]` and
conclusion **`action_required`** — created but not started, until a person approves them. Verified:
after approving, `check` and CodeQL both passed on the release branch. So the symptom is a stalled
release PR, not a missing check.

Options, cheapest first:

0. **Approve the held runs** — cheapest, and it is what actually happens. A `GITHUB_TOKEN` PR *does*
   create workflow runs; they arrive with conclusion `action_required` and wait for a human:

   ```bash
   gh api -X POST repos/<owner>/<repo>/actions/runs/<run-id>/approve
   ```

   One call per workflow. Everything then runs normally, including the required `check`. This is the
   right choice when a release is occasional; the PAT below removes the click.

1. **A token that is not `GITHUB_TOKEN`** — create a **fine-grained** PAT, save it as the secret
   `RELEASE_PLEASE_TOKEN`, and the workflow passes it as `token:`. PRs it opens then trigger
   workflows normally and the check appears on its own. The workflow already reads the secret and
   falls back to `GITHUB_TOKEN`. **This is the correct fix, and it is configured.**

   Fine-grained token settings — the minimum that works:

   | setting | value |
   |---|---|
   | Repository access | **Only select repositories** → this repository |
   | **Contents** | **Read and write** — branch, commit, tag, release |
   | **Pull requests** | **Read and write** — open and update the release PR |
   | **Workflows** | **Read and write** — see below; required while the release range touches `.github/workflows/` |
   | Metadata | Read-only — mandatory, added automatically |

   **`Workflows: write` is not obvious and it bites.** `changelog-type: github` calls
   `POST /releases/generate-notes`, whose own permission list says only "Contents (write)". But
   GitHub adds a condition:

   > If the commit identified by `target_commitish` … adds or modifies any file under
   > `.github/workflows/` relative to the repository's default branch, the authenticating token must
   > be authorized to modify workflows. … Fine-grained access tokens … also need the "Workflows"
   > repository permission (write). The `GITHUB_TOKEN` available to GitHub Actions cannot be
   > authorized for this.

   Any release whose range includes a workflow change therefore fails with
   `Resource not accessible by personal access token`. Under `GITHUB_TOKEN` the same call fails and is
   tolerated, so the problem only appears once a PAT is used. Grant **Workflows: read and write**, or
   keep workflow edits out of the release range.

   **`Issues: write` is not required**, even though `release-please-action`'s README lists it in the
   workflow example. Verified: with only `contents` and `pull-requests` in the workflow, the action
   still labelled its PR `autorelease: pending`, because labelling a pull request is covered by the
   pull-requests scope.

   Nothing else is needed: no `workflows` scope (release-please does not touch workflow files), and
   no organisation-level approval for a personal account. Fine-grained tokens expire — set a
   reminder for the renewal, or the release job starts failing silently on the next release.
2. **Dispatch the check onto the release branch** — no secret needed. The dispatch run checks out
   that branch and reports against the same commit the PR points at, so branch protection sees it:

   ```bash
   gh workflow run check.yml --ref release-please--branches--main
   gh api "repos/<owner>/<repo>/commits/$(gh pr view <n> --json headRefOid --jq .headRefOid)/check-runs" \
     --jq '.check_runs[] | "\(.name): \(.status)/\(.conclusion)"'
   ```

   Verified: the check-run appears on the PR head commit. **`gh pr checks` will still say "no checks
   reported"** — it reads the PR's rollup, and a dispatched run is not linked into it. Query the
   commit's check-runs instead; branch protection uses those, and it is what decides the merge.

   Manual, once per release. Use it when a PAT is not available.
3. ~~Merge with an admin bypass~~ — no longer available: `enforce_admins` is `true`.

Do not solve this by removing `check` from the required list, and do not add a bypass rule for the
bot: the version bump is the change most worth gating, since it publishes.

### Rebuilding a release

A `release` event runs the workflow **from the tag's commit**, so a fix to the release workflow never
applies to a tag that already exists. `workflow_dispatch` with a `tag` input is the only way to run
the current workflow against an old tag:

```bash
gh workflow run release.yml --ref main -f tag=v0.1.1
```

Constrained on purpose, because a rebuild writes to a published release:

- **The tag is the only input.** The version comes from `package.json` at that tag, so a dispatch
  cannot publish a version the tag does not declare.
- **Only `main` may dispatch**, so a branch cannot run its own copy of the workflow.
- **Publish is idempotent** — a registry refuses to overwrite a version, so the step checks first and
  reports "already published" rather than failing on the thing it exists to verify.

**Tags are protected**, which is what makes the above safe: ruleset `Protect release tags` blocks
`update` and `deletion` of `refs/tags/v*` with no bypass actors. Without it, a tag could be repointed
at a different tree and rebuilt, and a user running `sha256sum -c SHA256SUMS` would confirm a payload
the tag never contained — a checksum shipped beside the artefact only helps if the ref it came from is
immutable.

### Artefacts and registries

Three channels, and they are not interchangeable.

| channel | who can install | when |
|---|---|---|
| **release asset tarball** (`pi-rag-<v>.tgz` + `SHA256SUMS`) | anyone — no credentials | always, on every release |
| **npmjs** (`@bhundven/pi-rag`) | anyone | while the maintainer's 2FA and the package name are sorted out |
| **GitHub Packages** | **only with a token**, even though the package is public | mirror, to prove the artefact publishes |

**GitHub Packages is a mirror, not a fallback for users.** GitHub's own documentation is explicit:
*"You need an access token to publish, install, and delete private, internal, and **public**
packages."* So `npm install @bhundven/pi-rag` against `npm.pkg.github.com` needs a `.npmrc` with a
token. It is worth publishing there because it exercises `npm publish` end to end while npmjs is
unreachable, and because a second copy of the artefact is cheap. It is not worth telling a user to
install from it.

**The package name is scoped, the asset filename is not.** `@bhundven/pi-rag` is the registry name and
always comes from `package.json`. `npm pack` names a tarball after the full package name, so a scoped
package produces `bhundven-pi-rag-<v>.tgz` — which reads as a package called `bhundven-pi-rag` that
does not exist, and a scope cannot be doubled. The workflow renames the asset to
`pi-rag-<v>.tgz`; the registry name is untouched.

```bash
gh release download v0.2.0 --pattern '*.tgz' --pattern SHA256SUMS
sha256sum -c SHA256SUMS
tar xzf pi-rag-0.2.0.tgz
```

**Tags are `v<version>`.** `include-component-in-tag: false` is required for that; without it a
manifest release prefixes the component (`pi-rag-v0.1.0`). Verified rather than assumed, and stated as
a check because an enumeration of tags goes stale on every release: `git tag -l 'pi-rag-*'` is empty,
so no tag this repository has ever had carries the component. The **release title** is
`pi-rag v<version>`, which is what a reader of the releases page sees, and the two are not the same
string — an earlier revision of this section quoted the title as the tag.

**Changing the tag format after a release breaks the chain.** release-please resolves the *previous*
tag to compute a bump and to generate notes; with the setting flipped it looks for `v0.1.0`, does not
find it, and fails with `Invalid previous_tag parameter`. The failure is not cosmetic: the run aborts
*before* it rebuilds its PR branch, so the open release PR keeps a `package.json` from before the
change and shows as `DIRTY` against `main`. A merge conflict in a release PR is usually a stale
branch, not a real disagreement.

Fix by making the expected tag exist — create `v<version>` at the release commit and delete the
prefixed release and tag — then re-run. Set the tag format **before** the first release, and this
never arises.

**The tarball is verified, not assumed.** `npm run package:verify` reads
`npm pack --dry-run --json` and fails when the entry file is absent or a source, test or script file
is included. `files` alone is not a guarantee — `CHANGELOG.md` had to be listed explicitly, and its
absence was only found by running the check.

### Verified release flow

Exercised end to end on 2026-12-21, `v0.1.0` being the first:

| step | result |
|---|---|
| PR opened by release-please | version `0.1.0`, changelog, manifest and both version fields bumped together |
| branch name | `release-please--branches--main--components--pi-rag`; a component-less branch is silently un-releasable (see below) |
| its checks | `check`, `CodeQL`, `analyze`, `review` — all ran **unattended** with `RELEASE_PLEASE_TOKEN` |
| squash merge | `chore(release): 0.1.0` with a body stating why the bootstrap release carries no feature |
| tag and release | tag `v0.1.0` on the release commit; the release object itself was created later, by hand |
| what did **not** work | the release-creation phase, twice: a 422 `Invalid previous_tag parameter`, then a silent no-op |

Exercised unattended on 2026-12-22, `v0.3.0` being the first release the automation completed:

| step | result |
|---|---|
| PR opened by release-please | #96, branch `release-please--branches--main--components--pi-rag`, `chore(main): release 0.3.0`, four files bumped |
| its checks | all four, `check` and `analyze` included, from `RELEASE_PLEASE_TOKEN` |
| merge → release | one run: `Building releases` → `Found pull request #96` → release `v0.3.0` published, tag on the merge commit `a3dc765`, **no manual step** |
| label | #96 went `autorelease: pending` → `tagged` by the same run |
| phase 2 | `Found release for path ., v0.3.0`, opened no PR, and **no 422** |
| guard step | `ok: no merged release PR is left pending` |
| assets and publish | `release.yml` ran from `release: published`: tarball and `SHA256SUMS` attached, GitHub Packages published, npmjs skipped because `NPM_PUBLISH_ENABLED` is unset |

Exercised again on 2026-12-22, `v0.6.0` being the first release whose two jobs disagreed:

| job | result |
|---|---|
| release-please | again no manual step: `v0.6.0` created, tag on the merge commit `aa441c7` |
| `assets` | success — `pi-rag-0.6.0.tgz` and `SHA256SUMS` attached |
| `publish` | **failure** at `npm run typecheck`, exit 2, 14 errors, 12 of them `Cannot find module '../dist/…'` — one per module `scripts/` imports — and 2 `TS18046` behind them; the tests, the build and both publishes skipped ([#129](https://github.com/bhundven/pi-rag/issues/129)) |

The cause was six minutes old when it failed: #127 had put `scripts/` in the typecheck program, those
scripts import `../dist/…`, and this job was the one place that ran `typecheck` without a `build`
before it. **The release page looked complete anyway**, because `assets` — the channel a user installs
from — passed. A mirror that fails after the release exists is invisible unless someone reads the run
that was not about the release PR, so this one is a defect and not a footnote.

**Republished in place**, once the fix was on `main`: `gh workflow run release.yml --ref main -f
tag=v0.6.0` → run 50982889138, `assets` re-attached the tarball and `SHA256SUMS` with `--clobber`,
`publish` logged `+ @bhundven/pi-rag@0.6.0`. This is why the dispatch path exists: a `release` event
runs the workflow from the tag's commit, so no fix to `release.yml` can ever reach a tag that already
exists.

The tag format, and why changing it afterwards is costly, is covered in **Artefacts and registries**.
What went wrong at creation, and the two guards that now make it loud, is the next section.

### What broke at release creation, and why it cannot recur silently

Three findings, all read out of the log of run 50903515993 and the source at release-please 17.3/17.13.
The order matters: the error everyone saw was the **last** step in the chain, not the cause.

**1. The cause: `separate-pull-requests: false` sent the release PR through a path that drops the
component, and the release was then discarded.** Three readings were needed to get here; the first two
were wrong and are kept because they are the obvious ones.

- `separate-pull-requests: false` was an explicit override of release-please's default for a
  one-package repository. It routes the PR through the **`Merge` plugin**, which sets `headRefName` to
  `BranchName.ofTargetBranch(targetBranch)` (`plugins/merge.js:81`) — so the branch is always
  `release-please--branches--main` — and flattens the body to **one release block with no component**.
- `Strategy.buildRelease()` (`strategies/base.js:380-399`) treats exactly that shape as a *standalone*
  release PR and requires the branch's component to equal `getBranchComponent()`, which is
  `normalizeComponent(packageName)` = `pi-rag` for `@bhundven/pi-rag`. `undefined !== 'pi-rag'`, so the
  release was built, logged `PR component: undefined does not match configured component: pi-rag`, and
  thrown away. No release, no tag — and then point 2's 422, which is the error everyone saw.
- The fix is to **stop overriding the default**: `separate-pull-requests: true` keeps the PR on the
  component-bearing branch (`release-please--branches--main--components--pi-rag`) and keeps its
  component metadata, so the standalone check is not taken at all. `"component": "pi-rag"` is declared
  too, so branch naming is not derived from `package.json`; `include-component-in-tag: false` keeps
  `getComponent()` empty and therefore the tag `v<version>` and the existing tags discoverable.

Measured, not inferred: with the same config, release-please **17.3.0 and 17.13.1 both** produced
`release-please--branches--main`, and declaring `component` alone did **not** change the branch — the
`Merge` plugin renames it regardless. So the two earlier claims in #80 and in the first revision of this
section — that the warning was cosmetic, and that the action version named branches with the component —
are both wrong, and the version pin was never the fix (it is still worth having, for the other reasons).

**2. The symptom: `changelog-type: github` needs a tag that now always exists.**
With that setting, notes are a REST call: `GitHubChangelogNotes.buildNotes()` invokes
`generateReleaseNotes(tag, previousTag)` (`src/changelog-notes/github.ts:28`), and `previousTag` is
`latestRelease?.tag?.toString()` (`src/strategies/base.ts:233`). Once phase 1 has created the release,
that tag exists and the call succeeds — which is why the setting is kept: it is what makes a changelog
entry link its **pull request** rather than an issue. It is `force-tag-creation: true` that guarantees
the tag exists even when the release commit is already tagged, and it is phase 1 succeeding that makes
the previous tag resolvable at all. When it is not, GitHub answers `422 Invalid previous_tag parameter`
and the abort takes out the rest of the run.

`changelog-type: default` removes the call entirely and is the fallback if phase 1 ever fails again for
a reason nobody has found yet — it links commits, and its bracketed numbers point at `/issues/`, which is
the cost of not making the call.

**`github` notes also decide what counts as releasable, and that is why it is kept.** GitHub generates
the notes, so release-please cannot filter commits by type: any merged commit is a release candidate,
and the versioning strategy then falls through to a patch bump. Measured on 2026-12-22 with two
dry runs differing in this one key — `github` printed `updating from 0.6.0 to 0.6.1` for three
`docs`/`ci` commits, `default` printed `No user facing commits found … skipping` (#133). A release per
push is the intended behaviour: the changelog is the record of every change.

**3. A release created by hand left the automation blocked, and *silent*.**
release-please retires `autorelease: pending` → `autorelease: tagged` as part of creating the release.
Create one with `gh release create` and the merged release PR keeps the pending label; the next runs log
`There are untagged, merged release PRs outstanding - aborting`, open nothing, and **exit 0**. The
workflow now runs a step after the action that fails when a merged PR older than two minutes still
carries the label and prints the recovery command, so silence becomes red.

**4. The action was pinned to a floating major.** `@v4` moved from release-please 17.3 to 17.13 with no
commit here — which is how the branch naming changed under an existing PR. It is now `@v5.0.4`, an exact
tag bundling 17.13.x, and that same version is what the `release-please` CLI on the development host is,
so a local `release-please release-pr --dry-run` is representative.

### When to merge a release PR

**Every change is a changelog entry, so every push earns a version.** `docs`, `ci`, `chore`, `build`,
`test` and `refactor` are changes to the repository like any other. The changelog is the record of
**what changed**, not a filter for what a user can act on, so a docs-only release is a correct release.

**The version level is not a choice — it is computed from the commit types.** Pre-1.0, with
`bump-minor-pre-major: true` and `bump-patch-for-minor-pre-major: false`:

| commit | bump | why |
|---|---|---|
| a breaking change (`!`, `BREAKING CHANGE`) | **minor** | `bump-minor-pre-major` — major is reserved for 1.0.0 |
| `feat` | **minor** | a capability a caller can use |
| `fix` | patch | a fix never moves the minor, pre-1.0 or after |
| `docs`, `ci`, `chore`, `build`, `test`, `refactor` | patch | the strategy's fall-through |

So a `docs` or `ci` push produces `x.y.Z` and a `fix` likewise; only a `feat` or a breaking change moves
the minor. Nothing needs deciding when the PR opens, and "is this worth a minor?" is answered by the
commit type before the PR exists. `src/versioning-strategies/default.ts:87-107` (17.12.0) is the whole
rule; a `Release-As` footer is the one thing that overrides it, and that is how the first release was
made (§ "The first release is not 1.0.0").

**This is deliberately not one release per feature.** A document can become an artifact with a version
of its own — a generated documentation page is the case this is written for — and the version that
carried a docs change has to be knowable afterwards. Holding releases until a changelog "reads like a
reason" makes that unknowable.

**Never release to test the release pipeline.** That is what the release PR is for: it runs the full
`check` suite before anything is published, so the pipeline is exercised by *opening* the PR, not by
merging it. To go further, run the action with `--dry-run` locally. Publishing to find out whether
publishing works puts a version in front of users for the maintainer's benefit.

**Closing a release PR is safe**, and it now means "not yet" — batching two pushes into one release, or
holding one while something unrelated is broken. release-please recreates it from the accumulated
commits on the next push.

**One exception: the first release exists to bootstrap the process.** release-please needs a manifest
version and a tag before it can compute later bumps, so the first release is created with
`Release-As` (§ "The first release is not 1.0.0") and merged even though its changelog may hold no
feature or fix. That was a one-time setup step, not a precedent: after `v0.1.0` exists, the rules above
apply unchanged.

The exception is narrow on purpose: it applies to *initialising* release tooling, not to any later case
where a release would be convenient. Every later release stands on the rules above, which ask for
nothing in particular in the changelog.

What is worth checking before merging is that the notes are **current**: release-please rebuilds the PR
on every push, so a body that stops at an older commit means the newest ones were never considered.

### The first release is not 1.0.0

release-please treats a manifest of `0.0.0` as "never released" and proposes **1.0.0** for the first
release. For a repository with no implementation that is a false claim, and it is the version other
projects will pin.

**Decided: the first release is `0.1.0`.** Not `1.0.0`, which overstates an unimplemented project;
not `0.0.1`, which reads as a patch against a release that never existed. `0.1.0` means "first
development release", which is what this is. release-please would otherwise have computed `0.0.1`
from the `build`/`docs`/`ci` commits, so the footer is deliberate rather than cosmetic.

Set the first release explicitly with a one-shot footer on a commit in the PR that initialises the
tooling — never by pushing to `main`:

```text
Release-As: 0.1.0
```

`release-as` in `release-please-config.json` also works but persists until someone removes it — the
footer applies once. Do not leave either in place after the release.

**`changelog-type: github` only lists pull requests.** Work that never went through one would not
appear, so a changelog can look empty while the commits sit behind it — one more consequence of the
rule that every change is a PR (§8). The alternative is `changelog-type: default`, which lists commits
rather than pull requests and costs the PR links.

Do not mix them and then wonder why the notes are thin.

### Community standards

GitHub's community profile is the checklist; each item is also a file:

- `LICENSE` — **MIT**, matching the sibling project.
- `README.md` — present; first paragraph says what the tool does, and the repository **description**
  and **topics** are set on GitHub (they are the only text a search result shows).
- `ACCESSIBILITY.md` — what the project commits to for assistive technology, and its known gaps
  stated honestly. Do not claim WCAG conformance; nothing here can audit for it.
- `CONTRIBUTING.md` — dev setup, `npm run check`, commit/PR conventions (§8). Point at SPEC.md
  rather than restating it.
- `CODE_OF_CONDUCT.md` — adopt Contributor Covenant verbatim; do not write one.
- `.github/ISSUE_TEMPLATE/` — bug and feature forms. Ask for the `npm run check` output and the
  version.
- `.github/PULL_REQUEST_TEMPLATE.md` — three prompts: what changed, why, how it was verified.
- `SECURITY.md` — how to report a vulnerability privately; do not use a public issue.

### GitHub's wiki tab and discussions

- **GitHub's wiki tab is not this project's wiki.** `wiki_graph` and `wiki_lint` read `wiki/` in a
  workspace: pages committed to the repository, so a page is a diff a reviewer sees. GitHub's wiki
  is a separate page tree it hosts, with no index and no lint, sharing only the name.
- **Keep GitHub's wiki enabled only if it is used.** Unused, it hosts stale hand-written docs that
  contradict `docs/` — this project keeps its real documentation in the repository, so the tab is
  optional, and an empty tab under the same name as a feature is one more thing to explain.
- **Discussions**: enable for questions and usage help, so issues stay for defects and proposals.
  Add a short "Q&A" category and a "Show and tell" category; do not enable announcements for a
  single-maintainer project.

### Definition of ready

Before the first feature commit is merged, these must exist: branch protection with the `check` job
required, CodeQL running on `main`, a `LICENSE`, and a `CONTRIBUTING.md` that names the gate. The
rest can follow.

## 12. Build order

Each step is independently testable and leaves the tool more useful than before. **Tracking lives in
GitHub, not here**: every step is a sub-issue of the implementation epic (#17), which carries the
definition of done and the current state. The numbers below are issue numbers.

1. Config — #14
2. Chunking — pure, test first — #19
3. Embeddings client — with the dimension check that catches a silently wrong model — #20
4. **Store evaluation** — benchmark the candidates (§9) on the fixture corpus and record the
   numbers. This is a step, not a spike: without it the first implementation inherits the incumbent
   by default and the comparison never happens. — #21
5. Store — the measured winner, behind a `types` interface so it stays replaceable — #18
6. Indexer — walk, chunk, embed, write; git-diff driven — #22
7. Keyword index — persisted — #24
8. Retrieval — vector + keyword fusion, per-file cap, adjacent merge, declaration boost — #25
9. `search_semantic` — **first milestone: it replaces the MCP server for a real task** — #23
10. `get_file_skeleton` — tree-sitter — #28
11. `find_usages` — #27
12. `wiki_graph` / `wiki_lint` — #26
13. Quirks — #29
14. **Scheduling policy** (§6) — needs 6 and 9 to exist first — #30
15. `describe_image` — the only tool that leaves the machine, so the only one that asks — #31

## 13. Definition of done

- `search_semantic` returns useful results on a workspace the agent has never seen, and a miss is
  visible in the output (file, lines, score) rather than silent.
- `npm run bench:retrieval` prints a **difference**, not just a score (#35).
  `recall@5 0.88 -> 0.92 (+0.04)`, with **lost cases named** — a change that gains four and loses a
  different four is not an improvement, and an average hides exactly that.
- The gate exits non-zero when recall drops below the threshold the set declares.
- `npm run test:pi` passes against the real CLI and runs inside `npm run check`.
- `npm run check` passes locally: typecheck, every linter in the table (§8), unit, pi harness,
  e2e (stub profile), codeql. **The same commands run in CI** — a local pass predicts a CI pass.
- Every file type in the repository has a linter, and adding a new file type adds its linter in the
  same commit.
- Every commit in the history passes `npm run check` on its own, so a bisect is meaningful.
- The store choice is **recorded as a measured comparison**, not a default (§9): at least the
  incumbent LanceDB and one embedded alternative benchmarked on index time, query latency,
  recall/MRR, footprint and whether a daemon is required.
- The tool works with **no** embedding endpoint configured for everything except search and index.
- Nothing machine-specific appears in a default.
- Commits follow Conventional Commits, small and blunt; PRs say what changed and why, briefly.

## 14. Two traps worth stating explicitly

- **The injected quirk block arrives as a user-role message *after* the prompt**, not before.
  Anything reading "the last user message" sees the block, not what the user typed. The pi harness
  caught this; unit tests did not.
  In the session file it is a top-level `custom_message` entry with no `message` field, so a filter
  on `message.role` does not find it; only the model sees it as user-role. Verified in spike #42, and
  written down with the rest of the harness contract in [`test/pi/README.md`](../test/pi/README.md).
- **Recall@5 saturates on a small corpus.** MRR and recall@3 still move, so report those when
  judging a ranking change; recall@5 can only detect regressions. **Each golden set declares its own
  size and floors** — the pi-rag set and the tree-sitter corpus are separate instruments
  ([`bench/README.md`](../bench/README.md)), and a metric from the one is not comparable with the
  other.
