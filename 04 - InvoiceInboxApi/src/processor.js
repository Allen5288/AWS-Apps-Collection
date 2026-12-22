'use strict';

const { decodeEventKey, parseObjectKey, verifyLandedFile } = require('./landed');

// Day 3: the landed-file processor. S3 notifies this function when an
// object is created under firms/; for each record it finds the invoice
// the key belongs to, heads the object, and verifies it against the
// upload slot (src/landed.js). A match moves the invoice
// received -> processing; a mismatch moves it received -> rejected with
// every mismatch as the reason, so a wrong file is quarantined by
// status — it stays in the private bucket for inspection but can never
// be approved or paid from. The move itself is the store's conditional
// write (only from `received`), so a human reviewer and this processor
// racing the same invoice cannot both win.
//
// S3 notifications are at-least-once and unordered, so re-delivery is a
// normal case, not an error: the same object version arriving again is
// recognised by its landedId and reported as a duplicate with no second
// history entry. A *different* version landing after the invoice has
// left `received` changes nothing either — the first verified (or
// rejected) version is the one on record, and the result says so.
//
// Day 4: a verified invoice is handed to the extraction queue (SQS) so
// the worker can read the fields off the file and reconcile them with
// the declared metadata. Enqueueing is part of this step's success: if
// it fails, the record throws and Lambda retries the S3 event, and the
// retry lands on the duplicate path below, which enqueues again — so a
// verified invoice cannot be stranded in `processing` with no job, and
// the worker's own idempotency absorbs a double enqueue.
//
// Per-record outcomes are returned, not thrown, for anything final
// (ignored key, unknown invoice, mismatch, duplicate). Only transient
// failures throw — after the rest of the batch has been processed — so
// Lambda retries the event and the idempotent outcomes above make that
// retry safe. A poison record must not block the batch forever, and a
// transient store failure must not silently drop a verification.

const ACTOR = 'landed-file-check';

function createProcessor({ store, inspector, bucketName, queue, now }) {
  const clock = now || (() => new Date());

  async function processRecord(s3Record) {
    const s3 = (s3Record && s3Record.s3) || {};
    const bucket = s3.bucket && s3.bucket.name;
    const rawKey = s3.object && s3.object.key;

    // The notification is scoped to this bucket and the firms/ prefix in
    // the template; anything else reaching here is not ours to act on.
    if (bucketName && bucket && bucket !== bucketName) {
      return { outcome: 'ignored', reason: 'other-bucket', key: rawKey || null };
    }
    const key = decodeEventKey(rawKey);
    const parsed = key && parseObjectKey(key);
    if (!parsed) {
      return { outcome: 'ignored', reason: 'not-an-invoice-key', key: key || rawKey || null };
    }

    const record = await store.getInvoice(parsed.firmId, parsed.invoiceId);
    if (!record) {
      // A file with no invoice record: nothing to verify against and
      // nothing to move. Final, not retryable — the record is created
      // before the upload slot is handed out, so it cannot be late.
      return { outcome: 'ignored', reason: 'unknown-invoice', key, invoiceId: parsed.invoiceId };
    }
    if (record.objectKey !== key) {
      // Under this invoice's prefix but not the exact slot key (a stray
      // second file). Rejecting the invoice over a file it never asked
      // for would be wrong; the slot file is still the one that counts.
      return { outcome: 'ignored', reason: 'not-the-slot-key', key, invoiceId: parsed.invoiceId };
    }

    const head = await inspector.headObject(key);
    const { ok, mismatches, verification } = verifyLandedFile(record, head);
    const at = clock().toISOString();
    const to = ok ? 'processing' : 'rejected';
    const reason = ok
      ? 'landed file verified against the upload slot (size, content type' +
        (verification.checksumChecked ? ', SHA-256' : '') +
        ')'
      : `landed file failed verification: ${mismatches.join('; ')}`;

    const result = await store.applyVerification({
      firmId: parsed.firmId,
      invoiceId: parsed.invoiceId,
      to,
      at,
      actor: ACTOR,
      reason,
      verification: { ...verification, ok, mismatches, checkedAt: at },
    });

    if (result.updated) {
      let extractionQueued = false;
      if (ok && queue) {
        await queue.enqueue({
          firmId: parsed.firmId,
          invoiceId: parsed.invoiceId,
          objectKey: key,
          landedId: verification.landedId,
        });
        extractionQueued = true;
      }
      return {
        outcome: ok ? 'verified' : 'rejected',
        key,
        invoiceId: parsed.invoiceId,
        status: to,
        mismatches,
        extractionQueued,
      };
    }
    if (result.reason === 'duplicate') {
      // Same version re-delivered. If it verified and is still waiting
      // in `processing`, enqueue again: the first enqueue may be the
      // thing that failed and caused this retry. The worker treats a
      // second job for an already-extracted version as a duplicate.
      let extractionQueued = false;
      if (ok && queue && result.currentStatus === 'processing') {
        await queue.enqueue({
          firmId: parsed.firmId,
          invoiceId: parsed.invoiceId,
          objectKey: key,
          landedId: verification.landedId,
        });
        extractionQueued = true;
      }
      return {
        outcome: 'duplicate',
        key,
        invoiceId: parsed.invoiceId,
        status: result.currentStatus,
        extractionQueued,
      };
    }
    if (result.reason === 'not_found') {
      return { outcome: 'ignored', reason: 'unknown-invoice', key, invoiceId: parsed.invoiceId };
    }
    // Already moved (by a reviewer, or by an earlier version of the
    // file): the conditional write refused, nothing changed.
    return {
      outcome: 'already-moved',
      key,
      invoiceId: parsed.invoiceId,
      status: result.currentStatus,
    };
  }

  return async function processor(event) {
    const records = (event && event.Records) || [];
    const results = [];
    const failures = [];
    for (const s3Record of records) {
      try {
        results.push(await processRecord(s3Record));
      } catch (err) {
        // Transient (store/inspector) failure: keep going so one bad
        // record does not starve the batch, then throw so Lambda
        // retries the whole event. Records that already landed report
        // as duplicates on the retry instead of moving twice.
        failures.push(err);
        results.push({
          outcome: 'failed',
          key: (s3Record && s3Record.s3 && s3Record.s3.object && s3Record.s3.object.key) || null,
          error: err && err.message ? err.message : 'unknown error',
        });
      }
    }
    if (failures.length > 0) {
      const err = new Error(
        `landed-file verification failed for ${failures.length} of ${records.length} record(s); ` +
          'retrying the event is safe (re-delivery is idempotent)'
      );
      err.results = results;
      throw err;
    }
    return { results };
  };
}

module.exports = { createProcessor };
