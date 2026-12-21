# End-to-end test stack

Two profiles, one compose file. The **stub** profile runs anywhere (CI included); the **host**
profile borrows the real llama-servers on this machine.

```text
compose.e2e.yaml    the stack
stub_server.py      a deterministic stand-in for embed / rerank / chat
Dockerfile.stub     the stub image
Dockerfile.e2e      the client image (the project supplies its own)
test-fixtures/      a tiny workspace copied into /workspace for each run
```

## Status

The **stub services work on both runtimes**, verified healthy on a clean start:

```bash
docker compose -f compose.e2e.yaml --profile stub up -d --wait \
  stub-embed stub-rerank stub-chat

PODMAN_COMPOSE_PROVIDER=/usr/bin/podman-compose \
  podman compose -f compose.e2e.yaml --profile stub up -d --wait \
  stub-embed stub-rerank stub-chat
```

The **client image builds too**, and the `host` profile reaches the real llama-servers through it on
both runtimes. What is still missing is the suite (#32): the image installs no dependencies and
`npm run test:e2e` does not exist, so the client cannot run its default command yet. Everything else
above is verified — use it for spikes.

**The two runtimes do not agree on what `--wait` means, and the difference is silent.** Measured on a
clean start against a service whose healthcheck can never pass:

| runtime | exit code | output |
|---|---|---|
| `docker compose` (v2) | **1** | `application not healthy after 12s` |
| `podman-compose` 1.6.0 | **0** | `-1` per service, no error |

So on Docker `--wait` is the assertion; on podman it is only a delay. Details and the portable
assertion are in [podman](#podman) below.

## Stub profile — the default, and what CI runs

```bash
docker compose -f compose.e2e.yaml --profile stub up --abort-on-container-exit --exit-code-from pi-e2e
```

Three services on a compose network, one per role:

| service | serves | endpoint in the client |
|---|---|---|
| `stub-embed` | `/v1/embeddings` | `http://stub-embed:8100/v1` |
| `stub-rerank` | `/v1/rerank` | `http://stub-rerank:8100/v1` |
| `stub-chat` | `/v1/chat/completions` | `http://stub-chat:8100/v1` |

Each instance refuses the routes it does not serve (404), so a client wired to the wrong port fails
loudly instead of silently getting plausible answers.

### It fakes the vectors, never the protocol

Vectors are a deterministic function of the text (repeated SHA-256), so a test can assert exact
values and the same input always yields the same output. The **request and response shapes are the
real ones**. That is the point: this layer tests parsing, batching, token budgeting and error
handling, not model quality.

### Provoking failures without editing code

| variable | effect |
|---|---|
| `STUB_EMBED_DIM=768` | return the wrong vector length, to test the dimension check |
| `STUB_FAIL_MODE=error` + `STUB_FAIL_ON=embeddings` | that endpoint returns 500 |
| `STUB_FAIL_MODE=hang` + `STUB_FAIL_ON=rerank` | that endpoint never answers, to test fail-open and timeouts |
| `STUB_FAIL_MODE=slow` | adds 2 s, to test client timeouts |

Example — verify the reranker is optional:

```bash
STUB_FAIL_MODE=hang STUB_FAIL_ON=rerank \
  docker compose -f compose.e2e.yaml up --abort-on-container-exit --exit-code-from pi-e2e
# the suite must still pass: a search returns fusion order within its timeout
```

## Host profile — a developer against the real GPU stack

```bash
docker compose -f compose.e2e.yaml --profile host up \
  --abort-on-container-exit --exit-code-from pi-e2e
```

Uses `network_mode: host` and points the client at `127.0.0.1:8100` (embed), `:8089` (rerank) and
`:8088` (chat). This exercises real models, so it can also catch a prompt or chunking regression
that the stub cannot.

**Docker Desktop needs one setting first** (v4.34+, and it is off by default):

> Settings → Resources → Network → **Enable host networking** → Apply and restart

Verify before blaming the compose file:

```bash
docker run --rm --network=host alpine wget -qO- http://127.0.0.1:8100/health
podman run --rm --network=host alpine wget -qO- http://127.0.0.1:8100/health
```

If that fails, everything below will too. Do not add `extra_hosts` or `host.docker.internal` —
neither reaches a loopback-bound listener once host networking is on.

## podman

Verified working. Two things are needed — the package alone is not enough.

```bash
sudo dnf install podman-compose          # Fedora: podman-compose-1.6.0-2.fc45
export PODMAN_COMPOSE_PROVIDER=/usr/bin/podman-compose
podman compose --profile stub -f compose.e2e.yaml up -d --wait \
  stub-embed stub-rerank stub-chat
```

Set the provider once in `~/.config/containers/containers.conf` instead of every run:

```toml
[engine]
compose_providers = ["/usr/bin/podman-compose"]
```

**Why the provider must be set:** `podman compose` is a thin wrapper, and per its own help text
*"if installed, docker-compose takes precedence"*. On this machine `docker-compose` is present as a
Docker CLI plugin (`~/.docker/cli-plugins/docker-compose`), so **`podman compose` without the
variable does exactly that** and fails on the inactive podman socket:

```text
failed to connect to the docker API at unix:///run/user/1000/podman/podman.sock
```

**`--wait` does not fail on podman-compose.** Docker exits non-zero when a service never becomes
healthy; `podman-compose` 1.6.0 waits, prints `-1` per service and **exits 0**. A stack that is up but
sick therefore looks like a pass. Assert with something that returns a status instead:

```bash
podman healthcheck run pi-rag-e2e_stub-embed_1   # non-zero (125) when unhealthy
podman ps --filter name=pi-rag-e2e_stub --format '{{.Names}} {{.Status}}'
```

Container names differ by runtime (`pi-rag-e2e_stub-embed_1` under podman-compose,
`pi-rag-e2e-stub-embed-1` under Docker), which is the practical reason `preflight.sh` — not a name
grep — is the portable assertion, and why the client container runs it first.

**Why the compose file changed:** services used `profiles: ["", "stub"]`. Docker tolerated the empty
string; `podman-compose` reported them as "missing services". Each service now declares one profile,
so `--profile stub` is required on both runtimes.

Plain `podman run --network=host` also works and needs no provider at all.

## Running a spike against this stack

**Every spike and every measurement runs here**, in this pattern, so two results a week apart are
comparable. A spike whose numbers came from a different setup is a new claim, not a reproduction.

### 1. Pick the profile, and say which one produced the number

| the question | profile | reason |
|---|---|---|
| is the output any good — chunking, ranking, recall | `host` | real models; the stub's vectors are hashes and carry no meaning |
| shape, batching, token budget, timeout, failure handling | `stub` | deterministic, and failure injection is a variable you can set |
| both | both | report each number with its profile; never average the two |

### 2. Check the host stack before blaming the code

The real services are systemd **user** units, `llama-server-{chat,decision,embed,rerank,vision}.service`
from `~/.config/systemd/user/`:

```bash
systemctl --user list-units 'llama-server-*' --no-legend
curl -fsS http://127.0.0.1:8100/health   # embed
curl -fsS http://127.0.0.1:8089/health   # rerank
```

They bind **127.0.0.1 only**, which is why the `host` profile uses host networking: nothing on a
compose bridge can reach a loopback-bound listener.

### 3. Run the spike inside the container

```bash
# host profile — reaches 127.0.0.1:8100 / :8089 / :8088 unchanged
docker compose -f compose.e2e.yaml --profile host run --rm pi-e2e-host <command>

# podman needs its own compose provider selected, or it hands off to Docker's plugin
PODMAN_COMPOSE_PROVIDER=/usr/bin/podman-compose \
  podman compose -f compose.e2e.yaml --profile host run --rm pi-e2e-host <command>

# stub profile — deterministic stand-ins on the compose network
docker compose -f compose.e2e.yaml --profile stub up -d --wait \
  stub-embed stub-rerank stub-chat
```

Arguments after the service name replace its `command`, so a spike brings its own entry point. The
container's `/workspace` is a fresh tmpfs and the host checkout is never mounted writable — a spike
that corrupts its workspace has corrupted nothing.

**The client image is Debian (`node:26-bookworm-slim`), not Alpine, and that is a measurement
decision.** The store candidates are native modules: at the time of writing `sqlite-vec` and
`@tursodatabase/database` ship no musl build, so an Alpine harness can only ever test one of the four.
bookworm is also **glibc 2.36**, the oldest in common use, which is the *strictest* test of a
prebuilt binary — a glibc-linked module that loads here loads on Fedora (2.43) and everywhere else,
and not the other way round.

**musl is therefore uncovered.** If a tool must run inside an Alpine container, this stack says
nothing about whether it does. Stated here so it is a known gap rather than an implied guarantee.

**A spike that measures real files mounts them read-only** (`-v <corpus>:/corpora:ro`) and reads
them from there, because `/workspace` starts empty. On a host running Docker Desktop only paths in
its File Sharing list can be mounted: anything else fails with `mounts denied`, and because the
mounts are validated in order, one refused path hides whether the rest were fine. Podman has no such
list, so **when a mount fails this way, run the same command with podman** rather than editing a
global Docker setting — a spike that depends on one machine's File Sharing list is not reproducible
from the repository (`AGENTS.md`, "no machine in the defaults").

Two things the image does not give you yet (#32): **no dependencies installed** and **no `test:e2e`
script**. A spike that needs either runs `npm ci` itself or copies `node_modules` in as a volume. Do
not add a dependency to `package.json` to make a throwaway script run.

### 4. Prove the work reached the hardware

A measurement of a model is only a measurement if the model ran. Three things are separately
checkable, and each one has caught a wrong run:

- **the endpoint and the model, from the server itself**: `curl -fsS http://127.0.0.1:8100/props`
  reports `model_path` and `n_ctx` — record both. A run against a different quantisation, or against a
  reloaded model, is a different claim;
- **which calls reach the GPU**: `/tokenize` is the tokenizer on the CPU, so a token-count measurement
  shows **no GPU load at all**, by design. `/v1/embeddings` and `/v1/rerank` are the forward passes;
- **that the card actually loaded**: sample `/sys/class/drm/card*/device/gpu_busy_percent` from inside
  the run and report min/mean/max. Which card is *yours* is machine-specific — find it once by
  watching a known request rather than writing a card number down, and never put the path in a default.

A run that reports numbers without saying **which model** produced them cannot be reproduced, and a
run that reports 0% busy either never reached the model or reached the other card. The sampling costs
one `readFileSync` every 200 ms and turns "we think it used the GPU" into a number — the same standard
every other claim here is held to.

### 5. Leave the result where the next person looks

The script is throwaway. The **numbers go in the spike issue**, and the decision they support goes
into `docs/SPEC.md` in the same pull request. A measurement that exists only in a chat transcript
has not been made.

**What this cannot settle:** it is a client against an endpoint. It proves the protocol, the
batching and the failure modes, and on the `host` profile the ranking quality on one machine. It does
not prove that the model is *good* — that is the dogfood layer (§4 of the spec, on real hardware).
Whether the hardware *did* the work is a separate question and a checkable one, which is what step 4
is for.

## What each profile proves

| | stub | host |
|---|---|---|
| runs on a GPU-less CI runner | ✅ | ❌ |
| request and response contract | ✅ | ✅ |
| batching and token budgeting | ✅ | ✅ |
| dimension mismatch detection | ✅ | ✅ |
| timeouts, cooldown, fail-open | ✅ | partly |
| real model output and retrieval quality | ❌ | ✅ |
| evidence the GPU ran the model (step 4) | n/a — no model | ✅, and required |

## Isolation

- the workspace is a **tmpfs**, copied fresh from `test-fixtures` each run; the host checkout is
  never mounted writable
- fixtures are mounted **read-only**
- the client image needs **no `/dev/dri`** — if it ever does, the design is wrong
- no egress except the declared endpoints; `describe_image` is the only tool that may leave the
  machine, and a test must assert that it asks first

## The honest limit

This tests a **client against an endpoint**, which is exactly a plugin's failure surface. It does
not test the GPU, the scheduler, or model quality — those need the dogfood layer on real hardware.
A green run here is not "the stack works"; it is "the client speaks the protocol correctly."
