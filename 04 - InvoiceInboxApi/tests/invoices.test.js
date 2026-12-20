'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ValidationError,
  canTransition,
  duplicateFingerprint,
  isValidAbn,
  normaliseUploadRequest,
  objectKeyFor,
  toRecord,
} = require('../src/invoices');

function validRequest() {
  return {
    firmId: 'harbour-books',
    supplierName: 'Acme Office Supplies Pty Ltd',
    supplierAbn: '51 824 753 556',
    invoiceNumber: 'INV-1042',
    issueDate: '2026-12-15',
    dueDate: '2027-01-14',
    amountCents: 121000,
    gstCents: 11000,
    currency: 'AUD',
    file: { fileName: 'Acme invoice 1042.pdf', contentType: 'application/pdf', sizeBytes: 204800 },
  };
}

test('normalises a valid request and strips ABN spacing', () => {
  const invoice = normaliseUploadRequest(validRequest());
  assert.equal(invoice.supplierAbn, '51824753556');
  assert.equal(invoice.amountCents, 121000);
  assert.equal(invoice.file.contentType, 'application/pdf');
});

test('defaults currency to AUD and drops unknown fields', () => {
  const raw = validRequest();
  delete raw.currency;
  raw.unexpected = 'smuggled';
  raw.file.discount = 999;
  const invoice = normaliseUploadRequest(raw);
  assert.equal(invoice.currency, 'AUD');
  assert.equal('unexpected' in invoice, false);
  assert.equal('discount' in invoice.file, false);
});

test('ABN checksum accepts a valid ABN and rejects a mistyped one', () => {
  assert.equal(isValidAbn('51 824 753 556'), true);
  assert.equal(isValidAbn('51824753557'), false);
  assert.equal(isValidAbn('123'), false);
  const raw = validRequest();
  raw.supplierAbn = '51 824 753 557';
  assert.throws(() => normaliseUploadRequest(raw), /supplierAbn/);
});

test('rejects float money, zero amount and GST above the total', () => {
  const floatMoney = validRequest();
  floatMoney.amountCents = 1210.5;
  assert.throws(() => normaliseUploadRequest(floatMoney), ValidationError);

  const zero = validRequest();
  zero.amountCents = 0;
  assert.throws(() => normaliseUploadRequest(zero), /amountCents/);

  const gst = validRequest();
  gst.gstCents = 121001;
  assert.throws(() => normaliseUploadRequest(gst), /gstCents/);
});

test('rejects impossible dates and a due date before the issue date', () => {
  const impossible = validRequest();
  impossible.issueDate = '2026-02-31';
  assert.throws(() => normaliseUploadRequest(impossible), /issueDate/);

  const backwards = validRequest();
  backwards.dueDate = '2026-12-01';
  assert.throws(() => normaliseUploadRequest(backwards), /dueDate/);
});

test('rejects path-like file names, wrong types and oversized files', () => {
  const path = validRequest();
  path.file.fileName = '../secret.pdf';
  assert.throws(() => normaliseUploadRequest(path), /fileName/);

  const mismatch = validRequest();
  mismatch.file.contentType = 'image/png';
  assert.throws(() => normaliseUploadRequest(mismatch), /contentType/);

  const exe = validRequest();
  exe.file = { fileName: 'invoice.exe', contentType: 'application/octet-stream', sizeBytes: 10 };
  assert.throws(() => normaliseUploadRequest(exe), /fileName/);

  const huge = validRequest();
  huge.file.sizeBytes = 11 * 1024 * 1024;
  assert.throws(() => normaliseUploadRequest(huge), /sizeBytes/);
});

test('rejects "#" or "/" in firmId so keys cannot be forged', () => {
  const raw = validRequest();
  raw.firmId = 'FIRM#other-firm';
  assert.throws(() => normaliseUploadRequest(raw), /firmId/);
});

test('duplicate fingerprint ignores formatting but not identity', () => {
  const a = normaliseUploadRequest(validRequest());
  const reformatted = validRequest();
  reformatted.supplierName = '  acme office supplies pty. ltd. ';
  reformatted.invoiceNumber = 'inv 1042';
  const b = normaliseUploadRequest(reformatted);
  assert.equal(duplicateFingerprint(a), duplicateFingerprint(b));

  const differentAmount = validRequest();
  differentAmount.amountCents = 121001;
  assert.notEqual(
    duplicateFingerprint(a),
    duplicateFingerprint(normaliseUploadRequest(differentAmount))
  );

  const differentNumber = validRequest();
  differentNumber.invoiceNumber = 'INV-1043';
  assert.notEqual(
    duplicateFingerprint(a),
    duplicateFingerprint(normaliseUploadRequest(differentNumber))
  );
});

test('object key is firm-scoped, dated and filename-safe', () => {
  const invoice = normaliseUploadRequest(validRequest());
  assert.equal(
    objectKeyFor(invoice, 'inv-abc'),
    'firms/harbour-books/invoices/2026/12/inv-abc/Acme-invoice-1042.pdf'
  );
});

test('status flow is forward-only with terminal approved/rejected', () => {
  assert.equal(canTransition('received', 'processing'), true);
  assert.equal(canTransition('processing', 'approved'), true);
  assert.equal(canTransition('processing', 'rejected'), true);
  assert.equal(canTransition('approved', 'processing'), false);
  assert.equal(canTransition('rejected', 'received'), false);
  assert.equal(canTransition('received', 'approved'), false);
  assert.equal(canTransition('received', 'received'), false);
  assert.equal(canTransition('nope', 'processing'), false);
});

test('a new record starts as received with its fingerprint and key', () => {
  const invoice = normaliseUploadRequest(validRequest());
  const record = toRecord(invoice, {
    invoiceId: 'inv-abc',
    receivedAt: '2026-12-20T00:00:00.000Z',
  });
  assert.equal(record.status, 'received');
  assert.equal(record.duplicateFingerprint, duplicateFingerprint(invoice));
  assert.match(record.objectKey, /^firms\/harbour-books\//);
});

// --- Day 2: list query, cursor, transition request ------------------------

const {
  allowedFrom,
  applyTransition,
  decodeCursor,
  encodeCursor,
  normaliseListQuery,
  normaliseTransitionRequest,
} = require('../src/invoices');

test('list query defaults and bounds', () => {
  assert.deepEqual(normaliseListQuery({ firmId: 'harbour-books' }), {
    firmId: 'harbour-books',
    status: null,
    limit: 25,
    after: null,
  });
  assert.equal(normaliseListQuery({ firmId: 'f', status: 'received', limit: '100' }).limit, 100);
  assert.throws(() => normaliseListQuery({}), /firmId/);
  assert.throws(() => normaliseListQuery({ firmId: 'f', status: 'paid' }), /status/);
  assert.throws(() => normaliseListQuery({ firmId: 'f', limit: '1.5' }), /limit/);
});

test('cursor round-trips and rejects tampered values', () => {
  assert.equal(decodeCursor(encodeCursor('inv-042')), 'inv-042');
  assert.equal(decodeCursor(undefined), null);
  assert.throws(() => decodeCursor('%%'), /cursor/);
  const wrongVersion = Buffer.from(JSON.stringify({ v: 2, after: 'inv-1' })).toString('base64url');
  assert.throws(() => decodeCursor(wrongVersion), /cursor/);
});

test('transition request: rejection needs a reason, actor/reason are trimmed', () => {
  assert.throws(
    () => normaliseTransitionRequest({ firmId: 'f', to: 'rejected' }),
    /reason is required/
  );
  assert.deepEqual(
    normaliseTransitionRequest({
      firmId: 'f',
      to: 'rejected',
      reason: '  duplicate of INV-9  ',
      actor: ' sam ',
    }),
    { firmId: 'f', to: 'rejected', reason: 'duplicate of INV-9', actor: 'sam' }
  );
  assert.throws(() => normaliseTransitionRequest({ firmId: 'f', to: 'paid' }), /to must be/);
});

test('allowedFrom mirrors the transition table; applyTransition appends history', () => {
  assert.deepEqual(allowedFrom('processing'), ['received']);
  assert.deepEqual(allowedFrom('approved'), ['processing']);
  assert.deepEqual(allowedFrom('rejected'), ['received', 'processing']);
  assert.deepEqual(allowedFrom('received'), []);

  const record = toRecord(normaliseUploadRequest(validRequest()), {
    invoiceId: 'inv-abc',
    receivedAt: '2026-12-20T00:00:00.000Z',
  });
  const moved = applyTransition(record, {
    to: 'processing',
    at: '2026-12-21T00:00:00.000Z',
    actor: 'sam',
    reason: null,
  });
  assert.equal(moved.status, 'processing');
  assert.equal(moved.updatedAt, '2026-12-21T00:00:00.000Z');
  assert.deepEqual(
    moved.statusHistory.map((entry) => entry.to),
    ['received', 'processing']
  );
  // The original record is untouched: transitions build a new record.
  assert.equal(record.status, 'received');
  assert.equal(record.statusHistory.length, 1);
});
