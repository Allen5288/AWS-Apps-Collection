'use strict';

// HeadObject seam for the Day 3 processor: read the landed object's
// metadata without downloading invoice bytes into Lambda. The SDK is
// required lazily (bundled with the Lambda runtime) so tests inject a
// fake and never touch AWS. HeadObject needs s3:GetObject permission;
// the template grants it only under firms/* and only to the processor
// function — the HTTP function still cannot read invoice files.

function createS3Inspector(bucketName) {
  if (!bucketName) throw new Error('INVOICE_BUCKET is not configured');
  let s3;
  function load() {
    if (!s3) s3 = require('@aws-sdk/client-s3');
    return s3;
  }

  return {
    async headObject(key) {
      const sdk = load();
      const client = new sdk.S3Client({});
      // ChecksumMode asks S3 to return the stored checksum; without it
      // HeadObject omits ChecksumSHA256 even when one was stored.
      const result = await client.send(
        new sdk.HeadObjectCommand({
          Bucket: bucketName,
          Key: key,
          ChecksumMode: 'ENABLED',
        })
      );
      return {
        sizeBytes: result.ContentLength,
        contentType: result.ContentType || null,
        etag: result.ETag || null,
        versionId: result.VersionId || null,
        // S3 reports checksums base64-encoded; the slot declared hex.
        checksumSha256: result.ChecksumSHA256
          ? Buffer.from(result.ChecksumSHA256, 'base64').toString('hex')
          : null,
        lastModified: result.LastModified ? result.LastModified.toISOString() : null,
      };
    },
  };
}

module.exports = { createS3Inspector };
