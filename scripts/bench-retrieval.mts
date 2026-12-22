/// <reference types="node" />
/**
 * `bench:retrieval` — measure ranking quality and print the difference.
 *
 * Two rules from `docs/SPEC.md` shape this:
 *
 * - §13: it prints a **difference**, not a score, and **names the cases that
 *   moved**. A change that gains four queries and loses a different four is not
 *   an improvement, and three averages that disagree cannot say so.
 * - §14: recall@5 saturates on a small corpus, so recall@3 and MRR are reported
 *   with it — recall@5 can only detect regressions here.
 *
 * It also reports what produced the number: the model from `/props`, and the GPU
 * load sampled during the run (`test/e2e/README.md` step 4). A bench that reports
 * recall at 0% GPU did not measure the model.
 *
 * Exit codes: **0** measured and above the floors, **1** measured and below a
 * floor, **2** could not measure at all. The last must not be mistaken for a
 * regression.
 *
 * Usage (builds first, so it measures `dist/`):
 *   npm run bench:retrieval -- [--update-baseline] [--compare-rank-tests] [--compare-legs]
 *
 * `--compare-rank-tests` ranks the same corpus twice — with and without chunks
 * from test files — and prints both, naming the queries that differ. It is the
 * measurement behind `search.rankTests` (`docs/SPEC.md` §5).
 *
 * Environment: PI_RAG_EMBED_BASE_URL, PI_RAG_EMBED_MODEL, PI_RAG_EMBED_API_KEY,
 * PI_RAG_EMBED_DIMENSION, PI_RAG_CHUNK_MAX_CHARS, PI_RAG_CHUNK_OVERLAP_CHARS,
 * PI_RAG_INDEX_SCOPE, PI_RAG_INDEX_INCLUDE_TESTS, PI_RAG_SEARCH_RANK_TESTS —
 * the same settings the client reads.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The built package, not the sources: Node's type stripping does not rewrite the
// `.js` specifiers our sources use, and a bench should measure what ships.
import { resolveConfig } from "../dist/config/index.js";
import { chunk, chunkOptionsFrom } from "../dist/chunk/index.js";
import { EmbeddingsError, embeddingsClientFrom } from "../dist/embed/index.js";
import {
  corpusOptionsFrom,
  isCorpusExcluded,
  isIndexable,
  isTextFile,
  scopeNotice,
} from "../dist/corpus/index.js";
import type { CorpusOptions } from "../dist/corpus/index.js";
import { searchOptionsFrom } from "../dist/search/index.js";
import type { SearchOptions } from "../dist/search/index.js";
import { retrieve } from "../dist/search/retrieval.js";
import { rerankerFrom, resetRerankers } from "../dist/rerank/index.js";
import type { Reranker } from "../dist/rerank/index.js";
import { openStore } from "../dist/store/index.js";

export interface GoldenQuery {
  id: string;
  query: string;
  /** Files that answer the query. Any of them counts as a hit. */
  expect: string[];
}

export interface GoldenSet {
  version: number;
  corpus: string;
  /** Fail the run when a metric lands below its floor. */
  thresholds: Record<string, number>;
  queries: GoldenQuery[];
}

export interface Metrics {
  "recall@3": number;
  "recall@5": number;
  mrr: number;
}

type MetricName = keyof Metrics;
const METRICS: readonly MetricName[] = ["recall@3", "recall@5", "mrr"];

interface BaselineEntry {
  rr: number;
  recall3: boolean;
  recall5: boolean;
}

interface CorpusIdentity {
  files: number;
  chunks: number;
  /**
   * Over the included files' contents and the golden set's labels — the inputs.
   * Not the chunk boundaries: changing the window is a legitimate experiment, and
   * a guard that calls it "a different corpus" would block the measurement it
   * exists to protect.
   */
  digest: string;
}

interface Chunking {
  maxChars: number;
  overlapChars: number;
}

interface Ranking {
  rankTests: boolean;
}

interface Baseline {
  profile: string;
  model: string;
  /** Absent in a baseline written before the corpus identity was recorded; readers guard for it. */
  corpus?: CorpusIdentity;
  /** Same: an older baseline carries numbers without the window they were produced with. */
  chunking?: Chunking;
  /** The ranking policy the numbers were produced with — a different one is not a comparison. */
  ranking?: Ranking;
  metrics: Metrics;
  /** Per query, so a regression can be named rather than averaged away. */
  perQuery?: Record<string, BaselineEntry>;
}

const K_MAX = 5;

const args = new Set(process.argv.slice(2));
const updateBaseline = args.has("--update-baseline");
const compareRankTests = args.has("--compare-rank-tests");
/**
 * The measurement #25 rests on: the fused ranking (vector + keyword) against the vector-only one it
 * replaces. Without it, "fusion helps" is an opinion about RRF rather than a number from this corpus.
 */
const compareLegs = args.has("--compare-legs");
/**
 * The declaration boost is kept only while it pays (`docs/SPEC.md` §5). This runs the same corpus and
 * vectors with the boost off and at one weight, so "it helps" is a delta from this corpus rather than a
 * figure inherited from another project.
 */
const compareBoost = args.has("--compare-boost");
/**
 * The reranker measured the way §5 asks: fused order against fused+rerank, same corpus and vectors. This
 * is the number that decides whether `rerank.*` earns its prefill — and whether `maxDocChars` is set where
 * the cost is worth paying.
 */
const compareRerank = args.has("--compare-rerank");
/** The weight the comparison tries, in percent. Chosen to be a real nudge, not a reordering sledgehammer. */
const BOOST_PERCENT = 100;
const corpusRoot = process.env["BENCH_CORPUS"] ?? process.cwd();
const goldenPath =
  process.env["BENCH_GOLDEN"] ?? join(corpusRoot, "bench/golden/pi-rag.json");
/**
 * Where the baseline is written, from `BENCH_BASELINE` or the corpus's own `bench/baseline.json`.
 *
 * An environment variable naming a file this script writes is untrusted input (CodeQL calls it
 * `http-to-file-access`), so it is constrained rather than trusted: a path outside the corpus root is
 * refused with the reason, because the one legitimate use — pointing at another checkout's baseline — is
 * still inside a checkout, and "write anywhere the environment says" is a habit worth not having in a
 * script that runs in CI.
 */
const baselinePath = constrainedPath(
  process.env["BENCH_BASELINE"],
  join(corpusRoot, "bench/baseline.json"),
  corpusRoot,
);

/**
 * A label safe to write into a committed file, accepted only if the **whole** value matches the allowlist.
 *
 * A `replace` that strips bad characters also produces a plausible-looking name from a hostile one; a
 * guard that rejects anything unexpected produces `unknown`, which is honest about not knowing. It is also
 * the form static analysis models as a sanitiser: the value that leaves this function is the one that was
 * matched against `[\w.+-]`, not a repaired string.
 */
const SAFE_LABEL = /^[\w.+-]{1,80}$/u;
function sanitiseLabel(raw: string): string {
  return SAFE_LABEL.test(raw) ? raw : "unknown";
}

function constrainedPath(
  requested: string | undefined,
  fallback: string,
  root: string,
): string {
  if (requested === undefined) return fallback;
  const resolved = resolve(requested);
  const inside = relative(resolve(root), resolved);
  if (inside.startsWith("..") || isAbsolute(inside))
    throw new Error(
      `BENCH_BASELINE must be inside the corpus root (${root}), got ${resolved}`,
    );
  return resolved;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A committed file, so a malformed one is named rather than half-read. */
function fail(message: string): never {
  throw new Error(message);
}

export function readGolden(path: string): GoldenSet {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) fail(`${path}: not a JSON object`);
  const queries = parsed["queries"];
  if (!Array.isArray(queries)) fail(`${path}: "queries" is not an array`);
  const cleanQueries: GoldenQuery[] = queries.map((entry, index) => {
    if (!isRecord(entry)) fail(`${path}: queries[${index}] is not an object`);
    const id = entry["id"];
    const query = entry["query"];
    const expect = entry["expect"];
    if (
      typeof id !== "string" ||
      typeof query !== "string" ||
      !isStringArray(expect)
    ) {
      fail(
        `${path}: queries[${index}] needs string "id", "query" and "expect"`,
      );
    }
    return { id, query, expect };
  });

  const thresholdsRaw = parsed["thresholds"];
  const thresholds: Record<string, number> = {};
  if (isRecord(thresholdsRaw)) {
    for (const [name, floor] of Object.entries(thresholdsRaw)) {
      if (isFiniteNumber(floor)) thresholds[name] = floor;
    }
  }

  const corpus = parsed["corpus"];
  const version = parsed["version"];
  return {
    version: isFiniteNumber(version) ? version : 1,
    corpus: typeof corpus === "string" ? corpus : "unknown",
    thresholds,
    queries: cleanQueries,
  };
}

export function readBaseline(path: string): Baseline | undefined {
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) fail(`${path}: not a JSON object`);

  const metricsRaw = parsed["metrics"];
  if (!isRecord(metricsRaw)) fail(`${path}: no "metrics" object`);
  const metrics: Metrics = {
    "recall@3": isFiniteNumber(metricsRaw["recall@3"])
      ? metricsRaw["recall@3"]
      : 0,
    "recall@5": isFiniteNumber(metricsRaw["recall@5"])
      ? metricsRaw["recall@5"]
      : 0,
    mrr: isFiniteNumber(metricsRaw["mrr"]) ? metricsRaw["mrr"] : 0,
  };

  const perQueryRaw = parsed["perQuery"];
  const perQuery: Record<string, BaselineEntry> = {};
  if (isRecord(perQueryRaw)) {
    for (const [id, entry] of Object.entries(perQueryRaw)) {
      if (!isRecord(entry)) continue;
      const rr = entry["rr"];
      if (!isFiniteNumber(rr)) continue;
      perQuery[id] = {
        rr,
        recall3: entry["recall3"] === true,
        recall5: entry["recall5"] === true,
      };
    }
  }

  const corpusRaw = parsed["corpus"];
  const chunkingRaw = parsed["chunking"];
  const rankingRaw = parsed["ranking"];
  const model = parsed["model"];
  const profile = parsed["profile"];
  return {
    profile: typeof profile === "string" ? profile : "unspecified",
    model: typeof model === "string" ? model : "unknown",
    ...(isRecord(corpusRaw) &&
    typeof corpusRaw["digest"] === "string" &&
    isFiniteNumber(corpusRaw["files"]) &&
    isFiniteNumber(corpusRaw["chunks"])
      ? {
          corpus: {
            files: corpusRaw["files"],
            chunks: corpusRaw["chunks"],
            digest: corpusRaw["digest"],
          },
        }
      : {}),
    ...(isRecord(chunkingRaw) &&
    isFiniteNumber(chunkingRaw["maxChars"]) &&
    isFiniteNumber(chunkingRaw["overlapChars"])
      ? {
          chunking: {
            maxChars: chunkingRaw["maxChars"],
            overlapChars: chunkingRaw["overlapChars"],
          },
        }
      : {}),
    ...(isRecord(rankingRaw) && typeof rankingRaw["rankTests"] === "boolean"
      ? { ranking: { rankTests: rankingRaw["rankTests"] } }
      : {}),
    metrics,
    ...(isRecord(perQueryRaw) ? { perQuery } : {}),
  };
}

/** The process environment without an assertion. */
export function environment(): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) copy[name] = value;
  return copy;
}

/** The OS release, so a number names the stack it was produced on. */
export function osRelease(): string {
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    const match = /^PRETTY_NAME="?(.*?)"?$/mu.exec(text);
    return match?.[1] ?? "unknown";
  } catch {
    return "unknown";
  }
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/**
 * Every tracked text file, chunked with the configured window. `.gitignore`
 * decides the corpus; the window comes from config, so changing a setting moves
 * these numbers rather than being invisible to them.
 */
export interface Piece {
  path: string;
  start: number;
  end: number;
  /** 1-based lines, so a piece can become a store row without re-reading the file. */
  startLine: number;
  endLine: number;
  text: string;
}

/**
 * Paths that must never enter the corpus: the golden set is the answer key, the
 * baseline is a recorded answer, and this script names every query in its own
 * source. Indexing any of them lets the answer outrank the answer.
 *
 * `bench/golden/` and `bench/baseline.json` are excluded by rule (see
 * `corpus-scope.mts`), so pointing `BENCH_GOLDEN` or `BENCH_BASELINE` elsewhere
 * cannot quietly put the answer key back into the corpus. `extra` only adds the
 * paths this run named.
 */
function excludedPaths(): (path: string) => boolean {
  const extra: string[] = [];
  for (const path of [
    goldenPath,
    baselinePath,
    fileURLToPath(import.meta.url),
  ]) {
    if (!path.startsWith(corpusRoot + sep)) continue;
    extra.push(relative(corpusRoot, path));
  }
  return (path) => isCorpusExcluded(path, extra);
}

/**
 * Untracked corpus files — the ones `git ls-files` cannot see.
 *
 * The corpus is built from `git ls-files`, which reports the index, so an untracked
 * file is simply not in it. A baseline recorded in that state describes a tree
 * without your own new files: it commits cleanly, and then reports `INPUTS CHANGED`
 * for the very commit that added it. That happened in #73.
 *
 * Staged and modified files are *not* a problem: they are listed by `git ls-files`
 * and read from the working tree, which is exactly what gets committed. So the
 * normal stage-then-regenerate flow stays quiet.
 */
export function uncommittedCorpusFiles(): string[] {
  const excluded = excludedPaths();
  const changed = new Set<string>();
  let listed: string[] = [];
  try {
    listed = execFileSync(
      "git",
      ["-C", corpusRoot, "ls-files", "--others", "--exclude-standard"],
      { encoding: "utf8" },
    ).split("\n");
  } catch {
    return [];
  }
  for (const path of listed) {
    const trimmed = path.trim();
    if (trimmed === "" || !isTextFile(trimmed) || excluded(trimmed)) continue;
    changed.add(trimmed);
  }
  return [...changed].toSorted();
}

export interface CorpusBuild {
  pieces: Piece[];
  /** Every included file with a content hash, chunked or not. */
  files: { path: string; hash: string }[];
  /** Files left out by scope, with the sentence a user reads for each. */
  skipped: string[];
}

export function buildCorpus(inputs: {
  chunking: { maxChars: number; overlapChars: number };
  corpus: CorpusOptions;
}): CorpusBuild {
  const excluded = excludedPaths();
  const listed = execFileSync("git", ["-C", corpusRoot, "ls-files"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const pieces: Piece[] = [];
  const files: { path: string; hash: string }[] = [];
  const skipped: string[] = [];
  for (const path of listed
    .split("\n")
    .filter((entry) => entry !== "" && !excluded(entry))) {
    if (!isIndexable(path, inputs.corpus)) {
      const notice = scopeNotice(path, inputs.corpus);
      if (notice !== undefined) skipped.push(notice);
      continue;
    }
    let content: string;
    try {
      content = readFileSync(join(corpusRoot, path), "utf8");
    } catch {
      continue;
    }
    files.push({
      path,
      hash: createHash("sha256").update(content).digest("hex").slice(0, 12),
    });
    for (const piece of chunk(path, content, inputs.chunking)) {
      pieces.push({
        path,
        start: piece.start,
        end: piece.end,
        // The store needs the 1-based lines since #18: a hit must be showable without reading the
        // file back, so the chunker's lines travel with the piece.
        startLine: piece.startLine,
        endLine: piece.endLine,
        text: piece.text,
      });
    }
  }
  return { pieces, files, skipped };
}

export function corpusIdentity(
  build: CorpusBuild,
  golden: GoldenSet,
): CorpusIdentity {
  const hash = createHash("sha256");
  for (const file of build.files.toSorted((left, right) =>
    left.path.localeCompare(right.path),
  )) {
    hash.update(`file:${file.path}:${file.hash}\n`);
  }
  // The labels are an input too: relabelling makes two runs incomparable.
  for (const query of golden.queries) {
    hash.update(`label:${query.id}:${query.expect.toSorted().join(",")}\n`);
  }
  return {
    files: build.files.length,
    chunks: build.pieces.length,
    digest: hash.digest("hex").slice(0, 16),
  };
}

export function rankFor(
  queryVector: readonly number[],
  corpus: readonly { path: string; vector: readonly number[] }[],
  allowed: (path: string) => boolean = () => true,
) {
  return corpus
    .filter((entry) => allowed(entry.path))
    .map((entry) => ({
      path: entry.path,
      score: cosine(queryVector, entry.vector),
    }))
    .toSorted((left, right) => right.score - left.score);
}

/** recall@k = does any chunk of an expected file appear in the top k. */
export function recalled(
  ranked: readonly { path: string }[],
  expected: readonly string[],
  k: number,
): boolean {
  const top = new Set(ranked.slice(0, k).map((entry) => entry.path));
  return expected.some((path) => top.has(path));
}

export function reciprocalRank(
  ranked: readonly { path: string }[],
  expected: readonly string[],
): number {
  const wanted = new Set(expected);
  const position = ranked.findIndex((entry) => wanted.has(entry.path));
  return position === -1 ? 0 : 1 / (position + 1);
}

export function metricsFor(
  perQuery: readonly { recall3: boolean; recall5: boolean; rr: number }[],
): Metrics {
  const count = perQuery.length || 1;
  const mean = (
    pick: (entry: { recall3: boolean; recall5: boolean; rr: number }) => number,
  ): number => perQuery.reduce((sum, entry) => sum + pick(entry), 0) / count;
  return {
    "recall@3": Number(mean((entry) => (entry.recall3 ? 1 : 0)).toFixed(4)),
    "recall@5": Number(mean((entry) => (entry.recall5 ? 1 : 0)).toFixed(4)),
    mrr: Number(mean((entry) => entry.rr).toFixed(4)),
  };
}

export interface ServerIdentity {
  line: string;
  model: string;
}

/** The model and context the endpoint reports — a different model is a different claim. */
export async function serverIdentity(): Promise<ServerIdentity> {
  const baseUrl = process.env["PI_RAG_EMBED_BASE_URL"] ?? "";
  if (baseUrl === "")
    return {
      line: "model: unknown (no endpoint configured)",
      model: "unknown",
    };
  const root = baseUrl.replace(/\/v1\/?$/u, "");
  try {
    const response = await fetch(`${root}/props`);
    if (!response.ok)
      return {
        line: `model: unknown (${root}/props returned ${response.status})`,
        model: "unknown",
      };
    const props: unknown = await response.json();
    if (!isRecord(props))
      return {
        line: "model: unknown (props is not an object)",
        model: "unknown",
      };
    const modelPath = props["model_path"];
    const settings = props["default_generation_settings"];
    // Recorded, sanitised. This value comes from an HTTP response and ends up in a **committed file**
    // (`bench/baseline.json`), which is what CodeQL's `http-to-file-access` names: an endpoint could
    // otherwise put newlines, control characters or a plausible-looking model name into a baseline
    // someone later trusts. An allowlist of characters a model name has, capped in length, and a fallback
    // that says "unknown" rather than echoing whatever arrived.
    const name = sanitiseLabel(
      typeof modelPath === "string" ? (modelPath.split("/").pop() ?? "") : "",
    );
    const context =
      isRecord(settings) && isFiniteNumber(settings["n_ctx"])
        ? `n_ctx ${settings["n_ctx"]}`
        : "n_ctx ?";
    return { line: `model: ${name} (${context})`, model: name };
  } catch (error) {
    return {
      line: `model: unknown (${error instanceof Error ? error.message : String(error)})`,
      model: "unknown",
    };
  }
}

/** GPU busy percent, sampled while the run works. An absent path means "not visible here". */
export function startGpuSampler(): { stop: () => string } {
  const samples: number[] = [];
  let target: string | undefined;
  const timer = setInterval(() => {
    if (target === undefined) {
      try {
        const found = execFileSync(
          "sh",
          [
            "-c",
            "ls -d /sys/class/drm/card*/device/gpu_busy_percent 2>/dev/null | head -1",
          ],
          {
            encoding: "utf8",
          },
        ).trim();
        target = found;
      } catch {
        target = "";
      }
    }
    if (target === "" || target === undefined) return;
    try {
      samples.push(Number(readFileSync(target, "utf8").trim()));
    } catch {
      // A card that stops reporting is not a bench failure.
    }
  }, 200);
  return {
    stop: () => {
      clearInterval(timer);
      if (samples.length === 0) return "gpu: not visible in this environment";
      const mean = Math.round(
        samples.reduce((sum, value) => sum + value, 0) / samples.length,
      );
      return `gpu: mean ${mean}%, max ${Math.max(...samples)}%, ${samples.length} samples`;
    },
  };
}

async function main(): Promise<number> {
  const golden = readGolden(goldenPath);
  const config = resolveConfig({ env: environment() });
  const client = embeddingsClientFrom(config);

  const sampler = startGpuSampler();
  const started = Date.now();
  const identity = await serverIdentity();
  const chunking = chunkOptionsFrom(config);
  const corpusOptions = corpusOptionsFrom(config);
  const searchOptions = searchOptionsFrom(config);
  const build = buildCorpus({ chunking, corpus: corpusOptions });
  const corpus = build.pieces;
  process.stderr.write(
    `corpus: ${corpus.length} chunks from \`${golden.corpus}\`; ` +
      `index.scope ${corpusOptions.scope}, index.includeTests ${corpusOptions.includeTests}; ` +
      `${build.skipped.length} file(s) not indexed\n`,
  );
  // A skip that says nothing is the silent fallback `docs/SPEC.md` §4 forbids. Naming the
  // reason once per class keeps the run honest without a page of pdf lines.
  const skippedClasses = new Map<string, number>();
  for (const notice of build.skipped) {
    const kind = notice
      .slice(notice.indexOf("skipped") + "skipped".length)
      .replace(/^\s*—\s*/u, "")
      .trim();
    skippedClasses.set(kind, (skippedClasses.get(kind) ?? 0) + 1);
  }
  for (const [kind, count] of skippedClasses)
    process.stderr.write(`  ${count} x ${kind}\n`);

  let corpusVectors: readonly (readonly number[])[];
  let queryVectors: readonly (readonly number[])[];
  try {
    corpusVectors = (
      await client.embed(
        corpus.map((entry) => entry.text),
        "document",
      )
    ).vectors;
    queryVectors = (
      await client.embed(
        golden.queries.map((entry) => entry.query),
        "query",
      )
    ).vectors;
  } catch (error) {
    sampler.stop();
    if (error instanceof EmbeddingsError) {
      process.stderr.write(`bench: ${error.message}\n  ${error.hint}\n`);
      return 2;
    }
    throw error;
  }
  const gpu = sampler.stop();
  const elapsed = Number(((Date.now() - started) / 1000).toFixed(1));

  /**
   * The ranking is scored by calling the code the tool calls, against a real store in a temporary
   * directory — not by reimplementing it here. The previous arrangement scored a bench-only cosine
   * loop, so every number it printed described a different system from the one users run; #25 is the
   * step where that matters, because fusion lives in `src/search/fusion.ts` and the bench has to
   * exercise it rather than approximate it.
   */
  const storePath = join(tmpdir(), `pi-rag-bench-${String(process.pid)}.db`);
  const store = await openStore(storePath, {
    dimension: corpusVectors[0]?.length ?? 0,
  });
  store.upsert(
    corpus.map((entry, index) => ({
      key: `${entry.path}:${String(entry.start)}:${String(entry.end)}`,
      path: entry.path,
      start: entry.start,
      end: entry.end,
      startLine: entry.startLine,
      endLine: entry.endLine,
      text: entry.text,
      // The store benchmarks measure store cost, not the declaration boost, so nothing here declares.
      declares: false,
      vector: corpusVectors[index] ?? [],
    })),
  );

  /** A client that answers with a vector already computed, so scoring costs no embedding. */
  const queryClient = (vector: readonly number[]) => ({
    options: client.options,
    async embed() {
      return { vectors: [vector], dimension: vector.length, requests: 0 };
    },
  });

  const rankOnce = async (
    options: SearchOptions,
    keywordLeg = true,
    reranker?: Reranker,
  ) => {
    const startedRanking = process.hrtime.bigint();
    let rerankApplied = 0;
    const scoreOne = async (entry: GoldenQuery, index: number) => {
      const retrieved = await retrieve({
        store,
        client: queryClient(queryVectors[index] ?? []),
        query: entry.query,
        k: K_MAX,
        ranking: options,
        keywordLeg,
        ...(reranker === undefined ? {} : { reranker }),
      });
      // A comparison whose feature never ran prints identical numbers and looks like a result. Two ways
      // that happened here: the option was not forwarded (no report at all), and every candidate had empty
      // text (reported, but `applied: false`). Both are asserted against, because "no effect" and "nothing
      // happened" are indistinguishable from the metrics alone.
      if (reranker !== undefined && retrieved.rerank === undefined)
        throw new Error(
          `rerank was configured but never reported for query ${entry.id}; the comparison would be meaningless`,
        );
      if (reranker !== undefined && retrieved.rerank?.applied === true)
        rerankApplied += 1;
      const ranked = retrieved.hits;
      return {
        id: entry.id,
        query: entry.query,
        expect: entry.expect,
        ranked,
        recall3: recalled(ranked, entry.expect, 3),
        recall5: recalled(ranked, entry.expect, K_MAX),
        rr: reciprocalRank(ranked, entry.expect),
      };
    };
    // Sequential when a reranker is involved: 50 concurrent requests against a single-slot llama-server is a
    // thundering herd, and the timeouts it produces are the bench's own fault — measured, 35 of 50 "failed"
    // that way while the same client scored 20 documents in 1 ms on its own. A user issues one query at a
    // time, so the sequential run is also the honest one.
    const rows: {
      id: string;
      query: string;
      expect: string[];
      ranked: readonly { path: string }[];
      recall3: boolean;
      recall5: boolean;
      rr: number;
    }[] = [];
    if (reranker === undefined) {
      rows.push(
        ...(await Promise.all(
          golden.queries.map(async (entry, index) => scoreOne(entry, index)),
        )),
      );
    } else {
      for (const [index, entry] of golden.queries.entries()) {
        // eslint-disable-next-line no-await-in-loop -- one query at a time, see above
        rows.push(await scoreOne(entry, index));
      }
    }
    const ms = Number(
      (Number(process.hrtime.bigint() - startedRanking) / 1e6).toFixed(1),
    );
    return { rows, metrics: metricsFor(rows), ms, rerankApplied };
  };
  const run = await rankOnce(searchOptions);
  const perQuery = run.rows;
  const metrics = run.metrics;

  const corpusNow = corpusIdentity(build, golden);
  process.stdout.write(
    `\n${identity.line}\n${gpu}\n` +
      `corpus ${corpusNow.files} files, ${corpusNow.chunks} chunks, digest ${corpusNow.digest}\n` +
      `os ${osRelease()}\n` +
      `queries ${golden.queries.length}, ${elapsed}s\n\n`,
  );

  // The ranking half of the corpus decision (`docs/SPEC.md` §5): index the tests,
  // then ask whether letting them appear in results helps or hurts. One corpus, one
  // set of vectors — only the result filter differs, so the difference is readable.
  if (compareRankTests) {
    const withTests = searchOptions.rankTests
      ? run
      : await rankOnce({ ...searchOptions, rankTests: true });
    const withoutTests = searchOptions.rankTests
      ? await rankOnce({ ...searchOptions, rankTests: false })
      : run;
    const row = (
      label: string,
      entry: { metrics: Metrics; ms: number },
    ): string =>
      `  ${label.padEnd(34)} recall@3 ${entry.metrics["recall@3"].toFixed(3)}  recall@5 ` +
      `${entry.metrics["recall@5"].toFixed(3)}  mrr ${entry.metrics.mrr.toFixed(3)}  ` +
      `rank ${entry.ms} ms\n`;
    process.stdout.write(
      "ranking policy — same corpus, same vectors, only the result filter differs:\n" +
        row(
          `tests ranked   (search.rankTests ${searchOptions.rankTests ? "=" : "!="} true)`,
          withTests,
        ) +
        row(
          `tests dropped  (search.rankTests ${searchOptions.rankTests ? "!=" : "="} true)`,
          withoutTests,
        ),
    );
    const lost = withTests.rows
      .filter(
        (entry, index) =>
          entry.recall3 && !(withoutTests.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    const gained = withTests.rows
      .filter(
        (entry, index) =>
          !entry.recall3 && (withoutTests.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    const moved = withTests.rows.flatMap((entry, index) => {
      const alt = withoutTests.rows[index];
      if (alt === undefined) return [];
      const before = Number(entry.rr.toFixed(4));
      const after = Number(alt.rr.toFixed(4));
      return before === after
        ? []
        : [`${entry.id} ${before.toFixed(3)} -> ${after.toFixed(3)}`];
    });
    if (lost.length > 0)
      process.stdout.write(
        `  out of the top 3 when tests are dropped: ${lost.join(", ")}\n`,
      );
    if (gained.length > 0)
      process.stdout.write(
        `  back in the top 3 when tests are dropped: ${gained.join(", ")}\n`,
      );
    if (moved.length > 0)
      process.stdout.write(`  rank changes: ${moved.join("; ")}\n`);
  }

  if (compareRerank) {
    const reranker = rerankerFrom(config);
    if (reranker === undefined)
      process.stdout.write(
        "\nrerank comparison: skipped — set rerank.baseUrl and rerank.model\n",
      );
    else {
      resetRerankers();
      const without = await rankOnce(searchOptions);
      const withRerank = await rankOnce(searchOptions, true, reranker);
      if (withRerank.rerankApplied === 0)
        throw new Error(
          `rerank was configured but applied to none of ${String(withRerank.rows.length)} queries; the comparison would report "no effect" for a feature that did nothing`,
        );
      const row = (
        label: string,
        entry: { metrics: Metrics; ms: number },
      ): string =>
        `  ${label.padEnd(46)}recall@3 ${entry.metrics["recall@3"].toFixed(3)}  ` +
        `recall@5 ${entry.metrics["recall@5"].toFixed(3)}  mrr ${entry.metrics.mrr.toFixed(3)}  ` +
        `rank ${entry.ms} ms\n`;
      process.stdout.write(
        `\nrerank — same corpus, same vectors, only rerank.* differs (${String(reranker.options.candidates)} candidates, ${String(reranker.options.maxDocChars)} chars/doc):\n` +
          row("fused order", without) +
          row("fused, then reranked", withRerank) +
          `  rerank requests ${String(reranker.stats().requests)}, cache hits ${String(reranker.stats().cacheHits)}, failures ${String(reranker.stats().failures)}\n`,
      );
      const flippedUp = withRerank.rows
        .filter((entry, index) => entry.recall3 && !(without.rows[index]?.recall3 ?? false))
        .map((entry) => entry.id);
      const flippedDown = withRerank.rows
        .filter((entry, index) => !entry.recall3 && (without.rows[index]?.recall3 ?? false))
        .map((entry) => entry.id);
      if (flippedUp.length > 0)
        process.stdout.write(`  into the top 3 with rerank: ${flippedUp.join(", ")}\n`);
      if (flippedDown.length > 0)
        process.stdout.write(`  out of the top 3 with rerank: ${flippedDown.join(", ")}\n`);
    }
  }

  if (compareBoost) {
    const without = await rankOnce({
      ...searchOptions,
      declarationBoost: 0,
    });
    const withBoost = await rankOnce({
      ...searchOptions,
      declarationBoost: BOOST_PERCENT,
    });
    const row = (
      label: string,
      entry: { metrics: Metrics; ms: number },
    ): string =>
      `  ${label.padEnd(46)}recall@3 ${entry.metrics["recall@3"].toFixed(3)}  ` +
      `recall@5 ${entry.metrics["recall@5"].toFixed(3)}  mrr ${entry.metrics.mrr.toFixed(3)}  ` +
      `rank ${entry.ms} ms\n`;
    process.stdout.write(
      `\ndeclaration boost — same corpus, same vectors, only search.declarationBoost differs:\n` +
        row("off", without) +
        row(`+${String(BOOST_PERCENT)}% on declaration chunks`, withBoost),
    );
    const flippedUp = withBoost.rows
      .filter(
        (entry, index) =>
          entry.recall3 && !(without.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    const flippedDown = withBoost.rows
      .filter(
        (entry, index) =>
          !entry.recall3 && (without.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    if (flippedUp.length > 0)
      process.stdout.write(
        `  into the top 3 with the boost: ${flippedUp.join(", ")}\n`,
      );
    if (flippedDown.length > 0)
      process.stdout.write(
        `  out of the top 3 with the boost: ${flippedDown.join(", ")}\n`,
      );
  }

  // The measurement #25 exists for: the fused ranking against the vector-only one it replaces. Same
  // corpus, same vectors, one flag different — so the difference is the keyword leg and the fusion,
  // and nothing else.
  if (compareLegs) {
    const fused = run;
    const vectorOnly = await rankOnce(searchOptions, false);
    const row = (
      label: string,
      entry: { metrics: Metrics; ms: number },
    ): string =>
      `  ${label.padEnd(46)}recall@3 ${entry.metrics["recall@3"].toFixed(3)}  ` +
      `recall@5 ${entry.metrics["recall@5"].toFixed(3)}  mrr ${entry.metrics.mrr.toFixed(3)}  ` +
      `rank ${entry.ms} ms\n`;
    process.stdout.write(
      "\nranking legs — same corpus, same vectors, only the keyword leg differs:\n" +
        row("vector + keyword, fused", fused) +
        row("vector only", vectorOnly),
    );
    const flippedUp = fused.rows
      .filter(
        (entry, index) =>
          entry.recall3 && !(vectorOnly.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    const flippedDown = fused.rows
      .filter(
        (entry, index) =>
          !entry.recall3 && (vectorOnly.rows[index]?.recall3 ?? false),
      )
      .map((entry) => entry.id);
    if (flippedUp.length > 0)
      process.stdout.write(
        `  into the top 3 with fusion: ${flippedUp.join(", ")}\n`,
      );
    if (flippedDown.length > 0)
      process.stdout.write(
        `  out of the top 3 with fusion: ${flippedDown.join(", ")}\n`,
      );
  }

  const baseline = readBaseline(baselinePath);
  if (baseline === undefined) {
    process.stdout.write("baseline: none yet — this run is the baseline\n");
  } else {
    process.stdout.write(
      baseline.model === identity.model
        ? `baseline: ${baseline.profile}, ${baseline.model}\n`
        : `baseline: WARNING produced by ${baseline.model}, this run by ${identity.model} — the delta compares two models\n`,
    );
    const comparable =
      baseline.corpus !== undefined &&
      baseline.corpus.digest === corpusNow.digest;
    if (baseline.corpus === undefined) {
      process.stdout.write(
        "  baseline has no corpus identity (older format) — regenerate it before trusting a delta\n",
      );
    } else if (!comparable) {
      process.stdout.write(
        `  INPUTS CHANGED: ${baseline.corpus.files} files (${baseline.corpus.digest}) -> ` +
          `${corpusNow.files} (${corpusNow.digest}); the difference below is not a comparison\n`,
      );
    }
    if (comparable) {
      if (
        baseline.chunking !== undefined &&
        (baseline.chunking.maxChars !== chunking.maxChars ||
          baseline.chunking.overlapChars !== chunking.overlapChars)
      ) {
        process.stdout.write(
          `  chunking ${baseline.chunking.maxChars}/${baseline.chunking.overlapChars} -> ` +
            `${chunking.maxChars}/${chunking.overlapChars} on the same inputs\n`,
        );
      }
      if (
        baseline.ranking !== undefined &&
        baseline.ranking.rankTests !== searchOptions.rankTests
      ) {
        process.stdout.write(
          `  ranking ${baseline.ranking.rankTests ? "tests ranked" : "tests dropped"} -> ` +
            `${searchOptions.rankTests ? "tests ranked" : "tests dropped"} on the same inputs\n`,
        );
      } else if (baseline.ranking === undefined) {
        process.stdout.write(
          "  baseline has no ranking policy (older format) — regenerate it to compare policies\n",
        );
      }
    }
    for (const name of METRICS) {
      const before = baseline.metrics[name];
      const after = metrics[name];
      const delta = after - before;
      process.stdout.write(
        `  ${name.padEnd(9)} ${before.toFixed(3)} -> ${after.toFixed(3)} (${delta > 0 ? "+" : ""}${delta.toFixed(3)})\n`,
      );
    }

    // Named, not averaged: a change that gains four and loses a different four is
    // not an improvement, and a mean cannot say so.
    const recorded = comparable ? baseline.perQuery : undefined;
    if (recorded === undefined) {
      process.stdout.write(
        comparable
          ? "  baseline has no per-query detail (older format) — regenerate it to name cases\n"
          : "  per query: not compared — the inputs changed, so no rank change is claimed\n",
      );
    }
    const worse: string[] = [];
    const better: string[] = [];
    const fellOut: string[] = [];
    for (const entry of perQuery) {
      const before = recorded?.[entry.id];
      if (before === undefined) continue;
      if (before.recall5 && !entry.recall5) fellOut.push(entry.id);
      // Compared at the precision the baseline stores, or an unchanged run reports
      // a rank change of 0.000: the stored value is rounded and the live one is not.
      const now = Number(entry.rr.toFixed(4));
      if (now < before.rr)
        worse.push(`${entry.id} ${before.rr.toFixed(3)} -> ${now.toFixed(3)}`);
      if (now > before.rr)
        better.push(`${entry.id} ${before.rr.toFixed(3)} -> ${now.toFixed(3)}`);
    }
    if (fellOut.length > 0)
      process.stdout.write(
        `  fell out of the top ${K_MAX}: ${fellOut.join(", ")}\n`,
      );
    if (worse.length > 0)
      process.stdout.write(`  ranked lower: ${worse.join("; ")}\n`);
    if (better.length > 0)
      process.stdout.write(`  ranked higher: ${better.join("; ")}\n`);
    // Only claim stability when the comparison actually ran. After INPUTS CHANGED
    // `recorded` is undefined, so every entry is skipped and "no query changed
    // rank" would report a fact nobody checked — a silent fallback reporting success.
    if (
      recorded !== undefined &&
      worse.length === 0 &&
      better.length === 0 &&
      fellOut.length === 0
    ) {
      process.stdout.write("  no query changed rank\n");
    }
  }

  process.stdout.write("\nper query:\n");
  for (const entry of perQuery) {
    const mark = entry.recall5 ? (entry.recall3 ? "ok  " : "r5  ") : "MISS";
    const top = entry.ranked[0];
    process.stdout.write(
      `  ${mark} ${entry.id.padEnd(24)} rr=${entry.rr.toFixed(2)}  top=${(top?.path ?? "-").padEnd(28)} "${entry.query}"\n`,
    );
  }

  const floors = METRICS.map((name) => ({
    name,
    floor: golden.thresholds[name],
  })).filter(
    (entry): entry is { name: MetricName; floor: number } =>
      entry.floor !== undefined,
  );
  const failed = floors.filter(({ name, floor }) => metrics[name] < floor);
  if (failed.length > 0) {
    process.stdout.write("\nthresholds:\n");
    for (const { name, floor } of failed)
      process.stdout.write(
        `  FAIL ${name} ${metrics[name].toFixed(3)} < ${floor}\n`,
      );
  } else if (floors.length > 0) {
    process.stdout.write(
      `\nthresholds: all met (${floors.map((entry) => entry.name).join(", ")})\n`,
    );
  } else {
    process.stdout.write(
      "\nthresholds: none declared — this run cannot fail on quality\n",
    );
  }

  // The store is a temporary file: close it and remove it whatever the run decided, so a repeated
  // benchmark does not accumulate databases in the temp directory.
  store.close();
  rmSync(storePath, { force: true });

  if (updateBaseline) {
    const perQueryRecord: Record<string, BaselineEntry> = {};
    for (const entry of perQuery) {
      perQueryRecord[entry.id] = {
        rr: Number(entry.rr.toFixed(4)),
        recall3: entry.recall3,
        recall5: entry.recall5,
      };
    }
    const record: Baseline = {
      profile: process.env["BENCH_PROFILE"] ?? "unspecified",
      model: identity.model,
      corpus: corpusNow,
      chunking,
      ranking: { rankTests: searchOptions.rankTests },
      metrics,
      perQuery: perQueryRecord,
    };
    writeFileSync(baselinePath, `${JSON.stringify(record, null, 2)}\n`);
    process.stdout.write(`baseline written: ${baselinePath}\n`);

    // A recorded baseline is only meaningful for the tree it names. Files that are
    // untracked or differ from HEAD are exactly the ones that will change the digest
    // again in the commit that carries this baseline, so name them now.
    const uncommitted = uncommittedCorpusFiles();
    if (uncommitted.length > 0) {
      process.stdout.write(
        `baseline: WARNING ${uncommitted.length} untracked corpus file(s) — \`git ls-files\` cannot see them, ` +
          "so this digest omits them and the commit that adds them will report INPUTS CHANGED; git add them, then regenerate\n",
      );
      for (const path of uncommitted.slice(0, 10))
        process.stdout.write(`  ${path}\n`);
      if (uncommitted.length > 10)
        process.stdout.write(`  ...and ${uncommitted.length - 10} more\n`);
    }
  }

  return failed.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  // Exit 2 means the run could not answer at all, which must not be mistaken for
  // a regression: exit 1 is the gate saying the numbers are below the floor.
  try {
    process.exit(await main());
  } catch (error) {
    process.stderr.write(
      `bench: could not complete: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }
}
