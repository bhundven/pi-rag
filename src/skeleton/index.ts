/**
 * `get_file_skeleton`: the tool body, with no pi import (#28).
 *
 * A skeleton is what a reader asks for before opening a large file: the declarations, with the lines
 * they occupy, and none of their bodies. The parse is tree-sitter's, from a grammar chosen by the
 * file's extension and loaded the first time that language is outlined.
 *
 * Four things this file is careful about, each a branch below:
 *
 * 1. **The grammar directory is derived, never configured** (§4). `skeleton.grammarDir` exists as an
 *    override and its empty default means "resolve it"; `./grammars.js` does the resolving, from three
 *    cwd-independent strategies.
 * 2. **A missing grammar is loud.** Every answer says which parser produced it. When no tree-sitter
 *    grammar applies, the outline is the regex fallback *and* the answer names the language and says
 *    so — because "no declarations" for a Markdown file is indistinguishable from a file that has none,
 *    which is the defect the issue exists to prevent.
 * 3. **Only what was asked for is loaded.** One file's language, on first use, per process; loading all
 *    16 grammars is 20.7 MB and is what "no preloading every grammar" forbids.
 * 4. **A skeleton is not a file read.** Nothing here returns a body, and the answer is bounded: a
 *    generated file with thousands of declarations is truncated and says so.
 */
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { contentKind } from "../chunk/index.js";
import type { ResolvedConfig } from "../config/index.js";
import { ConfigError, configFor } from "../config/index.js";

import { FLAVOR_DESCRIPTION, flavorOf, regexOutline } from "./fallback.js";
import {
  GrammarError,
  grammarDirectory,
  grammarFor,
  parserFor,
} from "./grammars.js";
import {
  declarationsIn,
  formatLines,
  rulesFor,
  type Declaration,
} from "./outline.js";

/** The deepest `maxDepth` a caller may ask for; omitting it means every level the parser finds. */
export const MAX_DEPTH = 6;

/** How many declarations one answer prints, so a generated file cannot fill the context. */
export const MAX_DECLARATIONS = 500;

/**
 * The largest file this tool parses: a generator's output, not source someone reads.
 *
 * Measured, because the number is what the promise of "it never hangs" rests on: 8 MB parsed in
 * **1.7 s** of Rust (137,093 top-level nodes) and **1.6 s** of TypeScript under web-tree-sitter 0.27.
 * A larger file is refused with a sentence rather than parsed on the interactive path.
 */
export const MAX_BYTES = 8 * 1024 * 1024;

export interface SkeletonOptions {
  /** The workspace root — pi's `cwd`, never a configured path (§2: no machine in the defaults). */
  readonly root: string;
  /** The file to outline, workspace-relative or absolute. */
  readonly path: string;
  /** Nesting levels to show; 0, the default, is every level. */
  readonly maxDepth?: number;
  readonly config?: ResolvedConfig;
  /** Grammar-directory override, for a test or an unusual layout. Empty resolves it. */
  readonly grammarDir?: string;
}

export type SkeletonKind =
  | "outline"
  | "empty"
  | "binary"
  | "too-large"
  | "missing-file"
  | "not-a-file"
  | "unreadable"
  | "invalid-arguments"
  | "invalid-config";

export interface SkeletonDetails {
  readonly kind: SkeletonKind;
  /** The path as the answer names it: relative to the workspace when it is inside one. */
  readonly path: string;
  readonly declarations: readonly Declaration[];
  /** Which parser produced the outline, so a result can never be mistaken for the other one. */
  readonly parser?: "tree-sitter" | "regex";
  /** The grammar's file stem, e.g. `cpp` for a `.c` file. */
  readonly grammar?: string;
  /** The language as a user names it. */
  readonly language?: string;
  readonly notice?: string;
  /** True when `MAX_DECLARATIONS` cut the list. */
  readonly truncated?: boolean;
  /**
   * How many declarations the walk produced, before the depth filter. Exact unless `truncated` is true,
   * where the walk stopped one entry past the limit.
   */
  readonly total?: number;
}

/** pi's tool result shape, structurally: `content` is what the model reads, `details` what it keeps. */
export interface SkeletonResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly details: SkeletonDetails;
  readonly isError: boolean;
}

function answer(
  kind: SkeletonKind,
  text: string,
  details: Partial<Omit<SkeletonDetails, "kind">> &
    Pick<SkeletonDetails, "path">,
  isError = false,
): SkeletonResult {
  return {
    content: [{ type: "text", text }],
    details: { ...details, kind, declarations: details.declarations ?? [] },
    isError,
  };
}

/** One outline line: `20-46  class Store`, indented by its nesting. */
export function formatDeclaration(declaration: Declaration): string {
  const lines = formatLines(declaration.startLine, declaration.endLine);
  return `${lines.padEnd(9)}  ${"  ".repeat(declaration.depth)}${declaration.kind} ${declaration.name}`;
}

/** The path an answer shows: workspace-relative when it is inside the workspace, absolute otherwise. */
export function displayPath(root: string, absolute: string): string {
  const inside = relative(root, absolute);
  return inside === "" || inside.startsWith("..") || isAbsolute(inside)
    ? absolute
    : inside;
}

/** The sentence a regex outline always carries: which language, what it can see. */
function regexNotice(
  language: string,
  flavor: ReturnType<typeof flavorOf>,
): string {
  return `no tree-sitter grammar for ${language}, so this outline is regex-based: ${FLAVOR_DESCRIPTION[flavor]}, and a declaration a parser would see may be missing`;
}

/**
 * Outline one file, or say why it cannot.
 *
 * The order of the checks is the order of what a user can fix: the arguments are the caller's, the
 * configuration is theirs, then the file, then the parser. A missing grammar is **not** an error: the
 * regex outline answers, and the answer says what changed.
 */
export async function fileSkeleton(
  options: SkeletonOptions,
): Promise<SkeletonResult> {
  const maxDepth = options.maxDepth ?? 0;
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > MAX_DEPTH) {
    return answer(
      "invalid-arguments",
      `maxDepth must be a whole number between 0 (every level) and ${MAX_DEPTH}, not ${String(options.maxDepth)}`,
      { path: options.path },
      true,
    );
  }
  if (options.path.trim() === "") {
    return answer(
      "invalid-arguments",
      "path must name a file to outline",
      { path: options.path },
      true,
    );
  }

  let config: ResolvedConfig;
  try {
    config = options.config ?? configFor(options.root);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // A broken configuration is the user's to fix, and it names the key and the layer rather than
    // falling back to a default path — the silence §4 records from `ast.grammarDir`.
    return answer(
      "invalid-config",
      `pi-rag configuration is invalid, so nothing was outlined: ${error.message}${error.hint === "" ? "" : ` — ${error.hint}`}`,
      { path: options.path },
      true,
    );
  }

  const override =
    options.grammarDir ?? String(config.values["skeleton.grammarDir"]);
  const absolute = isAbsolute(options.path)
    ? options.path
    : resolve(options.root, options.path);
  const path = displayPath(options.root, absolute);

  // One open, then everything from the descriptor: a stat followed by a read is a race (the file can be
  // replaced in between, and the answer would describe one file and contain another), and the size check
  // belongs to the same handle as the read it limits.
  let descriptor: number;
  try {
    descriptor = openSync(absolute, "r");
  } catch {
    return answer(
      "missing-file",
      `${path} does not exist, so nothing was outlined`,
      { path },
      true,
    );
  }
  let content: string;
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      return answer(
        "not-a-file",
        `${path} is not a file${stats.isDirectory() ? " (it is a directory)" : ""}, so nothing was outlined — name a file, or use your file listing for a directory`,
        { path },
        true,
      );
    }
    if (stats.size > MAX_BYTES) {
      return answer(
        "too-large",
        `${path} is ${String(Math.round(stats.size / (1024 * 1024)))} MB, larger than the ${String(MAX_BYTES / (1024 * 1024))} MB this outline parses — search it, or read the range you need`,
        { path },
      );
    }
    content = readFileSync(descriptor, "utf8");
  } catch (error) {
    return answer(
      "unreadable",
      `${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      { path },
      true,
    );
  } finally {
    closeSync(descriptor);
  }

  const kind = contentKind(content);
  if (kind === "empty") {
    return answer("empty", `${path} is empty, so it has no declarations`, {
      path,
    });
  }
  if (kind === "binary") {
    return answer(
      "binary",
      `${path} is not a text file, so it has no declarations to list`,
      { path },
    );
  }

  const choice = grammarFor(path);
  const rules =
    choice.grammar === undefined ? undefined : rulesFor(choice.grammar);
  const notices: string[] = [];

  if (choice.grammar !== undefined && rules !== undefined) {
    const found = grammarDirectory(override);
    if (found.notice !== undefined) notices.push(found.notice);
    if (found.dir !== undefined) {
      try {
        const parser = await parserFor(choice.grammar, override);
        const tree = parser.parse(content);
        if (tree !== null) {
          const declarations = declarationsIn(
            tree.rootNode,
            rules,
            MAX_DECLARATIONS + 1,
          );
          return outline(
            path,
            declarations,
            maxDepth,
            choice.language,
            choice.grammar,
            "tree-sitter",
            notices,
          );
        }
        notices.push(
          `the ${choice.grammar} parser returned no tree for ${path}, so this outline is regex-based`,
        );
      } catch (error) {
        if (!(error instanceof GrammarError)) throw error;
        // Loud, per §4: name the grammar and the reason, then answer with the shallow outline rather
        // than with nothing at all.
        notices.push(error.message);
      }
    }
  }

  const flavor = flavorOf(path);
  // Whichever way the parser was unavailable, the answer says that it was and what replaced it. Two
  // sentences when there is a reason to give, one when the language simply has no grammar: never none.
  notices.push(
    choice.grammar === undefined
      ? regexNotice(choice.language, flavor)
      : `the ${choice.grammar} grammar could not be used, so this outline is regex-based: ${FLAVOR_DESCRIPTION[flavor]}`,
  );
  return outline(
    path,
    // One past the limit, so the answer can say the file has more without building the rest of them.
    regexOutline(content, flavor, MAX_DECLARATIONS + 1),
    maxDepth,
    choice.language,
    choice.grammar,
    "regex",
    notices,
  );
}

/**
 * Shape an outline into the answer, applying the depth limit and the truncation.
 *
 * The truncation count is taken before the depth filter and reported against what is shown, so a
 * reader can tell "this file is huge" from "you asked for one level".
 */
function outline(
  path: string,
  declarations: readonly Declaration[],
  maxDepth: number,
  language: string,
  grammar: string | undefined,
  parser: "tree-sitter" | "regex",
  notices: readonly string[],
): SkeletonResult {
  const total = declarations.length;
  const visible =
    maxDepth === 0
      ? declarations
      : declarations.filter((declaration) => declaration.depth <= maxDepth - 1);
  const shown = visible.slice(0, MAX_DECLARATIONS);
  const truncated = visible.length > shown.length;
  const notes = [...notices];
  if (truncated) {
    // "more than", because the walk stops one entry past the limit rather than counting a generated
    // file's thousands of declarations: an exact number would mean reading all of them anyway.
    notes.push(
      `${path} has more than ${String(MAX_DECLARATIONS)} declarations and the first ${String(MAX_DECLARATIONS)} are shown; a lower maxDepth shows fewer levels`,
    );
  }

  const levels =
    maxDepth === 0 ? "every level" : `levels 0-${String(maxDepth - 1)}`;
  const header = `${path}  ${String(shown.length)} declaration${shown.length === 1 ? "" : "s"}  ${parser} (${grammar ?? language}, ${levels})`;
  const body =
    shown.length === 0
      ? "no declarations"
      : shown.map(formatDeclaration).join("\n");

  return {
    content: [{ type: "text", text: [...notes, header, body].join("\n") }],
    details: {
      kind: "outline",
      path,
      declarations: shown,
      parser,
      ...(grammar === undefined ? {} : { grammar }),
      language,
      ...(notes.length === 0 ? {} : { notice: notes.join(" ") }),
      ...(truncated ? { truncated } : {}),
      total,
    },
    isError: false,
  };
}
