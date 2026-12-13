# Static Site on S3 + CloudFront

Host a small-business website as static files on S3, served worldwide through
CloudFront. The bucket is private — nobody can read it directly — and only the
CloudFront distribution can fetch objects from it, via Origin Access Control
(OAC). One script deploys the stack, syncs the site with per-type cache
headers, and invalidates exactly the paths that changed. Day 4 adds an
optional AWS WAF web ACL in front of the distribution and access logging
(CloudFront + S3) into a separate log bucket that expires logs after
90 days. Day 5 closes the case: cost at five traffic levels and a
cleanup script that removes all three stacks and both buckets in the
only order that works.

## What this is for

A bakery, a physio clinic, a tradie — any small business that needs a fast,
cheap website with no server to patch and no database to back up. The demo
site in `site/` is a fictional bakery (Wattle &amp; Crumb, Newtown); swap in real
content and the same stack serves it.

## Architecture

```
Viewer --HTTPS--> Route 53 alias record (example.com.au)
                      |
                      v
                  CloudFront distribution (OAC, cache, redirect to HTTPS)
                  + ACM certificate (us-east-1, SNI, TLS 1.2)
                      |
                      | SigV4-signed origin fetch (OAC only)
                      v
                  S3 bucket (private, Block Public Access, versioning on)
```

- **S3 bucket** — private. `BlockPublicAcls`, `BlockPublicPolicy`,
  `IgnorePublicAcls` and `RestrictPublicBuckets` are all on, versioning is on,
  encryption is SSE-S3 (AES256), ownership is BucketOwnerEnforced.
- **Origin Access Control** — CloudFront signs every origin request with
  SigV4 (`SigningBehavior: always`). The bucket policy allows `s3:GetObject`
  only to the `cloudfront.amazonaws.com` service principal and only when
  `AWS:SourceArn` is this distribution. There is no public access anywhere:
  no `Principal: "*"` statement exists in the template.
- **CloudFront distribution** — `DefaultRootObject: index.html`, HTTPS
  redirect, compression on, `GET/HEAD/OPTIONS` only, no query strings or
  cookies forwarded, `DefaultTTL` 1 day / `MaxTTL` 1 year. `PriceClass_All`
  by default; set the `PriceClass` parameter to `PriceClass_100` to serve
  from US/Canada/Europe edges only and cut cost.
- **Cache tuning (Day 3)** — an ordered cache behaviour for `assets/*`
  caches content-hashed files for a year (`MinTTL`/`DefaultTTL`/`MaxTTL`
  all 31536000), while pages stay on the 1-day default TTL. The sync sets
  matching `Cache-Control` headers on the S3 objects (`max-age=86400` for
  pages, `max-age=31536000, immutable` for assets), and deploys invalidate
  only the paths that changed instead of `/*`.
- **Custom domain (Day 2)** — an ACM certificate in **us-east-1** (the
  only region CloudFront accepts certificates from) attached to the
  distribution with SNI and TLS 1.2 minimum, and a Route 53 alias A record
  pointing the domain at the distribution. The certificate lives in a
  separate small stack (`cert.yaml`, deployed with `deploy-cert.sh`)
  because a CloudFormation stack is single-region and the main stack runs
  in `ap-southeast-2`. The distribution only takes the alias and the
  certificate when *both* `DomainName` and `CertificateArn` are set —
  CloudFront rejects an alias with the default certificate, so a domain
  without a certificate is a no-op instead of a failed deploy. The hosted
  zone is created by the main stack when no existing zone id is passed in;
  pass `HostedZoneId` if the zone already exists (for example, an
  apex-domain zone while the site is on `www`).
- **SPA fallback** — S3 answers 403 for a missing key on a private bucket
  (and 404 for a missing object), so both return `/index.html` with a 200
  and a client-side router takes over. Delete the `CustomErrorResponses`
  block in `template.yaml` if the site is plain multi-page HTML and a real
  404 is wanted.

## Files

| File | What it is |
|---|---|
| `template.yaml` | CloudFormation template (plain CloudFormation, not SAM — there is no Lambda here, so a transform would add nothing). Bucket, OAC, distribution, bucket policy, Route 53 hosted zone + alias record, outputs. |
| `cert.yaml` | Small separate template for the ACM certificate — deploy in us-east-1 only (see below). |
| `deploy.sh` | Validates the template, deploys/updates the stack, syncs `site/` with per-type cache headers, creates a per-path invalidation for the files that changed (`--full-invalidate` forces `/*`, `--no-invalidate` skips it). |
| `deploy-cert.sh` | Deploys `cert.yaml` in us-east-1 and waits for ACM DNS validation. |
| `waf.yaml` + `deploy-waf.sh` | Day 4 WAF web ACL (us-east-1, CLOUDFRONT scope) and its deploy script. |
| `cleanup.sh` | Day 5 teardown: dry-run by default, `--yes` detaches cert/WAF, deletes the cert and WAF stacks, empties both buckets (every version), then deletes the main stack. |
| `site/index.html` | Demo bakery page (fictional business, labelled as such). |
| `site/assets/main.b4f9abd5.css` | The page stylesheet, extracted from the inline `<style>` block. The name is content-hashed (first 8 hex of the file's SHA-256) — a changed stylesheet gets a new name, so the old path never needs invalidating. |
| `tests/template.test.js` | 34 tests, Node built-in runner, no dependencies. |
| `tests/cert.test.js` | 8 tests for `cert.yaml` + `deploy-cert.sh`. |
| `tests/waf.test.js` | 8 tests for `waf.yaml` + `deploy-waf.sh`. |
| `tests/cleanup.test.js` | 7 tests for `cleanup.sh`, run against a stubbed `aws` CLI. |
| `package.json` | `npm test` runs all four suites with `node --test`. |

## Deploy

```bash
# Needs: AWS CLI v2, configured credentials (IAM role or aws configure profile).
# Never put keys in this repo.
export STACK_NAME=static-site-cloudfront   # optional, this is the default
export BUCKET_PREFIX=wattle-crumb-site     # optional, this is the default
./deploy.sh
```

The script prints the site URL when it finishes. The bucket name is
`<prefix>-<account-id>-<region>` so it is globally unique without inventing
a name by hand.

### Cache + invalidation (Day 3)

Every deploy syncs in two steps, because `aws s3 sync` takes one
`--cache-control` value per call: everything except `site/assets/*` gets
`public, max-age=86400` (pages are fresh within a day even if an edge
misses the invalidation), and `site/assets/*` gets
`public, max-age=31536000, immutable` (a changed asset gets a new hashed
name, so the old path never needs invalidating).

Before syncing, the script dry-runs the same two syncs and collects the
keys that would change, then invalidates exactly those paths. A changed
`index.html` also invalidates `/` (it is also served as the default root
object). If nothing changed, no invalidation is created; if more than 200
paths changed, it falls back to `/*`.

```bash
./deploy.sh                    # default: invalidate only changed paths
./deploy.sh --full-invalidate  # invalidate /* (first deploy, or after a big restructure)
./deploy.sh --no-invalidate    # skip invalidation (preview deploys)
./deploy.sh --help             # the full header comment
```

Honest note: `/*` counts as ONE path in CloudFront's invalidation pricing,
so per-path invalidation is not a cost saving at this size — the win is
precision. A blanket `/*` evicts every edge copy on every deploy, including
assets that did not change; per-path leaves them warm.

### Custom domain (Day 2)

A custom domain takes three runs, in this order — the certificate cannot
live in the main stack, because CloudFront only accepts ACM certificates
from us-east-1 and a CloudFormation stack is single-region:

```bash
# 1. Deploy the main stack with the domain. This creates the Route 53
#    hosted zone (unless HOSTED_ZONE_ID names an existing one) and the
#    alias A record. The alias exists before the certificate does, which
#    is harmless, but HTTPS to the custom domain does not work yet.
DOMAIN_NAME=www.example.com.au ./deploy.sh
#    Note the HostedZoneId it prints.

# 2. Issue the certificate in us-east-1. DNS validation records are
#    created in the hosted zone automatically; the script waits until
#    ACM reports the certificate validated (usually a few minutes).
HOSTED_ZONE_ID=<id from step 1> DOMAIN_NAME=www.example.com.au ./deploy-cert.sh
#    Note the CertificateArn it prints.

# 3. Re-run the main deploy with the certificate ARN. This attaches the
#    certificate to the distribution and switches the alias on.
CERTIFICATE_ARN=<arn from step 2> DOMAIN_NAME=www.example.com.au ./deploy.sh
```

If the site should also answer on the apex domain (`example.com.au` as
well as `www.example.com.au`), add it as a `SubjectAlternativeNames` entry
in `cert.yaml` and create the apex zone yourself, passing its id as
`HOSTED_ZONE_ID` — the stack only auto-creates a zone named exactly the
domain, and only creates one alias record, for that domain.

If you run step 1 with a domain but no certificate, `deploy.sh` tells you
plainly that no certificate is attached yet and points you at
`deploy-cert.sh` — the site keeps serving from the CloudFront domain
until then.

### Cleanup (Day 5)

```bash
./cleanup.sh          # dry run: prints the plan, changes nothing
./cleanup.sh --yes    # actually delete everything
```

Deleting in the wrong order fails in three separate ways, so the script
does it in this order:

1. **Detach** — if a certificate or WAF web ACL is attached, the main
   stack is updated with `CertificateArn` and `WafWebAclArn` cleared
   (all other parameters keep their previous values). ACM will not
   delete a certificate a distribution is using, and WAF will not delete
   an associated web ACL.
2. **Cert stack, then WAF stack** (both us-east-1). The cert stack owns
   the ACM DNS validation records; a hosted zone cannot be deleted while
   records other than NS/SOA remain, so they must leave the zone before
   the main stack deletes a zone it created.
3. **Empty both buckets — every version and delete marker.** The site
   bucket has versioning on, so `aws s3 rm --recursive` only adds delete
   markers and the bucket stays non-empty; CloudFormation then refuses
   to delete it. Incomplete multipart uploads are aborted too.
4. **Main stack** — distribution, OAC, both buckets, and the hosted zone
   + alias record if this stack created the zone.

Deliberately not deleted: a pre-existing hosted zone passed in as
`HostedZoneId` (the stack does not own it; only the alias record goes,
and the zone keeps costing $0.50/month until its owner removes it), and
the domain registration / registrar delegation.

Two honest wrinkles: CloudFront changes take minutes to propagate, so a
delete can still say "in use" right after detaching — wait and re-run;
and late log delivery can drop new objects into the log bucket after it
was emptied, making the main stack delete fail on a non-empty bucket.
Both are fixed by re-running `./cleanup.sh --yes`: stacks that are
already gone are skipped. The detach step assumes the main stack was
deployed with the current template's parameter set; if it predates a
parameter, run `./deploy.sh` once first to bring it up to date.

## Cost — small site, ap-southeast-2 (Sydney)

Indicative list prices, checked 10 Dec 2026 against the AWS CloudFront and S3
pricing pages; USD, excluding tax. Rates change — verify in the AWS Pricing
Calculator before budgeting.

| What is metered | List price |
|---|---|
| S3 Standard storage, first 50 TB | $0.025 / GB-month |
| S3 PUT / COPY / POST / LIST requests | $5.50 / 1M requests |
| S3 GET requests | $0.44 / 1M requests |
| S3 → CloudFront transfer | $0.00 / GB |
| CloudFront data transfer out, Australia/NZ | First 1 TB / month free, then $0.114 / GB |
| CloudFront HTTPS requests | First 10M / month free, then $0.0125 / 10,000 |
| CloudFront invalidations | First 1,000 paths / month free, then $0.005 / path |
| ACM public certificate | $0.00 — public certificates are free |
| Route 53 hosted zone | $0.50 / month per zone |
| Route 53 queries | First 1B queries / month $0.40 / million |
| WAF web ACL (Day 4, optional) | $5.00 / month |
| WAF rules / rule groups (Day 4) | $1.00 / month each (this template: 3) |
| WAF requests (Day 4) | $0.60 / 1M requests |

Worked example — 10,000 visits a month, ~50 KB of page + assets each:

| Line | Arithmetic | Monthly cost |
|---|---|---|
| Storage | A few MB of HTML × $0.025 / GB | ≈ $0.00 |
| Egress | 10,000 × 50 KB ≈ 0.5 GB, inside the 1 TB free tier | $0.00 |
| Requests | ~10,000 HTTPS requests, inside the 10M free tier | $0.00 |
| Invalidations | A handful of deploys × a few paths each, inside the 1,000 free | $0.00 |
| Hosted zone | One Route 53 zone for the custom domain | $0.50 |
| Certificate | ACM public certificate | $0.00 |

With the Day 4 WAF attached, add 5 + 3×1 + 10,000×0.60/1M ≈ $8.01/month
(log storage is a few MB, ≈ $0.00 at this size). WAF prices checked
13 Dec 2026; AWS has announced WAF pricing changes from 1 Feb 2027
(per-protected-resource instead of per-ACL/per-rule) — verify before
budgeting. WAF is the first real fixed cost in this case, which is why
it is opt-in.

Total ≈ **$0.00/month** without a custom domain, **$0.50/month** with one
(the hosted zone is the only charge at this size), and ≈ **$8.01/month**
without a domain / **$8.51/month** with one when the WAF is attached,
inside the always-free
CloudFront allowances (1 TB egress + 10M requests a month, not just the
first year).
The bill only starts when traffic passes 1 TB/month — at that point egress
dominates, and the price class is the lever: `PriceClass_100` avoids the
pricier Australian edges (at the cost of extra latency for Sydney visitors,
who get served from Tokyo or the US West Coast instead).

Honest limit: this is list-price arithmetic, not a measured bill — there is
no real traffic yet, and no deploy has been run against a real AWS account
in this environment (see below).

#### Cost at five traffic levels (Day 5)

Same list prices as the table above, same assumptions stated plainly:
50 KB transferred per visit, one HTTPS request per visit (page and
assets counted together, as in the worked example), Australia/NZ egress
at $0.114/GB after the 1 TB free allowance (1 TB treated as 1,000 GB),
requests at $0.0125 per 10,000 after the 10M free allowance, one hosted
zone at $0.50, storage/logs/invalidations ≈ $0 at these sizes, Route 53
query charges excluded (resolver caching means queries are far fewer
than visits; even 1M queries would add only $0.40). USD/month, with a
custom domain:

| Visits/month | Egress | Without WAF | With WAF (add $8 + $0.60/M requests) |
|---|---|---|---|
| 10,000 | 0.5 GB | $0.50 | $8.51 |
| 100,000 | 5 GB | $0.50 | $8.56 |
| 1,000,000 | 50 GB | $0.50 | $9.10 |
| 10,000,000 | 500 GB | $0.50 | $14.50 |
| 30,000,000 | 1,500 GB | $82.50 | $108.50 |

The shape is the lesson: the bill is flat at $0.50 until traffic passes
*both* free allowances, then egress ($57 of the $82.50 at 30M visits)
and requests ($25) take over. WAF inverts that — a fixed ~$8 from the
first visit, which is why it is opt-in for a brochure site and cheap
insurance for a site that is actually attacked. Sensitivity: if a visit
makes 5 requests instead of 1, egress is unchanged but request and WAF
per-request charges multiply by 5, so the WAF column grows first.
Without a custom domain, subtract the $0.50 hosted zone from every row.
These are estimates from the stated rates, not quotes — verify in the
AWS Pricing Calculator, and note the WAF pricing change announced from
1 Feb 2027.

## Testing

```bash
npm test
# or: node --test tests/template.test.js tests/cert.test.js tests/waf.test.js tests/cleanup.test.js
```

57 tests, all passing (34 template + 8 cert + 8 waf + 7 cleanup). They parse `template.yaml` with a small hand-rolled
YAML-subset parser in the test file (maps, lists, lists of maps, scalars;
`!Ref`/`!Sub`/`!GetAtt` kept as strings) — no YAML dependency was added
just for tests, and the parser throws instead of silently passing if the
template grows a construct it cannot read. The tests assert: the bucket is
private (all four Block Public Access settings on, no `Principal: "*"`
anywhere), versioning is on, the OAC exists with SigV4 + always signing,
the distribution has `index.html` as its default root object and an
OAC-backed S3 origin, the cache behaviour redirects to HTTPS, the 403/404
SPA fallback returns `/index.html` with a 200, all six outputs exist, and
`deploy.sh` passes `bash -n`, runs the four AWS steps (validate, deploy,
sync, invalidate) and contains no credentials. Day 2 adds: the new
`CertificateArn` / `HostedZoneId` parameters default to empty, the
`UseCustomDomain` condition requires domain *and* certificate together
(CloudFront rejects an alias with the default certificate), the
distribution attaches the ACM certificate with SNI + TLS 1.2 when set and
falls back to the default certificate otherwise, the hosted zone is only
created when no zone id is passed in, the alias A record points at the
distribution using CloudFront's fixed hosted zone id `Z2FDTNDATAQYW2`,
and `deploy.sh` passes the three new parameters, reads the new outputs and
warns when a domain is set without a certificate. `cert.yaml` + 
`deploy-cert.sh` are covered by `tests/cert.test.js` (8 tests, string
assertions — the template is one resource — plus `bash -n`); both YAML
files are also parsed with PyYAML in the local verification run. Day 3
adds 7 tests: the `assets/*` ordered behaviour has 1-year TTLs, the
default behaviour still caches pages for 1 day, `deploy.sh` builds the
invalidation from a dry-run diff (including the `/index.html` → `/` rule,
the no-change skip and the >200-paths `/*` fallback), the two sync steps
set the right `Cache-Control` headers, the `--full-invalidate` /
`--no-invalidate` flags work, and the stylesheet filename hash matches
the CSS content it names. Day 5 adds `tests/cleanup.test.js` (7 tests): `cleanup.sh` runs against
a stubbed `aws` CLI that logs every call, asserting the dry run mutates
nothing, `--yes` deletes in detach → cert → WAF → empty-buckets → main
order with a waiter after each delete, emptying removes object versions
and delete markers (not just current objects) and aborts incomplete
multipart uploads, already-gone stacks are skipped, and a missing main
stack warns that bucket names are unknown instead of guessing. The
`node --test tests/` directory form does not
discover the file on Node 24 in this environment (it tries to load the
directory as a module), so `npm test` names the files explicitly — that is
a runner quirk, not a test failure.

## 2026-12-10 — Day 1: template + deploy script + sample site (case 1 of 5)

Day 1 builds the whole skeleton: a private versioned bucket, an OAC, a
CloudFront distribution with a sensible cache behaviour, the SPA fallback,
and a deploy script that validates, deploys, syncs and invalidates in one
go. The sample site is one HTML file for a fictional bakery, so the stack
can be deployed and checked end to end before any real content exists.

**What changed**

- `template.yaml` (new) — plain CloudFormation. Parameters for the bucket
  prefix, an optional custom domain (empty on Day 1; Day 2 wires ACM +
  Route 53) and the price class. Resources: `SiteBucket` (private,
  versioned, encrypted), `SiteOriginAccessControl` (SigV4, always),
  `SiteDistribution` (HTTPS redirect, compression, 1-day default TTL),
  `SiteBucketPolicy` (GetObject only to this distribution via OAC).
  Outputs: bucket name, distribution id, distribution domain, site URL.
- `deploy.sh` (new) — `set -euo pipefail`, validates the template, deploys
  the stack, reads the bucket and distribution id back from stack outputs,
  syncs `site/` with `--delete`, creates a `/*` invalidation, prints the
  site URL. Stack name, region and bucket prefix are overridable by
  environment variable.
- `site/index.html` (new) — Wattle &amp; Crumb Bakery, a fictional Newtown
  bakery: menu, hours, and a note explaining why a static site. Clearly
  labelled demo content, no placeholder text.
- `tests/template.test.js` (new, 13 tests) — template structure and
  security properties via the hand-rolled YAML-subset parser, `deploy.sh`
  content + `bash -n`, and the sample page. Run with `npm test`, 13/13
  passing in this environment (Node v24.22.1, no node_modules — Jest is
  not installed here, so the suite uses the Node built-in runner).
- `package.json` (new) — `npm test` only; no runtime dependencies.

**Honest limit:** no deploy has been run against a real AWS account and no
bucket or distribution exists — there are no AWS credentials in this
environment — so the template is validated by reading and by the tests
above, not by a live `validate-template` or deploy. The CloudFront pricing
figures are published list prices checked 10 Dec 2026, not a measured bill.
The `SiteBucketPolicy` references the distribution ARN, which is the
documented OAC pattern (the policy resource is created after the
distribution), but that ordering is unproven until the first real deploy.

## 2026-12-11 — Day 2: custom domain + ACM certificate + Route 53 alias (case 2 of 5)

Day 2 puts the site on a real domain name. The hard part is not the DNS
record — it is where the certificate has to live: CloudFront only accepts
ACM certificates from us-east-1, and a CloudFormation stack is
single-region, so the certificate gets its own small stack deployed in
us-east-1 while the main stack stays in Sydney. The deploy order is
therefore main stack (creates the zone) → cert stack (issues the cert,
DNS-validated automatically) → main stack again (attaches the cert).

**What changed**

- `template.yaml` — new parameters `CertificateArn` and `HostedZoneId`
  (both optional, empty by default). New conditions: `HasCertificate`,
  `UseCustomDomain` (domain *and* certificate — an alias without a custom
  certificate is a CloudFront deploy error, so a domain alone is a no-op
  instead of a failure) and `CreateHostedZone` (domain set, no zone id
  passed in). New resources: `SiteHostedZone` (created only when no zone
  id is given) and `SiteDnsRecord`, an alias A record pointing the domain
  at the distribution via CloudFront's fixed hosted zone id
  `Z2FDTNDATAQYW2`. The distribution gains `ViewerCertificate` (ACM cert,
  SNI, TLS 1.2 minimum, default certificate otherwise) and its `Aliases`
  are now gated on `UseCustomDomain` instead of the domain alone. New
  outputs: `HostedZoneId` and `CustomDomainURL`.
- `cert.yaml` (new) — one ACM certificate, DNS validation, validation
  records created in the given hosted zone automatically. Deploy in
  us-east-1 only.
- `deploy-cert.sh` (new) — validates and deploys `cert.yaml` in us-east-1,
  waits for ACM DNS validation, prints the certificate ARN and the exact
  command to attach it. Fails fast without `DOMAIN_NAME` and
  `HOSTED_ZONE_ID`.
- `deploy.sh` — passes `DomainName`, `CertificateArn` and `HostedZoneId`
  through, reads the new outputs back, prints the custom domain URL when
  it exists and warns plainly when a domain is set without a certificate.
- `tests/template.test.js` — 13 → 20 tests (new parameters, conditions,
  ViewerCertificate, hosted zone, alias record, conditional outputs,
  deploy.sh Day 2 behaviour). `tests/cert.test.js` (new, 8 tests) covers
  `cert.yaml` + `deploy-cert.sh`. `package.json` — `npm test` now runs
  both suites. 28/28 passing in this environment.
- Cost: a custom domain adds one Route 53 hosted zone at $0.50/month; the
  ACM public certificate is free. Total at the worked-example size:
  $0.50/month with a domain, $0.00 without.

**Honest limit:** no domain exists and no certificate has been issued —
there is no real domain name in this environment and no deploy has been
run against a real AWS account — so the three-step flow, the DNS
validation wait and the conditional outputs are validated by reading and
by the tests above, not by a live deploy. The conditional outputs use
`!If` returning an empty string when no domain is set; that pattern is
unproven until the first real deploy, same as the Day 1 note on the bucket
policy ordering. The Route 53 / ACM prices are published list prices
checked 11 Dec 2026, not a measured bill.

## 2026-12-12 — Day 3: invalidation strategy + cache tuning (case 3 of 5)

Day 3 stops invalidating the whole site on every deploy. The old
`/*` invalidation evicted every edge copy — including assets that had not
changed — and told the reader nothing about what actually went out. Now
the deploy dry-runs the sync first, works out which keys really changed,
and invalidates exactly those paths. Cache lifetimes are split the same
way the files are: pages get a day, content-hashed assets get a year.

**What changed**

- `template.yaml` — new `OrderedCacheBehaviors` entry for `assets/*`:
  1-year `MinTTL`/`DefaultTTL`/`MaxTTL` (31536000), HTTPS redirect,
  compression, same S3 origin. The default behaviour is unchanged (pages
  on a 1-day default TTL). The comment on the behaviour states the rule
  plainly: only files whose name contains a content hash may live in
  `assets/` — an unhashed file there would be stuck in edge caches for a
  year after an edit.
- `deploy.sh` — two sync steps with per-type `Cache-Control` headers
  (`public, max-age=86400` for pages, `public, max-age=31536000, immutable`
  for `assets/`), and a dry-run diff before syncing that collects the
  changed keys into the invalidation. A changed `index.html` also
  invalidates `/` (DefaultRootObject). Nothing changed → no invalidation
  at all; more than 200 paths changed → falls back to `/*`. New flags:
  `--full-invalidate` forces `/*`, `--no-invalidate` skips invalidation,
  `--help` prints the header comment. The two flags cannot be combined.
- `site/index.html` + `site/assets/main.b4f9abd5.css` (new) — the inline
  `<style>` block is extracted to a content-hashed stylesheet (the hash is
  the first 8 hex of the file's SHA-256), linked from the page. A changed
  stylesheet gets a new name, so the old path never needs invalidating —
  that is what makes the 1-year cache safe.
- `tests/template.test.js` — 20 → 27 tests (the `assets/*` 1-year TTLs,
  the unchanged 1-day page TTL, the dry-run diff and the `/index.html` →
  `/` rule, the no-change skip, the >200-paths fallback, the two
  `Cache-Control` headers, both flags, and the filename-hash check).
  `package.json` description now says Day 3. 35/35 passing in this
  environment (Node v24.22.1), plus a stubbed-`aws` run of the real
  `deploy.sh` in five scenarios: per-path (4 paths, including `/`),
  no-change (no invalidation), `--full-invalidate` (`/*`),
  `--no-invalidate` (skipped), 201 changed paths (falls back to `/*`).
- Cost: unchanged at this size — per-path invalidations use a few paths
  per deploy instead of one `/*`, both inside the 1,000 free paths a
  month, so the worked example stays $0.00/month without a domain and
  $0.50/month with one.

**Honest limit:** no deploy has been run against a real AWS account, so
the dry-run diff, the `Cache-Control` headers and the invalidation paths
are verified against a stubbed `aws` CLI and by the tests, not by a live
deploy. The stub reproduces `aws s3 sync --dryrun` output line-for-line,
but the real CLI's wording could differ in a future version — if it does,
the sed in `collect_changed_paths` would silently collect nothing and
deploys would skip invalidations, so the first real deploy should be
watched for the "Changed paths:" line. The `/*`-is-one-path pricing note
is from the published CloudFront pricing page (checked 10 Dec 2026).

## 2026-12-13 — Day 4: WAF web ACL + access logging (case 4 of 5)

Day 4 puts a bouncer in front of the site and starts keeping a visitor
log. The WAF web ACL rate-limits any single IP and applies two AWS
managed rule groups; CloudFront and S3 access logs land in a separate
log bucket that expires them after 90 days. Both halves have a region or
permissions trap, and both traps are the interesting part.

**What changed**

- `waf.yaml` + `deploy-waf.sh` (new) — one WAFv2 web ACL, `Scope:
  CLOUDFRONT`, deployed in **us-east-1** because that is the only region
  a CloudFront-scope web ACL can be created in (same single-region-stack
  problem as the Day 2 certificate, same solution). Rules, in priority
  order: a per-IP rate limit (2,000 requests per 5 minutes, a parameter),
  `AWSManagedRulesCommonRuleSet`, and
  `AWSManagedRulesKnownBadInputsRuleSet`, the managed groups keeping their
  own actions (`OverrideAction: None`, not Count). Default action Allow;
  sampled requests and CloudWatch metrics on the ACL and every rule, so a
  block can be explained afterwards.
- `template.yaml` — new optional `WafWebAclArn` parameter; the
  distribution's `WebACLId` is set only when it is passed in, so the site
  still deploys with no WAF (WAF is the first fixed cost in this case,
  about US$8/month — see Cost — so it is opt-in, not default). New
  `LogBucket`: separate from the site bucket, Block Public Access fully
  on, SSE-S3, lifecycle rules expiring `cloudfront/` and `s3-access/`
  logs after `LogRetentionDays` (default 90). The distribution gains
  standard access `Logging` to that bucket (`cloudfront/` prefix, cookies
  not logged) and the site bucket gains `LoggingConfiguration` sending S3
  server access logs to `s3-access/`. New outputs: `LogBucketName`,
  `WafWebAclArn`.
- The log bucket deliberately breaks the site bucket's pattern in one
  place: ownership is `BucketOwnerPreferred`, not `BucketOwnerEnforced`,
  with `AccessControl: LogDeliveryWrite`. CloudFront standard log
  delivery writes through the bucket ACL, so a log bucket with ACLs
  disabled silently receives nothing — the distribution looks correctly
  configured and no logs ever arrive. Encryption stays SSE-S3 for the
  same reason: log delivery cannot write to a KMS bucket without extra
  key policy.
- `deploy.sh` — passes `WafWebAclArn` through, prints the log bucket, and
  says plainly when no WAF is attached yet, pointing at `deploy-waf.sh`
  (same pattern as the Day 2 certificate warning).
- `tests/waf.test.js` (new, 8 tests) covers `waf.yaml` + `deploy-waf.sh`;
  `tests/template.test.js` grows 27 → 34 (WAF gating, log bucket privacy
  and ACL ownership, lifecycle expiry for both prefixes, CloudFront and
  S3 logging targets, deploy.sh Day 4 behaviour). `package.json` runs all
  three suites: 50 tests in total.
- Cost: logging is effectively free at this size (a few MB of logs in S3).
  WAF is not: about US$8.01/month at the worked-example traffic, taking
  the total to roughly US$8.51/month with a custom domain. That is the
  honest trade for rate limiting and managed rules on a static site, and
  why attaching it is a deliberate step.

**Honest limit:** no deploy has been run against a real AWS account, so
the web ACL, the log delivery grants and the lifecycle rules are
validated by reading and by the tests, not by live traffic. In
particular, CloudFront adding its log-delivery grant to the bucket ACL
when logging is switched on is the documented behaviour, but it is
unproven here until the first real deploy — check that objects actually
appear under `cloudfront/` after some visits. Standard logs are delayed
(not real-time) and S3 server access logging is best-effort, so neither
is an audit-grade record. WAF prices are published list prices checked
13 Dec 2026, not a measured bill, and AWS has announced a WAF pricing
change from 1 Feb 2027.

## 2026-12-14 — Day 5: cost scenarios + cleanup + case close (case 5 of 5)

Day 5 finishes the case the way every infrastructure case should finish:
what it costs at real traffic levels, and how to remove every trace of
it so the bill actually stops. Cleanup turned out to be the most
order-sensitive part of the whole case — three different AWS services
refuse to delete things that are still attached to something else.

**What changed**

- `cleanup.sh` (new) — dry-run by default (prints the plan, changes
  nothing); `--yes` executes: detach certificate/WAF by clearing those
  parameters on the main stack, delete the cert stack then the WAF
  stack in us-east-1, empty both buckets including every object version
  and delete marker (versioning means `s3 rm --recursive` is not
  enough) and abort incomplete multipart uploads, then delete the main
  stack, waiting after each step. Stacks that are already gone are
  skipped, so re-running after a partial failure is the recovery path.
  A pre-existing hosted zone and the domain registration are
  deliberately left alone and the script says so.
- Cost — a five-level table (10k to 30M visits/month) built only from
  the list prices already stated above, with assumptions written out:
  $0.50/month flat with a domain until both CloudFront free allowances
  are passed, ≈ $82.50 at 30M visits, WAF adding ~$8 fixed plus
  per-request charges. No new prices were introduced and none of it is
  a measured bill.
- `template.yaml` — one real bug fixed: the `CreateHostedZone`
  condition wrapped its `HostedZoneId` check in `!Not`, so it created
  a hosted zone only when an existing zone id *was* passed in — the
  opposite of its comment, the README and the deploy flow. The Day 2
  test only asserted the condition mentioned `HasDomain` and
  `HostedZoneId`, which the inverted form also satisfies; it now
  asserts the exact condition string. Found by reading the condition
  against its comment during the cleanup work, where zone ownership
  decides what teardown may delete.
- `tests/cleanup.test.js` (new, 7 tests, stubbed `aws` CLI);
  `package.json` runs all four suites: 57 tests in total.

**Case close-out.** Five days, one deployable pattern: private S3 +
CloudFront OAC, custom domain with the certificate in us-east-1,
per-path invalidation with split cache lifetimes, optional WAF +
90-day access logs, and an ordered teardown. For the small business in
the demo that is a fast site with no server to patch, $0.50/month at
brochure-site traffic, and a documented way out. What is still unproven
is everything that needs a real account: no deploy, certificate, WAF
association, log delivery or cleanup has run against AWS from this
environment, so the first real run should watch the invalidation path
list (Day 3), confirm log objects arrive under `cloudfront/` (Day 4),
and treat `./cleanup.sh` dry-run output as a checklist before `--yes`.

**Honest limit:** the cleanup order, version-emptying and skip logic
are verified against a stubbed `aws` CLI and the tests, not by deleting
real resources. CloudFront propagation delay and late log delivery can
both make a first `--yes` run fail part-way; the script is built to be
re-run, but that recovery is also unproven against a real account. The
cost table is arithmetic from stated list prices under stated
assumptions, not a quote or a measured bill.

## Static Site on S3 + CloudFront — build plan (case 5 of 5, finished)

Day 1 (done 2026-12-10): template + deploy script + sample site — private
bucket, OAC, distribution, SPA fallback, 13 tests. Not yet deployed
against a real account.

Day 2 (done 2026-12-11): custom domain + ACM certificate (us-east-1, as
CloudFront requires) + Route 53 alias record. 28 tests. Not yet deployed
against a real account — no real domain, no certificate issued.

Day 3 (done 2026-12-12): invalidation strategy + cache tuning — per-path
invalidations on deploy instead of `/*`, cache headers per file type
(1-day pages, 1-year immutable hashed assets), `assets/*` ordered cache
behaviour with 1-year TTLs, content-hashed stylesheet. 35 tests. Not yet
deployed against a real account — the dry-run diff is verified against a
stubbed `aws` CLI only.

Day 4 (done 2026-12-13): WAF + access logging — optional WAF web ACL
(us-east-1, CLOUDFRONT scope; per-IP rate limit + two AWS managed rule
groups) attached only when its ARN is passed in, CloudFront standard logs
and S3 server access logs into a separate log bucket with 90-day
lifecycle expiry. 50 tests. Not yet deployed against a real account — log
delivery and the ACL grant are unproven until then.

Day 5 (done 2026-12-14): cost + cleanup + case close — cost at five
traffic levels from the stated list prices, `cleanup.sh` removing all
three stacks (main, cert, WAF) and both buckets in detach-first order,
the inverted `CreateHostedZone` condition fixed, 57 tests. Case
finished. Still not deployed against a real account — no credentials
in this environment — so the cost table is an estimate and the cleanup
path is verified against a stubbed `aws` CLI only.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License — see LICENSE file for details
