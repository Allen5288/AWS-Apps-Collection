#!/usr/bin/env python3
"""Local stub for the AsyncUserRegisterApi, for load-test.sh.

Imitates only the behaviour the load test depends on — nothing else:

  * POST /api/v1/register  -> 202 with a registration_id, or
    429 RATE_LIMITED with a Retry-After header when the caller's
    token bucket is empty.
  * GET  /api/v1/user/<email> -> 200 with the stored user, or 404.

Throttling is a token bucket per API key, with the same limits the
28 Nov README section documents for the usage plans:

  * Free key     ("free-test-key" by default): 10 req/s, burst 20
  * Standard key ("standard-test-key" by default): 100 req/s, burst 200

An unknown or missing API key gets 403, the way the real API does
once usage plans are attached. Idempotency works the way the
21 Nov section specifies: the same Idempotency-Key returns the
same 202 and the same registration_id, and stores one user.

Stdlib only. Run it, then point load-test.sh at it:

    python3 load-test-stub.py --port 8765
    API_BASE_URL=http://localhost:8765/api/v1 \
    FREE_API_KEY=free-test-key STANDARD_API_KEY=standard-test-key \
    ./load-test.sh

This stub proves the load-test script. It does NOT prove the real
throttle — that needs the same script run against a deployed stage
with real API keys (see the 2026-11-29 README section).
"""

import argparse
import json
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

# Key -> (rate per second, burst size). Override with env vars below.
PLAN_LIMITS = {
    "free-test-key": (10, 20),
    "standard-test-key": (100, 200),
}


class TokenBucket:
    """One token bucket: refill `rate` tokens/s, hold at most `burst`."""

    def __init__(self, rate, burst):
        self.rate = rate
        self.burst = burst
        self.tokens = float(burst)
        self.updated = time.monotonic()
        self.lock = threading.Lock()

    def take(self):
        """Take one token. Returns (allowed, retry_after_seconds)."""
        with self.lock:
            now = time.monotonic()
            self.tokens = min(
                self.burst, self.tokens + (now - self.updated) * self.rate
            )
            self.updated = now
            if self.tokens >= 1:
                self.tokens -= 1
                return True, 0
            # Not enough for one request: how long until the next token.
            retry_after = max(1, int((1 - self.tokens) / self.rate) + 1)
            return False, retry_after


class Store:
    """In-memory users, keyed by idempotency key and by email."""

    def __init__(self):
        self.by_key = {}
        self.by_email = {}
        self.lock = threading.Lock()

    def register(self, email, name, idempotency_key):
        with self.lock:
            if idempotency_key and idempotency_key in self.by_key:
                return self.by_key[idempotency_key], False
            user = {
                "userId": str(uuid.uuid4()),
                "email": email,
                "name": name,
                "status": "pending",
            }
            if idempotency_key:
                self.by_key[idempotency_key] = user
            self.by_email[email] = user
            return user, True

    def get_by_email(self, email):
        with self.lock:
            return self.by_email.get(email)


BUCKETS = {key: TokenBucket(rate, burst) for key, (rate, burst) in PLAN_LIMITS.items()}
STORE = Store()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # keep stdout for the test summary
        pass

    def _send_json(self, status, body, extra_headers=None):
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(payload)

    def _correlation(self):
        return str(uuid.uuid4())

    def _check_key(self):
        """API-key gate. Returns the bucket, or None after answering 403."""
        key = self.headers.get("X-Api-Key", "")
        bucket = BUCKETS.get(key)
        if bucket is None:
            self._send_json(403, {
                "code": "FORBIDDEN",
                "message": "A valid API key is required",
                "correlationId": self._correlation(),
            })
            return None
        return bucket

    def do_POST(self):
        if urlparse(self.path).path != "/api/v1/register":
            self._send_json(404, {"code": "NOT_FOUND",
                                  "message": "Unknown route",
                                  "correlationId": self._correlation()})
            return
        bucket = self._check_key()
        if bucket is None:
            return
        allowed, retry_after = bucket.take()
        if not allowed:
            self._send_json(429, {
                "code": "RATE_LIMITED",
                "message": f"Too many requests — retry after {retry_after} seconds",
                "correlationId": self._correlation(),
            }, extra_headers={"Retry-After": str(retry_after)})
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        except (ValueError, TypeError):
            self._send_json(400, {"code": "VALIDATION_ERROR",
                                  "message": "Request body must be valid JSON",
                                  "correlationId": self._correlation()})
            return
        email = str(body.get("email", ""))
        name = str(body.get("name", ""))
        if "@" not in email or not name:
            self._send_json(400, {
                "code": "VALIDATION_ERROR",
                "message": "email must be a valid email address and name is required",
                "correlationId": self._correlation(),
            })
            return
        user, _created = STORE.register(
            email, name, self.headers.get("Idempotency-Key", "")
        )
        self._send_json(202, {
            "registration_id": user["userId"],
            "status": "pending",
            "correlationId": self._correlation(),
        })

    def do_GET(self):
        path = urlparse(self.path).path
        prefix = "/api/v1/user/"
        if not path.startswith(prefix):
            self._send_json(404, {"code": "NOT_FOUND",
                                  "message": "Unknown route",
                                  "correlationId": self._correlation()})
            return
        email = unquote(path[len(prefix):])
        user = STORE.get_by_email(email)
        if user is None:
            self._send_json(404, {"code": "NOT_FOUND",
                                  "message": "No user with that email",
                                  "correlationId": self._correlation()})
            return
        self._send_json(200, user)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"load-test stub listening on http://127.0.0.1:{args.port}")
    print("Free key: free-test-key (10 req/s, burst 20) | "
          "Standard key: standard-test-key (100 req/s, burst 200)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstub stopped")


if __name__ == "__main__":
    main()
