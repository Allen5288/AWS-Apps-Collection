# Strata Maintenance API

Residents of a strata building lodge maintenance requests — a leaking
pipe, a stuck lift, bins overflowing — and the strata manager triages
them. The expensive failures are quiet ones: a burst pipe filed as "low"
because the resident was being polite, the same leak lodged three times
by three neighbours and sent to three plumbers, a safety fault sitting
under a pile of cleaning requests. This case builds the intake so those
cannot happen quietly. **Day 3 of 5 — intake, read side, status
workflow and photo upload slots. Not deployed.**

## What this is for

A strata manager looking after one or more residential buildings (the
demo building is fictional: Harbour View) who wants one trustworthy
queue of maintenance requests instead of email threads, sticky notes
and phone messages — without running a server.

## Five-day plan

- **Day 1:** create / list / get requests. Category rules derive
  urgency; duplicate open requests are rejected with a `409`; the list
  is sorted for triage (safety first, then urgency, then oldest).
- **Day 2:** status workflow — `lodged -> triaged ->
  scheduled -> in-progress -> completed`, plus `cancelled` — guarded by
  conditional updates, with append-only history. Completing or
  cancelling removes the duplicate guard in the same transaction, so
  the same fault can be lodged again later. Per-role credentials
  (resident vs manager) replace the single shared secret.
- **Day 3 (this commit):** photo upload slots — a presigned PUT per
  request so residents attach a photo of the fault straight to a
  private S3 bucket, with landed-file verification before the photo
  is shown to the manager, and a manager-only presigned download.
- **Day 4:** notifications and alarms — safety-flagged and urgent
  requests notify the manager immediately (SNS), routine ones batch
  into a daily digest; CloudWatch alarms for API 5xx and function
  errors.
- **Day 5:** operations and close — runbook, retention for completed
  requests, cost model with labelled assumptions, cleanup script,
  first-deploy checklist.

## Architecture (Day 3)

```
Resident app / portal                 Manager triage view
      |  POST /requests                     |  GET /requests?buildingId=
      |  POST /requests/{id}/photo-slots    |  GET /requests/{id}?buildingId=
      |  POST .../photos/{photoId}/confirm  |  PATCH /requests/{id}/status
      |  (resident secret)                  |  GET .../photos/{photoId}/download
      |                                     |  (manager secret)
      v                                     v
API Gateway HTTP API  (throttled: 10 req/s, burst 20; access logs, 14 days)
      |
      v
Lambda (nodejs20.x, arm64, reserved concurrency 10)
      |  validate -> derive urgency -> transact-write record + guard
      |  transition -> conditional update (+ guard delete on close)
      |  photo slot -> pending record -> presign one PUT (15 minutes)
      |  confirm -> HeadObject -> exact size/type? verified : rejected
      +--> DynamoDB (on-demand, PITR, encrypted)
      |      pk = BUILDING#<buildingId>
      |      sk = REQUEST#<requestId>   (historyJson, photosJson on item)
      |      sk = DUP#<fingerprint>     one guard per open request
      +--> S3 photo bucket (private, encrypted, versioned)
             buildings/<buildingId>/requests/<requestId>/<photoId>.<ext>
      ^
      |  presigned PUT (resident uploads bytes straight to S3)
      |  presigned GET (manager downloads, 5 minutes)
```

## Rules that matter

- **Category sets an urgency floor.** `water-leak`, `electrical` and
  `lift` are always `urgent`, whatever the resident selected — a burst
  pipe floods the units below and a stopped lift can trap someone. The
  stored record keeps `requestedUrgency` and `raisedByCategory` so the
  manager can see the system overrode the resident, and why. Residents
  can still raise urgency above the floor (a broken front-door lock at
  `high`, say).
- **Safety flag is narrower than urgent.** `electrical` and `lift` set
  `safetyFlag: true` — someone could be hurt right now — while a water
  leak is urgent property damage. Day 4 pages the manager on the flag
  and batches the rest.
- **Duplicate open requests are a `409`.** The fingerprint is building +
  unit + category + normalised title ("Leaking tap!!" and "leaking tap"
  from unit 4B match; the same title from 5B is a different job). The
  record and its guard item are written in one DynamoDB transaction
  with `attribute_not_exists` conditions, so the database — not
  application timing — decides which of two simultaneous lodgements was
  first. The `409` names the existing request id so the resident can
  follow up on that job instead. Description is excluded from the
  fingerprint on purpose: residents reword it on a retry.
- **Validation reports every problem at once** (`400` with per-field
  errors), unknown fields are dropped rather than stored, and unit is a
  label, not a number — `4B`, `G02`, `Penthouse`, or `common` for
  common-area faults.
- **Triage order:** safety first, then urgency, then oldest first. The
  sort runs per page after the building query; filters (`status`,
  `urgency`) also apply after the page is read, so a filtered page can
  be short — follow `nextCursor` until it is `null`. A building's open
  queue is small enough for this to be honest at Day 1 scale.
- **Another building's request id answers the same `404`** as an unknown
  id, so ids cannot be probed across buildings.
- **Status moves forward one step at a time.** `lodged -> triaged ->
  scheduled -> in-progress -> completed`; any open request can be
  `cancelled`, and `in-progress` can return to `scheduled` for a return
  visit (parts on order). Completed/cancelled are terminal — no quiet
  reopening; lodge a new request instead. An illegal move is a `409`
  naming the moves that are allowed, so a manager UI can render the
  right buttons from `allowedTransitions` on every response.
- **Each move carries its evidence.** Scheduling requires a future
  `scheduledFor`; completing or cancelling requires a `note` (what was
  done, or why not); `assignedTo` records the tradie from triage
  onwards. Every move appends to an append-only `history` on the
  request — who (role), when, from/to, note — stored with the item so
  it moves atomically with the status it describes.
- **Two managers cannot both win.** A transition is planned from the
  status/`updatedAt` just read (callers may also send
  `expectedStatus`/`expectedUpdatedAt` from their screen) and written
  with a DynamoDB condition on both. The loser gets a `409` with the
  current status, not a silently overwritten history entry.
- **Closing re-opens the fingerprint.** Completing or cancelling
  deletes the duplicate guard in the same transaction as the status
  update, so if the same tap starts dripping again next month it can be
  lodged as a new job — with no window where the job is closed but
  still blocks re-lodging.
- **Residents cannot move jobs.** Two credentials, both sent as
  `x-strata-secret`: the resident secret lodges and reads; only the
  manager secret can `PATCH` status (`403` otherwise). The role is
  decided by which secret matched, before routing.
- **A photo slot is a declaration, not a photo.** The resident
  declares the image type (`image/jpeg`, `image/png`, `image/webp`
  or `image/heic`) and the exact byte size (at most 10 MiB) up
  front; the server chooses the S3 key — the client's file name is
  never used, so it cannot steer where the object lands — records a
  `pending` photo on the request, and only then issues a presigned
  PUT for that one key, valid 15 minutes. The bytes go straight to
  S3; they never pass through Lambda. At most 6 active photos per
  request, and only while the request is open.
- **Nothing is shown until the landed file is verified.** A
  presigned PUT signs the key, not the caller's honesty about type
  or size, so the confirm step asks S3 what actually landed
  (`HeadObject`) and compares exact size and content type with the
  declaration. Match: `verified`, and only then does the photo
  appear on the request. Not landed yet: a retryable `409`.
  Mismatch: `422`, the record is marked `rejected` and the object
  is deleted, so junk is not kept or shown. Confirming an
  already-verified photo is a `200`, so a retried confirm after a
  network drop is safe. A pending slot that expires unconfirmed is
  pruned when the next slot is requested, so closing the app
  mid-upload does not eat one of the six places forever.
- **Viewing is manager-only and short-lived.** The bucket is
  private (all public access blocked); the manager gets a
  presigned GET valid 5 minutes, and only for a `verified` photo.
  The S3 key is never returned by the API.

## API

All routes need the `x-strata-secret` header (HTTP APIs do not support
API keys; both secrets are `NoEcho` deploy parameters, never committed,
and must differ). Resident secret: lodge and read. Manager secret: also
status transitions.

### `POST /requests`

```json
{
  "buildingId": "harbour-view",
  "unit": "4B",
  "category": "water-leak",
  "title": "Burst pipe under sink",
  "description": "Water pooling under the kitchen sink, spreading fast.",
  "urgency": "low",
  "residentName": "Sam Resident",
  "contactEmail": "sam@example.com",
  "location": "Kitchen"
}
```

`201` with the stored request — note `urgency: "urgent"` and
`raisedByCategory: true` even though the resident asked for `low`.
`400` with per-field errors, or `409` with `existingRequestId` when the
same open request already exists.

Categories: `water-leak`, `electrical`, `lift`, `plumbing`,
`doors-and-locks`, `lighting`, `cleaning`, `noise`, `common-area`,
`other`. Urgencies: `low`, `normal`, `high`, `urgent`.

### `GET /requests?buildingId=<id>[&status=open|lodged|...][&urgency=urgent][&limit=25][&cursor=...]`

Triage-sorted page plus `nextCursor` (`null` when done).

### `GET /requests/{requestId}?buildingId=<id>`

One request (including `history` and `allowedTransitions`), or `404`.

### `PATCH /requests/{requestId}/status?buildingId=<id>` (manager only)

```json
{
  "status": "scheduled",
  "scheduledFor": "2026-12-27T09:00:00+11:00",
  "assignedTo": "Harbour Plumbing",
  "note": "Resident home from 9am, isolate water first",
  "expectedStatus": "triaged"
}
```

`200` with the updated request and its full history. `400` for field
problems (no `scheduledFor`, a time in the past, closing without a
note), `403` with the resident credential, `404` for an unknown or
other-building id, `409` for an illegal move or a stale
`expectedStatus`/`expectedUpdatedAt` — the `409` body carries
`currentStatus` and `allowedTransitions`.

### `POST /requests/{requestId}/photo-slots?buildingId=<id>`

```json
{ "contentType": "image/jpeg", "sizeBytes": 204800 }
```

`201` with the pending photo and the upload instruction:
`upload.method` is `PUT`, `upload.url` is the presigned URL,
`upload.headers` carries the content type to send, and both expire
in 15 minutes. Upload the file bytes straight to that URL, then
confirm. `400` for a non-image type or a size outside 1 byte–10 MiB,
`404` for an unknown or other-building request, `409` when the
request is already completed/cancelled or already has 6 active
photos.

### `POST /requests/{requestId}/photos/{photoId}/confirm?buildingId=<id>`

No body. `200` with the request (the photo now listed under
`photos`) once the landed object matches the declaration exactly.
`409` while the upload has not landed yet — finish it and confirm
again — or if the photo was already rejected. `422` when the landed
size or type differs from the declaration; the object is deleted
and the photo is never shown. `404` for an unknown request or
photo.

### `GET /requests/{requestId}/photos/{photoId}/download?buildingId=<id>` (manager only)

`200` with `download.url`, a presigned GET valid 5 minutes.
`403` with the resident credential, `409` for a photo that is not
verified yet, `404` for an unknown request or photo. Request
responses list verified photos as `photos: [{ photoId, contentType,
sizeBytes, verifiedAt }]` — never the S3 key.

## Run the tests

No dependencies; the AWS SDK v3 bundled with the Lambda runtime is
required lazily, only when the real DynamoDB/S3 stores are built, so
the rules and handler run offline against in-memory fakes:

```sh
npm test
```

## Deploy (not done yet)

This stack has **not** been deployed: no live endpoint, no real
DynamoDB, S3 or API Gateway calls, and the template has text-level
checks only (no `sam validate` against an account yet). When it is
time:

```sh
sam build
sam deploy --guided   # supply StrataSecret + ManagerSecret when prompted; never commit them
```

## Security notes

- Least privilege: the function can only `PutItem` / `GetItem` /
  `Query` / `UpdateItem` / `DeleteItem` / `TransactWriteItems` on its
  own table — no `Scan` — plus `s3:PutObject` / `s3:GetObject` /
  `s3:DeleteObject` under `buildings/*` in its own photo bucket (no
  `ListBucket`; keys come from the request record, never from
  listing). `DeleteItem` exists for duplicate-guard removal on
  close; the code never deletes a request. `s3:DeleteObject`
  removes a landed upload that failed verification.
- The photo bucket blocks all public access and is encrypted and
  versioned; the only way in or out is a presigned URL the function
  issues after checking the request and the photo's state. Bucket
  CORS allows browser `PUT`/`GET` from any origin because the
  presigned URL is the credential — tighten `AllowedOrigins` to the
  portal origin at deploy time. A pending slot whose bytes landed
  but was never confirmed (and then pruned) leaves an unreferenced
  object that is never shown; the Day 5 retention sweep owns
  orphan cleanup.
- Access logs carry no request body or headers, so resident names,
  emails and fault descriptions stay out of logs. Handler error logs
  carry the error name only.
- Both role secrets are compared in constant time, without
  short-circuiting, so timing does not reveal which role a guess was
  closer to. Still a stand-in for real identity: anyone holding the
  resident secret can lodge or read any building's requests, so this
  stays undeployed until a real authorizer (Cognito/JWT) is worth it —
  noted for the Day 5 close-out, not silently assumed away.
