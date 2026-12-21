/**
 * Report the settings a run actually resolved.
 *
 * `docs/SPEC.md` §5 records why this exists: the previous build validated and
 * reported `rerank.*` while never applying it, and the report was the only thing
 * that made the config look alive. A report therefore has to show **where each
 * value came from** — a value set in a file, shadowed by nothing, is a decision
 * someone can check. It also has to say which settings are missing, because an
 * empty endpoint is not a default, it is a feature that will not run.
 *
 * Plain text with no escape codes (`ACCESSIBILITY.md`), and stable line order.
 */
import type { ConfigValue } from "./schema.js";
import { KEYS } from "./schema.js";
import { layerName, type ResolvedConfig } from "./resolve.js";
import type { ConfigLayerName } from "./errors.js";

const PRECEDENCE_NAMES: Readonly<Record<ConfigLayerName, string>> = {
  default: "defaults",
  env: "environment",
  cli: "command line",
  file: "config file",
};

export function describeConfig(resolved: ResolvedConfig): string {
  const width = Math.max(...KEYS.map((key) => key.path.length));
  const lines = [
    `pi-rag configuration (precedence: ${resolved.precedence.map(describePrecedence).join(" > ")})`,
    "",
  ];

  for (const key of KEYS) {
    const value = resolved.values[key.path];
    const source = resolved.sources[key.path] ?? "default";
    lines.push(
      `  ${key.path.padEnd(width)}  ${formatValue(value).padEnd(16)}  ${layerName(source)}`,
    );
  }

  const missing = KEYS.filter(
    (key) => key.requiresValue === true && resolved.values[key.path] === "",
  );
  if (missing.length > 0) {
    lines.push(
      "",
      `${missing.length} setting${missing.length === 1 ? "" : "s"} still need a value:`,
    );
    for (const key of missing) {
      lines.push(
        `  ${key.path} — ${key.summary}`,
        `    set it in the config file or as ${key.env}`,
      );
    }
  }

  return lines.join("\n");
}

function formatValue(value: ConfigValue | undefined): string {
  if (value === undefined || value === "") return "(unset)";
  return String(value);
}

function describePrecedence(layer: ConfigLayerName): string {
  return PRECEDENCE_NAMES[layer];
}
