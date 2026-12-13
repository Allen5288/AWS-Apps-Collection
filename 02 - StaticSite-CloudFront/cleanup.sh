#!/usr/bin/env bash
# Remove everything this case created (Day 5): all three stacks and both
# buckets, in the only order that works.
#
# Why the order matters:
#   1. Detach first. ACM will not delete a certificate that a CloudFront
#      distribution is still using, and WAF will not delete a web ACL that
#      is still associated with one. So if either is attached, the main
#      stack is updated with CertificateArn and WafWebAclArn cleared
#      (every other parameter keeps its previous value). Clearing the
#      certificate also removes the distribution alias, because the
#      template only sets Aliases when domain + certificate are both set.
#   2. Delete the us-east-1 stacks (certificate, then WAF). The cert stack
#      owns the ACM DNS validation records in the hosted zone; a Route 53
#      hosted zone cannot be deleted while records other than NS/SOA
#      remain, so those records must go before the main stack tries to
#      delete a zone it created.
#   3. Empty both buckets. CloudFormation cannot delete a non-empty
#      bucket, and `aws s3 rm --recursive` is not enough for the site
#      bucket: versioning is on, so rm only adds delete markers and every
#      old version stays. This script deletes every object version and
#      delete marker, and aborts incomplete multipart uploads.
#   4. Delete the main stack (distribution, OAC, both buckets, and the
#      hosted zone + alias record if this stack created the zone).
#
# What this script deliberately does NOT delete:
#   - A pre-existing hosted zone passed in as HostedZoneId. The stack does
#     not own it, so only the alias record goes; the zone (US$0.50/month)
#     stays until its owner deletes it.
#   - The domain registration itself, or DNS delegation at the registrar.
#
# Safety: with no flag this is a dry run -- it reads the stacks and prints
# the plan, and makes no changes. Pass --yes to actually delete. There is
# no undo: emptying the buckets destroys every version of the site files
# and the access logs.
#
# Late log delivery can drop new objects into the log bucket after step 3
# and make step 4 fail with a non-empty bucket. That is expected, not
# corruption: just run the script again -- it skips stacks that are
# already gone and empties whatever arrived in the meantime.
#
# Needs: AWS CLI v2 with credentials that can manage the stacks, plus
# python3 (used only to build the delete-objects JSON safely).
# Never put keys in this repo.
# No real deploy or cleanup has been run from this environment; see README.md.
set -euo pipefail

STACK_NAME="${STACK_NAME:-static-site-cloudfront}"
CERT_STACK_NAME="${CERT_STACK_NAME:-static-site-cert}"
WAF_STACK_NAME="${WAF_STACK_NAME:-static-site-waf}"
REGION="${AWS_REGION:-ap-southeast-2}"
ASSUME_YES=false

while [ $# -gt 0 ]; do
  case "$1" in
    --yes) ASSUME_YES=true; shift ;;
    --help|-h)
      sed -n '2,/^set -euo/p' "$0" | sed 's/^# //; s/^#$//; /^set -euo/d'
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 1
      ;;
  esac
done

command -v aws >/dev/null 2>&1 || { echo "aws CLI not found -- install AWS CLI v2 first." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "python3 not found -- it is needed to build the delete-objects JSON." >&2; exit 1; }

# A stack is "missing" only when CloudFormation says so. Any other error
# (credentials, throttling, wrong region) must stop the script, not be
# mistaken for "already deleted".
stack_exists() {
  local name="$1" region="$2" err
  if err="$(aws cloudformation describe-stacks --stack-name "$name" --region "$region" 2>&1 >/dev/null)"; then
    return 0
  fi
  case "$err" in
    *"does not exist"*) return 1 ;;
    *)
      echo "Could not check stack ${name} (${region}): ${err}" >&2
      exit 1
      ;;
  esac
}

stack_output() {
  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" \
    --output text
}

stack_parameter() {
  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" --region "$REGION" \
    --query "Stacks[0].Parameters[?ParameterKey=='$1'].ParameterValue" \
    --output text
}

# Delete every version + delete marker in a bucket, a page at a time.
# Each pass re-lists from the start, so no pagination markers are needed.
# 500 versions + 500 markers stays inside the 1,000-object delete-objects limit.
# deleted keys simply stop appearing. Keys are read as tab-separated
# text, which is safe for this case (site paths and log file names never
# contain tabs or newlines).
empty_bucket() {
  local bucket="$1" tsv count
  echo "Emptying s3://${bucket} (all versions and delete markers)..."
  while true; do
    tsv="$(
      aws s3api list-object-versions --bucket "$bucket" --max-keys 500 \
        --region "$REGION" \
        --query 'Versions[].[Key,VersionId]' --output text
      aws s3api list-object-versions --bucket "$bucket" --max-keys 500 \
        --region "$REGION" \
        --query 'DeleteMarkers[].[Key,VersionId]' --output text
    )"
    # The CLI prints "None" for an empty result list in text mode.
    tsv="$(printf '%s\n' "$tsv" | grep -v -e '^None$' -e '^$' || true)"
    [ -n "$tsv" ] || break
    count="$(printf '%s\n' "$tsv" | wc -l | tr -d ' ')"
    printf '%s\n' "$tsv" | python3 -c '
import json, sys
objects = []
for line in sys.stdin:
    key, _, version = line.rstrip("\n").partition("\t")
    if key:
        objects.append({"Key": key, "VersionId": version})
json.dump({"Objects": objects, "Quiet": True}, sys.stdout)
' > "${TMPDIR:-/tmp}/static-site-delete-objects.json"
    aws s3api delete-objects --bucket "$bucket" --region "$REGION" \
      --delete "file://${TMPDIR:-/tmp}/static-site-delete-objects.json" >/dev/null
    echo "  deleted ${count} object version(s)/marker(s)"
  done
  # Incomplete multipart uploads also block bucket deletion.
  local uploads key upload_id
  uploads="$(aws s3api list-multipart-uploads --bucket "$bucket" \
    --region "$REGION" --query 'Uploads[].[Key,UploadId]' --output text)"
  if [ -n "$uploads" ] && [ "$uploads" != "None" ]; then
    while IFS="$(printf '\t')" read -r key upload_id; do
      [ -n "$key" ] || continue
      aws s3api abort-multipart-upload --bucket "$bucket" \
        --key "$key" --upload-id "$upload_id" --region "$REGION"
      echo "  aborted incomplete multipart upload: ${key}"
    done <<EOF
$uploads
EOF
  fi
}

delete_stack() {
  local name="$1" region="$2"
  if stack_exists "$name" "$region"; then
    echo "Deleting stack ${name} (${region})..."
    aws cloudformation delete-stack --stack-name "$name" --region "$region"
    aws cloudformation wait stack-delete-complete \
      --stack-name "$name" --region "$region"
    echo "Stack ${name} deleted."
  else
    echo "Stack ${name} (${region}) does not exist -- skipping."
  fi
}

MAIN_EXISTS=false
CERT_EXISTS=false
WAF_EXISTS=false
stack_exists "$STACK_NAME" "$REGION" && MAIN_EXISTS=true
stack_exists "$CERT_STACK_NAME" "us-east-1" && CERT_EXISTS=true
stack_exists "$WAF_STACK_NAME" "us-east-1" && WAF_EXISTS=true

BUCKET=""
LOG_BUCKET=""
CERTIFICATE_ARN=""
ATTACHED_WAF_ARN=""
if [ "$MAIN_EXISTS" = true ]; then
  BUCKET="$(stack_output BucketName)"
  LOG_BUCKET="$(stack_output LogBucketName)"
  CERTIFICATE_ARN="$(stack_parameter CertificateArn)"
  ATTACHED_WAF_ARN="$(stack_parameter WafWebAclArn)"
  [ "$BUCKET" = "None" ] && BUCKET=""
  [ "$LOG_BUCKET" = "None" ] && LOG_BUCKET=""
  [ "$CERTIFICATE_ARN" = "None" ] && CERTIFICATE_ARN=""
  [ "$ATTACHED_WAF_ARN" = "None" ] && ATTACHED_WAF_ARN=""
fi

echo "Cleanup plan:"
if [ "$MAIN_EXISTS" = true ]; then
  if [ -n "$CERTIFICATE_ARN" ] || [ -n "$ATTACHED_WAF_ARN" ]; then
    echo "  1. Detach certificate/WAF from stack ${STACK_NAME} (${REGION}) by clearing those parameters."
  else
    echo "  1. Nothing attached to detach (no certificate or WAF on ${STACK_NAME})."
  fi
else
  echo "  1. Main stack ${STACK_NAME} (${REGION}) does not exist -- bucket names are unknown,"
  echo "     so any buckets left behind must be emptied and deleted by hand."
fi
echo "  2. Delete cert stack ${CERT_STACK_NAME} (us-east-1)$([ "$CERT_EXISTS" = true ] || echo ' -- not present, will skip')."
echo "  3. Delete WAF stack ${WAF_STACK_NAME} (us-east-1)$([ "$WAF_EXISTS" = true ] || echo ' -- not present, will skip')."
if [ -n "$BUCKET" ]; then
  echo "  4. Empty s3://${BUCKET} and s3://${LOG_BUCKET} (every version + delete marker)."
fi
echo "  5. Delete main stack ${STACK_NAME} (${REGION})."
echo "A pre-existing hosted zone and the domain registration are NOT deleted."

if [ "$ASSUME_YES" != true ]; then
  echo ""
  echo "Dry run only -- nothing was changed. Re-run with --yes to delete."
  exit 0
fi

# 1. Detach certificate + WAF from the distribution.
if [ "$MAIN_EXISTS" = true ] && { [ -n "$CERTIFICATE_ARN" ] || [ -n "$ATTACHED_WAF_ARN" ]; }; then
  echo "== Detaching certificate/WAF from ${STACK_NAME} =="
  UPDATE_OUTPUT=""
  if ! UPDATE_OUTPUT="$(aws cloudformation update-stack \
      --stack-name "$STACK_NAME" --region "$REGION" \
      --use-previous-template \
      --parameters \
        ParameterKey=BucketPrefix,UsePreviousValue=true \
        ParameterKey=DomainName,UsePreviousValue=true \
        ParameterKey=CertificateArn,ParameterValue= \
        ParameterKey=HostedZoneId,UsePreviousValue=true \
        ParameterKey=PriceClass,UsePreviousValue=true \
        ParameterKey=WafWebAclArn,ParameterValue= \
        ParameterKey=LogRetentionDays,UsePreviousValue=true 2>&1)"; then
    case "$UPDATE_OUTPUT" in
      *"No updates are to be performed"*) echo "Nothing to detach." ;;
      *)
        echo "Detach update failed: ${UPDATE_OUTPUT}" >&2
        exit 1
        ;;
    esac
  else
    aws cloudformation wait stack-update-complete \
      --stack-name "$STACK_NAME" --region "$REGION"
    echo "Detached. (CloudFront changes can take a few minutes to propagate;"
    echo "if a delete below still says 'in use', wait and re-run this script.)"
  fi
fi

# 2 + 3. The us-east-1 stacks, certificate first (its DNS validation
# records must leave the hosted zone before the main stack deletes it).
delete_stack "$CERT_STACK_NAME" "us-east-1"
delete_stack "$WAF_STACK_NAME" "us-east-1"

# 4. Empty both buckets, every version.
if [ -n "$BUCKET" ]; then
  empty_bucket "$BUCKET"
fi
if [ -n "$LOG_BUCKET" ]; then
  empty_bucket "$LOG_BUCKET"
fi

# 5. The main stack.
delete_stack "$STACK_NAME" "$REGION"

echo "Cleanup done. Verify nothing is left billing:"
echo "  aws cloudformation list-stacks --region ${REGION} --stack-status-filter DELETE_COMPLETE"
echo "  aws cloudformation list-stacks --region us-east-1 --stack-status-filter DELETE_COMPLETE"
echo "Then check the bill the next day: a leftover hosted zone or WAF web"
echo "ACL is the usual reason a 'deleted' site still costs money."
