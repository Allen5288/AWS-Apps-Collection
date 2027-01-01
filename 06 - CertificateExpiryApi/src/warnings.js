'use strict';

// Day 4 warning rules, pure and tested offline. The handler owns the
// schedule, the send-once claims and publishing (SNS behind a small
// notifier seam); this file decides what is newly worth warning about
// today, and in what words.
//
// A record warns at most twice in its life:
//   action-required — the first daily check inside its warning window
//                     (leadDays), while there is still time to renew;
//   expired         — the first daily check after the expiry date.
// Warning every day for 60 days would train the firm to ignore the
// channel, and the register list is already the standing work queue.
// A record first seen already expired warns once, as expired: a stale
// "due soon" for paper that has already lapsed helps nobody.

const { daysUntilExpiry, compareByExpiry } = require('./certificates');

const WARNING_STAGES = ['action-required', 'expired'];

// One line per certificate, capped: SNS messages have a size limit and
// nobody reads 400 lines anyway. The counts stay exact and the
// overflow is named, never silently dropped.
const MAX_WARNING_LINES = 50;
// SNS email subjects are truncated by the service at 100 characters;
// truncate here instead so the cut is ours.
const MAX_SUBJECT_LENGTH = 99;

// Which stage (if any) an item is in on a given day. Only active
// records warn: superseded and retired paper must never warn again,
// the same rule the derived actionRequired flag follows on reads.
function warningStageFor(item, asOf) {
  if (!item || item.status !== 'active') return null;
  const days = daysUntilExpiry(item.expiresOn, asOf);
  if (days === null) return null;
  if (days < 0) return 'expired';
  if (days <= item.leadDays) return 'action-required';
  return null;
}

// Today's candidates from a business's records, soonest expiry first.
// Whether a candidate has already been warned about is the handler's
// claim check, not decided here: this only says what stage each
// record is in today.
function warningCandidates(items, asOf) {
  return items
    .map((item) => ({ item, stage: warningStageFor(item, asOf) }))
    .filter((candidate) => candidate.stage !== null)
    .sort((a, b) => compareByExpiry(a.item, b.item));
}

// The calendar date in the firm's timezone for an instant. The
// schedule fires at 21:00 UTC, which is already tomorrow morning in
// Sydney; deriving "today" from the UTC date would warn a day late,
// every day. An unknown timezone throws, so a misconfigured deploy
// fails loudly (and alarms) instead of warning on the wrong day.
function dateOnlyInTimeZone(isoTimestamp, timeZone) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(isoTimestamp));
  } catch (err) {
    throw new Error(`unknown warning time zone: ${timeZone}`);
  }
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function truncateSubject(subject) {
  const ascii = String(subject).replace(/[^\x20-\x7E]/g, ' ');
  if (Buffer.byteLength(ascii, 'utf8') <= MAX_SUBJECT_LENGTH) return ascii;
  return `${ascii.slice(0, MAX_SUBJECT_LENGTH - 3)}...`;
}

function expiryPhrase(item, asOf) {
  const days = daysUntilExpiry(item.expiresOn, asOf);
  if (days < 0) {
    const ago = -days;
    return `expired ${ago} day${ago === 1 ? '' : 's'} ago`;
  }
  if (days === 0) return 'expires today';
  return `expires in ${days} day${days === 1 ? '' : 's'}`;
}

// Holder and type are the point of the message; the certificate
// number is not. Email inboxes are forwarded, searched and kept —
// the register record, behind the shared secret, is where numbers
// belong. Whether the paper itself is on file is stated because
// "renew it" and "find the document" are different jobs.
function warningLine({ item, stage }, asOf) {
  const flag = stage === 'expired' ? 'EXPIRED' : 'ACTION REQUIRED';
  const document = item.documentUploadId
    ? 'document on file'
    : 'no document on file';
  return (
    `- [${flag}] ${item.holderName} (${item.holderType}) — ` +
    `${item.certificateType}, expires ${item.expiresOn} ` +
    `(${expiryPhrase(item, asOf)}), ${document}, id ${item.certificateId}`
  );
}

// Returns null when there is nothing new to warn about: a quiet day
// sends nothing at all, so a warning in the inbox always means the
// register changed state today.
function buildWarningMessage(candidates, { businessId, asOf }) {
  if (candidates.length === 0) return null;
  const expired = candidates.filter((c) => c.stage === 'expired');
  const actionRequired = candidates.filter(
    (c) => c.stage === 'action-required',
  );
  // Expired first: lapsed paper outranks paper that is merely due.
  const ordered = [...expired, ...actionRequired];
  const shown = ordered.slice(0, MAX_WARNING_LINES);

  const summary = [];
  if (expired.length > 0) summary.push(`${expired.length} expired`);
  if (actionRequired.length > 0) {
    summary.push(`${actionRequired.length} newly action required`);
  }
  const lines = [
    `Certificate warnings for ${businessId} on ${asOf}: ` +
      `${summary.join(', ')}.`,
    '',
    ...shown.map((candidate) => warningLine(candidate, asOf)),
  ];
  if (ordered.length > shown.length) {
    lines.push(
      '',
      `...and ${ordered.length - shown.length} more — see the ` +
        'certificate register for the full list.',
    );
  }
  lines.push(
    '',
    'Each certificate warns once when it enters its warning window ' +
      'and once when it expires. Renewing a certificate supersedes ' +
      'the old record, which then never warns again.',
  );
  return {
    subject: truncateSubject(
      `[Certificates] ${businessId}: ${summary.join(', ')}`,
    ),
    message: lines.join('\n'),
    // Attributes let subscriptions filter (e.g. an SMS subscription
    // that only takes messages containing expired items) without
    // parsing the message.
    attributes: {
      kind: 'certificate-warning',
      businessId,
      asOf,
      expiredCount: String(expired.length),
      actionRequiredCount: String(actionRequired.length),
    },
    count: candidates.length,
    expiredCount: expired.length,
    actionRequiredCount: actionRequired.length,
  };
}

module.exports = {
  WARNING_STAGES,
  MAX_WARNING_LINES,
  warningStageFor,
  warningCandidates,
  dateOnlyInTimeZone,
  buildWarningMessage,
};
