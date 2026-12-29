'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDateOnly,
  daysUntilExpiry,
  bucketFor,
  validateCreateCertificate,
  toPublicCertificate,
  compareByExpiry,
} = require('../src/certificates');

const TODAY = '2026-12-30';

function valid(overrides = {}) {
  return {
    businessId: 'sparkies-r-us',
    holderType: 'person',
    holderName: 'Jamie Lee',
    certificateType: 'trade-licence',
    expiresOn: '2027-06-30',
    ...overrides,
  };
}

test('parseDateOnly accepts real dates and rejects rollovers', () => {
  assert.notEqual(parseDateOnly('2028-02-29'), null); // leap year
  assert.equal(parseDateOnly('2026-02-29'), null);
  assert.equal(parseDateOnly('2026-02-30'), null);
  assert.equal(parseDateOnly('30/12/2026'), null);
  assert.equal(parseDateOnly('2026-13-01'), null);
  assert.equal(parseDateOnly(null), null);
});

test('daysUntilExpiry is whole days, negative when expired', () => {
  assert.equal(daysUntilExpiry('2026-12-30', TODAY), 0);
  assert.equal(daysUntilExpiry('2026-12-31', TODAY), 1);
  assert.equal(daysUntilExpiry('2026-12-29', TODAY), -1);
  assert.equal(daysUntilExpiry('2027-01-29', TODAY), 30);
});

test('buckets cover the boundaries', () => {
  assert.equal(bucketFor(-1), 'expired');
  assert.equal(bucketFor(0), 'due-7');
  assert.equal(bucketFor(7), 'due-7');
  assert.equal(bucketFor(8), 'due-30');
  assert.equal(bucketFor(30), 'due-30');
  assert.equal(bucketFor(31), 'due-90');
  assert.equal(bucketFor(90), 'due-90');
  assert.equal(bucketFor(91), 'current');
});

test('valid payload gets type lead-day default and active status', () => {
  const { errors, value } = validateCreateCertificate(valid(), TODAY);
  assert.deepEqual(errors, []);
  assert.equal(value.leadDays, 60); // trade licence warns early
  assert.equal(value.status, 'active');
  assert.equal(value.certificateNumber, null);
  assert.match(value.fingerprint, /^[0-9a-f]{64}$/);
});

test('vehicle rego defaults to a short warning window', () => {
  const { value } = validateCreateCertificate(
    valid({ holderType: 'vehicle', holderName: 'Ute ABC123', certificateType: 'vehicle-registration' }),
    TODAY,
  );
  assert.equal(value.leadDays, 14);
});

test('leadDays override is honoured and range-checked', () => {
  assert.equal(validateCreateCertificate(valid({ leadDays: 5 }), TODAY).value.leadDays, 5);
  assert.ok(validateCreateCertificate(valid({ leadDays: -1 }), TODAY).errors.length > 0);
  assert.ok(validateCreateCertificate(valid({ leadDays: 366 }), TODAY).errors.length > 0);
  assert.ok(validateCreateCertificate(valid({ leadDays: 1.5 }), TODAY).errors.length > 0);
});

test('every field error is reported at once', () => {
  const { errors, value } = validateCreateCertificate(
    { holderType: 'alien', certificateType: 'nope', expiresOn: 'soon' },
    TODAY,
  );
  assert.equal(value, null);
  assert.ok(errors.some((e) => e.includes('businessId')));
  assert.ok(errors.some((e) => e.includes('holderType')));
  assert.ok(errors.some((e) => e.includes('holderName')));
  assert.ok(errors.some((e) => e.includes('certificateType')));
  assert.ok(errors.some((e) => e.includes('expiresOn')));
});

test('issued after expiry and far-future expiry are rejected', () => {
  assert.ok(
    validateCreateCertificate(valid({ issuedOn: '2027-07-01' }), TODAY).errors
      .some((e) => e.includes('issuedOn')),
  );
  assert.ok(
    validateCreateCertificate(valid({ expiresOn: '2040-01-01' }), TODAY).errors
      .some((e) => e.includes('within 10 years')),
  );
});

test('already-expired certificates can still be recorded', () => {
  // Recording a lapsed licence is exactly how it gets noticed.
  const { errors, value } = validateCreateCertificate(
    valid({ expiresOn: '2026-01-01' }),
    TODAY,
  );
  assert.deepEqual(errors, []);
  assert.equal(toPublicCertificate({ ...value, certificateId: 'c1', createdAt: 'x', updatedAt: 'x' }, TODAY).bucket, 'expired');
});

test('unknown fields are dropped', () => {
  const { value } = validateCreateCertificate(
    valid({ status: 'superseded', certificateId: 'mine', admin: true }),
    TODAY,
  );
  assert.equal(value.status, 'active');
  assert.equal(value.certificateId, undefined);
  assert.equal(value.admin, undefined);
});

test('fingerprint ignores name casing and spacing, not expiry', () => {
  const a = validateCreateCertificate(valid(), TODAY).value;
  const b = validateCreateCertificate(valid({ holderName: '  jamie   lee ' }), TODAY).value;
  const c = validateCreateCertificate(valid({ expiresOn: '2028-06-30' }), TODAY).value;
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
});

test('public view derives actionRequired from the warning window', () => {
  const { value } = validateCreateCertificate(
    valid({ certificateType: 'insurance', holderType: 'business', holderName: 'Sparkies R Us', expiresOn: '2027-02-15' }),
    TODAY,
  );
  const pub = toPublicCertificate(
    { ...value, certificateId: 'c1', createdAt: 'x', updatedAt: 'x' },
    TODAY,
  );
  assert.equal(pub.daysUntilExpiry, 47);
  assert.equal(pub.bucket, 'due-90');
  assert.equal(pub.actionRequired, true); // inside 60-day insurance window
});

test('sort is soonest expiry first, holder breaks ties', () => {
  const rows = [
    { expiresOn: '2027-06-30', holderName: 'Zoe' },
    { expiresOn: '2027-01-15', holderName: 'Bob' },
    { expiresOn: '2027-06-30', holderName: 'Amy' },
  ].sort(compareByExpiry);
  assert.deepEqual(rows.map((r) => r.holderName), ['Bob', 'Amy', 'Zoe']);
});
