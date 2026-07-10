#!/usr/bin/env bash
# Builds the dockit Swift CLI (PDFKit text extraction + Vision OCR + fixture
# rendering) into apps/justice-agent/bin/dockit. Apple system frameworks only —
# no Swift packages, no third-party code. Skips the build when the binary is
# newer than the source.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO_ROOT/apps/justice-agent/src/secure-pipeline/dockit/dockit.swift"
OUT_DIR="$REPO_ROOT/apps/justice-agent/bin"
OUT="$OUT_DIR/dockit"

if [[ -x "$OUT" && "$OUT" -nt "$SRC" ]]; then
  echo "dockit up to date: $OUT"
  exit 0
fi

mkdir -p "$OUT_DIR"
echo "Compiling dockit (swiftc -O)..."
swiftc -O -o "$OUT" "$SRC"
echo "Built $OUT"
