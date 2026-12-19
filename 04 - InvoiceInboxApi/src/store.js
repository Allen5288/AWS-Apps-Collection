'use strict';

// Storage seam. The handler only knows `createInvoice(record)`, which must
// be atomic: either the invoice and its duplicate guard land together, or
// neither does and the caller learns which invoice already exists. Two
// implementations: in-memory for tests, DynamoDB for the deployed stack.

function createMemoryStore() {
  const byId = new Map();
  const byFingerprint = new Map();
  return {
    async createInvoice(record) {
      const guardKey = `${record.firmId}|${record.duplicateFingerprint}`;
      const existing = byFingerprint.get(guardKey);
      if (existing) return { created: false, existingInvoiceId: existing };
      byFingerprint.set(guardKey, record.invoiceId);
      byId.set(record.invoiceId, record);
      return { created: true };
    },
    // Test/inspection helper; not used by the handler.
    get(invoiceId) {
      return byId.get(invoiceId) || null;
    },
  };
}

// DynamoDB layout (single table, on-demand):
//   pk = FIRM#<firmId>   sk = INVOICE#<invoiceId>   the invoice record
//   pk = FIRM#<firmId>   sk = DUP#<fingerprint>     duplicate guard item
// Both items are written in one TransactWriteItems with
// attribute_not_exists conditions, so the database — not application
// timing — decides which of two simultaneous uploads was first. The AWS
// SDK v3 bundled with the Lambda runtime is required lazily so local tests
// need no `npm install`.
function createDynamoStore(tableName) {
  if (!tableName) throw new Error('INVOICES_TABLE is not configured');
  let client;
  let commands;
  function load() {
    if (!client) {
      const dynamo = require('@aws-sdk/client-dynamodb');
      const lib = require('@aws-sdk/lib-dynamodb');
      client = lib.DynamoDBDocumentClient.from(new dynamo.DynamoDBClient({}));
      commands = lib;
    }
    return { client, commands };
  }

  return {
    async createInvoice(record) {
      const { client: doc, commands: lib } = load();
      const pk = `FIRM#${record.firmId}`;
      try {
        await doc.send(
          new lib.TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: { pk, sk: `INVOICE#${record.invoiceId}`, ...record },
                  ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    pk,
                    sk: `DUP#${record.duplicateFingerprint}`,
                    invoiceId: record.invoiceId,
                    createdAt: record.receivedAt,
                  },
                  ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
                },
              },
            ],
          })
        );
        return { created: true };
      } catch (err) {
        if (err && err.name === 'TransactionCanceledException') {
          const guard = await doc.send(
            new lib.GetCommand({
              TableName: tableName,
              Key: { pk, sk: `DUP#${record.duplicateFingerprint}` },
            })
          );
          if (guard.Item) return { created: false, existingInvoiceId: guard.Item.invoiceId };
        }
        throw err;
      }
    },
  };
}

module.exports = { createDynamoStore, createMemoryStore };
