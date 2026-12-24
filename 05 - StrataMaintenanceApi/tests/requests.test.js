'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  CATEGORIES,
  deriveUrgency,
  fingerprintFor,
  validateCreateRequest,
  toPublicRequest,
  compareForTriage,
} = require('../src/requests');

const validBody = {
  buildingId: 'harbour-view',
  unit: '4B',
  category: 'plumbing',
  title: 'Kitchen tap dripping',
  description: 'Kitchen tap drips steadily since Tuesday, worse overnight.',
  residentName: 'Sam Resident',
  contactEmail: 'Sam@Example.com',
};

test('valid request passes, is normalised, starts lodged', () => {
  const { errors, value } = validateCreateRequest({
    ...validBody,
    title: '  Kitchen   tap dripping ',
    unexpectedField: 'dropped',
  });
  assert.deepEqual(errors, []);
  assert.equal(value.title, 'Kitchen tap dripping');
  assert.equal(value.status, 'lodged');
  assert.equal(value.contactEmail, 'sam@example.com');
  assert.equal(value.urgency, 'normal');
  assert.equal(value.safetyFlag, false);
  assert.equal(value.unexpectedField, undefined);
});

test('water leak, electrical and lift are urgent even if resident says low', () => {
  for (const category of ['water-leak', 'electrical', 'lift']) {
    const derived = deriveUrgency(category, 'low');
    assert.equal(derived.urgency, 'urgent', category);
    assert.equal(derived.requestedUrgency, 'low');
    assert.equal(derived.raisedByCategory, true);
  }
});

test('safety flag only for electrical and lift, not water leak', () => {
  assert.equal(deriveUrgency('electrical', 'normal').safetyFlag, true);
  assert.equal(deriveUrgency('lift', 'normal').safetyFlag, true);
  assert.equal(deriveUrgency('water-leak', 'normal').safetyFlag, false);
  assert.equal(deriveUrgency('cleaning', 'normal').safetyFlag, false);
});

test('resident can raise urgency above the category floor', () => {
  const derived = deriveUrgency('doors-and-locks', 'high');
  assert.equal(derived.urgency, 'high');
  assert.equal(derived.raisedByCategory, false);
});

test('every listed category is accepted', () => {
  for (const category of CATEGORIES) {
    const { errors } = validateCreateRequest({ ...validBody, category });
    assert.deepEqual(errors, [], category);
  }
});

test('unknown category, urgency and bad email are all reported together', () => {
  const { errors, value } = validateCreateRequest({
    ...validBody,
    category: 'roof',
    urgency: 'whenever',
    contactEmail: 'not-an-email',
  });
  assert.equal(value, null);
  assert.deepEqual(
    errors.map((e) => e.field).sort(),
    ['category', 'contactEmail', 'urgency'],
  );
});

test('missing building, unit, title and description are rejected', () => {
  const { errors } = validateCreateRequest({ category: 'plumbing' });
  assert.deepEqual(
    errors.map((e) => e.field).sort(),
    ['buildingId', 'description', 'title', 'unit'],
  );
});

test('non-object body is rejected', () => {
  assert.equal(validateCreateRequest(null).value, null);
  assert.equal(validateCreateRequest([1, 2]).value, null);
  assert.equal(validateCreateRequest('x').value, null);
});

test('fingerprint ignores case, punctuation and extra spaces', () => {
  const a = fingerprintFor({
    buildingId: 'Harbour View',
    unit: '4B',
    category: 'water-leak',
    title: 'Leaking tap!!',
  });
  const b = fingerprintFor({
    buildingId: 'harbour view',
    unit: '4b',
    category: 'water-leak',
    title: '  leaking   tap ',
  });
  assert.equal(a, b);
});

test('fingerprint differs across unit, category and title', () => {
  const base = {
    buildingId: 'harbour-view',
    unit: '4B',
    category: 'water-leak',
    title: 'Leaking tap',
  };
  assert.notEqual(fingerprintFor(base), fingerprintFor({ ...base, unit: '5B' }));
  assert.notEqual(
    fingerprintFor(base),
    fingerprintFor({ ...base, category: 'plumbing' }),
  );
  assert.notEqual(
    fingerprintFor(base),
    fingerprintFor({ ...base, title: 'Burst pipe' }),
  );
});

test('public shape hides fingerprint and keys, keeps triage fields', () => {
  const { value } = validateCreateRequest(validBody);
  const pub = toPublicRequest({
    ...value,
    requestId: 'r1',
    pk: 'BUILDING#harbour-view',
    sk: 'REQUEST#r1',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  });
  assert.equal(pub.fingerprint, undefined);
  assert.equal(pub.pk, undefined);
  assert.equal(pub.sk, undefined);
  assert.equal(pub.requestId, 'r1');
  assert.equal(pub.safetyFlag, false);
});

test('triage order: safety first, then urgency, then oldest', () => {
  const mk = (over) => ({
    safetyFlag: false,
    urgency: 'normal',
    createdAt: '2026-12-25T00:00:00.000Z',
    ...over,
  });
  const items = [
    mk({ title: 'old normal', createdAt: '2026-12-20T00:00:00.000Z' }),
    mk({ title: 'urgent leak', urgency: 'urgent' }),
    mk({ title: 'safety lift', urgency: 'urgent', safetyFlag: true }),
    mk({ title: 'new normal', createdAt: '2026-12-25T01:00:00.000Z' }),
    mk({ title: 'high lock', urgency: 'high' }),
  ];
  assert.deepEqual(
    items.sort(compareForTriage).map((i) => i.title),
    ['safety lift', 'urgent leak', 'high lock', 'old normal', 'new normal'],
  );
});
