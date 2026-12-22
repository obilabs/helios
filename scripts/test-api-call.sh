#!/bin/bash

# Sign in (session cookie)
echo "Signing in..."
. "$(dirname "$0")/lib/helios-sign-in.sh"
helios_sign_in "${HELIOS_EMAIL:-testproxy@obilabs.dev}" "${HELIOS_PASSWORD:-password123}" || exit 1


# Test API call with status=all, person_type=staff
echo ""
echo "=== Test 1: status=all, person_type=staff ==="
helios_curl -X GET "$HELIOS_API/api/v1/organization/users?status=all&person_type=staff" | head -100

echo ""
echo ""
echo "=== Test 2: status=active, person_type=staff ==="
helios_curl -X GET "$HELIOS_API/api/v1/organization/users?status=active&person_type=staff" | head -100
