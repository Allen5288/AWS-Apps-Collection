'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { normaliseUploadRequest, toRecord, toPublicInvoice } = require('../src/invoices');
const {
  normaliseExtracted,
  parseMoneyToCents,
  parsePrintedDate,
  reconcile,
} = require('../src/extraction');
const { fieldsFromExpenseResponse } = require('../src/extractor');
const { createWorker } = require('../src/worker');
const { createProcessor } = require('../src/processor');
const { createMemoryStore } = require('../src/store');

// Day 4: extraction + reconciliation. The worker runs against the
// in-memory store and a fake extractor returning raw printed text, the
// same seam the deployed Textract adapter implements — no AWS account.

const SHA = crypto.createHash('sha256').update('invoice-bytes').digest('hex');

function recordFor(overrides = {}) {
  const invoice = normaliseUploadRequest({
    firmId: 'harbour-books',
    supplierName: 'Acme Office Supplies Pty Ltd',
    supplierAbn: '51 824 753 556',
    invoiceNumber: 'INV-1042',
    issueDate: '2026-12-15',
    dueDate: '2027-01-14',
    amountCents: 121000,
    gstCents: 11000,
    file: {
      fileName: 'invoice-1042.pdf',
      contentType: 'application/pdf',
      sizeBytes: 204800,
      sha256: SHA,
    },
    ...overrides,
  });
  return toRecord(invoice, { invoiceId: 'inv-1', receivedAt: '2026-12-23T00:00:00.000Z' });
}

function goodFields(overrides = {}) {
  const field = (text, confidence = 0.97) => ({ text, confidence });
  return {
    supplierName: field('ACME OFFICE SUPPLIES PTY. LTD.'),
    invoiceNumber: field('inv 1042'),
    supplierAbn: field('51 824 753 556'),
    issueDate: field('15/12/2026'),
    dueDate: field('14 Jan 2027'),
    amount: field('AUD $1,210.00'),
    gst: field('$110.00'),
    ...overrides,
  };
}

async function verifiedStore() {
  const store = createMemoryStore();
  const record = recordFor();
  await store.createInvoice(record);
  const queue = {
    jobs: [],
    async enqueue(job) {
      this.jobs.push(job);
    },
  };
  const processor = createProcessor({
    store,
    inspector: {
      async headObject() {
        return {
          sizeBytes: 204800,
          contentType: 'application/pdf',
          etag: '"abc123"',
          versionId: 'v1',
          checksumSha256: SHA,
          lastModified: '2026-12-23T00:01:00.000Z',
        };
      },
    },
    bucketName: 'invoice-bucket',
    queue,
    now: () => new Date('2026-12-23T00:02:00.000Z'),
  });
  const event = {
    Records: [
      {
        eventName: 'ObjectCreated:Put',
        s3: { bucket: { name: 'invoice-bucket' }, object: { key: record.objectKey } },
      },
    ],
  };
  return { store, record, queue, processor, event };
}

function jobMessage(job, messageId = 'msg-1') {
  return { messageId, body: JSON.stringify(job) };
}

test('money parses to integer cents without floats, or not at all', () => {
  assert.deepEqual(parseMoneyToCents('$1,210.00'), { cents: 121000, currency: null });
  assert.deepEqual(parseMoneyToCents('AUD 1,210.00'), { cents: 121000, currency: 'AUD' });
  assert.deepEqual(parseMoneyToCents('1210'), { cents: 121000, currency: null });
  assert.deepEqual(parseMoneyToCents('(45.50)'), { cents: -4550, currency: null });
  assert.equal(parseMoneyToCents('1.005'), null); // 3 decimals: do not guess
  assert.equal(parseMoneyToCents('about $50'), null);
  assert.equal(parseMoneyToCents(''), null);
});

test('printed dates parse day-first (AU) and reject impossible dates', () => {
  assert.equal(parsePrintedDate('15/12/2026'), '2026-12-15');
  assert.equal(parsePrintedDate('05/06/26'), '2026-06-05'); // day-first, documented
  assert.equal(parsePrintedDate('2026-12-15'), '2026-12-15');
  assert.equal(parsePrintedDate('15 Dec 2026'), '2026-12-15');
  assert.equal(parsePrintedDate('Dec 15, 2026'), '2026-12-15');
  assert.equal(parsePrintedDate('31/02/2026'), null);
  assert.equal(parsePrintedDate('next Friday'), null);
});

test('a file that says what was declared reconciles as matched', () => {
  const record = recordFor();
  const { status, checks, problems } = reconcile(record, normaliseExtracted(goodFields()));
  assert.equal(status, 'matched');
  assert.deepEqual(problems, []);
  assert.ok(checks.every((check) => check.outcome === 'match'));
});

test('one cent of disagreement is needs-review, never a silent pass', () => {
  const record = recordFor();
  const fields = goodFields({ amount: { text: '$1,210.01', confidence: 0.99 } });
  const { status, problems } = reconcile(record, normaliseExtracted(fields));
  assert.equal(status, 'needs-review');
  assert.match(problems[0], /amountCents/);
});

test('low confidence and missing required fields flag for review', () => {
  const record = recordFor();
  const fields = goodFields({ invoiceNumber: { text: 'INV-1042', confidence: 0.5 } });
  delete fields.issueDate;
  const { status, checks } = reconcile(record, normaliseExtracted(fields));
  assert.equal(status, 'needs-review');
  assert.equal(checks.find((c) => c.field === 'invoiceNumber').outcome, 'low-confidence');
  assert.equal(checks.find((c) => c.field === 'issueDate').outcome, 'missing');
});

test('a missing optional field is noted but does not block a match', () => {
  const record = recordFor();
  const fields = goodFields();
  delete fields.dueDate;
  delete fields.gst;
  const { status, checks } = reconcile(record, normaliseExtracted(fields));
  assert.equal(status, 'matched');
  assert.equal(checks.find((c) => c.field === 'dueDate').outcome, 'missing');
});

test('an extracted ABN that fails its checksum is a mismatch', () => {
  const record = recordFor();
  const fields = goodFields({ supplierAbn: { text: '51 824 753 557', confidence: 0.99 } });
  const { status, problems } = reconcile(record, normaliseExtracted(fields));
  assert.equal(status, 'needs-review');
  assert.match(problems.join(' '), /supplierAbn/);
});

test('Textract summary fields map to the seam, highest confidence wins', () => {
  const summary = (type, text, confidence) => ({
    Type: { Text: type },
    ValueDetection: { Text: text, Confidence: confidence },
  });
  const fields = fieldsFromExpenseResponse({
    ExpenseDocuments: [
      { SummaryFields: [summary('TOTAL', '$9.99', 40), summary('VENDOR_NAME', 'Acme', 95)] },
      {
        SummaryFields: [
          summary('TOTAL', '$1,210.00', 98),
          summary('INVOICE_RECEIPT_ID', 'INV-1042', 97),
          summary('SOMETHING_ELSE', 'ignored', 99),
        ],
      },
    ],
  });
  assert.deepEqual(fields.amount, { text: '$1,210.00', confidence: 0.98 });
  assert.deepEqual(fields.supplierName, { text: 'Acme', confidence: 0.95 });
  assert.equal(fields.invoiceNumber.text, 'INV-1042');
  assert.equal(Object.keys(fields).length, 3);
});

test('verified invoices are queued for extraction; duplicates re-queue', async () => {
  const { processor, queue, event, record } = await verifiedStore();
  const first = await processor(event);
  assert.equal(first.results[0].outcome, 'verified');
  assert.equal(first.results[0].extractionQueued, true);
  assert.equal(queue.jobs.length, 1);
  assert.equal(queue.jobs[0].invoiceId, record.invoiceId);
  assert.equal(queue.jobs[0].objectKey, record.objectKey);
  assert.ok(queue.jobs[0].landedId);

  // S3 re-delivery while still processing: enqueue again, because the
  // first enqueue may be what failed. The worker absorbs the duplicate.
  const second = await processor(event);
  assert.equal(second.results[0].outcome, 'duplicate');
  assert.equal(queue.jobs.length, 2);
});

test('worker stores a matched verdict and leaves the invoice processing', async () => {
  const { store, processor, queue, event } = await verifiedStore();
  await processor(event);
  let calls = 0;
  const worker = createWorker({
    store,
    extractor: {
      async extract() {
        calls += 1;
        return { provider: 'fake', fields: goodFields() };
      },
    },
    bucketName: 'invoice-bucket',
    now: () => new Date('2026-12-23T00:03:00.000Z'),
  });

  const result = await worker({ Records: [jobMessage(queue.jobs[0])] });
  assert.deepEqual(result.batchItemFailures, []);
  assert.equal(result.results[0].outcome, 'matched');

  const stored = store.get('inv-1');
  assert.equal(stored.status, 'processing'); // approval stays human
  assert.equal(stored.extraction.status, 'matched');
  assert.equal(stored.extraction.provider, 'fake');
  assert.equal(toPublicInvoice(stored).extraction.status, 'matched');

  // SQS re-delivery: acknowledged, no second extractor call, no overwrite.
  const again = await worker({ Records: [jobMessage(queue.jobs[0], 'msg-2')] });
  assert.equal(again.results[0].outcome, 'duplicate');
  assert.equal(calls, 1);
});

test('worker flags a mismatched file as needs-review with reasons', async () => {
  const { store, processor, queue, event } = await verifiedStore();
  await processor(event);
  const worker = createWorker({
    store,
    extractor: {
      async extract() {
        return {
          provider: 'fake',
          fields: goodFields({ amount: { text: '$2,420.00', confidence: 0.98 } }),
        };
      },
    },
    bucketName: 'invoice-bucket',
  });
  const result = await worker({ Records: [jobMessage(queue.jobs[0])] });
  assert.equal(result.results[0].outcome, 'needs-review');
  assert.match(result.results[0].problems.join(' '), /amountCents/);
  assert.equal(store.get('inv-1').status, 'processing');
  assert.equal(store.get('inv-1').extraction.status, 'needs-review');
});

test('extractor failure and malformed jobs are batch item failures', async () => {
  const { store, processor, queue, event } = await verifiedStore();
  await processor(event);
  const worker = createWorker({
    store,
    extractor: {
      async extract() {
        throw new Error('document service unavailable');
      },
    },
    bucketName: 'invoice-bucket',
  });
  const result = await worker({
    Records: [jobMessage(queue.jobs[0], 'msg-1'), { messageId: 'msg-2', body: 'not json' }],
  });
  assert.deepEqual(result.batchItemFailures, [
    { itemIdentifier: 'msg-1' },
    { itemIdentifier: 'msg-2' },
  ]);
  assert.equal(store.get('inv-1').extraction, undefined);
});

test('jobs for unknown or unverified invoices are acknowledged, not retried', async () => {
  const store = createMemoryStore();
  const record = recordFor();
  await store.createInvoice(record); // received, never verified
  let calls = 0;
  const worker = createWorker({
    store,
    extractor: {
      async extract() {
        calls += 1;
        return { provider: 'fake', fields: goodFields() };
      },
    },
    bucketName: 'invoice-bucket',
  });
  const result = await worker({
    Records: [
      jobMessage(
        { firmId: 'harbour-books', invoiceId: 'inv-1', objectKey: record.objectKey, landedId: 'x' },
        'msg-1'
      ),
      jobMessage(
        {
          firmId: 'harbour-books',
          invoiceId: 'inv-404',
          objectKey: 'firms/harbour-books/invoices/2026/12/inv-404/invoice.pdf',
          landedId: 'x',
        },
        'msg-2'
      ),
    ],
  });
  assert.deepEqual(result.batchItemFailures, []);
  assert.equal(result.results[0].reason, 'not-verified');
  assert.equal(result.results[1].reason, 'unknown-invoice');
  assert.equal(calls, 0);
});
