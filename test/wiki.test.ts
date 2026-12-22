import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { wikiGraph, wikiLint } from "../src/wiki/index.js";

/**
 * `wiki_graph` and `wiki_lint` (#26), tested against a real directory because the subject is a file
 * layout. Staleness needs real commits, so a workspace here is a git repository with dated commits
 * rather than a stubbed clock: the check compares a source's last commit with the page's `reviewed`
 * date, and a fake would prove the fake.
 */
function workspace(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-rag-wiki-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
    git("add", path);
    git("commit", "-m", `add ${path}`);
  }
  return root;
}

const PAGE = (
  title: string,
  sources: string[],
  reviewed: string,
  body: string,
) =>
  [
    "---",
    `title: ${title}`,
    ...(sources.length === 0
      ? []
      : ["sources:", ...sources.map((s) => `  - ${s}`)]),
    `reviewed: ${reviewed}`,
    "---",
    "",
    body,
    "",
  ].join("\n");

function problems(result: ReturnType<typeof wikiLint>): string[] {
  return result.details.problems.map(
    (entry) => `${entry.path.split("/").at(-1)}: ${entry.problem}`,
  );
}

describe("wiki_lint", () => {
  it("reports an orphan: a page nothing links to and the catalogue cannot reach", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "See [One](one.md).",
      ),
      "wiki/one.md": PAGE("One", ["src/a.ts"], "2099-01-01", "No links out."),
      "wiki/stray.md": PAGE(
        "Stray",
        ["src/a.ts"],
        "2099-01-01",
        "Nothing links here.",
      ),
    });

    const result = wikiLint({ root });

    expect(problems(result)).toEqual(["stray.md: orphan"]);
  });

  it("reports a dangling link", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "See [Gone](gone.md).",
      ),
    });

    const result = wikiLint({ root });

    expect(problems(result)).toContain("index.md: dangling-link");
    expect(result.content[0]?.text).toContain("gone.md is not a page");
  });

  it("reports a page whose cited source changed after it was reviewed", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2020-01-01",
        "Describes a.",
      ),
    });

    const result = wikiLint({ root });

    // The source's commit is today; the page claims it was reviewed in 2020.
    expect(problems(result)).toEqual(["index.md: stale"]);
    expect(result.content[0]?.text).toContain(
      "after the page was reviewed on 2020-01-01",
    );
  });

  it("does not call a page stale when it was reviewed after the source changed", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "Describes a.",
      ),
    });

    expect(problems(wikiLint({ root }))).toEqual([]);
  });

  it("reports a page the catalogue cannot reach even though something links to it", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "See [One](one.md).",
      ),
      "wiki/one.md": PAGE(
        "One",
        ["src/a.ts"],
        "2099-01-01",
        "See [Two](two.md).",
      ),
      "wiki/two.md": PAGE("Two", ["src/a.ts"], "2099-01-01", "No links out."),
      "wiki/aside.md": PAGE(
        "Aside",
        ["src/a.ts"],
        "2099-01-01",
        "[Two](two.md) and [One](one.md).",
      ),
    });

    // aside.md links outward, so two.md has two inbound links; reaching the index is what is missing
    // for aside.md, which nothing links to.
    const found = problems(wikiLint({ root }));
    expect(found).toEqual(["aside.md: orphan"]);
  });

  it("reports frontmatter problems by name instead of passing them", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md":
        "---\ntitle: Index\nreviewed: soon\ncolour: blue\n---\n\nNo sources.\n",
    });

    const found = problems(wikiLint({ root }));

    expect(found).toContain("index.md: frontmatter");
    const text = wikiLint({ root }).content[0]?.text ?? "";
    expect(text).toContain(
      "`colour` is not a known field (title, sources, reviewed)",
    );
    expect(text).toContain("`reviewed` is not a YYYY-MM-DD date: soon");
    expect(text).toContain("has no `sources`");
  });

  it("lists URL sources as unverified rather than checking them", () => {
    const root = workspace({
      "wiki/index.md": PAGE(
        "Index",
        ["https://docs.github.com/en/issues", "src/a.ts"],
        "2099-01-01",
        "External.",
      ),
      "src/a.ts": "export const a = 1;\n",
    });

    const result = wikiLint({ root });

    expect(result.details.unverified).toEqual([
      "wiki/index.md → https://docs.github.com/en/issues",
    ]);
    expect(result.content[0]?.text).toContain(
      "staleness cannot be checked against a commit",
    );
  });

  it("reports a source that is neither a URL nor a file", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/gone.ts"],
        "2099-01-01",
        "Describes nothing.",
      ),
    });

    expect(problems(wikiLint({ root }))).toEqual(["index.md: unknown-source"]);
  });

  it("says there is no wiki in one sentence, without a stack trace", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rag-wiki-empty-"));

    const result = wikiLint({ root });

    expect(result.isError).toBe(false);
    expect(result.content[0]?.text).toBe(
      "no wiki at wiki/: nothing to read. A wiki is pages in a directory with an index.md cataloguing them.",
    );
  });
});

describe("wiki_graph", () => {
  it("counts inbound and outbound links and whether the catalogue reaches a page", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "See [One](one.md).",
      ),
      "wiki/one.md": PAGE(
        "One",
        ["src/a.ts"],
        "2099-01-01",
        "See [Two](two.md).",
      ),
      "wiki/two.md": PAGE("Two", ["src/a.ts"], "2099-01-01", "No links out."),
    });

    const result = wikiGraph({ root });
    const byPath = new Map(
      result.details.pages.map((page) => [page.path, page]),
    );

    expect(byPath.get("wiki/index.md")?.inbound).toBe(0);
    expect(byPath.get("wiki/index.md")?.links).toEqual(["one.md"]);
    expect(byPath.get("wiki/one.md")?.inbound).toBe(1);
    expect(byPath.get("wiki/two.md")?.inbound).toBe(1);
    expect(byPath.get("wiki/two.md")?.catalogued).toBe(true);
    expect(result.details.orphans).toEqual([]);
  });

  it("does not count a URL as a page link", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "[Docs](https://docs.github.com/en) and [One](one.md).",
      ),
      "wiki/one.md": PAGE("One", ["src/a.ts"], "2099-01-01", "No links out."),
    });

    const result = wikiGraph({ root });

    expect(result.details.pages[0]?.links).toEqual(["one.md"]);
  });

  it("names orphan pages in the graph output", () => {
    const root = workspace({
      "src/a.ts": "export const a = 1;\n",
      "wiki/index.md": PAGE(
        "Index",
        ["src/a.ts"],
        "2099-01-01",
        "No links out.",
      ),
      "wiki/stray.md": PAGE(
        "Stray",
        ["src/a.ts"],
        "2099-01-01",
        "Unreferenced.",
      ),
    });

    expect(wikiGraph({ root }).details.orphans).toEqual(["wiki/stray.md"]);
  });
});
