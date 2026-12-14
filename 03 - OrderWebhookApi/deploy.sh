#!/usr/bin/env bash
# Deploy the order webhook API (Day 1: POST /orders -> Lambda -> DynamoDB).
#
# Needs: AWS SAM CLI + AWS CLI v2 with configured credentials, and the
# webhook secret in the environment. The secret is passed as a NoEcho
# CloudFormation parameter; it is never written to a file in this repo.
#
#   WEBHOOK_SECRET='...' ./deploy.sh
#   STACK_NAME=order-webhook-dev STAGE_NAME=dev AWS_REGION=ap-southeast-2 \
#     WEBHOOK_SECRET='...' ./deploy.sh
set -euo pipefail

STACK_NAME="${STACK_NAME:-order-webhook-api}"
STAGE_NAME="${STAGE_NAME:-prod}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"

if ! command -v sam >/dev/null 2>&1; then
  echo "error: AWS SAM CLI not found. Install it, then re-run." >&2
  exit 1
fi

if [ -z "${WEBHOOK_SECRET:-}" ] || [ "${#WEBHOOK_SECRET}" -lt 16 ]; then
  echo "error: set WEBHOOK_SECRET to at least 16 characters (the POS sends it as x-webhook-secret)." >&2
  exit 1
fi

cd "$(dirname "$0")"

echo "Validating template..."
sam validate --template-file template.yaml --region "$AWS_REGION"

echo "Deploying stack '$STACK_NAME' (stage '$STAGE_NAME') to $AWS_REGION..."
sam deploy \
  --template-file template.yaml \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides "WebhookSecret=$WEBHOOK_SECRET" "StageName=$STAGE_NAME" \
  --no-confirm-changeset \
  --no-fail-on-empty-changeset

echo "Outputs:"
aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --query 'Stacks[0].Outputs[].{Key:OutputKey,Value:OutputValue}' \
  --output table
