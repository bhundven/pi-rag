# AGENTS.md

Project conventions for pi-rag. **Loaded every turn, so it stays short.** Reasoning, measurements and
detail live in [`docs/SPEC.md`](docs/SPEC.md); failures this project has already had, and the rule each
produced, in [`docs/LESSONS.md`](docs/LESSONS.md).

## Read first

- [`docs/SPEC.md`](docs/SPEC.md) — the build spec. §3 measured facts are given; §10 lists what was
  rejected and must not be re-researched.
- [`test/e2e/README.md`](test/e2e/README.md) — the containerised test stack.

## Project state lives in GitHub

**The board is the plan; the docs are the reasoning.** Before deciding what to do, read the tracker,
not the prose.

| question | source of truth | read it with |
|---|---|---|
| what is next, what is left | [the pi-rag board](https://github.com/users/bhundven/projects/4) — **private**, so an agent authenticated as the maintainer can read it and nobody else can | Projects MCP `projects_list` / `projects_get`, or `gh project item-list 4 --owner @me` |
| what "done" means for an item | its issue — the public form of the same plan | Issues MCP `issue_read` / `list_issues` / `search_issues`, or `gh issue view <n>` |
| why a decision was made | `docs/SPEC.md`, `docs/LESSONS.md` | `read` |

- **`Priority` is the build order**: P0 the pre-design spikes (epic #41, closed — nothing open is P0),
  **P1 the critical path** — the next build step and the gate that makes a green run mean something —
  **P2 the rest of the build order** and the instrument gaps behind it, **P3 repository state and
  follow-ups**. The `search_semantic` milestone (#23) is reached, so P1 ranks the tools that remain
  rather than a path to it. Epic #17 holds the build steps as sub-issues.
- **Status is the project's `Status` field** — not an issue's planning status, not a document. One
  place, or it disagrees with itself. An item is done when it is closed **and** its card is `Done`.
- **`Status` is for leaves; an epic has none.** A container's state is its children's, and a stored
  copy drifts the moment a child moves because nothing recomputes it — the failure `docs/LESSONS.md`
  records as "one fact, several records". The four epics (#15, #16, #17, #41) carry no `Status` on
  purpose. They keep `Priority`, which states when a container's work happens: a plan, not state.
  Derive an epic's state from `gh api repos/bhundven/pi-rag/issues/<n>/sub_issues` when you need it;
  an epic is closed when its last child closes. GitHub's `Sub-issues progress` column is **not** a
  substitute — it has no API value, so nothing can check it.
- **Never link the board from documentation a user reads** (README, CONTRIBUTING, `docs/`) — it is
  private, so the URL is dead text to everyone but the maintainer. Point at the issue, the epic, or
  the issues list instead. This file names the board because an agent holding the maintainer's
  credentials is the one reader who can open it.
- **Update the tracker in the same pass as the work.** A merged PR whose card stays in `Backlog` is a
  stale record, and a board update leaves no diff for a reviewer to catch (`docs/LESSONS.md`).
- **A document must not state what is not yet built.** If a doc says "not yet implemented", that is a
  bug: link the issue instead. Status tables in prose went stale after every change; that is why they
  are gone.
- **Work named in a comment is not tracked work.** An issue comment, a review reply or a PR thread that
  says "this also needs X" has filed nothing. File X in the same pass, or say explicitly that it is
  deferred. Spike #43's thread said the golden set must grow and no ticket existed for it until #68.
  The same failure as status in prose, one level up: prose in a thread is not a plan.

## Non-negotiables

1. **Every change goes through a pull request.** Never push to `main` — it is protected for admins
   too. Branch from `origin/main`, open a PR, let `check` pass, squash-merge. A docs-only edit is
   still a PR. A CI fix does **not** reach an open PR, which runs the workflow from its own head
   commit: after fixing CI, `gh pr update-branch <n>` the open PRs.
2. **`npm run check` before every commit**, and it must pass on its own so a bisect stays meaningful.
   It runs every linter, the tests, the build and the package check; the `pre-commit` hook in
   `.pre-commit-config.yaml` runs it, so the rule is a mechanism rather than a memory. That config
   holds **one hook per gate** — `npm run check`, and `npm run codeql` before a push that touches
   source — never one per linter: a linter list there would be a third copy of the gate, and
   `test/gate.test.ts` fails if a hook stops calling an npm script. `--no-verify` is for work in
   progress; the hook is what makes a merged commit's green mean something.
3. **Every file type has a linter**, added in the same commit as the file type. Commit the config;
   never lint with a tool's defaults.
4. **Ask before adding a tool or dependency.** Three runtime dependencies maximum; developer tools
   are separate but still need a reason.
   **Update the documentation in the same change** — a `gh api` setting, a `dnf install` or a version
   bump leaves no diff, so nothing reminds you afterwards and the docs keep the old value.
5. **Measure, do not assume.** A claim about performance, ranking or correctness needs a number in
   the same change, and when the claim is about model work it also records the evidence that the
   model ran — endpoint, model, and the GPU load that proves it. If it cannot be measured, record it
   as an open question.
   **Elapsed time is a measurement too.** "For weeks", "long-standing", "months ago" are impressions,
   and this repository is young enough that they are usually false: a bug that sat "for weeks" in fact
   sat nine hours, in a repository twenty hours old. Every duration comes from `git log --date=iso`
   (or `gh api … .created_at`, an issue's `closedAt`); if the phrase arrives before the timestamp does,
   that is the signal to run the command.
6. **Conventional Commits, small and blunt.** One concern per commit. PR text says what changed and
   why — nothing else.
7. **Never `git reset --hard`.** It is not a way to revert or fix a change; it is how state is lost.
   Revert with `git revert` once a commit is shared, `git commit --amend` or `git switch -c` while it
   is local, and fix forward otherwise. `--soft` is fine. Blanket discards (`git checkout -- .`,
   `git clean -fdx`) and moving `main`'s ref need asking first.

## Commands

| | |
|---|---|
| `npm run check` | the whole gate — use this, not the individual steps |
| `npm test` | unit only, for a fast loop |
| `npm run build` | emit `dist/` |
| `npm run package:verify` | assert the tarball contains the entry and no sources |

E2E stack (the stub services are verified healthy; the client suite is issue #32):

```bash
docker compose -f test/e2e/compose.e2e.yaml --profile stub up -d \
  --wait --wait-timeout 90 stub-embed stub-rerank stub-chat
```

On podman, `--wait` does **not** fail on an unhealthy service — see `test/e2e/README.md` before
trusting a green stack there.

A script named in an open issue is not in `package.json` yet — check before running it, rather than
assuming a documented command works.

## Waiting for CI

**The blocking command is the notification.** Run it in the **background** and the completion arrives
as a message carrying the exit code — so start it, do other work, and do not look at it again.

```bash
gh run watch <id> --exit-status        # blocks; non-zero if the run failed
gh pr checks <n> --watch               # blocks until every check finishes, printing each one
```

**Never `sleep` and snapshot a log.** That is polling with extra steps, and it reads a half-written
file as if it were a result. The same applies to a container health check or a long build: background
the blocking command, not a loop.

Two outputs that look like failures and are not:

- **`no checks reported on the branch`** — the `pull_request` runs take a few seconds to register, so
  this right after `gh pr create` is too early, not red. Wait for the run to exist:
  `gh run list --branch <branch> --limit 3`.
- **`gh pr checks` reporting the previous commit's suites** after a bot push. Query the head commit
  instead — branch protection uses these, and it decides the merge:

```bash
sha=$(gh pr view <n> --json headRefOid --jq .headRefOid)
gh api "repos/bhundven/pi-rag/commits/$sha/check-runs" \
  --jq '.check_runs[] | "\(.name): \(.status)/\(.conclusion)"'
```

## Releases

Every change earns a version: `docs` and `ci` are changes to the repository like any other, the
changelog records all of them, and release-please picks the level from the commit type — `feat` or a
breaking change is a minor, `fix` and everything else is a patch (major waits for 1.0.0). Merge the
release PR as it accumulates; closing one is "not yet", not "nothing here". Never release to test the
release pipeline — opening the PR already runs the gate. The first release was the one exception,
because release-please needed a manifest version and a tag before it could compute later bumps. Detail
in SPEC §11.

## Code navigation

`search_semantic`, `get_file_skeleton` and `find_usages` are what this project builds, so they are
unavailable until it is installed and indexed. Until then use `read` and `grep`; a missing tool is not
a failure.

## Facts worth remembering

- **Markdown is markdownlint's job, not prettier's** — running both fights over line wrap and tables.
- **TypeScript is linted by `oxlint --type-aware`**, not `typescript-eslint`: the latter needs the
  compiler API and refuses TypeScript 7, and pulls 71 packages against 4.
- **This is a pi extension, not an OpenCode plugin.** Do not assume parity with other harnesses.
- **No machine in the defaults.** No paths, hostnames, hardware, model names or ports.
- **Never ask for a path we can derive** — resolve it at runtime instead.
- **A silent fallback is a bug.** Degrade loudly and name what is degraded.

## Ending a session

Close with a short retrospective and act on it: what went well (the practice to repeat), what went
badly (the specific step), and what changes as a result — a rule here, an entry in `docs/LESSONS.md`,
or a test. If nothing changes, it was a mood rather than a lesson.
