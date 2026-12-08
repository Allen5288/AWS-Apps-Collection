# Social Post App

A Node.js social media application built with Express.js, featuring user authentication, post management, and serverless deployment capabilities.

## Features

- 🔐 User authentication with JWT
- 📝 Create, read, update, delete posts
- 🖼️ S3 image uploads for posts — presigned URLs + upload rules, SigV4-signed when configured (new, 2026-12-05); uploaded images attach to a post with one cover image (new, 2026-12-07); deleting a post deletes its images and a sweep removes orphaned uploads (new, 2026-12-09)
- 🛡️ Security middleware (Helmet, CORS, Rate Limiting)
- 📊 Request logging with Morgan and Winston
- ✅ Input validation with Joi
- 🗄️ MongoDB database with Mongoose
- ☁️ Serverless deployment ready
- 🧪 Test suite with Jest
- 🔄 Hot reload development with Nodemon

## Tech Stack

- **Backend**: Node.js, Express.js
- **Database**: MongoDB with Mongoose ODM
- **Authentication**: JWT with bcryptjs
- **Validation**: Joi
- **Security**: Helmet, CORS, express-rate-limit
- **Logging**: Morgan, Winston
- **Testing**: Jest, Supertest
- **Deployment**: Serverless Framework
- **Development**: Nodemon, cross-env

## Prerequisites

- Node.js (v14 or higher)
- MongoDB (local or cloud instance)
- npm or yarn

## Installation

1. Clone the repository:

```bash
git clone <repository-url>
cd 01 - SocialPostAppSampleStructure - S3Lambda
```

2. Install dependencies:

```bash
npm install
```

3. Create a `.env` file in the root directory:

```env
NODE_ENV=development
PORT=3000
MONGODB_URI=mongodb://localhost:27017/socialpostapp
JWT_SECRET=your-super-secret-jwt-key
JWT_EXPIRES_IN=7d
S3_UPLOADS_BUCKET=your-uploads-bucket-name
AWS_REGION=ap-southeast-2
AWS_ACCESS_KEY_ID=your-access-key-id
AWS_SECRET_ACCESS_KEY=your-secret-access-key
```

`S3_UPLOADS_BUCKET` is only needed for the image-upload endpoint; the rest of the app runs without it. The upload endpoint returns a 500 with a plain message when the bucket is not set, rather than failing silently. `AWS_SECRET_ACCESS_KEY` is only needed to sign the upload form — without it the form is returned unsigned (`signed: false`). Never commit either key to the repo; in Lambda they come from the execution role's environment.

## Scripts

### Development

```bash
# Start development server with hot reload
npm run dev
```

### Testing

add test.env

```bash
JWT_SECRET=secret
```

```bash
# Run all tests
npm test

# Run tests with coverage report
npm run test:coverage
```

### Serverless Deployment

```bash
# Start serverless offline for local development
npm run serverless:dev

# Deploy to production
npm run serverless:deploy

# View production logs
npm run serverless:log

# Remove serverless deployment
npm run serverless:remove
```

## API Endpoints

### Authentication

- `POST /api/auth/register` - Register a new user
- `POST /api/auth/login` - Login user
- `POST /api/auth/logout` - Logout user

### Posts

- `GET /api/posts` - Get all posts
- `GET /api/posts/:id` - Get specific post
- `POST /api/posts` - Create new post (auth required)
- `PUT /api/posts/:id` - Update post (auth required)
- `DELETE /api/posts/:id` - Delete post (auth required)

### Post images (new, 2026-12-05)

- `POST /v1/posts/:id/images/upload-url` - Get a presigned S3 POST form for uploading one image to a post (auth required, post owner only)

Request body:

```json
{ "contentType": "image/jpeg", "fileSizeBytes": 204800 }
```

Response (200) when `AWS_SECRET_ACCESS_KEY` is set:

```json
{
  "success": true,
  "data": {
    "url": "https://<bucket>.s3.ap-southeast-2.amazonaws.com/",
    "fields": {
      "key": "posts/<userId>/<uuid>.jpg",
      "Content-Type": "image/jpeg",
      "Policy": "<base64 policy>",
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": "<access key id>/20261205/ap-southeast-2/s3/aws4_request",
      "X-Amz-Date": "20261205T070000Z",
      "X-Amz-Signature": "<64-char hex SigV4 signature>"
    },
    "key": "posts/<userId>/<uuid>.jpg",
    "expiresAt": "2026-12-05T07:15:00.000Z",
    "signed": true
  }
}
```

Without `AWS_SECRET_ACCESS_KEY` the response is the same except there is no `X-Amz-Signature` field and `signed` is `false`.

The browser then posts the file straight to `url` with `fields` as the form fields — the file never passes through the API. Upload rules: JPEG, PNG or WebP only, max 5 MB, form expires after 15 minutes. Errors: 401 without a token, 403 when the post belongs to someone else, 404 for an unknown post, 400 for a bad content type or oversized file, 500 when `S3_UPLOADS_BUCKET` is not configured.

**Honest limit:** the form is now signed (`signed: true`, with a real `X-Amz-Signature`) whenever `AWS_SECRET_ACCESS_KEY` is set — the signer is `src/services/signer.js`, a node:crypto-only SigV4 HMAC chain with no new dependency, and its output was cross-checked against botocore's `generate_presigned_post` with the AWS docs' fake credentials: identical signatures for the same policy. But no real S3 upload has been attempted and no bucket has been created in this environment — there are no real AWS credentials here — so the end-to-end upload against real S3 is still unproven. That is Day 2's remaining gap, not a claim.

### Attaching an uploaded image to a post (new, 2026-12-07)

Once the browser has uploaded the file to S3 with the form above, it tells the API which S3 key belongs to which post:

- `POST /v1/posts/:id/images` — attach an image (auth required, post owner only). Body: `{ "imageKey": "posts/<userId>/<uuid>.jpg", "contentType": "image/jpeg", "fileSizeBytes": 204800 }`. The key must be one the upload flow produced (`posts/<userId>/<uuid>.<ext>`, ext jpg/jpeg/png/webp/gif); the content type must match the key's extension and the size must be within 10 MB, or the attach is rejected. The new image becomes the post's cover; the previous cover stays on as a gallery image. Attaching the same key twice is a 409.
- `GET /v1/posts/:id/images` — list a post's images, cover first, each with its public S3 URL. Public read, like reading the post itself.
- `DELETE /v1/posts/:id/images` — detach an image (auth required, post owner only). Body: `{ "imageKey": "posts/<userId>/<uuid>.jpg" }`. Detaching the cover promotes the most recently attached remaining image to cover.

Response shape (attach, 200):

```json
{
  "success": true,
  "data": {
    "image": {
      "postId": "507f1f77bcf86cd799439011",
      "imageKey": "posts/507f1f77bcf86cd799439011/11111111-2222-3333-4444-555555555555.jpg",
      "contentType": "image/jpeg",
      "fileSizeBytes": 204800,
      "isCover": true,
      "attachedAt": "2026-12-07T07:00:00.000Z",
      "url": "https://socialpost-uploads-test.s3.ap-southeast-2.amazonaws.com/posts/507f1f77bcf86cd799439011/11111111-2222-3333-4444-555555555555.jpg"
    },
    "coverReplaced": false
  }
}
```

Errors: 401 without a token, 403 when the post belongs to someone else, 404 for an unknown post (or an image that is not attached, on detach), 400 for a bad key or bad meta, 409 for a duplicate attach. Day 5 (2026-12-09): the key's `userId` segment must also match the post owner — a well-formed key from another user's folder is a 400 with reason `key-owner-mismatch`.

**Honest limit (Day 3, closed Day 4):** the attach, list and detach handlers (`src/routes/postImages.routes.js`) are framework-free functions that return `{ status, body }` — they were tested on Day 3 but not mounted on the Express router, so the three endpoints above did not answer HTTP requests yet. Mounting them was Day 4 (2026-12-08, see below) and they now answer over HTTP. What is still true: the image store (`src/services/postImages.js`) is in-memory with a local-JSON round-trip (`toJSON` / `fromJSON`) — it is not a database, so a Lambda restart loses the attachments. And as with Days 1–2, no real S3 bucket exists in this environment, so no real upload or attach against real S3 has been proven.

### Deleting a post's images and cleaning up S3 (new, 2026-12-09)

- `DELETE /api/posts/:id` — deleting a post now deletes its images too (auth required, post owner only, still 204). The image records are dropped from the shared store and the S3 objects are deleted through the injected deleter — except no deleter is wired in this environment (no AWS SDK, no bucket), so the objects stay in the bucket and the orphan sweep removes them later. A cleanup failure is logged, never returned to the caller: the post is already gone, so failing the delete over it would be worse than the orphan.
- Detaching one image (`DELETE /v1/posts/:id/images`) is deliberately record-only: the S3 object stays in the bucket and the sweep removes it after the cutoff, so a mistaken detach costs a re-attach, not a lost file.
- Orphan sweep — a file uploaded but never attached, a detached image, or an object whose post-delete failed, is an orphan: it sits under `posts/` in a bucket listing, is not attached to any post in the store, and is older than 24 hours. The 24 hours is the recovery window — a file uploaded minutes ago may still be mid-attach. `findOrphanKeys` takes a bucket listing (`[{ Key, LastModified }]`, the shape S3 ListObjectsV2 returns) and reports the orphans, the keys too new to judge, and the keys with no usable date (never deleted); `sweepOrphanKeys` deletes the orphans in DeleteObjects batches of at most 1,000 keys, and with no deleter configured it is a dry run that reports what would be deleted. `buildDeleteObjectsRequest(bucket, keys)` builds the exact DeleteObjects input, so the Lambda wiring is one call — see the deploy notes below.

**Honest limit:** the cleanup logic is pure and tested, but the S3 half is a seam, not a live wire: no deleter is configured, no bucket exists here, and the sweep is not yet scheduled in `serverless.yml` — the schedule snippet is in the deploy notes, to add once the SDK wiring lands. Deleting a post therefore detaches the records today and leaves the objects for the sweep, which is the documented state, not a silent gap.

### Users

- `GET /api/users/profile` - Get user profile (auth required)
- `PUT /api/users/profile` - Update user profile (auth required)

## Project Structure

```
src/
├── controllers/        # Route controllers
├── middleware/         # Custom middleware
├── models/            # Mongoose models
├── routes/            # Express routes
├── services/          # Business logic (imageUpload.js — S3 upload forms; signer.js — SigV4 signing; postImages.js — attach/list/detach post images, in-memory store; postImageCleanup.js — post-delete S3 cleanup + orphan sweep, pure with an injected deleter)
├── utils/             # Utility functions
├── config/            # Configuration files
└── index.js           # Application entry point
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `NODE_ENV` | Environment (development/production/test) | development |
| `PORT` | Server port | 3000 |
| `MONGODB_URI` | MongoDB connection string | mongodb://localhost:27017/socialpostapp |
| `JWT_SECRET` | JWT signing secret | - |
| `JWT_EXPIRES_IN` | JWT expiration time | 7d |
| `S3_UPLOADS_BUCKET` | S3 bucket for post images | - (endpoint returns 500 without it) |
| `AWS_REGION` | AWS region for the uploads bucket | ap-southeast-2 |
| `AWS_ACCESS_KEY_ID` | Access key id for the presigned credential scope | - (field omitted without it) |
| `AWS_SECRET_ACCESS_KEY` | Secret key that signs the upload form (never commit it; in Lambda it comes from the execution role) | - (form returned unsigned without it) |

## Security Features

- Password hashing with bcryptjs
- JWT token authentication
- Rate limiting to prevent abuse
- CORS protection
- Security headers with Helmet
- Input validation and sanitization
- Image uploads: only the post owner can request an upload form; the S3 policy itself caps the file at 5 MB and pins the exact key, content type and bucket, so a tampered form is rejected by S3, not just by the API; the secret key is never logged, never returned in a response, and never stored in the repo

## Testing

The application includes comprehensive test suites:

- Unit tests for models and services
- Integration tests for API endpoints
- Test database isolation with @shelf/jest-mongodb
- Coverage reporting

The image-upload tests (`tests/imageUpload.test.js`, 25 tests) are pure: the service functions and the route handler are tested with a mocked Post model, so they need no database, no network and no AWS credentials. The repo jest preset still starts its in-memory Mongo for the suite, so run them with the same env the other tests need.

The post-image tests (`tests/postImages.test.js`, 41 tests) are pure in the same way: the store, the key validation, the URL builder and the three framework-free route handlers are tested with an injected `findPost` stub, so they need no database, no network and no AWS credentials. The same cases were also verified with plain `node --test` (no node_modules in the prep environment, so Jest itself could not run there). Day 5 added the owner check (key's `userId` segment must match the post owner — match, mismatch and missing segment) and `removePost`.

The cleanup tests (`tests/postImageCleanup.test.js`, 24 tests) are pure in the same way: `deletePostImages`, `findOrphanKeys` and `sweepOrphanKeys` are tested with a fresh store and stub deleters, so they need no database, no network and no AWS credentials — including the failure paths (a deleter that reports a failed key, a deleter that throws, a key the deleter never reports), the dry run with no deleter, and the 1,000-key DeleteObjects batching. They were likewise verified with plain `node --test` using the same stub approach, since Jest could not run without node_modules in the prep environment.

The router tests (`tests/postImagesRouter.test.js`, 14 tests) drive the mounted routes over real HTTP with supertest: a fake auth guard (Bearer token stands in for a JWT, so no secret is needed), a stub post lookup and a fresh in-memory store per test, covering attach/list/detach through the Express adapter — 200s, cover replacement and promotion, 401/403/404/409 paths, and a walk of the real v1 router stack proving both image routers are mounted under `/posts`. They were likewise verified with plain `node --test` using stubbed `express`/middleware modules, since Jest could not run without node_modules in the prep environment.

## Deployment

### Serverless (AWS Lambda)

Serverless Lambda + MongoDB Altas

Create a .env.production

```bash
DB_CONNECTION_STRING='YOUR MONGODB ALTAS CONNECTION'
JWT_SECRET=xxxx
```

The application is configured for serverless deployment using the Serverless Framework:

create a bucket, the bucket name is corrsponding to the name in serverless.yml
Remmeber: the name of the bucket is single globally, if used by others, you need to change to another one

```bash
aws s3api create-bucket --bucket readit-lambda-deployments --region ap-southeast-2 --create-bucket-configuration LocationConstraint=ap-southeast-2
```

1. Configure AWS credentials
2. Update `serverless.yml` with your settings
3. Run `npm run serverless:deploy`

### Deploying the image uploads (new, 2026-12-09)

The uploads bucket is created once by hand, not by the Serverless stack — a stack-managed bucket would put user photos inside the app's lifecycle, so removing the app could delete them. The name must be globally unique:

```bash
export S3_UPLOADS_BUCKET=socialpost-uploads-your-name
aws s3api create-bucket --bucket $S3_UPLOADS_BUCKET --region ap-southeast-2 \
  --create-bucket-configuration LocationConstraint=ap-southeast-2
```

Images are served by public S3 URL (`buildImageUrl`), so the bucket needs a public-read policy on `posts/*` only — uploads and deletes stay with the Lambda role:

```bash
aws s3api put-bucket-policy --bucket $S3_UPLOADS_BUCKET --policy '{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "PublicReadPostImages",
    "Effect": "Allow",
    "Principal": "*",
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::'"$S3_UPLOADS_BUCKET"'/posts/*"
  }]
}'
```

`serverless.yml` already carries the rest: `S3_UPLOADS_BUCKET` and `AWS_REGION` in `provider.environment`, and least-privilege statements on the Lambda execution role — `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/posts/*`, `s3:ListBucket` on the bucket with a `posts/*` prefix condition. The role needs `PutObject` because the presigned form is signed with the role's credentials; it deliberately has no `GetObject`, because reads go through the public bucket policy. Deploy with the bucket name set — the deploy fails without it, rather than silently deploying with a placeholder:

```bash
export S3_UPLOADS_BUCKET=socialpost-uploads-your-name
export DB_CONNECTION_STRING='YOUR MONGODB ATLAS CONNECTION'
export JWT_SECRET=xxxx
npm run serverless:deploy
```

In Lambda, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` come from the execution role's environment — never put static keys in `.env.production` or the repo.

**Wiring the S3 deleter (the one seam left):** the cleanup module takes an injected `deleteObjects` function. In the Lambda, that is one call with the AWS SDK (`@aws-sdk/client-s3`, the one dependency this case deliberately avoided until now — add it when the deploy lands, not before):

```js
const { S3Client, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { buildDeleteObjectsRequest } = require('./services/postImageCleanup');

const s3 = new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-2' });
const deleteObjects = async (keys) => {
  const result = await s3.send(
    new DeleteObjectsCommand(
      buildDeleteObjectsRequest(process.env.S3_UPLOADS_BUCKET, keys)
    )
  );
  return {
    deleted: (result.Deleted || []).map((entry) => entry.Key),
    failed: (result.Errors || []).map((entry) => ({
      key: entry.Key,
      message: entry.Message,
    })),
  };
};
```

Pass that `deleteObjects` into `deletePostImages` from `deletePostById`, and schedule the sweep the same way — an EventBridge rule on a second function that lists the bucket (`ListObjectsV2`, prefix `posts/`) and calls `sweepOrphanKeys`:

```yaml
functions:
  sweepOrphans:
    handler: src/sweep.handler
    timeout: 60
    events:
      - schedule:
          rate: rate(1 day)
          enabled: true
```

**What was NOT deployed:** no bucket has been created, no deploy has been run, and no real AWS credentials exist in this environment — the `serverless.yml` changes, the bucket policy and the wiring above are config and notes, verified by reading, not by a live deploy. The sweep function itself is not in `serverless.yml` yet: it needs the SDK wiring above first.

### Cost — image uploads at small scale (new, 2026-12-09)

List prices for ap-southeast-2 (Sydney), checked 9 Dec 2026 against the AWS S3 and Lambda pricing pages. USD, excluding tax; rates change, so verify in the AWS Pricing Calculator before budgeting.

| What is metered | List price |
|---|---|
| S3 Standard storage, first 50 TB | $0.025 / GB-month |
| S3 PUT / COPY / POST / LIST requests | $5.50 / 1M requests ($0.0055 / 1,000) |
| S3 GET requests | $0.44 / 1M requests ($0.00044 / 1,000) |
| S3 DELETE / CANCEL requests | Free, all storage classes |
| Data transfer out to the internet, first 10 TB | $0.114 / GB (first 100 GB/month free, pooled across AWS services) |
| Lambda requests | $0.20 / 1M requests |
| Lambda duration, x86 | $0.0000166667 / GB-second |

Free tiers: Lambda gives 1M requests + 400,000 GB-seconds a month, always free. S3 gives 5 GB Standard storage, 20,000 GETs and 2,000 PUTs a month for the first 12 months.

Worked example — 1,000 users, 5,000 uploads a month at 200 KB average, each image viewed 10 times:

| Line | Arithmetic | Monthly cost |
|---|---|---|
| Storage | 5,000 × 200 KB ≈ 1 GB × $0.025 | ≈ $0.03 (grows ~1 GB/month as uploads accumulate) |
| Uploads | 5,000 PUTs × $5.50 / 1M | ≈ $0.03 |
| Image views | 50,000 GETs × $0.44 / 1M | ≈ $0.02 |
| Egress | 50,000 × 200 KB = 10 GB, inside the 100 GB free allowance | $0.00 ($1.14 once the free allowance is used up) |
| Lambda | ~60,000 requests and ~1,500 GB-seconds, inside the free tier | $0.00 |

Total ≈ **$0.08/month** inside the free tiers, ≈ **$1.20/month** after the egress free allowance runs out. The formula is the table above: storage + requests + egress + Lambda, minus the free tiers. Egress is the line to watch — it overtakes storage as soon as images are viewed much more than they are stored. If it ever matters, serve images through CloudFront: S3-to-CloudFront transfer is free and CloudFront has its own 1 TB/month free egress tier. The orphan sweep costs nothing to speak of: one LIST per 1,000 objects per run, and DELETE requests are free.

Honest limit: there is no real traffic, so this is list-price arithmetic, not a measured bill — the first real month will tell whether the 200 KB average and the 10-views-per-image guess hold.

### Traditional Hosting

For traditional hosting platforms:

1. Set environment variables
2. Ensure MongoDB connection
3. Run `npm start` or use PM2 for production

## 2026-12-07 — Day 3: attach image to post

Days 1–2 ended with a signed upload form and a file in S3 that nothing pointed at. Day 3 closes that loop: the client sends the S3 key back to the API, the API checks the key is one the upload flow actually produced and records it against the post.

**What changed**

- `src/services/postImages.js` (new) — an in-memory post-image store with a local-JSON round-trip (`toJSON` / `fromJSON`). `attachImage(postId, imageKey, meta)` validates the post id, the key and the meta: the key must match `posts/<userId>/<uuid>.<ext>` with ext jpg/jpeg/png/webp/gif (the exact shape the Day 1 builder makes), the content type must match the key's extension, and the size must be within 10 MB. One cover per post: the newest attach becomes the cover, the old cover stays as a gallery image; detaching the cover promotes the newest remaining image. `listImages(postId)` returns the cover first, then the gallery in attach order. `buildImageUrl(bucket, region, key)` is the pure public-URL builder (`https://<bucket>.s3.<region>.amazonaws.com/<key>`, region defaulting to ap-southeast-2).
- `src/routes/postImages.routes.js` (new) — framework-free handlers `attachPostImage`, `listPostImages`, `detachPostImage`, each taking a plain input object and returning `{ status, body }`. Owner-only attach/detach (403 otherwise), 404 for an unknown post, 400 for a bad key or meta, 409 for a duplicate attach. The post lookup is injectable (`deps.findPost`, defaulting to the real `Post.findByIdOrFail` via a lazy require so importing the module never pulls in Mongoose); the store, bucket and region are injectable the same way.
- `tests/postImages.test.js` (new, 31 tests) — key parsing and validation, cover replacement and promotion, detach, the JSON round-trip, URL building, and all three handlers including the 403/404/409 paths.

**End-to-end flow for the app owner:** the browser asks `POST /v1/posts/:id/images/upload-url` for a form, uploads the file straight to S3, then calls `POST /v1/posts/:id/images` with the returned key; the post's images are then listed with `GET /v1/posts/:id/images`, cover first, each with its public URL.

**Honest limit:** the three handlers were tested on Day 3 but not mounted on the Express router, so the endpoints did not answer HTTP yet — mounting them was Day 4 (2026-12-08). The store is in-memory (local JSON only), so a Lambda restart loses attachments. No real S3 bucket exists in this environment, so no real upload or attach against real S3 has been proven. The attach gate (10 MB, gif allowed) is deliberately wider than the Day 1 upload form (5 MB, jpg/png/webp only) — the form stays the strict gate for new uploads.

## 2026-12-08 — Day 4: mount the image routes on Express

Days 1–3 built the upload form, the SigV4 signer and the attach/list/detach handlers — but only the upload-url route was actually mounted, so asking the API for a post's images over HTTP answered nothing. Day 4 wires the handlers into the app.

**What changed**

- `src/routes/postImages.routes.js` — a thin Express adapter plus a `createPostImagesRouter(deps)` factory. The adapter only translates: Express request in, the handler's `{ status, body }` out via `res.status().json()`. The handlers themselves are untouched. Auth and the `:id` check stay in the normal middleware chain (`authGuardMiddleware`, then `validateObjectId('id')`), the same pair the upload-url route uses: attach and detach need a token and the post owner (401/403), listing is a public read with no guard, like reading the post itself. The factory takes the same injectable deps as the handlers (`findPost`, `store`, `bucket`, `region`) plus an injectable `authGuard`, so tests can mount the router on a real Express app with stubs and drive it over HTTP — no database, no JWT secret, no AWS credentials.
- `src/routes/index.js` — mounts the new router under `/posts` with `v1Router.use('/posts', createPostImagesRouter())`, next to the already-mounted upload-url router. No path conflicts: the post router has no `/:id/images` routes, and `POST /:id/images/upload-url` is a different path from `POST /:id/images`. The factory is called with no arguments, so it uses the real guard, the real `Post.findByIdOrFail` lookup and the shared default store.
- `tests/postImagesRouter.test.js` (new, 14 tests) — the mounted routes driven over real HTTP with supertest: attach returning the cover with its public S3 URL, cover replacement and promotion through attach/detach, the 401/403/404/409 paths, public listing with no token, and a walk of the real v1 router stack proving both image routers are mounted under `/posts`.

**Why a factory, not a router built at require time:** the Day 3 module must stay importable without Express or Mongoose — its tests import it in plain node. Express, the guard and the ObjectId validator are required lazily inside the factory, so importing the module still pulls in only the pure service.

**Honest limit:** the endpoints now answer HTTP, but the store is still in-memory (a Lambda restart loses attachments) and no real S3 bucket exists here, so no real upload or attach against real S3 has been proven. One gap the mounting surfaced was that the attach validation checked the key's shape, not that the key's `userId` segment matches the post owner — a well-formed key from another user's folder would attach. Day 5 closed it (see below).

## 2026-12-09 — Day 5: cleanup + delete + deploy notes + cost (case finished)

Days 1–4 built the whole upload path and mounted it, but nothing ever removed an image from S3: detaching only dropped the record, deleting a post left its records behind, and a file uploaded but never attached sat in the bucket forever. Day 5 closes the loop — and closes the case.

**What changed**

- `src/services/postImages.js` — the owner check the mounting surfaced as missing: `validateAttach` now takes `ownerUserId`, and when it is given, the key's `userId` segment must match it, or the attach is rejected with reason `key-owner-mismatch`. The route passes the owner it already verified, so this is a second, independent gate. New `removePost(postId)` drops all of a post's records at once and returns them. Existing callers are unaffected — the check only runs when an owner is passed.
- `src/services/postImageCleanup.js` (new) — the cleanup, pure with an injected S3 deleter, no AWS SDK. `deletePostImages({ store, postId, deleteObjects })` deletes a post's objects from S3 and drops its records; the records go even when an S3 delete fails, because the post is gone — the failed key becomes an orphan the sweep retries, instead of hiding behind a record for a post that no longer exists. With no deleter it detaches the records and says so plainly (`s3Skipped: true`). `findOrphanKeys({ store, listedObjects, olderThanMs, now })` finds keys under `posts/` in a bucket listing that are not attached to any post and are older than the cutoff (24 hours by default — the recovery window for a file still mid-attach or a mistaken detach); keys too new and keys with no usable date are reported separately and never deleted. `sweepOrphanKeys` deletes the orphans in DeleteObjects batches of at most 1,000 keys, and with no deleter it is a dry run. `buildDeleteObjectsRequest(bucket, keys)` builds the exact DeleteObjects input.
- `src/routes/postImages.routes.js` — the attach handler passes the verified owner into the store (`ownerUserId: userId`), so a key from another user's folder is now a 400 with reason `key-owner-mismatch`. The detach handler is unchanged in behaviour, but its comment now says what it is: record-only, with the sweep as the backstop.
- `src/controllers/post.controller.js` — `deletePostById` calls `deletePostImages` with the shared default store after `post.deleteOne()`. Cleanup never fails the delete: a failure is logged with the winston logger (already loaded at app start), not returned to the caller.
- `serverless.yml` — `S3_UPLOADS_BUCKET` and `AWS_REGION` in `provider.environment`, and least-privilege S3 statements on the Lambda execution role (`PutObject`/`DeleteObject` on `<bucket>/posts/*`, `ListBucket` with a `posts/*` prefix condition, deliberately no `GetObject` — reads go through the public bucket policy). The deploy fails without `S3_UPLOADS_BUCKET` set, rather than silently deploying with a placeholder bucket.
- `tests/postImageCleanup.test.js` (new, 24 tests) — the request builder, post-delete with a stub deleter (success, a failed key, a throwing deleter, an unreported key, a plain-array deleter, no deleter, no images, bad post id), orphan detection (attached, too new, no date, custom cutoff, outside the prefix), and the sweep (orphans only, dry run, a failed delete, the 1,000-key batching, no orphans).
- `tests/postImages.test.js` (+10 tests, 41 total) — the owner check at all three levels: `validateAttach` (match, mismatch, no owner given, non-string owner), the store (match attaches, mismatch stores nothing), `removePost` (drops and returns the records, empty post removes nothing), and the handler (another user's key is a 400 `key-owner-mismatch`, a key with no `userId` segment is a 400 `invalid-image-key`).
- `README.md` — this section, the deploy notes and the cost section above; the build plan below now reads finished.

**End-to-end flow for the app owner, complete:** the browser gets a form, uploads straight to S3, attaches the key to the post (only its own key), lists the images with public URLs, detaches one (record-only, recoverable for a day), and deleting the post removes its images — with a daily sweep as the backstop for anything left behind.

**Honest limit (case closed):** the store is still in-memory, so a Lambda restart loses the attachments — persisting them on the Post model is the named next step for a follow-up case, not this one. No real S3 bucket exists in this environment and no deploy has been run, so no real upload, attach, delete or sweep against real S3 has been proven; the deploy notes and cost section say exactly what is still to do. The S3 deleter is a seam, not a live wire: deleting a post today detaches the records and leaves the objects for the sweep.

## S3 image uploads — build plan (new case, 5 of 5 — finished)

Day 1 (done 2026-12-05): presigned URLs + upload rules — `src/services/imageUpload.js` (pure policy/key/form builder, no AWS SDK), `src/routes/imageUpload.routes.js` (`POST /v1/posts/:id/images/upload-url`, owner-only), 16 tests. The form is unsigned until the signer is wired — see the honest limit above.

Day 2 (done 2026-12-06): wire the SigV4 signer — `src/services/signer.js` (new, node:crypto only, no new dependency and no AWS SDK, despite the original plan naming `@aws-sdk/s3-presigned-post`; the HMAC chain is short enough to own directly and it keeps the repo dependency-free), the route now passes `createSignerFromEnv()` into `buildUpload`, 9 new tests (25 total). The signature was cross-checked against botocore's `generate_presigned_post` with the AWS docs' fake credentials — botocore, a from-scratch Python hashlib chain, and `signer.js` all produced the identical signature for the same policy. Still unproven: a real upload to a real bucket (no real credentials in this environment).

Day 3 (done 2026-12-07): attach the uploaded image to the post — `src/services/postImages.js` (in-memory store, key validation, one cover per post, `buildImageUrl`), `src/routes/postImages.routes.js` (framework-free attach/list/detach handlers returning `{ status, body }`), 31 tests. Honest limit: the handlers were not yet mounted on the Express router and the store is in-memory only (local JSON), so the endpoints did not answer HTTP yet and a restart loses attachments.

Day 4 (done 2026-12-08): mount the image routes on Express — `createPostImagesRouter(deps)` factory + thin `{ status, body }` adapter in `src/routes/postImages.routes.js`, mounted in `src/routes/index.js` under `/posts` next to the already-mounted upload-url router; 14 new router tests over real HTTP with supertest (fake guard, stub post lookup, fresh store). The three endpoints now answer HTTP. Still open after Day 4: in-memory store, no real S3 proven, and the key userId check — closed Day 5.

Day 5 (done 2026-12-09): cleanup + delete + deploy notes + cost — the key `userId` segment must match the post owner (`key-owner-mismatch`, 400); `src/services/postImageCleanup.js` (post-delete S3 cleanup + orphan sweep with a 24-hour recovery window, pure with an injected deleter, DeleteObjects batched at 1,000 keys); `deletePostById` cleans up after `post.deleteOne()` and never fails the delete over it; `serverless.yml` gains the bucket env vars and least-privilege S3 statements; deploy notes (bucket + public-read policy + IAM + SDK deleter wiring) and a cost section (verified ap-southeast-2 list prices, ≈ $0.08/month at small scale inside the free tiers). 24 new cleanup tests + 10 new owner-check tests (41 in `postImages.test.js`). **Case finished.** Still open, honestly: the store is in-memory, no real bucket or deploy exists here, and the sweep is not yet scheduled — the named next step is a live deploy, then persisting attachments on the Post model.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License - see LICENSE file for details
