// imageUpload.routes.js — POST /v1/posts/:id/images/upload-url.
//
// Returns a presigned S3 POST form so the browser can upload an
// image for a post straight to S3, without the file passing through
// the API. The caller posts the file to the returned `url` with the
// returned `fields` (see src/services/imageUpload.js for the form
// shape).
//
// The form is now signed: the route passes the SigV4 signer from
// src/services/signer.js into buildUpload whenever
// AWS_SECRET_ACCESS_KEY is set, so the response carries
// X-Amz-Signature and `signed: true`. Without the secret the form
// is returned unsigned (`signed: false`, no signature field) —
// the honest state, not a silent failure. In Lambda the secret
// comes from the execution role's environment, never from the repo.
//
// Auth: the JWT guard, same as the other post writes — no token is
// a 401. Only the post's owner can add images to it (403 for anyone
// else), mirroring updatePostById in post.controller.js. A missing
// post is a 404 via Post.findByIdOrFail. A bad content type or an
// oversized file is a 400 with the rule in the message.
const { Router } = require('express');
const authGuardMiddleware = require('../middleware/authGuard.middleware');
const {
  validateObjectId,
} = require('../middleware/validation.middleware');
const Post = require('../models/post.model');
const BadRequestException = require('../exceptions/badRequest.exception');
const ForbiddenException = require('../exceptions/forbidden.exception');
const {
  buildUpload,
  validateUploadRequest,
} = require('../services/imageUpload');
const { createSignerFromEnv } = require('../services/signer');

const createImageUploadUrl = async (req, res, next) => {
  try {
    const post = await Post.findByIdOrFail(req.params.id);
    if (req.user._id !== post.user.toString()) {
      throw new ForbiddenException(
        'You do not have permission to add images to this post'
      );
    }
    const { contentType, fileSizeBytes } = req.body || {};
    const validation = validateUploadRequest({ contentType, fileSizeBytes });
    if (!validation.ok) {
      throw new BadRequestException(validation.message);
    }
    const bucket = process.env.S3_UPLOADS_BUCKET;
    if (!bucket) {
      res.status(500).json({ error: 'S3_UPLOADS_BUCKET is not configured' });
      return;
    }
    // The signer is wired here: when AWS_SECRET_ACCESS_KEY is set,
    // buildUpload signs the form (signed: true); otherwise it is
    // left out and the form comes back unsigned (signed: false).
    const signer = createSignerFromEnv();
    const upload = buildUpload({
      bucket,
      region: process.env.AWS_REGION || 'ap-southeast-2',
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      sessionToken: process.env.AWS_SESSION_TOKEN,
      userId: req.user._id,
      contentType,
      fileSizeBytes,
      ...(signer ? { signer } : {}),
    });
    res.status(200).json({
      success: true,
      data: upload,
    });
  } catch (e) {
    next(e);
  }
};

const imageUploadRouter = Router();

imageUploadRouter.post(
  '/:id/images/upload-url',
  authGuardMiddleware,
  validateObjectId('id'),
  createImageUploadUrl
);

module.exports = imageUploadRouter;
module.exports.createImageUploadUrl = createImageUploadUrl;
