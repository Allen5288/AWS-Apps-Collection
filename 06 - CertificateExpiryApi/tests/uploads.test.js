'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  validateUploadRequest,
  objectKeyFor,
  sha256HexToBase64,
  verifyLandedFile,
  toPublicUpload,
  MAX_DOCUMENT_BYTES,
} = require('../src/uploads');

function valid(overrides = {}) {
  return {
    businessId: 'sparkies-r-us',
    fileName: 'insurance-policy.pdf',
    contentType: 'application/pdf',
    sizeBytes: 123456,
    ...overrides,
  };
}

test('valid declaration passes; unknown fields are dropped', () => {
  const { errors, value } = validateUploadRequest(
    valid({ objectKey: 'certificates/evil', status: 'verified' }),
  );
  assert.deepEqual(errors, []);
  assert.equal(value.objectKey, undefined);
  assert.equal(value.status, undefined);
  assert.equal(value.sha256, null);
  assert.equal(value.idempotencyKey, null);
});

test('content type is an allowlist and extension must agree', () => {
  for (const body of [
    valid({ contentType: 'text/html', fileName: 'x.html' }),
    valid({ contentType: 'application/x-msdownload', fileName: 'x.exe' }),
    valid({ contentType: 'image/png', fileName: 'licence.pdf' }),
    valid({ contentType: 'application/pdf', fileName: 'licence' }),
  ]) {
    assert.ok(validateUploadRequest(body).errors.length > 0, JSON.stringify(body));
  }
  assert.deepEqual(
    validateUploadRequest(valid({ contentType: 'image/jpeg', fileName: 'ticket.JPG' })).errors,
    [],
  );
});

test('size must be a positive integer within the 10 MiB cap', () => {
  for (const sizeBytes of [0, -1, 1.5, '123', MAX_DOCUMENT_BYTES + 1]) {
    assert.ok(validateUploadRequest(valid({ sizeBytes })).errors.length > 0, String(sizeBytes));
  }
  assert.deepEqual(validateUploadRequest(valid({ sizeBytes: MAX_DOCUMENT_BYTES })).errors, []);
});

test('file name is a display name, never a path', () => {
  for (const fileName of ['../secret.pdf', 'a/b.pdf', 'a\\b.pdf', 'x'.repeat(121) + '.pdf', '']) {
    assert.ok(validateUploadRequest(valid({ fileName })).errors.length > 0, fileName);
  }
});

test('sha256 and idempotency key are validated when present', () => {
  const hex = crypto.createHash('sha256').update('paper').digest('hex');
  assert.deepEqual(validateUploadRequest(valid({ sha256: hex.toUpperCase() })).value.sha256, hex);
  assert.ok(validateUploadRequest(valid({ sha256: 'abc' })).errors.length > 0);
  assert.ok(validateUploadRequest(valid({ idempotencyKey: 'x'.repeat(129) })).errors.length > 0);
  assert.equal(
    validateUploadRequest(valid({ idempotencyKey: ' attempt-1 ' })).value.idempotencyKey,
    'attempt-1',
  );
});

test('object key is server-generated and leaks neither name nor business', () => {
  const key = objectKeyFor({
    businessId: 'sparkies-r-us',
    certificateId: 'cert-1',
    uploadId: 'upload-9',
    contentType: 'image/jpeg',
  });
  assert.match(key, /^certificates\/[0-9a-f]{16}\/cert-1\/upload-9\.jpg$/);
  assert.ok(!key.includes('sparkies'));
});

test('landed file must match size, type and checksum exactly', () => {
  const hex = crypto.createHash('sha256').update('paper').digest('hex');
  const slot = { sizeBytes: 100, contentType: 'application/pdf', sha256: hex };
  const good = {
    contentLength: 100,
    contentType: 'application/pdf',
    checksumSha256: sha256HexToBase64(hex),
  };
  assert.deepEqual(verifyLandedFile(slot, good), { ok: true, reasons: [] });

  const bad = verifyLandedFile(slot, {
    contentLength: 99,
    contentType: 'image/png',
    checksumSha256: sha256HexToBase64('0'.repeat(64)),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reasons.length, 3); // every mismatch reported at once

  const noChecksum = verifyLandedFile(slot, { ...good, checksumSha256: null });
  assert.equal(noChecksum.ok, false);
  assert.match(noChecksum.reasons[0], /checksum missing/);

  // No declared checksum: size and type still decide.
  assert.equal(
    verifyLandedFile({ ...slot, sha256: null }, { ...good, checksumSha256: null }).ok,
    true,
  );
});

test('public upload shape never exposes the object key', () => {
  const slot = {
    uploadId: 'u1',
    certificateId: 'cert-1',
    status: 'pending',
    fileName: 'policy.pdf',
    contentType: 'application/pdf',
    sizeBytes: 10,
    sha256: null,
    objectKey: 'certificates/abc/cert-1/u1.pdf',
    expiresAt: '2026-12-30T00:15:00.000Z',
    createdAt: '2026-12-30T00:00:00.000Z',
  };
  const pub = toPublicUpload(slot, {
    uploadUrl: 'https://example.invalid/presigned',
    requiredHeaders: { 'content-type': 'application/pdf' },
  });
  assert.equal(pub.objectKey, undefined);
  assert.equal(pub.method, 'PUT');
  assert.equal(toPublicUpload(slot).uploadUrl, undefined);
});
