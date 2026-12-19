# Invoice Inbox API

A small bookkeeping firm receives supplier invoices for its clients — by
email, through a portal, sometimes both for the same invoice. Paying one
twice is the expensive mistake, and chasing a mistyped ABN at BAS time is
the annoying one. This case builds the receiving end properly: an API that
validates the invoice metadata up front, records the invoice exactly once,
and hands back a short-lived upload slot so the file itself goes straight
to a private S3 bucket. **Day 1 of 5 — intake. Not deployed.**

## What this is for

A bookkeeping firm (the demo firm is fictional: Harbour Books) that wants
one trustworthy inbox for supplier invoices without running a server, and
without invoice files ever sitting in a public bucket or an email thread.

- **Day 1 (this commit):** upload slots + metadata validation + duplicate
  detection + the status model.
- **Planned:** Day 2 read side and status moves; Day 3 landed-file
  verification (size/type/checksum) and processing; Day 4 operations
  (alarms, dashboard, runbook); Day 5 cost, retention and cleanup.

## Architecture

```
Portal / email intake worker
      |  POST /upload-slots   (x-inbox-secret header)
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
      |
      |  caller PUTs the file bytes directly to S3 with the presigned URL
      v
  invoice status: received -> processing -> approved / rejected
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
  landed object before anything is processed.
- **Status only moves forward:** `received -> processing -> approved /
  rejected`, with `approved` and `rejected` terminal. A rejected invoice
  needs a corrected re-issue from the supplier, not a quiet flip back.
  Known Day 1 limit: the duplicate guard also blocks re-uploading the same
  supplier/number/amount after a rejection; the review flow (Day 2–3) is
  where a supersede path belongs.
- **HTTP APIs do not support API keys**, so callers use a shared-secret
  header (`x-inbox-secret`), compared in constant time, passed as a
  `NoEcho` parameter at deploy time and never committed. A missing
  configured secret fails closed.
- **Least privilege, written out.** The function may transact-write and
  read back its own table, and presign PUTs under `firms/*` in its own
  bucket. No Scan, no Delete, no `GetObject` yet. The bucket blocks all
  public access, is encrypted and versioned; access logs carry no request
  body.
- **No dependencies.** The AWS SDK v3 bundled with the `nodejs20.x` Lambda
  runtime is required lazily in `src/store.js` / `src/uploader.js`, so
  tests run the real handler logic against an in-memory store and a fake
  uploader with no `npm install`.

## API contract (Day 1)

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
