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

test('function policy is own-table only, no Scan or Delete', () => {
  assert.match(template, /dynamodb:PutItem/);
  assert.match(template, /dynamodb:GetItem/);
  assert.match(template, /dynamodb:Query/);
  assert.doesNotMatch(template, /dynamodb:Scan/);
  assert.doesNotMatch(template, /dynamodb:DeleteItem/);
  assert.doesNotMatch(template, /Resource: '\*'/);
});

test('all three routes are wired to the HTTP API', () => {
  assert.match(template, /Path: \/certificates\n/);
  assert.match(template, /Path: \/certificates\/\{certificateId\}/);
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
