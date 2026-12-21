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

The **stub services work today** on both runtimes, verified healthy:

```bash
docker compose -f compose.e2e.yaml --profile stub up -d stub-embed stub-rerank stub-chat
podman compose --profile stub -f compose.e2e.yaml up -d stub-embed stub-rerank stub-chat
```

The **client image and the suite are issue #32.** `Dockerfile.e2e` copies `package.json` and `src/`,
which land with the first implementation, so the whole stack cannot come up until then — start the
stub services by name, as above. Status is in the
[issue tracker](https://github.com/bhundven/pi-rag/issues), not in this file.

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
podman compose --profile stub -f compose.e2e.yaml up \
  --abort-on-container-exit --exit-code-from pi-e2e
```

Set the provider once in `~/.config/containers/containers.conf` instead of every run:

```toml
[engine]
compose_providers = ["/usr/bin/podman-compose"]
```

**Why the provider must be set:** `podman compose` is a thin wrapper, and per its own help text
*"if installed, docker-compose takes precedence"*. It hands off to Docker's plugin, which then fails
on the inactive podman socket.

**Why the compose file changed:** services used `profiles: ["", "stub"]`. Docker tolerated the empty
string; `podman-compose` reported them as "missing services". Each service now declares one profile,
so `--profile stub` is required on both runtimes.

Plain `podman run --network=host` also works and needs no provider at all.

## What each profile proves

| | stub | host |
|---|---|---|
| runs on a GPU-less CI runner | ✅ | ❌ |
| request and response contract | ✅ | ✅ |
| batching and token budgeting | ✅ | ✅ |
| dimension mismatch detection | ✅ | ✅ |
| timeouts, cooldown, fail-open | ✅ | partly |
| real model output and retrieval quality | ❌ | ✅ |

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
