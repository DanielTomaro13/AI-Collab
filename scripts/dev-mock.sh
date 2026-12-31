#!/usr/bin/env bash
set -euo pipefail

# Runs the app with made-up answers, next to the real one and apart from it: own data, own port,
# and none of the logins, keys or connections that .env may set. Variables set here win over .env.

cd "$(dirname "${BASH_SOURCE[0]}")/.."

export PORT="${PORT:-8788}"
export AI_COLLAB_DATA_DIR=./data-mock
export AI_COLLAB_DEV_NO_AUTH=true
export AI_COLLAB_DEFAULT_TRANSPORT=mock
# Folders in data-mock take the place of workspaces. What runs in one runs on this computer.
export AI_COLLAB_PRETEND_WORKSPACES=true
export CLAUDE_TRANSPORT= ANTIGRAVITY_TRANSPORT= GROK_TRANSPORT= CODEX_TRANSPORT=
export ANTHROPIC_API_KEY= GEMINI_API_KEY= XAI_API_KEY=
export HOST=127.0.0.1 ALLOW_NON_LOOPBACK=false
export TAILSCALE_ALLOWED_LOGINS= AI_COLLAB_PUBLIC_URL=

exec npm run dev
