import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ConfigError,
  KEYS,
  loadConfigFile,
  resolveConfig,
  describeConfig,
  type ConfigLayers,
} from "../src/config/index.js";

function withFile(contents: string, layers: Omit<ConfigLayers, "file"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-rag-config-"));
  const path = join(dir, "pi-rag.json");
  writeFileSync(path, contents);
  return resolveConfig({
    ...layers,
    file: { path, values: loadConfigFile(path) },
  });
}

function expectConfigError(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    if (!(error instanceof ConfigError)) throw error;
    return error;
  }
  throw new Error("expected a ConfigError, but nothing was thrown");
}

describe("defaults", () => {
  it("gives every key a value with no layer supplied", () => {
    const { values, sources } = resolveConfig();
    for (const key of KEYS) {
      expect(values[key.path], key.path).toBeDefined();
      expect(sources[key.path], key.path).toBe("default");
    }
  });

  it("puts no machine in any default", () => {
    // docs/SPEC.md §2: no paths, hostnames, hardware, model names or ports.
    for (const key of KEYS) {
      const fallback = String(key.fallback);
      expect(fallback, key.path).not.toMatch(
        /:\/\/|localhost|127\.0\.0\.1|^\/|^\.\/|\\/u,
      );
    }
  });

  it("declares a unique environment variable per key", () => {
    const names = KEYS.map((key) => key.env);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^PI_RAG_[A-Z0-9_]+$/u);
  });

  it("leaves machine-specific values unset rather than guessing them", () => {
    const { values } = resolveConfig();
    expect(values["embed.baseUrl"]).toBe("");
    expect(values["embed.model"]).toBe("");
    expect(values["index.dir"]).toBe("");
  });
});

describe("file layer", () => {
  it("applies a nested value and records the file as its source", () => {
    const { values, sources } = withFile(
      '{ "embed": { "baseUrl": "http://embeddings.test/v1" } }',
    );
    expect(values["embed.baseUrl"]).toBe("http://embeddings.test/v1");
    expect(sources["embed.baseUrl"]).toBe("file");
  });

  it("rejects an unknown key by name and suggests the near miss", () => {
    const error = expectConfigError(() =>
      withFile('{ "embed": { "baseURL": "http://x.test/v1" } }'),
    );
    expect(error.message).toContain("embed.baseURL");
    expect(error.key).toBe("embed.baseURL");
    expect(error.hint).toContain("embed.baseUrl");
  });

  it("rejects a scalar where a section belongs", () => {
    const error = expectConfigError(() =>
      withFile('{ "embed": "http://x.test/v1" }'),
    );
    expect(error.message).toContain("`embed` is a section");
  });

  it("rejects a quoted number, because JSON already has a type for it", () => {
    const error = expectConfigError(() =>
      withFile('{ "chunk": { "maxChars": "2000" } }'),
    );
    expect(error.message).toContain("chunk.maxChars");
    expect(error.message).toContain("must be a number");
  });

  it("names the file when the JSON is broken", () => {
    const error = expectConfigError(() => withFile('{ "embed": '));
    expect(error.message).toContain("not valid JSON");
    expect(error.message).toContain("pi-rag.json");
  });

  it("names the file when it cannot be read", () => {
    const error = expectConfigError(() =>
      loadConfigFile("/nonexistent/pi-rag.json"),
    );
    expect(error.message).toContain("cannot read config file");
  });

  it("rejects a top-level array", () => {
    const error = expectConfigError(() => withFile("[]"));
    expect(error.message).toContain("must contain a JSON object");
  });
});

describe("precedence", () => {
  const layers: ConfigLayers = {
    env: { PI_RAG_CHUNK_MAX_CHARS: "1000" },
    cli: { "chunk.maxChars": 1500 },
  };

  it("lets the config file win over the command line and the environment", () => {
    const { values, sources } = withFile(
      '{ "chunk": { "maxChars": 1800 } }',
      layers,
    );
    expect(values["chunk.maxChars"]).toBe(1800);
    expect(sources["chunk.maxChars"]).toBe("file");
  });

  it("lets the command line win over the environment", () => {
    const { values, sources } = resolveConfig(layers);
    expect(values["chunk.maxChars"]).toBe(1500);
    expect(sources["chunk.maxChars"]).toBe("cli");
  });

  it("falls back to the environment when nothing above it is set", () => {
    const { values, sources } = resolveConfig({
      env: { PI_RAG_CHUNK_MAX_CHARS: "1000" },
    });
    expect(values["chunk.maxChars"]).toBe(1000);
    expect(sources["chunk.maxChars"]).toBe("env");
  });

  it("validates an overridden value in the layer it came from", () => {
    // A file that wins must not hide a broken variable underneath it.
    const error = expectConfigError(() =>
      withFile('{ "chunk": { "maxChars": 1800 } }', {
        env: { PI_RAG_CHUNK_MAX_CHARS: "lots" },
      }),
    );
    expect(error.key).toBe("chunk.maxChars");
    expect(error.layer).toBe("env");
  });
});

describe("named errors on invalid values", () => {
  it("rejects a malformed URL and says what a good one looks like", () => {
    const error = expectConfigError(() =>
      resolveConfig({ env: { PI_RAG_EMBED_BASE_URL: "localhost:8100" } }),
    );
    expect(error.message).toContain("embed.baseUrl");
    expect(error.hint).toContain("https://host/v1");
  });

  it("rejects a non-integer from the environment without echoing it as a number", () => {
    const error = expectConfigError(() =>
      resolveConfig({ env: { PI_RAG_EMBED_TIMEOUT_MS: "30s" } }),
    );
    expect(error.message).toContain("embed.timeoutMs");
    expect(error.message).toContain('"30s"');
  });

  it("rejects a value below the key's minimum", () => {
    const error = expectConfigError(() =>
      resolveConfig({ env: { PI_RAG_CHUNK_MAX_CHARS: "0" } }),
    );
    expect(error.message).toContain("an integer >= 1");
  });

  it("rejects an unknown environment variable for this package", () => {
    const error = expectConfigError(() =>
      resolveConfig({ env: { PI_RAG_EMBED_BAS_URL: "http://x.test/v1" } }),
    );
    expect(error.message).toContain("PI_RAG_EMBED_BAS_URL");
  });

  it("ignores environment variables that are not ours", () => {
    const { values } = resolveConfig({
      env: { PATH: "/usr/bin", HOME: "/home/someone" },
    });
    expect(values["chunk.maxChars"]).toBe(2000);
  });

  it("rejects an unknown command-line key", () => {
    const error = expectConfigError(() =>
      resolveConfig({ cli: { "embed.modelName": "m" } }),
    );
    expect(error.key).toBe("embed.modelName");
    expect(error.layer).toBe("cli");
  });
});

/** The summary section of a report: everything from the "still need a value" line on. */
function summaryOf(text: string): string {
  const at = text.indexOf("still need a value");
  return at === -1 ? "" : text.slice(at);
}

/** The "N settings still need a value" count, read from a report. */
function requiredCount(text: string): number {
  return Number(/^(\d+) settings? still need a value/m.exec(text)?.[1] ?? 0);
}

describe("describeConfig", () => {
  it("reports every key with the layer it came from", () => {
    const text = describeConfig(
      withFile('{ "embed": { "model": "all-minilm" } }'),
    );
    for (const key of KEYS) expect(text).toContain(key.path);
    expect(text).toMatch(/embed\.model\s+all-minilm\s+the config file/u);
    expect(text).toMatch(/chunk\.maxChars\s+2000\s+the default/u);
  });

  it("names every setting that still needs a value instead of implying a default", () => {
    // Derived from the schema rather than written as a count: the intent is "a feature that cannot run
    // says which setting it needs", and adding a required knob (#25's rerank.*) should not be able to
    // break the test or, worse, pass while a new one goes unreported.
    const config = resolveConfig();
    const required = KEYS.filter(
      (key) => key.requiresValue === true && config.values[key.path] === "",
    );
    expect(required.length).toBeGreaterThan(0);
    const text = describeConfig(config);
    expect(text).toContain(
      `${String(required.length)} settings still need a value`,
    );
    for (const key of required) {
      expect(text, key.path).toContain(key.path);
      expect(text, key.path).toContain(key.env);
    }
  });

  it("stops reporting a setting once it is set, and only that one", () => {
    // The list must shrink by exactly what was set: embed needs two values and rerank needs two, so
    // pointing embed at an endpoint leaves rerank's pair still named. Derived from the schema, because a
    // count written by hand goes stale the moment a feature adds a required setting — which is what
    // happened when #25 added rerank.*.
    const before = describeConfig(resolveConfig());
    const after = describeConfig(
      resolveConfig({
        env: {
          PI_RAG_EMBED_BASE_URL: "http://x.test/v1",
          PI_RAG_EMBED_MODEL: "m",
        },
      }),
    );
    // The key table always lists every key, so the assertion is about the *summary* below it: the two
    // embed settings leave that section, the two rerank ones stay.
    expect(summaryOf(before)).toContain("embed.baseUrl");
    expect(requiredCount(after)).toBe(requiredCount(before) - 2);
    expect(summaryOf(after)).not.toContain("embed.baseUrl");
    expect(summaryOf(after)).toContain("rerank.baseUrl");
  });
});

describe("boolean keys", () => {
  it("accepts true and false from the environment, and nothing that only looks like it", () => {
    expect(
      resolveConfig({ env: { PI_RAG_INDEX_INCLUDE_TESTS: "false" } }).values[
        "index.includeTests"
      ],
    ).toBe(false);
    // A setting that turns itself off on a typo is worse than one that refuses.
    for (const wrong of ["False", "no", "0", ""]) {
      const error = expectConfigError(() =>
        resolveConfig({ env: { PI_RAG_INDEX_INCLUDE_TESTS: wrong } }),
      );
      expect(error.message).toContain("true or false");
      expect(error.hint).toContain("true or false");
    }
  });

  it("takes a JSON boolean in a file, and rejects a quoted one", () => {
    expect(
      withFile('{ "search": { "rankTests": false } }').values[
        "search.rankTests"
      ],
    ).toBe(false);
    const error = expectConfigError(() =>
      withFile('{ "search": { "rankTests": "false" } }'),
    );
    expect(error.message).toContain("must be true or false");
  });

  it("rejects a number where a boolean belongs", () => {
    expect(() =>
      resolveConfig({ cli: { "index.includeTests": 1 } }),
    ).toThrowError(/index\.includeTests.*true or false/u);
  });

  it("reports a boolean as a word, so the report can be read", () => {
    const text = describeConfig(resolveConfig());
    expect(text).toMatch(/index\.includeTests\s+true\s+the default/u);
    expect(text).toMatch(/search\.rankTests\s+true\s+the default/u);
  });
});

describe("a key with one legal value", () => {
  it("accepts the value this build implements", () => {
    const { values } = resolveConfig();
    expect(values["index.scope"]).toBe("text");
  });

  it("rejects another value, naming what is supported and why it cannot just be set", () => {
    const error = expectConfigError(() =>
      resolveConfig({ env: { PI_RAG_INDEX_SCOPE: "text+documents" } }),
    );
    expect(error.message).toContain('must be "text"');
    expect(error.hint).toContain("arrives with the code that reads it");
  });
});
