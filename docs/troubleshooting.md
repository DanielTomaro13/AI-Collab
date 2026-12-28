# Troubleshooting guide

Start with the check on your Mac. It tests every part and says what to do:

```bash
npm run doctor
npm run doctor -- --redact   # without names and addresses, for a GitHub issue
```

The most common problems are in a [table in the README](../README.md#when-something-is-wrong). This guide has the causes and the rarer cases.

**On this page:** [1. Old version on the phone](#1-the-phone-shows-an-old-version) · [2. Tailscale](#2-tailscale-certificates-and-funnel) · [3. Service cannot find or use an agent](#3-the-service-cannot-find-or-use-an-agents-program) · [4. Mac unreachable](#4-the-mac-cannot-be-reached) · [5. Signing in again](#5-an-agent-has-to-sign-in-again) · [6. Sandbox](#6-the-sandbox-does-not-start) · [7. PIN, lost phone](#7-pin-lost-phone-lost-key) · [8. Auto and teams](#8-auto-and-teams) · [9. Backups and the database](#9-backups-upgrades-and-the-database) · [10. A slow or failed run](#10-look-into-a-slow-or-failed-run)

---

## 1. The phone shows an old version

The app on the phone keeps its own copy of the screens, never of the API. A new copy waits until no run is going on in the open conversation; then the app says **There is a new version**.

1. Tap **Reload** in that message.
2. No message? Close the app completely and open it again. That makes it look for a new version.
3. Still old? Did `npm run build` run on the Mac, and was the service restarted after it? Is the app the one from your `https://` address, not from `http://127.0.0.1:8787`?
4. The last resort on an iPhone: in the **Settings** app, open **Apps → Safari → Advanced → Website Data**, delete the entry of your Mac, and connect the phone again (`npm run auth:pair`).

---

## 2. Tailscale, certificates, and Funnel

### The address does not open, or the certificate is wrong

- In the Tailscale admin console, on the page **DNS**, both **MagicDNS** and **HTTPS Certificates** have to be on.
- Tailscale has to be connected on the Mac and on the phone (`tailscale status`).
- Set up the port again. Switch off only AI-Collab's port, because `tailscale serve reset` would also remove your other apps:
  ```bash
  tailscale serve --https=443 off
  tailscale serve --bg http://127.0.0.1:8787
  tailscale serve status
  ```
  If another app owns port 443, use 8443, as in the [phone guide](phone-tailscale-setup.md#3-open-it-to-your-own-devices).

### `403 FORBIDDEN_HOST`

The address in the browser is not in `ALLOWED_HOSTS`. Write the name there without `https://`, and with `:8443` when you use that port. Restart afterwards.

### `403 TAILSCALE_USER_DENIED`

- `TAILSCALE_ALLOWED_LOGINS` has to be exactly the login of your Tailscale account (`tailscale status --self`).
- `HOST=127.0.0.1` and `ALLOW_NON_LOOPBACK=false` have to stay. AI-Collab does not trust Tailscale's word about who you are when `ALLOW_NON_LOOPBACK=true`.

### `403 TAILSCALE_FUNNEL_BLOCKED`

Funnel is on for AI-Collab's port, so it was open to the internet. AI-Collab refused those requests and wrote a warning to its log. Switch Funnel off for this port only:

```bash
tailscale funnel --https=443 off      # or --https=8443
tailscale serve --bg http://127.0.0.1:8787
tailscale funnel status
```

With port 8443, the second line is `tailscale serve --bg --https=8443 http://127.0.0.1:8787`. `npm run doctor` fails only when Funnel opens AI-Collab's own port. A Funnel on another port is a **WARN**.

---

## 3. The service cannot find or use an agent's program

**What you see:** `claude`, `agy`, `grok`, or `codex` works in your terminal, but the app says `CLI_NOT_FOUND` or `CLI_AUTH_EXPIRED`.

**Why:** a service on macOS knows only a few folders with programs, and only a service in your own session can read the keychain, where the sign-in is kept.

1. Install the service again. This sets both right and names every program that it would not find:
   ```bash
   ./scripts/install-launchd.sh
   ```
2. If a program is in an unusual folder, write its full path into `.env` (`CLAUDE_BIN`, `ANTIGRAVITY_BIN`, `GROK_BIN`, `CODEX_BIN`) and restart.
3. If Node.js comes from `fnm`, run the installer from a terminal whose `node` is not a temporary path of `fnm`. The installer refuses such a path, because it disappears.
4. Look at the service and its logs:
   ```bash
   launchctl print "gui/$(id -u)/com.ai-collab.server" | head -n 40
   tail -n 50 data/logs/launchd-stderr.log
   ```

---

## 4. The Mac cannot be reached

**What you see:** the app says **Mac unreachable**, and that your Mac may be asleep or Tailscale off. You can still read the conversations that are saved on the phone.

1. Wake the Mac, check that Tailscale is on, and tap **Retry**.
2. If the Mac falls asleep too often, look at `CAFFEINATE_MODE` in `.env`:
   - `ac` *(default)*: no sleep while the Mac has power (`caffeinate -s`).
   - `always`: no sleep from being idle, also on battery (`caffeinate -i`).
   - `off`: AI-Collab does not keep the Mac awake.
3. **A closed MacBook sleeps all the same,** unless a display and power are connected.
4. This shows whether the Mac is being kept awake:
   ```bash
   pmset -g assertions | grep -i caffeinate
   ```

---

## 5. An agent has to sign in again

**What you see:** the agent says **Log in**, its answer failed with `CLI_AUTH_EXPIRED`, and Auto and teams leave it out. This does not go away with time or a restart.

**1. Sign in on the Mac:**

| Agent | Command | Good to know |
| :--- | :--- | :--- |
| Claude | `claude auth login` | |
| Antigravity | `agy login` | It has no command that AI-Collab could ask whether somebody is signed in. Only its next answer shows it. |
| Grok | `npm run grok:login` | AI-Collab has a sign-in of its own in `data/grok-home`. The one in `~/.grok` does not count. |
| ChatGPT | `npm run codex:login` | A sign-in of its own in `data/codex-home`. With `-- status` it shows whether it worked, with `-- --device-auth` you sign in with a code from another device. |

**2. Tell the app.** One of these is enough:

- Tap **Retry** on the answer that failed.
- Send a question to this agent only.
- Open **Settings → General** and tap **I've logged in, try again**. When no agent is ready, the same button is above the prompt.

The first two start the program once to see whether the sign-in works. The button puts the agent back in use at once, so a sign-in that is still wrong shows up with its next answer.

### A model name is not known

Model names change with new versions. Grok and ChatGPT then answer with the model that their program chooses, and **Settings → General** names the setting to change. For Grok, `grok models` shows the current names for `GROK_MODEL_FAST` and `GROK_MODEL_DEEP`. For ChatGPT, set `CODEX_MODEL_FAST` and `CODEX_MODEL_DEEP` to `default`. Then restart.

### ChatGPT

- **"ChatGPT is not set up on this Mac":** it is optional. To use it, install the Codex CLI and run `npm run codex:login`.
- **"Your ChatGPT plan's limit is used up":** wait for the time shown, or ask another agent. AI-Collab never switches ChatGPT to a paid API.
- **"Your ChatGPT plan does not include Codex":** sign in with another account, or change the plan at OpenAI.
- **Nothing for a few minutes, then an answer:** its program prints whole messages. It is stopped after 6 minutes without output (three times `STALL_TIMEOUT_MS`).
- **"This version of the Codex CLI does not accept AI-Collab's safety settings":** the program is older or newer than AI-Collab expects. Update both. AI-Collab does not start it with fewer settings, because it could then reach your files.
- **It cannot read a project folder:** that is on purpose, see the [adapters guide](adapters.md#chatgpt-the-codex-cli). Ask another agent instead.

---

## 6. The sandbox does not start

**What you see:** `SANDBOX_ERROR`, `sandbox-exec: sandbox_apply: Operation not permitted`, or exit code **`71`**.

**Why:** the macOS sandbox cannot run inside another sandbox. This happens when AI-Collab is started from the terminal of an editor, or from another tool, that is in a sandbox itself.

- **On your Mac, as a service:** this does not happen, because the service runs outside of such tools. It always uses `SANDBOX_MODE=strict`, which refuses to start an agent without the sandbox.
- **While developing:** use `SANDBOX_MODE=auto`. If the sandbox does not work, the agents run without it, `sandbox_unavailable` is in the log, and **Settings → General** says so for each agent.
- `npm run doctor` tries the sandbox (**macOS Seatbelt**). If that fails in a normal terminal, check that `~/.local/state/ai-collab/sandbox` is a real folder, not a link, and outside of the AI-Collab folder.

### A folder named `~` in your home folder

Early versions of `./scripts/setup.sh` could create the sandbox in a folder that is really called `~`. Nothing uses it. Look inside first, then remove it **with the quotes exactly as shown**, because `rm -r ~` without them would delete your whole home folder:

```bash
find "$HOME/~"
rm -r "$HOME/~"
```

---

## 7. PIN, lost phone, lost key

- **The PIN no longer works** (`429 AUTH_PIN_LOCKED`): five wrong tries lock a code, and after many tries in five minutes you have to wait. Make a new code with `npm run auth:pair`.
- **You lost a phone:** open **Settings → Phone & Devices** on another device and sign out the lost one. Or sign out all devices at once on the Mac. Both take effect right away, also for open connections:
  ```bash
  npm run auth:revoke
  ```
- **Someone else has the key of a shortcut:** delete it under **Settings → Shortcuts** and make a new one there.

---

## 8. Auto and teams

- **"No agent is ready"**, or `422 PROVIDER_UNAVAILABLE`: nobody is signed in, or everybody has reached a limit. For a team, two agents have to be ready. The app and `npm run doctor` show who is ready.
- **Auto chooses badly or slowly:** Auto first uses rules and asks a fast model only when it is not sure. `ROUTER_LLM_ENABLED=false` switches that question off, and `ROUTER_TIMEOUT_MS` (default `8000`, from `200` to `15000`) limits how long it may take. You can always choose yourself in the menu behind **Auto**.
- **`Ask the whole team →` is missing:** it is there only below a finished answer from a single agent, and only when at least two agents are ready.
- **A team shows its plan and nothing happens:** it waits for you. Tap **Start**, or wait until the time runs out. To switch this off, choose **Never** under **Check the team's plan first** in the menu.
- **An agent got no part:** the task had fewer parts than agents, the agent is set to **Less**, or its subscription is nearly used up. The app names an agent that gets no part. The setting and the subscriptions are in **Who does what**.
- **A part changed hands:** the first agent failed or was stopped, or you gave the part to somebody else.
- **Where are the drafts of a team?** While it works, tap a bar to read that text. Afterwards everything is under **How the team did it**, below the **Team answer**.

---

## 9. Backups, upgrades, and the database

- **Make a copy** of `data/ai-collab.db`. This works while the app runs:
  ```bash
  npm run db:backup
  ```
- **Go back to a copy.** Stop the service first, and start it again afterwards. The command refuses to run while a server uses the data, refuses a damaged copy, and keeps the database it replaces as `data/backups/pre-restore-….db`:
  ```bash
  ./scripts/uninstall-launchd.sh
  npm run db:restore -- --from data/backups/ai-collab-YYYYMMDD-HHMMSS.db --yes
  ./scripts/install-launchd.sh
  ```
  Devices and keys that you removed since then stay removed. If the damaged database cannot tell, the command says so: check the devices in Settings, or run `npm run auth:revoke`.
- **Pictures** are files in `data/attachments/` and are not part of a copy. AI-Collab keeps pictures that the restored database does not know for 7 more days, so you can undo it.
- **Before an upgrade of the database,** AI-Collab copies it to `data/backups/before-upgrade-<number>-YYYYMMDD-HHMMSS.db` and keeps the newest three of these copies. An older AI-Collab is not made for an upgraded database. To go back, get the older version, stop the server, and restore this copy.
- **"The database needs an upgrade, and the copy that is made first did not work":** nothing was changed. The message says why. Usually the disk is full: free some space (an upgrade can need four times the size of `data/ai-collab.db` for a short time) and start again.
- **"The database file is damaged":** go back to the newest copy as above.
- **"Another AI-Collab server is already running for this data folder":** only one server can use a data folder. The message names its process number; stop that one first. What a crash or a power cut leaves behind is ignored.

---

## 10. Look into a slow or failed run

Every run has a record of its steps without any text of yours: times, waits, limits, and errors.

```bash
npm run trace:inspect <runId>
npm run trace:export <runId> -- --redact   # safe to attach to a public issue
```
