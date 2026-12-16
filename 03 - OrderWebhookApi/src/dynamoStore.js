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

    // Day 3: pending -> enqueued, conditional so a concurrent retry
    // (or the consumer racing ahead to 'notified') is never wound
    // back. attribute_exists(pk) matters: UpdateItem on a missing key
    // would otherwise create a stub item. A missing
    // notificationStatus is a pre-Day-3 order and counts as pending.
    async markNotificationEnqueued(pk, sk, atIso) {
      try {
        await doc.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk, sk },
            UpdateExpression:
              'SET notificationStatus = :enqueued, notificationEnqueuedAt = :at',
            ConditionExpression:
              'attribute_exists(pk) AND ' +
              '(attribute_not_exists(notificationStatus) OR notificationStatus = :pending)',
            ExpressionAttributeValues: {
              ':enqueued': 'enqueued',
              ':pending': 'pending',
              ':at': atIso,
            },
          })
        );
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    // Day 3 consumer mark. Returns 'notified', 'already-notified' or
    // 'not-found' (see notifyHandler.js for how each is handled). The
    // update is conditional on not already being notified, so two
    // deliveries of the same SQS message cannot both claim the mark
    // or move kitchenNotifiedAt.
    async markKitchenNotified(pk, sk, atIso) {
      const existing = await this.get(pk, sk);
      if (!existing) return 'not-found';
      if (existing.notificationStatus === 'notified') return 'already-notified';
      try {
        await doc.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk, sk },
            UpdateExpression:
              'SET notificationStatus = :notified, kitchenNotifiedAt = :at',
            ConditionExpression:
              'attribute_exists(pk) AND ' +
              '(attribute_not_exists(notificationStatus) OR notificationStatus <> :notified)',
            ExpressionAttributeValues: { ':notified': 'notified', ':at': atIso },
          })
        );
        return 'notified';
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
        // Lost a race with a duplicate delivery: confirm, don't guess.
        const after = await this.get(pk, sk);
        if (!after) return 'not-found';
        if (after.notificationStatus === 'notified') return 'already-notified';
        throw err;
      }
    },
  };
}

module.exports = { createDynamoStore };
