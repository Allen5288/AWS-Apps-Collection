'use strict';

// Day 1 HTTP handler: record / list / get certificates.
// All rules live in certificates.js (pure, tested offline). This file
// owns HTTP shape, the shared-secret check, and DynamoDB access behind
// a small store interface so tests can inject an in-memory fake — the
// AWS SDK v3 bundled with the Lambda runtime is required lazily, only
// when the real store is built, so `node --test` needs no dependencies.

const crypto = require('node:crypto');
const {
  validateCreateCertificate,
  toPublicCertificate,
  compareByExpiry,
  parseDateOnly,
  dateOnlyOf,
  BUCKETS,
} = require('./certificates');

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  };
}

function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseBody(event) {
  if (!event.body) return null;
  try {
    const raw = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function encodeCursor(key) {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof key.pk !== 'string' || typeof key.sk !== 'string') return null;
    return key;
  } catch {
    return null;
  }
}

// Store interface (real DynamoDB implementation below, fake in tests):
//   createCertificate(item) -> { created: true }
//                            | { created: false, existingCertificateId }
//   getCertificate(businessId, certificateId) -> item | null
//   listCertificates(businessId, { limit, cursorKey })
//     -> { items, lastKey }
//
// Keys: pk = BUSINESS#<businessId>
//       sk = CERT#<certificateId>  the record itself
//       sk = DUP#<fingerprint>     duplicate guard, one per active record
// Record + guard are written in one conditional transaction, so the
// same policy recorded twice is a 409 decided by DynamoDB, not timing.
function createHandler({ store, secret, now, newId }) {
  const clock = now || (() => new Date().toISOString());
  const makeId = newId || (() => crypto.randomUUID());

  async function createCertificate(event) {
    const body = parseBody(event);
    if (body === undefined) {
      return json(400, { error: 'request body must be valid JSON' });
    }
    const today = dateOnlyOf(clock());
    const { errors, value } = validateCreateCertificate(body, today);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    const timestamp = clock();
    const item = {
      ...value,
      certificateId: makeId(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const result = await store.createCertificate(item);
    if (!result.created) {
      return json(409, {
        error: 'this certificate is already recorded for this holder and expiry date',
        existingCertificateId: result.existingCertificateId,
      });
    }
    return json(201, { certificate: toPublicCertificate(item, today) });
  }

  async function listCertificates(event) {
    const params = event.queryStringParameters || {};
    const businessId = (params.businessId || '').trim();
    if (!businessId) {
      return json(400, { error: 'businessId query parameter is required' });
    }
    const asOf = (params.asOf || '').trim() || dateOnlyOf(clock());
    if (parseDateOnly(asOf) === null) {
      return json(400, { error: 'asOf must be a real date in YYYY-MM-DD format' });
    }
    const bucket = (params.bucket || '').trim().toLowerCase();
    if (bucket && !BUCKETS.includes(bucket)) {
      return json(400, { error: `unknown bucket filter: ${bucket}` });
    }
    const actionOnly = params.actionRequired === 'true';
    let limit = Number(params.limit || 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json(400, { error: 'limit must be an integer between 1 and 100' });
    }
    let cursorKey = null;
    if (params.cursor) {
      cursorKey = decodeCursor(params.cursor);
      if (!cursorKey) return json(400, { error: 'cursor is not valid' });
    }
    const { items, lastKey } = await store.listCertificates(businessId, {
      limit,
      cursorKey,
    });
    // Sort/filter apply to the returned page (a filtered page can be
    // short; follow nextCursor). Fine at one-business scale and stated
    // in the README rather than hidden.
    let certificates = items
      .slice()
      .sort(compareByExpiry)
      .map((item) => toPublicCertificate(item, asOf));
    if (bucket) certificates = certificates.filter((c) => c.bucket === bucket);
    if (actionOnly) certificates = certificates.filter((c) => c.actionRequired);
    return json(200, {
      certificates,
      asOf,
      nextCursor: lastKey ? encodeCursor(lastKey) : null,
    });
  }

  async function getCertificate(event) {
    const params = event.queryStringParameters || {};
    const businessId = (params.businessId || '').trim();
    if (!businessId) {
      return json(400, { error: 'businessId query parameter is required' });
    }
    const asOf = (params.asOf || '').trim() || dateOnlyOf(clock());
    if (parseDateOnly(asOf) === null) {
      return json(400, { error: 'asOf must be a real date in YYYY-MM-DD format' });
    }
    const certificateId = event.pathParameters && event.pathParameters.certificateId;
    const item = await store.getCertificate(businessId, certificateId);
    if (!item) return json(404, { error: 'certificate not found' });
    return json(200, { certificate: toPublicCertificate(item, asOf) });
  }

  async function handler(event) {
    const headers = event.headers || {};
    const provided =
      headers['x-certificate-secret'] || headers['X-Certificate-Secret'] || '';
    if (!secretMatches(provided, secret)) {
      return json(401, { error: 'unauthorised' });
    }
    const routeKey = event.routeKey || '';
    try {
      if (routeKey === 'POST /certificates') return await createCertificate(event);
      if (routeKey === 'GET /certificates') return await listCertificates(event);
      if (routeKey === 'GET /certificates/{certificateId}') {
        return await getCertificate(event);
      }
      return json(404, { error: 'route not found' });
    } catch (err) {
      console.error('certificate handler error', err && err.name);
      return json(500, { error: 'internal error' });
    }
  }

  return handler;
}

// --- Real DynamoDB store (lazy SDK require) ---------------------------

function createDynamoStore(tableName) {
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const {
    DynamoDBDocumentClient,
    TransactWriteCommand,
    GetCommand,
    QueryCommand,
  } = require('@aws-sdk/lib-dynamodb');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

  return {
    async createCertificate(item) {
      const pk = `BUSINESS#${item.businessId}`;
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: { pk, sk: `CERT#${item.certificateId}`, ...item },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    pk,
                    sk: `DUP#${item.fingerprint}`,
                    certificateId: item.certificateId,
                  },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          }),
        );
        return { created: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        const guard = await doc.send(
          new GetCommand({
            TableName: tableName,
            Key: { pk, sk: `DUP#${item.fingerprint}` },
          }),
        );
        return {
          created: false,
          existingCertificateId: guard.Item ? guard.Item.certificateId : null,
        };
      }
    },

    async getCertificate(businessId, certificateId) {
      const result = await doc.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `BUSINESS#${businessId}`, sk: `CERT#${certificateId}` },
        }),
      );
      return result.Item || null;
    },

    async listCertificates(businessId, { limit, cursorKey }) {
      const result = await doc.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: {
            ':pk': `BUSINESS#${businessId}`,
            ':prefix': 'CERT#',
          },
          Limit: limit,
          ExclusiveStartKey: cursorKey || undefined,
        }),
      );
      return { items: result.Items || [], lastKey: result.LastEvaluatedKey || null };
    },
  };
}

let cachedHandler = null;

async function lambdaHandler(event) {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: createDynamoStore(process.env.TABLE_NAME),
      secret: process.env.CERTIFICATE_SECRET,
    });
  }
  return cachedHandler(event);
}

module.exports = { createHandler, createDynamoStore, handler: lambdaHandler };
