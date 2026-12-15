'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReadHandler, canTransition } = require('../src/readHandler');

const SECRET = 'test-secret-at-least-16';

function item(orderId, receivedAt, status = 'received') {
  return {
    pk: 'SHOP#wattle-crumb',
    sk: `ORDER#${orderId}`,
    shopId: 'wattle-crumb',
    orderId,
    status,
    currency: 'AUD',
    totalCents: 1100,
    items: [{ sku: 'FLAT-WHITE', name: 'Flat white', quantity: 2, unitPriceCents: 550, lineTotalCents: 1100 }],
    customerName: 'Sam',
    placedAt: null,
    receivedAt,
    payloadHash: 'hash-that-must-not-leak',
  };
}

function fakeStore(items) {
  const byKey = new Map(items.map((i) => [`${i.pk}|${i.sk}`, { ...i }]));
  return {
    async listByShop(pk) {
      return [...byKey.values()].filter((i) => i.pk === pk).map((i) => ({ ...i }));
    },
    async get(pk, sk) {
      const found = byKey.get(`${pk}|${sk}`);
      return found ? { ...found } : null;
    },
    async updateStatus(pk, sk, from, to, atIso) {
      const found = byKey.get(`${pk}|${sk}`);
      if (!found || found.status !== from) return null;
      found.status = to;
      found.statusUpdatedAt = atIso;
      return { ...found };
    },
  };
}

function event(method, path, { query = {}, body, secret = SECRET } = {}) {
  return {
    requestContext: { http: { method } },
    rawPath: path,
    queryStringParameters: query,
    headers: secret === null ? {} : { 'x-webhook-secret': secret },
    body: body === undefined ? '' : JSON.stringify(body),
  };
}

function handlerFor(items) {
  return createReadHandler({
    store: fakeStore(items),
    webhookSecret: SECRET,
    now: () => new Date('2026-12-16T02:00:00.000Z'),
  });
}

test('list returns newest first and hides storage internals', async () => {
  const handler = handlerFor([
    item('POS-1', '2026-12-16T01:00:00.000Z'),
    item('POS-3', '2026-12-16T01:30:00.000Z'),
    item('POS-2', '2026-12-16T01:15:00.000Z'),
  ]);
  const res = await handler(event('GET', '/orders', { query: { shopId: 'wattle-crumb' } }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.orders.map((o) => o.orderId), ['POS-3', 'POS-2', 'POS-1']);
  assert.equal(body.nextCursor, null);
  assert.equal(body.orders[0].payloadHash, undefined);
  assert.equal(body.orders[0].pk, undefined);
});

test('pagination walks the whole list with no repeats or gaps', async () => {
  const items = [1, 2, 3, 4, 5].map((n) =>
    item(`POS-${n}`, `2026-12-16T01:0${n}:00.000Z`)
  );
  const handler = handlerFor(items);
  const seen = [];
  let cursor;
  do {
    const query = { shopId: 'wattle-crumb', limit: '2' };
    if (cursor) query.cursor = cursor;
    const res = await handler(event('GET', '/orders', { query }));
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    seen.push(...body.orders.map((o) => o.orderId));
    cursor = body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ['POS-5', 'POS-4', 'POS-3', 'POS-2', 'POS-1']);
});

test('list validates shopId, limit and cursor', async () => {
  const handler = handlerFor([]);
  for (const query of [{}, { shopId: 'wattle-crumb', limit: '0' }, { shopId: 'wattle-crumb', limit: '51' }, { shopId: 'wattle-crumb', limit: 'two' }, { shopId: 'wattle-crumb', cursor: 'not-a-cursor' }]) {
    const res = await handler(event('GET', '/orders', { query }));
    assert.equal(res.statusCode, 400, JSON.stringify(query));
  }
});

test('get one order, and 404 for an unknown id', async () => {
  const handler = handlerFor([item('POS-1', '2026-12-16T01:00:00.000Z')]);
  const ok = await handler(event('GET', '/orders/POS-1', { query: { shopId: 'wattle-crumb' } }));
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).orderId, 'POS-1');
  const missing = await handler(event('GET', '/orders/POS-9', { query: { shopId: 'wattle-crumb' } }));
  assert.equal(missing.statusCode, 404);
});

test('reads and status updates need the secret too', async () => {
  const handler = handlerFor([item('POS-1', '2026-12-16T01:00:00.000Z')]);
  const res = await handler(event('GET', '/orders', { query: { shopId: 'wattle-crumb' }, secret: 'wrong' }));
  assert.equal(res.statusCode, 401);
  const patch = await handler(
    event('PATCH', '/orders/POS-1/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'ready' }, secret: null })
  );
  assert.equal(patch.statusCode, 401);
});

test('status moves forward, including skipping a step, and stamps the time', async () => {
  const handler = handlerFor([item('POS-1', '2026-12-16T01:00:00.000Z')]);
  const res = await handler(
    event('PATCH', '/orders/POS-1/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'ready' } })
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.status, 'ready');
  assert.equal(body.statusUpdatedAt, '2026-12-16T02:00:00.000Z');
});

test('backwards, repeated and unknown statuses are refused', async () => {
  const handler = handlerFor([item('POS-1', '2026-12-16T01:00:00.000Z', 'ready')]);
  const backwards = await handler(
    event('PATCH', '/orders/POS-1/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'preparing' } })
  );
  assert.equal(backwards.statusCode, 409);
  assert.equal(JSON.parse(backwards.body).status, 'ready');
  const repeated = await handler(
    event('PATCH', '/orders/POS-1/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'ready' } })
  );
  assert.equal(repeated.statusCode, 409);
  const unknown = await handler(
    event('PATCH', '/orders/POS-1/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'delivered' } })
  );
  assert.equal(unknown.statusCode, 400);
  const missing = await handler(
    event('PATCH', '/orders/POS-9/status', { query: { shopId: 'wattle-crumb' }, body: { status: 'ready' } })
  );
  assert.equal(missing.statusCode, 404);
});

test('canTransition only allows forward moves', () => {
  assert.equal(canTransition('received', 'preparing'), true);
  assert.equal(canTransition('received', 'collected'), true);
  assert.equal(canTransition('collected', 'received'), false);
  assert.equal(canTransition('ready', 'ready'), false);
  assert.equal(canTransition('ready', 'bogus'), false);
});
