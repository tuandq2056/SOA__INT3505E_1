#!/usr/bin/env bash
# Chaos recovery test strictly for Tuân's Redis Outbox + Identity + Gateway stack.
# Proves zero event loss when Redis goes down mid-traffic and recovers automatically:
#   1. Stops Redis while Identity, identity-db, and Nginx Gateway remain up.
#   2. Registers 3 users through Nginx Gateway (must succeed 201 via PostgreSQL Outbox).
#   3. Verifies unpublished events sit safely in identity_outbox (published_at IS NULL).
#   4. Starts Redis, captures Redis Pub/Sub deliveries or polls until all 3 outbox rows
#      for this chaos run transition to published_at IS NOT NULL.
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8080}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEBCHAT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WEBCHAT_DIR"

dc() {
  if [ -n "$COMPOSE_PROJECT" ]; then
    docker compose -p "$COMPOSE_PROJECT" "$@"
  else
    docker compose "$@"
  fi
}

cleanup() {
  dc start redis >/dev/null 2>&1 || true
}
trap cleanup EXIT

BEFORE_UNPUB="$(dc exec -T identity-db psql -U identity -d identity -tAc "SELECT count(*) FROM identity_outbox WHERE published_at IS NULL;" | tr -d '[:space:]')"
echo "[chaos] Unpublished outbox rows before outage: $BEFORE_UNPUB"

echo "[chaos] Stopping redis container to simulate broker outage..."
dc stop redis >/dev/null

STAMP="$(date +%s)_$RANDOM"
for i in 1 2 3; do
  UNAME="chaos_${STAMP}_${i}"
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/api/v1/auth/register" \
    -H 'Content-Type: application/json' \
    -d "{\"username\":\"$UNAME\",\"password\":\"ChaosPass123!\"}")"
  if [ "$CODE" != "201" ]; then
    echo "[chaos] FAIL: register during Redis outage returned HTTP $CODE (expected 201)"
    exit 1
  fi
done

DURING_UNPUB="$(dc exec -T identity-db psql -U identity -d identity -tAc "SELECT count(*) FROM identity_outbox WHERE payload_json LIKE '%chaos_${STAMP}_%' AND published_at IS NULL;" | tr -d '[:space:]')"
echo "[chaos] Unpublished chaos outbox rows during outage: $DURING_UNPUB"
if [ "$DURING_UNPUB" -ne 3 ]; then
  echo "[chaos] FAIL: expected 3 unpublished chaos outbox rows during outage, got $DURING_UNPUB"
  exit 1
fi

echo "[chaos] Restarting redis container and verifying outbox relay recovery..."
dc start redis >/dev/null

PING_OUT=""
for _ in $(seq 1 15); do
  PING_OUT="$(dc exec -T redis redis-cli PING 2>/dev/null | tr -d '\r' || true)"
  if [ "$PING_OUT" = "PONG" ]; then
    break
  fi
  sleep 0.5
done

DEADLINE=$((SECONDS + 25))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  PUBLISHED_COUNT="$(dc exec -T identity-db psql -U identity -d identity -tAc "SELECT count(*) FROM identity_outbox WHERE payload_json LIKE '%chaos_${STAMP}_%' AND published_at IS NOT NULL;" | tr -d '[:space:]')"
  if [ "$PUBLISHED_COUNT" -eq 3 ]; then
    break
  fi
  sleep 1
done

PUBLISHED_COUNT="$(dc exec -T identity-db psql -U identity -d identity -tAc "SELECT count(*) FROM identity_outbox WHERE payload_json LIKE '%chaos_${STAMP}_%' AND published_at IS NOT NULL;" | tr -d '[:space:]')"
REMAINING_UNPUB="$(dc exec -T identity-db psql -U identity -d identity -tAc "SELECT count(*) FROM identity_outbox WHERE published_at IS NULL;" | tr -d '[:space:]')"
echo "[chaos] Published chaos events: $PUBLISHED_COUNT/3 | Remaining unpublished: $REMAINING_UNPUB | Redis: $PING_OUT"

if [ "$PUBLISHED_COUNT" -ne 3 ] || [ "$REMAINING_UNPUB" -ne 0 ] || [ "$PING_OUT" != "PONG" ]; then
  echo "[chaos] FAIL: outbox relay did not drain all events after Redis recovery"
  exit 1
fi

echo "CHAOS_REDIS_OUTBOX_RECOVERY_OK"
