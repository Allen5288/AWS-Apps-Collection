'use strict';

// Extraction seam for the Day 4 worker: read the invoice fields off the
// landed file. The worker only knows this contract:
//
//   extract({ bucket, key }) -> { provider, fields }
//   fields: { supplierName: { text, confidence }, invoiceNumber: {...},
//             issueDate, dueDate, amount, gst, ... }   (raw printed text)
//
// Tests inject a fake with that shape; the deployed implementation calls
// Amazon Textract AnalyzeExpense with the object in place in S3, so
// invoice bytes still never enter Lambda. The SDK is required lazily
// (bundled with the Lambda runtime) so local tests need no install.
//
// Honest limits of the synchronous AnalyzeExpense call: it reads one
// document synchronously, so a multi-page PDF needs the asynchronous
// StartExpenseAnalysis flow with a completion notification — that is a
// later design, not faked here. The summary-field types mapped below
// are the ones this case reconciles; anything else Textract returns is
// ignored rather than stored.

const SUMMARY_FIELD_MAP = {
  VENDOR_NAME: 'supplierName',
  INVOICE_RECEIPT_ID: 'invoiceNumber',
  INVOICE_RECEIPT_DATE: 'issueDate',
  DUE_DATE: 'dueDate',
  TOTAL: 'amount',
  TAX: 'gst',
};

/**
 * Map an AnalyzeExpense response to the seam contract. When the same
 * field type appears more than once (multiple expense documents), the
 * highest-confidence reading wins — a faint duplicate must not overwrite
 * a clear one. Confidence arrives 0-100 and is normalised to 0-1.
 */
function fieldsFromExpenseResponse(response) {
  const fields = {};
  const documents = (response && response.ExpenseDocuments) || [];
  for (const document of documents) {
    for (const summary of document.SummaryFields || []) {
      const name = summary.Type && SUMMARY_FIELD_MAP[summary.Type.Text];
      const detection = summary.ValueDetection;
      if (!name || !detection || typeof detection.Text !== 'string') continue;
      const text = detection.Text.trim();
      if (text === '') continue;
      const confidence =
        typeof detection.Confidence === 'number' ? detection.Confidence / 100 : null;
      const existing = fields[name];
      if (!existing || (confidence ?? 0) > (existing.confidence ?? 0)) {
        fields[name] = { text, confidence };
      }
    }
  }
  return fields;
}

function createTextractExtractor() {
  let textract;
  function load() {
    if (!textract) textract = require('@aws-sdk/client-textract');
    return textract;
  }

  return {
    async extract({ bucket, key }) {
      const sdk = load();
      const client = new sdk.TextractClient({});
      // Textract reads the object from S3 under this function's role,
      // which is why the worker policy carries s3:GetObject on firms/*
      // alongside textract:AnalyzeExpense.
      const response = await client.send(
        new sdk.AnalyzeExpenseCommand({
          Document: { S3Object: { Bucket: bucket, Name: key } },
        })
      );
      return { provider: 'textract-analyze-expense', fields: fieldsFromExpenseResponse(response) };
    },
  };
}

module.exports = { createTextractExtractor, fieldsFromExpenseResponse };
