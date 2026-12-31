# Phone and Tailscale guide

This guide connects your phone to the AI-Collab on your Mac. The connection is private: [Tailscale](https://tailscale.com/) joins your own devices, no port of your router or firewall is opened, and nothing is reachable from the public internet.

The short version is in the [README](../README.md#set-it-up-on-your-mac). Here is each step in detail.

**On this page:** [1. Tailscale](#1-prepare-tailscale) · [2. Settings](#2-fill-in-env) · [3. Open it to your devices](#3-open-it-to-your-own-devices) · [4. Connect the phone](#4-connect-your-phone) · [5. Add it to the Home Screen](#5-add-it-to-the-home-screen) · [6. Notifications](#6-notifications) · [7. The service on the Mac](#7-the-service-on-the-mac) · [8. Action button and Siri](#8-ask-with-the-action-button-or-siri)

---

## 1. Prepare Tailscale

1. Install Tailscale on the Mac and on the phone, and sign in to the same account on both.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), on the page **DNS**, switch on **MagicDNS** and **HTTPS Certificates**.
3. In a terminal on the Mac, look up the name of your Mac and of your account:
   ```bash
   tailscale whois $(tailscale ip -4)
   ```
   Under **Machine** stands the name of the Mac, such as `<your-mac>.<your-tailnet>.ts.net`, and under **User** the name of your account, usually your email address. `tailscale status` cuts both off.

   If AI-Collab is already on the Mac, `npm run doctor` shows both as finished lines for `.env`.

**"command not found: tailscale"?** The app for the Mac does not always switch this command on by itself. Two ways:

- In the Tailscale app, open **Settings**, look for **CLI integration**, and follow **Show me how**. The version from the App Store may not have this.
- Or use the program inside the app. It takes the same words:
  ```bash
  /Applications/Tailscale.app/Contents/MacOS/Tailscale status
  ```

---

## 2. Fill in `.env`

`./scripts/setup.sh` creates the file `.env` in the AI-Collab folder. `open -e .env` opens it. Fill in these three lines:

```dotenv
# Who may use it: the name of your Tailscale account. A comma stands between two.
TAILSCALE_ALLOWED_LOGINS=owner@example.invalid

# The name of your Mac, and the address that the QR code and links use
ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net
AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net
```

Leave `HOST=127.0.0.1`, `ALLOW_NON_LOOPBACK=false`, and `AI_COLLAB_DEV_NO_AUTH=false` as they are. They keep the app closed to everything except Tailscale.

`npm run doctor` compares the three lines with your Mac and shows the right ones.

Settings are read only at the start. After a change, restart the service:

```bash
launchctl kickstart -k gui/$(id -u)/com.ai-collab.server
```

---

## 3. Open it to your own devices

AI-Collab itself listens only on the Mac (`127.0.0.1:8787`). `tailscale serve` passes it on to your devices with HTTPS:

```bash
tailscale serve --bg http://127.0.0.1:8787
```

It answers with your `https://` address. If it shows a link instead, HTTPS is not yet allowed in your Tailscale network: open the link, allow it, and run the line again.

**If another app already uses port 443,** leave that one alone and take port 8443:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

Then the port belongs into `.env` as well:

```dotenv
ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net:8443
AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net:8443
```

Check the result with `npm run doctor`. `tailscale serve status` should show your address with `(tailnet only)` behind it, not `(Funnel on)`.

> [!CAUTION]
> **Never use `tailscale funnel` for AI-Collab.** Funnel opens an app to the whole internet. AI-Collab refuses every request that comes through Funnel (`403`), but it must not be switched on for its port. A Funnel for another app on another port can stay.

---

## 4. Connect your phone

The server has to run (section 7). Then make a code on the Mac:

```bash
npm run auth:pair
```

This shows a QR code and a PIN. They work once and for five minutes. Five wrong PINs lock them.

1. Switch Tailscale on on the phone.
2. Scan the QR code. Or open your `https://` address and type the PIN.
3. Give the phone a name, such as `iPhone`, so that you recognise it later.

A device that is connected can also make the code for the next one, under **Settings → Phone & Devices → Make a code**. The same page lists all connected devices and signs them out. A device stays connected for 30 days.

**If it does not work:**

| What you see | What to do |
| :--- | :--- |
| `npm run auth:pair` says that your phone cannot open this address | `AI_COLLAB_PUBLIC_URL` in `.env` is empty. Fill it in, restart, and make a new code. |
| The page does not open at all | Is Tailscale on, on both devices? Then `npm run doctor` on the Mac. |
| Only a line with `FORBIDDEN_HOST` | The name in the address is not in `ALLOWED_HOSTS`. With port 8443, the port belongs there too. |
| **Your Tailscale account** | The address is right, but the account of the phone is not in `TAILSCALE_ALLOWED_LOGINS`. |
| **Wrong address** | You opened `http://127.0.0.1:8787` or another address that does not go through Tailscale. Use the `https://` address. |

The QR code carries a one-time token behind the `#` of the address. The app exchanges it for a cookie and removes it from the address.

---

## 5. Add it to the Home Screen

Always use the `https://` address from `AI_COLLAB_PUBLIC_URL`, on the Mac too. `http://127.0.0.1:8787` works only on the Mac itself, and not at all once `TAILSCALE_ALLOWED_LOGINS` is set.

**iPhone.** Open the address in **Safari**, connect the phone (section 4), then tap **Share → Add to Home Screen → Add**. Notifications need this step.

**Android.** Open the address in **Chrome**, connect the phone, then tap **⋮ → Install app** (or **Add to Home screen**).

**Mac.** Open the address in **Safari**, connect the browser, then choose **File → Add to Dock**.

**To say yes for connections,** each device needs one more step: **Library → Connections**, with a number from your Mac. The [README](../README.md#let-your-phone-say-yes) describes it. Face ID belongs to the address at which you set it up. If your Mac gets another `https://` address, set it up again.

The app is the same everywhere. How to ask, see who does what, and step in is in the [README](../README.md#ask-a-question). You can lock the phone or close the app at any time: the agents go on, and the app catches up when you open it.

---

## 6. Notifications

AI-Collab can tell you when an answer is ready or when it needs you.

1. On an iPhone, open the app from the **Home Screen**. In a Safari tab, notifications are not possible (iOS 16.4 or newer is needed).
2. Open **Settings → General → Notifications**, tap **Turn on**, and allow them.
3. Tap **Send a test**.

The lock screen never shows your question, the name of the conversation, of a file, or of a scheduled task, or an answer, only a short line such as:

- *Claude has answered*
- *The team is done. A decision waits for you.*
- *The answers are ready. 3 files are waiting for you.*
- *Claude has answered. 1 file is ready for you.*
- *Your team's plan is ready to check*
- *The team has questions for you*
- *Your message was not sent. Tap to see why.*
- *Your workflow is ready.*
- *Your 6:50 task is ready.*
- *Your 6:50 task did not run, because your Mac was asleep.*
- *An agent needs your yes. Tap to look.*
- *A connection needs your sign-in on the Mac.*

A tap opens the conversation. A phone that was off gets the message up to a day later, the one about a plan only as long as the plan waits, and the one about a yes only as long as you can still answer. The keys for sending are created by themselves in `data/vapid.json`. `VAPID_SUBJECT` in `.env` can hold a contact address for the notification services.

---

## 7. The service on the Mac

```bash
npm run deploy:mac               # gets the packages, builds, and starts the service
./scripts/install-launchd.sh     # only builds and starts the service
```

Both are for the first installation and for every later one. They stop the old service, start the new one, and wait up to a minute for its answer. They end with one of these:

| What they say | What it means |
| :--- | :--- |
| **AI-Collab is running.** | All is well. |
| "AI-Collab could not start. It says: …" | The reason stands below, for example a wrong value in `.env`. Put it right and run the line again. |
| "AI-Collab has not answered yet." | The first start after an update can take a few minutes, because the database is prepared. Wait, then run `npm run doctor`. |
| "AI-Collab already runs outside of the service" | You started it in a terminal window. Stop it there with **Ctrl+C**; the service takes over. |
| "macOS did not start the service" | Wait a minute and run `./scripts/install-launchd.sh` again. If that does not help, restart the Mac first. |

The service `com.ai-collab.server` starts by itself when you log in to the Mac. For those who want the details:

- It is a LaunchAgent in `~/Library/LaunchAgents/com.ai-collab.server.plist`, in your own session (`LimitLoadToSessionType = Aqua`), so that the agents' programs can read their sign-in from the keychain.
- It starts `node` directly, with a fixed path to the program. With Homebrew that path stays the same when Node.js is updated. If you change how Node.js is installed, run the installer again. It refuses the temporary paths of `fnm`.
- It sets a `PATH` that includes Homebrew and `~/.local/bin`, and names each agent's program that it would not find there.
- It always uses the strict sandbox (`SANDBOX_MODE=strict`), whatever `.env` says.
- Files are readable only for you (`Umask = 63`). The log is `data/logs/server.log`. A new file is begun when it gets large. What goes wrong before the log is open stands in `data/logs/launchd-stderr.log`.
- It warns when one of the three lines from section 2 is missing.

The server keeps the Mac awake with `caffeinate`. `CAFFEINATE_MODE` in `.env` decides when: `ac` (on power, the default), `always`, or `off`.

> [!WARNING]
> **A closed MacBook sleeps**, even on power, unless a display is connected. While it sleeps, the phone cannot reach it. Keep the lid open, connect a display and power, or use a Mac mini or Mac Studio. [Scheduled tasks](../README.md#scheduled-tasks) do not run while it sleeps either, and AI-Collab cannot wake it.

To remove the service and keep your data:

```bash
./scripts/uninstall-launchd.sh
./scripts/uninstall-launchd.sh --disable-tailscale   # also closes AI-Collab's Tailscale port
```

---

## 8. Ask with the Action button or Siri

You speak a question, the Mac starts the work, and the phone gets a notification when it is done. The shortcut does not wait for the answer, so the time limit of iOS shortcuts does not matter.

**1. Make a key.** Open **Settings → Shortcuts**, give the key a name, tap **Make a key**, and copy it. It is shown only once. In a terminal, `npm run auth:shortcut-token` does the same. The key can only ask questions, nothing else. You can delete it on the same page.

**2. Build the shortcut.** In Apple's **Shortcuts** app, tap **+**, call it **Ask AI-Collab**, and add four actions:

1. **Dictate Text** (or **Ask for Input**)
2. **Get Contents of URL**
   - **URL:** `https://<your-mac>.<your-tailnet>.ts.net/api/shortcuts/ask` (with `:8443` if you use that port)
   - **Method:** `POST`
   - **Headers:** `Authorization` with the value `Bearer <your key>`, and `Content-Type` with the value `application/json`
   - **Request Body:** `JSON`, with a text field `prompt` that holds the **Dictated Text**
3. **Get Dictionary Value:** `url` from **Contents of URL**
4. **Show Notification** with a text such as "AI-Collab started", or **Open URLs** with the `url` to watch it work

Without more fields, Auto decides who answers. A team that starts this way does not wait for you to check its plan. These fields are optional:

| Field | Values |
| :--- | :--- |
| `quality` | `fast` or `deep` |
| `mode` | `collaborate` (a team), `council` (Work It Out), `parallel` (Ask Selected), or `relay` |
| `agents` | A list of `claude`, `antigravity`, `grok`, `codex` |

**3. Put it on the button.** On the iPhone: **Settings → Action Button → Shortcut → Ask AI-Collab**. Siri knows it by its name: "Hey Siri, Ask AI-Collab".

**4. Try it** away from your Wi-Fi, with Tailscale switched on. The first notification comes from the shortcut, the second one from AI-Collab when the answer is ready.
