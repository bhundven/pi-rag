/**
 * The outline a file gets when this build has no grammar for its language (#28).
 *
 * A fallback is only acceptable when it is **loud**: the tool says the outline is regex-based and names
 * the language, because returning "no declarations" for a Markdown or JSON file is indistinguishable
 * from a file that has none — the exact defect `docs/SPEC.md` §4 records from the previous iteration.
 *
 * Three shapes, chosen by extension rather than guessed per line, so a prose line starting `Note:` in a
 * document is not reported as a key:
 *
 * - headings — Markdown (and MDX), where the outline a reader wants is its `#` levels;
 * - keys — JSON and YAML, where it is the top-level structure;
 * - declaration keywords — anything else, which is the shallow rule `../search/declaration.ts` already
 *   uses for the declaration boost, with the name captured so the line is worth reading.
 *
 * The keyword rule is deliberately not shared with `../search/declaration.ts`: that one answers a yes/no
 * question per chunk and is tuned for a ranking multiplier, while this one has to produce a name. They
 * may converge when [#105](https://github.com/bhundven/pi-rag/issues/105) replaces the boost's shallow
 * test with this parse; until then two readers, two needs.
 */
import type { Declaration } from "./outline.js";

/** Which rough outline a file gets. Named by what it lists, not by a language. */
export type FallbackFlavor = "headings" | "keys" | "code";

const MAX_NAME = 100;

/** The flavor for a path, from its extension. */
export function flavorOf(path: string): FallbackFlavor {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "md" || extension === "mdx" || extension === "markdown")
    return "headings";
  if (
    extension === "json" ||
    extension === "jsonc" ||
    extension === "yaml" ||
    extension === "yml"
  )
    return "keys";
  return "code";
}

// Each pattern keeps at most one unbounded whitespace run between two literals, because two
// overlapping runs are the polynomial-ReDoS shape CodeQL flags: `[ \t]*` followed by `\s+` can each
// consume the same tab. Indentation is therefore taken by `indentOf` and the pattern is matched against
// the rest of the line, and a closing `##` is stripped in code rather than by a third run.
const HEADING = /^(#{1,6})[ \t]+(\S.*)$/u;
const KEY = /^([ \t]*)(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$.-]*)):/u;
const KEYWORD =
  /^(?:(?:public|private|protected|internal|declare|abstract|export|default|static|async|final|unsafe|extern)[ \t]+)*(function|method|class|interface|enum|struct|trait|impl|def|fn|type|module|namespace|record|object|val|const|let|var|fun|proc|sub)[ \t]+([A-Za-z_$][\w$.]*)/u;

/** How far a line is indented, in characters. */
function indentOf(line: string): number {
  let index = 0;
  while (line[index] === " " || line[index] === "\t") index += 1;
  return index;
}

/** What a flavor lists, for the sentence a user reads. */
export const FLAVOR_DESCRIPTION: Readonly<Record<FallbackFlavor, string>> = {
  headings: "headings only",
  keys: "top-level keys only",
  code: "lines that begin with a declaration keyword",
};

function clean(text: string): string | undefined {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed === "") return undefined;
  return collapsed.length > MAX_NAME
    ? `${collapsed.slice(0, MAX_NAME - 1)}…`
    : collapsed;
}

/**
 * The declarations a regex can see, in line order, up to `limit`.
 *
 * Entries carry the line they were found on as both ends of their range: a regex knows where a
 * declaration starts and nothing about where it ends, and inventing an end would be worse than saying
 * "this line".
 */
export function regexOutline(
  text: string,
  flavor: FallbackFlavor,
  limit = Number.POSITIVE_INFINITY,
): Declaration[] {
  const lines = text.split("\n");
  if (flavor === "keys") return keysOutline(lines, limit);
  const found: Declaration[] = [];
  for (
    let index = 0;
    index < lines.length && found.length < limit;
    index += 1
  ) {
    const line = lines[index] ?? "";
    const entry = flavor === "headings" ? headingOf(line) : keywordOf(line);
    if (entry === undefined) continue;
    found.push({ ...entry, startLine: index + 1, endLine: index + 1 });
  }
  return found;
}

function headingOf(
  line: string,
): { name: string; kind: string; depth: number } | undefined {
  const match = HEADING.exec(line);
  if (match === null) return undefined;
  const level = match[1]?.length ?? 1;
  const name = clean(stripClosingHashes(match[2] ?? ""));
  if (name === undefined) return undefined;
  return { name, kind: `h${String(level)}`, depth: level - 1 };
}

/**
 * `## Title ##` closes with hashes; a `#` that belongs to the text (`## C#`) does not.
 *
 * Done with string operations rather than a pattern, because the two whitespace runs a regex would need
 * on either side of the hashes are the shape CodeQL reports as polynomial.
 */
function stripClosingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end === text.length || end === 0) return text;
  const before = text.slice(0, end);
  const last = before[before.length - 1];
  return last === " " || last === "\t" ? before.trimEnd() : text;
}

function keywordOf(
  line: string,
): { name: string; kind: string; depth: number } | undefined {
  const match = KEYWORD.exec(line.slice(indentOf(line)));
  if (match === null) return undefined;
  const name = clean(match[2] ?? "");
  if (name === undefined) return undefined;
  return { name, kind: match[1] ?? "declaration", depth: 0 };
}

/**
 * Data keys, with depth measured from the file's own shallowest key.
 *
 * A formatted JSON file starts its top-level keys at two spaces and a YAML file at none, and both mean
 * "top level". Measuring from the shallowest match is what makes one rule answer for both without a
 * per-format guess.
 */
function keysOutline(lines: readonly string[], limit: number): Declaration[] {
  const matches: { name: string; indent: number; line: number }[] = [];
  let base = Number.POSITIVE_INFINITY;
  for (
    let index = 0;
    index < lines.length && matches.length < limit;
    index += 1
  ) {
    const match = KEY.exec(lines[index] ?? "");
    if (match === null) continue;
    const name = clean(match[2] ?? match[3] ?? match[4] ?? "");
    if (name === undefined) continue;
    const indent = match[1]?.length ?? 0;
    base = Math.min(base, indent);
    matches.push({ name, indent, line: index + 1 });
  }
  if (!Number.isFinite(base)) return [];
  return matches.map((match) => ({
    name: match.name,
    kind: "key",
    depth: Math.min(Math.floor((match.indent - base) / 2), 5),
    startLine: match.line,
    endLine: match.line,
  }));
}
