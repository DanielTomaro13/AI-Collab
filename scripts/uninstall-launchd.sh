#!/usr/bin/env bash
set -euo pipefail

# AI-Collab macOS LaunchAgent uninstaller
# Unloads com.ai-collab.server, removes the LaunchAgent plist, optionally
# disables Tailscale Serve, and preserves data/ unless --purge-data is passed.

LABEL="com.ai-collab.server"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"

DISABLE_TAILSCALE=0
PURGE_DATA=0

usage() {
  cat <<'EOF'
Usage: scripts/uninstall-launchd.sh [options]

Options:
  --disable-tailscale   Also run 'tailscale serve off'
  --purge-data          Delete local data/ directory (SQLite DB, traces, logs, backups)
  -h, --help            Show this help message
EOF
}

for arg in "$@"; do
  case "${arg}" in
    --disable-tailscale)
      DISABLE_TAILSCALE=1
      ;;
    --purge-data)
      PURGE_DATA=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: ${arg}" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" = "Darwin" ]; then
  UID_NUM="$(id -u)"
  SERVICE_TARGET="gui/${UID_NUM}/${LABEL}"

  echo "==> Unloading ${SERVICE_TARGET}..."
  launchctl bootout "${SERVICE_TARGET}" 2>/dev/null || true

  if [ -f "${PLIST_PATH}" ]; then
    rm -f "${PLIST_PATH}"
    echo "[ok] Removed ${PLIST_PATH}"
  else
    echo "[ok] No plist found at ${PLIST_PATH}"
  fi
else
  echo "[warn] Non-macOS host detected; skipping launchctl bootout."
fi

if [ "${DISABLE_TAILSCALE}" -eq 1 ]; then
  if command -v tailscale >/dev/null 2>&1; then
    echo "==> Disabling Tailscale Serve..."
    tailscale serve off || true
    echo "[ok] Tailscale Serve disabled"
  else
    echo "[warn] 'tailscale' CLI not found on PATH; skipping tailscale serve off."
  fi
fi

DATA_DIR="${REPO_DIR}/data"
if [ "${PURGE_DATA}" -eq 1 ]; then
  if [ -n "${DATA_DIR}" ] && [ "${DATA_DIR}" != "/" ] && [ "${DATA_DIR}" != "${HOME}" ] && [ -d "${DATA_DIR}" ]; then
    echo "==> Purging ${DATA_DIR}..."
    rm -rf "${DATA_DIR}"
    echo "[ok] Deleted ${DATA_DIR}"
  else
    echo "[ok] No data directory to purge at ${DATA_DIR}"
  fi
else
  echo "[ok] Preserved ${DATA_DIR} (pass --purge-data to delete it)"
fi

echo "AI-Collab LaunchAgent uninstall complete."
