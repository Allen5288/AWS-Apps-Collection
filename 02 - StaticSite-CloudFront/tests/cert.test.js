'use strict';
/**
 * Tests for the Day 2 ACM certificate stack (cert.yaml + deploy-cert.sh).
 *
 * cert.yaml is small (one resource, one output), so this file checks it with
 * targeted string assertions instead of the YAML-subset parser in
 * template.test.js -- the parser is not shared between the two suites.
 * cert.yaml is also parsed with PyYAML in the local verification run
 * (see README, Testing). Run with plain Node: `npm test` runs this file
 * together with tests/template.test.js (Node >= 18, no node_modules).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CERT_YAML = fs.readFileSync(path.join(ROOT, 'cert.yaml'), 'utf8');
const DEPLOY_CERT_SH = fs.readFileSync(path.join(ROOT, 'deploy-cert.sh'), 'utf8');

// --- cert.yaml ---------------------------------------------------------------
test('cert.yaml is a plain CloudFormation template with one ACM resource', () => {
  assert.match(CERT_YAML, /^AWSTemplateFormatVersion: "2010-09-09"/m);
  assert.match(CERT_YAML, /Type: AWS::CertificateManager::Certificate/);
  assert.doesNotMatch(CERT_YAML, /Transform:/, 'no SAM transform needed for one ACM resource');
});

test('certificate uses DNS validation against the given hosted zone', () => {
  assert.match(CERT_YAML, /ValidationMethod: DNS/);
  assert.match(CERT_YAML, /DomainValidationOptions:/);
  assert.match(CERT_YAML, /HostedZoneId: !Ref HostedZoneId/);
  assert.match(CERT_YAML, /DomainName: !Ref DomainName/);
});

test('certificate parameters are both required (no silent defaults)', () => {
  // DomainName and HostedZoneId must have no Default: line -- a cert for
  // the wrong domain or the wrong zone is worse than a failed deploy.
  const params = CERT_YAML.split('Resources:')[0];
  assert.doesNotMatch(params, /Default:/);
  assert.match(params, /DomainName:/);
  assert.match(params, /HostedZoneId:/);
});

test('certificate exposes its ARN as the only output', () => {
  assert.match(CERT_YAML, /CertificateArn:/);
  assert.match(CERT_YAML, /Value: !Ref SiteCertificate/);
  assert.doesNotMatch(CERT_YAML, /arn:aws:acm:/, 'no real ARN baked into the template');
});

test('cert.yaml says it must be deployed in us-east-1', () => {
  assert.match(CERT_YAML, /us-east-1/, 'the region constraint must be documented in the template');
});

// --- deploy-cert.sh ----------------------------------------------------------
test('deploy-cert.sh is strict bash and deploys the cert in us-east-1', () => {
  assert.match(DEPLOY_CERT_SH, /^set -euo pipefail/m);
  assert.ok(DEPLOY_CERT_SH.includes('cloudformation validate-template'), 'missing validate step');
  assert.ok(DEPLOY_CERT_SH.includes('cloudformation deploy'), 'missing deploy step');
  assert.ok(DEPLOY_CERT_SH.includes('--region us-east-1'), 'cert stack must deploy in us-east-1');
  assert.ok(DEPLOY_CERT_SH.includes('cert.yaml'), 'must use cert.yaml');
  assert.ok(DEPLOY_CERT_SH.includes('acm wait certificate-validated'), 'must wait for DNS validation');
});

test('deploy-cert.sh fails fast without DOMAIN_NAME and HOSTED_ZONE_ID', () => {
  assert.match(DEPLOY_CERT_SH, /DOMAIN_NAME:\?/);
  assert.match(DEPLOY_CERT_SH, /HOSTED_ZONE_ID:\?/);
});

test('deploy-cert.sh passes bash -n, prints the ARN and the next step', () => {
  const check = spawnSync('bash', ['-n', path.join(ROOT, 'deploy-cert.sh')], { encoding: 'utf8' });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
  assert.ok(DEPLOY_CERT_SH.includes('CERTIFICATE_ARN='), 'must print the certificate ARN');
  assert.ok(DEPLOY_CERT_SH.includes('./deploy.sh'), 'must tell the user how to attach the cert');
  assert.doesNotMatch(DEPLOY_CERT_SH, /AKIA[0-9A-Z]{16}/, 'no AWS access key id in the script');
  assert.doesNotMatch(DEPLOY_CERT_SH, /aws_secret_access_key/i);
});
