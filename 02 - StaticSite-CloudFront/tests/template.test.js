'use strict';
/**
 * Tests for the Static Site on S3 + CloudFront case (Day 1).
 *
 * No new dependencies: the template is parsed by the small YAML-subset
 * parser below (maps, lists, lists of maps, scalars, !Ref/!Sub/!GetAtt tags
 * kept as strings). It only handles the constructs template.yaml actually
 * uses -- if the template grows a construct the parser cannot read, the
 * parser throws instead of silently passing, so the test fails loudly.
 * Run with plain Node: `node --test tests/` (Node >= 18, no node_modules).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TEMPLATE = fs.readFileSync(path.join(ROOT, 'template.yaml'), 'utf8');
const DEPLOY_SH = fs.readFileSync(path.join(ROOT, 'deploy.sh'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');

// --- Minimal YAML-subset parser -------------------------------------------
function scalar(value) {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  return v; // plain string, including !Ref / !Sub / !GetAtt / !If tags
}

function parseYaml(text) {
  if (text.includes('\t')) throw new Error('template.yaml must not contain tabs');
  const lines = text
    .split('\n')
    .map((raw) => {
      if (!raw.trim() || raw.trim().startsWith('#')) return null;
      return { indent: raw.match(/^ */)[0].length, content: raw.trim() };
    })
    .filter(Boolean);
  let i = 0;

  function parseBlock(minIndent) {
    if (i >= lines.length || lines[i].indent < minIndent) return undefined;
    const indent = lines[i].indent; // the block's real indent, not minIndent
    if (lines[i].content.startsWith('- ') || lines[i].content === '-') {
      return parseList(indent);
    }
    return parseMap(indent);
  }

  function parseMap(indent) {
    const obj = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].content.startsWith('- ')) {
      const line = lines[i];
      const sep = line.content.indexOf(': ');
      const bareKey = line.content.endsWith(':');
      if (sep === -1 && !bareKey) {
        throw new Error(`cannot parse line (expected "key:" or "key: value"): ${line.content}`);
      }
      const key = bareKey ? line.content.slice(0, -1) : line.content.slice(0, sep);
      if (!key || key.includes(' ')) {
        throw new Error(`cannot parse key on line: ${line.content}`);
      }
      i += 1;
      if (bareKey) {
        const child = parseBlock(indent + 1);
        obj[key] = child === undefined ? null : child;
      } else {
        obj[key] = scalar(line.content.slice(sep + 2));
      }
    }
    return obj;
  }

  function parseList(indent) {
    const list = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].content.startsWith('- ')) {
      const itemIndent = indent + 2; // column where "- key: value" puts the key
      const first = lines[i].content.slice(2);
      i += 1;
      if (first.includes(': ') || first.endsWith(':')) {
        // List item is a map: rewind one line as a map line at itemIndent.
        i -= 1;
        lines[i] = { indent: itemIndent, content: first };
        list.push(parseMap(itemIndent));
      } else {
        list.push(scalar(first));
      }
    }
    return list;
  }

  const doc = parseBlock(0);
  if (i < lines.length) throw new Error(`unparsed trailing line: ${lines[i].content}`);
  return doc;
}

const doc = parseYaml(TEMPLATE);
const resources = doc.Resources;
const bucket = resources.SiteBucket;
const distribution = resources.SiteDistribution;
const oac = resources.SiteOriginAccessControl;
const policy = resources.SiteBucketPolicy;

// --- Template structure ----------------------------------------------------
test('template parses and has the required top-level sections', () => {
  assert.equal(doc.AWSTemplateFormatVersion, '2010-09-09');
  assert.ok(doc.Parameters && doc.Resources && doc.Outputs, 'Parameters/Resources/Outputs present');
  assert.ok(doc.Description.length > 0);
});

test('bucket is private: Block Public Access all on, no public ACL', () => {
  assert.equal(bucket.Type, 'AWS::S3::Bucket');
  const block = bucket.Properties.PublicAccessBlockConfiguration;
  assert.deepEqual(block, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.equal(bucket.Properties.OwnershipControls.Rules[0].ObjectOwnership, 'BucketOwnerEnforced');
});

test('bucket has versioning on and encryption configured', () => {
  assert.equal(bucket.Properties.VersioningConfiguration.Status, 'Enabled');
  const sse = bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0];
  assert.equal(sse.ServerSideEncryptionByDefault.SSEAlgorithm, 'AES256');
});

test('bucket policy grants GetObject only to CloudFront OAC, never to "*"', () => {
  const statements = policy.Properties.PolicyDocument.Statement;
  assert.equal(statements.length, 1);
  const stmt = statements[0];
  assert.equal(stmt.Effect, 'Allow');
  assert.equal(stmt.Action, 's3:GetObject');
  assert.notEqual(JSON.stringify(stmt.Principal), '"*"', 'Principal must not be "*"');
  assert.equal(stmt.Principal.Service, 'cloudfront.amazonaws.com');
  // The OAC gate: only requests carrying this distribution's ARN are allowed.
  assert.match(String(stmt.Condition.StringEquals['AWS:SourceArn']), /distribution/);
});

test('no statement anywhere in the template allows public ("*") access', () => {
  const text = TEMPLATE;
  assert.doesNotMatch(text, /Principal:\s*"\*"/);
  assert.doesNotMatch(text, /Principal:\s*'\*'/);
});

test('Origin Access Control exists with sigv4 + always signing', () => {
  assert.equal(oac.Type, 'AWS::CloudFront::OriginAccessControl');
  const cfg = oac.Properties.OriginAccessControlConfig;
  assert.equal(cfg.OriginAccessControlOriginType, 's3');
  assert.equal(cfg.SigningBehavior, 'always');
  assert.equal(cfg.SigningProtocol, 'sigv4');
});

test('distribution has a default root object and an OAC-backed S3 origin', () => {
  assert.equal(distribution.Type, 'AWS::CloudFront::Distribution');
  const cfg = distribution.Properties.DistributionConfig;
  assert.equal(cfg.Enabled, true);
  assert.equal(cfg.DefaultRootObject, 'index.html');
  assert.equal(cfg.Origins.length, 1);
  const origin = cfg.Origins[0];
  assert.equal(origin.S3OriginConfig.OriginAccessIdentity, '');
  assert.ok(String(origin.OriginAccessControlId).length > 0, 'origin references the OAC');
  assert.match(String(origin.DomainName), /SiteBucket/);
});

test('default cache behaviour redirects to HTTPS and compresses', () => {
  const behaviour = distribution.Properties.DistributionConfig.DefaultCacheBehavior;
  assert.equal(behaviour.ViewerProtocolPolicy, 'redirect-to-https');
  assert.equal(behaviour.Compress, true);
  assert.deepEqual(behaviour.AllowedMethods, ['GET', 'HEAD', 'OPTIONS']);
  assert.deepEqual(behaviour.CachedMethods, ['GET', 'HEAD']);
  assert.equal(behaviour.ForwardedValues.QueryString, false);
  assert.equal(behaviour.ForwardedValues.Cookies.Forward, 'none');
  assert.equal(behaviour.DefaultTTL, 86400);
  assert.equal(behaviour.MaxTTL, 31536000);
});

test('SPA fallback: 403 and 404 both return /index.html with a 200', () => {
  const errors = distribution.Properties.DistributionConfig.CustomErrorResponses;
  const byCode = Object.fromEntries(errors.map((e) => [e.ErrorCode, e]));
  for (const code of [403, 404]) {
    assert.equal(byCode[code].ResponsePagePath, '/index.html');
    assert.equal(byCode[code].ResponseCode, 200);
  }
});

test('outputs expose bucket name, distribution id and domain', () => {
  for (const key of ['BucketName', 'DistributionId', 'DistributionDomainName', 'SiteURL']) {
    assert.ok(doc.Outputs[key], `missing output ${key}`);
    assert.ok(String(doc.Outputs[key].Value).length > 0, `empty output ${key}`);
  }
  assert.match(String(doc.Outputs.SiteURL.Value), /https:\/\//);
});

// --- deploy.sh ---------------------------------------------------------------
test('deploy.sh is strict bash and runs the four required AWS steps', () => {
  assert.match(DEPLOY_SH, /^set -euo pipefail/m);
  for (const step of [
    'cloudformation validate-template',
    'cloudformation deploy',
    's3 sync',
    'cloudfront create-invalidation',
  ]) {
    assert.ok(DEPLOY_SH.includes(step), `deploy.sh missing step: ${step}`);
  }
  assert.ok(DEPLOY_SH.includes('--delete'), 's3 sync should remove deleted files (--delete)');
  assert.ok(DEPLOY_SH.includes('/*'), 'invalidation should cover all paths ("/*")');
});

test('deploy.sh passes bash -n and contains no credentials', () => {
  const check = spawnSync('bash', ['-n', path.join(ROOT, 'deploy.sh')], { encoding: 'utf8' });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
  assert.doesNotMatch(DEPLOY_SH, /AKIA[0-9A-Z]{16}/, 'no AWS access key id in the script');
  assert.doesNotMatch(DEPLOY_SH, /aws_secret_access_key/i);
  assert.doesNotMatch(DEPLOY_SH, /aws configure set/i);
});

// --- Sample site ---------------------------------------------------------------
test('site/index.html is a complete demo page, clearly fictional', () => {
  assert.match(INDEX_HTML, /<!doctype html>/i);
  assert.match(INDEX_HTML, /<title>[^<]+<\/title>/);
  assert.match(INDEX_HTML, /Wattle &amp; Crumb/);
  assert.match(INDEX_HTML, /fictional/i, 'demo content must be labelled fictional');
  assert.doesNotMatch(INDEX_HTML, /lorem ipsum/i, 'no placeholder text');
  assert.doesNotMatch(INDEX_HTML, /TODO|FIXME/);
});
