'use strict';

// Text-level checks on template.yaml. The stack has never been deployed
// and there is no SAM CLI in the test environment, so these pin the
// properties that matter (on-demand table, least-privilege policy,
// secret as a NoEcho parameter, no body in access logs) without
// pretending to validate the template against AWS.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const template = fs.readFileSync(
  path.join(__dirname, '..', 'template.yaml'),
  'utf8',
);

test('table is on-demand with PITR and encryption', () => {
  assert.match(template, /BillingMode: PAY_PER_REQUEST/);
  assert.match(template, /PointInTimeRecoveryEnabled: true/);
  assert.match(template, /SSEEnabled: true/);
});

test('both role secrets are NoEcho parameters, never literals', () => {
  assert.match(template, /StrataSecret:[\s\S]*?NoEcho: true/);
  assert.match(template, /STRATA_SECRET: !Ref StrataSecret/);
  assert.match(template, /ManagerSecret:[\s\S]*?NoEcho: true/);
  assert.match(template, /MANAGER_SECRET: !Ref ManagerSecret/);
});

test('function policy is own-table only, no Scan; Update/Delete for Day 2', () => {
  assert.match(template, /dynamodb:TransactWriteItems/);
  assert.match(template, /Resource: !GetAtt RequestsTable\.Arn/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
  assert.match(template, /dynamodb:UpdateItem/);
  assert.match(template, /dynamodb:DeleteItem/);
  assert.doesNotMatch(template, /Resource: '\*'/);
});

test('all seven routes are wired to the one function', () => {
  assert.match(template, /Method: POST\s*\n\s*Path: \/requests\b/);
  assert.match(template, /Method: GET\s*\n\s*Path: \/requests\b/);
  assert.match(template, /Path: \/requests\/\{requestId\}/);
  assert.match(template, /Method: PATCH\s*\n\s*Path: \/requests\/\{requestId\}\/status/);
  assert.match(template, /Method: POST\s*\n\s*Path: \/requests\/\{requestId\}\/photo-slots/);
  assert.match(template, /Path: \/requests\/\{requestId\}\/photos\/\{photoId\}\/confirm/);
  assert.match(template, /Method: GET\s*\n\s*Path: \/requests\/\{requestId\}\/photos\/\{photoId\}\/download/);
});

test('photo bucket is private and the function is scoped to buildings/*', () => {
  assert.match(template, /Type: AWS::S3::Bucket/);
  assert.match(template, /BlockPublicAcls: true/);
  assert.match(template, /BlockPublicPolicy: true/);
  assert.match(template, /RestrictPublicBuckets: true/);
  assert.match(template, /SSEAlgorithm: AES256/);
  assert.match(template, /PHOTO_BUCKET: !Ref PhotoBucket/);
  assert.match(template, /s3:PutObject/);
  assert.match(template, /s3:GetObject/);
  assert.match(template, /s3:DeleteObject/);
  assert.match(template, /Resource: !Sub '\$\{PhotoBucket\.Arn\}\/buildings\/\*'/);
  assert.doesNotMatch(template, /s3:ListBucket/);
});

test('access logs carry no body or headers; throttling is set', () => {
  assert.doesNotMatch(template, /\$context\.requestBody/);
  assert.match(template, /ThrottlingRateLimit: 10/);
  assert.match(template, /RetentionInDays: 14/);
});

test('runtime matches the other cases: nodejs20.x on arm64', () => {
  assert.match(template, /Runtime: nodejs20\.x/);
  assert.match(template, /- arm64/);
});
