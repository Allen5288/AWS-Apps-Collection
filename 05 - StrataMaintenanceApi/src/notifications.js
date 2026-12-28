'use strict';

// Day 4 notification rules, pure and tested offline. The handler owns
// publishing (SNS behind a small notifier seam); this file decides who
// hears about a request, when, and in what words.
//
// Two channels, split by the Day 1 urgency derivation — the resident's
// requested urgency never decides this, the stored urgency does:
//   immediate — safety-flagged or urgent: the manager is notified as
//               soon as the request is lodged. A stopped lift cannot
//               wait for tomorrow's email.
//   digest    — everything else: batched into one daily message, so a
//               cleaning request does not train the manager to ignore
//               the channel the lift alarm arrives on.
//
// Messages carry the triage facts (building, unit, category, title,
// location, request id) and nothing personal: no resident name, no
// contact email, no fault description. Email inboxes are forwarded,
// searched and kept; the request record is where personal details
// belong, behind the manager credential.

const { OPEN_STATUSES, compareForTriage } = require('./requests');

const DIGEST_WINDOW_HOURS = 24;
// A digest line per request, capped: SNS messages have a size limit and
// a manager will not read 400 lines anyway. The count stays exact and
// the overflow is named, never silently dropped.
const MAX_DIGEST_LINES = 50;
// SNS email subjects are truncated by the service at 100 characters;
// truncate here instead so the cut is ours and the request id (at the
// end of the subject) is what survives longest... it does not, so the
// id also leads the message body.
const MAX_SUBJECT_LENGTH = 99;

function notificationChannel(item) {
  return item.safetyFlag || item.urgency === 'urgent'
    ? 'immediate'
    : 'digest';
}

function truncateSubject(subject) {
  const ascii = String(subject).replace(/[^\x20-\x7E]/g, ' ');
  if (Buffer.byteLength(ascii, 'utf8') <= MAX_SUBJECT_LENGTH) return ascii;
  return `${ascii.slice(0, MAX_SUBJECT_LENGTH - 3)}...`;
}

function requestLine(item) {
  const where = item.location ? ` (${item.location})` : '';
  return (
    `- [${item.urgency}] ${item.buildingId} unit ${item.unit} — ` +
    `${item.category}: ${item.title}${where} ` +
    `(status ${item.status}, lodged ${item.createdAt}, id ${item.requestId})`
  );
}

function immediateNotification(item) {
  const flag = item.safetyFlag ? 'SAFETY' : 'URGENT';
  return {
    subject: truncateSubject(
      `[${flag}] ${item.buildingId} unit ${item.unit}: ${item.title}`,
    ),
    message: [
      `A ${item.safetyFlag ? 'safety-flagged' : 'urgent'} maintenance ` +
        'request has just been lodged.',
      '',
      requestLine(item),
      '',
      'Open the manager triage view for the full request, resident ' +
        'contact details and any verified photos.',
    ].join('\n'),
    // Attributes let subscriptions filter (e.g. an SMS subscription
    // that only takes kind=immediate) without parsing the message.
    attributes: {
      kind: 'immediate',
      buildingId: item.buildingId,
      urgency: item.urgency,
      safetyFlag: String(Boolean(item.safetyFlag)),
    },
  };
}

// Routine requests still open and lodged inside the last 24 hours.
// The window is (now - 24h, now]: a request lodged exactly at digest
// time belongs to that digest, and the next day's window starts after
// it, so nothing is digested twice and nothing falls between windows
// while the schedule runs daily. A missed run leaves a gap — the
// digest function has a CloudWatch alarm (template.yaml) precisely so
// a silent miss is itself noticed. Urgent/safety requests are excluded
// (already notified immediately), as are closed ones: the digest is a
// work list, not a history.
function digestCandidates(items, nowIso) {
  const now = Date.parse(nowIso);
  const windowStart = now - DIGEST_WINDOW_HOURS * 60 * 60 * 1000;
  return items
    .filter((item) => notificationChannel(item) === 'digest')
    .filter((item) => OPEN_STATUSES.includes(item.status))
    .filter((item) => {
      const created = Date.parse(item.createdAt);
      return created > windowStart && created <= now;
    })
    .sort(compareForTriage);
}

// Returns null when there is nothing to digest: no message is sent on a
// quiet day, so a digest in the inbox always means work arrived.
function buildDigest(items, nowIso) {
  const candidates = digestCandidates(items, nowIso);
  if (candidates.length === 0) return null;
  const shown = candidates.slice(0, MAX_DIGEST_LINES);
  const lines = [
    `${candidates.length} routine maintenance request(s) lodged in ` +
      'the last 24 hours, in triage order:',
    '',
    ...shown.map(requestLine),
  ];
  if (candidates.length > shown.length) {
    lines.push(
      '',
      `…and ${candidates.length - shown.length} more — see the ` +
        'manager triage view for the full queue.',
    );
  }
  lines.push(
    '',
    'Safety-flagged and urgent requests are not listed here; they ' +
      'notify immediately when lodged.',
  );
  return {
    subject: truncateSubject(
      `[Digest] ${candidates.length} routine maintenance request(s)`,
    ),
    message: lines.join('\n'),
    attributes: { kind: 'digest' },
    count: candidates.length,
  };
}

module.exports = {
  DIGEST_WINDOW_HOURS,
  MAX_DIGEST_LINES,
  MAX_SUBJECT_LENGTH,
  notificationChannel,
  immediateNotification,
  digestCandidates,
  buildDigest,
};
