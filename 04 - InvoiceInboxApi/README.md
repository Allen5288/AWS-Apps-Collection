# Invoice Inbox API

A small bookkeeping firm receives supplier invoices for its clients — by
email, through a portal, sometimes both for the same invoice. Paying one
twice is the expensive mistake, and chasing a mistyped ABN at BAS time is
the annoying one. This case builds the receiving end properly: an API that
validates the invoice metadata up front, records the invoice exactly once,
and hands back a short-lived upload slot so the file itself goes straight
to a private S3 bucket. **Day 3 of 5 — intake, read side, status moves and landed-file
verification. Not deployed.**

## What this is for

A bookkeeping firm (the demo firm is fictional: Harbour Books) that wants
one trustworthy inbox for supplier invoices without running a server, and
without invoice files ever sitting in a public bucket or an email thread.

- **Day 1:** upload slots + metadata validation + duplicate detection +
  the status model.
- **Day 2:** read side (list/get with status filter and cursor
  pagination) and guarded status moves with append-only history.
- **Day 3 (this commit):** landed-file verification — an S3
  `ObjectCreated` notification invokes a processor Lambda that checks
  the file that actually landed (size, content type, SHA-256 when
  declared) against the upload slot before the invoice may move to
  `processing`.
- **Planned:** Day 4 operations (alarms, dashboard, runbook); Day 5
  cost, retention and cleanup.

## Architecture

```
Portal / email intake worker          Bookkeeper review UI
      |  POST /upload-slots                 |  GET  /invoices?firmId=&status=
      |  (x-inbox-secret header)            |  GET  /invoices/{id}?firmId=
      |                                     |  POST /invoices/{id}/status
      v
API Gateway HTTP API  (throttled: 10 req/s, burst 20; access logs, 14 days)
      |
      v
Lambda (nodejs20.x, arm64, reserved concurrency 10)
      |  validate metadata -> transact-write record + duplicate guard
      |  -> presign one PUT for one exact key (15 minutes)
      v                                   |
DynamoDB (on-demand, PITR, encrypted)     v
  pk = FIRM#<firmId>                      S3 (private, versioned, encrypted)
  sk = INVOICE#<invoiceId>                  firms/<firmId>/invoices/<yyyy>/<mm>/
  sk = DUP#<fingerprint>                      <invoiceId>/<file name>
      ^                                     |
      |  caller PUTs the file bytes         |  ObjectCreated under firms/
      |  directly to S3 (presigned URL)     v
      |                               Processor Lambda (Day 3)
      +---- conditional update: HeadObject, verify size/type/SHA-256
            received -> processing (match) or -> rejected (mismatch)
```

- **Duplicate detection is the core design point.** The fingerprint is
  supplier + invoice number + amount + currency, normalised so formatting
  differences ("Acme Pty. Ltd." / `INV-001` vs "acme pty ltd" / `inv 001`)
  still match, while a different amount is a different invoice. The record
  and its duplicate guard item are written in one DynamoDB transaction with
  `attribute_not_exists` conditions, so the database — not application
  timing — decides which of two simultaneous uploads was first. A duplicate
  is a loud `409` naming the existing invoice, never a silent second copy.
- **Money is integer cents everywhere**, GST-inclusive total, and
  `gstCents` may not exceed it. Floats never touch an amount.
- **Metadata is validated before anything is stored:** ABN checksum (when
  supplied), real calendar dates, due date not before issue date, file
  extension matching its content type (PDF/PNG/JPEG only), 10 MB size cap,
  plain file names only (no paths), optional SHA-256 of the file. Unknown
  fields are dropped rather than stored.
- **The file never passes through Lambda.** The API returns a presigned
  PUT for one exact, firm-scoped key, valid 15 minutes. Honest limit: a
  presigned PUT does not enforce the declared size or content type — S3
  checks the signature, not the caller's honesty — so Day 3 verifies the
  landed object before anything is processed (below). When the slot
  declared a SHA-256, the presigned PUT now carries it as the S3
  checksum, so S3 itself rejects bytes that do not hash to it and
  stores the checksum for the processor to read back.
- **Status only moves forward:** `received -> processing -> approved /
  rejected`, with `approved` and `rejected` terminal. A rejected invoice
  needs a corrected re-issue from the supplier, not a quiet flip back.
  Day 2 enforces this in the store, not just the handler: the DynamoDB
  update is conditional on the current status being one that may move to
  the target, so two reviewers racing the same invoice cannot both win —
  the loser gets a `409` naming the current status and the moves still
  allowed. Rejecting requires a `reason`; every move appends to an
  append-only `statusHistory` (destination, time, actor, reason). Known
  limit carried from Day 1: the duplicate guard also blocks re-uploading
  the same supplier/number/amount after a rejection — including a
  Day 3 verification rejection. A supersede path is still owed; it
  needs its own design (who may supersede, what happens to the old
  file) rather than a quiet guard bypass, so it is not faked here.
- **The read side is firm-scoped and cursor-paginated.** `firmId` is
  required on every read, and another firm's invoice id answers the same
  `404` as an unknown id, so reads never confirm an invoice exists under
  a different firm. Pages follow an opaque `nextCursor` (never offsets,
  which skip/repeat rows as new invoices land). Honest DynamoDB semantics:
  `limit` caps records *evaluated* before the status filter applies, so a
  status-filtered page can be short — or empty — while `nextCursor` says
  more remain; clients loop until it is `null`. List order is storage-key
  order (stable, not chronological); a received-at index is a deliberate
  later decision, not something faked in the handler.
- **HTTP APIs do not support API keys**, so callers use a shared-secret
  header (`x-inbox-secret`), compared in constant time, passed as a
  `NoEcho` parameter at deploy time and never committed. A missing
  configured secret fails closed.
- **Landed-file verification gates processing (Day 3).** S3 notifies a
  separate processor Lambda for every object created under `firms/`. It
  parses the key back to firm + invoice, heads the object (metadata
  only — invoice bytes never enter Lambda), and compares size, content
  type and, when declared, SHA-256 with the upload slot. A match moves
  `received -> processing`; any mismatch moves `received -> rejected`
  with every mismatch as the reason, so a wrong file is quarantined by
  status: it stays in the private bucket for inspection but can never
  be approved or paid from. The verdict is stored on the record
  (`verification`: landed size/type/etag/version, checksum checked or
  not, mismatches, time) and returned by the read side. Details that
  matter: the etag is an object-version identity for idempotency,
  never treated as a content checksum; a declared SHA-256 that S3
  cannot report back is a mismatch, not a pass; stray files under an
  invoice prefix that are not the exact slot key are ignored rather
  than rejecting the invoice; S3 notifications are at-least-once, so
  re-delivery of the same object version is a recognised duplicate
  with no second history entry, and a different version landing after
  the decision changes nothing. The status move is the same conditional
  DynamoDB write as Day 2 (only from `received`), so the processor and
  a human reviewer racing cannot both win. Transient failures throw
  after the rest of the batch, so Lambda retries the event and the
  idempotent outcomes make that retry safe.
- **Least privilege, written out.** The HTTP function may transact-write
  its own table, read inside a firm's partition (`GetItem`/`Query`),
  conditionally update status, and presign PUTs under `firms/*` in its
  own bucket. Still no Scan, no Delete, and no `GetObject` on that
  function. The Day 3 processor is a separate function with its own
  policy: `GetItem`/`UpdateItem` on the table and `s3:GetObject` under
  `firms/*` only (HeadObject needs it), no secret, no presigning, no
  list/delete. Downloading invoice files to a person still gets its
  own review on a later day. The bucket blocks all public access, is
  encrypted and versioned; access logs carry no request body.
- **No dependencies.** The AWS SDK v3 bundled with the `nodejs20.x` Lambda
  runtime is required lazily in `src/store.js` / `src/uploader.js`, so
  tests run the real handler logic against an in-memory store and a fake
  uploader with no `npm install`.

## API contract (Days 1–3)

`POST /upload-slots` with header `x-inbox-secret: <secret>`

```json
{
  "firmId": "harbour-books",
  "supplierName": "Acme Office Supplies Pty Ltd",
  "supplierAbn": "51 824 753 556",
  "invoiceNumber": "INV-1042",
  "issueDate": "2026-12-15",
  "dueDate": "2027-01-14",
  "amountCents": 121000,
  "gstCents": 11000,
  "currency": "AUD",
  "file": {
    "fileName": "invoice-1042.pdf",
    "contentType": "application/pdf",
    "sizeBytes": 204800
  }
}
```

| Response | Meaning |
|---|---|
| `201 { invoice, upload }` | Recorded as `received`; `upload` holds the presigned PUT URL, method, headers, object key and 900-second expiry. PUT the file bytes there next. |
| `409 { error, existingInvoiceId }` | Same supplier + invoice number + amount already on file. Do not upload again; work from the existing record. |
| `400 { error }` | Invalid JSON or validation failure (message says which field). Do not retry unchanged. |
| `401 { error }` | Missing/wrong secret. |
| `500 { error }` | Store failure — retry with backoff; the conditional write makes retrying safe. Also returned (with `invoiceId`) if the record landed but the upload slot could not be created. |

Responses never include storage internals (the duplicate fingerprint stays
server-side).

### Read side and status moves (Day 2)

All three routes need the same `x-inbox-secret` header; there is no public
read.

`GET /invoices?firmId=harbour-books&status=received&limit=25&cursor=<opaque>`

| Response | Meaning |
|---|---|
| `200 { invoices, nextCursor, limit, status }` | One page in storage-key order. `status` echoes the filter (`null` when unfiltered). Follow `nextCursor` until it is `null`; a short or empty filtered page with a cursor is not the end. |
| `400 { error }` | Missing `firmId`, unknown `status`, `limit` outside 1–100, or a malformed `cursor`. |

`GET /invoices/{invoiceId}?firmId=harbour-books`

| Response | Meaning |
|---|---|
| `200 { invoice }` | The invoice, including `updatedAt` and `statusHistory`. |
| `404 { error }` | Unknown id — or an id belonging to another firm; the two are indistinguishable on purpose. |
| `400 { error }` | Missing/invalid `firmId` or invoice id. |

`POST /invoices/{invoiceId}/status`

```json
{ "firmId": "harbour-books", "to": "processing", "actor": "sam" }
```

`to` is the target status; `actor` is optional, `reason` is required when
`to` is `rejected` and optional otherwise.

| Response | Meaning |
|---|---|
| `200 { invoice }` | Moved; `statusHistory` has the new entry and `updatedAt` is bumped. |
| `409 { error, currentStatus, allowedTransitions }` | Known status, unreachable from where the invoice is (skip a stage, go backwards, leave `approved`/`rejected`, or stay put). Nothing changed. |
| `400 { error }` | Unknown `to` status, rejection without a `reason`, or invalid body/`firmId`. |
| `404 { error }` | Unknown id, or another firm's id. |
| `401 { error }` | Missing/wrong secret (checked before routing on every route). |
| `500 { error }` | Store failure — retry with backoff. The conditional update makes a retry safe to reason about: if the first attempt landed, the retry answers `409` with the new current status instead of moving twice. |

Day 1 records predate `statusHistory`; they report an empty history until
their first status move rather than a fabricated one.

### Landed-file verification (Day 3)

No new HTTP route: verification is driven by the S3 `ObjectCreated`
notification under `firms/`. After the caller PUTs the file to the
presigned URL, the processor heads the object and compares it with the
slot declared in `POST /upload-slots`:

| Landed file | Result |
|---|---|
| Size, content type and declared SHA-256 (if any) all match | `received -> processing`, actor `landed-file-check`, `verification.ok: true` on the record. |
| Any mismatch (including a declared SHA-256 S3 cannot report) | `received -> rejected`, reason lists every mismatch, `verification.ok: false`. The file stays in the bucket; the invoice cannot be approved from it. |
| Same object version notified again | No change, no second history entry (at-least-once delivery is normal). |
| New version PUT after the decision, stray non-slot key, unknown invoice | No change to the invoice; the first decided version stays on record. |

`GET /invoices/{invoiceId}` now also returns the declared `file` and the
`verification` object (`null` until the processor has checked the landed
file). There is still no download route.

## Run the tests

```bash
cd "04 - InvoiceInboxApi"
npm test   # node --test, no dependencies to install
```

## Deploy (not done yet)

`deploy.sh` wraps `sam validate`, `sam build` and `sam deploy`
(ap-southeast-2 by default, secret from the `INBOX_SECRET` environment
variable). **The stack has not been deployed** — there is no live
endpoint, and the template has only had text-level checks in
`tests/template.test.js`, not a real `sam validate` / deploy against an
AWS account. Cost notes come on Day 5; no numbers are claimed before then.
