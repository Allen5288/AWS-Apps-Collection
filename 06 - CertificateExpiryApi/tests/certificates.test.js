'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDateOnly,
  daysUntilExpiry,
  bucketFor,
  validateCreateCertificate,
  validateRenewal,
  validateRetire,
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

// --- Day 2: renewal + retire rules -----------------------------------

function existingRecord(overrides = {}) {
  const { value } = validateCreateCertificate(valid({
    certificateType: 'insurance', holderType: 'business',
    holderName: 'Sparkies R Us', expiresOn: '2027-02-15',
    certificateNumber: 'POL-1', issuer: 'Example Insurance Co',
  }), TODAY);
  return { ...value, certificateId: 'cert-1', createdAt: 'x', updatedAt: 'x', ...overrides };
}

test('renewal inherits holder/type/window, not number or issuer', () => {
  const { errors, value } = validateRenewal(
    { businessId: 'sparkies-r-us', expiresOn: '2028-02-15' },
    existingRecord(),
    TODAY,
  );
  assert.deepEqual(errors, []);
  assert.equal(value.holderName, 'Sparkies R Us');
  assert.equal(value.certificateType, 'insurance');
  assert.equal(value.leadDays, 60);
  assert.equal(value.certificateNumber, null);
  assert.equal(value.issuer, null);
  assert.equal(value.status, 'active');
  assert.equal(value.supersedesCertificateId, 'cert-1');
  assert.match(value.fingerprint, /^[0-9a-f]{64}$/);
});

test('renewal cannot change holder or type, even if sent', () => {
  const { value } = validateRenewal(
    {
      businessId: 'sparkies-r-us', expiresOn: '2028-02-15',
      holderName: 'Someone Else', certificateType: 'first-aid', status: 'retired',
    },
    existingRecord(),
    TODAY,
  );
  assert.equal(value.holderName, 'Sparkies R Us');
  assert.equal(value.certificateType, 'insurance');
  assert.equal(value.status, 'active');
});

test('renewal leadDays can be overridden and is range-checked', () => {
  const existing = existingRecord();
  assert.equal(
    validateRenewal({ businessId: 'b', expiresOn: '2028-02-15', leadDays: 90 }, existing, TODAY).value.leadDays,
    90,
  );
  assert.ok(
    validateRenewal({ businessId: 'b', expiresOn: '2028-02-15', leadDays: 366 }, existing, TODAY).errors.length > 0,
  );
});

test('renewal expiry must be a real, later, sane date', () => {
  const existing = existingRecord();
  for (const expiresOn of ['2027-02-15', '2027-02-14', '2028-02-30', '2040-01-01']) {
    assert.ok(
      validateRenewal({ businessId: 'b', expiresOn }, existing, TODAY).errors.length > 0,
      expiresOn,
    );
  }
  assert.ok(
    validateRenewal(
      { businessId: 'b', expiresOn: '2028-02-15', issuedOn: '2028-03-01' },
      existing, TODAY,
    ).errors.some((e) => e.includes('issuedOn')),
  );
});

test('retire reason is an optional enum', () => {
  assert.deepEqual(
    validateRetire({ businessId: 'b', reason: 'Holder-Left' }).value,
    { businessId: 'b', reason: 'holder-left' },
  );
  assert.equal(validateRetire({ businessId: 'b' }).value.reason, null);
  assert.ok(validateRetire({ businessId: 'b', reason: 'whatever' }).errors.length > 0);
  assert.ok(validateRetire({}).errors.length > 0);
  assert.ok(validateRetire(null).errors.length > 0);
});

test('superseded and retired records never require action', () => {
  for (const status of ['superseded', 'retired']) {
    const pub = toPublicCertificate(
      existingRecord({ status, expiresOn: '2026-12-01' }),
      TODAY,
    );
    assert.equal(pub.bucket, 'expired'); // date view kept for history
    assert.equal(pub.actionRequired, false);
  }
  const pub = toPublicCertificate(existingRecord(), TODAY);
  assert.equal(pub.supersedesCertificateId, null);
  assert.equal(pub.supersededByCertificateId, null);
  assert.equal(pub.retiredAt, null);
  assert.equal(pub.retireReason, null);
});
