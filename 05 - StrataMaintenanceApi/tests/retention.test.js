'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RETENTION_DAYS,
  retentionExpiresAt,
  retentionExpiresAtIso,
} = require('../src/retention');
const { applyTransition, toPublicRequest } = require('../src/requests');
const { marshall, unmarshall } = require('../src/handler');

const CLOSED_AT = '2026-12-29T00:00:00.000Z';

test('retention is two years from closing, as epoch seconds', () => {
  assert.equal(RETENTION_DAYS, 730);
  const expires = retentionExpiresAt(CLOSED_AT);
  assert.equal(expires, Date.parse(CLOSED_AT) / 1000 + 730 * 24 * 60 * 60);
  assert.equal(
    retentionExpiresAtIso({ retentionExpiresAt: expires }),
    '2028-12-28T00:00:00.000Z',
  );
});

test('an unparseable closing time stamps no expiry, never immediate', () => {
  assert.equal(retentionExpiresAt('not-a-date'), null);
  assert.equal(retentionExpiresAt(undefined), null);
  assert.equal(retentionExpiresAtIso({}), null);
  assert.equal(retentionExpiresAtIso(null), null);
});

function openItem() {
  return {
    requestId: 'req-1',
    buildingId: 'harbour-view',
    unit: '4B',
    category: 'cleaning',
    title: 'Bins overflowing',
    description: 'Bins full again.',
    status: 'in-progress',
    urgency: 'low',
    requestedUrgency: 'low',
    raisedByCategory: false,
    safetyFlag: false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    historyJson: '[]',
  };
}

test('completing or cancelling stamps the retention expiry', () => {
  for (const toStatus of ['completed', 'cancelled']) {
    const updated = applyTransition(
      openItem(), { toStatus, note: 'done' }, CLOSED_AT, 'manager',
    );
    assert.equal(updated.retentionExpiresAt, retentionExpiresAt(CLOSED_AT));
    assert.equal(
      toPublicRequest(updated).retentionExpiresAt,
      '2028-12-28T00:00:00.000Z',
    );
  }
});

test('open transitions carry no expiry, so TTL cannot touch open jobs', () => {
  const item = { ...openItem(), status: 'lodged' };
  const updated = applyTransition(item, { toStatus: 'triaged' }, CLOSED_AT, 'manager');
  assert.equal('retentionExpiresAt' in updated, false);
  assert.equal('retentionExpiresAt' in toPublicRequest(updated), false);
});

test('the expiry survives DynamoDB marshalling as a Number', () => {
  const expires = retentionExpiresAt(CLOSED_AT);
  const stored = marshall({ status: 'completed', retentionExpiresAt: expires });
  assert.deepEqual(stored.retentionExpiresAt, { N: String(expires) });
  assert.equal(unmarshall(stored).retentionExpiresAt, expires);
});
