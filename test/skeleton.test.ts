import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  fileSkeleton,
  formatDeclaration,
  MAX_BYTES,
  MAX_DECLARATIONS,
  MAX_DEPTH,
} from "../src/skeleton/index.js";
import { regexOutline } from "../src/skeleton/fallback.js";
import { resetGrammars } from "../src/skeleton/grammars.js";
import type { Declaration } from "../src/skeleton/outline.js";

/**
 * `get_file_skeleton` (#28), tested through its own entry point: a real file, a real grammar, a real
 * parse. The one thing this cannot prove is which grammar pi loaded when — that is
 * `test/skeleton-grammars.test.ts`'s question, beside the resolution it belongs to.
 *
 * Every expectation below is the **whole** outline for a small file, in `depth kind name` order. A
 * partial assertion would let a wrong table pass by listing the one entry a test happened to name, and
 * the failure mode this issue exists to prevent is exactly the plausible, incomplete answer.
 */

function workspace(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-rag-skeleton-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

/** `depth kind name` for each declaration, which is what a reader sees, without the line numbers. */
function shape(declarations: readonly Declaration[]): string[] {
  return declarations.map(
    (entry) => `${String(entry.depth)} ${entry.kind} ${entry.name}`,
  );
}

async function outlineOf(
  path: string,
  content: string,
): Promise<{ shape: string[]; text: string; notice: string | undefined }> {
  const root = workspace({ [path]: content });
  const answer = await fileSkeleton({ root, path });
  return {
    shape: shape(answer.details.declarations),
    text: answer.content[0]?.text ?? "",
    notice: answer.details.notice,
  };
}

describe("an outline per language", () => {
  it("lists TypeScript declarations and their members, and no locals", async () => {
    const { shape: found, notice } = await outlineOf(
      "sample.ts",
      `import { join } from "node:path";

export interface Options {
  readonly maxChars: number;
}

export type Leg = "vector";

export const DEFAULT_K = 10;

export abstract class Store {
  private count = 0;
  abstract close(): void;
  async open(path: string): Promise<void> {
    const local = 1;
  }
}

export function chunk(path: string): string[] {
  return [];
}
`,
    );
    expect(found).toEqual([
      "0 interface Options",
      "1 property maxChars",
      "0 type Leg",
      "0 variable DEFAULT_K",
      "0 class Store",
      "1 field count",
      "1 method close",
      "1 method open",
      "0 function chunk",
    ]);
    // `const local = 1;` is inside a method body and is not a declaration a reader navigates to. It is
    // absent because members are entered through a named field, not because the walk gave up.
    expect(found.join("\n")).not.toContain("local");
    expect(notice).toBeUndefined();
  });

  it("lists JavaScript classes, their methods, and top-level bindings", async () => {
    const { shape: found } = await outlineOf(
      "sample.js",
      `export const K = 10;

export class Store {
  constructor() {
    this.count = 0;
  }
  open(path) {
    return true;
  }
}

export function chunk(path) {
  const local = 1;
  return [];
}

const arrow = (a) => a;
`,
    );
    expect(found).toEqual([
      "0 variable K",
      "0 class Store",
      "1 method constructor",
      "1 method open",
      "0 function chunk",
      "0 variable arrow",
    ]);
  });

  it("lists Rust items, an impl's methods, and an enum's variants", async () => {
    const { shape: found } = await outlineOf(
      "sample.rs",
      `pub const MAX: usize = 10;

pub type Leg = String;

pub struct Chunk {
    pub path: String,
}

pub enum Kind {
    A,
    B(u32),
}

pub trait Store {
    fn open(&self, path: &str) -> bool;
}

impl Store for Chunk {
    fn open(&self, path: &str) -> bool {
        let local = 1;
        true
    }
}

pub fn chunk(path: &str) -> Vec<String> {
    vec![]
}

mod inner {
    pub fn helper() {}
}

macro_rules! my_macro {
    () => {};
}
`,
    );
    expect(found).toEqual([
      "0 constant MAX",
      "0 type Leg",
      "0 struct Chunk",
      "1 field path",
      "0 enum Kind",
      "1 variant A",
      "1 variant B",
      "0 trait Store",
      "1 function open",
      // The impl's own line, not "impl impl …": the kind is already the word.
      "0 impl Store for Chunk",
      "1 function open",
      "0 function chunk",
      "0 module inner",
      "1 function helper",
      "0 macro my_macro",
    ]);
  });

  it("lists Python classes and methods, and does not descend into a function body", async () => {
    const { shape: found } = await outlineOf(
      "sample.py",
      `import os

class Store:
    count = 0

    def open(self, path):
        def inner():
            pass
        return True

    @property
    def size(self):
        return self.count


def chunk(path):
    return []


@decorator
async def wrapped(a):
    pass
`,
    );
    expect(found).toEqual([
      "0 class Store",
      "1 function open",
      "1 function size",
      "0 function chunk",
      // A decorated function is the decorator's definition, not a declaration of its own.
      "0 function wrapped",
    ]);
  });

  it("lists C++ namespaces, classes, methods and free functions", async () => {
    const { shape: found } = await outlineOf(
      "sample.cpp",
      `#include <string>

namespace ns {

struct Point {
  int x;
  int y;
};

class Store {
 public:
  Store();
  void open(const std::string &path);
 private:
  int count_;
};

enum class Kind { A, B };

template <typename T>
T chunk(T value) {
  int local = 1;
  return value;
}

}
`,
    );
    expect(found).toEqual([
      "0 namespace ns",
      "1 struct Point",
      "2 field x",
      "2 field y",
      "1 class Store",
      // A constructor and a prototype are `declaration`/`field_declaration` in the grammar; the kind is
      // decided from the declarator, so a reader sees a method rather than a field.
      "2 function Store",
      "2 method open",
      "2 field count_",
      "1 enum Kind",
      "2 variant A",
      "2 variant B",
      // A template declaration wraps the function and adds no depth.
      "1 function chunk",
    ]);
  });

  it("parses C with the C++ grammar, names and all", async () => {
    const { shape: found } = await outlineOf(
      "sample.c",
      `#include <stdio.h>

#define MAX 10

struct point {
  int x;
  int y;
};

typedef struct point point_t;

enum kind { A, B };

static int helper(void);

int free_function(int a, char *b) {
  return a;
}
`,
    );
    expect(found).toEqual([
      "0 define MAX",
      "0 struct point",
      "1 field x",
      "1 field y",
      "0 typedef point_t",
      "0 enum kind",
      "1 variant A",
      "1 variant B",
      "0 function helper",
      "0 function free_function",
    ]);
  });

  it("lists shell functions", async () => {
    const { shape: found } = await outlineOf(
      "sample.sh",
      `#!/usr/bin/env bash
set -euo pipefail

MAX=10

function first() {
  local x=1
}

second() {
  echo hi
}
`,
    );
    expect(found).toEqual([
      "0 variable MAX",
      "0 function first",
      "0 function second",
    ]);
  });

  it("lists Go types, their fields, and an interface's methods", async () => {
    const { shape: found } = await outlineOf(
      "sample.go",
      `package main

const Max = 10

var count int

type Chunk struct {
	Path string
}

type Leg interface {
	Open() bool
}

func free(a int) string {
	return ""
}

func (c *Chunk) Open() bool {
	return true
}
`,
    );
    expect(found).toEqual([
      "0 constant Max",
      "0 variable count",
      "0 type Chunk",
      "1 field Path",
      "0 type Leg",
      "1 method Open",
      "0 function free",
      "0 method Open",
    ]);
  });

  it("lists Java types, constructors, fields and methods", async () => {
    const { shape: found } = await outlineOf(
      "sample.java",
      `package demo;

public class Store implements AutoCloseable {
  private int count;

  public Store(int count) {
    this.count = count;
  }

  public void open(String path) {
    int local = 1;
  }
}

interface Leg {
  boolean open();
}

enum Kind { A, B }

record Pair(int a, int b) {}
`,
    );
    expect(found).toEqual([
      "0 class Store",
      "1 field count",
      "1 constructor Store",
      "1 method open",
      "0 interface Leg",
      "1 method open",
      "0 enum Kind",
      "1 variant A",
      "1 variant B",
      "0 record Pair",
    ]);
  });

  it("lists Ruby modules, classes and methods", async () => {
    const { shape: found } = await outlineOf(
      "sample.rb",
      `module Demo
  class Store
    def initialize(count)
      @count = count
    end

    def self.create
      new(0)
    end
  end

  def helper(a)
    a
  end
end
`,
    );
    expect(found).toEqual([
      "0 module Demo",
      "1 class Store",
      "2 method initialize",
      "2 method create",
      "1 method helper",
    ]);
  });

  it("lists PHP types, properties, methods and functions", async () => {
    const { shape: found } = await outlineOf(
      "sample.php",
      `<?php
namespace Demo;

const MAX = 10;

interface Leg {
    public function open(): bool;
}

trait Helper {
    public function help(): void {}
}

class Store implements Leg {
    private int $count = 0;

    public function __construct(int $count) {
        $this->count = $count;
    }
}

function helper(int $a): int {
    return $a;
}
`,
    );
    expect(found).toEqual([
      "0 namespace Demo",
      "0 constant MAX",
      "0 interface Leg",
      "1 method open",
      "0 trait Helper",
      "1 method help",
      "0 class Store",
      "1 property $count",
      "1 method __construct",
      "0 function helper",
    ]);
  });

  it("lists C# types, members, and the delegates it declares", async () => {
    const { shape: found } = await outlineOf(
      "sample.cs",
      `namespace Demo;

public interface ILeg
{
    bool Open();
}

public class Store : ILeg
{
    private int count;

    public bool Open() => true;

    public int Count { get; set; }
}

public enum Kind { A, B }

public delegate void Handler(int a);
`,
    );
    expect(found).toEqual([
      "0 namespace Demo",
      "0 interface ILeg",
      "1 method Open",
      "0 class Store",
      "1 field count",
      "1 method Open",
      "1 property Count",
      "0 enum Kind",
      "1 variant A",
      "1 variant B",
      "0 delegate Handler",
    ]);
  });

  it("lists CSS rules, including the ones inside a media query", async () => {
    const { shape: found } = await outlineOf(
      "sample.css",
      `.root {
  color: red;
}

@media (min-width: 40em) {
  body {
    color: blue;
  }
}
`,
    );
    expect(found).toEqual(["0 rule .root", "0 rule body"]);
  });

  it("lists INI sections and the settings they hold", async () => {
    const { shape: found } = await outlineOf(
      "sample.ini",
      `[core]
editor = vim

[remote "origin"]
url = git@example.com:x.git
`,
    );
    expect(found).toEqual([
      "0 section [core]",
      "1 setting editor",
      '0 section [remote "origin"]',
      "1 setting url",
    ]);
  });

  it("lists PowerShell functions through the statement list that holds them", async () => {
    const { shape: found } = await outlineOf(
      "sample.ps1",
      `function Get-Thing {
  param($Path)
  return $Path
}

function global:Set-Thing($a) {
  Write-Host $a
}
`,
    );
    expect(found).toEqual([
      "0 function Get-Thing",
      "0 function global:Set-Thing",
    ]);
  });
});

describe("line ranges", () => {
  it("gives every declaration the range it occupies, 1-based and inclusive", async () => {
    const root = workspace({
      "sample.ts": `export function a(): void {
  return;
}

export interface B {
  c: number;
}
`,
    });
    const answer = await fileSkeleton({ root, path: "sample.ts" });
    expect(
      answer.details.declarations.map(
        (entry) => `${entry.name}:${entry.startLine}-${entry.endLine}`,
      ),
    ).toEqual(["a:1-3", "B:5-7", "c:6-6"]);
  });

  it("formats a member under its container, and a one-line entry without a dash", () => {
    expect(
      formatDeclaration({
        name: "open",
        kind: "method",
        startLine: 22,
        endLine: 24,
        depth: 1,
      }),
    ).toBe("22-24        method open");
    expect(
      formatDeclaration({
        name: "Leg",
        kind: "type",
        startLine: 7,
        endLine: 7,
        depth: 0,
      }),
    ).toBe("7          type Leg");
  });
});

describe("the regex fallback", () => {
  it("outlines Markdown by its headings, and says it is regex-based", async () => {
    const { shape: found, notice } = await outlineOf(
      "notes.md",
      `# Title

## Section

### Deeper

text
`,
    );
    expect(found).toEqual(["0 h1 Title", "1 h2 Section", "2 h3 Deeper"]);
    // The sentence names the language and what it can see. A silent regex outline is the defect.
    expect(notice).toContain("no tree-sitter grammar for Markdown");
    expect(notice).toContain("headings only");
  });

  it("keeps a hash that is part of the heading and drops a closing one", async () => {
    const { shape: found } = await outlineOf(
      "notes.md",
      `# C#

## Title ##
`,
    );
    expect(found).toEqual(["0 h1 C#", "1 h2 Title"]);
  });

  it("outlines JSON by its top-level keys", async () => {
    const { shape: found, notice } = await outlineOf(
      "package.json",
      `{
  "name": "demo",
  "scripts": {
    "test": "true"
  }
}
`,
    );
    expect(found).toEqual(["0 key name", "0 key scripts", "1 key test"]);
    expect(notice).toContain("top-level keys only");
  });

  it("outlines an unknown extension by declaration keywords", async () => {
    const { shape: found, notice } = await outlineOf(
      "thing.zzz",
      `function alpha() {
  return 1;
}
class Beta {
  method gamma() {}
}
`,
    );
    expect(found).toEqual([
      "0 function alpha",
      "0 class Beta",
      "0 method gamma",
    ]);
    expect(notice).toContain("no tree-sitter grammar for zzz");
    expect(notice).toContain("lines that begin with a declaration keyword");
  });

  it("says the outline is regex-based even when it finds nothing", async () => {
    // The defect the issue names: "no declarations" for a file whose language has no grammar is
    // indistinguishable from a file that has none, unless the answer says which parser it used.
    const {
      shape: found,
      text,
      notice,
    } = await outlineOf("empty.yaml", "# a comment and no keys\n");
    expect(found).toEqual([]);
    expect(text).toContain("no declarations");
    expect(notice).toContain("no tree-sitter grammar for YAML");
  });

  it("says so when the grammar it needs is not in the directory", async () => {
    // A directory of grammars that lacks this language: the outline falls back, names the grammar it
    // could not load, and still lists what the regex can see. Silence here would be indistinguishable
    // from a TypeScript file with no declarations.
    resetGrammars();
    const root = workspace({ "sample.ts": "export function a(): void {}\n" });
    const partial = mkdtempSync(join(tmpdir(), "pi-rag-partial-"));
    writeFileSync(join(partial, "tree-sitter-rust.wasm"), "");
    const answer = await fileSkeleton({
      root,
      path: "sample.ts",
      grammarDir: partial,
    });
    expect(answer.details.parser).toBe("regex");
    expect(shape(answer.details.declarations)).toEqual(["0 function a"]);
    expect(answer.details.notice).toContain(
      `the typescript grammar is missing from ${partial}`,
    );
    expect(answer.details.notice).toContain(
      "the typescript grammar could not be used",
    );
  });
});

describe("the fallback's own limit", () => {
  it("stops at the limit instead of building every entry and slicing", async () => {
    // The answer is capped either way; this is about the work. A generated Markdown file with a
    // heading on every line must not become a list of ten thousand declarations in memory first.
    const text = Array.from(
      { length: 10 },
      (_, index) => `## h${String(index)}`,
    ).join("\n");
    expect(regexOutline(text, "headings")).toHaveLength(10);
    expect(regexOutline(text, "headings", 3)).toHaveLength(3);
    expect(regexOutline(text, "headings", 3)[2]?.name).toBe("h2");
  });
});

describe("what the answer says about itself", () => {
  it("names the parser, the grammar and the language", async () => {
    const root = workspace({ "src/lib.rs": "pub fn main() {}\n" });
    const answer = await fileSkeleton({ root, path: "src/lib.rs" });
    expect(answer.details).toMatchObject({
      kind: "outline",
      path: "src/lib.rs",
      parser: "tree-sitter",
      grammar: "rust",
      language: "Rust",
      total: 1,
    });
    expect(answer.content[0]?.text.split("\n")[0]).toBe(
      "src/lib.rs  1 declaration  tree-sitter (rust, every level)",
    );
  });

  it("limits the levels it shows when asked", async () => {
    const root = workspace({
      "sample.ts": `export interface B {
  c: number;
}

export function a(): void {}
`,
    });
    const answer = await fileSkeleton({ root, path: "sample.ts", maxDepth: 1 });
    expect(shape(answer.details.declarations)).toEqual([
      "0 interface B",
      "0 function a",
    ]);
    expect(answer.content[0]?.text).toContain("levels 0-0");
  });

  it("truncates a generated file and says how many it did not show", async () => {
    const lines: string[] = [];
    for (let index = 0; index < MAX_DECLARATIONS + 20; index += 1)
      lines.push(`def f${String(index)}():`, "    pass", "");
    const { text, notice } = await outlineOf("generated.py", lines.join("\n"));
    expect(text.split("\n").length).toBeLessThan(MAX_DECLARATIONS + 20);
    // "more than", not an invented count: the walk stops one past the limit instead of counting a
    // generated file's thousands of declarations.
    expect(notice).toContain(
      `has more than ${String(MAX_DECLARATIONS)} declarations and the first ${String(MAX_DECLARATIONS)} are shown`,
    );
  });
});

describe("a file it cannot outline", () => {
  it("names a path that does not exist, as an error", async () => {
    const root = workspace({});
    const answer = await fileSkeleton({ root, path: "nope.ts" });
    expect(answer.details.kind).toBe("missing-file");
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toContain("nope.ts does not exist");
  });

  it("refuses a directory and says so", async () => {
    const root = workspace({ "src/a.ts": "export const a = 1;\n" });
    const answer = await fileSkeleton({ root, path: "src" });
    expect(answer.details.kind).toBe("not-a-file");
    expect(answer.content[0]?.text).toContain("is not a file");
    expect(answer.content[0]?.text).toContain("directory");
  });

  it("says an empty file is empty rather than that it has no declarations", async () => {
    const root = workspace({ "empty.ts": "" });
    const answer = await fileSkeleton({ root, path: "empty.ts" });
    expect(answer.details.kind).toBe("empty");
    expect(answer.isError).toBe(false);
    expect(answer.content[0]?.text).toContain("is empty");
  });

  it("says a binary file is not text", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rag-binary-"));
    writeFileSync(join(root, "blob.ts"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const answer = await fileSkeleton({ root, path: "blob.ts" });
    expect(answer.details.kind).toBe("binary");
    expect(answer.content[0]?.text).toContain("not a text file");
  });

  it("refuses a file too large to parse, and offers the alternative", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rag-large-"));
    writeFileSync(join(root, "large.ts"), Buffer.alloc(MAX_BYTES + 1, 0x2f));
    const answer = await fileSkeleton({ root, path: "large.ts" });
    expect(answer.details.kind).toBe("too-large");
    expect(answer.content[0]?.text).toContain("larger than the 8 MB");
  });

  it("rejects a maxDepth outside its bounds, naming the bound", async () => {
    const root = workspace({ "a.ts": "export const a = 1;\n" });
    const answer = await fileSkeleton({
      root,
      path: "a.ts",
      maxDepth: MAX_DEPTH + 1,
    });
    expect(answer.details.kind).toBe("invalid-arguments");
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toContain(
      `between 0 (every level) and ${String(MAX_DEPTH)}`,
    );
  });

  it("rejects an empty path", async () => {
    const root = workspace({});
    const answer = await fileSkeleton({ root, path: "  " });
    expect(answer.details.kind).toBe("invalid-arguments");
    expect(answer.isError).toBe(true);
  });

  it("refuses a broken configuration instead of resolving a default path", async () => {
    // §4's `ast.grammarDir` failure in the other direction: a config that cannot be read must not fall
    // back to something plausible, because the plausible thing is what hid the mistake.
    const root = workspace({
      "a.ts": "export const a = 1;\n",
      ".pi/pi-rag.json": '{ "skeleton": ',
    });
    const answer = await fileSkeleton({ root, path: "a.ts" });
    expect(answer.details.kind).toBe("invalid-config");
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toContain("configuration is invalid");
  });
});
