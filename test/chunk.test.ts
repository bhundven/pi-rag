import { describe, expect, it } from "vitest";

import { resolveConfig } from "../src/config/index.js";
import {
  chunk,
  chunkOptionsFrom,
  contentKind,
  type Chunk,
  type ChunkOptions,
} from "../src/chunk/index.js";

const OPTIONS: ChunkOptions = { maxChars: 2000, overlapChars: 200 };

/** Every code unit of `content` covered by at least one chunk. */
function coversAll(content: string, chunks: readonly Chunk[]): boolean {
  const covered = Array.from<boolean>({ length: content.length }).fill(false);
  for (const piece of chunks) {
    for (let index = piece.start; index < piece.end; index += 1)
      covered[index] = true;
  }
  return covered.every(Boolean);
}

describe("the window", () => {
  it("applies the measured default to the whole file when it fits", () => {
    const content = "x".repeat(1500);
    const chunks = chunk("a.ts", content, OPTIONS);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe(content);
    expect(chunks[0]).toMatchObject({
      path: "a.ts",
      start: 0,
      end: 1500,
      startLine: 1,
      endLine: 1,
    });
  });

  it("overlaps adjacent chunks by exactly overlapChars", () => {
    const chunks = chunk("a.ts", "abcdefghij".repeat(100), {
      maxChars: 100,
      overlapChars: 20,
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (let index = 1; index < chunks.length; index += 1) {
      const previous = chunks[index - 1];
      const current = chunks[index];
      expect(previous).toBeDefined();
      expect(current).toBeDefined();
      expect(current!.start).toBe(previous!.start + 80);
      expect(previous!.text.slice(-20)).toBe(current!.text.slice(0, 20));
    }
  });

  it("does not emit a duplicate tail chunk when the file ends on a boundary", () => {
    // 2000 chars with a 1800-char step ends exactly on the second window.
    const chunks = chunk("a.ts", "x".repeat(2000), {
      maxChars: 2000,
      overlapChars: 200,
    });
    expect(chunks).toHaveLength(1);
  });

  it("covers the file with no gaps at every awkward size", () => {
    const content = "abc😀de\u{1f600}xyz";
    for (const maxChars of [1, 2, 3, 4, 5, 7, 11, 64]) {
      for (const overlapChars of [0, 1, Math.max(0, maxChars - 1)]) {
        if (overlapChars >= maxChars) continue;
        const chunks = chunk("emoji.ts", content, { maxChars, overlapChars });
        expect(
          coversAll(content, chunks),
          `maxChars=${maxChars} overlap=${overlapChars}`,
        ).toBe(true);
      }
    }
  });

  it("never splits a surrogate pair across two chunks", () => {
    const content = "abc😀def";
    for (const maxChars of [1, 2, 3, 4, 5, 6]) {
      const chunks = chunk("emoji.ts", content, { maxChars, overlapChars: 0 });
      for (const piece of chunks) {
        const first = piece.text.charCodeAt(0);
        const last = piece.text.charCodeAt(piece.text.length - 1);
        // A chunk must not begin with a trailing surrogate or end with a leading one.
        expect(
          first >= 0xdc00 && first <= 0xdfff,
          `chunk starts mid-pair: ${JSON.stringify(piece.text)}`,
        ).toBe(false);
        expect(
          last >= 0xd800 && last <= 0xdbff,
          `chunk ends mid-pair: ${JSON.stringify(piece.text)}`,
        ).toBe(false);
      }
    }
  });

  it("reports offsets that slice back to the chunk text", () => {
    const content = "one\ntwo\nthree\nfour\n".repeat(20);
    for (const piece of chunk("a.txt", content, {
      maxChars: 17,
      overlapChars: 3,
    })) {
      expect(content.slice(piece.start, piece.end)).toBe(piece.text);
    }
  });

  it("is deterministic", () => {
    const content = "line\n".repeat(500);
    expect(chunk("a.txt", content, OPTIONS)).toEqual(
      chunk("a.txt", content, OPTIONS),
    );
  });
});

describe("lines", () => {
  it("reports 1-based line ranges that match the text", () => {
    const content = ["alpha", "bravo", "charlie", "delta", "echo"].join("\n");
    for (const piece of chunk("a.txt", content, {
      maxChars: 12,
      overlapChars: 0,
    })) {
      const firstLine = content.slice(0, piece.start).split("\n").length;
      // A chunk ending on a newline belongs to the line the newline ends, so the
      // trailing empty split part is not a line of its own.
      const linesInChunk = piece.text.replace(/\n$/u, "").split("\n").length;
      expect(piece.startLine).toBe(firstLine);
      expect(piece.endLine).toBe(firstLine + linesInChunk - 1);
    }
  });

  it("does not claim the next line when a chunk ends on a newline", () => {
    const chunks = chunk("a.txt", "one\ntwo\nthree\n", {
      maxChars: 4,
      overlapChars: 0,
    });
    expect(
      chunks.map((piece) => [piece.text, piece.startLine, piece.endLine]),
    ).toEqual([
      ["one\n", 1, 1],
      ["two\n", 2, 2],
      ["thre", 3, 3],
      ["e\n", 3, 3],
    ]);
  });
});

describe("content that is not text", () => {
  it("classifies empty, binary and text", () => {
    expect(contentKind("")).toBe("empty");
    expect(contentKind("ok\u0000binary")).toBe("binary");
    expect(contentKind("plain")).toBe("text");
  });

  it("returns no chunks for an empty file", () => {
    expect(chunk("empty.ts", "", OPTIONS)).toEqual([]);
  });

  it("returns no chunks for a binary file, so the caller reports the skip", () => {
    expect(chunk("image.png", "PNG\u0000\u0001\u0002", OPTIONS)).toEqual([]);
  });

  it("chunks a file of exactly one window", () => {
    const chunks = chunk("a.ts", "x".repeat(2000), OPTIONS);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.end).toBe(2000);
  });
});

describe("invalid options", () => {
  it("rejects an overlap as large as the window, which could never advance", () => {
    expect(() =>
      chunk("a.ts", "x", { maxChars: 10, overlapChars: 10 }),
    ).toThrow(/cannot advance/u);
  });

  it("rejects a window below one character", () => {
    expect(() => chunk("a.ts", "x", { maxChars: 0, overlapChars: 0 })).toThrow(
      /maxChars must be an integer/u,
    );
  });

  it("rejects a negative overlap", () => {
    expect(() =>
      chunk("a.ts", "x", { maxChars: 10, overlapChars: -1 }),
    ).toThrow(/overlapChars must be an integer/u);
  });
});

describe("configuration is applied, not only validated", () => {
  it("takes the window and overlap from the resolved config", () => {
    const config = resolveConfig({
      env: { PI_RAG_CHUNK_MAX_CHARS: "50", PI_RAG_CHUNK_OVERLAP_CHARS: "10" },
    });
    const options = chunkOptionsFrom(config);
    expect(options).toEqual({ maxChars: 50, overlapChars: 10 });

    const chunks = chunk("a.txt", "y".repeat(200), options);
    expect(chunks[0]?.end).toBe(50);
    expect(chunks[1]?.start).toBe(40);
  });

  it("uses the measured defaults when nothing is configured", () => {
    expect(chunkOptionsFrom(resolveConfig())).toEqual({
      maxChars: 2000,
      overlapChars: 200,
    });
  });
});
