'use strict';

const { createNotifyHandler } = require('./notifyHandler');
const { createDynamoStore } = require('./dynamoStore');

// Separate entry point from index.js: the consumer is triggered by SQS,
// needs no webhook secret, and its function policy in template.yaml
// grants only GetItem/UpdateItem on the orders table (plus the queue
// poller permissions SAM adds for the SQS event). Built once per
// execution environment and reused across warm invocations.
let cachedHandler;

exports.handler = async (event) => {
  if (!cachedHandler) {
    cachedHandler = createNotifyHandler({
      store: createDynamoStore(process.env.ORDERS_TABLE),
    });
  }
  return cachedHandler(event);
};
