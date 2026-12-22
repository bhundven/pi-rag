import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { resolveConfig } from "../src/config/index.js";
import {
  findGrammarsByWalk,
  GRAMMAR_FILE,
  grammarDirectory,
  grammarFor,
  hasGrammars,
  wasmDirectoryNextTo,
  loadedGrammars,
  resetGrammars,
} from "../src/skeleton/grammars.js";
import { RULE_GRAMMARS } from "../src/skeleton/outline.js";
import { fileSkeleton } from "../src/skeleton/index.js";

/**
 * The grammar directory is derived from the installed package, never configured (§4, #28).
 *
 * These tests are the ones that fail on a packaging change rather than in a user's outline: the
 * directory must exist, hold grammars, and hold one for every grammar this build claims rules for. The
 * previous iteration asked a user to paste an absolute path, and got it wrong silently — every outline
 * fell back to a regex and a file with declarations reported none.
 */
const resolved = grammarDirectory();

describe("the grammar directory", () => {
  it("resolves from the installed package, with nothing configured", () => {
    expect(resolved.dir).toBeDefined();
    expect(resolved.source).not.toBe("none");
    expect(resolved.notice).toBeUndefined();
    expect(hasGrammars(resolved.dir ?? "")).toBe(true);
  });

  it("is absolute, and does not depend on the working directory", () => {
    // pi may run the extension from any workspace, so a relative lookup would resolve against the
    // user's project instead of this package. `import.meta.resolve` is resolved from the module, so
    // changing directory must not change the answer.
    const before = grammarDirectory();
    const cwd = process.cwd();
    try {
      process.chdir(tmpdir());
      expect(grammarDirectory().dir).toBe(before.dir);
    } finally {
      process.chdir(cwd);
    }
  });

  it("holds a grammar for every language this build has rules for", () => {
    // The packaging assertion: a rules table with no grammar behind it would turn a language into a
    // silent regex fallback, and a grammar dropped from the package would fail here first.
    const dir = resolved.dir ?? "";
    for (const grammar of RULE_GRAMMARS) {
      const file = join(dir, `tree-sitter-${grammar}.wasm`);
      expect(hasGrammars(dir), dir).toBe(true);
      expect(
        existsSync(file),
        `${file} is missing, so ${grammar} would fall back to a regex`,
      ).toBe(true);
    }
  });

  it("says which strategy found it, so a surprising answer is traceable", () => {
    expect(["import.meta.resolve", "createRequire", "node_modules"]).toContain(
      resolved.source,
    );
  });

  it("prefers import.meta.resolve, whose answer is a URL string and not a path", () => {
    // The two strategies hand back different forms, and `dirname` on a `file:` URL quietly produces a
    // path that does not exist. That made the first strategy dead on the first attempt: strategy 2
    // answered and the documented order was decoration.
    expect(
      wasmDirectoryNextTo(
        "file:///site/node_modules/@vscode/tree-sitter-wasm/package.json",
      ),
    ).toBe("/site/node_modules/@vscode/tree-sitter-wasm/wasm");
    expect(
      wasmDirectoryNextTo(
        "/site/node_modules/@vscode/tree-sitter-wasm/package.json",
      ),
    ).toBe("/site/node_modules/@vscode/tree-sitter-wasm/wasm");
    // Not a `file:` URL and not a path either: refused rather than turned into a plausible directory.
    expect(
      wasmDirectoryNextTo("https://example.com/package.json"),
    ).toBeUndefined();
  });

  it("reports an override that holds no grammars, and still works", () => {
    // A typo in `skeleton.grammarDir` must not turn every outline into a silent regex, and it must not
    // break an install that did not need the setting at all.
    const empty = mkdtempSync(join(tmpdir(), "pi-rag-grammars-"));
    const found = grammarDirectory(empty);
    expect(found.source).not.toBe("config");
    expect(found.dir).toBe(resolved.dir);
    expect(found.notice).toContain(empty);
    expect(found.notice).toContain("not a directory of tree-sitter grammars");
  });

  it("uses a usable override, because an unusual layout is what it is for", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-rag-grammars-"));
    writeFileSync(join(dir, "tree-sitter-fake.wasm"), "");
    expect(grammarDirectory(dir)).toEqual({
      dir,
      source: "config",
      notice: undefined,
    });
  });

  it("finds grammars by walking node_modules, the last resort", () => {
    // The first two strategies win on any normal install, so this branch would otherwise never run
    // until it was the only one left — which is exactly when it must work.
    const root = mkdtempSync(join(tmpdir(), "pi-rag-walk-"));
    const wasm = join(
      root,
      "node_modules",
      "@vscode",
      "tree-sitter-wasm",
      "wasm",
    );
    mkdirSync(wasm, { recursive: true });
    writeFileSync(join(wasm, "tree-sitter-rust.wasm"), "");
    expect(findGrammarsByWalk(join(root, "deep", "inside"))).toBe(wasm);
    expect(findGrammarsByWalk(tmpdir())).not.toBe(wasm);
  });
});

describe("GRAMMAR_FILE", () => {
  it("matches the grammar files the package ships and nothing else", () => {
    expect(GRAMMAR_FILE.test("tree-sitter-typescript.wasm")).toBe(true);
    expect(GRAMMAR_FILE.test("tree-sitter-c-sharp.wasm")).toBe(true);
    // The wasm runtime lives beside the grammars and is not one.
    expect(GRAMMAR_FILE.test("tree-sitter.wasm")).toBe(false);
    expect(GRAMMAR_FILE.test("tree-sitter.d.ts")).toBe(false);
    expect(GRAMMAR_FILE.test("tree-sitter-bash.txt")).toBe(false);
  });
});

describe("grammarFor", () => {
  it("maps an extension to the grammar that parses it", () => {
    expect(grammarFor("src/chunk/index.ts")).toEqual({
      language: "TypeScript",
      grammar: "typescript",
    });
    expect(grammarFor("src/app.tsx").grammar).toBe("tsx");
    expect(grammarFor("src/store/sqlite-vec.mjs").grammar).toBe("javascript");
    expect(grammarFor("test/pi/main.py").grammar).toBe("python");
  });

  it("parses C with the C++ grammar, and says the language is C", () => {
    // This package has no plain C grammar. C++ is a superset for parsing: it reads C source without
    // errors, and naming the language `C/C++` is what a person who wrote C expects to read.
    expect(grammarFor("src/chunk/reader.c")).toEqual({
      language: "C/C++",
      grammar: "cpp",
    });
    expect(grammarFor("include/util.h").grammar).toBe("cpp");
  });

  it("has no grammar for the languages this package does not ship one for", () => {
    for (const path of [
      "docs/SPEC.md",
      "package.json",
      "config.yml",
      "LICENSE",
    ])
      expect(grammarFor(path).grammar, path).toBeUndefined();
  });
});

describe("grammar loading", () => {
  it("loads only the language it is asked to outline", async () => {
    // §4: do not preload every grammar. The 16 grammars are 20.7 MB, and a session that outlines one
    // Rust file should not pay for TypeScript.
    resetGrammars();
    expect(loadedGrammars()).toEqual([]);
    const root = mkdtempSync(join(tmpdir(), "pi-rag-lazy-"));
    writeFileSync(join(root, "lib.rs"), "pub fn main() {}\n");
    writeFileSync(join(root, "lib.ts"), "export function main(): void {}\n");
    expect((await fileSkeleton({ root, path: "lib.rs" })).details.parser).toBe(
      "tree-sitter",
    );
    expect(loadedGrammars()).toEqual(["rust"]);
    await fileSkeleton({ root, path: "lib.ts" });
    expect(loadedGrammars()).toEqual(["rust", "typescript"]);
  });

  it("names a language with no grammar instead of returning nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rag-nogrammar-"));
    writeFileSync(join(root, "notes.md"), "# Title\n\ntext\n");
    const answer = await fileSkeleton({ root, path: "notes.md" });
    expect(answer.details.parser).toBe("regex");
    expect(answer.details.notice).toContain("Markdown");
    expect(answer.isError).toBe(false);
  });
});

describe("the configuration key", () => {
  it("defaults to empty, which resolves rather than disables", () => {
    const { values, sources } = resolveConfig();
    expect(values["skeleton.grammarDir"]).toBe("");
    expect(sources["skeleton.grammarDir"]).toBe("default");
  });
});
