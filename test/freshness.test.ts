import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  EmbeddingsClient,
  EmbeddingsClientOptions,
} from "../src/embed/index.js";
import {
  EMPTY_MANIFEST,
  checkFreshness,
  indexWorkspace,
  readManifest,
  writeManifest,
  type Manifest,
} from "../src/indexer/index.js";

const DIMENSION = 4;

const CLIENT_OPTIONS: EmbeddingsClientOptions = {
  baseUrl: "http://embeddings.test/v1",
  model: "test-model",
  dimension: DIMENSION,
  maxTextsPerRequest: 32,
  maxTokensPerRequest: 4096,
  timeoutMs: 1000,
};

const client: EmbeddingsClient = {
  options: CLIENT_OPTIONS,
  async embed(texts) {
    return {
      vectors: texts.map((text) => [1, text.length % 7, 0, 0]),
      dimension: DIMENSION,
      requests: 1,
    };
  },
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-rag-freshness-"));
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Index the workspace the way a pass would, so the manifest is real rather than hand-made. */
async function index(...paths: string[]): Promise<void> {
  for (const path of paths) write(path, `export const value = "${path}";\n`);
  execFileSync("git", ["-C", root, "add", "--", ...paths]);
  await indexWorkspace({
    root,
    client,
    chunking: { maxChars: 2000, overlapChars: 200 },
    corpus: { scope: "text", includeTests: true },
  });
}

const manifestPath = (): string => join(root, ".pi", "pi-rag", "manifest.json");

/** Read it with the production reader: a hand-rolled parse here could accept what the code rejects. */
function manifest(): Manifest {
  return readManifest(manifestPath());
}

describe("the freshness check", () => {
  it("says nothing has changed immediately after a pass", async () => {
    await index("src/a.ts", "src/b.ts");
    // The files were written inside the skew margin, so this also exercises the re-hash path: a check
    // that trusted mtimes alone would be quiet here, and one that distrusted the margin would cry stale
    // after every pass. Re-hashing is what makes both wrong answers impossible.
    const freshness = checkFreshness(root, manifest());
    expect(freshness).toMatchObject({ stale: false, changed: 0, deleted: 0 });
  });

  it("counts a file whose mtime moved", async () => {
    await index("src/a.ts", "src/b.ts");
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, "src/a.ts"), later, later);

    const freshness = checkFreshness(root, manifest());
    expect(freshness.stale).toBe(true);
    expect(freshness.changed).toBe(1);
    expect(freshness.deleted).toBe(0);
  });

  it("counts a deleted file as deleted, not changed", async () => {
    await index("src/a.ts", "src/b.ts");
    unlinkSync(join(root, "src/a.ts"));

    const freshness = checkFreshness(root, manifest());
    expect(freshness).toMatchObject({ stale: true, changed: 0, deleted: 1 });
  });

  it("reports a directory that moved without inventing a count of added files", async () => {
    await index("src/a.ts");
    // A new name in an indexed directory: the file list knows nothing about it, but the parent's mtime
    // moved. A `stat` sweep cannot count names, so the answer is "a directory changed", not a number.
    const later = new Date(Date.now() + 60_000);
    write("src/new.ts", "export const added = true;\n");
    utimesSync(join(root, "src"), later, later);

    const freshness = checkFreshness(root, manifest());
    expect(freshness).toMatchObject({
      stale: true,
      directoryChanged: true,
      changed: 0,
      deleted: 0,
    });
  });

  it("re-hashes a file inside the skew margin instead of trusting its mtime", async () => {
    await index("src/a.ts");
    const recorded = manifest();
    const entry = recorded.files["src/a.ts"];
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error("expected an entry");

    // Same mtime, different bytes, and the entry sits inside the skew margin: only a hash can tell.
    writeManifest(manifestPath(), {
      ...recorded,
      watermarkMs: Date.now() + 1_000,
      files: { "src/a.ts": { ...entry, hash: "not-the-real-hash" } },
    });
    const freshness = checkFreshness(root, manifest());
    expect(freshness.changed).toBe(1);
  });

  it("is not stale when nothing has ever been indexed", () => {
    expect(checkFreshness(root, EMPTY_MANIFEST)).toMatchObject({
      stale: false,
      watermarkMs: 0,
    });
  });

  it("records one watermark and one entry per file", async () => {
    await index("src/a.ts", "src/b.ts");
    const recorded = manifest();
    expect(recorded.version).toBe(2);
    expect(recorded.watermarkMs).toBeGreaterThan(0);
    expect(Object.keys(recorded.files).toSorted()).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    // Directories are recorded as they are after the pass, so writing state during it cannot leave a
    // stale watermark behind.
    expect(Object.keys(recorded.dirs)).toContain("src");
    expect(statSync(join(root, "src")).mtimeMs).toBe(recorded.dirs["src"]);
  });
});
