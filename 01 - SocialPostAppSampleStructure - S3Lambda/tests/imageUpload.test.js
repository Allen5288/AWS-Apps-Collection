// imageUpload.test.js — S3 image uploads, Day 1 (presigned URLs +
// upload rules). Run: npm test -- tests/imageUpload.test.js
//
// These tests are pure: the service functions need no database, no
// network and no AWS credentials, and the route handler is called
// directly with a mocked Post model — nothing here talks to MongoDB
// or S3. The repo jest preset (@shelf/jest-mongodb) still starts
// its in-memory Mongo for the suite's beforeAll, so run this file
// with the same env the other tests need (JWT_SECRET and
// DB_CONNECTION_STRING); the tests themselves never use it.
const {
  MAX_FILE_SIZE_BYTES,
  validateUploadRequest,
  buildObjectKey,
  buildUpload,
} = require('../src/services/imageUpload');
const {
  createImageUploadUrl,
} = require('../src/routes/imageUpload.routes');
const NotFoundException = require('../src/exceptions/notFound.exception');
const BadRequestException = require('../src/exceptions/badRequest.exception');
const ForbiddenException = require('../src/exceptions/forbidden.exception');

jest.mock('../src/models/post.model', () => ({
  findByIdOrFail: jest.fn(),
}));

const Post = require('../src/models/post.model');

const FIXED_NOW = new Date('2026-12-05T07:00:00.000Z');
const UPLOAD = {
  bucket: 'socialpost-uploads-test',
  region: 'ap-southeast-2',
  accessKeyId: 'AKIDEXAMPLE',
  userId: '507f1f77bcf86cd799439011',
  contentType: 'image/jpeg',
  fileSizeBytes: 1024 * 1024,
  now: FIXED_NOW,
  randomId: '11111111-2222-3333-4444-555555555555',
};

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('validateUploadRequest', () => {
  it('accepts jpeg, png and webp up to exactly 5 MB', () => {
    for (const contentType of ['image/jpeg', 'image/png', 'image/webp']) {
      const result = validateUploadRequest({
        contentType,
        fileSizeBytes: MAX_FILE_SIZE_BYTES,
      });
      expect(result.ok).toBe(true);
    }
  });

  it('rejects a non-image content type', () => {
    const result = validateUploadRequest({
      contentType: 'image/gif',
      fileSizeBytes: 1024,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unsupported-content-type');
    expect(result.message).toMatch(/JPEG, PNG and WebP/);
  });

  it('rejects a file over 5 MB', () => {
    const result = validateUploadRequest({
      contentType: 'image/png',
      fileSizeBytes: MAX_FILE_SIZE_BYTES + 1,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('file-too-large');
  });

  it('rejects a missing content type or size', () => {
    expect(validateUploadRequest({ fileSizeBytes: 1024 }).ok).toBe(false);
    expect(
      validateUploadRequest({ contentType: 'image/jpeg' }).ok
    ).toBe(false);
    expect(
      validateUploadRequest({ contentType: 'image/jpeg', fileSizeBytes: 0 })
        .ok
    ).toBe(false);
  });
});

describe('buildObjectKey', () => {
  it('builds posts/<userId>/<uuid>.<ext>', () => {
    const key = buildObjectKey(
      UPLOAD.userId,
      'image/png',
      'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    );
    expect(key).toBe(
      `posts/${UPLOAD.userId}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png`
    );
  });

  it('throws for an unsupported content type', () => {
    expect(() => buildObjectKey(UPLOAD.userId, 'image/gif')).toThrow(
      /Unsupported content type/
    );
  });
});

describe('buildUpload', () => {
  it('returns the S3 POST url, fields and key for a valid upload', () => {
    const upload = buildUpload(UPLOAD);
    expect(upload.url).toBe(
      'https://socialpost-uploads-test.s3.ap-southeast-2.amazonaws.com/'
    );
    expect(upload.key).toBe(
      `posts/${UPLOAD.userId}/11111111-2222-3333-4444-555555555555.jpg`
    );
    expect(upload.fields.key).toBe(upload.key);
    expect(upload.fields['Content-Type']).toBe('image/jpeg');
    expect(upload.fields['X-Amz-Algorithm']).toBe('AWS4-HMAC-SHA256');
    expect(upload.fields['X-Amz-Credential']).toBe(
      'AKIDEXAMPLE/20261205/ap-southeast-2/s3/aws4_request'
    );
    // 15-minute default expiry from the pinned "now".
    expect(upload.expiresAt).toBe('2026-12-05T07:15:00.000Z');
  });

  it('embeds a policy that decodes to the same bucket, key and expiry', () => {
    const upload = buildUpload(UPLOAD);
    const policy = JSON.parse(
      Buffer.from(upload.fields.Policy, 'base64').toString('utf8')
    );
    expect(policy.expiration).toBe('2026-12-05T07:15:00.000Z');
    expect(policy.conditions).toContainEqual({
      bucket: 'socialpost-uploads-test',
    });
    expect(policy.conditions).toContainEqual({ key: upload.key });
    expect(policy.conditions).toContainEqual([
      'content-length-range',
      1,
      MAX_FILE_SIZE_BYTES,
    ]);
  });

  it('returns unsigned (signed: false, no signature) without a signer', () => {
    const upload = buildUpload(UPLOAD);
    expect(upload.signed).toBe(false);
    expect(upload.fields['X-Amz-Signature']).toBeUndefined();
  });

  it('signs the form when a signer is passed in', () => {
    const signer = jest.fn(() => 'deadbeef-signature');
    const upload = buildUpload({ ...UPLOAD, signer });
    expect(upload.signed).toBe(true);
    expect(upload.fields['X-Amz-Signature']).toBe('deadbeef-signature');
    expect(signer).toHaveBeenCalledTimes(1);
    expect(signer.mock.calls[0][1].scope).toBe(
      '20261205/ap-southeast-2/s3/aws4_request'
    );
  });

  it('throws for an invalid upload instead of building a form', () => {
    expect(() =>
      buildUpload({ ...UPLOAD, contentType: 'image/gif' })
    ).toThrow(/Only JPEG, PNG and WebP/);
    expect(() => buildUpload({ ...UPLOAD, bucket: '' })).toThrow(
      /bucket is required/
    );
  });
});

describe('POST /v1/posts/:id/images/upload-url handler', () => {
  const ownerId = '507f1f77bcf86cd799439011';
  const otherId = '507f1f77bcf86cd799439022';

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.S3_UPLOADS_BUCKET = 'socialpost-uploads-test';
    process.env.AWS_REGION = 'ap-southeast-2';
  });

  afterEach(() => {
    delete process.env.S3_UPLOADS_BUCKET;
    delete process.env.AWS_REGION;
  });

  function callHandler({ post, userId, body }) {
    Post.findByIdOrFail.mockResolvedValue(post);
    const req = {
      params: { id: '507f1f77bcf86cd799439033' },
      user: { _id: userId },
      body,
    };
    const res = mockRes();
    const next = jest.fn();
    return { req, res, next, promise: createImageUploadUrl(req, res, next) };
  }

  it('returns 200 with the upload form for the post owner', async () => {
    const post = { user: { toString: () => ownerId } };
    const { res, next, promise } = callHandler({
      post,
      userId: ownerId,
      body: { contentType: 'image/jpeg', fileSizeBytes: 2048 },
    });
    await promise;
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const data = res.json.mock.calls[0][0].data;
    expect(data.url).toContain('socialpost-uploads-test');
    expect(data.key).toContain(`posts/${ownerId}/`);
    expect(data.signed).toBe(false);
  });

  it('passes a missing post to the 404 handler', async () => {
    Post.findByIdOrFail.mockRejectedValue(
      new NotFoundException('Post 507f1f77bcf86cd799439033 is not found')
    );
    const req = {
      params: { id: '507f1f77bcf86cd799439033' },
      user: { _id: ownerId },
      body: { contentType: 'image/jpeg', fileSizeBytes: 2048 },
    };
    const res = mockRes();
    const next = jest.fn();
    await createImageUploadUrl(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(NotFoundException);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects a bad content type with a 400', async () => {
    const post = { user: { toString: () => ownerId } };
    const { next, promise } = callHandler({
      post,
      userId: ownerId,
      body: { contentType: 'image/gif', fileSizeBytes: 2048 },
    });
    await promise;
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(BadRequestException);
  });

  it('rejects a non-owner with a 403', async () => {
    const post = { user: { toString: () => ownerId } };
    const { next, promise } = callHandler({
      post,
      userId: otherId,
      body: { contentType: 'image/jpeg', fileSizeBytes: 2048 },
    });
    await promise;
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(ForbiddenException);
  });

  it('returns 500 when the uploads bucket is not configured', async () => {
    delete process.env.S3_UPLOADS_BUCKET;
    const post = { user: { toString: () => ownerId } };
    const { res, next, promise } = callHandler({
      post,
      userId: ownerId,
      body: { contentType: 'image/jpeg', fileSizeBytes: 2048 },
    });
    await promise;
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
