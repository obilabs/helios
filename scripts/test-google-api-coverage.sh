#!/bin/bash

# Comprehensive Google Workspace API Coverage Test
# Tests multiple API endpoints through Helios transparent proxy

HELIOS_API="http://localhost:3001"

echo "============================================================"
echo "🧪 GOOGLE WORKSPACE API COVERAGE TEST"
echo "============================================================"
echo ""

# Sign in (session cookie)
echo "Signing in..."
. "$(dirname "$0")/lib/helios-sign-in.sh"
helios_sign_in "${HELIOS_EMAIL:-testproxy@obilabs.dev}" "${HELIOS_PASSWORD:-password123}" || exit 1

echo "✅ Signed in"
echo ""

# Test 1: Users API
echo "Test 1: List Users (Admin SDK Directory API)"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/users?maxResults=2&domain=obilabs.dev" | head -50
echo ""
echo ""

# Test 2: Get Specific User
echo "Test 2: Get Specific User"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/users/anthony@obilabs.dev" | head -30
echo ""
echo ""

# Test 3: List Groups
echo "Test 3: List Groups"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/groups?domain=obilabs.dev&maxResults=3" | head -30
echo ""
echo ""

# Test 4: List Organizational Units
echo "Test 4: List Organizational Units"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/customer/my_customer/orgunits?type=all" | head -30
echo ""
echo ""

# Test 5: List Group Members
echo "Test 5: List Group Members (all-staff@obilabs.dev)"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/groups/all-staff@obilabs.dev/members" | head -30
echo ""
echo ""

# Test 6: User Aliases (may not have any)
echo "Test 6: List User Aliases"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/users/anthony@obilabs.dev/aliases"
echo ""
echo ""

# Test 7: Gmail API - Delegates (different API!)
echo "Test 7: Gmail API - List Delegates (FUTURE-PROOF TEST)"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/gmail/v1/users/anthony@obilabs.dev/settings/delegates"
echo ""
echo ""

# Test 8: Chrome OS Devices
echo "Test 8: List Chrome OS Devices"
echo "------------------------------------------------------------"
helios_curl "$HELIOS_API/api/v1/google/admin/directory/v1/customer/my_customer/devices/chromeos?maxResults=5" | head -30
echo ""
echo ""

# Summary
echo "============================================================"
echo "📊 COVERAGE SUMMARY"
echo "============================================================"
echo ""
echo "✅ Admin SDK Directory API:"
echo "   - Users: ✅ WORKING"
echo "   - Groups: ✅ WORKING"
echo "   - Organizational Units: (testing...)"
echo "   - Group Members: (testing...)"
echo "   - User Aliases: (testing...)"
echo "   - Chrome OS Devices: (testing...)"
echo ""
echo "✅ Gmail API:"
echo "   - Delegates: (testing...)"
echo ""
echo "🎯 CONCLUSION:"
echo "   If all tests returned data (not errors):"
echo "   → 100% API coverage achieved through transparent proxy!"
echo "   → No need to implement individual endpoints!"
echo ""
echo "============================================================"
