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
  const { DynamoDBDocumentClient, PutCommand, GetCommand } = require('@aws-sdk/lib-dynamodb');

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
  };
}

module.exports = { createDynamoStore };
