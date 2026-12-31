'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createHandler } = require('../src/handler');

const SECRET = 'test-secret-value';

function fakeStore() {
  const records = new Map(); // businessId|certificateId -> item
  const guards = new Map(); // businessId|fingerprint -> certificateId
  const slots = new Map(); // businessId|certificateId|uploadId -> slot
  const uploadKeys = new Map(); // certificateId|idempotencyKey -> uploadId
  return {
    records,
    slots,
    async createCertificate(item) {
      const guardKey = `${item.businessId}|${item.fingerprint}`;
      if (guards.has(guardKey)) {
        return { created: false, existingCertificateId: guards.get(guardKey) };
      }
      guards.set(guardKey, item.certificateId);
      records.set(`${item.businessId}|${item.certificateId}`, item);
      return { created: true };
    },
    async getCertificate(businessId, certificateId) {
      return records.get(`${businessId}|${certificateId}`) || null;
    },
    async listCertificates(businessId, { limit }) {
      const items = [...records.values()]
        .filter((i) => i.businessId === businessId)
        .slice(0, limit);
      return { items, lastKey: null };
    },
    // Same contract as the DynamoDB transaction: every condition is
    // checked before anything is written, so a failed renewal leaves
    // both records untouched.
    async renewCertificate({ existing, renewal, timestamp }) {
      const current = records.get(`${existing.businessId}|${existing.certificateId}`);
      if (!current || current.status !== 'active') {
        return {
          renewed: false,
          reason: 'not-active',
          currentStatus: current ? current.status : 'unknown',
        };
      }
      const guardKey = `${renewal.businessId}|${renewal.fingerprint}`;
      if (guards.has(guardKey)) {
        return {
          renewed: false,
          reason: 'duplicate',
          existingCertificateId: guards.get(guardKey),
        };
      }
      guards.delete(`${existing.businessId}|${existing.fingerprint}`);
      guards.set(guardKey, renewal.certificateId);
      records.set(`${renewal.businessId}|${renewal.certificateId}`, renewal);
      records.set(`${existing.businessId}|${existing.certificateId}`, {
        ...current,
        status: 'superseded',
        supersededByCertificateId: renewal.certificateId,
        supersededAt: timestamp,
        updatedAt: timestamp,
      });
      return { renewed: true };
    },
    async retireCertificate({ existing, timestamp, reason }) {
      const current = records.get(`${existing.businessId}|${existing.certificateId}`);
      if (!current || current.status !== 'active') {
        return { retired: false, currentStatus: current ? current.status : 'unknown' };
      }
      guards.delete(`${existing.businessId}|${existing.fingerprint}`);
      records.set(`${existing.businessId}|${existing.certificateId}`, {
        ...current,
        status: 'retired',
        retiredAt: timestamp,
        retireReason: reason,
        updatedAt: timestamp,
      });
      return { retired: true };
    },
    // Same contract as the DynamoDB transactions: conditions checked
    // before any write, idempotency guard decides simultaneous retries.
    async createUploadSlot(slot) {
      if (slot.idempotencyKey) {
        const key = `${slot.certificateId}|${slot.idempotencyKey}`;
        if (uploadKeys.has(key)) {
          return {
            created: false,
            existing: slots.get(
              `${slot.businessId}|${slot.certificateId}|${uploadKeys.get(key)}`,
            ),
          };
        }
        uploadKeys.set(key, slot.uploadId);
      }
      slots.set(`${slot.businessId}|${slot.certificateId}|${slot.uploadId}`, slot);
      return { created: true };
    },
    async getUploadSlot(businessId, certificateId, uploadId) {
      return slots.get(`${businessId}|${certificateId}|${uploadId}`) || null;
    },
    async completeUploadSlot({ slot, timestamp }) {
      const key = `${slot.businessId}|${slot.certificateId}|${slot.uploadId}`;
      const current = slots.get(key);
      if (!current || current.status !== 'pending') {
        return {
          completed: false,
          reason: 'not-pending',
          currentStatus: current ? current.status : 'unknown',
        };
      }
      const certKey = `${slot.businessId}|${slot.certificateId}`;
      const cert = records.get(certKey);
      if (!cert || cert.status !== 'active') {
        return {
          completed: false,
          reason: 'certificate-not-active',
          currentStatus: cert ? cert.status : 'unknown',
        };
      }
      slots.set(key, { ...current, status: 'verified', verifiedAt: timestamp, updatedAt: timestamp });
      records.set(certKey, {
        ...cert,
        documentUploadId: slot.uploadId,
        documentFileName: slot.fileName,
        documentContentType: slot.contentType,
        documentSizeBytes: slot.sizeBytes,
        documentSha256: slot.sha256,
        documentObjectKey: slot.objectKey,
        documentVerifiedAt: timestamp,
        updatedAt: timestamp,
      });
      return { completed: true };
    },
    async rejectUploadSlot({ slot, timestamp, reasons }) {
      const key = `${slot.businessId}|${slot.certificateId}|${slot.uploadId}`;
      const current = slots.get(key);
      if (!current || current.status !== 'pending') {
        return { rejected: false, currentStatus: current ? current.status : 'unknown' };
      }
      slots.set(key, {
        ...current,
        status: 'rejected',
        rejectedAt: timestamp,
        rejectionReasons: reasons,
        updatedAt: timestamp,
      });
      return { rejected: true };
    },
    async expireUploadSlot({ slot, timestamp }) {
      const key = `${slot.businessId}|${slot.certificateId}|${slot.uploadId}`;
      const current = slots.get(key);
      if (!current || current.status !== 'pending') {
        return { expired: false, currentStatus: current ? current.status : 'unknown' };
      }
      slots.set(key, { ...current, status: 'expired', updatedAt: timestamp });
      return { expired: true };
    },
  };
}

// Fake S3: presigning records what would be signed; tests "land" a
// file by putting a head result under the slot's object key.
function fakeDocuments() {
  const objects = new Map(); // objectKey -> head result
  const signed = [];
  const deleted = [];
  return {
    objects,
    signed,
    deleted,
    async createPresignedPut(args) {
      signed.push(args);
      return `https://documents.example.invalid/${args.objectKey}?signed=1`;
    },
    async headObject(objectKey) {
      return objects.get(objectKey) || null;
    },
    async deleteObject(objectKey) {
      deleted.push(objectKey);
      objects.delete(objectKey);
    },
  };
}

function makeHandler(store, documents, clockRef) {
  let n = 0;
  return createHandler({
    store: store || fakeStore(),
    documents: documents === undefined ? fakeDocuments() : documents,
    secret: SECRET,
    now: () => (clockRef ? clockRef.value : '2026-12-30T00:00:00.000Z'),
    newId: () => `cert-${++n}`,
  });
}

function event(routeKey, { body, query, path } = {}) {
  return {
    routeKey,
    headers: { 'x-certificate-secret': SECRET },
    body: body === undefined ? undefined : JSON.stringify(body),
    queryStringParameters: query || {},
    pathParameters: path || {},
  };
}

const PAYLOAD = {
  businessId: 'sparkies-r-us',
  holderType: 'business',
  holderName: 'Sparkies R Us',
  certificateType: 'insurance',
  issuer: 'Example Insurance Co',
  expiresOn: '2027-02-15',
};

test('create returns 201 with derived expiry view', async () => {
  const handler = makeHandler();
  const res = await handler(event('POST /certificates', { body: PAYLOAD }));
  assert.equal(res.statusCode, 201);
  const { certificate } = JSON.parse(res.body);
  assert.equal(certificate.certificateId, 'cert-1');
  assert.equal(certificate.daysUntilExpiry, 47);
  assert.equal(certificate.bucket, 'due-90');
  assert.equal(certificate.actionRequired, true);
});

test('duplicate recording is a 409 naming the existing record', async () => {
  const handler = makeHandler();
  await handler(event('POST /certificates', { body: PAYLOAD }));
  const res = await handler(
    event('POST /certificates', { body: { ...PAYLOAD, holderName: 'sparkies r us' } }),
  );
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).existingCertificateId, 'cert-1');
});

test('renewal with a new expiry date is not a duplicate', async () => {
  const handler = makeHandler();
  await handler(event('POST /certificates', { body: PAYLOAD }));
  const res = await handler(
    event('POST /certificates', { body: { ...PAYLOAD, expiresOn: '2028-02-15' } }),
  );
  assert.equal(res.statusCode, 201);
});

test('missing or wrong secret is 401 before anything else', async () => {
  const handler = makeHandler();
  const noSecret = event('GET /certificates', { query: { businessId: 'x' } });
  noSecret.headers = {};
  assert.equal((await handler(noSecret)).statusCode, 401);
  const wrong = event('GET /certificates', { query: { businessId: 'x' } });
  wrong.headers = { 'x-certificate-secret': 'wrong-secret-value' };
  assert.equal((await handler(wrong)).statusCode, 401);
});

test('invalid JSON and validation failures are 400', async () => {
  const handler = makeHandler();
  const badJson = event('POST /certificates');
  badJson.body = '{nope';
  assert.equal((await handler(badJson)).statusCode, 400);
  const res = await handler(event('POST /certificates', { body: { businessId: 'x' } }));
  assert.equal(res.statusCode, 400);
  assert.ok(JSON.parse(res.body).errors.length > 1);
});

test('list is soonest-expiry first and filters work', async () => {
  const handler = makeHandler();
  await handler(event('POST /certificates', { body: PAYLOAD }));
  await handler(event('POST /certificates', {
    body: { ...PAYLOAD, certificateType: 'vehicle-registration', holderType: 'vehicle', holderName: 'Ute ABC123', expiresOn: '2027-09-01' },
  }));
  await handler(event('POST /certificates', {
    body: { ...PAYLOAD, certificateType: 'first-aid', holderType: 'person', holderName: 'Jamie Lee', expiresOn: '2026-12-01' },
  }));

  const all = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us' } }),
  )).body);
  assert.deepEqual(
    all.certificates.map((c) => c.certificateType),
    ['first-aid', 'insurance', 'vehicle-registration'],
  );

  const action = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', actionRequired: 'true' } }),
  )).body);
  assert.deepEqual(
    action.certificates.map((c) => c.certificateType),
    ['first-aid', 'insurance'],
  );

  const expired = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', bucket: 'expired' } }),
  )).body);
  assert.equal(expired.certificates.length, 1);
});

test('asOf moves the derived view without touching stored data', async () => {
  const handler = makeHandler();
  await handler(event('POST /certificates', { body: PAYLOAD }));
  const later = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', asOf: '2027-03-01' } }),
  )).body);
  assert.equal(later.certificates[0].bucket, 'expired');
  assert.equal(later.asOf, '2027-03-01');
  const bad = await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', asOf: '2027-02-30' } }),
  );
  assert.equal(bad.statusCode, 400);
});

test('get one, and another business id is the same 404', async () => {
  const handler = makeHandler();
  await handler(event('POST /certificates', { body: PAYLOAD }));
  const ok = await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(ok.statusCode, 200);
  const other = await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'someone-else' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(other.statusCode, 404);
});

test('list requires businessId and a sane limit', async () => {
  const handler = makeHandler();
  assert.equal((await handler(event('GET /certificates'))).statusCode, 400);
  const res = await handler(event('GET /certificates', {
    query: { businessId: 'x', limit: '0' },
  }));
  assert.equal(res.statusCode, 400);
});

// --- Day 2: renewal supersede + retire -------------------------------

async function createOne(handler, overrides = {}) {
  const res = await handler(event('POST /certificates', { body: { ...PAYLOAD, ...overrides } }));
  assert.equal(res.statusCode, 201);
  return JSON.parse(res.body).certificate;
}

test('renewal supersedes the old record and keeps the chain', async () => {
  const handler = makeHandler();
  await createOne(handler);
  const res = await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2028-02-15', certificateNumber: 'POL-2' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(res.statusCode, 201);
  const { certificate, superseded } = JSON.parse(res.body);
  assert.equal(certificate.certificateId, 'cert-2');
  assert.equal(certificate.status, 'active');
  assert.equal(certificate.supersedesCertificateId, 'cert-1');
  assert.equal(certificate.certificateNumber, 'POL-2');
  assert.equal(certificate.issuer, null); // not carried from old paper
  assert.equal(certificate.leadDays, 60); // warning window carried over
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.supersededByCertificateId, 'cert-2');
  assert.equal(superseded.actionRequired, false);

  // The old record is still readable as history.
  const old = JSON.parse((await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }))).body).certificate;
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededByCertificateId, 'cert-2');
});

test('list shows active only by default; status=all shows history', async () => {
  const handler = makeHandler();
  await createOne(handler);
  await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2028-02-15' },
    path: { certificateId: 'cert-1' },
  }));
  const active = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us' } }),
  )).body);
  assert.deepEqual(active.certificates.map((c) => c.certificateId), ['cert-2']);
  const all = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', status: 'all' } }),
  )).body);
  assert.equal(all.certificates.length, 2);
  const history = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', status: 'superseded' } }),
  )).body);
  assert.deepEqual(history.certificates.map((c) => c.certificateId), ['cert-1']);
  const bad = await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', status: 'gone' } }),
  );
  assert.equal(bad.statusCode, 400);
});

test('renewing a superseded or retired record is a 409', async () => {
  const handler = makeHandler();
  await createOne(handler);
  await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2028-02-15' },
    path: { certificateId: 'cert-1' },
  }));
  const again = await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2029-02-15' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(again.statusCode, 409);
  assert.equal(JSON.parse(again.body).status, 'superseded');
  assert.equal(JSON.parse(again.body).supersededByCertificateId, 'cert-2');
});

test('renewal expiry must be later than the current expiry', async () => {
  const handler = makeHandler();
  await createOne(handler);
  for (const expiresOn of ['2027-02-15', '2026-02-15']) {
    const res = await handler(event('POST /certificates/{certificateId}/renew', {
      body: { businessId: 'sparkies-r-us', expiresOn },
      path: { certificateId: 'cert-1' },
    }));
    assert.equal(res.statusCode, 400);
    assert.ok(JSON.parse(res.body).errors.some((e) => e.includes('after the current expiry')));
  }
});

test('renewal that duplicates another active record is a 409 and changes nothing', async () => {
  const handler = makeHandler();
  await createOne(handler); // cert-1, expires 2027-02-15
  await createOne(handler, { expiresOn: '2028-02-15' }); // cert-2, same holder/type
  const res = await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2028-02-15' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).existingCertificateId, 'cert-2');
  const list = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us', status: 'all' } }),
  )).body);
  assert.ok(list.certificates.every((c) => c.status === 'active'));
});

test('retire stops the warning, keeps history, frees the duplicate guard', async () => {
  const handler = makeHandler();
  await createOne(handler, {
    holderType: 'person', holderName: 'Jamie Lee',
    certificateType: 'first-aid', expiresOn: '2027-01-10',
  });
  const res = await handler(event('POST /certificates/{certificateId}/retire', {
    body: { businessId: 'sparkies-r-us', reason: 'holder-left' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(res.statusCode, 200);
  const { certificate } = JSON.parse(res.body);
  assert.equal(certificate.status, 'retired');
  assert.equal(certificate.retireReason, 'holder-left');
  assert.equal(certificate.actionRequired, false);

  const active = JSON.parse((await handler(
    event('GET /certificates', { query: { businessId: 'sparkies-r-us' } }),
  )).body);
  assert.equal(active.certificates.length, 0);

  // The same paper recorded again (holder rejoined) is not a duplicate
  // of the retired history record.
  const again = await handler(event('POST /certificates', {
    body: {
      ...PAYLOAD, holderType: 'person', holderName: 'Jamie Lee',
      certificateType: 'first-aid', expiresOn: '2027-01-10',
    },
  }));
  assert.equal(again.statusCode, 201);
});

test('retiring twice is a 409; unknown reason is a 400', async () => {
  const handler = makeHandler();
  await createOne(handler);
  const badReason = await handler(event('POST /certificates/{certificateId}/retire', {
    body: { businessId: 'sparkies-r-us', reason: 'because' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(badReason.statusCode, 400);
  await handler(event('POST /certificates/{certificateId}/retire', {
    body: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }));
  const twice = await handler(event('POST /certificates/{certificateId}/retire', {
    body: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(twice.statusCode, 409);
  assert.equal(JSON.parse(twice.body).status, 'retired');
});

test('renew/retire for another business is the same 404; missing businessId is 400', async () => {
  const handler = makeHandler();
  await createOne(handler);
  for (const route of ['POST /certificates/{certificateId}/renew', 'POST /certificates/{certificateId}/retire']) {
    const other = await handler(event(route, {
      body: { businessId: 'someone-else', expiresOn: '2028-02-15' },
      path: { certificateId: 'cert-1' },
    }));
    assert.equal(other.statusCode, 404);
    const missing = await handler(event(route, {
      body: { expiresOn: '2028-02-15' },
      path: { certificateId: 'cert-1' },
    }));
    assert.equal(missing.statusCode, 400);
  }
});

// --- Day 3: document upload slots + landed-file verification ---------

const UPLOAD = {
  businessId: 'sparkies-r-us',
  fileName: 'insurance-policy.pdf',
  contentType: 'application/pdf',
  sizeBytes: 123456,
};

async function createSlot(handler, overrides = {}, certificateId = 'cert-1') {
  const res = await handler(event('POST /certificates/{certificateId}/document-uploads', {
    body: { ...UPLOAD, ...overrides },
    path: { certificateId },
  }));
  return res;
}

function verifyEvent(uploadId, certificateId = 'cert-1', businessId = 'sparkies-r-us') {
  return event('POST /certificates/{certificateId}/document-uploads/{uploadId}/verify', {
    body: { businessId },
    path: { certificateId, uploadId },
  });
}

test('upload slot is a presigned PUT bound to the exact declaration', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const sha256 = crypto.createHash('sha256').update('paper').digest('hex');
  const res = await createSlot(handler, { sha256 });
  assert.equal(res.statusCode, 201);
  const { upload } = JSON.parse(res.body);
  assert.equal(upload.status, 'pending');
  assert.equal(upload.method, 'PUT');
  assert.equal(upload.expiresAt, '2026-12-30T00:15:00.000Z'); // 15 minutes
  assert.equal(upload.requiredHeaders['content-type'], 'application/pdf');
  assert.equal(
    upload.requiredHeaders['x-amz-checksum-sha256'],
    Buffer.from(sha256, 'hex').toString('base64'),
  );
  assert.equal(upload.objectKey, undefined); // bucket layout stays private
  assert.equal(documents.signed.length, 1);
  assert.equal(documents.signed[0].contentType, 'application/pdf');
  assert.equal(documents.signed[0].sizeBytes, 123456);
  assert.equal(documents.signed[0].expiresInSeconds, 900);
  assert.match(documents.signed[0].objectKey, /^certificates\/[0-9a-f]{16}\/cert-1\//);

  const cert = JSON.parse((await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }))).body).certificate;
  assert.equal(cert.document, null); // pending paper is not on file yet
});

test('slot creation validates, needs an active record, hides other businesses', async () => {
  const handler = makeHandler();
  await createOne(handler);
  const badType = await createSlot(handler, { contentType: 'text/html', fileName: 'x.html' });
  assert.equal(badType.statusCode, 400);
  const tooBig = await createSlot(handler, { sizeBytes: 11 * 1024 * 1024 });
  assert.equal(tooBig.statusCode, 400);
  const other = await handler(event('POST /certificates/{certificateId}/document-uploads', {
    body: { ...UPLOAD, businessId: 'someone-else' },
    path: { certificateId: 'cert-1' },
  }));
  assert.equal(other.statusCode, 404);

  await handler(event('POST /certificates/{certificateId}/retire', {
    body: { businessId: 'sparkies-r-us', reason: 'no-longer-required' },
    path: { certificateId: 'cert-1' },
  }));
  const retired = await createSlot(handler);
  assert.equal(retired.statusCode, 409);
  assert.equal(JSON.parse(retired.body).status, 'retired');

  const unconfigured = makeHandler(fakeStore(), null);
  await createOne(unconfigured);
  assert.equal((await createSlot(unconfigured)).statusCode, 503);
});

test('verify marks the document on file only when the landed file matches', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const sha256 = crypto.createHash('sha256').update('paper').digest('hex');
  const { upload } = JSON.parse((await createSlot(handler, { sha256 })).body);

  // Nothing landed yet: retryable, slot stays pending.
  const early = await handler(verifyEvent(upload.uploadId));
  assert.equal(early.statusCode, 409);
  assert.match(JSON.parse(early.body).error, /has not landed yet/);

  documents.objects.set(documents.signed[0].objectKey, {
    contentLength: 123456,
    contentType: 'application/pdf',
    checksumSha256: Buffer.from(sha256, 'hex').toString('base64'),
  });
  const res = await handler(verifyEvent(upload.uploadId));
  assert.equal(res.statusCode, 200);
  const { certificate, upload: verified } = JSON.parse(res.body);
  assert.equal(verified.status, 'verified');
  assert.equal(certificate.document.status, 'verified');
  assert.equal(certificate.document.fileName, 'insurance-policy.pdf');
  assert.equal(certificate.document.sha256, sha256);
  assert.equal(certificate.document.objectKey, undefined);

  // Verifying again is the same answer, not a second decision.
  assert.equal((await handler(verifyEvent(upload.uploadId))).statusCode, 200);
  const cert = JSON.parse((await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }))).body).certificate;
  assert.equal(cert.document.uploadId, upload.uploadId);
});

test('mismatched landed file is rejected, deleted, and never reaches the record', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const { upload } = JSON.parse((await createSlot(handler)).body);
  documents.objects.set(documents.signed[0].objectKey, {
    contentLength: 999,
    contentType: 'image/png',
    checksumSha256: null,
  });
  const res = await handler(verifyEvent(upload.uploadId));
  assert.equal(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.equal(body.reasons.length, 2); // size and type
  assert.equal(body.objectDeleted, true);
  assert.deepEqual(documents.deleted, [documents.signed[0].objectKey]);
  assert.equal(body.upload.status, 'rejected');

  assert.equal((await handler(verifyEvent(upload.uploadId))).statusCode, 409);
  const cert = JSON.parse((await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }))).body).certificate;
  assert.equal(cert.document, null);
});

test('a rejected replacement upload keeps the verified document already on file', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const first = JSON.parse((await createSlot(handler)).body).upload;
  documents.objects.set(documents.signed[0].objectKey, {
    contentLength: 123456, contentType: 'application/pdf', checksumSha256: null,
  });
  assert.equal((await handler(verifyEvent(first.uploadId))).statusCode, 200);

  const second = JSON.parse((await createSlot(handler, { fileName: 'replacement.pdf' })).body).upload;
  documents.objects.set(documents.signed[1].objectKey, {
    contentLength: 1, contentType: 'application/pdf', checksumSha256: null,
  });
  assert.equal((await handler(verifyEvent(second.uploadId))).statusCode, 422);
  const cert = JSON.parse((await handler(event('GET /certificates/{certificateId}', {
    query: { businessId: 'sparkies-r-us' },
    path: { certificateId: 'cert-1' },
  }))).body).certificate;
  assert.equal(cert.document.uploadId, first.uploadId); // good paper kept
});

test('slot with nothing landed expires; file landed in time verifies after expiry', async () => {
  const clockRef = { value: '2026-12-30T00:00:00.000Z' };
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents, clockRef);
  await createOne(handler);
  const stale = JSON.parse((await createSlot(handler)).body).upload;
  const landed = JSON.parse((await createSlot(handler, { fileName: 'landed.pdf' })).body).upload;
  documents.objects.set(documents.signed[1].objectKey, {
    contentLength: 123456, contentType: 'application/pdf', checksumSha256: null,
  });

  clockRef.value = '2026-12-30T01:00:00.000Z'; // past the 15-minute slot
  const expired = await handler(verifyEvent(stale.uploadId));
  assert.equal(expired.statusCode, 410);
  assert.equal(JSON.parse(expired.body).upload.status, 'expired');
  assert.equal((await handler(verifyEvent(stale.uploadId))).statusCode, 410);

  const late = await handler(verifyEvent(landed.uploadId));
  assert.equal(late.statusCode, 200); // bytes landed in time still count
});

test('idempotency key replays the same slot instead of minting a second', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const first = await createSlot(handler, { idempotencyKey: 'attempt-1' });
  assert.equal(first.statusCode, 201);
  const replay = await createSlot(handler, { idempotencyKey: 'attempt-1' });
  assert.equal(replay.statusCode, 200);
  assert.equal(
    JSON.parse(replay.body).upload.uploadId,
    JSON.parse(first.body).upload.uploadId,
  );
  assert.ok(JSON.parse(replay.body).upload.uploadUrl); // fresh URL, same slot

  const { upload } = JSON.parse(first.body);
  documents.objects.set(documents.signed[0].objectKey, {
    contentLength: 123456, contentType: 'application/pdf', checksumSha256: null,
  });
  await handler(verifyEvent(upload.uploadId));
  const settled = await createSlot(handler, { idempotencyKey: 'attempt-1' });
  assert.equal(settled.statusCode, 200);
  assert.equal(JSON.parse(settled.body).upload.status, 'verified');
  assert.equal(JSON.parse(settled.body).upload.uploadUrl, undefined);
});

test('document for a record superseded mid-upload is rejected and cleaned up', async () => {
  const documents = fakeDocuments();
  const handler = makeHandler(fakeStore(), documents);
  await createOne(handler);
  const { upload } = JSON.parse((await createSlot(handler)).body);
  await handler(event('POST /certificates/{certificateId}/renew', {
    body: { businessId: 'sparkies-r-us', expiresOn: '2028-02-15' },
    path: { certificateId: 'cert-1' },
  }));
  documents.objects.set(documents.signed[0].objectKey, {
    contentLength: 123456, contentType: 'application/pdf', checksumSha256: null,
  });
  const res = await handler(verifyEvent(upload.uploadId));
  assert.equal(res.statusCode, 422);
  assert.match(JSON.parse(res.body).reasons[0], /superseded/);
  assert.equal(documents.deleted.length, 1);
});

test('verify needs a real slot and a businessId', async () => {
  const handler = makeHandler();
  await createOne(handler);
  assert.equal((await handler(verifyEvent('no-such-upload'))).statusCode, 404);
  const missing = await handler(event(
    'POST /certificates/{certificateId}/document-uploads/{uploadId}/verify',
    { body: {}, path: { certificateId: 'cert-1', uploadId: 'x' } },
  ));
  assert.equal(missing.statusCode, 400);
  const other = await handler(verifyEvent('x', 'cert-1', 'someone-else'));
  assert.equal(other.statusCode, 404);
});
