# pi-rag

A pi extension that gives a coding agent semantic search, code skeletons, usage lookup, a project
wiki, and a quirk memory — running against local models over an OpenAI-compatible endpoint.

## Status

Pre-implementation. **What is built, what is next and what is left live in the [issue
tracker](https://github.com/bhundven/pi-rag/issues)** — this file does not track it. The build
specification is [`docs/SPEC.md`](docs/SPEC.md); the end-to-end stack is at [`test/e2e/`](test/e2e/).

## Start here

| document | what it is |
|---|---|
| [issues](https://github.com/bhundven/pi-rag/issues) | what is planned, in progress and left. Each issue states what done means; [#17](https://github.com/bhundven/pi-rag/issues/17) is the build order |
| [`docs/SPEC.md`](docs/SPEC.md) | the build spec: measured facts, decisions, build order, definition of done |
| [`test/e2e/README.md`](test/e2e/README.md) | the containerised e2e stack, with two profiles |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | setup, the check gate, commit and PR conventions |
| [`ACCESSIBILITY.md`](ACCESSIBILITY.md) | what the project commits to for assistive technology, and its known gaps |
| [`SECURITY.md`](SECURITY.md) | threat model and private reporting |

**Read the spec before writing code.** It carries the measurements and the decisions that cost
time to reach, and it lists what was deliberately rejected so those are not re-researched. Where it
states a measured fact, take it as given; where it states a gap inherited from another project,
verify it against the source first — one such claim was already found wrong.

## What it replaces

pi has no `search_semantic`. Its built-in tools are `read`, `bash`, `edit`, `write`, `grep`, `find`,
`ls`, plus `codemode` and `tool_search`. The tools this extension adds reach pi only through an MCP
server today, so every tool here **removes a dependency** rather than adding a capability pi never
had.

## Ground rules

- **Any OpenAI-compatible endpoint.** No assumption about a specific server, model, dimension or
  port.
- **No machine in the defaults.** No paths, hostnames, hardware, model names, ports or private
  corpus names. Every such value is a configuration key with a neutral default.
- **Fail open.** A retrieval or quirk failure degrades to a plain file search and says so; it never
  blocks the agent.
- **Three runtime dependencies at most.** Treat growth as a cost.

## Testing

Three layers, because they fail differently:

1. **Unit** — pure functions with the clock and model calls injected.
2. **pi harness** — the real CLI, the real extension, a stub provider, assertions on the session
   JSONL. The only automated layer that can see what pi does with a return value.
3. **End to end** — a container against stub or real services, in `test/e2e/`.

A green suite proves the logic someone thought to assert. It is not proof the tool works.

## License

MIT. See [`LICENSE`](LICENSE).
