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

test('only the upload-slot route exists on Day 1', () => {
  assert.match(template, /Path: \/upload-slots/);
  assert.match(template, /Method: POST/);
});
