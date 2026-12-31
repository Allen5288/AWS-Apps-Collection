'use strict';

// Pure rules for the certificate expiry tracker. No AWS calls here, so
// every rule is testable offline with `node --test`.
//
// A small trade firm lives or dies on paper it rarely looks at: an
// electrician's licence, public liability insurance, vehicle rego,
// test-and-tag, first aid. Each one has an expiry date, and the failure
// mode is quiet — nobody notices until a client, insurer or inspector
// asks. This module owns the date maths and validation so the handler
// only deals with HTTP and storage.

const crypto = require('node:crypto');

const HOLDER_TYPES = ['person', 'vehicle', 'business', 'equipment'];

const CERTIFICATE_TYPES = [
  'trade-licence',
  'insurance',
  'vehicle-registration',
  'test-and-tag',
  'first-aid',
  'working-at-heights',
  'confined-space',
  'other',
];

// Default warning window per type, in days before expiry. Insurance and
// licences take weeks to renew (quotes, paperwork), so they warn early;
// a vehicle rego can be paid the same day.
const DEFAULT_LEAD_DAYS = {
  'trade-licence': 60,
  insurance: 60,
  'vehicle-registration': 14,
  'test-and-tag': 30,
  'first-aid': 30,
  'working-at-heights': 30,
  'confined-space': 30,
  other: 30,
};

const STATUSES = ['active', 'superseded', 'retired'];

// Why a record stops being tracked without a renewal. An enum, not free
// text, so a later report can group retirements without parsing prose.
const RETIRE_REASONS = [
  'holder-left',
  'vehicle-sold',
  'equipment-decommissioned',
  'no-longer-required',
  'recorded-in-error',
  'other',
];

const MAX_LEAD_DAYS = 365;
// Ten years out is a typo (2036 for 2026), not a real expiry.
const MAX_YEARS_AHEAD = 10;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanString(v) {
  return typeof v === 'string' ? v.trim() : '';
}

// Strict YYYY-MM-DD with a real calendar date: 2026-02-30 is rejected,
// not rolled over to March the way Date parsing would.
function parseDateOnly(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function dateOnlyOf(isoTimestamp) {
  // Clock seam returns an ISO timestamp; the tracker works in whole
  // days, so only the date part matters.
  return String(isoTimestamp).slice(0, 10);
}

// Whole days from asOf to expiresOn. Negative means already expired.
// Both sides are date-only UTC midnights, so daylight saving and the
// time of day can never shift the answer by one.
function daysUntilExpiry(expiresOn, asOf) {
  const a = parseDateOnly(asOf);
  const b = parseDateOnly(expiresOn);
  if (a === null || b === null) return null;
  return Math.round((b - a) / 86400000);
}

function bucketFor(days) {
  if (days < 0) return 'expired';
  if (days <= 7) return 'due-7';
  if (days <= 30) return 'due-30';
  if (days <= 90) return 'due-90';
  return 'current';
}

const BUCKETS = ['expired', 'due-7', 'due-30', 'due-90', 'current'];

function normalise(value) {
  return cleanString(value).toLowerCase().replace(/\s+/g, ' ');
}

// One active record per holder + type + expiry date. Recording the same
// insurance policy twice (once from the email, once from the portal)
// must be a 409, not two rows that both warn. A renewal has a new
// expiry date, so it never collides with this fingerprint; Day 2
// supersedes the old record when a renewal lands.
function fingerprintFor(value) {
  const parts = [
    value.businessId,
    value.holderType,
    normalise(value.holderName),
    value.certificateType,
    value.expiresOn,
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

// Validate a create payload. Reports every field error at once and
// drops unknown fields, so a caller cannot smuggle in a status or an
// id of their own choosing. `today` is a YYYY-MM-DD string from the
// handler's clock seam.
function validateCreateCertificate(body, today) {
  const errors = [];
  if (!isPlainObject(body)) {
    return { errors: ['body must be a JSON object'], value: null };
  }

  const businessId = cleanString(body.businessId);
  if (!businessId) errors.push('businessId is required');
  if (businessId.length > 64) errors.push('businessId must be at most 64 characters');

  const holderType = cleanString(body.holderType).toLowerCase();
  if (!HOLDER_TYPES.includes(holderType)) {
    errors.push(`holderType must be one of: ${HOLDER_TYPES.join(', ')}`);
  }

  const holderName = cleanString(body.holderName);
  if (!holderName) errors.push('holderName is required');
  if (holderName.length > 120) errors.push('holderName must be at most 120 characters');

  const certificateType = cleanString(body.certificateType).toLowerCase();
  if (!CERTIFICATE_TYPES.includes(certificateType)) {
    errors.push(`certificateType must be one of: ${CERTIFICATE_TYPES.join(', ')}`);
  }

  const certificateNumber = cleanString(body.certificateNumber);
  if (certificateNumber.length > 64) {
    errors.push('certificateNumber must be at most 64 characters');
  }

  const issuer = cleanString(body.issuer);
  if (issuer.length > 120) errors.push('issuer must be at most 120 characters');

  const expiresOn = cleanString(body.expiresOn);
  const expiresMs = parseDateOnly(expiresOn);
  if (expiresMs === null) {
    errors.push('expiresOn must be a real date in YYYY-MM-DD format');
  } else {
    const todayMs = parseDateOnly(today);
    if (todayMs !== null) {
      const maxMs = Date.UTC(
        new Date(todayMs).getUTCFullYear() + MAX_YEARS_AHEAD,
        new Date(todayMs).getUTCMonth(),
        new Date(todayMs).getUTCDate(),
      );
      if (expiresMs > maxMs) {
        errors.push(`expiresOn must be within ${MAX_YEARS_AHEAD} years`);
      }
    }
  }

  let issuedOn = cleanString(body.issuedOn);
  if (issuedOn) {
    const issuedMs = parseDateOnly(issuedOn);
    if (issuedMs === null) {
      errors.push('issuedOn must be a real date in YYYY-MM-DD format');
    } else if (expiresMs !== null && issuedMs > expiresMs) {
      errors.push('issuedOn must not be after expiresOn');
    }
  } else {
    issuedOn = null;
  }

  let leadDays = DEFAULT_LEAD_DAYS[certificateType];
  if (body.leadDays !== undefined) {
    if (!Number.isInteger(body.leadDays) || body.leadDays < 0 || body.leadDays > MAX_LEAD_DAYS) {
      errors.push(`leadDays must be an integer between 0 and ${MAX_LEAD_DAYS}`);
    } else {
      leadDays = body.leadDays;
    }
  }

  if (errors.length > 0) return { errors, value: null };

  const value = {
    businessId,
    holderType,
    holderName,
    certificateType,
    certificateNumber: certificateNumber || null,
    issuer: issuer || null,
    issuedOn,
    expiresOn,
    leadDays,
    status: 'active',
  };
  value.fingerprint = fingerprintFor(value);
  return { errors, value };
}

// Validate a renewal of an existing active record. A renewal is new
// paper for the same holder and type, so those fields are inherited
// from the old record and cannot be changed here — a different holder
// or type is a new certificate, not a renewal. The certificate number
// and issuer are NOT inherited: they belong to the new document, and
// carrying the old policy number forward would silently corrupt the
// register. The warning window does carry over unless overridden,
// because it is the firm's preference, not a property of the paper.
// The new expiry must be strictly later than the old one; an equal or
// earlier date is a duplicate or a correction, never a renewal.
function validateRenewal(body, existing, today) {
  const errors = [];
  if (!isPlainObject(body)) {
    return { errors: ['body must be a JSON object'], value: null };
  }

  const businessId = cleanString(body.businessId);
  if (!businessId) errors.push('businessId is required');
  if (businessId.length > 64) errors.push('businessId must be at most 64 characters');

  const certificateNumber = cleanString(body.certificateNumber);
  if (certificateNumber.length > 64) {
    errors.push('certificateNumber must be at most 64 characters');
  }

  const issuer = cleanString(body.issuer);
  if (issuer.length > 120) errors.push('issuer must be at most 120 characters');

  const expiresOn = cleanString(body.expiresOn);
  const expiresMs = parseDateOnly(expiresOn);
  if (expiresMs === null) {
    errors.push('expiresOn must be a real date in YYYY-MM-DD format');
  } else {
    const existingMs = parseDateOnly(existing.expiresOn);
    if (existingMs !== null && expiresMs <= existingMs) {
      errors.push(
        `expiresOn must be after the current expiry date (${existing.expiresOn})`,
      );
    }
    const todayMs = parseDateOnly(today);
    if (todayMs !== null) {
      const maxMs = Date.UTC(
        new Date(todayMs).getUTCFullYear() + MAX_YEARS_AHEAD,
        new Date(todayMs).getUTCMonth(),
        new Date(todayMs).getUTCDate(),
      );
      if (expiresMs > maxMs) {
        errors.push(`expiresOn must be within ${MAX_YEARS_AHEAD} years`);
      }
    }
  }

  let issuedOn = cleanString(body.issuedOn);
  if (issuedOn) {
    const issuedMs = parseDateOnly(issuedOn);
    if (issuedMs === null) {
      errors.push('issuedOn must be a real date in YYYY-MM-DD format');
    } else if (expiresMs !== null && issuedMs > expiresMs) {
      errors.push('issuedOn must not be after expiresOn');
    }
  } else {
    issuedOn = null;
  }

  let leadDays = existing.leadDays;
  if (body.leadDays !== undefined) {
    if (!Number.isInteger(body.leadDays) || body.leadDays < 0 || body.leadDays > MAX_LEAD_DAYS) {
      errors.push(`leadDays must be an integer between 0 and ${MAX_LEAD_DAYS}`);
    } else {
      leadDays = body.leadDays;
    }
  }

  if (errors.length > 0) return { errors, value: null };

  const value = {
    businessId: existing.businessId,
    holderType: existing.holderType,
    holderName: existing.holderName,
    certificateType: existing.certificateType,
    certificateNumber: certificateNumber || null,
    issuer: issuer || null,
    issuedOn,
    expiresOn,
    leadDays,
    status: 'active',
    supersedesCertificateId: existing.certificateId,
  };
  value.fingerprint = fingerprintFor(value);
  return { errors, value };
}

// Validate a retire request: the holder has left, the vehicle is sold,
// the paper is no longer required. The record is kept as history; only
// its status changes, so it stops warning without being erased.
function validateRetire(body) {
  const errors = [];
  if (!isPlainObject(body)) {
    return { errors: ['body must be a JSON object'], value: null };
  }
  const businessId = cleanString(body.businessId);
  if (!businessId) errors.push('businessId is required');
  if (businessId.length > 64) errors.push('businessId must be at most 64 characters');

  let reason = cleanString(body.reason).toLowerCase();
  if (reason && !RETIRE_REASONS.includes(reason)) {
    errors.push(`reason must be one of: ${RETIRE_REASONS.join(', ')}`);
  }
  if (!reason) reason = null;

  if (errors.length > 0) return { errors, value: null };
  return { errors, value: { businessId, reason } };
}

// Public shape: stored fields plus the derived expiry view for a given
// day. The bucket and action flag are computed on read, never stored,
// so they can never go stale overnight.
function toPublicCertificate(item, asOf) {
  const days = daysUntilExpiry(item.expiresOn, asOf);
  return {
    certificateId: item.certificateId,
    businessId: item.businessId,
    holderType: item.holderType,
    holderName: item.holderName,
    certificateType: item.certificateType,
    certificateNumber: item.certificateNumber,
    issuer: item.issuer,
    issuedOn: item.issuedOn,
    expiresOn: item.expiresOn,
    leadDays: item.leadDays,
    status: item.status,
    // Lineage / lifecycle fields, null on records that have not been
    // through a renewal or retirement (including every Day 1 record).
    supersedesCertificateId: item.supersedesCertificateId || null,
    supersededByCertificateId: item.supersededByCertificateId || null,
    supersededAt: item.supersededAt || null,
    retiredAt: item.retiredAt || null,
    retireReason: item.retireReason || null,
    // Day 3: the verified document on file, or null. Only a landed
    // file that matched its upload slot's declaration is recorded
    // here; pending and rejected slots never appear on the record,
    // and the bucket/object key are never exposed.
    document: item.documentUploadId
      ? {
          status: 'verified',
          uploadId: item.documentUploadId,
          fileName: item.documentFileName,
          contentType: item.documentContentType,
          sizeBytes: item.documentSizeBytes,
          sha256: item.documentSha256 || null,
          verifiedAt: item.documentVerifiedAt,
        }
      : null,
    daysUntilExpiry: days,
    bucket: bucketFor(days),
    // Only an active record can require action. A superseded or
    // retired record keeps its date-derived bucket for history, but
    // must never warn again — that is the point of superseding it.
    actionRequired: item.status === 'active' && days <= item.leadDays,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

// Soonest expiry first — the list is a work queue, not an archive.
// Holder name breaks ties so the order is stable.
function compareByExpiry(a, b) {
  if (a.expiresOn !== b.expiresOn) return a.expiresOn < b.expiresOn ? -1 : 1;
  const ha = normalise(a.holderName);
  const hb = normalise(b.holderName);
  if (ha !== hb) return ha < hb ? -1 : 1;
  return 0;
}

module.exports = {
  HOLDER_TYPES,
  CERTIFICATE_TYPES,
  DEFAULT_LEAD_DAYS,
  BUCKETS,
  STATUSES,
  RETIRE_REASONS,
  parseDateOnly,
  dateOnlyOf,
  daysUntilExpiry,
  bucketFor,
  fingerprintFor,
  validateCreateCertificate,
  validateRenewal,
  validateRetire,
  toPublicCertificate,
  compareByExpiry,
};
