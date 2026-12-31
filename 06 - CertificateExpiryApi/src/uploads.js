'use strict';

// Pure rules for certificate document upload slots (Day 3). No AWS
// calls here, so every rule is testable offline with `node --test`.
//
// The register says a licence expires on a date; the paper itself is
// the evidence. Day 3 lets the firm put that paper on file without the
// file ever passing through Lambda: the API hands out a short-lived
// presigned S3 PUT for one exact object (exact key, content type and
// byte count, optionally an exact SHA-256), the caller uploads
// straight to a private bucket, then calls verify. Verification heads
// the landed object and compares it against what the slot declared —
// a slot is only marked verified when the object that actually landed
// is the object that was promised. Anything else is rejected and the
// landed object is deleted, so the bucket never quietly accumulates
// unverified paper.

const crypto = require('node:crypto');

// Scans and phone photos of paper: PDF, JPEG, PNG, WebP. An allowlist,
// not a denylist — a certificate is never an executable, a spreadsheet
// or an HTML page, and the extension must agree with the declared
// type so "licence.pdf" cannot arrive labelled as an image.
const DOCUMENT_TYPES = {
  'application/pdf': ['.pdf'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};

// 10 MiB is generous for a scanned licence or a phone photo and small
// enough that a mistaken video upload is refused up front. The slot
// declares the exact byte count, so this cap is checked before any
// URL is signed, not after bytes land.
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

// Fifteen minutes: long enough to pick a file and upload it on a slow
// office connection, short enough that a leaked URL is stale quickly.
// The expiry governs uploading; a file that landed in time can still
// be verified after it (see the handler).
const UPLOAD_SLOT_TTL_SECONDS = 900;

const UPLOAD_STATUSES = ['pending', 'verified', 'rejected', 'expired'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanString(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function extensionOf(fileName) {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot).toLowerCase() : '';
}

// The extension the server puts on the object key, derived from the
// declared content type — never from the caller's file name.
function extensionFor(contentType) {
  const exts = DOCUMENT_TYPES[contentType];
  return exts ? exts[0] : '';
}

// Validate an upload-slot request. The caller declares exactly what
// will be uploaded (name, type, byte count, optionally the SHA-256 of
// the bytes) before any URL exists; verification later holds the
// landed object to this declaration. Unknown fields are dropped, as
// on Day 1, so a caller cannot choose their own object key or status.
function validateUploadRequest(body) {
  const errors = [];
  if (!isPlainObject(body)) {
    return { errors: ['body must be a JSON object'], value: null };
  }

  const businessId = cleanString(body.businessId);
  if (!businessId) errors.push('businessId is required');
  if (businessId.length > 64) errors.push('businessId must be at most 64 characters');

  // Display name only. It is stored for humans and never used in the
  // object key, but path separators and control characters are still
  // refused so the name is safe to show and log-adjacent tooling
  // cannot be tricked into treating it as a path.
  const fileName = cleanString(body.fileName);
  if (!fileName) errors.push('fileName is required');
  if (fileName.length > 120) errors.push('fileName must be at most 120 characters');
  if (/[/\\\u0000-\u001f\u007f]/.test(fileName)) {
    errors.push('fileName must not contain path separators or control characters');
  }

  const contentType = cleanString(body.contentType).toLowerCase();
  if (!DOCUMENT_TYPES[contentType]) {
    errors.push(
      `contentType must be one of: ${Object.keys(DOCUMENT_TYPES).join(', ')}`,
    );
  } else if (fileName && !DOCUMENT_TYPES[contentType].includes(extensionOf(fileName))) {
    errors.push(
      `fileName extension must match contentType ${contentType} ` +
        `(${DOCUMENT_TYPES[contentType].join(' or ')})`,
    );
  }

  const sizeBytes = body.sizeBytes;
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_DOCUMENT_BYTES) {
    errors.push(
      `sizeBytes must be an integer between 1 and ${MAX_DOCUMENT_BYTES} (10 MiB)`,
    );
  }

  // Optional but recommended: when declared, the presigned PUT binds
  // the checksum, so S3 itself refuses different bytes, and verify
  // compares it again from the landed object.
  let sha256 = cleanString(body.sha256).toLowerCase();
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
    errors.push('sha256 must be 64 hexadecimal characters');
  }
  if (!sha256) sha256 = null;

  // Optional idempotency key: retrying slot creation with the same key
  // returns the same slot instead of minting a second one for the
  // same upload attempt. Without a key every call is a new slot.
  let idempotencyKey = cleanString(body.idempotencyKey);
  if (idempotencyKey.length > 128) {
    errors.push('idempotencyKey must be at most 128 characters');
  }
  if (/[\u0000-\u001f\u007f]/.test(idempotencyKey)) {
    errors.push('idempotencyKey must not contain control characters');
  }
  if (!idempotencyKey) idempotencyKey = null;

  if (errors.length > 0) return { errors, value: null };
  return {
    errors,
    value: { businessId, fileName, contentType, sizeBytes, sha256, idempotencyKey },
  };
}

// Server-generated object key. The business segment is a hash, not the
// raw businessId, so keys do not leak business names into bucket
// listings or logs; the file name is not in the key at all. The
// `certificates/` prefix is also the IAM boundary in the template:
// the function can only touch objects under it.
function objectKeyFor({ businessId, certificateId, uploadId, contentType }) {
  const businessSegment = crypto
    .createHash('sha256')
    .update(businessId)
    .digest('hex')
    .slice(0, 16);
  return (
    `certificates/${businessSegment}/${certificateId}/${uploadId}` +
    extensionFor(contentType)
  );
}

// S3 checksums travel base64-encoded; callers declare hex. Convert in
// one place so the presign and the verify comparison agree.
function sha256HexToBase64(hex) {
  return Buffer.from(hex, 'hex').toString('base64');
}

// Compare the landed object (from HeadObject) with the slot's
// declaration. Returns every mismatch, not just the first, so a
// rejected upload tells the caller everything that was wrong at once.
// `head` is { contentLength, contentType, checksumSha256 } with the
// checksum base64-encoded or null when S3 returned none.
function verifyLandedFile(slot, head) {
  const reasons = [];
  if (head.contentLength !== slot.sizeBytes) {
    reasons.push(
      `size mismatch: declared ${slot.sizeBytes} bytes, landed ${head.contentLength} bytes`,
    );
  }
  const landedType = cleanString(head.contentType).toLowerCase();
  if (landedType !== slot.contentType) {
    reasons.push(
      `content type mismatch: declared ${slot.contentType}, landed ${landedType || 'none'}`,
    );
  }
  if (slot.sha256) {
    if (!head.checksumSha256) {
      reasons.push('checksum missing: declared a sha256 but the landed object has none');
    } else if (head.checksumSha256 !== sha256HexToBase64(slot.sha256)) {
      reasons.push('checksum mismatch: landed bytes are not the declared file');
    }
  }
  return { ok: reasons.length === 0, reasons };
}

// Public shape of a slot. The object key and bucket are deliberately
// absent: the caller gets a presigned URL for exactly one PUT, not a
// map of the bucket. `uploadUrl`/`requiredHeaders` are only present
// while the slot is pending and unexpired.
function toPublicUpload(slot, { uploadUrl, requiredHeaders } = {}) {
  const pub = {
    uploadId: slot.uploadId,
    certificateId: slot.certificateId,
    status: slot.status,
    fileName: slot.fileName,
    contentType: slot.contentType,
    sizeBytes: slot.sizeBytes,
    sha256: slot.sha256 || null,
    expiresAt: slot.expiresAt,
    verifiedAt: slot.verifiedAt || null,
    rejectedAt: slot.rejectedAt || null,
    rejectionReasons: slot.rejectionReasons || null,
    createdAt: slot.createdAt,
  };
  if (uploadUrl) {
    pub.method = 'PUT';
    pub.uploadUrl = uploadUrl;
    pub.requiredHeaders = requiredHeaders || {};
  }
  return pub;
}

module.exports = {
  DOCUMENT_TYPES,
  MAX_DOCUMENT_BYTES,
  UPLOAD_SLOT_TTL_SECONDS,
  UPLOAD_STATUSES,
  validateUploadRequest,
  objectKeyFor,
  extensionFor,
  sha256HexToBase64,
  verifyLandedFile,
  toPublicUpload,
};
