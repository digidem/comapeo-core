#!/usr/bin/env bash
# Rewrites test-e2e/server-images.json from the comapeo-cloud releases on
# GitHub: the newest patch release of each minor version, from the oldest
# version already in the file on. Prereleases are left out, because they are
# not deployed on servers people use. Needs the gh CLI, logged in.
#
# Usage: scripts/update-server-images.sh [--check]
# With --check it changes nothing and exits with 1 if the file is out of date.
# It exits with 2 if it could not list the releases.
set -euo pipefail

file="$(dirname "$0")/../test-e2e/server-images.json"

if ! releases=$(gh release list --repo digidem/comapeo-cloud --limit 1000 \
  --exclude-drafts --exclude-pre-releases --json tagName); then
  echo "Could not list the comapeo-cloud releases" >&2
  exit 2
fi

# jq compares the [major, minor, patch] arrays numerically
updated=$(jq -c --slurpfile current "$file" '
  def version: ltrimstr("v") | split(".") | map(tonumber);
  ($current[0][0] | version) as $oldest
  | [.[].tagName | select(test("^v?[0-9]+\\.[0-9]+\\.[0-9]+$")) | version
    | select(. >= $oldest)]
  | group_by(.[0:2]) | map(max | map(tostring) | join("."))
' <<<"$releases")
current=$(jq -c . "$file")

if [ "$updated" = "$current" ]; then
  echo "Up to date: $current"
elif [ "${1:-}" = --check ]; then
  echo "test-e2e/server-images.json is out of date." >&2
  echo "  Now:      $current" >&2
  echo "  Expected: $updated" >&2
  echo "Run: scripts/update-server-images.sh" >&2
  exit 1
else
  echo "$updated" >"$file"
  echo "Updated: $updated"
fi
