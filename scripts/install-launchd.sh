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

NODE_BIN="$(command -v node || true)"
if [ -z "${NODE_BIN}" ] || [ ! -x "${NODE_BIN}" ]; then
  echo "ERROR: Unable to locate executable 'node' on PATH." >&2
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

SANDBOX_DIR="${HOME}/.local/state/ai-collab/sandbox"
if [ -f "${REPO_DIR}/.env" ]; then
  RAW_SANDBOX="$(grep -E '^AI_COLLAB_SANDBOX_DIR=' "${REPO_DIR}/.env" 2>/dev/null | tail -n 1 | cut -d '=' -f 2- | tr -d '"' | tr -d "'" || true)"
  if [ -n "${RAW_SANDBOX}" ]; then
    case "${RAW_SANDBOX}" in
      "~") SANDBOX_DIR="${HOME}" ;;
      "~/"*) SANDBOX_DIR="${HOME}/${RAW_SANDBOX#~/}" ;;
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

# Include the resolved node bin directory alongside standard Homebrew/macOS paths
NODE_DIR="$(dirname "${NODE_BIN}")"
LAUNCHD_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
case ":${LAUNCHD_PATH}:" in
  *":${NODE_DIR}:"*) ;;
  *) LAUNCHD_PATH="${NODE_DIR}:${LAUNCHD_PATH}" ;;
esac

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
echo "  Plist   : ${PLIST_PATH} (mode 0600, Aqua session, umask 0077)"
echo "  Logs    : ${LOGS_DIR}/launchd-stdout.log & launchd-stderr.log"
echo ""
echo "Next steps for private phone access over Tailscale HTTPS:"
echo "  tailscale serve --bg http://127.0.0.1:8787"
echo "  # Then open https://<your-mac>.<your-tailnet>.ts.net and run: npm run auth:pair"
