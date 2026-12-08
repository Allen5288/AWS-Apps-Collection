// postImages.routes.js — attach / list / detach images on a post.
//
// Framework-free handlers: each takes a plain input object and
// returns { status, body } — no Express, no res/next — so they are
// testable with plain node, and the same handlers are mounted on
// Express by the thin adapter at the bottom of this file (Day 4).
// Mounting them changed nothing about the handlers themselves:
// the adapter only translates an Express request into the plain
// input and the { status, body } back into res.status().json().
//
// Auth mirrors POST /v1/posts/:id/images/upload-url
// (src/routes/imageUpload.routes.js): only the post's owner can
// attach or detach images (403 for anyone else); a missing post is
// a 404 via Post.findByIdOrFail. Listing a post's images is a
// public read, like reading the post itself, so it needs no owner
// check — but it still 404s for an unknown post.
//
// Day 5 (2026-12-09) closes the gap the Day 4 mounting surfaced:
// attach used to check the key's shape only, so a well-formed key
// from another user's folder would attach. The attach handler now
// passes the verified owner into the store, and the store refuses
// a key whose userId segment is not that owner (400,
// key-owner-mismatch). Deleting a post now also cleans up its
// images — see deletePostById in src/controllers/post.controller.js
// and src/services/postImageCleanup.js.
//
// The post lookup is injectable (deps.findPost) so tests can pass a
// stub; by default it uses the real Post model, required lazily so
// importing this module never pulls in Mongoose. The image store is
// likewise injectable (deps.store); by default the module default
// store from src/services/postImages.js is used. The bucket and
// region are injectable too (deps.bucket / deps.region) and
// otherwise come from S3_UPLOADS_BUCKET / AWS_REGION, the same
// variables the upload-url route uses.
//
// Endpoints these handlers will serve once mounted:
//   POST   /v1/posts/:id/images        { imageKey, contentType, fileSizeBytes }
//   GET    /v1/posts/:id/images
//   DELETE /v1/posts/:id/images        { imageKey }

const { buildImageUrl, getDefaultStore } = require('../services/postImages');

const DEFAULT_REGION = 'ap-southeast-2';

// The real post lookup, used when no findPost is injected. Lazy
// require: importing this module must not pull in Mongoose.
function defaultFindPost(postId) {
  const Post = require('../models/post.model');
  return Post.findByIdOrFail(postId);
}

function isOwner(post, userId) {
  return Boolean(post && post.user && post.user.toString() === userId);
}

function errorBody(error) {
  const status =
    error && Number.isInteger(error.statusCode) ? error.statusCode : 500;
  return {
    status,
    body: { success: false, error: error ? error.message : 'Unknown error' },
  };
}

function notFound(postId) {
  return {
    status: 404,
    body: { success: false, error: `Post ${postId} is not found` },
  };
}

function forbidden(action) {
  return {
    status: 403,
    body: {
      success: false,
      error: `You do not have permission to ${action} images on this post`,
    },
  };
}

function badRequest(message) {
  return { status: 400, body: { success: false, error: message } };
}

// Attach one uploaded image to a post. The client sends the S3 key
// it uploaded with the Day 1 form, plus the content type and size
// it declared for that upload — the service re-checks both against
// the key, so a lying client cannot attach a key it never uploaded.
// Day 5: the key's userId segment must also be the post owner —
// isOwner above already proved userId is the owner, so passing it
// into the store ties the key to that same user, and a well-formed
// key from another user's folder is a 400 (key-owner-mismatch).
//   input: { postId, userId, imageKey, meta: { contentType, fileSizeBytes } }
//   200 { success: true, data: { image, coverReplaced } }
//   400 bad key / bad meta / key from another user's folder,
//   403 non-owner, 404 unknown post,
//   409 key already attached to this post.
async function attachPostImage(input = {}, deps = {}) {
  const { postId, userId, imageKey, meta } = input;
  const store = deps.store || getDefaultStore();
  const findPost = deps.findPost || defaultFindPost;
  const bucket = deps.bucket || process.env.S3_UPLOADS_BUCKET;
  const region = deps.region || process.env.AWS_REGION || DEFAULT_REGION;
  try {
    if (!postId || typeof postId !== 'string') {
      return badRequest('postId is required');
    }
    const post = await findPost(postId);
    if (!post) {
      return notFound(postId);
    }
    if (!isOwner(post, userId)) {
      return forbidden('add');
    }
    if (
      !meta ||
      typeof meta.contentType !== 'string' ||
      typeof meta.fileSizeBytes !== 'number'
    ) {
      return badRequest('contentType and fileSizeBytes are required');
    }
    const result = store.attachImage(postId, imageKey, meta, {
      ownerUserId: userId,
    });
    if (!result.ok) {
      const status = result.reason === 'duplicate-image' ? 409 : 400;
      return {
        status,
        body: { success: false, error: result.message, reason: result.reason },
      };
    }
    const image = {
      ...result.image,
      url: bucket ? buildImageUrl(bucket, region, imageKey) : null,
    };
    return {
      status: 200,
      body: {
        success: true,
        data: { image, coverReplaced: result.coverReplaced },
      },
    };
  } catch (error) {
    return errorBody(error);
  }
}

// List a post's images, cover first. Public read — no owner check.
//   input: { postId }
//   200 { success: true, data: { postId, cover, images } }
//   404 unknown post. Each image carries its public S3 url, or
//   null when S3_UPLOADS_BUCKET is not configured.
async function listPostImages(input = {}, deps = {}) {
  const { postId } = input;
  const store = deps.store || getDefaultStore();
  const findPost = deps.findPost || defaultFindPost;
  const bucket = deps.bucket || process.env.S3_UPLOADS_BUCKET;
  const region = deps.region || process.env.AWS_REGION || DEFAULT_REGION;
  try {
    if (!postId || typeof postId !== 'string') {
      return badRequest('postId is required');
    }
    const post = await findPost(postId);
    if (!post) {
      return notFound(postId);
    }
    const result = store.listImages(postId);
    if (!result.ok) {
      return badRequest(result.message);
    }
    const withUrls = (image) => ({
      ...image,
      url: bucket ? buildImageUrl(bucket, region, image.imageKey) : null,
    });
    return {
      status: 200,
      body: {
        success: true,
        data: {
          postId,
          cover: result.cover ? withUrls(result.cover) : null,
          images: result.images.map(withUrls),
        },
      },
    };
  } catch (error) {
    return errorBody(error);
  }
}

// Detach an image from a post. Owner only; detaching the cover
// promotes the newest remaining image (see the service).
// Detaching is record-only (Day 5): the S3 object stays in the
// bucket and the orphan sweep removes it after the cutoff, so a
// mistaken detach costs a re-attach, not a lost file.
//   input: { postId, userId, imageKey }
//   200 { success: true, data: { detached, newCover } }
//   400 missing imageKey, 403 non-owner, 404 unknown post or
//   image not attached to this post.
async function detachPostImage(input = {}, deps = {}) {
  const { postId, userId, imageKey } = input;
  const store = deps.store || getDefaultStore();
  const findPost = deps.findPost || defaultFindPost;
  const bucket = deps.bucket || process.env.S3_UPLOADS_BUCKET;
  const region = deps.region || process.env.AWS_REGION || DEFAULT_REGION;
  try {
    if (!postId || typeof postId !== 'string') {
      return badRequest('postId is required');
    }
    if (!imageKey || typeof imageKey !== 'string') {
      return badRequest('imageKey is required');
    }
    const post = await findPost(postId);
    if (!post) {
      return notFound(postId);
    }
    if (!isOwner(post, userId)) {
      return forbidden('remove');
    }
    const result = store.detachImage(postId, imageKey);
    if (!result.ok) {
      const status = result.reason === 'not-found' ? 404 : 400;
      return {
        status,
        body: { success: false, error: result.message, reason: result.reason },
      };
    }
    const withUrl = (image) => ({
      ...image,
      url: bucket ? buildImageUrl(bucket, region, image.imageKey) : null,
    });
    return {
      status: 200,
      body: {
        success: true,
        data: {
          detached: withUrl(result.detached),
          newCover: result.newCover ? withUrl(result.newCover) : null,
        },
      },
    };
  } catch (error) {
    return errorBody(error);
  }
}

module.exports = {
  attachPostImage,
  listPostImages,
  detachPostImage,
  defaultFindPost,
  createPostImagesRouter,
};

// --- Express mounting (Day 4) -------------------------------------------
// The handlers above stay framework-free. This section is the thin
// adapter that lets Express serve them, and the factory that builds
// the router src/routes/index.js mounts under /posts:
//
//   POST   /v1/posts/:id/images        attach (auth, owner only)
//   GET    /v1/posts/:id/images        list (public)
//   DELETE /v1/posts/:id/images        detach (auth, owner only)
//
// The adapter's only job is translation: Express req/res in,
// { status, body } out. Auth and the :id check stay in the normal
// middleware chain — authGuardMiddleware then validateObjectId('id')
// — the same pair POST /v1/posts/:id/images/upload-url uses, so a
// missing token is a 401 and a bad id is a 400 before any handler
// runs. The upload-url route (src/routes/imageUpload.routes.js)
// was already mounted in src/routes/index.js before this commit;
// only this router was missing, which is why the Day 3 endpoints
// answered nothing over HTTP until now.
//
// Why a factory, not a router built at require time: this module
// must stay importable without Express or Mongoose (the Day 3
// tests import it in plain node). Express, the auth guard and the
// ObjectId validator are required lazily inside
// createPostImagesRouter, so importing the module still pulls in
// only the pure service. The factory takes the same injectable
// deps the handlers take (findPost, store, bucket, region) plus an
// injectable authGuard, so tests can mount the router on a real
// Express app with a stub guard and a stub post lookup and drive
// it over HTTP with supertest — no database, no JWT secret, no
// AWS credentials. Called with no arguments it uses the real
// guard, the real Post lookup and the shared default store, which
// is what src/routes/index.js mounts.
function createPostImagesRouter(deps = {}) {
  const { Router } = require('express');
  const authGuard =
    deps.authGuard || require('../middleware/authGuard.middleware');
  const { validateObjectId } = require('../middleware/validation.middleware');

  const router = Router();

  // Only pass on deps the caller actually gave: the handlers fall
  // back to the real Post lookup, the shared store and the env
  // bucket/region when a dep is missing, and an explicit undefined
  // must not shadow those defaults.
  const handlerDeps = {};
  if (deps.findPost) handlerDeps.findPost = deps.findPost;
  if (deps.store) handlerDeps.store = deps.store;
  if (deps.bucket) handlerDeps.bucket = deps.bucket;
  if (deps.region) handlerDeps.region = deps.region;

  // One adapter for all three handlers: build the plain input
  // from the request, call the handler, send its { status, body }.
  // The handlers never throw for a known failure (they return
  // 400/403/404/409), so next(error) is only for the unexpected.
  const send = (handler, buildInput) => async (req, res, next) => {
    try {
      const result = await handler(buildInput(req), handlerDeps);
      res.status(result.status).json(result.body);
    } catch (error) {
      next(error);
    }
  };

  router.post(
    '/:id/images',
    authGuard,
    validateObjectId('id'),
    send(attachPostImage, (req) => ({
      postId: req.params.id,
      userId: req.user && req.user._id,
      imageKey: req.body && req.body.imageKey,
      meta: req.body
        ? {
            contentType: req.body.contentType,
            fileSizeBytes: req.body.fileSizeBytes,
          }
        : undefined,
    }))
  );

  // Listing is a public read, like reading the post itself: no
  // auth guard, but the :id still has to be a valid ObjectId.
  router.get(
    '/:id/images',
    validateObjectId('id'),
    send(listPostImages, (req) => ({ postId: req.params.id }))
  );

  router.delete(
    '/:id/images',
    authGuard,
    validateObjectId('id'),
    send(detachPostImage, (req) => ({
      postId: req.params.id,
      userId: req.user && req.user._id,
      imageKey: req.body && req.body.imageKey,
    }))
  );

  return router;
}
