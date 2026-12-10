#!/usr/bin/env bash
# Deploy the ACM certificate for the static site custom domain (Day 2).
#
# CloudFront only accepts ACM certificates from us-east-1, and a
# CloudFormation stack is single-region, so the certificate lives in this
# small separate stack, deployed here in us-east-1. Run it AFTER the main
# stack has been deployed with DOMAIN_NAME set, because it needs the
# Route 53 hosted zone id from the main stack's HostedZoneId output:
#
#   DOMAIN_NAME=www.example.com.au ./deploy.sh            # creates the zone
#   HOSTED_ZONE_ID=<id from the stack output> \
#   DOMAIN_NAME=www.example.com.au ./deploy-cert.sh       # issues the cert
#   CERTIFICATE_ARN=<arn printed below> \
#   DOMAIN_NAME=www.example.com.au ./deploy.sh            # attaches the cert
#
# DNS validation usually completes in a few minutes once the validation
# CNAME is in the zone; this script waits for it. If you interrupt the
# wait, the certificate still exists - re-run this script to wait again.
# No real deploy has been run from this environment; see README.md.
set -euo pipefail

STACK_NAME="${CERT_STACK_NAME:-static-site-cert}"
DOMAIN_NAME="${DOMAIN_NAME:?DOMAIN_NAME is required (e.g. DOMAIN_NAME=www.example.com.au)}"
HOSTED_ZONE_ID="${HOSTED_ZONE_ID:?HOSTED_ZONE_ID is required (take it from the main stack HostedZoneId output)}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/cert.yaml"

command -v aws >/dev/null 2>&1 || { echo "aws CLI not found -- install AWS CLI v2 first." >&2; exit 1; }
[ -f "$TEMPLATE_FILE" ] || { echo "template not found: $TEMPLATE_FILE" >&2; exit 1; }

echo "== Validating cert template (us-east-1) =="
aws cloudformation validate-template \
  --template-body "file://${TEMPLATE_FILE}" \
  --region us-east-1 >/dev/null
echo "Template is valid."

echo "== Deploying cert stack ${STACK_NAME} (us-east-1) for ${DOMAIN_NAME} =="
aws cloudformation deploy \
  --stack-name "$STACK_NAME" \
  --template-file "$TEMPLATE_FILE" \
  --region us-east-1 \
  --parameter-overrides "DomainName=${DOMAIN_NAME}" "HostedZoneId=${HOSTED_ZONE_ID}" \
  --no-fail-on-empty-changeset

CERTIFICATE_ARN="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region us-east-1 \
  --query "Stacks[0].Outputs[?OutputKey=='CertificateArn'].OutputValue" \
  --output text)"

[ -n "$CERTIFICATE_ARN" ] && [ "$CERTIFICATE_ARN" != "None" ] || { echo "Could not read CertificateArn from stack outputs." >&2; exit 1; }

echo "== Waiting for ACM DNS validation (usually a few minutes) =="
aws acm wait certificate-validated \
  --certificate-arn "$CERTIFICATE_ARN" \
  --region us-east-1

echo "Certificate issued: ${CERTIFICATE_ARN}"
echo "Attach it to the site with:"
echo "  CERTIFICATE_ARN=${CERTIFICATE_ARN} DOMAIN_NAME=${DOMAIN_NAME} ./deploy.sh"
