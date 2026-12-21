/**
 * The store's failures, named.
 *
 * A separate module so the backend can throw these without importing the factory that imports the
 * backend — the cycle would be resolvable at runtime and confusing forever after.
 *
 * Each code exists because the alternative was a wrong answer: a missing platform binary reported as
 * "no results", or a second model's vectors accepted into an index built for another one.
 */

export type StoreErrorCode =
  /** The `sqlite-vec` extension did not load — a missing platform binary, not a missing file. */
  | "extension-missing"
  /** The store was created with a different vector length than this open asked for. */
  | "dimension-mismatch"
  /** The file is not a store this build understands, or a row is not what the schema says. */
  | "not-a-store";

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  readonly hint: string;

  constructor(code: StoreErrorCode, message: string, hint: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
    this.hint = hint;
  }
}
