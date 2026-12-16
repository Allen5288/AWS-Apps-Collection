'use strict';

// Day 3: the kitchen-notification consumer. Intake publishes one SQS
// message per new order; this handler marks the order notified so the
// kitchen screen (Day 2 read side) can show that the notification
// landed. The queue is a standard queue, so delivery is at-least-once:
// the same message can arrive twice, and marking must be idempotent —
// the second delivery is a success that changes nothing.
//
// Poison handling uses SQS partial batch responses
// (ReportBatchItemFailures in template.yaml): only the failed records
// are retried, good records in the same batch are deleted. A record
// that keeps failing — malformed body, unknown order, store down —
// exhausts maxReceiveCount and lands in the dead-letter queue for a
// human, instead of blocking every order behind it or being silently
// dropped. Nothing here logs a message body.

function isValidId(value) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 64 && !value.includes('#');
}

/** Parse one SQS record body; returns null for anything unusable. */
function parseKitchenMessage(record) {
  let body;
  try {
    body = JSON.parse(record.body || '');
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (body.type !== 'order.received') return null;
  if (!isValidId(body.shopId) || !isValidId(body.orderId)) return null;
  return body;
}

/**
 * store.markKitchenNotified(pk, sk, atIso)
 *   -> 'notified'         this delivery marked the order
 *   -> 'already-notified' a previous delivery already did (success)
 *   -> 'not-found'        no such order (poison: retry, then DLQ)
 *   throws on transient store failure (retry)
 */
function createNotifyHandler({ store, now = () => new Date() }) {
  if (!store) throw new Error('createNotifyHandler requires a store');

  return async function notifyHandler(event) {
    const records = Array.isArray(event && event.Records) ? event.Records : [];
    const batchItemFailures = [];

    for (const record of records) {
      const message = parseKitchenMessage(record);
      if (!message) {
        // Malformed or foreign message: retrying will not fix the
        // body, but reporting it as failed is what routes it to the
        // DLQ after maxReceiveCount instead of deleting it silently.
        console.error('kitchen notification: unusable message, reporting for DLQ');
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      let result;
      try {
        result = await store.markKitchenNotified(
          `SHOP#${message.shopId}`,
          `ORDER#${message.orderId}`,
          now().toISOString()
        );
      } catch (err) {
        // Transient store failure: report only this record so SQS
        // redelivers it; the rest of the batch still completes.
        console.error('kitchen notification mark failed:', err.name || 'Error');
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      if (result === 'not-found') {
        // Intake writes the order before publishing, so a message for
        // a missing order is wrong data, not a race to wait out.
        // Report it: after maxReceiveCount it lands in the DLQ where
        // Day 4's alarm and runbook pick it up.
        console.error('kitchen notification: order not found, reporting for DLQ');
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
      // 'notified' and 'already-notified' both succeed: SQS deletes
      // the message, and a duplicate delivery changes nothing.
    }

    return { batchItemFailures };
  };
}

module.exports = { createNotifyHandler, parseKitchenMessage };
