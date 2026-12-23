'use strict';

// Day 5 cleanup: report (and, only when explicitly told, remove) the
// two record shapes src/operations.js calls delete-candidates —
// abandoned upload slots and rejected invoices past the dispute
// window. Approved and in-flight invoices are never touched.
//
// Dry-run is the default and needs no credentials beyond read access
// to list records. Deleting requires BOTH --apply and the table/bucket
// named in the environment, so it cannot happen by accident:
//
//   INVOICES_TABLE=... INVOICE_BUCKET=... node scripts/cleanup.js
//   INVOICES_TABLE=... INVOICE_BUCKET=... node scripts/cleanup.js --apply
//
// This runs with the operator's own credentials, not a Lambda role:
// none of the three functions has Scan or Delete, on purpose. The
// deletion order matters — object versions first, then the record and
// its duplicate guard in one transaction — so a failure midway leaves
// a record pointing at a missing file (visible, retryable) rather
// than a file nobody can find. Not run against a real account yet;
// the planning and ordering logic is tested with fakes.

const { planCleanup } = require('../src/operations');

function parseArgs(argv) {
  const args = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') args.apply = true;
    else throw new Error(`unknown argument: ${arg} (only --apply is supported)`);
  }
  return args;
}

/**
 * Run one cleanup pass against injected seams:
 *   listRecords()          -> all invoice records (guard items excluded)
 *   deleteObjectVersions(record) -> remove every version of its file
 *   deleteRecordAndGuard(record) -> transact-delete record + dup guard
 *   log(line)
 * Without apply, nothing is deleted and the plan is only reported.
 */
async function runCleanup({ listRecords, deleteObjectVersions, deleteRecordAndGuard, log }, { apply = false, now = new Date() } = {}) {
  const records = await listRecords();
  const plan = planCleanup(records, now);
  log(`scanned ${records.length} invoice records`);
  for (const entry of plan.attention) {
    log(`ATTENTION ${entry.record.firmId}/${entry.record.invoiceId} (${entry.record.status}): ${entry.reason}`);
  }
  for (const entry of plan.deleteCandidates) {
    log(`${apply ? 'DELETE' : 'WOULD DELETE'} ${entry.record.firmId}/${entry.record.invoiceId} (${entry.record.status}): ${entry.reason}`);
  }
  log(`keep: ${plan.keep.length}, attention: ${plan.attention.length}, delete-candidates: ${plan.deleteCandidates.length}`);

  let deleted = 0;
  if (apply) {
    for (const entry of plan.deleteCandidates) {
      // Rejected invoices have a landed file; abandoned slots should
      // not, but deleting versions of a key that never landed is a
      // no-op, and it also clears a stray late PUT under that key.
      await deleteObjectVersions(entry.record);
      await deleteRecordAndGuard(entry.record);
      deleted += 1;
    }
    log(`deleted ${deleted} records`);
  } else if (plan.deleteCandidates.length > 0) {
    log('dry-run: nothing deleted. Re-run with --apply to delete the candidates above.');
  }
  return { plan, deleted };
}

// ------------------------------------------------- real AWS wiring
// Lazily required, like the rest of the case: tests never load the SDK.
function awsSeams({ table, bucket }) {
  const { DynamoDBClient, ScanCommand, TransactWriteItemsCommand } = require('@aws-sdk/client-dynamodb');
  const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
  const { S3Client, ListObjectVersionsCommand, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
  const dynamo = new DynamoDBClient({});
  const s3 = new S3Client({});

  return {
    async listRecords() {
      const records = [];
      let startKey;
      do {
        const page = await dynamo.send(new ScanCommand({
          TableName: table,
          ExclusiveStartKey: startKey,
        }));
        for (const item of page.Items || []) {
          const record = unmarshall(item);
          // Guard items share the partition; only invoice items count.
          if (typeof record.sk === 'string' && record.sk.startsWith('INVOICE#')) {
            records.push(record);
          }
        }
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      return records;
    },
    async deleteObjectVersions(record) {
      if (!record.objectKey) return;
      let keyMarker;
      let versionMarker;
      do {
        const page = await s3.send(new ListObjectVersionsCommand({
          Bucket: bucket,
          Prefix: record.objectKey,
          KeyMarker: keyMarker,
          VersionIdMarker: versionMarker,
        }));
        const objects = [...(page.Versions || []), ...(page.DeleteMarkers || [])]
          .filter((v) => v.Key === record.objectKey)
          .map((v) => ({ Key: v.Key, VersionId: v.VersionId }));
        if (objects.length > 0) {
          await s3.send(new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: objects, Quiet: true },
          }));
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
        versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
      } while (keyMarker);
    },
    async deleteRecordAndGuard(record) {
      const transactItems = [{
        Delete: {
          TableName: table,
          Key: marshall({ pk: record.pk, sk: record.sk }),
          // Only delete the record we planned on: if its status moved
          // since the scan, the transaction fails and nothing is lost.
          ConditionExpression: '#status = :status AND updatedAt = :updatedAt',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: marshall({
            ':status': record.status,
            ':updatedAt': record.updatedAt,
          }),
        },
      }];
      if (record.duplicateFingerprint) {
        transactItems.push({
          Delete: {
            TableName: table,
            Key: marshall({ pk: record.pk, sk: `DUP#${record.duplicateFingerprint}` }),
          },
        });
      }
      await dynamo.send(new TransactWriteItemsCommand({ TransactItems: transactItems }));
    },
    log: (line) => console.log(line),
  };
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const { apply } = parseArgs(argv);
  const table = env.INVOICES_TABLE;
  const bucket = env.INVOICE_BUCKET;
  if (!table || !bucket) {
    throw new Error('set INVOICES_TABLE and INVOICE_BUCKET (stack outputs InvoicesTableName / InvoiceBucketName)');
  }
  await runCleanup(awsSeams({ table, bucket }), { apply });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, runCleanup };
