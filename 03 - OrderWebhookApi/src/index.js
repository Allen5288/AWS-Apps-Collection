'use strict';

const { createHandler } = require('./handler');
const { createReadHandler } = require('./readHandler');
const { createDynamoStore } = require('./dynamoStore');

// Built once per execution environment and reused across warm invocations.
let cachedHandlers;

exports.handler = async (event) => {
  if (!cachedHandlers) {
    const deps = {
      store: createDynamoStore(process.env.ORDERS_TABLE),
      webhookSecret: process.env.WEBHOOK_SECRET,
    };
    cachedHandlers = { write: createHandler(deps), read: createReadHandler(deps) };
  }
  // One function, two handlers: intake writes, everything else reads
  // or moves status. Routing on method keeps each handler testable
  // against its own store contract.
  const method = event.requestContext?.http?.method || event.httpMethod || '';
  return method === 'POST' ? cachedHandlers.write(event) : cachedHandlers.read(event);
};
