// signer.js — SigV4 signing for S3 browser-based POST uploads.
//
// The S3 POST form (see src/services/imageUpload.js) is only usable
// once it carries an X-Amz-Signature: S3 checks the signature by
// re-running the same HMAC chain over the base64 policy with the
// account's secret key. This module implements that chain with
// node:crypto only — no AWS SDK, no new npm dependency.
//
// The chain (AWS Signature Version 4, "signing a POST policy"):
//   kDate    = HMAC-SHA256("AWS4" + secret, dateStamp)
//   kRegion  = HMAC-SHA256(kDate, region)
//   kService = HMAC-SHA256(kRegion, "s3")
//   kSigning = HMAC-SHA256(kService, "aws4_request")
//   signature = hex(HMAC-SHA256(kSigning, policyBase64))
//
// dateStamp is the first 8 characters of the X-Amz-Date stamp
// (e.g. 20261205 from 20261205T070000Z), the same stamp that the
// credential scope and the policy's x-amz-date condition use.
//
// The secret is never logged, never returned, and never stored
// here — it arrives as an argument and lives only inside the HMAC
// calls. In Lambda the secret comes from the execution role's
// environment (AWS_SECRET_ACCESS_KEY), never from the repo.

const crypto = require('crypto');

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

// Sign one base64-encoded S3 POST policy and return the 64-char
// lowercase hex SigV4 signature.
//   secretAccessKey — the AWS secret access key (required).
//   region — e.g. 'ap-southeast-2' (required).
//   date — the X-Amz-Date stamp, e.g. '20261205T070000Z' (required).
//   scope — the credential scope, e.g.
//     '20261205/ap-southeast-2/s3/aws4_request'. Accepted so the
//     signer matches the (policyBase64, { scope, region, date })
//     seam in imageUpload.js; the chain itself derives the date
//     stamp from `date`, and the scope must start with it.
//   policyBase64 — the base64 policy document (required).
function signPolicy({ secretAccessKey, region, date, scope, policyBase64 }) {
  if (!secretAccessKey || typeof secretAccessKey !== 'string') {
    throw new Error('secretAccessKey is required');
  }
  if (!policyBase64 || typeof policyBase64 !== 'string') {
    throw new Error('policyBase64 is required');
  }
  if (!region || typeof region !== 'string') {
    throw new Error('region is required');
  }
  if (!date || typeof date !== 'string') {
    throw new Error('date is required (X-Amz-Date stamp, e.g. 20261205T070000Z)');
  }
  if (!scope || typeof scope !== 'string') {
    throw new Error('scope is required (e.g. 20261205/ap-southeast-2/s3/aws4_request)');
  }
  const dateStamp = date.slice(0, 8);
  if (!/^\d{8}$/.test(dateStamp)) {
    throw new Error('date must be an X-Amz-Date stamp (YYYYMMDDTHHMMSSZ)');
  }
  if (!scope.startsWith(dateStamp)) {
    throw new Error('scope must start with the date stamp from date');
  }

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  return hmacSha256(kSigning, policyBase64).toString('hex');
}

// Build the signer function imageUpload.js expects —
// (policyBase64, { scope, region, date }) => signature — from the
// environment. Returns null when AWS_SECRET_ACCESS_KEY is not set,
// so the route can keep returning the unsigned form instead of
// crashing. In Lambda the secret comes from the execution role's
// environment, never from the repo — do not commit it, and do not
// put it in serverless.yml.
function createSignerFromEnv(env = process.env) {
  const secretAccessKey = env && env.AWS_SECRET_ACCESS_KEY;
  if (!secretAccessKey) {
    return null;
  }
  return (policyBase64, { scope, region, date }) =>
    signPolicy({ secretAccessKey, region, date, scope, policyBase64 });
}

module.exports = {
  signPolicy,
  createSignerFromEnv,
};
