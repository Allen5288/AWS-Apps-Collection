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
