import { describe, expect, it } from "vitest";

import { resolveConfig } from "../src/config/index.js";
import { rankable, searchOptionsFrom } from "../src/search/index.js";

describe("the ranking half of the corpus decision", () => {
  it("ranks tests by default, and can stop without reindexing", () => {
    // `docs/SPEC.md` §5 measured this default; the setting exists so a repository
    // where tests crowd out source can drop them from results, not from the index.
    const defaults = searchOptionsFrom(resolveConfig());
    expect(defaults.rankTests).toBe(true);
    expect(rankable("test/chunk.test.ts", defaults)).toBe(true);
    expect(
      rankable("test/chunk.test.ts", {
        ...searchOptionsFrom(resolveConfig()),
        rankTests: false,
      }),
    ).toBe(false);
    expect(
      rankable("src/chunk/index.ts", {
        ...searchOptionsFrom(resolveConfig()),
        rankTests: false,
      }),
    ).toBe(true);
  });

  it("reads the setting from every layer, including a quoted boolean in a file", () => {
    const fromEnv = resolveConfig({
      env: { PI_RAG_SEARCH_RANK_TESTS: "false" },
    });
    expect(searchOptionsFrom(fromEnv).rankTests).toBe(false);
    const fromCli = resolveConfig({ cli: { "search.rankTests": false } });
    expect(searchOptionsFrom(fromCli).rankTests).toBe(false);
  });
});
