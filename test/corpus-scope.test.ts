import { describe, expect, it } from "vitest";

import {
  corpusOptionsFrom,
  hasTextExtension,
  isCorpusExcluded,
  isIndexable,
  isLockfile,
  isTestFile,
  isTextFile,
  LANGUAGE_BY_EXTENSION,
  languageFromHint,
  languageOf,
  LANGUAGES,
  NEVER_CORPUS,
  NEVER_CORPUS_DIRS,
  scopeNotice,
  TEXT_FILE,
} from "../src/corpus/index.js";
import { resolveConfig } from "../src/config/index.js";

describe("the language a search may scope to", () => {
  it("names the language of every extension it indexes", () => {
    // One table, so a `.mts` file that is indexed cannot be invisible to a
    // `languageHints: ["typescript"]` search: two tables would let them disagree.
    expect(languageOf("src/a.ts")).toBe("typescript");
    expect(languageOf("src/a.tsx")).toBe("typescript");
    expect(languageOf("src/a.mts")).toBe("typescript");
    expect(languageOf("src/a.mjs")).toBe("javascript");
    expect(languageOf("crates/main.rs")).toBe("rust");
    expect(languageOf("AGENTS.md")).toBe("markdown");
    expect(languageOf("a.yml")).toBe("yaml");
    expect(languageOf("a.yaml")).toBe("yaml");
    expect(languageOf("include/parser.h")).toBe("c");
  });

  it("says nothing for a file it does not read, rather than guessing", () => {
    expect(languageOf("main.go")).toBeUndefined();
    expect(languageOf("Makefile")).toBeUndefined();
    expect(languageOf("dir.ts/name")).toBeUndefined();
  });

  it("accepts a language name or any extension that owns it", () => {
    expect(languageFromHint("typescript")).toBe("typescript");
    expect(languageFromHint("TS")).toBe("typescript");
    expect(languageFromHint(".tsx")).toBe("typescript");
    expect(languageFromHint(" markdown ")).toBe("markdown");
    expect(languageFromHint("cobol")).toBeUndefined();
    // Every language has at least one extension, or the hint could never match.
    for (const language of LANGUAGES) {
      expect(Object.values(LANGUAGE_BY_EXTENSION)).toContain(language);
    }
  });
});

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

  it("accepts Rust, because tree-sitter's implementation is written in it", () => {
    // Flipped by #47: a syntax-variety corpus with its implementation out of
    // scope measures fixture grammars instead of the project (#68). Changing a
    // language in scope is still a decision, so this test still fails if one moves.
    expect(isTextFile("crates/cli/src/main.rs")).toBe(true);
  });

  it("classifies a test by its file name in linear time, not by a backtracking regex", () => {
    // The rule used to be one regex with two unbounded groups, which CodeQL flags as a polynomial ReDoS:
    // `[^/]+\.(?:test|spec)\.[^/]+$` backtracks quadratically on a name built from repeated `.test.`.
    // Splitting the name says the same thing and cannot backtrack.
    expect(isTestFile("chunk.test.ts")).toBe(true);
    expect(isTestFile("embed.spec.js")).toBe(true);
    expect(isTestFile("src/deep/path/parser.test.mts")).toBe(true);
    expect(isTestFile("test_foo.py")).toBe(true);
    expect(isTestFile("tests/helper.ts")).toBe(true);
    expect(isTestFile("__tests__/unit.ts")).toBe(true);
    // A marker with nothing after it is a name, not a test: the extension rule needs a suffix.
    expect(isTestFile("src/chunk.test")).toBe(false);
    expect(isTestFile("src/contest.ts")).toBe(false);
    expect(isTestFile("src/latest.spec")).toBe(false);
    // The pathological shape that made the regex quadratic: 5,000 repetitions of `.test`. It is a
    // `.test.` name, so `true` is the correct answer — and the assertion is that it *answers*, since the
    // split has no quantifier to backtrack. A timer here would be a flaky way to say the same thing.
    expect(isTestFile(`src/a${".test".repeat(5000)}x`)).toBe(true);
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
    // Generated, 109 of 291 chunks (37%) of this corpus for no metric and no rank.
    expect(isTextFile("package-lock.json")).toBe(false);
    expect(isTextFile("pnpm-lock.yaml")).toBe(false);
    expect(isLockfile("yarn.lock")).toBe(true);
    expect(isLockfile("src/index.ts")).toBe(false);
  });

  it("keeps the extension test separate from the scope test", () => {
    // A lockfile does have a text extension; it is out of scope for a different
    // reason, and the skip notice says which.
    expect(hasTextExtension("package-lock.json")).toBe(true);
    expect(hasTextExtension("logo.png")).toBe(false);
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

  it("excludes the tool's own state directory", () => {
    // The store and its manifest live in `.pi/pi-rag/`: indexing them is circular, and one checkout
    // an earlier build indexed carried `.pi/pi-rag/manifest.json` as a corpus file.
    for (const path of [
      ".pi/pi-rag/store.db",
      ".pi/pi-rag/manifest.json",
      ".pi/quirks",
    ]) {
      expect(isCorpusExcluded(path), path).toBe(true);
    }
  });

  it("names the golden directory as a prefix rather than a list of files", () => {
    expect(NEVER_CORPUS_DIRS).toContain("bench/golden/");
    expect(NEVER_CORPUS_DIRS).toContain("bench/");
  });
});

describe("what counts as a test file", () => {
  it("finds the directories each ecosystem uses", () => {
    for (const path of [
      "test/chunk.test.ts",
      "tests/test_parser.py",
      "src/__tests__/App.tsx",
      "test/e2e/README.md",
    ]) {
      expect(isTestFile(path), path).toBe(true);
    }
  });

  it("finds a test by its file name, wherever it lives", () => {
    expect(isTestFile("src/config.test.ts")).toBe(true);
    expect(isTestFile("web/button.spec.js")).toBe(true);
    expect(isTestFile("pkg/test_client.py")).toBe(true);
  });

  it("does not treat a longer name as a test directory", () => {
    // `testing/` is not `test/`, and `latest.ts` is not a test file.
    expect(isTestFile("testing/example.ts")).toBe(false);
    expect(isTestFile("src/latest.ts")).toBe(false);
    expect(isTestFile("docs/SPEC.md")).toBe(false);
    expect(isTestFile("src/testing.ts")).toBe(false);
  });
});

describe("the scope settings and the skip they must report", () => {
  const defaults = corpusOptionsFrom(resolveConfig());

  it("reads both indexing settings from configuration", () => {
    expect(defaults.scope).toBe("text");
    expect(defaults.includeTests).toBe(true);
  });

  it("indexes tests by default, and can stop doing it", () => {
    expect(isIndexable("test/chunk.test.ts", defaults)).toBe(true);
    expect(
      isIndexable("test/chunk.test.ts", { ...defaults, includeTests: false }),
    ).toBe(false);
    // A source file is unaffected by the indexing setting.
    expect(
      isIndexable("src/chunk/index.ts", { ...defaults, includeTests: false }),
    ).toBe(true);
  });

  it("says nothing about a file it indexes", () => {
    expect(scopeNotice("src/chunk/index.ts", defaults)).toBeUndefined();
    expect(scopeNotice("test/chunk.test.ts", defaults)).toBeUndefined();
  });

  it("names the file and the decision when a pdf is skipped", () => {
    // "Indexed nothing and said nothing" is the silent fallback §4 forbids.
    const notice = scopeNotice("docs/paper.pdf", defaults);
    expect(notice).toContain("docs/paper.pdf");
    expect(notice).toContain("skipped");
    expect(notice).toContain("index.scope is text");
    expect(notice).toContain("pdf");
  });

  it("gives a lockfile its own reason, because it has a text extension", () => {
    const notice = scopeNotice("package-lock.json", defaults);
    expect(notice).toContain("lockfile");
    expect(isIndexable("package-lock.json", defaults)).toBe(false);
  });

  it("explains a dropped test only when the setting dropped it", () => {
    expect(defaults.includeTests).toBe(true);
    const notice = scopeNotice("test/chunk.test.ts", {
      ...defaults,
      includeTests: false,
    });
    expect(notice).toContain("index.includeTests is false");
  });

  it("leaves the instrument out of the skip report", () => {
    // bench/ is not a file the tool declined to read; it is not corpus at all.
    // A text file there is indexed by type, so the rule only shows on one that is
    // out of scope for its own reason.
    expect(scopeNotice("bench/README.md", defaults)).toBeUndefined();
    expect(scopeNotice("bench/diagram.png", defaults)).toBeUndefined();
    expect(isCorpusExcluded("bench/diagram.png")).toBe(true);
  });
});
