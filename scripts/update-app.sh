#!/usr/bin/env bash
# Push new backend/frontend code to the running EC2 instance without SSH
# (uploads the bundle to S3, then runs /usr/local/bin/cloudide-deploy via SSM Run Command).
#   ./scripts/update-app.sh
source "$(dirname "$0")/common.sh"

if [[ "${1:-}" != "--skip-upload" ]]; then
  BUNDLE="/tmp/${STACK}-app.zip"
  build_app_bundle "$BUNDLE"
  aws s3 cp "$BUNDLE" "s3://$ARTIFACT_BUCKET/app/app.zip" --only-show-errors
  ok "Bundle uploaded to s3://$ARTIFACT_BUCKET/app/app.zip"
fi

INSTANCE_ID="$(stack_output Ec2InstanceId)"
info "Running cloudide-deploy on $INSTANCE_ID via SSM..."
CMD_ID="$(aws ssm send-command --instance-ids "$INSTANCE_ID" --document-name AWS-RunShellScript \
  --comment "CloudIDE redeploy" --parameters 'commands=["/usr/local/bin/cloudide-deploy"]' \
  --query Command.CommandId --output text)"

for i in $(seq 1 40); do
  sleep 5
  STATUS="$(aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
    --query Status --output text 2>/dev/null || echo Pending)"
  case "$STATUS" in
    Success) ok "Redeployed"; aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
               --query StandardOutputContent --output text | tail -n 3
             DIST_ID="$(stack_output DistributionId)"
             if [[ -n "$DIST_ID" && "$DIST_ID" != "None" ]]; then
               aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" \
                 --query Invalidation.Id --output text >/dev/null && ok "CloudFront cache cleared (new code is live in about a minute)"
             fi
             exit 0 ;;
    Failed|Cancelled|TimedOut) aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
               --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -n 30
             die "Redeploy $STATUS" ;;
  esac
done
die "Timed out waiting for SSM command $CMD_ID"
