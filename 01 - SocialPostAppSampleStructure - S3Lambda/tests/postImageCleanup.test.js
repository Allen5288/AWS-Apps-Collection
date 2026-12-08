// postImageCleanup.test.js — deleting a post's images and sweeping orphans, Day 5.
// Run: npm test -- tests/postImageCleanup.test.js
//
// These tests are pure: the cleanup functions take an injected
// store and an injected S3 deleter, so they need no database, no
// network and no AWS credentials. The deleter stubs below stand in
// for the S3 DeleteObjects call the Lambda wiring will pass in
// (see the deploy notes in the README).
//
// The same cases were verified with plain node --test in this
// environment (no node_modules here, so Jest itself could not run).
const {
  MAX_DELETE_OBJECTS_KEYS,
  buildDeleteObjectsRequest,
  deletePostImages,
  findOrphanKeys,
  sweepOrphanKeys,
} = require('../src/services/postImageCleanup');
const { createPostImageStore } = require('../src/services/postImages');

const OWNER_ID = '507f1f77bcf86cd799439011';
const POST_ID = '507f1f77bcf86cd799439033';
const OTHER_POST_ID = '507f1f77bcf86cd799439044';
const BUCKET = 'socialpost-uploads-test';

// Keys in the exact shape the Day 1 builder produces:
// posts/<userId>/<uuid>.<ext>.
const KEY_JPG = `posts/${OWNER_ID}/11111111-2222-3333-4444-555555555555.jpg`;
const KEY_PNG = `posts/${OWNER_ID}/22222222-3333-4444-5555-666666666666.png`;
const KEY_WEBP = `posts/${OWNER_ID}/33333333-4444-5555-6666-777777777777.webp`;
const META_JPEG = { contentType: 'image/jpeg', fileSizeBytes: 204800 };
const META_PNG = { contentType: 'image/png', fileSizeBytes: 512000 };
const META_WEBP = { contentType: 'image/webp', fileSizeBytes: 102400 };

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-09T07:00:00.000Z');
// Two days ago: old enough to be an orphan. One hour ago: still
// inside the 24-hour recovery window.
const OLD_DATE = new Date('2026-12-07T07:00:00.000Z');
const RECENT_DATE = new Date('2026-12-09T06:00:00.000Z');

function storeWithImages() {
  const store = createPostImageStore();
  store.attachImage(POST_ID, KEY_JPG, META_JPEG);
  store.attachImage(POST_ID, KEY_PNG, META_PNG);
  return store;
}

// A deleter stub that deletes everything it is given and records
// the calls, so tests can check batching as well as results.
function recordingDeleter() {
  const calls = [];
  const deleter = async (keys) => {
    calls.push([...keys]);
    return { deleted: [...keys], failed: [] };
  };
  deleter.calls = calls;
  return deleter;
}

describe('buildDeleteObjectsRequest', () => {
  it('builds the DeleteObjects params for a batch of keys', () => {
    expect(buildDeleteObjectsRequest(BUCKET, [KEY_JPG, KEY_PNG])).toEqual({
      Bucket: BUCKET,
      Delete: {
        Objects: [{ Key: KEY_JPG }, { Key: KEY_PNG }],
        Quiet: true,
      },
    });
  });

  it('throws without a bucket', () => {
    expect(() => buildDeleteObjectsRequest('', [KEY_JPG])).toThrow(
      /bucket is required/
    );
  });

  it('throws for an empty key list and for a non-array', () => {
    expect(() => buildDeleteObjectsRequest(BUCKET, [])).toThrow(
      /non-empty array/
    );
    expect(() => buildDeleteObjectsRequest(BUCKET, KEY_JPG)).toThrow(
      /non-empty array/
    );
  });

  it('throws for more than 1,000 keys', () => {
    const keys = Array.from({ length: 1001 }, (_, i) => `posts/${OWNER_ID}/key-${i}.jpg`);
    expect(() => buildDeleteObjectsRequest(BUCKET, keys)).toThrow(/1,000/);
    const maxKeys = Array.from({ length: 1000 }, (_, i) => `posts/${OWNER_ID}/key-${i}.jpg`);
    expect(buildDeleteObjectsRequest(BUCKET, maxKeys).Delete.Objects).toHaveLength(1000);
  });

  it('throws for a non-string key', () => {
    expect(() => buildDeleteObjectsRequest(BUCKET, [KEY_JPG, 42])).toThrow(
      /non-empty string/
    );
  });
});

describe('deletePostImages', () => {
  it('deletes the post objects from S3 and detaches its records', async () => {
    const store = storeWithImages();
    const deleter = recordingDeleter();
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(true);
    expect(result.s3Skipped).toBe(false);
    // Keys come back in listImages order — cover first, so the
    // newest image (PNG) precedes JPG — while detached follows
    // removePost's attach order below.
    expect(result.deletedFromS3).toEqual([KEY_PNG, KEY_JPG]);
    expect(result.failedS3).toEqual([]);
    expect(result.detached).toEqual([KEY_JPG, KEY_PNG]);
    expect(deleter.calls).toEqual([[KEY_PNG, KEY_JPG]]);
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('reports a failed S3 delete but still detaches the records', async () => {
    const store = storeWithImages();
    const deleter = async (keys) => ({
      deleted: [KEY_JPG],
      failed: [{ key: KEY_PNG, message: 'AccessDenied' }],
    });
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(false);
    expect(result.deletedFromS3).toEqual([KEY_JPG]);
    expect(result.failedS3).toEqual([
      { key: KEY_PNG, message: 'AccessDenied' },
    ]);
    // The post is gone, so its records go too — the failed key is
    // an orphan now, and the sweep will retry it.
    expect(result.detached).toEqual([KEY_JPG, KEY_PNG]);
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('treats a throwing deleter as a failure for every key, still detaching', async () => {
    const store = storeWithImages();
    const deleter = async () => {
      throw new Error('NoSuchBucket');
    };
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(false);
    expect(result.deletedFromS3).toEqual([]);
    // Failed keys follow listImages order (cover first).
    expect(result.failedS3.map((entry) => entry.key)).toEqual([
      KEY_PNG,
      KEY_JPG,
    ]);
    expect(result.failedS3[0].message).toBe('NoSuchBucket');
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('treats a key the deleter reports neither way as failed', async () => {
    const store = storeWithImages();
    const deleter = async () => ({ deleted: [KEY_JPG], failed: [] });
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(false);
    expect(result.failedS3).toEqual([
      { key: KEY_PNG, message: 'deleter did not report this key' },
    ]);
  });

  it('accepts a deleter that returns a plain array of deleted keys', async () => {
    const store = storeWithImages();
    const deleter = async (keys) => [...keys];
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(true);
    // The plain-array deleter echoes the keys it was given, which
    // are in listImages order (cover first).
    expect(result.deletedFromS3).toEqual([KEY_PNG, KEY_JPG]);
    expect(result.failedS3).toEqual([]);
  });

  it('without a deleter it detaches the records and reports s3Skipped', async () => {
    const store = storeWithImages();
    const result = await deletePostImages({ store, postId: POST_ID });
    expect(result.ok).toBe(true);
    expect(result.s3Skipped).toBe(true);
    expect(result.deletedFromS3).toEqual([]);
    expect(result.detached).toEqual([KEY_JPG, KEY_PNG]);
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('returns ok with empty lists when the post has no images', async () => {
    const store = createPostImageStore();
    const deleter = recordingDeleter();
    const result = await deletePostImages({
      store,
      postId: POST_ID,
      deleteObjects: deleter,
    });
    expect(result.ok).toBe(true);
    expect(result.detached).toEqual([]);
    expect(deleter.calls).toEqual([]);
  });

  it('returns invalid-request for a bad postId', async () => {
    const store = storeWithImages();
    const result = await deletePostImages({ store, postId: '   ' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-request');
    expect(store.listImages(POST_ID).images).toHaveLength(2);
  });
});

describe('findOrphanKeys', () => {
  it('finds an old unattached key and ignores an attached one', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({
      store,
      listedObjects: [
        { Key: KEY_JPG, LastModified: OLD_DATE },
        { Key: KEY_WEBP, LastModified: OLD_DATE },
      ],
      now: NOW,
    });
    expect(found.ok).toBe(true);
    expect(found.orphans).toEqual([KEY_WEBP]);
    expect(found.attachedCount).toBe(2);
  });

  it('ignores keys outside the posts/ prefix', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({
      store,
      listedObjects: [
        { Key: 'avatars/owner/photo.jpg', LastModified: OLD_DATE },
        { Key: KEY_WEBP, LastModified: OLD_DATE },
      ],
      now: NOW,
    });
    expect(found.orphans).toEqual([KEY_WEBP]);
  });

  it('puts a recent unattached key in tooNew, not orphans', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({
      store,
      listedObjects: [{ Key: KEY_WEBP, LastModified: RECENT_DATE }],
      now: NOW,
    });
    expect(found.orphans).toEqual([]);
    expect(found.tooNew).toEqual([KEY_WEBP]);
  });

  it('puts a key with no LastModified in noDate and never deletes it', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({
      store,
      listedObjects: [{ Key: KEY_WEBP }],
      now: NOW,
    });
    expect(found.orphans).toEqual([]);
    expect(found.noDate).toEqual([KEY_WEBP]);
  });

  it('honours a custom olderThanMs cutoff', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({
      store,
      listedObjects: [{ Key: KEY_WEBP, LastModified: RECENT_DATE }],
      olderThanMs: 30 * 60 * 1000,
      now: NOW,
    });
    // One hour old is past a 30-minute cutoff, so it is an orphan.
    expect(found.orphans).toEqual([KEY_WEBP]);
  });

  it('returns invalid-request when listedObjects is not an array', () => {
    const store = storeWithImages();
    const found = findOrphanKeys({ store, listedObjects: 'nope', now: NOW });
    expect(found.ok).toBe(false);
    expect(found.reason).toBe('invalid-request');
  });
});

describe('sweepOrphanKeys', () => {
  function listing() {
    return [
      { Key: KEY_JPG, LastModified: OLD_DATE },
      { Key: KEY_PNG, LastModified: OLD_DATE },
      { Key: KEY_WEBP, LastModified: OLD_DATE },
      { Key: `posts/${OWNER_ID}/44444444-5555-6666-7777-888888888888.gif`, LastModified: RECENT_DATE },
    ];
  }

  it('deletes only the orphans and leaves attached and recent keys alone', async () => {
    const store = storeWithImages();
    const deleter = recordingDeleter();
    const result = await sweepOrphanKeys({
      store,
      listedObjects: listing(),
      deleteObjects: deleter,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.orphans).toEqual([KEY_WEBP]);
    expect(result.deletedFromS3).toEqual([KEY_WEBP]);
    expect(result.failedS3).toEqual([]);
    expect(result.tooNew).toHaveLength(1);
    expect(deleter.calls).toEqual([[KEY_WEBP]]);
    // The attached images are untouched.
    expect(store.listImages(POST_ID).images).toHaveLength(2);
  });

  it('dry-runs when no deleter is given', async () => {
    const store = storeWithImages();
    const result = await sweepOrphanKeys({
      store,
      listedObjects: listing(),
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.s3Skipped).toBe(true);
    expect(result.orphans).toEqual([KEY_WEBP]);
    expect(result.deletedFromS3).toEqual([]);
  });

  it('reports a failed orphan delete and stays ok false', async () => {
    const store = storeWithImages();
    const deleter = async (keys) => ({
      deleted: [],
      failed: keys.map((key) => ({ key, message: 'AccessDenied' })),
    });
    const result = await sweepOrphanKeys({
      store,
      listedObjects: listing(),
      deleteObjects: deleter,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.failedS3).toEqual([
      { key: KEY_WEBP, message: 'AccessDenied' },
    ]);
    expect(result.deletedFromS3).toEqual([]);
  });

  it('splits a large orphan list into 1,000-key DeleteObjects calls', async () => {
    const store = createPostImageStore();
    const keys = Array.from(
      { length: MAX_DELETE_OBJECTS_KEYS + 1 },
      (_, i) =>
        `posts/${OWNER_ID}/${String(i).padStart(8, '0')}-2222-3333-4444-555555555555.jpg`
    );
    const listedObjects = keys.map((key) => ({
      Key: key,
      LastModified: OLD_DATE,
    }));
    const deleter = recordingDeleter();
    const result = await sweepOrphanKeys({
      store,
      listedObjects,
      deleteObjects: deleter,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.deletedFromS3).toHaveLength(MAX_DELETE_OBJECTS_KEYS + 1);
    expect(deleter.calls).toHaveLength(2);
    expect(deleter.calls[0]).toHaveLength(MAX_DELETE_OBJECTS_KEYS);
    expect(deleter.calls[1]).toHaveLength(1);
  });

  it('returns ok with no orphans when the bucket only holds attached keys', async () => {
    const store = storeWithImages();
    const deleter = recordingDeleter();
    const result = await sweepOrphanKeys({
      store,
      listedObjects: [
        { Key: KEY_JPG, LastModified: OLD_DATE },
        { Key: KEY_PNG, LastModified: OLD_DATE },
      ],
      deleteObjects: deleter,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.orphans).toEqual([]);
    expect(result.deletedFromS3).toEqual([]);
    expect(deleter.calls).toEqual([]);
  });
});
