#!/usr/bin/env bash
# Ensures all configured repos are present and up to date.
# - Missing repos are shallow-cloned via gh.
# - Existing repos are shallow-fetched and reset to origin's default branch.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACE="${MEZZ_SCAN_WORKSPACE:-$ROOT/workspace}"
REPOS_FILE="$ROOT/config/repos.json"

for tool in gh jq git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: $tool not installed" >&2
    exit 1
  fi
done

if ! gh auth status >/dev/null 2>&1; then
  echo "Error: gh CLI not authenticated. Run: gh auth login" >&2
  exit 1
fi

mkdir -p "$WORKSPACE"

failed=()
while IFS= read -r repo; do
  name="${repo#*/}"
  target="$WORKSPACE/$name"

  if [ -d "$target/.git" ]; then
    branch="$(git -C "$target" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
    echo "[pull] $repo ($branch)"
    if ! git -C "$target" fetch --depth=1 --no-tags origin "$branch" >/dev/null 2>&1; then
      echo "  !! fetch failed for $repo"
      failed+=("$repo")
      continue
    fi
    if ! git -C "$target" reset --hard "origin/$branch" >/dev/null 2>&1; then
      echo "  !! reset failed for $repo (branch may have been renamed; consider rm -rf $target && rerun)"
      failed+=("$repo")
    fi
    continue
  fi

  echo "[clone] $repo -> $target"
  if ! gh repo clone "$repo" "$target" -- --depth=1 --no-tags --single-branch; then
    echo "  !! clone failed for $repo (private? archived? renamed?)"
    failed+=("$repo")
  fi
done < <(jq -r '.repos[] | "\(.org)/\(.name)"' "$REPOS_FILE")

echo
echo "Workspace: $WORKSPACE"
if [ ${#failed[@]} -gt 0 ]; then
  echo "Failed repos:"
  for r in "${failed[@]}"; do echo "  - $r"; done
  exit 2
fi
echo "All repos in sync."
