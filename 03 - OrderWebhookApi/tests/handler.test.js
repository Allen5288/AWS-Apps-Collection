'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/handler');

const SECRET = 'test-secret-at-least-16-chars';

/** In-memory stand-in with the same contract as the DynamoDB store. */
function memoryStore() {
  const items = new Map();
  return {
    items,
    failNextWrite: false,
    async putIfAbsent(item) {
      if (this.failNextWrite) {
        this.failNextWrite = false;
        const err = new Error('throttled');
        err.name = 'ProvisionedThroughputExceededException';
        throw err;
      }
      const key = `${item.pk}|${item.sk}`;
      if (items.has(key)) return false;
      items.set(key, item);
      return true;
    },
    async get(pk, sk) {
      return items.get(`${pk}|${sk}`) || null;
    },
  };
}

function orderBody(overrides = {}) {
  return {
    shopId: 'wattle-crumb-newtown',
    orderId: 'POS-1042',
    items: [{ sku: 'FLAT-WHITE', name: 'Flat white', quantity: 2, unitPriceCents: 550 }],
    totalCents: 1100,
    ...overrides,
  };
}

function event(body, headers = { 'x-webhook-secret': SECRET }) {
  return { headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

function makeHandler(store) {
  return createHandler({
    store,
    webhookSecret: SECRET,
    now: () => new Date('2026-12-15T01:30:05.000Z'),
  });
}

test('first delivery stores the order and returns 201', async () => {
  const store = memoryStore();
  const res = await makeHandler(store)(event(orderBody()));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(JSON.parse(res.body), {
    orderId: 'POS-1042',
    status: 'received',
    duplicate: false,
  });
  assert.equal(store.items.size, 1);
});

test('an exact webhook retry returns 200 duplicate and stores nothing new', async () => {
  const store = memoryStore();
  const handler = makeHandler(store);
  await handler(event(orderBody()));
  const retry = await handler(event(orderBody()));
  assert.equal(retry.statusCode, 200);
  assert.equal(JSON.parse(retry.body).duplicate, true);
  assert.equal(store.items.size, 1);
});

test('reusing an order id with different contents is a 409, not an overwrite', async () => {
  const store = memoryStore();
  const handler = makeHandler(store);
  await handler(event(orderBody()));
  const clash = await handler(
    event(
      orderBody({
        items: [{ sku: 'SOURDOUGH', name: 'Sourdough loaf', quantity: 1, unitPriceCents: 900 }],
        totalCents: 900,
      })
    )
  );
  assert.equal(clash.statusCode, 409);
  const stored = [...store.items.values()][0];
  assert.equal(stored.totalCents, 1100); // original untouched
});

test('missing or wrong secret is 401 and nothing is stored', async () => {
  const store = memoryStore();
  const handler = makeHandler(store);
  assert.equal((await handler(event(orderBody(), {}))).statusCode, 401);
  assert.equal(
    (await handler(event(orderBody(), { 'x-webhook-secret': 'wrong-secret-value' }))).statusCode,
    401
  );
  assert.equal(store.items.size, 0);
});

test('header name matching is case-insensitive, as API Gateway may vary it', async () => {
  const store = memoryStore();
  const res = await makeHandler(store)(event(orderBody(), { 'X-Webhook-Secret': SECRET }));
  assert.equal(res.statusCode, 201);
});

test('invalid JSON and invalid orders are 400 with a caller-safe message', async () => {
  const store = memoryStore();
  const handler = makeHandler(store);
  assert.equal((await handler(event('not json'))).statusCode, 400);

  const badTotal = await handler(event(orderBody({ totalCents: 999 })));
  assert.equal(badTotal.statusCode, 400);
  assert.match(JSON.parse(badTotal.body).error, /does not match/);
  assert.equal(store.items.size, 0);
});

test('a store failure is a 500 telling the sender to retry', async () => {
  const store = memoryStore();
  store.failNextWrite = true;
  const res = await makeHandler(store)(event(orderBody()));
  assert.equal(res.statusCode, 500);
  assert.match(JSON.parse(res.body).error, /retry/);
});
