#!/bin/bash
#
# Load test for the AsyncUserRegisterApi throttle (28 Nov usage plans).
#
# Proves, against a real endpoint, that:
#   A. Traffic below a plan's limit is never throttled (all 202).
#   B. A burst past the Free plan's burst allowance gets 429 with a
#      Retry-After header, while the first requests still get 202.
#   C. Retrying with the same Idempotency-Key returns the same 202
#      and the same registration_id, and stores exactly one user.
#
# Usage (against a deployed stage — real API keys required):
#   API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com/<stage>/api/v1 \
#   FREE_API_KEY=<free-plan-key> STANDARD_API_KEY=<standard-plan-key> \
#   ./load-test.sh
#
# Usage (locally, against the stub — proves this script, not the throttle):
#   python3 load-test-stub.py --port 8765 &
#   API_BASE_URL=http://localhost:8765/api/v1 \
#   FREE_API_KEY=free-test-key STANDARD_API_KEY=standard-test-key \
#   ./load-test.sh
#
# Exit 0 when every assertion passes, 1 when any fails.
# Needs: bash, curl, python3 (only for UUIDs). No other dependencies.
# Costs real requests against a deployed stage — a burst of 40 + 12
# calls, all on the Free/Standard plans, so a few cents at most; the
# registrations it creates are test users in the dev stage.
#
set -u

API_BASE_URL="${API_BASE_URL:-https://czicg2e1el.execute-api.us-east-1.amazonaws.com/dev/api/v1}"
FREE_API_KEY="${FREE_API_KEY:-}"
STANDARD_API_KEY="${STANDARD_API_KEY:-}"
BELOW_N="${BELOW_N:-10}"    # requests for phase A (below the limit)
BURST_N="${BURST_N:-40}"    # concurrent requests for phase B (past the Free burst of 20)
RUN_ID="$(date +%Y%m%d%H%M%S)-$$"

if [ -z "$FREE_API_KEY" ] || [ -z "$STANDARD_API_KEY" ]; then
  echo "Usage: FREE_API_KEY=<free-plan-key> STANDARD_API_KEY=<standard-plan-key> $0"
  echo "  API_BASE_URL defaults to the dev stage in test-api.sh."
  echo "  For a local run against the stub, use free-test-key / standard-test-key."
  exit 2
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

new_uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }

# register_once <email> <api-key> <idempotency-key> <tag>
# Writes one line "<status> <retry-after-or--> <registration-id-or-->" to $TMPDIR/$tag
register_once() {
  local email="$1" key="$2" idem="$3" tag="$4"
  local body_file="$TMPDIR/$tag.body" header_file="$TMPDIR/$tag.headers"
  local status retry_after reg_id
  status=$(curl -s --max-time 15 -o "$body_file" -D "$header_file" -w "%{http_code}" \
    -X POST "$API_BASE_URL/register" \
    -H "Content-Type: application/json" \
    -H "X-Api-Key: $key" \
    -H "Idempotency-Key: $idem" \
    -d "{\"name\": \"Load Test\", \"email\": \"$email\"}")
  retry_after=$(grep -i '^Retry-After:' "$header_file" | tr -d '\r' | awk '{print $2}')
  reg_id=$(grep -o '"registration_id": *"[^"]*"' "$body_file" | cut -d'"' -f4)
  echo "${status:-000} ${retry_after:--} ${reg_id:--}" > "$TMPDIR/$tag"
}

count_status() { # count_status <prefix> <status> -> number of result files with that status
  local n=0 f
  for f in "$TMPDIR"/$1[0-9]*; do
    [ -f "$f" ] || continue
    [ "$(awk '{print $1}' "$f")" = "$2" ] && n=$((n + 1))
  done
  echo "$n"
}

echo "=== AsyncUserRegisterApi throttle load test ==="
echo "Target: $API_BASE_URL"
echo "Run id: $RUN_ID"
echo ""

# ---------- Phase A: below the limit — Standard key, 10 requests at ~5/s ----------
echo "Phase A: $BELOW_N requests on the Standard key (100 req/s, burst 200) — expect all 202"
for i in $(seq 1 "$BELOW_N"); do
  register_once "loadtest-a-$RUN_ID-$i@example.com" "$STANDARD_API_KEY" "$(new_uuid)" "a-$i"
  sleep 0.2
done
A_202=$(count_status "a-" 202)
A_TOTAL=$BELOW_N
echo "  202: $A_202 / $A_TOTAL"
if [ "$A_202" -eq "$BELOW_N" ]; then echo "  PASS: no throttling below the limit"; else echo "  FAIL: expected $BELOW_N x 202"; fi
echo ""

# ---------- Phase B: over the limit — Free key, 40 concurrent requests ----------
echo "Phase B: $BURST_N concurrent requests on the Free key (10 req/s, burst 20) — expect some 202 and some 429"
for i in $(seq 1 "$BURST_N"); do
  register_once "loadtest-b-$RUN_ID-$i@example.com" "$FREE_API_KEY" "$(new_uuid)" "b-$i" &
done
wait
B_202=$(count_status "b-" 202)
B_429=$(count_status "b-" 429)
B_429_WITH_RETRY=0
for f in "$TMPDIR"/b-[0-9]*; do
  [ -f "$f" ] || continue
  set -- $(cat "$f")
  if [ "$1" = "429" ] && [ "$2" != "-" ]; then B_429_WITH_RETRY=$((B_429_WITH_RETRY + 1)); fi
done
echo "  202: $B_202 | 429: $B_429 (of $BURST_N) | 429s carrying Retry-After: $B_429_WITH_RETRY"
if [ "$B_429" -ge 1 ] && [ "$B_202" -ge 1 ]; then
  echo "  PASS: burst was throttled, and the burst allowance still let requests through"
else
  echo "  FAIL: expected at least one 202 and at least one 429"
fi
if [ "$B_429_WITH_RETRY" -eq "$B_429" ] && [ "$B_429" -ge 1 ]; then
  echo "  PASS: every 429 carried a Retry-After header"
else
  echo "  FAIL: every 429 should carry Retry-After"
fi
echo ""

# ---------- Phase C: idempotency — same key twice, one user ----------
echo "Phase C: same Idempotency-Key twice on the Standard key — expect same 202, same registration_id, one user"
IDEM_KEY="$(new_uuid)"
C_EMAIL="loadtest-c-$RUN_ID@example.com"
register_once "$C_EMAIL" "$STANDARD_API_KEY" "$IDEM_KEY" "c-1"
sleep 0.5
register_once "$C_EMAIL" "$STANDARD_API_KEY" "$IDEM_KEY" "c-2"
C1_STATUS=$(awk '{print $1}' "$TMPDIR/c-1"); C1_ID=$(awk '{print $3}' "$TMPDIR/c-1")
C2_STATUS=$(awk '{print $1}' "$TMPDIR/c-2"); C2_ID=$(awk '{print $3}' "$TMPDIR/c-2")
sleep 5  # let the async pipeline store the user before the GET
GET_BODY=$(curl -s --max-time 15 "$API_BASE_URL/user/$C_EMAIL" -H "X-Api-Key: $STANDARD_API_KEY")
GET_ID=$(echo "$GET_BODY" | grep -o '"userId": *"[^"]*"' | cut -d'"' -f4)
echo "  attempt 1: $C1_STATUS id=$C1_ID"
echo "  attempt 2: $C2_STATUS id=$C2_ID"
echo "  GET /user: id=$GET_ID"
if [ "$C1_STATUS" = "202" ] && [ "$C2_STATUS" = "202" ] && [ "$C1_ID" = "$C2_ID" ] && [ "$C1_ID" = "$GET_ID" ] && [ -n "$C1_ID" ] && [ "$C1_ID" != "-" ]; then
  echo "  PASS: one user, same id on retry"
else
  echo "  FAIL: expected both 202, same registration_id, and GET returning that id"
fi
echo ""

# ---------- Summary ----------
FAILURES=0
[ "$A_202" -eq "$BELOW_N" ] || FAILURES=$((FAILURES + 1))
{ [ "$B_429" -ge 1 ] && [ "$B_202" -ge 1 ]; } || FAILURES=$((FAILURES + 1))
{ [ "$B_429_WITH_RETRY" -eq "$B_429" ] && [ "$B_429" -ge 1 ]; } || FAILURES=$((FAILURES + 1))
{ [ "$C1_STATUS" = "202" ] && [ "$C2_STATUS" = "202" ] && [ "$C1_ID" = "$C2_ID" ] && [ "$C1_ID" = "$GET_ID" ] && [ -n "$C1_ID" ] && [ "$C1_ID" != "-" ]; } || FAILURES=$((FAILURES + 1))

echo "=== Summary ==="
echo "  Phase A (below limit):  $A_202/$BELOW_N x 202"
echo "  Phase B (burst):        $B_202 x 202, $B_429 x 429 ($B_429_WITH_RETRY with Retry-After)"
echo "  Phase C (idempotency):  $C1_STATUS/$C2_STATUS, ids match: $([ "$C1_ID" = "$C2_ID" ] && echo yes || echo no)"
if [ "$FAILURES" -eq 0 ]; then
  echo "  RESULT: PASS — the throttle behaves as documented"
  exit 0
else
  echo "  RESULT: FAIL ($FAILURES assertion(s) failed)"
  exit 1
fi
