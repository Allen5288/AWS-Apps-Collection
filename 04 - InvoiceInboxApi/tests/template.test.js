'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Text-level checks on the SAM template: the safety properties that must
// not regress silently (private bucket, scoped policies, secret handling).
// This does not deploy anything and is not a substitute for `sam validate`.
const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');

test('the invoice bucket is private, encrypted and versioned', () => {
  assert.match(template, /BlockPublicAcls: true/);
  assert.match(template, /BlockPublicPolicy: true/);
  assert.match(template, /IgnorePublicAcls: true/);
  assert.match(template, /RestrictPublicBuckets: true/);
  assert.match(template, /SSEAlgorithm: AES256/);
  assert.match(template, /VersioningConfiguration:\s*\n\s*Status: Enabled/);
});

test('the shared secret is a NoEcho parameter, never a literal', () => {
  assert.match(template, /InboxSecret:[\s\S]*?NoEcho: true/);
  assert.doesNotMatch(template, /INBOX_SECRET: [^!]/);
});

test('function policies are scoped to this table and bucket, no wildcards', () => {
  assert.doesNotMatch(template, /Resource: ['"]?\*['"]?\s*$/m);
  assert.match(template, /dynamodb:TransactWriteItems|TransactWriteItems/);
  assert.match(template, /s3:PutObject/);
  assert.doesNotMatch(template, /s3:\*/);
  assert.doesNotMatch(template, /dynamodb:\*/);
});

test('the API is throttled and access logs carry no request body', () => {
  assert.match(template, /ThrottlingRateLimit:/);
  assert.doesNotMatch(template, /\$context\.requestBody/);
  assert.match(template, /RetentionInDays: 14/);
});

test('Day 2 routes exist alongside the upload-slot route', () => {
  assert.match(template, /Path: \/upload-slots/);
  assert.match(template, /Path: \/invoices\s*\n\s*Method: GET/);
  assert.match(template, /Path: \/invoices\/\{invoiceId\}\s*\n\s*Method: GET/);
  assert.match(template, /Path: \/invoices\/\{invoiceId\}\/status\s*\n\s*Method: POST/);
});

test('Day 2 read/status access stays scoped: Query + UpdateItem, no Scan/Delete/GetObject', () => {
  assert.match(template, /dynamodb:Query/);
  assert.match(template, /dynamodb:UpdateItem/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
  assert.doesNotMatch(template, /dynamodb:DeleteItem/);
  assert.doesNotMatch(template, /s3:GetObject/);
});
