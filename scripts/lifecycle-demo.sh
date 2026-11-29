#!/usr/bin/env bash
# Service-lifecycle demo (CCP 3.2 point 2): CREATE -> VERIFY -> UPDATE -> VERIFY -> DELETE -> VERIFY
# on throw-away resources, so you can show deletion without breaking the live app.
#   ./scripts/lifecycle-demo.sh
source "$(dirname "$0")/common.sh"
BUCKET="$(stack_output FilesBucketName)"; TOPIC="$(stack_output AlertsTopicArn)"
INSTANCE="$(stack_output Ec2InstanceId)"; ALARM="$STACK-lifecycle-demo-alarm"
step() { echo; echo -e "${c_cyan}---- $* ----${c_off}"; }

step "CloudWatch alarm: CREATE"
aws cloudwatch put-metric-alarm --alarm-name "$ALARM" --namespace AWS/EC2 --metric-name CPUUtilization \
  --dimensions "Name=InstanceId,Value=$INSTANCE" --statistic Average --period 300 --evaluation-periods 1 \
  --threshold 90 --comparison-operator GreaterThanThreshold --alarm-actions "$TOPIC"
step "CloudWatch alarm: VERIFY"
aws cloudwatch describe-alarms --alarm-names "$ALARM" --query 'MetricAlarms[].{Alarm:AlarmName,Threshold:Threshold,State:StateValue}' --output table
step "CloudWatch alarm: UPDATE threshold 90 -> 80"
aws cloudwatch put-metric-alarm --alarm-name "$ALARM" --namespace AWS/EC2 --metric-name CPUUtilization \
  --dimensions "Name=InstanceId,Value=$INSTANCE" --statistic Average --period 300 --evaluation-periods 1 \
  --threshold 80 --comparison-operator GreaterThanThreshold --alarm-actions "$TOPIC"
aws cloudwatch describe-alarms --alarm-names "$ALARM" --query 'MetricAlarms[].{Alarm:AlarmName,Threshold:Threshold}' --output table
step "CloudWatch alarm: DELETE"
aws cloudwatch delete-alarms --alarm-names "$ALARM"
aws cloudwatch describe-alarms --alarm-names "$ALARM" --query 'length(MetricAlarms)' --output text | sed 's/^/alarms with that name now: /'

step "S3 object: CREATE (version 1) and UPDATE (version 2)"
KEY="projects/lifecycle-demo/readme.txt"
echo "version 1 - $(date)" | aws s3 cp - "s3://$BUCKET/$KEY"
echo "version 2 - $(date)" | aws s3 cp - "s3://$BUCKET/$KEY"
step "S3 object: VERIFY (2 versions because versioning is enabled)"
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --query 'Versions[].{Key:Key,VersionId:VersionId,Latest:IsLatest,Size:Size}' --output table
step "S3 object: DELETE all versions"
for v in $(aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --query '[Versions,DeleteMarkers][][].VersionId' --output text); do
  [[ "$v" == "None" ]] || aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id "$v" >/dev/null
done
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --query 'length(Versions || `[]`)' --output text | sed 's/^/versions left: /'
ok "Lifecycle demo finished"
