'use strict';
/**
 * Tests for the Day 4 AWS WAF stack (waf.yaml + deploy-waf.sh).
 *
 * Same approach as tests/cert.test.js: the template is small and fixed, so
 * targeted string assertions check the properties that matter (CloudFront
 * scope, default allow, the rate limit, the two managed rule groups, the
 * ARN output) instead of sharing the YAML-subset parser from
 * template.test.js. Run with plain Node: `npm test` runs this file together
 * with tests/template.test.js and tests/cert.test.js
 * (Node >= 18, no node_modules).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WAF_YAML = fs.readFileSync(path.join(ROOT, 'waf.yaml'), 'utf8');
const DEPLOY_WAF_SH = fs.readFileSync(path.join(ROOT, 'deploy-waf.sh'), 'utf8');

// --- waf.yaml ----------------------------------------------------------------
test('waf.yaml is a plain CloudFormation template with one WAFv2 web ACL', () => {
  assert.match(WAF_YAML, /^AWSTemplateFormatVersion: "2010-09-09"/m);
  assert.match(WAF_YAML, /Type: AWS::WAFv2::WebACL/);
  assert.equal((WAF_YAML.match(/Type: AWS::/g) || []).length, 1, 'exactly one resource');
  assert.doesNotMatch(WAF_YAML, /Transform:/, 'no SAM transform needed for one web ACL');
});

test('web ACL uses CLOUDFRONT scope and allows by default', () => {
  // Scope CLOUDFRONT is what makes the ACL attachable to a distribution --
  // and why the stack must be deployed in us-east-1 (see deploy-waf.sh).
  assert.match(WAF_YAML, /Scope: CLOUDFRONT/);
  assert.doesNotMatch(WAF_YAML, /Scope: REGIONAL/);
  // A static site is public content: allow unless a rule blocks.
  assert.match(WAF_YAML, /DefaultAction:\s*\n\s+Allow: \{\}/);
  assert.match(WAF_YAML, /us-east-1/, 'the region constraint must be documented in the template');
});

test('rate-based rule blocks one IP over the 5-minute limit', () => {
  assert.match(WAF_YAML, /RateBasedStatement:/);
  assert.match(WAF_YAML, /AggregateKeyType: IP/);
  assert.match(WAF_YAML, /Limit: !Ref RateLimitPer5Minutes/);
  assert.match(WAF_YAML, /Action:\s*\n\s+Block: \{\}/);
  // The limit is a parameter with a small-site default, not a magic number
  // buried in the rule.
  assert.match(WAF_YAML, /RateLimitPer5Minutes:/);
  assert.match(WAF_YAML, /Default: 2000/);
});

test('both AWS managed rule groups are attached with their own actions', () => {
  for (const group of ['AWSManagedRulesCommonRuleSet', 'AWSManagedRulesKnownBadInputsRuleSet']) {
    // Each group appears as the rule Name, the managed group Name and the
    // metric name.
    assert.ok((WAF_YAML.match(new RegExp(group, 'g')) || []).length >= 3, `missing managed group ${group}`);
  }
  assert.equal((WAF_YAML.match(/ManagedRuleGroupStatement:/g) || []).length, 2);
  assert.equal((WAF_YAML.match(/VendorName: AWS/g) || []).length, 2);
  // OverrideAction None keeps each managed rule's own action (mostly
  // Block); Count would only observe and protect nothing.
  assert.equal((WAF_YAML.match(/OverrideAction:\s*\n\s+None: \{\}/g) || []).length, 2);
  assert.doesNotMatch(WAF_YAML, /OverrideAction:\s*\n\s+Count: \{\}/);
});

test('rules run in priority order: rate limit, common, known bad inputs', () => {
  const priorities = [...WAF_YAML.matchAll(/Priority: (\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(priorities, [0, 1, 2]);
  // Sampled requests + CloudWatch metrics on the ACL and every rule, so a
  // block can be seen and explained after the fact.
  assert.equal((WAF_YAML.match(/SampledRequestsEnabled: true/g) || []).length, 4);
  assert.equal((WAF_YAML.match(/CloudWatchMetricsEnabled: true/g) || []).length, 4);
});

test('web ACL exposes its ARN as an output, with no real ARN baked in', () => {
  assert.match(WAF_YAML, /WebAclArn:/);
  assert.match(WAF_YAML, /Value: !GetAtt SiteWebAcl\.Arn/);
  assert.doesNotMatch(WAF_YAML, /arn:aws:wafv2:/, 'no real ARN baked into the template');
});

// --- deploy-waf.sh -------------------------------------------------------------
test('deploy-waf.sh is strict bash and deploys the web ACL in us-east-1', () => {
  assert.match(DEPLOY_WAF_SH, /^set -euo pipefail/m);
  assert.ok(DEPLOY_WAF_SH.includes('cloudformation validate-template'), 'missing validate step');
  assert.ok(DEPLOY_WAF_SH.includes('cloudformation deploy'), 'missing deploy step');
  // A CLOUDFRONT-scope web ACL can only be created in us-east-1.
  assert.ok(DEPLOY_WAF_SH.includes('--region us-east-1'), 'WAF stack must deploy in us-east-1');
  assert.ok(DEPLOY_WAF_SH.includes('waf.yaml'), 'must use waf.yaml');
  assert.ok(DEPLOY_WAF_SH.includes('RateLimitPer5Minutes='), 'must pass the rate limit parameter');
});

test('deploy-waf.sh passes bash -n, prints the ARN and the next step', () => {
  const check = spawnSync('bash', ['-n', path.join(ROOT, 'deploy-waf.sh')], { encoding: 'utf8' });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
  assert.ok(DEPLOY_WAF_SH.includes('WAF_WEB_ACL_ARN='), 'must print the attach command');
  assert.ok(DEPLOY_WAF_SH.includes('./deploy.sh'), 'must tell the user how to attach the web ACL');
  assert.doesNotMatch(DEPLOY_WAF_SH, /AKIA[0-9A-Z]{16}/, 'no AWS access key id in the script');
  assert.doesNotMatch(DEPLOY_WAF_SH, /aws_secret_access_key/i);
});
