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
 * store.markNotificationEnqueued(pk, sk, atIso) -> true if pending -> enqueued
 * notifier.publish(item)  -> resolves once SQS accepts the kitchen message
 *                            (optional: absent means Day 1-2 behaviour, no
 *                            notification; the deployed function always
 *                            passes one — see index.js)
 *
 * Responses:
 *   201 { orderId, status: 'received', duplicate: false }  first delivery
 *   200 { orderId, status, duplicate: true }               exact retry
 *   409 same shopId+orderId but a different payload (sender bug — surface it)
 *   400 validation error, 401 bad/missing secret, 500 store failure,
 *   500 order stored but kitchen notification failed (retry: the exact
 *       retry re-attempts the publish instead of duplicating the order)
 */
function createHandler({ store, webhookSecret, notifier = null, now = () => new Date() }) {
  if (!store) throw new Error('createHandler requires a store');

  /**
   * Publish the kitchen notification for a stored order, at most once
   * in the normal path. Returns false only when the publish itself
   * failed and the sender should retry.
   *
   * Order of operations matters: publish first, then mark enqueued.
   * Marking first could lose the notification if the publish then
   * failed; publishing first can, under a concurrent duplicate retry,
   * queue a second message — which the consumer absorbs idempotently
   * (see notifyHandler.js). At-least-once delivery, once-only effect.
   *
   * Skips orders the kitchen has already moved past 'received' (they
   * plainly know about it) and orders already enqueued/notified, so
   * an exact webhook retry never notifies twice. A missing
   * notificationStatus (orders stored before Day 3) counts as
   * pending, so retrying one of those still notifies.
   */
  async function enqueueKitchenNotification(record) {
    if (!notifier) return true;
    if (record.status !== 'received') return true;
    if (record.notificationStatus === 'enqueued' || record.notificationStatus === 'notified') {
      return true;
    }
    try {
      await notifier.publish(record);
    } catch (err) {
      console.error('kitchen notification publish failed:', err.name || 'Error');
      return false;
    }
    try {
      if (store.markNotificationEnqueued) {
        await store.markNotificationEnqueued(record.pk, record.sk, now().toISOString());
      }
    } catch (err) {
      // The message is queued; failing to record that must not fail
      // the order. A later retry may publish again and the consumer
      // will treat the duplicate as already-notified.
      console.error('kitchen notification mark-enqueued failed:', err.name || 'Error');
    }
    return true;
  }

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
      // Day 3: notify the kitchen, but only for the delivery that
      // actually stored the order — that is the enqueue-once rule.
      // If the publish fails the order stays stored as 'pending' and
      // a 500 makes the sender retry; the retry lands in the
      // duplicate path below, which re-attempts the publish.
      if (!(await enqueueKitchenNotification(item))) {
        return json(500, { error: 'order stored but kitchen notification failed, retry' });
      }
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
      // Exact retry. Normally the notification is already enqueued
      // and this is a no-op; if the first publish failed (or the
      // order predates Day 3) this retry is the recovery path.
      if (!(await enqueueKitchenNotification(existing))) {
        return json(500, { error: 'order stored but kitchen notification failed, retry' });
      }
      return json(200, { orderId: order.orderId, status: existing.status, duplicate: true });
    }
    return json(409, {
      error: `order ${order.orderId} already exists for shop ${order.shopId} with different contents`,
    });
  };
}

module.exports = { createHandler, secretMatches };
