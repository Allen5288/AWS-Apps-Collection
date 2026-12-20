'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/handler');
const { createMemoryStore } = require('../src/store');

const SECRET = 'test-secret';

function validBody(overrides = {}) {
  return {
    firmId: 'harbour-books',
    supplierName: 'Acme Office Supplies Pty Ltd',
    invoiceNumber: 'INV-1042',
    issueDate: '2026-12-15',
    amountCents: 121000,
    gstCents: 11000,
    file: { fileName: 'invoice-1042.pdf', contentType: 'application/pdf', sizeBytes: 204800 },
    ...overrides,
  };
}

function makeHandler() {
  let counter = 0;
  let tick = 0;
  const handler = createHandler({
    store: createMemoryStore(),
    uploader: {
      async createUpload(args) {
        return {
          url: `https://example.invalid/${args.key}?signed=1`,
          method: 'PUT',
          headers: { 'content-type': args.contentType },
        };
      },
    },
    inboxSecret: SECRET,
    now: () => new Date(Date.UTC(2026, 11, 21, 1, tick++)),
    idGen: () => `inv-${String(++counter).padStart(3, '0')}`,
  });
  return handler;
}

function call(handler, method, path, { query, body, headers } = {}) {
  const segments = path.split('/').filter(Boolean);
  return handler({
    headers: headers || { 'x-inbox-secret': SECRET },
    requestContext: { http: { method, path } },
    pathParameters: segments[1] ? { invoiceId: segments[1] } : undefined,
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function seed(handler, count, overrides = {}) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const res = await call(handler, 'POST', '/upload-slots', {
      body: validBody({
        invoiceNumber: `INV-${2000 + i}`,
        amountCents: 100000 + i,
        ...overrides,
      }),
    });
    assert.equal(res.statusCode, 201);
    ids.push(JSON.parse(res.body).invoice.invoiceId);
  }
  return ids;
}

test('lists a firm invoices with cursor pagination and no repeats', async () => {
  const handler = makeHandler();
  const ids = await seed(handler, 5);
  await seed(handler, 2, { firmId: 'other-firm', invoiceNumber: 'INV-9000' });

  const seen = [];
  let cursor;
  do {
    const res = await call(handler, 'GET', '/invoices', {
      query: { firmId: 'harbour-books', limit: '2', ...(cursor ? { cursor } : {}) },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    seen.push(...body.invoices.map((invoice) => invoice.invoiceId));
    cursor = body.nextCursor;
  } while (cursor);

  assert.deepEqual(seen, ids);
});

test('status filter pages can be short; following the cursor finds every match', async () => {
  const handler = makeHandler();
  const ids = await seed(handler, 4);
  // Move the last invoice on; the first pages evaluate non-matching rows.
  const move = await call(handler, 'POST', `/invoices/${ids[3]}/status`, {
    body: { firmId: 'harbour-books', to: 'processing', actor: 'sam' },
  });
  assert.equal(move.statusCode, 200);

  const found = [];
  let cursor;
  let pages = 0;
  do {
    const res = await call(handler, 'GET', '/invoices', {
      query: {
        firmId: 'harbour-books',
        status: 'processing',
        limit: '2',
        ...(cursor ? { cursor } : {}),
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    found.push(...body.invoices.map((invoice) => invoice.invoiceId));
    cursor = body.nextCursor;
    pages++;
  } while (cursor);

  assert.deepEqual(found, [ids[3]]);
  assert.equal(pages, 2); // first page evaluated 2 received rows, returned none
});

test('list validation: firmId required, known status, bounded limit, real cursor', async () => {
  const handler = makeHandler();
  const cases = [
    [{}, /firmId/],
    [{ firmId: 'harbour-books', status: 'paid' }, /status/],
    [{ firmId: 'harbour-books', limit: '0' }, /limit/],
    [{ firmId: 'harbour-books', limit: '101' }, /limit/],
    [{ firmId: 'harbour-books', limit: 'two' }, /limit/],
    [{ firmId: 'harbour-books', cursor: 'not-a-cursor!!' }, /cursor/],
  ];
  for (const [query, pattern] of cases) {
    const res = await call(handler, 'GET', '/invoices', { query });
    assert.equal(res.statusCode, 400, JSON.stringify(query));
    assert.match(JSON.parse(res.body).error, pattern);
  }
});

test('gets one invoice; unknown and cross-firm ids are both 404', async () => {
  const handler = makeHandler();
  const [id] = await seed(handler, 1);

  const ok = await call(handler, 'GET', `/invoices/${id}`, {
    query: { firmId: 'harbour-books' },
  });
  assert.equal(ok.statusCode, 200);
  const invoice = JSON.parse(ok.body).invoice;
  assert.equal(invoice.invoiceId, id);
  assert.equal(invoice.status, 'received');
  assert.equal('duplicateFingerprint' in invoice, false);

  const missing = await call(handler, 'GET', '/invoices/inv-999', {
    query: { firmId: 'harbour-books' },
  });
  assert.equal(missing.statusCode, 404);

  const crossFirm = await call(handler, 'GET', `/invoices/${id}`, {
    query: { firmId: 'other-firm' },
  });
  assert.equal(crossFirm.statusCode, 404);
  assert.equal(JSON.parse(crossFirm.body).error, JSON.parse(missing.body).error);
});

test('status moves follow the guarded flow and append history', async () => {
  const handler = makeHandler();
  const [id] = await seed(handler, 1);

  const processing = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'processing', actor: 'sam' },
  });
  assert.equal(processing.statusCode, 200);
  assert.equal(JSON.parse(processing.body).invoice.status, 'processing');

  const approved = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'approved', actor: 'lee' },
  });
  assert.equal(approved.statusCode, 200);
  const invoice = JSON.parse(approved.body).invoice;
  assert.equal(invoice.status, 'approved');
  assert.deepEqual(
    invoice.statusHistory.map((entry) => entry.to),
    ['received', 'processing', 'approved']
  );
  assert.equal(invoice.statusHistory[2].actor, 'lee');
  assert.ok(invoice.updatedAt > invoice.receivedAt);
});

test('skipping a stage, going backwards and leaving a terminal state are 409', async () => {
  const handler = makeHandler();
  const [id] = await seed(handler, 1);

  const skip = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'approved' },
  });
  assert.equal(skip.statusCode, 409);
  const skipBody = JSON.parse(skip.body);
  assert.equal(skipBody.currentStatus, 'received');
  assert.deepEqual(skipBody.allowedTransitions, ['processing', 'rejected']);

  const same = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'received' },
  });
  assert.equal(same.statusCode, 409);

  await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'rejected', reason: 'wrong ABN on the invoice' },
  });
  const resurrect = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'processing' },
  });
  assert.equal(resurrect.statusCode, 409);
  assert.deepEqual(JSON.parse(resurrect.body).allowedTransitions, []);
});

test('rejecting requires a reason; unknown status is 400, not 409', async () => {
  const handler = makeHandler();
  const [id] = await seed(handler, 1);

  const noReason = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'rejected' },
  });
  assert.equal(noReason.statusCode, 400);
  assert.match(JSON.parse(noReason.body).error, /reason/);

  const nonsense = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'harbour-books', to: 'paid' },
  });
  assert.equal(nonsense.statusCode, 400);
  assert.match(JSON.parse(nonsense.body).error, /to must be one of/);
});

test('status move on an unknown or cross-firm invoice is 404', async () => {
  const handler = makeHandler();
  const [id] = await seed(handler, 1);

  const missing = await call(handler, 'POST', '/invoices/inv-999/status', {
    body: { firmId: 'harbour-books', to: 'processing' },
  });
  assert.equal(missing.statusCode, 404);

  const crossFirm = await call(handler, 'POST', `/invoices/${id}/status`, {
    body: { firmId: 'other-firm', to: 'processing' },
  });
  assert.equal(crossFirm.statusCode, 404);
});

test('read routes still require the secret, and unknown routes are 404/405', async () => {
  const handler = makeHandler();
  const unauthenticated = await call(handler, 'GET', '/invoices', {
    query: { firmId: 'harbour-books' },
    headers: {},
  });
  assert.equal(unauthenticated.statusCode, 401);

  const unknown = await call(handler, 'GET', '/suppliers', { query: {} });
  assert.equal(unknown.statusCode, 404);

  const wrongMethod = await call(handler, 'DELETE', '/invoices', {
    query: { firmId: 'harbour-books' },
  });
  assert.equal(wrongMethod.statusCode, 405);
});
