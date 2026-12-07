#!/usr/bin/env bash
# Recorded browser tests in replay mode: a fresh, disposable stack that answers
# Google API calls from e2e/cassettes, then the suite, then down -v.
# Used locally and in CI. E2E_KEEP_UP=1 leaves the stack running.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PROJECT="helios-e2e"
ENV_FILE="${E2E_ENV_FILE:-e2e/e2e-stack.env}"
COMPOSE=(docker compose -f docker-compose.yml -f e2e/docker-compose.e2e.yml -f e2e/docker-compose.recorded.yml -p "$PROJECT" --env-file "$ENV_FILE")

HTTP_PORT="$(grep -E '^HTTP_PORT=' "$ENV_FILE" | cut -d= -f2)"
export BASE_URL="${BASE_URL:-http://localhost:${HTTP_PORT}}"
export E2E_MODE=replay

teardown() {
  if [[ "${E2E_KEEP_UP:-0}" == "1" ]]; then
    echo "E2E_KEEP_UP=1 -> leaving stack '$PROJECT' running at $BASE_URL"
  else
    "${COMPOSE[@]}" down -v --remove-orphans || true
  fi
}
trap teardown EXIT

"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --build --wait

for i in $(seq 1 60); do
  if curl -fsS "$BASE_URL/health" >/dev/null 2>&1; then break; fi
  if [[ "$i" == "60" ]]; then
    echo "!! $BASE_URL/health never became healthy" >&2
    "${COMPOSE[@]}" logs --tail=80 backend nginx || true
    exit 1
  fi
  sleep 1
done

# Dependencies are installed in CI only; locally they are assumed present.
if [[ "${CI:-}" == "true" ]]; then
  ( cd e2e && npm ci && npx playwright install --with-deps chromium )
fi

if ! ( cd e2e && npx playwright test --config=playwright.recorded.config.ts "$@" ); then
  echo "!! Suite failed. Last backend log lines (token lines left out):" >&2
  "${COMPOSE[@]}" logs --no-color --tail=150 backend 2>&1 | grep -vi 'token' || true
  exit 1
fi
