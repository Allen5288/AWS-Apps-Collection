'use strict';

// Day 3 photo rules: pure, tested offline. A photo is never trusted
// because a slot was issued — the slot only declares what may land
// (one image type, one exact size, one server-chosen key). The photo
// becomes visible only after the confirm step checks the object that
// actually landed in S3 against that declaration. A presigned PUT
// signs the key, not the caller's honesty about type or size, so
// verification at confirm time is the enforcement, not a formality.

const PHOTO_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

// A phone photo, not a video: 10 MiB covers a modern phone JPEG/HEIC
// with headroom and keeps a resident on a slow uplink honest about
// what they are sending. Six photos show a fault from every side;
// more than that is a gallery, not evidence.
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_PHOTOS_PER_REQUEST = 6;
const UPLOAD_SLOT_SECONDS = 15 * 60;
const DOWNLOAD_SECONDS = 5 * 60;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Validate a photo-slot request. The client declares type and exact
// size up front; the file name is never taken from the client, so a
// name like ../../something or a second extension cannot steer where
// the object lands. Unknown fields are dropped.
function validatePhotoSlot(body) {
  const errors = [];
  if (!isPlainObject(body)) {
    return {
      errors: [{ field: 'body', message: 'request body must be a JSON object' }],
      value: null,
    };
  }
  const contentType =
    typeof body.contentType === 'string'
      ? body.contentType.trim().toLowerCase()
      : '';
  if (!PHOTO_TYPES[contentType]) {
    errors.push({
      field: 'contentType',
      message: `contentType must be one of: ${Object.keys(PHOTO_TYPES).join(', ')}`,
    });
  }
  const sizeBytes = body.sizeBytes;
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) {
    errors.push({
      field: 'sizeBytes',
      message: 'sizeBytes is required and must be a positive integer',
    });
  } else if (sizeBytes > MAX_PHOTO_BYTES) {
    errors.push({
      field: 'sizeBytes',
      message: `sizeBytes must be at most ${MAX_PHOTO_BYTES} (10 MiB)`,
    });
  }
  if (errors.length > 0) return { errors, value: null };
  return {
    errors,
    value: { contentType, sizeBytes, extension: PHOTO_TYPES[contentType] },
  };
}

// Server-chosen key, grouped by building and request so the IAM policy
// can scope the function to buildings/* and a future retention sweep
// can reason per request. Segments are encoded because buildingId is
// free text from Day 1 and must not be able to climb the prefix.
function photoKeyFor({ buildingId, requestId, photoId, extension }) {
  return [
    'buildings',
    encodeURIComponent(buildingId),
    'requests',
    encodeURIComponent(requestId),
    `${encodeURIComponent(photoId)}.${extension}`,
  ].join('/');
}

// Photo records live on the request item as photosJson, the same
// pattern as historyJson: one flat string, no new marshalling types,
// and the record moves atomically with the request it belongs to.
// Entries: { photoId, key, contentType, sizeBytes, status,
// requestedAt, requestedBy, expiresAt, verifiedAt?, rejectedAt?,
// rejectReason? } with status pending | verified | rejected.
function parsePhotos(item) {
  if (!item || !item.photosJson) return [];
  try {
    const parsed = JSON.parse(item.photosJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// A pending slot whose upload window has passed and was never
// confirmed is dead weight: it must not eat one of the six places
// forever because a resident closed the app mid-upload. Expired
// pending entries are pruned when a new slot is requested; verified
// and rejected entries are the record and stay. (If bytes did land
// under a pruned slot's key, nothing points at them and they are
// never shown; the Day 5 retention sweep owns orphan cleanup.)
function pruneExpiredPending(photos, nowIso) {
  return photos.filter(
    (photo) => photo.status !== 'pending' || photo.expiresAt > nowIso,
  );
}

function countActivePhotos(photos) {
  return photos.filter(
    (photo) => photo.status === 'pending' || photo.status === 'verified',
  ).length;
}

// Compare the landed object (from HeadObject) with the slot's
// declaration. Exact size and type: "close enough" is how a 200 MB
// video or an HTML file ends up labelled as a photo of a leak.
function verifyLandedPhoto(photo, landed) {
  if (!landed) return { ok: false, landed: false, reason: 'not landed yet' };
  if (landed.sizeBytes !== photo.sizeBytes) {
    return {
      ok: false,
      landed: true,
      reason: `size mismatch: declared ${photo.sizeBytes} bytes, landed ${landed.sizeBytes}`,
    };
  }
  const landedType = (landed.contentType || '').trim().toLowerCase();
  if (landedType !== photo.contentType) {
    return {
      ok: false,
      landed: true,
      reason: `content type mismatch: declared ${photo.contentType}, landed ${landedType || 'none'}`,
    };
  }
  return { ok: true, landed: true };
}

// What callers see: verified photos only, and never the S3 key —
// viewing goes through the manager-only presigned download, so the
// bucket layout is not part of the API.
function publicPhotos(item) {
  return parsePhotos(item)
    .filter((photo) => photo.status === 'verified')
    .map((photo) => ({
      photoId: photo.photoId,
      contentType: photo.contentType,
      sizeBytes: photo.sizeBytes,
      verifiedAt: photo.verifiedAt,
    }));
}

module.exports = {
  PHOTO_TYPES,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS_PER_REQUEST,
  UPLOAD_SLOT_SECONDS,
  DOWNLOAD_SECONDS,
  validatePhotoSlot,
  photoKeyFor,
  parsePhotos,
  pruneExpiredPending,
  countActivePhotos,
  verifyLandedPhoto,
  publicPhotos,
};
