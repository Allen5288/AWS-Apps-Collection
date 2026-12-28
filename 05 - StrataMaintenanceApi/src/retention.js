'use strict';

// Day 5: retention. A closed request is evidence for a while — the
// manager may need to show what was reported, when, and what was done
// — and personal data forever after that. So completed/cancelled
// requests are kept for two years from closing, then DynamoDB TTL
// deletes the item. Open requests carry no expiry attribute at all,
// which is the safety property: TTL can only ever delete an item the
// workflow has closed, never a job still waiting.
//
// Two years is a policy choice for this case, not a legal claim:
// strata record-keeping obligations vary, and a real deployment sets
// this with the owners corporation, then changes one constant here
// and the matching S3 lifecycle rule in template.yaml.

const RETENTION_DAYS = 730;
const RETENTION_SECONDS = RETENTION_DAYS * 24 * 60 * 60;

// DynamoDB TTL wants epoch seconds (a Number attribute). Returns null
// for a timestamp that does not parse, so a bad clock value can never
// stamp an item for immediate deletion.
function retentionExpiresAt(closedAtIso) {
  const closedMs = Date.parse(closedAtIso);
  if (!Number.isFinite(closedMs)) return null;
  return Math.floor(closedMs / 1000) + RETENTION_SECONDS;
}

function retentionExpiresAtIso(item) {
  if (!item || typeof item.retentionExpiresAt !== 'number') return null;
  return new Date(item.retentionExpiresAt * 1000).toISOString();
}

module.exports = {
  RETENTION_DAYS,
  RETENTION_SECONDS,
  retentionExpiresAt,
  retentionExpiresAtIso,
};
