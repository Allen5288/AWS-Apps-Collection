# Order Webhook API

A cafe or small retail shop takes orders in more than one place — the counter
POS, a website, a delivery app — and each system retries its webhook when the
network hiccups. Without care, one coffee order lands in the kitchen twice.
This case builds the receiving end properly: API Gateway (HTTP API) in front
of a Lambda function that validates each order and stores it in DynamoDB
**exactly once**, however many times the same webhook is delivered.

## What this is for

A small business that needs one trustworthy list of orders without running a
server. The demo shop is fictional (Wattle & Crumb, Newtown — the same bakery
as the static-site case, now taking orders). Day 1 was intake: accept,
validate, de-duplicate, store. Day 2 added the read side and the status
flow. Day 3 notifies the kitchen through SQS; operating the thing and
cost/cleanup come on Days 4–5.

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
  lands in the dead-letter queue (14-day retention) for a human. Day 4
  adds the DLQ-depth alarm.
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

## API contract (Days 1–3)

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

## Files

| File | What it is |
|---|---|
| `template.yaml` | SAM template: HTTP API, API + consumer Lambda functions, DynamoDB table, SQS kitchen queue + DLQ, access-log group, outputs. |
| `src/orders.js` | Pure validation/normalisation, canonical-JSON payload hash, DynamoDB item builder. |
| `src/handler.js` | `POST /orders` logic with injected store/notifier — auth, parse, validate, conditional write, duplicate/conflict handling, enqueue-once kitchen notification. |
| `src/notifier.js` | Day 3: minimal kitchen message builder + SQS notifier (SDK required lazily, injected fake in tests). |
| `src/notifyHandler.js` | Day 3: SQS consumer — idempotent notified mark, partial batch failures, poison reporting for the DLQ. |
| `src/notifyIndex.js` | Day 3: consumer Lambda entry point (no webhook secret). |
| `src/readHandler.js` | Day 2: list (newest first, cursor pagination), get one, forward-only status updates. |
| `src/dynamoStore.js` | DynamoDB store (conditional Put, consistent Get, partition Query, conditional status/notification Updates); SDK required lazily from the Lambda runtime. |
| `src/index.js` | Lambda entry point; builds the handler once per execution environment. |
| `deploy.sh` | `sam validate` + `sam deploy`; requires `WEBHOOK_SECRET` (≥16 chars) in the environment. |
| `tests/orders.test.js` | 8 tests: validation, cents arithmetic, hash stability, key building. |
| `tests/handler.test.js` | 7 tests: 201/200/409/400/401/500 paths against an in-memory store. |
| `tests/readHandler.test.js` | 8 tests: ordering, pagination walk, validation, auth on reads, forward-only transitions. |
| `tests/notify.test.js` | 10 tests: enqueue-once, publish-failure recovery, consumer mark, duplicate delivery, poison/partial-batch handling. |
| `tests/template.test.js` | 9 tests: template structure, least-privilege policies, queue/DLQ wiring, `bash -n` on `deploy.sh`. |
| `package.json` | `npm test` runs all suites with `node --test`; no dependencies. |

## Deploy

```bash
# Needs: AWS SAM CLI + AWS CLI v2, configured credentials.
# The secret is read from the environment and passed as a NoEcho parameter.
WEBHOOK_SECRET='replace-with-a-long-random-value' ./deploy.sh
```

Defaults: stack `order-webhook-api`, stage `prod`, region `ap-southeast-2`
(Sydney). Override with `STACK_NAME`, `STAGE_NAME`, `AWS_REGION`. The script
prints the stack outputs, including the `POST /orders` endpoint.

**Honest limit:** this has **not been deployed** against a real AWS account —
there are no AWS credentials in the environment this was written in — so the
template is verified by reading and by the tests below, not by a live
`sam validate`/`sam deploy`, and there are no measured latency or cost
numbers. Day 5 covers cost from published list prices and the cleanup path;
until a real deploy happens, treat both as estimates.

## Testing

```bash
npm test
# or: node --test tests/orders.test.js tests/handler.test.js tests/readHandler.test.js tests/notify.test.js tests/template.test.js
```

42 tests (8 orders + 7 handler + 8 read handler + 10 notify + 9 template),
Node built-in
runner, no dependencies and no AWS SDK installed. The handler tests inject an
in-memory store with the same contract as the DynamoDB store
(`putIfAbsent` returns `false` when the key exists), which is what makes the
retry/conflict behaviour testable offline. Template tests are string
assertions on `template.yaml` plus `bash -n` on `deploy.sh`, following the
pattern of the static-site case. As there, `npm test` names the files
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

Day 4: operations — CloudWatch alarms (5xx rate, throttles, DLQ depth), a
dashboard, log metric filters, and a runbook section: what each alarm means
and the first thing to check. Sender-facing notes on retry/backoff behaviour.

Day 5: cost + cleanup + case close — cost at realistic shop volumes from
published list prices (stated as estimates, not a measured bill), a cleanup
script that removes the stack and table in the right order (dry-run by
default), and a close-out of what is proven locally vs what still needs a
real account.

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

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License — see LICENSE file for details
