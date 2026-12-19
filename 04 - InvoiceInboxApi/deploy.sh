#!/usr/bin/env bash
# Deploy the Invoice Inbox stack with SAM. Day 1: this script is written and
# reviewed, but the stack has NOT been deployed — there is no live endpoint.
#
# Usage:
#   INBOX_SECRET='<16+ chars>' ./deploy.sh [stack-name] [region]
set -euo pipefail

STACK_NAME="${1:-invoice-inbox-api}"
REGION="${2:-ap-southeast-2}"

if [[ -z "${INBOX_SECRET:-}" || ${#INBOX_SECRET} -lt 16 ]]; then
  echo "INBOX_SECRET must be set to at least 16 characters (it is never committed)." >&2
  exit 1
fi

cd "$(dirname "$0")"

sam validate --lint --region "$REGION"
sam build
sam deploy \
  --stack-name "$STACK_NAME" \
  --region "$REGION" \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides "InboxSecret=${INBOX_SECRET}" \
  --no-confirm-changeset \
  --no-fail-on-empty-changeset

echo "Deployed. API URL:"
aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" \
  --output text
