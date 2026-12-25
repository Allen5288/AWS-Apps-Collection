'use strict';

// Day 2 pure workflow rules: the transition table and its per-move
// requirements, tested without HTTP or AWS.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  STATUSES,
  allowedTransitions,
  isTerminal,
  validateTransition,
  applyTransition,
  initialHistory,
  parseHistory,
  toPublicRequest,
} = require('../src/requests');

const NOW = '2026-12-26T00:00:00.000Z';
const current = (status) => ({
  requestId: 'r1',
  buildingId: 'harbour-view',
  status,
  updatedAt: NOW,
  historyJson: initialHistory(NOW, 'resident'),
});

test('transition table: forward one step, cancel from any open state', () => {
  assert.deepEqual(allowedTransitions('lodged'), ['triaged', 'cancelled']);
  assert.deepEqual(allowedTransitions('triaged'), ['scheduled', 'cancelled']);
  assert.deepEqual(allowedTransitions('scheduled'), ['in-progress', 'cancelled']);
  assert.deepEqual(allowedTransitions('in-progress'), [
    'scheduled',
    'completed',
    'cancelled',
  ]);
  assert.deepEqual(allowedTransitions('completed'), []);
  assert.deepEqual(allowedTransitions('cancelled'), []);
  assert.deepEqual(allowedTransitions('nonsense'), []);
  assert.equal(isTerminal('completed'), true);
  assert.equal(isTerminal('cancelled'), true);
  assert.equal(isTerminal('lodged'), false);
  assert.equal(STATUSES.length, 6);
});

test('unknown status and misplaced fields are field errors', () => {
  const bad = validateTransition(current('lodged'), { status: 'pending' }, NOW);
  assert.deepEqual(bad.errors.map((e) => e.field), ['status']);

  const misplaced = validateTransition(
    current('lodged'),
    { status: 'cancelled', note: 'No longer needed', scheduledFor: '2027-01-01T00:00:00Z' },
    NOW,
  );
  assert.ok(misplaced.errors.some((e) => e.field === 'scheduledFor'));

  const longNote = validateTransition(
    current('lodged'),
    { status: 'triaged', note: 'x'.repeat(501) },
    NOW,
  );
  assert.ok(longNote.errors.some((e) => e.field === 'note'));
});

test('illegal move is a conflict naming the allowed moves, not a 400', () => {
  const { errors, conflict, value } = validateTransition(
    current('lodged'),
    { status: 'in-progress' },
    NOW,
  );
  assert.deepEqual(errors, []);
  assert.equal(value, null);
  assert.equal(conflict.currentStatus, 'lodged');
  assert.deepEqual(conflict.allowedTransitions, ['triaged', 'cancelled']);
});

test('stale expectedUpdatedAt conflicts even for a legal move', () => {
  const { conflict } = validateTransition(
    current('triaged'),
    {
      status: 'scheduled',
      scheduledFor: '2026-12-27T09:00:00.000Z',
      expectedUpdatedAt: '2026-12-25T00:00:00.000Z',
    },
    NOW,
  );
  assert.equal(conflict.currentStatus, 'triaged');
});

test('applyTransition appends history and stamps closing times', () => {
  const item = current('in-progress');
  const { value } = validateTransition(
    item,
    { status: 'completed', note: 'Replaced the valve and tested' },
    NOW,
  );
  const updated = applyTransition(item, value, '2026-12-26T02:00:00.000Z', 'manager');
  assert.equal(updated.status, 'completed');
  assert.equal(updated.completedAt, '2026-12-26T02:00:00.000Z');
  assert.equal(item.status, 'in-progress'); // input untouched
  const history = parseHistory(updated);
  assert.equal(history.length, 2);
  assert.deepEqual(history[1], {
    from: 'in-progress',
    to: 'completed',
    at: '2026-12-26T02:00:00.000Z',
    by: 'manager',
    note: 'Replaced the valve and tested',
  });
});

test('public shape carries history and allowed transitions, hides historyJson', () => {
  const pub = toPublicRequest({
    ...current('triaged'),
    unit: '4B',
    category: 'plumbing',
    title: 'Tap dripping',
    description: 'Kitchen tap drips steadily.',
    urgency: 'normal',
    requestedUrgency: 'normal',
    raisedByCategory: false,
    safetyFlag: false,
    createdAt: NOW,
    fingerprint: 'secret-internal',
  });
  assert.equal(pub.historyJson, undefined);
  assert.equal(pub.fingerprint, undefined);
  assert.equal(pub.history.length, 1);
  assert.deepEqual(pub.allowedTransitions, ['scheduled', 'cancelled']);
});
