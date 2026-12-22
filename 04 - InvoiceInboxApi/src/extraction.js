'use strict';

const {
  isValidAbn,
  normaliseInvoiceNumberKey,
  normaliseSupplierKey,
} = require('./invoices');

// Day 4: reconcile what was read off the landed invoice file against the
// metadata declared at upload-slot time. Everything here is pure: the
// extractor seam (src/extractor.js) returns raw text + confidence per
// field, and this module decides whether the two agree.
//
// The point is not to auto-approve. Extraction is a second pair of eyes:
// a match means "the file says what the uploader declared, so a reviewer
// can approve with confidence"; any mismatch, missing required field or
// low-confidence read leaves the invoice in `processing` flagged
// `needs-review` with every disagreement listed. A misread digit must
// never quietly reject a supplier invoice (terminal) or approve one.

const MIN_CONFIDENCE = 0.8;

// Fields the upload slot always declares; extraction must find and agree
// with each of these for a `matched` verdict.
const REQUIRED_FIELDS = ['supplierName', 'invoiceNumber', 'issueDate', 'amountCents'];
// Declared only sometimes. When declared and read, they must agree; when
// the file does not show them, that is noted but does not block a match
// (plenty of real invoices omit a due date, and GST is not always split
// out). Currency is declared always but rarely printed as a code.
const OPTIONAL_FIELDS = ['supplierAbn', 'dueDate', 'gstCents', 'currency'];

/**
 * Parse a printed money amount to integer cents without floats:
 * "$1,210.00", "AUD 1,210.00", "1210.00", "1,210" and "(45.00)" (credit)
 * all parse; anything with more than 2 decimal places or stray text
 * returns null rather than a guess. A leading ISO code is reported as
 * the currency; a bare "$" is not — it does not say which dollars.
 */
function parseMoneyToCents(text) {
  if (typeof text !== 'string') return null;
  let value = text.trim();
  let currency = null;
  const code = value.match(/^(AUD|USD|NZD|EUR|GBP)\s+/i);
  if (code) {
    currency = code[1].toUpperCase();
    value = value.slice(code[0].length).trim();
  }
  let negative = false;
  if (/^\(.*\)$/.test(value)) {
    negative = true;
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/^\$\s*/, '');
  const match = value.match(/^(-?)(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const dollars = Number(match[2].replace(/,/g, ''));
  const cents = Number((match[3] || '0').padEnd(2, '0'));
  const total = dollars * 100 + cents;
  return { cents: match[1] === '-' || negative ? -total : total, currency };
}

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Parse a printed invoice date to YYYY-MM-DD. Australian invoices print
 * day-first ("15/12/2026", "15-12-26"), so slash/dash numeric dates are
 * read day-first and documented as such; ISO and "15 Dec 2026" /
 * "Dec 15, 2026" are unambiguous. Impossible dates (31/02) return null
 * instead of rolling over into the next month.
 */
function parsePrintedDate(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  let year;
  let month;
  let day;
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    [, year, month, day] = match.map(Number);
  } else if ((match = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/))) {
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
    if (year < 100) year += 2000;
  } else if ((match = value.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})$/))) {
    day = Number(match[1]);
    month = MONTHS[match[2].slice(0, 3).toLowerCase()];
    year = Number(match[3]);
  } else if ((match = value.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    month = MONTHS[match[1].slice(0, 3).toLowerCase()];
    day = Number(match[2]);
    year = Number(match[3]);
  } else {
    return null;
  }
  if (!month || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const parsed = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

function rawField(fields, name) {
  const field = fields && fields[name];
  if (!field || typeof field.text !== 'string' || field.text.trim() === '') return null;
  const confidence =
    typeof field.confidence === 'number' && field.confidence >= 0 && field.confidence <= 1
      ? field.confidence
      : null;
  return { text: field.text.trim(), confidence };
}

/**
 * Turn raw extracted text into typed values comparable with the declared
 * record. Unparseable text becomes a null value with the raw text kept,
 * so reconciliation flags it instead of comparing nonsense.
 */
function normaliseExtracted(fields) {
  const out = {};
  const put = (name, value, raw) => {
    if (raw) out[name] = { value, text: raw.text, confidence: raw.confidence };
  };

  put('supplierName', rawField(fields, 'supplierName')?.text ?? null, rawField(fields, 'supplierName'));
  put('invoiceNumber', rawField(fields, 'invoiceNumber')?.text ?? null, rawField(fields, 'invoiceNumber'));

  const abn = rawField(fields, 'supplierAbn');
  put('supplierAbn', abn ? abn.text.replace(/\s+/g, '') : null, abn);

  const issue = rawField(fields, 'issueDate');
  put('issueDate', issue ? parsePrintedDate(issue.text) : null, issue);
  const due = rawField(fields, 'dueDate');
  put('dueDate', due ? parsePrintedDate(due.text) : null, due);

  const amount = rawField(fields, 'amount');
  const parsedAmount = amount ? parseMoneyToCents(amount.text) : null;
  put('amountCents', parsedAmount ? parsedAmount.cents : null, amount);
  if (parsedAmount && parsedAmount.currency) {
    out.currency = { value: parsedAmount.currency, text: amount.text, confidence: amount.confidence };
  }
  const gst = rawField(fields, 'gst');
  const parsedGst = gst ? parseMoneyToCents(gst.text) : null;
  put('gstCents', parsedGst ? parsedGst.cents : null, gst);

  const currency = rawField(fields, 'currency');
  if (currency && !out.currency) put('currency', currency.text.toUpperCase(), currency);
  return out;
}

function valuesAgree(field, declared, extracted) {
  switch (field) {
    case 'supplierName':
      // Same forgiving normalisation as duplicate detection: punctuation
      // and case differences agree, a different trading name does not.
      return normaliseSupplierKey(declared) === normaliseSupplierKey(extracted);
    case 'invoiceNumber':
      return normaliseInvoiceNumberKey(declared) === normaliseInvoiceNumberKey(extracted);
    case 'supplierAbn':
      // An extracted ABN that fails its own checksum was misread,
      // whatever it happens to equal.
      return isValidAbn(extracted) && declared.replace(/\s+/g, '') === extracted;
    default:
      // Dates (ISO), cents (integers) and currency codes compare exactly.
      // No tolerance on money: the declared total is what would be paid,
      // so even one cent of disagreement is a human's call.
      return declared === extracted;
  }
}

/**
 * Compare the declared record with normalised extracted fields.
 * Returns the verdict plus one check per field so the reviewer sees
 * exactly what agreed, what did not, and what could not be read.
 */
function reconcile(record, extracted) {
  const checks = [];
  const problems = [];

  for (const field of [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]) {
    const required = REQUIRED_FIELDS.includes(field);
    const declared = record[field] ?? null;
    const found = extracted[field] || null;

    if (declared === null && !found) continue;
    if (declared === null) {
      // Read off the file but never declared: a suggestion for the
      // reviewer, not a disagreement.
      checks.push({ field, outcome: 'not-declared', declared: null, extracted: found.value });
      continue;
    }
    if (!found || found.value === null) {
      checks.push({
        field,
        outcome: 'missing',
        declared,
        extracted: found ? found.text : null,
      });
      if (required) {
        problems.push(
          found
            ? `${field} could not be read from the file ("${found.text}")`
            : `${field} was not found on the file`
        );
      }
      continue;
    }
    if (found.confidence !== null && found.confidence < MIN_CONFIDENCE) {
      checks.push({ field, outcome: 'low-confidence', declared, extracted: found.value, confidence: found.confidence });
      problems.push(
        `${field} was read with low confidence (${found.confidence.toFixed(2)} < ${MIN_CONFIDENCE})`
      );
      continue;
    }
    if (valuesAgree(field, declared, found.value)) {
      checks.push({ field, outcome: 'match', declared, extracted: found.value });
    } else {
      checks.push({ field, outcome: 'mismatch', declared, extracted: found.value });
      problems.push(`${field} on the file (${found.value}) does not match the declared value (${declared})`);
    }
  }

  return {
    status: problems.length === 0 ? 'matched' : 'needs-review',
    checks,
    problems,
  };
}

module.exports = {
  MIN_CONFIDENCE,
  normaliseExtracted,
  parseMoneyToCents,
  parsePrintedDate,
  reconcile,
};
