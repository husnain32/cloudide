#!/usr/bin/env bash
# Collects "verify" evidence for every service (CLI output) into evidence/evidence-<time>.txt.
# Paste sections into the report or screenshot them next to the console views.
#   ./scripts/evidence.sh
source "$(dirname "$0")/common.sh"
stack_exists || die "Stack $STACK not found - deploy first"

mkdir -p evidence
OUT="evidence/evidence-$(date +%Y%m%d-%H%M%S).txt"
exec > >(tee "$OUT") 2>&1

section() { printf '\n\n############################################################################\n# %s\n############################################################################\n' "$*"; }
run() { printf '\n$ %s\n' "$*"; "$@" || echo "(command failed)"; }

TABLE="$(stack_output ProjectsTableName)"; BUCKET="$(stack_output FilesBucketName)"
INSTANCE="$(stack_output Ec2InstanceId)"; VPC="$(stack_output VpcId)"; SG="$(stack_output SecurityGroupId)"
POOL="$(stack_output UserPoolId)"; TOPIC="$(stack_output AlertsTopicArn)"; DIST="$(stack_output DistributionId)"
APP_URL="$(stack_output AppUrl)"; EC2_DNS="$(stack_output Ec2PublicDns)"
API_ID="$(stack_output RunApiUrl | sed -E 's#https://([^.]+)\..*#\1#')"

section "CloudIDE evidence | Group: ${GROUP_NAME:-} | Account: $ACCOUNT_ID | Region: $REGION | $(date -u)"
run aws sts get-caller-identity --output table
run aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].[StackName,StackStatus,CreationTime,LastUpdatedTime]' --output table

section "R1 IAM - roles (least privilege) and who is signed in"
run aws iam list-roles --query "Roles[?starts_with(RoleName,'$STACK-')].{Role:RoleName,Description:Description}" --output table
run aws iam get-role-policy --role-name "$STACK-ec2-app-role" --policy-name cloudide-app-least-privilege --output json
run aws iam get-role-policy --role-name "$STACK-runner-lambda-role" --policy-name write-own-logs-only --output json
run aws iam list-attached-role-policies --role-name "$STACK-AuditorRole" --query 'AttachedPolicies[].PolicyName' --output json
run aws iam get-role-policy --role-name "$STACK-DeveloperRole" --policy-name cloudide-developer --query 'PolicyDocument.Statement[].Sid' --output json
echo; echo "# Least-privilege test: switch into the Auditor role, then try to READ (allowed) and WRITE (must be denied)"
TABLE_FOR_TEST="$(stack_output ProjectsTableName)"
if CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::$ACCOUNT_ID:role/$STACK-AuditorRole" --role-session-name evidence \
      --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
  read -r AK SK ST <<<"$CREDS"
  echo "\$ (as AuditorRole) aws dynamodb describe-table ..."
  AWS_ACCESS_KEY_ID="$AK" AWS_SECRET_ACCESS_KEY="$SK" AWS_SESSION_TOKEN="$ST" \
    aws dynamodb describe-table --table-name "$TABLE_FOR_TEST" --query 'Table.TableStatus' --output text && echo "READ allowed"
  echo "\$ (as AuditorRole) aws dynamodb put-item ..."
  AWS_ACCESS_KEY_ID="$AK" AWS_SECRET_ACCESS_KEY="$SK" AWS_SESSION_TOKEN="$ST" \
    aws dynamodb put-item --table-name "$TABLE_FOR_TEST" --item '{"ownerId":{"S":"test"},"projectId":{"S":"test"}}' 2>&1 | tail -n 1 || true
  echo "(AccessDenied above = least privilege works)"
else
  echo "(could not assume AuditorRole from this session - show the role policies in the IAM console instead)"
fi

section "R2 EC2 - backend instance"
run aws ec2 describe-instances --instance-ids "$INSTANCE" --query 'Reservations[0].Instances[0].{Id:InstanceId,Type:InstanceType,State:State.Name,AZ:Placement.AvailabilityZone,PublicDns:PublicDnsName,Subnet:SubnetId,IMDSv2:MetadataOptions.HttpTokens,Role:IamInstanceProfile.Arn}' --output table
run curl -s --max-time 10 "$APP_URL/api/health"

section "R3 DynamoDB - projects table and items"
run aws dynamodb describe-table --table-name "$TABLE" --query 'Table.{Name:TableName,Status:TableStatus,Keys:KeySchema,RCU:ProvisionedThroughput.ReadCapacityUnits,WCU:ProvisionedThroughput.WriteCapacityUnits,Items:ItemCount,SSE:SSEDescription.Status}' --output json
run aws dynamodb scan --table-name "$TABLE" --max-items 10 --query 'Items[].{name:name.S,language:language.S,status:status.S,owner:ownerEmail.S,updatedAt:updatedAt.S}' --output table

section "R4 S3 - project files bucket"
run aws s3api get-bucket-versioning --bucket "$BUCKET"
run aws s3api get-public-access-block --bucket "$BUCKET"
run aws s3api get-bucket-encryption --bucket "$BUCKET" --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault'
run aws s3 ls "s3://$BUCKET/projects/" --recursive --human-readable

section "R5 VPC - network and firewall"
run aws ec2 describe-vpcs --vpc-ids "$VPC" --query 'Vpcs[0].{VpcId:VpcId,Cidr:CidrBlock,State:State}' --output table
run aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" --query 'Subnets[].{Subnet:SubnetId,Cidr:CidrBlock,AZ:AvailabilityZone,PublicIP:MapPublicIpOnLaunch}' --output table
run aws ec2 describe-route-tables --filters "Name=vpc-id,Values=$VPC" --query 'RouteTables[].Routes[].{Dest:DestinationCidrBlock,Target:GatewayId}' --output table
run aws ec2 describe-security-groups --group-ids "$SG" --query 'SecurityGroups[0].{Inbound:IpPermissions[].{Port:FromPort,From:[IpRanges[].CidrIp,PrefixListIds[].PrefixListId][]},Outbound:IpPermissionsEgress[].{Port:FromPort,To:IpRanges[].CidrIp}}' --output json
echo; echo "# Firewall test: direct access to EC2 port 80 must FAIL (only CloudFront is allowed), SSH port 22 is closed:"
run curl -s -o /dev/null -w "direct EC2 HTTP status: %{http_code}\n" --max-time 6 "http://$EC2_DNS/api/health"
run curl -s -o /dev/null -w "via CloudFront HTTPS status: %{http_code}\n" --max-time 10 "$APP_URL/api/health"

section "R6 CloudWatch - logs, metrics, alarms, dashboard"
run aws logs describe-log-groups --log-group-name-prefix "/cloudide/$STACK" --query 'logGroups[].{Name:logGroupName,RetentionDays:retentionInDays,Bytes:storedBytes}' --output table
run aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/$STACK" --query 'logGroups[].{Name:logGroupName,RetentionDays:retentionInDays}' --output table
run aws logs filter-log-events --log-group-name "/cloudide/$STACK/ec2-app" --filter-pattern '{ $.msg = "project_*" }' --max-items 5 --query 'events[].message' --output text
run aws cloudwatch describe-alarms --alarm-name-prefix "$STACK-" --query 'MetricAlarms[].{Alarm:AlarmName,State:StateValue,Metric:MetricName,Threshold:Threshold}' --output table
run aws cloudwatch list-metrics --namespace CloudIDE --query 'Metrics[].MetricName' --output json
run aws cloudwatch list-dashboards --dashboard-name-prefix "$STACK" --query 'DashboardEntries[].DashboardName' --output json

section "R7 Budgets - cost control"
run aws budgets describe-budgets --account-id "$ACCOUNT_ID" --query 'Budgets[].{Name:BudgetName,Limit:BudgetLimit.Amount,Unit:BudgetLimit.Unit,ActualSpend:CalculatedSpend.ActualSpend.Amount,Forecast:CalculatedSpend.ForecastedSpend.Amount}' --output table
run aws budgets describe-notifications-for-budget --account-id "$ACCOUNT_ID" --budget-name "$STACK-monthly-budget" --output table
run aws freetier get-free-tier-usage --region us-east-1 --max-results 10 --query 'freeTierUsages[].{Service:service,Usage:usageType,Actual:actualUsageAmount,Limit:limit}' --output table

section "R8 Lambda - functions"
run aws lambda list-functions --query "Functions[?starts_with(FunctionName,'$STACK-')].{Name:FunctionName,Runtime:Runtime,MemoryMB:MemorySize,TimeoutS:Timeout,Role:Role}" --output table
run aws lambda get-policy --function-name "$STACK-run-python" --query Policy --output text

section "O1 API Gateway - HTTP API, routes, JWT authorizer, throttling"
run aws apigatewayv2 get-api --api-id "$API_ID" --query '{Name:Name,Endpoint:ApiEndpoint,Protocol:ProtocolType,Cors:CorsConfiguration.AllowOrigins}' --output json
run aws apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].{Route:RouteKey,Auth:AuthorizationType}' --output table
run aws apigatewayv2 get-authorizers --api-id "$API_ID" --query 'Items[].{Name:Name,Type:AuthorizerType,Issuer:JwtConfiguration.Issuer}' --output table
run aws apigatewayv2 get-stage --api-id "$API_ID" --stage-name '$default' --query '{Burst:DefaultRouteSettings.ThrottlingBurstLimit,Rate:DefaultRouteSettings.ThrottlingRateLimit,AccessLogs:AccessLogSettings.DestinationArn}' --output json
echo; echo "# Calling the run API WITHOUT a token must return 401 (authorizer works):"
run curl -s -o /dev/null -w "status without token: %{http_code}\n" -X POST "$(stack_output RunApiUrl)/run/python" -d '{"code":"print(1)"}'

section "O2 SNS - notifications"
run aws sns get-topic-attributes --topic-arn "$TOPIC" --query 'Attributes.{Name:DisplayName,Confirmed:SubscriptionsConfirmed,Pending:SubscriptionsPending}' --output table
run aws sns list-subscriptions-by-topic --topic-arn "$TOPIC" --query 'Subscriptions[].{Protocol:Protocol,Endpoint:Endpoint,Arn:SubscriptionArn}' --output table

section "O3 CloudFront - CDN / HTTPS URL"
run aws cloudfront get-distribution --id "$DIST" --query 'Distribution.{Id:Id,Status:Status,Domain:DomainName,Origin:DistributionConfig.Origins.Items[0].DomainName,ViewerPolicy:DistributionConfig.DefaultCacheBehavior.ViewerProtocolPolicy,PriceClass:DistributionConfig.PriceClass}' --output table
run curl -sI --max-time 10 "$APP_URL/static/styles.css"

section "O4 Cognito - user pool and users"
run aws cognito-idp describe-user-pool --user-pool-id "$POOL" --query 'UserPool.{Name:Name,Tier:UserPoolTier,Users:EstimatedNumberOfUsers,PreSignUp:LambdaConfig.PreSignUp,MinPasswordLength:Policies.PasswordPolicy.MinimumLength}' --output json
run aws cognito-idp list-users --user-pool-id "$POOL" --query 'Users[].{Email:Attributes[?Name==`email`]|[0].Value,Status:UserStatus,Created:UserCreateDate}' --output table

echo; ok "Evidence saved to $OUT"
