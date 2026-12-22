/**
 * The pi extension entry: one tool definition and one registration.
 *
 * This file is the only place that imports pi or TypeBox, and it is deliberately thin. Everything that
 * decides what a user sees lives in `search/semantic.ts`, which is tested without pi; what this file
 * adds is the two things only pi can supply:
 *
 * - **the schema** the model's arguments are validated against, so a wrong `k` is rejected before the
 *   tool runs and the model sees which bound it broke;
 * - **the workspace root**, from `ctx.cwd` rather than from a setting (§2: no machine in the defaults,
 *   and never ask for a path that can be derived).
 *
 * The definition is exported as a value so a unit test can assert it without a stand-in for pi;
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

export default function piRag(pi: ExtensionAPI): void {
  pi.registerTool(searchSemanticTool);
}
