'use strict';

const crypto = require('node:crypto');

// Invoice Inbox case, Days 1-3: validate invoice metadata, decide where
// the uploaded file will live, fingerprint an invoice so the same supplier
// invoice can never be booked twice, and (Day 2) parse the read-side query
// and status-move requests. Everything in this module is pure — no AWS
// calls — so it can be tested offline with `node --test`.

const MAX_AMOUNT_CENTS = 100_000_000; // $1,000,000 sanity cap, not a price list.
const MAX_FILE_BYTES = 10 * 1024 * 1024; // Supplier PDFs/scans; bigger is a mistake or abuse.
const UPLOAD_TTL_SECONDS = 15 * 60;
const DEFAULT_PAGE_LIMIT = 25;
const MAX_PAGE_LIMIT = 100;

const STATUSES = ['received', 'processing', 'approved', 'rejected'];

// Forward-only review flow. `approved` and `rejected` are terminal: an
// approved invoice is ready to pay, a rejected one needs a corrected
// re-issue from the supplier rather than a quiet status flip back.
const TRANSITIONS = {
  received: ['processing', 'rejected'],
  processing: ['approved', 'rejected'],
  approved: [],
  rejected: [],
};

const FILE_TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

function requireString(value, field, maxLength) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} is required and must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

function requireCents(value, field, { allowZero = false } = {}) {
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(value) || value < min || value > MAX_AMOUNT_CENTS) {
    throw new ValidationError(
      `${field} must be an integer number of cents between ${min} and ${MAX_AMOUNT_CENTS}`
    );
  }
  return value;
}

function requireFirmId(value) {
  const firmId = requireString(value, 'firmId', 64);
  if (firmId.includes('#') || firmId.includes('/')) {
    throw new ValidationError('firmId must not contain "#" or "/"');
  }
  return firmId;
}

function requireInvoiceId(value) {
  const invoiceId = requireString(value, 'invoiceId', 128);
  if (invoiceId.includes('#') || invoiceId.includes('/')) {
    throw new ValidationError('invoiceId must not contain "#" or "/"');
  }
  return invoiceId;
}

function optionalString(value, field, maxLength) {
  if (value === undefined || value === null) return null;
  return requireString(value, field, maxLength);
}

// Australian Business Number checksum: subtract 1 from the first digit,
// weight the digits, and the total must divide by 89. Catching a mistyped
// ABN at intake is cheaper than chasing it at BAS time.
const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

function isValidAbn(value) {
  const digits = String(value).replace(/\s+/g, '');
  if (!/^\d{11}$/.test(digits)) return false;
  const nums = digits.split('').map(Number);
  nums[0] -= 1;
  const total = nums.reduce((sum, digit, i) => sum + digit * ABN_WEIGHTS[i], 0);
  return total % 89 === 0;
}

function normaliseDate(value, field) {
  const text = requireString(value, field, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new ValidationError(`${field} must be a date in YYYY-MM-DD form`);
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  // Reject rollovers such as 2026-02-31 silently becoming 3 March.
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ValidationError(`${field} is not a real calendar date`);
  }
  return text;
}

function normaliseFile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('file is required and must be an object');
  }
  const fileName = requireString(raw.fileName, 'file.fileName', 160);
  // The name ends up inside an S3 key: no path separators, no traversal.
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new ValidationError('file.fileName must be a plain file name, not a path');
  }
  const dot = fileName.lastIndexOf('.');
  const extension = dot === -1 ? '' : fileName.slice(dot).toLowerCase();
  const expectedType = FILE_TYPES[extension];
  if (!expectedType) {
    throw new ValidationError('file.fileName must end in .pdf, .png, .jpg or .jpeg');
  }
  const contentType = requireString(raw.contentType, 'file.contentType', 80).toLowerCase();
  if (contentType !== expectedType) {
    throw new ValidationError(`file.contentType must be ${expectedType} for a ${extension} file`);
  }
  if (!Number.isInteger(raw.sizeBytes) || raw.sizeBytes < 1 || raw.sizeBytes > MAX_FILE_BYTES) {
    throw new ValidationError(`file.sizeBytes must be an integer between 1 and ${MAX_FILE_BYTES}`);
  }
  let sha256 = null;
  if (raw.sha256 !== undefined) {
    sha256 = requireString(raw.sha256, 'file.sha256', 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new ValidationError('file.sha256 must be 64 hex characters');
    }
  }
  return { fileName, contentType, sizeBytes: raw.sizeBytes, sha256 };
}

/**
 * Validate and normalise one upload-slot request. Unknown fields are
 * dropped rather than stored, so a caller cannot smuggle arbitrary
 * attributes into the table.
 */
function normaliseUploadRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('body must be a JSON object');
  }

  const firmId = requireFirmId(raw.firmId);
  const supplierName = requireString(raw.supplierName, 'supplierName', 120);
  const invoiceNumber = requireString(raw.invoiceNumber, 'invoiceNumber', 64);

  let supplierAbn = null;
  if (raw.supplierAbn !== undefined) {
    supplierAbn = requireString(raw.supplierAbn, 'supplierAbn', 14).replace(/\s+/g, '');
    if (!isValidAbn(supplierAbn)) {
      throw new ValidationError('supplierAbn is not a valid 11-digit ABN (checksum failed)');
    }
  }

  const issueDate = normaliseDate(raw.issueDate, 'issueDate');
  const dueDate = raw.dueDate === undefined ? null : normaliseDate(raw.dueDate, 'dueDate');
  if (dueDate !== null && dueDate < issueDate) {
    throw new ValidationError('dueDate must not be before issueDate');
  }

  const amountCents = requireCents(raw.amountCents, 'amountCents');
  const gstCents =
    raw.gstCents === undefined ? null : requireCents(raw.gstCents, 'gstCents', { allowZero: true });
  if (gstCents !== null && gstCents > amountCents) {
    throw new ValidationError('gstCents must not exceed amountCents (amount is GST-inclusive)');
  }

  const currency = raw.currency === undefined ? 'AUD' : requireString(raw.currency, 'currency', 3);
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ValidationError('currency must be a 3-letter ISO code such as AUD');
  }

  const file = normaliseFile(raw.file);
  return {
    firmId,
    supplierName,
    supplierAbn,
    invoiceNumber,
    issueDate,
    dueDate,
    amountCents,
    gstCents,
    currency,
    file,
  };
}

// Duplicate detection is deliberately forgiving about formatting and strict
// about identity: "Acme Pty. Ltd." / "INV-001" and "acme pty ltd" / "inv 001"
// are the same invoice arriving twice (email + portal upload is the classic
// bookkeeping double-pay), while a different amount is a different invoice.
function normaliseSupplierKey(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normaliseInvoiceNumberKey(number) {
  return number.toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

function duplicateFingerprint(invoice) {
  const parts = [
    normaliseSupplierKey(invoice.supplierName),
    normaliseInvoiceNumberKey(invoice.invoiceNumber),
    String(invoice.amountCents),
    invoice.currency,
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

function safeFileName(fileName) {
  return fileName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'invoice';
}

/**
 * Where the uploaded file will live. The firm prefix keeps one firm's
 * invoices under one S3 prefix (IAM and lifecycle rules can be scoped to
 * it), the year/month folders keep listings small, and the invoice id makes
 * the key unique even when two suppliers both send "invoice.pdf".
 */
function objectKeyFor(invoice, invoiceId) {
  const [year, month] = invoice.issueDate.split('-');
  return `firms/${invoice.firmId}/invoices/${year}/${month}/${invoiceId}/${safeFileName(invoice.file.fileName)}`;
}

function canTransition(from, to) {
  return Object.prototype.hasOwnProperty.call(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}

// --- Day 2: read side + status moves -------------------------------------
//
// Pagination is cursor-based, never offset-based: invoices arrive while a
// bookkeeper pages through the inbox, and an offset would skip or repeat
// rows as the list shifts underneath. The cursor is opaque to callers —
// base64url JSON naming the last invoice key evaluated — so the storage
// layout can change later without breaking clients that just follow
// `nextCursor` until it is null.
function encodeCursor(afterInvoiceId) {
  return Buffer.from(JSON.stringify({ v: 1, after: afterInvoiceId }), 'utf8').toString(
    'base64url'
  );
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  if (typeof cursor !== 'string' || cursor.length > 512) {
    throw new ValidationError('cursor is not a valid pagination cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('cursor is not a valid pagination cursor');
  }
  if (!parsed || parsed.v !== 1 || typeof parsed.after !== 'string') {
    throw new ValidationError('cursor is not a valid pagination cursor');
  }
  return requireInvoiceId(parsed.after);
}

/**
 * Validate `GET /invoices` query parameters. `firmId` is always required:
 * the inbox is per firm, and an unscoped list would mix one client's
 * invoices into another's. `status` must be a known status when given.
 * `limit` caps how many records are evaluated per page (see the store for
 * why a status-filtered page can come back shorter than the limit).
 */
function normaliseListQuery(query = {}) {
  const firmId = requireFirmId(query.firmId);
  let status = null;
  if (query.status !== undefined && query.status !== '') {
    status = requireString(query.status, 'status', 32);
    if (!STATUSES.includes(status)) {
      throw new ValidationError(`status must be one of: ${STATUSES.join(', ')}`);
    }
  }
  let limit = DEFAULT_PAGE_LIMIT;
  if (query.limit !== undefined && query.limit !== '') {
    if (!/^\d+$/.test(String(query.limit))) {
      throw new ValidationError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
    }
    limit = Number(query.limit);
    if (limit < 1 || limit > MAX_PAGE_LIMIT) {
      throw new ValidationError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
    }
  }
  return { firmId, status, limit, after: decodeCursor(query.cursor) };
}

/** Validate `GET /invoices/{invoiceId}?firmId=...`. */
function normaliseGetQuery(invoiceId, query = {}) {
  return { invoiceId: requireInvoiceId(invoiceId), firmId: requireFirmId(query.firmId) };
}

/**
 * Validate a status-move request. An unknown status is a 400 (the caller
 * sent nonsense); a known status that is not reachable from the invoice's
 * current status is a 409 decided against the stored record. Rejecting an
 * invoice requires a reason — "rejected" with no explanation just creates
 * a phone call to the supplier with nothing to say.
 */
function normaliseTransitionRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('body must be a JSON object');
  }
  const firmId = requireFirmId(raw.firmId);
  const to = requireString(raw.to, 'to', 32);
  if (!STATUSES.includes(to)) {
    throw new ValidationError(`to must be one of: ${STATUSES.join(', ')}`);
  }
  const reason = optionalString(raw.reason, 'reason', 500);
  if (to === 'rejected' && reason === null) {
    throw new ValidationError('reason is required when rejecting an invoice');
  }
  const actor = optionalString(raw.actor, 'actor', 80);
  return { firmId, to, reason, actor };
}

/** Statuses from which `to` can be reached; the store enforces this atomically. */
function allowedFrom(to) {
  return STATUSES.filter((from) => canTransition(from, to));
}

/**
 * The record after a status move: new status, bumped `updatedAt`, and one
 * appended history entry. History is append-only — who moved it, when, and
 * why (for rejections) is exactly what an auditor asks for later. The entry
 * records the destination; the sequence itself shows where it came from.
 */
function applyTransition(record, { to, at, actor, reason }) {
  const entry = { to, at, actor: actor || null, reason: reason || null };
  return {
    ...record,
    status: to,
    updatedAt: at,
    statusHistory: [...(record.statusHistory || []), entry],
  };
}

/** Build the stored record for a freshly received invoice. */
function toRecord(invoice, { invoiceId, receivedAt }) {
  return {
    invoiceId,
    firmId: invoice.firmId,
    supplierName: invoice.supplierName,
    supplierAbn: invoice.supplierAbn,
    invoiceNumber: invoice.invoiceNumber,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    amountCents: invoice.amountCents,
    gstCents: invoice.gstCents,
    currency: invoice.currency,
    status: 'received',
    objectKey: objectKeyFor(invoice, invoiceId),
    file: invoice.file,
    duplicateFingerprint: duplicateFingerprint(invoice),
    receivedAt,
    updatedAt: receivedAt,
    statusHistory: [{ to: 'received', at: receivedAt, actor: null, reason: null }],
  };
}

/** Response shape: storage internals (fingerprint, keys of guard items) stay out. */
function toPublicInvoice(record) {
  return {
    invoiceId: record.invoiceId,
    firmId: record.firmId,
    supplierName: record.supplierName,
    supplierAbn: record.supplierAbn,
    invoiceNumber: record.invoiceNumber,
    issueDate: record.issueDate,
    dueDate: record.dueDate,
    amountCents: record.amountCents,
    gstCents: record.gstCents,
    currency: record.currency,
    status: record.status,
    objectKey: record.objectKey,
    // Declared slot file and (Day 3) what verification found when the
    // file landed; null until the processor has checked it. The landed
    // etag/version are identifiers for audit, not download handles.
    file: record.file || null,
    verification: record.verification || null,
    // Day 4 extraction verdict (matched / needs-review with per-field
    // checks); null until the worker has read the verified file.
    extraction: record.extraction || null,
    receivedAt: record.receivedAt,
    updatedAt: record.updatedAt,
    // Day 1 records predate the history field; they report an empty
    // history until their first status move rather than a fabricated one.
    statusHistory: record.statusHistory || [],
  };
}

module.exports = {
  DEFAULT_PAGE_LIMIT,
  MAX_AMOUNT_CENTS,
  MAX_FILE_BYTES,
  MAX_PAGE_LIMIT,
  STATUSES,
  TRANSITIONS,
  UPLOAD_TTL_SECONDS,
  ValidationError,
  allowedFrom,
  applyTransition,
  canTransition,
  decodeCursor,
  duplicateFingerprint,
  encodeCursor,
  isValidAbn,
  normaliseGetQuery,
  normaliseInvoiceNumberKey,
  normaliseListQuery,
  normaliseSupplierKey,
  normaliseTransitionRequest,
  normaliseUploadRequest,
  objectKeyFor,
  toPublicInvoice,
  toRecord,
};
