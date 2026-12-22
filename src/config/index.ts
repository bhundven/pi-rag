/**
 * Configuration: load, validate and report settings (`docs/SPEC.md` §12, step 1).
 *
 * The module is deliberately pure apart from `loadConfigFile`: `resolveConfig`
 * takes already-parsed layers, so layers can be tested without a file, a
 * process environment or a CLI, and the wiring to pi arrives with the tool that
 * first needs a setting.
 */
export { ConfigError, type ConfigLayerName } from "./errors.js";
export { loadConfigFile, type ConfigFile } from "./load.js";
export { CONFIG_FILE, configFor } from "./project.js";
export {
  KEYS,
  findKey,
  type ConfigValue,
  type KeySpec,
  type ValueType,
} from "./schema.js";
export {
  layerName,
  nearestKey,
  resolveConfig,
  type ConfigLayers,
  type ResolvedConfig,
} from "./resolve.js";
export { describeConfig } from "./describe.js";
