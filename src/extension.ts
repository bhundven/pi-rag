/**
 * The pi extension entry: the tool definitions and their registrations.
 *
 * This file is the only place that imports pi or TypeBox, and it is deliberately thin. Everything that
 * decides what a user sees lives in `search/semantic.ts` and `skeleton/index.ts`, which are tested
 * without pi; what this file adds is the two things only pi can supply:
 *
 * - **the schema** the model's arguments are validated against, so a wrong `k` is rejected before the
 *   tool runs and the model sees which bound it broke;
 * - **the workspace root**, from `ctx.cwd` rather than from a setting (§2: no machine in the defaults,
 *   and never ask for a path that can be derived).
 *
 * The definitions are exported as values so a unit test can assert one without a stand-in for pi;
 * whether pi *delivers* it is `npm run test:pi`'s question, and faking pi to answer that is the
 * mistake `docs/SPEC.md` §14 records.
 *
 * `typebox` and `@earendil-works/pi-coding-agent` are host-provided: pi maps those imports to its own
 * copies, so they are devDependencies for types and `peerDependencies` in the manifest — never
 * `dependencies`, which would install a second copy of pi's classes (pi's `docs/packages.md`).
 */
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { DEFAULT_K, MAX_K, semanticSearch } from "./search/semantic.js";
import { fileSkeleton, MAX_DEPTH } from "./skeleton/index.js";
import { findUsages } from "./usages/index.js";
import { wikiGraph, wikiLint } from "./wiki/index.js";

const PARAMETERS = Type.Object({
  query: Type.String({
    description:
      "What to find, in words: the behaviour or concept, not only an identifier",
  }),
  k: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_K,
      description: `How many results, 1–${MAX_K}. Default ${DEFAULT_K}.`,
    }),
  ),
  pathHints: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Only files under these workspace-relative prefixes, e.g. ["src/chunk"]. A prefix matches on a path segment, so "src" does not match "srcfoo".',
    }),
  ),
  languageHints: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Only these languages, by name or by extension: "typescript", "ts", "rust", "markdown".',
    }),
  ),
  fileExtensions: Type.Optional(
    Type.Array(Type.String(), {
      description: 'Only these extensions: "ts", ".ts", "md".',
    }),
  ),
});

export const searchSemanticTool: ToolDefinition<typeof PARAMETERS> = {
  name: "search_semantic",
  label: "Semantic search",
  description: [
    "Search this project by meaning: returns the file, line range and score for each match, and the results are scoped by path, language or file extension.",
    'Use it for a question about behaviour ("where is the index freshness check decided") rather than for an exact string you already know, which grep answers faster.',
    "It never blocks: with no embeddings endpoint configured it says so and suggests a plain search instead.",
  ].join(" "),
  promptSnippet:
    "Semantic code search: find code by meaning, scoped by path, language or extension",
  // pi appends these flat to the system prompt's rules, so each one has to name the tool or the model
  // cannot tell which tool "this" means.
  promptGuidelines: [
    "Use search_semantic when you know what the code does but not what it is called; use grep when you know the exact string.",
    "search_semantic never blocks: if it reports no endpoint or no index, fall back to grep instead of retrying it.",
    "search_semantic returns file:lines and a score — open the file at those lines rather than searching again.",
  ],
  parameters: PARAMETERS,
  execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
    const answer = await semanticSearch({
      root: ctx.cwd,
      query: params.query,
      ...(params.k === undefined ? {} : { k: params.k }),
      scope: {
        pathHints: params.pathHints ?? [],
        languageHints: params.languageHints ?? [],
        fileExtensions: params.fileExtensions ?? [],
      },
    });
    return {
      content: [...answer.content],
      details: answer.details,
      isError: answer.isError,
    };
  },
};

const SKELETON_PARAMETERS = Type.Object({
  path: Type.String({
    description:
      "The file to outline, workspace-relative or absolute — one file, not a directory",
  }),
  maxDepth: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_DEPTH,
      description: `How many nesting levels to show, 1–${MAX_DEPTH}. Omit for every level the parser finds.`,
    }),
  ),
});

export const getFileSkeletonTool: ToolDefinition<typeof SKELETON_PARAMETERS> = {
  name: "get_file_skeleton",
  label: "File skeleton",
  description: [
    "Outline one file: its declarations with the line range each occupies and none of their bodies.",
    "Use it before read on a file of a few hundred lines or more, to find the one function worth reading, and after a search result to see what else the file holds.",
    "It names the parser it used: when a language has no tree-sitter grammar the outline is regex-based and says so, which is weaker evidence that a declaration is missing.",
  ].join(" "),
  promptSnippet:
    "File outline: declarations with line ranges and no bodies, parsed by tree-sitter",
  // pi appends these flat to the system prompt's rules, so each one names the tool.
  promptGuidelines: [
    "get_file_skeleton before read on a large file: the outline names every declaration and its lines, so one read of a range replaces reading the file.",
    "get_file_skeleton reports the parser it used — with a regex outline, say so before concluding that a declaration is absent.",
    "get_file_skeleton outlines one file; use grep or search_semantic to find the file first.",
  ],
  parameters: SKELETON_PARAMETERS,
  execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
    const answer = await fileSkeleton({
      root: ctx.cwd,
      path: params.path,
      ...(params.maxDepth === undefined ? {} : { maxDepth: params.maxDepth }),
    });
    return {
      content: [...answer.content],
      details: answer.details,
      isError: answer.isError,
    };
  },
};

const USAGE_PARAMETERS = Type.Object({
  symbol: Type.String({
    description:
      'One identifier to find: "chunkWindow", not "chunkWindow()" or "config.chunk".',
  }),
  includeDeclaration: Type.Optional(
    Type.Boolean({
      description:
        "Also show the declaration's own line. Off by default, because where a symbol is used and where it is declared are two questions.",
    }),
  ),
});

export const findUsagesTool: ToolDefinition<typeof USAGE_PARAMETERS> = {
  name: "find_usages",
  label: "Find usages",
  description: [
    "Find where a symbol is read or written: file, line and column, with the line itself so a hit can be judged without opening the file.",
    "It reports a hit inside a comment or a string as a mention rather than a usage, and it skips the declaration unless asked for it.",
    "It is a lexical scan, so it matches the name rather than the binding: a shadowed local, an import binding and the exported symbol come back alike, and the answer says so.",
  ].join(" "),
  promptSnippet:
    "Where a symbol is used: every read and write with line, column and context",
  promptGuidelines: [
    "Use find_usages before renaming or changing a signature: it lists every place a symbol is read or written, which is what a rename breaks.",
    "find_usages matches the name, not the binding — with a parameter that shadows an exported name, use the declaration's file to tell them apart, and do not read the list as a call graph.",
    "find_usages reports a comment or string hit as a mention; a mention is documentation of the name, not a use of it.",
  ],
  parameters: USAGE_PARAMETERS,
  execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
    const answer = await findUsages({
      root: ctx.cwd,
      symbol: params.symbol,
      ...(params.includeDeclaration === undefined
        ? {}
        : { includeDeclaration: params.includeDeclaration }),
    });
    return {
      content: [...answer.content],
      details: answer.details,
      isError: answer.isError,
    };
  },
};

const NO_PARAMETERS = Type.Object({});

export const wikiGraphTool: ToolDefinition<typeof NO_PARAMETERS> = {
  name: "wiki_graph",
  label: "Wiki graph",
  description: [
    "Show the wiki in this workspace (`wiki/`) as a graph: every page with its title, how many pages link to it, how many it links to, and whether the catalogue reaches it.",
    "Use it to find the page worth reading, and to see which pages nothing points at.",
    "It reads only, and needs no index and no endpoint.",
  ].join(" "),
  promptSnippet:
    "Wiki pages with title, inbound and outbound links, and whether index.md catalogs each",
  promptGuidelines: [
    "Use wiki_graph to find the wiki page worth reading before opening pages one by one.",
    "wiki_graph reports a page as not catalogued when nothing links to it and the catalogue cannot reach it — treat those pages as suspect.",
    "wiki_graph reads wiki/ in this workspace; when it reports no wiki, there is nothing to read rather than a failure.",
  ],
  parameters: NO_PARAMETERS,
  execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
    const answer = wikiGraph({ root: ctx.cwd });
    return {
      content: [...answer.content],
      details: answer.details,
      isError: answer.isError,
    };
  },
};

export const wikiLintTool: ToolDefinition<typeof NO_PARAMETERS> = {
  name: "wiki_lint",
  label: "Wiki lint",
  description: [
    "Check the wiki in this workspace (`wiki/`): orphan pages, dangling links, pages the catalogue does not reach, frontmatter problems, and pages whose cited source changed after the page was reviewed.",
    "It names the page and the specific problem, and it never edits anything.",
    "Sources that are URLs cannot be compared with a commit, so they are listed as unverified instead of passing silently.",
  ].join(" "),
  promptSnippet:
    "Wiki problems: orphans, dangling links, uncatalogued pages, frontmatter, stale citations",
  promptGuidelines: [
    "Run wiki_lint after adding or editing a wiki page, before committing: it is cheaper than remembering which pages cite what.",
    "wiki_lint reports a page as stale when a cited source changed after the page's reviewed date; re-read that page or update the date rather than assuming the page is still true.",
    "wiki_lint lists URL sources as unverified — that is not a problem to fix, it is what could not be checked.",
  ],
  parameters: NO_PARAMETERS,
  execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
    const answer = wikiLint({ root: ctx.cwd });
    return {
      content: [...answer.content],
      details: answer.details,
      isError: answer.isError,
    };
  },
};

export default function piRag(pi: ExtensionAPI): void {
  pi.registerTool(searchSemanticTool);
  pi.registerTool(getFileSkeletonTool);
  pi.registerTool(findUsagesTool);
  pi.registerTool(wikiGraphTool);
  pi.registerTool(wikiLintTool);
}
