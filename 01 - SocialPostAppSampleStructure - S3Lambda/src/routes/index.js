const { Router } = require('express');
const authRouter = require('./auth.router');
const postRouter = require('./post.router');
const commentRouter = require('./comment.router');
const hashtagRouter = require('./hashtag.router');
const likeRouter = require('./like.router');
const imageUploadRouter = require('./imageUpload.routes');
const { createPostImagesRouter } = require('./postImages.routes');

const v1Router = Router();

v1Router.use('/auth', authRouter);
v1Router.use('/posts', postRouter);
v1Router.use('/posts', imageUploadRouter);
// Day 4 (2026-12-08): the attach/list/detach image handlers now
// answer HTTP. The upload-url router above was already mounted
// before this commit; only this router was missing, so the Day 3
// endpoints returned nothing until now. No path conflicts: the
// post router has no /:id/images routes, and the upload-url route
// is POST /:id/images/upload-url, a different path from the
// POST /:id/images attach route below.
v1Router.use('/posts', createPostImagesRouter());
v1Router.use('/comments', commentRouter);
v1Router.use('/hashtags', hashtagRouter);
v1Router.use('/likes', likeRouter);

module.exports = v1Router;
