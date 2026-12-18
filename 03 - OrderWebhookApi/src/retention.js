'use strict';

// Day 5: order retention. Orders are an operational record for the
// kitchen, not the shop's accounting system — the POS / online store
// that sent the webhook keeps the sale. So each stored order carries
// an `expiresAt` epoch-seconds attribute and DynamoDB TTL (enabled on
// that attribute in template.yaml) deletes it after the retention
// window: no sweep job to run, no Delete permission for any function,
// and the optional customer name does not sit in the table forever.
//
// 90 days is long enough to answer "did that order arrive?" disputes
// and reconcile a quarter, and far longer than any sender retry
// window (the retry rules in the README top out at the trading day),
// so TTL expiry cannot turn a legitimate retry into a second order.
// A shop that needs longer must raise RETENTION_DAYS before deploy
// and export anything it has to keep — after expiry the item is gone
// and the same orderId would be accepted as new.
//
// Two honest limits: TTL deletion is best-effort (AWS typically
// deletes within 48 hours of expiry, not at the exact second, and an
// expired-but-not-yet-deleted item can still be read), and orders
// stored before Day 5 have no `expiresAt`, so they never expire
// until someone backfills the attribute or deletes them by hand.

const RETENTION_DAYS = 90;
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Epoch seconds at which an order received at `receivedAtIso` expires.
 * DynamoDB TTL requires a Number attribute holding epoch seconds.
 */
function expiresAtEpochSeconds(receivedAtIso, retentionDays = RETENTION_DAYS) {
  const receivedMs = Date.parse(receivedAtIso);
  if (Number.isNaN(receivedMs)) {
    throw new TypeError('receivedAtIso must be an ISO 8601 date-time');
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new RangeError('retentionDays must be a positive integer');
  }
  return Math.floor(receivedMs / 1000) + retentionDays * SECONDS_PER_DAY;
}

module.exports = { RETENTION_DAYS, expiresAtEpochSeconds };
