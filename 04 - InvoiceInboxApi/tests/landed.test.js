'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { normaliseUploadRequest, toRecord } = require('../src/invoices');
const { decodeEventKey, parseObjectKey, verifyLandedFile } = require('../src/landed');
const { createProcessor } = require('../src/processor');
const { createMemoryStore } = require('../src/store');

// Day 3: landed-file verification. The processor is exercised against
// the in-memory store and a fake inspector, exactly as the HTTP handler
// is exercised against a fake uploader — no AWS account involved.

const SHA = crypto.createHash('sha256').update('invoice-bytes').digest('hex');

function recordFor(fileOverrides = {}, invoiceId = 'inv-1', invoiceNumber = 'INV-1042') {
  const invoice = normaliseUploadRequest({
    firmId: 'harbour-books',
    supplierName: 'Acme Office Supplies Pty Ltd',
    invoiceNumber,
    issueDate: '2026-12-15',
    amountCents: 121000,
    file: {
      fileName: 'invoice-1042.pdf',
      contentType: 'application/pdf',
      sizeBytes: 204800,
      sha256: SHA,
      ...fileOverrides,
    },
  });
  return toRecord(invoice, { invoiceId, receivedAt: '2026-12-22T00:00:00.000Z' });
}

function goodHead(overrides = {}) {
  return {
    sizeBytes: 204800,
    contentType: 'application/pdf',
    etag: '"abc123"',
    versionId: 'v1',
    checksumSha256: SHA,
    ...overrides,
  };
}

function s3Event(key, bucket = 'invoice-bucket') {
  return {
    Records: [
      {
        eventName: 'ObjectCreated:Put',
        s3: { bucket: { name: bucket }, object: { key } },
      },
    ],
  };
}

async function setup({ head = goodHead(), record = recordFor() } = {}) {
  const store = createMemoryStore();
  await store.createInvoice(record);
  const processor = createProcessor({
    store,
    inspector: { async headObject() { return head; } },
    bucketName: 'invoice-bucket',
    now: () => new Date('2026-12-22T01:00:00.000Z'),
  });
  return { store, processor, record };
}

test('object keys parse back to firm and invoice; other keys do not', () => {
  const record = recordFor();
  assert.deepEqual(parseObjectKey(record.objectKey), {
    firmId: 'harbour-books',
    year: '2026',
    month: '12',
    invoiceId: 'inv-1',
    fileName: 'invoice-1042.pdf',
  });
  assert.equal(parseObjectKey('firms/harbour-books/other.pdf'), null);
  assert.equal(parseObjectKey('public/invoice.pdf'), null);
  // S3 event keys are URL-encoded, with + for a space.
  assert.equal(decodeEventKey('firms/a/invoices/2026/12/i/my+invoice%20.pdf'),
    'firms/a/invoices/2026/12/i/my invoice .pdf');
  assert.equal(decodeEventKey('%E0%A4%A'), null);
});

test('verifyLandedFile accepts an exact match and reports every mismatch', () => {
  const record = recordFor();
  const good = verifyLandedFile(record, goodHead());
  assert.equal(good.ok, true);
  assert.deepEqual(good.mismatches, []);
  assert.equal(good.verification.landedId, 'version:v1');
  assert.equal(good.verification.checksumChecked, true);

  const bad = verifyLandedFile(record, goodHead({
    sizeBytes: 12,
    contentType: 'image/png; charset=binary',
    checksumSha256: '0'.repeat(64),
  }));
  assert.equal(bad.ok, false);
  assert.equal(bad.mismatches.length, 3);
  assert.match(bad.mismatches.join(' '), /12 bytes, upload slot declared 204800/);
  assert.match(bad.mismatches.join(' '), /content type is image\/png/);
  assert.match(bad.mismatches.join(' '), /SHA-256 does not match/);
});

test('a declared checksum S3 cannot report is unverifiable, not waved through', () => {
  const record = recordFor();
  const result = verifyLandedFile(record, goodHead({ checksumSha256: null }));
  assert.equal(result.ok, false);
  assert.match(result.mismatches[0], /declared a SHA-256 but the landed file reports none/);

  // No checksum declared: size and type still gate processing, and the
  // observed checksum is recorded without being compared.
  const noSha = recordFor({ sha256: undefined });
  const ok = verifyLandedFile(noSha, goodHead({ checksumSha256: 'f'.repeat(64) }));
  assert.equal(ok.ok, true);
  assert.equal(ok.verification.checksumChecked, false);
  assert.equal(ok.verification.checksumSha256, 'f'.repeat(64));
});

test('a verified landed file moves received -> processing with history', async () => {
  const { store, processor, record } = await setup();
  const { results } = await processor(s3Event(record.objectKey));
  assert.deepEqual(results.map((r) => r.outcome), ['verified']);

  const stored = store.get('inv-1');
  assert.equal(stored.status, 'processing');
  assert.equal(stored.verification.ok, true);
  assert.equal(stored.verification.landedId, 'version:v1');
  assert.equal(stored.updatedAt, '2026-12-22T01:00:00.000Z');
  assert.deepEqual(stored.statusHistory.map((e) => e.to), ['received', 'processing']);
  assert.equal(stored.statusHistory[1].actor, 'landed-file-check');
});

test('a mismatched landed file is rejected with every reason, never processed', async () => {
  const { store, processor, record } = await setup({
    head: goodHead({ sizeBytes: 999, contentType: 'text/html' }),
  });
  const { results } = await processor(s3Event(record.objectKey));
  assert.deepEqual(results.map((r) => r.outcome), ['rejected']);
  assert.equal(results[0].mismatches.length, 2);

  const stored = store.get('inv-1');
  assert.equal(stored.status, 'rejected');
  assert.equal(stored.verification.ok, false);
  assert.match(stored.statusHistory[1].reason, /failed verification/);
  assert.match(stored.statusHistory[1].reason, /999 bytes/);
});

test('re-delivery of the same object version is a duplicate, not a second move', async () => {
  const { store, processor, record } = await setup();
  await processor(s3Event(record.objectKey));
  const again = await processor(s3Event(record.objectKey));
  assert.deepEqual(again.results.map((r) => r.outcome), ['duplicate']);
  assert.equal(again.results[0].status, 'processing');
  // No second history entry was appended.
  assert.equal(store.get('inv-1').statusHistory.length, 2);
});

test('a different version landing after the decision changes nothing', async () => {
  const store = createMemoryStore();
  const record = recordFor();
  await store.createInvoice(record);
  let head = goodHead();
  const processor = createProcessor({
    store,
    inspector: { async headObject() { return head; } },
    bucketName: 'invoice-bucket',
    now: () => new Date('2026-12-22T01:00:00.000Z'),
  });
  await processor(s3Event(record.objectKey));
  // Supplier PUTs again to the same key (new version, wrong size):
  // the verified first version stays the one on record.
  head = goodHead({ versionId: 'v2', sizeBytes: 1 });
  const second = await processor(s3Event(record.objectKey));
  assert.deepEqual(second.results.map((r) => r.outcome), ['already-moved']);
  const stored = store.get('inv-1');
  assert.equal(stored.status, 'processing');
  assert.equal(stored.verification.versionId, 'v1');
  assert.equal(stored.statusHistory.length, 2);
});

test('stray keys, unknown invoices and other buckets are ignored, not errors', async () => {
  const { store, processor, record } = await setup();
  const stray = record.objectKey.replace('invoice-1042.pdf', 'something-else.pdf');
  const unknown = record.objectKey.replace('inv-1', 'inv-unknown');
  const { results } = await processor({
    Records: [
      ...s3Event('firms/harbour-books/readme.txt').Records,
      ...s3Event(stray).Records,
      ...s3Event(unknown).Records,
      ...s3Event(record.objectKey, 'someone-elses-bucket').Records,
    ],
  });
  assert.deepEqual(results.map((r) => r.outcome),
    ['ignored', 'ignored', 'ignored', 'ignored']);
  assert.deepEqual(results.map((r) => r.reason),
    ['not-an-invoice-key', 'not-the-slot-key', 'unknown-invoice', 'other-bucket']);
  assert.equal(store.get('inv-1').status, 'received');
});

test('a reviewer who moved first wins; verification does not override them', async () => {
  const { store, processor, record } = await setup();
  await store.transitionInvoice({
    firmId: 'harbour-books', invoiceId: 'inv-1', to: 'rejected',
    at: '2026-12-22T00:30:00.000Z', actor: 'sam', reason: 'duplicate of INV-1041',
  });
  const { results } = await processor(s3Event(record.objectKey));
  assert.deepEqual(results.map((r) => r.outcome), ['already-moved']);
  assert.equal(results[0].status, 'rejected');
  assert.equal(store.get('inv-1').verification, undefined);
});

test('a transient inspector failure throws for retry after the batch runs', async () => {
  const store = createMemoryStore();
  const first = recordFor({}, 'inv-1');
  const second = recordFor({}, 'inv-2', 'INV-1043');
  await store.createInvoice(first);
  await store.createInvoice(second);
  const processor = createProcessor({
    store,
    inspector: {
      async headObject(key) {
        if (key.includes('inv-2')) throw new Error('S3 throttled');
        return goodHead();
      },
    },
    bucketName: 'invoice-bucket',
    now: () => new Date('2026-12-22T01:00:00.000Z'),
  });
  await assert.rejects(
    processor({ Records: [...s3Event(first.objectKey).Records, ...s3Event(second.objectKey).Records] }),
    /retrying the event is safe/
  );
  // The good record still landed; on retry it reports as a duplicate.
  assert.equal(store.get('inv-1').status, 'processing');
  assert.equal(store.get('inv-2').status, 'received');
});
