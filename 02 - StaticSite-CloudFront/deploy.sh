#!/usr/bin/env bash
# Deploy the Static Site on S3 + CloudFront stack (Day 2).
#
# What it does:
#   1. Validates template.yaml with CloudFormation (catches syntax errors early).
#   2. Creates or updates the stack (idempotent -- aws cloudformation deploy).
#   3. Syncs site/ to the private S3 bucket (files are served only via CloudFront).
#   4. Creates a CloudFront invalidation so viewers get the new files at once.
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
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/template.yaml"
SITE_DIR="${SCRIPT_DIR}/site"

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
  --parameter-overrides "BucketPrefix=${BUCKET_PREFIX}" "DomainName=${DOMAIN_NAME}" "CertificateArn=${CERTIFICATE_ARN}" "HostedZoneId=${HOSTED_ZONE_ID}" \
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

[ -n "$BUCKET" ] && [ "$BUCKET" != "None" ] || { echo "Could not read BucketName from stack outputs." >&2; exit 1; }
[ -n "$DISTRIBUTION_ID" ] && [ "$DISTRIBUTION_ID" != "None" ] || { echo "Could not read DistributionId from stack outputs." >&2; exit 1; }

echo "== Syncing ${SITE_DIR} to s3://${BUCKET} =="
aws s3 sync "$SITE_DIR" "s3://${BUCKET}" --delete --region "$REGION"

echo "== Invalidating CloudFront cache (${DISTRIBUTION_ID}) =="
aws cloudfront create-invalidation \
  --distribution-id "$DISTRIBUTION_ID" \
  --paths "/*" \
  --region "$REGION" >/dev/null

echo "Done. Site URL: ${SITE_URL}"
if [ -n "$CUSTOM_DOMAIN_URL" ] && [ "$CUSTOM_DOMAIN_URL" != "None" ]; then
  echo "Custom domain URL: ${CUSTOM_DOMAIN_URL}"
elif [ -n "$DOMAIN_NAME" ]; then
  echo "Custom domain ${DOMAIN_NAME} is set but no certificate is attached yet."
  echo "Run ./deploy-cert.sh with HOSTED_ZONE_ID=${ZONE_ID}, then re-run this script with CERTIFICATE_ARN set (see README.md, Day 2)."
fi
if [ -n "$ZONE_ID" ] && [ "$ZONE_ID" != "None" ]; then
  echo "Hosted zone id: ${ZONE_ID}"
fi
