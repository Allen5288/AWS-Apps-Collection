'use strict';

const { secretMatches } = require('./handler');

// Day 2: the read side + status flow. The kitchen needs to see orders
// and move them along; the sender only ever writes. Same secret header
// guards every route — these responses carry customer names, so reads
// are not public just because they are GETs.
//
// Status only moves forward: received -> preparing -> ready ->
// collected. Skipping a step is allowed (a coffee can go straight to
// ready), going backwards or repeating the current status is a 409,
// because both usually mean two screens disagree about the kitchen.

const STATUSES = ['received', 'preparing', 'ready', 'collected'];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function isValidId(value) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 64 && !value.includes('#');
}

/** What the kitchen sees: the order, without storage internals. */
function publicOrder(item) {
  return {
    shopId: item.shopId,
    orderId: item.orderId,
    status: item.status,
    currency: item.currency,
    totalCents: item.totalCents,
    items: item.items,
    customerName: item.customerName,
    placedAt: item.placedAt,
    receivedAt: item.receivedAt,
    statusUpdatedAt: item.statusUpdatedAt || null,
    // Day 3: pending -> enqueued -> notified, so the kitchen screen
    // can tell "notification on its way" from "notification landed".
    // Orders stored before Day 3 have no value; report pending.
    notificationStatus: item.notificationStatus || 'pending',
    kitchenNotifiedAt: item.kitchenNotifiedAt || null,
  };
}

function canTransition(from, to) {
  const a = STATUSES.indexOf(from);
  const b = STATUSES.indexOf(to);
  return a !== -1 && b !== -1 && b > a;
}

// Cursor is the last returned order's (receivedAt, orderId) pair,
// base64url-encoded so clients treat it as opaque. Ordering is
// receivedAt descending with orderId as the tie-break, so the cursor
// names an exact position even when two orders land in the same second.
function encodeCursor(item) {
  return Buffer.from(JSON.stringify({ r: item.receivedAt, o: item.orderId }), 'utf8').toString('base64url');
}

function decodeCursor(text) {
  try {
    const parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (typeof parsed.r !== 'string' || typeof parsed.o !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function compareNewestFirst(a, b) {
  if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? 1 : -1;
  if (a.orderId === b.orderId) return 0;
  return a.orderId < b.orderId ? 1 : -1;
}

/**
 * store.listByShop(pk)                  -> every item in the partition
 * store.get(pk, sk)                     -> item or null
 * store.updateStatus(pk, sk, from, to, atIso)
 *   -> updated item, or null if the stored status is no longer `from`
 *      (someone else moved it first — the conditional update decides)
 *
 * A single shop's partition is small (one cafe's orders), so listing
 * reads the partition and sorts by receivedAt here. The sort key is
 * ORDER#<orderId>, which cannot order by time; if a shop ever outgrows
 * reading its partition, the fix is a GSI keyed by receivedAt, not a
 * bigger page size. That limit is stated in the README.
 */
function createReadHandler({ store, webhookSecret, now = () => new Date() }) {
  if (!store) throw new Error('createReadHandler requires a store');

  async function listOrders(query) {
    const shopId = query.shopId;
    if (!isValidId(shopId)) return json(400, { error: 'shopId query parameter is required' });

    let limit = DEFAULT_LIMIT;
    if (query.limit !== undefined) {
      limit = Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        return json(400, { error: `limit must be an integer between 1 and ${MAX_LIMIT}` });
      }
    }

    let cursor = null;
    if (query.cursor !== undefined) {
      cursor = decodeCursor(query.cursor);
      if (!cursor) return json(400, { error: 'cursor is not valid' });
    }

    let items;
    try {
      items = await store.listByShop(`SHOP#${shopId}`);
    } catch (err) {
      console.error('order list failed:', err.name || 'Error');
      return json(500, { error: 'could not list orders, retry' });
    }

    const sorted = [...items].sort(compareNewestFirst);
    const afterCursor = cursor
      ? sorted.filter(
          (item) =>
            item.receivedAt < cursor.r ||
            (item.receivedAt === cursor.r && item.orderId < cursor.o)
        )
      : sorted;
    const page = afterCursor.slice(0, limit);
    const hasMore = afterCursor.length > limit;
    return json(200, {
      orders: page.map(publicOrder),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
    });
  }

  async function getOrder(shopId, orderId) {
    if (!isValidId(shopId)) return json(400, { error: 'shopId query parameter is required' });
    if (!isValidId(orderId)) return json(400, { error: 'orderId is not valid' });
    let item;
    try {
      item = await store.get(`SHOP#${shopId}`, `ORDER#${orderId}`);
    } catch (err) {
      console.error('order read failed:', err.name || 'Error');
      return json(500, { error: 'could not read order, retry' });
    }
    if (!item) return json(404, { error: 'order not found' });
    return json(200, publicOrder(item));
  }

  async function updateStatus(event, shopId, orderId) {
    if (!isValidId(shopId)) return json(400, { error: 'shopId query parameter is required' });
    if (!isValidId(orderId)) return json(400, { error: 'orderId is not valid' });

    let raw;
    try {
      const text = event.isBase64Encoded
        ? Buffer.from(event.body || '', 'base64').toString('utf8')
        : event.body || '';
      raw = JSON.parse(text);
    } catch {
      return json(400, { error: 'body must be valid JSON' });
    }
    const to = raw && raw.status;
    if (!STATUSES.includes(to)) {
      return json(400, { error: `status must be one of: ${STATUSES.join(', ')}` });
    }

    const pk = `SHOP#${shopId}`;
    const sk = `ORDER#${orderId}`;
    let existing;
    try {
      existing = await store.get(pk, sk);
    } catch (err) {
      console.error('order read failed:', err.name || 'Error');
      return json(500, { error: 'could not read order, retry' });
    }
    if (!existing) return json(404, { error: 'order not found' });
    if (!canTransition(existing.status, to)) {
      return json(409, {
        error: `status cannot move from ${existing.status} to ${to}`,
        status: existing.status,
      });
    }

    let updated;
    try {
      updated = await store.updateStatus(pk, sk, existing.status, to, now().toISOString());
    } catch (err) {
      console.error('order status update failed:', err.name || 'Error');
      return json(500, { error: 'could not update status, retry' });
    }
    if (!updated) {
      // Lost a race: another screen moved it between our read and write.
      return json(409, { error: 'status was changed by someone else, re-read the order' });
    }
    return json(200, publicOrder(updated));
  }

  return async function readHandler(event) {
    if (!secretMatches(headerValue(event.headers, 'x-webhook-secret'), webhookSecret)) {
      return json(401, { error: 'unauthorised' });
    }
    const method = event.requestContext?.http?.method || event.httpMethod || '';
    let path = event.rawPath || event.path || '';
    const stage = event.requestContext?.stage;
    if (stage && stage !== '$default' && path.startsWith(`/${stage}/`)) {
      path = path.slice(stage.length + 1);
    }
    const query = event.queryStringParameters || {};
    const orderMatch = path.match(/^\/orders\/([^/]+)$/);
    const statusMatch = path.match(/^\/orders\/([^/]+)\/status$/);

    try {
      if (method === 'GET' && path === '/orders') return listOrders(query);
      if (method === 'GET' && orderMatch) {
        return getOrder(query.shopId, decodeURIComponent(orderMatch[1]));
      }
      if (method === 'PATCH' && statusMatch) {
        return updateStatus(event, query.shopId, decodeURIComponent(statusMatch[1]));
      }
    } catch (err) {
      if (err instanceof URIError) return json(400, { error: 'malformed path encoding' });
      throw err;
    }
    return json(404, { error: 'route not found' });
  };
}

module.exports = { createReadHandler, canTransition, publicOrder, STATUSES };
