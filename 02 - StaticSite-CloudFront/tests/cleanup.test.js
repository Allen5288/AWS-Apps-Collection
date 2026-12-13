'use strict';
/**
 * Tests for cleanup.sh (Day 5: cost + cleanup + case close).
 *
 * The script is exercised against a stub `aws` CLI that logs every call
 * and answers describe/list calls with canned output, so the tests can
 * assert the deletion ORDER (detach -> cert stack -> WAF stack -> empty
 * buckets -> main stack) and that a dry run changes nothing. No real AWS
 * account is touched. Node >= 18, no node_modules.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CLEANUP_SH = fs.readFileSync(path.join(ROOT, 'cleanup.sh'), 'utf8');

// Stub aws: logs "$*" to $AWS_LOG, then answers by pattern.
// Env switches: ATTACHED=1 (cert + WAF on the main stack),
// MISSING_MAIN=1, MISSING_US=1 (cert/WAF stacks already gone).
const STUB_AWS = [
  '#!/usr/bin/env bash',
  'echo "$*" >> "$AWS_LOG"',
  'args="$*"',
  'case "$args" in',
  '  *"describe-stacks"*"static-site-cert"*|*"describe-stacks"*"static-site-waf"*)',
  '    if [ "${MISSING_US:-}" = "1" ]; then',
  '      echo "An error occurred (ValidationError): Stack does not exist" >&2; exit 1',
  '    fi',
  '    ;;',
  '  *"describe-stacks"*)',
  '    if [ "${MISSING_MAIN:-}" = "1" ]; then',
  '      echo "An error occurred (ValidationError): Stack does not exist" >&2; exit 1',
  '    fi',
  '    case "$args" in',
  "      *\"OutputKey=='BucketName'\"*) echo site-bucket ;;",
  "      *\"OutputKey=='LogBucketName'\"*) echo log-bucket ;;",
  "      *\"ParameterKey=='CertificateArn'\"*) [ \"${ATTACHED:-}\" = \"1\" ] && echo cert-arn || echo None ;;",
  "      *\"ParameterKey=='WafWebAclArn'\"*) [ \"${ATTACHED:-}\" = \"1\" ] && echo waf-arn || echo None ;;",
  '    esac',
  '    ;;',
  '  *"list-object-versions"*)',
  '    bucket=""; case "$args" in *"--bucket log-bucket"*) bucket=log ;; *) bucket=site ;; esac',
  '    kind=versions; case "$args" in *DeleteMarkers*) kind=markers ;; esac',
  '    marker="$STUB_STATE/${bucket}-${kind}-seen"',
  '    if [ -f "$marker" ]; then echo None; exit 0; fi',
  '    touch "$marker"',
  '    if [ "$bucket" = site ] && [ "$kind" = versions ]; then printf "index.html\\tv1\\n";',
  '    elif [ "$bucket" = site ]; then printf "old.html\\tm1\\n";',
  '    elif [ "$kind" = versions ]; then printf "cloudfront/access.log.gz\\tv9\\n";',
  '    else echo None; fi',
  '    ;;',
  '  *"list-multipart-uploads"*)',
  '    case "$args" in *"--bucket site-bucket"*) printf "big.zip\\tup1\\n" ;; *) echo None ;; esac',
  '    ;;',
  '  *"delete-objects"*)',
  '    for a in "$@"; do case "$a" in file://*) echo "DELETE_JSON $(cat "${a#file://}")" >> "$AWS_LOG" ;; esac; done',
  '    ;;',
  'esac',
  'exit 0',
  '',
].join('\n');

function runCleanup(args, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-'));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(dir, 'aws'), STUB_AWS, { mode: 0o755 });
  const log = path.join(dir, 'aws.log');
  fs.writeFileSync(log, '');
  const result = spawnSync('bash', [path.join(ROOT, 'cleanup.sh'), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      AWS_LOG: log,
      STUB_STATE: state,
      TMPDIR: dir,
      ...env,
    },
  });
  return { result, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

test('cleanup.sh is strict bash, dry-run by default, and contains no credentials', () => {
  assert.match(CLEANUP_SH, /^set -euo pipefail/m);
  assert.ok(CLEANUP_SH.includes('--yes'), 'deletion must need an explicit --yes');
  assert.ok(CLEANUP_SH.includes('Dry run only'), 'default run must say it changed nothing');
  assert.doesNotMatch(CLEANUP_SH, /AKIA[0-9A-Z]{16}/, 'no AWS access key id in the script');
  assert.doesNotMatch(CLEANUP_SH, /aws_secret_access_key/i);
  const check = spawnSync('bash', ['-n', path.join(ROOT, 'cleanup.sh')], { encoding: 'utf8' });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
});

test('dry run prints the ordered plan and makes no mutating calls', () => {
  const { result, calls } = runCleanup([], { ATTACHED: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cleanup plan:/);
  assert.match(result.stdout, /Detach certificate\/WAF/);
  assert.match(result.stdout, /Dry run only/);
  for (const call of calls) {
    assert.doesNotMatch(call, /delete-stack|update-stack|delete-objects|abort-multipart/,
      `dry run must not mutate, but called: ${call}`);
  }
});

test('--yes deletes in order: detach, cert, WAF, empty buckets, main stack', () => {
  const { result, calls } = runCleanup(['--yes'], { ATTACHED: '1' });
  assert.equal(result.status, 0, result.stderr);
  const at = (pattern) => calls.findIndex((c) => pattern.test(c));
  const detach = at(/cloudformation update-stack/);
  const cert = at(/cloudformation delete-stack --stack-name static-site-cert --region us-east-1/);
  const waf = at(/cloudformation delete-stack --stack-name static-site-waf --region us-east-1/);
  const empty = at(/s3api delete-objects --bucket site-bucket/);
  const main = at(/cloudformation delete-stack --stack-name static-site-cloudfront --region ap-southeast-2/);
  assert.ok(detach !== -1 && cert !== -1 && waf !== -1 && empty !== -1 && main !== -1,
    `missing a step in calls:\n${calls.join('\n')}`);
  assert.ok(detach < cert && cert < waf && waf < empty && empty < main,
    `wrong deletion order:\n${calls.join('\n')}`);
  // Detach clears both ARNs and keeps every other parameter.
  assert.match(calls[detach], /ParameterKey=CertificateArn,ParameterValue=( |$)/);
  assert.match(calls[detach], /ParameterKey=WafWebAclArn,ParameterValue=( |$)/);
  assert.match(calls[detach], /ParameterKey=DomainName,UsePreviousValue=true/);
  // Every delete is waited on, so a failure cannot be reported as success.
  assert.ok(calls.some((c) => c.includes('wait stack-update-complete')));
  assert.equal(calls.filter((c) => c.includes('wait stack-delete-complete')).length, 3);
});

test('emptying deletes object versions and delete markers, not just current objects', () => {
  const { result, calls } = runCleanup(['--yes'], { ATTACHED: '1' });
  assert.equal(result.status, 0, result.stderr);
  const json = calls.filter((c) => c.startsWith('DELETE_JSON')).join('\n');
  // v1 = a site object version, m1 = a delete marker (versioning is on,
  // so both must go), v9 = a CloudFront log object in the log bucket.
  for (const version of ['v1', 'm1', 'v9']) {
    assert.ok(json.includes(`"VersionId": "${version}"`), `version ${version} not deleted: ${json}`);
  }
  assert.ok(calls.some((c) => c.includes('abort-multipart-upload') && c.includes('up1')),
    'incomplete multipart uploads must be aborted');
});

test('nothing attached and us-east-1 stacks already gone: skips cleanly, still deletes main', () => {
  const { result, calls } = runCleanup(['--yes'], { MISSING_US: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing attached to detach/);
  assert.match(result.stdout, /static-site-cert \(us-east-1\) does not exist -- skipping/);
  assert.ok(!calls.some((c) => c.includes('update-stack')), 'no detach update when nothing is attached');
  assert.ok(calls.some((c) => c.includes('delete-stack --stack-name static-site-cloudfront')));
});

test('main stack already gone: warns buckets are unknown, still removes cert and WAF', () => {
  const { result, calls } = runCleanup(['--yes'], { MISSING_MAIN: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /bucket names are unknown/);
  assert.ok(!calls.some((c) => c.includes('delete-objects')), 'cannot empty buckets it cannot name');
  assert.ok(calls.some((c) => c.includes('delete-stack --stack-name static-site-cert')));
  assert.ok(calls.some((c) => c.includes('delete-stack --stack-name static-site-waf')));
});

test('unknown options fail and --help explains the --yes gate', () => {
  const bad = runCleanup(['--force']);
  assert.equal(bad.result.status, 1);
  assert.match(bad.result.stderr, /Unknown option: --force/);
  const help = runCleanup(['--help']);
  assert.equal(help.result.status, 0, help.result.stderr);
  assert.match(help.result.stdout, /--yes/);
  assert.equal(help.calls.length, 0, '--help must not call aws');
});
