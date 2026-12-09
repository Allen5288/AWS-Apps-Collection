# Static Site on S3 + CloudFront

Host a small-business website as static files on S3, served worldwide through
CloudFront. The bucket is private — nobody can read it directly — and only the
CloudFront distribution can fetch objects from it, via Origin Access Control
(OAC). One script deploys the stack, syncs the site and invalidates the cache.

## What this is for

A bakery, a physio clinic, a tradie — any small business that needs a fast,
cheap website with no server to patch and no database to back up. The demo
site in `site/` is a fictional bakery (Wattle &amp; Crumb, Newtown); swap in real
content and the same stack serves it.

## Architecture

```
Viewer --HTTPS--> CloudFront distribution (OAC, cache, redirect to HTTPS)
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
- **SPA fallback** — S3 answers 403 for a missing key on a private bucket
  (and 404 for a missing object), so both return `/index.html` with a 200
  and a client-side router takes over. Delete the `CustomErrorResponses`
  block in `template.yaml` if the site is plain multi-page HTML and a real
  404 is wanted.

## Files

| File | What it is |
|---|---|
| `template.yaml` | CloudFormation template (plain CloudFormation, not SAM — there is no Lambda here, so a transform would add nothing). Bucket, OAC, distribution, bucket policy, outputs. |
| `deploy.sh` | Validates the template, deploys/updates the stack, syncs `site/`, creates a `/*` invalidation. |
| `site/index.html` | Demo bakery page (fictional business, labelled as such). |
| `tests/template.test.js` | 13 tests, Node built-in runner, no dependencies. |
| `package.json` | `npm test` runs the suite with `node --test`. |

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

To remove everything:

```bash
aws s3 rm "s3://<bucket-name>" --recursive --region ap-southeast-2
aws cloudformation delete-stack --stack-name static-site-cloudfront --region ap-southeast-2
```

(Empty the bucket first — CloudFormation cannot delete a non-empty bucket.)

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

Worked example — 10,000 visits a month, ~50 KB of page + assets each:

| Line | Arithmetic | Monthly cost |
|---|---|---|
| Storage | A few MB of HTML × $0.025 / GB | ≈ $0.00 |
| Egress | 10,000 × 50 KB ≈ 0.5 GB, inside the 1 TB free tier | $0.00 |
| Requests | ~10,000 HTTPS requests, inside the 10M free tier | $0.00 |
| Invalidations | A handful of deploys × 1 path each, inside the 1,000 free | $0.00 |

Total ≈ **$0.00/month** at this size, inside the always-free CloudFront
allowances (1 TB egress + 10M requests a month, not just the first year).
The bill only starts when traffic passes 1 TB/month — at that point egress
dominates, and the price class is the lever: `PriceClass_100` avoids the
pricier Australian edges (at the cost of extra latency for Sydney visitors,
who get served from Tokyo or the US West Coast instead).

Honest limit: this is list-price arithmetic, not a measured bill — there is
no real traffic yet, and no deploy has been run against a real AWS account
in this environment (see below).

## Testing

```bash
npm test
# or: node --test tests/template.test.js
```

13 tests, all passing. They parse `template.yaml` with a small hand-rolled
YAML-subset parser in the test file (maps, lists, lists of maps, scalars;
`!Ref`/`!Sub`/`!GetAtt` kept as strings) — no YAML dependency was added
just for tests, and the parser throws instead of silently passing if the
template grows a construct it cannot read. The tests assert: the bucket is
private (all four Block Public Access settings on, no `Principal: "*"`
anywhere), versioning is on, the OAC exists with SigV4 + always signing,
the distribution has `index.html` as its default root object and an
OAC-backed S3 origin, the cache behaviour redirects to HTTPS, the 403/404
SPA fallback returns `/index.html` with a 200, all four outputs exist, and
`deploy.sh` passes `bash -n`, runs the four AWS steps (validate, deploy,
sync, invalidate) and contains no credentials. The `node --test tests/`
directory form does not discover the file on Node 24 in this environment
(it tries to load the directory as a module), so `npm test` names the file
explicitly — that is a runner quirk, not a test failure.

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

## Static Site on S3 + CloudFront — build plan (case 1 of 5)

Day 1 (done 2026-12-10): template + deploy script + sample site — private
bucket, OAC, distribution, SPA fallback, 13 tests. Not yet deployed
against a real account.

Day 2: custom domain + ACM certificate (us-east-1, as CloudFront requires)
+ Route 53 alias record.

Day 3: invalidation strategy + cache tuning — per-path invalidations on
deploy instead of `/*`, cache headers per file type, long TTLs for hashed
assets.

Day 4: WAF + access logging — a basic WAF web ACL on the distribution and
S3 access logs for the bucket, with the log bucket kept separate.

Day 5: cost + cleanup + case close — a real deploy (if credentials are
available), measured first-month cost against the Day 1 estimate, the
`delete-stack` cleanup path, and the case close-out.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests for new functionality
5. Submit a pull request

## License

ISC License — see LICENSE file for details
