/**
 * `find_usages`: where a symbol is read or written, with the line to judge it by (#27, build order
 * step 11).
 *
 * **This is a lexical scan, and it says so in its own answer.** Spike #46 measured what one gets
 * wrong: it resolves *names*, not *bindings*, so `import { encode }`, a parameter named `encode` and
 * the exported `encode` are one string to it — one of its four cases right. Tree-sitter edges in
 * SQLite are the decided answer (`docs/SPEC.md` §9) and the follow-up #27 leaves open. Reporting two
 * spellings of one name as two bindings would be the plausible, wrong answer §4 calls the most
 * expensive kind, so the answer carries the limitation rather than only this comment.
 *
 * What it does get right, and why it is useful before the edges exist: a hit inside a comment or a
 * string is a **mention**, never a usage, and a hit on a declaration's own name is a
 * **declaration**, skipped unless asked for. Both come from the parse, so neither is a guess.
 *
 * **Tests are corpus for this tool at any setting.** `index.includeTests` and `search.rankTests` are
 * two keys because they answer two questions (§5), and neither question is this one: tests are half
 * the answer to "everywhere this appears". The scan reads them whatever the configuration says, and
 * it needs no index and no endpoint — a usage is a lexical fact about source.
 *
 * **A declaration is matched on its line.** The parse knows a declaration's name and its line range,
 * not the column its name starts at, so a hit on a declaration's first line whose word is that
 * declaration's name is a declaration. Two same-named declarations opening on one line would be
 * ambiguous to that rule; nothing here does it, and the edges make the question moot.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Node } from "web-tree-sitter";

import { hasTextExtension, isCorpusExcluded } from "../corpus/index.js";
import { listCandidateFiles } from "../indexer/index.js";
import { grammarFor, parserFor } from "../skeleton/grammars.js";
import { declarationsIn, rulesFor } from "../skeleton/outline.js";

/** Files read in one call. Past this the answer is a sample, and it says so. */
export const MAX_FILES = 4000;

/** Hits shown. A symbol used a thousand times is a question about grep, not about usages. */
export const MAX_HITS = 200;

/** One file cannot fill the whole answer: a symbol crowded into one path is still one path. */
export const MAX_HITS_PER_FILE = 20;

/** The line shown beside a hit, cut here — a minified line is not context. */
const MAX_CONTEXT = 200;

/** Comment and string node types, **measured** by parsing one of each per grammar, not guessed. */
const MENTION_NODES: Readonly<
  Record<
    string,
    {
      readonly comments: readonly string[];
      readonly strings: readonly string[];
    }
  >
> = {
  typescript: { comments: ["comment"], strings: ["string", "template_string"] },
  tsx: { comments: ["comment"], strings: ["string", "template_string"] },
  javascript: { comments: ["comment"], strings: ["string", "template_string"] },
  rust: {
    comments: ["line_comment", "block_comment"],
    strings: ["string_literal", "raw_string_literal", "char_literal"],
  },
  python: { comments: ["comment"], strings: ["string"] },
  cpp: { comments: ["comment"], strings: ["string_literal"] },
  bash: { comments: ["comment"], strings: ["string", "raw_string"] },
  go: {
    comments: ["comment"],
    strings: [
      "interpreted_string_literal",
      "raw_string_literal",
      "rune_literal",
    ],
  },
  java: {
    comments: ["line_comment", "block_comment"],
    strings: ["string_literal", "character_literal"],
  },
  ruby: { comments: ["comment"], strings: ["string"] },
  php: { comments: ["comment"], strings: ["string", "encapsed_string"] },
  "c-sharp": { comments: ["comment"], strings: ["string_literal"] },
  css: { comments: ["comment"], strings: ["string_value"] },
  ini: { comments: ["comment"], strings: [] },
  powershell: {
    comments: ["comment"],
    strings: ["string_literal", "expandable_string_literal"],
  },
};

/** Every grammar whose comment and string nodes are known, so a test can require the whole set. */
export const MENTION_GRAMMARS: readonly string[] =
  Object.keys(MENTION_NODES).toSorted();

/** Prose carries no usage: every hit in a Markdown file is a mention. */
const PROSE = new Set(["markdown"]);

const LIMITATION =
  "a lexical scan: it matches the name, not the binding, so a shadowed local, an import binding and the exported symbol are reported alike — the tree-sitter edges #27 tracks are what resolve them";

/** One occurrence, with the line a reader would open. */
export interface UsageHit {
  /** Workspace-relative, as `listCandidateFiles` reports it. */
  readonly path: string;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column of the symbol's first character. */
  readonly column: number;
  readonly kind: "declaration" | "usage" | "mention";
  /** The line, trimmed and cut at `MAX_CONTEXT`, with the symbol marked. */
  readonly text: string;
}

export interface UsageOptions {
  readonly root: string;
  readonly symbol: string;
  /** Show the declaration's own line. Off by default: "where is it used" is not "where is it". */
  readonly includeDeclaration?: boolean;
}

export interface UsageDetails {
  readonly kind: "usages";
  readonly symbol: string;
  /** Hits found but not shown, per the caps. */
  readonly withheld: number;
  readonly hits: readonly UsageHit[];
  readonly includeDeclaration: boolean;
  /** Files read, and candidates skipped by the per-call cap. */
  readonly scanned: number;
  readonly unscanned: number;
  /** Files the scan could read text from but could not mask, so a mention there is a usage. */
  readonly unmasked: readonly string[];
  readonly notice?: string;
  readonly limitation: string;
}

export interface UsageResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly details: UsageDetails;
  readonly isError: boolean;
}

/** Per-line column intervals a comment or string covers, 0-based rows and columns. */
type Mask = ReadonlyMap<number, readonly (readonly [number, number])[]>;

/**
 * The columns of each line a comment or string covers.
 *
 * A node's range is split line by line rather than taken as one span, because both edges matter: on
 * its first line a string starts at its column and on its last it ends at one. Masking whole lines
 * would turn a real usage sharing the line with a string into a mention.
 */
function maskFor(
  root: Node,
  comments: ReadonlySet<string>,
  strings: ReadonlySet<string>,
): Mask {
  const mask = new Map<number, (readonly [number, number])[]>();
  const add = (row: number, from: number, to: number): void => {
    const ranges = mask.get(row) ?? [];
    ranges.push([from, to]);
    mask.set(row, ranges);
  };
  const walk = (node: Node): void => {
    if (comments.has(node.type) || strings.has(node.type)) {
      const { startPosition, endPosition } = node;
      if (startPosition.row === endPosition.row) {
        add(startPosition.row, startPosition.column, endPosition.column);
      } else {
        add(startPosition.row, startPosition.column, Number.POSITIVE_INFINITY);
        for (let row = startPosition.row + 1; row < endPosition.row; row += 1)
          add(row, 0, Number.POSITIVE_INFINITY);
        add(endPosition.row, 0, endPosition.column);
      }
      // A string's children are the string: entering them re-adds what is already covered.
      return;
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  return mask;
}

function isMasked(mask: Mask, row: number, column: number): boolean {
  const ranges = mask.get(row);
  if (ranges === undefined) return false;
  return ranges.some(([from, to]) => column >= from && column < to);
}

/** The symbol as a whole identifier, so `foo` matches neither `foobar` nor the tail of `my_foo`. */
function symbolPattern(symbol: string): RegExp {
  const escaped = symbol.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`,
    "gu",
  );
}

/** The line with the symbol marked, trimmed and cut, so a hit is judged without opening the file. */
function contextLine(line: string, column: number, length: number): string {
  const trimmed = line.trim();
  const cut =
    trimmed.length > MAX_CONTEXT
      ? `${trimmed.slice(0, MAX_CONTEXT - 1)}…`
      : trimmed;
  const start = column - (line.length - line.trimStart().length);
  const from = Math.max(0, Math.min(start, cut.length));
  const to = Math.min(from + length, cut.length);
  return `${cut.slice(0, from)}«${cut.slice(from, to)}»${cut.slice(to)}`;
}

interface FileScan {
  readonly hits: readonly UsageHit[];
  readonly masked: boolean;
}

async function scanFile(
  root: string,
  path: string,
  symbol: string,
  pattern: RegExp,
  includeDeclaration: boolean,
): Promise<FileScan | undefined> {
  let text: string;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    // A file that cannot be read has no lines to report. The counts say what was read, so the
    // difference between "no hits" and "could not look" stays visible.
    return undefined;
  }

  const choice = grammarFor(path);
  const rules =
    choice.grammar === undefined ? undefined : rulesFor(choice.grammar);
  const kinds =
    choice.grammar === undefined ? undefined : MENTION_NODES[choice.grammar];
  const parser =
    choice.grammar === undefined ? undefined : await parserFor(choice.grammar);

  let mask: Mask = new Map();
  let declarations: readonly { name: string; startLine: number }[] = [];
  let masked = false;
  if (parser !== undefined && rules !== undefined && kinds !== undefined) {
    const tree = parser.parse(text);
    if (tree !== null) {
      mask = maskFor(
        tree.rootNode,
        new Set(kinds.comments),
        new Set(kinds.strings),
      );
      declarations = declarationsIn(tree.rootNode, rules, MAX_HITS_PER_FILE);
      masked = true;
    }
  }
  const prose = PROSE.has(choice.language.toLowerCase());

  const hits: UsageHit[] = [];
  for (const [row, line] of text.split("\n").entries()) {
    for (const match of line.matchAll(pattern)) {
      const declared = declarations.some(
        (declaration) =>
          declaration.name === symbol && declaration.startLine === row + 1,
      );
      const kind = declared
        ? "declaration"
        : prose || isMasked(mask, row, match.index)
          ? "mention"
          : "usage";
      if (kind === "declaration" && !includeDeclaration) continue;
      hits.push({
        path,
        line: row + 1,
        column: match.index + 1,
        kind,
        text: contextLine(line, match.index, symbol.length),
      });
      if (hits.length >= MAX_HITS_PER_FILE)
        return { hits, masked: masked || prose };
    }
  }
  return { hits, masked: masked || prose };
}

function answer(
  message: string,
  details: Partial<UsageDetails>,
  isError: boolean,
): UsageResult {
  return {
    content: [{ type: "text", text: message }],
    details: {
      kind: "usages",
      symbol: details.symbol ?? "",
      withheld: details.withheld ?? 0,
      hits: details.hits ?? [],
      includeDeclaration: details.includeDeclaration ?? false,
      scanned: details.scanned ?? 0,
      unscanned: details.unscanned ?? 0,
      unmasked: details.unmasked ?? [],
      ...(details.notice === undefined ? {} : { notice: details.notice }),
      limitation: LIMITATION,
    },
    isError,
  };
}

/** Group hits by path, markdown-shaped enough that pi renders it, one line per hit. */
function format(
  symbol: string,
  hits: readonly UsageHit[],
  scanned: number,
  withheld: number,
  notices: readonly string[],
): string {
  const files = new Set(hits.map((hit) => hit.path)).size;
  const lines = [
    ...notices,
    `${symbol}  ${String(hits.length)} hit${hits.length === 1 ? "" : "s"} in ${String(files)} of ${String(scanned)} files scanned${withheld === 0 ? "" : `, ${String(withheld)} not shown`}`,
  ];
  let path: string | undefined;
  const width = hits.reduce(
    (longest, hit) => Math.max(longest, hit.kind.length),
    "declaration".length,
  );
  for (const hit of hits) {
    if (hit.path !== path) {
      path = hit.path;
      lines.push("", hit.path);
    }
    lines.push(
      `  ${String(hit.line).padStart(5)}:${String(hit.column).padEnd(4)} ${hit.kind.padEnd(width)}  ${hit.text}`,
    );
  }
  if (hits.length === 0) lines.push("", "no hits");
  return lines.join("\n");
}

export async function findUsages(options: UsageOptions): Promise<UsageResult> {
  const symbol = options.symbol.trim();
  if (symbol === "")
    return answer("symbol must name one identifier to look for", {}, true);
  if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(symbol))
    return answer(
      `symbol must be one identifier, not ${JSON.stringify(symbol)}: a qualified name, a call or a path is not what a scan matches`,
      { symbol },
      true,
    );

  const includeDeclaration = options.includeDeclaration ?? false;
  let candidates: string[];
  try {
    candidates = listCandidateFiles(options.root);
  } catch (error) {
    return answer(
      `could not list this workspace's files: ${error instanceof Error ? error.message : String(error)}`,
      { symbol, includeDeclaration },
      true,
    );
  }

  const paths = candidates.filter(
    (path) => hasTextExtension(path) && !isCorpusExcluded(path),
  );
  const pattern = symbolPattern(symbol);
  const hits: UsageHit[] = [];
  const unmasked: string[] = [];
  let scanned = 0;
  let withheld = 0;

  for (const path of paths.slice(0, MAX_FILES)) {
    // Sequential on purpose: a parse per file, and thousands of concurrent ones would open the same
    // number of handles for an answer nobody reads faster than it is printed.
    // eslint-disable-next-line no-await-in-loop
    const scan = await scanFile(
      options.root,
      path,
      symbol,
      pattern,
      includeDeclaration,
    );
    if (scan === undefined) continue;
    scanned += 1;
    if (!scan.masked) unmasked.push(path);
    for (const hit of scan.hits) {
      if (hits.length >= MAX_HITS) withheld += 1;
      else hits.push(hit);
    }
  }

  const unscanned = Math.max(0, paths.length - MAX_FILES);
  const notices: string[] = [];
  if (unmasked.length > 0)
    notices.push(
      `no grammar for ${String(unmasked.length)} of the files scanned (${unmasked.slice(0, 3).join(", ")}${unmasked.length > 3 ? ", …" : ""}), so a hit in a comment or string there is reported as a usage — this is a lexical scan, ${LIMITATION}`,
    );
  if (unscanned > 0)
    notices.push(
      `only the first ${String(MAX_FILES)} of ${String(paths.length)} files were scanned`,
    );
  if (withheld > 0)
    notices.push(
      `${String(withheld)} further hit${withheld === 1 ? "" : "s"} not shown (cap ${String(MAX_HITS)})`,
    );

  return {
    content: [
      {
        type: "text",
        text: format(symbol, hits, scanned, withheld, notices),
      },
    ],
    details: {
      kind: "usages",
      symbol,
      withheld,
      hits,
      includeDeclaration,
      scanned,
      unscanned,
      unmasked,
      ...(notices.length === 0 ? {} : { notice: notices.join(" ") }),
      limitation: LIMITATION,
    },
    isError: false,
  };
}
