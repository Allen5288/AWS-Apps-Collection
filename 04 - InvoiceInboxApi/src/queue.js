'use strict';

// Enqueue seam for Day 4 extraction jobs. Verification (Day 3) and
// extraction are separate steps with separate failure modes — a slow or
// failing extraction must not hold up, or roll back, the landed-file
// verdict — so the processor hands verified invoices to an SQS queue and
// the worker (src/worker.js) drains it with its own retries and a
// dead-letter queue. The message names the invoice and the exact landed
// object version that was verified; the worker refuses anything else.
//
// The SDK is required lazily (bundled with the Lambda runtime) so tests
// inject a fake queue and never touch AWS.

function createSqsQueue(queueUrl) {
  if (!queueUrl) throw new Error('EXTRACTION_QUEUE_URL is not configured');
  let sqs;
  function load() {
    if (!sqs) sqs = require('@aws-sdk/client-sqs');
    return sqs;
  }

  return {
    async enqueue(job) {
      const sdk = load();
      const client = new sdk.SQSClient({});
      await client.send(
        new sdk.SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(job),
        })
      );
    },
  };
}

module.exports = { createSqsQueue };
