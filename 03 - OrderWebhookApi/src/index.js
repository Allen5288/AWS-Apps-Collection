'use strict';

const { createHandler } = require('./handler');
const { createReadHandler } = require('./readHandler');
const { createDynamoStore } = require('./dynamoStore');
const { createSqsNotifier } = require('./notifier');

// Built once per execution environment and reused across warm invocations.
let cachedHandlers;

exports.handler = async (event) => {
  if (!cachedHandlers) {
    const store = createDynamoStore(process.env.ORDERS_TABLE);
    cachedHandlers = {
      // Day 3: intake also publishes the kitchen notification. A
      // missing KITCHEN_QUEUE_URL throws here at cold start rather
      // than silently accepting orders nobody is told about.
      write: createHandler({
        store,
        webhookSecret: process.env.WEBHOOK_SECRET,
        notifier: createSqsNotifier(process.env.KITCHEN_QUEUE_URL),
      }),
      read: createReadHandler({ store, webhookSecret: process.env.WEBHOOK_SECRET }),
    };
  }
  // One function, two handlers: intake writes, everything else reads
  // or moves status. Routing on method keeps each handler testable
  // against its own store contract.
  const method = event.requestContext?.http?.method || event.httpMethod || '';
  return method === 'POST' ? cachedHandlers.write(event) : cachedHandlers.read(event);
};
