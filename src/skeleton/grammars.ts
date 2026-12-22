/**
 * Where the grammars live, and which one parses a file — resolved at runtime, never configured
 * (`docs/SPEC.md` §4, #28).
 *
 * A prior iteration exposed `ast.grammarDir` and required the user to paste an absolute path. That is
 * a defect with three parts: the path changes per install, per version and per machine; getting it
 * wrong is silent, because every outline falls back to a regex and a file with declarations reports
 * none; and it asks for something the package already knows.
 *
 * `@vscode/tree-sitter-wasm` is a **dependency of this package**, so its location is derivable. Three
 * strategies are tried in order, all of them **cwd-independent** — pi may run the extension from any
 * workspace, so a relative lookup would resolve against the user's project rather than this package:
 *
 * 1. `import.meta.resolve("@vscode/tree-sitter-wasm/package.json")`, then `../wasm` from it. Honours an
 *    `exports` map and needs no guessing about layout.
 * 2. `createRequire(import.meta.url).resolve(...)`, then the same `../wasm` — for a package whose
 *    `exports` keeps `/package.json` out of ESM resolution but lets `require.resolve` through.
 * 3. A `node_modules` walk from this module's own directory — the last resort, for a layout neither
 *    resolution honours (a bundler, a hoisting scheme that moves the package out of reach).
 *
 * **Grammars load on first use, only for a language a caller actually outlined.** The package ships 16
 * grammars, 20.7 MB in total, and loading all of them takes 54 ms (three runs: 54, 32, 32) — a session
 * that outlines one TypeScript file should not pay for Rust.
 * The cache is per process, which is per pi session: pi starts one process per session, so there is no
 * long-lived handle to invalidate.
 *
 * `web-tree-sitter` is the loader and `@vscode/tree-sitter-wasm` supplies the grammars. That pairing is
 * measured, not assumed: `tree-sitter-wasms@0.1.13` was tried first and does not load under
 * web-tree-sitter 0.27 (it fails in `getDylinkMetadata`, so its grammar ABI predates the loader), while
 * the VS Code package ships grammars at language ABI 14–15 that do load. Both are runtime dependencies
 * as of #28, which puts this package at the three-dependency limit §2 sets; the published tarball stays
 * small and `npm install` pulls them.
 */
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Language } from "web-tree-sitter";

/** The package the grammars come from. Named once, so a rename is one edit. */
const GRAMMAR_PACKAGE = "@vscode/tree-sitter-wasm";

/** The file name pattern a grammar directory must hold, and what a test asserts. */
export const GRAMMAR_FILE = /^tree-sitter-[a-z0-9-]+\.wasm$/u;

/**
 * The grammar each extension is parsed with.
 *
 * Keyed by extension, not by the corpus's language name, because two questions need two answers: a
 * `.tsx` file is TypeScript to a search scope and the `tsx` grammar to a parser, and parsing JSX with
 * the plain TypeScript grammar produces errors and a sparse outline. `LANGUAGE_BY_EXTENSION` in
 * `../corpus/index.js` is the other table and stays the other table.
 *
 * **`.c` and `.h` use the C++ grammar**, because this package has no plain C grammar. C++ is a superset
 * for parsing purposes: it parses C source without errors, and the node types that matter (functions,
 * structs, enums, typedefs) are the same ones. Recorded here so nobody "fixes" it into a missing
 * grammar.
 */
const GRAMMAR_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  jsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  pyi: "python",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  go: "go",
  java: "java",
  rb: "ruby",
  php: "php",
  cs: "c-sharp",
  css: "css",
  ini: "ini",
  cfg: "ini",
  ps1: "powershell",
  psm1: "powershell",
  sh: "bash",
  bash: "bash",
};

/**
 * How a grammar is named in a sentence a user reads.
 *
 * Not the grammar's file name: `.c` files parse with the `cpp` grammar and the person reading the
 * notice wrote C.
 */
const LANGUAGE_NAME: Readonly<Record<string, string>> = {
  typescript: "TypeScript",
  tsx: "TypeScript/JSX",
  javascript: "JavaScript",
  rust: "Rust",
  python: "Python",
  cpp: "C/C++",
  go: "Go",
  java: "Java",
  ruby: "Ruby",
  php: "PHP",
  "c-sharp": "C#",
  css: "CSS",
  ini: "INI",
  powershell: "PowerShell",
  bash: "shell",
};

/**
 * The language name for an extension this build has no grammar for.
 *
 * Because the notice a user reads names a language, not an extension: "no tree-sitter grammar for md"
 * is what a file name says, and "Markdown" is what a person reads. Anything not listed is reported by
 * its extension, which is at least accurate.
 */
const LANGUAGE_NAME_BY_EXTENSION: Readonly<Record<string, string>> = {
  md: "Markdown",
  mdx: "Markdown",
  markdown: "Markdown",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  txt: "plain text",
};

/** Which grammar parses a path, and the language name to report. */
export interface GrammarChoice {
  /** The language as a user names it, e.g. `C/C++`; the extension when nothing maps it. */
  readonly language: string;
  /** The grammar's file stem, e.g. `cpp`, or `undefined` when this package has no grammar for it. */
  readonly grammar: string | undefined;
}

/** The extension after the last dot of the last path segment, lower-cased. */
function extensionOf(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot <= slash + 1) return undefined;
  return path.slice(dot + 1).toLowerCase();
}

/** Which grammar parses this path, with no grammar load and no filesystem access. */
export function grammarFor(path: string): GrammarChoice {
  const extension = extensionOf(path);
  if (extension === undefined)
    return { language: "extensionless files", grammar: undefined };
  const grammar = GRAMMAR_BY_EXTENSION[extension];
  if (grammar === undefined) {
    return {
      language: LANGUAGE_NAME_BY_EXTENSION[extension] ?? extension,
      grammar: undefined,
    };
  }
  return { language: LANGUAGE_NAME[grammar] ?? grammar, grammar };
}

/** Where a grammar directory came from, so a report can say which strategy answered. */
export type GrammarSource =
  "config" | "import.meta.resolve" | "createRequire" | "node_modules" | "none";

export interface GrammarDirectory {
  /** Absolute path holding `tree-sitter-*.wasm`, or `undefined` when none was found. */
  readonly dir: string | undefined;
  readonly source: GrammarSource;
  /** A sentence to show when the answer is not the plain one: an unusable override, or nothing found. */
  readonly notice: string | undefined;
}

/** True when the directory exists and holds at least one `tree-sitter-*.wasm`. */
export function hasGrammars(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some((name) => GRAMMAR_FILE.test(name));
  } catch {
    // An unreadable directory is not a grammar directory, and the caller reports that rather than
    // throwing: a skeleton with no grammars still answers, it just answers with a regex.
    return false;
  }
}

/**
 * `wasm` beside a resolved `package.json`.
 *
 * The two strategies deliver it differently — `import.meta.resolve` returns a **`file:` URL string**,
 * `createRequire` a **plain path** — and `dirname` on the URL form silently produces
 * `file:/…/tree-sitter-wasm/wasm`, which does not exist. That failed quietly the first time: strategy 1
 * never worked and strategy 2 answered, so the documented order was decoration. Exported so a unit test
 * holds both forms.
 */
export function wasmDirectoryNextTo(
  packageJson: string | URL,
): string | undefined {
  try {
    if (typeof packageJson !== "string")
      return wasmDirectoryNextTo(packageJson.href);
    if (packageJson.startsWith("file:"))
      return join(dirname(fileURLToPath(packageJson)), "wasm");
    // A URL of another scheme has no directory to read, and treating it as a path produces
    // `https:/host/wasm`, which looks like an answer and is not one.
    if (packageJson.includes("://")) return undefined;
    return join(dirname(packageJson), "wasm");
  } catch {
    return undefined;
  }
}

/** Strategy 1: `import.meta.resolve`, resolved from this module and therefore cwd-independent. */
function byImportMetaResolve(): string | undefined {
  try {
    return wasmDirectoryNextTo(
      import.meta.resolve(`${GRAMMAR_PACKAGE}/package.json`),
    );
  } catch {
    // No `import.meta.resolve` under some loaders, or an `exports` map that hides `/package.json`.
    return undefined;
  }
}

/** Strategy 2: `createRequire`, for a package that blocks `/package.json` in ESM but not in CJS. */
function byCreateRequire(): string | undefined {
  try {
    return wasmDirectoryNextTo(
      createRequire(import.meta.url).resolve(`${GRAMMAR_PACKAGE}/package.json`),
    );
  } catch {
    return undefined;
  }
}

/**
 * Strategy 3: walk up from `fromDir` looking for `node_modules/<package>/wasm`.
 *
 * Exported so the last resort can be tested on a temporary tree: the first two strategies win on any
 * normal install, which would otherwise leave this branch untested until it was the only one left.
 */
export function findGrammarsByWalk(fromDir: string): string | undefined {
  let current = resolve(fromDir);
  for (;;) {
    const candidate = join(current, "node_modules", GRAMMAR_PACKAGE, "wasm");
    if (hasGrammars(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The package directory this module was installed under, for the last-resort walk. */
function moduleDirectory(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Cached because every outline asks, and the answer cannot change while the process runs. */
let resolved: GrammarDirectory | undefined;

/**
 * The grammar directory.
 *
 * `override` is `skeleton.grammarDir`. An override that holds no grammars is **reported and replaced**
 * by the resolved package rather than used: a typo in a path must not turn every outline into a silent
 * regex, and refusing to fall back would break a working install for a setting nobody needed to set.
 */
export function grammarDirectory(override = ""): GrammarDirectory {
  if (override !== "") {
    if (hasGrammars(override))
      return { dir: resolve(override), source: "config", notice: undefined };
    const usable = resolveFromPackage();
    const notice = `skeleton.grammarDir is ${override}, which is not a directory of tree-sitter grammars, so the installed package was used${usable.dir === undefined ? "" : ` (${usable.dir})`}`;
    if (usable.dir === undefined)
      return { dir: undefined, source: "none", notice };
    return { ...usable, notice };
  }
  resolved ??= resolveFromPackage();
  return resolved;
}

function resolveFromPackage(): GrammarDirectory {
  const strategies: readonly [GrammarSource, () => string | undefined][] = [
    ["import.meta.resolve", byImportMetaResolve],
    ["createRequire", byCreateRequire],
    ["node_modules", () => findGrammarsByWalk(moduleDirectory())],
  ];
  const tried: string[] = [];
  for (const [source, find] of strategies) {
    const dir = find();
    if (dir === undefined) {
      tried.push(`${source}: no path`);
      continue;
    }
    if (!hasGrammars(dir)) {
      // Loud: the strategy found a path but it is not a grammar directory, which is what a packaging
      // change looks like. Silence here is the defect §4 names.
      tried.push(`${source}: ${dir} holds no grammars`);
      continue;
    }
    return { dir, source, notice: undefined };
  }
  return {
    dir: undefined,
    source: "none",
    notice: `no tree-sitter grammar directory was found for ${GRAMMAR_PACKAGE} (${tried.join("; ")})`,
  };
}

/** The loader, imported on first use so a session that never outlines anything pays nothing. */
type TreeSitter = typeof import("web-tree-sitter");

let runtime: Promise<TreeSitter> | undefined;

function loadRuntime(): Promise<TreeSitter> {
  runtime ??= import("web-tree-sitter").then(async (module) => {
    await module.Parser.init();
    return module;
  });
  return runtime;
}

/**
 * Loaded grammars by name, and the set that finished loading, for the laziness a test asserts.
 *
 * Keyed by grammar alone, because one process has one grammar directory: a language already loaded is
 * the language every outline uses. A test that changes `skeleton.grammarDir` calls `resetGrammars()`
 * first, which is what that export is for.
 */
const grammars = new Map<string, Promise<Language>>();
const loaded = new Set<string>();

/** Grammar names loaded so far, in load order. A session's own record of what it paid for. */
export function loadedGrammars(): readonly string[] {
  return [...loaded];
}

/** Forget the cache, so a test can assert the load order from a known state. */
export function resetGrammars(): void {
  grammars.clear();
  loaded.clear();
}

export class GrammarError extends Error {
  readonly grammar: string;
  readonly dir: string | undefined;

  constructor(grammar: string, message: string, dir: string | undefined) {
    super(message);
    this.name = "GrammarError";
    this.grammar = grammar;
    this.dir = dir;
  }
}

/**
 * The `Language` for a grammar name, loaded once per process.
 *
 * The failure is thrown, not swallowed: the caller turns it into a **loud** regex fallback that names
 * the grammar, because an outline that quietly loses detail is the failure #28 exists to prevent.
 */
export async function loadGrammar(
  grammar: string,
  override = "",
): Promise<Language> {
  const cached = grammars.get(grammar);
  if (cached !== undefined) return cached;
  const { dir } = grammarDirectory(override);
  if (dir === undefined) {
    throw new GrammarError(
      grammar,
      `no tree-sitter grammar directory was found, so the ${grammar} grammar cannot be loaded`,
      undefined,
    );
  }
  const file = join(dir, `tree-sitter-${grammar}.wasm`);
  if (!existsSync(file)) {
    throw new GrammarError(
      grammar,
      `the ${grammar} grammar is missing from ${dir} (no tree-sitter-${grammar}.wasm)`,
      dir,
    );
  }
  const promise = (async () => {
    const module = await loadRuntime();
    return module.Language.load(file);
  })();
  grammars.set(grammar, promise);
  try {
    const language = await promise;
    loaded.add(grammar);
    return language;
  } catch (error) {
    // A rejected promise left in the cache would turn one failure into a session-long one with a
    // stale message; dropping it lets the next call report the real error again.
    grammars.delete(grammar);
    throw new GrammarError(
      grammar,
      `the ${grammar} grammar at ${file} did not load: ${error instanceof Error ? error.message : String(error)}`,
      dir,
    );
  }
}

/** One parser per process, with the language set immediately before a synchronous parse. */
let parser: import("web-tree-sitter").Parser | undefined;

/** A parser configured for `grammar`, loading the grammar on first use. */
export async function parserFor(
  grammar: string,
  override = "",
): Promise<import("web-tree-sitter").Parser> {
  const language = await loadGrammar(grammar, override);
  const module = await loadRuntime();
  parser ??= new module.Parser();
  parser.setLanguage(language);
  return parser;
}
