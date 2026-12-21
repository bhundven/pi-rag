/**
 * The one error type configuration code throws.
 *
 * Named errors are a requirement, not a nicety (`docs/SPEC.md` §4): the previous
 * build accepted a `rerank.*` config it never applied, so a wrong value was
 * indistinguishable from a right one. Every failure here names the key, the
 * layer it came from, and what was expected.
 */

/** Where a value came from. Ordered lowest precedence first. */
export type ConfigLayerName = "default" | "env" | "cli" | "file";

export class ConfigError extends Error {
  /** Dotted key path, or `null` when the failure is not about one key. */
  readonly key: string | null;
  /** The layer that produced the offending value. */
  readonly layer: ConfigLayerName;
  /** What the user can do about it, in one sentence. */
  readonly hint: string;

  constructor(
    message: string,
    options: {
      key?: string | null | undefined;
      layer?: ConfigLayerName | undefined;
      hint?: string | undefined;
    } = {},
  ) {
    super(message);
    this.name = "ConfigError";
    this.key = options.key ?? null;
    this.layer = options.layer ?? "default";
    this.hint = options.hint ?? "";
  }
}
