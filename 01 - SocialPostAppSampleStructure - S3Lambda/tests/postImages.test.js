// postImages.test.js — attach uploaded images to a post, Day 3.
// Run: npm test -- tests/postImages.test.js
//
// These tests are pure: the service functions and the route
// handlers need no database, no network and no AWS credentials.
// The handlers take an injected findPost stub, so the real Post
// model is never loaded — the one 404-via-throw case uses the real
// NotFoundException class (pure, no Mongoose). The repo jest preset
// (@shelf/jest-mongodb) still starts its in-memory Mongo for the
// suite's beforeAll, so run this file with the same env the other
// tests need (JWT_SECRET and DB_CONNECTION_STRING); the tests
// themselves never use it.
//
// The same cases were verified with plain node --test in this
// environment (no node_modules here, so Jest itself could not run).
//
// Day 5 (2026-12-09) adds the owner check — the key's userId
// segment must match the post owner — and removePost, tested in
// the describes at the end of this file.
const {
  MAX_IMAGE_SIZE_BYTES,
  parseImageKey,
  validateAttach,
  buildImageUrl,
  createPostImageStore,
} = require('../src/services/postImages');
const {
  attachPostImage,
  listPostImages,
  detachPostImage,
} = require('../src/routes/postImages.routes');
const NotFoundException = require('../src/exceptions/notFound.exception');

const OWNER_ID = '507f1f77bcf86cd799439011';
const OTHER_ID = '507f1f77bcf86cd799439022';
const POST_ID = '507f1f77bcf86cd799439033';
const UNKNOWN_POST_ID = '507f1f77bcf86cd799439044';
const BUCKET = 'socialpost-uploads-test';
const REGION = 'ap-southeast-2';

// Keys in the exact shape the Day 1 builder produces:
// posts/<userId>/<uuid>.<ext>.
const KEY_JPG = `posts/${OWNER_ID}/11111111-2222-3333-4444-555555555555.jpg`;
const KEY_PNG = `posts/${OWNER_ID}/22222222-3333-4444-5555-666666666666.png`;
const KEY_WEBP = `posts/${OWNER_ID}/33333333-4444-5555-6666-777777777777.webp`;
const KEY_GIF = `posts/${OWNER_ID}/44444444-5555-6666-7777-888888888888.gif`;
// A well-formed key from another user's folder — the Day 5 owner
// check must refuse it.
const KEY_OTHER_USER = `posts/${OTHER_ID}/55555555-6666-7777-8888-999999999999.jpg`;
// A key with the userId segment missing entirely.
const KEY_NO_USER = 'posts/11111111-2222-3333-4444-555555555555.jpg';
const META_JPEG = { contentType: 'image/jpeg', fileSizeBytes: 204800 };
const META_PNG = { contentType: 'image/png', fileSizeBytes: 512000 };
const META_WEBP = { contentType: 'image/webp', fileSizeBytes: 102400 };
const META_GIF = { contentType: 'image/gif', fileSizeBytes: 102400 };

describe('parseImageKey', () => {
  it('parses a key the Day 1 builder produces', () => {
    const parsed = parseImageKey(KEY_JPG);
    expect(parsed.ok).toBe(true);
    expect(parsed.userId).toBe(OWNER_ID);
    expect(parsed.uuid).toBe('11111111-2222-3333-4444-555555555555');
    expect(parsed.extension).toBe('jpg');
    expect(parsed.contentType).toBe('image/jpeg');
  });

  it('rejects the uploads/ prefix — the builder makes posts/ keys', () => {
    const parsed = parseImageKey(
      `uploads/${OWNER_ID}/11111111-2222-3333-4444-555555555555.jpg`
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe('invalid-image-key');
  });

  it('rejects a bad uuid and a disallowed extension', () => {
    expect(
      parseImageKey(`posts/${OWNER_ID}/not-a-uuid.jpg`).ok
    ).toBe(false);
    expect(
      parseImageKey(`posts/${OWNER_ID}/11111111-2222-3333-4444-555555555555.bmp`)
        .ok
    ).toBe(false);
    expect(parseImageKey('').ok).toBe(false);
    expect(parseImageKey(42).ok).toBe(false);
  });
});

describe('validateAttach', () => {
  it('accepts a valid attach, including gif at the 10 MB limit', () => {
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_GIF,
      meta: { ...META_GIF, fileSizeBytes: MAX_IMAGE_SIZE_BYTES },
    });
    expect(result.ok).toBe(true);
    expect(result.extension).toBe('gif');
    expect(result.contentType).toBe('image/gif');
  });

  it('accepts a key-only attach when no meta is given', () => {
    const result = validateAttach({ postId: POST_ID, imageKey: KEY_JPG });
    expect(result.ok).toBe(true);
  });

  it('rejects an empty or blank postId', () => {
    expect(validateAttach({ postId: '', imageKey: KEY_JPG }).ok).toBe(false);
    expect(validateAttach({ postId: '   ', imageKey: KEY_JPG }).ok).toBe(
      false
    );
    expect(validateAttach({ imageKey: KEY_JPG }).ok).toBe(false);
  });

  it('rejects a content type that does not match the key extension', () => {
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_JPG,
      meta: { contentType: 'image/png', fileSizeBytes: 1024 },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('content-type-mismatch');
  });

  it('rejects a file over 10 MB and accepts exactly 10 MB', () => {
    expect(
      validateAttach({
        postId: POST_ID,
        imageKey: KEY_JPG,
        meta: { ...META_JPEG, fileSizeBytes: MAX_IMAGE_SIZE_BYTES + 1 },
      }).ok
    ).toBe(false);
    expect(
      validateAttach({
        postId: POST_ID,
        imageKey: KEY_JPG,
        meta: { ...META_JPEG, fileSizeBytes: MAX_IMAGE_SIZE_BYTES },
      }).ok
    ).toBe(true);
  });
});

describe('buildImageUrl', () => {
  it('builds the public S3 URL for a key', () => {
    expect(buildImageUrl(BUCKET, REGION, KEY_JPG)).toBe(
      `https://${BUCKET}.s3.${REGION}.amazonaws.com/${KEY_JPG}`
    );
  });

  it('defaults the region to ap-southeast-2', () => {
    expect(buildImageUrl(BUCKET, undefined, KEY_JPG)).toBe(
      `https://${BUCKET}.s3.ap-southeast-2.amazonaws.com/${KEY_JPG}`
    );
  });

  it('throws without a bucket or a key', () => {
    expect(() => buildImageUrl('', REGION, KEY_JPG)).toThrow(
      /bucket is required/
    );
    expect(() => buildImageUrl(BUCKET, REGION, '')).toThrow(/key is required/);
  });
});

describe('post image store', () => {
  let store;

  beforeEach(() => {
    store = createPostImageStore();
  });

  it('makes the first attached image the cover', () => {
    const result = store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    expect(result.ok).toBe(true);
    expect(result.image.isCover).toBe(true);
    expect(result.coverReplaced).toBe(false);
  });

  it('replaces the cover on a second attach and keeps the first as gallery', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    const second = store.attachImage(POST_ID, KEY_PNG, META_PNG);
    expect(second.ok).toBe(true);
    expect(second.image.isCover).toBe(true);
    expect(second.coverReplaced).toBe(true);
    const listed = store.listImages(POST_ID);
    expect(listed.images).toHaveLength(2);
    expect(listed.cover.imageKey).toBe(KEY_PNG);
    expect(listed.images[1].imageKey).toBe(KEY_JPG);
    expect(listed.images[1].isCover).toBe(false);
  });

  it('rejects attaching the same key twice to one post', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    const again = store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    expect(again.ok).toBe(false);
    expect(again.reason).toBe('duplicate-image');
    expect(store.listImages(POST_ID).images).toHaveLength(1);
  });

  it('lists the cover first, then the gallery in attach order', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    store.attachImage(POST_ID, KEY_PNG, META_PNG);
    store.attachImage(POST_ID, KEY_WEBP, META_WEBP);
    const listed = store.listImages(POST_ID);
    expect(listed.images.map((image) => image.imageKey)).toEqual([
      KEY_WEBP,
      KEY_JPG,
      KEY_PNG,
    ]);
    expect(listed.cover.imageKey).toBe(KEY_WEBP);
  });

  it('keeps the cover when a gallery image is detached', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    store.attachImage(POST_ID, KEY_PNG, META_PNG);
    const detached = store.detachImage(POST_ID, KEY_JPG);
    expect(detached.ok).toBe(true);
    expect(detached.detached.imageKey).toBe(KEY_JPG);
    expect(detached.newCover).toBeNull();
    expect(store.listImages(POST_ID).cover.imageKey).toBe(KEY_PNG);
  });

  it('promotes the newest remaining image when the cover is detached', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    store.attachImage(POST_ID, KEY_PNG, META_PNG);
    store.attachImage(POST_ID, KEY_WEBP, META_WEBP);
    const detached = store.detachImage(POST_ID, KEY_WEBP);
    expect(detached.ok).toBe(true);
    // The newest remaining image is the png, not the older jpg.
    expect(detached.newCover.imageKey).toBe(KEY_PNG);
    expect(detached.newCover.isCover).toBe(true);
    const listed = store.listImages(POST_ID);
    expect(listed.cover.imageKey).toBe(KEY_PNG);
    expect(listed.images).toHaveLength(2);
  });

  it('returns not-found when detaching a key that is not attached', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    const result = store.detachImage(POST_ID, KEY_PNG);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('not-found');
  });

  it('returns an empty list for a post with no images', () => {
    const listed = store.listImages(POST_ID);
    expect(listed.ok).toBe(true);
    expect(listed.images).toEqual([]);
    expect(listed.cover).toBeNull();
  });

  it('round-trips through local JSON with the cover intact', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    store.attachImage(POST_ID, KEY_PNG, META_PNG);
    const restored = createPostImageStore();
    expect(restored.fromJSON(store.toJSON()).ok).toBe(true);
    const listed = restored.listImages(POST_ID);
    expect(listed.images).toHaveLength(2);
    expect(listed.cover.imageKey).toBe(KEY_PNG);
    expect(restored.fromJSON({ posts: 'nope' }).ok).toBe(false);
  });
});

describe('post image route handlers', () => {
  let store;

  // The real Post.findByIdOrFail returns the post or throws
  // NotFoundException; the stub mirrors that contract.
  function findPost(postId) {
    if (postId === POST_ID) {
      return { user: { toString: () => OWNER_ID } };
    }
    return null;
  }

  function deps(overrides = {}) {
    return { store, findPost, bucket: BUCKET, region: REGION, ...overrides };
  }

  beforeEach(() => {
    store = createPostImageStore();
  });

  it('attaches an image for the owner and returns its public URL', async () => {
    const result = await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_JPG, meta: META_JPEG },
      deps()
    );
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.data.image.imageKey).toBe(KEY_JPG);
    expect(result.body.data.image.isCover).toBe(true);
    expect(result.body.data.image.url).toBe(
      `https://${BUCKET}.s3.${REGION}.amazonaws.com/${KEY_JPG}`
    );
    expect(result.body.data.coverReplaced).toBe(false);
  });

  it('returns 404 for an unknown post', async () => {
    const result = await attachPostImage(
      {
        postId: UNKNOWN_POST_ID,
        userId: OWNER_ID,
        imageKey: KEY_JPG,
        meta: META_JPEG,
      },
      deps()
    );
    expect(result.status).toBe(404);
    expect(result.body.success).toBe(false);
  });

  it('maps a thrown NotFoundException to a 404, like findByIdOrFail', async () => {
    const throwingFindPost = () => {
      throw new NotFoundException(`Post ${UNKNOWN_POST_ID} is not found`);
    };
    const result = await attachPostImage(
      {
        postId: UNKNOWN_POST_ID,
        userId: OWNER_ID,
        imageKey: KEY_JPG,
        meta: META_JPEG,
      },
      deps({ findPost: throwingFindPost })
    );
    expect(result.status).toBe(404);
  });

  it('returns 403 for a non-owner', async () => {
    const result = await attachPostImage(
      { postId: POST_ID, userId: OTHER_ID, imageKey: KEY_JPG, meta: META_JPEG },
      deps()
    );
    expect(result.status).toBe(403);
  });

  it('returns 400 for a bad key and for missing meta', async () => {
    const badKey = await attachPostImage(
      {
        postId: POST_ID,
        userId: OWNER_ID,
        imageKey: 'uploads/someone-else/not-a-key.jpg',
        meta: META_JPEG,
      },
      deps()
    );
    expect(badKey.status).toBe(400);
    const noMeta = await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_JPG },
      deps()
    );
    expect(noMeta.status).toBe(400);
  });

  it('returns 409 when the same key is attached twice', async () => {
    const input = {
      postId: POST_ID,
      userId: OWNER_ID,
      imageKey: KEY_JPG,
      meta: META_JPEG,
    };
    expect((await attachPostImage(input, deps())).status).toBe(200);
    const again = await attachPostImage(input, deps());
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('duplicate-image');
  });

  it('lists a post images with cover first and public URLs', async () => {
    await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_JPG, meta: META_JPEG },
      deps()
    );
    await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_PNG, meta: META_PNG },
      deps()
    );
    const result = await listPostImages({ postId: POST_ID }, deps());
    expect(result.status).toBe(200);
    expect(result.body.data.cover.imageKey).toBe(KEY_PNG);
    expect(result.body.data.images).toHaveLength(2);
    for (const image of result.body.data.images) {
      expect(image.url).toBe(
        `https://${BUCKET}.s3.${REGION}.amazonaws.com/${image.imageKey}`
      );
    }
  });

  it('returns 404 when listing images of an unknown post', async () => {
    const result = await listPostImages({ postId: UNKNOWN_POST_ID }, deps());
    expect(result.status).toBe(404);
  });

  it('detaches the cover and promotes the newest remaining image', async () => {
    await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_JPG, meta: META_JPEG },
      deps()
    );
    await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_PNG, meta: META_PNG },
      deps()
    );
    const result = await detachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_PNG },
      deps()
    );
    expect(result.status).toBe(200);
    expect(result.body.data.detached.imageKey).toBe(KEY_PNG);
    expect(result.body.data.newCover.imageKey).toBe(KEY_JPG);
    expect(result.body.data.newCover.isCover).toBe(true);
  });

  it('returns 404 when detaching an image that is not attached', async () => {
    const result = await detachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_PNG },
      deps()
    );
    expect(result.status).toBe(404);
    expect(result.body.reason).toBe('not-found');
  });

  it('returns 403 when a non-owner detaches an image', async () => {
    await attachPostImage(
      { postId: POST_ID, userId: OWNER_ID, imageKey: KEY_JPG, meta: META_JPEG },
      deps()
    );
    const result = await detachPostImage(
      { postId: POST_ID, userId: OTHER_ID, imageKey: KEY_JPG },
      deps()
    );
    expect(result.status).toBe(403);
    expect(store.listImages(POST_ID).images).toHaveLength(1);
  });
});

// --- Day 5 (2026-12-09): owner check and removePost ---------------------

describe('validateAttach owner check', () => {
  it('accepts a key whose userId segment matches the owner', () => {
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_JPG,
      meta: META_JPEG,
      ownerUserId: OWNER_ID,
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a well-formed key from another user folder', () => {
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_OTHER_USER,
      meta: META_JPEG,
      ownerUserId: OWNER_ID,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('key-owner-mismatch');
  });

  it('does not check the owner when no ownerUserId is given', () => {
    // Backwards compatible: callers without an owner context keep
    // the Day 3 behaviour. The route always passes the owner.
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_OTHER_USER,
      meta: META_JPEG,
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a non-string ownerUserId', () => {
    const result = validateAttach({
      postId: POST_ID,
      imageKey: KEY_JPG,
      meta: META_JPEG,
      ownerUserId: 42,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-request');
  });
});

describe('post image store — owner check and removePost', () => {
  let store;

  beforeEach(() => {
    store = createPostImageStore();
  });

  it('attaches when the key owner matches the given owner', () => {
    const result = store.attachImage(POST_ID, KEY_JPG, META_JPEG, {
      ownerUserId: OWNER_ID,
    });
    expect(result.ok).toBe(true);
    expect(result.image.imageKey).toBe(KEY_JPG);
  });

  it('refuses a key from another user folder and stores nothing', () => {
    const result = store.attachImage(POST_ID, KEY_OTHER_USER, META_JPEG, {
      ownerUserId: OWNER_ID,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('key-owner-mismatch');
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('removePost drops all of a post records and returns them', () => {
    store.attachImage(POST_ID, KEY_JPG, META_JPEG);
    store.attachImage(POST_ID, KEY_PNG, META_PNG);
    const removed = store.removePost(POST_ID);
    expect(removed.ok).toBe(true);
    expect(removed.removed.map((image) => image.imageKey)).toEqual([
      KEY_JPG,
      KEY_PNG,
    ]);
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('removePost on a post with no images removes nothing', () => {
    const removed = store.removePost(POST_ID);
    expect(removed.ok).toBe(true);
    expect(removed.removed).toEqual([]);
    expect(store.removePost('   ').ok).toBe(false);
  });
});

describe('post image route handlers — owner check', () => {
  let store;

  function findPost(postId) {
    if (postId === POST_ID) {
      return { user: { toString: () => OWNER_ID } };
    }
    return null;
  }

  function deps(overrides = {}) {
    return { store, findPost, bucket: BUCKET, region: REGION, ...overrides };
  }

  beforeEach(() => {
    store = createPostImageStore();
  });

  it('returns 400 when the key belongs to another user folder', async () => {
    const result = await attachPostImage(
      {
        postId: POST_ID,
        userId: OWNER_ID,
        imageKey: KEY_OTHER_USER,
        meta: META_JPEG,
      },
      deps()
    );
    expect(result.status).toBe(400);
    expect(result.body.reason).toBe('key-owner-mismatch');
    expect(store.listImages(POST_ID).images).toEqual([]);
  });

  it('returns 400 when the key has no userId segment', async () => {
    const result = await attachPostImage(
      {
        postId: POST_ID,
        userId: OWNER_ID,
        imageKey: KEY_NO_USER,
        meta: META_JPEG,
      },
      deps()
    );
    expect(result.status).toBe(400);
    expect(result.body.reason).toBe('invalid-image-key');
  });
});
