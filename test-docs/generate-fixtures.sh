#!/usr/bin/env bash
# Regenerates derived (binary) test fixtures in test-docs/generated/ from the
# committed synthetic sources in test-docs/fixtures/. macOS-only by design:
# uses dockit (CoreText/ImageIO), textutil, and sips — no third-party tools.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIX="$REPO_ROOT/test-docs/fixtures"
GEN="$REPO_ROOT/test-docs/generated"
DOCKIT="$REPO_ROOT/apps/justice-agent/bin/dockit"

bash "$REPO_ROOT/scripts/build-dockit.sh" >/dev/null
mkdir -p "$GEN"

echo "• text-layer PDF (seeded-pii.pdf)"
"$DOCKIT" makepdf "$FIX/seeded-pii.txt" "$GEN/seeded-pii.pdf" >/dev/null

echo "• synthetic scans (clean / medium / ugly)"
"$DOCKIT" makescan "$FIX/scan-groundtruth.txt" "$GEN/scan-clean.png"  clean  >/dev/null
"$DOCKIT" makescan "$FIX/scan-groundtruth.txt" "$GEN/scan-medium.png" medium >/dev/null
"$DOCKIT" makescan "$FIX/scan-groundtruth.txt" "$GEN/scan-ugly.png"   ugly   >/dev/null

echo "• image-only scanned PDF (no text layer)"
sips -s format pdf "$GEN/scan-ugly.png" --out "$GEN/scan-ugly-imageonly.pdf" >/dev/null

echo "• HEIC phone photo"
sips -s format heic "$GEN/scan-medium.png" --out "$GEN/sample-photo.heic" >/dev/null

echo "• DOCX memo"
textutil -convert docx "$FIX/sample-memo-source.txt" -output "$GEN/sample-memo.docx"

echo "Done → $GEN"
ls -la "$GEN"
