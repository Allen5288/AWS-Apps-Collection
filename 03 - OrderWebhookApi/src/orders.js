'use strict';

const crypto = require('node:crypto');
const { expiresAtEpochSeconds } = require('./retention');

const MAX_ITEMS = 50;
const MAX_QUANTITY = 999;
// Money is handled in integer cents end to end. Floats such as 19.99 cannot
// be represented exactly, and a one-cent drift between the POS total and the
// sum of line items is exactly the kind of bug that wastes a support call.
const MAX_TOTAL_CENTS = 10_000_000; // $100,000 — a sanity cap, not a price list.

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

function requireString(value, field, maxLength) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} is required and must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

function requireCents(value, field) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_TOTAL_CENTS) {
    throw new ValidationError(`${field} must be an integer number of cents between 0 and ${MAX_TOTAL_CENTS}`);
  }
  return value;
}

function normaliseItem(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError(`items[${index}] must be an object`);
  }
  const sku = requireString(raw.sku, `items[${index}].sku`, 64);
  const name = requireString(raw.name, `items[${index}].name`, 120);
  if (!Number.isInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > MAX_QUANTITY) {
    throw new ValidationError(`items[${index}].quantity must be an integer between 1 and ${MAX_QUANTITY}`);
  }
  const unitPriceCents = requireCents(raw.unitPriceCents, `items[${index}].unitPriceCents`);
  return {
    sku,
    name,
    quantity: raw.quantity,
    unitPriceCents,
    lineTotalCents: raw.quantity * unitPriceCents,
  };
}

/**
 * Validate and normalise one order webhook payload from a POS / online store.
 * Throws ValidationError (statusCode 400) with a caller-safe message.
 * Unknown fields are dropped rather than stored, so a sender cannot smuggle
 * arbitrary attributes into the table.
 */
function normaliseOrder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('body must be a JSON object');
  }

  const shopId = requireString(raw.shopId, 'shopId', 64);
  const orderId = requireString(raw.orderId, 'orderId', 64);
  // '#' is the key separator in DynamoDB (SHOP#<id> / ORDER#<id>); allowing it
  // inside an id would let one shop forge another shop's partition key.
  if (shopId.includes('#') || orderId.includes('#')) {
    throw new ValidationError('shopId and orderId must not contain "#"');
  }

  const currency = raw.currency === undefined ? 'AUD' : requireString(raw.currency, 'currency', 3);
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ValidationError('currency must be a 3-letter ISO code such as AUD');
  }

  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    throw new ValidationError('items must be a non-empty array');
  }
  if (raw.items.length > MAX_ITEMS) {
    throw new ValidationError(`items must contain at most ${MAX_ITEMS} entries`);
  }
  const items = raw.items.map(normaliseItem);

  const totalCents = requireCents(raw.totalCents, 'totalCents');
  const itemsTotalCents = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
  if (itemsTotalCents !== totalCents) {
    throw new ValidationError(
      `totalCents (${totalCents}) does not match the sum of line items (${itemsTotalCents})`
    );
  }

  let placedAt = null;
  if (raw.placedAt !== undefined) {
    placedAt = requireString(raw.placedAt, 'placedAt', 40);
    if (Number.isNaN(Date.parse(placedAt))) {
      throw new ValidationError('placedAt must be an ISO 8601 date-time');
    }
    placedAt = new Date(placedAt).toISOString();
  }

  // Customer contact is optional and kept minimal: a name for the pickup
  // call-out. Phone/email are deliberately not stored on Day 1 — collecting
  // personal data the kitchen does not need only creates obligations.
  const customerName =
    raw.customerName === undefined ? null : requireString(raw.customerName, 'customerName', 80);

  return { shopId, orderId, currency, items, totalCents, placedAt, customerName };
}

/** Deterministic JSON (sorted keys) so the same order always hashes the same. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadHash(order) {
  return crypto.createHash('sha256').update(canonicalJson(order)).digest('hex');
}

/**
 * Build the DynamoDB item for a normalised order.
 * One partition per shop, one sort key per order: listing a shop's orders is
 * a single Query, and the conditional write on (pk, sk) is the idempotency
 * guard — a retried webhook can never create a second order.
 */
function toItem(order, receivedAtIso) {
  return {
    pk: `SHOP#${order.shopId}`,
    sk: `ORDER#${order.orderId}`,
    shopId: order.shopId,
    orderId: order.orderId,
    status: 'received',
    currency: order.currency,
    totalCents: order.totalCents,
    items: order.items,
    customerName: order.customerName,
    placedAt: order.placedAt,
    receivedAt: receivedAtIso,
    // Day 5 retention: epoch seconds for DynamoDB TTL (90 days,
    // src/retention.js). Storage internal — never returned by the
    // read routes, which build their response field by field.
    expiresAt: expiresAtEpochSeconds(receivedAtIso),
    // Day 3 kitchen notification lifecycle: pending (stored, not yet
    // queued) -> enqueued (SQS accepted it) -> notified (consumer
    // marked it). The pending state is what lets a sender retry
    // recover a notification whose first publish failed.
    notificationStatus: 'pending',
    kitchenNotifiedAt: null,
    payloadHash: payloadHash(order),
  };
}

module.exports = { ValidationError, normaliseOrder, canonicalJson, payloadHash, toItem };
