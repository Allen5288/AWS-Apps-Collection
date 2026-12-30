'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/handler');

const SECRET = 'test-secret-value';

function fakeStore() {
  const records = new Map(); // businessId|certificateId -> item
  const guards = new Map(); // businessId|fingerprint -> certificateId
  return {
    records,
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
  };
}

function makeHandler(store) {
  let n = 0;
  return createHandler({
    store: store || fakeStore(),
    secret: SECRET,
    now: () => '2026-12-30T00:00:00.000Z',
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
