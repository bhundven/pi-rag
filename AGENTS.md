# AGENTS.md

Project conventions for pi-rag. **This file is loaded every turn, so it stays short.** Reasoning,
measurements and design belong in [`docs/SPEC.md`](docs/SPEC.md) — read that before starting work.

## Read first

- [`docs/SPEC.md`](docs/SPEC.md) — the build spec. §3 measured facts are given; §10 lists what was
  rejected and must not be re-researched.
- [`test/e2e/README.md`](test/e2e/README.md) — the containerised test stack.

## Non-negotiables

1. **`npm run check` before every commit.** It must pass on its own, so a bisect stays meaningful.
   The same commands run in CI; if they differ, fix the difference.
2. **Every file type has a linter.** Adding a new file type adds its linter in the same commit.
   Never lint with a tool's defaults — commit the config.
3. **Ask before adding a tool or dependency.** Three runtime dependencies maximum; developer tools
   are separate but still need a reason.
4. **Measure, do not assume.** A claim about performance, ranking or correctness needs a number in
   the same change. If it cannot be measured here, record it as an open question.
5. **Conventional Commits, small and blunt.** One concern per commit. PR text says what changed and
   why it matters — nothing else.
6. **A worktree per branch, cut from `origin/main`** — never from another branch, because PRs are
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

`hadolint` and `yamllint` may not be installed locally; if missing, say so rather than skipping.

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

- `npm test` — unit
- `npm run test:pi` — the real CLI against the real extension; the only layer that sees what pi does
  with a return value
- `npm run test:e2e` — container stack, stub profile, no GPU required

The e2e stack is also the **experiment bench**: use its failure-injection knobs to test a claim, not
just to catch a regression.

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
