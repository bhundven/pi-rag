import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EmbeddingsError,
  type EmbeddingsClient,
  type EmbeddingsClientOptions,
} from "../src/embed/index.js";
import {
  IndexerError,
  indexWorkspace,
  readManifest,
  type IndexOptions,
} from "../src/indexer/index.js";
import { openStore } from "../src/store/index.js";

const DIMENSION = 4;

/** A deterministic vector per text, so "was this re-indexed" is visible in what the store can find. */
function vectorFor(text: string): number[] {
  let sum = 0;
  for (const character of text)
    sum = (sum * 31 + character.codePointAt(0)!) % 997;
  return [1, (sum % 7) / 7, (sum % 11) / 11, (sum % 13) / 13];
}

const CLIENT_OPTIONS: EmbeddingsClientOptions = {
  baseUrl: "http://embeddings.test/v1",
  model: "test-model",
  dimension: DIMENSION,
  maxTextsPerRequest: 32,
  maxTokensPerRequest: 4096,
  timeoutMs: 1000,
};

function fakeClient(): EmbeddingsClient & { calls: number } {
  const client = {
    calls: 0,
    options: CLIENT_OPTIONS,
    async embed(texts: readonly string[]) {
      client.calls += 1;
      return {
        vectors: texts.map(vectorFor),
        dimension: DIMENSION,
        requests: 1,
      };
    },
  };
  return client;
}

function failingClient(): EmbeddingsClient {
  return {
    options: CLIENT_OPTIONS,
    async embed() {
      throw new EmbeddingsError(
        "http",
        "POST http://embeddings.test/v1/embeddings answered 500",
        "check the endpoint",
      );
    },
  };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-rag-indexer-"));
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function stage(...paths: string[]): void {
  execFileSync("git", ["-C", root, "add", "--", ...paths]);
}

function options(client: EmbeddingsClient = fakeClient()): IndexOptions {
  return {
    root,
    client,
    chunking: { maxChars: 2000, overlapChars: 200 },
    corpus: { scope: "text", includeTests: true },
  };
}

/** The store the default options wrote, opened the way a search would. */
async function openIndex() {
  return openStore(join(root, ".pi", "pi-rag", "store.db"), {
    dimension: DIMENSION,
  });
}

describe("the indexer", () => {
  it("indexes tracked and untracked-but-not-ignored files, and skips ignored ones", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    write("src/b.ts", "export const beta = 2;\n");
    write("ignored.ts", "export const gamma = 3;\n");
    write(".gitignore", "ignored.ts\n");
    stage("src/a.ts", ".gitignore");

    const report = await indexWorkspace(options());
    expect(report.filesSeen).toBe(2);
    expect(report.filesIndexed).toBe(2);
    expect(report.chunksWritten).toBeGreaterThan(0);

    const store = await openIndex();
    expect(store.keywordSearch("alpha", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    // Untracked and not ignored: indexed. This is the condition a `git diff` driven indexer misses.
    expect(store.keywordSearch("beta", 5).map((hit) => hit.path)).toEqual([
      "src/b.ts",
    ]);
    // Ignored by `.gitignore`, resolved by git itself rather than a list of directory names.
    expect(store.keywordSearch("gamma", 5)).toEqual([]);
    store.close();
  });

  it("writes where index.dir says, so a search reads the same index", async () => {
    // A setting that is validated and reported while the indexer writes elsewhere is the
    // `rerank.*` trap (§4): the search side cannot even detect it, and reports "nothing is
    // indexed" for a workspace that has an index.
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");

    await indexWorkspace({ ...options(), indexDir: "build/index" });

    const there = await openStore(join(root, "build", "index", "store.db"), {
      dimension: DIMENSION,
    });
    expect(there.keywordSearch("alpha", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    there.close();
    expect(
      readManifest(join(root, "build", "index", "manifest.json")).files,
    ).toHaveProperty(["src/a.ts"]);
    // And not in the derived directory.
    expect(() => statSync(join(root, ".pi", "pi-rag", "store.db"))).toThrow();
  });

  it("re-indexes everything when the store is empty but the manifest claims chunks", async () => {
    // The staleness a hash comparison cannot see: every file matches its recorded hash, so nothing
    // would be re-embedded, and every search would answer with silence while the pass said "unchanged".
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");
    const first = await indexWorkspace(options());
    expect(first.filesIndexed).toBe(1);
    expect(first.storeReset).toBeUndefined();

    rmSync(join(root, ".pi", "pi-rag", "store.db"));

    const again = await indexWorkspace(options());
    expect(again.storeReset).toContain("held no chunks");
    expect(again.storeReset).toContain("indexed again");
    expect(again.filesIndexed).toBe(1);

    const store = await openIndex();
    expect(store.keywordSearch("alpha", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    store.close();
  });

  it("repairs a keyword index the store finds damaged, and says so in the report", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    write("src/b.ts", "export const beta = 2;\n");
    stage("src/a.ts", "src/b.ts");
    await indexWorkspace(options());

    // The keyword index loses a row while the chunks stay: the writer's open is where it is noticed,
    // and the repair is a rebuild from chunk text — no embedding, and the report names it.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, ".pi", "pi-rag", "store.db"), {
      allowExtension: true,
    });
    db.exec("DELETE FROM fts WHERE rowid = (SELECT MIN(rowid) FROM fts)");
    db.close();

    const report = await indexWorkspace(options());
    expect(report.keywordIndexRepaired).toContain("held 1 rows for 2 chunks");
    expect(report.filesIndexed).toBe(0);

    const store = await openIndex();
    expect(store.keywordSearch("alpha", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    expect(store.keywordSearch("beta", 5).map((hit) => hit.path)).toEqual([
      "src/b.ts",
    ]);
    store.close();
  });

  it("records whether a chunk opens a declaration, so a boost needs no file read", async () => {
    write("src/a.ts", "export function alpha(): number {\n  return 1;\n}\n");
    write("docs/b.md", "The parser reads tokens and returns them.\n");
    stage("src/a.ts", "docs/b.md");
    await indexWorkspace(options());

    const store = await openIndex();
    const [code] = store.keywordSearch("alpha", 5);
    const [prose] = store.keywordSearch("tokens", 5);
    expect(code?.declares).toBe(true);
    expect(prose?.declares).toBe(false);
    store.close();
  });

  it("does no work when nothing changed, by content hash", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");
    const client = fakeClient();
    await indexWorkspace(options(client));
    expect(client.calls).toBe(1);

    const second = await indexWorkspace(options(client));
    expect(second.filesIndexed).toBe(0);
    expect(second.filesUnchanged).toBe(1);
    expect(second.chunksWritten).toBe(0);
    // The endpoint was not contacted at all: an unchanged pass is free.
    expect(client.calls).toBe(1);
  });

  it("re-indexes content that changed even when git has nothing to show", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");
    await indexWorkspace(options());

    write("src/a.ts", "export const delta = 4;\n");
    stage("src/a.ts");
    // Staged, so `git diff` is empty: only a content hash can tell that this file moved.
    const diff = execFileSync("git", ["-C", root, "diff", "--name-only"], {
      encoding: "utf8",
    });
    expect(diff.trim()).toBe("");

    const report = await indexWorkspace(options());
    expect(report.filesIndexed).toBe(1);

    const store = await openIndex();
    expect(store.keywordSearch("delta", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    // The old text is gone rather than shadowed by the new chunk.
    expect(store.keywordSearch("alpha", 5)).toEqual([]);
    store.close();
  });

  it("removes the chunks of a file that is gone", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    write("src/b.ts", "export const beta = 2;\n");
    stage("src/a.ts", "src/b.ts");
    await indexWorkspace(options());

    unlinkSync(join(root, "src/a.ts"));
    const report = await indexWorkspace(options());
    expect(report.filesRemoved).toBe(1);

    const store = await openIndex();
    expect(store.keywordSearch("alpha", 5)).toEqual([]);
    expect(store.keywordSearch("beta", 5).map((hit) => hit.path)).toEqual([
      "src/b.ts",
    ]);
    store.close();
  });

  it("clears the chunks of a file that becomes binary", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");
    await indexWorkspace(options());

    write("src/a.ts", "export const alpha = 1;\u0000binary now\n");
    stage("src/a.ts");
    const report = await indexWorkspace(options());
    expect(report.filesIndexed).toBe(1);
    expect(report.chunksWritten).toBe(0);

    const store = await openIndex();
    // A file that turned binary must not keep answering with text it no longer has.
    expect(store.keywordSearch("alpha", 5)).toEqual([]);
    expect(store.count()).toBe(0);
    store.close();
  });

  it("honours the corpus scope, so includeTests false leaves test files out", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    write("test/a.test.ts", "export const testOnly = 1;\n");
    stage("src/a.ts", "test/a.test.ts");

    const report = await indexWorkspace({
      ...options(),
      corpus: { scope: "text", includeTests: false },
    });
    expect(report.filesSeen).toBe(1);

    const store = await openIndex();
    expect(store.keywordSearch("testOnly", 5)).toEqual([]);
    expect(store.keywordSearch("alpha", 5).map((hit) => hit.path)).toEqual([
      "src/a.ts",
    ]);
    store.close();
  });

  it("never indexes its own state directory", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");
    await indexWorkspace(options());

    // The manifest and the store now exist under `.pi/pi-rag/` and are untracked and not ignored;
    // without the corpus rule they would be indexed on the next run, which is circular.
    const again = await indexWorkspace(options());
    expect(again.filesSeen).toBe(1);
    expect(again.filesUnchanged).toBe(1);
  });

  it("names the files and the endpoint when embedding fails", async () => {
    write("src/a.ts", "export const alpha = 1;\n");
    stage("src/a.ts");

    const caught: unknown = await indexWorkspace(
      options(failingClient()),
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(IndexerError);
    if (!(caught instanceof IndexerError))
      throw new Error("expected an IndexerError");
    expect(caught.code).toBe("embed");
    // The file the pass was working on...
    expect(caught.message).toContain("src/a.ts");
    // ...and the endpoint, kept from the client's error rather than replaced by a generic sentence.
    expect(caught.message).toContain("http://embeddings.test/v1/embeddings");
    expect(caught.hint).toBe("check the endpoint");
  });

  it("says so, by name, when the root is not a repository", async () => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    await expect(indexWorkspace(options())).rejects.toMatchObject({
      name: "IndexerError",
      code: "not-a-repository",
    });
  });
});
