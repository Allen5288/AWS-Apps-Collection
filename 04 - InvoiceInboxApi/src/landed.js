'use strict';

const { MAX_FILE_BYTES } = require('./invoices');

// Day 3: landed-file verification, pure half. A presigned PUT proves the
// caller was allowed to write one key; it does not prove they wrote the
// file they declared. Before an invoice may move to `processing`, the
// object that actually landed in S3 is compared with the upload slot:
// exact key, exact size, exact content type, and the SHA-256 when one was
// declared. Everything here is pure so the rules are testable offline;
// src/processor.js wires it to S3 events and the store.

// firms/<firmId>/invoices/<yyyy>/<mm>/<invoiceId>/<file name>
const KEY_PATTERN = /^firms\/([^/]+)\/invoices\/(\d{4})\/(\d{2})\/([^/]+)\/([^/]+)$/;

/**
 * S3 event notifications URL-encode the object key (`+` for a space).
 * Decode before any comparison, or a file name with a space would never
 * match the key recorded at intake.
 */
function decodeEventKey(key) {
  if (typeof key !== 'string' || key === '') return null;
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/** Parse an invoice object key, or return null for anything else. */
function parseObjectKey(key) {
  const match = KEY_PATTERN.exec(key || '');
  if (!match) return null;
  const [, firmId, year, month, invoiceId, fileName] = match;
  if (firmId.includes('#') || invoiceId.includes('#')) return null;
  return { firmId, year, month, invoiceId, fileName };
}

function normaliseContentType(value) {
  if (typeof value !== 'string') return null;
  // HeadObject can return parameters ("application/pdf; charset=binary");
  // the slot declared a bare type, so compare bare types.
  return value.split(';')[0].trim().toLowerCase() || null;
}

function normaliseEtag(value) {
  if (typeof value !== 'string' || value === '') return null;
  return value.replace(/^"+|"+$/g, '');
}

/**
 * Identity of one landed object version, for idempotent re-delivery.
 * S3 notifications are at-least-once: the same event can arrive twice,
 * and a versioned bucket can also see a second PUT to the same key.
 * versionId names a version exactly; etag is the fallback. The etag is
 * an identity here, never a content checksum — for multipart or
 * KMS-encrypted objects it is not an MD5 of the bytes, let alone SHA-256.
 */
function landedIdFor(head) {
  if (head.versionId) return `version:${head.versionId}`;
  const etag = normaliseEtag(head.etag);
  if (etag) return `etag:${etag}`;
  return `size:${head.sizeBytes}`;
}

/**
 * Compare the landed object (`head`, from HeadObject) with the declared
 * slot on the record. Returns every mismatch found, not just the first,
 * so a rejection reason tells the supplier everything that was wrong in
 * one round trip.
 */
function verifyLandedFile(record, head) {
  const mismatches = [];
  const declared = record.file || {};

  if (!Number.isInteger(head.sizeBytes) || head.sizeBytes < 1) {
    mismatches.push('landed file is empty or has no readable size');
  } else {
    if (head.sizeBytes > MAX_FILE_BYTES) {
      mismatches.push(
        `landed file is ${head.sizeBytes} bytes, over the ${MAX_FILE_BYTES}-byte cap`
      );
    }
    if (head.sizeBytes !== declared.sizeBytes) {
      mismatches.push(
        `landed file is ${head.sizeBytes} bytes, upload slot declared ${declared.sizeBytes}`
      );
    }
  }

  const landedType = normaliseContentType(head.contentType);
  if (landedType !== declared.contentType) {
    mismatches.push(
      `landed file content type is ${landedType || 'missing'}, ` +
        `upload slot declared ${declared.contentType}`
    );
  }

  // Checksum is checked only when one was declared at intake. From
  // Day 3 the presigned PUT carries the declared SHA-256, so S3 itself
  // rejects bytes that do not hash to it and stores the checksum for
  // HeadObject to return. A declared checksum that S3 cannot report
  // back is unverifiable, and unverifiable is a mismatch — processing
  // on trust is exactly what this step exists to remove. Slots created
  // before Day 3 declared a checksum without binding it to the PUT;
  // those land here too and are rejected rather than waved through.
  const landedSha256 =
    typeof head.checksumSha256 === 'string' ? head.checksumSha256.toLowerCase() : null;
  if (declared.sha256) {
    if (!landedSha256) {
      mismatches.push('upload slot declared a SHA-256 but the landed file reports none');
    } else if (landedSha256 !== declared.sha256) {
      mismatches.push('landed file SHA-256 does not match the upload slot');
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    verification: {
      landedId: landedIdFor(head),
      sizeBytes: Number.isInteger(head.sizeBytes) ? head.sizeBytes : null,
      contentType: landedType,
      etag: normaliseEtag(head.etag),
      versionId: head.versionId || null,
      checksumSha256: landedSha256,
      checksumChecked: Boolean(declared.sha256),
    },
  };
}

module.exports = {
  decodeEventKey,
  landedIdFor,
  normaliseContentType,
  parseObjectKey,
  verifyLandedFile,
};
