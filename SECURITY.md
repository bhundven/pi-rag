# Security policy

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private reporting:
<https://github.com/bhundven/pi-rag/security/advisories/new>

Include what you did, what happened, and what you expected. A proof of concept helps but is not
required.

Expect an acknowledgement within a week. This is a single-maintainer project, so a fix may take
longer than the acknowledgement.

## What this tool does with your data

Worth knowing when judging an issue:

- **Everything is local.** The index, the vector store, the keyword index and the quirk memory all
  live in your workspace. Nothing is uploaded.
- **One tool leaves the machine:** `describe_image` sends an image to the configured vision
  endpoint. If that endpoint is remote, the image leaves your machine, and the tool asks first.
  A finding that this confirmation can be bypassed is a security issue.
- **Prompt text is not logged.** Logs record tool names, durations and failures, not arguments,
  because an argument is workspace content.
- **The tool reads your repository.** Anything that makes it read outside the configured workspace
  — path traversal in a chunk path, an index entry pointing at `/etc` — is a security issue.

## Supported versions

Pre-1.0: fixes land on `main` and in the next release. Only the latest release is supported.

## Out of scope

- A model returning a wrong or unhelpful answer.
- Retrieval quality, unless it exposes content from outside the workspace.
- Anything that requires write access to the user's machine or config already.
