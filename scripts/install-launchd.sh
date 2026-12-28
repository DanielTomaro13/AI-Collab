#!/usr/bin/env bash
set -euo pipefail

# AI-Collab macOS LaunchAgent installer
# Installs ~/Library/LaunchAgents/com.ai-collab.server.plist in the GUI Aqua session
# so child CLIs can access login.keychain-db OAuth tokens safely.
# Runs `node` directly (NO caffeinate wrapper; server manages caffeinate -s -w <pid>).

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: scripts/install-launchd.sh is only supported on macOS (Darwin)." >&2
  exit 1
fi

LABEL="com.ai-collab.server"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

LOG_ROTATE_BYTES=$((5 * 1024 * 1024))

env_get() {
  local key="$1"
  local file="${REPO_DIR}/.env"
  if [ ! -f "${file}" ]; then
    return 0
  fi
  # Without quotes and without a comment after the value
  grep -E "^${key}=" "${file}" 2>/dev/null | tail -n 1 | cut -d '=' -f 2- \
    | sed -E -e 's/^[[:space:]]*"([^"]*)".*$/\1/' -e t -e "s/^[[:space:]]*'([^']*)'.*$/\1/" -e t \
      -e 's/[[:space:]]#.*$//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' || true
}

is_ephemeral_node_path() {
  case "$1" in
    *"/fnm_multishells/"* | *"/fnm/multishells/"* | *"/multishells/"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

resolve_realpath() {
  local target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath "${target}"
    return
  fi
  # macOS fallback when GNU realpath is unavailable
  "${NODE_FOR_REALPATH:-node}" -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "${target}"
}

try_stable_node() {
  local candidate="$1"
  local resolved=""
  if [ -z "${candidate}" ] || [ ! -e "${candidate}" ]; then
    return 1
  fi
  resolved="$(resolve_realpath "${candidate}" 2>/dev/null || true)"
  if [ -z "${resolved}" ] || [ ! -x "${resolved}" ]; then
    return 1
  fi
  if is_ephemeral_node_path "${resolved}"; then
    return 1
  fi
  printf '%s' "${resolved}"
  return 0
}

resolve_stable_node() {
  local path_node=""
  local resolved=""
  local fallback=""

  path_node="$(command -v node || true)"
  if [ -z "${path_node}" ]; then
    echo "ERROR: Unable to locate executable 'node' on PATH." >&2
    exit 1
  fi

  NODE_FOR_REALPATH="${path_node}"
  resolved="$(try_stable_node "${path_node}" || true)"
  if [ -n "${resolved}" ]; then
    printf '%s' "${resolved}"
    return 0
  fi

  echo "[warn] PATH node resolves to an ephemeral fnm multishell path; searching for a stable Node binary..." >&2

  for fallback in \
    "${FNM_DIR:-${HOME}/.local/share/fnm}/aliases/default/bin/node" \
    "${HOME}/.fnm/aliases/default/bin/node" \
    "${HOME}/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"
  do
    resolved="$(try_stable_node "${fallback}" || true)"
    if [ -n "${resolved}" ]; then
      echo "[ok] Using stable Node binary: ${resolved}" >&2
      printf '%s' "${resolved}"
      return 0
    fi
  done

  echo "ERROR: Refusing ephemeral Node path '$(resolve_realpath "${path_node}" 2>/dev/null || printf '%s' "${path_node}")'." >&2
  echo "       fnm multishell binaries disappear when the shell exits and will break launchd." >&2
  echo "       Install a stable Node (Homebrew or 'fnm default') and re-run this script." >&2
  exit 1
}

rotate_log_if_large() {
  local log_file="$1"
  local size=0
  if [ ! -f "${log_file}" ]; then
    return 0
  fi
  size="$(wc -c < "${log_file}" | tr -d ' ')"
  if [ "${size}" -gt "${LOG_ROTATE_BYTES}" ]; then
    mv -f "${log_file}" "${log_file}.1"
    : > "${log_file}"
    chmod 600 "${log_file}" "${log_file}.1" 2>/dev/null || true
    echo "[ok] Rotated large log ${log_file} (${size} bytes)"
  fi
}

warn_missing_remote_env() {
  local missing=0
  local value=""
  if [ ! -f "${REPO_DIR}/.env" ]; then
    echo "[warn] .env is missing. Copy .env.example to .env and set TAILSCALE_ALLOWED_LOGINS, ALLOWED_HOSTS, and AI_COLLAB_PUBLIC_URL before phone access." >&2
    return 0
  fi
  for key in TAILSCALE_ALLOWED_LOGINS ALLOWED_HOSTS AI_COLLAB_PUBLIC_URL; do
    value="$(env_get "${key}")"
    if [ -z "${value}" ]; then
      echo "[warn] .env is missing ${key}. Remote Tailscale access will fail closed until this is set." >&2
      missing=1
    fi
  done
  if [ "${missing}" -eq 0 ]; then
    echo "[ok] .env has TAILSCALE_ALLOWED_LOGINS, ALLOWED_HOSTS, and AI_COLLAB_PUBLIC_URL"
  fi
}

funnel_active_on_443() {
  local combined=""
  if ! command -v tailscale >/dev/null 2>&1; then
    return 1
  fi
  combined="$(
    {
      tailscale serve status 2>/dev/null || true
      echo
      tailscale funnel status 2>/dev/null || true
      echo
      tailscale serve status --json 2>/dev/null || true
    }
  )"

  # JSON AllowFunnel map: "host:443": true
  if printf '%s' "${combined}" | grep -Eq ':443"[[:space:]]*:[[:space:]]*true'; then
    return 0
  fi

  # Text status: Funnel on for a URL with explicit :443, or default host with no port.
  if printf '%s' "${combined}" | grep -Eqi 'https://[^[:space:]]+:443([^0-9]|$).*\(Funnel on\)'; then
    return 0
  fi
  if printf '%s' "${combined}" | grep -Eqi 'https://[^[:space:]:]+[[:space:]]+\(Funnel on\)'; then
    return 0
  fi
  return 1
}

NODE_BIN="$(resolve_stable_node)"
if [ -z "${NODE_BIN}" ] || [ ! -x "${NODE_BIN}" ]; then
  echo "ERROR: Unable to locate a stable executable Node binary." >&2
  exit 1
fi

# Verify Node >= 22.13.0
NODE_VER_RAW="$("${NODE_BIN}" -v)"
NODE_VER_CLEAN="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_VER_CLEAN%%.*}"
NODE_REST="${NODE_VER_CLEAN#*.}"
NODE_MINOR="${NODE_REST%%.*}"
if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 13 ]; }; then
  echo "ERROR: Node.js ${NODE_VER_RAW} is too old. AI-Collab requires >= v22.13.0." >&2
  exit 1
fi
echo "[ok] Stable Node ${NODE_VER_RAW} @ ${NODE_BIN}"

warn_missing_remote_env

echo "==> Building AI-Collab server & PWA..."
npm run build

ENTRY_JS="${REPO_DIR}/dist/src/server/index.js"
if [ ! -f "${ENTRY_JS}" ]; then
  echo "ERROR: Expected build artifact not found: ${ENTRY_JS}" >&2
  exit 1
fi

# Prepare private directories (0700)
DATA_DIR="${REPO_DIR}/data"
LOGS_DIR="${DATA_DIR}/logs"
mkdir -p "${DATA_DIR}" "${LOGS_DIR}"
chmod 700 "${DATA_DIR}" "${LOGS_DIR}"

rotate_log_if_large "${LOGS_DIR}/launchd-stdout.log"
rotate_log_if_large "${LOGS_DIR}/launchd-stderr.log"

SANDBOX_DIR="${HOME}/.local/state/ai-collab/sandbox"
if [ -f "${REPO_DIR}/.env" ]; then
  RAW_SANDBOX="$(env_get AI_COLLAB_SANDBOX_DIR)"
  if [ -n "${RAW_SANDBOX}" ]; then
    case "${RAW_SANDBOX}" in
      "~") SANDBOX_DIR="${HOME}" ;;
      "~/"*) SANDBOX_DIR="${HOME}/${RAW_SANDBOX#"~/"}" ;;
      *) SANDBOX_DIR="${RAW_SANDBOX}" ;;
    esac
  fi
fi
if [ ! -L "${SANDBOX_DIR}" ]; then
  mkdir -p "${SANDBOX_DIR}"
  chmod 700 "${SANDBOX_DIR}"
fi

AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${AGENTS_DIR}/${LABEL}.plist"
mkdir -p "${AGENTS_DIR}"

# Include the resolved node bin directory, ~/.local/bin, and standard Homebrew/macOS paths
NODE_DIR="$(dirname "${NODE_BIN}")"
LAUNCHD_PATH="${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
case ":${LAUNCHD_PATH}:" in
  *":${NODE_DIR}:"*) ;;
  *) LAUNCHD_PATH="${NODE_DIR}:${LAUNCHD_PATH}" ;;
esac

# A CLI that only your terminal can find would look "not installed" to the service
for entry in claude:CLAUDE_BIN agy:ANTIGRAVITY_BIN grok:GROK_BIN codex:CODEX_BIN; do
  cli="${entry%%:*}"
  cli_path="$(command -v "${cli}" || true)"
  if [ -n "${cli_path}" ] && ! (PATH="${LAUNCHD_PATH}"; hash -r; command -v "${cli}") >/dev/null 2>&1 \
    && ! grep -q "^${entry##*:}=/" "${REPO_DIR}/.env" 2>/dev/null; then
    echo "[warn] The service cannot find '${cli}'. Set ${entry##*:}=${cli_path} in .env, then restart AI-Collab." >&2
  fi
done

echo "==> Writing LaunchAgent plist (${PLIST_PATH})..."
umask 077
cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>Umask</key>
  <integer>63</integer>
  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>${ENTRY_JS}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LAUNCHD_PATH}</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>SANDBOX_MODE</key>
    <string>strict</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOGS_DIR}/launchd-stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/launchd-stderr.log</string>
</dict>
</plist>
EOF

chmod 600 "${PLIST_PATH}"

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "${PLIST_PATH}" >/dev/null
fi

UID_NUM="$(id -u)"
DOMAIN_TARGET="gui/${UID_NUM}"
SERVICE_TARGET="${DOMAIN_TARGET}/${LABEL}"

echo "==> Bootstrapping ${SERVICE_TARGET}..."
launchctl bootout "${SERVICE_TARGET}" 2>/dev/null || true
launchctl bootstrap "${DOMAIN_TARGET}" "${PLIST_PATH}"
launchctl kickstart -k "${SERVICE_TARGET}"

echo ""
echo "AI-Collab LaunchAgent installed and started!"
echo "  Service : ${SERVICE_TARGET}"
echo "  Node    : ${NODE_BIN}"
echo "  Plist   : ${PLIST_PATH} (mode 0600, Aqua session, umask 0077)"
echo "  Logs    : ${LOGS_DIR}/launchd-stdout.log & launchd-stderr.log"
echo ""
echo "Next steps for private phone access over Tailscale HTTPS:"
if funnel_active_on_443; then
  echo "  [warn] Tailscale Funnel is already active on port 443."
  echo "         Do NOT clobber that listener. Publish AI-Collab on 8443 instead:"
  echo "  tailscale serve --bg --https=8443 http://127.0.0.1:8787"
  echo "  # Then set AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net:8443"
  echo "  # and add <your-mac>.<your-tailnet>.ts.net:8443 to ALLOWED_HOSTS"
else
  echo "  tailscale serve --bg http://127.0.0.1:8787"
  echo "  # If Funnel or another Serve app already owns 443, use:"
  echo "  # tailscale serve --bg --https=8443 http://127.0.0.1:8787"
fi
echo "  # Then open the Tailscale HTTPS URL in Safari (never http://127.0.0.1:8787 on the phone)"
echo "  # and run: npm run auth:pair"
