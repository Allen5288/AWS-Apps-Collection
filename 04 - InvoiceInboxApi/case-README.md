# Invoice Inbox API

A small bookkeeping firm receives supplier invoices for its clients — by
email, through a portal, sometimes both for the same invoice. Paying one
twice is the expensive mistake, and chasing a mistyped ABN at BAS time is
the annoying one. This case builds the receiving end properly: an API that
validates the invoice metadata up front, records the invoice exactly once,
and hands back a short-lived upload slot so the file itself goes straight
to a private S3 bucket. **Day 5 of 5 — case complete: intake, read side, status moves,
landed-file verification, extraction/reconciliation, and operations
(alarms, dashboard, retention, cleanup, cost model). Not deployed.**

## What this is for

A bookkeeping firm (the demo firm is fictional: Harbour Books) that wants
one trustworthy inbox for supplier invoices without running a server, and
without invoice files ever sitting in a public bucket or an email thread.

- **Day 1:** upload slots + metadata validation + duplicate detection +
  the status model.
- **Day 2:** read side (list/get with status filter and cursor
  pagination) and guarded status moves with append-only history.
- **Day 3:** landed-file verification — an S3 `ObjectCreated`
  notification invokes a processor Lambda that checks the file that
  actually landed (size, content type, SHA-256 when declared) against
  the upload slot before the invoice may move to `processing`.
- **Day 4:** processing seam — a verified invoice is
  queued (SQS + dead-letter queue) for an extraction worker that reads
  the fields off the file (Textract `AnalyzeExpense` behind a seam) and
  reconciles them against the declared metadata: `matched` or
  `needs-review` with every disagreement listed, still in `processing`
  for a human to approve.
- **Day 5 (this commit):** operations — six CloudWatch alarms and a
  dashboard, an S3 lifecycle rule that never expires current invoice
  files, a retention policy with a dry-run-first cleanup script, a
  cost model with labelled assumptions, and the runbook
  (`OPERATIONS.md`). Case complete.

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
      |     received -> processing (match) or -> rejected (mismatch)
      |                                   | verified: enqueue job
      |                                   v
      |                             SQS queue -> DLQ after 3 receives
      |                                   |
      |                                   v
      +---- conditional update    Extraction worker (Day 4)
            extraction verdict    Textract AnalyzeExpense on the
            (still processing)    verified object; reconcile fields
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
- **Extraction is a second pair of eyes, not an approver (Day 4).**
  Verification proved the landed file is the file that was declared;
  it says nothing about whether the file's *contents* agree with the
  declaration — a caller can declare $1,210 and upload an invoice for
  $2,420 with a perfectly matching size and checksum. So a verified
  invoice is queued for a worker that reads supplier, invoice number,
  dates, total and GST off the file and reconciles each against the
  declared record. Required fields (supplier, number, issue date,
  total) must be found, read at confidence ≥ 0.80 and agree exactly —
  money to the cent, no tolerance, because the declared total is what
  would be paid. Optional declared fields (ABN, due date, GST,
  currency) must agree when read; not being printed on the file is
  noted, not blocking. The verdict (`extraction`: `matched` /
  `needs-review`, per-field checks, problems, provider, time) is
  stored on the record and returned by the read side; the invoice
  stays in `processing` either way, because approval is a human
  decision and a misread digit is not grounds to reject a supplier
  invoice either. The queue is the seam: verification and extraction
  fail differently (extraction is slower and depends on a document
  service), so the processor enqueues and moves on, the worker reports
  partial-batch failures, and a job that keeps failing dead-letters
  with its message intact after 3 receives. SQS is at-least-once, so
  the worker is idempotent: an already-extracted invoice is
  acknowledged with no second extraction call, the first verdict wins
  (conditional update, only from `processing`), and a reviewer who
  moves the invoice mid-extraction wins over the verdict. A job naming
  an unverified object version, an unknown invoice or another firm's
  key is acknowledged, never run. Honest limits: the synchronous
  `AnalyzeExpense` call reads one document — multi-page PDFs need the
  asynchronous flow, a later design; the adapter maps the summary
  fields this case reconciles and does not claim an ABN reading (the
  reconciliation checks one when a provider returns it); printed dates
  are read day-first, as Australian invoices print them.
- **Least privilege, written out.** The HTTP function may transact-write
  its own table, read inside a firm's partition (`GetItem`/`Query`),
  conditionally update status, and presign PUTs under `firms/*` in its
  own bucket. Still no Scan, no Delete, and no `GetObject` on that
  function. The Day 3 processor is a separate function with its own
  policy: `GetItem`/`UpdateItem` on the table and `s3:GetObject` under
  `firms/*` only (HeadObject needs it), no secret, no presigning, no
  list/delete, plus `sqs:SendMessage` on the extraction queue only.
  The Day 4 worker is a third function: table `GetItem`/`UpdateItem`,
  `s3:GetObject` under `firms/*` (Textract reads the object under its
  role) and `textract:AnalyzeExpense` — the one necessarily unscoped
  action, since Textract does not support resource-level permissions;
  it can only read a document the caller names, and the worker only
  ever names the verified slot key. Reserved concurrency 2 caps how
  fast extraction can spend. Downloading invoice files to a person
  still gets its
  own review on a later day. The bucket blocks all public access, is
  encrypted and versioned; access logs carry no request body.
- **No dependencies.** The AWS SDK v3 bundled with the `nodejs20.x` Lambda
  runtime is required lazily in the store/uploader/inspector/queue/
  extractor seams, so tests run the real logic against an in-memory
  store and fakes with no `npm install`.

## API contract (Days 1–4)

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

### Extraction and reconciliation (Day 4)

No new HTTP route: a verified invoice is queued automatically. The
worker reads the fields off the verified file and stores an
`extraction` object on the record, returned by the read side (`null`
until the worker has run):

| Extraction result | Meaning |
|---|---|
| `extraction.status: "matched"` | Every required field was found on the file, read confidently and agrees with the declaration. Ready for a reviewer to approve. |
| `extraction.status: "needs-review"` | `extraction.problems` lists each disagreement, missing required field or low-confidence read; `extraction.checks` shows every field's outcome. The invoice stays in `processing` — fix the declaration or query the supplier, then approve/reject as usual. |
| `extraction: null` while `processing` | Not extracted yet (queued, retrying, or dead-lettered — the DLQ alarm fires on the last). Do not approve on the declaration alone. |

Extraction never moves the status: `processing -> approved / rejected`
remains a human move through `POST /invoices/{invoiceId}/status`.

### Operations, retention and cost (Day 5)

No new HTTP route. Six CloudWatch alarms (DLQ not empty, extraction
queue age, errors on each of the three functions, API 5xx) notify one
SNS topic — set the `AlarmEmail` parameter at deploy time to subscribe
an inbox — and one dashboard covers API traffic, queue depth, errors
and duration. `OPERATIONS.md` is the runbook: what each alarm means,
the first move, and how stuck invoices present by status.

Retention follows the record, not the bucket: approved invoices are
financial records and are never auto-deleted, and the S3 lifecycle
rule only expires *noncurrent* versions (90 days) and aborts
incomplete multipart uploads (7 days). `scripts/cleanup.js` reports —
and only with `--apply`, removes — the two safe shapes: abandoned
upload slots (`received` 30+ days, no file ever landed; the duplicate
guard goes too, so the invoice can be resubmitted) and rejected
invoices past a 90-day dispute window. It is dry-run by default, runs
on operator credentials (no Lambda role has Scan or Delete), and its
record delete is conditional on the status/`updatedAt` it scanned.

The cost model (`src/operations.js`) prices a month from a workload
and **assumed** unit prices, to re-check before budgeting — nothing
has been deployed, so there are no measured numbers. At the default
workload (500 invoices/month, 1 page, 0.2 MB, retained 60 months) it
estimates ≈ USD 8.81/month: extraction ≈ 5.00, monitoring ≈ 3.65,
retained storage ≈ 0.15, everything else rounding. At 50/month the
dashboard dominates (≈ 4.17 total); at 5,000/month extraction is ~90%
of ≈ 55.26. Pages per invoice is the lever that matters.

## Run the tests

```bash
cd "04 - InvoiceInboxApi"
npm test   # node --test, no dependencies to install
```

## Deploy (not done yet)

`deploy.sh` wraps `sam validate`, `sam build` and `sam deploy`
(ap-southeast-2 by default, secret from the `INBOX_SECRET` environment
variable). **The stack has not been deployed** — there is no live
endpoint, no real Textract/SQS/S3/DynamoDB call has been made, and the
template has only had text-level checks in `tests/template.test.js`,
not a real `sam validate` / deploy against an AWS account. The
extraction worker is exercised against a fake extractor implementing
the same seam as the Textract adapter, and the cleanup script against
fake seams. The cost figures above are a model with assumed prices,
not a measured bill. Known next steps if this ever goes live:
per-caller credentials instead of one shared secret, a download route
with its own review, supersede-after-rejection, and async extraction
for multi-page PDFs.
