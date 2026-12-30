#!/usr/bin/env bash
set -euo pipefail

# AI-Collab idempotent local setup script
# Verifies prerequisites, activates git secret-hygiene hooks, initializes local
# config & sandbox dirs, and runs doctor (--redact).
# --with-tests also runs the tests of the app. They take minutes and are made for developers.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

WITH_TESTS=0
for arg in "$@"; do
  case "${arg}" in
    --with-tests) WITH_TESTS=1 ;;
    *)
      echo "ERROR: Unknown option: ${arg} (only --with-tests is known)" >&2
      exit 1
      ;;
  esac
done

echo "==> AI-Collab Setup"

# 1. Verify Node.js >= 22.16.0
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js is not installed. Install Node.js >= 22.16.0 (Node 25.x recommended)." >&2
  exit 1
fi

NODE_VER_RAW="$(node -v)"
NODE_VER_CLEAN="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_VER_CLEAN%%.*}"
NODE_REST="${NODE_VER_CLEAN#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 16 ]; }; then
  echo "ERROR: Node.js ${NODE_VER_RAW} is too old. AI-Collab requires >= v22.16.0." >&2
  exit 1
fi
echo "[ok] Node.js ${NODE_VER_RAW}"

# 2. Install git hooks (.githooks/pre-commit)
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git config core.hooksPath .githooks
  if [ -f ".githooks/pre-commit" ]; then
    chmod +x .githooks/pre-commit
  fi
  echo "[ok] Activated git hooks (core.hooksPath = .githooks)"
else
  echo "[warn] Not inside a git work tree; skipping git hooks configuration."
fi

# 3. Install dependencies. Always, because an update of AI-Collab can bring new ones.
echo "==> Installing npm dependencies..."
# `npm ci` leaves package-lock.json as it is. `npm install` can rewrite it, and then `git pull` refuses.
npm ci

# 4. Copy .env.example -> .env if missing and enforce 0600 permissions
if [ ! -f ".env" ]; then
  if [ ! -f ".env.example" ]; then
    echo "ERROR: .env.example not found in ${REPO_DIR}" >&2
    exit 1
  fi
  cp .env.example .env
  chmod 600 .env
  echo "[ok] Created .env from .env.example (mode 0600)"
else
  chmod 600 .env
  echo "[ok] Existing .env preserved (enforced mode 0600)"
fi

# One value from .env, without quotes and without a comment after it
env_get() {
  grep -E "^$1=" .env 2>/dev/null | tail -n 1 | cut -d '=' -f 2- \
    | sed -E -e 's/^[[:space:]]*"([^"]*)".*$/\1/' -e t -e "s/^[[:space:]]*'([^']*)'.*$/\1/" -e t \
      -e 's/[[:space:]]#.*$//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' || true
}

# 5. Create external sandbox dir (0700) and private local data dirs (0700)
RAW_SANDBOX_DIR="$(env_get AI_COLLAB_SANDBOX_DIR)"
if [ -z "${RAW_SANDBOX_DIR}" ]; then
  RAW_SANDBOX_DIR="~/.local/state/ai-collab/sandbox"
fi

case "${RAW_SANDBOX_DIR}" in
  "~")
    SANDBOX_DIR="${HOME}"
    ;;
  "~/"*)
    SANDBOX_DIR="${HOME}/${RAW_SANDBOX_DIR#"~/"}"
    ;;
  *)
    SANDBOX_DIR="${RAW_SANDBOX_DIR}"
    ;;
esac

if [ -L "${SANDBOX_DIR}" ]; then
  echo "ERROR: Sandbox directory ${SANDBOX_DIR} must not be a symlink." >&2
  exit 1
fi
mkdir -p "${SANDBOX_DIR}"
chmod 700 "${SANDBOX_DIR}"
echo "[ok] External sandbox dir ready (mode 0700)"

mkdir -p "${REPO_DIR}/data/logs" "${REPO_DIR}/data/traces" "${REPO_DIR}/data/backups"
chmod 700 "${REPO_DIR}/data" "${REPO_DIR}/data/logs" "${REPO_DIR}/data/traces" "${REPO_DIR}/data/backups"
echo "[ok] Data directories ready (mode 0700)"

# 5b. Warn when remote Tailscale access variables are empty
warn_env_key() {
  local key="$1"
  local value=""
  value="$(env_get "${key}")"
  if [ -z "${value}" ]; then
    echo "[warn] .env ${key} is empty. Your phone needs it: README, step 2 of the set-up." >&2
  else
    echo "[ok] .env ${key} is set"
  fi
}
warn_env_key TAILSCALE_ALLOWED_LOGINS
warn_env_key ALLOWED_HOSTS
warn_env_key AI_COLLAB_PUBLIC_URL

# 6. Run redacted diagnostics
echo ""
echo "==> Checking this Mac (npm run doctor). WARN is fine for a step that you have not done yet."
echo "    Names are hidden here. npm run doctor shows them."
if ! npm run doctor -- --redact; then
  echo "[warn] The check above found a mistake (FAIL or error). Put it right. npm run doctor checks again." >&2
fi

# 7. Only when asked for
if [ "${WITH_TESTS}" -eq 1 ]; then
  echo ""
  echo "==> Running the tests (npm test, with made-up answers)"
  AI_COLLAB_DEFAULT_TRANSPORT=mock npm test
fi

# deploy-mac.sh goes on from here and says at its end what to do next.
if [ -n "${AI_COLLAB_IN_DEPLOY:-}" ]; then
  exit 0
fi

echo ""
echo "Setup complete!"
echo "  Install on Mac : npm run deploy:mac   # after the three lines in .env are filled in"
echo "  Pair phone     : npm run auth:pair    # after that"
echo "  Quick mock dev : npm run dev:mock"
echo "  Live CLI dev   : npm run dev"
echo "  Grok login     : npm run grok:login   # isolated GROK_HOME=data/grok-home"
echo "  ChatGPT login  : npm run codex:login  # optional; needs the Codex CLI"
echo ""
echo "No agent yet? 'npm run ais' links Ollama or another AI."
