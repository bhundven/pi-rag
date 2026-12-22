import { describe, expect, it } from "vitest";

import { searchSemanticTool } from "../src/extension.js";

/**
 * The definition pi validates arguments against, asserted without a stand-in for pi.
 *
 * The definition is exported as a value on purpose: a unit test can then check the schema and the
 * prompt text, while whether pi *delivers* the tool is `npm run test:pi`'s question (#33). A fake
 * `ExtensionAPI` here would test the fake — the mistake `docs/SPEC.md` §14 records, where a fake
 * context with no session manager passed 900 tests while the real system wrote a block twice.
 */

// `ToolDefinition<typeof PARAMETERS>` keeps the schema's own type, so these reads need no assertion
// and a renamed or retyped argument breaks the test at compile time.
const properties = searchSemanticTool.parameters.properties;
const required = searchSemanticTool.parameters.required;

describe("the search_semantic tool definition", () => {
  it("takes a query, a bounded k, and the three scope hints", () => {
    expect(searchSemanticTool.name).toBe("search_semantic");
    expect(Object.keys(properties)).toEqual([
      "query",
      "k",
      "pathHints",
      "languageHints",
      "fileExtensions",
    ]);
    // Only the query is required: a search with no scope is the common case.
    expect(required).toEqual(["query"]);
    expect(properties.query.type).toBe("string");
    expect(properties.pathHints.type).toBe("array");
    expect(properties.languageHints.type).toBe("array");
    expect(properties.fileExtensions.type).toBe("array");
  });

  it("bounds k in the schema, so a wrong one is rejected before the tool runs", () => {
    // `semanticSearch` checks the same bounds again for a caller that is not pi; the schema is what
    // makes the model's mistake cheap, and the code is what keeps a library caller honest.
    expect(properties.k).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 50,
    });
  });

  it("tells the model when to reach for it, and that it never blocks", () => {
    // pi appends guideline bullets flat, with no tool-name prefix, so every line must name the tool.
    expect(searchSemanticTool.promptGuidelines).not.toBeUndefined();
    for (const line of searchSemanticTool.promptGuidelines ?? [])
      expect(line).toContain("search_semantic");
    expect(searchSemanticTool.description).toContain("line range and score");
    expect(searchSemanticTool.description).toContain("grep");
  });

  it("has an execute the registration can hand to pi", () => {
    expect(typeof searchSemanticTool.execute).toBe("function");
  });
});
