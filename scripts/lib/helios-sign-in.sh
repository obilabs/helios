#!/bin/sh
# Sign in to Helios from a shell script, the way the browser does: the session
# cookie (better-auth) in a cookie jar, plus the CSRF token Helios asks for on
# state-changing requests. There is no access token.
#
#   . "$(dirname "$0")/lib/helios-sign-in.sh"
#   helios_sign_in "$EMAIL" "$PASSWORD" || exit 1
#   helios_curl "$HELIOS_API/api/v1/organization/users"
#
# HELIOS_API defaults to http://localhost:3001. The jar is removed on exit.

HELIOS_API="${HELIOS_API:-http://localhost:3001}"
HELIOS_JAR="$(mktemp)"
trap 'rm -f "$HELIOS_JAR"' EXIT

helios_sign_in() {
  email="$1"
  password="$2"
  status=$(curl -s -o /dev/null -w '%{http_code}' -c "$HELIOS_JAR" -b "$HELIOS_JAR" \
    -X POST "$HELIOS_API/api/auth/sign-in/email" \
    -H "Content-Type: application/json" \
    --data-binary "$(printf '{"email":"%s","password":"%s"}' "$email" "$password")")
  if [ "$status" != "200" ] || ! grep -q 'session_token' "$HELIOS_JAR"; then
    echo "ERROR: sign-in failed for $email (HTTP $status)" >&2
    return 1
  fi
  echo "Signed in as $email"
}

# curl with the session cookie and the CSRF token. Arguments as for curl.
helios_curl() {
  csrf=$(awk '$6 == "helios_csrf" { print $7 }' "$HELIOS_JAR" | tail -n 1)
  curl -s -b "$HELIOS_JAR" -c "$HELIOS_JAR" -H "X-CSRF-Token: $csrf" "$@"
}
