/// <reference types="node" />
/**
 * `npm run lint:wiki` — the workspace wiki's own check, in the gate.
 *
 * A tool nobody runs is a tool that reports nothing, and the wiki's whole purpose is that staleness is
 * detected instead of remembered. This runs `wikiLint` over the workspace and exits non-zero when it
 * finds a problem, so a page that has outlived its sources fails a run rather than misleading a reader.
 *
 * A missing wiki is not a failure: the sentence `wikiLint` prints says there is nothing to read, and a
 * workspace that keeps no wiki is a choice rather than an error.
 */
import { wikiLint } from "../dist/wiki/index.js";

const result = wikiLint({ root: process.cwd() });
process.stdout.write(
  `${result.content.map((block) => block.text).join("\n")}\n`,
);
process.exit(result.details.problems.length === 0 ? 0 : 1);
