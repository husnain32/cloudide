#!/usr/bin/env bash
# Shared helpers for the CloudIDE scripts (sourced, not run directly).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f config.env ]]; then
  echo "config.env not found. Run:  cp config.example.env config.env  and edit it first." >&2
  exit 1
fi
# shellcheck disable=SC1091
source config.env

STACK="${STACK_NAME:-cloudide}"
GROUP_NAME="$(printf '%s' "${GROUP_NAME:-CloudIDE-Group}" | tr -cd 'A-Za-z0-9 _.:/=+@-' | cut -c1-80)"
if [[ ! "$STACK" =~ ^[a-z][a-z0-9-]{2,30}$ ]]; then
  echo "STACK_NAME must be 3-31 chars: lowercase letters, digits, dashes (got '$STACK')." >&2
  exit 1
fi

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}"
if [[ -z "$REGION" ]]; then
  echo "No AWS region set. Run: export AWS_REGION=ap-southeast-2   (your project Region)" >&2
  exit 1
fi
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION" AWS_PAGER=""

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_ARN="$(aws sts get-caller-identity --query Arn --output text)"
ARTIFACT_BUCKET="${STACK}-artifacts-${ACCOUNT_ID}-${REGION}"

c_green='\033[0;32m'; c_yellow='\033[1;33m'; c_red='\033[0;31m'; c_cyan='\033[0;36m'; c_off='\033[0m'
info() { echo -e "${c_cyan}==>${c_off} $*"; }
ok()   { echo -e "${c_green}✔${c_off} $*"; }
warn() { echo -e "${c_yellow}!${c_off} $*"; }
die()  { echo -e "${c_red}✘ $*${c_off}" >&2; exit 1; }

stack_output() {
  aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

stack_status() {
  aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE
}

show_failures() {
  echo
  echo -e "${c_red}Why it failed (first errors are the real cause):${c_off}"
  aws cloudformation describe-stack-events --stack-name "$STACK" \
    --query "reverse(StackEvents[?contains(ResourceStatus,'FAILED') && ResourceStatusReason!='Resource creation cancelled'].{Resource:LogicalResourceId,Type:ResourceType,Reason:ResourceStatusReason})" \
    --output table 2>/dev/null | head -n 40 || echo "(could not read stack events)"
}

stack_exists() {
  aws cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1
}

build_app_bundle() {
  local out="$1"
  rm -f "$out"
  (cd "$ROOT_DIR/backend" && zip -qr "$out" server.js package.json package-lock.json lib public)
}
