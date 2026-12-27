'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler, createDigestHandler } = require('../src/handler');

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
    // Same contract as the DynamoDB store: the conditional write only
    // lands from the expected status/updatedAt, and closing removes
    // the duplicate guard.
    async transitionRequest(updated, { expectedStatus, expectedUpdatedAt, removeGuard }) {
      const key = `${updated.buildingId}|${updated.requestId}`;
      const current = byId.get(key);
      if (
        !current ||
        current.status !== expectedStatus ||
        current.updatedAt !== expectedUpdatedAt
      ) {
        return { updated: false, currentStatus: current ? current.status : null };
      }
      byId.set(key, updated);
      if (removeGuard) {
        guards.delete(`${updated.buildingId}|${updated.fingerprint}`);
      }
      return { updated: true };
    },
    // Same contract as the DynamoDB store: conditional on updatedAt.
    async updatePhotos(updated, { expectedUpdatedAt }) {
      const key = `${updated.buildingId}|${updated.requestId}`;
      const current = byId.get(key);
      if (!current || current.updatedAt !== expectedUpdatedAt) {
        return { updated: false };
      }
      byId.set(key, updated);
      return { updated: true };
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

// In-memory photo store: presign returns a recognisable fake URL and
// records the key; tests "land" an object by putting it in `landed`.
function fakePhotoStore() {
  const landed = new Map();
  const removed = [];
  return {
    landed,
    removed,
    async presignPut({ key, contentType }) {
      return {
        url: `https://photos.example.test/${key}?sig=fake`,
        method: 'PUT',
        headers: { 'content-type': contentType },
      };
    },
    async presignGet({ key }) {
      return {
        url: `https://photos.example.test/${key}?sig=fake-get`,
        method: 'GET',
        headers: {},
      };
    },
    async head(key) {
      return landed.get(key) || null;
    },
    async remove(key) {
      removed.push(key);
      landed.delete(key);
    },
  };
}

// In-memory notifier: records every publish; `failWith` makes the next
// publish throw, to prove a notification failure cannot fail a lodgement.
function fakeNotifier() {
  const published = [];
  return {
    published,
    failWith: null,
    async publish(note) {
      if (this.failWith) throw this.failWith;
      published.push(note);
      return { messageId: `msg-${published.length}` };
    },
  };
}

let seq = 0;
function makeHandler(store = fakeStore(), photoStore = fakePhotoStore(), notifier = fakeNotifier()) {
  seq = 0;
  return createHandler({
    store,
    photoStore,
    notifier,
    secret: 'test-secret-value',
    managerSecret: 'manager-secret-value',
    now: () => '2026-12-25T00:00:00.000Z',
    newId: () => `req-${++seq}`,
  });
}

function event(method, path, { body, query, secret = 'test-secret-value', manager = false } = {}) {
  if (manager) secret = 'manager-secret-value';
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

async function lodged(handler) {
  await handler(event('POST', '/requests', { body: leak }));
  return 'req-1';
}

function patch(handler, id, body, opts = {}) {
  return handler(event('PATCH', `/requests/${id}/status`, {
    body,
    query: { buildingId: 'harbour-view' },
    manager: true,
    ...opts,
  }));
}

test('resident credential cannot change status; manager can triage', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  const denied = await patch(handler, id, { status: 'triaged' }, { manager: false });
  assert.equal(denied.statusCode, 403);

  const res = await patch(handler, id, {
    status: 'triaged',
    assignedTo: 'Harbour Plumbing',
    note: 'Plumber to attend, isolate water first',
  });
  assert.equal(res.statusCode, 200);
  const { request } = JSON.parse(res.body);
  assert.equal(request.status, 'triaged');
  assert.equal(request.assignedTo, 'Harbour Plumbing');
  assert.deepEqual(request.allowedTransitions, ['scheduled', 'cancelled']);
  assert.equal(request.history.length, 2);
  assert.equal(request.history[0].to, 'lodged');
  assert.equal(request.history[1].from, 'lodged');
  assert.equal(request.history[1].by, 'manager');
});

test('skipping steps and reopening a closed request are 409', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  const skip = await patch(handler, id, {
    status: 'completed',
    note: 'All fixed already',
  });
  assert.equal(skip.statusCode, 409);
  assert.deepEqual(JSON.parse(skip.body).allowedTransitions, ['triaged', 'cancelled']);

  await patch(handler, id, { status: 'cancelled', note: 'Resident fixed it' });
  const reopen = await patch(handler, id, { status: 'triaged' });
  assert.equal(reopen.statusCode, 409);
  assert.deepEqual(JSON.parse(reopen.body).allowedTransitions, []);
});

test('scheduling needs a future time; closing needs a note', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  await patch(handler, id, { status: 'triaged' });

  const noTime = await patch(handler, id, { status: 'scheduled' });
  assert.equal(noTime.statusCode, 400);
  const past = await patch(handler, id, {
    status: 'scheduled',
    scheduledFor: '2026-12-24T09:00:00.000Z',
  });
  assert.equal(past.statusCode, 400);

  const ok = await patch(handler, id, {
    status: 'scheduled',
    scheduledFor: '2026-12-27T09:00:00+11:00',
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).request.scheduledFor, '2026-12-26T22:00:00.000Z');

  await patch(handler, id, { status: 'in-progress' });
  const noNote = await patch(handler, id, { status: 'completed' });
  assert.equal(noNote.statusCode, 400);
});

test('full workflow completes, removes the guard, same fault can re-lodge', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  await patch(handler, id, { status: 'triaged' });
  await patch(handler, id, {
    status: 'scheduled',
    scheduledFor: '2026-12-27T09:00:00.000Z',
  });
  await patch(handler, id, { status: 'in-progress' });
  // Return visit: parts needed, back to scheduled, then finish.
  const revisit = await patch(handler, id, {
    status: 'scheduled',
    scheduledFor: '2026-12-28T09:00:00.000Z',
    note: 'Waiting on a replacement valve',
  });
  assert.equal(revisit.statusCode, 200);
  await patch(handler, id, { status: 'in-progress' });
  const done = await patch(handler, id, {
    status: 'completed',
    note: 'Replaced valve, tested, no further leak',
  });
  assert.equal(done.statusCode, 200);
  const { request } = JSON.parse(done.body);
  assert.equal(request.status, 'completed');
  assert.ok(request.completedAt);
  assert.equal(request.history.length, 7);

  const again = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(again.statusCode, 201);
  assert.equal(JSON.parse(again.body).request.requestId, 'req-2');
});

test('cancelling also re-opens the fingerprint', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  await patch(handler, id, { status: 'cancelled', note: 'Lodged twice by phone too' });
  const again = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(again.statusCode, 201);
});

test('stale expectedStatus is a 409, unknown or cross-building id is 404', async () => {
  const handler = makeHandler();
  const id = await lodged(handler);
  await patch(handler, id, { status: 'triaged' });
  const stale = await patch(handler, id, {
    status: 'scheduled',
    scheduledFor: '2026-12-27T09:00:00.000Z',
    expectedStatus: 'lodged',
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(JSON.parse(stale.body).currentStatus, 'triaged');

  const cross = await handler(event('PATCH', `/requests/${id}/status`, {
    body: { status: 'cancelled', note: 'Wrong building' },
    query: { buildingId: 'other-tower' },
    manager: true,
  }));
  assert.equal(cross.statusCode, 404);
  const noBuilding = await handler(event('PATCH', `/requests/${id}/status`, {
    body: { status: 'cancelled', note: 'No building' },
    manager: true,
  }));
  assert.equal(noBuilding.statusCode, 400);
});

// --- Day 3: photo slots ---

function makePhotoHandler() {
  const photoStore = fakePhotoStore();
  const handler = makeHandler(fakeStore(), photoStore);
  return { handler, photoStore };
}

async function lodge(handler) {
  const res = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(res.statusCode, 201);
  return JSON.parse(res.body).request;
}

async function slot(handler, requestId, body = { contentType: 'image/jpeg', sizeBytes: 1000 }) {
  return handler(
    event('POST', `/requests/${requestId}/photo-slots`, {
      body,
      query: { buildingId: 'harbour-view' },
    }),
  );
}

test('photo slot returns a presigned PUT for a server-chosen key', async () => {
  const { handler } = makePhotoHandler();
  const request = await lodge(handler);
  const res = await slot(handler, request.requestId);
  assert.equal(res.statusCode, 201);
  const body = JSON.parse(res.body);
  assert.equal(body.photo.status, 'pending');
  assert.equal(body.upload.method, 'PUT');
  assert.match(
    body.upload.url,
    /buildings\/harbour-view\/requests\/req-1\/req-2\.jpg/,
  );
  assert.equal(body.upload.headers['content-type'], 'image/jpeg');
  // Pending photos are not shown on the request.
  const got = await handler(
    event('GET', `/requests/${request.requestId}`, {
      query: { buildingId: 'harbour-view' },
    }),
  );
  assert.deepEqual(JSON.parse(got.body).request.photos, []);
});

test('photo slot validates type/size and 404s unknown requests', async () => {
  const { handler } = makePhotoHandler();
  const request = await lodge(handler);
  const bad = await slot(handler, request.requestId, {
    contentType: 'application/pdf',
    sizeBytes: 1000,
  });
  assert.equal(bad.statusCode, 400);
  const missing = await slot(handler, 'no-such-id');
  assert.equal(missing.statusCode, 404);
});

test('confirm before the upload lands is a retryable 409', async () => {
  const { handler } = makePhotoHandler();
  const request = await lodge(handler);
  const { photo } = JSON.parse((await slot(handler, request.requestId)).body);
  const res = await handler(
    event('POST', `/requests/${request.requestId}/photos/${photo.photoId}/confirm`, {
      query: { buildingId: 'harbour-view' },
    }),
  );
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).status, 'pending');
});

test('confirm verifies the landed object, then the photo is shown', async () => {
  const { handler, photoStore } = makePhotoHandler();
  const request = await lodge(handler);
  const slotBody = JSON.parse((await slot(handler, request.requestId)).body);
  const key = 'buildings/harbour-view/requests/req-1/req-2.jpg';
  photoStore.landed.set(key, { sizeBytes: 1000, contentType: 'image/jpeg' });
  const confirm = () =>
    handler(
      event(
        'POST',
        `/requests/${request.requestId}/photos/${slotBody.photo.photoId}/confirm`,
        { query: { buildingId: 'harbour-view' } },
      ),
    );
  const res = await confirm();
  assert.equal(res.statusCode, 200);
  const photos = JSON.parse(res.body).request.photos;
  assert.equal(photos.length, 1);
  assert.equal(photos[0].photoId, slotBody.photo.photoId);
  assert.equal(photos[0].key, undefined);
  // Idempotent: confirming again is still 200.
  assert.equal((await confirm()).statusCode, 200);
});

test('mismatched landed object is 422, removed, and never shown', async () => {
  const { handler, photoStore } = makePhotoHandler();
  const request = await lodge(handler);
  const slotBody = JSON.parse((await slot(handler, request.requestId)).body);
  const key = 'buildings/harbour-view/requests/req-1/req-2.jpg';
  photoStore.landed.set(key, { sizeBytes: 999999, contentType: 'image/jpeg' });
  const res = await handler(
    event(
      'POST',
      `/requests/${request.requestId}/photos/${slotBody.photo.photoId}/confirm`,
      { query: { buildingId: 'harbour-view' } },
    ),
  );
  assert.equal(res.statusCode, 422);
  assert.deepEqual(photoStore.removed, [key]);
  const got = await handler(
    event('GET', `/requests/${request.requestId}`, {
      query: { buildingId: 'harbour-view' },
    }),
  );
  assert.deepEqual(JSON.parse(got.body).request.photos, []);
});

test('download is manager-only and verified-only', async () => {
  const { handler, photoStore } = makePhotoHandler();
  const request = await lodge(handler);
  const slotBody = JSON.parse((await slot(handler, request.requestId)).body);
  const path = `/requests/${request.requestId}/photos/${slotBody.photo.photoId}/download`;
  const query = { buildingId: 'harbour-view' };
  // Pending: manager gets 409, resident gets 403.
  assert.equal(
    (await handler(event('GET', path, { query, manager: true }))).statusCode,
    409,
  );
  assert.equal((await handler(event('GET', path, { query }))).statusCode, 403);
  const key = 'buildings/harbour-view/requests/req-1/req-2.jpg';
  photoStore.landed.set(key, { sizeBytes: 1000, contentType: 'image/jpeg' });
  await handler(
    event(
      'POST',
      `/requests/${request.requestId}/photos/${slotBody.photo.photoId}/confirm`,
      { query },
    ),
  );
  const res = await handler(event('GET', path, { query, manager: true }));
  assert.equal(res.statusCode, 200);
  assert.match(JSON.parse(res.body).download.url, /sig=fake-get/);
});

test('photos cannot be added to a closed request; cap is enforced', async () => {
  const { handler } = makePhotoHandler();
  const request = await lodge(handler);
  for (let i = 0; i < 6; i += 1) {
    assert.equal((await slot(handler, request.requestId)).statusCode, 201);
  }
  assert.equal((await slot(handler, request.requestId)).statusCode, 409);

  const second = makePhotoHandler();
  const req2 = await lodge(second.handler);
  const cancel = await second.handler(
    event('PATCH', `/requests/${req2.requestId}/status`, {
      body: { status: 'cancelled', note: 'Resident fixed it themselves' },
      query: { buildingId: 'harbour-view' },
      manager: true,
    }),
  );
  assert.equal(cancel.statusCode, 200);
  assert.equal((await slot(second.handler, req2.requestId)).statusCode, 409);
});

// --- Day 4: notifications ---

test('urgent lodgement notifies immediately and says so on the response', async () => {
  const notifier = fakeNotifier();
  const handler = makeHandler(fakeStore(), fakePhotoStore(), notifier);
  const res = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(res.statusCode, 201);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.notification, {
    channel: 'immediate',
    status: 'sent',
    messageId: 'msg-1',
  });
  assert.equal(notifier.published.length, 1);
  assert.match(notifier.published[0].subject, /^\[URGENT\] /);
});

test('safety-flagged lodgement is labelled SAFETY', async () => {
  const notifier = fakeNotifier();
  const handler = makeHandler(fakeStore(), fakePhotoStore(), notifier);
  const res = await handler(event('POST', '/requests', {
    body: { ...leak, category: 'lift', unit: 'common', title: 'Lift stopped' },
  }));
  assert.equal(res.statusCode, 201);
  assert.match(notifier.published[0].subject, /^\[SAFETY\] /);
});

test('routine lodgement queues for the digest and publishes nothing', async () => {
  const notifier = fakeNotifier();
  const handler = makeHandler(fakeStore(), fakePhotoStore(), notifier);
  const res = await handler(event('POST', '/requests', {
    body: { ...leak, category: 'cleaning', title: 'Bins overflowing', urgency: 'low' },
  }));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(JSON.parse(res.body).notification, {
    channel: 'digest',
    status: 'queued',
  });
  assert.equal(notifier.published.length, 0);
});

test('a failed notification never fails the lodgement', async () => {
  const notifier = fakeNotifier();
  notifier.failWith = Object.assign(new Error('sns down'), { name: 'ThrottlingException' });
  const handler = makeHandler(fakeStore(), fakePhotoStore(), notifier);
  const res = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(JSON.parse(res.body).notification, {
    channel: 'immediate',
    status: 'failed',
  });
  // The request really is stored: lodging it again hits the duplicate guard.
  const again = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(again.statusCode, 409);
});

test('without a notifier, urgent lodgement reports not-configured', async () => {
  const handler = makeHandler(fakeStore(), fakePhotoStore(), null);
  const res = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(JSON.parse(res.body).notification, {
    channel: 'immediate',
    status: 'not-configured',
  });
});

test('a duplicate lodgement does not notify twice', async () => {
  const notifier = fakeNotifier();
  const handler = makeHandler(fakeStore(), fakePhotoStore(), notifier);
  await handler(event('POST', '/requests', { body: leak }));
  const dup = await handler(event('POST', '/requests', { body: leak }));
  assert.equal(dup.statusCode, 409);
  assert.equal(notifier.published.length, 1);
});

test('digest publishes one message for routine requests across buildings', async () => {
  const store = fakeStore();
  const notifier = fakeNotifier();
  const handler = makeHandler(store, fakePhotoStore(), notifier);
  // Handler clock is 2026-12-25T00:00:00Z; digest runs 12 hours later.
  await handler(event('POST', '/requests', {
    body: { ...leak, category: 'cleaning', title: 'Bins overflowing', urgency: 'low' },
  }));
  await handler(event('POST', '/requests', {
    body: { ...leak, buildingId: 'other-tower', category: 'lighting', title: 'Car park light out', urgency: 'normal' },
  }));
  await handler(event('POST', '/requests', { body: leak })); // urgent: immediate only
  assert.equal(notifier.published.length, 1);

  const digest = createDigestHandler({
    store,
    notifier,
    buildingIds: 'harbour-view, other-tower',
    now: () => '2026-12-25T12:00:00.000Z',
  });
  const result = await digest();
  assert.deepEqual(result, { sent: true, count: 2, messageId: 'msg-2' });
  assert.match(notifier.published[1].subject, /^\[Digest\] 2 routine/);
  assert.match(notifier.published[1].message, /Bins overflowing/);
  assert.match(notifier.published[1].message, /Car park light out/);
  assert.doesNotMatch(notifier.published[1].message, /Burst pipe/);
});

test('digest on a quiet day sends nothing; misconfiguration throws', async () => {
  const notifier = fakeNotifier();
  const quiet = createDigestHandler({
    store: fakeStore(),
    notifier,
    buildingIds: ['harbour-view'],
    now: () => '2026-12-25T12:00:00.000Z',
  });
  assert.deepEqual(await quiet(), { sent: false, count: 0 });
  assert.equal(notifier.published.length, 0);

  const noTopic = createDigestHandler({
    store: fakeStore(),
    notifier: null,
    buildingIds: ['harbour-view'],
  });
  await assert.rejects(() => noTopic(), /not configured/);
  const noBuildings = createDigestHandler({
    store: fakeStore(),
    notifier,
    buildingIds: '',
  });
  await assert.rejects(() => noBuildings(), /no digest building/);
});
