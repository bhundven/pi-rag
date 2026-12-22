import { describe, expect, it } from "vitest";

import {
  findUsagesTool,
  getFileSkeletonTool,
  searchSemanticTool,
  wikiGraphTool,
  wikiLintTool,
} from "../src/extension.js";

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

const skeletonProperties = getFileSkeletonTool.parameters.properties;
const skeletonRequired = getFileSkeletonTool.parameters.required;

describe("the get_file_skeleton tool definition", () => {
  it("takes one file and an optional depth limit", () => {
    expect(getFileSkeletonTool.name).toBe("get_file_skeleton");
    expect(Object.keys(skeletonProperties)).toEqual(["path", "maxDepth"]);
    // A directory is not a file, so `path` is the only required argument.
    expect(skeletonRequired).toEqual(["path"]);
    expect(skeletonProperties.path.type).toBe("string");
    expect(skeletonProperties.maxDepth).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 6,
    });
  });

  it("says what it returns, and that a regex outline is weaker evidence", () => {
    // The defect #28 exists to prevent: a user concluding "this declaration is absent" from an outline
    // the parser never produced. The description has to carry that, because it is what the model reads
    // before deciding how much a result proves.
    expect(getFileSkeletonTool.description).toContain("none of their bodies");
    expect(getFileSkeletonTool.description).toContain("regex-based");
    expect(getFileSkeletonTool.promptSnippet).toContain("line ranges");
  });

  it("tells the model when to reach for it, in lines that name the tool", () => {
    for (const line of getFileSkeletonTool.promptGuidelines ?? [])
      expect(line).toContain("get_file_skeleton");
    expect(getFileSkeletonTool.promptGuidelines?.join(" ")).toContain("read");
  });

  it("has an execute the registration can hand to pi", () => {
    expect(typeof getFileSkeletonTool.execute).toBe("function");
  });
});

const usageProperties = findUsagesTool.parameters.properties;
const usageRequired = findUsagesTool.parameters.required;

describe("the find_usages tool definition", () => {
  it("takes one identifier and an optional declaration", () => {
    expect(findUsagesTool.name).toBe("find_usages");
    expect(Object.keys(usageProperties)).toEqual([
      "symbol",
      "includeDeclaration",
    ]);
    expect(usageRequired).toEqual(["symbol"]);
  });

  it("says what it returns, and that the scan is lexical", () => {
    // The defect the spike measured: a caller reading the list as a call graph. The description has to
    // carry that, because it is what the model reads before deciding how much the answer proves.
    expect(findUsagesTool.description).toContain("line and column");
    expect(findUsagesTool.description).toContain(
      "matches the name rather than the binding",
    );
    expect(findUsagesTool.promptSnippet).toContain("read and write");
  });

  it("tells the model when to reach for it, in lines that name the tool", () => {
    for (const line of findUsagesTool.promptGuidelines ?? [])
      expect(line).toContain("find_usages");
    expect(findUsagesTool.promptGuidelines?.join(" ")).toContain("renaming");
  });

  it("has an execute the registration can hand to pi", () => {
    expect(typeof findUsagesTool.execute).toBe("function");
  });
});

describe("the wiki tools", () => {
  it("take no arguments, because the wiki directory is derived", () => {
    for (const tool of [wikiGraphTool, wikiLintTool]) {
      expect(Object.keys(tool.parameters.properties)).toEqual([]);
      expect(tool.parameters.required ?? []).toEqual([]);
    }
  });

  it("read only, and say what each reports", () => {
    expect(wikiGraphTool.name).toBe("wiki_graph");
    expect(wikiLintTool.name).toBe("wiki_lint");
    expect(wikiGraphTool.description).toContain(
      "whether the catalogue reaches it",
    );
    expect(wikiLintTool.description).toContain("never edits");
    // The check the issue exists for has to be in the model's reading, not only in the code.
    expect(wikiLintTool.description).toContain(
      "changed after the page was reviewed",
    );
  });

  it("carry guidelines that name the tool they belong to", () => {
    for (const tool of [wikiGraphTool, wikiLintTool])
      for (const line of tool.promptGuidelines ?? [])
        expect(line).toContain(tool.name);
  });
});
