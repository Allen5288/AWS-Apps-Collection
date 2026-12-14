'use strict';

const { createHandler } = require('./handler');
const { createDynamoStore } = require('./dynamoStore');

// Built once per execution environment and reused across warm invocations.
let cachedHandler;

exports.handler = async (event) => {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: createDynamoStore(process.env.ORDERS_TABLE),
      webhookSecret: process.env.WEBHOOK_SECRET,
    });
  }
  return cachedHandler(event);
};
