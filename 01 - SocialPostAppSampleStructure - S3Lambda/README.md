# Social Post App

A Node.js social media application built with Express.js, featuring user authentication, post management, and serverless deployment capabilities.

## Features

- 🔐 User authentication with JWT
- 📝 Create, read, update, delete posts
- 🖼️ S3 image uploads for posts — presigned URLs + upload rules, SigV4-signed when configured (new, 2026-12-05)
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
├── services/          # Business logic (imageUpload.js — S3 upload forms; signer.js — SigV4 signing)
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

### Traditional Hosting

For traditional hosting platforms:

1. Set environment variables
2. Ensure MongoDB connection
3. Run `npm start` or use PM2 for production

## S3 image uploads — build plan (new case, 2 of 5)

Day 1 (done 2026-12-05): presigned URLs + upload rules — `src/services/imageUpload.js` (pure policy/key/form builder, no AWS SDK), `src/routes/imageUpload.routes.js` (`POST /v1/posts/:id/images/upload-url`, owner-only), 16 tests. The form is unsigned until the signer is wired — see the honest limit above.

Day 2 (done 2026-12-06): wire the SigV4 signer — `src/services/signer.js` (new, node:crypto only, no new dependency and no AWS SDK, despite the original plan naming `@aws-sdk/s3-presigned-post`; the HMAC chain is short enough to own directly and it keeps the repo dependency-free), the route now passes `createSignerFromEnv()` into `buildUpload`, 9 new tests (25 total). The signature was cross-checked against botocore's `generate_presigned_post` with the AWS docs' fake credentials — botocore, a from-scratch Python hashlib chain, and `signer.js` all produced the identical signature for the same policy. Still unproven: a real upload to a real bucket (no real credentials in this environment).

Day 3: attach the uploaded image to the post — store the S3 key on the Post model, return the image URL when a post is read, list a post's images.

Day 4: cleanup + delete — deleting a post deletes its images from S3, and a scheduled sweep removes orphaned keys (uploaded but never attached).

Day 5: deploy notes + cost — the uploads bucket and IAM policy in `serverless.yml`, least-privilege permissions for the Lambda role, and the real cost of storage + requests at small scale.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License - see LICENSE file for details
