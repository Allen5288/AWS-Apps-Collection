'use strict';

const { parseObjectKey } = require('./landed');
const { normaliseExtracted, reconcile } = require('./extraction');

// Day 4: the extraction worker. It drains the SQS queue the Day 3
// processor feeds after a landed file verifies, reads the invoice fields
// off the file through the extractor seam, reconciles them against the
// declared metadata, and stores the verdict on the record.
//
// The invoice stays in `processing` either way: `matched` means a
// reviewer can approve knowing the file agrees with the declaration,
// `needs-review` lists every disagreement for that reviewer. Extraction
// never approves and never rejects — a misread digit is not grounds for
// either, and approval stays a human decision.
//
// SQS delivery is at-least-once, so duplicates are normal: a job whose
// landed version already has an extraction is acknowledged with no
// second extractor call. Outcomes that can never succeed on retry
// (unknown invoice, unverified file, a human already moved the invoice)
// are acknowledged too — retrying them would only fill the DLQ with
// noise. Only transient failures (extractor/store errors) and malformed
// messages are reported as batch item failures, so SQS retries those
// and eventually dead-letters them with the evidence intact.

function parseJob(body) {
  let job;
  try {
    job = JSON.parse(body);
  } catch {
    return null;
  }
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
  const { firmId, invoiceId, objectKey, landedId } = job;
  if (
    typeof firmId !== 'string' ||
    typeof invoiceId !== 'string' ||
    typeof objectKey !== 'string' ||
    typeof landedId !== 'string'
  ) {
    return null;
  }
  // The key must name the same firm/invoice as the job: a job pointing
  // at another firm's file is malformed, not a job to run.
  const parsed = parseObjectKey(objectKey);
  if (!parsed || parsed.firmId !== firmId || parsed.invoiceId !== invoiceId) return null;
  return { firmId, invoiceId, objectKey, landedId };
}

function createWorker({ store, extractor, bucketName, now }) {
  const clock = now || (() => new Date());

  async function processMessage(message) {
    const job = parseJob(message && message.body);
    if (!job) {
      // Malformed: fail the item so it is retried and finally
      // dead-lettered for inspection instead of silently dropped.
      throw new Error('malformed extraction job message');
    }

    const record = await store.getInvoice(job.firmId, job.invoiceId);
    if (!record) return { outcome: 'ignored', reason: 'unknown-invoice', invoiceId: job.invoiceId };
    if (record.objectKey !== job.objectKey) {
      return { outcome: 'ignored', reason: 'not-the-slot-key', invoiceId: job.invoiceId };
    }
    if (record.extraction) {
      // First extraction wins; re-delivery (or a second job for the same
      // verified version) changes nothing and costs no extractor call.
      return {
        outcome: 'duplicate',
        invoiceId: job.invoiceId,
        status: record.status,
        extractionStatus: record.extraction.status,
      };
    }
    if (
      !record.verification ||
      !record.verification.ok ||
      record.verification.landedId !== job.landedId
    ) {
      // Extraction only ever runs on the exact object version that
      // passed landed-file verification.
      return { outcome: 'ignored', reason: 'not-verified', invoiceId: job.invoiceId };
    }
    if (record.status !== 'processing') {
      // A reviewer already approved/rejected it; their decision stands
      // and there is nothing left to reconcile for.
      return { outcome: 'already-moved', invoiceId: job.invoiceId, status: record.status };
    }

    const { provider, fields } = await extractor.extract({
      bucket: bucketName,
      key: job.objectKey,
    });
    const extracted = normaliseExtracted(fields);
    const { status, checks, problems } = reconcile(record, extracted);
    const extraction = {
      status,
      provider: provider || null,
      landedId: job.landedId,
      extractedAt: clock().toISOString(),
      fields: extracted,
      checks,
      problems,
    };

    const result = await store.applyExtraction({
      firmId: job.firmId,
      invoiceId: job.invoiceId,
      at: extraction.extractedAt,
      extraction,
    });
    if (result.updated) {
      return { outcome: status, invoiceId: job.invoiceId, problems };
    }
    if (result.reason === 'duplicate') {
      return { outcome: 'duplicate', invoiceId: job.invoiceId, status: result.currentStatus };
    }
    if (result.reason === 'not_found') {
      return { outcome: 'ignored', reason: 'unknown-invoice', invoiceId: job.invoiceId };
    }
    // Moved out of `processing` while extraction ran: the human
    // decision wins and this verdict is discarded.
    return { outcome: 'already-moved', invoiceId: job.invoiceId, status: result.currentStatus };
  }

  return async function worker(event) {
    const records = (event && event.Records) || [];
    const results = [];
    const batchItemFailures = [];
    for (const message of records) {
      try {
        results.push(await processMessage(message));
      } catch (err) {
        // Partial batch failure: only this message is retried (and
        // eventually dead-lettered); the rest of the batch is done.
        batchItemFailures.push({ itemIdentifier: message.messageId });
        results.push({
          outcome: 'failed',
          messageId: message.messageId || null,
          error: err && err.message ? err.message : 'unknown error',
        });
      }
    }
    return { batchItemFailures, results };
  };
}

module.exports = { createWorker, parseJob };
