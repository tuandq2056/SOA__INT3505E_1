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

WORK_ENV=""

cleanup() {
  local exit_code=$?
  [ -n "$WORK_ENV" ] && rm -f "$WORK_ENV"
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

BASE_URL="${BASE_URL:-http://localhost:8080}"
RUN_FULL_E2E="${RUN_FULL_E2E:-0}"

if [ "$START_COMPOSE" = "1" ] || { [ "$START_COMPOSE" = "auto" ] && ! check_health "$BASE_URL/healthz"; }; then
  echo "Starting docker compose stack..."
  "${COMPOSE[@]}" up -d --build
  STARTED_COMPOSE=1
fi

wait_for_service "$BASE_URL/healthz" "gateway"

# Verify Gateway blocks /internal/ routes
internal_code=$(curl -s -o /dev/null -w "%{http_code}" "$BASE_URL/internal/v1/users/00000000-0000-4000-8000-000000000000")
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
node -e 'const fs=require("fs"),p=process.argv[1],u=process.argv[2];const e=JSON.parse(fs.readFileSync(p,"utf8"));e.values=e.values.map(v=>v.key==="base_url"?{...v,value:u}:v);fs.writeFileSync(p,JSON.stringify(e,null,2));' "$WORK_ENV" "$BASE_URL"

COLLECTIONS=(apitest/collections/01_auth.postman_collection.json)
if [ "$RUN_FULL_E2E" = "1" ]; then
  COLLECTIONS+=(
    apitest/collections/02_social.postman_collection.json
    apitest/collections/03_chat.postman_collection.json
  )
fi

for col in "${COLLECTIONS[@]}"; do
  if [ -f "$col" ]; then
    echo ">>> Running Newman collection: $(basename "$col")"
    "${NEWMAN_CMD[@]}" "$col" -e "$WORK_ENV" --export-environment "$WORK_ENV" --bail
  fi
done

if [ -f "apitest/e2e_identity_flow.mjs" ]; then
  echo ">>> Running Identity + Gateway black-box E2E flow"
  BASE_URL="$BASE_URL" node apitest/e2e_identity_flow.mjs
fi

if [ "$RUN_FULL_E2E" = "1" ] && [ -f "apitest/ws/e2e_chat_flow.mjs" ]; then
  echo ">>> Running full REST + WebSocket E2E flow"
  BASE_URL="$BASE_URL" node apitest/ws/e2e_chat_flow.mjs
fi

if [ "${RUN_UI_E2E:-0}" = "1" ] && [ -f "web/package.json" ]; then
  echo ">>> Running Playwright full-live UI E2E flow (no mock)"
  if command -v docker >/dev/null 2>&1 && [ -f docker-compose.yml ]; then
    ollama_id=$("${COMPOSE[@]}" ps -q ollama 2>/dev/null || true)
    if [ -n "$ollama_id" ]; then
      for i in $(seq 1 150); do
        if docker exec "$ollama_id" sh -c 'ollama show "${OLLAMA_MODEL:-qwen3:4b-instruct}" >/dev/null 2>&1'; then
          echo "[OK] ollama model ready ($i/150)"
          break
        fi
        if [ "$i" = "150" ]; then
          echo "ERROR: ollama model timed out before Playwright live E2E" >&2
          exit 1
        fi
        sleep 2
      done
    fi
  fi
  if [ ! -d "web/node_modules" ]; then
    npm --prefix web ci --no-audit --no-fund
  fi
  if [ -n "${WEBCHAT_LIVE_WEB_URL:-}" ]; then
    for i in $(seq 1 30); do
      if curl -fsS --max-time 3 "${WEBCHAT_LIVE_WEB_URL}/healthz" >/dev/null 2>&1; then
        echo "[OK] containerized web ready at ${WEBCHAT_LIVE_WEB_URL}"
        break
      fi
      sleep 2
    done
  fi
  WEBCHAT_LIVE_GATEWAY_URL="$BASE_URL" WEBCHAT_LIVE_WEB_URL="${WEBCHAT_LIVE_WEB_URL:-}" npm --prefix web run test:e2e:live
fi

echo "=== API integration checks passed ==="
