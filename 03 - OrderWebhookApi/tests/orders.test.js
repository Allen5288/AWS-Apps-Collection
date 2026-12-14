'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ValidationError, normaliseOrder, payloadHash, toItem } = require('../src/orders');

function validOrder() {
  return {
    shopId: 'wattle-crumb-newtown',
    orderId: 'POS-1042',
    currency: 'AUD',
    customerName: 'Sam',
    placedAt: '2026-12-15T01:30:00.000Z',
    items: [
      { sku: 'FLAT-WHITE', name: 'Flat white', quantity: 2, unitPriceCents: 550 },
      { sku: 'SOURDOUGH', name: 'Sourdough loaf', quantity: 1, unitPriceCents: 900 },
    ],
    totalCents: 2000,
  };
}

test('normalises a valid order and computes line totals in cents', () => {
  const order = normaliseOrder(validOrder());
  assert.equal(order.shopId, 'wattle-crumb-newtown');
  assert.equal(order.items[0].lineTotalCents, 1100);
  assert.equal(order.totalCents, 2000);
  assert.equal(order.placedAt, '2026-12-15T01:30:00.000Z');
});

test('defaults currency to AUD and drops unknown fields', () => {
  const raw = validOrder();
  delete raw.currency;
  raw.unexpected = 'smuggled';
  raw.items[0].discount = 999;
  const order = normaliseOrder(raw);
  assert.equal(order.currency, 'AUD');
  assert.equal('unexpected' in order, false);
  assert.equal('discount' in order.items[0], false);
});

test('rejects a total that does not match the line items', () => {
  const raw = validOrder();
  raw.totalCents = 1999;
  assert.throws(() => normaliseOrder(raw), /does not match the sum of line items/);
});

test('rejects float money, zero quantity and empty items', () => {
  const floatMoney = validOrder();
  floatMoney.items[0].unitPriceCents = 5.5;
  assert.throws(() => normaliseOrder(floatMoney), ValidationError);

  const zeroQty = validOrder();
  zeroQty.items[0].quantity = 0;
  assert.throws(() => normaliseOrder(zeroQty), /quantity/);

  const noItems = validOrder();
  noItems.items = [];
  assert.throws(() => normaliseOrder(noItems), /non-empty array/);
});

test('rejects "#" in ids so a shop cannot forge another partition key', () => {
  const raw = validOrder();
  raw.shopId = 'SHOP#other-shop';
  assert.throws(() => normaliseOrder(raw), /must not contain "#"/);
});

test('rejects bad currency and unparseable placedAt', () => {
  const badCurrency = validOrder();
  badCurrency.currency = 'dollars';
  assert.throws(() => normaliseOrder(badCurrency), /currency/);

  const badDate = validOrder();
  badDate.placedAt = 'next Tuesday';
  assert.throws(() => normaliseOrder(badDate), /placedAt/);
});

test('payload hash is stable regardless of key order, and changes with content', () => {
  const a = normaliseOrder(validOrder());
  const reordered = {
    totalCents: 2000,
    items: validOrder().items,
    placedAt: '2026-12-15T01:30:00.000Z',
    customerName: 'Sam',
    currency: 'AUD',
    orderId: 'POS-1042',
    shopId: 'wattle-crumb-newtown',
  };
  const b = normaliseOrder(reordered);
  assert.equal(payloadHash(a), payloadHash(b));

  const changed = validOrder();
  changed.items[1].quantity = 2;
  changed.totalCents = 2900;
  assert.notEqual(payloadHash(a), payloadHash(normaliseOrder(changed)));
});

test('toItem builds the shop partition / order sort key with status received', () => {
  const item = toItem(normaliseOrder(validOrder()), '2026-12-15T01:30:05.000Z');
  assert.equal(item.pk, 'SHOP#wattle-crumb-newtown');
  assert.equal(item.sk, 'ORDER#POS-1042');
  assert.equal(item.status, 'received');
  assert.equal(item.receivedAt, '2026-12-15T01:30:05.000Z');
  assert.match(item.payloadHash, /^[0-9a-f]{64}$/);
});
