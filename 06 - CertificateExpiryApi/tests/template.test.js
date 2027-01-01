'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');

test('secret is a NoEcho parameter, never a literal', () => {
  assert.match(template, /CertificateSecret:/);
  assert.match(template, /NoEcho: true/);
  assert.doesNotMatch(template, /CERTIFICATE_SECRET:\s*['"][^!]/);
});

test('table is on-demand with PITR and encryption', () => {
  assert.match(template, /BillingMode: PAY_PER_REQUEST/);
  assert.match(template, /PointInTimeRecoveryEnabled: true/);
  assert.match(template, /SSEEnabled: true/);
});

test('function policy is own-table only, no Scan', () => {
  assert.match(template, /dynamodb:PutItem/);
  assert.match(template, /dynamodb:GetItem/);
  assert.match(template, /dynamodb:Query/);
  // Day 2: transactional renewal/retire needs UpdateItem, and removing
  // a duplicate guard needs DeleteItem. Records themselves are never
  // deleted by the code; IAM cannot scope that to guard items.
  assert.match(template, /dynamodb:UpdateItem/);
  assert.match(template, /dynamodb:DeleteItem/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
  assert.doesNotMatch(template, /Resource: '\*'/);
});

test('all five routes are wired to the HTTP API', () => {
  assert.match(template, /Path: \/certificates\n/);
  assert.match(template, /Path: \/certificates\/\{certificateId\}\n/);
  assert.match(template, /Path: \/certificates\/\{certificateId\}\/renew/);
  assert.match(template, /Path: \/certificates\/\{certificateId\}\/retire/);
  assert.match(template, /Method: POST/);
  assert.match(template, /Method: GET/);
});

test('access logs keep bodies and headers out, kept 14 days', () => {
  assert.match(template, /RetentionInDays: 14/);
  assert.doesNotMatch(template, /\$context\.requestBody/);
});

test('runtime is Node 20 arm64 with throttling', () => {
  assert.match(template, /Runtime: nodejs20\.x/);
  assert.match(template, /- arm64/);
  assert.match(template, /ThrottlingRateLimit: 10/);
});

test('document bucket is private, encrypted and TLS-only', () => {
  assert.match(template, /DocumentsBucket:/);
  assert.match(template, /Type: AWS::S3::Bucket/);
  for (const flag of [
    'BlockPublicAcls',
    'IgnorePublicAcls',
    'BlockPublicPolicy',
    'RestrictPublicBuckets',
  ]) {
    assert.match(template, new RegExp(`${flag}: true`));
  }
  assert.match(template, /SSEAlgorithm: AES256/);
  assert.match(template, /aws:SecureTransport: 'false'/);
  assert.match(template, /AbortIncompleteMultipartUpload/);
  assert.doesNotMatch(template, /PublicRead/);
});

test('document IAM is prefix-scoped: put, head (get), delete rejected', () => {
  assert.match(template, /s3:PutObject/);
  assert.match(template, /s3:GetObject/);
  assert.match(template, /s3:DeleteObject/);
  assert.match(template, /certificates\/\*/);
  assert.doesNotMatch(template, /s3:ListBucket/);
  // (s3:* appears once, in the bucket policy's Deny-non-TLS statement.)
});

test('document upload routes are wired and bucket reaches the function', () => {
  assert.match(template, /Path: \/certificates\/\{certificateId\}\/document-uploads\n/);
  assert.match(
    template,
    /Path: \/certificates\/\{certificateId\}\/document-uploads\/\{uploadId\}\/verify/,
  );
  assert.match(template, /DOCUMENT_BUCKET: !Ref DocumentsBucket/);
});

test('daily warning check is scheduled, concurrency 1, Sydney-dated', () => {
  assert.match(template, /WarningFunction:/);
  assert.match(template, /Handler: handler\.warningHandler/);
  assert.match(template, /Type: Schedule/);
  assert.match(template, /Schedule: cron\(0 21 \* \* \? \*\)/);
  assert.match(template, /ReservedConcurrentExecutions: 1/);
  assert.match(template, /WarningTimeZone:/);
  assert.match(template, /Default: Australia\/Sydney/);
  assert.match(template, /WARNING_TIME_ZONE: !Ref WarningTimeZone/);
  assert.match(template, /WARNING_BUSINESS_IDS: !Ref WarningBusinessIds/);
});

test('warning function never holds the secret or the documents bucket', () => {
  // Both variables exist exactly once in the template: on the API
  // function. Globals carry no environment, so the scheduled check
  // cannot inherit either.
  assert.equal(template.match(/CERTIFICATE_SECRET/g).length, 1);
  assert.equal(template.match(/DOCUMENT_BUCKET/g).length, 1);
  assert.match(template, /WARNING_TOPIC_ARN: !Ref WarningTopic/);
});

test('warning IAM is query, claim, release and publish to its own topic', () => {
  assert.match(template, /Sid: OwnTableWarningClaimsOnly/);
  assert.match(template, /Sid: OwnWarningTopicOnly/);
  assert.match(template, /sns:Publish/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
});

test('warning and alarm topics are separate, email optional', () => {
  assert.match(template, /WarningTopic:/);
  assert.match(template, /AlarmTopic:/);
  assert.match(template, /Type: AWS::SNS::Topic/);
  assert.match(template, /HasWarningEmail/);
  assert.match(template, /Condition: HasWarningEmail/);
  assert.match(template, /Protocol: email/);
  // CloudWatch must be allowed to publish to the alarm topic.
  assert.match(template, /cloudwatch\.amazonaws\.com/);
});

test('alarms cover API 5xx and both functions, missing data is quiet', () => {
  assert.match(template, /Api5xxAlarm:/);
  assert.match(template, /CertificatesFunctionErrorsAlarm:/);
  assert.match(template, /WarningFunctionErrorsAlarm:/);
  assert.equal(
    template.match(/Type: AWS::CloudWatch::Alarm/g).length,
    3,
  );
  assert.equal(template.match(/TreatMissingData: notBreaching/g).length, 3);
});
