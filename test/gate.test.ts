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
 *
 * It also compares **order within a job**, because membership was not enough. `release.yml`'s publish
 * job ran the right scripts in the wrong order and failed the v0.6.0 release (#129), and a file-wide
 * scan of that file would have passed it: the `assets` job builds, and it comes first.
 */
import { readdirSync, readFileSync } from "node:fs";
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

// One array out of `tsconfig.json`, read textually rather than by parsing it. The file is JSONC and a
// `scripts/**/*.mts` glob holds a comment opener and closer with nothing between them, so a stripper
// turns it into `scripts*.mts`. Reading the field's own brackets needs no parser and no exemption.
function tsconfigList(field: "include" | "exclude"): string[] {
  const text = readFileSync(join(ROOT, "tsconfig.json"), "utf8");
  const body = new RegExp(`"${field}"\\s*:\\s*\\[([^\\]]*)\\]`, "u").exec(
    text,
  )?.[1];
  if (body === undefined)
    throw new Error(`tsconfig.json has no ${field} array`);
  return [...body.matchAll(/"([^"]*)"/gu)].map((match) => match[1] ?? "");
}

// `**` spans directories and `*` does not, which is all the patterns here use. `**/` also matches zero
// directories — that is how `scripts/**/*.mts` covers `scripts/test-pi.mts` and not only a
// subdirectory — so it cannot be spelled as `.*` followed by a literal slash.
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? "";
    if (char === "*") {
      if (pattern[index + 1] !== "*") {
        source += "[^/]*";
      } else if (pattern[index + 2] === "/") {
        index += 2;
        source += "(?:.*/)?";
      } else {
        index += 1;
        source += ".*";
      }
      continue;
    }
    source += "\\^$.*+?()[]{}|".includes(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`, "u");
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

interface WorkflowJob {
  readonly file: string;
  readonly job: string;
  /** The npm scripts the job runs, in order. Commands that are not npm scripts are dropped. */
  readonly scripts: string[];
}

/**
 * Every npm script each job of each workflow runs, in the job's own order.
 *
 * Per job, not per file: a file-wide scan of `release.yml` finds the `assets` job's build before the
 * `publish` job's typecheck, so it would pass the very ordering that failed the v0.6.0 release.
 * Job ids are the only top-level keys in a `jobs:` block at two-space indent.
 */
function workflowJobs(): WorkflowJob[] {
  const dir = join(ROOT, ".github/workflows");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml"))
    .flatMap((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const jobsAt = text.search(/^jobs:$/mu);
      if (jobsAt === -1) return [];
      const blocks = text.slice(jobsAt).split(/^ {2}([\w-]+):$/mu);
      const jobs: WorkflowJob[] = [];
      for (let index = 1; index < blocks.length; index += 2) {
        const job = blocks[index];
        if (job === undefined) continue;
        jobs.push({
          file,
          job,
          scripts: [
            ...(blocks[index + 1] ?? "").matchAll(
              /^\s*(?:-\s*)?run:\s*(npm .+)$/gmu,
            ),
          ].flatMap((match) => {
            const script = scriptOf(match[1] ?? "");
            return script === undefined ? [] : [script];
          }),
        });
      }
      return jobs;
    });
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
  it("builds before it typechecks, in every job of every workflow", () => {
    const jobs = workflowJobs();
    const typechecking = jobs.filter((job) =>
      job.scripts.includes("typecheck"),
    );

    // A vacuous pass would make this test decoration, so prove it found the jobs it is about.
    expect(jobs.length).toBeGreaterThan(2);
    expect(typechecking.length).toBeGreaterThan(1);
    for (const { file, job, scripts } of typechecking) {
      const where = `${file} job ${job}`;
      const build = scripts.indexOf("build");
      const typecheck = scripts.indexOf("typecheck");
      expect(build, `${where} typechecks without a build`).toBeGreaterThan(-1);
      expect(build, `${where} typechecks before it builds (#129)`).toBeLessThan(
        typecheck,
      );
    }
  });
});

describe("the typecheck program", () => {
  // `tsconfig.json` listed `src/` and `test/` only, so `tsc` had never read a bench or the pi harness
  // — and the harness runs inside this gate. The store benches import candidates that are installed on
  // demand, which is why they were left out until #126; `scripts/types/optional-modules.d.ts` declares
  // those modules present without describing them. An entry in `exclude` is a file where a `TypeError`
  // waits for its first run, so it is asserted here rather than remembered.
  it("reads every file in scripts/, so a mistake there is a red run and not a first run", () => {
    const include = tsconfigList("include");
    const exclude = tsconfigList("exclude");
    const scripts = readdirSync(join(ROOT, "scripts"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".mts"))
      .map((entry) => `scripts/${entry.name}`);

    expect(scripts.length).toBeGreaterThan(0);
    for (const file of scripts) {
      expect(
        exclude,
        `${file} is excluded from the typecheck program`,
      ).not.toContain(file);
      const covering = include.filter((pattern) =>
        globToRegExp(pattern).test(file),
      );
      expect(
        covering.length,
        `${file} matches no include pattern`,
      ).toBeGreaterThan(0);
    }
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
