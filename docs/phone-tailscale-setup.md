# Phone & Tailscale Setup Guide

This guide walks through hosting AI-Collab privately on your Mac and installing it as a standalone mobile PWA on your iPhone or Android phone over Tailscale HTTPS—with **zero open firewall ports** and optional **iPhone Action Button / Siri Shortcuts** capture.

---

## 1. Enable Tailscale MagicDNS & HTTPS Certificates

1. Install and sign in to **Tailscale** on both your **Mac** and your **phone** using the same tailnet account.
2. Open the [Tailscale Admin Console](https://login.tailscale.com/admin/dns):
   - Under **DNS → MagicDNS**, click **Enable MagicDNS**.
   - Under **DNS → HTTPS Certificates**, click **Enable HTTPS**.
3. Verify your Mac's private Tailscale FQDN from a terminal on your Mac:
   ```bash
   tailscale status --self
   ```
   Note your Mac's MagicDNS hostname, e.g., `<your-mac>.<your-tailnet>.ts.net`, and your Tailscale login email (the email shown in Tailscale admin, e.g., `owner@example.invalid`).

---

## 2. Configure `.env` for Private Remote Access

If you haven't already bootstrapped `.env`, run `./scripts/setup.sh` (or copy `.env.example` to `.env` with `chmod 600 .env`).

Set these security and URL fields in `.env`:

```dotenv
HOST=127.0.0.1
PORT=8787
ALLOW_NON_LOOPBACK=false

# Your Mac's Tailscale MagicDNS hostname (and URL for QR pairing / Mac CLI links)
ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net
AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net

# Restrict Layer 1 Tailscale identity strictly to your own Tailscale login
TAILSCALE_ALLOWED_LOGINS=owner@example.invalid

# Ensure dev auth bypass is OFF for real/remote hosting
AI_COLLAB_DEV_NO_AUTH=false

# Use strict Seatbelt under launchd (or auto in nested dev shells)
SANDBOX_MODE=strict
```

Build and verify your setup:

```bash
npm run build
npm run doctor
```

---

## 3. Expose Privately via Tailscale Serve (and Verify Funnel Is OFF)

Run **Tailscale Serve** in the background so Tailscale terminates automatic Let's Encrypt TLS and proxies exclusively over loopback to `127.0.0.1:8787`.

If port **443** is free:

```bash
tailscale serve --bg http://127.0.0.1:8787
```

If Tailscale Funnel or another Serve app already owns **443**, do **not** clobber that listener. Publish AI-Collab on **8443** instead:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

Then update `.env`:

```dotenv
ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net:8443
AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net:8443
```

Verify Serve is active and **Funnel is not enabled on AI-Collab's port**:

```bash
tailscale serve status
tailscale funnel status
```

An unrelated Funnel on a different port can stay in place; AI-Collab itself must remain Serve-only.

> [!CAUTION]
> **Never run `tailscale funnel` for AI-Collab.** Funnel exposes a service to the public internet. AI-Collab enforces a built-in fail-safe that rejects any request containing `Tailscale-Funnel-Request` with HTTP `403`, but Funnel must never be enabled on AI-Collab's Serve port.

---

## 4. Pair Your Phone (QR Code or Manual PIN)

Start the server (`npm start` or via `launchd` in Section 7), then create a pairing code on your Mac. It works once and for 5 minutes:

```bash
npm run auth:pair
```

This prints:
- A terminal **QR code** whose URL carries a 256-bit one-time token in the URL fragment (`https://<your-mac>.<your-tailnet>.ts.net/#token=...`), which the PWA immediately exchanges for a `__Host-ai_collab_session` cookie and strips via `history.replaceState`.
- A fallback **manual PIN** (hard-invalidated after 5 failed attempts).

Make sure Tailscale is connected on your phone, scan the QR code (or visit `AI_COLLAB_PUBLIC_URL` — `https://<your-mac>.<your-tailnet>.ts.net` or the `:8443` URL — and enter the PIN), and give your device a label (e.g., `iPhone`).

---

## 5. Install as a Standalone App (iPhone, Android, Mac)

Always open the **Tailscale HTTPS URL** from `AI_COLLAB_PUBLIC_URL`. Do **not** install or pin `http://127.0.0.1:8787` on a phone or as a Mac Dock app — that loopback URL is only reachable on the Mac itself and cannot carry Tailscale identity or a Secure cookie from another device.

### iOS (Safari — Required for Standalone Mode & Push)
1. Open `https://<your-mac>.<your-tailnet>.ts.net` (or the `:8443` URL) in **Safari** (not Chrome/Firefox on iOS).
2. Complete pairing so the session cookie is stored.
3. Tap the **Share** button (`□↑`) → **Add to Home Screen** → **Add**.
4. Launch **AI-Collab** from your Home Screen icon. It opens in full-screen standalone mode (`display: standalone`) with safe-area insets and `visualViewport` keyboard clearance.
5. The empty thread shows **Just ask**. The composer defaults to **`Auto ▾`** with placeholder **`Ask anything…`**. Agent chips stay hidden. Type a prompt and send — you do not need to toggle Claude, Grok, or Antigravity first. Auto routes a focused question to the best healthy model, or starts a 4-phase Collaborate team when you ask the agents to work together or the task is a build with several distinct parts. Tap **`Auto ▾`** to open **How should this run?** and choose **Auto**, **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, or **Relay**. Choosing **Work Together (Team)** changes the pill to **`Team ▾`**. Choosing **Single Model**, **Ask Selected**, **Work It Out**, or **Relay** shows the agent chips again.

### After a single-model Auto answer
When Auto finishes with one reply, the feed shows a routing badge such as **`Auto → Claude · …`** and the **`Ask the whole team →`** button. A completed manual **Single Model** or one-agent **Ask Selected** turn also shows **`Ask the whole team →`**. Escalate calls `POST /api/runs/:id/escalate`, keeps the original prompt and answer as context, and starts Collaborate across every currently healthy provider. Escalate needs a completed single-model run and at least two healthy providers.

### Live Team progress and how the team did it
During a Collaborate run, the feed shows a live **Team progress** card (`aria-label="Team progress"`) with the current step, such as **Step 2 of 4: writing**, and one row per agent with what it is doing and for how long. When the plan check is on, a card first shows the plan: change agents, remove parts, add a note, then **Start**. An agent whose subtask needs a teammate's output shows **waiting** and what it waits for. After the run finishes, the unified **Team answer** appears, followed by **How the team did it**: who wrote which part, what the reviewers found, and the full drafts one tap away. If the final merge fails, the **Team answer** is the team's unmerged work, with a short notice above it. Locking the phone does not cancel the run; reopen the Home Screen app to resume the SSE stream.

### Android (Chrome)
1. Open the Tailscale HTTPS URL in **Chrome**.
2. Pair your device.
3. Tap the **⋮ menu** → **Install app** (or **Add to Home screen**) → **Install**.
4. Launch AI-Collab and use the default **`Auto ▾`** composer, **`Ask the whole team →`**, live **Team progress**, and **How the team did it** the same way as on iPhone.

### Mac (Safari — Add to Dock)
1. On the Mac, open the same Tailscale HTTPS URL in **Safari** (for example `https://<your-mac>.<your-tailnet>.ts.net` or the `:8443` URL).
2. Complete pairing if prompted.
3. Choose **File → Add to Dock**.
4. Launch AI-Collab from the Dock icon. Never use `http://127.0.0.1:8787` for the installed Mac app.
5. The Mac window uses the same default **`Auto ▾`** one-box composer, **How should this run?** mode sheet, **`Ask the whole team →`**, live **Team progress**, and **How the team did it** as the phone PWA.

---

## 6. Enable Optional Web Push Notifications

AI-Collab automatically generates a `0600` VAPID keypair in `data/vapid.json` on first boot (override contact metadata via `VAPID_SUBJECT=mailto:owner@example.invalid` in `.env`).

1. Open the installed **Home Screen** AI-Collab PWA (on iOS 16.4+, Web Push works **only** when launched from the Home Screen icon, not inside a Safari tab).
2. Open **Settings → General → Notifications** and tap **Turn on**, then grant permission.
3. Tap **Send Test Notification** to confirm delivery.

**Lock-Screen Privacy:** Push payloads never include your prompt or AI responses—only short status alerts such as *"Council finished — Consensus reached"*, *"Council split — Decision needed"*, or *"Relay paused — Tap to retry"*. On iOS, tapping a push uses an IndexedDB `pendingThreadId` handoff so cold-booting the PWA still opens `/t/<threadId>` directly.

---

## 7. Run 24/7 with macOS `launchd` (`scripts/install-launchd.sh`)

To keep AI-Collab running automatically in the background across logins and restarts—while preserving access to macOS Keychain OAuth tokens—install the LaunchAgent:

```bash
npm run deploy:mac
# or, after setup:
./scripts/install-launchd.sh
```

What the installer configures in `~/Library/LaunchAgents/com.ai-collab.server.plist`:
- **`LimitLoadToSessionType = Aqua`** bootstrapped via `launchctl bootstrap gui/$(id -u)` so `claude`, `agy`, and `grok` can read/refresh OAuth tokens from `login.keychain-db`.
- **Stable Node binary** resolved with `realpath`, refusing ephemeral fnm multishell paths that disappear when the installing shell exits.
- **Explicit `PATH`** including `$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
- **`Umask = 63` (`0077`)** so runtime files remain owner-only.
- **Direct `node` execution** (not wrapped in `caffeinate`), while the Node server itself spawns `caffeinate -s -w <process.pid>` (configured via `CAFFEINATE_MODE=ac|always|off`) so graceful `SIGTERM` shutdowns work cleanly and `caffeinate` exits automatically if Node stops.
- Logs under `data/logs/` (`0700`), rotated/truncated when they grow large.
- Warnings if `.env` is missing `TAILSCALE_ALLOWED_LOGINS`, `ALLOWED_HOSTS`, or `AI_COLLAB_PUBLIC_URL`.
- If Funnel is already active on port 443, the installer recommends `tailscale serve --bg --https=8443 http://127.0.0.1:8787` instead of clobbering 443.

To remove the LaunchAgent later (preserving `data/` unless `--purge-data` is passed):

```bash
./scripts/uninstall-launchd.sh
# Optional: turn off only AI-Collab's Serve port (never global `tailscale serve off`)
./scripts/uninstall-launchd.sh --disable-tailscale
```

> [!WARNING]
> **MacBook Lid-Closed Caveat:** Closing a MacBook lid without an external display + power adapter (clamshell mode) still puts macOS to sleep even when `caffeinate` is active, making the Mac unreachable over Tailscale until woken. A Mac mini / Mac Studio, a clamshell-docked MacBook, or keeping the lid open on AC power keeps AI-Collab reachable 24/7.

---

## 8. "Ask While Walking" — 4-Step iPhone Action Button / Siri Shortcut

AI-Collab's `POST /api/shortcuts/ask` endpoint returns `{ threadId, runId, url }` right away, without waiting for the answer, so it never hits iOS Shortcuts' ~30-second execution timeout. Omit `mode` and `agents` to use Auto routing (the same one-box policy as the PWA). The run finishes in the background on your Mac and sends a Web Push notification when ready.

### Step 1 — Mint a Scoped Automation Token
1. In the AI-Collab web app, open **Settings → Shortcuts** (or run `npm run auth:shortcut-token`, or call `POST /api/tokens`).
2. Create a token labeled e.g. `iPhone Action Button` with scope **`shortcuts:ask`**.
3. Copy the token immediately (only its SHA-256 hash is stored in SQLite; it can be revoked anytime from Settings).

### Step 2 — Create the Shortcut in Apple Shortcuts
Open the **Shortcuts** app on your iPhone, tap **`+`**, name it **Ask AI-Collab**, and add these **4 actions**:

1. **Dictate Text** *(or **Ask for Input** → Text with prompt `"Ask AI-Collab"`)*
2. **Get Contents of URL**:
   - **URL:** `https://<your-mac>.<your-tailnet>.ts.net/api/shortcuts/ask` (use the `:8443` origin if that is your `AI_COLLAB_PUBLIC_URL`)
   - **Method:** `POST`
   - **Headers:**
     - `Authorization`: `Bearer <YOUR_SCOPED_TOKEN>`
     - `Content-Type`: `application/json`
   - **Request Body:** `JSON`
     - `prompt` *(Text)* → `Dictated Text`
     - `quality` *(Text — optional)* → `fast` *(or `deep`)*
     - Leave `mode` and `agents` unset for **Auto**. To force a manual power mode, add `mode` *(Text)* → `collaborate` *(or `parallel` / `council` / `relay`)* and optional `agents` *(Array)* → `["antigravity", "claude", "grok"]`.
3. **Get Dictionary Value**: Get `url` from `Contents of URL`.
4. **Show Notification** *(or **Open URLs**)*:
   - Title: `AI-Collab started`
   - Body: `Running on your Mac — tap notification when finished.` *(or pass the `url` directly to **Open URLs** to watch it stream live).*

### Step 3 — Bind to Action Button or Siri
- **iPhone Action Button:** **Settings → Action Button → Shortcut → Ask AI-Collab**.
- **Siri / Lock Screen / Control Center:** Say *"Hey Siri, Ask AI-Collab"* or add the Shortcut to your Control Center / Lock Screen widget.

### Step 4 — Test Over Cellular (5G)
Ensure Tailscale is active on your iPhone, trigger the Action Button, speak a question, and verify you receive a near-instant confirmation followed by a Web Push notification when your Mac finishes the run.
