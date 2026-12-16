'use strict';

/**
 * Kitchen notification message (Day 3).
 *
 * Deliberately minimal: ids the consumer needs to mark the order, plus
 * enough for a kitchen screen to show a summary without another read.
 * No customer name and no line-item detail in the queue — the order in
 * DynamoDB stays the source of truth, and a queue message that leaks
 * into a log or the DLQ carries no personal data.
 */
function buildKitchenMessage(item) {
  return {
    type: 'order.received',
    version: 1,
    shopId: item.shopId,
    orderId: item.orderId,
    status: item.status,
    currency: item.currency,
    totalCents: item.totalCents,
    lineItemCount: Array.isArray(item.items) ? item.items.length : 0,
    receivedAt: item.receivedAt,
  };
}

/**
 * SQS-backed notifier. Like dynamoStore.js, the AWS SDK v3 bundled with
 * the nodejs20.x runtime is required lazily, so local tests inject a
 * fake with the same contract and need no install:
 *
 *   notifier.publish(item) -> resolves once SQS accepts the message,
 *                             rejects on any send failure
 */
function createSqsNotifier(queueUrl) {
  if (!queueUrl) throw new Error('KITCHEN_QUEUE_URL environment variable is not set');

  // eslint-disable-next-line global-require
  const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
  const sqs = new SQSClient({});

  return {
    async publish(item) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(buildKitchenMessage(item)),
          MessageAttributes: {
            type: { DataType: 'String', StringValue: 'order.received' },
          },
        })
      );
    },
  };
}

module.exports = { buildKitchenMessage, createSqsNotifier };
