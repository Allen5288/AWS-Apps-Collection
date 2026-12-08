// postImageCleanup.js — deleting a post's images and sweeping orphans.
//
// Day 5 of the S3 image-uploads case (see README, "S3 image uploads
// — build plan"). Days 1–4 built the upload form, the signer, the
// attach/list/detach handlers and the Express mounting. What was
// still missing: nothing ever removed an image from S3. Detaching
// an image only dropped the record, deleting a post left its
// records behind, and a file uploaded but never attached sat in
// the bucket forever. This module is the other half of the case.
//
// Three pieces, each with the same seam the rest of the case uses:
// the module is pure and never talks to AWS itself. The real S3
// calls are an injected `deleteObjects` function, so the logic is
// testable with plain node and the Lambda wiring is one call —
// see the deploy notes in the README for the exact SDK wiring.
//
//   1. deletePostImages — deleting a post deletes its images.
//      Lists the post's keys from the store, deletes them from S3
//      through the injected deleter, then drops the records with
//      store.removePost. The records go even when an S3 delete
//      fails: the post is gone, so keeping its records would hide
//      the failed key from the sweep behind a post that no longer
//      exists. A failed key becomes an orphan instead, and the
//      sweep retries it. With no deleter configured (this
//      environment: no AWS SDK, no bucket) the records are still
//      detached and the result says so plainly — s3Skipped: true —
//      instead of pretending the objects are gone.
//   2. findOrphanKeys — a key is an orphan when it sits under
//      posts/ in a bucket listing, is not attached to any post in
//      the store, and is older than the cutoff (24 hours by
//      default). The cutoff is the recovery window: a file uploaded
//      minutes ago may still be mid-attach, and a detached image
//      gets a day before it is deleted for good. Keys too new to
//      judge and keys with no LastModified are reported separately
//      and never deleted.
//   3. sweepOrphanKeys — find the orphans and delete them, in
//      DeleteObjects batches of at most 1,000 keys. With no
//      deleter it is a dry run: it reports what would be deleted
//      and deletes nothing.
//
// Detaching a single image (DELETE /v1/posts/:id/images) is
// deliberately record-only: the object stays in S3 and the sweep
// removes it after the cutoff. A mistaken detach then costs a
// re-attach, not a lost file.
//
// This module is pure: no database, no network, no AWS credentials
// and no AWS SDK. The deleter contract is
//   async (keys) => { deleted: [keys], failed: [{ key, message }] }
// or simply async (keys) => [deleted keys]. A key the deleter
// reports neither way counts as failed, and a deleter that throws
// fails every key it was given. Nothing here throws for an S3
// failure — it is reported in the result instead.

const POSTS_PREFIX = 'posts/';
const DEFAULT_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_DELETE_OBJECTS_KEYS = 1000; // S3 DeleteObjects takes at most 1,000 keys per call

// The exact input for one S3 DeleteObjects call (AWS SDK v3
// DeleteObjectsCommand, or v2 s3.deleteObjects): the bucket, the
// keys, Quiet so S3 only reports the errors. Pure — it only builds
// the request, it never sends it. Throws for a missing bucket, an
// empty key list, a non-string key, or more than 1,000 keys.
function buildDeleteObjectsRequest(bucket, keys) {
  if (!bucket || typeof bucket !== 'string') {
    throw new Error('bucket is required');
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('keys must be a non-empty array');
  }
  if (keys.length > MAX_DELETE_OBJECTS_KEYS) {
    throw new Error(
      `DeleteObjects takes at most 1,000 keys per call — split the list first`
    );
  }
  for (const key of keys) {
    if (!key || typeof key !== 'string') {
      throw new Error('each key must be a non-empty string');
    }
  }
  return {
    Bucket: bucket,
    Delete: {
      Objects: keys.map((key) => ({ Key: key })),
      Quiet: true,
    },
  };
}

// Call an injected S3 deleter and normalise what it returns into
// { deleted, failed }. A key the deleter reports neither way
// counts as failed, and a deleter that throws fails every key it
// was given. Never throws for an S3 failure — it reports it.
async function callDeleter(deleteObjects, keys) {
  let outcome;
  try {
    outcome = await deleteObjects(keys);
  } catch (error) {
    return {
      deleted: [],
      failed: keys.map((key) => ({
        key,
        message:
          error && error.message ? error.message : 'S3 delete failed',
      })),
    };
  }
  const deleted = Array.isArray(outcome)
    ? outcome
    : (outcome && outcome.deleted) || [];
  const failed = Array.isArray(outcome)
    ? []
    : (outcome && outcome.failed) || [];
  const reported = new Set([
    ...deleted,
    ...failed.map((entry) => entry.key),
  ]);
  const unreported = keys
    .filter((key) => !reported.has(key))
    .map((key) => ({
      key,
      message: 'deleter did not report this key',
    }));
  return { deleted, failed: [...failed, ...unreported] };
}

function badStoreResult(message) {
  return {
    ok: false,
    reason: 'invalid-request',
    message,
    s3Skipped: false,
    deletedFromS3: [],
    failedS3: [],
    detached: [],
  };
}

// Delete a post's images from S3 and drop its records from the
// store. Called after the post itself is deleted (see
// deletePostById in src/controllers/post.controller.js).
//   { store, postId, deleteObjects } — deleteObjects is the
//   injected S3 deleter (see the contract above); without one the
//   records are still detached and s3Skipped is true.
//   Returns { ok, postId, s3Skipped, deletedFromS3, failedS3,
//   detached, message }. ok is false when any key failed its S3
//   delete — the records are detached anyway, and the failed keys
//   are orphans the sweep will retry.
async function deletePostImages({ store, postId, deleteObjects } = {}) {
  if (
    !store ||
    typeof store.listImages !== 'function' ||
    typeof store.removePost !== 'function'
  ) {
    return { ...badStoreResult('a post image store is required'), postId: postId || null };
  }
  if (!postId || typeof postId !== 'string' || postId.trim().length === 0) {
    return { ...badStoreResult('postId is required'), postId: postId || null };
  }
  const listed = store.listImages(postId);
  if (!listed.ok) {
    return {
      ...badStoreResult(listed.message),
      reason: listed.reason,
      postId,
    };
  }
  const keys = listed.images.map((image) => image.imageKey);
  if (keys.length === 0) {
    return {
      ok: true,
      postId,
      s3Skipped: false,
      deletedFromS3: [],
      failedS3: [],
      detached: [],
      message: 'Post has no attached images',
    };
  }
  let deletedFromS3 = [];
  let failedS3 = [];
  let s3Skipped = false;
  if (typeof deleteObjects === 'function') {
    const outcome = await callDeleter(deleteObjects, keys);
    deletedFromS3 = outcome.deleted;
    failedS3 = outcome.failed;
  } else {
    s3Skipped = true;
  }
  // The post is gone either way, so its records go too — a key
  // whose S3 delete failed is now an orphan, which is exactly
  // what the sweep looks for. Keeping the record would hide it
  // from the sweep behind a post that no longer exists.
  const removed = store.removePost(postId);
  const detached = removed.ok
    ? removed.removed.map((image) => image.imageKey)
    : [];
  const ok = failedS3.length === 0;
  return {
    ok,
    postId,
    s3Skipped,
    deletedFromS3,
    failedS3,
    detached,
    message: s3Skipped
      ? `${detached.length} image record(s) detached; no S3 deleter configured, so the objects stay in the bucket until the orphan sweep removes them`
      : failedS3.length > 0
        ? `${deletedFromS3.length} object(s) deleted from S3, ${failedS3.length} failed; the failed keys are orphans now and the sweep will retry them`
        : `${deletedFromS3.length} object(s) deleted from S3 and ${detached.length} image record(s) detached`,
  };
}

// Find orphaned keys in a bucket listing: keys under posts/ that
// are not attached to any post in the store and are older than
// olderThanMs (default 24 hours). listedObjects is the shape S3
// ListObjectsV2 returns — [{ Key, LastModified }] — so the caller
// passes the listing straight through. Keys outside posts/ are
// ignored, attached keys are ignored, keys too new to judge go in
// tooNew, and keys with no usable LastModified go in noDate and
// are never deleted. Returns
// { ok, orphans, tooNew, noDate, attachedCount }.
function findOrphanKeys({
  store,
  listedObjects,
  olderThanMs = DEFAULT_ORPHAN_AGE_MS,
  now = Date.now(),
} = {}) {
  if (!store || typeof store.toJSON !== 'function') {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'a post image store is required',
      orphans: [],
      tooNew: [],
      noDate: [],
    };
  }
  if (!Array.isArray(listedObjects)) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'listedObjects must be an array of S3 listing entries',
      orphans: [],
      tooNew: [],
      noDate: [],
    };
  }
  const cutoff = new Date(now).getTime() - olderThanMs;
  if (!Number.isFinite(cutoff)) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'now must be a date or a timestamp',
      orphans: [],
      tooNew: [],
      noDate: [],
    };
  }
  const attached = new Set();
  for (const entry of store.toJSON().posts) {
    for (const image of entry.images) {
      attached.add(image.imageKey);
    }
  }
  const orphans = [];
  const tooNew = [];
  const noDate = [];
  for (const object of listedObjects) {
    const key = object && object.Key;
    if (!key || typeof key !== 'string' || !key.startsWith(POSTS_PREFIX)) {
      continue;
    }
    if (attached.has(key)) {
      continue;
    }
    const lastModified = object.LastModified
      ? new Date(object.LastModified).getTime()
      : NaN;
    if (!Number.isFinite(lastModified)) {
      noDate.push(key);
    } else if (lastModified >= cutoff) {
      tooNew.push(key);
    } else {
      orphans.push(key);
    }
  }
  return {
    ok: true,
    orphans,
    tooNew,
    noDate,
    attachedCount: attached.size,
  };
}

// Sweep the bucket for orphans and delete them, in DeleteObjects
// batches of at most 1,000 keys. With no deleter this is a dry
// run: it reports the orphans and deletes nothing. Returns
// { ok, orphans, tooNew, noDate, deletedFromS3, failedS3,
// s3Skipped, message }. ok is false when any orphan failed its
// S3 delete — the failed keys stay orphans, so the next sweep
// retries them.
async function sweepOrphanKeys({
  store,
  listedObjects,
  deleteObjects,
  olderThanMs = DEFAULT_ORPHAN_AGE_MS,
  now = Date.now(),
} = {}) {
  const found = findOrphanKeys({ store, listedObjects, olderThanMs, now });
  if (!found.ok) {
    return {
      ...found,
      deletedFromS3: [],
      failedS3: [],
      s3Skipped: false,
    };
  }
  if (found.orphans.length === 0) {
    return {
      ok: true,
      orphans: [],
      tooNew: found.tooNew,
      noDate: found.noDate,
      deletedFromS3: [],
      failedS3: [],
      s3Skipped: false,
      message: 'No orphaned keys',
    };
  }
  if (typeof deleteObjects !== 'function') {
    return {
      ok: true,
      orphans: found.orphans,
      tooNew: found.tooNew,
      noDate: found.noDate,
      deletedFromS3: [],
      failedS3: [],
      s3Skipped: true,
      message: 'No S3 deleter configured — dry run, nothing deleted',
    };
  }
  const deletedFromS3 = [];
  const failedS3 = [];
  for (
    let i = 0;
    i < found.orphans.length;
    i += MAX_DELETE_OBJECTS_KEYS
  ) {
    const chunk = found.orphans.slice(i, i + MAX_DELETE_OBJECTS_KEYS);
    const outcome = await callDeleter(deleteObjects, chunk);
    deletedFromS3.push(...outcome.deleted);
    failedS3.push(...outcome.failed);
  }
  return {
    ok: failedS3.length === 0,
    orphans: found.orphans,
    tooNew: found.tooNew,
    noDate: found.noDate,
    deletedFromS3,
    failedS3,
    s3Skipped: false,
    message:
      failedS3.length > 0
        ? `${deletedFromS3.length} orphaned object(s) deleted, ${failedS3.length} failed`
        : `${deletedFromS3.length} orphaned object(s) deleted from S3`,
  };
}

module.exports = {
  POSTS_PREFIX,
  DEFAULT_ORPHAN_AGE_MS,
  MAX_DELETE_OBJECTS_KEYS,
  buildDeleteObjectsRequest,
  deletePostImages,
  findOrphanKeys,
  sweepOrphanKeys,
};
