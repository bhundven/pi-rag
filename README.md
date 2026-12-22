# pi-rag

A pi extension that gives a coding agent semantic search, code skeletons, usage lookup, a wiki kept
in the repository, and a quirk memory — running against local models over an OpenAI-compatible
endpoint.

## Status

Pre-1.0. **What is built, what is next and what is left live in the [issue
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

## Configuration

A project's settings live in `.pi/pi-rag.json`; environment variables (`PI_RAG_*`) do the same job
for a shell, and the file wins over the environment. Inside `.pi/` because the settings file is the
tool's own state, not corpus — the same reason the store and the manifest live there.

```bash
export PI_RAG_EMBED_BASE_URL="http://your-endpoint/v1"  # any OpenAI-compatible server
export PI_RAG_EMBED_MODEL="your-embedding-model"        # no model is assumed anywhere
```

The same values in the file, nested as they are named:

```json
{ "embed": { "baseUrl": "http://your-endpoint/v1", "model": "your-embedding-model" } }
```

Every key, its default and a one-line summary are declared in
[`src/config/schema.ts`](src/config/schema.ts), and an unknown key or a wrong type is an error rather
than a fallback to defaults. `search_semantic` reports an unstale-or-stale index from
`index.freshness` (`check` by default) on every search.

## Testing

Three layers, because they fail differently:

1. **Unit** — pure functions with the clock and model calls injected.
2. **pi harness** — the real CLI, the real extension, a stub provider, assertions on the session
   JSONL. The only automated layer that can see what pi does with a return value.
3. **End to end** — a container against stub or real services, in `test/e2e/`.

A green suite proves the logic someone thought to assert. It is not proof the tool works.

## License

MIT. See [`LICENSE`](LICENSE).
