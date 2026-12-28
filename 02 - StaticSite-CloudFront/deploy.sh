#!/usr/bin/env bash
# Deploy the Static Site on S3 + CloudFront stack (Day 4).
#
# What it does:
#   1. Validates template.yaml with CloudFormation (catches syntax errors early).
#   2. Creates or updates the stack (idempotent -- aws cloudformation deploy).
#   3. Syncs site/ to the private S3 bucket (files are served only via CloudFront),
#      with a Cache-Control header per file type (Day 3, see below).
#   4. Creates a CloudFront invalidation for exactly the paths that changed
#      (Day 3), instead of invalidating everything with "/*".
#
# Cache headers (Day 3) -- two sync steps, because `aws s3 sync` takes one
# --cache-control value per call:
#   - Everything except site/assets/* gets "public, max-age=86400" (1 day):
#     a changed page is fresh within a day even if an edge misses the
#     invalidation, and the page itself is cheap to re-fetch.
#   - site/assets/* gets "public, max-age=31536000, immutable" (1 year):
#     assets are content-hashed (e.g. main.b4f9abd5.css), so a changed file
#     gets a new name and the old path never needs invalidating. Never put
#     an unhashed file in assets/ -- it would be stuck in edge caches for a
#     year. CloudFront honours the origin Cache-Control header, and the
#     template's OrderedCacheBehavior for assets/* sets the same 1-year TTLs
#     as a backstop.
#
# Invalidation (Day 3) -- before syncing, the script dry-runs the same two
# syncs and collects the keys that would be uploaded or deleted. It then
# invalidates exactly those paths. Two extras:
#   - /index.html is also served as / (DefaultRootObject), so a changed
#     index.html invalidates both paths.
#   - If nothing changed, no invalidation is created at all. If more than
#     200 paths changed, it falls back to "/*" (one path, one invalidation,
#     cheaper in the 1,000-free-paths-a-month allowance than 200+ paths).
#   - /* counts as ONE path in CloudFront's invalidation pricing, so
#     per-path invalidation is not a cost saving at this size -- the win is
#     precision: unchanged assets stay warm in edge caches instead of being
#     evicted on every deploy.
#
# Flags:
#   --full-invalidate   invalidate "/*" instead of the changed paths
#   --no-invalidate     skip the invalidation entirely (preview deploys)
#   --help              print this help
#
# Custom domain (Day 2) takes three runs, because CloudFront only accepts
# ACM certificates from us-east-1 and a stack is single-region:
#   1. DOMAIN_NAME=www.example.com.au ./deploy.sh   # creates the hosted zone
#   2. HOSTED_ZONE_ID=<from the output> DOMAIN_NAME=www.example.com.au
#      ./deploy-cert.sh                              # issues the cert (us-east-1)
#   3. CERTIFICATE_ARN=<from deploy-cert.sh> DOMAIN_NAME=www.example.com.au
#      ./deploy.sh                                   # attaches cert + alias
# Leave DOMAIN_NAME empty to serve from the CloudFront domain only.
#
# WAF (Day 4) is opt-in and takes two runs, because a CloudFront-scope
# web ACL must be created in us-east-1 and a stack is single-region:
#   1. ./deploy-waf.sh                               # creates the web ACL
#   2. WAF_WEB_ACL_ARN=<from deploy-waf.sh> ./deploy.sh  # attaches it
# Leave WAF_WEB_ACL_ARN empty for no WAF (the script says so plainly).
# Access logging needs no extra step: the stack creates a separate log
# bucket and turns on CloudFront + S3 access logging automatically.
# Needs: AWS CLI v2 configured with credentials that can manage S3 + CloudFront
# (an IAM role or `aws configure` profile -- never put keys in this repo).
# No real deploy has been run from this environment; see README.md.
set -euo pipefail

STACK_NAME="${STACK_NAME:-static-site-cloudfront}"
REGION="${AWS_REGION:-ap-southeast-2}"
BUCKET_PREFIX="${BUCKET_PREFIX:-wattle-crumb-site}"
DOMAIN_NAME="${DOMAIN_NAME:-}"
CERTIFICATE_ARN="${CERTIFICATE_ARN:-}"
HOSTED_ZONE_ID="${HOSTED_ZONE_ID:-}"
WAF_WEB_ACL_ARN="${WAF_WEB_ACL_ARN:-}"
FULL_INVALIDATE=false
NO_INVALIDATE=false
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/template.yaml"
SITE_DIR="${SCRIPT_DIR}/site"

# Day 3 flags: --full-invalidate forces "/*", --no-invalidate skips the
# invalidation step entirely. Default is per-path (only changed files).
while [ $# -gt 0 ]; do
  case "$1" in
    --full-invalidate) FULL_INVALIDATE=true; shift ;;
    --no-invalidate) NO_INVALIDATE=true; shift ;;
    --help|-h)
      sed -n '2,/^# Needs/p' "$0" | sed 's/^# //; s/^#$//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 1
      ;;
  esac
done
if [ "$FULL_INVALIDATE" = true ] && [ "$NO_INVALIDATE" = true ]; then
  echo "--full-invalidate and --no-invalidate cannot be combined." >&2
  exit 1
fi

command -v aws >/dev/null 2>&1 || { echo "aws CLI not found -- install AWS CLI v2 first." >&2; exit 1; }
[ -f "$TEMPLATE_FILE" ] || { echo "template not found: $TEMPLATE_FILE" >&2; exit 1; }
[ -d "$SITE_DIR" ] || { echo "site folder not found: $SITE_DIR" >&2; exit 1; }

echo "== Validating template =="
aws cloudformation validate-template \
  --template-body "file://${TEMPLATE_FILE}" \
  --region "$REGION" >/dev/null
echo "Template is valid."

echo "== Deploying stack ${STACK_NAME} (${REGION}) =="
aws cloudformation deploy \
  --stack-name "$STACK_NAME" \
  --template-file "$TEMPLATE_FILE" \
  --region "$REGION" \
  --parameter-overrides "BucketPrefix=${BUCKET_PREFIX}" "DomainName=${DOMAIN_NAME}" "CertificateArn=${CERTIFICATE_ARN}" "HostedZoneId=${HOSTED_ZONE_ID}" "WafWebAclArn=${WAF_WEB_ACL_ARN}" \
  --no-fail-on-empty-changeset

BUCKET="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue" \
  --output text)"
DISTRIBUTION_ID="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue" \
  --output text)"
SITE_URL="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='SiteURL'].OutputValue" \
  --output text)"
CUSTOM_DOMAIN_URL="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='CustomDomainURL'].OutputValue" \
  --output text)"
ZONE_ID="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='HostedZoneId'].OutputValue" \
  --output text)"
LOG_BUCKET="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='LogBucketName'].OutputValue" \
  --output text)"

[ -n "$BUCKET" ] && [ "$BUCKET" != "None" ] || { echo "Could not read BucketName from stack outputs." >&2; exit 1; }
[ -n "$DISTRIBUTION_ID" ] && [ "$DISTRIBUTION_ID" != "None" ] || { echo "Could not read DistributionId from stack outputs." >&2; exit 1; }

# Day 3: work out which keys the sync will change, from a dry run of the
# same two sync steps below. `aws s3 sync --dryrun` prints one line per
# change -- "upload: <local> to s3://<bucket>/<key>" or
# "delete: s3://<bucket>/<key>" -- and the sed below turns each into "/key".
# Runs before the real sync; if the dry run fails the deploy stops here
# instead of syncing blind.
collect_changed_paths() {
  aws s3 sync "$SITE_DIR" "s3://${BUCKET}" --delete --exclude "assets/*" \
    --dryrun --region "$REGION" \
    | sed -n 's/^(dryrun) //; s/^upload: .* to s3:\/\/[^\/]*\//\//p; s/^delete: s3:\/\/[^\/]*\//\//p'
  aws s3 sync "${SITE_DIR}/assets" "s3://${BUCKET}/assets" \
    --dryrun --region "$REGION" \
    | sed -n 's/^(dryrun) //; s/^upload: .* to s3:\/\/[^\/]*\//\//p; s/^delete: s3:\/\/[^\/]*\//\//p'
}

CHANGED_PATHS=()
if [ "$FULL_INVALIDATE" = false ] && [ "$NO_INVALIDATE" = false ]; then
  echo "== Checking which files changed (dry run) =="
  while IFS= read -r line; do
    [ -n "$line" ] && CHANGED_PATHS+=("$line")
  done < <(collect_changed_paths | sort -u)
  # /index.html is also served as / (DefaultRootObject), so invalidate both.
  for p in "${CHANGED_PATHS[@]}"; do
    if [ "$p" = "/index.html" ]; then CHANGED_PATHS+=("/"); break; fi
  done
  echo "Changed paths: ${#CHANGED_PATHS[@]}"
fi

echo "== Syncing ${SITE_DIR} to s3://${BUCKET} =="
# Pages and other mutable files: 1-day browser/edge cache.
aws s3 sync "$SITE_DIR" "s3://${BUCKET}" --delete --exclude "assets/*" \
  --cache-control "public, max-age=86400" --region "$REGION"
# Content-hashed assets: 1-year immutable cache (new content = new name).
aws s3 sync "${SITE_DIR}/assets" "s3://${BUCKET}/assets" \
  --cache-control "public, max-age=31536000, immutable" --region "$REGION"

if [ "$NO_INVALIDATE" = true ]; then
  echo "Skipping CloudFront invalidation (--no-invalidate)."
elif [ "$FULL_INVALIDATE" = true ]; then
  echo "== Invalidating CloudFront cache (${DISTRIBUTION_ID}): /* =="
  aws cloudfront create-invalidation \
    --distribution-id "$DISTRIBUTION_ID" \
    --paths "/*" \
    --region "$REGION" >/dev/null
elif [ "${#CHANGED_PATHS[@]}" -eq 0 ]; then
  echo "No files changed -- skipping CloudFront invalidation."
elif [ "${#CHANGED_PATHS[@]}" -gt 200 ]; then
  echo "== Invalidating CloudFront cache (${DISTRIBUTION_ID}): ${#CHANGED_PATHS[@]} paths changed, using /* instead =="
  aws cloudfront create-invalidation \
    --distribution-id "$DISTRIBUTION_ID" \
    --paths "/*" \
    --region "$REGION" >/dev/null
else
  echo "== Invalidating CloudFront cache (${DISTRIBUTION_ID}): ${#CHANGED_PATHS[@]} changed path(s) =="
  aws cloudfront create-invalidation \
    --distribution-id "$DISTRIBUTION_ID" \
    --paths "${CHANGED_PATHS[@]}" \
    --region "$REGION" >/dev/null
fi

echo "Done. Site URL: ${SITE_URL}"
if [ -n "$CUSTOM_DOMAIN_URL" ] && [ "$CUSTOM_DOMAIN_URL" != "None" ]; then
  echo "Custom domain URL: ${CUSTOM_DOMAIN_URL}"
elif [ -n "$DOMAIN_NAME" ]; then
  echo "Custom domain ${DOMAIN_NAME} is set but no certificate is attached yet."
  echo "Run ./deploy-cert.sh with HOSTED_ZONE_ID=${ZONE_ID}, then re-run this script with CERTIFICATE_ARN set (see README.md, Day 2)."
fi
if [ -n "$WAF_WEB_ACL_ARN" ]; then
  echo "WAF web ACL attached: ${WAF_WEB_ACL_ARN}"
else
  echo "No WAF is attached yet (WAF_WEB_ACL_ARN is empty) -- the site has no rate limit or managed-rule filtering."
  echo "Run ./deploy-waf.sh, then re-run this script with WAF_WEB_ACL_ARN set (see README.md, Day 4)."
fi
if [ -n "$LOG_BUCKET" ] && [ "$LOG_BUCKET" != "None" ]; then
  echo "Access logs bucket: ${LOG_BUCKET} (cloudfront/ and s3-access/ prefixes)"
fi
if [ -n "$ZONE_ID" ] && [ "$ZONE_ID" != "None" ]; then
  echo "Hosted zone id: ${ZONE_ID}"
fi
