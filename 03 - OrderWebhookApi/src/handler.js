'use strict';

const crypto = require('node:crypto');
const { ValidationError, normaliseOrder, toItem } = require('./orders');

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** Constant-time compare so the secret cannot be probed byte by byte. */
function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected === '') {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on different lengths; hash first so any length is
  // safe and the compare itself stays constant-time.
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(a).digest(),
    crypto.createHash('sha256').update(b).digest()
  );
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * Build the POST /orders handler with its dependencies injected, so tests run
 * the real logic against an in-memory store with no AWS SDK installed.
 *
 * store.putIfAbsent(item) -> true if written, false if (pk, sk) already exists
 * store.get(pk, sk)       -> existing item or null
 *
 * Responses:
 *   201 { orderId, status: 'received', duplicate: false }  first delivery
 *   200 { orderId, status, duplicate: true }               exact retry
 *   409 same shopId+orderId but a different payload (sender bug — surface it)
 *   400 validation error, 401 bad/missing secret, 500 store failure
 */
function createHandler({ store, webhookSecret, now = () => new Date() }) {
  if (!store) throw new Error('createHandler requires a store');

  return async function handler(event) {
    // HTTP APIs do not support API keys, so the POS proves itself with a
    // shared secret header. Fail closed: no configured secret, no orders.
    if (!secretMatches(headerValue(event.headers, 'x-webhook-secret'), webhookSecret)) {
      return json(401, { error: 'unauthorised' });
    }

    let raw;
    try {
      const text = event.isBase64Encoded
        ? Buffer.from(event.body || '', 'base64').toString('utf8')
        : event.body || '';
      raw = JSON.parse(text);
    } catch {
      return json(400, { error: 'body must be valid JSON' });
    }

    let order;
    try {
      order = normaliseOrder(raw);
    } catch (err) {
      if (err instanceof ValidationError) return json(400, { error: err.message });
      throw err;
    }

    const item = toItem(order, now().toISOString());

    let written;
    try {
      written = await store.putIfAbsent(item);
    } catch (err) {
      // Log the failure class only — never the payload or the secret.
      console.error('order store write failed:', err.name || 'Error');
      return json(500, { error: 'could not store order, retry' });
    }

    if (written) {
      return json(201, { orderId: order.orderId, status: item.status, duplicate: false });
    }

    // The conditional write lost: this order id was already delivered.
    // Same payload hash = a harmless retry (webhooks retry — that is normal).
    // Different hash = the sender reused an order id for a different order,
    // which must not silently overwrite the first one.
    let existing;
    try {
      existing = await store.get(item.pk, item.sk);
    } catch (err) {
      console.error('order store read failed:', err.name || 'Error');
      return json(500, { error: 'could not confirm order, retry' });
    }
    if (existing && existing.payloadHash === item.payloadHash) {
      return json(200, { orderId: order.orderId, status: existing.status, duplicate: true });
    }
    return json(409, {
      error: `order ${order.orderId} already exists for shop ${order.shopId} with different contents`,
    });
  };
}

module.exports = { createHandler, secretMatches };
