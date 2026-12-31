#!/usr/bin/env bash
set -euo pipefail

# AI-Collab macOS LaunchAgent uninstaller
# Unloads com.ai-collab.server, removes the LaunchAgent plist, optionally
# disables only AI-Collab's Tailscale Serve port, and preserves data/ and the
# programs of connections unless --purge-data is passed.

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
  --disable-tailscale   Turn off only AI-Collab's Tailscale Serve HTTPS port
                        (from AI_COLLAB_PUBLIC_URL, default 443). Never runs
                        global 'tailscale serve off'.
  --purge-data          Delete local data/ directory (SQLite DB, traces, logs, backups)
                        and the programs that were installed for connections.
                        Workspaces go too, with everything in them
  -h, --help            Show this help message
EOF
}

env_get() {
  local key="$1"
  local file="${REPO_DIR}/.env"
  local raw=""
  if [ ! -f "${file}" ]; then
    return 0
  fi
  raw="$(grep -E "^${key}=" "${file}" 2>/dev/null | tail -n 1 | cut -d '=' -f 2- || true)"
  raw="${raw#\"}"
  raw="${raw%\"}"
  raw="${raw#\'}"
  raw="${raw%\'}"
  printf '%s' "${raw}"
}

resolve_ai_collab_serve_port() {
  local url=""
  local port=""
  url="$(env_get AI_COLLAB_PUBLIC_URL)"
  if [ -z "${url}" ]; then
    printf '443'
    return 0
  fi
  # Extract explicit port from http(s)://host:port or default by scheme.
  if printf '%s' "${url}" | grep -Eq '^https://[^/]+:[0-9]+'; then
    port="$(printf '%s' "${url}" | sed -E 's|^https://[^/]+:([0-9]+).*|\1|')"
  elif printf '%s' "${url}" | grep -Eq '^http://[^/]+:[0-9]+'; then
    port="$(printf '%s' "${url}" | sed -E 's|^http://[^/]+:([0-9]+).*|\1|')"
  elif printf '%s' "${url}" | grep -Eq '^https://'; then
    port="443"
  elif printf '%s' "${url}" | grep -Eq '^http://'; then
    port="80"
  else
    port="443"
  fi
  case "${port}" in
    '' | *[!0-9]*)
      printf '443'
      ;;
    *)
      printf '%s' "${port}"
      ;;
  esac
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
  # The server needs a moment to stop. Without this, a step that follows could still find it running.
  # It switches a workspace off first. After 30 s macOS ends it.
  waited=0
  while [ "${waited}" -lt 35 ] && launchctl print "${SERVICE_TARGET}" >/dev/null 2>&1; do
    sleep 1
    waited=$((waited + 1))
  done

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
  # The program inside the Mac app works too. There, `tailscale` has to be switched on first.
  TAILSCALE="$(command -v tailscale || true)"
  TAILSCALE_APP="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  if [ -z "${TAILSCALE}" ] && [ -x "${TAILSCALE_APP}" ]; then
    TAILSCALE="${TAILSCALE_APP}"
  fi
  if [ -n "${TAILSCALE}" ]; then
    SERVE_PORT="$(resolve_ai_collab_serve_port)"
    echo "==> Disabling Tailscale Serve on AI-Collab HTTPS port ${SERVE_PORT} only..."
    if TAILSCALE_BE_CLI=1 "${TAILSCALE}" serve --https="${SERVE_PORT}" off; then
      echo "[ok] Tailscale Serve disabled on port ${SERVE_PORT}"
    else
      echo "[warn] tailscale serve --https=${SERVE_PORT} off failed; other Serve/Funnel ports were left untouched." >&2
    fi
  else
    echo "[warn] The command tailscale was not found, so nothing was changed in Tailscale."
  fi
fi

# A folder that .env may name, or where it is at first.
resolve_dir() {
  local dir=""
  dir="$(env_get "$1")"
  case "${dir}" in
    "") dir="$2" ;;
    "~") dir="${HOME}" ;;
    "~/"*) dir="${HOME}/${dir#"~/"}" ;;
    /*) ;;
    *) dir="${REPO_DIR}/${dir}" ;;
  esac
  printf '%s' "${dir%/}"
}

# Where the app installs the programs of connections: `programsDirFor` in src/server/connections/programs-dir.ts.
resolve_programs_dir() {
  local sandbox=""
  sandbox="$(resolve_dir AI_COLLAB_SANDBOX_DIR "${HOME}/.local/state/ai-collab/sandbox")"
  printf '%s/programs-%s' "$(dirname "${sandbox}")" "$(basename "${sandbox}")"
}

# A program may have closed a folder of its own for everybody.
delete_folder() {
  echo "==> Purging $1..."
  if ! rm -rf "$1" 2>/dev/null; then
    find "$1" -type d -exec chmod 700 {} \;
    rm -rf "$1"
  fi
  echo "[ok] Deleted $1"
}

# Workspaces go on without the app, and nothing else would end them once their folder is gone.
end_workspaces() {
  local pid="" command=""
  ps -axww -o pid=,command= | while read -r pid command; do
    case "${command}" in
      "$1/program/bin/msb "*) kill -9 "${pid}" 2>/dev/null || true ;;
    esac
  done
}

DATA_DIR="${REPO_DIR}/data"
PROGRAMS_DIR="$(resolve_programs_dir)"
WORKSPACES_DIR="$(resolve_dir AI_COLLAB_WORKSPACES_DIR "${HOME}/.ai-collab-vm")"
if [ "${PURGE_DATA}" -eq 1 ]; then
  if [ -n "${DATA_DIR}" ] && [ "${DATA_DIR}" != "/" ] && [ "${DATA_DIR}" != "${HOME}" ] && [ -d "${DATA_DIR}" ]; then
    echo "==> Purging ${DATA_DIR}..."
    rm -rf "${DATA_DIR}"
    echo "[ok] Deleted ${DATA_DIR}"
  else
    echo "[ok] No data directory to purge at ${DATA_DIR}"
  fi
  if [ -d "${PROGRAMS_DIR}" ]; then
    delete_folder "${PROGRAMS_DIR}"
  fi
  # The app writes this file into the folder that it has made, so a wrong name in .env deletes nothing.
  if [ -f "${WORKSPACES_DIR}/AI-Collab workspaces.txt" ]; then
    end_workspaces "$(cd "${WORKSPACES_DIR}" && pwd -P)"
    delete_folder "${WORKSPACES_DIR}"
  fi
else
  KEPT="${DATA_DIR}"
  IT="it"
  if [ -d "${PROGRAMS_DIR}" ]; then KEPT="${KEPT} and ${PROGRAMS_DIR}"; IT="them"; fi
  if [ -d "${WORKSPACES_DIR}" ]; then KEPT="${KEPT} and ${WORKSPACES_DIR}"; IT="them"; fi
  echo "[ok] Preserved ${KEPT} (pass --purge-data to delete ${IT})"
fi

echo "AI-Collab LaunchAgent uninstall complete."
