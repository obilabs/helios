#!/bin/bash
# Test the dashboard API endpoints

echo "=== Testing Dashboard API ==="
echo ""

echo "1. Sign in..."
. "$(dirname "$0")/lib/helios-sign-in.sh"
helios_sign_in "${HELIOS_EMAIL:-jack@obilabs.dev}" "${HELIOS_PASSWORD:-Password123!}" || exit 1

echo ""

echo "2. Testing /api/v1/dashboard/widgets endpoint..."
WIDGETS_RESPONSE=$(helios_curl $HELIOS_API/api/v1/dashboard/widgets)

echo "$WIDGETS_RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$WIDGETS_RESPONSE"
echo ""

echo "3. Testing /api/v1/dashboard/stats endpoint..."
STATS_RESPONSE=$(helios_curl $HELIOS_API/api/v1/dashboard/stats)

echo "$STATS_RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$STATS_RESPONSE"
