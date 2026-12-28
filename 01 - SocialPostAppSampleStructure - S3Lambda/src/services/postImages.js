// postImages.js — attach uploaded S3 images to a post.
//
// Day 3 of the S3 image-uploads case (see README, "S3 image uploads
// — build plan"). Days 1–2 built the upload side: the browser gets
// a presigned POST form (src/services/imageUpload.js, signed by
// src/services/signer.js) and uploads the file straight to S3. This
// module is the other half: once the upload has happened, the client
// tells the API which S3 key belongs to which post, and the API
// remembers it.
//
// The store is in-memory with a local-JSON round-trip (toJSON /
// fromJSON): enough for the case's local runs and tests, and the
// shape a later persistence step (Post.images on the Mongoose model,
// or a JSON file on disk) can take over without changing the
// validation or the cover rules. It is not a database — a Lambda
// restart loses it, and that limit is stated in the README, not
// hidden.
//
// One cover image per post: the most recently attached image is the
// cover; attaching another image replaces the cover and the old
// cover stays on as a gallery image. Detaching the cover promotes
// the most recently attached remaining image, so a post never ends
// up cover-less while it still has images.
//
// Key validation matches the Day 1 builder exactly: the only keys
// this store accepts are the ones buildObjectKey produces —
// posts/<userId>/<uuid>.<ext>. A client-supplied key that does not
// match is rejected, so one user cannot attach (or overwrite)
// another user's image by guessing a key. The extension allowlist
// here (jpg/jpeg/png/webp/gif, 10 MB) is deliberately wider than
// the Day 1 upload form (jpg/png/webp, 5 MB): the form is the strict
// gate for new uploads, this is the second gate for attaching, and
// it leaves room for a future upload flow that accepts GIFs without
// changing this module.
//
// Day 5 (2026-12-09) closes the gap the Day 4 mounting surfaced:
// the shape check alone could not tell whose upload a key was, so
// a well-formed key from another user's folder would attach.
// validateAttach now also takes the post owner's id, and when it
// is given, the key's userId segment must match it — otherwise the
// attach is rejected with reason key-owner-mismatch. The route
// passes the owner it already verified, so the check is a second,
// independent gate, not a replacement for the owner check in the
// handler. Day 5 also adds removePost: deleting a post drops all
// its image records at once, which is what
// src/services/postImageCleanup.js calls after the post is gone.
//
// This module is pure: no database, no network, no AWS credentials
// and no AWS SDK. Everything is testable with plain node.

const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const EXTENSION_CONTENT_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};
const DEFAULT_REGION = 'ap-southeast-2';

// posts/<userId>/<uuid>.<ext> — the exact shape buildObjectKey in
// src/services/imageUpload.js produces (the uuid is
// crypto.randomUUID()). The userId segment is any run of non-slash
// characters, the same permissiveness as the builder.
const IMAGE_KEY_PATTERN =
  /^posts\/[A-Za-z0-9_-]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|gif)$/i;

// Parse an S3 key into its parts, or explain why it is not a key
// this store accepts. Returns { ok: true, userId, uuid, extension,
// contentType } or { ok: false, reason, message }.
function parseImageKey(imageKey) {
  if (!imageKey || typeof imageKey !== 'string') {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'imageKey is required',
    };
  }
  const match = IMAGE_KEY_PATTERN.exec(imageKey);
  if (!match) {
    return {
      ok: false,
      reason: 'invalid-image-key',
      message:
        'imageKey must be a key produced by the image upload flow: posts/<userId>/<uuid>.<ext> with ext jpg, jpeg, png, webp or gif',
    };
  }
  const extension = match[1].toLowerCase();
  // The uuid is the segment between the last slash and the dot.
  const uuid = imageKey.slice(imageKey.lastIndexOf('/') + 1, imageKey.lastIndexOf('.'));
  const userId = imageKey.split('/')[1];
  return {
    ok: true,
    userId,
    uuid,
    extension,
    contentType: EXTENSION_CONTENT_TYPES[extension],
  };
}

// Validate one attach request: the post id must be a non-empty
// string, the key must be a real upload key (see parseImageKey),
// and the meta — when given — must agree with the key: the content
// type must match the key's extension, and the declared size must
// be a positive number within the 10 MB limit. When ownerUserId is
// given (Day 5), the key's userId segment must also be that owner:
// a well-formed key from another user's folder is rejected with
// reason key-owner-mismatch. Returns
// { ok: true, extension, contentType } or
// { ok: false, reason, message } — the route turns the failure
// into a 400 with the message.
function validateAttach({ postId, imageKey, meta = {}, ownerUserId } = {}) {
  if (!postId || typeof postId !== 'string' || postId.trim().length === 0) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'postId is required',
    };
  }
  const parsed = parseImageKey(imageKey);
  if (!parsed.ok) {
    return parsed;
  }
  // Day 5: the key's userId segment must be the post owner. The
  // shape check alone cannot tell whose upload a key is — the
  // builder makes the same shape for every user — so without this
  // a caller could attach another user's uploaded file to their
  // own post. The check only runs when the caller passes the
  // owner; the route always does.
  if (ownerUserId !== undefined && ownerUserId !== null) {
    if (typeof ownerUserId !== 'string' || ownerUserId.trim().length === 0) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'ownerUserId must be a non-empty string',
      };
    }
    if (parsed.userId !== ownerUserId) {
      return {
        ok: false,
        reason: 'key-owner-mismatch',
        message: `imageKey belongs to user ${parsed.userId}, not the post owner`,
      };
    }
  }
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'meta must be an object',
    };
  }
  if (meta.contentType !== undefined) {
    if (
      typeof meta.contentType !== 'string' ||
      !Object.values(EXTENSION_CONTENT_TYPES).includes(meta.contentType)
    ) {
      return {
        ok: false,
        reason: 'unsupported-content-type',
        message: 'Only JPEG, PNG, WebP and GIF images are allowed',
      };
    }
    if (meta.contentType !== parsed.contentType) {
      return {
        ok: false,
        reason: 'content-type-mismatch',
        message: `contentType ${meta.contentType} does not match the image key extension .${parsed.extension}`,
      };
    }
  }
  if (meta.fileSizeBytes !== undefined) {
    if (
      typeof meta.fileSizeBytes !== 'number' ||
      !Number.isFinite(meta.fileSizeBytes) ||
      meta.fileSizeBytes <= 0
    ) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'fileSizeBytes must be a positive number',
      };
    }
    if (meta.fileSizeBytes > MAX_IMAGE_SIZE_BYTES) {
      return {
        ok: false,
        reason: 'file-too-large',
        message: 'File is too large — max 10 MB',
      };
    }
  }
  if (
    meta.attachedAt !== undefined &&
    typeof meta.attachedAt !== 'string'
  ) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'attachedAt must be an ISO date string',
    };
  }
  return { ok: true, extension: parsed.extension, contentType: parsed.contentType };
}

// The public S3 URL for an attached image: the same
// https://<bucket>.s3.<region>.amazonaws.com/<key> shape the Day 1
// upload form returns as its POST url. Pure — it only formats the
// URL, it never checks the object exists. Region defaults to
// ap-southeast-2, the same region as serverless.yml.
function buildImageUrl(bucket, region = DEFAULT_REGION, key) {
  if (!bucket || typeof bucket !== 'string') {
    throw new Error('bucket is required');
  }
  if (!region || typeof region !== 'string') {
    throw new Error('region is required');
  }
  if (!key || typeof key !== 'string') {
    throw new Error('key is required');
  }
  return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

// An in-memory post-image store. One store per caller — tests make
// a fresh one, the routes share the module default store (see
// getDefaultStore). Images per post are kept in attach order
// (a Map preserves insertion order), which is what makes "most
// recently attached" well-defined for cover promotion.
function createPostImageStore() {
  // postId -> Map<imageKey, record>
  const byPost = new Map();

  // Attach an uploaded image to a post. The new image becomes the
  // cover; the previous cover drops to the gallery. options is
  // optional: options.ownerUserId (Day 5) makes the key's userId
  // segment match that owner, or the attach is rejected with
  // reason key-owner-mismatch. Returns
  // { ok: true, image, coverReplaced } or the validation failure
  // from validateAttach, or { ok: false, reason: 'duplicate-image' }
  // when the key is already attached to this post.
  function attachImage(postId, imageKey, meta = {}, options = {}) {
    const validation = validateAttach({
      postId,
      imageKey,
      meta,
      ownerUserId: options.ownerUserId,
    });
    if (!validation.ok) {
      return validation;
    }
    let images = byPost.get(postId);
    if (!images) {
      images = new Map();
      byPost.set(postId, images);
    }
    if (images.has(imageKey)) {
      return {
        ok: false,
        reason: 'duplicate-image',
        message: 'This image is already attached to the post',
      };
    }
    const hadCover = [...images.values()].some((image) => image.isCover);
    for (const image of images.values()) {
      image.isCover = false;
    }
    const record = {
      postId,
      imageKey,
      contentType: meta.contentType || validation.contentType,
      fileSizeBytes:
        typeof meta.fileSizeBytes === 'number' ? meta.fileSizeBytes : null,
      isCover: true,
      attachedAt:
        typeof meta.attachedAt === 'string'
          ? meta.attachedAt
          : new Date().toISOString(),
    };
    images.set(imageKey, record);
    return { ok: true, image: { ...record }, coverReplaced: hadCover };
  }

  // List a post's images, cover first, then the rest in attach
  // order. A post with no images is an empty list, not an error.
  // Returns { ok: true, images, cover } or the validation failure.
  function listImages(postId) {
    if (!postId || typeof postId !== 'string' || postId.trim().length === 0) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'postId is required',
      };
    }
    const images = byPost.get(postId);
    if (!images) {
      return { ok: true, images: [], cover: null };
    }
    // Array sort is stable, so the gallery keeps attach order.
    const ordered = [...images.values()]
      .map((image) => ({ ...image }))
      .sort((a, b) => Number(b.isCover) - Number(a.isCover));
    return {
      ok: true,
      images: ordered,
      cover: ordered.find((image) => image.isCover) || null,
    };
  }

  // Detach an image from a post. Detaching the cover promotes the
  // most recently attached remaining image to cover. Returns
  // { ok: true, detached, newCover } — newCover is null when no
  // images remain — or { ok: false, reason: 'not-found' }.
  function detachImage(postId, imageKey) {
    if (!postId || typeof postId !== 'string' || postId.trim().length === 0) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'postId is required',
      };
    }
    const images = byPost.get(postId);
    if (!images || !images.has(imageKey)) {
      return {
        ok: false,
        reason: 'not-found',
        message: 'Image is not attached to this post',
      };
    }
    const detached = images.get(imageKey);
    const wasCover = detached.isCover;
    images.delete(imageKey);
    let newCover = null;
    if (wasCover && images.size > 0) {
      // The most recently attached remaining image is last in
      // insertion order.
      const remaining = [...images.values()];
      newCover = remaining[remaining.length - 1];
      newCover.isCover = true;
    }
    if (images.size === 0) {
      byPost.delete(postId);
    }
    return {
      ok: true,
      detached: { ...detached },
      newCover: newCover ? { ...newCover } : null,
    };
  }

  // Drop every image record for a post at once and return the
  // removed records (copies). Day 5: this is what the cleanup
  // calls after a post is deleted — the post is gone, so its
  // records go too, whether or not the S3 objects were deleted.
  // An object whose S3 delete failed becomes an orphan the sweep
  // picks up, instead of hiding behind a record for a post that
  // no longer exists. A post with no images removes nothing.
  // Returns { ok: true, removed } or the validation failure for
  // a bad postId.
  function removePost(postId) {
    if (!postId || typeof postId !== 'string' || postId.trim().length === 0) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'postId is required',
      };
    }
    const images = byPost.get(postId);
    if (!images) {
      return { ok: true, removed: [] };
    }
    const removed = [...images.values()].map((image) => ({ ...image }));
    byPost.delete(postId);
    return { ok: true, removed };
  }

  // Local-JSON round-trip: the whole store as plain data, so it can
  // be written to a file and read back without losing the cover.
  function toJSON() {
    return {
      version: 1,
      posts: [...byPost.entries()].map(([postId, images]) => ({
        postId,
        images: [...images.values()].map((image) => ({ ...image })),
      })),
    };
  }

  // Restore a store from toJSON data. Builds into a fresh map and
  // only swaps it in when the whole document parses, so a bad file
  // never half-wipes the store.
  function fromJSON(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.posts)) {
      return {
        ok: false,
        reason: 'invalid-request',
        message: 'Stored data must be an object with a posts array',
      };
    }
    const restored = new Map();
    for (const entry of data.posts) {
      if (
        !entry ||
        typeof entry.postId !== 'string' ||
        !Array.isArray(entry.images)
      ) {
        return {
          ok: false,
          reason: 'invalid-request',
          message: 'Each stored post needs a postId string and an images array',
        };
      }
      const images = new Map();
      for (const image of entry.images) {
        if (!image || typeof image.imageKey !== 'string') {
          return {
            ok: false,
            reason: 'invalid-request',
            message: 'Each stored image needs an imageKey string',
          };
        }
        images.set(image.imageKey, { ...image });
      }
      restored.set(entry.postId, images);
    }
    byPost.clear();
    for (const [postId, images] of restored) {
      byPost.set(postId, images);
    }
    return { ok: true };
  }

  return { attachImage, listImages, detachImage, removePost, toJSON, fromJSON };
}

// The shared store the routes use when no store is injected.
const defaultStore = createPostImageStore();

function getDefaultStore() {
  return defaultStore;
}

module.exports = {
  MAX_IMAGE_SIZE_BYTES,
  ALLOWED_IMAGE_EXTENSIONS,
  EXTENSION_CONTENT_TYPES,
  DEFAULT_REGION,
  parseImageKey,
  validateAttach,
  buildImageUrl,
  createPostImageStore,
  getDefaultStore,
  attachImage: (...args) => defaultStore.attachImage(...args),
  listImages: (...args) => defaultStore.listImages(...args),
  detachImage: (...args) => defaultStore.detachImage(...args),
};
