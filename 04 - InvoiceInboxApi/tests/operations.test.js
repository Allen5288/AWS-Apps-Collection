'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  estimateCost,
  planCleanup,
  retentionDecision,
} = require('../src/operations');
const { parseArgs, runCleanup } = require('../scripts/cleanup');

const NOW = new Date('2026-12-24T00:00:00Z');
const daysAgo = (days) => new Date(NOW.getTime() - days * 86400000).toISOString();
const record = (overrides = {}) => ({
  firmId: 'harbour-books',
  invoiceId: 'inv-1',
  status: 'approved',
  receivedAt: daysAgo(400),
  updatedAt: daysAgo(400),
  ...overrides,
});

// --------------------------------------------------------------- cost

test('cost model: extraction dominates at the default workload', () => {
  const estimate = estimateCost();
  assert.equal(estimate.workload.invoicesPerMonth, 500);
  // 500 pages at the assumed $0.01/page.
  assert.equal(estimate.linesUsd.extraction, 5);
  for (const [line, usd] of Object.entries(estimate.linesUsd)) {
    if (line !== 'extraction') assert.ok(usd < estimate.linesUsd.extraction, line);
  }
  assert.ok(estimate.totalUsd > 5 && estimate.totalUsd < 12);
  assert.ok(estimate.perInvoiceUsd > 0.01 && estimate.perInvoiceUsd < 0.03);
});

test('cost model: storage prices everything retained, not one month', () => {
  const oneMonth = estimateCost({ retainedMonths: 1 });
  const fiveYears = estimateCost({ retainedMonths: 60 });
  assert.ok(fiveYears.linesUsd.s3Storage > oneMonth.linesUsd.s3Storage);
  assert.equal(fiveYears.storedGb, 5.86); // 500 x 0.2 MB x 60 months
});

test('cost model: zero volume still pays for monitoring, nothing else', () => {
  const estimate = estimateCost({ invoicesPerMonth: 0 });
  assert.equal(estimate.linesUsd.extraction, 0);
  assert.equal(estimate.perInvoiceUsd, 0);
  assert.ok(estimate.totalUsd > 0); // alarms + dashboard are fixed
});

test('cost model: multi-page invoices scale the extraction line', () => {
  const single = estimateCost({ pagesPerInvoice: 1 });
  const triple = estimateCost({ pagesPerInvoice: 3 });
  assert.equal(triple.linesUsd.extraction, single.linesUsd.extraction * 3);
});

test('cost model: nonsense workload values are rejected, not priced', () => {
  assert.throws(() => estimateCost({ invoicesPerMonth: -1 }), /non-negative/);
  assert.throws(() => estimateCost({ averageFileMb: NaN }), /non-negative/);
});

// ---------------------------------------------------------- retention

test('retention: approved invoices are never delete-candidates', () => {
  const decision = retentionDecision(record({ updatedAt: daysAgo(3650) }), NOW);
  assert.equal(decision.action, 'keep');
});

test('retention: rejected invoices are kept through the dispute window', () => {
  assert.equal(
    retentionDecision(record({ status: 'rejected', updatedAt: daysAgo(89) }), NOW).action,
    'keep'
  );
  assert.equal(
    retentionDecision(record({ status: 'rejected', updatedAt: daysAgo(90) }), NOW).action,
    'delete-candidate'
  );
});

test('retention: abandoned slots age from attention to delete-candidate', () => {
  const at = (days) =>
    retentionDecision(record({ status: 'received', updatedAt: daysAgo(days) }), NOW).action;
  assert.equal(at(1), 'keep');
  assert.equal(at(2), 'attention');
  assert.equal(at(29), 'attention');
  assert.equal(at(30), 'delete-candidate');
});

test('retention: a received record with a verification result is never deleted', () => {
  const decision = retentionDecision(
    record({ status: 'received', updatedAt: daysAgo(90), verification: { ok: true } }),
    NOW
  );
  assert.equal(decision.action, 'attention');
});

test('retention: stuck processing is flagged, in-review is kept', () => {
  assert.equal(
    retentionDecision(record({ status: 'processing', updatedAt: daysAgo(7) }), NOW).action,
    'attention'
  );
  assert.equal(
    retentionDecision(
      record({ status: 'processing', updatedAt: daysAgo(30), extraction: { status: 'matched' } }),
      NOW
    ).action,
    'keep'
  );
});

test('retention: unparseable dates and unknown statuses need a human', () => {
  assert.equal(
    retentionDecision(record({ updatedAt: 'not-a-date', receivedAt: 'also-not' }), NOW).action,
    'attention'
  );
  assert.equal(retentionDecision(record({ status: 'archived' }), NOW).action, 'attention');
  assert.equal(retentionDecision(null, NOW).action, 'attention');
});

test('planCleanup buckets records and preserves order', () => {
  const plan = planCleanup(
    [
      record({ invoiceId: 'a' }),
      record({ invoiceId: 'b', status: 'rejected', updatedAt: daysAgo(120) }),
      record({ invoiceId: 'c', status: 'processing', updatedAt: daysAgo(10) }),
    ],
    NOW
  );
  assert.deepEqual(plan.keep.map((e) => e.record.invoiceId), ['a']);
  assert.deepEqual(plan.deleteCandidates.map((e) => e.record.invoiceId), ['b']);
  assert.deepEqual(plan.attention.map((e) => e.record.invoiceId), ['c']);
});

// ------------------------------------------------------------ cleanup

function fakeSeams(records) {
  const calls = [];
  return {
    calls,
    listRecords: async () => records,
    deleteObjectVersions: async (r) => calls.push(`objects:${r.invoiceId}`),
    deleteRecordAndGuard: async (r) => calls.push(`record:${r.invoiceId}`),
    log: (line) => calls.push(`log:${line}`),
  };
}

test('cleanup is dry-run by default: reports, deletes nothing', async () => {
  const seams = fakeSeams([
    record({ invoiceId: 'old-rejected', status: 'rejected', updatedAt: daysAgo(120) }),
  ]);
  const { deleted } = await runCleanup(seams, { now: NOW });
  assert.equal(deleted, 0);
  assert.ok(seams.calls.some((c) => c.includes('WOULD DELETE')));
  assert.ok(!seams.calls.some((c) => c.startsWith('objects:') || c.startsWith('record:')));
});

test('cleanup --apply deletes object versions before record + guard', async () => {
  const seams = fakeSeams([
    record({ invoiceId: 'old-rejected', status: 'rejected', updatedAt: daysAgo(120) }),
    record({ invoiceId: 'approved-forever' }),
  ]);
  const { deleted } = await runCleanup(seams, { apply: true, now: NOW });
  assert.equal(deleted, 1);
  assert.deepEqual(
    seams.calls.filter((c) => !c.startsWith('log:')),
    ['objects:old-rejected', 'record:old-rejected']
  );
});

test('cleanup argument parsing only accepts --apply', () => {
  assert.deepEqual(parseArgs([]), { apply: false });
  assert.deepEqual(parseArgs(['--apply']), { apply: true });
  assert.throws(() => parseArgs(['--force']), /unknown argument/);
});
