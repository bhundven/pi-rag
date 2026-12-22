# Contributing

Short version: open a PR against `main`, make `npm run check` pass, keep the commit message blunt.

## Setup

Node 26 or newer. The toolchain is in [`docs/SPEC.md`](docs/SPEC.md) §8.

```bash
git fetch origin
git worktree add ../pi-rag-<topic> -b <type>/<topic> origin/main
cd ../pi-rag-<topic>
npm ci

# once per machine — either one
pip3 install --user pre-commit   # or: uv tool install pre-commit

# once per clone or worktree
pre-commit install --hook-type pre-commit --hook-type pre-push
```

**Always cut from `origin/main`, never from another branch.** PRs are squash-merged, so a branch's
commits are not ancestors of `main`; branching from another branch replays them into your PR.

## Before you push

```bash
npm run check
```

That is the whole gate: typecheck, oxlint, markdownlint, shellcheck, hadolint, actionlint, yamllint,
prettier, the unit tests, the build, the pi harness and `package:verify` — every gate in
`docs/SPEC.md` §8. The workflow calls the same npm scripts and `test/gate.test.ts` fails if the two
lists diverge, so a local pass predicts a CI pass apart from the e2e pair, which needs a container
runtime (#32). CodeQL is a separate script, not part of this list — see Tests below.

The pre-commit hook runs `npm run check` before the commit is written, and the pre-push hook runs
`npm run codeql` when the push touches source. Both live in
[`.pre-commit-config.yaml`](.pre-commit-config.yaml) as **one hook per gate, never one per linter**: a
linter list there would be a third copy of the gate, and `test/gate.test.ts` fails if a hook stops
calling an npm script. `git commit --no-verify` is the escape for work in progress — used on purpose,
not by habit, because the guarantee that matters is that every merged commit passes on its own, and a
commit that only passes together with the next one breaks `git bisect`.

The first push of a branch prints `fatal: Not a valid object name 000…^{commit}` from the pre-push
hook. It is pre-commit 4.7.0, not this repository: `hook_impl.py` hard-codes `Z40 = '0' * 40` as "the
remote ref does not exist", and this repository is SHA-256 (`git rev-parse --show-object-format`),
where that null ID is 64 zeros. The probe fails, pre-commit falls back to diffing the branch's first
ancestor, and the hooks run on the right files — the `fatal` line is the failed probe reporting
itself, not a skipped check. Upstream's `main` still carries the constant (checked 2026-12-22), so a
newer pre-commit does not silence it.

## Commits and pull requests

[Conventional Commits](https://www.conventionalcommits.org/), small and blunt.

```text
feat(search): scope results by path hint
fix(indexer): honour .gitignore on a resume pass
```

One concern per commit. The body explains only what the diff does not. No self-justification, no
argument against approaches nobody took.

PR descriptions: what changed and why it matters, in a few sentences. The reviewer has the diff.

**Every change is a PR — docs-only edits and CI fixes included.** `main` takes squash-merges and
nothing else: branch protection rejects a push to it for admins too, so there is no direct-commit
path, and `gh pr merge --admin` is not one either. A workflow fix also needs `gh pr update-branch <n>`
for any PR already open, because a PR runs the workflow from its own head commit.

## Where work is tracked

[The issue tracker](https://github.com/bhundven/pi-rag/issues) is the plan: what is next, what is
in progress, what is left. Each issue says what "done" means; [#17](https://github.com/bhundven/pi-rag/issues/17)
is the build order. `docs/` records decisions and the evidence behind them, never status — a document
that says something is not built is a bug.

Pick an issue rather than an idea from the prose, and close it in the same pass as the work. The
maintainer's board mirrors those issues by priority; it is private, so the tracker is the record
everyone can read.

## Tests

- `npm test` — unit
- `npm run test:pi` — the real CLI against the real extension, with a stub provider and assertions on
  the session file: the only layer that sees what pi does with a tool's return value
- `npm run test:e2e` — the container stack; see [`test/e2e/README.md`](test/e2e/README.md) (issue #32)
- `npm run codeql` — CodeQL with the **same suite CI runs** (`security-and-quality`), on the working
  tree. Not part of `npm run check` because it builds a database and takes a minute or two; **run it
  before pushing a change that touches source**, so a finding is a local failure rather than a security
  alert someone reads the next day. Needs the CodeQL CLI on `PATH`.

If you add a file type, add its linter in the same commit. If you add a claim about performance or
ranking, add the measurement.

## Design changes

Read [`docs/SPEC.md`](docs/SPEC.md) first. §3 lists measured facts — do not re-derive them. §10 lists
what was rejected and why — do not re-propose it without a measurement that contradicts it.

A change that contradicts the spec should update the spec in the same PR.

## Security

Do not open a public issue for a vulnerability. See [`SECURITY.md`](SECURITY.md).
