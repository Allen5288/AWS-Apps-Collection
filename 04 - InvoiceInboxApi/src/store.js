'use strict';

const { allowedFrom, applyTransition, encodeCursor } = require('./invoices');

// Storage seam. The handler only knows these four operations:
//   createInvoice(record)      atomic invoice + duplicate guard (Day 1)
//   listInvoices(query)        one page of a firm's invoices (Day 2)
//   getInvoice(firmId, id)     one record, or null (Day 2)
//   transitionInvoice(move)    guarded status move (Day 2)
//   applyVerification(move)    landed-file verdict, only from received (Day 3)
//   applyExtraction(move)      extraction verdict, only from processing,
//                              once per invoice (Day 4)
// Two implementations: in-memory for tests, DynamoDB for the deployed
// stack. The in-memory one deliberately mirrors the DynamoDB paging
// semantics (evaluate `limit` records in key order, then apply the status
// filter) so tests prove the contract callers will actually see.

function clone(record) {
  return record ? JSON.parse(JSON.stringify(record)) : record;
}

function createMemoryStore() {
  const byId = new Map();
  const byFingerprint = new Map();
  return {
    async createInvoice(record) {
      const guardKey = `${record.firmId}|${record.duplicateFingerprint}`;
      const existing = byFingerprint.get(guardKey);
      if (existing) return { created: false, existingInvoiceId: existing };
      byFingerprint.set(guardKey, record.invoiceId);
      byId.set(record.invoiceId, clone(record));
      return { created: true };
    },

    async listInvoices({ firmId, status, limit, after }) {
      // Key order, matching the DynamoDB sort key (INVOICE#<invoiceId>):
      // stable across pages, but not chronological — a received-at index
      // is a later design decision, not something to fake here.
      const firmRecords = [...byId.values()]
        .filter((record) => record.firmId === firmId)
        .sort((a, b) => (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0));
      const start = after ? firmRecords.findIndex((r) => r.invoiceId > after) : 0;
      const evaluated = start === -1 ? [] : firmRecords.slice(start, start + limit);
      const hasMore = start !== -1 && start + evaluated.length < firmRecords.length;
      const items = evaluated.filter((record) => !status || record.status === status);
      return {
        items: items.map(clone),
        nextCursor: hasMore ? encodeCursor(evaluated[evaluated.length - 1].invoiceId) : null,
      };
    },

    async getInvoice(firmId, invoiceId) {
      const record = byId.get(invoiceId);
      // Another firm's invoice reads as missing, never as forbidden.
      if (!record || record.firmId !== firmId) return null;
      return clone(record);
    },

    async transitionInvoice({ firmId, invoiceId, to, at, actor, reason }) {
      const record = byId.get(invoiceId);
      if (!record || record.firmId !== firmId) return { updated: false, reason: 'not_found' };
      if (!allowedFrom(to).includes(record.status)) {
        return { updated: false, reason: 'conflict', currentStatus: record.status };
      }
      const updated = applyTransition(record, { to, at, actor, reason });
      byId.set(invoiceId, updated);
      return { updated: true, record: clone(updated) };
    },

    async applyVerification({ firmId, invoiceId, to, at, actor, reason, verification }) {
      const record = byId.get(invoiceId);
      if (!record || record.firmId !== firmId) return { updated: false, reason: 'not_found' };
      // Same object version re-delivered: already decided, change
      // nothing and append no second history entry.
      if (record.verification && record.verification.landedId === verification.landedId) {
        return { updated: false, reason: 'duplicate', currentStatus: record.status };
      }
      // Only a still-`received` invoice can be verified into its next
      // status; a reviewer (or an earlier file version) got there first.
      if (record.status !== 'received') {
        return { updated: false, reason: 'conflict', currentStatus: record.status };
      }
      const updated = {
        ...applyTransition(record, { to, at, actor, reason }),
        verification,
      };
      byId.set(invoiceId, updated);
      return { updated: true, record: clone(updated) };
    },

    async applyExtraction({ firmId, invoiceId, at, extraction }) {
      const record = byId.get(invoiceId);
      if (!record || record.firmId !== firmId) return { updated: false, reason: 'not_found' };
      // First extraction wins: a re-delivered job must not overwrite
      // the verdict a reviewer may already be looking at.
      if (record.extraction) {
        return { updated: false, reason: 'duplicate', currentStatus: record.status };
      }
      // Only a still-`processing` invoice takes an extraction verdict;
      // a reviewer who approved/rejected during extraction wins.
      if (record.status !== 'processing') {
        return { updated: false, reason: 'conflict', currentStatus: record.status };
      }
      // Not a status move, so no history entry — the extraction object
      // carries its own time, provider and per-field checks.
      const updated = { ...record, extraction, updatedAt: at };
      byId.set(invoiceId, updated);
      return { updated: true, record: clone(updated) };
    },

    // Test/inspection helper; not used by the handler.
    get(invoiceId) {
      return clone(byId.get(invoiceId) || null);
    },
  };
}

// DynamoDB layout (single table, on-demand):
//   pk = FIRM#<firmId>   sk = INVOICE#<invoiceId>   the invoice record
//   pk = FIRM#<firmId>   sk = DUP#<fingerprint>     duplicate guard item
// Day 1 writes both items in one TransactWriteItems with
// attribute_not_exists conditions, so the database — not application
// timing — decides which of two simultaneous uploads was first. Day 2
// reads stay inside one firm's partition (Query, never Scan) and the
// status move is a conditional UpdateItem, so the guard holds under
// concurrent reviewers. The AWS SDK v3 bundled with the Lambda runtime is
// required lazily so local tests need no `npm install`.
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

  function stripKeys(item) {
    if (!item) return null;
    const { pk, sk, ...record } = item;
    return record;
  }

  async function getInvoice(firmId, invoiceId) {
    const { client: doc, commands: lib } = load();
    const result = await doc.send(
      new lib.GetCommand({
        TableName: tableName,
        Key: { pk: `FIRM#${firmId}`, sk: `INVOICE#${invoiceId}` },
      })
    );
    return stripKeys(result.Item);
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

    async listInvoices({ firmId, status, limit, after }) {
      const { client: doc, commands: lib } = load();
      const pk = `FIRM#${firmId}`;
      // Limit is evaluated before the status filter in DynamoDB, so a
      // filtered page can be short — or empty — while LastEvaluatedKey
      // says more remain. That is the documented contract; looping on
      // nextCursor is the caller's job, hiding it here would mean
      // unbounded reads inside one request.
      const params = {
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': pk, ':prefix': 'INVOICE#' },
        Limit: limit,
      };
      if (status) {
        params.FilterExpression = '#status = :status';
        params.ExpressionAttributeNames = { '#status': 'status' };
        params.ExpressionAttributeValues[':status'] = status;
      }
      if (after) {
        params.ExclusiveStartKey = { pk, sk: `INVOICE#${after}` };
      }
      const result = await doc.send(new lib.QueryCommand(params));
      const lastKey = result.LastEvaluatedKey;
      return {
        items: (result.Items || []).map(stripKeys),
        nextCursor: lastKey ? encodeCursor(lastKey.sk.slice('INVOICE#'.length)) : null,
      };
    },

    getInvoice,

    async transitionInvoice({ firmId, invoiceId, to, at, actor, reason }) {
      const { client: doc, commands: lib } = load();
      const from = allowedFrom(to);
      // No status can move to `received`, so the condition list is never
      // empty in a way that matters: an empty list means every current
      // status conflicts, which the read-back below reports as a 409.
      const placeholders = from.map((_, i) => `:from${i}`);
      try {
        const result = await doc.send(
          new lib.UpdateCommand({
            TableName: tableName,
            Key: { pk: `FIRM#${firmId}`, sk: `INVOICE#${invoiceId}` },
            UpdateExpression:
              'SET #status = :to, updatedAt = :at, ' +
              'statusHistory = list_append(if_not_exists(statusHistory, :empty), :entry)',
            ConditionExpression:
              from.length > 0
                ? `attribute_exists(pk) AND #status IN (${placeholders.join(', ')})`
                : 'attribute_exists(pk) AND #status = :never',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':to': to,
              ':at': at,
              ':empty': [],
              ':entry': [{ to, at, actor: actor || null, reason: reason || null }],
              ...(from.length > 0
                ? Object.fromEntries(from.map((status, i) => [`:from${i}`, status]))
                : { ':never': '__no_status_moves_here__' }),
            },
            ReturnValues: 'ALL_NEW',
          })
        );
        return { updated: true, record: stripKeys(result.Attributes) };
      } catch (err) {
        if (err && err.name === 'ConditionalCheckFailedException') {
          // One read-back separates "no such invoice (for this firm)"
          // from "exists, but not in a status that can move there".
          const current = await getInvoice(firmId, invoiceId);
          if (!current) return { updated: false, reason: 'not_found' };
          return { updated: false, reason: 'conflict', currentStatus: current.status };
        }
        throw err;
      }
    },

    async applyVerification({ firmId, invoiceId, to, at, actor, reason, verification }) {
      const { client: doc, commands: lib } = load();
      try {
        // Conditional on still being `received`: the processor and a
        // human reviewer racing the same invoice cannot both move it,
        // and a re-delivered event for an already-decided invoice
        // cannot append a second history entry.
        const result = await doc.send(
          new lib.UpdateCommand({
            TableName: tableName,
            Key: { pk: `FIRM#${firmId}`, sk: `INVOICE#${invoiceId}` },
            UpdateExpression:
              'SET #status = :to, updatedAt = :at, verification = :verification, ' +
              'statusHistory = list_append(if_not_exists(statusHistory, :empty), :entry)',
            ConditionExpression: 'attribute_exists(pk) AND #status = :received',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':to': to,
              ':at': at,
              ':verification': verification,
              ':empty': [],
              ':entry': [{ to, at, actor: actor || null, reason: reason || null }],
              ':received': 'received',
            },
            ReturnValues: 'ALL_NEW',
          })
        );
        return { updated: true, record: stripKeys(result.Attributes) };
      } catch (err) {
        if (err && err.name === 'ConditionalCheckFailedException') {
          const current = await getInvoice(firmId, invoiceId);
          if (!current) return { updated: false, reason: 'not_found' };
          if (
            current.verification &&
            current.verification.landedId === verification.landedId
          ) {
            return { updated: false, reason: 'duplicate', currentStatus: current.status };
          }
          return { updated: false, reason: 'conflict', currentStatus: current.status };
        }
        throw err;
      }
    },

    async applyExtraction({ firmId, invoiceId, at, extraction }) {
      const { client: doc, commands: lib } = load();
      try {
        // Conditional on still being `processing` with no extraction
        // yet: SQS re-delivery cannot overwrite the first verdict, and
        // a reviewer moving the invoice during extraction wins.
        const result = await doc.send(
          new lib.UpdateCommand({
            TableName: tableName,
            Key: { pk: `FIRM#${firmId}`, sk: `INVOICE#${invoiceId}` },
            UpdateExpression: 'SET extraction = :extraction, updatedAt = :at',
            ConditionExpression:
              'attribute_exists(pk) AND #status = :processing AND attribute_not_exists(extraction)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':extraction': extraction,
              ':at': at,
              ':processing': 'processing',
            },
            ReturnValues: 'ALL_NEW',
          })
        );
        return { updated: true, record: stripKeys(result.Attributes) };
      } catch (err) {
        if (err && err.name === 'ConditionalCheckFailedException') {
          const current = await getInvoice(firmId, invoiceId);
          if (!current) return { updated: false, reason: 'not_found' };
          if (current.extraction) {
            return { updated: false, reason: 'duplicate', currentStatus: current.status };
          }
          return { updated: false, reason: 'conflict', currentStatus: current.status };
        }
        throw err;
      }
    },
  };
}

module.exports = { createDynamoStore, createMemoryStore };
