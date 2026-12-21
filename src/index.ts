/**
 * pi-rag — semantic code search and related tools for the pi coding agent.
 *
 * This module is the package entry point. Feature modules land per the build
 * order in `docs/SPEC.md` §12; configuration (step 1) is here, and the tools
 * that consume it are tracked as issues rather than shipped early.
 */
export const VERSION = "0.0.0";

export {
  ConfigError,
  KEYS,
  describeConfig,
  findKey,
  layerName,
  loadConfigFile,
  nearestKey,
  resolveConfig,
  type ConfigFile,
  type ConfigLayerName,
  type ConfigLayers,
  type ConfigValue,
  type KeySpec,
  type ResolvedConfig,
  type ValueType,
} from "./config/index.js";

export {
  chunk,
  chunkOptionsFrom,
  contentKind,
  type Chunk,
  type ChunkOptions,
  type ContentKind,
} from "./chunk/index.js";
