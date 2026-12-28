'use strict';

// Days 1-2: pure maintenance-request logic. Nothing here calls AWS, so the
// rules that matter to a strata manager — what counts as urgent, what
// counts as a duplicate, what a valid request looks like — are tested
// offline with node --test. src/handler.js is the only AWS-aware file.

// Categories a resident can pick. The list is deliberately short and in
// resident language, not trade language: a resident knows "the lift is
// stuck", not which contractor fixes it. The manager maps category to
// trade during triage (Day 2).
const CATEGORIES = [
  'water-leak',
  'electrical',
  'lift',
  'plumbing',
  'doors-and-locks',
  'lighting',
  'cleaning',
  'noise',
  'common-area',
  'other',
];

// These categories are urgent no matter what the resident selects.
// A burst pipe floods the units below, an electrical fault can start a
// fire, and a stopped lift can trap someone or strand a resident who
// cannot use stairs. Letting a resident file one of these as "low"
// because they are being polite is how a small job becomes a big claim,
// so the category sets a floor the resident's choice cannot go below.
const URGENT_CATEGORIES = new Set(['water-leak', 'electrical', 'lift']);

// Safety flag is narrower than urgent: it marks requests where someone
// could be hurt right now (shock, entrapment), as opposed to property
// damage in progress (water). Day 4 uses it to page the manager instead
// of sending a routine notification.
const SAFETY_CATEGORIES = new Set(['electrical', 'lift']);

const URGENCIES = ['low', 'normal', 'high', 'urgent'];
const URGENCY_RANK = { low: 0, normal: 1, high: 2, urgent: 3 };

const { retentionExpiresAt, retentionExpiresAtIso } = require('./retention');

const INITIAL_STATUS = 'lodged';
const OPEN_STATUSES = ['lodged', 'triaged', 'scheduled', 'in-progress'];
const TERMINAL_STATUSES = ['completed', 'cancelled'];
const STATUSES = [...OPEN_STATUSES, ...TERMINAL_STATUSES];

// Day 2 status workflow. Forward only, one step at a time, so a job
// cannot jump from "lodged" to "completed" without anyone triaging or
// scheduling it, and a completed/cancelled job cannot be quietly
// reopened (lodge a new request instead — closing removes the duplicate
// guard, so that works). Two deliberate exceptions: any open request can
// be cancelled (resident fixed it, lodged by mistake, duplicate of a job
// under a different title), and in-progress can go back to scheduled
// when a tradie needs parts and a return visit. "Open" means not
// completed/cancelled, which is what the duplicate guard keys off.
const TRANSITIONS = {
  lodged: ['triaged', 'cancelled'],
  triaged: ['scheduled', 'cancelled'],
  scheduled: ['in-progress', 'cancelled'],
  'in-progress': ['scheduled', 'completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

function allowedTransitions(status) {
  return [...(TRANSITIONS[status] || [])];
}

function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status);
}

const LIMITS = {
  buildingId: 64,
  unit: 16,
  residentName: 80,
  title: 120,
  description: 2000,
  location: 120,
  note: 500,
  assignedTo: 80,
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

// Deliberately simple: one @, something either side, a dot in the domain.
// Full RFC validation rejects real addresses; the real check is whether
// mail to it bounces, which is a Day 4 notification concern.
function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// Urgency the request is stored with: the higher of what the resident
// asked for and the category floor. `raisedByCategory` records when the
// system overrode the resident, so the manager can see why a request the
// resident called "low" is sitting at the top of the list.
function deriveUrgency(category, requestedUrgency) {
  const requested = URGENCIES.includes(requestedUrgency)
    ? requestedUrgency
    : 'normal';
  const floor = URGENT_CATEGORIES.has(category) ? 'urgent' : 'low';
  const urgency =
    URGENCY_RANK[floor] > URGENCY_RANK[requested] ? floor : requested;
  return {
    urgency,
    requestedUrgency: requested,
    raisedByCategory: urgency !== requested,
    safetyFlag: SAFETY_CATEGORIES.has(category),
  };
}

// Duplicate fingerprint: same building, same unit, same category, same
// normalised title. "Leaking tap!!" and "leaking tap" from unit 4B are
// the same job lodged twice; "leaking tap" from 5B is a different job.
// Description is excluded on purpose — residents reword it on a retry,
// and the title is the part they copy.
function normaliseForFingerprint(value) {
  return cleanString(value)
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function fingerprintFor({ buildingId, unit, category, title }) {
  return [
    normaliseForFingerprint(buildingId),
    normaliseForFingerprint(unit),
    category,
    normaliseForFingerprint(title),
  ].join('|');
}

// Validate and normalise a create payload. Returns { errors, value }:
// errors is a list of { field, message } so a form can highlight every
// problem in one round trip; value is only set when errors is empty.
// Unknown fields are dropped, never stored — a resident's request should
// not become a place to stash arbitrary data.
function validateCreateRequest(body) {
  const errors = [];
  if (!isPlainObject(body)) {
    return {
      errors: [{ field: 'body', message: 'request body must be a JSON object' }],
      value: null,
    };
  }

  const buildingId = cleanString(body.buildingId);
  if (!buildingId) {
    errors.push({ field: 'buildingId', message: 'buildingId is required' });
  } else if (buildingId.length > LIMITS.buildingId) {
    errors.push({
      field: 'buildingId',
      message: `buildingId must be at most ${LIMITS.buildingId} characters`,
    });
  }

  // Unit is a label, not a number: "4B", "G02" and "Penthouse" are all
  // real. Required, because "a leak somewhere in the building" gives the
  // manager nothing to act on; common-area faults use unit "common".
  const unit = cleanString(body.unit);
  if (!unit) {
    errors.push({
      field: 'unit',
      message: 'unit is required (use "common" for common-area faults)',
    });
  } else if (unit.length > LIMITS.unit) {
    errors.push({
      field: 'unit',
      message: `unit must be at most ${LIMITS.unit} characters`,
    });
  }

  const category = cleanString(body.category).toLowerCase();
  if (!CATEGORIES.includes(category)) {
    errors.push({
      field: 'category',
      message: `category must be one of: ${CATEGORIES.join(', ')}`,
    });
  }

  const title = cleanString(body.title);
  if (title.length < 5) {
    errors.push({
      field: 'title',
      message: 'title is required and must be at least 5 characters',
    });
  } else if (title.length > LIMITS.title) {
    errors.push({
      field: 'title',
      message: `title must be at most ${LIMITS.title} characters`,
    });
  }

  const description = cleanString(body.description);
  if (description.length < 10) {
    errors.push({
      field: 'description',
      message:
        'description is required and must be at least 10 characters — where, since when, how bad',
    });
  } else if (description.length > LIMITS.description) {
    errors.push({
      field: 'description',
      message: `description must be at most ${LIMITS.description} characters`,
    });
  }

  const residentName = cleanString(body.residentName);
  if (residentName.length > LIMITS.residentName) {
    errors.push({
      field: 'residentName',
      message: `residentName must be at most ${LIMITS.residentName} characters`,
    });
  }

  const contactEmail = cleanString(body.contactEmail).toLowerCase();
  if (contactEmail && !looksLikeEmail(contactEmail)) {
    errors.push({
      field: 'contactEmail',
      message: 'contactEmail must be a valid email address',
    });
  }

  const location = cleanString(body.location);
  if (location.length > LIMITS.location) {
    errors.push({
      field: 'location',
      message: `location must be at most ${LIMITS.location} characters`,
    });
  }

  let requestedUrgency = 'normal';
  if (body.urgency !== undefined) {
    requestedUrgency = cleanString(body.urgency).toLowerCase();
    if (!URGENCIES.includes(requestedUrgency)) {
      errors.push({
        field: 'urgency',
        message: `urgency must be one of: ${URGENCIES.join(', ')}`,
      });
    }
  }

  if (errors.length > 0) return { errors, value: null };

  const derived = deriveUrgency(category, requestedUrgency);
  const value = {
    buildingId,
    unit,
    category,
    title,
    description,
    status: INITIAL_STATUS,
    urgency: derived.urgency,
    requestedUrgency: derived.requestedUrgency,
    raisedByCategory: derived.raisedByCategory,
    safetyFlag: derived.safetyFlag,
  };
  if (residentName) value.residentName = residentName;
  if (contactEmail) value.contactEmail = contactEmail;
  if (location) value.location = location;
  value.fingerprint = fingerprintFor(value);
  return { errors, value };
}

// Validate a status-transition payload against the request's current
// status. Returns { errors, conflict, value }:
//   errors   — field problems (400): unknown status, missing note where
//              one is required, a schedule time in the past, ...
//   conflict — the payload is well-formed but the move is not allowed
//              from the current status, or the caller's expectedStatus /
//              expectedUpdatedAt is stale (409, with allowedTransitions
//              so the manager UI can offer the right buttons)
//   value    — normalised { toStatus, note?, scheduledFor?, assignedTo? }
// Rules per move: scheduling needs a future scheduledFor (a job booked
// for yesterday is a data-entry slip, not a plan); completing and
// cancelling need a note, because "closed, no reason recorded" is how
// residents end up re-lodging and managers end up re-arguing.
function validateTransition(current, body, nowIso) {
  const errors = [];
  if (!isPlainObject(body)) {
    return {
      errors: [{ field: 'body', message: 'request body must be a JSON object' }],
      conflict: null,
      value: null,
    };
  }

  const toStatus = cleanString(body.status).toLowerCase();
  if (!STATUSES.includes(toStatus)) {
    errors.push({
      field: 'status',
      message: `status must be one of: ${STATUSES.join(', ')}`,
    });
  }

  const note = cleanString(body.note);
  if (note.length > LIMITS.note) {
    errors.push({
      field: 'note',
      message: `note must be at most ${LIMITS.note} characters`,
    });
  } else if (
    (toStatus === 'completed' || toStatus === 'cancelled') &&
    note.length < 5
  ) {
    errors.push({
      field: 'note',
      message: `note is required when marking ${toStatus} — what was done, or why it is not being done`,
    });
  }

  const assignedTo = cleanString(body.assignedTo);
  if (assignedTo.length > LIMITS.assignedTo) {
    errors.push({
      field: 'assignedTo',
      message: `assignedTo must be at most ${LIMITS.assignedTo} characters`,
    });
  } else if (
    assignedTo &&
    !['triaged', 'scheduled', 'in-progress'].includes(toStatus)
  ) {
    errors.push({
      field: 'assignedTo',
      message: 'assignedTo only applies when triaging, scheduling or starting work',
    });
  }

  let scheduledFor = '';
  if (body.scheduledFor !== undefined) {
    scheduledFor = cleanString(body.scheduledFor);
    const when = Date.parse(scheduledFor);
    if (!scheduledFor || Number.isNaN(when)) {
      errors.push({
        field: 'scheduledFor',
        message: 'scheduledFor must be an ISO 8601 date-time',
      });
    } else if (nowIso && when <= Date.parse(nowIso)) {
      errors.push({
        field: 'scheduledFor',
        message: 'scheduledFor must be in the future',
      });
    } else {
      scheduledFor = new Date(when).toISOString();
    }
    if (toStatus !== 'scheduled') {
      errors.push({
        field: 'scheduledFor',
        message: 'scheduledFor only applies when scheduling',
      });
    }
  } else if (toStatus === 'scheduled') {
    errors.push({
      field: 'scheduledFor',
      message: 'scheduledFor is required when scheduling',
    });
  }

  if (errors.length > 0) return { errors, conflict: null, value: null };

  // Stale-view guard: a manager acting on an old screen says what they
  // saw; if the request has moved since, that is a conflict to refresh
  // from, not a move to apply blindly. The store repeats this check
  // conditionally at write time, so two managers racing still resolve
  // to one winner.
  const expectedStatus = cleanString(body.expectedStatus).toLowerCase();
  const expectedUpdatedAt = cleanString(body.expectedUpdatedAt);
  if (
    (expectedStatus && expectedStatus !== current.status) ||
    (expectedUpdatedAt && expectedUpdatedAt !== current.updatedAt)
  ) {
    return {
      errors: [],
      conflict: {
        message: 'request has changed since it was read; refresh and retry',
        currentStatus: current.status,
        allowedTransitions: allowedTransitions(current.status),
      },
      value: null,
    };
  }

  if (!allowedTransitions(current.status).includes(toStatus)) {
    return {
      errors: [],
      conflict: {
        message: `cannot move a ${current.status} request to ${toStatus}`,
        currentStatus: current.status,
        allowedTransitions: allowedTransitions(current.status),
      },
      value: null,
    };
  }

  const value = { toStatus };
  if (note) value.note = note;
  if (assignedTo) value.assignedTo = assignedTo;
  if (scheduledFor) value.scheduledFor = scheduledFor;
  return { errors, conflict: null, value };
}

// History is append-only and stored as a JSON string on the item
// (historyJson), so the flat string/boolean marshalling in handler.js
// needs no new types and the whole audit trail moves atomically with
// the status change that produced it. A building's request history is
// short; if it ever outgrows one item, entries become their own items.
function parseHistory(item) {
  if (!item || !item.historyJson) return [];
  try {
    const parsed = JSON.parse(item.historyJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function initialHistory(at, byRole) {
  return JSON.stringify([{ to: INITIAL_STATUS, at, by: byRole }]);
}

// Pure transition: returns the updated item, leaving the input alone.
// The handler hands this to the store, which writes it conditionally on
// the status/updatedAt it was derived from.
function applyTransition(item, value, at, byRole) {
  const entry = { from: item.status, to: value.toStatus, at, by: byRole };
  if (value.note) entry.note = value.note;
  if (value.assignedTo) entry.assignedTo = value.assignedTo;
  if (value.scheduledFor) entry.scheduledFor = value.scheduledFor;

  const updated = {
    ...item,
    status: value.toStatus,
    updatedAt: at,
    historyJson: JSON.stringify([...parseHistory(item), entry]),
  };
  if (value.assignedTo) updated.assignedTo = value.assignedTo;
  if (value.scheduledFor) updated.scheduledFor = value.scheduledFor;
  if (value.toStatus === 'completed') updated.completedAt = at;
  if (value.toStatus === 'cancelled') updated.cancelledAt = at;
  // Day 5 retention: closing starts the two-year clock. The expiry is
  // stamped in the same conditional write as the status change, so a
  // closed request can never exist without its deletion date, and an
  // open request never carries one.
  if (isTerminal(value.toStatus)) {
    const expiresAt = retentionExpiresAt(at);
    if (expiresAt !== null) updated.retentionExpiresAt = expiresAt;
  }
  return updated;
}

// Shape returned to callers. The fingerprint and DynamoDB keys stay
// internal; everything else the manager needs for triage is here.
function toPublicRequest(item) {
  if (!item) return null;
  const out = {
    requestId: item.requestId,
    buildingId: item.buildingId,
    unit: item.unit,
    category: item.category,
    title: item.title,
    description: item.description,
    status: item.status,
    urgency: item.urgency,
    requestedUrgency: item.requestedUrgency,
    raisedByCategory: item.raisedByCategory,
    safetyFlag: item.safetyFlag,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
  if (item.residentName) out.residentName = item.residentName;
  if (item.contactEmail) out.contactEmail = item.contactEmail;
  if (item.location) out.location = item.location;
  if (item.assignedTo) out.assignedTo = item.assignedTo;
  if (item.scheduledFor) out.scheduledFor = item.scheduledFor;
  if (item.completedAt) out.completedAt = item.completedAt;
  if (item.cancelledAt) out.cancelledAt = item.cancelledAt;
  const retention = retentionExpiresAtIso(item);
  if (retention) out.retentionExpiresAt = retention;
  out.history = parseHistory(item);
  out.allowedTransitions = allowedTransitions(item.status);
  return out;
}

// List ordering for the manager's triage queue: safety first, then
// urgency, then oldest first (the job waiting longest wins ties).
// DynamoDB returns building items in key order, so the handler sorts
// each page with this comparator; a building's open queue is small
// enough that page-level sorting is honest for Day 1, and the README
// says so.
function compareForTriage(a, b) {
  if (a.safetyFlag !== b.safetyFlag) return a.safetyFlag ? -1 : 1;
  const byUrgency = URGENCY_RANK[b.urgency] - URGENCY_RANK[a.urgency];
  if (byUrgency !== 0) return byUrgency;
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

module.exports = {
  CATEGORIES,
  URGENT_CATEGORIES,
  SAFETY_CATEGORIES,
  URGENCIES,
  INITIAL_STATUS,
  OPEN_STATUSES,
  TERMINAL_STATUSES,
  STATUSES,
  TRANSITIONS,
  LIMITS,
  deriveUrgency,
  fingerprintFor,
  normaliseForFingerprint,
  validateCreateRequest,
  allowedTransitions,
  isTerminal,
  validateTransition,
  parseHistory,
  initialHistory,
  applyTransition,
  toPublicRequest,
  compareForTriage,
};
