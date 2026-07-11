#!/usr/bin/env bash
# Airplane test (D3 acceptance): the local-only path through redaction must
# complete with the network denied at the OS level. Includes a negative
# control proving the deny-network profile actually bites.
set -euo pipefail
cd "$(dirname "$0")/../../../../.."

PROFILE="apps/justice-agent/src/secure-pipeline/scripts/deny-network.sb"

if ! command -v sandbox-exec >/dev/null 2>&1; then
  echo "[airplane] sandbox-exec not available on this macOS."
  echo "[airplane] Manual fallback: turn Wi-Fi off and run:"
  echo '  pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-case.ts \'
  echo '    --case FIXTURE-0001 --in test-docs/fixtures --seed test-docs/fixtures/case-seed.json \'
  echo '    --local-only --data "$(mktemp -d)"'
  exit 3
fi

echo "[airplane] negative control: network must FAIL under the profile"
if sandbox-exec -f "$PROFILE" /usr/bin/curl -sS --max-time 5 https://example.com >/dev/null 2>&1; then
  echo "[airplane] FAIL: deny-network profile did not deny network"
  exit 1
fi
echo "[airplane] negative control passed (network denied)"

DATA="$(mktemp -d)"
REPO="$PWD"
echo "[airplane] running local-only pipeline under the deny-network profile"
sandbox-exec -f "$PROFILE" pnpm --filter @justice/justice-agent exec tsx \
  src/secure-pipeline/scripts/run-case.ts \
  --case FIXTURE-0001 --in "$REPO/test-docs/fixtures" --seed "$REPO/test-docs/fixtures/case-seed.json" \
  --local-only --data "$DATA"

echo "[airplane] PASS: local-only path completed with the network off"
