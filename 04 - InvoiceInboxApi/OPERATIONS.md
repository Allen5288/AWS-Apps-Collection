# Invoice Inbox API — operations

Day 5 of 5. The case is **not deployed**: everything below is the
runbook for the first deploy, written before it, and the cost figures
are a model with labelled assumptions — not a bill anyone has seen.

## The morning check

One dashboard (`<stack>-invoice-inbox`): API requests/5xx, extraction
queue + DLQ depth, function errors, function duration. Healthy is
boring: DLQ depth 0, queue depth back to 0 between intakes, no errors.

Six alarms notify one SNS topic. Set the `AlarmEmail` parameter at
deploy time to subscribe an inbox (confirm the subscription email);
without it the alarms still exist and show on the dashboard.

| Alarm | Means | First move |
|---|---|---|
| `extraction-dlq-not-empty` | An extraction job failed 3 times; an invoice is in `processing` with no verdict. | Read the DLQ message (it names firm/invoice), check worker logs for that invoice, fix the cause, then redrive the DLQ to the extraction queue. The worker is idempotent, so redriving is safe. |
| `extraction-queue-age` | Oldest job waited > 15 min. | Worker errors or Textract trouble. Check the worker log group; jobs are not lost while they wait (14-day DLQ retention after redrive). |
| `http-function-errors` | Intake/read/status calls are failing. | HTTP function logs. Callers retrying a slot POST are safe: the duplicate guard answers `409` if the first attempt landed. |
| `processor-errors` | Landed-file verification is failing; uploads sit in `received`. | Processor logs. S3/Lambda retries the event, but not forever — an invoice stuck in `received` > 2 days is flagged by cleanup's attention list. Re-PUTting the same file under the same key re-fires the event. |
| `worker-errors` | Extraction is failing before the DLQ threshold. | Worker logs. Transient Textract/S3 errors self-heal via SQS retry; a steady rate means a bad document shape or a permissions change. |
| `api-5xx` | Callers see server errors. | Correlate with `http-function-errors`; if the function is clean, check API Gateway throttling (10 req/s, burst 20) — a runaway client shows as 429s, not 5xx. |

## Stuck invoices, by status

- `received` for days: the file never landed, or verification never
  ran. Check the processor alarm, then whether the object exists under
  the record's `objectKey`. The presigned PUT died after 15 minutes;
  the supplier must be issued a fresh slot — but the duplicate guard
  will answer `409` naming this record, so first decide: keep waiting,
  or let cleanup remove the abandoned slot after 30 days and resubmit.
- `processing` with `extraction: null`: queued, retrying, or
  dead-lettered. Do not approve on the declaration alone.
- `processing` with `needs-review`: `extraction.problems` lists every
  disagreement. Fix the declaration with the supplier or reject with a
  reason; extraction never moves the status itself.

## Retention and cleanup

Invoices are financial records — in Australia they generally must be
kept for 5 years — so nothing here auto-deletes an approved invoice,
its file, or anything in flight. The S3 lifecycle rule only expires
*noncurrent* versions after 90 days and aborts incomplete multipart
uploads after 7 days; current versions never expire by lifecycle.

`scripts/cleanup.js` handles the two safe shapes, dry-run by default:

- abandoned upload slots (`received`, no file ever landed, 30+ days):
  record + duplicate guard removed, so the invoice can be resubmitted;
- rejected invoices 90+ days past rejection (dispute window): object
  versions, then record + guard, removed.

```bash
INVOICES_TABLE=<stack output> INVOICE_BUCKET=<stack output> \
  node scripts/cleanup.js            # report only
INVOICES_TABLE=... INVOICE_BUCKET=... \
  node scripts/cleanup.js --apply    # delete the reported candidates
```

It runs with the operator's credentials — no Lambda role has Scan or
Delete, on purpose. The record delete is conditional on the status and
`updatedAt` seen during the scan, so an invoice that moved in the
meantime is not deleted. Run the dry-run monthly; read the `ATTENTION`
lines (stuck records) even when there is nothing to delete. The script
has not been run against a real account; its planning and deletion
order are tested with fakes in `tests/operations.test.js`.

## Cost model

`src/operations.js` prices a month from a workload and a table of
**assumed** unit prices (USD, to re-check against the pricing pages
for the deploy region before budgeting). Nothing has been deployed, so
these are planning numbers, not measurements.

Default workload: 500 invoices/month, 1 page each, 0.2 MB average
file, files retained 60 months, 5 HTTP calls and ~11 DynamoDB
operations per invoice.

| Line | USD/month |
|---|---:|
| Extraction (Textract, 500 pages × assumed $0.01) | 5.00 |
| Monitoring (6 alarms + dashboard + log allowance) | 3.65 |
| S3 storage (5.86 GB retained after 5 years) | 0.15 |
| Lambda | 0.01 |
| HTTP API, DynamoDB, S3 requests, SQS | < 0.01 each |
| **Total** | **≈ 8.81** (≈ $0.018 per invoice) |

Same model at other volumes: 50 invoices/month ≈ $4.17 (the dashboard
is most of it — drop `OperationsDashboard` to save ~$3 at low volume);
5,000/month ≈ $55.26, where extraction is ~90% of the bill. The
levers, in order: pages per invoice (multi-page PDFs multiply the
extraction line), whether extraction runs on every invoice or only
above a value threshold, and the dashboard at low volume. Everything
else is rounding. Reserved concurrency (10/5/2) and API throttling
cap how fast a leaked secret or runaway client can spend.

## Deploy notes (first deploy)

1. `INBOX_SECRET=<16+ chars> ./deploy.sh` (ap-southeast-2 default).
   Add `AlarmEmail` via `--parameter-overrides` in `deploy.sh` if an
   inbox should get alarms, and confirm the subscription email.
2. Smoke test in order: create a slot, PUT the file, watch the record
   move `received -> processing`, wait for the extraction verdict,
   approve it. Then send the same invoice again and expect `409`.
3. Send a file whose contents disagree with the declaration and expect
   `needs-review`, still in `processing`.
4. Check the dashboard shows the traffic and all six alarms are `OK`.
5. Rotate the secret by redeploying with a new `INBOX_SECRET`; callers
   update their header. There is no per-caller credential yet — that,
   a download route, supersede-after-rejection and multi-page async
   extraction are the known next steps if this ever goes live.
