'use strict';

// Day 1 HTTP handler: create / list / get maintenance requests.
// All rules live in requests.js (pure, tested offline). This file owns
// HTTP shape, the shared-secret check, and DynamoDB access behind a
// small store interface so tests can inject an in-memory fake — the AWS
// SDK v3 bundled with the Lambda runtime is required lazily, only when
// the real store is built, so `node --test` needs no dependencies.

const crypto = require('node:crypto');
const {
  validateCreateRequest,
  toPublicRequest,
  compareForTriage,
  URGENCIES,
  OPEN_STATUSES,
} = require('./requests');

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  };
}

// Constant-time compare so the secret cannot be guessed byte by byte
// from response timing. Lengths are compared first because
// timingSafeEqual throws on different-length buffers.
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
    return undefined; // sentinel: present but not JSON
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
//   createRequest(item, guardItem) -> { created: true }
//                                  |  { created: false, existingRequestId }
//   getRequest(buildingId, requestId) -> item | null
//   listRequests(buildingId, { limit, cursorKey }) -> { items, lastKey }
//
// Keys: pk = BUILDING#<buildingId>
//       sk = REQUEST#<requestId>   the request itself
//       sk = DUP#<fingerprint>     duplicate guard, one per open request
// The guard is what makes "the same leak lodged twice" a 409 instead of
// two jobs: record + guard are written in one transaction, both with
// attribute_not_exists, so DynamoDB — not timing — picks the winner.
// Day 2 deletes the guard in the same transaction that completes or
// cancels a request, which is what re-opens the fingerprint.
function createHandler({ store, secret, now, newId }) {
  const clock = now || (() => new Date().toISOString());
  const makeId = newId || (() => crypto.randomUUID());

  async function createRequest(event) {
    const body = parseBody(event);
    if (body === undefined) {
      return json(400, { error: 'request body must be valid JSON' });
    }
    const { errors, value } = validateCreateRequest(body);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }

    const timestamp = clock();
    const item = {
      ...value,
      requestId: makeId(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const result = await store.createRequest(item);
    if (!result.created) {
      return json(409, {
        error:
          'an open request for this unit, category and title already exists',
        existingRequestId: result.existingRequestId,
      });
    }
    return json(201, { request: toPublicRequest(item) });
  }

  async function listRequests(event) {
    const params = event.queryStringParameters || {};
    const buildingId = (params.buildingId || '').trim();
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const status = (params.status || '').trim().toLowerCase();
    if (status && status !== 'open' && !OPEN_STATUSES.includes(status) &&
        status !== 'completed' && status !== 'cancelled') {
      return json(400, { error: `unknown status filter: ${status}` });
    }
    const urgency = (params.urgency || '').trim().toLowerCase();
    if (urgency && !URGENCIES.includes(urgency)) {
      return json(400, { error: `unknown urgency filter: ${urgency}` });
    }
    let limit = Number.parseInt(params.limit || '25', 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 25;
    if (limit > 100) limit = 100;

    let cursorKey = null;
    if (params.cursor) {
      cursorKey = decodeCursor(params.cursor);
      if (!cursorKey) return json(400, { error: 'cursor is not valid' });
    }

    const { items, lastKey } = await store.listRequests(buildingId, {
      limit,
      cursorKey,
    });
    // Filters apply after the page is read, so a filtered page can be
    // short — follow nextCursor until it is null. Same trade-off as the
    // invoice inbox read side; a building's queue is small.
    const filtered = items
      .filter((item) => {
        if (status === 'open') return OPEN_STATUSES.includes(item.status);
        if (status) return item.status === status;
        return true;
      })
      .filter((item) => !urgency || item.urgency === urgency)
      .sort(compareForTriage);

    return json(200, {
      requests: filtered.map(toPublicRequest),
      nextCursor: lastKey ? encodeCursor(lastKey) : null,
    });
  }

  async function getRequest(event, requestId) {
    const params = event.queryStringParameters || {};
    const buildingId = (params.buildingId || '').trim();
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const item = await store.getRequest(buildingId, requestId);
    // Another building's request id answers the same 404 as an unknown
    // id, so ids cannot be probed across buildings.
    if (!item) return json(404, { error: 'request not found' });
    return json(200, { request: toPublicRequest(item) });
  }

  return async function handler(event) {
    const headers = event.headers || {};
    const provided =
      headers['x-strata-secret'] || headers['X-Strata-Secret'] || '';
    if (!secretMatches(provided, secret)) {
      return json(401, { error: 'missing or incorrect x-strata-secret header' });
    }

    const method = event.requestContext?.http?.method || event.httpMethod || '';
    const path = event.rawPath || event.path || '';

    try {
      if (method === 'POST' && path === '/requests') {
        return await createRequest(event);
      }
      if (method === 'GET' && path === '/requests') {
        return await listRequests(event);
      }
      const match = path.match(/^\/requests\/([^/]+)$/);
      if (method === 'GET' && match) {
        return await getRequest(event, decodeURIComponent(match[1]));
      }
      return json(404, { error: 'route not found' });
    } catch (err) {
      // No request body or resident details in logs; the error name is
      // enough to find the failure in CloudWatch.
      console.error('request failed', err && err.name);
      return json(500, { error: 'internal error' });
    }
  };
}

// Real store. SDK required lazily so importing this file in tests never
// touches AWS. Marshalling is hand-rolled for the flat string/boolean
// items this case stores — no extra dependency, and the stored shape is
// visible in one place.
function marshall(item) {
  const out = {};
  for (const [key, value] of Object.entries(item)) {
    if (typeof value === 'string') out[key] = { S: value };
    else if (typeof value === 'boolean') out[key] = { BOOL: value };
  }
  return out;
}

function unmarshall(attributes) {
  if (!attributes) return null;
  const out = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value.S !== undefined) out[key] = value.S;
    else if (value.BOOL !== undefined) out[key] = value.BOOL;
  }
  return out;
}

function createDynamoStore(tableName) {
  const {
    DynamoDBClient,
    TransactWriteItemsCommand,
    GetItemCommand,
    QueryCommand,
  } = require('@aws-sdk/client-dynamodb');
  const client = new DynamoDBClient({});

  const pkFor = (buildingId) => `BUILDING#${buildingId}`;

  return {
    async createRequest(item) {
      const pk = pkFor(item.buildingId);
      try {
        await client.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: marshall({
                    ...item,
                    pk,
                    sk: `REQUEST#${item.requestId}`,
                  }),
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: marshall({
                    pk,
                    sk: `DUP#${item.fingerprint}`,
                    requestId: item.requestId,
                    createdAt: item.createdAt,
                  }),
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          }),
        );
        return { created: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        // The guard already existed: read it back so the 409 can name
        // the open request the resident should follow up instead.
        const existing = await client.send(
          new GetItemCommand({
            TableName: tableName,
            Key: marshall({ pk, sk: `DUP#${item.fingerprint}` }),
          }),
        );
        const guard = unmarshall(existing.Item);
        return {
          created: false,
          existingRequestId: guard ? guard.requestId : null,
        };
      }
    },

    async getRequest(buildingId, requestId) {
      const result = await client.send(
        new GetItemCommand({
          TableName: tableName,
          Key: marshall({
            pk: pkFor(buildingId),
            sk: `REQUEST#${requestId}`,
          }),
        }),
      );
      return unmarshall(result.Item);
    },

    async listRequests(buildingId, { limit, cursorKey }) {
      const result = await client.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: marshall({
            ':pk': pkFor(buildingId),
            ':prefix': 'REQUEST#',
          }),
          Limit: limit,
          ...(cursorKey ? { ExclusiveStartKey: marshall(cursorKey) } : {}),
        }),
      );
      return {
        items: (result.Items || []).map(unmarshall),
        lastKey: result.LastEvaluatedKey
          ? unmarshall(result.LastEvaluatedKey)
          : null,
      };
    },
  };
}

// Lambda entry point. Built once per container; env vars come from
// template.yaml (secret is a NoEcho deploy parameter, never committed).
let cachedHandler = null;
async function lambdaHandler(event) {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: createDynamoStore(process.env.TABLE_NAME),
      secret: process.env.STRATA_SECRET,
    });
  }
  return cachedHandler(event);
}

module.exports = {
  createHandler,
  createDynamoStore,
  handler: lambdaHandler,
  // Exported for tests.
  secretMatches,
  encodeCursor,
  decodeCursor,
  marshall,
  unmarshall,
};
