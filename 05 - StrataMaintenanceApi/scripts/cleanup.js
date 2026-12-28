'use strict';

// Day 5: tear the stack down without leaving billable orphans, and
// without deleting anything by accident.
//
//   node scripts/cleanup.js --stack strata-maintenance --region ap-southeast-2
//       Dry run (default): prints the plan, runs nothing.
//   node scripts/cleanup.js --stack strata-maintenance \
//       --region ap-southeast-2 --confirm-delete strata-maintenance
//       Executes. The confirmation must repeat the stack name exactly.
//
// Why a script at all: the table and photo bucket carry
// DeletionPolicy: Retain (they hold resident records and photos of
// people's homes — a stack delete must not silently destroy them),
// and a non-empty versioned bucket cannot be deleted anyway. So
// teardown is ordered: read the stack outputs, empty the bucket
// including every version and delete marker, delete the stack, then
// delete the two retained resources by name. Each step is an AWS CLI
// call, so the operator's own credentials and region are used; the
// functions' least-privilege policies are untouched.

function parseArgs(argv) {
  const args = { stack: null, region: null, confirmDelete: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--stack') args.stack = argv[++i] || null;
    else if (flag === '--region') args.region = argv[++i] || null;
    else if (flag === '--confirm-delete') args.confirmDelete = argv[++i] || null;
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!args.stack) throw new Error('--stack <name> is required');
  if (!args.region) throw new Error('--region <region> is required');
  // A stack name is typed by a human at teardown time; refuse names
  // that cannot be this case, so a copy-paste slip cannot aim the
  // delete at an unrelated stack.
  if (!/strata/i.test(args.stack)) {
    throw new Error(`stack name "${args.stack}" does not look like a strata stack; refusing`);
  }
  return args;
}

// Pure plan: the ordered steps, from the stack outputs. Throws when
// an output is missing — deleting retained resources by guessing a
// name is exactly what this script exists to prevent.
function planCleanup({ stack, region, outputs }) {
  const table = outputs && outputs.TableName;
  const bucket = outputs && outputs.PhotoBucketName;
  if (!table || !bucket) {
    throw new Error('stack outputs must include TableName and PhotoBucketName; refusing to guess');
  }
  return [
    {
      label: `empty photo bucket ${bucket} (all versions + delete markers)`,
      command: ['s3api', 'list-object-versions', '--bucket', bucket,
        '--region', region, '--output', 'json'],
      kind: 'empty-bucket',
      bucket,
    },
    {
      label: `delete stack ${stack} (table and bucket are retained)`,
      command: ['cloudformation', 'delete-stack', '--stack-name', stack,
        '--region', region],
      kind: 'cli',
    },
    {
      label: `wait for stack ${stack} deletion`,
      command: ['cloudformation', 'wait', 'stack-delete-complete',
        '--stack-name', stack, '--region', region],
      kind: 'cli',
    },
    {
      label: `delete retained table ${table}`,
      command: ['dynamodb', 'delete-table', '--table-name', table,
        '--region', region],
      kind: 'cli',
    },
    {
      label: `delete retained bucket ${bucket}`,
      command: ['s3api', 'delete-bucket', '--bucket', bucket,
        '--region', region],
      kind: 'cli',
    },
  ];
}

// Object versions + delete markers from list-object-versions output,
// in the shape delete-objects wants. Batched at 1000, the API limit.
function deleteBatches(listing) {
  const objects = [
    ...((listing && listing.Versions) || []),
    ...((listing && listing.DeleteMarkers) || []),
  ].map((o) => ({ Key: o.Key, VersionId: o.VersionId }));
  const batches = [];
  for (let i = 0; i < objects.length; i += 1000) {
    batches.push(objects.slice(i, i + 1000));
  }
  return batches;
}

function runCleanup({ args, outputs, run }) {
  const plan = planCleanup({ stack: args.stack, region: args.region, outputs });
  const dryRun = args.confirmDelete !== args.stack;
  const lines = plan.map((step, i) => `${i + 1}. ${step.label}`);
  if (dryRun) {
    return {
      dryRun: true,
      lines: [
        'DRY RUN — nothing will be deleted. Re-run with ' +
          `--confirm-delete ${args.stack} to execute.`,
        ...lines,
      ],
    };
  }
  for (const step of plan) {
    if (step.kind === 'empty-bucket') {
      // Repeat until empty: one listing page is capped, and a bucket
      // that still holds a version refuses deletion later.
      for (;;) {
        const listing = JSON.parse(run(step.command));
        const batches = deleteBatches(listing);
        if (batches.length === 0) break;
        for (const batch of batches) {
          run(['s3api', 'delete-objects', '--bucket', step.bucket,
            '--region', args.region, '--delete',
            JSON.stringify({ Objects: batch, Quiet: true })]);
        }
      }
    } else {
      run(step.command);
    }
  }
  return { dryRun: false, lines: ['Deleted:', ...lines] };
}

function main() {
  const { execFileSync } = require('node:child_process');
  const args = parseArgs(process.argv.slice(2));
  const run = (command) => execFileSync('aws', command, { encoding: 'utf8' });
  const described = JSON.parse(run([
    'cloudformation', 'describe-stacks', '--stack-name', args.stack,
    '--region', args.region, '--output', 'json',
  ]));
  const outputs = {};
  for (const output of described.Stacks[0].Outputs || []) {
    outputs[output.OutputKey] = output.OutputValue;
  }
  const result = runCleanup({ args, outputs, run });
  console.log(result.lines.join('\n'));
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`cleanup: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { parseArgs, planCleanup, deleteBatches, runCleanup };
