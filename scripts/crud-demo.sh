#!/usr/bin/env bash
# Application CRUD demo from the command line (an alternative to Postman).
# Signs in through Cognito, then Creates / Reads / Updates / Deletes a project through the
# LIVE URL and, after every step, shows the matching record straight from DynamoDB.
#   DEMO_EMAIL=me@gmail.com DEMO_PASSWORD='secret123' ./scripts/crud-demo.sh
source "$(dirname "$0")/common.sh"

EMAIL="${DEMO_EMAIL:?set DEMO_EMAIL}"; PASSWORD="${DEMO_PASSWORD:?set DEMO_PASSWORD}"
APP="$(stack_output AppUrl)"; CLIENT="$(stack_output UserPoolClientId)"
TABLE="$(stack_output ProjectsTableName)"; RUN_API="$(stack_output RunApiUrl)"
pause() { echo; read -r -p "   [Enter] for next step " _ || true; }
json() { python3 -c "import sys,json; print(json.load(sys.stdin)$1)"; }

info "Signing in to Cognito as $EMAIL"
if ! TOKEN="$(aws cognito-idp initiate-auth --client-id "$CLIENT" --auth-flow USER_PASSWORD_AUTH \
      --auth-parameters "USERNAME=$EMAIL,PASSWORD=$PASSWORD" --query AuthenticationResult.IdToken --output text 2>/dev/null)"; then
  info "User not found - signing up (Pre sign-up Lambda auto-confirms)"
  aws cognito-idp sign-up --client-id "$CLIENT" --username "$EMAIL" --password "$PASSWORD" \
    --user-attributes Name=email,Value="$EMAIL" Name=name,Value="CRUD Demo" >/dev/null
  TOKEN="$(aws cognito-idp initiate-auth --client-id "$CLIENT" --auth-flow USER_PASSWORD_AUTH \
      --auth-parameters "USERNAME=$EMAIL,PASSWORD=$PASSWORD" --query AuthenticationResult.IdToken --output text)"
fi
SUB="$(aws cognito-idp get-user --access-token "$(aws cognito-idp initiate-auth --client-id "$CLIENT" \
  --auth-flow USER_PASSWORD_AUTH --auth-parameters "USERNAME=$EMAIL,PASSWORD=$PASSWORD" \
  --query AuthenticationResult.AccessToken --output text)" --query "UserAttributes[?Name=='sub'].Value" --output text)"
ok "Signed in (Cognito sub $SUB)"
db() { echo "   --- DynamoDB record ---"; aws dynamodb get-item --table-name "$TABLE" \
  --key "{\"ownerId\":{\"S\":\"$SUB\"},\"projectId\":{\"S\":\"$1\"}}" \
  --query 'Item.{name:name.S,description:description.S,language:language.S,status:status.S,updatedAt:updatedAt.S}' --output table; }

echo; info "1) CREATE  POST $APP/api/projects"
CREATED="$(curl -s -X POST "$APP/api/projects" -H "X-Id-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"CRUD demo project","language":"python","description":"created from crud-demo.sh"}')"
echo "$CREATED"; PID="$(echo "$CREATED" | json "['projectId']")"; db "$PID"; pause

info "2) READ    GET $APP/api/projects/$PID"
curl -s "$APP/api/projects/$PID" -H "X-Id-Token: $TOKEN"; echo; db "$PID"; pause

info "3) UPDATE  PUT $APP/api/projects/$PID"
curl -s -X PUT "$APP/api/projects/$PID" -H "X-Id-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"CRUD demo project (updated)","status":"archived","description":"updated from crud-demo.sh"}'; echo; db "$PID"; pause

info "   bonus: S3 file save + Lambda run"
curl -s -X PUT "$APP/api/projects/$PID/files/main.py" -H "X-Id-Token: $TOKEN" --data-binary 'print("Hello from Lambda", sum(range(10)))'; echo
curl -s -X POST "$RUN_API/run/python" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"print(\"Hello from Lambda\", sum(range(10)))"}'; echo; pause

info "4) DELETE  DELETE $APP/api/projects/$PID"
curl -s -X DELETE "$APP/api/projects/$PID" -H "X-Id-Token: $TOKEN"; echo
echo "   --- DynamoDB record after delete (empty = deleted) ---"
aws dynamodb get-item --table-name "$TABLE" --key "{\"ownerId\":{\"S\":\"$SUB\"},\"projectId\":{\"S\":\"$PID\"}}" --output json
ok "CRUD demo complete"
