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

function makeHandler(overrides = {}) {
  const uploads = [];
  let counter = 0;
  const handler = createHandler({
    store: overrides.store || createMemoryStore(),
    uploader: overrides.uploader || {
      async createUpload(args) {
        uploads.push(args);
        return {
          url: `https://example.invalid/${args.key}?signed=1`,
          method: 'PUT',
          headers: { 'content-type': args.contentType },
        };
      },
    },
    inboxSecret: 'inboxSecret' in overrides ? overrides.inboxSecret : SECRET,
    now: () => new Date('2026-12-20T01:00:00.000Z'),
    idGen: () => `inv-${++counter}`,
  });
  return { handler, uploads };
}

function event(body, headers = { 'x-inbox-secret': SECRET }) {
  return {
    headers,
    requestContext: { http: { method: 'POST', path: '/upload-slots' } },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

test('creates a received invoice and a presigned-style upload slot', async () => {
  const { handler, uploads } = makeHandler();
  const res = await handler(event(validBody()));
  assert.equal(res.statusCode, 201);
  const body = JSON.parse(res.body);
  assert.equal(body.invoice.status, 'received');
  assert.equal(body.invoice.invoiceId, 'inv-1');
  assert.equal(body.upload.method, 'PUT');
  assert.equal(body.upload.expiresInSeconds, 900);
  assert.match(body.upload.objectKey, /^firms\/harbour-books\/invoices\/2026\/12\/inv-1\//);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].key, body.upload.objectKey);
  // Storage internals never leak into the response.
  assert.equal('duplicateFingerprint' in body.invoice, false);
});

test('the same supplier invoice twice is a 409 naming the first record', async () => {
  const { handler } = makeHandler();
  const first = await handler(event(validBody()));
  assert.equal(first.statusCode, 201);

  const second = await handler(
    event(validBody({ supplierName: 'acme office supplies pty. ltd.', invoiceNumber: 'inv 1042' }))
  );
  assert.equal(second.statusCode, 409);
  assert.equal(JSON.parse(second.body).existingInvoiceId, 'inv-1');
});

test('a different amount from the same supplier is not a duplicate', async () => {
  const { handler } = makeHandler();
  assert.equal((await handler(event(validBody()))).statusCode, 201);
  const res = await handler(event(validBody({ amountCents: 99000, gstCents: 9000 })));
  assert.equal(res.statusCode, 201);
});

test('the same invoice under a different firm is not a duplicate', async () => {
  const { handler } = makeHandler();
  assert.equal((await handler(event(validBody()))).statusCode, 201);
  const res = await handler(event(validBody({ firmId: 'other-firm' })));
  assert.equal(res.statusCode, 201);
});

test('missing or wrong secret is 401, and an unconfigured secret fails closed', async () => {
  const { handler } = makeHandler();
  assert.equal((await handler(event(validBody(), {}))).statusCode, 401);
  assert.equal(
    (await handler(event(validBody(), { 'x-inbox-secret': 'wrong' }))).statusCode,
    401
  );
  const { handler: unconfigured } = makeHandler({ inboxSecret: undefined });
  assert.equal((await unconfigured(event(validBody()))).statusCode, 401);
});

test('invalid JSON and invalid metadata are 400 with a field message', async () => {
  const { handler } = makeHandler();
  assert.equal((await handler(event('{not json'))).statusCode, 400);
  const res = await handler(event(validBody({ amountCents: -5 })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /amountCents/);
});

test('a store failure is a retryable 500, not a lost invoice', async () => {
  const { handler } = makeHandler({
    store: {
      async createInvoice() {
        throw new Error('boom');
      },
    },
  });
  const res = await handler(event(validBody()));
  assert.equal(res.statusCode, 500);
  assert.match(JSON.parse(res.body).error, /retry/);
});

test('an uploader failure still reports the recorded invoice id', async () => {
  const { handler } = makeHandler({
    uploader: {
      async createUpload() {
        throw new Error('boom');
      },
    },
  });
  const res = await handler(event(validBody()));
  assert.equal(res.statusCode, 500);
  assert.equal(JSON.parse(res.body).invoiceId, 'inv-1');
});
