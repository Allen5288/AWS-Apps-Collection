'use strict';

const { createHandler } = require('./handler');
const { createProcessor } = require('./processor');
const { createDynamoStore } = require('./store');
const { createS3Uploader } = require('./uploader');
const { createS3Inspector } = require('./inspector');
const { createWorker } = require('./worker');
const { createTextractExtractor } = require('./extractor');
const { createSqsQueue } = require('./queue');

// Built once per execution environment and reused across warm invocations.
// A missing table/bucket name throws at cold start rather than silently
// accepting invoices that go nowhere. Two entry points share the store:
// `handler` is the HTTP API function, `processor` (Day 3) is the S3
// landed-file verification function. They are separate Lambda functions
// in the template with separate policies — the processor can head
// objects under firms/*, the HTTP function cannot read invoice files,
// and the processor never sees the inbox secret. Day 4 adds a third:
// `worker` drains the extraction queue the processor feeds after a file
// verifies, reads the fields off the file and reconciles them with the
// declared metadata. It is the only function that may call Textract.
let cachedStore;
let cachedHandler;
let cachedProcessor;
let cachedWorker;

function store() {
  if (!cachedStore) cachedStore = createDynamoStore(process.env.INVOICES_TABLE);
  return cachedStore;
}

exports.handler = async (event) => {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: store(),
      uploader: createS3Uploader(process.env.INVOICE_BUCKET),
      inboxSecret: process.env.INBOX_SECRET,
    });
  }
  return cachedHandler(event);
};

exports.processor = async (event) => {
  if (!cachedProcessor) {
    cachedProcessor = createProcessor({
      store: store(),
      inspector: createS3Inspector(process.env.INVOICE_BUCKET),
      bucketName: process.env.INVOICE_BUCKET,
      queue: createSqsQueue(process.env.EXTRACTION_QUEUE_URL),
    });
  }
  return cachedProcessor(event);
};

exports.worker = async (event) => {
  if (!cachedWorker) {
    cachedWorker = createWorker({
      store: store(),
      extractor: createTextractExtractor(),
      bucketName: process.env.INVOICE_BUCKET,
    });
  }
  return cachedWorker(event);
};
