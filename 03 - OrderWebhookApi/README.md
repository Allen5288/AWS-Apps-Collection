# Order Webhook API

A cafe or small retail shop takes orders in more than one place — the counter
POS, a website, a delivery app — and each system retries its webhook when the
network hiccups. Without care, one coffee order lands in the kitchen twice.
This case builds the receiving end properly: API Gateway (HTTP API) in front
of a Lambda function that validates each order and stores it in DynamoDB
**exactly once**, however many times the same webhook is delivered. Day 4 added the operations layer: alarms, a dashboard and a runbook, so the shop finds out from a notification — not from a customer at the counter — when orders stop flowing. Day 5 closes the case with cost, 90-day retention and cleanup. **Case finished (5 of 5).**

## What this is for

A small business that needs one trustworthy list of orders without running a
server. The demo shop is fictional (Wattle & Crumb, Newtown — the same bakery
as the static-site case, now taking orders). Day 1 was intake: accept,
validate, de-duplicate, store. Day 2 added the read side and the status
flow. Day 3 notifies the kitchen through SQS. Day 4 was operations — alarms, dashboard, runbook, sender retry rules. Day 5 is cost, retention, cleanup and the close-out.

## Architecture

```
POS / online store
      |  POST /orders   (x-webhook-secret header)
      v
API Gateway HTTP API  (throttled: 10 req/s, burst 20; access logs, 14 days)
      |
      v
Lambda (nodejs20.x, arm64, reserved concurrency 10)
      |  validate -> conditional PutItem -> publish (first delivery only)
      v                                   |
DynamoDB (on-demand, PITR, encrypted)     v
  pk = SHOP#<shopId>   sk = ORDER#<orderId>
                                          SQS kitchen queue (standard,
                                          encrypted, 4-day retention)
                                            |  batch 5, partial failures
                                            v
                                          Lambda consumer -> conditional
                                          mark notified in DynamoDB
  poison / failing messages --(3 receives)--> SQS dead-letter queue
                                              (14-day retention)

CloudWatch (Day 4): 8 alarms (API 5xx, 429s, 401s, Lambda throttles,
DynamoDB TTL (Day 5): orders expire 90 days after receipt
consumer errors, kitchen queue age, DLQ depth) -> one SNS topic
(optional email) + a dashboard + log metric filters on access logs
```

- **Idempotency is the core design point.** The write is a conditional
  `PutItem` (`attribute_not_exists(pk) AND attribute_not_exists(sk)`), so the
  database — not application timing — decides who was first. An exact retry
  returns `200 { duplicate: true }`; the same order id with *different*
  contents returns `409` and leaves the original untouched, because a sender
  reusing ids is a bug to surface, not data to overwrite.
- **Money is integer cents everywhere.** `totalCents` must equal the sum of
  `quantity × unitPriceCents`; floats never touch a price.
- **HTTP APIs do not support API keys**, so the sender proves itself with a
  shared secret header (`x-webhook-secret`), compared in constant time. The
  secret is a `NoEcho` CloudFormation parameter passed at deploy time — it is
  never committed to this repo. A missing configured secret fails closed.
- **Least privilege, written out.** The API function's policy allows only
  `dynamodb:PutItem`, `GetItem`, `Query` (one shop's partition) and
  conditional `UpdateItem` (the status move, the notification mark) on
  this one table, plus `sqs:SendMessage` on the kitchen queue only. The
  consumer gets `GetItem` + `UpdateItem` on the table (SAM adds the
  queue-poller permissions for its SQS event) and is never given the
  webhook secret. No Scan, no Delete, no managed full-access policy.
- **Notify once, recover on retry.** Only the delivery that actually
  stores the order publishes to SQS; an exact retry or a `409` conflict
  does not. Each order carries `notificationStatus`
  (`pending -> enqueued -> notified`). If the publish fails after the
  store, intake returns `500` and the sender's exact retry re-attempts
  the publish — the order is never duplicated to recover a notification.
  Delivery is at-least-once (standard queue), so the consumer's mark is
  conditional and idempotent: a duplicate message succeeds and changes
  nothing. The message itself is minimal (ids, total, line-item count,
  no customer name), so nothing personal sits in the queue or DLQ.
- **Poison goes to the DLQ, not into a retry loop.** The consumer uses
  partial batch responses: malformed messages, messages for missing
  orders and transient store failures are reported per record, good
  records in the same batch complete, and anything failing 3 receives
  lands in the dead-letter queue (14-day retention) for a human.
  `DlqDepthAlarm` fires on the first such message — for one shop, a
  single dead-lettered notification is an order the kitchen may never
  have heard about, so the threshold is 1, not a rate.
- **Alarms tuned for one shop, silence when closed.** Eight CloudWatch
  alarms publish to one SNS topic (email subscription optional, via the
  `AlarmEmail` parameter): API 5xx (3 in 5 minutes, native API Gateway
  metric), throttled requests and auth failures (10 in 5 minutes, from
  log metric filters over the access logs — API Gateway does not break
  out 401/409/429), Lambda throttles on both functions, consumer
  errors, kitchen queue age (oldest message over 5 minutes) and DLQ
  depth (1 message). Every alarm treats missing data as not breaching:
  a closed shop emits no metrics, and "no orders at 3am" must not page
  anyone. A dashboard puts alarm status, API/Lambda/SQS metrics and the
  log-filter counts (including 409 conflicts, dashboard-only by design)
  on one page. The runbook below says what each alarm means and the
  first thing to check.
- **Status only moves forward.** `received -> preparing -> ready ->
  collected`; skipping a step is allowed, going backwards or repeating
  the current status is a `409`, and the update is conditional on the
  status that was read, so two kitchen screens cannot overwrite each
  other's move.
- **Minimal personal data.** Only an optional customer name (for the pickup
  call-out) is stored. No phone, no email, and access logs carry no request
  body, so order data does not leak into logs.
- **No dependencies.** The AWS SDK for JavaScript v3 is bundled with the
  `nodejs20.x` Lambda runtime and required lazily in `src/dynamoStore.js`, so
  local tests run the real handler logic against an in-memory store with no
  `npm install`.

## API contract (Days 1–4)

`POST /orders` with header `x-webhook-secret: <secret>`:

```json
{
  "shopId": "wattle-crumb-newtown",
  "orderId": "POS-1042",
  "currency": "AUD",
  "customerName": "Sam",
  "placedAt": "2026-12-15T01:30:00.000Z",
  "items": [
    { "sku": "FLAT-WHITE", "name": "Flat white", "quantity": 2, "unitPriceCents": 550 },
    { "sku": "SOURDOUGH", "name": "Sourdough loaf", "quantity": 1, "unitPriceCents": 900 }
  ],
  "totalCents": 2000
}
```

| Response | Meaning |
|---|---|
| `201 { orderId, status: "received", duplicate: false }` | Stored — first delivery. |
| `200 { orderId, status, duplicate: true }` | Exact retry — already stored, nothing changed. Safe for the sender to stop retrying. |
| `409 { error }` | Same `shopId` + `orderId`, different contents. Original kept; sender must fix its ids. |
| `400 { error }` | Invalid JSON or validation failure (message says which field). Do not retry unchanged. |
| `401 { error }` | Missing/wrong secret. |
| `500 { error }` | Store failure — retry with backoff; the conditional write makes retrying safe. Also returned when the order stored but the kitchen notification publish failed — retrying the exact payload recovers the notification without duplicating the order. |

Unknown fields are dropped rather than stored, `shopId`/`orderId` may not
contain `#` (the key separator — otherwise one shop could forge another
shop's partition), and an order is capped at 50 line items.

Day 2 read/status routes (same `x-webhook-secret` header on every route —
responses carry customer names, so reads are not public):

| Route | Meaning |
|---|---|
| `GET /orders?shopId=...&limit=20&cursor=...` | Newest first. `limit` 1–50 (default 20); `nextCursor` is opaque, `null` at the end. |
| `GET /orders/{orderId}?shopId=...` | One order, or `404`. |
| `PATCH /orders/{orderId}/status?shopId=...` body `{"status":"ready"}` | Move status forward; `409` if backwards/repeated or changed by someone else, `400` for an unknown status, `404` for an unknown order. |

Responses never include storage internals (`pk`, `sk`, `payloadHash`).
Day 3 adds `notificationStatus` and `kitchenNotifiedAt` to order
responses, so the kitchen screen can see whether the notification has
landed.
Listing reads the shop's whole partition and sorts by `receivedAt` in the
function, because the sort key (`ORDER#<orderId>`) cannot order by time.
That is right-sized for one cafe; a shop whose partition outgrows it
needs a GSI keyed by `receivedAt`, which is the documented next step
rather than a bigger page.

## For senders: retry and backoff

The POS / online store side of the contract. The whole design assumes
senders retry — that is safe here, and only here, because intake is
idempotent.

| Result | Sender behaviour |
|---|---|
| `201` or `200 duplicate: true` | Done. Stop retrying; both mean the order is stored exactly once. |
| `400` | Do not retry unchanged — the payload is invalid. Fix the data (the error names the field), then send. Retrying the same body will fail the same way forever. |
| `401` | Do not retry in a loop — the secret is wrong or missing. Fix the configuration and alert a human; repeated 401s trip `AuthFailureAlarm`. |
| `409` | Stop and escalate. The same `orderId` was already used for a different order. Never "fix" this by editing the payload or quietly minting a new id for the same sale — that hides a sender bug and can double-charge the kitchen. |
| `429` | Back off and retry (below). The API throttles at 10 req/s, burst 20; a sender that retries instantly makes the throttle worse. |
| `500`, timeout, connection error | Retry with backoff (below). The order may or may not have stored — that is exactly what the conditional write and the `200 duplicate: true` response are for. One 500 shape ("order stored but kitchen notification failed") is recovered by the exact retry re-attempting the notification. |

Retry rules:

- **Always retry with the same `orderId` and the same payload.**
  A new id for the same sale is a second order; a changed payload
  under the same id is a `409`.
- **Exponential backoff with jitter**, e.g. roughly 5s, 15s, 45s,
  2 minutes, 5 minutes, then every 15 minutes. If a response carries
  a `Retry-After` header, wait at least that long.
- **Queue locally and keep trying** for at least the trading day —
  the shop would rather receive a late order than lose one — then
  surface it to a human instead of retrying forever.
- `GET` routes are safe to retry freely. For
  `PATCH /orders/{orderId}/status`, a `409` means someone else moved
  the order first: re-read the order before deciding, do not blindly
  re-send the same move.

## Files

| File | What it is |
|---|---|
| `template.yaml` | SAM template: HTTP API, API + consumer Lambda functions, DynamoDB table, SQS kitchen queue + DLQ, access-log group, Day 4 alarms/dashboard/log metric filters/SNS topic, outputs. |
| `src/orders.js` | Pure validation/normalisation, canonical-JSON payload hash, DynamoDB item builder. |
| `src/handler.js` | `POST /orders` logic with injected store/notifier — auth, parse, validate, conditional write, duplicate/conflict handling, enqueue-once kitchen notification. |
| `src/notifier.js` | Day 3: minimal kitchen message builder + SQS notifier (SDK required lazily, injected fake in tests). |
| `src/notifyHandler.js` | Day 3: SQS consumer — idempotent notified mark, partial batch failures, poison reporting for the DLQ. |
| `src/notifyIndex.js` | Day 3: consumer Lambda entry point (no webhook secret). |
| `src/readHandler.js` | Day 2: list (newest first, cursor pagination), get one, forward-only status updates. |
| `src/dynamoStore.js` | DynamoDB store (conditional Put, consistent Get, partition Query, conditional status/notification Updates); SDK required lazily from the Lambda runtime. |
| `src/index.js` | Lambda entry point; builds the handler once per execution environment. |
| `deploy.sh` | `sam validate` + `sam deploy`; requires `WEBHOOK_SECRET` (≥16 chars); optional `ALARM_EMAIL` enables alarm email. |
| `tests/orders.test.js` | 8 tests: validation, cents arithmetic, hash stability, key building. |
| `tests/handler.test.js` | 7 tests: 201/200/409/400/401/500 paths against an in-memory store. |
| `tests/readHandler.test.js` | 8 tests: ordering, pagination walk, validation, auth on reads, forward-only transitions. |
| `tests/notify.test.js` | 10 tests: enqueue-once, publish-failure recovery, consumer mark, duplicate delivery, poison/partial-batch handling. |
| `tests/template.test.js` | 9 tests: template structure, least-privilege policies, queue/DLQ wiring, `bash -n` on `deploy.sh`. |
| `tests/operations.test.js` | 11 tests: alarm set/thresholds/dimensions, log metric filters, conditional alarm email, dashboard JSON parses with all widgets, runbook/retry docs present. |
| `src/retention.js` | 90-day TTL epoch for stored orders (Day 5) |
| `src/costModel.js` | Tested cost model from stated list-price assumptions (Day 5) |
| `cleanup.sh` | Stack cleanup, dry-run by default (Day 5) |
| `tests/closeout.test.js` | 10 close-out tests: TTL epoch, template TTL + no Delete, cost math/fixed-line/scaling/validation, cleanup dry-run guard, README close-out (Day 5) |
| `package.json` | `npm test` runs all suites with `node --test`; no dependencies. |

## Deploy

```bash
# Needs: AWS SAM CLI + AWS CLI v2, configured credentials.
# The secret is read from the environment and passed as a NoEcho parameter.
WEBHOOK_SECRET='replace-with-a-long-random-value' ./deploy.sh

# Optional, recommended: alarm notifications by email. AWS sends a
# confirmation email for the SNS subscription — alarms do not reach
# the inbox until that confirmation link is clicked.
ALARM_EMAIL='owner@example.com' \
  WEBHOOK_SECRET='replace-with-a-long-random-value' ./deploy.sh
```

Defaults: stack `order-webhook-api`, stage `prod`, region `ap-southeast-2`
(Sydney). Override with `STACK_NAME`, `STAGE_NAME`, `AWS_REGION`. The script
prints the stack outputs, including the `POST /orders` endpoint.

**Honest limit:** this has **not been deployed** against a real AWS account —
there are no AWS credentials in the environment this was written in — so the
template is verified by reading and by the tests below, not by a live
`sam validate`/`sam deploy`, no alarm has ever fired, and there are no
measured latency or cost numbers. Day 5's cost figures are estimates from published list prices (below), the TTL and cleanup paths are verified locally, and none of it has touched a real account.

## Operations (Day 4)

One dashboard (`<stack>-orders`, name in the stack outputs), eight
alarms to one SNS topic, and four log metric filters over the API
access logs (5xx, 401, 409, 429 — the statuses worth counting that
API Gateway's own metrics do not break out; the access-log `status`
field is emitted as a JSON number so the filters can compare it).
If `ALARM_EMAIL` was not set at deploy time, alarms still show on the
dashboard and in the CloudWatch console, but nobody is emailed — the
topic ARN is in the outputs so an address can be subscribed later.

First move for any alarm: open the dashboard, note which other
widgets moved at the same time, then follow the row below. Orders
themselves live in DynamoDB; most failures below delay a
notification or a retry, they do not lose a stored order.

| Alarm | Fires when | Likely meaning | First check / action |
|---|---|---|---|
| `Api5xxAlarm` | 3+ API 5xx in 5 min | Orders failing to store, or stored but kitchen publish failing (both return 500) | API function logs (`order store write failed` / `kitchen notification publish failed` — error class only, no payloads). Senders retry safely; check whether 5xx stops on its own before changing anything. |
| `DlqDepthAlarm` | 1+ message in the DLQ | A kitchen notification failed 3 receives: malformed message, unknown order, or consumer/store trouble | Do not delete it unread. Inspect the message (ids only, no customer data), `GET` that order and check `notificationStatus`, fix the cause, then start a DLQ redrive from the SQS console and confirm the order reaches `notified` and the alarm clears. |
| `KitchenQueueAgeAlarm` | Oldest kitchen message waiting 5+ min, 2 periods running | Consumer throttled/erroring, or a backlog after an outage | Consumer errors/throttles widgets. The order is stored; only the notified mark lags. If the consumer is healthy and the queue is draining, wait — redelivery is automatic. |
| `KitchenNotifyErrorsAlarm` | 3+ consumer errors in 5 min | Unhandled consumer failures (per-record failures go to the DLQ path instead) | Consumer logs, then DLQ depth. Check for a bad deploy before touching queue settings. |
| `CreateOrderThrottleAlarm` / `KitchenNotifyThrottleAlarm` | Any Lambda throttle in 1 min | Reserved concurrency (10) hit — a genuine rush, or a sender retry storm | 429/5xx counts and which sender is hammering (access logs) before raising concurrency; raising the cap during a retry storm just moves the failure. |
| `ApiThrottledAlarm` | 10+ 429s in 5 min | A sender is retrying too hard, or 10 req/s no longer fits the shop | Identify the sender in the access logs; fix its backoff (see sender rules above) before raising `ThrottlingRateLimit`. |
| `AuthFailureAlarm` | 10+ 401s in 5 min | A sender has the wrong secret (common after rotation), or someone is probing the endpoint | Access-log timing/routes; confirm each sender's configured secret. If no sender explains it, rotate the secret — deploy with a new `WEBHOOK_SECRET` and update senders. |

409 conflicts have no alarm on purpose: they are a sender bug to fix
in business hours, counted on the dashboard (`OrderConflicts`) so a
rising trend is visible without paging anyone. Thresholds are
starting points for one cafe's volume, not universal truths — tune
them after the first real weeks, and write down why.

## Cost (Day 5)

An estimate from published list prices, **not a measured bill** — this
stack has not been deployed against a real account, so there is no
invoice to quote. The arithmetic lives in `src/costModel.js` with
every assumption stated and overridable, and the tests pin the maths
so the table below cannot drift from the code.

Assumptions (USD, ap-southeast-2 list-price style, rounded, excluding
tax, currency conversion and free tiers — check the AWS pricing pages
before quoting a customer): HTTP API $1.29 per million requests;
Lambda $0.20 per million invocations + $0.0000133334 per GB-second
(arm64); DynamoDB on-demand $1.25 per million writes, $0.25 per
million reads, $0.25 per GB-month storage; SQS $0.40 per million
requests; log ingestion $0.50 per GB; standard alarm $0.10/month;
dashboard $3.00/month. Per order: 3 API requests, 4 Lambda
invocations at 256 MB averaging 100 ms, 4 DynamoDB writes, 3 reads,
a 2 KB item retained 3 months, 3 SQS requests, 2 KB of logs.

| Orders/month | Variable | Fixed (8 alarms + dashboard) | Total/month |
|---|---|---|---|
| 1,000 | $0.02 | $3.80 | $3.82 |
| 10,000 | $0.16 | $3.80 | $3.96 |
| 50,000 | $0.78 | $3.80 | $4.58 |

Variable cost is about **$0.016 per 1,000 orders** — a fraction of a
cent per order — so at one cafe's volume the observability fixed line
is the bill, not the orders. Two consequences. First, AWS free
allowances (10 standard alarms, 3 dashboards, Lambda and CloudWatch
Logs free tiers) may cover most or all of this in a small account;
the table is a gross list-price ceiling, deliberately not net of free
tiers because those depend on the rest of the account. Second, the
cost lever that matters is not shaving Lambda milliseconds, it is
deciding whether the dashboard earns its $3 — keep it while the shop
is learning the system, drop it (alarms stay) if nobody opens it.
Nothing here scales with idle time: a closed shop pays only the fixed
line. Data transfer out is excluded (responses are small JSON; the
first 100 GB/month across AWS is free) — revisit if order payloads
grow.

## Retention and cleanup (Day 5)

Stored orders expire **90 days** after receipt. Each item carries
`expiresAt` (epoch seconds, `src/retention.js`) and the table has
DynamoDB TTL enabled on that attribute, so DynamoDB deletes expired
orders itself — no sweep job to run and no function holds a Delete
permission. The reasoning: this table is the kitchen's operational
record, not the shop's accounting system (the POS/online store keeps
the sale), 90 days covers disputes and a quarter's reconciliation, it
is far beyond any sender retry window so expiry cannot turn a retry
into a second order, and the optional customer name does not sit in
the table forever. A shop that needs longer must raise
`RETENTION_DAYS` before deploy and export what it has to keep.

Honest limits: TTL deletion is best-effort — typically within 48
hours of expiry, and an expired item may still be readable until
deleted — and orders stored before Day 5 have no `expiresAt`, so they
never expire until someone backfills the attribute or deletes them by
hand. After an order expires, the same `orderId` would be accepted as
new; that is safe only because senders stop retrying within the
trading day.

To remove the whole stack (table and every order in it, queues
including the DLQ, API, functions, alarms, dashboard):

```bash
./cleanup.sh                    # dry run: prints the plan, deletes nothing
./cleanup.sh --execute --yes    # deletes the stack and waits for completion
```

`STACK_NAME`/`AWS_REGION` default to the deploy values. Cleanup does
not touch resources the stack does not own — the SAM deployment
bucket/artifacts and the Lambda functions' own `/aws/lambda/*` log
groups are printed as a manual checklist, not deleted. Export
anything the shop must keep first; stack deletion has no undo, and
point-in-time recovery goes with the table.

## Deploy checklist

First real deploy, in order (none of this has been run against a real
account yet):

1. Deploy a `dev` stage stack first (`STACK_NAME=order-webhook-dev
   STAGE_NAME=dev`) with a fresh ≥16-character `WEBHOOK_SECRET` and
   `ALARM_EMAIL` set; click the SNS subscription confirmation email —
   alarms do not reach the inbox until then.
2. Smoke-test intake: same order twice → `201` then
   `200 duplicate: true`; same id, changed total → `409`; wrong secret
   → `401`; invalid payload → `400`.
3. Confirm the kitchen path: `notificationStatus` reaches `notified`;
   a webhook retry sends no second notification; status moves
   forward only (`received -> preparing -> ready -> collected`,
   backwards is `409`).
4. Break it on purpose: send a malformed message to the kitchen
   queue, watch it reach the DLQ after 3 receives and
   `DlqDepthAlarm` arrive by email, then redrive it per the runbook.
   Ten wrong-secret requests should trip `AuthFailureAlarm`.
5. Check a stored item carries `expiresAt` ≈ receipt + 90 days, and
   the dashboard shows the test traffic.
6. Point one sender at the endpoint with the retry rules above
   (same `orderId` + payload, exponential backoff with jitter), watch
   the dashboard for a trading day, then deploy `prod`.
7. Set an AWS Budgets alert for the account — the cost model says
   ~$4/month gross, so any surprise is worth an email.
8. When the demo is done: `./cleanup.sh` (dry run), read the plan,
   then `./cleanup.sh --execute --yes`, and clear the SAM bucket and
   `/aws/lambda/*` log groups it lists.

## Testing

```bash
npm test
# or: node --test tests/orders.test.js tests/handler.test.js tests/readHandler.test.js tests/notify.test.js tests/template.test.js tests/operations.test.js
```

63 tests (8 orders + 7 handler + 8 read handler + 10 notify + 9 template +
11 operations),
Node built-in
runner, no dependencies and no AWS SDK installed. The handler tests inject an
in-memory store with the same contract as the DynamoDB store
(`putIfAbsent` returns `false` when the key exists), which is what makes the
retry/conflict behaviour testable offline. Template tests are string
assertions on `template.yaml` plus `bash -n` on `deploy.sh`, following the
pattern of the static-site case; the operations suite also extracts the
dashboard body, substitutes the CloudFormation placeholders and
`JSON.parse`s it, so a malformed dashboard fails locally. As there, `npm test` names the files
explicitly because the `node --test tests/` directory form does not discover
them reliably on Node 24 in this environment.

## 2026-12-15 — Day 1: idempotent order intake (case 1 of 5)

Day 1 builds the whole intake skeleton and gets the one hard thing right
first: an order is stored exactly once even though webhooks retry. Everything
else in this case (reading orders, notifying the kitchen, alarms, cost) is
ordinary work once duplicates and silent overwrites are impossible.

**What changed**

- `template.yaml` (new) — SAM: HTTP API (`POST /orders`, throttled to
  10 req/s with burst 20, access logs retained 14 days), Lambda
  (`nodejs20.x`, arm64, 256 MB, reserved concurrency 10) and an on-demand
  DynamoDB table (`pk = SHOP#<shopId>`, `sk = ORDER#<orderId>`, point-in-time
  recovery and encryption on). The function policy is hand-written least
  privilege (`PutItem` + `GetItem` on this table only). The webhook secret
  is a `NoEcho` parameter with a 16-character minimum.
- `src/orders.js` (new) — pure logic: validation (required fields, integer
  cents, line items summing to the total, `#` banned in ids, ISO `placedAt`),
  unknown fields dropped, SHA-256 payload hash over canonical JSON so a retry
  can be told apart from a conflicting reuse of the order id.
- `src/handler.js` (new) — constant-time secret check (fails closed),
  JSON parsing, then the conditional write: `201` first delivery,
  `200 duplicate: true` exact retry, `409` same id different contents,
  `400`/`401`/`500` with caller-safe messages. Store injected for tests;
  failures log the error class only, never the payload or secret.
- `src/dynamoStore.js` + `src/index.js` (new) — conditional Put and
  consistent Get via the runtime-bundled AWS SDK v3, required lazily so
  local tests need no install; handler cached across warm invocations.
- `deploy.sh` (new) — fails fast without the SAM CLI or a ≥16-character
  `WEBHOOK_SECRET`, validates, deploys, prints outputs.
- `tests/` (new, 22 tests) + `package.json` — orders, handler and template
  suites, all passing locally with no dependencies.
- Root `README.md` — case 03 added to the project list.

**Honest limit:** not deployed against a real AWS account (no credentials in
this environment), so the conditional-write behaviour is verified against an
in-memory store implementing the same contract, and the SAM template by
reading + string-assertion tests — not by a live deploy. The first real
deploy should send the same order twice and confirm `201` then
`200 duplicate: true`, then the same id with a changed total and confirm
`409`.

## Order Webhook API — build plan (case 1 of 5)

Day 1 (done 2026-12-15): idempotent intake — SAM template (HTTP API + Lambda
+ DynamoDB), validation in integer cents, conditional-write de-duplication,
secret-header auth, least-privilege policy, 22 tests. Not deployed against a
real account.

Day 2 (done 2026-12-16): read side — `GET /orders?shopId=...` newest first
with cursor pagination, `GET /orders/{orderId}`, and `PATCH
/orders/{orderId}/status` guarded forward-only with a conditional update.
Same secret on every route; storage internals never returned. 8 new tests
(ordering, pagination walk, illegal transitions); template gained the
three routes plus `Query`/`UpdateItem` on the one table. Still not
deployed against a real account.

Day 3 (done 2026-12-17): notify the kitchen — intake publishes each new
order to a standard SQS queue (DLQ after 3 receives) only on the delivery
that stores it; a consumer Lambda marks the order notified idempotently,
with partial batch failures so poison messages reach the DLQ without
blocking good ones. A failed publish returns 500 and the sender's exact
retry recovers the notification. 10 notify tests + queue/DLQ template
tests. Still not deployed against a real account.

Day 4 (done 2026-12-18): operations — eight CloudWatch alarms (API 5xx,
429s, 401s, Lambda throttles, consumer errors, kitchen queue age, DLQ
depth at 1 message) to one SNS topic with optional email, a dashboard,
log metric filters over the access logs, a runbook (what each alarm
means, first check), and sender-facing retry/backoff rules. 11 new
operations tests. Still not deployed against a real account, so no
alarm has fired for real yet.

Day 5 (done 2026-12-19): cost + cleanup + case close — a tested cost model (about US$0.016 variable per 1,000 orders; the US$3.80/month dashboard+alarms fixed line dominates at cafe volume, before free allowances), 90-day DynamoDB TTL retention on stored orders, cleanup.sh (dry-run by default, --execute --yes to delete the stack), a deploy checklist, and the close-out below. Case finished. Still not deployed against a real account.

## 2026-12-16 — Day 2: read side + status flow (case 2 of 5)

The kitchen can now see orders and move them along. `src/readHandler.js`
lists a shop's orders newest first with an opaque cursor (the last
order's `receivedAt` + `orderId`, so same-second orders paginate without
repeats or gaps), reads one order, and moves status forward only —
backwards or repeated moves are a `409` naming the current status, and
the DynamoDB update is conditional on the status that was read, so a
second screen moving the same order first wins cleanly instead of being
overwritten. Reads need the same secret as writes because responses
carry customer names. The template adds the three routes and exactly two
new permissions (`Query`, `UpdateItem`) on the one table.

Honest limits: still not deployed against a real AWS account, so the
Query/conditional-update behaviour is verified against an in-memory
store with the same contract, not live DynamoDB. Listing reads the whole
shop partition and sorts in the function — fine for one cafe, and the
README names the GSI fix for when it is not.

## 2026-12-17 — Day 3: kitchen notification via SQS + DLQ (case 3 of 5)

A stored order nobody hears about is only half a system. Intake now
publishes one minimal message per new order to a standard SQS queue, and
a separate consumer Lambda marks the order `notified` in DynamoDB. The
hard part is the seams, not the queue: publish only on the delivery that
wins the conditional write (retries and conflicts never notify), track
`notificationStatus` as `pending -> enqueued -> notified` so a publish
failure can return `500` and be recovered by the sender's exact retry
without duplicating the order, and make the consumer's mark conditional
so at-least-once delivery has a once-only effect. Poison messages
(malformed body, unknown order) and transient failures are reported per
record via partial batch responses; after 3 receives they land in the
DLQ (14-day retention) instead of blocking the batch or vanishing. The
queue message carries no customer name or line items — DynamoDB stays
the source of truth. Least privilege tightened along the way: intake
gains only `sqs:SendMessage` on the kitchen queue, the consumer gets
`GetItem`/`UpdateItem` on the table plus SAM's poller permissions, and
the webhook secret moved out of the shared Globals environment so the
consumer never receives it. Also fixed a stale Day 1 template assertion
that still forbade `UpdateItem` after Day 2 legitimately added it.

Honest limits: still not deployed against a real AWS account, so SQS
delivery, the redrive to the DLQ and the conditional marks are verified
against in-memory fakes with the same contracts plus template
string-assertion tests — not live AWS. Concurrent duplicate retries can
queue a second message (publish-then-mark); the consumer absorbs it,
but that is at-least-once delivery with a once-only effect, not literal
once-only delivery. The first real deploy should place an order, watch
`notificationStatus` reach `notified`, retry the webhook and confirm no
second notification, then send a malformed message to the queue and
confirm it reaches the DLQ after 3 receives.

## 2026-12-18 — Day 4: operations — alarms, dashboard, runbook (case 4 of 5)

Days 1–3 made orders arrive exactly once and notify the kitchen;
Day 4 makes failures visible before a customer notices. The template
gains eight CloudWatch alarms publishing to one SNS topic (email
subscription optional via the new `AlarmEmail` parameter and
`ALARM_EMAIL` in `deploy.sh` — without it, alarms still show on the
dashboard, nobody is emailed, and the topic ARN is output for later).
Thresholds are sized for one shop: DLQ depth alarms at a single
message, API 5xx at 3 in five minutes, 429s and 401s at 10 in five
minutes, any Lambda throttle, consumer errors, and the oldest
kitchen message waiting over five minutes. Every alarm treats
missing data as not breaching, because a closed shop emits no
metrics and must not page anyone at 3am. The 401/409/429 counts come
from log metric filters over the access logs (per-stack namespace,
access-log `status` now emitted as a JSON number so filters can
compare it); the 5xx alarm uses API Gateway's native metric, which
also catches integration failures. A dashboard puts alarm status,
API/Lambda/SQS metrics and the log-filter counts on one page, and
the README gains the runbook — each alarm's meaning and first check,
including DLQ inspection/redrive — plus sender-facing retry rules:
retry 429/500/network failures with the same `orderId` and payload
under exponential backoff with jitter, never retry 400/401/409
unchanged. 409s are counted on the dashboard but deliberately not
alarmed; they are a sender bug for business hours.

Honest limits: still not deployed against a real AWS account, so the
alarms, filters and dashboard are verified by template assertions
and by parsing the dashboard JSON locally — not by `sam validate`, a
live deploy, or an alarm actually firing, and the SNS email
confirmation step is untested. The first real deploy (ideally a `dev`
stage stack) should confirm the subscription email, place a test
order, send a malformed message to the kitchen queue and watch it
reach the DLQ and fire `DlqDepthAlarm` to the inbox, then redrive it
per the runbook; ten wrong-secret requests should trip
`AuthFailureAlarm`. Thresholds are starting points to tune against
real volume, not measured values.

## 2026-12-19 — Day 5: cost, retention, cleanup (case 5 of 5, finished)

The case closes with the unglamorous parts that decide whether a
small shop can actually run this: what it costs, how long orders are
kept, and how to remove it all. Cost is a tested model
(`src/costModel.js`), not a vibe: about US$0.016 variable per 1,000
orders under stated list-price assumptions, with the US$3.80/month
dashboard-plus-alarms fixed line dominating at cafe volume — and free
allowances possibly covering most of it, which the README states
instead of netting off. Retention is DynamoDB TTL: each order carries
`expiresAt` at receipt + 90 days (`src/retention.js`, wired through
`toItem` and the template), so expired orders delete themselves with
no sweep job and no Delete permission anywhere. `cleanup.sh` removes
the stack dry-run by default (`--execute --yes` to actually delete,
with the table/data-loss warning up front and the SAM bucket and
Lambda log groups listed as manual leftovers, never auto-deleted).
A deploy checklist sequences the first real deploy: dev stack, SNS
confirmation, idempotency smoke tests, a deliberate DLQ/alarm drill,
TTL spot-check, one sender, budget alert, cleanup.

**Case finished (5 of 5).** Proven locally: idempotent intake,
read/status flow, enqueue-once kitchen notification with DLQ,
alarm/dashboard/runbook wiring, retention and cost arithmetic —
63 tests, no dependencies. Not proven, because there are no AWS
credentials in this environment: a live `sam validate`/`sam deploy`,
real conditional-write/SQS/TTL behaviour in AWS, an alarm actually
firing to an inbox, and any measured latency or bill. The deploy
checklist is written so the first real account run verifies exactly
those, in order, before a sender depends on it.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License — see LICENSE file for details
