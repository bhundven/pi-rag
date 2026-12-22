# Changelog

## 0.8.0 (2026-12-22)

## What's Changed
* feat(wiki): wiki_graph and wiki_lint, over wiki/ in the workspace by @bhundven in https://github.com/bhundven/pi-rag/pull/147
* docs: Fix AGENTS.md by @bhundven in https://github.com/bhundven/pi-rag/pull/150
* docs: say which wiki a reference means by @bhundven in https://github.com/bhundven/pi-rag/pull/152


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.7.0...v0.8.0

## 0.7.0 (2026-12-22)

## What's Changed
* feat(usages): find_usages, a lexical scan that names what it cannot tell apart by @bhundven in https://github.com/bhundven/pi-rag/pull/144


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.6.1...v0.7.0

## 0.6.1 (2026-12-22)

## What's Changed
* docs: record the v0.6.0 release, and the order that broke its publish by @bhundven in https://github.com/bhundven/pi-rag/pull/130
* ci(release): build before typecheck in publish, and test the order by @bhundven in https://github.com/bhundven/pi-rag/pull/132
* docs: record the v0.6.0 republish, and why it needed a dispatch by @bhundven in https://github.com/bhundven/pi-rag/pull/135
* docs: every change earns a version, so a docs push is a patch release by @bhundven in https://github.com/bhundven/pi-rag/pull/137
* docs: state the bump level as a table, because a fix is a patch too by @bhundven in https://github.com/bhundven/pi-rag/pull/139
* docs: every change is a PR, and remove the two places that said otherwise by @bhundven in https://github.com/bhundven/pi-rag/pull/140
* fix(gate): read the store benches, with presence declarations rather than shims by @bhundven in https://github.com/bhundven/pi-rag/pull/142


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.6.0...v0.6.1

## 0.6.0 (2026-12-22)

## What's Changed
* feat(gate): run the four CI linters locally, and fail when the two lists diverge by @bhundven in https://github.com/bhundven/pi-rag/pull/110
* ci(gate): run the gate from a pre-commit hook, one hook per gate by @bhundven in https://github.com/bhundven/pi-rag/pull/112
* chore(deps): configure Renovate before the app is installed by @bhundven in https://github.com/bhundven/pi-rag/pull/114
* fix(deps): un-ignore test/ so Renovate sees the e2e Dockerfiles by @bhundven in https://github.com/bhundven/pi-rag/pull/117
* chore(deps): group non-major updates, and cap the PRs Renovate may open by @bhundven in https://github.com/bhundven/pi-rag/pull/118
* fix(deps): hold docker major bumps for approval, because fedora:46 is rawhide by @bhundven in https://github.com/bhundven/pi-rag/pull/119
* chore(deps): let Renovate open PRs itself, cap the queue at five, retire Dependabot by @bhundven in https://github.com/bhundven/pi-rag/pull/120
* chore(deps): update dependency hadolint/hadolint to v2.17.0 by @renovate[bot] in https://github.com/bhundven/pi-rag/pull/121
* fix(deps): keep approval-gated packages out of the routine update group by @bhundven in https://github.com/bhundven/pi-rag/pull/122
* chore(deps): open every dependency PR automatically, and cap fedora by name by @bhundven in https://github.com/bhundven/pi-rag/pull/124
* chore(deps): update dependency katex to ^0.19.0 by @renovate[bot] in https://github.com/bhundven/pi-rag/pull/123
* chore(deps): update dependency oxlint to v1.99.0 by @renovate[bot] in https://github.com/bhundven/pi-rag/pull/125
* fix(gate): typecheck scripts/, where 24 errors and a broken command were hiding by @bhundven in https://github.com/bhundven/pi-rag/pull/127
* docs(agents): make elapsed time a measurement, because I got it wrong twice by @bhundven in https://github.com/bhundven/pi-rag/pull/128

## New Contributors
* @renovate[bot] made their first contribution in https://github.com/bhundven/pi-rag/pull/121

**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.5.0...v0.6.0

## 0.5.0 (2026-12-22)

## What's Changed
* feat(skeleton): get_file_skeleton, with grammars resolved from the package (#28) by @bhundven in https://github.com/bhundven/pi-rag/pull/106
* docs: correct what the docs claim about the gate, the dependencies and the parse by @bhundven in https://github.com/bhundven/pi-rag/pull/108


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.4.0...v0.5.0

## 0.4.0 (2026-12-22)

## What's Changed
* docs(spec): the release the automation completed, with the numbers (#80) by @bhundven in https://github.com/bhundven/pi-rag/pull/97
* feat(store): verify and repair the keyword index, and detect an emptied store (#24) by @bhundven in https://github.com/bhundven/pi-rag/pull/99
* feat(search): fuse the keyword and vector legs, and score what ships (#25) by @bhundven in https://github.com/bhundven/pi-rag/pull/100
* feat(search): measure the declaration boost, and default it off (#25) by @bhundven in https://github.com/bhundven/pi-rag/pull/101
* fix(security): clear the five code-scanning alerts, and run CodeQL locally (#84) by @bhundven in https://github.com/bhundven/pi-rag/pull/102
* docs: separate the deliberate LanceDB references from the stale one (#21) by @bhundven in https://github.com/bhundven/pi-rag/pull/103
* feat(search): the reranker runs, and the measurement says keep it off (#25) by @bhundven in https://github.com/bhundven/pi-rag/pull/104


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.3.0...v0.4.0

## 0.3.0 (2026-12-22)

## What's Changed
* feat(store): sqlite-vec behind a types interface, with a persisted keyword index by @bhundven in https://github.com/bhundven/pi-rag/pull/81
* feat(indexer): walk, chunk, embed, write, incrementally by @bhundven in https://github.com/bhundven/pi-rag/pull/83
* build: drop the three rejected store candidates from devDependencies by @bhundven in https://github.com/bhundven/pi-rag/pull/86
* feat(indexer): the freshness check a search must be able to trust (#23 part 1) by @bhundven in https://github.com/bhundven/pi-rag/pull/87
* feat(search): scoped retrieval, over-fetching exactly enough (#23) by @bhundven in https://github.com/bhundven/pi-rag/pull/88
* feat(search): search_semantic's body, fail-open and freshness included (#23) by @bhundven in https://github.com/bhundven/pi-rag/pull/89
* feat(extension): register search_semantic, and be a pi package (#23) by @bhundven in https://github.com/bhundven/pi-rag/pull/90
* test(pi): real CLI, stub provider, assertions on the session file (#23) by @bhundven in https://github.com/bhundven/pi-rag/pull/91
* docs(lessons): a test that fakes the host proves the fake by @bhundven in https://github.com/bhundven/pi-rag/pull/92
* fix(release): a release PR without the component can never be released (#80) by @bhundven in https://github.com/bhundven/pi-rag/pull/93
* fix(release): stop overriding the single-package default, which drops the component (#80) by @bhundven in https://github.com/bhundven/pi-rag/pull/95


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.2.0...v0.3.0

## 0.2.0 (2026-12-21)

## What's Changed
* docs: correct why the documentation went stale by @bhundven in https://github.com/bhundven/pi-rag/pull/8
* fix(release): authenticate to GitHub Packages properly by @bhundven in https://github.com/bhundven/pi-rag/pull/9
* fix(release): allow an existing tag to be rebuilt by @bhundven in https://github.com/bhundven/pi-rag/pull/10
* fix(release): do not request provenance for GitHub Packages by @bhundven in https://github.com/bhundven/pi-rag/pull/11
* docs: record that a partial write can stall a tool silently by @bhundven in https://github.com/bhundven/pi-rag/pull/13
* docs: move project state from prose to the tracker by @bhundven in https://github.com/bhundven/pi-rag/pull/40
* docs: point public docs at the issue tracker, not the private board by @bhundven in https://github.com/bhundven/pi-rag/pull/48
* docs(e2e): one spike pattern, run in the container by @bhundven in https://github.com/bhundven/pi-rag/pull/49
* docs(e2e): verify the podman path, and record that `--wait` differs by @bhundven in https://github.com/bhundven/pi-rag/pull/50
* docs(agents): the blocking CI command is the notification by @bhundven in https://github.com/bhundven/pi-rag/pull/51
* docs(pi-harness): record what the spike proved the harness can assert by @bhundven in https://github.com/bhundven/pi-rag/pull/52
* feat(config): load, validate and report settings by @bhundven in https://github.com/bhundven/pi-rag/pull/53
* docs(spec): size chunks from measured tokens, not a line count by @bhundven in https://github.com/bhundven/pi-rag/pull/54
* docs(e2e): a spike that mounts a corpus needs podman on Docker Desktop by @bhundven in https://github.com/bhundven/pi-rag/pull/55
* feat(chunk): a pure, deterministic character window by @bhundven in https://github.com/bhundven/pi-rag/pull/56
* feat(embed): an OpenAI-compatible client that refuses a wrong dimension by @bhundven in https://github.com/bhundven/pi-rag/pull/57
* docs(spec): a freshness check, not a watcher, and the numbers behind it by @bhundven in https://github.com/bhundven/pi-rag/pull/58
* docs(spec): find_usages needs a parse, not a graph engine by @bhundven in https://github.com/bhundven/pi-rag/pull/59
* docs(e2e): prove the model ran, not just that the numbers arrived by @bhundven in https://github.com/bhundven/pi-rag/pull/60
* fix(deps): override katex past the prototype-pollution advisory by @bhundven in https://github.com/bhundven/pi-rag/pull/61
* docs(agents): never git reset --hard by @bhundven in https://github.com/bhundven/pi-rag/pull/62
* feat(bench): measure ranking quality and print the difference by @bhundven in https://github.com/bhundven/pi-rag/pull/63
* ci(e2e): a glibc client image so the store candidates can be compared by @bhundven in https://github.com/bhundven/pi-rag/pull/64
* ci(e2e): pin Fedora 45, and name the OS in every bench number by @bhundven in https://github.com/bhundven/pi-rag/pull/65
* feat(bench): the store evaluation instrument and its numbers by @bhundven in https://github.com/bhundven/pi-rag/pull/66
* docs(spec): the store decision, with the numbers that decided it by @bhundven in https://github.com/bhundven/pi-rag/pull/67
* docs: state the gate as a criterion, not as a status by @bhundven in https://github.com/bhundven/pi-rag/pull/69
* docs(agents): work named in a comment gets a ticket in the same pass by @bhundven in https://github.com/bhundven/pi-rag/pull/70
* docs(agents): status is for leaves, an epic has none by @bhundven in https://github.com/bhundven/pi-rag/pull/71
* bench: fifty queries, floors from the flip quantum, corpus scope in one place by @bhundven in https://github.com/bhundven/pi-rag/pull/72
* bench: regenerate the baseline after staging, and say so by @bhundven in https://github.com/bhundven/pi-rag/pull/73
* bench: the instrument is not the corpus, and an untracked file is invisible by @bhundven in https://github.com/bhundven/pi-rag/pull/74
* feat(corpus): text-only scope by decision, and tests indexed but ranked by @bhundven in https://github.com/bhundven/pi-rag/pull/75
* bench: a labelled tree-sitter set, and the floors measured from it by @bhundven in https://github.com/bhundven/pi-rag/pull/77
* docs: name the runtime with the number by @bhundven in https://github.com/bhundven/pi-rag/pull/78
* bench: measure the boundary cut, and keep the character window by @bhundven in https://github.com/bhundven/pi-rag/pull/79


**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.1.1...v0.2.0

## 0.1.1 (2026-12-21)

## What's Changed
* docs: require every change to go through a pull request by @bhundven in https://github.com/bhundven/pi-rag/pull/5
* build(deps): bump the docker group in /test/e2e with 2 updates by @dependabot[bot] in https://github.com/bhundven/pi-rag/pull/4
* docs: record the lessons that justify the rules by @bhundven in https://github.com/bhundven/pi-rag/pull/6
* docs: remove duplication between AGENTS.md and the spec by @bhundven in https://github.com/bhundven/pi-rag/pull/7

## New Contributors
* @bhundven made their first contribution in https://github.com/bhundven/pi-rag/pull/5

**Full Changelog**: https://github.com/bhundven/pi-rag/compare/v0.1.0...v0.1.1

## 0.1.0 (2026-12-21)

## What's Changed
* build(deps): bump the actions group across 1 directory with 3 updates by @dependabot[bot] in https://github.com/bhundven/pi-rag/pull/1

## New Contributors
* @dependabot[bot] made their first contribution in https://github.com/bhundven/pi-rag/pull/1

**Full Changelog**: https://github.com/bhundven/pi-rag/commits/pi-rag-v0.1.0
