# 06 - Certificate Expiry API

**Day 3 of 5 — case in progress, not deployed.**

A small trade firm (electrical, plumbing, building) runs on paper it
rarely looks at: each worker's trade licence, public liability
insurance, vehicle registrations, test-and-tag, first aid and heights
tickets. Every one has an expiry date, and the failure is quiet —
nobody notices until a client, insurer or site inspector asks, by
which time renewing takes weeks the firm does not have.

This case builds the register that stops that: record each certificate
once, then read the list soonest-expiry first with a clear
"action required" flag that starts warning early enough for the type
of paper it is.

## What Day 1 builds

- `POST /certificates` — record a certificate for a business:
  holder (person / vehicle / business / equipment), holder name,
  certificate type, optional number and issuer, optional issued date,
  required expiry date, optional warning window (`leadDays`).
- `GET /certificates?businessId=` — the register, soonest expiry
  first. Optional `bucket`, `actionRequired=true`, `asOf=YYYY-MM-DD`,
  `limit` and `cursor` parameters.
- `GET /certificates/{certificateId}?businessId=` — one record.
  Another business's id answers the same `404` as an unknown id.

Derived on every read, never stored (so it cannot go stale overnight):

- `daysUntilExpiry` — whole days, date-only maths, so daylight saving
  and time of day never shift the answer.
- `bucket` — `expired`, `due-7`, `due-30`, `due-90` or `current`.
- `actionRequired` — true once expiry is inside the warning window.
  Defaults by type: insurance and trade licences warn 60 days out
  (quotes and paperwork take weeks), vehicle rego 14 days (payable
  same day), the rest 30 days. `leadDays` overrides per record.

Rules that keep the register trustworthy:

- The same certificate recorded twice — same business, holder, type
  and expiry date, however the name is capitalised — is a `409`
  naming the existing record. Record and duplicate guard are written
  in one conditional DynamoDB transaction, so the database decides
  which simultaneous recording was first. A renewal has a new expiry
  date and never collides.
- Validation reports every field error at once; unknown fields are
  dropped; dates must be real calendar dates (`2026-02-30` is
  rejected, not rolled into March); issued must not be after expiry;
  expiry more than 10 years out is treated as a typo.
- Shared-secret header auth (`x-certificate-secret`, constant-time
  compare, `NoEcho` parameter — HTTP APIs do not support API keys),
  API throttling, 14-day access logs with no request body, and a
  least-privilege function policy (own table only, no Scan/Delete).

## 2026-12-31 — Day 2: renewal supersede and retire

Day 1 could record a renewal, but the old record stayed active and
kept warning — the register would cry wolf about paper that had
already been replaced. Day 2 gives records a lifecycle:

- `POST /certificates/{certificateId}/renew` — record the renewal of an
  active certificate: `{ businessId, expiresOn, issuedOn?,
  certificateNumber?, issuer?, leadDays? }`. Holder, holder type and
  certificate type are inherited from the old record and cannot be
  changed here (a different holder is a new certificate, not a
  renewal). The certificate number and issuer are **not** inherited —
  they belong to the new document, and carrying the old policy number
  forward would silently corrupt the register. The warning window
  (`leadDays`) does carry over unless overridden, because it is the
  firm's preference, not a property of the paper. The new expiry must
  be strictly later than the current one; an equal or earlier date is
  a duplicate or a correction, never a renewal. Answers `201` with
  both records: the new active `certificate` (with
  `supersedesCertificateId`) and the `superseded` old one (with
  `supersededByCertificateId` and `supersededAt`), so the chain of
  paper is walkable in both directions.
- `POST /certificates/{certificateId}/retire` — stop tracking a record
  whose holder has left, vehicle is sold or paper is no longer
  required: `{ businessId, reason? }`, where `reason` is one of
  `holder-left`, `vehicle-sold`, `equipment-decommissioned`,
  `no-longer-required`, `recorded-in-error`, `other`. Answers `200`
  with the retired record (`retiredAt`, `retireReason`).
- Both are one conditional DynamoDB transaction. A renewal writes the
  new record and its duplicate guard, marks the old record superseded
  only if it is still active, and removes the old guard only if it
  still points at the old record — four writes that all land or none
  do, so the register can never show both records active (or neither)
  because a step failed halfway. Retire is the same shape with two
  writes. Certificate records themselves are never deleted; history
  is kept and stays readable by id.
- Only an active record can be renewed or retired. A superseded or
  retired record answers `409` naming its status (and, for superseded,
  the record that replaced it) — renew the current record, not a
  historical one. A renewal whose expiry duplicates another active
  record for the same holder is also a `409` naming that record, and
  changes nothing. Another business's id is the same `404` as an
  unknown id, as on Day 1.
- The list is still a work queue: `GET /certificates` now returns
  **active records only by default**. `status=superseded`,
  `status=retired` or `status=all` reads history; an unknown status
  is a `400`. Superseded and retired records keep their date-derived
  bucket for history but `actionRequired` is always `false` for them —
  replaced paper must never warn again.
- Removing the duplicate guard on supersede/retire means the same
  paper can be recorded again later (a holder who rejoins) without
  colliding with its own history. The guard only ever protects active
  records.
- The function policy gains `dynamodb:UpdateItem` and
  `dynamodb:DeleteItem` (own table only, still no Scan). The only
  item the code deletes is a duplicate guard; IAM cannot restrict
  `DeleteItem` to guard items, so that limit is enforced by the code
  and stated here rather than implied by the policy.

Tests: 42/42 with `npm test` (14 new: renewal inheritance and
non-inheritance, later-expiry rule, supersede chain, active-by-default
list, duplicate-renewal atomicity, retire guard release, lifecycle
`409`s, template routes/policy). The DynamoDB transaction is
exercised through the in-memory fake with the same contract (all
conditions checked before any write); the template also passes a
local YAML parse. Not deployed, no `sam validate` against an account.

## 2027-01-01 — Day 3: document upload slots, landed-file verification

The register knows a policy expires on a date; the policy itself is
the evidence an insurer or inspector will ask for. Day 3 puts the
paper on file without the file ever passing through Lambda:

- `POST /certificates/{certificateId}/document-uploads` — declare
  exactly what will be uploaded, `{ businessId, fileName,
  contentType, sizeBytes, sha256?, idempotencyKey? }`, and get back
  an upload slot: a presigned S3 `PUT` URL (15 minutes) plus the
  headers the signature binds. The caller uploads straight to S3;
  licence scans never touch Lambda memory, logs or the 10-second
  timeout. Only an **active** record can take a document — paper
  belongs on the current record, not superseded history; another
  business's id is the same `404` as an unknown id.
- The declaration is strict, checked before any URL is signed:
  content type is an allowlist (PDF, JPEG, PNG, WebP — a certificate
  is never an executable or a web page) and the file-name extension
  must agree with it; size is the exact byte count, 1 byte to 10 MiB;
  `sha256`, when declared, must be 64 hex characters. The file name
  is a display name only (no path separators) and is never used in
  the object key: keys are server-generated
  (`certificates/<hash of businessId>/<certificateId>/<uploadId>.pdf`),
  so bucket listings leak neither business names nor file names, and
  no caller can choose where their bytes land. The presigned PUT
  binds the key, the exact content type and byte count, and the
  SHA-256 when declared — different bytes are refused by S3 itself,
  not just noticed later.
- `POST /certificates/{certificateId}/document-uploads/{uploadId}/verify`
  — `{ businessId }`. Verification heads the landed object and holds
  it to the declaration: exact size, exact content type, and the
  checksum when one was declared (a declared checksum with none on
  the landed object is a mismatch, not a pass). Only then does the
  slot become `verified` and the certificate gain its `document`
  summary (`fileName`, `contentType`, `sizeBytes`, `sha256`,
  `verifiedAt` — never the bucket or object key), in one conditional
  DynamoDB transaction that also re-checks the certificate is still
  active. A renewal landing between upload and verify therefore
  cannot attach new paper to superseded history.
- Mismatches are `422` with **every** reason listed at once; the slot
  is marked `rejected` and the landed object is deleted, so the
  bucket only ever holds paper that matched its declaration (if the
  delete itself fails, the response says `objectDeleted: false`
  rather than hiding the orphan). A rejected replacement upload
  never erases a verified document already on file — rejection
  touches the slot only.
- Slot expiry governs uploading, not verifying: nothing landed and
  the 15 minutes are up is `410` and the slot is marked `expired`;
  nothing landed yet but the URL is still live is a retryable `409`;
  a file that landed in time can still be verified afterwards.
  Verifying an already-verified slot returns the same `200` —
  verification is a decision made once, not re-rolled per call.
- Retrying slot creation with the same `idempotencyKey` returns the
  same slot (a fresh URL for its remaining lifetime while pending)
  instead of minting a second slot for one upload attempt; the guard
  is written in the same transaction as the slot, like the Day 1
  duplicate guard. Without a key, every call is a new slot.
- The bucket is private by construction: all four public-access
  blocks on, SSE-S3 encryption at rest, a bucket policy refusing
  non-TLS requests, and incomplete multipart uploads aborted after a
  day. No versioning yet — a rejected upload is deleted outright so
  unverified bytes do not linger as old versions; retention is
  Day 5. The function policy gains S3 access to the `certificates/`
  prefix of its own bucket only: `PutObject` (what the presigned URL
  exercises, signed with the function role), `GetObject` (required
  by `HeadObject` for verification — there is no head-only
  permission, so the role can read under that prefix), and
  `DeleteObject` (rejected-upload cleanup). No `ListBucket`, nothing
  outside the prefix.
- There is deliberately no download route yet: Day 3 proves the
  paper is on file; handing it back out (presigned GET, who may ask)
  is a separate decision, not a side effect of uploading.

Tests: 62/62 with `npm test` (20 new: declaration validation,
allowlist/extension agreement, size cap, server-generated keys,
landed-file comparison, presigned-slot shape, active-only and
cross-business guards, verify/reject/expire flows, rejected
replacement keeping good paper, idempotent replay, superseded
mid-upload cleanup, bucket privacy and prefix-scoped IAM). S3 and
DynamoDB are exercised through in-memory fakes with the same
contracts (conditions checked before any write); the template also
passes a local YAML parse. Not deployed, no `sam validate` against
an account.

## Layout

| File | Purpose |
|---|---|
| `src/certificates.js` | Pure rules: types, lead-day defaults, date maths, buckets, validation (create / renewal / retire), fingerprint, sort |
| `src/uploads.js` | Pure upload rules: declaration validation, content-type allowlist, server-generated object keys, landed-file comparison |
| `src/handler.js` | HTTP shape, secret check, DynamoDB store and S3 documents behind seams (SDK required lazily); renewal/retire and upload verification as conditional transactions |
| `template.yaml` | SAM: HTTP API + Lambda (Node.js 20, arm64) + DynamoDB on-demand + private S3 documents bucket |
| `tests/` | `node --test` suites, no dependencies |

## Run the tests

```bash
npm test
```

No dependencies and no AWS account needed: the DynamoDB store and
the S3 documents seam are exercised through in-memory fakes with the
same contracts.

## Honest limits (Day 3)

- Not deployed. No live endpoint, no real API Gateway/DynamoDB/S3
  calls, no `sam validate` against an account yet; the template has
  text-level checks and a local YAML parse only. In particular the
  presigned-PUT header binding (exact content length and checksum)
  and `HeadObject` checksum behaviour are modelled by the fakes, not
  yet proven against real S3.
- Verification proves the landed bytes match the declaration, not
  that the document is genuine, legible or the right certificate —
  a same-size scan of the wrong licence with a matching declared
  checksum verifies. Content checks (OCR, virus scanning) are out of
  scope for this case.
- No download route: verified paper can be put on file but not read
  back through the API yet, by design (see Day 3 notes).
- A pending slot whose file landed but is never verified, and an
  orphaned object whose rejected-upload delete failed, stay in the
  bucket until Day 5 retention sweeps them. The bucket has no
  lifecycle expiration yet because verified and pending objects
  share the `certificates/` prefix.
- `s3:GetObject` on the prefix is granted because `HeadObject`
  requires it; the function role can therefore read verified
  documents even though no route returns them.
- One shared secret for the whole firm; anyone holding it can read or
  record for any `businessId`. Fine for a single-firm register behind
  office systems, not a public API.
- List sort/filter apply per page after the business query, so a
  filtered page can be short — follow `nextCursor`. Fine at
  one-business scale (dozens of certificates).
- Lifecycle changes are final: there is no un-retire or un-supersede.
  Recording the same paper again creates a new active record, which
  is the intended recovery path.
- `DeleteItem` is granted on the whole table because IAM cannot scope
  it to duplicate-guard items; only the code restricts deletes to
  guards.
- Nothing sends reminders yet. Warnings are Day 4.

## Five-day plan

- **Day 1:** register intake, duplicate guard, derived expiry view,
  read side, SAM template.
- **Day 2:** renewal workflow — recording a renewal supersedes the
  old record in one transaction, plus retire for a holder who has
  left, with history kept.
- **Day 3 (this commit):** certificate document upload slots
  (private S3, presigned PUT, landed-file verification) so the paper
  itself is on file.
- **Day 4:** scheduled daily check (EventBridge) that publishes only
  newly-action-required and expired items to SNS, plus CloudWatch
  alarms — quiet days send nothing.
- **Day 5:** operations runbook, retention, cost model on labelled
  assumptions, guarded cleanup, case close.
