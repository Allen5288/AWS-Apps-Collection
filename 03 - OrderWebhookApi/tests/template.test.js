'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'template.yaml'), 'utf8');
const deploy = fs.readFileSync(path.join(root, 'deploy.sh'), 'utf8');

test('template is SAM with an HTTP API, one function and one table', () => {
  assert.match(template, /Transform: AWS::Serverless-2016-10-31/);
  assert.match(template, /Type: AWS::Serverless::HttpApi/);
  assert.match(template, /Type: AWS::Serverless::Function/);
  assert.match(template, /Type: AWS::DynamoDB::Table/);
  assert.match(template, /Path: \/orders/);
  assert.match(template, /Method: POST/);
});

test('function runs nodejs20.x on arm64 with capped concurrency', () => {
  assert.match(template, /Runtime: nodejs20\.x/);
  assert.match(template, /Architectures: \[arm64\]/);
  assert.match(template, /ReservedConcurrentExecutions: 10/);
  assert.match(template, /Handler: index\.handler/);
  assert.match(template, /CodeUri: src\//);
});

test('table is on-demand with pk/sk keys, PITR and encryption', () => {
  assert.match(template, /BillingMode: PAY_PER_REQUEST/);
  assert.match(template, /AttributeName: pk/);
  assert.match(template, /KeyType: HASH/);
  assert.match(template, /AttributeName: sk/);
  assert.match(template, /KeyType: RANGE/);
  assert.match(template, /PointInTimeRecoveryEnabled: true/);
  assert.match(template, /SSEEnabled: true/);
});

test('function policy is least privilege: PutItem + GetItem on this table only', () => {
  assert.match(template, /dynamodb:PutItem/);
  assert.match(template, /dynamodb:GetItem/);
  assert.doesNotMatch(template, /dynamodb:(Scan|DeleteItem|UpdateItem|\*)/);
  assert.doesNotMatch(template, /AmazonDynamoDBFullAccess/);
});

test('webhook secret is a NoEcho parameter with a minimum length', () => {
  assert.match(template, /WebhookSecret:/);
  assert.match(template, /NoEcho: true/);
  assert.match(template, /MinLength: 16/);
  // No hard-coded secret value anywhere in the template.
  assert.doesNotMatch(template, /WEBHOOK_SECRET: [^!]/);
});

test('API throttling and short-lived access logs are configured', () => {
  assert.match(template, /ThrottlingRateLimit: 10/);
  assert.match(template, /ThrottlingBurstLimit: 20/);
  assert.match(template, /RetentionInDays: 14/);
});

test('deploy.sh validates, requires the secret, and passes bash -n', () => {
  execFileSync('bash', ['-n', path.join(root, 'deploy.sh')]);
  assert.match(deploy, /sam validate/);
  assert.match(deploy, /sam deploy/);
  assert.match(deploy, /WEBHOOK_SECRET/);
  assert.match(deploy, /CAPABILITY_IAM/);
  assert.doesNotMatch(deploy, /AKIA[0-9A-Z]{16}/); // no access key ids
});
