'use strict';

const crypto = require('node:crypto');
const {
  TRANSITIONS,
  UPLOAD_TTL_SECONDS,
  ValidationError,
  normaliseGetQuery,
  normaliseListQuery,
  normaliseTransitionRequest,
  normaliseUploadRequest,
  toPublicInvoice,
  toRecord,
} = require('./invoices');

// Routes (API Gateway HTTP API, payload format 2.0):
//   POST /upload-slots                  Day 1 intake door
//   GET  /invoices?firmId=&status=&limit=&cursor=
//   GET  /invoices/{invoiceId}?firmId=
//   POST /invoices/{invoiceId}/status   guarded status move
// Every route needs the shared-secret header; there is no public read.

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function secretMatches(provided, expected) {
  // Fail closed: a missing configured secret must never mean "allow all".
  // Hash first so timingSafeEqual always receives equal-length digests.
  if (!expected || typeof provided !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

// Pull method + path out of the HTTP API event, with the older REST-API
// field names as a fallback so tests and local invocations stay simple.
function routeOf(event) {
  const http = (event.requestContext && event.requestContext.http) || {};
  const method = (http.method || event.httpMethod || '').toUpperCase();
  const path = http.path || event.rawPath || event.path || '';
  return { method, path };
}

function parseJsonBody(event) {
  try {
    return JSON.parse(event.body || '');
  } catch {
    return undefined;
  }
}

/**
 * Dependencies are injected so tests run the real handler against an
 * in-memory store and a fake uploader, with no AWS account involved.
 *   store.createInvoice(record) -> { created: true }
 *                                | { created: false, existingInvoiceId }
 *   store.listInvoices({ firmId, status, limit, after })
 *                                -> { items, nextCursor }
 *   store.getInvoice(firmId, invoiceId) -> record | null
 *   store.transitionInvoice({ firmId, invoiceId, to, at, actor, reason })
 *                                -> { updated: true, record }
 *                                 | { updated: false, reason: 'not_found' }
 *                                 | { updated: false, reason: 'conflict', currentStatus }
 *   uploader.createUpload({ key, contentType, sizeBytes, sha256, expiresInSeconds })
 *                                -> { url, method, headers }
 */
function createHandler({ store, uploader, inboxSecret, now, idGen }) {
  const clock = now || (() => new Date());
  const nextId = idGen || (() => crypto.randomUUID());

  async function createUploadSlot(event) {
    const raw = parseJsonBody(event);
    if (raw === undefined) return jsonResponse(400, { error: 'body must be valid JSON' });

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
        sha256: record.file.sha256,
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
  }

  async function listInvoices(event) {
    let query;
    try {
      query = normaliseListQuery(event.queryStringParameters || {});
    } catch (err) {
      if (err instanceof ValidationError) return jsonResponse(400, { error: err.message });
      throw err;
    }

    let page;
    try {
      page = await store.listInvoices(query);
    } catch {
      return jsonResponse(500, { error: 'could not list invoices; retry with backoff' });
    }

    // A status-filtered page can hold fewer than `limit` invoices while
    // more pages remain (the store evaluates `limit` records, then
    // filters). Callers follow nextCursor until it is null; an empty page
    // with a cursor is not the end.
    return jsonResponse(200, {
      invoices: page.items.map(toPublicInvoice),
      nextCursor: page.nextCursor,
      limit: query.limit,
      status: query.status,
    });
  }

  async function getInvoice(event, invoiceId) {
    let query;
    try {
      query = normaliseGetQuery(invoiceId, event.queryStringParameters || {});
    } catch (err) {
      if (err instanceof ValidationError) return jsonResponse(400, { error: err.message });
      throw err;
    }

    let record;
    try {
      record = await store.getInvoice(query.firmId, query.invoiceId);
    } catch {
      return jsonResponse(500, { error: 'could not read the invoice; retry with backoff' });
    }

    // Unknown id and another firm's id answer the same 404: the read side
    // must not confirm that an invoice exists under a different firm.
    if (!record) return jsonResponse(404, { error: 'invoice not found' });
    return jsonResponse(200, { invoice: toPublicInvoice(record) });
  }

  async function transitionInvoice(event, invoiceId) {
    const raw = parseJsonBody(event);
    if (raw === undefined) return jsonResponse(400, { error: 'body must be valid JSON' });

    let move;
    try {
      // Reuse the get-side validation for the path id, then the body.
      normaliseGetQuery(invoiceId, { firmId: raw && raw.firmId });
      move = normaliseTransitionRequest(raw);
    } catch (err) {
      if (err instanceof ValidationError) return jsonResponse(400, { error: err.message });
      throw err;
    }

    let result;
    try {
      result = await store.transitionInvoice({
        firmId: move.firmId,
        invoiceId,
        to: move.to,
        at: clock().toISOString(),
        actor: move.actor,
        reason: move.reason,
      });
    } catch {
      return jsonResponse(500, { error: 'could not move the invoice; retry with backoff' });
    }

    if (!result.updated && result.reason === 'not_found') {
      return jsonResponse(404, { error: 'invoice not found' });
    }
    if (!result.updated) {
      // The guard lives in the store's conditional write, not in a
      // read-then-write here, so two reviewers racing the same invoice
      // cannot both win. Tell the loser where the invoice actually is and
      // where it may go next.
      return jsonResponse(409, {
        error: `an invoice in status "${result.currentStatus}" cannot move to "${move.to}"`,
        currentStatus: result.currentStatus,
        allowedTransitions: TRANSITIONS[result.currentStatus] || [],
      });
    }
    return jsonResponse(200, { invoice: toPublicInvoice(result.record) });
  }

  return async function handler(event) {
    // HTTP APIs do not support API keys, so callers prove themselves with a
    // shared-secret header, compared in constant time. The secret is a
    // NoEcho parameter at deploy time and is never committed. Auth comes
    // before routing so an unauthenticated caller learns nothing, not
    // even which routes exist.
    if (!secretMatches(headerValue(event.headers, 'x-inbox-secret'), inboxSecret)) {
      return jsonResponse(401, { error: 'missing or incorrect x-inbox-secret header' });
    }

    const { method, path } = routeOf(event);
    const segments = path.split('/').filter(Boolean).map(decodeURIComponent);

    if (segments.length === 1 && segments[0] === 'upload-slots') {
      if (method !== 'POST') return jsonResponse(405, { error: 'method not allowed' });
      return createUploadSlot(event);
    }
    if (segments.length === 1 && segments[0] === 'invoices') {
      if (method !== 'GET') return jsonResponse(405, { error: 'method not allowed' });
      return listInvoices(event);
    }
    if (segments.length === 2 && segments[0] === 'invoices') {
      if (method !== 'GET') return jsonResponse(405, { error: 'method not allowed' });
      const invoiceId =
        (event.pathParameters && event.pathParameters.invoiceId) || segments[1];
      return getInvoice(event, invoiceId);
    }
    if (segments.length === 3 && segments[0] === 'invoices' && segments[2] === 'status') {
      if (method !== 'POST') return jsonResponse(405, { error: 'method not allowed' });
      const invoiceId =
        (event.pathParameters && event.pathParameters.invoiceId) || segments[1];
      return transitionInvoice(event, invoiceId);
    }
    return jsonResponse(404, { error: 'route not found' });
  };
}

module.exports = { createHandler };
