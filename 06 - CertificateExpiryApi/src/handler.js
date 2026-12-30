'use strict';

// HTTP handler: record / list / get certificates (Day 1), plus the
// renewal and retire workflow (Day 2).
// All rules live in certificates.js (pure, tested offline). This file
// owns HTTP shape, the shared-secret check, and DynamoDB access behind
// a small store interface so tests can inject an in-memory fake — the
// AWS SDK v3 bundled with the Lambda runtime is required lazily, only
// when the real store is built, so `node --test` needs no dependencies.

const crypto = require('node:crypto');
const {
  validateCreateCertificate,
  validateRenewal,
  validateRetire,
  toPublicCertificate,
  compareByExpiry,
  parseDateOnly,
  dateOnlyOf,
  BUCKETS,
  STATUSES,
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
//   renewCertificate({ existing, renewal, timestamp })
//     -> { renewed: true }
//      | { renewed: false, reason: 'duplicate', existingCertificateId }
//      | { renewed: false, reason: 'not-active', currentStatus }
//   retireCertificate({ existing, timestamp, reason })
//     -> { retired: true }
//      | { retired: false, currentStatus }
//
// Keys: pk = BUSINESS#<businessId>
//       sk = CERT#<certificateId>  the record itself
//       sk = DUP#<fingerprint>     duplicate guard, one per active record
// Record + guard are written in one conditional transaction, so the
// same policy recorded twice is a 409 decided by DynamoDB, not timing.
// Day 2 keeps that shape: a renewal writes the new record + its guard,
// marks the old record superseded and removes the old guard in ONE
// transaction, so the register can never show both records active (or
// neither) because a step failed halfway. Retiring likewise flips the
// status and removes the guard atomically; the record itself is kept
// as history and is never deleted.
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
    // The register is a work queue: active records by default. History
    // (superseded / retired) is one explicit parameter away, and 'all'
    // shows everything, e.g. for an audit.
    const status = (params.status || 'active').trim().toLowerCase();
    if (status !== 'all' && !STATUSES.includes(status)) {
      return json(400, {
        error: `status must be one of: ${STATUSES.join(', ')}, all`,
      });
    }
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
      .filter((item) => status === 'all' || item.status === status)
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

  // Shared first steps for the two lifecycle routes: parse the body,
  // require businessId, load the record (another business's id is the
  // same 404 as an unknown id), and refuse a record that is no longer
  // active. The store re-checks "still active" inside its transaction,
  // so this early check is for a clear error, not for correctness
  // under concurrency.
  async function loadActiveCertificate(event) {
    const body = parseBody(event);
    if (body === undefined) {
      return { error: json(400, { error: 'request body must be valid JSON' }) };
    }
    const businessId =
      body && typeof body.businessId === 'string' ? body.businessId.trim() : '';
    if (!businessId) {
      return { error: json(400, { error: 'businessId is required' }) };
    }
    const certificateId = event.pathParameters && event.pathParameters.certificateId;
    const existing = await store.getCertificate(businessId, certificateId);
    if (!existing) {
      return { error: json(404, { error: 'certificate not found' }) };
    }
    if (existing.status !== 'active') {
      return {
        error: json(409, {
          error: `certificate is ${existing.status} and can no longer be changed`,
          status: existing.status,
          supersededByCertificateId: existing.supersededByCertificateId || null,
        }),
      };
    }
    return { body, existing };
  }

  async function renewCertificate(event) {
    const loaded = await loadActiveCertificate(event);
    if (loaded.error) return loaded.error;
    const { body, existing } = loaded;
    const today = dateOnlyOf(clock());
    const { errors, value } = validateRenewal(body, existing, today);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    const timestamp = clock();
    const renewal = {
      ...value,
      certificateId: makeId(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const result = await store.renewCertificate({ existing, renewal, timestamp });
    if (!result.renewed) {
      if (result.reason === 'duplicate') {
        return json(409, {
          error:
            'a certificate for this holder and expiry date is already recorded',
          existingCertificateId: result.existingCertificateId,
        });
      }
      return json(409, {
        error: `certificate is ${result.currentStatus} and can no longer be changed`,
        status: result.currentStatus,
      });
    }
    const superseded = {
      ...existing,
      status: 'superseded',
      supersededByCertificateId: renewal.certificateId,
      supersededAt: timestamp,
      updatedAt: timestamp,
    };
    return json(201, {
      certificate: toPublicCertificate(renewal, today),
      superseded: toPublicCertificate(superseded, today),
    });
  }

  async function retireCertificate(event) {
    const loaded = await loadActiveCertificate(event);
    if (loaded.error) return loaded.error;
    const { body, existing } = loaded;
    const { errors, value } = validateRetire(body);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    const timestamp = clock();
    const result = await store.retireCertificate({
      existing,
      timestamp,
      reason: value.reason,
    });
    if (!result.retired) {
      return json(409, {
        error: `certificate is ${result.currentStatus} and can no longer be changed`,
        status: result.currentStatus,
      });
    }
    const retired = {
      ...existing,
      status: 'retired',
      retiredAt: timestamp,
      retireReason: value.reason,
      updatedAt: timestamp,
    };
    return json(200, {
      certificate: toPublicCertificate(retired, dateOnlyOf(timestamp)),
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
      if (routeKey === 'POST /certificates/{certificateId}/renew') {
        return await renewCertificate(event);
      }
      if (routeKey === 'POST /certificates/{certificateId}/retire') {
        return await retireCertificate(event);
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
  // Update/Delete are only used inside TransactWriteCommand below, but
  // DynamoDB still authorises them as dynamodb:UpdateItem /
  // dynamodb:DeleteItem, so the template policy names both. The only
  // item ever deleted is a duplicate guard; certificate records are
  // history and are never deleted by this code.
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

    // One transaction, four writes: new record, new guard, old record
    // superseded (only if still active), old guard removed (only if it
    // still points at the old record). Any condition failing cancels
    // the whole transaction, so a renewal can never half-apply.
    async renewCertificate({ existing, renewal, timestamp }) {
      const pk = `BUSINESS#${existing.businessId}`;
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: { pk, sk: `CERT#${renewal.certificateId}`, ...renewal },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    pk,
                    sk: `DUP#${renewal.fingerprint}`,
                    certificateId: renewal.certificateId,
                  },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Update: {
                  TableName: tableName,
                  Key: { pk, sk: `CERT#${existing.certificateId}` },
                  UpdateExpression:
                    'SET #status = :superseded, ' +
                    'supersededByCertificateId = :newId, ' +
                    'supersededAt = :timestamp, updatedAt = :timestamp',
                  ConditionExpression: '#status = :active',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':superseded': 'superseded',
                    ':active': 'active',
                    ':newId': renewal.certificateId,
                    ':timestamp': timestamp,
                  },
                },
              },
              {
                Delete: {
                  TableName: tableName,
                  Key: { pk, sk: `DUP#${existing.fingerprint}` },
                  ConditionExpression: 'certificateId = :oldId',
                  ExpressionAttributeValues: {
                    ':oldId': existing.certificateId,
                  },
                },
              },
            ],
          }),
        );
        return { renewed: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        // Work out which condition failed so the caller gets the same
        // answer the in-memory fake would give. A guard for the new
        // fingerprint means the renewal duplicates an active record;
        // otherwise the old record stopped being active under us.
        const guard = await doc.send(
          new GetCommand({
            TableName: tableName,
            Key: { pk, sk: `DUP#${renewal.fingerprint}` },
          }),
        );
        if (guard.Item) {
          return {
            renewed: false,
            reason: 'duplicate',
            existingCertificateId: guard.Item.certificateId,
          };
        }
        const current = await doc.send(
          new GetCommand({
            TableName: tableName,
            Key: { pk, sk: `CERT#${existing.certificateId}` },
          }),
        );
        return {
          renewed: false,
          reason: 'not-active',
          currentStatus: current.Item ? current.Item.status : 'unknown',
        };
      }
    },

    async retireCertificate({ existing, timestamp, reason }) {
      const pk = `BUSINESS#${existing.businessId}`;
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: tableName,
                  Key: { pk, sk: `CERT#${existing.certificateId}` },
                  UpdateExpression:
                    'SET #status = :retired, retiredAt = :timestamp, ' +
                    'retireReason = :reason, updatedAt = :timestamp',
                  ConditionExpression: '#status = :active',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':retired': 'retired',
                    ':active': 'active',
                    ':timestamp': timestamp,
                    ':reason': reason,
                  },
                },
              },
              {
                Delete: {
                  TableName: tableName,
                  Key: { pk, sk: `DUP#${existing.fingerprint}` },
                  ConditionExpression: 'certificateId = :oldId',
                  ExpressionAttributeValues: {
                    ':oldId': existing.certificateId,
                  },
                },
              },
            ],
          }),
        );
        return { retired: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        const current = await doc.send(
          new GetCommand({
            TableName: tableName,
            Key: { pk, sk: `CERT#${existing.certificateId}` },
          }),
        );
        return {
          retired: false,
          currentStatus: current.Item ? current.Item.status : 'unknown',
        };
      }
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
