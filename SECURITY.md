# Security Policy

## Supported Versions

AI-Collab is actively developed on `main` (v0.1.x). Security fixes are applied to the latest release on `main`.

| Version | Supported |
| :--- | :--- |
| `0.1.x` (`main`) | Yes |
| `< 0.1.0` | No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues, pull requests, or discussions.**

Instead, report vulnerabilities privately through GitHub Security Advisories:

- **Private Advisory Form:** https://github.com/DanielTomaro13/AI-Collab/security/advisories/new

Please include:
- A clear description of the vulnerability and its impact.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Affected files, endpoints, or adapter modes (CLI, API, Mock).
- Any suggested mitigation or patch.

### Response Timeline
- **Acknowledgement:** Within 72 hours.
- **Triage & Severity Assessment:** Within 7 days.
- **Fix & Coordinated Disclosure:** Target within 30 days depending on severity, with credit given to the reporter unless anonymity is requested.

---

## Local-Hosting Threat Model & Security Boundaries

AI-Collab is designed as a **single-user, privately hosted local multi-agent CLI orchestration harness** running on your own macOS host and accessed from your phone over a private Tailscale tailnet. Every default favors defense in depth.

### 1. Loopback-Only Network Default
- The server binds strictly to `127.0.0.1:8787` by default and refuses to start on non-loopback interfaces unless `ALLOW_NON_LOOPBACK=true` is explicitly configured.
- Enabling `ALLOW_NON_LOOPBACK=true` automatically disables trusting Tailscale identity headers so a reverse proxy or LAN host cannot spoof `Tailscale-User-Login`.
- All requests are checked against strict `Host`, `Origin`, and `Sec-Fetch-Site` allowlists, plus a 256 KB body limit.

### 2. Tailscale Serve Only — Never Enable Tailscale Funnel
- Private remote HTTPS access is designed exclusively for **Tailscale Serve** (`tailscale serve --bg http://127.0.0.1:8787`), which serves `https://<your-mac>.<your-tailnet>.ts.net` **only to devices on your private tailnet**.
- If Tailscale Funnel or another Serve app already occupies port **443**, publish AI-Collab on **8443** instead of clobbering that listener: `tailscale serve --bg --https=8443 http://127.0.0.1:8787`, then set `AI_COLLAB_PUBLIC_URL` and `ALLOWED_HOSTS` to the `:8443` origin.
- **`tailscale funnel` must NEVER be enabled for AI-Collab's own Serve port.** Tailscale Funnel exposes a local service to the public internet, bypassing tailnet membership. An unrelated Funnel on a different port is a warning, not permission to Funnel AI-Collab.
- As an active fail-safe, AI-Collab inspects every incoming request and **immediately rejects any request carrying the `Tailscale-Funnel-Request` header with HTTP `403 Forbidden`** while logging a high-severity warning.
- `scripts/uninstall-launchd.sh --disable-tailscale` turns off only AI-Collab's Serve HTTPS port (from `AI_COLLAB_PUBLIC_URL`, default 443) and never runs global `tailscale serve off`.

### 3. Dual-Layer Authentication (AND, Never OR)
- Remote sessions require **both** layers simultaneously:
  1. **Layer 1 — Tailscale Identity:** A single-valued `Tailscale-User-Login` header matching `TAILSCALE_ALLOWED_LOGINS` (trusted only when connected over loopback from Tailscale Serve).
  2. **Layer 2 — Paired Session Cookie:** An opaque 256-bit `__Host-ai_collab_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) stored as a SHA-256 hash in local SQLite (`data/ai-collab.db`).
- Device pairing uses single-use, short-TTL (2–5 minute) 256-bit QR fragment tokens (stripped immediately via `history.replaceState`) or manual PINs with **hard invalidation after 5 failed attempts** and constant-time comparison.
- iOS Shortcuts / Action Button automation (`POST /api/shortcuts/ask`) requires Layer 1 Tailscale Identity **and** a dedicated, revocable SHA-256-hashed scoped bearer token restricted strictly to thread/run creation (never admin, export, or token management).
- `AI_COLLAB_DEV_NO_AUTH=true` is strictly for local `dev:mock` testing on loopback and must never be enabled for Tailscale or remote access.

### 4. Chat-Only, Tool-Less Child CLI Defaults
- In v1, AI-Collab invokes provider CLIs (`claude`, `agy`, `grok`) strictly in **non-interactive, chat-only, tool-less modes**—no shell execution, no file editing, no MCP servers, and no slash commands.
- All subprocesses are spawned with `shell: false`, detached process groups (`-pgid` reaping), and prompts streamed via **`stdin`** (preventing `--flag` injection, shell metacharacter interpretation, `ARG_MAX` truncation, and prompt leakage in `ps`).
- Child processes receive a **minimal allowlisted environment** (`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`, plus only that specific adapter's required variables). Unrelated cloud credentials (`AWS_*`, `GH_TOKEN`, `SSH_AUTH_SOCK`) and sibling provider API keys are never inherited. AI-Collab does not use `SESSION_SECRET` or `VAPID_PRIVATE_KEY` environment variables; session cookies are hashed in SQLite, the Mac CLI token lives in `data/cli-token`, and the Web Push VAPID keypair is auto-generated into `data/vapid.json`.
- Child processes execute inside an empty external sandbox working directory (`~/.local/state/ai-collab/sandbox`, `0700`, non-symlink) placed outside this repository so CLIs walking parent directories cannot discover `.git`, `.env`, `CLAUDE.md`, or `.mcp.json`.

### 5. macOS Seatbelt Isolation (`sandbox-exec`)
- On macOS, child CLI processes are wrapped in a static, parameterized **targeted-deny Seatbelt profile** (`src/server/sandbox/cli-chat.sb`) using canonicalized `fs.realpathSync` `-D` parameters (never string-interpolated profiles).
- The profile denies filesystem writes outside narrow temp/cache paths and explicitly denies reads of sensitive user and runtime locations including `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/Documents`, `~/Desktop`, AI-Collab's `data/ai-collab.db` and `.env`, and **sibling provider configuration directories** (for example, `claude` cannot read `data/grok-home` and `grok` cannot read `~/.claude`).
- Use `SANDBOX_MODE=strict` under `launchd` in production; `SANDBOX_MODE=auto` is supported for already-sandboxed development shells where macOS Seatbelt cannot nest.

### 6. Personal Single-User CLI Subscription Auth / ToS Boundary vs. Multi-User API Keys
- **CLI mode (`AI_COLLAB_DEFAULT_TRANSPORT=cli`) is strictly for personal, single-user local use** on your own machine, reusing your own personal subscriptions (`claude`, `agy`, `grok`) in accordance with each provider's Terms of Service.
- Do **not** share personal consumer CLI subscriptions across multiple people, expose CLI-backed sessions to third parties, or operate a multi-tenant service on consumer OAuth CLI credentials.
- **Multi-user, team, or shared deployments must use official provider API keys** (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`) with `AI_COLLAB_DEFAULT_TRANSPORT=api` and explicit spend guardrails (`MAX_RUN_COST_USD`, `MAX_DAILY_COST_USD`, `MAX_OUTPUT_TOKENS`).
- `AUTO_API_FALLBACK` defaults to `false` so hitting a CLI subscription rate-limit window never silently incurs API charges without explicit user opt-in.

### 7. Zero Standalone-App Pollution
- AI-Collab stores all conversation history, briefs, profiles, and metadata exclusively in its own `0600` local SQLite database (`data/ai-collab.db`).
- **Claude CLI** runs with `--no-session-persistence --setting-sources "" --tools ""`, writing zero files to `~/.claude/projects`.
- **Antigravity CLI** runs via `agy --print=<prompt>` in headless chat-only mode without touching `Antigravity.app` conversations.
- **Grok CLI** runs with an isolated `GROK_HOME` under `data/grok-home/` with every tool denied, both by a rule in its isolated `config.toml` and by the `--deny '*'` flag on each run, keeping `~/.grok` and standalone Grok apps untouched.

### 8. Browser, Data & Push Hygiene
- **Strict CSP:** Zero `'unsafe-inline'`, `default-src 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, `Referrer-Policy: no-referrer`.
- **XSS & Exfiltration Defense:** Rendered Markdown is sanitized with DOMPurify forbidding `img` (Markdown images are converted to plain external links to prevent tracking-pixel exfiltration), `svg`, `math`, `iframe`, `object`, `embed`, `style`, `form`, `input`, `data-*`, and inline event handlers.
- **Service Worker & Cache:** `sw.js` caches only static application shell assets and **never caches `/api/*` or SSE streams**; offline IndexedDB read cache is wiped on logout.
- **Lock-Screen-Safe Web Push:** Push notification payloads contain only generic status summaries (never prompt or response text), and push subscription endpoints are validated to require `https://` while blocking loopback, link-local, and private IP ranges.
- **Filesystem Permissions & Redaction:** Runtime directories (`data/`, `data/grok-home/`, `data/traces/`, logs, sandbox) use `0700`; sensitive files (`data/ai-collab.db`, `.env`, VAPID keys, `cli-token`, LaunchAgent plists) use `0600`. Structured logs automatically redact secrets and omit raw prompts/responses at default `info` level, and the built-in `secret-guard` `before_turn` hook catches accidentally pasted keys before forwarding them to providers.

---

## Operator Verification Checklist

Before hosting AI-Collab for daily mobile use:
1. Run `npm run doctor -- --redact` and confirm zero security warnings.
2. Confirm Funnel is not enabled on AI-Collab's Serve port (`tailscale funnel status`). An unrelated Funnel on another port should stay off AI-Collab; if 443 is occupied, use `tailscale serve --bg --https=8443 http://127.0.0.1:8787`.
3. Confirm `AI_COLLAB_DEV_NO_AUTH=false`, `ALLOW_NON_LOOPBACK=false`, and `SANDBOX_MODE=strict` (under `launchd`).
4. Confirm `TAILSCALE_ALLOWED_LOGINS` is restricted exclusively to your own Tailscale login.
5. Periodically audit paired devices and automation tokens via the Settings UI or `npm run auth:revoke`.
