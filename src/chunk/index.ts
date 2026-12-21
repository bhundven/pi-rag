/**
 * Chunking: a pure function from a file to its chunks (`docs/SPEC.md` §12, step 2).
 *
 * Deterministic and free of I/O — no clock, no filesystem, no configuration
 * lookup — so it can be tested before anything else exists and a bisect can
 * trust it.
 *
 * **The boundary rule is the simple character window.** `docs/SPEC.md` §5 says
 * language-aware chunking is adopted only if it moves recall@3/MRR on the golden
 * set, and that comparison is spike #43 against `bench:retrieval` (#35), which
 * does not exist yet. Until it produces a number, this module is the simple
 * window and says so, rather than shipping tree-sitter boundaries on intuition.
 *
 * **The size is measured.** §4 records 6,442 real chunks tokenized with the
 * embedding model's own tokenizer: at 2,000 characters p50 is 500–622 tokens and
 * p95 546–850, under 10% of an 8,192-token context — and 2,000 is the largest
 * window tested that keeps every chunk inside a 2,048-token one. The window is an
 * option, not a constant here; `chunkOptionsFrom` reads it from configuration.
 */
import type { ResolvedConfig } from "../config/index.js";

export interface ChunkOptions {
  /** Window size in characters, or more precisely in UTF-16 code units. */
  readonly maxChars: number;
  /** How much adjacent chunks share, so a boundary cannot split a idea in half. */
  readonly overlapChars: number;
}

export interface Chunk {
  /** Source file this chunk came from, unchanged from the input. */
  readonly path: string;
  /** Offset of the first code unit, as an index into the original content. */
  readonly start: number;
  /** Offset one past the last code unit; `content.slice(start, end)` is `text`. */
  readonly end: number;
  /** 1-based line of the first character. */
  readonly startLine: number;
  /** 1-based line of the last character. */
  readonly endLine: number;
  readonly text: string;
}

/** What a file's content is, before any chunking decision is made. */
export type ContentKind = "empty" | "binary" | "text";

/**
 * Split `content` into overlapping windows.
 *
 * Returns no chunks for empty or binary content: a binary file has no text to
 * embed, and the caller reports that skip rather than this function inventing a
 * warning it cannot deliver. `contentKind` is how a caller tells the two apart.
 */
export function chunk(
  path: string,
  content: string,
  options: ChunkOptions,
): Chunk[] {
  assertOptions(options);
  const kind = contentKind(content);
  if (kind !== "text") return [];

  const length = content.length;
  const step = options.maxChars - options.overlapChars;
  const lineStarts = lineStartOffsets(content);
  const chunks: Chunk[] = [];
  let start = 0;

  while (start < length) {
    start = adjustStart(content, start);
    if (start >= length) break;

    let end = Math.min(start + options.maxChars, length);
    end = adjustEnd(content, end, length);

    chunks.push({
      path,
      start,
      end,
      startLine: lineOf(lineStarts, start),
      endLine: lineOf(lineStarts, end - 1),
      text: content.slice(start, end),
    });

    if (end >= length) break;
    start += step;
  }

  return chunks;
}

/**
 * What kind of content this is.
 *
 * A NUL byte is the one binary signal that is cheap, deterministic and agreed on
 * by other tools; guessing from a byte histogram would make the answer depend on
 * the corpus. Empty is separate from binary so a caller can report "empty file"
 * rather than "skipped".
 */
export function contentKind(content: string): ContentKind {
  if (content.length === 0) return "empty";
  if (content.includes("\u0000")) return "binary";
  return "text";
}

/**
 * Read chunk options from a resolved configuration.
 *
 * This exists so the settings are *applied*: `docs/SPEC.md` §5 records a build
 * where `rerank.*` was validated and reported but never read, and a config that
 * nothing consumes is indistinguishable from one that works. A test asserts the
 * values travel from `PI_RAG_CHUNK_MAX_CHARS` through to the chunks produced.
 */
export function chunkOptionsFrom(config: ResolvedConfig): ChunkOptions {
  return {
    maxChars: numberValue(config, "chunk.maxChars"),
    overlapChars: numberValue(config, "chunk.overlapChars"),
  };
}

function numberValue(config: ResolvedConfig, path: string): number {
  const value = config.values[path];
  if (typeof value !== "number") {
    throw new TypeError(
      `config value ${path} is not a number: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function assertOptions(options: ChunkOptions): void {
  const { maxChars, overlapChars } = options;
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError(
      `maxChars must be an integer >= 1, got ${String(maxChars)}`,
    );
  }
  if (!Number.isInteger(overlapChars) || overlapChars < 0) {
    throw new RangeError(
      `overlapChars must be an integer >= 0, got ${String(overlapChars)}`,
    );
  }
  if (overlapChars >= maxChars) {
    // Otherwise the step is zero or negative and the walk never terminates.
    throw new RangeError(
      `overlapChars (${overlapChars}) must be smaller than maxChars (${maxChars}), or the window cannot advance`,
    );
  }
}

/** Offsets of every line start, for turning a character offset into a line. */
function lineStartOffsets(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

/** 1-based line containing `offset`. */
function lineOf(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((lineStarts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Move a start offset off the middle of a surrogate pair, never backwards. */
function adjustStart(content: string, start: number): number {
  if (start === 0 || start >= content.length) return start;
  const previous = content.charCodeAt(start - 1);
  const current = content.charCodeAt(start);
  return isHighSurrogate(previous) && isLowSurrogate(current)
    ? start + 1
    : start;
}

/**
 * Move an end offset off the middle of a surrogate pair, never backwards.
 *
 * Forward, not back: a window ends *after* the pair, and the next window's start
 * is then pulled off the pair's middle by `adjustStart`. Moving the end backwards
 * would leave the pair in neither window when chunks do not overlap.
 */
function adjustEnd(content: string, end: number, length: number): number {
  if (end >= length || end === 0) return end;
  const previous = content.charCodeAt(end - 1);
  const current = content.charCodeAt(end);
  return isHighSurrogate(previous) && isLowSurrogate(current) ? end + 1 : end;
}
