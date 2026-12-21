#!/usr/bin/env python3
"""Stub inference server for pi-rag e2e tests.

Implements just enough of the llama-server HTTP surface to exercise a client:
  POST /v1/embeddings      -> deterministic hash-based vectors
  POST /v1/rerank          -> deterministic scores
  POST /v1/chat/completions-> a fixed reply
  GET  /health             -> {"status":"ok"}

Everything is a pure function of the input, so a test can assert exact values.
Deliberately fake the VECTORS, never the PROTOCOL.

Control inputs let a test provoke failure modes without editing code:
  EMBED_DIM=1024          vector length to return (set wrong to test the check)
  FAIL_MODE=none|hang|error|slow
  FAIL_ON=embeddings|rerank|chat

Usage: STUB_EMBED_DIM=1024 python3 stub_server.py --port 8100
"""
import argparse, hashlib, json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EMBED_DIM = int(os.environ.get("STUB_EMBED_DIM", "1024"))
# Comma-separated allow-list of endpoints this instance serves, e.g. "embeddings"
# or "rerank". Empty means all. Lets one image stand up three services on three
# ports, mirroring the real embed/rerank/chat split.
SERVES = {x.strip() for x in os.environ.get("STUB_SERVES", "").split(",") if x.strip()}
FAIL_MODE = os.environ.get("STUB_FAIL_MODE", "none")
FAIL_ON = os.environ.get("STUB_FAIL_ON", "")


def vec(text: str, dim: int) -> list[float]:
    """Deterministic, normalised-ish vector derived from the text.

    Uses repeated SHA-256 so the same text always yields the same vector, and
    different text yields a different one. Magnitude is bounded to [-1, 1].
    """
    out = []
    seed = text.encode()
    i = 0
    while len(out) < dim:
        h = hashlib.sha256(seed + i.to_bytes(4, "little")).digest()
        for b in h:
            out.append((b / 127.5) - 1.0)
            if len(out) >= dim:
                break
        i += 1
    return out


def score(query: str, doc: str) -> float:
    """Deterministic relevance in (0, 1): shared-token overlap plus a tiebreak."""
    q = set(query.lower().split())
    d = set(doc.lower().split())
    if not q or not d:
        return 0.0
    overlap = len(q & d) / len(q | d)
    tie = int(hashlib.sha256((query + doc).encode()).hexdigest()[:4], 16) / 65535.0
    return round(0.9 * overlap + 0.1 * tie, 6)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _maybe_skip(self, kind: str) -> bool:
        """404 if this instance does not serve that endpoint. True = handled."""
        if SERVES and kind not in SERVES:
            self._send(404, {"error": {"message": f"stub instance does not serve {kind}"}})
            return True
        return False

    def _maybe_fail(self, kind: str) -> bool:
        """Apply the configured failure mode for this endpoint. True = handled."""
        if FAIL_MODE == "none" or FAIL_ON not in ("", kind):
            return False
        if FAIL_MODE == "hang":
            time.sleep(3600)
            return True
        if FAIL_MODE == "error":
            self._send(500, {"error": {"message": f"stub forced failure on {kind}",
                                       "type": "stub_error"}})
            return True
        if FAIL_MODE == "slow":
            time.sleep(2.0)
        return False

    def do_GET(self):
        if self.path in ("/health", "/v1/health"):
            return self._send(200, {"status": "ok"})
        return self._send(404, {"error": {"message": "not found"}})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError as e:
            return self._send(400, {"error": {"message": f"bad json: {e}"}})

        if self.path == "/v1/embeddings":
            if self._maybe_skip("embeddings"):
                return
            if self._maybe_fail("embeddings"):
                return
            inputs = body.get("input")
            texts = inputs if isinstance(inputs, list) else [inputs]
            data = [
                {"object": "embedding", "index": i, "embedding": vec(str(t), EMBED_DIM)}
                for i, t in enumerate(texts)
            ]
            return self._send(200, {"object": "list", "data": data,
                                    "model": body.get("model", "stub-embed"),
                                    "usage": {"prompt_tokens": 0, "total_tokens": 0}})

        if self.path == "/v1/rerank":
            if self._maybe_skip("rerank"):
                return
            if self._maybe_fail("rerank"):
                return
            q = body.get("query", "")
            docs = body.get("documents", [])
            results = [
                {"index": i, "relevance_score": score(q, str(d))}
                for i, d in enumerate(docs)
            ]
            results.sort(key=lambda r: -r["relevance_score"])
            return self._send(200, {"results": results,
                                    "model": body.get("model", "stub-rerank")})

        if self.path in ("/v1/chat/completions", "/v1/completions"):
            if self._maybe_skip("chat"):
                return
            if self._maybe_fail("chat"):
                return
            text = "stub reply"
            if self.path == "/v1/chat/completions":
                return self._send(200, {
                    "id": "stub", "object": "chat.completion", "model": "stub",
                    "choices": [{"index": 0, "finish_reason": "stop",
                                 "message": {"role": "assistant", "content": text}}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
                })
            return self._send(200, {
                "id": "stub", "object": "text_completion", "model": "stub",
                "choices": [{"index": 0, "text": text, "finish_reason": "stop"}],
            })

        return self._send(404, {"error": {"message": f"no route {self.path}"}})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("STUB_PORT", "8100")))
    ap.add_argument("--host", default="0.0.0.0")
    a = ap.parse_args()
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print(f"stub listening on {a.host}:{a.port} dim={EMBED_DIM} "
          f"serves={','.join(sorted(SERVES)) or 'all'} "
          f"fail={FAIL_MODE}/{FAIL_ON or '-'}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
