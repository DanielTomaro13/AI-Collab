# Troubleshooting Guide

Start almost any investigation by running the built-in diagnostic tool on your Mac:

```bash
npm run doctor
# Or when pasting output into a GitHub issue:
npm run doctor -- --redact
```

Below are targeted fixes for the most common issues across iOS PWA caching, Tailscale networking, macOS `launchd` / Keychain OAuth, sleep management, CLI auth expiration, Seatbelt sandboxing, pairing lockouts, and the database.

---

## 1. iOS PWA Stale Service Worker Cache

**Symptoms:** After rebuilding and restarting AI-Collab (`npm run build`), the installed iPhone Home Screen PWA or Mac Dock app still shows an older UI version or misses a new feature. Also confirm you opened the Tailscale HTTPS URL, not `http://127.0.0.1:8787`.

**Why it happens:** AI-Collab's `sw.js` caches only static app-shell assets (never `/api/*` or SSE) and defers activation to a `"New version available"` toast so an in-progress Council stream is never killed mid-flight. On iOS, standalone PWAs can hold onto a waiting Service Worker until the app is closed or reloaded.

**Fix:**
1. Tap **Reload** on the in-app `"New version available"` banner if visible.
2. If iOS did not trigger a Service Worker update check:
   - Swipe up to completely force-close the AI-Collab Home Screen app, then reopen it (triggers a fresh `sw.js` check).
   - If still stale, open **Safari → Settings → Apps → Safari → Advanced → Website Data**, search for your `<your-mac>.<your-tailnet>.ts.net` domain, delete its site data, and re-pair (`npm run auth:pair`).
3. Verify the server is serving fresh built assets by running `npm run build` before restarting `launchd` or `npm start`.

---

## 2. Tailscale MagicDNS, HTTPS Certificates & Accidental Funnel Recovery

### HTTPS / Certificate Errors on `<your-mac>.<your-tailnet>.ts.net`
- Confirm **both MagicDNS and HTTPS Certificates** are enabled in the Tailscale Admin Console (`DNS` tab).
- Confirm Tailscale is connected on **both** your Mac and phone (`tailscale status`).
- Re-apply Serve cleanly. Prefer turning off only AI-Collab's port instead of `tailscale serve reset`, which would also drop unrelated Serve/Funnel listeners:
  ```bash
  tailscale serve --https=443 off
  tailscale serve --bg http://127.0.0.1:8787
  tailscale serve status
  ```
  If Funnel already owns 443, coexist on 8443:
  ```bash
  tailscale serve --bg --https=8443 http://127.0.0.1:8787
  ```
- Verify `.env` has the exact hostname (without `https://`) in `ALLOWED_HOSTS`, including `:8443` when using that port:
  ```dotenv
  ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net
  AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net
  ```
  A mismatch returns `403 FORBIDDEN_HOST`.

### `403 TAILSCALE_USER_DENIED`
- Confirm `TAILSCALE_ALLOWED_LOGINS` in `.env` matches the exact login email Tailscale passes in `Tailscale-User-Login` (check `tailscale status --self`).
- Confirm `ALLOW_NON_LOOPBACK=false` and `HOST=127.0.0.1` (Tailscale identity headers are intentionally ignored when `ALLOW_NON_LOOPBACK=true`).

### `403 TAILSCALE_FUNNEL_BLOCKED` (Accidental Funnel Recovery)
If Funnel is exposing **AI-Collab's own Serve port**, AI-Collab blocks requests with `403` and logs a high-severity warning. Disable Funnel on that port and restore Serve-only mode. Do not run global `tailscale serve off` if other apps share this Mac:

```bash
# Default AI-Collab Serve port
tailscale funnel --https=443 off
tailscale serve --bg http://127.0.0.1:8787
tailscale funnel status
```

If AI-Collab is published on 8443:

```bash
tailscale funnel --https=8443 off
tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

`npm run doctor` fails only when Funnel is exposing AI-Collab's Serve port. An unrelated Funnel on another port is reported as **WARN**.

---

## 3. macOS `launchd` `Aqua` Keychain OAuth Failures & Minimal `PATH`

**Symptoms:** `claude`, `agy`, `grok`, or `codex` work in your interactive terminal, but fail under `launchd` with `CLI_NOT_FOUND` or `CLI_AUTH_EXPIRED` / Keychain access errors.

**Root causes:**
1. **`launchd` runs with a minimal `PATH` (`/usr/bin:/bin`)** that excludes Homebrew (`/opt/homebrew/bin`) and `/usr/local/bin`.
2. **Wrong session type (e.g., `Background` or system `LaunchDaemon`)** cannot access `login.keychain-db`, breaking macOS Keychain OAuth token reads/refreshes.

**Fix:**
1. Reinstall the LaunchAgent using the official script (which sets `LimitLoadToSessionType=Aqua`, `Umask=63`, and explicit `PATH`):
   ```bash
   ./scripts/uninstall-launchd.sh
   ./scripts/install-launchd.sh
   ```
2. Verify the plist is loaded in your GUI `Aqua` domain (`gui/$(id -u)`):
   ```bash
   launchctl print "gui/$(id -u)/com.ai-collab.server" | head -n 40
   ```
3. Check the LaunchAgent logs in `data/logs/` and verify resolved binary paths with `npm run doctor`.
4. If a CLI is installed in a custom directory (e.g., `~/.local/bin`), either set an explicit path in `.env` (`CLAUDE_BIN=...`, `ANTIGRAVITY_BIN=...`, `GROK_BIN=...`, `CODEX_BIN=...`) or reinstall with `./scripts/install-launchd.sh`, which includes `$HOME/.local/bin` in the plist `PATH` and names every CLI that the service would not find.
5. If `launchd` fails after an `fnm` install, re-run `./scripts/install-launchd.sh` from a shell whose `node` is **not** an ephemeral fnm multishell path. The installer resolves a stable Node binary with `realpath` and refuses those temporary paths.

---

## 4. MacBook Sleep & `caffeinate` Assertions

**Symptoms:** Phone shows `"Mac unreachable (sleeping / Tailscale off)"` after a few minutes idle.

**Checks & Fixes:**
1. Check `CAFFEINATE_MODE` in `.env`:
   - `ac` *(default)* — spawns `caffeinate -s -w <node_pid>` (prevents system sleep while on AC power).
   - `always` — spawns `caffeinate -i -w <node_pid>` (prevents idle sleep even on battery).
   - `off` — disables `caffeinate`.
2. Inspect active macOS power assertions:
   ```bash
   pmset -g assertions | grep -i caffeinate
   ```
3. **MacBook Lid-Closed Limitation:** Closing a MacBook lid without an external display + power adapter still sleeps macOS even with `caffeinate`. Keep the lid open on power, dock in clamshell mode with an external monitor, or host on an always-on desktop Mac / Mac mini.
4. Ensure `node` is launched directly by `launchd` (never wrap `node` inside `caffeinate` in the plist, which can swallow `SIGTERM` on shutdown). `scripts/install-launchd.sh` configures this automatically.

---

## 5. CLI OAuth Token Expiration (`claude`, `agy`, `grok`, `codex`)

**Symptoms:** A provider chip shows an `Auth` badge, its reply failed with `CLI_AUTH_EXPIRED`, and Auto and team runs skip it. It stays that way after a health refresh or a restart, until a turn on that provider succeeds or you tell the app you have logged in.

**Fix per provider (run on your Mac):**

- **Claude:**
  ```bash
  claude auth login
  ```
  Verify headless mode still works: `claude -p --output-format stream-json --verbose --no-session-persistence --tools "" <<< "ping"` (never use `--bare` with OAuth!).
- **Antigravity:**
  ```bash
  agy login
  ```
- **Grok (Isolated `GROK_HOME` Note!):**
  Because AI-Collab isolates Grok inside `data/grok-home` (keeping `~/.grok` and standalone Grok apps untouched), re-authenticate using the **same isolated `GROK_HOME`**:
  ```bash
  npm run grok:login
  ```
  *(This helper sets isolated `GROK_HOME` to `AI_COLLAB_GROK_HOME_DIR` when that is set, otherwise `<AI_COLLAB_DATA_DIR>/grok-home`, default `data/grok-home`.)*

- **ChatGPT (optional, own `CODEX_HOME`):**
  ```bash
  npm run codex:login
  ```
  *(Signs in to `<AI_COLLAB_DATA_DIR>/codex-home`; a sign-in in `~/.codex` does not count. `npm run codex:login -- status` shows whether it worked, and `npm run codex:login -- --device-auth` signs in with a code when the browser is on another device.)*

After logging in, do any one of these in the app:

- Tap **Retry** on the failed card.
- Send a new prompt to that provider only (pick it as the single model, or `@mention` it).
- Open **Settings → Agent Status** and tap **I've logged in, try again**. When no provider is ready, the same button is above the message box.

Retry and the new prompt start the CLI once to check the login: if it works, the provider is back in use everywhere, and if it does not, the provider stays paused. The button puts the provider back in use straight away, so an expired login shows up again on its next message. `npm run doctor` shows for Claude, Grok and ChatGPT whether somebody is signed in. Antigravity has no command that AI-Collab can ask, so only its next message shows it.

**Grok does not know the configured model:** model names change between CLI versions. Grok then answers with the CLI's default model, and **Settings → Agent Status** names the setting to change. Run `grok models` for the current names, set `GROK_MODEL_FAST` and `GROK_MODEL_DEEP` in `.env`, and restart AI-Collab.

### ChatGPT

- **"ChatGPT is not set up on this Mac":** it is optional, and everything else works without it. To use it, install the Codex CLI and run `npm run codex:login`.
- **"Your ChatGPT plan's limit is used up":** wait for the reset time shown, or ask another agent. AI-Collab never switches ChatGPT to a paid API.
- **"Your ChatGPT plan does not include Codex":** the account that is signed in cannot use the Codex CLI. Sign in with another account, or change the plan at OpenAI.
- **A model name is refused:** set `CODEX_MODEL_FAST` and `CODEX_MODEL_DEEP` to `default` in `.env` and restart AI-Collab.
- **Nothing for a few minutes, then an answer:** its CLI prints whole messages. It is stopped after 6 minutes without output (three times `STALL_TIMEOUT_MS`).
- **"This version of the Codex CLI does not accept AI-Collab's safety settings":** the CLI is older or newer than AI-Collab expects. Update both. AI-Collab does not start it with fewer settings, because it could then reach your files.
- **It cannot read a project folder:** that is on purpose, see [ChatGPT in the adapters guide](adapters.md#chatgpt-the-codex-cli). Ask another agent instead.

---

## 6. Seatbelt Nested Sandbox Exit `71` (`SANDBOX_MODE=auto`)

**Symptoms:** Spawning a CLI fails with `SANDBOX_ERROR`, `sandbox-exec: sandbox_apply: Operation not permitted`, or exit code **`71`**.

**Why it happens:** macOS Seatbelt (`/usr/bin/sandbox-exec`) **cannot nest**. If you run AI-Collab inside an already-sandboxed IDE terminal, CI runner, or container, calling `sandbox-exec` inside it exits `71`.

**Fix:**
- **In development / nested IDE shells:** Set `SANDBOX_MODE=auto` in `.env`. AI-Collab then runs the CLIs without the sandbox when it does not work. It writes a warning to the log (`sandbox_unavailable`), and **Settings → Agent Status** says so for each agent.
- **In production (`launchd` on your Mac):** Keep `SANDBOX_MODE=strict` (LaunchAgents run outside IDE sandboxes, so Seatbelt works normally and enforces full isolation).
- **Check Seatbelt directly:**
  ```bash
  npm run doctor
  ```
  Look at the Seatbelt probe line—if it fails outside an IDE, confirm `~/.local/state/ai-collab/sandbox` exists as a real `0700` directory (not a symlink) located outside the repository directory.

### A folder named `~` in your home directory

Earlier versions of `./scripts/setup.sh` could create the sandbox in a folder that is really called `~`. Nothing uses that folder. Look inside first, then remove it, **with the quotes exactly as shown**, because `rm -r ~` without them would delete your whole home directory:

```bash
find "$HOME/~"
rm -r "$HOME/~"
```

---

## 7. Pairing PIN Lockout & Session Recovery

**Symptoms:** Phone receives `429 AUTH_PIN_LOCKED` after entering a wrong pairing PIN 5 times, or you lost a paired device and need to invalidate its session immediately.

**Fix:**
1. **Generate a fresh pairing QR / PIN** (the locked PIN is permanently invalidated and cannot be reused):
   ```bash
   npm run auth:pair
   ```
2. **Revoke a single device** from any authenticated browser under **Settings → Phone & Devices**, or **revoke ALL devices immediately** from your Mac terminal (this also tears down all active SSE streams right away):
   ```bash
   npm run auth:revoke
   ```
3. **Revoke a compromised iOS Shortcut token:** Open **Settings → Shortcuts** and revoke the token, or mint a new one with `npm run auth:shortcut-token`.

---

## 8. Auto Routing, Escalate, and Team Progress

**Symptoms:** The composer is not on **`Auto ▾`**, agent chips are missing, **`Ask the whole team →`** does not appear, a Collaborate run does not show **How the team did it** yet, or send fails with `422 PROVIDER_UNAVAILABLE`.

**Checks & Fixes:**
1. **Default Auto composer:** A new thread stores intent `auto`. The pill reads **`Auto ▾`**, or **`Auto (<Name>) ▾`** when only one provider is ready. Placeholder text is **`Ask anything…`**. Agent chips are hidden for **Auto** and **Work Together (Team)** (`Team ▾`).
2. **Mode sheet labels:** Tap the pill to open **How should this run?** Exact cards are **Auto**, **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, and **Relay**.
3. **`422 PROVIDER_UNAVAILABLE`:** Auto found zero routable providers, every `@mention` was unhealthy, or escalate found fewer than two healthy providers. Re-login the CLIs, wait for a quota reset, or run `npm run doctor`. Optional router knobs: `ROUTER_LLM_ENABLED=false` skips the Fast-LLM classifier; `ROUTER_TIMEOUT_MS` (default `8000`, range `200`–`15000`) bounds that classifier.
4. **Missing `Ask the whole team →`:** The button appears only on a completed single-model Parallel turn when at least two providers are ready. Multi-agent Parallel, Council, Relay, and Collaborate turns do not show it.
5. **Looking for the drafts during a live Collaborate run:** Live progress is the **Team progress** card. **How the team did it** appears only after the run finishes, under the unified **Team answer**.
6. **A team shows its plan and nothing happens:** It waits for you. Tap **Start**, or wait until the countdown ends. Turn this off under **Check the team's plan first** in the mode sheet.
7. After a UI rebuild, also rule out a stale PWA cache (Section 1).

---

## 9. Database Backups, Upgrades & Run Trace Inspection

- **Create a WAL-safe online backup** of `data/ai-collab.db`:
  ```bash
  npm run db:backup
  ```
- **Restore from a backup** after stopping the server (`./scripts/uninstall-launchd.sh` or Ctrl+C). Restore refuses to run while a server uses the data folder, refuses a damaged backup, writes a `pre-restore-*.db` safety copy, and requires `--yes`:
  ```bash
  npm run db:restore -- --from data/backups/ai-collab-YYYYMMDD-HHMMSS.db --yes
  ```
  Attached images are files in `data/attachments/` and are not part of a backup. AI-Collab keeps images that the restored database does not know for 7 more days, so a restore can be undone.
- **Before an upgrade of the database,** AI-Collab copies it to `data/backups/before-upgrade-<number>-YYYYMMDD-HHMMSS.db` and keeps the newest three of these copies. To go back to the version of AI-Collab from before, check that version out, stop the server, and restore the copy.
- **"The database needs an upgrade, and the copy that is made first did not work":** nothing was changed. The message says why. Usually the disk is full: free some space (an upgrade can need four times the size of `data/ai-collab.db` for a short time) and start again.
- **"The database file is damaged":** restore the newest backup with the command above. The damaged file is kept in `data/backups/` as `pre-restore-*.db`.
- **"Another AI-Collab server is already running for this data folder":** only one server can use a data folder. The message names its PID; stop that one first. A lock that was left behind by a crash or a power cut is ignored.
- **Inspect a slow or failed run's span timeline** (TTFT, stalls, rate limits, hooks):
  ```bash
  npm run trace:inspect <runId>
  ```
- **Export a redacted trace** safe to attach to a public GitHub issue:
  ```bash
  npm run trace:export <runId> -- --redact
  ```
