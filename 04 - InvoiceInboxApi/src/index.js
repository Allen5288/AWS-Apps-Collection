'use strict';

const { createHandler } = require('./handler');
const { createDynamoStore } = require('./store');
const { createS3Uploader } = require('./uploader');

// Built once per execution environment and reused across warm invocations.
// A missing table/bucket name throws at cold start rather than silently
// accepting invoices that go nowhere.
let cachedHandler;

exports.handler = async (event) => {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: createDynamoStore(process.env.INVOICES_TABLE),
      uploader: createS3Uploader(process.env.INVOICE_BUCKET),
      inboxSecret: process.env.INBOX_SECRET,
    });
  }
  return cachedHandler(event);
};
