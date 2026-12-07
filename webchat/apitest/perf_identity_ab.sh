#!/usr/bin/env bash
# Reproducible ApacheBench benchmark for Identity endpoints (stateless JWT vs CPU-bound PBKDF2).
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8080}"
REQUESTS="${REQUESTS:-300}"
CONCURRENCY="${CONCURRENCY:-20}"
STAMP="$(date +%s)_$RANDOM"
UNAME="perf_${STAMP}"
PASS="PerfPassword123!"

curl -fsS -X POST "$BASE_URL/api/v1/auth/register" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$UNAME\",\"password\":\"$PASS\"}" >/dev/null

TOK="$(curl -fsS -X POST "$BASE_URL/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$UNAME\",\"password\":\"$PASS\"}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.access_token)")"

LOGIN_PAYLOAD="$(mktemp /tmp/identity-login-XXXXXX.json)"
trap 'rm -f "$LOGIN_PAYLOAD"' EXIT
printf '{"username":"%s","password":"%s"}' "$UNAME" "$PASS" > "$LOGIN_PAYLOAD"

echo "=== Benchmark 1/2: Stateless JWT verification (GET /api/v2/users/me) ==="
ab -n "$REQUESTS" -c "$CONCURRENCY" -H "Authorization: Bearer $TOK" "$BASE_URL/api/v2/users/me" \
  | grep -E "Complete requests|Failed requests|Requests per second|Time per request|50%|95%|99%|100%"

echo ""
echo "=== Benchmark 2/2: CPU-bound PBKDF2 210k verification (POST /api/v1/auth/login) ==="
ab -n 100 -c 10 -p "$LOGIN_PAYLOAD" -T "application/json" "$BASE_URL/api/v1/auth/login" \
  | grep -E "Complete requests|Failed requests|Requests per second|Time per request|50%|95%|99%|100%"
