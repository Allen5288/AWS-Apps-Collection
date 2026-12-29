# 06 - Certificate Expiry API

**Day 1 of 5 — case in progress, not deployed.**

A small trade firm (electrical, plumbing, building) runs on paper it
rarely looks at: each worker's trade licence, public liability
insurance, vehicle registrations, test-and-tag, first aid and heights
tickets. Every one has an expiry date, and the failure is quiet —
nobody notices until a client, insurer or site inspector asks, by
which time renewing takes weeks the firm does not have.

This case builds the register that stops that: record each certificate
once, then read the list soonest-expiry first with a clear
"action required" flag that starts warning early enough for the type
of paper it is.

## What Day 1 builds

- `POST /certificates` — record a certificate for a business:
  holder (person / vehicle / business / equipment), holder name,
  certificate type, optional number and issuer, optional issued date,
  required expiry date, optional warning window (`leadDays`).
- `GET /certificates?businessId=` — the register, soonest expiry
  first. Optional `bucket`, `actionRequired=true`, `asOf=YYYY-MM-DD`,
  `limit` and `cursor` parameters.
- `GET /certificates/{certificateId}?businessId=` — one record.
  Another business's id answers the same `404` as an unknown id.

Derived on every read, never stored (so it cannot go stale overnight):

- `daysUntilExpiry` — whole days, date-only maths, so daylight saving
  and time of day never shift the answer.
- `bucket` — `expired`, `due-7`, `due-30`, `due-90` or `current`.
- `actionRequired` — true once expiry is inside the warning window.
  Defaults by type: insurance and trade licences warn 60 days out
  (quotes and paperwork take weeks), vehicle rego 14 days (payable
  same day), the rest 30 days. `leadDays` overrides per record.

Rules that keep the register trustworthy:

- The same certificate recorded twice — same business, holder, type
  and expiry date, however the name is capitalised — is a `409`
  naming the existing record. Record and duplicate guard are written
  in one conditional DynamoDB transaction, so the database decides
  which simultaneous recording was first. A renewal has a new expiry
  date and never collides.
- Validation reports every field error at once; unknown fields are
  dropped; dates must be real calendar dates (`2026-02-30` is
  rejected, not rolled into March); issued must not be after expiry;
  expiry more than 10 years out is treated as a typo.
- Shared-secret header auth (`x-certificate-secret`, constant-time
  compare, `NoEcho` parameter — HTTP APIs do not support API keys),
  API throttling, 14-day access logs with no request body, and a
  least-privilege function policy (own table only, no Scan/Delete).

## Layout

| File | Purpose |
|---|---|
| `src/certificates.js` | Pure rules: types, lead-day defaults, date maths, buckets, validation, fingerprint, sort |
| `src/handler.js` | HTTP shape, secret check, DynamoDB store behind a seam (SDK required lazily) |
| `template.yaml` | SAM: HTTP API + Lambda (Node.js 20, arm64) + DynamoDB on-demand |
| `tests/` | `node --test` suites, no dependencies |

## Run the tests

```bash
npm test
```

No dependencies and no AWS account needed: the DynamoDB store is
exercised through an in-memory fake with the same contract.

## Honest limits (Day 1)

- Not deployed. No live endpoint, no real API Gateway/DynamoDB calls,
  no `sam validate` against an account yet; the template has
  text-level checks and a local YAML parse only.
- One shared secret for the whole firm; anyone holding it can read or
  record for any `businessId`. Fine for a single-firm register behind
  office systems, not a public API.
- List sort/filter apply per page after the business query, so a
  filtered page can be short — follow `nextCursor`. Fine at
  one-business scale (dozens of certificates).
- Nothing sends reminders yet. Day 1 is the register; warnings are
  Day 4.

## Five-day plan

- **Day 1 (this commit):** register intake, duplicate guard, derived
  expiry view, read side, SAM template.
- **Day 2:** renewal workflow — recording a renewal supersedes the old
  record in one transaction, plus retire/cancel for a holder who has
  left, with history kept.
- **Day 3:** certificate document upload slots (private S3, presigned
  PUT, landed-file verification) so the paper itself is on file.
- **Day 4:** scheduled daily check (EventBridge) that publishes only
  newly-action-required and expired items to SNS, plus CloudWatch
  alarms — quiet days send nothing.
- **Day 5:** operations runbook, retention, cost model on labelled
  assumptions, guarded cleanup, case close.
