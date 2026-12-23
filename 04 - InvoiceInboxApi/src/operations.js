'use strict';

// Day 5: operations maths, kept pure so it can be tested offline.
// Two questions live here:
//   1. What would this cost per month at a given volume? (estimateCost)
//   2. Which records may cleanup touch, and which must it never touch?
//      (retentionDecision)
// Nothing here calls AWS. scripts/cleanup.js is the only caller that
// acts on a decision, and it is dry-run by default.

// ---------------------------------------------------------------- cost
//
// Every unit price below is an ASSUMPTION for planning, in USD, to be
// re-checked against the AWS pricing pages for the deploy region
// (ap-southeast-2) before anyone budgets on it. The stack has never
// been deployed, so there are no measured numbers to report — this
// model exists so the shape of the bill is known before the first
// deploy, and so the dominant line (per-page extraction) is obvious.
const ASSUMED_PRICES_USD = {
  // Textract AnalyzeExpense, per page. The dominant cost by far.
  textractPerPage: 0.01,
  // Lambda: per request + per GB-second (256 MB functions; the worker
  // is allowed 60 s but a single-page extraction is assumed ~2 s).
  lambdaPerRequest: 0.0000002,
  lambdaPerGbSecond: 0.0000166667,
  // API Gateway HTTP API, per request.
  httpApiPerRequest: 0.000001,
  // DynamoDB on-demand, per write/read request unit (small items).
  dynamoPerWrite: 0.00000125,
  dynamoPerRead: 0.00000025,
  // S3 Standard storage per GB-month, and per PUT.
  s3PerGbMonth: 0.025,
  s3PerPut: 0.000005,
  // SQS per request (send + receive + delete counted separately).
  sqsPerRequest: 0.0000004,
  // CloudWatch: per alarm-month and per dashboard-month. Log ingestion
  // at this volume is folded into the fixed line as a round allowance.
  cloudWatchPerAlarmMonth: 0.1,
  cloudWatchPerDashboardMonth: 3,
  logAllowanceMonth: 0.05,
};

const ALARM_COUNT = 6;

const DEFAULT_WORKLOAD = {
  invoicesPerMonth: 500,
  pagesPerInvoice: 1,
  averageFileMb: 0.2,
  // Files are kept: storage is priced on everything retained so far,
  // not just this month's intake. 60 months = the 5-year record
  // horizon discussed in OPERATIONS.md.
  retainedMonths: 60,
  // HTTP calls per invoice: slot + a few reads + one status move.
  httpRequestsPerInvoice: 5,
  // DynamoDB writes per invoice: transact (2 items), verification,
  // extraction, status move; reads: duplicate check path + list/get.
  dynamoWritesPerInvoice: 5,
  dynamoReadsPerInvoice: 6,
};

function roundCents(usd) {
  return Math.round(usd * 100) / 100;
}

/**
 * Estimate one month's bill. Returns per-line USD (rounded to cents for
 * display, total from unrounded lines) plus the inputs used, so a
 * reader can see exactly which assumptions produced the number.
 */
function estimateCost(workload = {}, prices = ASSUMED_PRICES_USD) {
  const w = { ...DEFAULT_WORKLOAD, ...workload };
  for (const [key, value] of Object.entries(w)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`workload.${key} must be a non-negative number`);
    }
  }
  const n = w.invoicesPerMonth;
  // Three functions run per invoice (HTTP, processor, worker); the
  // worker dominates duration. 256 MB = 0.25 GB.
  const lambdaRequests = n * 3;
  const lambdaGbSeconds = n * 0.25 * (0.2 + 0.2 + 2);
  const storedGb = (n * w.averageFileMb * w.retainedMonths) / 1024;

  const lines = {
    extraction: n * w.pagesPerInvoice * prices.textractPerPage,
    lambda:
      lambdaRequests * prices.lambdaPerRequest +
      lambdaGbSeconds * prices.lambdaPerGbSecond,
    httpApi: n * w.httpRequestsPerInvoice * prices.httpApiPerRequest,
    dynamodb:
      n * w.dynamoWritesPerInvoice * prices.dynamoPerWrite +
      n * w.dynamoReadsPerInvoice * prices.dynamoPerRead,
    s3Storage: storedGb * prices.s3PerGbMonth,
    s3Requests: n * prices.s3PerPut,
    sqs: n * 3 * prices.sqsPerRequest,
    monitoring:
      ALARM_COUNT * prices.cloudWatchPerAlarmMonth +
      prices.cloudWatchPerDashboardMonth +
      prices.logAllowanceMonth,
  };
  const totalUsd = Object.values(lines).reduce((sum, v) => sum + v, 0);
  return {
    workload: w,
    linesUsd: Object.fromEntries(
      Object.entries(lines).map(([k, v]) => [k, roundCents(v)])
    ),
    totalUsd: roundCents(totalUsd),
    perInvoiceUsd: n > 0 ? totalUsd / n : 0,
    storedGb: Math.round(storedGb * 100) / 100,
  };
}

// ----------------------------------------------------------- retention
//
// Invoices are financial records. In Australia they generally must be
// kept for 5 years, so cleanup NEVER auto-deletes an approved invoice,
// its file, or anything still in flight. Only two shapes are safe to
// remove, and only after a grace period:
//   - abandoned slots: `received`, no landed file ever verified, and
//     old enough that the 15-minute presigned PUT is long dead. The
//     duplicate guard goes with the record, so the supplier invoice
//     can be submitted again properly.
//   - rejected invoices past the dispute window: the file was wrong
//     (mismatch) or a reviewer rejected it with a reason; after the
//     window, record + guard + object versions may go.
// Everything else is reported as `attention` (stuck) or `keep`, never
// silently deleted. Dates come from the record itself; a record with
// unparseable dates is kept and flagged, not guessed at.
const RETENTION = {
  abandonedSlotDays: 30,
  rejectedKeepDays: 90,
  stuckReceivedDays: 2,
  stuckProcessingDays: 7,
};

const DAY_MS = 24 * 60 * 60 * 1000;

function ageDays(iso, nowMs) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (nowMs - t) / DAY_MS;
}

/**
 * Decide one record's fate. Returns { action, reason } where action is
 * 'delete-candidate', 'attention' or 'keep'. Pure: the caller decides
 * whether to act, and scripts/cleanup.js defaults to not acting.
 */
function retentionDecision(record, now = new Date(), policy = RETENTION) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!record || typeof record.status !== 'string') {
    return { action: 'attention', reason: 'record has no status' };
  }
  const sinceUpdate = ageDays(record.updatedAt || record.receivedAt, nowMs);
  if (sinceUpdate === null) {
    return { action: 'attention', reason: 'record dates are unparseable' };
  }

  switch (record.status) {
    case 'approved':
      return {
        action: 'keep',
        reason: 'approved invoice is a financial record; never auto-deleted',
      };
    case 'rejected':
      return sinceUpdate >= policy.rejectedKeepDays
        ? {
            action: 'delete-candidate',
            reason: `rejected ${Math.floor(sinceUpdate)} days ago, past the ${policy.rejectedKeepDays}-day dispute window`,
          }
        : {
            action: 'keep',
            reason: `rejected recently; kept ${policy.rejectedKeepDays} days for disputes`,
          };
    case 'received': {
      // A verified file would have moved it to processing/rejected, so
      // a long-lived `received` means the PUT never landed (or the
      // processor never ran — hence the attention window first).
      if (record.verification) {
        return {
          action: 'attention',
          reason: 'received but has a verification result; investigate, do not delete',
        };
      }
      if (sinceUpdate >= policy.abandonedSlotDays) {
        return {
          action: 'delete-candidate',
          reason: `upload slot abandoned ${Math.floor(sinceUpdate)} days ago; no file ever landed`,
        };
      }
      if (sinceUpdate >= policy.stuckReceivedDays) {
        return {
          action: 'attention',
          reason: `received ${Math.floor(sinceUpdate)} days with no landed file; check the processor alarm`,
        };
      }
      return { action: 'keep', reason: 'recently received, awaiting upload' };
    }
    case 'processing':
      if (!record.extraction && sinceUpdate >= policy.stuckProcessingDays) {
        return {
          action: 'attention',
          reason: `processing ${Math.floor(sinceUpdate)} days with no extraction verdict; check the DLQ alarm`,
        };
      }
      return { action: 'keep', reason: 'in review; a human decides, not cleanup' };
    default:
      return { action: 'attention', reason: `unknown status ${record.status}` };
  }
}

/** Bucket a list of records by decision, preserving input order. */
function planCleanup(records, now = new Date(), policy = RETENTION) {
  const plan = { deleteCandidates: [], attention: [], keep: [] };
  for (const record of records) {
    const decision = retentionDecision(record, now, policy);
    const entry = { record, ...decision };
    if (decision.action === 'delete-candidate') plan.deleteCandidates.push(entry);
    else if (decision.action === 'attention') plan.attention.push(entry);
    else plan.keep.push(entry);
  }
  return plan;
}

module.exports = {
  ALARM_COUNT,
  ASSUMED_PRICES_USD,
  DEFAULT_WORKLOAD,
  RETENTION,
  estimateCost,
  planCleanup,
  retentionDecision,
};
