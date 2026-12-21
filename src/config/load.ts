/**
 * Read a config file and parse it, without interpreting the keys.
 *
 * Key validation lives in `resolveConfig`, so a caller can merge layers before
 * the first error is raised — and so this function has exactly one failure mode:
 * the file is missing or is not JSON.
 */
import { readFileSync } from "node:fs";

import { ConfigError } from "./errors.js";

/** Parsed JSON object from a config file, keys still unvalidated. */
export type ConfigFile = Record<string, unknown>;

export function loadConfigFile(path: string): ConfigFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(`cannot read config file ${path}: ${reason}`, {
      layer: "file",
      hint: "pass an existing JSON file, or run without one to use the defaults",
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(`config file ${path} is not valid JSON: ${reason}`, {
      layer: "file",
      hint: "fix the syntax; the parser's position is in the message above",
    });
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigError(
      `config file ${path} must contain a JSON object, got ${describeType(parsed)}`,
      {
        layer: "file",
        hint: 'wrap the settings in braces, e.g. { "embed": { "baseUrl": "..." } }',
      },
    );
  }

  return parsed;
}

/** True for a plain object: what a JSON section parses to. */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON type name, for an error that says what was found instead of what was wanted. */
export function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}
