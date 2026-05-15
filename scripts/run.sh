#!/usr/bin/env bash
# One-shot entrypoint: sync repos, then scan.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "=== Step 1: sync repos ==="
bash "$SCRIPT_DIR/clone-repos.sh"
echo
echo "=== Step 2: scan ==="
node "$SCRIPT_DIR/scan-coverage.mjs" "$@"
