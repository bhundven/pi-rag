# Lessons

Concrete failures this project has already made, recorded so the reasoning behind a rule is visible
rather than remembered. Each entry is a real change that shipped to `main` and had to be fixed, or a
claim that was wrong.

This file is not a changelog. It exists so that a rule in [`AGENTS.md`](../AGENTS.md) can point at
evidence, and so a future session can recognise the same shape before repeating it.

## Why every change goes through a pull request

`main` was pushed to directly about twenty times in one session. At least six of those pushes existed
only to fix the previous one, and four of them left `main` red. None of it was necessary.

| what happened | what a PR would have caught |
|---|---|
| `hadolint Dockerfile*` failed because there is no root `Dockerfile`; the glob stayed literal and hadolint reported a missing path | the first green run in the branch, before `main` saw it |
| fixed that with `nullglob` — then the same failure appeared on an open Dependabot PR, because a fix on `main` does not reach an existing PR's head commit | nothing; this one is an ordering rule, see below |
| `echo "$(go env GOPATH)/bin" >> $GITHUB_PATH` did not affect the *current* step, so `actionlint: command not found` | one run in a branch |
| `shellcheck ... \|\| echo` made the step unable to fail, so the gate reported success on any finding | nothing — but it was found while reviewing, not while shipping |
| `build` and `package:verify` were in `npm run check` locally but not in CI, so CI could pass while the package did not build | the divergence is invisible until someone reads both |
| `AGENTS.md` told agents to run `npm test:pi` and `npm run test:e2e`, which did not exist | a reader would hit it immediately |

Every one is a single-iteration fix *inside* a branch and a red `main` when pushed directly. The rule
is not ceremony: it is the difference between one green run and a broken default branch.

### The ordering rule that a PR does not fix by itself

**A workflow is taken from the PR's own head commit.** A fix merged to `main` does not repair an open
PR. If a CI step is broken, every open PR keeps running the broken version until its branch is updated
— so after fixing CI, rebase the open PRs (`gh pr update-branch <n>`) rather than waiting for them to
go green on their own.

## Claims that were wrong, and the check that would have caught each

| claim | reality | the check |
|---|---|---|
| "`enforce_admins: false` means admins must meet the gate" | the flag names the *restriction*; `false` **exempts** admins | read the value back with `gh api` and state its meaning explicitly |
| "base images are pinned by digest" | they were pinned by tag | `grep -h '^FROM' test/e2e/Dockerfile.*` |
| "`hadolint` and `yamllint` are not installed" | both were installed | `command -v` before documenting absence |
| "`actions/checkout#1843` is open, do not upgrade past the workaround" | `v6.0.3` fixed it in `#2439`; the workaround was already redundant | read the release notes of the version being proposed |
| "a release PR gets no checks" | it gets them, with conclusion `action_required` — held for approval | `gh api .../commits/<sha>/check-runs` |
| "`gh pr checks` shows the PR's status" | after a bot push it can show the *previous* commit's suites | query the head commit's check-runs |
| a merge conflict in a release PR means the changes disagree | it meant release-please had failed and never rebuilt the branch | read the last run's log before resolving by hand |
| "lockfiles are excluded from the corpus" (`bench/README.md`, the module's own comment) | nothing excluded them: `isTextFile("package-lock.json")` was true, so 109 of 291 chunks (37%) of the corpus were a generated lockfile | a test that asserts the skip, beside the rule — the sentence had no code behind it and no test noticed |
| "this number came from the stack the compose file describes" | the same compose file ran two different things. A Docker Desktop client container is a VM, so `/sys/class/drm` is the VM's and the bench printed `gpu: not visible` — nothing proved the model ran. The stub profile's client image was also a stale pre-`fedora:45` build the compose file no longer described | read the container's own markers before citing the number: `/run/.containerenv` vs `/.dockerenv`, `cat /etc/os-release`, `podman inspect … .Mounts .RW`, `docker image inspect … .Config.Entrypoint` |

These were not the document "going stale by itself". In every case **a change was made and the record
of it was not updated in the same pass** — settings applied through `gh api`, a dependency installed, a
version bumped. Nobody went back to the file afterwards.

The pattern is therefore about the shape of the work, not the trustworthiness of prose: **a change
outside the repository leaves no diff.** Code and its documentation land in one commit, so the
mismatch is visible in review. A `gh api` call that flips a branch-protection flag, or a `dnf install`,
produces nothing in `git status` — the document silently keeps the old value, and the next reader has
no reason to doubt it.

So: **update the record in the same pass as the change**, and when the change was made outside git,
read the file back against the API afterwards rather than trusting that you remembered.

A measurement has a version of this too. **The environment identifies itself; the number is only as
trustworthy as that line.** The bench prints the model from `/props`, the sampled GPU load and the OS
release for exactly this reason — read that header and name the runtime and image beside the number,
instead of describing the stack you meant to run. Two runs of one compose file are two stacks.

## One fact, several records

A release is described in four objects: a commit on `main`, the manifest version, the git tag, and the
`autorelease: pending` → `autorelease: tagged` label on its pull request. Each is written by a
different step of one process.

A failure partway through leaves the remainder looking fine, and the error names the symptom rather
than the gap:

```text
Invalid previous_tag parameter
```

That appeared twice from one cause — the manifest claimed a version was released and no matching tag
existed. release-please bumps the manifest when a release PR merges and tags in the same run; when
tagging failed, the two disagreed permanently and nothing self-healed.

### The failure that reports success

Worse than that: the tag and release were created by hand, but the pull request label was never flipped
to `autorelease: tagged`. Every later run then found a merged-but-untagged release PR and aborted **by
design**:

```text
There are untagged, merged release PRs outstanding - aborting
```

No red build. No new release PR. Three commits landed and nothing appeared to be wrong, because the
symptom was *absence*, not failure — and an aborted-by-design run exits successfully.

| completed | not completed | presented as |
|---|---|---|
| PR merged, manifest bumped | tag creation | `Invalid previous_tag parameter` |
| tag created by hand | GitHub release object | missing release page, no error |
| tag and release created | label flipped to `tagged` | **silence** — no release PR ever again |

So: **repairing a tool's partial state is not finished until every object it tracks agrees, and the
tool proceeds on its own.** After intervening by hand, run it again and confirm it moves, rather than
assuming the visible symptom was the whole problem.

Where duplication is unavoidable — a version in `package.json`, `package-lock.json`, the manifest and a
tag — verify they agree after any operation that touches one of them.

## The same scripts in another order are not the same gate

`test/gate.test.ts` exists so that `npm run check` and `check.yml` cannot drift (#34). It compares
**which** npm scripts each side runs. Neither the test nor the table in SPEC §8 said anything about the
order, and a third list — `release.yml` — was not in the comparison at all.

So when #127 added `scripts/**/*.mts` to the typecheck program, and those scripts import `../dist/…`,
exactly one job in the repository broke: the release's `publish` job, which ran `typecheck` before
`build`. It failed the `v0.6.0` release with 14 errors — 12 unresolved `../dist/…` imports — and
skipped the tests, the build and both publishes.

| what looked true | what was true |
|---|---|
| the gate is the same locally and in CI | the same scripts, in a different order, in a third file |
| a released version is published | `assets` published the tarball; `publish` died three steps earlier |
| the release page proves the release worked | it renders identically whether or not the mirror ran |

The rule: **a duplicate of a sequence has to be compared as a sequence**, or the check proves
membership and nothing else. The order requirement was written down — in a comment in `check.yml`, in
the CI column of a table, and in the paragraph explaining why build comes first — and every one of
those places is one a machine does not read. `test/gate.test.ts` now compares the order within each
job (#131), and it is per job for this reason: a scan of the whole file finds `assets`' build above
`publish`'s typecheck and clears the file that failed.

## Silent fallbacks, which are the most expensive kind

Three shipped in one session:

- `shellcheck ... || echo "no shell scripts yet"` — swallowed findings, and there *were* scripts.
- `if command -v hadolint; then ... else echo skipping; fi` — on a stock runner hadolint is absent, so
  the step never ran while the gate claimed to check Dockerfiles.
- A regex outline that reported "no declarations" when grammars were missing, indistinguishable from a
  file with none.

A fallback is fine when it is loud and named. A fallback that produces plausible output in place of
the real thing costs hours, because nothing points at the cause.

## Status in prose is a record nothing can check

Every status sentence in this repository was correct when written and wrong within a session.

| the sentence | how it aged |
|---|---|
| `SPEC.md` §11: two settings "disabled — API refuses the change" | still true, but stated as live state with no way to tell |
| `SPEC.md` §11: "Remaining red, all one cause: no `package-lock.json`" | the lockfile landed; the paragraph read as a current defect |
| `SPEC.md` §13: `test:pi` "not yet implemented" | correct, and it has to be edited again the day it exists |
| `AGENTS.md`: "`npm run test:pi` does not exist yet" | a warning in the file loaded every turn, about a state that expires |
| `test/e2e/README.md`: "the client image does not build yet" | same fact in a second place, so two edits to one change |

None of these drifted because someone was careless. They drifted because **prose is the wrong medium
for a value that changes**, and there is no check that can fail when it goes stale.

The rule that follows: **three media, three jobs.** A decision and its evidence are prose, because they
stop changing. What is left and what is next is the tracker, which is edited in place. What the
configuration *is* is a check that reads it back, because only a check can notice.

A status table in a document has none of the three: it is not a decision, nothing updates it, and
nothing verifies it.

## A test that fakes the host proves the fake

`search_semantic`'s entry was first tested by calling the factory with a hand-built `ExtensionAPI`.
The record was cast from a partial object, and the type-aware lint rejected it — correctly, and for a
different reason than "casting is bad": the test would have passed whether or not pi could load the
extension, because the thing under test was the stand-in.

The fix was not a suppression. The tool definition became an exported value the unit test asserts
directly (its schema, its bounds, its prompt text), and whether pi *delivers* it became `test:pi`'s
question — the layer that can answer it. One property moved to the layer that can see it, and the
assertion got stronger rather than weaker.

Two smaller cases from the same session, both the same shape:

- the first `test:pi` used `spawnSync`, which blocks the event loop that had to serve the stub
  embeddings endpoint, so the tool timed out at 30 s against a healthy endpoint. The tool was right;
  the harness was broken.
- the first assertion on a result's text demanded `file:start-end`, but a single-line chunk prints
  `file:line`. The format was tested from the prose that described it rather than from the code that
  produced it.

The rule: **when a test and the host disagree, find out which one is wrong before changing either**,
and put the assertion where the behaviour actually happens.

## A comparison that cannot see its subject reports zero

The rerank comparison printed identical metrics for "fused order" and "fused, then reranked", twice, and a
`rerank requests 0` counter next to them. The feature had never run: once because a merged result's key
names a range no row holds, so every document came back empty, and once because an edit that was supposed
to forward the option did not apply. Both runs looked like **a measurement**, not like a bug — identical
numbers read as "rerank changes nothing", which is a claim one might have written down.

The fix is not care, it is an assertion: when the bench is given a reranker it now throws unless the
retrieval reports `rerank`, so a comparison whose subject is absent fails instead of printing.

The general shape, and the reason it is here rather than in a commit message: **a measurement harness must
assert that the thing it measures was present.** A counter of zero next to your result is not decoration —
it is the only difference between "no effect" and "nothing happened", and the two are indistinguishable
from the numbers alone. `bench/README.md`'s GPU line and the `INPUTS CHANGED` warning exist for the same
reason: a number that cannot say what produced it is not evidence.

## The retrospective

End every session by writing down:

1. **What went well** — the practice that should be repeated, not the result.
2. **What went badly** — the specific step, not the general area.
3. **What changes as a result** — a rule in `AGENTS.md`, an entry here, or a test. If nothing changes,
   the retro was a mood, not a lesson.

Add the concrete case to this file when it explains an existing rule. Do not add a rule for a problem
that happened once and is already covered.
