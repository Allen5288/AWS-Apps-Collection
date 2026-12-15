'use strict';

/**
 * DynamoDB-backed store. The AWS SDK for JavaScript v3 is bundled with the
 * nodejs20.x Lambda runtime, so it is required lazily here: local tests never
 * load this file's SDK path and need no `npm install`, while the deployed
 * function uses the runtime copy. Nothing is bundled or vendored.
 */
function createDynamoStore(tableName) {
  if (!tableName) throw new Error('ORDERS_TABLE environment variable is not set');

  // eslint-disable-next-line global-require
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  // eslint-disable-next-line global-require
  const { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand, UpdateCommand } =
    require('@aws-sdk/lib-dynamodb');

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });

  return {
    async putIfAbsent(item) {
      try {
        await doc.send(
          new PutCommand({
            TableName: tableName,
            Item: item,
            // The idempotency guard: write only if this (pk, sk) is new.
            ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
          })
        );
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    async get(pk, sk) {
      const result = await doc.send(
        new GetCommand({ TableName: tableName, Key: { pk, sk }, ConsistentRead: true })
      );
      return result.Item || null;
    },

    // Day 2: every order in one shop's partition. Query pages at 1 MB,
    // so follow LastEvaluatedKey until the partition is exhausted; a
    // single shop's orders are far below that, and the handler sorts
    // by receivedAt because the sort key cannot.
    async listByShop(pk) {
      const items = [];
      let startKey;
      do {
        const result = await doc.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'pk = :pk',
            ExpressionAttributeValues: { ':pk': pk },
            ExclusiveStartKey: startKey,
          })
        );
        items.push(...(result.Items || []));
        startKey = result.LastEvaluatedKey;
      } while (startKey);
      return items;
    },

    // Conditional on the status we read: if another screen moved the
    // order first, the condition fails and we return null instead of
    // overwriting their move. `status` is a DynamoDB reserved word,
    // hence the #status alias.
    async updateStatus(pk, sk, from, to, atIso) {
      try {
        const result = await doc.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk, sk },
            UpdateExpression: 'SET #status = :to, statusUpdatedAt = :at',
            ConditionExpression: '#status = :from',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':from': from, ':to': to, ':at': atIso },
            ReturnValues: 'ALL_NEW',
          })
        );
        return result.Attributes || null;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return null;
        throw err;
      }
    },
  };
}

module.exports = { createDynamoStore };
