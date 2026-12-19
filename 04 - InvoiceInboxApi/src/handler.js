'use strict';

const crypto = require('node:crypto');
const {
  UPLOAD_TTL_SECONDS,
  ValidationError,
  normaliseUploadRequest,
  toPublicInvoice,
  toRecord,
} = require('./invoices');

// POST /upload-slots — the intake door. The caller describes the invoice,
// the API validates the metadata, records the invoice as `received`, checks
// it is not a duplicate of one already on file, and returns a short-lived
// presigned PUT so the file bytes go straight to S3 instead of through
// Lambda (cheaper, and no request-size ceiling to fight).

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function secretMatches(provided, expected) {
  // Fail closed: a missing configured secret must never mean "allow all".
  if (!expected || typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * Dependencies are injected so tests run the real handler against an
 * in-memory store and a fake uploader, with no AWS account involved.
 *   store.createInvoice(record) -> { created: true }
 *                                | { created: false, existingInvoiceId }
 *   uploader.createUpload({ key, contentType, sizeBytes, expiresInSeconds })
 *                                -> { url, method, headers }
 */
function createHandler({ store, uploader, inboxSecret, now, idGen }) {
  const clock = now || (() => new Date());
  const nextId = idGen || (() => crypto.randomUUID());

  return async function handler(event) {
    // HTTP APIs do not support API keys, so callers prove themselves with a
    // shared-secret header, compared in constant time. The secret is a
    // NoEcho parameter at deploy time and is never committed.
    if (!secretMatches(headerValue(event.headers, 'x-inbox-secret'), inboxSecret)) {
      return jsonResponse(401, { error: 'missing or incorrect x-inbox-secret header' });
    }

    let raw;
    try {
      raw = JSON.parse(event.body || '');
    } catch {
      return jsonResponse(400, { error: 'body must be valid JSON' });
    }

    let invoice;
    try {
      invoice = normaliseUploadRequest(raw);
    } catch (err) {
      if (err instanceof ValidationError) return jsonResponse(400, { error: err.message });
      throw err;
    }

    const receivedAt = clock().toISOString();
    const record = toRecord(invoice, { invoiceId: nextId(), receivedAt });

    let result;
    try {
      result = await store.createInvoice(record);
    } catch {
      // The conditional write makes a retry safe: if the first attempt did
      // land, the retry is recognised as the same invoice, not a second one.
      return jsonResponse(500, { error: 'could not record the invoice; retry with backoff' });
    }

    if (!result.created) {
      // Same supplier + invoice number + amount already on file. This is
      // the double-pay guard, so it is a loud 409 naming the existing
      // record, never a silent second copy.
      return jsonResponse(409, {
        error: 'an invoice from this supplier with this number and amount is already on file',
        existingInvoiceId: result.existingInvoiceId,
      });
    }

    let upload;
    try {
      upload = await uploader.createUpload({
        key: record.objectKey,
        contentType: record.file.contentType,
        sizeBytes: record.file.sizeBytes,
        expiresInSeconds: UPLOAD_TTL_SECONDS,
      });
    } catch {
      // The record exists but the caller has nowhere to put the file.
      // Say so plainly; a later day adds re-issuing a slot for a record
      // whose upload never arrived.
      return jsonResponse(500, {
        error: 'invoice recorded but the upload slot could not be created',
        invoiceId: record.invoiceId,
      });
    }

    return jsonResponse(201, {
      invoice: toPublicInvoice(record),
      upload: {
        url: upload.url,
        method: upload.method,
        headers: upload.headers,
        objectKey: record.objectKey,
        expiresInSeconds: UPLOAD_TTL_SECONDS,
      },
    });
  };
}

module.exports = { createHandler };
