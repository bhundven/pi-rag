/**
 * `bench:boundaries` — the comparison #43 item 3 is parked on.
 *
 * One variable: **how the cut is chosen.** The corpus, the labels, the window size, the model and the
 * ranking code are the bench's own; this file replaces only `chunk()` with a cut at tree-sitter node
 * boundaries and reuses everything else by importing it from `bench-retrieval.mts`. If the numbers
 * moved because of something else, the digest would say `INPUTS CHANGED` — it hashes file contents and
 * labels, not chunk boundaries, so an aligned cut is a legitimate experiment and a moved input is not.
 *
 * The cut: pack a file's syntax into chunks of at most `chunk.maxChars`, breaking only where a node
 * ends. A node too big for the budget is divided into its own children; a leaf too big (a long string
 * or comment) falls back to the character window for that range. Overlap is 0: duplicating text across
 * a boundary that is supposed to mean something would measure two changes at once, and the overlap
 * question has its own control run (`PI_RAG_CHUNK_OVERLAP_CHARS=0` on the unmodified bench).
 *
 * **Nothing here is shipped.** The answer was "no movement": against a no-overlap control on two
 * corpora, node boundaries move no query at recall@3, `recall@5` by 0 and −1 query, and MRR by +0.011
 * and −0.019, so `chunk/index.ts` keeps the character window (§5). This file stays as the instrument
 * that reopens it — same corpus, same labels, one variable — so a later corpus or grammar reruns the
 * comparison instead of rebuilding it.
 *
 * `web-tree-sitter` and `@vscode/tree-sitter-wasm` are **runtime dependencies since #28**, so `npm ci`
 * provides them and `get_file_skeleton` uses the same pairing. They are committed rather than installed
 * ad hoc because `npm run check` lints this file — with the modules absent, the dynamic-import type
 * degrades to `any` and oxlint rejects it, which is exactly what happened on the first CI run of this
 * branch.
 *
 * `tree-sitter-wasms@0.1.13` was tried first and does not load under web-tree-sitter 0.27 — it fails
 * in `getDylinkMetadata`, so its grammar ABI predates the loader. `@vscode/tree-sitter-wasm` ships
 * grammars at language ABI 14–15 that do load, and has no plain C grammar, so `.c`/`.h` are parsed
 * with the C++ grammar (a superset for our purposes: it parses C source without errors).
 *
 * Usage — a corpus and set are named exactly as the bench names them:
 *
 *   BENCH_CORPUS=~/Models/test/tree-sitter \
 *   BENCH_GOLDEN=bench/golden/tree-sitter.json \
 *   BENCH_BASELINE=bench/baseline.tree-sitter.json \
 *   PI_RAG_EMBED_BASE_URL=http://127.0.0.1:8100/v1 PI_RAG_EMBED_MODEL=qwen3-embedding \
 *   PI_RAG_EMBED_DIMENSION=1024 \
 *     node --experimental-strip-types bench/spike-boundaries.mts [--dry-run]
 *
 * `--dry-run` builds the corpus and prints what it would embed, then stops — enough to catch an
 * import or logic error without an endpoint, which `npm run check` cannot do for scripts.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Language, Parser } from "web-tree-sitter";

import { resolveConfig } from "../dist/config/index.js";
import { chunk, chunkOptionsFrom, contentKind } from "../dist/chunk/index.js";
import type { ChunkOptions } from "../dist/chunk/index.js";
import { EmbeddingsError, embeddingsClientFrom } from "../dist/embed/index.js";
import {
  corpusOptionsFrom,
  isCorpusExcluded,
  isIndexable,
  scopeNotice,
} from "../dist/corpus/index.js";
import type { CorpusOptions } from "../dist/corpus/index.js";
import { rankable, searchOptionsFrom } from "../dist/search/index.js";
import {
  corpusIdentity,
  environment,
  metricsFor,
  osRelease,
  rankFor,
  readBaseline,
  readGolden,
  recalled,
  reciprocalRank,
  serverIdentity,
  startGpuSampler,
} from "../scripts/bench-retrieval.mts";

const K_MAX = 5;

/** The languages the corpus contains, and the grammar that parses each. */
const GRAMMAR_BY_EXTENSION: Record<string, string> = {
  ".rs": "rust",
  ".c": "cpp",
  ".h": "cpp",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
};

interface Span {
  start: number;
  end: number;
}

interface Piece {
  path: string;
  start: number;
  end: number;
  text: string;
}

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
/** `--explain <corpus-relative path>` prints that file's cuts and stops, before any embedding. */
const explainIndex = process.argv.indexOf("--explain");
const explainPath = explainIndex === -1 ? undefined : process.argv[explainIndex + 1];
const corpusRoot = process.env["BENCH_CORPUS"] ?? process.cwd();
const goldenPath = process.env["BENCH_GOLDEN"] ?? join(corpusRoot, "bench/golden/pi-rag.json");
const baselinePath = process.env["BENCH_BASELINE"] ?? join(corpusRoot, "bench/baseline.json");

const languages = new Map<string, Language>();
let grammarRoot = "";
/** The wasm module is loaded in `main`; a static import would fail with a stack trace instead. */
let wasm: typeof import("web-tree-sitter") | undefined;
/** Built in `main` after `Parser.init()`; the module cannot construct a parser before then. */
let parser: Parser | undefined;
let grammarLoads = 0;

/**
 * Load the spike's dev-only tooling, or say exactly what to install.
 *
 * These packages are deliberately not dependencies of the project, so a clean checkout does not have
 * them. Failing with `Cannot find package 'web-tree-sitter'` would be the silent fallback §4 forbids
 * in reverse: a confusing error where a sentence would do.
 */
async function loadTooling(): Promise<void> {
  try {
    wasm = await import("web-tree-sitter");
    const require = createRequire(import.meta.url);
    grammarRoot = join(dirname(require.resolve("@vscode/tree-sitter-wasm/package.json")), "wasm");
  } catch (error) {
    process.stderr.write(
      `boundaries: the spike's dev-only tooling is not installed (${
        error instanceof Error ? error.message.split("\n")[0] : String(error)
      }).\n  npm i --no-save web-tree-sitter@0.27.3 @vscode/tree-sitter-wasm@0.3.1\n`,
    );
    process.exit(2);
  }
}

function activeParser(): Parser {
  if (parser === undefined) throw new Error("parser used before Parser.init()");
  return parser;
}

/** Load every grammar the corpus needs, in parallel, before any file is chunked. */
async function loadLanguages(names: Iterable<string>): Promise<void> {
  const missing = [...names].filter((name) => !languages.has(name));
  if (missing.length === 0) return;
  if (wasm === undefined) throw new Error("grammars requested before the tooling was loaded");
  const grammarModule = wasm;
  await Promise.all(
    missing.map(async (name) => {
      languages.set(name, await grammarModule.Language.load(join(grammarRoot, `tree-sitter-${name}.wasm`)));
    }),
  );
  grammarLoads += missing.length;
}

function applyLanguage(name: string): void {
  const language = languages.get(name);
  if (language === undefined) throw new Error(`grammar not loaded: ${name}`);
  activeParser().setLanguage(language);
}

/**
 * Ranges that must not be cut, smallest first.
 *
 * A node that fits the budget is one unit; one that does not is divided into its named children,
 * recursively, so a chunk boundary only ever falls between nodes. A leaf bigger than the budget — a
 * generated table, a long string — has no internal boundary to honour, so the character window covers
 * that range and nothing else. That keeps this a comparison of *where* cuts land, not of whether a
 * file can be chunked at all.
 */
function units(node: ReturnType<Parser["parse"]>["rootNode"], maxChars: number, out: Span[]): void {
  const size = node.endIndex - node.startIndex;
  if (size <= maxChars) {
    out.push({ start: node.startIndex, end: node.endIndex });
    return;
  }
  const named = node.namedChildren;
  if (named.length === 0) {
    for (let start = node.startIndex; start < node.endIndex; start += maxChars) {
      out.push({ start, end: Math.min(start + maxChars, node.endIndex) });
    }
    return;
  }
  for (const child of named) units(child, maxChars, out);
}

/** Greedy packing: fill the budget, then break at the last node boundary that fits. */
function pack(unitSpans: readonly Span[], maxChars: number): Span[] {
  const packed: Span[] = [];
  let current: Span | undefined;
  for (const span of unitSpans) {
    if (span.end <= span.start) continue;
    if (current === undefined) {
      current = { start: span.start, end: span.end };
      continue;
    }
    if (span.end - current.start <= maxChars) current.end = span.end;
    else {
      packed.push(current);
      current = { start: span.start, end: span.end };
    }
  }
  if (current !== undefined) packed.push(current);
  return packed;
}

/** The replacement for `chunk()`: same contract, a different rule for where the cut goes. */
function boundaryChunks(path: string, content: string, options: ChunkOptions): Piece[] {
  if (contentKind(content) !== "text") return [];
  const tree = activeParser().parse(content);
  if (tree === null) return [];
  const collected: Span[] = [];
  for (const child of tree.rootNode.namedChildren) units(child, options.maxChars, collected);

  // Tile the ranges. Anonymous tokens between two named siblings — a comma, `||`, `!` — are content
  // too: the first draft left them in the gaps and silently dropped 587 non-whitespace characters
  // across the corpus (0.014%, but a cut that loses text is not a cut, it is a loss). Each range now
  // ends exactly where the next begins, and the first starts at 0 so nothing before it is orphaned.
  if (collected.length > 0) {
    const first = collected[0];
    if (first !== undefined) first.start = 0;
    for (let index = 0; index < collected.length - 1; index += 1) {
      const current = collected[index];
      const next = collected[index + 1];
      if (current !== undefined && next !== undefined) current.end = next.start;
    }
    const last = collected.at(-1);
    if (last !== undefined) last.end = content.length;
  }

  return pack(collected, options.maxChars).map((span) => ({
    path,
    start: span.start,
    end: span.end,
    text: content.slice(span.start, span.end),
  }));
}

/**
 * The paths an answer must not compete with: the golden set, the baseline, and **both** instruments'
 * source. The bench excludes its own file because it names every query in code; a second instrument
 * has to do the same, or it silently indexes the first one. Measured: without this, the pi-rag corpus
 * gained `scripts/bench-retrieval.mts` and compared 56 files against 55.
 */
function excludedPaths(): (path: string) => boolean {
  const extra: string[] = [];
  const self = fileURLToPath(import.meta.url);
  const sibling = fileURLToPath(new URL("../scripts/bench-retrieval.mts", import.meta.url));
  for (const path of [goldenPath, baselinePath, self, sibling]) {
    if (!path.startsWith(corpusRoot + sep)) continue;
    extra.push(relative(corpusRoot, path));
  }
  return (path) => isCorpusExcluded(path, extra);
}

interface CorpusBuild {
  pieces: Piece[];
  files: { path: string; hash: string }[];
  skipped: string[];
  byGrammar: Map<string, number>;
  windowOnly: number;
  /** Non-whitespace characters left outside every chunk in the boundary-cut files. Must be 0. */
  uncoveredNonWhitespace: number;
  uncoveredByFile: Map<string, number>;
  /** Time spent parsing, so the cost side of the decision has a number too. */
  parseMs: number;
}

/** Count what the cut left behind. A gap that holds a comment or an attribute is lost content. */
function uncovered(content: string, spans: readonly Span[]): number {
  let cursor = 0;
  let count = 0;
  for (const span of spans) {
    if (span.start > cursor) count += (content.slice(cursor, span.start).match(/\S/g)?.length ?? 0);
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < content.length) count += (content.slice(cursor).match(/\S/g)?.length ?? 0);
  return count;
}

async function buildCorpus(inputs: { chunking: ChunkOptions; corpus: CorpusOptions }): Promise<CorpusBuild> {
  const excluded = excludedPaths();
  const listed = execFileSync("git", ["-C", corpusRoot, "ls-files"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const included: { path: string; content: string; grammar: string | undefined }[] = [];
  const skipped: string[] = [];
  for (const path of listed.split("\n").filter((entry) => entry !== "" && !excluded(entry))) {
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
    included.push({ path, content, grammar: GRAMMAR_BY_EXTENSION[extname(path).toLowerCase()] });
  }

  // Grammars first, in parallel; a load inside the file loop would be a serial await per file.
  const needed = new Set(included.flatMap((entry) => (entry.grammar === undefined ? [] : [entry.grammar])));
  await loadLanguages(needed);

  const pieces: Piece[] = [];
  const files: { path: string; hash: string }[] = [];
  const byGrammar = new Map<string, number>();
  let windowOnly = 0;
  let uncoveredNonWhitespace = 0;
  let parseMs = 0;
  const uncoveredByFile = new Map<string, number>();
  for (const entry of included) {
    files.push({
      path: entry.path,
      hash: createHash("sha256").update(entry.content).digest("hex").slice(0, 12),
    });
    if (entry.grammar === undefined) {
      windowOnly += 1;
      for (const piece of chunk(entry.path, entry.content, inputs.chunking)) pieces.push(piece);
      continue;
    }
    applyLanguage(entry.grammar);
    byGrammar.set(entry.grammar, (byGrammar.get(entry.grammar) ?? 0) + 1);
    const parseStarted = performance.now();
    const cut = boundaryChunks(entry.path, entry.content, inputs.chunking);
    parseMs += performance.now() - parseStarted;
    const lost = uncovered(entry.content, cut);
    uncoveredNonWhitespace += lost;
    if (lost > 0) uncoveredByFile.set(entry.path, lost);
    for (const piece of cut) pieces.push(piece);
  }
  return {
    pieces,
    files,
    skipped,
    byGrammar,
    windowOnly,
    uncoveredNonWhitespace,
    uncoveredByFile,
    parseMs,
  };
}

function report(build: CorpusBuild, chunking: ChunkOptions): void {
  const grammarFiles = [...build.byGrammar.entries()]
    .toSorted((left, right) => right[1] - left[1])
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
  const sizes = build.pieces.map((piece) => piece.end - piece.start).toSorted((a, b) => a - b);
  const percentile = (p: number): number => sizes[Math.min(sizes.length - 1, Math.floor(p * sizes.length))] ?? 0;
  process.stderr.write(
    `cut: node boundaries, window ${chunking.maxChars}, overlap ${chunking.overlapChars}\n` +
      `  ${build.byGrammar.size} grammars (${grammarFiles}), ${grammarLoads} loaded\n` +
      `  ${build.windowOnly} file(s) with no grammar keep the character window\n` +
      `  chunk chars p50 ${percentile(0.5)}, p95 ${percentile(0.95)}, max ${sizes.at(-1) ?? 0}\n` +
      `  ${build.uncoveredNonWhitespace} non-whitespace char(s) outside every boundary chunk\n` +
      `  parse ${(build.parseMs / 1000).toFixed(1)}s for ${[...build.byGrammar.values()].reduce((sum, n) => sum + n, 0)} files\n`,
  );
  if (build.uncoveredNonWhitespace > 0) {
    const worst = [...build.uncoveredByFile.entries()]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, 8)
      .map(([path, count]) => `${path} ${count}`)
      .join(", ");
    process.stderr.write(`  left outside: ${worst}\n`);
  }
  const skippedClasses = new Map<string, number>();
  for (const notice of build.skipped) {
    const kind = notice
      .slice(notice.indexOf("skipped") + "skipped".length)
      .replace(/^\s*—\s*/u, "")
      .trim();
    skippedClasses.set(kind, (skippedClasses.get(kind) ?? 0) + 1);
  }
  for (const [kind, count] of skippedClasses) process.stderr.write(`  ${count} x ${kind}\n`);
}

async function main(): Promise<number> {
  await loadTooling();
  if (wasm === undefined) throw new Error("tooling not loaded");
  await wasm.Parser.init();
  parser = new wasm.Parser();
  const golden = readGolden(goldenPath);
  const config = resolveConfig({ env: environment() });
  const client = embeddingsClientFrom(config);
  const chunking: ChunkOptions = { ...chunkOptionsFrom(config), overlapChars: 0 };
  const corpusOptions = corpusOptionsFrom(config);
  const searchOptions = searchOptionsFrom(config);

  const sampler = startGpuSampler();
  const started = Date.now();
  const identity = await serverIdentity();
  const build = await buildCorpus({ chunking, corpus: corpusOptions });
  report(build, chunking);

  if (explainPath !== undefined) {
    // Evidence that the cut is where the claim says it is, not an aggregate that could be anything.
    const content = readFileSync(join(corpusRoot, explainPath), "utf8");
    const pieces = build.pieces.filter((piece) => piece.path === explainPath);
    const covered = pieces.reduce((sum, piece) => sum + (piece.end - piece.start), 0);
    process.stdout.write(`${explainPath}: ${pieces.length} chunks, ${covered} of ${content.length} chars covered\n`);
    for (const piece of pieces.slice(0, 8)) {
      const firstLine = (piece.text.split("\n")[0] ?? "").trim();
      process.stdout.write(
        `  [${piece.start},${piece.end}) ${String(piece.text.length).padStart(4)} | ${firstLine.slice(0, 72)}\n`,
      );
    }
    sampler.stop();
    return 0;
  }

  if (dryRun) {
    process.stdout.write(
      `dry run: ${build.files.length} files, ${build.pieces.length} chunks; nothing embedded\n`,
    );
    sampler.stop();
    return 0;
  }

  const corpus = build.pieces;
  let corpusVectors: readonly (readonly number[])[];
  let queryVectors: readonly (readonly number[])[];
  try {
    corpusVectors = (await client.embed(corpus.map((entry) => entry.text), "document")).vectors;
    queryVectors = (await client.embed(golden.queries.map((entry) => entry.query), "query")).vectors;
  } catch (error) {
    sampler.stop();
    if (error instanceof EmbeddingsError) {
      process.stderr.write(`boundaries: ${error.message}\n  ${error.hint}\n`);
      return 2;
    }
    throw error;
  }
  const gpu = sampler.stop();
  const elapsed = Number(((Date.now() - started) / 1000).toFixed(1));

  const indexed = corpus.map((entry, index) => ({ path: entry.path, vector: corpusVectors[index] ?? [] }));
  const rows = golden.queries.map((entry, index) => {
    const ranked = rankFor(queryVectors[index] ?? [], indexed, (path) => rankable(path, searchOptions));
    return {
      id: entry.id,
      query: entry.query,
      expect: entry.expect,
      ranked,
      recall3: recalled(ranked, entry.expect, 3),
      recall5: recalled(ranked, entry.expect, K_MAX),
      rr: reciprocalRank(ranked, entry.expect),
    };
  });
  const metrics = metricsFor(rows);
  const corpusNow = corpusIdentity(build, golden);
  process.stdout.write(
    `\n${identity.line}\n${gpu}\n` +
      `corpus ${corpusNow.files} files, ${corpusNow.chunks} chunks, digest ${corpusNow.digest}\n` +
      `os ${osRelease()}\n` +
      `cut: node boundaries (window ${chunking.maxChars}, overlap 0)\n` +
      `queries ${golden.queries.length}, ${elapsed}s\n\n`,
  );

  const baseline = readBaseline(baselinePath);
  if (baseline === undefined) {
    process.stdout.write("baseline: none — nothing to compare against\n\n");
  } else {
    const comparable = baseline.corpus !== undefined && baseline.corpus.digest === corpusNow.digest;
    process.stdout.write(
      comparable
        ? `baseline: ${baseline.profile}, ${baseline.model}, ${baseline.corpus?.chunks} chunks at the character window\n`
        : `baseline: INPUTS CHANGED (${baseline.corpus?.digest} -> ${corpusNow.digest}) — not a comparison\n`,
    );
    for (const name of ["recall@3", "recall@5", "mrr"] as const) {
      const before = baseline.metrics[name];
      const after = metrics[name];
      const delta = after - before;
      process.stdout.write(
        `  ${name.padEnd(9)} ${before.toFixed(3)} -> ${after.toFixed(3)} (${delta > 0 ? "+" : ""}${delta.toFixed(3)})\n`,
      );
    }
    if (comparable && baseline.perQuery !== undefined) {
      const worse: string[] = [];
      const better: string[] = [];
      for (const entry of rows) {
        const before = baseline.perQuery[entry.id];
        if (before === undefined) continue;
        const now = Number(entry.rr.toFixed(4));
        if (now < before.rr) worse.push(`${entry.id} ${before.rr.toFixed(3)} -> ${now.toFixed(3)}`);
        if (now > before.rr) better.push(`${entry.id} ${before.rr.toFixed(3)} -> ${now.toFixed(3)}`);
      }
      if (worse.length > 0) process.stdout.write(`  ranked lower: ${worse.join("; ")}\n`);
      if (better.length > 0) process.stdout.write(`  ranked higher: ${better.join("; ")}\n`);
      if (worse.length === 0 && better.length === 0) process.stdout.write("  no query changed rank\n");
    }
  }

  process.stdout.write("\nper query:\n");
  for (const entry of rows) {
    const mark = entry.recall5 ? (entry.recall3 ? "ok  " : "r5  ") : "MISS";
    const top = entry.ranked[0];
    process.stdout.write(
      `  ${mark} ${entry.id.padEnd(24)} rr=${entry.rr.toFixed(2)}  top=${(top?.path ?? "-").padEnd(28)} "${entry.query}"\n`,
    );
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    process.stderr.write(`boundaries: could not complete: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
