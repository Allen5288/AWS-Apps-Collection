'use strict';

// Presigned upload seam. The handler asks for a short-lived PUT URL for one
// exact key; the caller uploads the file bytes straight to S3. The SDK is
// required lazily (it is bundled with the Lambda runtime) so tests inject a
// fake and never touch AWS.
//
// Note: a presigned PUT URL does not by itself enforce the declared
// content type or size — S3 checks the signature, not the caller's honesty.
// Day 1 validates the declared metadata and scopes the key; verifying the
// landed object (size, type, checksum) before processing is a later day.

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
    async createUpload({ key, contentType, expiresInSeconds }) {
      const { s3: sdk, presigner: signer } = load();
      const client = new sdk.S3Client({});
      const command = new sdk.PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        ContentType: contentType,
      });
      const url = await signer.getSignedUrl(client, command, { expiresIn: expiresInSeconds });
      return { url, method: 'PUT', headers: { 'content-type': contentType } };
    },
  };
}

module.exports = { createS3Uploader };
