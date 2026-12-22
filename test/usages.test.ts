import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  findUsages,
  MENTION_GRAMMARS,
  MAX_HITS_PER_FILE,
} from "../src/usages/index.js";
import { RULE_GRAMMARS } from "../src/skeleton/outline.js";

/**
 * `find_usages` (#27), tested through its own entry point against a real git workspace, because the
 * file list is `git ls-files` and a fake one would prove the fake.
 *
 * The four cases below are the ones spike #46 measured a lexical scan getting wrong or right. They are
 * here rather than in the spike so the first cut cannot silently become a claim it never met: two of
 * them are the scan *working* (a comment is a mention, a string is a mention) and two are the scan
 * being **named** as limited (a shadowed local and an import binding are reported alike).
 */
function workspace(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-rag-usages-"));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  };
  git("init");
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

/** `path:line kind` for each hit, which is what a reader sees without the line text. */
function shape(result: Awaited<ReturnType<typeof findUsages>>): string[] {
  return result.details.hits.map(
    (hit) => `${hit.path}:${String(hit.line)} ${hit.kind}`,
  );
}

describe("find_usages", () => {
  it("finds the same name in two files", async () => {
    const root = workspace({
      "src/a.ts":
        "export function encode(value: string): string {\n  return value;\n}\n",
      "src/b.ts":
        'import { encode } from "./a.js";\n\nexport const out = encode("x");\n',
    });

    const result = await findUsages({ root, symbol: "encode" });

    expect(result.isError).toBe(false);
    // a.ts:1 is the declaration and is skipped; b.ts:1 is the import binding, b.ts:3 the call.
    expect(shape(result)).toEqual(["src/b.ts:1 usage", "src/b.ts:3 usage"]);
  });

  it("reports a comment and a string as mentions, not usages", async () => {
    const root = workspace({
      "src/a.ts": [
        "/** encode is the name this test mentions. */",
        'const label = "encode";',
        "export function encode(value: string): string {",
        "  return value;",
        "}",
        "",
      ].join("\n"),
    });

    const result = await findUsages({ root, symbol: "encode" });

    // The declaration is skipped by default; the doc comment and the string are mentions.
    expect(shape(result)).toEqual(["src/a.ts:1 mention", "src/a.ts:2 mention"]);
  });

  it("shows the declaration when asked, and marks the symbol on the line", async () => {
    const root = workspace({
      "src/a.ts":
        "export function encode(value: string): string {\n  return encode(value);\n}\n",
    });

    const result = await findUsages({
      root,
      symbol: "encode",
      includeDeclaration: true,
    });

    expect(shape(result)).toEqual([
      "src/a.ts:1 declaration",
      "src/a.ts:2 usage",
    ]);
    expect(result.details.hits[0]?.text).toContain("«encode»");
  });

  it("reports a shadowed local as a usage of the name, which is the named limitation", async () => {
    const root = workspace({
      "src/a.ts": [
        "export function encode(value: string): string {",
        "  return value;",
        "}",
        "",
        "export function run(encode: string): string {",
        "  return encode;",
        "}",
        "",
      ].join("\n"),
    });

    const result = await findUsages({
      root,
      symbol: "encode",
      includeDeclaration: true,
    });

    // The parameter is not a declaration to the outline rules either — parameters are not listed — so
    // it comes back as a usage of the same name as the export. The answer says so; the edges are what
    // tell the parameter from the export, and they are #27's follow-up.
    expect(shape(result)).toEqual([
      "src/a.ts:1 declaration",
      "src/a.ts:5 usage",
      "src/a.ts:6 usage",
    ]);
    expect(result.details.limitation).toContain("not the binding");
  });

  it("scans test files whatever the configuration says, and needs no index", async () => {
    const root = workspace({
      "src/a.ts": "export const marker = 1;\n",
      "test/a.test.ts":
        'import { marker } from "../src/a.js";\n\nvoid marker;\n',
    });

    const result = await findUsages({ root, symbol: "marker" });

    expect(shape(result)).toEqual([
      "test/a.test.ts:1 usage",
      "test/a.test.ts:3 usage",
    ]);
  });

  it("does not match a longer identifier that contains the symbol", async () => {
    const root = workspace({
      "src/a.ts": "const foo = 1;\nconst foobar = 2;\nconst my_foo = 3;\n",
    });

    const result = await findUsages({
      root,
      symbol: "foo",
      includeDeclaration: true,
    });

    expect(shape(result)).toEqual(["src/a.ts:1 declaration"]);
  });

  it("names the files it could not mask instead of reporting a mention as a usage", async () => {
    const root = workspace({
      // Markdown has no grammar and is prose: every hit there is a mention, and the notice says the
      // masking came from that decision rather than from a parse.
      "docs/guide.md": "The encode function is described here.\n",
      "src/a.ts": "export function encode(): void {}\n",
    });

    const result = await findUsages({ root, symbol: "encode" });

    expect(shape(result)).toEqual(["docs/guide.md:1 mention"]);
    expect(result.details.unmasked).toEqual([]);
  });

  it("refuses an argument that is not an identifier", async () => {
    const root = workspace({ "src/a.ts": "const a = 1;\n" });

    const result = await findUsages({ root, symbol: "a.b()" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("one identifier");
  });

  it("says so when a workspace is not a git repository", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rag-usages-nogit-"));
    writeFileSync(join(root, "a.ts"), "const a = 1;\n");

    const result = await findUsages({ root, symbol: "a" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("could not list");
  });

  it("caps one file so a crowded path cannot fill the answer", async () => {
    const line = "void marker;\n";
    const root = workspace({
      "src/a.ts": line.repeat(MAX_HITS_PER_FILE + 5),
    });

    const result = await findUsages({ root, symbol: "marker" });

    expect(result.details.hits.length).toBe(MAX_HITS_PER_FILE);
  });
});

describe("the mention table", () => {
  it("has comment and string nodes for every grammar this build can parse", () => {
    // A grammar with no entry is not masked, so a comment there would be reported as a usage — the
    // plausible, wrong answer. Requiring the set keeps a new grammar from arriving unmasked.
    for (const grammar of RULE_GRAMMARS) {
      expect(MENTION_GRAMMARS, grammar).toContain(grammar);
    }
  });
});
