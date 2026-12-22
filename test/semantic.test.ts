import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CONFIG_FILE, configFor, resolveConfig } from "../src/config/index.js";
import type {
  EmbeddingsClient,
  EmbeddingsClientOptions,
} from "../src/embed/index.js";
import { EmbeddingsError } from "../src/embed/index.js";
import {
  DEFAULT_SKEW_MS,
  STATE_DIR,
  stateDir,
  writeManifest,
} from "../src/indexer/index.js";
import {
  semanticSearch,
  staleNotice,
  type SemanticSearchResult,
} from "../src/search/semantic.js";
import { openStore, type ChunkRecord } from "../src/store/index.js";

/**
 * The tool's body, tested without pi, without a model and without an endpoint — which is the point
 * of `semanticSearch` having no pi import: every branch a user can meet is reachable here, and #33's
 * harness is then about what pi does with the answer rather than about this file.
 */
const DIMENSION = 2;
const QUERY_VECTOR = [1, 0];

let root: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-rag-semantic-"));
  // The suite must not inherit a developer's PI_RAG_* settings: an unknown one is an error, and a
  // known one would change which branch the tool takes when the config is resolved from the workspace.
  savedEnv = {};
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("PI_RAG_")) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of Object.keys(process.env))
    if (name.startsWith("PI_RAG_") && !(name in savedEnv))
      delete process.env[name];
  for (const [name, value] of Object.entries(savedEnv))
    if (value !== undefined) process.env[name] = value;
});

function writeSettings(values: unknown): void {
  mkdirSync(dirname(join(root, CONFIG_FILE)), { recursive: true });
  writeFileSync(join(root, CONFIG_FILE), JSON.stringify(values, null, 2));
}

/** What the model reads. pi's result has one text block; asserting that here keeps the tests about wording. */
function text(answer: SemanticSearchResult): string {
  const first = answer.content[0];
  if (first === undefined) throw new Error("the tool returned no content");
  return first.text;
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
        vectors: texts.map(() => QUERY_VECTOR),
        dimension: DIMENSION,
        requests: 1,
      };
    },
  };
  return client;
}

/** A resolved config with an endpoint, as a user's file would set it. */
function configured(extra: Record<string, string> = {}) {
  return resolveConfig({
    env: {
      PI_RAG_EMBED_BASE_URL: "http://embeddings.test/v1",
      PI_RAG_EMBED_MODEL: "test-model",
      PI_RAG_EMBED_DIMENSION: String(DIMENSION),
      ...extra,
    },
  });
}

interface Seeded {
  readonly storePath: string;
  readonly manifestPath: string;
}

/**
 * A real store and a real manifest under `indexDir`, with one file on disk per row so the freshness
 * check has something to stat — the check is what a search has to be able to trust, so faking it would
 * test the notice rather than the behaviour that produces it.
 */
async function seed(
  paths: readonly string[],
  options: {
    readonly indexDir?: string;
    readonly watermarkMs?: number;
    readonly mtimeMs?: number;
  } = {},
): Promise<Seeded> {
  const watermark = options.watermarkMs ?? Date.now();
  const defaultMtime = watermark - 60_000;
  const state =
    options.indexDir === undefined
      ? join(root, STATE_DIR)
      : stateDir(root, options.indexDir);
  const storePath = join(state, "store.db");
  const manifestPath = join(state, "manifest.json");
  mkdirSync(state, { recursive: true });

  const files: Record<
    string,
    { hash: string; chunks: number; mtimeMs: number }
  > = {};
  const rows: ChunkRecord[] = paths.map((path, index) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `contents of ${path}\n`);
    // Older than the pass by default, so an untouched workspace is fresh; a test that
    // wants staleness asks for it.
    const stat = options.mtimeMs ?? defaultMtime;
    utimesSync(file, stat / 1000, stat / 1000);
    files[path] = { hash: `hash-${index}`, chunks: 1, mtimeMs: stat };
    const angle = (index + 1) * 0.1;
    return {
      key: `${path}:1:1`,
      path,
      start: 0,
      end: 4,
      startLine: 1,
      endLine: 2,
      text: `contents of ${path}`,
      declares: false,
      vector: [Math.cos(angle), Math.sin(angle)],
    };
  });

  const store = await openStore(storePath, { dimension: DIMENSION });
  store.upsert(rows);
  store.close();
  writeManifest(manifestPath, {
    version: 2,
    dimension: DIMENSION,
    watermarkMs: watermark,
    skewMs: DEFAULT_SKEW_MS,
    dirs: {},
    files,
  });
  return { storePath, manifestPath };
}

describe("search_semantic", () => {
  it("answers with the file, the line range and the score", async () => {
    await seed(["src/a.ts", "src/b.ts"]);
    const client = fakeClient();
    const answer = await semanticSearch({
      root,
      query: "the parser",
      k: 2,
      config: configured(),
      client,
    });

    expect(answer.isError).toBe(false);
    expect(answer.details.kind).toBe("results");
    // The score is now the fused one (small by construction: 1/(60+rank)), and each line ends with the
    // legs that found it and their ranks — the part `docs/SPEC.md` §5 asks for, and the part the model
    // can actually see.
    const lines = text(answer).split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines)
      expect(line).toMatch(/^src\/[ab]\.ts:1-2  0\.\d{3}  vector#\d$/u);
    expect(lines[0]).toContain("src/a.ts");
    expect(lines[0]).toContain("vector#1");
    // The payload carries the same three facts, so a caller does not parse prose to get them.
    expect(answer.details.hits[0]).toMatchObject({
      path: "src/a.ts",
      startLine: 1,
      endLine: 2,
    });
    // Fused scores are 1/(60+rank) sums, so they are small and close together; what must hold is that
    // they descend and that the per-leg ranks are there for a caller that wants to know why.
    expect(answer.details.hits[0]?.score).toBeGreaterThan(
      answer.details.hits[1]?.score ?? 0,
    );
    expect(answer.details.hits[0]?.sources).toEqual([
      { leg: "vector", rank: 1, score: expect.closeTo(0.995, 3) },
    ]);
    expect(client.calls).toBe(1);
  });

  it("says semantic search is unavailable when no endpoint is configured", async () => {
    // No index on disk either: the endpoint is checked first because it is what the user fixes
    // first, and "no index" for a workspace that could never be searched is true and unhelpful.
    const answer = await semanticSearch({
      root,
      query: "anything",
      config: resolveConfig(),
      client: fakeClient(),
    });

    expect(answer.isError).toBe(false);
    expect(answer.details.kind).toBe("no-endpoint");
    expect(text(answer)).toContain("embed.baseUrl is empty");
    expect(text(answer)).toContain("grep");
  });

  it("says nothing is indexed instead of returning an empty list", async () => {
    const answer = await semanticSearch({
      root,
      query: "anything",
      config: configured(),
      client: fakeClient(),
    });

    expect(answer.isError).toBe(false);
    expect(answer.details.kind).toBe("no-index");
    expect(text(answer)).toContain(join(".pi", "pi-rag", "store.db"));
    expect(text(answer)).toContain("index the workspace first");
  });

  it("reports a stale index before the results, in the words §5 promises", async () => {
    const now = 1_700_000_000_000;
    // The file on disk is 10 s newer than the manifest recorded, so the check sees a change.
    await seed(["src/a.ts"], {
      watermarkMs: now - 12 * 60_000,
      mtimeMs: 1_000,
    });
    utimesSync(join(root, "src/a.ts"), 11, 11);

    const answer = await semanticSearch({
      root,
      query: "the parser",
      k: 1,
      config: configured(),
      client: fakeClient(),
      now,
    });

    const [notice, first] = text(answer).split("\n");
    expect(notice).toMatch(
      /^the index is stale: 1 file changed since the last pass at \d\d:\d\d \(12 minutes ago\); these results may predate them$/u,
    );
    expect(first).toContain("src/a.ts:1-2");
    expect(answer.details.freshness?.stale).toBe(true);
    expect(answer.details.freshness?.changed).toBe(1);
  });

  it("says freshness checking is off every time it is off", async () => {
    await seed(["src/a.ts"]);
    const answer = await semanticSearch({
      root,
      query: "the parser",
      config: configured({ PI_RAG_INDEX_FRESHNESS: "off" }),
      client: fakeClient(),
    });

    expect(text(answer).split("\n")[0]).toBe(
      "index freshness checking is off — results may omit recent changes",
    );
    // The setting is in the payload too: an unchecked answer must never look like a checked one.
    expect(answer.details.freshness).toBeUndefined();
    expect(answer.details.freshnessSetting).toBe("off");
  });

  it("fails open on a dead endpoint, naming the error and the thing to do instead", async () => {
    await seed(["src/a.ts"]);
    const dead: EmbeddingsClient = {
      options: CLIENT_OPTIONS,
      async embed() {
        throw new EmbeddingsError(
          "timeout",
          "embeddings endpoint http://embeddings.test/v1 did not answer within 1000 ms",
          "raise embed.timeoutMs, or check whether the server is overloaded",
        );
      },
    };

    const answer = await semanticSearch({
      root,
      query: "the parser",
      config: configured(),
      client: dead,
    });

    expect(answer.isError).toBe(false);
    expect(answer.details.kind).toBe("endpoint-failed");
    expect(text(answer)).toContain("did not answer within 1000 ms");
    expect(text(answer)).toContain("raise embed.timeoutMs");
    expect(text(answer)).toContain("grep");
  });

  it("treats k outside its bounds as the caller's mistake, which is an error", async () => {
    await seed(["src/a.ts"]);
    // Rejected before anything is opened or embedded, so a wrong k costs neither a query nor a
    // file read — and the message names the bounds instead of clamping them silently.
    const answers = await Promise.all(
      [0, 51, 2.5].map(async (k) => ({
        k,
        answer: await semanticSearch({
          root,
          query: "the parser",
          k,
          config: configured(),
          client: fakeClient(),
        }),
      })),
    );
    for (const { k, answer } of answers) {
      expect(answer.isError, String(k)).toBe(true);
      expect(answer.details.kind).toBe("invalid-arguments");
      expect(answer.details.hits).toEqual([]);
      expect(text(answer)).toContain("between 1 and 50");
    }
  });

  it("reads the index index.dir points at, not the derived one", async () => {
    // The trap this pins: a tool reading a different directory than the indexer wrote would report
    // "no index" for a workspace that has one, and look like a working tool with an empty workspace.
    const { storePath } = await seed(["src/a.ts"], {
      indexDir: "build/index",
    });

    const derived = await semanticSearch({
      root,
      query: "the parser",
      config: configured(),
      client: fakeClient(),
    });
    expect(derived.details.kind).toBe("no-index");

    const answer = await semanticSearch({
      root,
      query: "the parser",
      config: configured({ PI_RAG_INDEX_DIR: "build/index" }),
      client: fakeClient(),
      storePath,
    });
    expect(answer.details.kind).toBe("results");
    expect(answer.details.hits).toHaveLength(1);
  });

  it("passes a scope through, and repeats what it says when the scope is empty", async () => {
    await seed(["src/a.ts", "docs/b.md"]);
    const answer = await semanticSearch({
      root,
      query: "the parser",
      k: 5,
      scope: { pathHints: ["docs"] },
      config: configured(),
      client: fakeClient(),
    });

    expect(answer.details.hits.map((hit) => hit.path)).toEqual(["docs/b.md"]);
    expect(answer.details.retrieval?.exhaustive).toBe(true);
    expect(text(answer)).toContain("asked for 5, found 1");
    expect(text(answer)).toContain("pathHints docs");

    const empty = await semanticSearch({
      root,
      query: "the parser",
      k: 5,
      scope: { pathHints: ["nowhere"] },
      config: configured(),
      client: fakeClient(),
    });
    expect(empty.details.kind).toBe("results");
    expect(empty.details.hits).toEqual([]);
    expect(text(empty)).toContain("asked for 5, found 0");
  });
});

describe("the workspace's settings", () => {
  it("resolves them from .pi/pi-rag.json, with the file winning over the environment", async () => {
    await seed(["src/a.ts"]);
    writeSettings({
      embed: { baseUrl: "http://127.0.0.1:1/v1", model: "from-file" },
    });
    process.env["PI_RAG_EMBED_MODEL"] = "from-env";

    const config = configFor(root);
    expect(config.values["embed.baseUrl"]).toBe("http://127.0.0.1:1/v1");
    expect(config.values["embed.model"]).toBe("from-file");
    expect(config.sources["embed.model"]).toBe("file");

    // The tool resolves the same file when it is not handed a configuration, so this is the path a
    // real call takes rather than a second wiring only the test can reach. Reaching a result at all
    // is the assertion: with no endpoint in the configuration the tool stops at `no-endpoint`, so the
    // only way to `results` is that the file's values were read and used.
    const answer = await semanticSearch({
      root,
      query: "the parser",
      client: fakeClient(),
    });
    expect(answer.details.kind).toBe("results");
    expect(answer.details.hits).toHaveLength(1);
  });

  it("treats a broken settings file as the user's error, naming the key", async () => {
    // A configuration that quietly ignores what it says is the `rerank.*` trap §4 records, so an
    // unknown key is an error and never a fall-back to defaults.
    await seed(["src/a.ts"]);
    writeSettings({ "index.freshness": "sometimes" });

    const answer = await semanticSearch({
      root,
      query: "the parser",
      client: fakeClient(),
    });
    expect(answer.isError).toBe(true);
    expect(answer.details.kind).toBe("invalid-config");
    expect(answer.content[0]?.text).toContain("index.freshness");
    expect(answer.content[0]?.text).toContain("nothing was searched");
  });
});

describe("the stale sentence", () => {
  const base = {
    stale: true,
    changed: 0,
    deleted: 0,
    directoryChanged: false,
    watermarkMs: 1_700_000_000_000,
    ageMs: 0,
  };

  it("counts files, deleted files and directories, and nothing it cannot see", () => {
    expect(staleNotice({ ...base, changed: 3, deleted: 1 })).toContain(
      "3 files changed and 1 was deleted",
    );
    // A stat sweep cannot see names, so a moved directory is reported as a moved directory rather
    // than as an invented count of added files.
    expect(staleNotice({ ...base, directoryChanged: true })).toContain(
      "an indexed directory changed, so files may have been added",
    );
    expect(staleNotice({ ...base, changed: 1 })).toContain("1 file changed");
  });

  it("says when the pass happened and how long ago", () => {
    expect(
      staleNotice({ ...base, changed: 2, ageMs: 3 * 60 * 60_000 }),
    ).toMatch(/since the last pass at \d\d:\d\d \(3 hours ago\)/u);
    expect(staleNotice({ ...base, changed: 2, ageMs: 20_000 })).toContain(
      "under a minute ago",
    );
  });
});

describe("where the index lives", () => {
  it("derives it from the workspace, and accepts a relative or absolute index.dir", () => {
    expect(stateDir("/w")).toBe(join("/w", ".pi", "pi-rag"));
    expect(stateDir("/w", "")).toBe(join("/w", ".pi", "pi-rag"));
    expect(stateDir("/w", "build/index")).toBe("/w/build/index");
    expect(stateDir("/w", "/var/index")).toBe("/var/index");
  });
});
