#!/usr/bin/env bash
# Cross-service Chaos test: verifies fail-closed 503 behavior when Social or MinIO goes down.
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
  dc start social minio >/dev/null 2>&1 || true
}
trap cleanup EXIT

STAMP="$(date +%s)_$RANDOM"
UA="chaosa_${STAMP}"
UB="chaosb_${STAMP}"
PW="ChaosCross123!"

REG_A="$(curl -fsS -X POST "$BASE_URL/api/v1/auth/register" -H 'Content-Type: application/json' -d "{\"username\":\"$UA\",\"password\":\"$PW\"}")"
REG_B="$(curl -fsS -X POST "$BASE_URL/api/v1/auth/register" -H 'Content-Type: application/json' -d "{\"username\":\"$UB\",\"password\":\"$PW\"}")"
ID_B="$(echo "$REG_B" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.id)")"

TOK_A="$(curl -fsS -X POST "$BASE_URL/api/v1/auth/login" -H 'Content-Type: application/json' -d "{\"username\":\"$UA\",\"password\":\"$PW\"}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.access_token)")"
TOK_B="$(curl -fsS -X POST "$BASE_URL/api/v1/auth/login" -H 'Content-Type: application/json' -d "{\"username\":\"$UB\",\"password\":\"$PW\"}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.access_token)")"

FR_ID="$(curl -fsS -X POST "$BASE_URL/api/v1/friend-requests" -H "Authorization: Bearer $TOK_A" -H 'Content-Type: application/json' -d "{\"recipient_id\":\"$ID_B\"}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.id)")"
curl -fsS -X PATCH "$BASE_URL/api/v1/friend-requests/$FR_ID" -H "Authorization: Bearer $TOK_B" -H 'Content-Type: application/json' -d '{"status":"accepted"}' >/dev/null
ROOM_ID="$(curl -fsS -X PUT "$BASE_URL/api/v1/conversations/direct/$ID_B" -H "Authorization: Bearer $TOK_A" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.id)")"

echo "[chaos-cross] 1/2 Stopping social container -> Chat must fail-closed (503)..."
dc stop social >/dev/null
CODE_SOCIAL_DOWN="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOK_A" "$BASE_URL/api/v1/conversations/$ROOM_ID/messages")"
echo "[chaos-cross] Chat /messages when Social down -> HTTP $CODE_SOCIAL_DOWN"
if [ "$CODE_SOCIAL_DOWN" != "503" ]; then
  echo "[chaos-cross] FAIL: expected 503 when Social down, got $CODE_SOCIAL_DOWN"
  exit 1
fi
dc start social >/dev/null
sleep 2

echo "[chaos-cross] 2/2 Stopping minio container -> Chat upload must return 503..."
dc stop minio >/dev/null
TMPF="$(mktemp)"
printf 'chaos payload' > "$TMPF"
CODE_MINIO_DOWN="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/api/v1/conversations/$ROOM_ID/attachments" -H "Authorization: Bearer $TOK_A" -F "kind=file" -F "file=@$TMPF")"
rm -f "$TMPF"
echo "[chaos-cross] Chat upload when MinIO down -> HTTP $CODE_MINIO_DOWN"
if [ "$CODE_MINIO_DOWN" != "503" ]; then
  echo "[chaos-cross] FAIL: expected 503 when MinIO down, got $CODE_MINIO_DOWN"
  exit 1
fi
dc start minio >/dev/null
sleep 2

echo "CHAOS_CROSS_SERVICE_OK"
