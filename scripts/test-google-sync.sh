#!/bin/bash
echo "=== Testing Google Workspace Sync ==="

echo "1. Sign in..."
. "$(dirname "$0")/lib/helios-sign-in.sh"
helios_sign_in "${HELIOS_EMAIL:-jack@obilabs.dev}" "${HELIOS_PASSWORD:-Password123!}" || exit 1


echo ""
echo "2. Triggering manual Google Workspace sync..."
SYNC_RESPONSE=$(helios_curl -X POST $HELIOS_API/api/v1/modules/google-workspace/sync \
  -H "Content-Type: application/json")

echo "$SYNC_RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$SYNC_RESPONSE"

echo ""
echo "3. Checking for manager relationships after sync..."
sleep 5
