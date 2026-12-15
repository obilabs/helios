#!/bin/bash
echo "=== Testing Security Events API ==="

echo "1. Sign in..."
. "$(dirname "$0")/lib/helios-sign-in.sh"
helios_sign_in "${HELIOS_EMAIL:-jack@obilabs.dev}" "${HELIOS_PASSWORD:-Password123!}" || exit 1


echo ""
echo "2. Testing /api/v1/organization/security-events..."
helios_curl $HELIOS_API/api/v1/organization/security-events | head -10
