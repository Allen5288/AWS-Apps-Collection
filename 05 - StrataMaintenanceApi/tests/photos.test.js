'use strict';

// Pure photo rules: slot declaration, key shape, expiry pruning and
// landed-file verification. No AWS, no handler — the same split as
// requests.js / workflow.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  validatePhotoSlot,
  photoKeyFor,
  parsePhotos,
  pruneExpiredPending,
  countActivePhotos,
  verifyLandedPhoto,
  publicPhotos,
  MAX_PHOTO_BYTES,
} = require('../src/photos');

test('slot accepts a declared image type and exact size', () => {
  const { errors, value } = validatePhotoSlot({
    contentType: 'image/jpeg',
    sizeBytes: 204800,
    fileName: '../../etc/passwd',
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(value, {
    contentType: 'image/jpeg',
    sizeBytes: 204800,
    extension: 'jpg',
  });
});

test('slot rejects non-image types and reports every problem at once', () => {
  const { errors, value } = validatePhotoSlot({
    contentType: 'text/html',
    sizeBytes: 0,
  });
  assert.equal(value, null);
  assert.deepEqual(
    errors.map((e) => e.field).sort(),
    ['contentType', 'sizeBytes'],
  );
});

test('slot rejects oversize and non-integer sizes', () => {
  assert.equal(
    validatePhotoSlot({ contentType: 'image/png', sizeBytes: MAX_PHOTO_BYTES + 1 })
      .errors.length,
    1,
  );
  assert.equal(
    validatePhotoSlot({ contentType: 'image/png', sizeBytes: 12.5 }).errors
      .length,
    1,
  );
  assert.equal(
    validatePhotoSlot({ contentType: 'image/png', sizeBytes: MAX_PHOTO_BYTES })
      .errors.length,
    0,
  );
});

test('key is server-chosen and building id cannot climb the prefix', () => {
  const key = photoKeyFor({
    buildingId: '../other-building',
    requestId: 'req-1',
    photoId: 'photo-1',
    extension: 'jpg',
  });
  assert.equal(
    key,
    'buildings/..%2Fother-building/requests/req-1/photo-1.jpg',
  );
});

test('expired pending slots are pruned; verified and rejected stay', () => {
  const photos = [
    { photoId: 'a', status: 'pending', expiresAt: '2026-12-27T00:10:00.000Z' },
    { photoId: 'b', status: 'pending', expiresAt: '2026-12-27T01:00:00.000Z' },
    { photoId: 'c', status: 'verified', expiresAt: '2026-12-27T00:10:00.000Z' },
    { photoId: 'd', status: 'rejected', expiresAt: '2026-12-27T00:10:00.000Z' },
  ];
  const kept = pruneExpiredPending(photos, '2026-12-27T00:30:00.000Z');
  assert.deepEqual(kept.map((p) => p.photoId), ['b', 'c', 'd']);
  assert.equal(countActivePhotos(kept), 2);
});

test('landed verification is exact on size and type', () => {
  const photo = { contentType: 'image/jpeg', sizeBytes: 1000 };
  assert.deepEqual(verifyLandedPhoto(photo, null), {
    ok: false,
    landed: false,
    reason: 'not landed yet',
  });
  assert.equal(
    verifyLandedPhoto(photo, { sizeBytes: 999, contentType: 'image/jpeg' }).ok,
    false,
  );
  assert.equal(
    verifyLandedPhoto(photo, { sizeBytes: 1000, contentType: 'text/html' }).ok,
    false,
  );
  assert.deepEqual(
    verifyLandedPhoto(photo, { sizeBytes: 1000, contentType: 'image/jpeg' }),
    { ok: true, landed: true },
  );
});

test('public photos show verified only, without the S3 key', () => {
  const item = {
    photosJson: JSON.stringify([
      {
        photoId: 'a',
        key: 'buildings/x/requests/y/a.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 1000,
        status: 'verified',
        verifiedAt: '2026-12-27T00:05:00.000Z',
      },
      { photoId: 'b', status: 'pending' },
      { photoId: 'c', status: 'rejected' },
    ]),
  };
  assert.deepEqual(publicPhotos(item), [
    {
      photoId: 'a',
      contentType: 'image/jpeg',
      sizeBytes: 1000,
      verifiedAt: '2026-12-27T00:05:00.000Z',
    },
  ]);
  assert.deepEqual(parsePhotos({}), []);
  assert.deepEqual(parsePhotos({ photosJson: 'not json' }), []);
});
