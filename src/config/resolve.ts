/**
 * Merge the layers into one validated config.
 *
 * Precedence is **config file > command line > environment** (`docs/SPEC.md` §12,
 * build order step 1). The file wins because it is the record of intent: an
 * ambient variable set by CI or a shell profile should not silently override the
 * decision someone wrote down. Every value records the layer it came from, so
 * `describeConfig` can show the answer to "why is it this?".
 *
 * A value is validated in every layer it appears in, not only the winning one.
 * An invalid `PI_RAG_CHUNK_MAX_CHARS` under a correct file value is still a
 * mistake someone will trip over later, and a silent override is exactly the
 * failure §4 forbids.
 */
import { ConfigError, type ConfigLayerName } from "./errors.js";
import { isPlainObject, type ConfigFile } from "./load.js";
import { KEYS, type ConfigValue, type KeySpec } from "./schema.js";

/** Inputs a caller can supply. Omitted layers contribute nothing. */
export interface ConfigLayers {
  /** Parsed config file plus the path it came from, for error messages. */
  readonly file?:
    { readonly path: string; readonly values: ConfigFile } | undefined;
  /** Dotted key path to value, as a command line would deliver it. */
  readonly cli?: Readonly<Record<string, ConfigValue | undefined>> | undefined;
  /** Environment variables; only names declared in the schema are read. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface ResolvedConfig {
  /** Value per dotted key path. Every key in `KEYS` is present. */
  readonly values: Readonly<Record<string, ConfigValue>>;
  /** Layer each value came from, so a report can show it. */
  readonly sources: Readonly<Record<string, ConfigLayerName>>;
  /** Layer names in the order they were applied, for a report's header. */
  readonly precedence: readonly ConfigLayerName[];
}

/** Env vars read by this package; anything else in `env` is ignored. */
const ENV_NAMES = new Set(KEYS.map((key) => key.env));

const INT_TEXT = /^-?\d+$/;

export function resolveConfig(layers: ConfigLayers = {}): ResolvedConfig {
  const values: Record<string, ConfigValue> = {};
  const sources: Record<string, ConfigLayerName> = {};
  for (const key of KEYS) {
    values[key.path] = key.fallback;
    sources[key.path] = "default";
  }

  // Lowest precedence first, so a later layer overwrites an earlier one.
  for (const [path, text] of envEntries(layers.env)) {
    const spec = requireKey(path, "env");
    apply(values, sources, path, coerceText(spec, text, "env"), "env");
  }
  for (const [path, raw] of Object.entries(layers.cli ?? {})) {
    if (raw === undefined) continue;
    const spec = requireKey(path, "cli");
    apply(values, sources, path, coerceText(spec, raw, "cli"), "cli");
  }
  if (layers.file !== undefined) {
    for (const [path, raw] of fileEntries(layers.file)) {
      const spec = requireKey(path, "file");
      apply(
        values,
        sources,
        path,
        checkJsonType(spec, raw, layers.file.path),
        "file",
      );
    }
  }

  return { values, sources, precedence: ["default", "env", "cli", "file"] };
}

/** Apply one already-parsed value, after validating it, and record its source. */
function apply(
  values: Record<string, ConfigValue>,
  sources: Record<string, ConfigLayerName>,
  path: string,
  value: ConfigValue,
  layer: ConfigLayerName,
): void {
  const spec = requireKey(path, layer);
  values[path] = validate(spec, value, layer);
  sources[path] = layer;
}

/** Environment entries for keys this package declares, in schema order. */
function* envEntries(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Generator<[string, string]> {
  if (env === undefined) return;
  for (const [name, text] of Object.entries(env)) {
    if (text === undefined) continue;
    if (!ENV_NAMES.has(name)) {
      if (name.startsWith("PI_RAG_")) {
        throw new ConfigError(`unknown environment variable ${name}`, {
          layer: "env",
          hint: `known variables: ${[...ENV_NAMES].toSorted().join(", ")}`,
        });
      }
      continue;
    }
    const spec = KEYS.find((key) => key.env === name);
    if (spec === undefined) continue;
    yield [spec.path, text];
  }
}

/** Flattened file entries, rejecting an unknown key by the path it was written at. */
function* fileEntries(file: {
  readonly path: string;
  readonly values: ConfigFile;
}): Generator<[string, unknown]> {
  yield* flatten(file.values, "", file.path);
}

function* flatten(
  node: Readonly<Record<string, unknown>>,
  prefix: string,
  filePath: string,
): Generator<[string, unknown]> {
  for (const [name, value] of Object.entries(node)) {
    const path = prefix === "" ? name : `${prefix}.${name}`;
    if (isPlainObject(value)) {
      yield* flatten(value, path, filePath);
      continue;
    }
    if (KEYS.some((key) => key.path.startsWith(`${path}.`))) {
      throw new ConfigError(
        `config file ${filePath}: \`${path}\` is a section, not a value`,
        {
          key: path,
          layer: "file",
          hint: `give it an object, e.g. { "${path}": { ... } }`,
        },
      );
    }
    yield [path, value];
  }
}

/** Look a path up, or fail naming it and the closest key that does exist. */
function requireKey(path: string, layer: ConfigLayerName): KeySpec {
  const spec = KEYS.find((key) => key.path === path);
  if (spec !== undefined) return spec;
  const near = nearestKey(path);
  throw new ConfigError(
    `unknown config key \`${path}\` (from ${layerName(layer)})`,
    {
      key: path,
      layer,
      hint:
        near === undefined
          ? `known keys: ${KEYS.map((key) => key.path).join(", ")}`
          : `did you mean \`${near}\`?`,
    },
  );
}

/**
 * The known key sharing the longest prefix with `path`, or `undefined` when
 * nothing is close enough to be worth suggesting.
 */
export function nearestKey(path: string): string | undefined {
  let best: { path: string; shared: number } | undefined;
  for (const key of KEYS) {
    const shared = commonPrefixLength(key.path, path);
    if (shared < 3) continue;
    if (best === undefined || shared > best.shared)
      best = { path: key.path, shared };
  }
  return best?.path;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

/** Parse a layer that delivers text: environment variables and command lines. */
function coerceText(
  spec: KeySpec,
  raw: ConfigValue,
  layer: ConfigLayerName,
): ConfigValue {
  if (typeof raw !== "string") {
    if (spec.type === "integer" && typeof raw === "number") return raw;
    if (spec.type === "boolean") {
      if (typeof raw === "boolean") return raw;
      throw typeError(spec, raw, layer, "true or false");
    }
    throw typeError(spec, raw, layer, "a string");
  }
  if (spec.type === "boolean") {
    // Strict on purpose: `false`, `0` and an empty string are all falsy, and a
    // setting that turns itself off on a typo is worse than one that refuses.
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw typeError(spec, raw, layer, "true or false");
  }
  if (spec.type !== "integer") return raw;
  if (!INT_TEXT.test(raw.trim())) {
    throw typeError(spec, raw, layer, "an integer");
  }
  return Number(raw.trim());
}

/** Reject a JSON value whose type does not match the key, e.g. `"2000"` for an integer. */
function checkJsonType(
  spec: KeySpec,
  raw: unknown,
  filePath: string,
): ConfigValue {
  if (spec.type === "integer") {
    if (typeof raw === "number" && Number.isInteger(raw)) return raw;
    const hint =
      typeof raw === "string" ? " (JSON has numbers, so drop the quotes)" : "";
    throw jsonTypeError(spec, raw, filePath, "a number", hint);
  }
  if (spec.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    const hint =
      typeof raw === "string" ? " (JSON has booleans, so drop the quotes)" : "";
    throw jsonTypeError(spec, raw, filePath, "true or false", hint);
  }
  if (typeof raw === "string") return raw;
  throw jsonTypeError(spec, raw, filePath, "a string", "");
}

function jsonTypeError(
  spec: KeySpec,
  raw: unknown,
  filePath: string,
  wanted: string,
  hint: string,
): ConfigError {
  return new ConfigError(
    `config file ${filePath}: \`${spec.path}\` must be ${wanted}, got ${describe(raw)}${hint}`,
    {
      key: spec.path,
      layer: "file",
      hint: "JSON values are typed; quote only strings",
    },
  );
}

/** Range and format checks that apply whatever the layer. */
function validate(
  spec: KeySpec,
  value: ConfigValue,
  layer: ConfigLayerName,
): ConfigValue {
  if (spec.type === "integer") {
    const minimum = spec.minimum ?? 0;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum
    ) {
      throw typeError(spec, value, layer, `an integer >= ${minimum}`);
    }
    return value;
  }
  if (spec.type === "boolean") {
    if (typeof value !== "boolean")
      throw typeError(spec, value, layer, "true or false");
    return value;
  }
  if (typeof value !== "string")
    throw typeError(spec, value, layer, "a string");
  const text = value;
  if (spec.oneOf !== undefined && !spec.oneOf.includes(text)) {
    const allowed = spec.oneOf
      .map((entry) => JSON.stringify(entry))
      .join(" or ");
    throw new ConfigError(
      `\`${spec.path}\` (from ${layerName(layer)}) must be ${allowed}, got ${JSON.stringify(text)}`,
      {
        key: spec.path,
        layer,
        hint: `this build implements ${allowed}; another value arrives with the code that reads it`,
      },
    );
  }
  if (spec.type === "url" && text !== "" && !isHttpUrl(text)) {
    throw new ConfigError(
      `\`${spec.path}\` (from ${layerName(layer)}) must be an http(s) URL, got ${JSON.stringify(text)}`,
      {
        key: spec.path,
        layer,
        hint: "leave it empty to disable, or use a full URL such as https://host/v1",
      },
    );
  }
  return text;
}

function isHttpUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function typeError(
  spec: KeySpec,
  raw: unknown,
  layer: ConfigLayerName,
  wanted: string,
): ConfigError {
  return new ConfigError(
    `\`${spec.path}\` (from ${layerName(layer)}) must be ${wanted}, got ${describe(raw)}`,
    {
      key: spec.path,
      layer,
      hint:
        spec.type === "integer"
          ? "use a whole number, with no units or separators"
          : spec.type === "boolean"
            ? "use true or false, not a quoted or numeric stand-in"
            : undefined,
    },
  );
}

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

const LAYER_NAMES: Readonly<Record<ConfigLayerName, string>> = {
  default: "the default",
  env: "the environment",
  cli: "the command line",
  file: "the config file",
};

/** How a layer is named in a message a user reads. */
export function layerName(layer: ConfigLayerName): string {
  return LAYER_NAMES[layer];
}
