#!/usr/bin/env bash
# Deploy the AWS WAF web ACL for the static site distribution (Day 4).
#
# A web ACL that protects CloudFront (Scope: CLOUDFRONT) must be created
# in us-east-1, and a CloudFormation stack is single-region, so the web ACL
# lives in this small separate stack, deployed here in us-east-1 -- the
# same pattern as the ACM certificate (deploy-cert.sh). The main stack
# stays in ap-southeast-2 and only receives the web ACL ARN:
#
#   ./deploy-waf.sh                                  # creates the web ACL
#   WAF_WEB_ACL_ARN=<arn printed below> ./deploy.sh  # attaches it
#
# WAF is not free: under the pricing checked 13 Dec 2026 it is about
# US$5/month for the web ACL + US$1/month per rule or managed rule group
# (this template has three) + US$0.60 per million requests inspected, so
# roughly US$8/month at small-site traffic. See README.md, Cost. Delete
# the stack to stop the charge:
#   aws cloudformation delete-stack --stack-name static-site-waf \
#     --region us-east-1
# (Detach it from the distribution first by re-running ./deploy.sh with
# WAF_WEB_ACL_ARN empty.)
#
# Optional: RATE_LIMIT_PER_5_MINUTES overrides the per-IP rate limit
# (default 2000 requests per IP per 5 minutes).
# No real deploy has been run from this environment; see README.md.
set -euo pipefail

STACK_NAME="${WAF_STACK_NAME:-static-site-waf}"
RATE_LIMIT_PER_5_MINUTES="${RATE_LIMIT_PER_5_MINUTES:-2000}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/waf.yaml"

command -v aws >/dev/null 2>&1 || { echo "aws CLI not found -- install AWS CLI v2 first." >&2; exit 1; }
[ -f "$TEMPLATE_FILE" ] || { echo "template not found: $TEMPLATE_FILE" >&2; exit 1; }

echo "== Validating WAF template (us-east-1) =="
aws cloudformation validate-template \
  --template-body "file://${TEMPLATE_FILE}" \
  --region us-east-1 >/dev/null
echo "Template is valid."

echo "== Deploying WAF stack ${STACK_NAME} (us-east-1, CloudFront scope) =="
aws cloudformation deploy \
  --stack-name "$STACK_NAME" \
  --template-file "$TEMPLATE_FILE" \
  --region us-east-1 \
  --parameter-overrides "RateLimitPer5Minutes=${RATE_LIMIT_PER_5_MINUTES}" \
  --no-fail-on-empty-changeset

WEB_ACL_ARN="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region us-east-1 \
  --query "Stacks[0].Outputs[?OutputKey=='WebAclArn'].OutputValue" \
  --output text)"

[ -n "$WEB_ACL_ARN" ] && [ "$WEB_ACL_ARN" != "None" ] || { echo "Could not read WebAclArn from stack outputs." >&2; exit 1; }

echo "Web ACL created: ${WEB_ACL_ARN}"
echo "Attach it to the distribution with:"
echo "  WAF_WEB_ACL_ARN=${WEB_ACL_ARN} ./deploy.sh"
