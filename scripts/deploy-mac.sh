#!/usr/bin/env bash
set -euo pipefail

# One-shot Mac deploy helper: setup, production build, and LaunchAgent install.
# Does not enable Tailscale Funnel and does not clobber an existing Serve listener on 443.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: npm run deploy:mac is only supported on macOS." >&2
  exit 1
fi

echo "==> AI-Collab Mac deploy"
echo "==> Running scripts/setup.sh"
./scripts/setup.sh

echo ""
echo "==> Installing LaunchAgent (builds server & PWA, then starts the service)"
./scripts/install-launchd.sh

echo ""
echo "Mac deploy complete."
echo "  1. Confirm .env has TAILSCALE_ALLOWED_LOGINS, ALLOWED_HOSTS, and AI_COLLAB_PUBLIC_URL"
echo "  2. Publish privately with Tailscale Serve (never Funnel):"
echo "       tailscale serve --bg http://127.0.0.1:8787"
echo "     If Funnel or another app already owns 443:"
echo "       tailscale serve --bg --https=8443 http://127.0.0.1:8787"
echo "  3. Pair devices: npm run auth:pair"
echo "  4. On iPhone: open the Tailscale HTTPS URL in Safari → Share → Add to Home Screen"
echo "  5. On Mac: open the same Tailscale HTTPS URL in Safari → File → Add to Dock"
echo "     Do not install the Mac app from http://127.0.0.1:8787"
