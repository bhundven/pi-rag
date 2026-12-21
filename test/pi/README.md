# The pi harness

**State:** these are the notes from the spike that proved the harness is possible (issue #42). The
harness script itself is not built yet — it is issue #33, and `npm run test:pi` does not exist. What
follows is what was measured, so #33 is implementation rather than exploration.

## Why this layer exists

It is the only automated layer that can see what pi *does* with a tool's return value. The previous
build shipped quirk injection with 900 passing unit tests and still wrote its block twice into a
resumed session, because the fake context had no session manager to read (`docs/SPEC.md` §4, §14).

A unit test can prove a function returns the right string. Only this layer can prove pi delivered it,
to whom, in what order, and whether a second run duplicated it.

## What was verified, and with what

| | |
|---|---|
| pi | `1.10.0`, the version on `PATH` when this was written |
| node | `26.15.1` (the e2e image runs the same major; `engines` wants `>=22`) |
| run | headless, `--print` and `--mode json`, from a cwd unrelated to the extension |
| network | none — `PI_OFFLINE=1` and a provider that never dials out |

Everything below was observed in a real run, not read from documentation. The one thing that was
**not** done here is a run inside the container: the e2e image carries no pi, so a container run
would have measured the host's install anyway. Issue #42 permits this and asks for the image
requirements to be recorded instead — they are in [What #33 must build](#what-33-must-build).

## The minimum run

Two moving parts: an extension that registers a provider answering `streamSimple` itself, and the CLI
invocation with throwaway directories.

The provider is what makes it hermetic — no HTTP server, no port, no API key, no GPU. It emits a
scripted `AssistantMessage` per turn: `toolCall` on the first, text afterwards. `createAssistantMessageEventStream`
comes from `@earendil-works/pi-ai`, which pi provides to extensions.

```bash
PI_OFFLINE=1 pi \
  --agent-dir  "$tmp/agent" \
  --session-dir "$tmp/sessions" \
  -ne -ns -np -nc -na --no-builtin-tools \
  -e "$ext/stub.ts" \
  --provider spike --model spike-1 \
  --mode json -p "call probe once"
```

| flag | why it is there |
|---|---|
| `--agent-dir`, `--session-dir` | throwaway state; nothing touches `~/.pi/agent` |
| `-ne -ns -np -nc -na` | no discovered extensions, skills, prompt templates, context files, or trust prompts — the only extension is `-e` |
| `--no-builtin-tools` | the run's tool surface is exactly what the test registered |
| `--mode json` / `-p` | event JSONL on stdout, or just the final assistant text |
| `PI_OFFLINE=1` | no `pi.dev` version check, no catalog refresh |

Two properties that make assertions cheap:

- **extension `console.log` goes to stderr**, so stdout stays clean for the events or the final text;
- **the extension path may be absolute and outside the workspace.** `pi` ran with `cwd=/tmp` and an
  extension under `/tmp/pi-spike/ext` without complaint, which is the cwd-independence §4 requires.

Exit code is `0` even when the tool returned `isError: true`. **The harness must assert; the exit code
asserts nothing.**

## What the session JSONL contains

The session file is authoritative: it is what a resumed session actually replays. For a run with one
tool call it held `session`, `model_change`, `thinking_level_change`, `message` (system), `message`
(user), `message` (assistant), `message` (toolResult), and — when the extension injected one —
`custom_message`.

The tool result, verbatim:

```json
{"type":"message","id":"08864dd8","parentId":"10841b4d","timestamp":"...","message":{"role":"toolResult","toolCallId":"call_spike_1","toolName":"probe","content":[{"type":"text","text":"PROBE_RETURN:SPIKE_PAYLOAD_42"}],"details":{"spikeDetail":"SPIKE_PAYLOAD_42"},"isError":false,"durationMs":0,"timestamp":1797870845429}}
```

That single record answers the question the harness exists for:

- **the return value is visible**, in `content` exactly as the tool returned it;
- **`details` is persisted too**, which matters because `RetrievalResult` and friends carry their
  real payload in `details`, not in the text;
- **`isError` is recorded**, so a failure is assertable after the fact;
- `toolCallId` and `toolName` tie the result to the call in the assistant message.

The stdout event stream carries the same result in `tool_execution_end.result`, which is convenient
for a live assertion but is not what a resumed session sees. Assert on the session.

## The injected-block traps, confirmed

A block injected with `pi.sendMessage({ customType, content }, { deliverAs: "steer" })` from a
`tool_result` handler behaves exactly as `docs/SPEC.md` §14 warns, and the mechanics are worth
stating precisely because a test written from the prose will look for the wrong record:

- in the **file** it is a top-level `custom_message` entry — not a `message` entry, no `message`
  field, no role:

  ```json
  {"type":"custom_message","customType":"spike-quirk","content":"QUIRK_BLOCK_TEXT","display":true,"id":"ee38b5c5","parentId":"6e79502b","timestamp":"..."}
  ```

- to the **model** it is a user-role message, delivered *after* the prompt and after the tool result.
  Recorded from the stub provider's own view of `context.messages` on the second request:

  ```text
  system      ''
  user        'call probe once'
  assistant   '<toolCall>'
  toolResult  'PROBE_RETURN:SPIKE_PAYLOAD_42'
  user        'QUIRK_BLOCK_TEXT'
  ```

- a `jq 'select(.message.role == "user")'` over the session therefore **misses it entirely**. That is
  the mistake the filter invites, and it is the one to avoid in #29's tests;
- resumed with `--session <path>`, the block is replayed **once**, and the new prompt follows it — no
  duplication for a single delivery. The session file continues rather than being replaced, so "fresh"
  versus "resumed" is a property of the invocation, not of the file.

## The extension API surface this build depends on

Confirmed to exist and to behave as assumed, which is what #42 was asked to settle:

| need | API | verified |
|---|---|---|
| a tool with a return value | `pi.registerTool({ name, label, description, parameters, execute })` | returned `content`, `details`, `isError`; all reached the session |
| a model without a provider | `pi.registerProvider(name, { api, models, streamSimple })` | answered the CLI's requests with a hand-written stream |
| the quirk-on-failure hook | `pi.on("tool_result", (event, ctx) => …)` | `event.isError` was `true` on a failing tool, `false` otherwise |
| reading the session | `ctx.sessionManager` | `getEntries()`, `getSessionFile()`, `getSessionId()`, `getLeafEntry()` all worked |
| knowing the interface | `ctx.mode`, `ctx.hasUI`, `ctx.cwd` | `print`/`json` and `hasUI=false`, no TUI needed |

One fact that is easy to get wrong, and that `#29` needs: **inside `tool_result` the tool result is
not in the session yet.** At handler time `ctx.sessionManager.getEntries()` ended at the assistant
message that requested the tool call, and `getLeafEntry()` was that assistant message. A handler that
wants the result must use `event`, not the session; a handler that wants the conversation must read
`buildContextEntries()` and expect the pending result to be missing.

## What #33 must build

The image requirements, because pi is not in it:

- **pi must be baked in, not installed at test time.** The container had egress to
  `registry.npmjs.org` when this was written (`HTTP/1.1 200`, node `v26.15.1`), so an install would
  pass today — which is the problem. §7 requires no egress but the declared endpoints, so a harness
  that installs pi at run time would start failing the day that isolation is made real, and it would
  look like a harness bug. Add it as a dev dependency installed by `npm ci`, or copy a built bundle in.
- **pin the pi version.** The extension API is not a stable contract across versions, and the notes
  above describe `1.10.0`. A dev dependency pins it; `PATH` does not.
- **`@earendil-works/pi-coding-agent` is also needed for `tsc`.** A harness written in TypeScript
  imports its types, and the current repository has no such dependency, so `npm run typecheck` would
  fail before the test ever ran. This is the dependency #33 adds, with the reason.
- **assert, do not read the exit code.** `pi -p` exited `0` on a failed tool call.
- **keep the stub provider in the harness, not in a fixture server.** It needs no port, so it cannot
  collide with a stub service, and it is the only way to script a tool call without a real model.

What it should assert, in the order the build needs it:

1. a tool's return value reaches the model as pi renders it, and appears in the session with
   `toolName`, `content`, `details` and `isError`;
2. a failing tool sets `event.isError` — the hook #29 depends on;
3. an injected block is delivered once, after the prompt, and is a `custom_message` entry;
4. a resumed session replays an injected block once, not twice.

## What this cannot assert

Stated plainly, because the layer will otherwise be trusted for more than it does:

- **anything the TUI renders** — the harness is headless; `hasUI` is `false` and no UI code runs;
- **interactive confirmations**, which is why `describe_image`'s "it asks first" (#31) needs its own
  strategy rather than a harness assertion;
- **model quality.** The provider is scripted; a harness run says nothing about whether a real model
  does the right thing with a result;
- **timing and scheduling** (§6, #30). A run with no GPU contention cannot show that a search stays
  near 1,348 ms while an index runs.
