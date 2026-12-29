#!/usr/bin/env bash
set -euo pipefail

# Installs AI-Collab on this Mac, or brings an installed one up to date: setup, build, and the
# service that starts at login. Does not change anything in Tailscale.
# --with-tests is passed on to scripts/setup.sh.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: npm run deploy:mac is only supported on macOS." >&2
  exit 1
fi

echo "==> AI-Collab Mac deploy"
echo "==> Running scripts/setup.sh"
AI_COLLAB_IN_DEPLOY=1 ./scripts/setup.sh "$@"

echo ""
echo "==> Installing LaunchAgent (builds server & PWA, then starts the service)"
./scripts/install-launchd.sh
