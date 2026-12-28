// imageUpload.js — S3 presigned-POST upload forms for post images.
//
// A browser cannot PUT a file straight into a private S3 bucket, so
// the API hands it a presigned POST form instead: the browser posts
// the file to S3 directly with the form fields we return, and the
// file never passes through the Lambda. That keeps large uploads off
// the API and off the Lambda's 10-second timeout.
//
// This module is pure: it builds the object key, the POST policy
// document and the form fields, and it needs no AWS credentials and
// no AWS SDK to do that. Everything here is testable without a
// database, a network call, or an AWS account.
//
// The SigV4 signature (the seam, see buildUpload) is now wired:
// src/services/signer.js implements the HMAC chain with node:crypto
// only — no AWS SDK, no new dependency — and
// src/routes/imageUpload.routes.js passes its signer into
// buildUpload when AWS_SECRET_ACCESS_KEY is set, so the form comes
// back with `signed: true` and an X-Amz-Signature field. Without a
// signer the form is still returned unsigned: `signed: false`, no
// X-Amz-Signature field, and S3 will reject the POST — which is
// the honest state, not a silent failure. This module never sees
// the secret: the signer owns it.
//
// Upload rules, enforced here and nowhere else:
// - Only JPEG, PNG and WebP (content type decides the extension).
// - Max 5 MB per file — enforced by the policy's
//   content-length-range, so S3 rejects an oversized file even if
//   the caller lies about the size.
// - One key per upload: posts/<userId>/<uuid>.<ext>. The uuid keeps
//   two uploads from ever colliding, and the userId prefix is what
//   the Day 4 cleanup job will use to list one user's images.
// - Forms expire after 15 minutes by default.

const crypto = require('crypto');

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_CONTENT_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
const DEFAULT_EXPIRY_SECONDS = 15 * 60;
const DEFAULT_REGION = 'ap-southeast-2';

// Validate one upload request: the content type must be an image
// type S3 can serve, and the declared size must be a positive
// number within the limit. Returns { ok: true, extension } or
// { ok: false, reason, message } — the route turns the failure
// into a 400 with the message.
function validateUploadRequest({ contentType, fileSizeBytes } = {}) {
  if (!contentType || typeof contentType !== 'string') {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'contentType is required',
    };
  }
  const extension = ALLOWED_CONTENT_TYPES[contentType];
  if (!extension) {
    return {
      ok: false,
      reason: 'unsupported-content-type',
      message: 'Only JPEG, PNG and WebP images are allowed',
    };
  }
  if (
    typeof fileSizeBytes !== 'number' ||
    !Number.isFinite(fileSizeBytes) ||
    fileSizeBytes <= 0
  ) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'fileSizeBytes must be a positive number',
    };
  }
  if (fileSizeBytes > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      reason: 'file-too-large',
      message: 'File is too large — max 5 MB',
    };
  }
  return { ok: true, extension };
}

// The S3 key for one upload. The uuid is generated here (or passed
// in, so tests can pin it) — never trust a client-supplied key, or
// one user could overwrite another user's image.
function buildObjectKey(userId, contentType, randomId = crypto.randomUUID()) {
  if (!userId || typeof userId !== 'string') {
    throw new Error('userId is required');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(userId)) {
    throw new Error('userId contains characters that are not allowed in an S3 key');
  }
  const extension = ALLOWED_CONTENT_TYPES[contentType];
  if (!extension) {
    throw new Error(`Unsupported content type: ${contentType}`);
  }
  return `posts/${userId}/${randomId}.${extension}`;
}

// The S3 POST policy document: what S3 will accept, and for how
// long. Conditions are exact-match (bucket, key, content type)
// plus a content-length range capped at the 5 MB rule, so the
// policy itself — not just our validation — refuses anything else.
function buildPolicyDocument({ bucket, key, contentType, expiresAt, credential }) {
  const conditions = [
    { bucket },
    { key },
    { 'Content-Type': contentType },
    ['content-length-range', 1, MAX_FILE_SIZE_BYTES],
    { 'x-amz-algorithm': 'AWS4-HMAC-SHA256' },
    { 'x-amz-date': credential.date },
  ];
  if (credential.accessKeyId) {
    // The policy condition must match the form field exactly:
    // "<access key id>/<scope>", not the scope on its own.
    conditions.push({
      'x-amz-credential': `${credential.accessKeyId}/${credential.scope}`,
    });
  }
  if (credential.sessionToken) {
    // Temporary (Lambda role) credentials: S3 requires the session token
    conditions.push({ 'x-amz-security-token': credential.sessionToken });
  }
  return {
    expiration: expiresAt.toISOString(),
    conditions,
  };
}

function encodePolicy(policy) {
  return Buffer.from(JSON.stringify(policy), 'utf8').toString('base64');
}

// UTC date stamps for the SigV4 credential scope:
// 20261205T070000Z and 20261205.
function formatAmzDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

// Build the presigned POST form for one image upload.
//   bucket, region — the S3 bucket and region (region defaults to
//     ap-southeast-2, the same region as serverless.yml).
//   accessKeyId — optional: without it the form has no
//     X-Amz-Credential field, and the signer must add it.
//   userId, contentType, fileSizeBytes — the upload, validated first.
//   expiresInSeconds — default 900 (15 minutes).
//   now — a Date or ms timestamp, default Date.now(); injectable
//     so tests can pin the expiry.
//   randomId — a uuid, default crypto.randomUUID(); injectable so
//     tests can pin the key.
//   signer — THE SEAM. An optional function
//     (policyBase64, { scope, region, date }) => signature string.
//     Pass the signer from src/services/signer.js (Day 2 wires it
//     in the route). Without one the form is returned unsigned:
//     `signed: false`, no X-Amz-Signature field, and S3 will
//     reject the POST — which is the honest state, not a silent
//     failure.
function buildUpload({
  bucket,
  region = DEFAULT_REGION,
  accessKeyId,
  sessionToken,
  userId,
  contentType,
  fileSizeBytes,
  expiresInSeconds = DEFAULT_EXPIRY_SECONDS,
  now = Date.now(),
  randomId,
  signer,
} = {}) {
  if (!bucket || typeof bucket !== 'string') {
    throw new Error('bucket is required');
  }
  const validation = validateUploadRequest({ contentType, fileSizeBytes });
  if (!validation.ok) {
    throw new Error(validation.message);
  }
  const at = now instanceof Date ? now : new Date(now);
  const expiresAt = new Date(at.getTime() + expiresInSeconds * 1000);
  const key = buildObjectKey(userId, contentType, randomId);
  const date = formatAmzDate(at);
  const dateStamp = date.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const credential = { accessKeyId, date, scope, sessionToken };

  const policy = buildPolicyDocument({
    bucket,
    key,
    contentType,
    expiresAt,
    credential,
  });
  const policyBase64 = encodePolicy(policy);

  const fields = {
    key,
    'Content-Type': contentType,
    Policy: policyBase64,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Date': date,
  };
  if (accessKeyId) {
    fields['X-Amz-Credential'] = `${accessKeyId}/${scope}`;
  }

  if (sessionToken) {
    fields['X-Amz-Security-Token'] = sessionToken;
  }

  let signed = false;
  if (typeof signer === 'function') {
    // The signer (src/services/signer.js) signs the base64 policy
    // with the secret key and returns the hex signature. This
    // module never sees the secret — the signer owns it.
    fields['X-Amz-Signature'] = signer(policyBase64, { scope, region, date });
    signed = true;
  }

  return {
    url: `https://${bucket}.s3.${region}.amazonaws.com/`,
    fields,
    key,
    expiresAt: expiresAt.toISOString(),
    signed,
  };
}

module.exports = {
  MAX_FILE_SIZE_BYTES,
  ALLOWED_CONTENT_TYPES,
  DEFAULT_EXPIRY_SECONDS,
  validateUploadRequest,
  buildObjectKey,
  buildPolicyDocument,
  encodePolicy,
  buildUpload,
};
