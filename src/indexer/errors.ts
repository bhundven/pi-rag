/**
 * The indexer's failures, named.
 *
 * A separate module so the manifest and freshness modules can throw these without importing the
 * indexer that imports them — the same shape as `src/store/errors.ts`, and for the same reason.
 */

export type IndexerErrorCode =
  /** `root` is not a git repository, so "ignored" and "tracked" have no answer. */
  | "not-a-repository"
  /** Embedding failed; the message names the files in the pass and the client names the endpoint. */
  | "embed"
  /** The manifest on disk is not one this build understands. */
  | "not-a-manifest";

export class IndexerError extends Error {
  readonly code: IndexerErrorCode;
  readonly hint: string;

  constructor(code: IndexerErrorCode, message: string, hint: string) {
    super(message);
    this.name = "IndexerError";
    this.code = code;
    this.hint = hint;
  }
}
