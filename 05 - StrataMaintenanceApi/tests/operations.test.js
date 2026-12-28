'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseArgs,
  planCleanup,
  deleteBatches,
  runCleanup,
} = require('../scripts/cleanup');

const OUTPUTS = { TableName: 'strata-table', PhotoBucketName: 'strata-photos' };

test('cleanup refuses a missing or non-strata stack name', () => {
  assert.throws(() => parseArgs(['--region', 'ap-southeast-2']), /--stack/);
  assert.throws(
    () => parseArgs(['--stack', 'production-api', '--region', 'ap-southeast-2']),
    /does not look like a strata stack/,
  );
  assert.throws(
    () => parseArgs(['--stack', 'strata-x', '--region', 'r', '--force']),
    /unknown argument/,
  );
});

test('cleanup plan empties the bucket, deletes the stack, then retained resources', () => {
  const plan = planCleanup({ stack: 'strata-x', region: 'ap-southeast-2', outputs: OUTPUTS });
  assert.deepEqual(plan.map((s) => s.kind),
    ['empty-bucket', 'cli', 'cli', 'cli', 'cli']);
  assert.match(plan[1].command.join(' '), /delete-stack/);
  assert.match(plan[3].command.join(' '), /delete-table.*strata-table/);
  assert.match(plan[4].command.join(' '), /delete-bucket.*strata-photos/);
  assert.throws(
    () => planCleanup({ stack: 'strata-x', region: 'r', outputs: {} }),
    /refusing to guess/,
  );
});

test('dry run is the default and runs no commands', () => {
  const args = parseArgs(['--stack', 'strata-x', '--region', 'ap-southeast-2']);
  let calls = 0;
  const result = runCleanup({ args, outputs: OUTPUTS, run: () => { calls += 1; } });
  assert.equal(result.dryRun, true);
  assert.equal(calls, 0);
  assert.match(result.lines[0], /DRY RUN/);
});

test('a mismatched confirmation still deletes nothing', () => {
  const args = parseArgs(['--stack', 'strata-x', '--region', 'ap-southeast-2',
    '--confirm-delete', 'strata-y']);
  let calls = 0;
  const result = runCleanup({ args, outputs: OUTPUTS, run: () => { calls += 1; } });
  assert.equal(result.dryRun, true);
  assert.equal(calls, 0);
});

test('confirmed cleanup empties versions, then deletes in plan order', () => {
  const args = parseArgs(['--stack', 'strata-x', '--region', 'ap-southeast-2',
    '--confirm-delete', 'strata-x']);
  const commands = [];
  let listings = 0;
  const run = (command) => {
    commands.push(command.join(' '));
    if (command[1] === 'list-object-versions') {
      listings += 1;
      return JSON.stringify(listings === 1
        ? { Versions: [{ Key: 'a.jpg', VersionId: 'v1' }],
            DeleteMarkers: [{ Key: 'b.jpg', VersionId: 'v2' }] }
        : {});
    }
    return '';
  };
  const result = runCleanup({ args, outputs: OUTPUTS, run });
  assert.equal(result.dryRun, false);
  assert.match(commands[1], /delete-objects/);
  assert.ok(commands.findIndex((c) => /delete-stack/.test(c)) >
    commands.findIndex((c) => /delete-objects/.test(c)));
  assert.match(commands[commands.length - 1], /delete-bucket/);
});

test('delete batches cap at the 1000-object API limit', () => {
  const versions = Array.from({ length: 2500 }, (_, i) => ({
    Key: `k${i}`, VersionId: 'v',
  }));
  const batches = deleteBatches({ Versions: versions });
  assert.deepEqual(batches.map((b) => b.length), [1000, 1000, 500]);
  assert.deepEqual(deleteBatches({}), []);
});

test('runbook covers deploy, alarms, retention, cost and teardown', () => {
  const runbook = fs.readFileSync(
    path.join(__dirname, '..', 'OPERATIONS.md'), 'utf8');
  for (const heading of ['First-deploy checklist', 'When an alarm fires',
    'Retention', 'Cost model', 'Teardown', 'Secret rotation']) {
    assert.match(runbook, new RegExp(heading), heading);
  }
  assert.match(runbook, /not been deployed/i);
});
