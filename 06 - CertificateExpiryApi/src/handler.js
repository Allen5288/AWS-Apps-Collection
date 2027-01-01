'use strict';

// HTTP handler: record / list / get certificates (Day 1), the
// renewal and retire workflow (Day 2), document upload slots
// with landed-file verification (Day 3), and the scheduled daily
// warning check (Day 4, warningHandler below).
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
const {
  validateUploadRequest,
  objectKeyFor,
  sha256HexToBase64,
  verifyLandedFile,
  toPublicUpload,
  UPLOAD_SLOT_TTL_SECONDS,
} = require('./uploads');
const {
  warningCandidates,
  dateOnlyInTimeZone,
  buildWarningMessage,
} = require('./warnings');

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
//   createUploadSlot(slot) -> { created: true }
//                           | { created: false, existing: slot }
//   getUploadSlot(businessId, certificateId, uploadId) -> slot | null
//   completeUploadSlot({ slot, timestamp })
//     -> { completed: true }
//      | { completed: false, reason: 'not-pending', currentStatus }
//      | { completed: false, reason: 'certificate-not-active',
//          currentStatus }
//   rejectUploadSlot({ slot, timestamp, reasons })
//     -> { rejected: true } | { rejected: false, currentStatus }
//   expireUploadSlot({ slot, timestamp })
//     -> { expired: true } | { expired: false, currentStatus }
//   claimWarning({ businessId, certificateId, stage, timestamp })
//     -> { claimed: true } | { claimed: false }   (Day 4 send-once)
//   releaseWarningClaim({ businessId, certificateId, stage, timestamp })
//     -> { released: true } | { released: false } (publish rollback)
//
// Notifier interface (real SNS implementation below, fake in tests):
//   publish({ subject, message, attributes }) -> { messageId }

// Documents interface (real S3 implementation below, fake in tests):
//   createPresignedPut({ objectKey, contentType, sizeBytes, sha256,
//                        expiresInSeconds }) -> url
//   headObject(objectKey)
//     -> { contentLength, contentType, checksumSha256 } | null
//   deleteObject(objectKey) -> void
// The file itself never passes through this function: the caller PUTs
// straight to S3 with the presigned URL, and verification only heads
// the landed object. That keeps licence scans out of Lambda memory,
// logs and the 10-second timeout entirely.

// Keys: pk = BUSINESS#<businessId>
//       sk = CERT#<certificateId>  the record itself
//       sk = DUP#<fingerprint>     duplicate guard, one per active record
//       sk = UPLOAD#<certificateId>#<uploadId>  one upload slot
//       sk = UPLKEY#<sha256(certificateId|idempotencyKey)>
//                                  idempotency guard for slot creation
//       sk = WARN#<certificateId>#<stage>  Day 4 warning claim, one per
//                                  stage (action-required | expired)
// Record + guard are written in one conditional transaction, so the
// same policy recorded twice is a 409 decided by DynamoDB, not timing.
// Day 2 keeps that shape: a renewal writes the new record + its guard,
// marks the old record superseded and removes the old guard in ONE
// transaction, so the register can never show both records active (or
// neither) because a step failed halfway. Retiring likewise flips the
// status and removes the guard atomically; the record itself is kept
// as history and is never deleted.
function createHandler({ store, documents, secret, now, newId }) {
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


  // --- Day 3: document upload slots ---------------------------------
  //
  // Slot lifecycle: pending -> verified | rejected | expired. Only an
  // active certificate can take a document: paper belongs on the
  // current record, not on superseded history (renew first, then
  // upload the new paper to the new record).

  async function signSlot(slot) {
    const remainingSeconds = Math.floor(
      (Date.parse(slot.expiresAt) - Date.parse(clock())) / 1000,
    );
    const uploadUrl = await documents.createPresignedPut({
      objectKey: slot.objectKey,
      contentType: slot.contentType,
      sizeBytes: slot.sizeBytes,
      sha256: slot.sha256,
      expiresInSeconds: Math.min(UPLOAD_SLOT_TTL_SECONDS, remainingSeconds),
    });
    // The signature binds these headers: the PUT must send the exact
    // content type (and checksum, when declared) or S3 refuses it.
    // Content-Length is bound too; browsers and HTTP clients set it
    // from the body, so it is not listed as a header to set by hand.
    const requiredHeaders = { 'content-type': slot.contentType };
    if (slot.sha256) {
      requiredHeaders['x-amz-checksum-sha256'] = sha256HexToBase64(slot.sha256);
    }
    return toPublicUpload(slot, { uploadUrl, requiredHeaders });
  }

  async function createDocumentUpload(event) {
    if (!documents) {
      return json(503, { error: 'document uploads are not configured' });
    }
    const loaded = await loadActiveCertificate(event);
    if (loaded.error) return loaded.error;
    const { body, existing } = loaded;
    const { errors, value } = validateUploadRequest(body);
    if (errors.length > 0) {
      return json(400, { error: 'validation failed', errors });
    }
    const timestamp = clock();
    const uploadId = makeId();
    const slot = {
      uploadId,
      certificateId: existing.certificateId,
      businessId: existing.businessId,
      fileName: value.fileName,
      contentType: value.contentType,
      sizeBytes: value.sizeBytes,
      sha256: value.sha256,
      idempotencyKey: value.idempotencyKey,
      objectKey: objectKeyFor({
        businessId: existing.businessId,
        certificateId: existing.certificateId,
        uploadId,
        contentType: value.contentType,
      }),
      status: 'pending',
      expiresAt: new Date(
        Date.parse(timestamp) + UPLOAD_SLOT_TTL_SECONDS * 1000,
      ).toISOString(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const result = await store.createUploadSlot(slot);
    if (!result.created) {
      // Idempotent replay: same key, same slot. A pending slot gets a
      // fresh URL for its remaining lifetime; a settled slot is
      // reported as-is, and a rejected/expired one needs a new key
      // for a new attempt rather than silently reviving.
      const prior = result.existing;
      if (prior.status === 'pending' && Date.parse(clock()) < Date.parse(prior.expiresAt)) {
        return json(200, { upload: await signSlot(prior) });
      }
      if (prior.status === 'verified') {
        return json(200, { upload: toPublicUpload(prior) });
      }
      return json(409, {
        error: `upload slot for this idempotency key is ${prior.status}; use a new idempotency key for a new attempt`,
        upload: toPublicUpload(prior),
      });
    }
    return json(201, { upload: await signSlot(slot) });
  }

  async function verifyDocumentUpload(event) {
    if (!documents) {
      return json(503, { error: 'document uploads are not configured' });
    }
    const body = parseBody(event);
    if (body === undefined) {
      return json(400, { error: 'request body must be valid JSON' });
    }
    const businessId =
      body && typeof body.businessId === 'string' ? body.businessId.trim() : '';
    if (!businessId) {
      return json(400, { error: 'businessId is required' });
    }
    const certificateId = event.pathParameters && event.pathParameters.certificateId;
    const uploadId = event.pathParameters && event.pathParameters.uploadId;
    const existing = await store.getCertificate(businessId, certificateId);
    if (!existing) {
      return json(404, { error: 'certificate not found' });
    }
    const slot = await store.getUploadSlot(businessId, certificateId, uploadId);
    if (!slot) {
      return json(404, { error: 'upload slot not found' });
    }
    // Settled slots answer from the record, without touching S3:
    // verifying twice is the same answer, not a second decision.
    if (slot.status === 'verified') {
      return json(200, {
        certificate: toPublicCertificate(existing, dateOnlyOf(clock())),
        upload: toPublicUpload(slot),
      });
    }
    if (slot.status === 'rejected') {
      return json(409, {
        error: 'upload was rejected; create a new upload slot',
        upload: toPublicUpload(slot),
      });
    }
    if (slot.status === 'expired') {
      return json(410, {
        error: 'upload slot expired; create a new upload slot',
        upload: toPublicUpload(slot),
      });
    }
    const timestamp = clock();
    const head = await documents.headObject(slot.objectKey);
    if (!head) {
      if (Date.parse(timestamp) < Date.parse(slot.expiresAt)) {
        // Nothing has landed yet and the URL is still live: this is
        // "not yet", not a failure. The slot stays pending.
        return json(409, {
          error: 'uploaded file has not landed yet; upload first, then verify',
          upload: toPublicUpload(slot),
        });
      }
      await store.expireUploadSlot({ slot, timestamp });
      return json(410, {
        error: 'upload slot expired before any file landed; create a new upload slot',
        upload: toPublicUpload({ ...slot, status: 'expired' }),
      });
    }
    // A file that landed in time can be verified after the slot's
    // upload expiry: expiry governs the presigned PUT, not how long
    // the firm may take to press "verify" on bytes already on file.
    const { ok, reasons } = verifyLandedFile(slot, head);
    if (!ok || existing.status !== 'active') {
      const allReasons = ok
        ? [`certificate is ${existing.status}; document belongs on the active record`]
        : reasons;
      const rejected = await store.rejectUploadSlot({
        slot,
        timestamp,
        reasons: allReasons,
      });
      if (!rejected.rejected) {
        return json(409, {
          error: `upload slot is ${rejected.currentStatus}`,
          status: rejected.currentStatus,
        });
      }
      // Remove the unverified bytes so the private bucket only ever
      // holds paper that matched its declaration. If the delete
      // fails the slot is still rejected; the orphan is reported,
      // not hidden, and Day 5 retention sweeps it.
      let objectDeleted = true;
      try {
        await documents.deleteObject(slot.objectKey);
      } catch (err) {
        objectDeleted = false;
        console.error('rejected upload cleanup failed', err && err.name);
      }
      return json(422, {
        error: 'uploaded file did not match the upload slot declaration',
        reasons: allReasons,
        objectDeleted,
        upload: toPublicUpload({
          ...slot,
          status: 'rejected',
          rejectedAt: timestamp,
          rejectionReasons: allReasons,
        }),
      });
    }
    const completed = await store.completeUploadSlot({ slot, timestamp });
    if (!completed.completed) {
      return json(409, {
        error:
          completed.reason === 'certificate-not-active'
            ? `certificate is ${completed.currentStatus}; document belongs on the active record`
            : `upload slot is ${completed.currentStatus}`,
        status: completed.currentStatus,
      });
    }
    const updated = {
      ...existing,
      documentUploadId: slot.uploadId,
      documentFileName: slot.fileName,
      documentContentType: slot.contentType,
      documentSizeBytes: slot.sizeBytes,
      documentSha256: slot.sha256,
      documentObjectKey: slot.objectKey,
      documentVerifiedAt: timestamp,
      updatedAt: timestamp,
    };
    return json(200, {
      certificate: toPublicCertificate(updated, dateOnlyOf(timestamp)),
      upload: toPublicUpload({ ...slot, status: 'verified', verifiedAt: timestamp }),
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
      if (routeKey === 'POST /certificates/{certificateId}/document-uploads') {
        return await createDocumentUpload(event);
      }
      if (
        routeKey ===
        'POST /certificates/{certificateId}/document-uploads/{uploadId}/verify'
      ) {
        return await verifyDocumentUpload(event);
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
    PutCommand,
    DeleteCommand,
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

    // Slot + idempotency guard in one transaction, same shape as the
    // duplicate guard: whichever simultaneous retry writes the guard
    // first owns the slot, the other reads the winner back.
    async createUploadSlot(slot) {
      const pk = `BUSINESS#${slot.businessId}`;
      const slotItem = {
        pk,
        sk: `UPLOAD#${slot.certificateId}#${slot.uploadId}`,
        ...slot,
      };
      const items = [
        {
          Put: {
            TableName: tableName,
            Item: slotItem,
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
      ];
      let guardSk = null;
      if (slot.idempotencyKey) {
        guardSk = `UPLKEY#${crypto
          .createHash('sha256')
          .update(`${slot.certificateId}|${slot.idempotencyKey}`)
          .digest('hex')}`;
        items.push({
          Put: {
            TableName: tableName,
            Item: {
              pk,
              sk: guardSk,
              certificateId: slot.certificateId,
              uploadId: slot.uploadId,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        });
      }
      try {
        await doc.send(new TransactWriteCommand({ TransactItems: items }));
        return { created: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException' || !guardSk) throw err;
        const guard = await doc.send(
          new GetCommand({ TableName: tableName, Key: { pk, sk: guardSk } }),
        );
        if (!guard.Item) throw err;
        const existing = await this.getUploadSlot(
          slot.businessId,
          guard.Item.certificateId,
          guard.Item.uploadId,
        );
        return { created: false, existing };
      }
    },

    async getUploadSlot(businessId, certificateId, uploadId) {
      const result = await doc.send(
        new GetCommand({
          TableName: tableName,
          Key: {
            pk: `BUSINESS#${businessId}`,
            sk: `UPLOAD#${certificateId}#${uploadId}`,
          },
        }),
      );
      return result.Item || null;
    },

    // Verified is one transaction: slot pending -> verified and the
    // certificate gains its document summary, only while the
    // certificate is still active. A renewal landing between upload
    // and verify cancels the whole thing rather than attaching new
    // paper to superseded history.
    async completeUploadSlot({ slot, timestamp }) {
      const pk = `BUSINESS#${slot.businessId}`;
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: tableName,
                  Key: { pk, sk: `UPLOAD#${slot.certificateId}#${slot.uploadId}` },
                  UpdateExpression:
                    'SET #status = :verified, verifiedAt = :timestamp, ' +
                    'updatedAt = :timestamp',
                  ConditionExpression: '#status = :pending',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':verified': 'verified',
                    ':pending': 'pending',
                    ':timestamp': timestamp,
                  },
                },
              },
              {
                Update: {
                  TableName: tableName,
                  Key: { pk, sk: `CERT#${slot.certificateId}` },
                  UpdateExpression:
                    'SET documentUploadId = :uploadId, ' +
                    'documentFileName = :fileName, ' +
                    'documentContentType = :contentType, ' +
                    'documentSizeBytes = :sizeBytes, ' +
                    'documentSha256 = :sha256, ' +
                    'documentObjectKey = :objectKey, ' +
                    'documentVerifiedAt = :timestamp, ' +
                    'updatedAt = :timestamp',
                  ConditionExpression: '#status = :active',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':active': 'active',
                    ':uploadId': slot.uploadId,
                    ':fileName': slot.fileName,
                    ':contentType': slot.contentType,
                    ':sizeBytes': slot.sizeBytes,
                    ':sha256': slot.sha256,
                    ':objectKey': slot.objectKey,
                    ':timestamp': timestamp,
                  },
                },
              },
            ],
          }),
        );
        return { completed: true };
      } catch (err) {
        if (err.name !== 'TransactionCanceledException') throw err;
        const currentSlot = await this.getUploadSlot(
          slot.businessId,
          slot.certificateId,
          slot.uploadId,
        );
        if (!currentSlot || currentSlot.status !== 'pending') {
          return {
            completed: false,
            reason: 'not-pending',
            currentStatus: currentSlot ? currentSlot.status : 'unknown',
          };
        }
        const cert = await this.getCertificate(slot.businessId, slot.certificateId);
        return {
          completed: false,
          reason: 'certificate-not-active',
          currentStatus: cert ? cert.status : 'unknown',
        };
      }
    },

    // Rejected / expired touch the slot only. The certificate keeps
    // whatever verified document it already had: a failed replacement
    // upload must not erase good paper already on file.
    async rejectUploadSlot({ slot, timestamp, reasons }) {
      return settleSlot(this, slot, {
        status: 'rejected',
        timestamp,
        extra: 'rejectedAt = :timestamp, rejectionReasons = :reasons, ',
        values: { ':reasons': reasons },
        resultKey: 'rejected',
      });
    },

    async expireUploadSlot({ slot, timestamp }) {
      return settleSlot(this, slot, {
        status: 'expired',
        timestamp,
        extra: '',
        values: {},
        resultKey: 'expired',
      });
    },

    // Day 4 send-once claim: the first check to write the WARN# item
    // owns that stage's warning for that record; every later check
    // finds it taken and stays quiet. The claim is written before
    // publishing and released if publishing fails (see
    // createWarningHandler), so a failed publish is retried tomorrow
    // rather than swallowed.
    async claimWarning({ businessId, certificateId, stage, timestamp }) {
      try {
        await doc.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              pk: `BUSINESS#${businessId}`,
              sk: `WARN#${certificateId}#${stage}`,
              businessId,
              certificateId,
              stage,
              claimedAt: timestamp,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
        return { claimed: true };
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
        return { claimed: false };
      }
    },

    // Roll back a claim after a failed publish. The claimedAt
    // condition means only the run that took the claim can release
    // it; a claim from another run is never deleted here.
    async releaseWarningClaim({ businessId, certificateId, stage, timestamp }) {
      try {
        await doc.send(
          new DeleteCommand({
            TableName: tableName,
            Key: {
              pk: `BUSINESS#${businessId}`,
              sk: `WARN#${certificateId}#${stage}`,
            },
            ConditionExpression: 'claimedAt = :timestamp',
            ExpressionAttributeValues: { ':timestamp': timestamp },
          }),
        );
        return { released: true };
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
        return { released: false };
      }
    },
  };

  async function settleSlot(store, slot, { status, timestamp, extra, values, resultKey }) {
    const pk = `BUSINESS#${slot.businessId}`;
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tableName,
                Key: { pk, sk: `UPLOAD#${slot.certificateId}#${slot.uploadId}` },
                UpdateExpression:
                  `SET #status = :settled, ${extra}updatedAt = :timestamp`,
                ConditionExpression: '#status = :pending',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':settled': status,
                  ':pending': 'pending',
                  ':timestamp': timestamp,
                  ...values,
                },
              },
            },
          ],
        }),
      );
      return { [resultKey]: true };
    } catch (err) {
      if (err.name !== 'TransactionCanceledException') throw err;
      const current = await store.getUploadSlot(
        slot.businessId,
        slot.certificateId,
        slot.uploadId,
      );
      return {
        [resultKey]: false,
        currentStatus: current ? current.status : 'unknown',
      };
    }
  }
}

// --- Real S3 documents store (lazy SDK require) ----------------------
//
// The bucket is private (public access blocked in the template); the
// only way in is a presigned PUT signed with this function's role,
// bound to one server-generated key, the exact content type and byte
// count, and the declared SHA-256 when given. HeadObject needs
// s3:GetObject on the object, so the role can read under the
// certificates/ prefix — unavoidable for verification, and scoped to
// that prefix in the template. No ListBucket, no access outside it.
function createS3Documents(bucketName) {
  const {
    S3Client,
    PutObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
  } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const client = new S3Client({});

  return {
    async createPresignedPut({
      objectKey,
      contentType,
      sizeBytes,
      sha256,
      expiresInSeconds,
    }) {
      const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        ContentType: contentType,
        ContentLength: sizeBytes,
        ...(sha256 ? { ChecksumSHA256: sha256HexToBase64(sha256) } : {}),
      });
      return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
    },

    async headObject(objectKey) {
      try {
        const result = await client.send(
          new HeadObjectCommand({
            Bucket: bucketName,
            Key: objectKey,
            ChecksumMode: 'ENABLED',
          }),
        );
        return {
          contentLength: result.ContentLength,
          contentType: result.ContentType,
          checksumSha256: result.ChecksumSHA256 || null,
        };
      } catch (err) {
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
          return null;
        }
        throw err;
      }
    },

    async deleteObject(objectKey) {
      await client.send(
        new DeleteObjectCommand({ Bucket: bucketName, Key: objectKey }),
      );
    },
  };
}

// --- Day 4: scheduled daily warning check ---------------------------
//
// Invoked on a schedule (template.yaml), not over HTTP, by a second
// function that never sees the shared secret or the documents bucket.
// For each configured business it pages the register (Query per
// business — still no Scan), works out which active records have
// newly entered their warning window or newly expired, claims each
// such warning exactly once, and publishes one SNS message per
// business. A quiet day publishes nothing.
//
// Claim before publish, release on failure: if claiming or
// publishing throws, every claim taken for that business is released
// and the error is rethrown, so tomorrow's check retries the same
// warnings and the function's error alarm fires today. The one
// window this cannot close is a crash between claim and publish
// (that stage's warning is lost, though an action-required loss
// still gets its expired warning later) and a publish whose outcome
// is unknown (released claims may warn again tomorrow — a duplicate
// is better than silence about lapsed insurance).
// Misconfiguration throws rather than returning quietly, for the same
// reason: a warning check that silently never runs is the failure
// this case exists to prevent.
function createWarningHandler({ store, notifier, businessIds, timeZone, now }) {
  const clock = now || (() => new Date().toISOString());
  const zone = timeZone || 'Australia/Sydney';
  const businesses = [...new Set(
    (Array.isArray(businessIds)
      ? businessIds
      : String(businessIds || '').split(','))
      .map((id) => String(id).trim())
      .filter(Boolean),
  )];

  async function warnBusiness(businessId, asOf, timestamp) {
    const items = [];
    let cursorKey = null;
    do {
      const page = await store.listCertificates(businessId, {
        limit: 100,
        cursorKey,
      });
      items.push(...page.items);
      cursorKey = page.lastKey;
    } while (cursorKey);

    const claimed = [];
    try {
      for (const candidate of warningCandidates(items, asOf)) {
        const result = await store.claimWarning({
          businessId,
          certificateId: candidate.item.certificateId,
          stage: candidate.stage,
          timestamp,
        });
        if (result.claimed) claimed.push(candidate);
      }
      const message = buildWarningMessage(claimed, { businessId, asOf });
      if (!message) {
        return { businessId, sent: false, count: 0, expiredCount: 0, actionRequiredCount: 0 };
      }
      const sent = await notifier.publish(message);
      return {
        businessId,
        sent: true,
        count: message.count,
        expiredCount: message.expiredCount,
        actionRequiredCount: message.actionRequiredCount,
        ...(sent && sent.messageId ? { messageId: sent.messageId } : {}),
      };
    } catch (err) {
      // Release every claim this run took for this business so the
      // warnings are retried, then surface the failure. A release
      // that itself fails is logged, not hidden: that claim stays
      // taken and its warning will not retry, which the alarm and
      // this log line are the evidence for.
      for (const candidate of claimed) {
        try {
          await store.releaseWarningClaim({
            businessId,
            certificateId: candidate.item.certificateId,
            stage: candidate.stage,
            timestamp,
          });
        } catch (releaseErr) {
          console.error(
            'warning claim release failed',
            candidate.item.certificateId,
            candidate.stage,
            releaseErr && releaseErr.name,
          );
        }
      }
      throw err;
    }
  }

  return async function warningHandler() {
    if (!notifier) throw new Error('warning topic is not configured');
    if (businesses.length === 0) {
      throw new Error('no warning business ids are configured');
    }
    const timestamp = clock();
    // "Today" in the firm's timezone, not UTC: the 21:00 UTC
    // schedule is tomorrow morning in Sydney.
    const asOf = dateOnlyInTimeZone(timestamp, zone);
    const results = [];
    for (const businessId of businesses) {
      results.push(await warnBusiness(businessId, asOf, timestamp));
    }
    return {
      asOf,
      sent: results.filter((r) => r.sent).length,
      count: results.reduce((sum, r) => sum + r.count, 0),
      businesses: results,
    };
  };
}

// Real notifier. Same lazy-require pattern as the other stores: the
// SDK v3 SNS client is bundled with the Lambda runtime, so tests
// inject a fake and never touch AWS. Returns null without a topic ARN
// so the warning handler can fail loudly on misconfiguration.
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

let cachedHandler = null;

async function lambdaHandler(event) {
  if (!cachedHandler) {
    cachedHandler = createHandler({
      store: createDynamoStore(process.env.TABLE_NAME),
      documents: process.env.DOCUMENT_BUCKET
        ? createS3Documents(process.env.DOCUMENT_BUCKET)
        : null,
      secret: process.env.CERTIFICATE_SECRET,
    });
  }
  return cachedHandler(event);
}

let cachedWarningHandler = null;

async function lambdaWarningHandler() {
  if (!cachedWarningHandler) {
    cachedWarningHandler = createWarningHandler({
      store: createDynamoStore(process.env.TABLE_NAME),
      notifier: createSnsNotifier(process.env.WARNING_TOPIC_ARN),
      businessIds: process.env.WARNING_BUSINESS_IDS,
      timeZone: process.env.WARNING_TIME_ZONE,
    });
  }
  return cachedWarningHandler();
}

module.exports = {
  createHandler,
  createWarningHandler,
  createDynamoStore,
  createS3Documents,
  createSnsNotifier,
  handler: lambdaHandler,
  warningHandler: lambdaWarningHandler,
};
