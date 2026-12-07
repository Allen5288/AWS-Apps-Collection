// postImagesRouter.test.js — mount the Day 3 handlers on Express, Day 4.
// Run: npm test -- tests/postImagesRouter.test.js
//
// The router is driven over real HTTP (supertest) on a real
// Express app, but with everything outside the router stubbed:
// a fake auth guard that reads a Bearer token instead of a JWT,
// a stub post lookup instead of the Post model, and a fresh
// in-memory store per test. So these tests need no database, no
// JWT secret and no AWS credentials — the same purity as the Day 3
// handler tests. The one exception is the last describe block,
// which requires the real v1 router (src/routes/index.js) and
// walks its stack to prove both image routers are mounted under
// /posts; that needs the same env the other suites need
// (JWT_SECRET and DB_CONNECTION_STRING, set by the jest-mongodb
// preset and test.env), because the real auth guard loads the
// app config on require.
//
// The same cases were also verified with plain node --test in this
// environment (no node_modules here, so Jest itself could not run).
const express = require('express');
const request = require('supertest');
const { createPostImageStore } = require('../src/services/postImages');
const { createPostImagesRouter } = require('../src/routes/postImages.routes');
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
const META_JPEG = { contentType: 'image/jpeg', fileSizeBytes: 204800 };
const META_PNG = { contentType: 'image/png', fileSizeBytes: 512000 };

// A stand-in for the real JWT guard: the token is the user, not a
// signed JWT, so no secret is needed. Unknown or missing tokens
// are a 401, the same status the real guard returns.
function fakeAuthGuard(req, res, next) {
  const header = req.header('Authorization');
  if (header === 'Bearer owner-token') {
    req.user = { _id: OWNER_ID, username: 'owner' };
    next();
    return;
  }
  if (header === 'Bearer other-token') {
    req.user = { _id: OTHER_ID, username: 'other' };
    next();
    return;
  }
  res.status(401).json({ error: 'missing auth header' });
}

// A stand-in for Post.findByIdOrFail: the known post belongs to
// the owner, the unknown id throws the real NotFoundException
// (statusCode 404), anything else is not found.
function findPost(postId) {
  if (postId === UNKNOWN_POST_ID) {
    throw new NotFoundException(`Post ${postId} is not found`);
  }
  if (postId === POST_ID) {
    return { _id: POST_ID, user: OWNER_ID };
  }
  return null;
}

function buildApp(store) {
  const app = express();
  app.use(express.json());
  app.use(
    '/v1/posts',
    createPostImagesRouter({
      authGuard: fakeAuthGuard,
      findPost,
      store,
      bucket: BUCKET,
      region: REGION,
    })
  );
  return app;
}

const owner = (req) => req.set('Authorization', 'Bearer owner-token');
const other = (req) => req.set('Authorization', 'Bearer other-token');

describe('POST /v1/posts/:id/images (mounted attach)', () => {
  it('attaches an image over HTTP and returns the cover with its public URL', async () => {
    const app = buildApp(createPostImageStore());
    const res = await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.image.imageKey).toBe(KEY_JPG);
    expect(res.body.data.image.isCover).toBe(true);
    expect(res.body.data.image.url).toBe(
      `https://${BUCKET}.s3.${REGION}.amazonaws.com/${KEY_JPG}`
    );
    expect(res.body.data.coverReplaced).toBe(false);
  });

  it('a second attach replaces the cover and the old cover stays listed', async () => {
    const app = buildApp(createPostImageStore());
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    const second = await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_PNG, ...META_PNG })
    );
    expect(second.status).toBe(200);
    expect(second.body.data.coverReplaced).toBe(true);
    const listed = await request(app).get(`/v1/posts/${POST_ID}/images`);
    expect(listed.body.data.cover.imageKey).toBe(KEY_PNG);
    expect(listed.body.data.images.map((image) => image.imageKey)).toEqual([
      KEY_PNG,
      KEY_JPG,
    ]);
  });

  it('rejects a non-owner with 403', async () => {
    const app = buildApp(createPostImageStore());
    const res = await other(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for an unknown post', async () => {
    const app = buildApp(createPostImageStore());
    const res = await owner(
      request(app)
        .post(`/v1/posts/${UNKNOWN_POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    expect(res.status).toBe(404);
  });

  it('returns 409 for a duplicate attach', async () => {
    const app = buildApp(createPostImageStore());
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    const res = await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    expect(res.status).toBe(409);
  });

  it('returns 400 for a key the upload flow never produced', async () => {
    const app = buildApp(createPostImageStore());
    const res = await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: 'not-a-key.jpg', ...META_JPEG })
    );
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 401 without a token', async () => {
    const app = buildApp(createPostImageStore());
    const res = await request(app)
      .post(`/v1/posts/${POST_ID}/images`)
      .send({ imageKey: KEY_JPG, ...META_JPEG });
    expect(res.status).toBe(401);
  });
});

describe('GET /v1/posts/:id/images (mounted list)', () => {
  it('lists images cover-first with no token — a public read', async () => {
    const store = createPostImageStore();
    const app = buildApp(store);
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_PNG, ...META_PNG })
    );
    const res = await request(app).get(`/v1/posts/${POST_ID}/images`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.cover.imageKey).toBe(KEY_PNG);
    expect(res.body.data.images).toHaveLength(2);
    expect(res.body.data.images[0].url).toBe(
      `https://${BUCKET}.s3.${REGION}.amazonaws.com/${KEY_PNG}`
    );
  });

  it('returns 404 for an unknown post', async () => {
    const app = buildApp(createPostImageStore());
    const res = await request(app).get(
      `/v1/posts/${UNKNOWN_POST_ID}/images`
    );
    expect(res.status).toBe(404);
  });
});

describe('DELETE /v1/posts/:id/images (mounted detach)', () => {
  it('detaches the cover and promotes the newest remaining image', async () => {
    const app = buildApp(createPostImageStore());
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_PNG, ...META_PNG })
    );
    const res = await owner(
      request(app)
        .delete(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_PNG })
    );
    expect(res.status).toBe(200);
    expect(res.body.data.detached.imageKey).toBe(KEY_PNG);
    expect(res.body.data.newCover.imageKey).toBe(KEY_JPG);
  });

  it('rejects a non-owner with 403', async () => {
    const app = buildApp(createPostImageStore());
    await owner(
      request(app)
        .post(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG, ...META_JPEG })
    );
    const res = await other(
      request(app)
        .delete(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG })
    );
    expect(res.status).toBe(403);
  });

  it('returns 404 for an image that is not attached', async () => {
    const app = buildApp(createPostImageStore());
    const res = await owner(
      request(app)
        .delete(`/v1/posts/${POST_ID}/images`)
        .send({ imageKey: KEY_JPG })
    );
    expect(res.status).toBe(404);
  });

  it('returns 401 without a token', async () => {
    const app = buildApp(createPostImageStore());
    const res = await request(app)
      .delete(`/v1/posts/${POST_ID}/images`)
      .send({ imageKey: KEY_JPG });
    expect(res.status).toBe(401);
  });
});

describe('mounted on the v1 router', () => {
  it('mounts both image routers under /posts in src/routes/index.js', () => {
    const v1Router = require('../src/routes');

    // Walk the v1 stack: each .use('/posts', router) layer holds
    // a nested router, whose stack holds its routes.
    const mounted = [];
    for (const layer of v1Router.stack) {
      if (!layer.handle || !layer.handle.stack) continue;
      for (const sub of layer.handle.stack) {
        if (!sub.route) continue;
        const method = Object.keys(sub.route.methods)[0];
        mounted.push(`${method} ${sub.route.path}`);
      }
    }
    expect(mounted).toContain('post /:id/images/upload-url');
    expect(mounted).toContain('post /:id/images');
    expect(mounted).toContain('get /:id/images');
    expect(mounted).toContain('delete /:id/images');
  });
});
