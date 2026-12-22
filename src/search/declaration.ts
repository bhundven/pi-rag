/**
 * "Does this chunk open a declaration?" — the fact a declaration boost ranks on (#25).
 *
 * The question is answered **once, at index time**, not per search: it is a property of the text, and the
 * store deliberately returns no text, so a retrieval-time check would either read files back (IO on the
 * interactive path) or guess from a path. The answer travels with the chunk as `declares`.
 *
 * The rule is deliberately shallow, and that is the interesting decision. A real answer is tree-sitter's
 * (#28) — it knows a `const` inside a function body from an exported one — but it is not built yet, and a
 * boost does not need to be right about every chunk: it needs to move *declaration chunks* up and
 * *non-declaration chunks* not. So this matches a declaration keyword at the **start of a line**, which is
 * where a declaration starts in every language the corpus holds, and it accepts the false positives that
 * come with that (a `const` inside a body, a `def` in a prose example) because the boost is multiplied into
 * a rank rather than deciding one.
 *
 * Measured, not assumed: `docs/SPEC.md` §5 keeps the boost only while it pays, and
 * `npm run bench:retrieval -- --compare-boost` is the run that says so. A classifier with no measurement
 * behind it is the kind of knob this project has already paid for once.
 */

/**
 * Declaration keywords, per language family the corpus indexes. `type`/`interface`/`enum`/`trait`/`impl`
 * are type declarations, which a question about a concept usually wants as much as a function.
 */
const DECLARATION =
  /^[ \t]*(?:(?:export|pub|public|private|protected|abstract|declare|static|async|default|unsafe|extern)\s+)*(?:function|class|interface|enum|struct|trait|impl|def|fn|type|const|let|var|module|namespace|record)\b/imu;

/** True when some line of the chunk begins with a declaration keyword. */
export function looksLikeDeclaration(text: string): boolean {
  return DECLARATION.test(text);
}
