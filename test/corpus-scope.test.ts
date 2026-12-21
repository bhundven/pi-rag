import { describe, expect, it } from "vitest";

import {
  isCorpusExcluded,
  isTextFile,
  NEVER_CORPUS,
  NEVER_CORPUS_DIRS,
  TEXT_FILE,
} from "../src/corpus/index.js";

describe("what counts as an indexed file type", () => {
  it("accepts the languages and documents the indexer reads", () => {
    for (const path of [
      "src/index.ts",
      "AGENTS.md",
      "lib/src/parser.c",
      "include/parser.h",
      "a.py",
      "b.json",
    ]) {
      expect(isTextFile(path), path).toBe(true);
    }
  });

  it("rejects Rust, which tree-sitter's own implementation is written in", () => {
    // Not an oversight: adding a language is a scope decision (#47). This fails
    // the day it changes, which is the point — the golden set must follow.
    expect(isTextFile("crates/cli/src/main.rs")).toBe(false);
  });

  it("rejects extensionless files, so no golden query may expect one", () => {
    // `.gitignore` was the answer to a query that could never pass, because the
    // file has no extension and the corpus is built from TEXT_FILE.
    expect(isTextFile(".gitignore")).toBe(false);
    expect(isTextFile("Makefile")).toBe(false);
  });

  it("rejects binaries and lockfiles", () => {
    expect(isTextFile("logo.png")).toBe(false);
    expect(isTextFile("Cargo.lock")).toBe(false);
  });

  it("is anchored at the end, so an extension in a directory name does not match", () => {
    expect(TEXT_FILE.test("docs.ts/notes")).toBe(false);
  });
});

describe("the answer key is excluded by rule", () => {
  it("excludes every file in bench/golden, whatever the environment named", () => {
    for (const path of [
      "bench/golden/pi-rag.json",
      "bench/golden/tree-sitter.json",
    ]) {
      expect(isCorpusExcluded(path), path).toBe(true);
    }
  });

  it("excludes the recorded baseline", () => {
    expect(isCorpusExcluded("bench/baseline.json")).toBe(true);
    expect(NEVER_CORPUS).toContain("bench/baseline.json");
  });

  it("still excludes them when BENCH_GOLDEN points outside the corpus", () => {
    // The regression this rule exists for: a variant golden set at /tmp used to
    // un-exclude the real one, which then entered the corpus as text.
    expect(
      isCorpusExcluded("bench/golden/pi-rag.json", ["src/config/resolve.ts"]),
    ).toBe(true);
    expect(isCorpusExcluded("bench/baseline.json", [])).toBe(true);
  });

  it("does not exclude the source it is asked about", () => {
    expect(isCorpusExcluded("src/config/resolve.ts")).toBe(false);
    expect(isCorpusExcluded("docs/SPEC.md")).toBe(false);
  });

  it("accepts per-run additions, because the script names every query in itself", () => {
    const extra = ["scripts/bench-retrieval.mts"];
    expect(isCorpusExcluded("scripts/bench-retrieval.mts", extra)).toBe(true);
    expect(isCorpusExcluded("scripts/bench-store.mts", extra)).toBe(false);
  });

  it("excludes the whole bench directory, because it is the instrument", () => {
    // Leaving it indexed made the benchmark circular: editing bench/README.md
    // changed the corpus and moved recall@5 by a query.
    for (const path of [
      "bench/README.md",
      "bench/golden/pi-rag.json",
      "bench/baseline.json",
    ]) {
      expect(isCorpusExcluded(path), path).toBe(true);
    }
  });

  it("names the golden directory as a prefix rather than a list of files", () => {
    expect(NEVER_CORPUS_DIRS).toContain("bench/golden/");
    expect(NEVER_CORPUS_DIRS).toContain("bench/");
  });
});
