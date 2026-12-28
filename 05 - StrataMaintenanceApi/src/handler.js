'use strict';

// Days 1-4 handlers: create / list / get requests, the manager-only
// status workflow (Day 2), photo upload slots with landed-file
// verification (Day 3), and notifications (Day 4 — safety/urgent
// requests notify the manager immediately on lodgement, routine ones
// batch into a scheduled daily digest; see notifications.js).
// All rules live in requests.js (pure, tested offline). This file owns
// HTTP shape, the shared-secret check, and DynamoDB access behind a
// small store interface so tests can inject an in-memory fake — the AWS
// SDK v3 bundled with the Lambda runtime is required lazily, only when
// the real store is built, so `node --test` needs no dependencies.

const crypto = require('node:crypto');
const {
  validateCreateRequest,
  validateTransition,
  applyTransition,
  initialHistory,
  isTerminal,
  toPublicRequest,
  compareForTriage,
  URGENCIES,
  OPEN_STATUSES,
  STATUSES,
} = require('./requests');
const {
  validatePhotoSlot,
  photoKeyFor,
  parsePhotos,
  pruneExpiredPending,
  countActivePhotos,
  verifyLandedPhoto,
  publicPhotos,
  MAX_PHOTOS_PER_REQUEST,
  UPLOAD_SLOT_SECONDS,
  DOWNLOAD_SECONDS,
} = require('./photos');
const {
  notificationChannel,
  immediateNotification,
  buildDigest,
} = require('./notifications');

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
  if (!expected || typeof provided !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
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
//   createRequest(item) -> { created: true }
//                       |  { created: false, existingRequestId }
//   getRequest(buildingId, requestId) -> item | null
//   listRequests(buildingId, { limit, cursorKey }) -> { items, lastKey }
//   transitionRequest(updated, { expectedStatus, expectedUpdatedAt,
//     removeGuard }) -> { updated: true }
//                    |  { updated: false, currentStatus }  (lost a race)
//   updatePhotos(updated, { expectedUpdatedAt }) -> { updated: true }
//                    |  { updated: false }  (lost a race)
//
// Photo store interface (real S3 implementation below, fake in tests):
//   presignPut({ key, contentType, expiresInSeconds })
//     -> { url, method: 'PUT', headers }
//   presignGet({ key, contentType, fileName, expiresInSeconds })
//     -> { url, method: 'GET', headers }
//   head(key) -> { sizeBytes, contentType } | null
//   remove(key) -> best-effort delete of a rejected upload
//
// Notifier interface (real SNS implementation below, fake in tests):
//   publish({ subject, message, attributes }) -> { messageId }
//
// Keys: pk = BUILDING#<buildingId>
//       sk = REQUEST#<requestId>   the request itself
//       sk = DUP#<fingerprint>     duplicate guard, one per open request
// The guard is what makes "the same leak lodged twice" a 409 instead of
// two jobs: record + guard are written in one transaction, both with
// attribute_not_exists, so DynamoDB — not timing — picks the winner.
// Completing or cancelling deletes the guard in the same transaction
// as the status update (Day 2), which is what re-opens the fingerprint
// so the same fault can be lodged again if it recurs.
// Two roles, two secrets (Day 2): residents lodge and read; only the
// manager secret can move a request through the workflow. The resident
// secret cannot be upgraded by guessing at routes — the role is decided
// by which secret matched, before routing.
function createHandler({ store, photoStore, notifier, secret, managerSecret, now, newId }) {
  const clock = now || (() => new Date().toISOString());
  const makeId = newId || (() => crypto.randomUUID());

  // Verified photos ride along on every request response; pending and
  // rejected uploads are never shown (see photos.js).
  const publicRequest = (item) => ({
    ...toPublicRequest(item),
    photos: publicPhotos(item),
  });

  // Day 4: safety-flagged and urgent requests notify the manager the
  // moment they are lodged; routine ones wait for the daily digest.
  // The request is already stored when this runs, so a notification
  // failure must not fail the lodgement — a 500 here would invite a
  // retry that lands on the duplicate guard's 409, and the resident
  // would think the job was never lodged. The outcome is reported on
  // the response instead, and the failure is logged by error name.
  async function notifyOnLodgement(item) {
    if (notificationChannel(item) === 'digest') {
      return { channel: 'digest', status: 'queued' };
    }
    if (!notifier) {
      return { channel: 'immediate', status: 'not-configured' };
    }
    try {
      const sent = await notifier.publish(immediateNotification(item));
      return {
        channel: 'immediate',
        status: 'sent',
        ...(sent && sent.messageId ? { messageId: sent.messageId } : {}),
      };
    } catch (err) {
      console.error('immediate notification failed', err && err.name);
      return { channel: 'immediate', status: 'failed' };
    }
  }

  async function createRequest(event, role) {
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
      historyJson: initialHistory(timestamp, role),
    };
    const result = await store.createRequest(item);
    if (!result.created) {
      // No notification on a duplicate: the original lodgement already
      // notified (or queued for the digest), and re-paging the manager
      // for a neighbour reporting the same leak is how alerts get muted.
      return json(409, {
        error:
          'an open request for this unit, category and title already exists',
        existingRequestId: result.existingRequestId,
      });
    }
    const notification = await notifyOnLodgement(item);
    return json(201, { request: publicRequest(item), notification });
  }

  async function listRequests(event) {
    const params = event.queryStringParameters || {};
    const buildingId = (params.buildingId || '').trim();
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const status = (params.status || '').trim().toLowerCase();
    if (status && status !== 'open' && !OPEN_STATUSES.includes(status) &&
        !STATUSES.includes(status)) {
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
      requests: filtered.map(publicRequest),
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
    return json(200, { request: publicRequest(item) });
  }

  async function transitionRequest(event, requestId, role) {
    if (role !== 'manager') {
      return json(403, {
        error: 'only the manager credential can change request status',
      });
    }
    const params = event.queryStringParameters || {};
    const buildingId = (params.buildingId || '').trim();
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const body = parseBody(event);
    if (body === undefined) {
      return json(400, { error: 'request body must be valid JSON' });
    }
    const current = await store.getRequest(buildingId, requestId);
    if (!current) return json(404, { error: 'request not found' });

    const timestamp = clock();
    const { errors, conflict, value } = validateTransition(
      current,
      body,
      timestamp,
    );
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    if (conflict) return json(409, { error: conflict.message, ...conflict });

    const updated = applyTransition(current, value, timestamp, role);
    const result = await store.transitionRequest(updated, {
      expectedStatus: current.status,
      expectedUpdatedAt: current.updatedAt,
      removeGuard: isTerminal(value.toStatus),
    });
    if (!result.updated) {
      // Another manager moved it between our read and write. Report the
      // state that won so the caller refreshes instead of retrying blind.
      return json(409, {
        error: 'request has changed since it was read; refresh and retry',
        currentStatus: result.currentStatus,
      });
    }
    return json(200, { request: publicRequest(updated) });
  }

  function buildingIdFrom(event) {
    const params = event.queryStringParameters || {};
    return (params.buildingId || '').trim();
  }

  // Day 3, step 1: declare the photo, get a short-lived presigned PUT
  // for one exact server-chosen key, upload straight to S3. The
  // pending record is written before the URL is issued, so a URL in
  // the wild always has a record the confirm step can check against;
  // if presigning then fails, the pending entry simply expires.
  async function createPhotoSlot(event, requestId, role) {
    if (!photoStore) {
      return json(503, { error: 'photo uploads are not configured' });
    }
    const buildingId = buildingIdFrom(event);
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const body = parseBody(event);
    if (body === undefined) {
      return json(400, { error: 'request body must be valid JSON' });
    }
    const { errors, value } = validatePhotoSlot(body);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    const current = await store.getRequest(buildingId, requestId);
    if (!current) return json(404, { error: 'request not found' });
    if (isTerminal(current.status)) {
      return json(409, {
        error: `request is ${current.status}; photos can only be added to an open request`,
        currentStatus: current.status,
      });
    }
    const timestamp = clock();
    const photos = pruneExpiredPending(parsePhotos(current), timestamp);
    if (countActivePhotos(photos) >= MAX_PHOTOS_PER_REQUEST) {
      return json(409, {
        error: `request already has ${MAX_PHOTOS_PER_REQUEST} photos`,
      });
    }
    const photoId = makeId();
    const expiresAt = new Date(
      Date.parse(timestamp) + UPLOAD_SLOT_SECONDS * 1000,
    ).toISOString();
    const photo = {
      photoId,
      key: photoKeyFor({
        buildingId,
        requestId,
        photoId,
        extension: value.extension,
      }),
      contentType: value.contentType,
      sizeBytes: value.sizeBytes,
      status: 'pending',
      requestedAt: timestamp,
      requestedBy: role,
      expiresAt,
    };
    const updated = {
      ...current,
      updatedAt: timestamp,
      photosJson: JSON.stringify([...photos, photo]),
    };
    const result = await store.updatePhotos(updated, {
      expectedUpdatedAt: current.updatedAt,
    });
    if (!result.updated) {
      return json(409, {
        error: 'request has changed since it was read; refresh and retry',
      });
    }
    const upload = await photoStore.presignPut({
      key: photo.key,
      contentType: photo.contentType,
      expiresInSeconds: UPLOAD_SLOT_SECONDS,
    });
    return json(201, {
      photo: {
        photoId,
        status: 'pending',
        contentType: photo.contentType,
        sizeBytes: photo.sizeBytes,
        expiresAt,
      },
      upload: { ...upload, expiresAt },
    });
  }

  // Day 3, step 2: the resident says "uploaded"; S3 is asked what
  // actually landed. Only an exact size/type match becomes verified
  // (and therefore visible). Not landed yet is a retryable 409, a
  // mismatch is a 422 and the object is removed so junk is not kept.
  // Confirming an already-verified photo is a 200, so a retried
  // confirm after a network drop is safe.
  async function confirmPhoto(event, requestId, photoId) {
    if (!photoStore) {
      return json(503, { error: 'photo uploads are not configured' });
    }
    const buildingId = buildingIdFrom(event);
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const current = await store.getRequest(buildingId, requestId);
    if (!current) return json(404, { error: 'request not found' });
    const photos = parsePhotos(current);
    const photo = photos.find((entry) => entry.photoId === photoId);
    if (!photo) return json(404, { error: 'photo not found' });
    if (photo.status === 'verified') {
      return json(200, { request: publicRequest(current) });
    }
    if (photo.status === 'rejected') {
      return json(409, {
        error: 'photo was rejected; request a new upload slot',
        reason: photo.rejectReason,
      });
    }
    const landed = await photoStore.head(photo.key);
    const verdict = verifyLandedPhoto(photo, landed);
    if (!verdict.landed) {
      return json(409, {
        error: 'photo has not landed in storage yet; finish the upload, then confirm again',
        photoId,
        status: 'pending',
      });
    }
    const timestamp = clock();
    const settled = verdict.ok
      ? { ...photo, status: 'verified', verifiedAt: timestamp }
      : {
          ...photo,
          status: 'rejected',
          rejectedAt: timestamp,
          rejectReason: verdict.reason,
        };
    const updated = {
      ...current,
      updatedAt: timestamp,
      photosJson: JSON.stringify(
        photos.map((entry) => (entry.photoId === photoId ? settled : entry)),
      ),
    };
    const result = await store.updatePhotos(updated, {
      expectedUpdatedAt: current.updatedAt,
    });
    if (!result.updated) {
      return json(409, {
        error: 'request has changed since it was read; refresh and retry',
      });
    }
    if (!verdict.ok) {
      // Best effort: the record already says rejected and the photo
      // is never shown, so a failed delete is a cleanup item, not a
      // reason to fail the confirm.
      try {
        await photoStore.remove(photo.key);
      } catch (err) {
        console.error('rejected photo delete failed', err && err.name);
      }
      return json(422, {
        error: 'landed photo does not match the upload slot',
        reason: verdict.reason,
        photoId,
        status: 'rejected',
      });
    }
    return json(200, { request: publicRequest(updated) });
  }

  // Viewing is manager-only and short-lived: the bucket stays private,
  // and a leaked download URL dies in minutes. Residents already have
  // the photo they took.
  async function downloadPhoto(event, requestId, photoId, role) {
    if (role !== 'manager') {
      return json(403, {
        error: 'only the manager credential can download photos',
      });
    }
    if (!photoStore) {
      return json(503, { error: 'photo uploads are not configured' });
    }
    const buildingId = buildingIdFrom(event);
    if (!buildingId) {
      return json(400, { error: 'buildingId query parameter is required' });
    }
    const current = await store.getRequest(buildingId, requestId);
    if (!current) return json(404, { error: 'request not found' });
    const photo = parsePhotos(current).find(
      (entry) => entry.photoId === photoId,
    );
    if (!photo) return json(404, { error: 'photo not found' });
    if (photo.status !== 'verified') {
      return json(409, {
        error: 'photo is not verified, so it is not shown',
        status: photo.status,
      });
    }
    const timestamp = clock();
    const expiresAt = new Date(
      Date.parse(timestamp) + DOWNLOAD_SECONDS * 1000,
    ).toISOString();
    const extension = photo.key.split('.').pop();
    const download = await photoStore.presignGet({
      key: photo.key,
      contentType: photo.contentType,
      fileName: `photo-${photoId}.${extension}`,
      expiresInSeconds: DOWNLOAD_SECONDS,
    });
    return json(200, { download: { ...download, expiresAt } });
  }

  return async function handler(event) {
    const headers = event.headers || {};
    const provided =
      headers['x-strata-secret'] || headers['X-Strata-Secret'] || '';
    // Check both secrets without short-circuiting on the first, so
    // timing does not reveal which role a guess was closer to.
    const isManager = secretMatches(provided, managerSecret);
    const isResident = secretMatches(provided, secret);
    const role = isManager ? 'manager' : isResident ? 'resident' : null;
    if (!role) {
      return json(401, { error: 'missing or incorrect x-strata-secret header' });
    }

    const method = event.requestContext?.http?.method || event.httpMethod || '';
    const path = event.rawPath || event.path || '';

    try {
      if (method === 'POST' && path === '/requests') {
        return await createRequest(event, role);
      }
      if (method === 'GET' && path === '/requests') {
        return await listRequests(event);
      }
      const statusMatch = path.match(/^\/requests\/([^/]+)\/status$/);
      if (method === 'PATCH' && statusMatch) {
        return await transitionRequest(
          event,
          decodeURIComponent(statusMatch[1]),
          role,
        );
      }
      const slotMatch = path.match(/^\/requests\/([^/]+)\/photo-slots$/);
      if (method === 'POST' && slotMatch) {
        return await createPhotoSlot(
          event,
          decodeURIComponent(slotMatch[1]),
          role,
        );
      }
      const confirmMatch = path.match(
        /^\/requests\/([^/]+)\/photos\/([^/]+)\/confirm$/,
      );
      if (method === 'POST' && confirmMatch) {
        return await confirmPhoto(
          event,
          decodeURIComponent(confirmMatch[1]),
          decodeURIComponent(confirmMatch[2]),
        );
      }
      const downloadMatch = path.match(
        /^\/requests\/([^/]+)\/photos\/([^/]+)\/download$/,
      );
      if (method === 'GET' && downloadMatch) {
        return await downloadPhoto(
          event,
          decodeURIComponent(downloadMatch[1]),
          decodeURIComponent(downloadMatch[2]),
          role,
        );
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
// touches AWS. Marshalling is hand-rolled for the flat
// string/boolean/number items this case stores — no extra dependency,
// and the stored shape is visible in one place. The one number is
// retentionExpiresAt (Day 5): DynamoDB TTL only accepts a Number
// attribute holding epoch seconds.
function marshall(item) {
  const out = {};
  for (const [key, value] of Object.entries(item)) {
    if (typeof value === 'string') out[key] = { S: value };
    else if (typeof value === 'boolean') out[key] = { BOOL: value };
    else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = { N: String(value) };
    }
  }
  return out;
}

function unmarshall(attributes) {
  if (!attributes) return null;
  const out = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value.S !== undefined) out[key] = value.S;
    else if (value.BOOL !== undefined) out[key] = value.BOOL;
    else if (value.N !== undefined) out[key] = Number(value.N);
  }
  return out;
}

function createDynamoStore(tableName) {
  const {
    DynamoDBClient,
    TransactWriteItemsCommand,
    GetItemCommand,
    QueryCommand,
    UpdateItemCommand,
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

    // Conditional update: the write only lands if the item is still in
    // the status (and at the updatedAt) the transition was planned
    // from, so two managers acting at once cannot both win or lose a
    // history entry. Closing a request deletes its duplicate guard in
    // the same transaction — there is no window where the job is
    // completed but the same fault still cannot be re-lodged, or the
    // guard is gone while the job is still open.
    async transitionRequest(
      updated,
      { expectedStatus, expectedUpdatedAt, removeGuard },
    ) {
      const pk = pkFor(updated.buildingId);
      const sets = ['#status = :status', 'updatedAt = :updatedAt',
        'historyJson = :historyJson'];
      const values = {
        ':status': updated.status,
        ':updatedAt': updated.updatedAt,
        ':historyJson': updated.historyJson,
        ':expectedStatus': expectedStatus,
        ':expectedUpdatedAt': expectedUpdatedAt,
      };
      for (const field of ['assignedTo', 'scheduledFor', 'completedAt',
        'cancelledAt', 'retentionExpiresAt']) {
        if (updated[field]) {
          sets.push(`${field} = :${field}`);
          values[`:${field}`] = updated[field];
        }
      }
      const transactItems = [
        {
          Update: {
            TableName: tableName,
            Key: marshall({ pk, sk: `REQUEST#${updated.requestId}` }),
            UpdateExpression: `SET ${sets.join(', ')}`,
            ConditionExpression:
              '#status = :expectedStatus AND updatedAt = :expectedUpdatedAt',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: marshall(values),
          },
        },
      ];
      if (removeGuard) {
        transactItems.push({
          Delete: {
            TableName: tableName,
            Key: marshall({ pk, sk: `DUP#${updated.fingerprint}` }),
          },
        });
      }
      try {
        await client.send(
          new TransactWriteItemsCommand({ TransactItems: transactItems }),
        );
        return { updated: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        const existing = await client.send(
          new GetItemCommand({
            TableName: tableName,
            Key: marshall({ pk, sk: `REQUEST#${updated.requestId}` }),
          }),
        );
        const current = unmarshall(existing.Item);
        if (
          current &&
          (current.status !== expectedStatus ||
            current.updatedAt !== expectedUpdatedAt)
        ) {
          return { updated: false, currentStatus: current.status };
        }
        throw err;
      }
    },

    // Conditional on updatedAt, like transitions: two photo slots (or a
    // slot racing a status change) resolve to one winner and a 409,
    // never a silently overwritten photosJson.
    async updatePhotos(updated, { expectedUpdatedAt }) {
      try {
        await client.send(
          new UpdateItemCommand({
            TableName: tableName,
            Key: marshall({
              pk: pkFor(updated.buildingId),
              sk: `REQUEST#${updated.requestId}`,
            }),
            UpdateExpression: 'SET photosJson = :photosJson, updatedAt = :updatedAt',
            ConditionExpression:
              'attribute_exists(pk) AND updatedAt = :expectedUpdatedAt',
            ExpressionAttributeValues: marshall({
              ':photosJson': updated.photosJson,
              ':updatedAt': updated.updatedAt,
              ':expectedUpdatedAt': expectedUpdatedAt,
            }),
          }),
        );
        return { updated: true };
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') {
          return { updated: false };
        }
        throw err;
      }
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

// Real photo store. Same lazy-require pattern as the DynamoDB store:
// the SDK v3 (client-s3 + s3-request-presigner) is bundled with the
// Lambda runtime, so tests inject a fake and never touch AWS. The
// presigned PUT signs one exact key; it cannot enforce the declared
// size, which is why confirm verifies the landed object (photos.js).
function createS3PhotoStore(bucketName) {
  if (!bucketName) throw new Error('PHOTO_BUCKET is not configured');
  let s3;
  let presigner;
  let client;
  function load() {
    if (!s3) {
      s3 = require('@aws-sdk/client-s3');
      presigner = require('@aws-sdk/s3-request-presigner');
      client = new s3.S3Client({});
    }
    return { s3, presigner, client };
  }
  return {
    async presignPut({ key, contentType, expiresInSeconds }) {
      const sdk = load();
      const command = new sdk.s3.PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        ContentType: contentType,
      });
      const url = await sdk.presigner.getSignedUrl(sdk.client, command, {
        expiresIn: expiresInSeconds,
      });
      return { url, method: 'PUT', headers: { 'content-type': contentType } };
    },
    async presignGet({ key, contentType, fileName, expiresInSeconds }) {
      const sdk = load();
      const command = new sdk.s3.GetObjectCommand({
        Bucket: bucketName,
        Key: key,
        ResponseContentType: contentType,
        ResponseContentDisposition: `attachment; filename="${fileName}"`,
      });
      const url = await sdk.presigner.getSignedUrl(sdk.client, command, {
        expiresIn: expiresInSeconds,
      });
      return { url, method: 'GET', headers: {} };
    },
    async head(key) {
      const sdk = load();
      try {
        const result = await sdk.client.send(
          new sdk.s3.HeadObjectCommand({ Bucket: bucketName, Key: key }),
        );
        return {
          sizeBytes: result.ContentLength,
          contentType: result.ContentType,
        };
      } catch (err) {
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
          return null;
        }
        throw err;
      }
    },
    async remove(key) {
      const sdk = load();
      await sdk.client.send(
        new sdk.s3.DeleteObjectCommand({ Bucket: bucketName, Key: key }),
      );
    },
  };
}

// Day 4 daily digest, invoked on a schedule (template.yaml), not over
// HTTP: page through each configured building's requests (Query per
// building — still no Scan), keep the routine ones lodged in the last
// 24 hours, and publish one message. A quiet day publishes nothing.
// Misconfiguration throws rather than returning quietly, so the
// digest function's error alarm fires instead of the digest silently
// never arriving.
function createDigestHandler({ store, notifier, buildingIds, now }) {
  const clock = now || (() => new Date().toISOString());
  const buildings = [...new Set(
    (Array.isArray(buildingIds)
      ? buildingIds
      : String(buildingIds || '').split(','))
      .map((id) => String(id).trim())
      .filter(Boolean),
  )];
  return async function digestHandler() {
    if (!notifier) throw new Error('manager topic is not configured');
    if (buildings.length === 0) {
      throw new Error('no digest building ids are configured');
    }
    const items = [];
    for (const buildingId of buildings) {
      let cursorKey = null;
      do {
        const page = await store.listRequests(buildingId, {
          limit: 100,
          cursorKey,
        });
        items.push(...page.items);
        cursorKey = page.lastKey;
      } while (cursorKey);
    }
    const digest = buildDigest(items, clock());
    if (!digest) return { sent: false, count: 0 };
    const sent = await notifier.publish(digest);
    return {
      sent: true,
      count: digest.count,
      ...(sent && sent.messageId ? { messageId: sent.messageId } : {}),
    };
  };
}

// Real notifier. Same lazy-require pattern as the other stores: the
// SDK v3 SNS client is bundled with the Lambda runtime, so tests
// inject a fake and never touch AWS. Returns null without a topic ARN
// so the HTTP handler can report 'not-configured' instead of crashing
// lodgements in an environment where notifications were never wired.
function createSnsNotifier(topicArn) {
  if (!topicArn) return null;
  let sns;
  let client;
  function load() {
    if (!sns) {
      sns = require('@aws-sdk/client-sns');
      client = new sns.SNSClient({});
    }
    return { sns, client };
  }
  return {
    async publish({ subject, message, attributes }) {
      const sdk = load();
      const result = await sdk.client.send(
        new sdk.sns.PublishCommand({
          TopicArn: topicArn,
          Subject: subject,
          Message: message,
          MessageAttributes: Object.fromEntries(
            Object.entries(attributes || {}).map(([name, value]) => [
              name,
              { DataType: 'String', StringValue: String(value) },
            ]),
          ),
        }),
      );
      return { messageId: result.MessageId };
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
      photoStore: createS3PhotoStore(process.env.PHOTO_BUCKET),
      notifier: createSnsNotifier(process.env.MANAGER_TOPIC_ARN),
      secret: process.env.STRATA_SECRET,
      managerSecret: process.env.MANAGER_SECRET,
    });
  }
  return cachedHandler(event);
}

let cachedDigestHandler = null;
async function lambdaDigestHandler() {
  if (!cachedDigestHandler) {
    cachedDigestHandler = createDigestHandler({
      store: createDynamoStore(process.env.TABLE_NAME),
      notifier: createSnsNotifier(process.env.MANAGER_TOPIC_ARN),
      buildingIds: process.env.DIGEST_BUILDING_IDS,
    });
  }
  return cachedDigestHandler();
}

module.exports = {
  createHandler,
  createDigestHandler,
  createDynamoStore,
  createS3PhotoStore,
  createSnsNotifier,
  handler: lambdaHandler,
  digestHandler: lambdaDigestHandler,
  // Exported for tests.
  secretMatches,
  encodeCursor,
  decodeCursor,
  marshall,
  unmarshall,
};
