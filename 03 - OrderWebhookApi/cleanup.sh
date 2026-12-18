#!/usr/bin/env bash
# Remove the order webhook API stack — dry-run by default.
#
# Deleting the stack deletes the DynamoDB table and every order in
# it (point-in-time recovery goes with the table), both SQS queues
# including anything in the DLQ, the API, both Lambda functions, the
# alarms, the dashboard and the API access-log group. Export anything
# the shop must keep first; there is no undo.
#
#   ./cleanup.sh                      # print the plan, change nothing
#   ./cleanup.sh --execute --yes      # actually delete the stack
#   STACK_NAME=order-webhook-dev AWS_REGION=ap-southeast-2 \
#     ./cleanup.sh --execute --yes
#
# Not removed (check by hand afterwards): the SAM deployment bucket
# and its artifacts, the Lambda functions' own CloudWatch log groups
# (/aws/lambda/<function> — created by Lambda, not by the stack), and
# any SNS email subscription confirmation. The script prints the
# commands to inspect those; it never deletes resources it does not
# own.
set -euo pipefail

STACK_NAME="${STACK_NAME:-order-webhook-api}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
EXECUTE=0
CONFIRMED=0

for arg in "$@"; do
  case "$arg" in
    --execute) EXECUTE=1 ;;
    --yes) CONFIRMED=1 ;;
    *)
      echo "error: unknown argument '$arg' (expected --execute and/or --yes)" >&2
      exit 1
      ;;
  esac
done

echo "Stack:  $STACK_NAME"
echo "Region: $AWS_REGION"
echo
echo "Deleting this stack removes:"
echo "  - DynamoDB orders table AND every order in it (PITR included)"
echo "  - API Gateway HTTP API and its access-log group"
echo "  - CreateOrder + KitchenNotify Lambda functions"
echo "  - SQS kitchen queue and dead-letter queue (messages included)"
echo "  - 8 CloudWatch alarms, dashboard, log metric filters, SNS topic"
echo
echo "Left behind to check by hand: SAM deployment bucket/artifacts,"
echo "/aws/lambda/* log groups for the two functions."

if [ "$EXECUTE" -ne 1 ]; then
  echo
  echo "Dry run: nothing deleted. Re-run with --execute --yes to delete."
  exit 0
fi

if [ "$CONFIRMED" -ne 1 ]; then
  echo "error: --execute also requires --yes (this deletes the orders table)." >&2
  exit 1
fi

if ! command -v aws >/dev/null 2>&1; then
  echo "error: AWS CLI v2 not found. Install it, then re-run." >&2
  exit 1
fi

# Fail clearly if the stack is not there, instead of reporting a
# successful cleanup of nothing.
if ! aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --query 'Stacks[0].StackStatus' \
  --output text >/dev/null 2>&1; then
  echo "error: stack '$STACK_NAME' not found in $AWS_REGION — nothing to delete." >&2
  echo "Check STACK_NAME/AWS_REGION match the deploy (see deploy.sh defaults)." >&2
  exit 1
fi

echo
echo "Deleting stack '$STACK_NAME' in $AWS_REGION..."
aws cloudformation delete-stack \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION"

echo "Waiting for deletion to complete..."
aws cloudformation wait stack-delete-complete \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION"

echo "Stack deleted. Verify nothing is left billing:"
echo "  aws cloudformation describe-stacks --stack-name $STACK_NAME --region $AWS_REGION"
echo "    (expect a 'does not exist' error)"
echo "  aws logs describe-log-groups --log-group-name-prefix /aws/lambda/ --region $AWS_REGION"
echo "    (delete the two order-webhook function log groups by hand if present)"
echo "  aws s3 ls   # SAM deployment bucket: empty and delete by hand if unused"
