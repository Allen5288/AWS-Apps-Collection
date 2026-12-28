'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  notificationChannel,
  immediateNotification,
  digestCandidates,
  buildDigest,
  MAX_DIGEST_LINES,
  MAX_SUBJECT_LENGTH,
} = require('../src/notifications');

const NOW = '2026-12-28T21:00:00.000Z';

function item(overrides = {}) {
  return {
    requestId: 'req-1',
    buildingId: 'harbour-view',
    unit: '4B',
    category: 'cleaning',
    title: 'Bins overflowing',
    description: 'Bins overflowing in the basement car park again.',
    status: 'lodged',
    urgency: 'low',
    requestedUrgency: 'low',
    raisedByCategory: false,
    safetyFlag: false,
    residentName: 'Sam Resident',
    contactEmail: 'sam@example.com',
    createdAt: '2026-12-28T10:00:00.000Z',
    updatedAt: '2026-12-28T10:00:00.000Z',
    ...overrides,
  };
}

test('safety-flagged and urgent go immediate; the rest digest', () => {
  assert.equal(notificationChannel(item({ safetyFlag: true, urgency: 'urgent' })), 'immediate');
  assert.equal(notificationChannel(item({ urgency: 'urgent' })), 'immediate');
  assert.equal(notificationChannel(item({ urgency: 'high' })), 'digest');
  assert.equal(notificationChannel(item({ urgency: 'normal' })), 'digest');
  assert.equal(notificationChannel(item({ urgency: 'low' })), 'digest');
});

test('immediate message carries triage facts, no personal details', () => {
  const note = immediateNotification(item({
    category: 'lift',
    title: 'Lift stopped between floors',
    urgency: 'urgent',
    safetyFlag: true,
    unit: 'common',
    location: 'Lobby',
  }));
  assert.match(note.subject, /^\[SAFETY\] harbour-view unit common: /);
  assert.match(note.message, /lift: Lift stopped between floors \(Lobby\)/);
  assert.match(note.message, /id req-1/);
  assert.equal(note.attributes.kind, 'immediate');
  assert.equal(note.attributes.safetyFlag, 'true');
  for (const text of [note.subject, note.message]) {
    assert.doesNotMatch(text, /Sam Resident/);
    assert.doesNotMatch(text, /sam@example\.com/);
    assert.doesNotMatch(text, /basement car park/);
  }
});

test('urgent without the safety flag is labelled URGENT, not SAFETY', () => {
  const note = immediateNotification(item({
    category: 'water-leak',
    title: 'Burst pipe under sink',
    urgency: 'urgent',
  }));
  assert.match(note.subject, /^\[URGENT\] /);
  assert.equal(note.attributes.safetyFlag, 'false');
});

test('subject is truncated to the SNS limit, not left to the service', () => {
  const note = immediateNotification(item({
    urgency: 'urgent',
    title: 'x'.repeat(200),
  }));
  assert.ok(Buffer.byteLength(note.subject, 'utf8') <= MAX_SUBJECT_LENGTH);
  assert.match(note.subject, /\.\.\.$/);
});

test('digest keeps routine open requests from the last 24 hours only', () => {
  const items = [
    item({ requestId: 'recent', createdAt: '2026-12-28T20:59:00.000Z' }),
    item({ requestId: 'at-now', createdAt: NOW }),
    item({ requestId: 'exactly-24h', createdAt: '2026-12-27T21:00:00.000Z' }),
    item({ requestId: 'older', createdAt: '2026-12-27T20:59:00.000Z' }),
    item({ requestId: 'future', createdAt: '2026-12-28T21:01:00.000Z' }),
    item({ requestId: 'urgent', urgency: 'urgent' }),
    item({ requestId: 'safety', safetyFlag: true, urgency: 'urgent' }),
    item({ requestId: 'closed', status: 'completed' }),
    item({ requestId: 'cancelled', status: 'cancelled' }),
    item({ requestId: 'in-progress', status: 'in-progress' }),
  ];
  const ids = digestCandidates(items, NOW).map((entry) => entry.requestId);
  assert.deepEqual(ids.sort(), ['at-now', 'in-progress', 'recent']);
});

test('digest is triage-ordered and counts exactly', () => {
  const digest = buildDigest([
    item({ requestId: 'low-old', urgency: 'low', createdAt: '2026-12-28T01:00:00.000Z' }),
    item({ requestId: 'high-new', urgency: 'high', createdAt: '2026-12-28T20:00:00.000Z' }),
    item({ requestId: 'normal', urgency: 'normal', createdAt: '2026-12-28T02:00:00.000Z' }),
  ], NOW);
  assert.equal(digest.count, 3);
  assert.match(digest.subject, /^\[Digest\] 3 routine/);
  assert.equal(digest.attributes.kind, 'digest');
  const order = ['high-new', 'normal', 'low-old'].map(
    (id) => digest.message.indexOf(`id ${id}`),
  );
  assert.ok(order[0] < order[1] && order[1] < order[2]);
  assert.doesNotMatch(digest.message, /sam@example\.com/);
});

test('a quiet day builds no digest at all', () => {
  assert.equal(buildDigest([], NOW), null);
  assert.equal(
    buildDigest([item({ urgency: 'urgent' })], NOW),
    null,
  );
});

test('a long digest caps the lines and names the overflow', () => {
  const many = Array.from({ length: MAX_DIGEST_LINES + 5 }, (_, i) =>
    item({ requestId: `req-${i}`, title: `Job ${i}` }));
  const digest = buildDigest(many, NOW);
  assert.equal(digest.count, MAX_DIGEST_LINES + 5);
  assert.match(digest.message, /…and 5 more/);
  assert.equal(
    digest.message.split('\n').filter((line) => line.startsWith('- ')).length,
    MAX_DIGEST_LINES,
  );
});
