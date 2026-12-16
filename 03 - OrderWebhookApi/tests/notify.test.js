'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/handler');
const { createNotifyHandler } = require('../src/notifyHandler');
const { buildKitchenMessage } = require('../src/notifier');

const SECRET = 'test-secret-at-least-16-chars';
const NOW = () => new Date('2026-12-17T01:30:05.000Z');

/** In-memory store with the Day 1-3 contract, notification marks included. */
function memoryStore() {
  const items = new Map();
  const key = (pk, sk) => `${pk}|${sk}`;
  return {
    items,
    failMarkNotified: false,
    async putIfAbsent(item) {
      if (items.has(key(item.pk, item.sk))) return false;
      items.set(key(item.pk, item.sk), { ...item });
      return true;
    },
    async get(pk, sk) {
      const found = items.get(key(pk, sk));
      return found ? { ...found } : null;
    },
    async markNotificationEnqueued(pk, sk, atIso) {
      const found = items.get(key(pk, sk));
      if (!found) return false;
      if (found.notificationStatus && found.notificationStatus !== 'pending') return false;
      found.notificationStatus = 'enqueued';
      found.notificationEnqueuedAt = atIso;
      return true;
    },
    async markKitchenNotified(pk, sk, atIso) {
      if (this.failMarkNotified) {
        const err = new Error('throttled');
        err.name = 'ProvisionedThroughputExceededException';
        throw err;
      }
      const found = items.get(key(pk, sk));
      if (!found) return 'not-found';
      if (found.notificationStatus === 'notified') return 'already-notified';
      found.notificationStatus = 'notified';
      found.kitchenNotifiedAt = atIso;
      return 'notified';
    },
  };
}

function fakeNotifier() {
  return {
    published: [],
    failNextPublish: false,
    async publish(item) {
      if (this.failNextPublish) {
        this.failNextPublish = false;
        const err = new Error('queue unavailable');
        err.name = 'QueueDoesNotExist';
        throw err;
      }
      this.published.push(buildKitchenMessage(item));
    },
  };
}

function orderBody(overrides = {}) {
  return {
    shopId: 'wattle-crumb-newtown',
    orderId: 'POS-1042',
    customerName: 'Sam',
    items: [{ sku: 'FLAT-WHITE', name: 'Flat white', quantity: 2, unitPriceCents: 550 }],
    totalCents: 1100,
    ...overrides,
  };
}

function event(body) {
  return { headers: { 'x-webhook-secret': SECRET }, body: JSON.stringify(body) };
}

function intake(store, notifier) {
  return createHandler({ store, webhookSecret: SECRET, notifier, now: NOW });
}

function sqsEvent(messages) {
  return {
    Records: messages.map((body, i) => ({
      messageId: `msg-${i + 1}`,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })),
  };
}

const kitchenMessage = {
  type: 'order.received',
  version: 1,
  shopId: 'wattle-crumb-newtown',
  orderId: 'POS-1042',
};

test('first delivery publishes one minimal kitchen message and marks it enqueued', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  const res = await intake(store, notifier)(event(orderBody()));
  assert.equal(res.statusCode, 201);
  assert.equal(notifier.published.length, 1);
  const message = notifier.published[0];
  assert.equal(message.type, 'order.received');
  assert.equal(message.orderId, 'POS-1042');
  assert.equal(message.totalCents, 1100);
  assert.equal(message.lineItemCount, 1);
  // No personal data or line-item detail rides in the queue.
  assert.equal('customerName' in message, false);
  assert.equal('items' in message, false);
  const stored = [...store.items.values()][0];
  assert.equal(stored.notificationStatus, 'enqueued');
});

test('an exact retry after enqueue does not notify twice', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  const handler = intake(store, notifier);
  await handler(event(orderBody()));
  const retry = await handler(event(orderBody()));
  assert.equal(retry.statusCode, 200);
  assert.equal(JSON.parse(retry.body).duplicate, true);
  assert.equal(notifier.published.length, 1);
});

test('a conflicting reuse of the order id (409) does not notify', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  const handler = intake(store, notifier);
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
  assert.equal(notifier.published.length, 1);
});

test('a failed publish is a 500, and the sender retry recovers the notification', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  notifier.failNextPublish = true;
  const handler = intake(store, notifier);

  const first = await handler(event(orderBody()));
  assert.equal(first.statusCode, 500);
  assert.match(JSON.parse(first.body).error, /kitchen notification failed, retry/);
  // The order is stored exactly once, still pending notification.
  assert.equal(store.items.size, 1);
  assert.equal([...store.items.values()][0].notificationStatus, 'pending');
  assert.equal(notifier.published.length, 0);

  // The exact retry is a duplicate for storage, but re-attempts the
  // publish instead of leaving the kitchen uninformed.
  const retry = await handler(event(orderBody()));
  assert.equal(retry.statusCode, 200);
  assert.equal(JSON.parse(retry.body).duplicate, true);
  assert.equal(notifier.published.length, 1);
  assert.equal([...store.items.values()][0].notificationStatus, 'enqueued');
});

test('a retry for an order the kitchen already moved on does not notify', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  notifier.failNextPublish = true;
  const handler = intake(store, notifier);
  await handler(event(orderBody())); // stored pending, publish failed
  // Kitchen saw it on the read side anyway and started preparing.
  [...store.items.values()][0].status = 'preparing';
  const retry = await handler(event(orderBody()));
  assert.equal(retry.statusCode, 200);
  assert.equal(notifier.published.length, 0);
});

test('consumer marks the order notified with a timestamp', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  await intake(store, notifier)(event(orderBody()));
  const notify = createNotifyHandler({ store, now: NOW });
  const result = await notify(sqsEvent([notifier.published[0]]));
  assert.deepEqual(result, { batchItemFailures: [] });
  const stored = [...store.items.values()][0];
  assert.equal(stored.notificationStatus, 'notified');
  assert.equal(stored.kitchenNotifiedAt, '2026-12-17T01:30:05.000Z');
});

test('a duplicate SQS delivery succeeds and does not move the notified time', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  await intake(store, notifier)(event(orderBody()));
  let clock = '2026-12-17T01:30:05.000Z';
  const notify = createNotifyHandler({ store, now: () => new Date(clock) });
  await notify(sqsEvent([kitchenMessage]));
  clock = '2026-12-17T01:31:05.000Z';
  const again = await notify(sqsEvent([kitchenMessage]));
  assert.deepEqual(again, { batchItemFailures: [] });
  assert.equal([...store.items.values()][0].kitchenNotifiedAt, '2026-12-17T01:30:05.000Z');
});

test('poison messages are reported for the DLQ without failing good records', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  await intake(store, notifier)(event(orderBody()));
  const notify = createNotifyHandler({ store, now: NOW });
  const result = await notify(
    sqsEvent([
      'not json at all',
      { type: 'order.received', shopId: 'bad#shop', orderId: 'POS-9' },
      { type: 'something.else', shopId: 'wattle-crumb-newtown', orderId: 'POS-1042' },
      kitchenMessage,
    ])
  );
  // Only the three poison records retry (then DLQ); the good one landed.
  assert.deepEqual(result.batchItemFailures, [
    { itemIdentifier: 'msg-1' },
    { itemIdentifier: 'msg-2' },
    { itemIdentifier: 'msg-3' },
  ]);
  assert.equal([...store.items.values()][0].notificationStatus, 'notified');
});

test('a message for a missing order is reported, not silently dropped', async () => {
  const store = memoryStore();
  const notify = createNotifyHandler({ store, now: NOW });
  const result = await notify(sqsEvent([{ ...kitchenMessage, orderId: 'POS-404' }]));
  assert.deepEqual(result.batchItemFailures, [{ itemIdentifier: 'msg-1' }]);
});

test('a transient store failure reports only that record for redelivery', async () => {
  const store = memoryStore();
  const notifier = fakeNotifier();
  await intake(store, notifier)(event(orderBody()));
  store.failMarkNotified = true;
  const notify = createNotifyHandler({ store, now: NOW });
  const result = await notify(sqsEvent([kitchenMessage]));
  assert.deepEqual(result.batchItemFailures, [{ itemIdentifier: 'msg-1' }]);
  assert.equal([...store.items.values()][0].notificationStatus, 'enqueued');
});
