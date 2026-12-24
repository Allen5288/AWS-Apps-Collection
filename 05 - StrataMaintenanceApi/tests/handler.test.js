'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/handler');

// In-memory store with the same contract as the DynamoDB one: the
// duplicate guard decides, and a second create with an open fingerprint
// reports the existing request instead of writing.
function fakeStore() {
  const byId = new Map();
  const guards = new Map();
  return {
    async createRequest(item) {
      const guardKey = `${item.buildingId}|${item.fingerprint}`;
      if (guards.has(guardKey)) {
        return { created: false, existingRequestId: guards.get(guardKey) };
      }
      guards.set(guardKey, item.requestId);
      byId.set(`${item.buildingId}|${item.requestId}`, item);
      return { created: true };
    },
    async getRequest(buildingId, requestId) {
      return byId.get(`${buildingId}|${requestId}`) || null;
    },
    async listRequests(buildingId, { limit, cursorKey }) {
      const all = [...byId.values()].filter(
        (i) => i.buildingId === buildingId,
      );
      const start = cursorKey
        ? all.findIndex((i) => `REQUEST#${i.requestId}` === cursorKey.sk) + 1
        : 0;
      const page = all.slice(start, start + limit);
      const last = page[page.length - 1];
      const hasMore = start + limit < all.length;
      return {
        items: page,
        lastKey: hasMore
          ? { pk: `BUILDING#${buildingId}`, sk: `REQUEST#${last.requestId}` }
          : null,
      };
    },
  };
}

let seq = 0;
function makeHandler(store = fakeStore()) {
  seq = 0;
  return createHandler({
    store,
    secret: 'test-secret-value',
    now: () => '2026-12-25T00:00:00.000Z',
    newId: () => `req-${++seq}`,
  });
}

function event(method, path, { body, query, secret = 'test-secret-value' } = {}) {
  return {
    requestContext: { http: { method } },
    rawPath: path,
    headers: secret ? { 'x-strata-secret': secret } : {},
    queryStringParameters: query || {},
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

const leak = {
  buildingId: 'harbour-view',
  unit: '4B',
  category: 'water-leak',
  title: 'Burst pipe under sink',
  description: 'Water pooling under the kitchen sink, spreading fast.',
  urgency: 'low',
};

test('missing or wrong secret is 401 before anything else', async () => {
  const handler = makeHandler();
  assert.equal((await handler(event('GET', '/requests', { secret: null }))).statusCode, 401);
  assert.equal(
    (await handler(event('GET', '/requests', { secret: 'wrong' }))).statusCode,
    401,
  );
});

test('create returns 201 with category-raised urgency', async () => {
  const handler = makeHandler();
  const res = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(res.statusCode, 201);
  const { request } = JSON.parse(res.body);
  assert.equal(request.requestId, 'req-1');
  assert.equal(request.status, 'lodged');
  assert.equal(request.urgency, 'urgent');
  assert.equal(request.requestedUrgency, 'low');
  assert.equal(request.raisedByCategory, true);
  assert.equal(request.safetyFlag, false);
  assert.equal(request.fingerprint, undefined);
});

test('same open request lodged again is 409 naming the existing one', async () => {
  const handler = makeHandler();
  await handler(event('POST', '/requests', { body: leak }));
  const res = await handler(
    event('POST', '/requests', {
      body: { ...leak, title: 'burst pipe under sink!!', urgency: 'urgent' },
    }),
  );
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).existingRequestId, 'req-1');
});

test('same title from another unit or building is a different job', async () => {
  const handler = makeHandler();
  await handler(event('POST', '/requests', { body: leak }));
  const otherUnit = await handler(
    event('POST', '/requests', { body: { ...leak, unit: '5B' } }),
  );
  const otherBuilding = await handler(
    event('POST', '/requests', { body: { ...leak, buildingId: 'other-tower' } }),
  );
  assert.equal(otherUnit.statusCode, 201);
  assert.equal(otherBuilding.statusCode, 201);
});

test('invalid payload is 400 with per-field errors; bad JSON is 400', async () => {
  const handler = makeHandler();
  const res = await handler(
    event('POST', '/requests', { body: { category: 'roof' } }),
  );
  assert.equal(res.statusCode, 400);
  assert.ok(JSON.parse(res.body).errors.length > 1);

  const badJson = event('POST', '/requests');
  badJson.body = '{not json';
  assert.equal((await handler(badJson)).statusCode, 400);
});

test('get returns the request; other building and unknown id both 404', async () => {
  const handler = makeHandler();
  await handler(event('POST', '/requests', { body: leak }));
  const ok = await handler(
    event('GET', '/requests/req-1', { query: { buildingId: 'harbour-view' } }),
  );
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).request.title, leak.title);

  const cross = await handler(
    event('GET', '/requests/req-1', { query: { buildingId: 'other-tower' } }),
  );
  const unknown = await handler(
    event('GET', '/requests/nope', { query: { buildingId: 'harbour-view' } }),
  );
  assert.equal(cross.statusCode, 404);
  assert.equal(unknown.statusCode, 404);
  assert.equal(cross.body, unknown.body);
});

test('list requires buildingId, filters, and sorts for triage', async () => {
  const handler = makeHandler();
  await handler(event('POST', '/requests', {
    body: { ...leak, category: 'cleaning', title: 'Bins overflowing', urgency: 'low' },
  }));
  await handler(event('POST', '/requests', {
    body: { ...leak, category: 'lift', unit: 'common', title: 'Lift stopped between floors' },
  }));

  assert.equal((await handler(event('GET', '/requests'))).statusCode, 400);

  const res = await handler(
    event('GET', '/requests', { query: { buildingId: 'harbour-view' } }),
  );
  const { requests, nextCursor } = JSON.parse(res.body);
  assert.equal(nextCursor, null);
  assert.deepEqual(requests.map((r) => r.category), ['lift', 'cleaning']);
  assert.equal(requests[0].safetyFlag, true);

  const urgentOnly = await handler(
    event('GET', '/requests', {
      query: { buildingId: 'harbour-view', urgency: 'urgent' },
    }),
  );
  assert.equal(JSON.parse(urgentOnly.body).requests.length, 1);

  const openOnly = await handler(
    event('GET', '/requests', {
      query: { buildingId: 'harbour-view', status: 'open' },
    }),
  );
  assert.equal(JSON.parse(openOnly.body).requests.length, 2);

  const badFilter = await handler(
    event('GET', '/requests', {
      query: { buildingId: 'harbour-view', status: 'pending' },
    }),
  );
  assert.equal(badFilter.statusCode, 400);
});

test('list paginates with an opaque cursor', async () => {
  const handler = makeHandler();
  for (const unit of ['1A', '2A', '3A']) {
    await handler(event('POST', '/requests', { body: { ...leak, unit } }));
  }
  const first = JSON.parse(
    (await handler(event('GET', '/requests', {
      query: { buildingId: 'harbour-view', limit: '2' },
    }))).body,
  );
  assert.equal(first.requests.length, 2);
  assert.ok(first.nextCursor);

  const second = JSON.parse(
    (await handler(event('GET', '/requests', {
      query: { buildingId: 'harbour-view', limit: '2', cursor: first.nextCursor },
    }))).body,
  );
  assert.equal(second.requests.length, 1);
  assert.equal(second.nextCursor, null);

  const badCursor = await handler(event('GET', '/requests', {
    query: { buildingId: 'harbour-view', cursor: 'not-a-cursor' },
  }));
  assert.equal(badCursor.statusCode, 400);
});

test('unknown route is 404', async () => {
  const handler = makeHandler();
  const res = await handler(event('DELETE', '/requests/req-1'));
  assert.equal(res.statusCode, 404);
});
