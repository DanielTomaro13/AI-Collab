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

Run **Tailscale Serve** in the background so Tailscale terminates automatic Let's Encrypt TLS on port `443` and proxies exclusively over loopback to `127.0.0.1:8787`:

```bash
tailscale serve --bg http://127.0.0.1:8787
```

Verify Serve is active and **Funnel is disabled**:

```bash
tailscale serve status
tailscale funnel status
```

> [!CAUTION]
> **Never run `tailscale funnel` for AI-Collab.** Funnel exposes a service to the public internet. AI-Collab enforces a built-in fail-safe that rejects any request containing `Tailscale-Funnel-Request` with HTTP `403`, but Funnel should always remain completely off.

---

## 4. Pair Your Phone (QR Code or Manual PIN)

Start the server (`npm start` or via `launchd` in Section 7), then generate a short-lived (2–5 min), single-use pairing code on your Mac:

```bash
npm run auth:pair
```

This prints:
- A terminal **QR code** whose URL carries a 256-bit one-time token in the URL fragment (`https://<your-mac>.<your-tailnet>.ts.net/#token=...`), which the PWA immediately exchanges for a `__Host-ai_collab_session` cookie and strips via `history.replaceState`.
- A fallback **manual PIN** (hard-invalidated after 5 failed attempts).

Make sure Tailscale is connected on your phone, scan the QR code (or visit `https://<your-mac>.<your-tailnet>.ts.net` and enter the PIN), and give your device a label (e.g., `iPhone`).

---

## 5. Install to Home Screen (Standalone PWA)

### iOS (Safari — Required for Standalone Mode & Push)
1. Open `https://<your-mac>.<your-tailnet>.ts.net` in **Safari** (not Chrome/Firefox on iOS).
2. Complete pairing so the session cookie is stored.
3. Tap the **Share** button (`□↑`) → **Add to Home Screen** → **Add**.
4. Launch **AI-Collab** from your Home Screen icon. It opens in full-screen standalone mode (`display: standalone`) with safe-area insets and `visualViewport` keyboard clearance.

### Android (Chrome)
1. Open `https://<your-mac>.<your-tailnet>.ts.net` in **Chrome**.
2. Pair your device.
3. Tap the **⋮ menu** → **Install app** (or **Add to Home screen**) → **Install**.

---

## 6. Enable Optional Web Push Notifications

AI-Collab automatically generates a `0600` VAPID keypair in `data/vapid.json` on first boot (override contact metadata via `VAPID_SUBJECT=mailto:owner@example.invalid` in `.env`).

1. Open the installed **Home Screen** AI-Collab PWA (on iOS 16.4+, Web Push works **only** when launched from the Home Screen icon, not inside a Safari tab).
2. Open **Settings → Notifications** and tap **Enable Push Notifications**, then grant permission.
3. Tap **Send Test Push** to confirm delivery.

**Lock-Screen Privacy:** Push payloads never include your prompt or AI responses—only short status alerts such as *"Council finished — Consensus reached"*, *"Council split — Decision needed"*, or *"Relay paused — Tap to retry"*. On iOS, tapping a push uses an IndexedDB `pendingThreadId` handoff so cold-booting the PWA still opens `/t/<threadId>` directly.

---

## 7. Run 24/7 with macOS `launchd` (`scripts/install-launchd.sh`)

To keep AI-Collab running automatically in the background across logins and restarts—while preserving access to macOS Keychain OAuth tokens—install the LaunchAgent:

```bash
./scripts/install-launchd.sh
```

What the installer configures in `~/Library/LaunchAgents/com.ai-collab.server.plist`:
- **`LimitLoadToSessionType = Aqua`** bootstrapped via `launchctl bootstrap gui/$(id -u)` so `claude`, `agy`, and `grok` can read/refresh OAuth tokens from `login.keychain-db`.
- **Explicit `PATH`** including `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
- **`Umask = 63` (`0077`)** so runtime files remain owner-only.
- **Direct `node` execution** (not wrapped in `caffeinate`), while the Node server itself spawns `caffeinate -s -w <process.pid>` (configured via `CAFFEINATE_MODE=ac|always|off`) so graceful `SIGTERM` shutdowns work cleanly and `caffeinate` exits automatically if Node stops.
- Bounded logs under `data/logs/` (`0700`).

To remove the LaunchAgent later (preserving `data/` unless `--purge-data` is passed):

```bash
./scripts/uninstall-launchd.sh
```

> [!WARNING]
> **MacBook Lid-Closed Caveat:** Closing a MacBook lid without an external display + power adapter (clamshell mode) still puts macOS to sleep even when `caffeinate` is active, making the Mac unreachable over Tailscale until woken. A Mac mini / Mac Studio, a clamshell-docked MacBook, or keeping the lid open on AC power keeps AI-Collab reachable 24/7.

---

## 8. "Ask While Walking" — 4-Step iPhone Action Button / Siri Shortcut

AI-Collab's `POST /api/shortcuts/ask` endpoint returns `{ threadId, runId, url }` in **`<200ms`** so it never hits iOS Shortcuts' ~30-second execution timeout. The Council or Parallel run finishes in the background on your Mac and sends a Web Push notification when ready.

### Step 1 — Mint a Scoped Automation Token
1. In the AI-Collab web app, open **Settings → Automation Tokens** (or call `POST /api/tokens`).
2. Create a token labeled e.g. `iPhone Action Button` with scope **`shortcuts:ask`**.
3. Copy the token immediately (only its SHA-256 hash is stored in SQLite; it can be revoked anytime from Settings).

### Step 2 — Create the Shortcut in Apple Shortcuts
Open the **Shortcuts** app on your iPhone, tap **`+`**, name it **Ask AI-Collab**, and add these **4 actions**:

1. **Dictate Text** *(or **Ask for Input** → Text with prompt `"Ask AI-Collab"`)*
2. **Get Contents of URL**:
   - **URL:** `https://<your-mac>.<your-tailnet>.ts.net/api/shortcuts/ask`
   - **Method:** `POST`
   - **Headers:**
     - `Authorization`: `Bearer <YOUR_SCOPED_TOKEN>`
     - `Content-Type`: `application/json`
   - **Request Body:** `JSON`
     - `prompt` *(Text)* → `Dictated Text`
     - `mode` *(Text)* → `council` *(or `parallel`)*
     - `quality` *(Text)* → `fast` *(or `deep`)*
     - `agents` *(Array — optional)* → `["antigravity", "claude", "grok"]`
3. **Get Dictionary Value**: Get `url` from `Contents of URL`.
4. **Show Notification** *(or **Open URLs**)*:
   - Title: `AI-Collab started`
   - Body: `Running on your Mac — tap notification when finished.` *(or pass the `url` directly to **Open URLs** to watch it stream live).*

### Step 3 — Bind to Action Button or Siri
- **iPhone Action Button:** **Settings → Action Button → Shortcut → Ask AI-Collab**.
- **Siri / Lock Screen / Control Center:** Say *"Hey Siri, Ask AI-Collab"* or add the Shortcut to your Control Center / Lock Screen widget.

### Step 4 — Test Over Cellular (5G)
Ensure Tailscale is active on your iPhone, trigger the Action Button, speak a question, and verify you receive a near-instant confirmation followed by a Web Push notification when your Mac finishes the run.
