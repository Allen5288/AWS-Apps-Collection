# Strata Maintenance API — operations runbook

Day 5 of 5. This stack has **not been deployed**: everything below is
the plan for the first deploy and for running it afterwards, written
against the template and code in this folder. No step here has been
exercised against a live account, no alarm has fired, and there has
been no `sam validate` (no SAM CLI in the development environment) —
the template has text-level tests and a YAML parse only. Treat the
first deploy as the real test of this document, and correct it from
what actually happens.

## First-deploy checklist

Before deploying:

- [ ] Pick the region (Sydney, `ap-southeast-2`, for an Australian
      building — resident data stays in-country) and a stack name
      containing "strata", e.g. `strata-maintenance`. The cleanup
      script refuses other names on purpose.
- [ ] Generate two different secrets, at least 16 characters each:
      resident and manager. They are deploy parameters (`NoEcho`),
      never committed, never in this repo. Decide now where the
      manager secret lives (password manager) and who holds it.
- [ ] Decide the manager notification email and the digest building
      list (`DigestBuildingIds`, comma-separated). With no email the
      SNS topics exist with no subscriber and notifications publish
      to nobody — a deliberate choice, not a default to drift into.
- [ ] Tighten the photo bucket CORS `AllowedOrigins` from `*` to the
      resident portal origin, if a portal exists yet.
- [ ] Confirm the two-year retention (below) with the owners
      corporation. It is a policy choice in `src/retention.js` and
      the bucket lifecycle rule, not a legal determination.

Deploy:

```sh
sam build
sam deploy --guided   # StrataSecret, ManagerSecret (must differ),
                      # ManagerNotificationEmail, DigestBuildingIds
```

After deploying:

- [ ] Accept both SNS confirmation emails (manager topic and alarm
      topic). Until the links are accepted, nothing is delivered —
      this is the most likely reason a first urgent notification
      "does not arrive".
- [ ] Record the stack outputs (`ApiUrl`, `TableName`,
      `PhotoBucketName`, both topic ARNs) somewhere the next operator
      will find them.
- [ ] Smoke-test in order, with the secrets in environment variables,
      never pasted into shell history files or tickets:
      1. Lodge a routine request; expect `201` with
         `notification: { channel: "digest", status: "queued" }`.
      2. Lodge the same request again; expect `409` naming the first
         request id, and no second notification.
      3. Lodge an `electrical` request filed as `low`; expect stored
         `urgency: "urgent"`, `safetyFlag: true`,
         `notification.status: "sent"`, and a `[SAFETY]` email.
      4. Move it `triaged -> scheduled -> in-progress -> completed`
         with the manager secret; expect `403` with the resident
         secret, `409` on a skipped step, and a
         `retentionExpiresAt` two years out on the completed record.
      5. Photo slot -> PUT the bytes -> confirm -> manager download;
         expect a tampered size to answer `422` and delete the object.
      6. Next morning, check the digest arrived (or that a quiet day
         sent nothing). Do not declare the deploy done before this.
- [ ] Confirm the three alarms show `OK` (not `INSUFFICIENT_DATA`
      forever) in CloudWatch after the smoke tests.

## When an alarm fires

All three alarms publish to the alarm topic, separate from job
notifications. One error in five minutes is enough — legitimate
traffic is one building's residents, so a 5xx is never noise here.

- **API 5xx / requests function errors:** residents may be unable to
  lodge. Check the function log group for the error name (logs carry
  names only, no resident details, by design), then the table and
  bucket health in the console. A lodgement that fails before the
  transaction stores nothing and the resident can safely retry; a
  retry after a stored lodgement answers `409` with the existing id,
  so retries cannot double-book a tradie.
- **Digest function errors:** routine requests are not being batched.
  Urgent/safety notifications are unaffected. The digest window is
  the last 24 hours, so a missed run leaves a gap: requests older
  than 24 hours at the next successful run are never digested. After
  fixing the cause, list open routine requests for the building
  (`GET /requests?buildingId=...&status=open`) and eyeball anything
  lodged during the outage. Misconfiguration (no topic, no buildings)
  throws on purpose so this alarm fires instead of silence.
- **No alarm, but a manager says an urgent email never arrived:**
  check, in order — subscription confirmed? `notification.status` on
  the lodgement response (`failed` means SNS rejected the publish;
  the request itself is stored and visible in the queue)? Topic
  subscription filters? Spam folder? The request record, not the
  email, is the source of truth.

## Retention

- Completed/cancelled requests: kept two years from closing, then
  DynamoDB TTL deletes the item. Closing stamps
  `retentionExpiresAt` (epoch seconds) in the same conditional write
  as the status change; open requests and duplicate guards carry no
  expiry attribute, so TTL cannot delete an open job. TTL deletion
  is eventual — typically within 48 hours after expiry — so "deleted
  on the exact day" is not a promise this design makes.
- Photos: S3 lifecycle expires current versions under `buildings/`
  730 days after upload, superseded versions after 90 days, expired
  delete markers are cleaned up, abandoned multipart uploads abort
  after 7 days. Note the clocks differ: the record counts from
  closing, the photo from upload, so a job open for months can lose
  its photos slightly before its record expires. Unconfirmed pending
  uploads that landed are ordinary objects under the same prefix, so
  the same rule eventually removes those orphans.
- Logs: API access logs 14 days; function logs follow the log
  group's setting. Logs never contain resident names, emails or
  descriptions.
- Backups: point-in-time recovery is on for the table. A restore
  creates a **new** table — it is a disaster-recovery path, not an
  undo button, and the stack would need repointing by hand. There is
  no scheduled export; add one before this holds records the owners
  corporation cannot afford to lose.
- Changing retention later: edit `RETENTION_DAYS` in
  `src/retention.js` (affects requests closed after the deploy) and
  `ExpirationInDays` in `template.yaml` (affects photos by upload
  age). Already-closed requests keep the stamp they were given.

## Secret rotation

The two role secrets are deploy parameters. To rotate: generate the
new value, redeploy with it (`sam deploy` with the parameter
overridden), then update wherever the old one was distributed. There
is no overlap window — the old secret stops working at deploy — so
rotate the resident secret together with whatever distributes it to
residents, and expect a short window of `401`s if the timing slips.
Rotate immediately if a secret appears in a ticket, screenshot or
chat. Longer term this header secret is a stand-in: anyone holding
the resident secret can lodge or read any building's requests, and a
real deployment wants per-resident identity (Cognito/JWT authorizer)
before it serves more than one trusting building.

## Cost model

Labelled assumptions, not a quote — unit prices are round-number
estimates to verify against current AWS pricing for the region
before relying on them; the point is the shape of the bill.

Assumed workload: one building, ~60 units, 40 requests/month, half
with 3 photos averaging 2 MB, ~500 API calls/month, a few urgent
notifications, one digest a day.

| Item | Assumption | Estimate/month |
|---|---|---|
| CloudWatch alarms | 3 alarms × $0.10 | $0.30 |
| S3 photo storage | grows ~240 MB/month, expires at 2 years; steady state ≈ 5.8 GB × $0.023/GB | up to ~$0.13 |
| API Gateway HTTP API | 500 requests × $1.00/million | < $0.01 |
| Lambda | ~600 invocations, 256 MB, well under free tier | ~$0.00 |
| DynamoDB on-demand | ~200 writes + reads, < 1 GB stored | < $0.01 |
| SNS email | ~40 messages | < $0.01 |
| CloudWatch logs | access logs, 14-day retention | < $0.01 |

Total at this scale: **under about $0.50/month**, dominated by the
three alarms (a fixed cost worth paying — they are the difference
between a quiet failure and a known one) and, over time, photo
storage. The bill scales with buildings and photos, not with
residents reading: ten similar buildings land in single-digit
dollars. The expensive mistakes would be structural — a NAT gateway,
a provisioned table, an always-on instance — none of which this
design has. Set a billing alarm anyway; "should be cents" is how
surprises start.

## Teardown

The table and bucket carry `DeletionPolicy: Retain`: deleting the
stack alone leaves resident records and photos behind, deliberately.
Full teardown is scripted, dry-run by default:

```sh
node scripts/cleanup.js --stack strata-maintenance --region ap-southeast-2
# review the plan, then:
node scripts/cleanup.js --stack strata-maintenance --region ap-southeast-2 \
  --confirm-delete strata-maintenance
```

It empties the bucket (every version and delete marker), deletes the
stack, waits, then deletes the retained table and bucket by the
names from the stack outputs. It refuses stack names without
"strata" and refuses to guess resource names if outputs are missing.
Export anything the owners corporation must keep **before** running
it — after teardown, point-in-time recovery is gone with the table.

## Known limits (accepted, not hidden)

- Header-secret auth, shared per role — see Secret rotation.
- Digest covers only buildings listed at deploy time; adding a
  building means a redeploy with the parameter updated.
- Immediate notification is at-most-once from the handler: a failed
  publish is reported on the `201`, not retried or queued. The
  request is never lost; the email can be.
- A missed digest run leaves a gap in the 24-hour window (above).
- List filtering/sorting is per page after the building query; fine
  at one building's queue size, not a search engine.
- Not deployed, no `sam validate`, alarm metric shapes taken from
  AWS documentation and unverified against a live account.
