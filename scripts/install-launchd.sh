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
  # Homebrew keeps each version in a folder of its own and removes it when it updates Node. The
  # link to it stays, so the service gets the link.
  case "${resolved}" in
    *"/Cellar/"*)
      if is_ephemeral_node_path "${candidate}"; then
        return 1
      fi
      resolved="${candidate}"
      ;;
  esac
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

MISSING_REMOTE_ENV=0
warn_missing_remote_env() {
  local missing=0
  local value=""
  if [ ! -f "${REPO_DIR}/.env" ]; then
    echo "[warn] .env is missing. Run ./scripts/setup.sh first. It makes the file." >&2
    return 0
  fi
  for key in TAILSCALE_ALLOWED_LOGINS ALLOWED_HOSTS AI_COLLAB_PUBLIC_URL; do
    value="$(env_get "${key}")"
    if [ -z "${value}" ]; then
      echo "[warn] .env ${key} is empty. Your phone needs it: README, step 2 of the set-up." >&2
      missing=1
    fi
  done
  MISSING_REMOTE_ENV="${missing}"
  if [ "${missing}" -eq 0 ]; then
    echo "[ok] .env has TAILSCALE_ALLOWED_LOGINS, ALLOWED_HOSTS, and AI_COLLAB_PUBLIC_URL"
  fi
}

PORT="$(env_get PORT)"
case "${PORT}" in
  '' | *[!0-9]*) PORT=8787 ;;
esac

# The program inside the Mac app works too. There, `tailscale` has to be switched on first.
TAILSCALE="tailscale"
TAILSCALE_APP="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
if ! command -v tailscale >/dev/null 2>&1 && [ -x "${TAILSCALE_APP}" ]; then
  TAILSCALE="${TAILSCALE_APP}"
fi

# What Tailscale does with this Mac: "ours" (AI-Collab is open to the owner's devices), "public"
# (and to the whole internet), "taken" (something else has port 443), or "free".
tailscale_state() {
  { TAILSCALE_BE_CLI=1 "${TAILSCALE}" serve status 2>/dev/null || true; } | awk -v port="${PORT}" '
    /^https?:\/\// { first = ($1 ~ /^https:/ && $1 !~ /:[0-9]+$/); open = /[Ff]unnel on/; next }
    /^\|--/ {
      if ($0 ~ ("(127\\.0\\.0\\.1|localhost):" port "/?$")) { ours = 1; if (open) public = 1 }
      else if (first || $0 ~ /:443 \(/) taken = 1
    }
    END { print public ? "public" : ours ? "ours" : taken ? "taken" : "free" }'
}

service_is_loaded() {
  launchctl print "${SERVICE_TARGET}" >/dev/null 2>&1
}

app_answers() {
  curl --silent --max-time 2 --noproxy '*' "http://127.0.0.1:${PORT}/api/health" 2>/dev/null \
    | grep -q '"status":"ok"'
}

NODE_BIN="$(resolve_stable_node)"
if [ -z "${NODE_BIN}" ] || [ ! -x "${NODE_BIN}" ]; then
  echo "ERROR: Unable to locate a stable executable Node binary." >&2
  exit 1
fi

# Verify Node >= 22.16.0
NODE_VER_RAW="$("${NODE_BIN}" -v)"
NODE_VER_CLEAN="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_VER_CLEAN%%.*}"
NODE_REST="${NODE_VER_CLEAN#*.}"
NODE_MINOR="${NODE_REST%%.*}"
if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 16 ]; }; then
  echo "ERROR: Node.js ${NODE_VER_RAW} is too old. AI-Collab requires >= v22.16.0." >&2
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

ERROR_LOG="${LOGS_DIR}/launchd-stderr.log"
rotate_log_if_large "${ERROR_LOG}"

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
# The server writes its log to data/logs/server.log itself and keeps it small.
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
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${ERROR_LOG}</string>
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

echo "==> Starting ${SERVICE_TARGET}..."
launchctl bootout "${SERVICE_TARGET}" 2>/dev/null || true
# The old one needs a moment to stop, and macOS refuses a new one until then. It switches a workspace off first.
# After 30 s macOS ends it, and an older one after 20 s.
waited=0
while [ "${waited}" -lt 35 ] && service_is_loaded; do
  sleep 1
  waited=$((waited + 1))
done

STARTED_BY_HAND=0
if ! service_is_loaded && app_answers; then
  STARTED_BY_HAND=1
fi

log_size() {
  if [ -f "${ERROR_LOG}" ]; then wc -c < "${ERROR_LOG}" | tr -d ' '; else echo 0; fi
}
LOG_BEFORE="$(log_size)"
new_errors() {
  if [ -f "${ERROR_LOG}" ]; then tail -c "+$((LOG_BEFORE + 1))" "${ERROR_LOG}"; fi
}

LOADED=0
REFUSAL=""
for attempt in 1 2 3; do
  if REFUSAL="$(launchctl bootstrap "${DOMAIN_TARGET}" "${PLIST_PATH}" 2>&1)"; then
    LOADED=1
    break
  fi
  if [ "${attempt}" -lt 3 ]; then
    echo "macOS did not take the service yet. Trying again..."
    sleep 3
  fi
done
if [ "${LOADED}" -ne 1 ]; then
  echo "" >&2
  echo "ERROR: macOS did not start the service, so AI-Collab is not running now." >&2
  echo "       Wait a minute and run this again: ./scripts/install-launchd.sh" >&2
  echo "       If that does not help, restart the Mac and run it once more." >&2
  # Only the first line. The rest advises to use root, which would install it for the wrong user.
  echo "       What macOS said: ${REFUSAL%%$'\n'*}" >&2
  exit 1
fi
# It starts by itself now. This only helps when macOS puts that off. With -k it would stop a start
# that may just be upgrading the database.
launchctl kickstart "${SERVICE_TARGET}" || true

echo ""
echo "The service is installed. It starts by itself when you log in to the Mac."
echo "  Service : ${SERVICE_TARGET}"
echo "  Node    : ${NODE_BIN}"
echo "  Plist   : ${PLIST_PATH}"
echo "  Logs    : ${LOGS_DIR}/server.log and launchd-stderr.log"
echo ""

if [ "${STARTED_BY_HAND}" -eq 1 ]; then
  echo "[warn] AI-Collab already runs outside of the service, probably in a terminal window." >&2
  echo "       Stop it there with Ctrl+C. The service takes over a few seconds later." >&2
  exit 0
fi

printf 'Waiting for AI-Collab to answer'
ANSWERS=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  if app_answers; then
    ANSWERS=1
    break
  fi
  if new_errors | grep -q 'AI-Collab failed to start'; then
    break
  fi
  printf '.'
  sleep 2
done
echo ""

if [ "${ANSWERS}" -ne 1 ]; then
  ERRORS="$(new_errors | tail -n 10)"
  if printf '%s' "${ERRORS}" | grep -q 'AI-Collab failed to start'; then
    echo "[warn] AI-Collab could not start. It says:" >&2
    printf '%s\n' "${ERRORS}" >&2
    echo "       Put that right, then run this again: ./scripts/install-launchd.sh" >&2
  else
    echo "[warn] AI-Collab has not answered yet. The first start after an update can take a few minutes." >&2
    echo "       Do not stop it. In a while, npm run doctor says whether it runs." >&2
    if [ -n "${ERRORS}" ]; then
      echo "       The end of ${ERROR_LOG}:" >&2
      printf '%s\n' "${ERRORS}" >&2
    fi
  fi
  exit 0
fi

echo "AI-Collab is running."
echo ""
echo "Next steps (nothing to do here if this was an update):"
if [ "${MISSING_REMOTE_ENV}" -eq 1 ]; then
  echo "  0. Fill in the empty lines for your phone in .env. npm run doctor shows the right ones. Then restart:"
  echo "       launchctl kickstart -k ${SERVICE_TARGET}"
fi
STATE="$(tailscale_state)"
case "${STATE}" in
  ours)
    echo "  1. It is open to your own devices already."
    ;;
  public)
    echo "  1. [warn] Tailscale Funnel opens it to the whole internet. npm run doctor says how to close it."
    ;;
  taken)
    echo "  1. Open it to your own devices. Another app has port 443, so use 8443 here:"
    echo "       ${TAILSCALE} serve --bg --https=8443 http://127.0.0.1:${PORT}"
    echo "     Then :8443 belongs into .env as well, after the name of your Mac in ALLOWED_HOSTS and"
    echo "     AI_COLLAB_PUBLIC_URL. Then restart: launchctl kickstart -k ${SERVICE_TARGET}"
    ;;
  *)
    echo "  1. Open it to your own devices (never with 'tailscale funnel'):"
    echo "       ${TAILSCALE} serve --bg http://127.0.0.1:${PORT}"
    ;;
esac
echo "  2. Check everything:   npm run doctor"
echo "  3. Connect your phone: npm run auth:pair"
echo "     Then add the page to the Home Screen. On the Mac, open the same https:// address in Safari"
echo "     and choose File > Add to Dock."
