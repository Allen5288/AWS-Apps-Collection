'use strict';

// Presigned upload seam. The handler asks for a short-lived PUT URL for one
// exact key; the caller uploads the file bytes straight to S3. The SDK is
// required lazily (it is bundled with the Lambda runtime) so tests inject a
// fake and never touch AWS.
//
// Note: a presigned PUT URL does not by itself enforce the declared
// content type or size — S3 checks the signature, not the caller's honesty.
// Day 3 closes that gap two ways: when the slot declared a SHA-256, the
// presigned PUT carries it as the S3 checksum, so S3 rejects bytes that
// do not hash to it; and the landed object is verified against the slot
// (size, type, checksum) before the invoice may move to processing.

function createS3Uploader(bucketName) {
  if (!bucketName) throw new Error('INVOICE_BUCKET is not configured');
  let s3;
  let presigner;
  function load() {
    if (!s3) {
      s3 = require('@aws-sdk/client-s3');
      presigner = require('@aws-sdk/s3-request-presigner');
    }
    return { s3, presigner };
  }

  return {
    async createUpload({ key, contentType, sha256, expiresInSeconds }) {
      const { s3: sdk, presigner: signer } = load();
      const client = new sdk.S3Client({});
      // Declared SHA-256 (hex at intake) becomes the S3 checksum
      // (base64 on the wire): S3 then refuses a PUT whose bytes hash to
      // anything else, and HeadObject can report it back on Day 3.
      const checksumSha256 = sha256
        ? Buffer.from(sha256, 'hex').toString('base64')
        : undefined;
      const command = new sdk.PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        ContentType: contentType,
        ChecksumSHA256: checksumSha256,
      });
      const url = await signer.getSignedUrl(client, command, { expiresIn: expiresInSeconds });
      const headers = { 'content-type': contentType };
      if (checksumSha256) headers['x-amz-checksum-sha256'] = checksumSha256;
      return { url, method: 'PUT', headers };
    },
  };
}

module.exports = { createS3Uploader };
