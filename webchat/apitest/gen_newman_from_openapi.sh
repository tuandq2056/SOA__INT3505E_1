#!/usr/bin/env bash
# Generate chained Newman collections + Schemathesis fuzz iteration-data directly from openapi.yaml.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="webchat/apitest/generated"
PYTHON_BIN="${PYTHON_BIN:-python3}"
mkdir -p "$OUT_DIR"

cleanup_portman_tmp() {
  rm -rf "$REPO_ROOT/tmp/converted" "$REPO_ROOT/tmp/newman" "$REPO_ROOT/tmp/working"
  rmdir "$REPO_ROOT/tmp" 2>/dev/null || true
}
trap cleanup_portman_tmp EXIT

echo "[1/3] Generating Schemathesis + Hypothesis fuzz dataset across openapi.yaml..."
"$PYTHON_BIN" webchat/apitest/generate_schemathesis_newman_data.py \
  --count "${FUZZ_COUNT:-10}" \
  --output "$OUT_DIR/schemathesis_newman_data.json"

echo "[2/3] Generating full contract + chained E2E + variation Postman collection via Portman..."
npx --yes @apideck/portman@1.35.3 \
  --local webchat/contracts/openapi.yaml \
  --portmanConfigFile webchat/apitest/portman-config.json \
  --output "$OUT_DIR/webchat.portman.postman_collection.json" \
  --runNewman false

echo "[3/3] Generating Schemathesis-payload chained Newman runner via Portman..."
npx --yes @apideck/portman@1.35.3 \
  --local webchat/contracts/openapi.yaml \
  --portmanConfigFile webchat/apitest/portman-fuzz-runner-config.json \
  --output "$OUT_DIR/webchat.schemathesis_fuzz.postman_collection.json" \
  --runNewman false

echo "GEN_NEWMAN_FROM_OPENAPI_OK"
