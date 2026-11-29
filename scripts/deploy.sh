#!/usr/bin/env bash
# =============================================================================
# CloudIDE - one-command deployment. Run in AWS CloudShell while signed in
# to your project (never as root):        ./scripts/deploy.sh
# Re-running it updates the stack and redeploys the app code.
# =============================================================================
source "$(dirname "$0")/common.sh"

info "Account $ACCOUNT_ID | Region $REGION | Stack $STACK"
info "Signed in as $CALLER_ARN"
if [[ "$CALLER_ARN" == *":root" ]]; then
  die "You are using the ROOT user. Sign in normally (Continue with Google / your project login) and run this again."
fi

[[ "${NOTIFY_EMAIL:-}" == *@* && "$NOTIFY_EMAIL" != "you@example.com" ]] || die "Set NOTIFY_EMAIL in config.env"
command -v zip >/dev/null || die "zip is not installed"

# ---- 1. Free-tier-eligible instance type for THIS account ----
ELIGIBLE="$(aws ec2 describe-instance-types --filters Name=free-tier-eligible,Values=true \
  --query 'InstanceTypes[].InstanceType' --output text 2>/dev/null || true)"
if grep -qw t3.micro <<<"$ELIGIBLE"; then INSTANCE_TYPE=t3.micro
elif grep -qw t2.micro <<<"$ELIGIBLE"; then INSTANCE_TYPE=t2.micro
else INSTANCE_TYPE=t3.micro; warn "Could not confirm a free-tier instance type; using t3.micro"; fi
ok "EC2 instance type: $INSTANCE_TYPE (free tier)"

# ---- 2. CloudFront origin-facing prefix list (lets the security group trust ONLY CloudFront) ----
PREFIX_LIST="$(aws ec2 describe-managed-prefix-lists \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text 2>/dev/null || true)"
[[ "$PREFIX_LIST" == "None" ]] && PREFIX_LIST=""
if [[ -n "$PREFIX_LIST" ]]; then ok "CloudFront prefix list: $PREFIX_LIST"
else warn "CloudFront prefix list not found - port 80 will be open to 0.0.0.0/0"; fi

# ---- 5. Private artifact bucket for the app bundle and Lambda code ----
if ! aws s3api head-bucket --bucket "$ARTIFACT_BUCKET" 2>/dev/null; then
  info "Creating artifact bucket s3://$ARTIFACT_BUCKET"
  if [[ "$REGION" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "$ARTIFACT_BUCKET" >/dev/null
  else
    aws s3api create-bucket --bucket "$ARTIFACT_BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "$ARTIFACT_BUCKET" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-tagging --bucket "$ARTIFACT_BUCKET" --tagging 'TagSet=[{Key=Project,Value=CloudIDE}]'
fi
ok "Artifact bucket ready"

# ---- 6. Upload the backend bundle ----
BUNDLE="/tmp/${STACK}-app.zip"
build_app_bundle "$BUNDLE"
aws s3 cp "$BUNDLE" "s3://$ARTIFACT_BUCKET/app/app.zip" --only-show-errors
ok "App bundle uploaded ($(du -h "$BUNDLE" | cut -f1))"

# ---- 7. Package Lambda code and deploy the CloudFormation stack ----
STATUS="$(stack_status)"
case "$STATUS" in
  ROLLBACK_COMPLETE|ROLLBACK_FAILED|CREATE_FAILED|DELETE_FAILED)
    warn "A previous deployment failed (stack status: $STATUS). Showing why, then deleting it so we can start fresh."
    show_failures
    aws cloudformation delete-stack --stack-name "$STACK"
    info "Deleting the failed stack (1-5 minutes)..."
    aws cloudformation wait stack-delete-complete --stack-name "$STACK" \
      || die "Could not delete the failed stack. Open CloudFormation > Stacks > $STACK > Delete, wait, then run this again."
    ok "Old failed stack deleted"
    ;;
  *_IN_PROGRESS)
    die "Stack is busy ($STATUS). Wait 5 minutes and run this again." ;;
esac
EXISTED=false; stack_exists && EXISTED=true
PACKAGED="/tmp/${STACK}-packaged.yaml"
aws cloudformation package --template-file infra/template.yaml --s3-bucket "$ARTIFACT_BUCKET" \
  --s3-prefix lambda --output-template-file "$PACKAGED" >/dev/null
ok "Lambda code packaged"

info "Deploying stack '$STACK' (first time takes ~10 minutes - CloudFront is the slow part)..."
aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file "$PACKAGED" \
  --capabilities CAPABILITY_NAMED_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    "GroupName=${GROUP_NAME:-CloudIDE-Group}" \
    "NotificationEmail=$NOTIFY_EMAIL" \
    "InstanceType=$INSTANCE_TYPE" \
    "CloudFrontPrefixListId=$PREFIX_LIST" \
    "ArtifactBucket=$ARTIFACT_BUCKET" \
    "CreateTeamRoles=${CREATE_TEAM_ROLES:-true}" \
    "BudgetAmount=${BUDGET_AMOUNT:-1}" \
  --tags Project=CloudIDE "Group=${GROUP_NAME:-CloudIDE-Group}" \
  || { show_failures; die "Stack deployment failed. Copy the table above and send it (or see README > Troubleshooting). Just run ./scripts/deploy.sh again after fixing - it cleans up automatically."; }
ok "Stack deployed"

# ---- 8. If this was an update, push the new code to the running instance ----
if $EXISTED; then
  info "Stack already existed - redeploying app code to EC2 through SSM"
  "$ROOT_DIR/scripts/update-app.sh" --skip-upload || warn "App redeploy failed - run ./scripts/update-app.sh"
fi

# ---- 9. Wait until the app answers through CloudFront ----
APP_URL="$(stack_output AppUrl)"
info "Waiting for $APP_URL/api/health (EC2 boot + npm install can take 3-5 minutes)..."
for i in $(seq 1 60); do
  if curl -fs --max-time 5 "$APP_URL/api/health" >/dev/null; then ok "App is healthy"; break; fi
  sleep 10
  [[ $i -eq 60 ]] && warn "App not healthy yet - check CloudWatch log group /cloudide/$STACK/ec2-app (bootstrap stream)"
done

cat <<EOF

=====================================================================
  CloudIDE deployed for: ${GROUP_NAME:-CloudIDE-Group}
=====================================================================
  Region .............. $REGION     Account: $ACCOUNT_ID
  LIVE URL ............ $APP_URL
  Run API ............. $(stack_output RunApiUrl)
  Dashboard ........... $(stack_output DashboardUrl)
  Switch to Developer . $(stack_output DeveloperRoleSwitchUrl)
  Switch to Auditor ... $(stack_output AuditorRoleSwitchUrl)
  Switch to Admin ..... $(stack_output AdminRoleSwitchUrl)

  NEXT:
   1. Open your email ($NOTIFY_EMAIL) and click "Confirm subscription" (SNS).
   2. Open the LIVE URL, create an account, create a project, save, run.
   3. Collect evidence:   ./scripts/evidence.sh
=====================================================================
EOF
