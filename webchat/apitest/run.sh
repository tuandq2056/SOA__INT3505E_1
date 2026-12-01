#!/usr/bin/env bash
# Black-box API integration runner for WebChat SOA (Gateway + Newman collections).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

COMPOSE=(docker compose -f docker-compose.yml)
START_COMPOSE="${START_COMPOSE:-auto}"
KEEP_STACK="${KEEP_STACK:-0}"
ENV_FILE="${ENV_FILE:-apitest/environments/webchat.local.postman_environment.json}"
STARTED_COMPOSE=0

cleanup() {
  local exit_code=$?
  if [ "$exit_code" -ne 0 ] && [ -f docker-compose.yml ] && command -v docker >/dev/null 2>&1; then
    "${COMPOSE[@]}" ps >&2 || true
    "${COMPOSE[@]}" logs --tail=80 >&2 || true
  fi
  if [ "$STARTED_COMPOSE" = "1" ] && [ "$KEEP_STACK" != "1" ]; then
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

check_health() {
  local url="$1"
  curl -fsS --max-time 3 "$url" 2>/dev/null | grep -q '"status"[[:space:]]*:[[:space:]]*"ok"'
}

wait_for_service() {
  local url="$1"
  local name="$2"
  local retries="${3:-45}"
  for i in $(seq 1 "$retries"); do
    if check_health "$url"; then
      echo "[OK] $name ready ($i/$retries)"
      return 0
    fi
    sleep 2
  done
  echo "ERROR: $name timed out at $url" >&2
  return 1
}

if [ "$START_COMPOSE" = "1" ] || { [ "$START_COMPOSE" = "auto" ] && ! check_health "http://localhost:8080/healthz"; }; then
  echo "Starting docker compose stack..."
  "${COMPOSE[@]}" up -d --build
  STARTED_COMPOSE=1
fi

wait_for_service "http://localhost:8080/healthz" "gateway"
wait_for_service "http://localhost:8001/healthz" "identity"
wait_for_service "http://localhost:8002/healthz" "social"
wait_for_service "http://localhost:8003/healthz" "chat"

# Verify Gateway blocks /internal/ routes
internal_code=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:8080/internal/v1/users/00000000-0000-4000-8000-000000000000)
if [ "$internal_code" != "404" ]; then
  echo "ERROR: Gateway exposed /internal/ route (expected 404, got $internal_code)" >&2
  exit 1
fi
echo "[OK] Gateway blocks /internal/ (HTTP 404)"

if command -v newman >/dev/null 2>&1; then
  NEWMAN_CMD=(newman run)
else
  NEWMAN_CMD=(npx --yes newman run)
fi

WORK_ENV="$(mktemp /tmp/webchat-newman-env-XXXXXX.json)"
cp "$ENV_FILE" "$WORK_ENV"
trap 'rm -f "$WORK_ENV"; cleanup' EXIT INT TERM

for col in \
  apitest/collections/01_auth.postman_collection.json \
  apitest/collections/02_social.postman_collection.json \
  apitest/collections/03_chat.postman_collection.json; do
  if [ -f "$col" ]; then
    echo ">>> Running Newman collection: $(basename "$col")"
    "${NEWMAN_CMD[@]}" "$col" -e "$WORK_ENV" --export-environment "$WORK_ENV" --bail
  fi
done

echo "=== API integration checks passed ==="
