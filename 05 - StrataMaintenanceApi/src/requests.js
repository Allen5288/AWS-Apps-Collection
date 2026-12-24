'use strict';

// Day 1: pure maintenance-request logic. Nothing here calls AWS, so the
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

// Day 1 only creates requests, so every request starts here. The full
// workflow (triaged -> scheduled -> in-progress -> completed, plus
// cancelled) arrives on Day 2; "open" means not completed/cancelled,
// which is what the duplicate guard keys off.
const INITIAL_STATUS = 'lodged';
const OPEN_STATUSES = ['lodged', 'triaged', 'scheduled', 'in-progress'];

const LIMITS = {
  buildingId: 64,
  unit: 16,
  residentName: 80,
  title: 120,
  description: 2000,
  location: 120,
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
  LIMITS,
  deriveUrgency,
  fingerprintFor,
  normaliseForFingerprint,
  validateCreateRequest,
  toPublicRequest,
  compareForTriage,
};
