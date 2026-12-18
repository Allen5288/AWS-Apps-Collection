'use strict';

// Day 5: what this stack costs, as arithmetic instead of a guess.
//
// This is an ESTIMATE from published list prices, not a measured
// bill: the stack has not been deployed against a real account, so
// there is no invoice to quote. Every unit price below is an
// editable assumption (rounded list-price style figures for
// ap-southeast-2, USD, excluding tax, currency conversion and free
// tiers) — check the AWS pricing pages before quoting a number to a
// customer, and pass `prices` overrides when they move.
//
// The shape of the result matters more than the cents: per-order
// variable cost is a fraction of a cent, so at one cafe's volume the
// fixed observability line (dashboard + alarms) is the bill, and
// AWS free allowances (10 standard alarms, 3 dashboards, Lambda and
// log free tiers) may cover most or all of it in a small account.

const DEFAULT_PRICES_USD = Object.freeze({
  // API Gateway HTTP API, per million requests (Sydney list style).
  httpApiPerMillionRequests: 1.29,
  // Lambda: per million invocations, plus arm64 duration.
  lambdaPerMillionRequests: 0.2,
  lambdaPerGbSecond: 0.0000133334,
  // DynamoDB on-demand, per million request units; storage per GB-month.
  dynamoWritePerMillion: 1.25,
  dynamoReadPerMillion: 0.25,
  dynamoStoragePerGbMonth: 0.25,
  // SQS standard queue, per million requests (send/receive/delete).
  sqsPerMillionRequests: 0.4,
  // CloudWatch Logs ingestion per GB.
  logIngestionPerGb: 0.5,
  // Fixed monthly observability: standard alarms + one dashboard.
  alarmPerMonth: 0.1,
  dashboardPerMonth: 3.0,
});

// What one order causes, on average. Stated so they can be argued
// with: 1 intake POST + a list/status call or two; the API function
// plus the kitchen consumer; writes for the conditional Put, the
// enqueued mark, the notified mark and one status move; reads for
// the duplicate check, the consumer and the kitchen list.
const DEFAULT_USAGE_PER_ORDER = Object.freeze({
  apiRequests: 3,
  lambdaInvocations: 4,
  lambdaMemoryMb: 256,
  lambdaAvgDurationMs: 100,
  dynamoWrites: 4,
  dynamoReads: 3,
  dynamoItemBytes: 2048,
  retentionMonths: 3, // matches the 90-day TTL in src/retention.js
  sqsRequests: 3,
  logBytes: 2048,
});

const DEFAULT_FIXED = Object.freeze({ alarms: 8, dashboards: 1 });

function requireNonNegative(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative finite number`);
  }
  return value;
}

/**
 * Estimate monthly cost in USD for `ordersPerMonth` orders.
 * Returns per-line breakdown, variable cost per 1,000 orders, the
 * fixed observability line, and the monthly total. Free tiers are
 * deliberately not subtracted — they depend on the rest of the
 * account — so read the total as a gross list-price ceiling.
 */
function estimateMonthlyCost({
  ordersPerMonth,
  prices = {},
  usagePerOrder = {},
  fixed = {},
} = {}) {
  requireNonNegative(ordersPerMonth, 'ordersPerMonth');
  const p = { ...DEFAULT_PRICES_USD, ...prices };
  const u = { ...DEFAULT_USAGE_PER_ORDER, ...usagePerOrder };
  const f = { ...DEFAULT_FIXED, ...fixed };
  for (const [field, value] of Object.entries(p)) requireNonNegative(value, `prices.${field}`);
  for (const [field, value] of Object.entries(u)) requireNonNegative(value, `usagePerOrder.${field}`);
  for (const [field, value] of Object.entries(f)) requireNonNegative(value, `fixed.${field}`);

  const perMillion = (countPerOrder, pricePerMillion) =>
    (ordersPerMonth * countPerOrder * pricePerMillion) / 1_000_000;

  const lines = {
    httpApi: perMillion(u.apiRequests, p.httpApiPerMillionRequests),
    lambdaRequests: perMillion(u.lambdaInvocations, p.lambdaPerMillionRequests),
    lambdaDuration:
      ordersPerMonth *
      u.lambdaInvocations *
      (u.lambdaMemoryMb / 1024) *
      (u.lambdaAvgDurationMs / 1000) *
      p.lambdaPerGbSecond,
    dynamoWrites: perMillion(u.dynamoWrites, p.dynamoWritePerMillion),
    dynamoReads: perMillion(u.dynamoReads, p.dynamoReadPerMillion),
    // Storage is paid for every month an order is retained, so one
    // month's orders carry retentionMonths of storage in steady state.
    dynamoStorage:
      ordersPerMonth *
      (u.dynamoItemBytes / 1_000_000_000) *
      u.retentionMonths *
      p.dynamoStoragePerGbMonth,
    sqs: perMillion(u.sqsRequests, p.sqsPerMillionRequests),
    logs: ordersPerMonth * (u.logBytes / 1_000_000_000) * p.logIngestionPerGb,
  };

  const variableMonthly = Object.values(lines).reduce((sum, v) => sum + v, 0);
  const fixedMonthly = f.alarms * p.alarmPerMonth + f.dashboards * p.dashboardPerMonth;

  return {
    ordersPerMonth,
    lines,
    variableMonthly,
    variablePerThousandOrders:
      ordersPerMonth === 0 ? 0 : (variableMonthly / ordersPerMonth) * 1000,
    fixedMonthly,
    totalMonthly: variableMonthly + fixedMonthly,
  };
}

module.exports = {
  DEFAULT_PRICES_USD,
  DEFAULT_USAGE_PER_ORDER,
  DEFAULT_FIXED,
  estimateMonthlyCost,
};
