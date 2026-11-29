#!/usr/bin/env bash
# FULL CLEAN-UP - run ONLY after the viva. Deletes every resource so nothing keeps billing.
#   ./scripts/destroy.sh
source "$(dirname "$0")/common.sh"

warn "This permanently deletes stack '$STACK', all project data, files, users and the artifact bucket."
read -r -p "Type the stack name ($STACK) to confirm: " answer
[[ "$answer" == "$STACK" ]] || die "Cancelled"

empty_bucket() {
  local b="$1"
  aws s3api head-bucket --bucket "$b" 2>/dev/null || return 0
  info "Emptying s3://$b (all versions)"
  while true; do
    local batch
    batch="$(aws s3api list-object-versions --bucket "$b" --max-items 500 --output json \
      --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}}')"
    local n
    n="$(python3 -c 'import sys,json; d=json.load(sys.stdin); print(len([o for o in (d.get("Objects") or []) if o]))' <<<"$batch")"
    [[ "$n" == "0" ]] && break
    aws s3api delete-objects --bucket "$b" --delete "$batch" >/dev/null
  done
}

if stack_exists; then
  empty_bucket "$(stack_output FilesBucketName)"
  info "Deleting stack $STACK (CloudFront makes this take ~10 minutes)..."
  aws cloudformation delete-stack --stack-name "$STACK"
  aws cloudformation wait stack-delete-complete --stack-name "$STACK" || die "Stack delete failed - check CloudFormation > Events"
  ok "Stack deleted"
else
  warn "Stack $STACK not found"
fi

empty_bucket "$ARTIFACT_BUCKET"
aws s3api delete-bucket --bucket "$ARTIFACT_BUCKET" 2>/dev/null && ok "Artifact bucket deleted" || true
rm -f "$HOME/.${STACK}-initial-password"

cat <<EOF

Clean-up complete. Please also check by hand (screenshot for the report):
  - EC2 > Instances, Volumes, Elastic IPs: nothing left from CloudIDE
  - Billing > Bills: no unexpected charges
EOF
