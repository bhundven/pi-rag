/**
 * `npm run check` and `.github/workflows/check.yml` are two lists of one gate (#34).
 *
 * They drifted for exactly the reason a paragraph cannot stop: a linter added to the workflow made CI
 * stricter than the local gate, so a green `npm run check` predicted nothing about CI, and one added
 * to `check` alone made CI blind to it. Both directions had happened. This test compares the two
 * lists, so the drift fails a run instead of being noticed later.
 *
 * What it can and cannot see: it compares **which npm scripts** each side runs, not what those
 * scripts do. A step that spells out its own commands instead of calling a script is therefore
 * outside the comparison on purpose, and has to be declared in `OUTSIDE_CHECK` with a reason — which
 * is what makes adding one a decision rather than an oversight.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Workflow steps that run something other than an npm script, and why.
 *
 * Every entry is a step the local gate does not have. `install linters` is setup (the tools are
 * assumed on `PATH` locally), and the e2e pair needs a container runtime and belongs with the client
 * run that #32 adds — the same commit that makes `test:e2e` exist.
 */
const OUTSIDE_CHECK: Readonly<Record<string, string>> = {
  "install linters":
    "installs the tools the lint steps call; locally they are on PATH",
  "e2e stack starts and is healthy":
    "needs a container runtime; the suite is #32",
  "stub teardown": "tears down what the step above started",
};

/** `npm run typecheck` and `npm test` name a script; `npm ci` does not. */
function scriptOf(command: string): string | undefined {
  return /^npm (?:run )?([\w:-]+)$/u.exec(command.trim())?.[1];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The scripts `npm run check` invokes, in order. */
function checkChain(): string[] {
  const pkg: unknown = JSON.parse(
    readFileSync(join(ROOT, "package.json"), "utf8"),
  );
  if (!isRecord(pkg)) throw new Error("package.json is not an object");
  const scripts = pkg["scripts"];
  if (!isRecord(scripts)) throw new Error("package.json has no scripts block");
  const check = scripts["check"];
  if (typeof check !== "string")
    throw new Error("package.json has no check script");
  return check
    .split("&&")
    .map((command) => command.trim())
    .filter((command) => command !== "");
}

interface WorkflowStep {
  readonly name: string;
  /** The command as written, `|` for a block, or `undefined` when the step runs nothing. */
  readonly run: string | undefined;
}

function workflowSteps(): WorkflowStep[] {
  const file = readFileSync(join(ROOT, ".github/workflows/check.yml"), "utf8");
  return file
    .split(/^ {6}- /mu)
    .slice(1)
    .map((block) => ({
      name:
        /^\s*name: (.+)$/mu.exec(block)?.[1] ??
        /^\s*uses: (.+)$/mu.exec(block)?.[1] ??
        "(unnamed)",
      run: /^\s*run:\s*(.+)$/mu.exec(block)?.[1]?.trim(),
    }));
}

describe("the gate's two lists", () => {
  it("runs the same npm scripts locally and in CI", () => {
    const local = checkChain()
      .map((command) => {
        const script = scriptOf(command);
        if (script === undefined)
          throw new Error(
            `\`check\` has a command that is not an npm script: ${command}`,
          );
        return script;
      })
      .toSorted();
    const ci = workflowSteps()
      .flatMap((step) =>
        step.run?.startsWith("npm ") === true ? [step.run] : [],
      )
      .filter((command) => command !== "npm ci")
      .map((command) => scriptOf(command) ?? command)
      .toSorted();

    // A vacuous pass is the failure mode this test exists to prevent, so prove both sides have content.
    expect(local.length).toBeGreaterThan(5);
    expect(ci.length).toBeGreaterThan(5);
    expect(ci).toEqual(local);
  });

  it("declares every CI-only step, with a reason", () => {
    const declared = Object.keys(OUTSIDE_CHECK).toSorted();
    const outside = workflowSteps()
      .filter((step) => step.run !== undefined && !step.run.startsWith("npm "))
      .map((step) => step.name)
      .toSorted();

    expect(outside).toEqual(declared);
    for (const reason of Object.values(OUTSIDE_CHECK))
      expect(reason.length).toBeGreaterThan(10);
  });
});

describe("the commit hook", () => {
  it("calls the gate's npm scripts rather than keeping a linter list of its own", () => {
    const file = readFileSync(join(ROOT, ".pre-commit-config.yaml"), "utf8");
    const entries = [...file.matchAll(/^\s*entry:\s*(.+)$/gmu)].map(
      (match) => match[1]?.trim() ?? "",
    );

    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries)
      expect(entry.startsWith("npm run "), entry).toBe(true);
    expect(entries).toContain("npm run check");
  });
});
