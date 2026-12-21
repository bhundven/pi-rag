# AGENTS.md

Project conventions for pi-rag. **This file is loaded every turn, so it stays short.** Reasoning,
measurements and design belong in [`docs/SPEC.md`](docs/SPEC.md) — read that before starting work.

## Read first

- [`docs/SPEC.md`](docs/SPEC.md) — the build spec. §3 measured facts are given; §10 lists what was
  rejected and must not be re-researched.
- [`test/e2e/README.md`](test/e2e/README.md) — the containerised test stack.
- [`docs/LESSONS.md`](docs/LESSONS.md) — failures this project has already had, and the rule each one
  produced. Read it before assuming a rule is arbitrary.

## Non-negotiables

1. **Every change goes through a pull request — never push to `main`.** Branch from `origin/main`,
   open a PR, let `check` pass, squash-merge. `main` is protected against direct pushes for admins
   too, so this is enforced rather than expected. A docs-only edit is still a PR.
   Why: a session that pushed directly left `main` red four times and used six pushes to fix earlier
   ones. Every one would have been an iteration inside a branch. [`docs/LESSONS.md`](docs/LESSONS.md)
   has the list.
   **A CI fix does not reach an open PR** — its workflow comes from its own head commit. After fixing
   CI, `gh pr update-branch <n>` on the open PRs, or they keep running the broken step.
2. **`npm run check` before every commit.** It must pass on its own, so a bisect stays meaningful.
   The same commands run in CI; if they differ, fix the difference.
3. **Every file type has a linter.** Adding a new file type adds its linter in the same commit.
   Never lint with a tool's defaults — commit the config.
4. **Ask before adding a tool or dependency.** Three runtime dependencies maximum; developer tools
   are separate but still need a reason.
5. **Measure, do not assume.** A claim about performance, ranking or correctness needs a number in
   the same change. If it cannot be measured here, record it as an open question.
6. **Conventional Commits, small and blunt.** One concern per commit. PR text says what changed and
   why it matters — nothing else.
7. **A worktree per branch, cut from `origin/main`** — never from another branch, because PRs are
   squash-merged and the original commits are not ancestors. Prune merged branches with the merged
   PR head list, not `git branch --merged` (it cannot see squash merges). See SPEC §8.

## Lint commands

| type | command |
|---|---|
| `.ts` | `oxlint --type-aware --deny-warnings` |
| `.md` | `markdownlint-cli2` (config: `.markdownlint-cli2.yaml`) |
| `.sh` | `shellcheck test/e2e/*.sh scripts/*.sh` |
| Dockerfile | `hadolint Dockerfile* test/e2e/Dockerfile*` |
| workflows | `actionlint` (needs `.github/workflows/` to exist) |
| YAML | `yamllint .github/` |
| code, config | `prettier --check` — **never on `*.md`**, markdownlint owns that |

`hadolint` reads `.hadolint.yaml` (DL3018 disabled — the base image tag is the pin).
`oxlint` is a devDependency, so `npx oxlint` matches the lockfile exactly.

## Releases

A release PR is a proposal, not a to-do. **Merge it only when the changelog contains at least one
`feat` or `fix`** — `docs`/`ci`/`chore`/`build`/`test`/`refactor` alone describe nothing a user can
act on.

**Never release to test the release pipeline.** Opening the PR already runs the full `check` suite;
merge to ship, not to find out whether shipping works. Closing a release PR is safe — release-please
recreates it as commits accumulate.

**The first release is the one exception** — release-please needs a manifest version and a tag before
it can compute later bumps, so `v0.1.0` is merged to initialise the process. One time only. See
`docs/SPEC.md` §11.

## Waiting for CI

**Never `sleep` and re-check.** Use a blocking command so the shell reports completion:

```bash
gh run watch <id> --exit-status          # blocks; non-zero if the run failed
gh pr checks <n> --watch --fail-fast     # blocks until every check finishes
gh event listen --resource <pr-url> \
  --event com.github.pull_request.check_suite.status.changed.v1   # event-driven, no polling
```

Read the commit's own check-runs before trusting `gh pr checks` — after a bot push it can report the
previous commit's results. See `docs/SPEC.md` §8.

## Testing

Implemented today:

- `npm test` — unit (vitest)
- `npm run check` — the whole gate: typecheck, lint, format, unit, build, package contents

**Not yet implemented, despite being described in the spec:** `npm run test:pi` (the pi harness) and
`npm run test:e2e` (the client suite). Do not run them expecting success — add the script in the same
commit that adds the tests. The e2e *stack* itself works and is verified; only the client suite that
runs against it is missing:

```bash
docker compose -f test/e2e/compose.e2e.yaml --profile stub up -d \
  --wait --wait-timeout 90 stub-embed stub-rerank stub-chat
```

The stack is also the **experiment bench**: its failure-injection knobs exist to test a claim, not
only to catch a regression.

## Code navigation

- Search before reading: `search_semantic` over grep where an index exists.
- `get_file_skeleton` before reading a large file; then read the range you need.
- `find_usages` before changing a symbol's signature or deleting it.

**Caution:** these tools are what this project builds. Until pi-rag is installed and indexed, they
are unavailable — fall back to `read` and `grep` rather than assuming a missing tool means failure.

## Facts worth remembering

- **Markdown is markdownlint's job, not prettier's.** Running both fights over line wrap and table
  pipes.
- **Linting TypeScript uses `oxlint`, not `typescript-eslint`.** `typescript-eslint` needs the
  compiler API and refuses TypeScript 7; `oxlint --type-aware` does not, and pulls 4 packages
  instead of 71.
- **This is a pi extension, not an OpenCode plugin.** Do not assume API or behaviour parity with
  other harnesses.
- **No machine in the defaults.** No paths, hostnames, hardware, model names or ports in code or
  docs.
- **Never ask the user for a path we can derive.** Anything we depend on resolves at runtime
  (`import.meta.resolve`, walking `node_modules`) — an absolute path in config breaks on the next
  install and fails silently.
- **A silent fallback is a bug.** If a feature degrades (no grammars, no endpoint, no index), say so
  once and name what is degraded. Returning the fallback's output as if it were the real thing
  costs hours of debugging.

## Ending a session

Always close with a short retrospective, and act on it:

1. **What went well** — the practice to repeat, not the result to celebrate.
2. **What went badly** — the specific step, not the general area.
3. **What changes** — a rule here, an entry in [`docs/LESSONS.md`](docs/LESSONS.md), or a test. If
   nothing changes, it was a mood rather than a lesson.

Record the concrete case in `docs/LESSONS.md` only when it explains a rule that already exists; do
not add a rule for something that happened once and is already covered.
