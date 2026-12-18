'use strict';

// Day 5: cost + cleanup + case close. Retention and cost are pure
// functions, so they are tested exactly; the template, cleanup
// script and README are string assertions in the style of
// template.test.js / operations.test.js. Nothing here proves a live
// deploy — the stack still has not run against a real account, and
// the README says so in the close-out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { RETENTION_DAYS, expiresAtEpochSeconds } = require('../src/retention');
const { estimateMonthlyCost } = require('../src/costModel');
const { normaliseOrder, toItem } = require('../src/orders');

const root = path.join(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'template.yaml'), 'utf8');
const cleanup = fs.readFileSync(path.join(root, 'cleanup.sh'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('retention expires an order 90 days after receipt, in epoch seconds', () => {
  assert.equal(RETENTION_DAYS, 90);
  // 2026-12-19T00:00:00Z + 90 days = 2027-03-19T00:00:00Z.
  assert.equal(expiresAtEpochSeconds('2026-12-19T00:00:00.000Z'), 1805414400);
  assert.equal(
    expiresAtEpochSeconds('2026-12-19T00:00:00.000Z', 1) -
      expiresAtEpochSeconds('2026-12-19T00:00:00.000Z', 2),
    -86400
  );
});

test('retention rejects a bad timestamp or window instead of guessing', () => {
  assert.throws(() => expiresAtEpochSeconds('not-a-date'), TypeError);
  assert.throws(() => expiresAtEpochSeconds('2026-12-19T00:00:00.000Z', 0), RangeError);
  assert.throws(() => expiresAtEpochSeconds('2026-12-19T00:00:00.000Z', 1.5), RangeError);
});

test('stored orders carry expiresAt for DynamoDB TTL', () => {
  const order = normaliseOrder({
    shopId: 'wattle-crumb-newtown',
    orderId: 'POS-1042',
    currency: 'AUD',
    items: [{ sku: 'FLAT-WHITE', name: 'Flat white', quantity: 1, unitPriceCents: 550 }],
    totalCents: 550,
  });
  const item = toItem(order, '2026-12-19T00:00:00.000Z');
  assert.equal(item.expiresAt, 1805414400);
  assert.equal(item.status, 'received');
});

test('template enables TTL on expiresAt and grants no Delete permission', () => {
  assert.match(template, /TimeToLiveSpecification:/);
  assert.match(template, /AttributeName: expiresAt/);
  assert.match(template, /Enabled: true/);
  // TTL deletes expired items itself; no function needs DeleteItem.
  assert.doesNotMatch(template, /dynamodb:DeleteItem/);
});

test('cost model: about 1.6 US cents variable per 1,000 orders', () => {
  const estimate = estimateMonthlyCost({ ordersPerMonth: 1000 });
  // Hand-checked from the stated assumptions in src/costModel.js:
  // API 0.00387 + Lambda 0.0008 + duration 0.00133334 + DynamoDB
  // writes 0.005 + reads 0.00075 + storage 0.001536 + SQS 0.0012
  // + logs 0.001024 = 0.01551334 USD per 1,000 orders.
  assert.ok(Math.abs(estimate.variablePerThousandOrders - 0.01551334) < 1e-9);
  const lineSum = Object.values(estimate.lines).reduce((sum, v) => sum + v, 0);
  assert.ok(Math.abs(lineSum - estimate.variableMonthly) < 1e-12);
});

test('cost model: fixed observability dominates at cafe volume', () => {
  const quiet = estimateMonthlyCost({ ordersPerMonth: 1000 });
  assert.equal(quiet.fixedMonthly, 3.8); // 8 alarms x $0.10 + $3 dashboard
  assert.ok(quiet.fixedMonthly > quiet.variableMonthly * 100);
  const busy = estimateMonthlyCost({ ordersPerMonth: 50000 });
  assert.ok(Math.abs(busy.variableMonthly - 0.775667) < 1e-9);
  assert.equal(busy.fixedMonthly, quiet.fixedMonthly);
  assert.ok(Math.abs(busy.totalMonthly - 4.575667) < 1e-9);
  // A closed shop still pays the fixed line; variable cost is zero.
  const closed = estimateMonthlyCost({ ordersPerMonth: 0 });
  assert.equal(closed.variableMonthly, 0);
  assert.equal(closed.totalMonthly, 3.8);
});

test('cost model scales linearly and honours price overrides', () => {
  const one = estimateMonthlyCost({ ordersPerMonth: 10000 });
  const two = estimateMonthlyCost({ ordersPerMonth: 20000 });
  assert.ok(Math.abs(two.variableMonthly - one.variableMonthly * 2) < 1e-12);
  const freeDashboard = estimateMonthlyCost({
    ordersPerMonth: 10000,
    prices: { dashboardPerMonth: 0 },
  });
  assert.equal(freeDashboard.fixedMonthly, 0.8);
});

test('cost model rejects negative or non-finite inputs', () => {
  assert.throws(() => estimateMonthlyCost({ ordersPerMonth: -1 }), RangeError);
  assert.throws(() => estimateMonthlyCost({ ordersPerMonth: Number.NaN }), RangeError);
  assert.throws(
    () => estimateMonthlyCost({ ordersPerMonth: 1000, prices: { alarmPerMonth: -0.1 } }),
    RangeError
  );
  assert.throws(
    () => estimateMonthlyCost({ ordersPerMonth: 1000, usagePerOrder: { apiRequests: '3' } }),
    RangeError
  );
});

test('cleanup is dry-run by default and needs --execute --yes to delete', () => {
  execFileSync('bash', ['-n', path.join(root, 'cleanup.sh')]);
  assert.match(cleanup, /Dry run: nothing deleted/);
  assert.match(cleanup, /--execute also requires --yes/);
  assert.match(cleanup, /aws cloudformation delete-stack/);
  assert.match(cleanup, /wait stack-delete-complete/);
  // Warns about the data loss and the leftovers it does not own.
  assert.match(cleanup, /every order in it/);
  assert.match(cleanup, /SAM deployment bucket/);
  // Defaults match deploy.sh so cleanup targets the deployed stack.
  assert.match(cleanup, /STACK_NAME:-order-webhook-api/);
  assert.match(cleanup, /AWS_REGION:-ap-southeast-2/);
});

test('README closes the case: cost, retention, cleanup, checklist', () => {
  assert.match(readme, /## Cost \(Day 5\)/);
  assert.match(readme, /per 1,000 orders/);
  assert.match(readme, /not a measured bill/);
  assert.match(readme, /## Retention and cleanup \(Day 5\)/);
  assert.match(readme, /90 days/);
  assert.match(readme, /cleanup\.sh --execute --yes/);
  assert.match(readme, /## Deploy checklist/);
  assert.match(readme, /Day 5 \(done 2026-12-19\)/);
  assert.match(readme, /case finished/i);
  assert.match(pkg.scripts.test, /tests\/closeout\.test\.js/);
});
