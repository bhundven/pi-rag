import { describe, expect, it } from "vitest";

import { looksLikeDeclaration } from "../src/search/declaration.js";

/**
 * The classifier behind the declaration boost (#25). It is deliberately shallow — a line that *starts*
 * with a declaration keyword — because the real answer is tree-sitter's (#28) and a boost does not need to
 * be right about every chunk. These tests pin what it does, including the false positives it accepts.
 */
describe("looksLikeDeclaration", () => {
  it("recognises the declaration forms the corpus holds", () => {
    for (const text of [
      "export function chunk(path: string) {",
      "export const openStore = async (path: string) => {",
      "  export default class Store {",
      "export interface StoreHealth {",
      'export type Leg = "vector" | "keyword";',
      "class Chunk {",
      "pub fn index_workspace(",
      "fn main() {",
      "def read_manifest(path):",
      "struct Manifest {",
      "impl Drop for Store {",
      "    let mut total = 0;",
    ])
      expect(looksLikeDeclaration(text), text).toBe(true);
  });

  it("does not treat prose, calls or continuations as declarations", () => {
    for (const text of [
      "The freshness check stats every indexed file once.",
      "  return manifest.files[path]?.hash === hash;",
      "if (options.dimensions.length === 0) {",
      "// const x = 1 is how you declare a constant",
      "expect(store.count()).toBe(2);",
      "the class of failures this avoids",
    ])
      expect(looksLikeDeclaration(text), text).toBe(false);
  });

  it("accepts the false positive a line-start rule cannot avoid, and says so", () => {
    // A `const` inside a function body is not a declaration a caller reached for, and this rule boosts it
    // anyway. That is a deliberate trade: the boost is a multiplier on a rank, and #25's measurement is what
    // decides whether the trade pays — it did not, so the boost defaults to 0.
    expect(looksLikeDeclaration("  const local = compute();")).toBe(true);
  });

  it("finds a declaration anywhere in the chunk, not only on its first line", () => {
    expect(
      looksLikeDeclaration(
        'import { join } from "node:path";\n\nimport { readManifest } from "./manifest.js";\n\nexport function stateDir(root: string): string {',
      ),
    ).toBe(true);
  });
});
