/**
 * The wiki in a workspace: pages under `wiki/`, `index.md` cataloguing them, and two read-only checks
 * over that structure (#26, build order step 12).
 *
 * **A wiki here is not GitHub's wiki tab.** That is a page tree GitHub hosts, with no index and no lint,
 * and the spec decides to disable it unless it is used (§11, #37). A wiki this module reads is a
 * directory of Markdown files, so a page is a diff a reviewer sees, and staleness is something a check
 * reports rather than something a reader remembers. Neither tool writes: `wiki_graph` says what the page
 * set looks like, `wiki_lint` says what is wrong with it.
 *
 * ## The format, which had to be decided before either tool could exist
 *
 * - **Pages live under `wiki/`**, at any depth. A relative link between pages is a page link.
 * - **`wiki/index.md` is the catalogue.** A page no other page links to is reported as an orphan only
 *   when the catalogue does not list it either: the index is the entry point, so a page reachable from
 *   it is reachable.
 * - **Frontmatter is line-based, not YAML.** The repository sits at its three-runtime-dependency limit
 *   and a YAML parser is not worth a fourth, so the accepted shape is `key: value` and `key:` followed
 *   by `  - item` lines, between two `---` fences. Anything richer is rejected by name rather than
 *   guessed at, which is the failure mode §4 calls the most expensive kind.
 * - **`sources` says what the page rests on**, and `reviewed` says when that was last checked against
 *   them. `wiki_lint`'s staleness check is exactly this pair: a source whose last commit is newer than
 *   `reviewed` means the page may assert something the code no longer does.
 *
 * ## External sources are marked, not silently skipped
 *
 * A page resting on `docs.github.com` cannot be checked against a commit. `sources` entries that are
 * URLs are therefore reported per page as **unverified**, once, rather than passing as if they had been
 * checked. A check that silently skips half its inputs is the gap this project keeps filing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** The wiki directory, relative to the workspace root. Derived, never asked for. */
export const WIKI_DIR = "wiki";

/** The catalogue page, relative to the wiki directory. */
export const INDEX_PAGE = "index.md";

/** Pages read in one call. A wiki is hand-written, so this is a guard, not a limit anyone meets. */
export const MAX_PAGES = 500;

/** Fields frontmatter may carry. An unknown key is a problem rather than a silent pass. */
const FIELDS = new Set(["title", "sources", "reviewed"]);

export interface WikiPage {
  /** Path relative to the workspace root, e.g. `wiki/index.md`. */
  readonly path: string;
  readonly title: string | undefined;
  readonly sources: readonly string[];
  readonly reviewed: string | undefined;
  /** Pages this one links to, relative to the wiki directory. */
  readonly links: readonly string[];
  readonly inbound: number;
  /** Reachable from `index.md`, directly or through another page. */
  readonly catalogued: boolean;
}

export interface WikiGraphDetails {
  readonly kind: "wiki-graph";
  readonly pages: readonly WikiPage[];
  /** Every page with no inbound link and no catalogue path. */
  readonly orphans: readonly string[];
}

export interface WikiLintDetails {
  readonly kind: "wiki-lint";
  readonly problems: readonly WikiProblem[];
  /** Sources that are URLs, so no commit can be compared with them. */
  readonly unverified: readonly string[];
  readonly pages: number;
}

export interface WikiProblem {
  readonly path: string;
  readonly problem:
    | "orphan"
    | "dangling-link"
    | "uncatalogued"
    | "frontmatter"
    | "unknown-source"
    | "stale";
  readonly detail: string;
}

export interface WikiResult<T> {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly details: T;
  readonly isError: boolean;
}

export interface WikiOptions {
  readonly root: string;
  /** Only for tests; a workspace's wiki is always `wiki/` (§2: never ask for what can be derived). */
  readonly wikiDir?: string;
}

interface Frontmatter {
  readonly title: string | undefined;
  readonly sources: readonly string[];
  readonly reviewed: string | undefined;
  readonly problems: readonly string[];
  readonly body: string;
}

/** `---`-fenced, `key: value` and `key:` + `  - item`. Nothing nested, nothing quoted, nothing guessed. */
function parseFrontmatter(text: string): Frontmatter {
  const problems: string[] = [];
  if (!text.startsWith("---\n"))
    return {
      title: undefined,
      sources: [],
      reviewed: undefined,
      problems: ["has no frontmatter, so it names no title and no sources"],
      body: text,
    };

  const close = text.indexOf("\n---", 3);
  if (close === -1)
    return {
      title: undefined,
      sources: [],
      reviewed: undefined,
      problems: ["frontmatter is not closed with a `---` line"],
      body: text,
    };

  const lines = text.slice(3, close).split("\n");
  const body = text.slice(text.indexOf("\n", close + 1) + 1);
  let title: string | undefined;
  let reviewed: string | undefined;
  const sources: string[] = [];
  let list: string[] | undefined;

  for (const line of lines) {
    if (line.trim() === "") continue;
    const item = /^\s+-\s+(.+)$/u.exec(line);
    if (item !== null) {
      if (list === undefined) {
        problems.push(`a list item (${item[1]}) follows no key`);
        continue;
      }
      list.push(item[1]?.trim() ?? "");
      continue;
    }
    const pair = /^([a-z]+):\s*(.*)$/u.exec(line);
    if (pair === null) {
      problems.push(
        `\`${line}\` is not \`key: value\` or a \`- item\` under a key`,
      );
      list = undefined;
      continue;
    }
    const key = pair[1] ?? "";
    const value = (pair[2] ?? "").trim();
    if (!FIELDS.has(key)) {
      problems.push(
        `\`${key}\` is not a known field (${[...FIELDS].join(", ")})`,
      );
      list = undefined;
      continue;
    }
    if (key === "title") title = value === "" ? undefined : value;
    else if (key === "reviewed") reviewed = value === "" ? undefined : value;
    else {
      list = sources;
      if (value !== "") sources.push(value);
    }
    if (key !== "sources") list = undefined;
  }

  if (title === undefined) problems.push("has no `title`");
  if (reviewed === undefined) problems.push("has no `reviewed` date");
  else if (!/^\d{4}-\d{2}-\d{2}$/u.test(reviewed))
    problems.push(`\`reviewed\` is not a YYYY-MM-DD date: ${reviewed}`);
  if (sources.length === 0)
    problems.push("has no `sources`, so nothing can be checked for staleness");

  return { title, sources, reviewed, problems, body };
}

/** Local page links only: `[text](page.md)`. A URL is not an edge in this graph. */
function linksIn(body: string): string[] {
  const found: string[] = [];
  for (const match of body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) {
    const target = match[1] ?? "";
    if (/^[a-z]+:/iu.test(target) || target.startsWith("#")) continue;
    const path = target.split("#")[0] ?? "";
    if (!path.endsWith(".md")) continue;
    found.push(posix.normalize(path));
  }
  return found;
}

/** Every `.md` under the wiki directory, relative to it and sorted. */
function pagePaths(wikiRoot: string): string[] {
  const pages: string[] = [];
  const walk = (relative: string): void => {
    if (pages.length >= MAX_PAGES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(join(wikiRoot, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.toSorted((left, right) =>
      left.name < right.name ? -1 : 1,
    )) {
      if (pages.length >= MAX_PAGES) return;
      const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile() && entry.name.endsWith(".md")) pages.push(next);
    }
  };
  walk("");
  return pages;
}

interface Reader {
  readonly root: string;
  readonly wikiDir: string;
  readonly paths: readonly string[];
  readonly parsed: ReadonlyMap<string, Frontmatter>;
}

function readWiki(options: WikiOptions): Reader | string {
  const wikiDir = options.wikiDir ?? WIKI_DIR;
  const wikiRoot = join(options.root, wikiDir);
  if (!existsSync(wikiRoot) || !statSync(wikiRoot).isDirectory())
    return `no wiki at ${wikiDir}/: nothing to read. A wiki is pages in a directory with an ${INDEX_PAGE} cataloguing them.`;
  const paths = pagePaths(wikiRoot);
  if (paths.length === 0)
    return `${wikiDir}/ holds no .md pages: nothing to read.`;
  const parsed = new Map<string, Frontmatter>();
  for (const path of paths)
    parsed.set(
      path,
      parseFrontmatter(readFileSync(join(wikiRoot, path), "utf8")),
    );
  return { root: options.root, wikiDir, paths, parsed };
}

/**
 * The catalogue closure: `index.md` plus everything reachable from it through page links.
 *
 * Reachability rather than "listed in index.md", because a catalogue that lists one hub page linking
 * to the rest is a normal shape, and calling those pages uncatalogued would be wrong.
 */
function catalogue(reader: Reader): Set<string> {
  const reached = new Set<string>();
  const queue = [INDEX_PAGE];
  while (queue.length > 0) {
    const path = queue.pop() ?? "";
    if (reached.has(path) || !reader.parsed.has(path)) continue;
    reached.add(path);
    for (const link of linksIn(reader.parsed.get(path)?.body ?? ""))
      queue.push(link);
  }
  return reached;
}

function build(options: WikiOptions): Reader | string {
  return readWiki(options);
}

/** Where a page is read or written, and whether the catalogue reaches it. */
export function wikiGraph(options: WikiOptions): WikiResult<WikiGraphDetails> {
  const reader = build(options);
  if (typeof reader === "string")
    return {
      content: [{ type: "text", text: reader }],
      details: { kind: "wiki-graph", pages: [], orphans: [] },
      isError: false,
    };

  const reached = catalogue(reader);
  const inbound = new Map<string, number>();
  for (const path of reader.paths) {
    for (const link of linksIn(reader.parsed.get(path)?.body ?? ""))
      inbound.set(link, (inbound.get(link) ?? 0) + 1);
  }

  const pages: WikiPage[] = reader.paths.map((path) => {
    const page = reader.parsed.get(path);
    return {
      path: `${reader.wikiDir}/${path}`,
      title: page?.title,
      sources: page?.sources ?? [],
      reviewed: page?.reviewed,
      links: linksIn(page?.body ?? ""),
      inbound: inbound.get(path) ?? 0,
      catalogued: reached.has(path),
    };
  });
  const orphans = pages
    .filter((page) => !page.catalogued && page.inbound === 0)
    .map((page) => page.path);

  const lines = [
    `${String(pages.length)} page${pages.length === 1 ? "" : "s"} in ${reader.wikiDir}/`,
    "",
    "page  title  in  out  catalogued",
  ];
  for (const page of pages)
    lines.push(
      `${page.path}  ${page.title ?? "(no title)"}  ${String(page.inbound)}  ${String(page.links.length)}  ${page.catalogued ? "yes" : "no"}`,
    );
  if (orphans.length > 0) lines.push("", `orphans: ${orphans.join(", ")}`);

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: { kind: "wiki-graph", pages, orphans },
    isError: false,
  };
}

/** The last commit that touched a repository-relative path, as an ISO timestamp. */
function lastCommit(root: string, path: string): string | undefined {
  try {
    const out = execFileSync(
      "git",
      ["-C", root, "log", "-1", "--format=%cI", "--", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//iu;

/** Orphans, dangling links, uncatalogued pages, frontmatter problems, and pages resting on changed sources. */
export function wikiLint(options: WikiOptions): WikiResult<WikiLintDetails> {
  const reader = build(options);
  if (typeof reader === "string")
    return {
      content: [{ type: "text", text: reader }],
      details: { kind: "wiki-lint", problems: [], unverified: [], pages: 0 },
      isError: false,
    };

  const reached = catalogue(reader);
  const problems: WikiProblem[] = [];
  const unverified: string[] = [];

  for (const path of reader.paths) {
    const page = reader.parsed.get(path);
    if (page === undefined) continue;
    const shown = `${reader.wikiDir}/${path}`;

    for (const problem of page.problems)
      problems.push({ path: shown, problem: "frontmatter", detail: problem });

    for (const link of linksIn(page.body))
      if (!reader.parsed.has(link))
        problems.push({
          path: shown,
          problem: "dangling-link",
          detail: `${link} is not a page`,
        });

    const inbound = reader.paths.filter(
      (other) =>
        other !== path &&
        linksIn(reader.parsed.get(other)?.body ?? "").includes(path),
    );
    if (inbound.length === 0 && !reached.has(path))
      problems.push({
        path: shown,
        problem: path === INDEX_PAGE ? "uncatalogued" : "orphan",
        detail:
          path === INDEX_PAGE
            ? `${INDEX_PAGE} is the catalogue and nothing reaches it`
            : `no page links here and the catalogue does not reach it`,
      });
    else if (!reached.has(path))
      problems.push({
        path: shown,
        problem: "uncatalogued",
        detail: `linked from ${inbound.join(", ")} but not reachable from ${INDEX_PAGE}`,
      });

    for (const source of page.sources) {
      if (URL_LIKE.test(source)) {
        unverified.push(`${shown} → ${source}`);
        continue;
      }
      if (!existsSync(join(reader.root, source))) {
        problems.push({
          path: shown,
          problem: "unknown-source",
          detail: `${source} is neither a URL nor a file in this workspace`,
        });
        continue;
      }
      const changed = lastCommit(reader.root, source);
      if (changed === undefined || page.reviewed === undefined) continue;
      if (changed.slice(0, 10) > page.reviewed)
        problems.push({
          path: shown,
          problem: "stale",
          detail: `${source} changed on ${changed.slice(0, 10)}, after the page was reviewed on ${page.reviewed}`,
        });
    }
  }

  problems.sort((left, right) =>
    left.path === right.path
      ? left.problem < right.problem
        ? -1
        : 1
      : left.path < right.path
        ? -1
        : 1,
  );

  const lines: string[] = [];
  if (problems.length === 0)
    lines.push(`${String(reader.paths.length)} pages, no problems`);
  else {
    lines.push(
      `${String(problems.length)} problem${problems.length === 1 ? "" : "s"} in ${String(reader.paths.length)} pages`,
      "",
    );
    for (const problem of problems)
      lines.push(`${problem.path}: ${problem.problem}: ${problem.detail}`);
  }
  if (unverified.length > 0)
    lines.push(
      "",
      `${String(unverified.length)} source${unverified.length === 1 ? "" : "s"} are URLs, so staleness cannot be checked against a commit:`,
      ...unverified.map((entry) => `  ${entry}`),
    );

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      kind: "wiki-lint",
      problems,
      unverified,
      pages: reader.paths.length,
    },
    isError: false,
  };
}
