---
title: What GitHub Projects can and cannot do
sources:
  - https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects
  - https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-built-in-automations
  - https://docs.github.com/en/issues/planning-and-tracking-with-projects/understanding-fields/about-parent-issue-and-sub-issue-progress-fields
reviewed: 2026-12-22
---

Reference for how the board works, so a decision about it does not need a fresh reading of the GitHub
docs. What the board *currently is* is not written here: that is read with a command (#38). These
sources are URLs, so staleness against them cannot be checked by commit — re-read them rather than
trusting the date.

## A project is a view over issues, and the sync is two-way

The board stores no copy of an issue's title, labels, assignees or milestone: those are the issue's,
shown through the project. Editing them in a table edits the issue. Its own state — `Status`,
`Priority`, and any other custom field — is the project's, and lives in the project.

A project holds at most 50 fields, built-in and custom together.

## Built-in workflows can only set `Status`

Seven built-in workflows, plus auto-add and auto-archive by filter:

| workflow | what it does |
|---|---|
| `Auto-add to project` | adds items matching a filter |
| `Auto-add sub-issues to project` | adds a sub-issue when its parent is added |
| `Item added to project` | sets `Status` to `Todo` |
| `Item closed` | sets `Status` to `Done` |
| `Pull request linked to issue` | sets `Status` to `In Progress` |
| `Pull request merged` | sets `Status` to `Done` |
| `Auto-close issue` | closes the issue when its item leaves `Todo` |

Two consequences matter here:

- **No workflow writes `Priority`.** Priority is a person's judgement on every card.
- **No workflow clears a field.** There is no "set it back to empty" automation, so anything a workflow
  writes has to be undone by hand.

A new project enables `Item closed` and `Pull request merged` by default.

## Why this project keeps `Item closed` off

A container — an epic — carries no `Status` here: its state is its children's, and a stored copy drifts
the moment a child moves. `Item closed` is the workflow that would write that copy, and no workflow can
remove it afterwards, so the rule is kept by leaving the workflow disabled rather than by cleaning up
after it. `Auto-add sub-issues to project` stays on, because that is what keeps every open leaf on the
board without a manual add.

## Issue status sync is a separate setting, and is not checkable

The `Status` field has its own "sync with issue status" option, off by default, which makes a card's
`Status` and the issue's own status track each other in both directions. It does not appear in the
project's workflow list and is not exposed on the `ProjectV2` types this project's checks read, so it is
**unverified** rather than assumed: nothing currently proves it is off.

## Useful and unused

- `parent-issue:"OWNER/REPO#N"` filters a view to one epic's children without an API call.
- Auto-archive by filter keeps `Done` items out of any listing — including every listing an agent reads,
  which is why it is a decision rather than housekeeping.
