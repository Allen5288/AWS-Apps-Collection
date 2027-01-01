'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  warningStageFor,
  warningCandidates,
  dateOnlyInTimeZone,
  buildWarningMessage,
} = require('../src/warnings');
const { createWarningHandler } = require('../src/handler');

function cert(overrides = {}) {
  return {
    certificateId: 'cert-1',
    businessId: 'sparkies-r-us',
    holderType: 'business',
    holderName: 'Sparkies R Us',
    certificateType: 'insurance',
    certificateNumber: 'POL-12345',
    expiresOn: '2027-03-03',
    leadDays: 60,
    status: 'active',
    ...overrides,
  };
}

test('stage boundaries: window entry, expiry day, day after', () => {
  const item = cert(); // expires 2027-03-03, leadDays 60
  assert.equal(warningStageFor(item, '2027-01-01'), null); // 61 days out
  assert.equal(warningStageFor(item, '2027-01-02'), 'action-required');
  assert.equal(warningStageFor(item, '2027-03-03'), 'action-required');
  assert.equal(warningStageFor(item, '2027-03-04'), 'expired');
});

test('zero lead days warns on the expiry day, then expired', () => {
  const item = cert({ leadDays: 0 });
  assert.equal(warningStageFor(item, '2027-03-02'), null);
  assert.equal(warningStageFor(item, '2027-03-03'), 'action-required');
  assert.equal(warningStageFor(item, '2027-03-04'), 'expired');
});

test('superseded and retired records never warn', () => {
  for (const status of ['superseded', 'retired']) {
    assert.equal(warningStageFor(cert({ status }), '2027-03-04'), null);
    assert.equal(warningStageFor(cert({ status }), '2027-01-02'), null);
  }
});

test('candidates are soonest-expiry first, current records excluded', () => {
  const candidates = warningCandidates(
    [
      cert({ certificateId: 'later', expiresOn: '2027-02-20' }),
      cert({ certificateId: 'current', expiresOn: '2028-01-01' }),
      cert({ certificateId: 'sooner', expiresOn: '2027-01-20' }),
    ],
    '2027-01-02',
  );
  assert.deepEqual(
    candidates.map((c) => c.item.certificateId),
    ['sooner', 'later'],
  );
});

test('today is the Sydney date, not the UTC date of the schedule', () => {
  // 21:00 UTC in January is 08:00 next day in Sydney (AEDT).
  assert.equal(
    dateOnlyInTimeZone('2027-01-01T21:00:00.000Z', 'Australia/Sydney'),
    '2027-01-02',
  );
  // 21:00 UTC in June is 07:00 next day in Sydney (AEST).
  assert.equal(
    dateOnlyInTimeZone('2027-06-01T21:00:00.000Z', 'Australia/Sydney'),
    '2027-06-02',
  );
  assert.throws(
    () => dateOnlyInTimeZone('2027-01-01T21:00:00.000Z', 'Nowhere/Special'),
    /unknown warning time zone/,
  );
});

test('quiet day builds no message', () => {
  assert.equal(
    buildWarningMessage([], { businessId: 'sparkies-r-us', asOf: '2027-01-02' }),
    null,
  );
});

test('message groups expired first, counts exact, no certificate number', () => {
  const message = buildWarningMessage(
    [
      { item: cert({ certificateId: 'due' }), stage: 'action-required' },
      {
        item: cert({
          certificateId: 'lapsed',
          holderName: 'Old Van',
          holderType: 'vehicle',
          certificateType: 'vehicle-registration',
          expiresOn: '2026-12-31',
          documentUploadId: 'upload-1',
        }),
        stage: 'expired',
      },
    ],
    { businessId: 'sparkies-r-us', asOf: '2027-01-02' },
  );
  assert.equal(message.count, 2);
  assert.equal(message.expiredCount, 1);
  assert.equal(message.actionRequiredCount, 1);
  assert.match(message.subject, /1 expired, 1 newly action required/);
  assert.ok(message.message.indexOf('[EXPIRED]') < message.message.indexOf('[ACTION REQUIRED]'));
  assert.match(message.message, /expired 2 days ago/);
  assert.match(message.message, /document on file/);
  assert.match(message.message, /no document on file/);
  assert.doesNotMatch(message.message, /POL-12345/);
  assert.equal(message.attributes.kind, 'certificate-warning');
});

test('long warning lists are capped with the overflow named', () => {
  const candidates = Array.from({ length: 55 }, (_, i) => ({
    item: cert({ certificateId: `cert-${i}`, holderName: `Holder ${i}` }),
    stage: 'action-required',
  }));
  const message = buildWarningMessage(candidates, {
    businessId: 'sparkies-r-us',
    asOf: '2027-01-02',
  });
  assert.equal(message.count, 55);
  assert.match(message.message, /\.\.\.and 5 more/);
  assert.ok(Buffer.byteLength(message.subject, 'utf8') <= 99);
});

// --- Handler: send-once claims against in-memory fakes ---------------

function fakeWarningStore(records, { pageSize = 100, failClaimFor = null } = {}) {
  const claims = new Map(); // businessId|certificateId|stage -> claimedAt
  return {
    claims,
    async listCertificates(businessId, { cursorKey }) {
      const mine = records.filter((r) => r.businessId === businessId);
      const start = cursorKey ? cursorKey.offset : 0;
      const items = mine.slice(start, start + pageSize);
      const next = start + pageSize;
      return {
        items,
        lastKey: next < mine.length ? { offset: next } : null,
      };
    },
    async claimWarning({ businessId, certificateId, stage, timestamp }) {
      if (failClaimFor === certificateId) {
        throw new Error('claim store unavailable');
      }
      const key = `${businessId}|${certificateId}|${stage}`;
      if (claims.has(key)) return { claimed: false };
      claims.set(key, timestamp);
      return { claimed: true };
    },
    async releaseWarningClaim({ businessId, certificateId, stage, timestamp }) {
      const key = `${businessId}|${certificateId}|${stage}`;
      if (claims.get(key) !== timestamp) return { released: false };
      claims.delete(key);
      return { released: true };
    },
  };
}

function fakeNotifier({ failFor = null } = {}) {
  const published = [];
  return {
    published,
    async publish(message) {
      if (failFor && message.attributes.businessId === failFor) {
        throw new Error('sns unavailable');
      }
      published.push(message);
      return { messageId: `msg-${published.length}` };
    },
  };
}

function makeWarningHandler(store, notifier, clockRef, businessIds = 'sparkies-r-us') {
  return createWarningHandler({
    store,
    notifier,
    businessIds,
    timeZone: 'Australia/Sydney',
    now: () => clockRef.value,
  });
}

test('quiet day sends nothing; entering the window warns exactly once', async () => {
  const store = fakeWarningStore([cert()]);
  const notifier = fakeNotifier();
  // 2027-01-01 Sydney: 61 days out, still current.
  const clock = { value: '2026-12-31T21:00:00.000Z' };
  const handler = makeWarningHandler(store, notifier, clock);
  let result = await handler();
  assert.equal(result.asOf, '2027-01-01');
  assert.equal(result.sent, 0);
  assert.equal(notifier.published.length, 0);

  // Next morning Sydney: inside the 60-day window, warns.
  clock.value = '2027-01-01T21:00:00.000Z';
  result = await handler();
  assert.equal(result.asOf, '2027-01-02');
  assert.equal(result.sent, 1);
  assert.equal(result.count, 1);
  assert.equal(notifier.published.length, 1);

  // The following days are quiet again: no daily nagging.
  clock.value = '2027-01-02T21:00:00.000Z';
  result = await handler();
  assert.equal(result.sent, 0);
  assert.equal(notifier.published.length, 1);
});

test('expiry after an action warning sends the second, final warning', async () => {
  const store = fakeWarningStore([cert()]);
  const notifier = fakeNotifier();
  const clock = { value: '2027-01-01T21:00:00.000Z' }; // action-required
  const handler = makeWarningHandler(store, notifier, clock);
  await handler();
  clock.value = '2027-03-03T21:00:00.000Z'; // 2027-03-04 Sydney: expired
  const result = await handler();
  assert.equal(result.sent, 1);
  assert.equal(result.businesses[0].expiredCount, 1);
  assert.equal(notifier.published.length, 2);
  clock.value = '2027-03-04T21:00:00.000Z';
  assert.equal((await handler()).sent, 0);
  assert.equal(notifier.published.length, 2);
});

test('a record first seen already expired warns once, as expired only', async () => {
  const store = fakeWarningStore([cert({ expiresOn: '2026-12-20' })]);
  const notifier = fakeNotifier();
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  const handler = makeWarningHandler(store, notifier, clock);
  const result = await handler();
  assert.equal(result.sent, 1);
  assert.equal(result.businesses[0].expiredCount, 1);
  assert.equal(result.businesses[0].actionRequiredCount, 0);
  assert.equal(store.claims.size, 1);
});

test('renewed-away and retired records are never warned about', async () => {
  const store = fakeWarningStore([
    cert({ certificateId: 'old', status: 'superseded', expiresOn: '2026-12-20' }),
    cert({ certificateId: 'gone', status: 'retired', expiresOn: '2027-01-10' }),
  ]);
  const notifier = fakeNotifier();
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  const result = await makeWarningHandler(store, notifier, clock)();
  assert.equal(result.sent, 0);
  assert.equal(notifier.published.length, 0);
});

test('publish failure releases claims so tomorrow retries, and throws', async () => {
  const store = fakeWarningStore([cert()]);
  const failing = fakeNotifier({ failFor: 'sparkies-r-us' });
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  await assert.rejects(
    makeWarningHandler(store, failing, clock)(),
    /sns unavailable/,
  );
  assert.equal(store.claims.size, 0);
  // Retry with a working notifier sends the same warning.
  const notifier = fakeNotifier();
  const result = await makeWarningHandler(store, notifier, clock)();
  assert.equal(result.sent, 1);
  assert.equal(notifier.published.length, 1);
});

test('a claim failure midway releases claims already taken', async () => {
  const store = fakeWarningStore(
    [
      cert({ certificateId: 'first', expiresOn: '2027-01-20' }),
      cert({ certificateId: 'second', holderName: 'Other', expiresOn: '2027-01-25' }),
    ],
    { failClaimFor: 'second' },
  );
  const notifier = fakeNotifier();
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  await assert.rejects(
    makeWarningHandler(store, notifier, clock)(),
    /claim store unavailable/,
  );
  assert.equal(store.claims.size, 0);
  assert.equal(notifier.published.length, 0);
});

test('one message per business; a failure in one keeps the other sent', async () => {
  const records = [
    cert({ certificateId: 'a1', businessId: 'firm-a' }),
    cert({ certificateId: 'b1', businessId: 'firm-b' }),
  ];
  const store = fakeWarningStore(records);
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  const failing = fakeNotifier({ failFor: 'firm-b' });
  await assert.rejects(
    makeWarningHandler(store, failing, clock, 'firm-a, firm-b')(),
    /sns unavailable/,
  );
  assert.equal(failing.published.length, 1);
  // firm-a's claim stays (its warning went out), firm-b's is released.
  assert.equal(store.claims.size, 1);
  assert.ok([...store.claims.keys()][0].startsWith('firm-a|'));
  const notifier = fakeNotifier();
  const result = await makeWarningHandler(store, notifier, clock, 'firm-a,firm-b')();
  assert.equal(result.sent, 1);
  assert.equal(notifier.published[0].attributes.businessId, 'firm-b');
});

test('the check pages through the whole register', async () => {
  const records = Array.from({ length: 5 }, (_, i) =>
    cert({ certificateId: `cert-${i}`, holderName: `Holder ${i}` }),
  );
  const store = fakeWarningStore(records, { pageSize: 2 });
  const notifier = fakeNotifier();
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  const result = await makeWarningHandler(store, notifier, clock)();
  assert.equal(result.count, 5);
  assert.equal(notifier.published.length, 1);
});

test('misconfiguration throws instead of silently warning nobody', async () => {
  const store = fakeWarningStore([cert()]);
  const clock = { value: '2027-01-01T21:00:00.000Z' };
  await assert.rejects(
    makeWarningHandler(store, fakeNotifier(), clock, '')(),
    /no warning business ids/,
  );
  await assert.rejects(
    makeWarningHandler(store, null, clock)(),
    /warning topic is not configured/,
  );
});
