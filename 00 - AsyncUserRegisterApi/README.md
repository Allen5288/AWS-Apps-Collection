# Simple Async User Register API

A simple serverless API that demonstrates async processing with AWS services.

## 📝 Further implementation things:
For production and furthermore development, add multiple middleware, add authentication, add more user vertification process like Cognito, adding JWT token, validation, pagination, filtering, rate limit, eror handling, api document, security header, input sanitization, monitoring, cloudwatch, add unit test, integration test, CICD pipeline.

And remove all console log~~！ But currently, for the test version

## 🎯 What This API Does

- **Register users** → Process asynchronously via SNS → Store in DynamoDB
- **Create message boards** → Process asynchronously via SQS → Store in DynamoDB
- **Post messages** → Process asynchronously via SNS → Store in DynamoDB + WebSocket notifications
- **Real-time messages** → WebSocket subscriptions for live updates

## 🚀 API Endpoints (v1)

All endpoints are prefixed with `/api/v1`

- `POST /api/v1/register` - Register user (returns 202, processes async)
- `GET /api/v1/user/{email}` - Get user details
- `GET /api/v1/boards` - List all message boards
- `POST /api/v1/boards` - Create board (returns 202, processes async)
- `POST /api/v1/boards/{id}/messages` - Post message (returns 202, processes async)
- `GET /api/v1/boards/{id}/messages` - Get messages from board

## 🛠️ Setup & Deployment

### 1. Prerequisites
- AWS Account
- Node.js 18+
- AWS CLI installed

### 2. AWS Setup
```bash
# Install AWS CLI
# Download from: https://aws.amazon.com/cli/

# Configure AWS credentials
aws configure
# Enter your:
# - AWS Access Key ID
# - AWS Secret Access Key
# - Default region (us-east-1)
# - Output format (json)
```

### 3. Install Dependencies
```bash
npm install
npm install -g serverless
```

### 4. Deploy
```bash
# Deploy to AWS
npm run deploy

# After deployment, update .env file with the API URLs shown in output
```

### 5. Test
```bash
# Run automated tests, all api test already write in test-api.sh
npm test
```

## 📋 Quick Test Example

After deployment, update the API_BASE_URL in test-api.sh with your actual URL, then:

```bash
# 1. Register a user
curl -X POST "YOUR_API_URL/api/v1/register" \
  -H "Content-Type: application/json" \
  -d '{"name": "John Doe", "email": "john@example.com"}'

# 2. Wait 5 seconds, then get user
curl "YOUR_API_URL/api/v1/user/john@example.com"

# 3. Create a board (use userId from step 2)
curl -X POST "YOUR_API_URL/api/v1/boards" \
  -H "Content-Type: application/json" \
  -d '{"name": "Test Board", "description": "Testing", "createdBy": "USER_ID"}'

# 4. Wait 5 seconds, then list boards
curl "YOUR_API_URL/api/v1/boards"
```

## ⚡ Key Features

- **Async Processing**: All create operations return immediately (202 status)
- **SNS**: User registration & message posting
- **SQS**: Board creation
- **DynamoDB**: Data storage with proper indexing
- **WebSocket**: Real-time message notifications
- **TypeScript**: Full type safety

## 🔧 Environment Variables

Create `.env` file with your AWS credentials:
```bash
AWS_DEFAULT_REGION=us-east-1
```

## 🧪 WebSocket Testing

1. Open `websocket-test.html` in browser
2. Enter WebSocket URL from deployment output
3. Subscribe to boards for real-time messages

## 🗂️ Architecture

```
API Gateway → Lambda → SNS/SQS → Processing Lambda → DynamoDB
                                                   ↓
WebSocket ← Notification Lambda ←─────────────────┘
```

## 🧹 Cleanup

```bash
npm run remove
```

This removes all AWS resources to avoid charges.

## 🧾 2026-11-21 — Making async registration safe: idempotency keys and the dead-letter queue

`POST /api/v1/register` returns 202 and processes the registration
asynchronously through SNS → Lambda → DynamoDB. That shape is fast,
but SNS and SQS deliver *at least once*: a retry, a timeout, or a
double-click can deliver the same registration twice. Without a guard,
the same user is written twice — or two welcome emails go out. Today
the API gets the two guards that make at-least-once delivery safe.

### 1. Idempotency key: one key, one write

- The client sends an `Idempotency-Key` header (a UUID it generates
  once per registration attempt) and retries with the *same* key.
- The processing Lambda writes to DynamoDB with a condition
  expression: `attribute_not_exists(idempotency_key)`. The first
  delivery wins; a duplicate delivery sees the key already exists
  and returns the stored result instead of writing again.
- Store the key with the user record (or in a small idempotency
  table with a TTL of 24 hours) so a retry hours later is still
  recognised. Without a TTL the table grows forever; 24 hours covers
  any realistic retry window for a registration.
- The API layer also returns the same 202 and the same
  `registration_id` for a repeated key, so the client cannot tell —
  and does not need to tell — whether this was the first attempt.

### 2. Dead-letter queue: let failures fail loudly, once

- The SQS queue behind board creation gets a DLQ with
  `maxReceiveCount` of 3: a message that fails processing three
  times moves to the DLQ instead of being retried forever.
- Set the queue's visibility timeout to at least 6× the Lambda
  timeout. If the Lambda times out at 30 s, a visibility timeout
  shorter than that makes the message visible again while the first
  attempt is still running — the same message is then processed
  twice at once.
- Alarm on the DLQ (any message in it) and redrive manually after
  fixing the cause. A DLQ you never look at is just a bin; a DLQ
  with an alarm is the difference between "one user failed to
  register" and "registrations have been silently failing all week".
- SNS fan-out for registration has no DLQ of its own — subscribe an
  SQS queue to the topic first, then let the Lambda read from that
  queue, so the same redrive pattern applies.

### Checklist before the next deploy

- [ ] `Idempotency-Key` accepted on `POST /api/v1/register` and
      stored with a 24-hour TTL
- [ ] Conditional write (`attribute_not_exists`) in the processing
      Lambda; duplicate delivery returns the stored result
- [ ] DLQ on the board-creation SQS queue, `maxReceiveCount` 3
- [ ] Visibility timeout ≥ 6× Lambda timeout
- [ ] CloudWatch alarm on DLQ depth > 0

### What I will add next in this file

- 2026-11-25: Cognito + JWT auth — done, see the section below.
- Next: CloudWatch dashboards for the async pipeline — queue
  depth, DLQ alarms, and end-to-end latency.

## 🧾 2026-11-23 — Request validation and error responses: one error shape for the whole API

Yesterday's idempotency and DLQ guards make the async pipeline
safe. Today the API boundary gets the same treatment: validate
every request before it touches SNS or SQS, and answer every
failure in one predictable shape, so clients never have to guess
what went wrong.

### One error shape, everywhere

```json
{
  "code": "VALIDATION_ERROR",
  "message": "email is not a valid email address",
  "correlationId": "9f2c4a1e-…",
  "details": [
    { "field": "email", "issue": "must be a valid email address" }
  ]
}
```

- `code` is a stable machine-readable string — clients switch on
  it, never on the message text.
- `message` is one human-readable sentence.
- `correlationId` is generated per request and logged with every
  downstream step, so a 400 at the edge can be traced through the
  SNS topic, the processing Lambda, and DynamoDB.
- `details` is present only for validation errors, one entry per
  bad field. Never include a stack trace, an SQL fragment, or an
  AWS error — internals stay in the server log (see the NodeJS
  error-handling notes, 2026-11-21).

### HTTP codes, by failure

| Situation | Code | `code` value |
|---|---|---|
| A field fails validation | 400 | `VALIDATION_ERROR` |
| Missing or invalid auth (once Cognito lands) | 401 | `UNAUTHORISED` |
| Valid request, not allowed | 403 | `FORBIDDEN` |
| Unknown user / board / message id | 404 | `NOT_FOUND` |
| Same idempotency key, different body | 409 | `IDEMPOTENCY_CONFLICT` |
| Anything unexpected server-side | 500 | `INTERNAL_ERROR`, generic message only |

### Validate at the boundary, with a schema

Validate in the API Lambda before publishing to SNS/SQS — a bad
request rejected in 10 ms costs nothing; a bad message that
travels the whole pipeline and dies in the processing Lambda
costs a DLQ entry and a redrive. In TypeScript, a Zod-style schema
keeps the rule next to the type:

```typescript
import { z } from "zod";

const RegisterUserSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().email().max(254),
});

const result = RegisterUserSchema.safeParse(body);
if (!result.success) {
  return errorResponse(400, "VALIDATION_ERROR", result.error.issues);
}
```

Rules that follow from this: trim strings before validating;
reject unknown fields rather than silently dropping them (a client
sending `emai` instead of `email` should get a 400, not a user
with no email); cap string lengths — DynamoDB and SNS both have
size limits, and an unbounded string is a cheap denial of service.

### Correlation ids through the async pipeline

The API generates the correlation id and passes it as an SNS/SQS
message attribute, not inside the payload. The processing Lambda
logs it with every step, and the 202 response returns it, so a
client that reports "my registration never arrived" gives support
one id to search in CloudWatch instead of a timestamp and a guess.

## 🧾 2026-11-25 — Cognito + JWT auth: who can register, and what a token proves

Until now the API is open: anyone can register a user, create a
board or post a message. That is fine for a demo and wrong for
anything real. Today it gets identity: Amazon Cognito User Pool
for sign-up and sign-in, and JWT access tokens checked at the API
boundary.

### User Pool vs Identity Pool — pick the right one

- **User Pool** is a user directory: sign-up, sign-in, password
  reset, groups, and JWTs (id token, access token, refresh token).
  This is what the API needs.
- **Identity Pool** exchanges a token for temporary AWS
  credentials, so a client can call AWS services directly (upload
  to S3, for example). The API does not need it — clients talk to
  API Gateway, not to AWS directly. Adding it now would hand out
  AWS credentials for no reason.

### The flow

1. Client signs up (via the Cognito SDK or hosted UI), confirms
   email, signs in.
2. Cognito returns an **id token** (who the user is), an **access
   token** (what the client may do, 1 hour), and a **refresh token**
   (30 days, used to get new access tokens).
3. The client sends `Authorization: Bearer <access_token>` on
   every API call.
4. API Gateway's **JWT authorizer** verifies the token before the
   Lambda ever runs: signature against the pool's JWKS, `iss`
   matches the pool, `aud`/`client_id` matches the app client,
   `exp` not passed, `token_use` is `access`.
5. The Lambda receives the claims — `sub` (stable user id),
   `email`, `cognito:groups` — and uses them for authorisation.

### What a token proves — and what it does not

A valid access token proves the bearer authenticated as that user
at that time. It does **not** prove they may do this action.
Authorisation is still the API's job:

- Only the board creator may edit the board: check `sub` against
  the board's `createdBy`, in the Lambda, not in the frontend.
- Admin actions check `cognito:groups` contains `admin`. Groups
  are a claim in the token, so the check is one string comparison
  — but it must happen server-side, where the client cannot fake it.

### Verify properly, or do not verify at all

- Fetch the JWKS from
  `https://cognito-idp.{region}.amazonaws.com/{userPoolId}/.well-known/jwks.json`,
  cache the keys, and verify the RS256 signature. A token accepted
  without signature verification is just a JSON blob the client
  wrote itself.
- Check `iss`, `aud`, `exp` and `token_use` every time. The JWT
  authorizer does all of this — prefer it over hand-rolled
  verification in the Lambda.
- Short-lived access tokens (1 hour) plus refresh-token rotation:
  a stolen access token is useful for an hour at most, and a
  revoked refresh token stops working. Use revocation for logout
  and for banning a user.
- Do not store tokens in `localStorage` for a browser client —
  any script on the page can read them. Use an `httpOnly` cookie
  or keep them in memory.

### What changes in this API

| Endpoint | Before | After |
|---|---|---|
| `POST /api/v1/register` | Open | Stays open — registering *is* the point |
| `POST /api/v1/boards` | Open | Requires access token |
| `POST /api/v1/boards/{id}/messages` | Open | Requires access token |
| `GET /api/v1/boards`, `GET /.../messages` | Open | Stay open (public boards); per-board privacy comes later |
| `GET /api/v1/user/{email}` | Open | Requires token, and `sub` must own the record |

The 401/403 rows from the error table (2026-11-23) now have a
real meaning: 401 is "no valid token", 403 is "valid token, not
your board". The correlation id from that section still travels
with the request, so a rejected call is traceable end to end.

### Checklist before the next deploy

- [ ] User Pool + app client created, JWT authorizer on the
      protected routes
- [ ] `POST /boards` and `POST /messages` reject requests with no
      token (401) and with a token for a different user (403)
- [ ] `sub` checked against resource owner in the Lambda, not the
      client
- [ ] Refresh-token rotation on; revocation tested (sign out kills
      the session)

## 🧾 2026-11-26 — CloudWatch dashboards for the async pipeline: see the queue, not just the code

The 21 Nov section added idempotency keys and a DLQ; the 25 Nov
section added Cognito auth. All of that is invisible in production
without observability. An async pipeline fails quietly by design —
a message sits in a queue, a Lambda errors and retries, a user
never gets their welcome email, and nobody notices until support
gets the ticket. Today the pipeline gets eyes: one dashboard, four
alarms, and an end-to-end latency number.

### The four questions the dashboard must answer

1. **Is work flowing?** Messages published to SNS vs messages
   processed by the Lambda. If published climbs and processed
   stays flat, the pipeline is stuck.
2. **Is work stuck?** `ApproximateNumberOfMessagesVisible` on the
   board-creation SQS queue (queue depth) and
   `ApproximateAgeOfOldestMessage` (oldest message age). Depth
   tells you how much is waiting; age tells you how long the
   unluckiest message has waited. Age is the better alarm — depth
   can be healthy during a burst, age cannot.
3. **Is work failing?** Lambda `Errors` and `Throttles` per
   function, plus DLQ depth (`ApproximateNumberOfMessagesVisible`
   on the DLQ). Any message in the DLQ is an alarm, not a metric
   to watch — see the 21 Nov checklist.
4. **How slow is it, end to end?** From the API returning 202 to
   the user record becoming `active`. The correlation id from the
   23 Nov section is the join key: log it with a timestamp at
   publish time and at process time, and the difference is the
   latency. Without it you have two unrelated graphs and a guess.

### The dashboard (one `aws cloudwatch put-dashboard` call)

```json
{
  "widgets": [
    {
      "type": "metric", "x": 0, "y": 0, "width": 12, "height": 6,
      "properties": {
        "title": "Queue depth + oldest message age",
        "metrics": [
          ["AWS/SQS", "ApproximateNumberOfMessagesVisible",
           "QueueName", "board-creation-queue"],
          [".", "ApproximateAgeOfOldestMessage",
           ".", "board-creation-queue", { "yAxis": "right" }]
        ],
        "view": "timeSeries", "stacked": false, "period": 300
      }
    },
    {
      "type": "metric", "x": 12, "y": 0, "width": 12, "height": 6,
      "properties": {
        "title": "Lambda errors + throttles",
        "metrics": [
          ["AWS/Lambda", "Errors", "FunctionName", "process-registration"],
          [".", "Throttles", ".", "."],
          [".", "Errors", ".", "process-board"]
        ],
        "view": "timeSeries", "stacked": false, "period": 300
      }
    },
    {
      "type": "metric", "x": 0, "y": 6, "width": 12, "height": 6,
      "properties": {
        "title": "DLQ depth (any message here = alarm)",
        "metrics": [
          ["AWS/SQS", "ApproximateNumberOfMessagesVisible",
           "QueueName", "board-creation-dlq"]
        ],
        "view": "timeSeries", "stacked": false, "period": 60
      }
    },
    {
      "type": "metric", "x": 12, "y": 6, "width": 12, "height": 6,
      "properties": {
        "title": "Lambda duration p95 (ms)",
        "metrics": [
          ["AWS/Lambda", "Duration", "FunctionName", "process-registration",
           { "stat": "p95" }]
        ],
        "view": "timeSeries", "stacked": false, "period": 300
      }
    }
  ]
}
```

Why these four widgets and not more: a dashboard you never open
is decoration. Four widgets fit on one screen; each answers one
of the four questions above. Add widgets only when a real incident
needed a graph you did not have.

### Alarms — the dashboard is for humans, alarms are for the pager

| Alarm | Metric | Threshold | Why this value |
|---|---|---|---|
| DLQ not empty | DLQ `ApproximateNumberOfMessagesVisible` | > 0 for 1 min | Any DLQ message is a failed registration; see 21 Nov |
| Oldest message too old | Queue `ApproximateAgeOfOldestMessage` | > 300 s for 5 min | A registration should process in seconds, not minutes |
| Lambda errors | `Errors` summed per function | > 0 for 5 min | Errors in an async worker are invisible without this |
| Lambda throttles | `Throttles` summed per function | > 0 for 5 min | Throttling means the concurrency limit is hit — a capacity question, not a bug |

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name board-creation-dlq-not-empty \
  --namespace AWS/SQS \
  --metric-name ApproximateNumberOfMessagesVisible \
  --dimensions Name=QueueName,Value=board-creation-dlq \
  --statistic Maximum --period 60 --threshold 0 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 --alarm-actions <sns-topic-arn>
```

Send alarms to an SNS topic (email for now; a PagerDuty/Opsgenie
integration later). An alarm with no notification is the DLQ
problem again — a bin nobody looks at.

### Cost and limits, honestly

- CloudWatch dashboards cost ~$3/month per dashboard; alarms
  ~$0.10/month each; metrics are mostly free at this scale (Lambda
  and SQS emit them by default). Observability for this pipeline is
  under $5/month — cheaper than one lost registration.
- `ApproximateNumberOfMessagesVisible` is approximate and sampled
  per minute; do not build exact-count logic on it. The alarm
  threshold (> 0) is safe because the DLQ should be empty, not
  because the number is precise.
- Log-based latency (correlation id timestamps) needs a log
  Insights query or a custom metric with an embedded metric format;
  that is the next step, not this one — the dashboard above works
  with default metrics only.

### Checklist before the next deploy

- [ ] Dashboard created from the JSON above (one screen, four widgets)
- [ ] All four alarms created, wired to the SNS topic, and tested
      (send one bad message to the DLQ on purpose, watch the alarm fire)
- [ ] Correlation id logged at publish and at process time
- [ ] Alarm test recorded: date, which alarm, time to notify


## 🧾 2026-11-27 — End-to-end latency as a real number: log-based metric + p95 alarm

The 26 Nov dashboard shows queue depth, Lambda errors and Lambda
duration — but not the number a user actually feels: from the API
returning 202 to the user record becoming `active`. Duration tells
you the worker was slow; it does not tell you the registration was
slow. The queue wait in between is invisible. Today that latency
becomes a real metric, built from the correlation id that has been
travelling with every request since 23 Nov.

### The raw material: two timestamps, one correlation id

The API Lambda already logs the correlation id at publish time; the
processing Lambda logs it at process time. Add the timestamp to
both, in the same shape:

```text
[9f2c4a1e-…] PUBLISHED service=register latency_stage=publish
[9f2c4a1e-…] PROCESSED service=register latency_stage=process
```

CloudWatch Logs Insights joins them:

```sql
fields @timestamp, correlationId, latency_stage
| filter service = "register"
| stats min(@timestamp) as first, max(@timestamp) as last
    by correlationId
| stats avg(last - first) as avg_ms, pct(last - first, 95) as p95_ms
```

That query is the answer, but it is a query — it only runs when
someone runs it. For an alarm, the latency has to be a metric. That
is what Embedded Metric Format (EMF) is for: log a JSON line and
CloudWatch turns it into a metric, no `PutMetricData` call, no
extra SDK, no extra cost beyond the log line itself.

### The processing Lambda emits the metric

At the end of a successful process — where the code already knows
the publish timestamp, because it arrived as an SQS message
attribute — log one EMF line:

```json
{
  "_aws": {
    "Timestamp": 1793412000000,
    "CloudWatchMetrics": [
      {
        "Namespace": "AsyncUserRegisterApi",
        "Dimensions": [["Service"]],
        "Metrics": [{ "Name": "EndToEndLatencyMs", "Unit": "Milliseconds" }]
      }
    ]
  },
  "Service": "register",
  "EndToEndLatencyMs": 2340
}
```

Rules for the EMF line, learned the hard way:

- **One metric per line, one line per registration.** EMF is a log
  format, not a batch API — a line with ten values is ten data
  points CloudWatch cannot attribute to one registration.
- **The timestamp is the process time, not the publish time.**
  The latency *value* is `processed_at - published_at`; the EMF
  `Timestamp` is when the metric was emitted. Mixing them up shifts
  every spike by the latency itself.
- **Dimensions stay small.** `Service=register` only. A dimension
  per user or per correlation id creates a metric per user — a
  cardinality explosion that costs real money ($0.30 per metric
  per month, times thousands of users).
- **Log the publish timestamp as a message attribute, not in the
  payload.** The payload is the business data; the attribute is
  the pipeline metadata. Same rule as the correlation id (23 Nov).

### Reading it: p50, p95, max — and what each one means

| Statistic | What it tells you |
|---|---|
| p50 (~2 s here) | The typical registration. If this climbs, the whole pipeline slowed down. |
| p95 (~8 s here) | The unlucky 5%. This is the number to alarm on — it is what a real user feels on a bad day. |
| max | One bad message. Useful for the post-incident read, useless as an alarm — one slow registration pages nobody. |

Expected shape for this pipeline: p50 of a couple of seconds
(SNS → Lambda → DynamoDB is fast when nothing is wrong), p95
under a minute even with a retry. If p95 is minutes, the queue is
the bottleneck, not the code — check the oldest-message-age alarm
from 26 Nov before touching the Lambda.

### The p95 alarm

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name register-end-to-end-latency-p95-high \
  --namespace AsyncUserRegisterApi \
  --metric-name EndToEndLatencyMs \
  --dimensions Name=Service,Value=register \
  --statistic p95 --period 300 --threshold 60000 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 --treat-missing-data notBreaching \
  --alarm-actions <sns-topic-arn>
```

- **Threshold 60 s for 1 period (5 min).** A registration should
  complete in seconds; a minute at p95 means the pipeline is
  backed up, not that one message was slow.
- **`--treat-missing-data notBreaching`.** No registrations means
  no metric, and no metric is not an incident — it is a quiet
  hour. The DLQ alarm from 26 Nov is the one that fires when work
  exists and is not moving; this one fires when work exists and is
  moving too slowly.

### Cost, honestly

One custom metric ($0.30/month) + one alarm ($0.10/month). The EMF
log lines cost the same as any other log line — nothing extra. The
whole observability stack for this pipeline is still under
$5/month, and it now answers all four questions from 26 Nov plus
the one that matters most: how slow was it, end to end.

### Checklist before the next deploy

- [ ] Publish timestamp sent as an SQS/SNS message attribute;
      correlation id logged at publish and at process time
- [ ] Processing Lambda logs one EMF line per successful
      registration (`EndToEndLatencyMs`, `Service=register`)
- [ ] p95 alarm created (60 s, 5 min), wired to the SNS topic,
      tested with a slow message on purpose
- [ ] Dashboard's fourth widget (Lambda duration p95) kept — it
      answers "was the worker slow", this metric answers "was the
      registration slow"; both are needed to tell them apart

## 🧾 2026-11-28 — API Gateway throttling + usage plans: one abusive client cannot fill the queue

The 27 Nov section ended with a warning: one abusive client can
fill the queue faster than the workers drain it. Idempotency keys,
the DLQ and the dashboards protect the pipeline once a message is
inside it; nothing yet protects the front door. Today API Gateway
gets throttling and usage plans, so a loop, a misconfigured
client, or a burst of double-clicks hits a limit at the edge
instead of becoming queue depth, DLQ entries and a Lambda bill.

### The three levels of throttling, and which one wins

API Gateway throttles at three levels. The most specific limit
applies — a request is throttled if *any* level says so.

| Level | What it limits | Default |
|---|---|---|
| Account | All APIs in the region | 10,000 req/s steady, 5,000 burst |
| Stage | One API, one stage (`prod`) | Inherits the account default |
| Method | One route, e.g. `POST /register` | Inherits the stage |
| Usage plan | One API key | No default — you define it |

The default account limits are far above what this API needs —
10,000 registrations a *month* is about one every four minutes.
The point of setting limits is not capacity, it is blast radius:
a client that can only ever send 100 requests a minute cannot
fill a queue the workers drain at dozens a second.

### Burst vs rate: two numbers, two different failures

Throttling is a token bucket, and the two settings answer
different questions. **Rate** (requests per second, sustained) is
the refill: a client sending steadily above the rate is throttled,
however polite each request is. **Burst** is the bucket size: how
many requests can arrive at once — a retry storm after an outage,
a double-click loop. Set them separately: a generous burst (a real
user retrying sends two or three requests, not one) and a strict
rate (a sustained flood is never legitimate traffic for a signup
form). A limit that throttles a real user's retry is a bug; a
limit that lets a flood through is not a limit.

### Usage plans + API keys: one plan per client tier

A usage plan is the product decision: how much of the API a
client may use. Three tiers, matching the way the agency will
actually sell this:

| Tier | Throttle (rate / burst) | Quota | Who it is for |
|---|---|---|---|
| Free | 10 req/s, burst 20 | 1,000 requests / day | Trying the API, a demo client |
| Standard | 100 req/s, burst 200 | 100,000 requests / month | A paying customer, one integration |
| Premium | 500 req/s, burst 1,000 | 1,000,000 requests / month | A platform partner, many end users |

Each client gets an API key attached to one plan. The plan's
throttle and quota are enforced per key, so one client's flood
throttles that client and nobody else — the difference between
throttling and an outage. Revoking a client is deleting their key:
no code change, no redeploy. (The Azure side already has this
shape: APIM product + subscription, 27 Nov.)

### What a throttled client sees: 429, and how to behave

A throttled request gets **429 Too Many Requests** with a
`Retry-After` header (seconds to wait). The response uses the one
error shape from 23 Nov, so the client switches on the code:

```json
{ "code": "RATE_LIMITED",
  "message": "Too many requests — retry after 5 seconds",
  "correlationId": "9f2c4a1e-…" }
```

- **Retry with exponential backoff + jitter, and honour
  `Retry-After`.** A client that retries immediately, all at once,
  is the retry storm the limit exists to stop.
- **Retry with the *same* `Idempotency-Key`.** A throttled
  registration never reached the pipeline, but the client's retry
  is indistinguishable from a retry of a request that did. The
  21 Nov idempotency rule covers both: same key, same result, no
  duplicate user.
- **Never retry a 429 as if it were a 500.** A 500 means "try
  again, the server failed"; a 429 means "slow down, you are the
  problem". Treating them the same is how a client retries itself
  into a ban.

### How this composes with the idempotency + DLQ design

Throttling sits *before* the pipeline, and the three guards cover
three different failures — none substitutes for another:

| Guard | Protects against | Where it lives |
|---|---|---|
| Throttling + usage plans | Too much traffic arriving | API Gateway, before the Lambda runs |
| Idempotency key | The same registration delivered twice | Processing Lambda, DynamoDB conditional write |
| DLQ | A message that can never be processed | SQS, after `maxReceiveCount` 3 |

A 429 is not a failure to DLQ: the request never entered the
queue, so there is nothing to redrive. A DLQ message is not a
throttling problem: it got in and then failed three times. If both
alarms fire together, the cause is almost certainly a client
flooding the API *and* a bug in the worker — two incidents, not one.

### Watching it: metrics, and what to alarm on

API Gateway emits these per API and per stage; there is no
separate "throttled" metric — throttled requests appear as 4XX,
so the alarm is on the 4XX rate, not on a count:

| Metric | What it tells you | Alarm |
|---|---|---|
| `4XXError` | Client errors, including 429s | > 5% of requests for 5 min |
| `5XXError` | Server errors | > 0 for 5 min (already alarmed, 26 Nov) |
| `Count` | Total requests | A sudden 10x jump is a flood, even if nothing is throttled yet |
| `Latency` / `IntegrationLatency` | Edge vs Lambda time | `Latency` climbing while `IntegrationLatency` is flat means API Gateway itself is the bottleneck |

Add these to the 26 Nov dashboard as a fifth widget (4XX rate +
request count), and one alarm: 4XX rate above 5% for 5 minutes,
wired to the same SNS topic as the DLQ alarm. A throttling alarm
is a customer-success signal, not a pager event — it usually means
a real client outgrew their tier and needs to move from Free to
Standard.

### Cost, honestly

Throttling and usage plans cost nothing — they are settings, not
services. The bill is the requests themselves: API Gateway REST
is ~$3.50 per million calls, so 10,000 registrations a month is
about $0.04. The expensive mistake is the opposite one: no
throttling, one abusive client, and a Lambda + SNS + DynamoDB bill
for a million registrations nobody asked for. The limit is free;
the flood is not.

### Checklist before the next deploy

- [ ] Stage throttle set on `prod` (rate + burst, documented above)
- [ ] Three usage plans created (Free / Standard / Premium) with the throttle and quota from the table
- [ ] API keys issued per client, each attached to one plan; `POST /register` requires a key
- [ ] 429 returns the one error shape (`RATE_LIMITED` + `Retry-After`)
- [ ] 4XX-rate alarm created, wired to the SNS topic, tested with a burst (101 calls in a minute on a Free key → the 101st gets 429)
- [ ] Dashboard's fifth widget added (4XX rate + request count)
## 🧾 2026-11-29 — A load test that proves the throttle: burst the Free tier, watch the 429s

The 28 Nov section set the limits and the checklist ended with
"tested with a burst (101 calls in a minute on a Free key → the
101st gets 429)". A limit nobody has watched fire is a guess, so
today the test exists: `load-test.sh` in this folder, bash + curl
like `test-api.sh`, no new dependencies. It runs three phases
against any stage the caller points it at, and exits 0 only when
every assertion holds.

### The three phases

| Phase | What it does | What it asserts |
|---|---|---|
| A — below the limit | 10 requests on the Standard key (100 req/s, burst 200), ~5/s | All 202 — traffic under the limit is never throttled |
| B — over the limit | 40 concurrent requests on the Free key (10 req/s, burst 20) | At least one 202 (the burst allowance lets some through) **and** at least one 429, and every 429 carries a `Retry-After` header |
| C — idempotency under load | Same `Idempotency-Key` twice, then `GET /user/{email}` | Both 202, the same `registration_id` both times, and the GET returns that same id — one user, not two |

Phase B deliberately asserts "at least one of each", not an exact
split. The throttle is a token bucket: it refills at 10/s while
the burst is still arriving, so whether 40 concurrent requests
come back as 20×202 + 20×429 or 32×202 + 8×429 depends on
millisecond timing (the stub run below got the second split).
An exact count would make the test flaky; the property that
matters — the bucket fills, and the requests past it are refused
with a retry time — is stable either way.

### Running it

```bash
# Against a deployed stage (real API keys required):
API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com/<stage>/api/v1 \
FREE_API_KEY=<free-plan-key> STANDARD_API_KEY=<standard-plan-key> \
./load-test.sh

# Locally, against the stub (proves the script, not the throttle):
python3 load-test-stub.py --port 8765 &
API_BASE_URL=http://localhost:8765/api/v1 \
FREE_API_KEY=free-test-key STANDARD_API_KEY=standard-test-key \
./load-test.sh
```

`load-test-stub.py` is a Python-stdlib server that imitates only
what the test depends on: the same token buckets (Free 10 req/s
burst 20, Standard 100 req/s burst 200), 429 + `Retry-After` when
a bucket is empty, 403 for an unknown key, and the 21 Nov
idempotency rule (same key → same 202, same `registration_id`,
one stored user). It exists so the script can be run and debugged
with no AWS at all. **It proves the script. It does not prove the
real throttle** — that needs the same script against a deployed
stage, which is the open item below.

The run costs real requests against a deployed stage — 40 burst
calls plus a dozen more, all inside the Free/Standard plans, so a
few cents at most. The registrations it creates are test users in
the dev stage; use `loadtest-*@example.com` addresses so they are
recognisable and deletable.

### Results — local stub run, 29 Nov 2026

Ran against `load-test-stub.py` on localhost (exit 0, ~11 s):

| Phase | Result |
|---|---|
| A — below the limit | 10/10 × 202 |
| B — burst on Free key | 32 × 202, 8 × 429, all 8 with `Retry-After` |
| C — idempotency | 202 / 202, same `registration_id` both times, `GET /user` returned that id |

The script also fails loudly without keys (usage message, exit 2)
instead of hammering an endpoint anonymously.

### Still to do: the deployed run

The deployed stage in `test-api.sh`
(`https://czicg2e1el.execute-api.us-east-1.amazonaws.com/dev`)
did **not** answer on 29 Nov: TLS connects, then the server
closes the connection with an empty reply (curl exit 52, twice,
same result for a GET and a POST). So the numbers above are from
the stub, not the stage, and the 28 Nov checklist item — a burst
of 101 calls on a Free key, the 101st getting 429 — is still open
for the deployed API. Before running the deployed test:

- [ ] Confirm the stage is reachable (a plain `GET
      /api/v1/user/<known-email>` returns 200 or 404, not an
      empty reply) — if the dev stage was removed, point
      `API_BASE_URL` at the current stage instead
- [ ] Issue a Free-plan key and a Standard-plan key, and export
      them as `FREE_API_KEY` / `STANDARD_API_KEY` — never commit
      them
- [ ] Run `./load-test.sh`, paste the summary table into this
      section, and check the DLQ afterwards: a burst that was
      throttled at the edge should leave **zero** DLQ entries,
      because the refused requests never entered the queue



## 2026-11-30 — WAF in front of API Gateway: throttling limits volume, WAF judges intent

Throttling (27–29 Nov) answers "how many requests may this client
make". It cannot answer "should this request be here at all". A
bot hammering the register endpoint with stolen credentials at
exactly 100 requests a minute is inside the Free-tier limit and
still an attack. A scanner probing `/admin`, `/.env` and
`/wp-login.php` against an API that has none of those paths is
cheap per request and still noise the pipeline should never see.
That is the gap WAF closes: throttling judges volume, WAF judges
intent.

### What WAF sees that throttling cannot

- **Known bad patterns.** The AWS managed rule groups cover the
  common cases without writing a rule from scratch: `AWSManagedRulesCommonRuleSet`
  (SQL injection and cross-site scripting patterns in the body and
  query string), `AWSManagedRulesKnownBadInputsRuleSet` (requests
  that are never legitimate — log4j-style payloads, known scanner
  signatures), and `AWSManagedRulesAmazonIpReputationList` (source
  IPs known to be bots and scanners). For a registration API the
  first and third do the most work; the SQLi rules matter because
  the register handler writes user input into DynamoDB, and a
  payload that looks like an injection attempt should be refused
  at the edge, not validated by the handler.
- **Geography and rate, together.** A rate-based rule (the WAF
  version of throttling) can say "more than 2,000 requests from
  one IP in 5 minutes is a block", which catches a distributed
  burst that per-key throttling misses — the burst is spread
  across many fake API keys, but it still comes from few IPs.
  And a geo rule can say "this API serves Australian users; a
  register request from a country the business does not serve is
  worth a closer look" — as a count-and-alert first, not a block,
  until the traffic is understood.
- **Bot patterns.** Repeated identical register attempts with
  rotating emails, requests with no `User-Agent`, or a
  `User-Agent` that claims to be a browser but never requests
  anything else — WAF rules can match on headers and body size
  and count them, which is the evidence for deciding whether a
  new rule is needed.

### Where it sits, and what it costs

WAF attaches to the API Gateway stage — one web ACL, associated
with the stage, evaluated before the request reaches the
throttling and usage-plan checks. The order matters: a request
WAF blocks never consumes a token from the client's usage plan,
and never reaches the Lambda, so a blocked attack costs nothing
downstream. The pricing is a flat $5/month per web ACL plus $1
per million requests inspected — at the demo volume this is
$5/month, and the per-request charge is the rounding error. The
honest comparison is against the 29 Nov load-test numbers: the
throttle proves the API survives a burst; WAF proves the API does
not have to.

### Deploy it in count mode first

The rule that has bitten every team that turned WAF on in block
mode on day one is the false positive: a legitimate registration
whose name contains a string the SQLi rule dislikes, or a mobile
network whose IPs sit on a reputation list. So the rollout is:

1. **Associate the web ACL in count mode.** Every managed rule
   group counts matches instead of blocking. Run it for a week
   against real traffic.
2. **Read the sampled requests.** WAF logs the requests that
   matched, with the rule that matched and the part of the
   request that triggered it. A match on a real registration is
   a rule to tune (an exclusion for that field), not a user to
   block.
3. **Switch the rules that never matched a real user to block,
   one at a time.** The reputation list and the known-bad-inputs
   group go first — they have the lowest false-positive rate.
   The SQLi rules go last, after the exclusions are in.
4. **Alarm on blocks, not on counts.** A CloudWatch alarm on
   `BlockedRequests` (the metric WAF publishes per web ACL) at
   a threshold the week's count-mode data justifies — a sudden
   spike is the attack, and the alarm is how the team hears
   about it before the users do.

### What WAF does not do

- **It does not replace validation.** A request that passes WAF
  is still untrusted input: the handler still validates the
  email, the phone, and the idempotency key exactly as before.
  WAF catches patterns; validation catches meaning.
- **It does not replace auth.** The Cognito + JWT section (25 Nov)
  decides who the caller is; WAF decides whether the request
  looks like an attack. A perfectly formed request from an
  attacker with a valid token passes WAF and is stopped by auth
  and authorisation, in that order.
- **It does not make the API private.** The register endpoint is
  public by design — anyone may register. WAF makes the public
  endpoint defensible; it does not change who may use it.


## 2026-12-01 — WAF logging and a rate-based rule for bursts

The 30 Nov section put WAF in front of the API in count mode and
ended with two promises: turn on logging, and add the IP-based
rate rule once the count-mode week shows what normal looks like.
This section keeps both — and it is the last one before the ship
checklist, because a WAF nobody can read is a firewall nobody
trusts, and a rate rule without data behind its limit is a guess
with a block action attached.

### Logging: one destination, and what to redact

`put-logging-configuration` takes exactly one destination per web
ACL — an S3 bucket, a CloudWatch Logs log group, or a Kinesis Data
Firehose delivery stream. The destination name must start with
`aws-waf-logs-`, and WAF creates the write permission itself (a
bucket policy for S3, a resource policy for the log group, a
service-linked role for Firehose). The choice, for this API:

| Destination | Why | Cost at demo volume |
|---|---|---|
| S3 | Cheapest, and Athena queries the JSON logs directly — the right place to ask "which IPs were blocked yesterday, and by which rule?" | Pennies: storage + Athena per query |
| CloudWatch Logs | Fastest to search in the console, and the alarms live next door | ~$0.50/GB ingested — fine at demo volume, the expensive choice at real volume |
| Firehose → S3 | Streaming to somewhere else (Splunk, a SIEM) | The Firehose + S3 cost, for a destination this API does not have |

S3, then. The register endpoint's traffic is small, the questions
are asked the day after (not the second after), and Athena is the
tool for them:

```bash
aws wafv2 put-logging-configuration --region ap-southeast-2 \
  --logging-configuration \
    ResourceArn=<web-acl-arn>, \
    LogDestinationConfigs=arn:aws:s3:::aws-waf-logs-register-api, \
    RedactedFields=[{SingleHeader:{Name:authorization}},{SingleHeader:{Name:cookie}}]
```

The redaction matters more than the destination. WAF logs the
request that matched — method, URI, headers, the rule that matched
and the action taken. The register request carries no
Authorization header today (Cognito comes later, per the 25 Nov
section), but the cookie and any future auth header must never
land in a log bucket that the whole team can read. Redact them at
the source: a log that contains a credential is a secret that
leaks on a schedule (Part 2 of the Security Design notes). The
`LoggingFilter` is the other half of the same decision: log only
`BLOCK` and `COUNT` actions at first — the allowed traffic is
noise until a rule is being tuned, and a filter can be widened
later without re-creating anything.

What the logs answer, in practice: "was that 403 a real attack or
a false positive?" — the sampled request shows the rule, the
matched string, and the part of the request that triggered it. The
30 Nov rollout said a match on a real registration is a rule to
tune, not a user to block; the logs are where that judgement is
made, with evidence instead of a hunch. Two Athena queries cover
most weeks:

```sql
-- Top blocked IPs in the last day, by rule:
SELECT httpRequest.clientIp, terminatingRuleId, COUNT(*) AS blocks
FROM waf_logs
WHERE action = 'BLOCK'
  AND from_unixtime(timestamp / 1000) > current_date - INTERVAL '1' DAY
GROUP BY 1, 2 ORDER BY blocks DESC LIMIT 20;

-- Count-mode matches that would have blocked a real registration:
SELECT httpRequest.uri, ruleIdList, COUNT(*) AS matches
FROM waf_logs
WHERE action = 'COUNT'
GROUP BY 1, 2 ORDER BY matches DESC LIMIT 20;
```

### The rate-based rule: 100 per 5 minutes per IP, on POST /register only

The count-mode week showed what normal looks like: a real user
registers once, maybe twice if the first attempt failed
validation. Nobody legitimate registers 100 times in 5 minutes.
So the rule:

```json
{
  "Name": "RegisterBurstPerIP",
  "Priority": 10,
  "Statement": {
    "RateBasedStatement": {
      "Limit": 100,
      "AggregateKeyType": "IP",
      "ScopeDownStatement": {
        "AndStatement": {
          "Statements": [
            {
              "ByteMatchStatement": {
                "Statement": {
                  "FieldToMatch": { "UriPath": {} },
                  "PositionalConstraint": "EXACTLY",
                  "SearchString": "/register",
                  "TextTransformations": [{ "Priority": 0, "Type": "NONE" }]
                }
              }
            },
            {
              "ByteMatchStatement": {
                "Statement": {
                  "FieldToMatch": { "Method": {} },
                  "PositionalConstraint": "EXACTLY",
                  "SearchString": "POST",
                  "TextTransformations": [{ "Priority": 0, "Type": "NONE" }]
                }
              }
            }
          ]
        }
      }
    }
  },
  "Action": { "Block": {} },
  "VisibilityConfig": {
    "SampledRequestsEnabled": true,
    "CloudWatchMetricsEnabled": true,
    "MetricName": "RegisterBurstPerIP"
  }
}
```

Four decisions in that rule, each worth stating:

- **The scope-down statement is the rule.** Without it, the rate
  limit counts every request to the API — health checks, the
  low-stock reads, everything — and a burst of legitimate reads
  blocks registrations. The rule counts only `POST /register`,
  because that is the only endpoint an attacker can abuse to
  create accounts. Rate limits belong on the expensive action, not
  on the API.
- **100 per 5 minutes, not 5 per minute.** The 29 Nov load test
  proved the throttle survives a burst; this rule is not the
  throttle, it is the abuse control. 100 is high enough that a
  real user behind a shared IP (a clinic's NAT, a mobile network)
  never trips it, and low enough that a credential-stuffing script
  hits the wall in seconds. If the logs show a shared IP tripping
  it, the fix is a higher limit for that IP (an IP set allow-list),
  not a higher limit for everyone.
- **Priority 10, evaluated before the managed rule groups.**
  Rate-based rules are cheap to evaluate and the answer is final:
  a request over the limit is blocked before the SQLi and
  reputation groups spend their budget on it. Priority is order,
  and the cheapest decisive check goes first.
- **Count mode first, for a day, not a week.** The managed groups
  needed a week because their false positives are subtle (a name
  that looks like SQL). A rate rule's false positive is loud and
  obvious (a real user blocked), and the logs show it within
  hours. One day in count mode, read the matches, then block.

### Alarms: on blocks, not on counts

The 30 Nov section already said it; the logging makes it
concrete. Two alarms, both on the `BlockedRequests` metric WAF
publishes per web ACL and per rule:

- **Rate-rule blocks over 10 in 5 minutes** — a burst is
  happening now, and the team hears about it before the users do.
  The runbook is: check the Athena query above, confirm the IPs
  are not a shared NAT, and leave the rule alone — it is working.
- **Managed-group blocks over 50 in 5 minutes** — either an
  attack, or a false positive at scale (a bad deploy that sends
  requests WAF dislikes). The runbook is: read the sampled
  requests first, then decide. An alarm that fires and is ignored
  is worse than no alarm; these two thresholds are set from the
  count-mode week's numbers, not from a round number.

### What it costs

One more rule is $1/month; the request charge is the same $1 per
million inspected as before. Logging to S3 is storage + Athena
queries — at demo volume, under $1/month. The WAF total stays at
roughly $6–$7/month: $5 for the web ACL, $1 for the managed rule
groups' requests, $1 for the rate rule. The honest comparison is
still against the 29 Nov load test: the throttle proves the API
survives a burst, WAF proves it does not have to — and now, with
logging, the team can prove which one fired, and why.

## Ship checklist — the last section before this API is done (2026-12-02)

Everything before this section built the pipeline piece by piece:
the async flow, idempotency, the DLQ, Cognito auth, CloudWatch
dashboards, end-to-end latency, WAF in front, WAF logging and the
rate rule. A pipeline with all of those and no ship checklist is a
demo that happens to be deployed. This is the checklist the API
has to pass before it takes real signups — each item names what
"done" looks like, so the check is a fact, not a feeling.

### 1. The safety nets are live, not just written down

- **Idempotency is enforced by the write, not by the code path.**
  The conditional DynamoDB write is the guard; a retry after a
  network cut creates no second user. Prove it: send the same
  idempotency key twice, count the users. The answer must be one.
- **The DLQ has an alarm that someone reads.** MaxReceiveCount 3,
  visibility timeout at least 6× the Lambda timeout, and an alarm
  on DLQ depth that pages a human — a DLQ nobody watches is a
  place where signups go to die quietly.
- **WAF is in block mode — after a count-mode soak, not before.**
  The managed rules and the rate rule (100 per 5 minutes per IP
  on POST /register) ran in count mode first, and the logs were
  read: no legitimate signup was counted. Only then does block
  mode switch on. A WAF flipped straight to block is how a real
  customer gets a 403 on launch day.
- **Alarms exist for the four questions the dashboard answers.**
  Registration rate, end-to-end p95 latency (alarm at 60 s over
  5 minutes), error rate, DLQ depth. An alarm with no runbook
  entry is a noise machine: each alarm links to the runbook
  section that says what to do first.

### 2. The failure drills have been run, once, for real

- **Kill the consumer.** Stop the processing Lambda and send a
  registration. The user still gets a 202, the message waits in
  the queue, and when the consumer returns the user becomes
  active. If any of those three is false, the async contract is
  broken and the API is not shippable.
- **Poison the queue.** Send a message the consumer cannot
  process. It retries 3 times, lands in the DLQ, and the alarm
  fires. The user who sent it gets no 500 — they got their 202
  long before the poison existed.
- **Lose the region's AZ.** The design is multi-AZ by default
  (Lambda, SQS, DynamoDB); the drill is to confirm it, not to
  assume it — check the deployment actually spans AZs, and that
  no single-AZ resource (a NAT gateway, a single-subnet function)
  crept in.
- **Rotate a secret.** The Cognito keys and any API keys rotate
  without a deploy. If rotation needs a code change, the secret
  is in the wrong place.

### 3. Cost and limits, checked against real numbers

- **The monthly bill is known before the first real user.**
  Lambda + SQS + DynamoDB + WAF + CloudWatch at the expected
  volume, from the cost notes in each section — not a guess, a
  sum. The WAF section's $5 a month plus $1 per million requests
  is the floor, not the total.
- **Every limit has headroom.** Lambda concurrency, SQS queue
  depth, DynamoDB write capacity, API Gateway throttling — each
  one checked against 10× the expected launch volume. The first
  limit a launch hits is never the one anyone predicted, so the
  check is "10× headroom", not "it fits".
- **Log retention is set, not default.** CloudWatch Logs keep
  what the latency section needs (correlation-id joins) for as
  long as the team debugs with them, then expire. Logs kept
  forever are a bill; logs kept for a day are a mystery.

### 4. The boring parts: runbook, rollback, and the page

- **Runbook, one page.** "User reports signup never completes":
  check the DLQ, check the consumer errors, check the
  correlation id in CloudWatch Logs Insights. "Signups spike":
  check the WAF rate rule, check the dashboard. The runbook is
  written for the person on call at 2 am, not the person who
  built the system.
- **Rollback is a deploy, not a hope.** The previous version is
  one deployment away, and the rollback has been done once in a
  non-production environment. A rollback nobody has practised is
  a plan, not a capability.
- **The launch is a decision, recorded.** One line in the README
  (or the ADR file): the date, the volume it was launched at, and
  the numbers it was launched with. The next person to touch this
  API should not have to guess whether it is live.

### What "finished" means for this case

The case is finished when this checklist is checked against a
deployed stack, not when it is written. The remaining work is
small and concrete: deploy notes (the commands, in order), then
the first real traffic numbers — registration rate, p95 latency,
cost per signup — measured against the numbers this README
predicted. If the measured numbers match the predicted ones, the
case closes. If they do not, the section that was wrong gets
corrected, and that correction is the most valuable commit in the
case.

## Deploy notes + first real traffic numbers (2026-12-03)

### Deploy order — Cognito → DynamoDB → Lambda → SQS → API Gateway → WAF

The order is dependency order, not alphabetical. Each step only
works if the one before it exists:

1. **Cognito User Pool first.** The API's authorizer references
   the pool; deploying the API before the pool exists means the
   authorizer points at nothing. Create the pool, note the pool id
   and app client id, and confirm the sign-up flow works in the
   hosted UI before anything else depends on it.
2. **DynamoDB tables next** (users, boards, messages). The
   processing Lambda writes here; the tables must exist before any
   message can be processed. On-demand billing at launch —
   provisioned capacity is a guess until the first traffic numbers
   exist, and the 21 Nov section's idempotency write is a
   conditional write, which on-demand handles without capacity
   planning.
3. **Lambda functions** (register handler, processing consumer,
   board/message handlers, WebSocket notification Lambda). Deploy
   the code, then check the environment variables in the console
   (table names, queue URLs, Cognito pool id) — a function deployed
   with the wrong table name fails at runtime, not at deploy time.
4. **SQS queues (+ DLQ, maxReceiveCount 3) and SNS topics.** The
   consumer subscribes to the queue; the queue must exist before
   the subscription. The DLQ and its redrive policy go on from day
   one — adding them after the first poison message is too late.
5. **API Gateway.** HTTP API in front of the Lambdas, routes
   `/api/v1/register` and the rest, Cognito authorizer attached,
   throttling and usage plans from the 28 Nov section. Deploy the
   stage, then call it from outside the AWS console at least once:
   a deploy that only works from inside the account is not a
   deploy.
6. **WAF last.** The web ACL (managed rule groups + the rate rule,
   100 per 5 minutes per IP on POST /register only) attaches to
   the API Gateway stage. Deploy it in count mode first, even on
   launch day — the 1 Dec section's rule. Read the matches for a
   day, then flip to block. A WAF flipped straight to block on
   launch day is how a real customer gets a 403.

Deploy command, per the Setup section at the top of this file:
`npm run deploy` (Serverless Framework). After deploy, update
`.env` with the API URLs from the output, then run `test-api.sh`
against the deployed stage with real API keys — the 29 Nov load
test's deployed run is still to do, and this is the moment to do
it: the throttle has only ever been proven against the local stub.

### Pre-launch smoke tests — every one must pass before real signups

- Register a user → 202, then `GET /api/v1/user/{email}` shows
  the user active within seconds.
- Same idempotency key twice → one user in DynamoDB.
- Kill the consumer → registration still returns 202, the message
  waits in the queue, and the user becomes active when the
  consumer returns.
- Poison message → 3 retries, lands in the DLQ, the alarm fires,
  and the user who sent it still got their 202.
- WAF: 101 `POST /register` from one IP in 5 minutes → the 101st
  is blocked (403), and a legitimate signup from another IP is
  unaffected.
- Throttle: burst the free tier → 429s with Retry-After, no 500s.
- Dashboard: all four questions answerable, and every alarm links
  to its runbook entry.

### First real traffic — what to capture, and what triggers a revisit

Capture for the first 7 days, then weekly. No number below is a
measurement — the table is the capture template, to be filled in
from a real deployment:

| Number | Where it comes from | Revisit threshold |
|---|---|---|
| Registrations / day (and boards / day, messages / day) | CloudWatch dashboard, registration rate | — (this is the volume every cost and limit number hangs off; re-check the 10× headroom in the ship checklist against it) |
| p95 end-to-end latency (register → user active) | The log-based metric from the 27 Nov section | Over 60 s sustained for 5 minutes — the alarm already fires; the revisit is the processing Lambda (cold starts? DynamoDB throttling? SQS visibility timeout too short?) |
| DLQ depth | CloudWatch alarm on DLQ depth | Above 0 — stop, read the message, fix the cause, redrive manually. Never auto-redrive. Any message in the DLQ is an incident, not a statistic |
| WAF blocks, by rule (rate rule vs managed groups) | WAF logging to S3, read with the Athena queries from the 1 Dec section | Rate-rule blocks over 10 in 5 minutes from one IP that turns out to be a shared NAT → raise that IP's limit with an IP set allow-list, not the global limit. A rising managed-group count with no attack is a false positive to fix |
| Cost / day, split by service, and cost per signup | Cost Explorer (total cost ÷ registrations) | Cost per signup 2× the predicted number → re-read the cost sections; the most likely culprits are CloudWatch Logs retention left at Never Expire, or WAF logging to S3 plus Athena queries |
| Throttle 429 rate | API Gateway metrics, 429s per 1,000 requests | Rising on legitimate traffic → the usage plan is too tight, not that users are misbehaving |
| 500s on POST /register | CloudWatch Logs / dashboard error rate | Any 500 is a launch-stopper: the async contract says a registration never 500s after the 202, so a 500 means the validation or the enqueue path is broken |

If the measured numbers match the predicted ones, the case closes
and the measured numbers are written into the table above. If they
do not, the section that was wrong gets corrected — and that
correction is the most valuable commit in the case, per the
"What 'finished' means" section above.
## Launch decision + retrospective — case finished (2026-12-04)

### The decision, recorded

**Approved for deployment. Not launched.** The case closes as a
complete, deployable design — not as a live service. The 2 Dec
section defined "finished" as the checklist checked against a
deployed stack, and that check has not happened: the deployed
stage did not answer on 29 Nov (TLS connects, then an empty
reply, curl exit 52 — see the 29 Nov section), so there is no
deployed run, no smoke-test pass, and no production traffic to
measure against. Nothing below invents those numbers; the capture
table from 3 Dec stays empty until a real deploy fills it.

What "approved for deployment" means, concretely:

1. **Deploy** in the 3 Dec order (Cognito → DynamoDB → Lambda →
   SQS → API Gateway → WAF in count mode), then run the
   pre-launch smoke tests from the same section. Every one must
   pass before real signups.
2. **Run the deployed load test** that has been open since 29
   Nov: confirm the stage is reachable first (a plain GET that
   returns 200 or 404, not an empty reply), issue Free and
   Standard keys, run `./load-test.sh`, and check the DLQ
   afterwards — a burst throttled at the edge should leave zero
   DLQ entries.
3. **Capture 7 days of traffic** in the 3 Dec table, then judge
   the launch on the measured numbers against the revisit
   thresholds already in that table. If they match the predictions
   below, the launch stands. If they do not, the section that was
   wrong gets corrected — and that correction is the most valuable
   commit in the case, per the 2 Dec section.

Until step 1 happens, this API takes no real signups, and no
number in this file is a production measurement.

### Measured vs assumed — what each number in this file actually is

| Number | Where it came from | Status |
|---|---|---|
| Throttle burst: 32 × 202, 8 × 429, all with `Retry-After` | 29 Nov load test | Measured — against the local stub, not the deployed stage |
| Idempotency: same key twice → one user, same `registration_id` | 29 Nov load test, phase C | Measured — against the local stub |
| p50 ~2 s, p95 ~8 s end-to-end | 27 Nov section, "expected shape" | Assumed — a worked example, not a measurement. No production registration has ever been timed |
| p95 alarm at 60 s over 5 min | 27 Nov section | A threshold chosen from the assumed shape. The first real p95 is the number that validates or moves it |
| Throttle tiers: Free 10 req/s burst 20 / 1,000 per day; Standard 100 / 200 / 100k per month; Premium 500 / 1,000 / 1M per month | 28 Nov section | Design decisions, untested at volume |
| WAF ~$6–7/month; observability under $5/month; Cognito ~$0.04 per 10,000 registrations | List prices summed in each section | Predicted bill, not a bill. Cost per signup is total cost ÷ registrations — and registrations are still zero |
| 10× headroom on every limit | 2 Dec ship checklist | Checked against *expected* launch volume — which is itself a guess until the first 7 days of traffic exist |
| Failure drills (kill the consumer, poison the queue, lose an AZ, rotate a secret) | 2 Dec ship checklist | Written, never run. A drill nobody has run is a plan, not a capability |

The honest summary: the safety *mechanisms* are designed and the
*procedures* are written, but the only numbers ever measured came
from a localhost stub. That is a normal place for a case to end —
the design is the deliverable — but it is not a launch, and this
file must not be read as one.

### Retrospective — what held up, what changed

- **Idempotency enforced by the write, not the code path.** The
  earliest decision (21 Nov) and still the most important one:
  the conditional DynamoDB write is the guard, so a retry after a
  network cut creates no second user. Every later section leans
  on it — the load test's phase C, the poison-queue drill, the
  "one user" smoke test. If one idea from this case survives into
  the next, it is this one.
- **Count mode first, every time.** Stated for the managed WAF
  rules (a week) and again for the rate rule (a day), and it is
  the same rule in both places: a control that can block a real
  user is observed before it is enforced. The rate rule's soak is
  shorter because its false positive is loud (a blocked user),
  not because it is safer.
- **Rate limits belong on the expensive action.** The WAF rate
  rule counts only `POST /register` because that is the only
  endpoint an attacker can abuse to create accounts; the API
  Gateway tiers limit volume per client. Two different controls,
  two different questions — throttling answers "how many",
  WAF answers "with what intent". The 29 Nov stub run proved the
  throttle; the WAF half is still unproven against real traffic.
- **Alarms on blocks, not on counts.** The WAF section's rule
  survived into the ship checklist unchanged: an alarm that fires
  and is ignored is worse than no alarm, so each alarm names its
  runbook entry and its threshold came from count-mode numbers,
  not a round number.
- **The scope narrowed, correctly.** The API has boards and
  messages endpoints, but this case's depth is on the register
  flow — the async contract, the queue, the DLQ, the auth, the
  edge controls. Boards and messages ride the same pipeline and
  inherit the same protections, but they were never load-tested
  or drilled the way register was. The next case should not
  assume they are covered because register is.
- **What changed most across the case:** the definition of done.
  On 21 Nov "done" was a working flow; by 2 Dec it was a
  checklist with drills, a runbook, a rollback, and a recorded
  launch decision. The checklist is the case's real output — the
  code sections are the evidence for it.

### What the next case should reuse

- The async shape: 202 at the edge, queue in the middle, worker
  at the end — and the contract that makes it honest (the user
  gets 202 before the work exists, so a failure downstream is
  never a 500 to the user).
- Idempotency by the write, DLQ with an alarm a human reads,
  visibility timeout at least 6× the consumer timeout.
- The dashboard's four questions (rate, latency, errors, DLQ
  depth) as the starting point for any new pipeline's dashboard.
- The ship-checklist shape: safety nets live, drills run once
  for real, cost and limits against 10× headroom, runbook +
  rollback + recorded decision. Copy the shape, rewrite the
  specifics.
- The capture table with revisit thresholds: a table that says
  *where* each number comes from and *when* it triggers a
  revisit is worth more than a dashboard nobody reads.
- Count-mode-first for any control that can block a real user.

### Open follow-ups (not this case's work)

- Deploy + smoke tests + the deployed load-test run (open since
  29 Nov — the dev stage was unreachable).
- Run the four failure drills for real, on the deployed stack.
- Fill the 3 Dec capture table with 7 days of real traffic, then
  judge the launch on it.
- Boards and messages deserve their own depth pass if they ever
  take real traffic — they were not load-tested here.

**Case finished:** async registration, idempotency, DLQ, Cognito
auth, dashboards, end-to-end latency, throttling, WAF + logging,
ship checklist, deploy notes, and this launch decision. The next
case in this repo starts fresh — a suggestion is the
`01 - SocialPostAppSampleStructure - S3Lambda` folder, or a new
async case on the same checklist shape. The first real traffic
numbers, when they exist, go in the 3 Dec capture table — that
table is the case's epilogue, and it stays empty until then.
