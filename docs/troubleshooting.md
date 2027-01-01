# Troubleshooting guide

Start with the check on your Mac. It tests every part and says what to do:

```bash
npm run doctor
npm run doctor -- --redact   # without names and addresses, for a GitHub issue
```

The most common problems are in a [table in the README](../README.md#when-something-is-wrong). This guide has the causes and the rarer cases.

**On this page:** [1. Old version on the phone](#1-the-phone-shows-an-old-version) · [2. Tailscale](#2-tailscale-certificates-and-funnel) · [3. Service cannot find or use an agent](#3-the-service-cannot-find-or-use-an-agents-program) · [4. Mac unreachable](#4-the-mac-cannot-be-reached) · [5. Signing in again](#5-an-agent-has-to-sign-in-again) · [6. Sandbox](#6-the-sandbox-does-not-start) · [7. PIN, lost phone](#7-pin-lost-phone-lost-key) · [8. Auto and teams](#8-auto-and-teams) · [9. Backups and the database](#9-backups-upgrades-and-the-database) · [10. A slow or failed run](#10-look-into-a-slow-or-failed-run) · [11. File changes](#11-suggested-file-changes) · [12. Files and PDFs](#12-files-and-pdfs-in-a-message) · [13. Messages for later](#13-messages-for-later-and-try-again) · [14. Teams of your own](#14-teams-of-your-own) · [15. The library and scheduled tasks](#15-the-library-and-scheduled-tasks) · [16. Connections](#16-connections) · [17. Other AIs](#17-other-ais) · [18. What your AIs remember](#18-what-your-ais-remember) · [19. Workspaces](#19-workspaces) · [20. All error codes](#20-all-error-codes)

---

## 1. The phone shows an old version

The app on the phone keeps its own copy of the screens, never of the API. A new copy waits until no run is going on in the open conversation; then the app says **There is a new version**.

1. Tap **Reload** in that message.
2. No message? Close the app completely and open it again. That makes it look for a new version.
3. Still old? Did `npm run deploy:mac` run on the Mac after the update? Is the app the one from your `https://` address, not from `http://127.0.0.1:8787`?
4. The last resort on an iPhone: in the **Settings** app, open **Apps → Safari → Advanced → Website Data**, delete the entry of your Mac, and connect the phone again (`npm run auth:pair`).

---

## 2. Tailscale, certificates, and Funnel

### The address does not open, or the certificate is wrong

- In the Tailscale admin console, on the page **DNS**, both **MagicDNS** and **HTTPS Certificates** have to be on.
- Tailscale has to be connected on the Mac and on the phone (`tailscale status`). If the Mac says "command not found", see the [phone guide](phone-tailscale-setup.md#1-prepare-tailscale).
- Set up the port again. Switch off only AI-Collab's port, because `tailscale serve reset` would also remove your other apps:
  ```bash
  tailscale serve --https=443 off
  tailscale serve --bg http://127.0.0.1:8787
  tailscale serve status
  ```
  If another app owns port 443, use 8443, as in the [phone guide](phone-tailscale-setup.md#3-open-it-to-your-own-devices).

### `403 FORBIDDEN_HOST`

The address in the browser is not in `ALLOWED_HOSTS`. Write the name there without `https://`, and with `:8443` when you use that port. Restart afterwards.

### "Your Tailscale account", or `403 TAILSCALE_USER_DENIED`

- `TAILSCALE_ALLOWED_LOGINS` has to be exactly the name of the Tailscale account that the phone uses. The Tailscale app on the phone shows it. `tailscale whois $(tailscale ip -4)` shows the one of the Mac. `tailscale status` cuts the name off. Restart afterwards.
- "This device has changed its account": the phone was connected with another account that is allowed too. Go back to that one in the Tailscale app, or sign the device out under **Settings → Phone & Devices** on the Mac and connect it again.
- `HOST=127.0.0.1` and `ALLOW_NON_LOOPBACK=false` have to stay. AI-Collab does not trust Tailscale's word about who you are when `ALLOW_NON_LOOPBACK=true`.

### `403 TAILSCALE_FUNNEL_BLOCKED`

Funnel is on for AI-Collab's port, so it was open to the internet. AI-Collab refused those requests and wrote a warning to its log. Switch Funnel off for this port only:

```bash
tailscale funnel --https=443 off      # or --https=8443
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status
```

The first line also takes the private address away, so the second one is needed. With port 8443 it is `tailscale serve --bg --https=8443 http://127.0.0.1:8787`. The last line should show `(tailnet only)` behind the address. `npm run doctor` fails only when Funnel opens AI-Collab itself. A Funnel for another app is a **WARN**.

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
   tail -n 50 data/logs/server.log data/logs/launchd-stderr.log
   ```

### The service does not run

`npm run doctor` says so under **Service on this Mac**. `./scripts/install-launchd.sh` starts it again, and shows the reason when it cannot start. The [phone guide](phone-tailscale-setup.md#7-the-service-on-the-mac) lists what it can say.

---

## 4. The Mac cannot be reached

**What you see:** the app says **Mac unreachable**, and that your Mac may be asleep or Tailscale off. You can still read the conversations that are saved on the phone: the last 25 that you opened there. The others are marked **Only on your Mac** and open again once the Mac can be reached. Searching, archived conversations, and looking at changed files need the Mac as well.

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
| Antigravity | `agy login` | Before version 1.5.28 it cannot say whether somebody is signed in. Then only its next answer shows it. On a headless Linux server, use `agy login --no-browser`. AI-Collab then lets `agy` use that file login for the doctor, the sign-in check and runs. |
| Grok | `npm run grok:login` | AI-Collab has a sign-in of its own in `data/grok-home`. The one in `~/.grok` does not count. |
| ChatGPT | `npm run codex:login` | A sign-in of its own in `data/codex-home`. With `-- status` it shows whether it worked, with `-- --device-auth` you sign in with a code from another device. |

**2. Tell the app.** One of these is enough:

- Tap **Retry** on the answer that failed.
- Send a question to this agent only.
- Open **Your AIs**, tap the agent, and then **I've logged in, try again**. When no agent is ready, the same button is above the prompt.

The first two start the program once to see whether the sign-in works. The button puts the agent back in use at once, so a sign-in that is still wrong shows up with its next answer.

### A model name is not known

Model names change with new versions. Grok and ChatGPT then answer with the model that their program chooses, and the page of the agent under **Your AIs** names the setting to change. That page also shows which models are set and which one wrote its last answer. For Grok, `grok models` shows the current names for `GROK_MODEL_FAST` and `GROK_MODEL_DEEP`. For ChatGPT, set `CODEX_MODEL_FAST` and `CODEX_MODEL_DEEP` to `default`. Then restart.

### ChatGPT

- **"ChatGPT is not set up on this Mac":** it is optional. To use it, install the Codex CLI and run `npm run codex:login`.
- **"Your ChatGPT plan's limit is used up":** wait for the time shown, or ask another agent. AI-Collab never switches ChatGPT to a paid API.
- **"Your ChatGPT plan does not include Codex":** sign in with another account, or change the plan at OpenAI.
- **Nothing for a few minutes, then an answer:** its program prints whole messages. It is stopped after 6 minutes without output (three times `STALL_TIMEOUT_MS`).
- **"This version of the Codex CLI does not accept AI-Collab's safety settings":** the program is older or newer than AI-Collab expects. Update both. AI-Collab does not start it with fewer settings, because it could then reach your files.
- **It cannot read a project folder:** that is on purpose, see the [adapters guide](adapters.md#chatgpt-the-codex-cli). Ask another agent, or switch on **Suggest file changes** for this folder: then the app sends ChatGPT the files it needs as text.

---

## 6. The sandbox does not start

**What you see:** `SANDBOX_ERROR`, `sandbox-exec: sandbox_apply: Operation not permitted`, or exit code **`71`**.

**Why:** the macOS sandbox cannot run inside another sandbox. This happens when AI-Collab is started from the terminal of an editor, or from another tool, that is in a sandbox itself.

- **On your Mac, as a service:** this does not happen, because the service runs outside of such tools. It always uses `SANDBOX_MODE=strict`, which refuses to start an agent without the sandbox.
- **While developing:** use `SANDBOX_MODE=auto`. If the sandbox does not work, the agents run without it, `sandbox_unavailable` is in the log, and the page of each agent under **Your AIs** says so.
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
  It can then no longer say yes for connections either. Until then, somebody who knows the code of that phone could.
- **Someone else has the key of a shortcut:** delete it under **Settings → Shortcuts** and make a new one there.

---

## 8. Auto and teams

- **"No agent is ready"**, or `422 PROVIDER_UNAVAILABLE`: nobody is signed in, or everybody has reached a limit. Without any of the four, [link another AI](other-ais.md). The message box says why, and which agent is back first and when. For a team, two agents have to be ready. The app and `npm run doctor` show who is ready.
- **Auto chooses badly or slowly:** Auto first uses rules and asks a fast model only when it is not sure. `ROUTER_LLM_ENABLED=false` switches that question off, and `ROUTER_TIMEOUT_MS` (default `8000`, from `200` to `15000`) limits how long it may take. You can always choose yourself in the menu behind **Auto**.
- **`Ask the whole team →` is missing:** it is there only below a finished answer from a single agent, and only when at least two agents are ready.
- **A team shows its plan and nothing happens:** it waits for you. Tap **Start**, or wait until the time runs out. After **Wait for me**, or once you have changed something in the plan, there is no time limit any more and it waits for you. To switch this off, choose **Never** under **Check the team's plan first** in the menu.
- **An agent got no part:** the task had fewer parts than agents, the agent is set to **Less**, or its subscription is nearly used up. The app names an agent that gets no part. Both are on its page under **Your AIs**, and the setting is also in **Who does what**.
- **A part changed hands:** the first agent failed or was stopped, or you gave the part to somebody else.
- **Where are the drafts of a team?** While it works, tap a bar to read that text. Afterwards everything is under **How the team did it**, below the **Team answer**.

---

## 9. Backups, upgrades, and the database

- **Make a copy** of `data/ai-collab.db`. This works while the app runs:
  ```bash
  npm run db:backup
  ```
- **Go back to a copy.** Stop the service first, and start it again afterwards. The command refuses to run while a server uses the data, refuses a damaged copy, and keeps the database it replaces as `data/backups/pre-restore-….db`, each one under a name of its own:
  ```bash
  ./scripts/uninstall-launchd.sh
  npm run db:restore -- --from data/backups/ai-collab-YYYYMMDD-HHMMSS.db --yes
  ./scripts/install-launchd.sh
  ```
  Devices and keys that you removed since then stay removed. If the damaged database cannot tell, the command says so: check the devices in Settings, or run `npm run auth:revoke`.
- **Pictures and files you added** are in `data/attachments/` and are not part of a copy. After a move of the folder or on another Mac they work again as soon as they are in `data/attachments/` there. AI-Collab keeps those that the restored database does not know for 7 more days, so you can undo it.
- **Your project folders** stay as they are when you go back to a copy. Only if AI-Collab was stopped in the middle of writing to one, the command first puts those files back. Changes that you applied after the copy was made stay in your folders, but the app can no longer undo them; the command names these folders. Suggested changes that waited then wait again. Messages for later in the copy are not sent; the app says "Not sent. An older backup was restored." and keeps their text. A workflow that was at work in the copy waits until you go on with it. Scheduled tasks that you paused or deleted since then stay paused, and times that are over are not made up for. The command says how many it paused; on another Mac, where none were on yet, that can be all of them. If the current database cannot tell which ones were on, the command says that they are on again. In both cases look through them in the **Library**. Tasks that use a connection always wait for a new yes from you.
- **Your connections** come back without what you have taken away since: one that you switched off everywhere stays off, one that you removed is back but switched off, agents and tools that you forbade stay forbidden, and what you corrected under **Only looks things up** stays corrected. In conversations all connections are off: the command says "Connections are off in all conversations, so switch them on again where you need them." If the current database cannot tell what you have changed since, or when you take a restore back, the command says "Your connections are as they were when this backup was made." Look through them then. One that you connected after the copy was made is not in it: the command names it, and you connect it again. Sign-ins and keys are in `data/connections/` and never in a copy, so on another Mac you sign in again. Programs have to be connected again there.
- **What agents may use** never grows by a restore: web search, project files and file changes that you have forbidden an agent since then stay forbidden, a folder that you took away stays away, and one that you closed for changes stays closed. The command names each of them. On another Mac, or when the current database cannot tell, it says that everything is as it was when the backup was made. Look at it under **Your AIs** then.
- **AIs that you linked** are all switched off after a restore, and the app chooses none by itself: "AIs that you linked are switched off. Look through them: npm run ais". The files in `data/linked/` with their keys are never in a copy. So on the same Mac you only switch them on again, and on another Mac you link them once more. One that you removed since then stays removed.
- **What your AIs remember** is as it was when the copy was made. The command says so, and how many things are in it again that you had deleted since; look at them under **Your AIs**. Things that you added since are not in it. What was remembered only for a linked AI that you removed stays away. Sentences that waited for your answer are dropped, and what you said no to is not suggested again. The app suggests something only when that was on in the copy and is on now. Taking a restore back brings back everything as it was before.
- **The first start after the update takes longer,** because the search is prepared from all conversations. Wait for it to finish; the app answers after that.
- **Before an upgrade of the database,** AI-Collab copies it to `data/backups/before-upgrade-<number>-YYYYMMDD-HHMMSS.db` and keeps the newest three of these copies. An older AI-Collab is not made for an upgraded database. To go back, get the older version, stop the server, and restore this copy. Before that, save what you need from your [workspaces](../README.md#workspaces): an older version that does not know **Go back** or projects in workspaces can begin with an empty one where you used them.
- **"The database needs an upgrade, and the copy that is made first did not work":** nothing was changed. The message says why. Usually the disk is full: free some space (an upgrade can need about seven times the size of `data/ai-collab.db`; the message says how much) and start again.
- **"The database file is damaged":** go back to the newest copy as above.
- **"Another AI-Collab server is already running for this data folder":** only one server can use a data folder. The message names its process number; stop that one first. What a crash or a power cut leaves behind is ignored.
- **"… another program already uses port 8787, so end that program, or give AI-Collab another PORT in .env.":** often it is AI-Collab itself, started from another folder. `lsof -i :8787` names the program. With another number behind `PORT`, run `tailscale serve` again with that number, as in the [setup for the phone](phone-tailscale-setup.md).

---

## 10. Look into a slow or failed run

Every run has a record of its steps without any text of yours: times, waits, limits, and errors.

```bash
npm run trace:inspect <runId>
npm run trace:export <runId> -- --redact   # safe to attach to a public issue
```

---

## 11. Suggested file changes

How to switch them on is in the [README](../README.md#let-agents-suggest-file-changes).

### Nobody suggests changes

Three switches have to be on. The sheet behind the button beside **Auto** (**What agents can use here**) shows for each agent what is missing.

| What the app says | What to do |
| :--- | :--- |
| "Allow it on the Mac first:", with a command | The folder is not open for changes. Run the command on the Mac, in the AI-Collab folder. |
| "Changes: Off under Your AIs" | Tap **Change this under Your AIs**, then the agent, and switch on **Suggest file changes**. **Project files** has to be on too. |
| "Changes: Not possible with this connection" | This agent cannot do it yet, or it is set to the paid API. |
| "To get changes, ask one AI or the team." | Answers side by side, Work It Out, and Relay only read. |
| "“shop” is too big to copy, so …" | It has more than 20,000 files or 200 MB. Add a smaller folder inside it instead. |
| "The Mac has no room left for a copy of “shop”, so …" | Free some space on the Mac. |
| "“shop” cannot be found on the Mac right now, so nobody can suggest changes to it." | It was moved, or its disk is not connected. |
| "“shop” is closed for changes, so …" or "“shop” could not be copied, so …" | Open the folder for changes, or ask again. |
| "The Mac stopped while it wrote files to “shop”, and that is not put right yet, so …" | See [below](#the-mac-stopped-while-files-were-written). |
| "Changes to another folder still wait in this conversation, so the agents only read “shop”." | Apply those changes or throw them away. Or use a new conversation. |

### A folder cannot be added, or is not available

`npm run projects` on the Mac says why.

- **"Choose a single project folder, not your home folder or a folder above it."**, **"Hidden folders and Library in your home folder hold logins and app data, so agents cannot read them."**, and **"The folder holds AI-Collab's own data."** These folders stay closed on purpose. Choose another one.
- **"The folder does not exist."**, **"This is not a folder."**, and **"The folder is now a link to another place."** Remove it from the list with `npm run projects -- remove <name>` and add it again where it is now.

### A file is not in the copy

The review says **"N files are not in the copy"** and lists them by reason. Agents do not see these files and cannot change them. If one has to be changed, do it yourself.

| The reason | What it means |
| :--- | :--- |
| "Files with this name often hold passwords or keys." or "There is a password or key in it." | It stays closed on purpose. |
| "A tool fills this folder by itself." or "It sets up the programs of the agents." | For example `node_modules`, or `.claude`. Closed on purpose too. |
| "It is only a link to another place.", "It is not a normal file.", "It is not a text file. Pictures are an example.", or "It is too big." | Only text files up to 2 MB are copied. |
| "Its name has characters that cannot be shown." or "Another file has nearly the same name." | Give the file another name. |
| "The Mac could not open it." | Look at its rights in the Finder. |
| "It was just being saved." | Ask again. |

### A change did not fit

- **"N changes by Claude did not fit"** in the review, or an answer that says **"… did not fit, so nothing was changed."** or **"The changes could not be used, so nothing was changed."** The files stayed as they were. Usually the text to be replaced was not in the file, or more than once, and the agent already had a second try. Ask for the change again, for one file at a time.
- **It never fits for one file:** its name starts with a dot, or it is not in the copy. Agents cannot change such a file. Only a few names with a dot are open, for example `.gitignore`.
- **"Claude changed too much at once: 300 files at most can wait for you. None of these changes were kept."** Ask for the work in smaller pieces. Below the answer it then says **"Tried to change a file. None of the changes in this answer were kept."**, and the other agents are told as well.
- **"Claude may not change files any more, so its changes were not kept."** A limit was lowered, or the folder closed, while it wrote.
- **"The file changes of Claude could not be kept. Try again."** The log on the Mac has the kind of the problem.

### A file has a warning in the review

- **"Can start programs."** Programs on your Mac may run this file by themselves. Look closely, or ask another agent about it before you apply it.
- **"Tells AIs how to work."** Agents that work in this folder later follow what it says.
- **"Has hidden characters."** They are written out, such as `[U+202E]`. In normal text there is rarely a reason for them, so leave the file out when you do not know why they are there.
- **"Also changed on the Mac. Both versions are joined."** Somebody changed other lines of the same file. Look at the joined version.

### Applying or undoing does not work

| What the app says | What it means |
| :--- | :--- |
| "page.html was changed on the Mac meanwhile. Nothing was written. Look again." | It is not what you looked at any more, because of somebody at the Mac or an agent. Look at the new version. |
| "Somebody at the Mac and Claude changed the same lines of page.html." | The change cannot be joined with yours. Tap **Ask Claude to do it again**, or leave the file out. |
| "Agents are still working. You can look already, and apply when they are done." | Wait, or stop them. |
| "“shop” is closed for changes. Allow it on the Mac:" | Open the folder again with the command that is shown. **Undo** works all the same. |
| "“shop” was not found on the Mac. It may have been moved, or its disk is not connected." or "“shop” cannot be read right now." | Connect the disk, or move the folder back. |
| "Files are being written to “shop” right now." | Wait a moment. |
| "Changes to “shop” are still waiting. Apply them or throw them away first." | One conversation can hold changes to one folder at a time. |
| "There is not enough room on the disk of “shop”." or "The files could not be saved. The disk may be full." | Free some space. Nothing was written. |
| "page.html was changed after that. Nothing was put back." | **Undo** would remove somebody's work, so it does nothing. The changes stay in your folder. |
| **Undo** is gone, or `npm run projects -- undo` says "This can only be undone for 90 days." | The old texts are deleted. Use your own backup of the folder. |
| "These changes are not there any more." or "These changes do not wait any more." | They were decided on another device, or the conversation was deleted. |
| "Your Mac did not answer, so it is not known whether this worked." | Wait until the Mac can be reached. The card then shows what became of the changes. |
| "The Mac could not save this. Its disk may be full." | Free some space, then look at the card and try again. |

### The Mac stopped while files were written

At the next start the app puts back what was half done. The card then says "The Mac stopped in the middle. Everything was put back.", and you can apply the changes again. After a stop during **Undo** it says "The Mac stopped in the middle of the undo. The changes are still in your folder.", and you can tap **Undo** again. Files that somebody changed in the meantime stay as they are, and the card names them.

If the folder cannot be reached at that moment, the card says "The Mac stopped in the middle and the folder cannot be reached." Connect the disk and tap **Try again**. Until that has worked, the app says "The Mac stopped while it wrote files to “shop”. Tap Try again first.", nothing else is written to this folder, and the conversation cannot be deleted.

When the folder is gone for good, end it on the Mac. This writes nothing, and it names the files that may be half done. The card then says "This was ended on the Mac.":

```bash
npm run projects -- applied
npm run projects -- give-up <number>
```

---

## 12. Files and PDFs in a message

- **"… cannot be added. You can add pictures, PDFs and text files, such as .txt, .md or .csv."** Save a Word or Excel file as a PDF or a CSV first. In a conversation with a [workspace](#19-workspaces) files of any kind can be added.
- **"… is too big."** A text file can have up to 500 KB, a PDF up to 30 MB. Add only the part that matters.
- **"… is long, so the agents only get the beginning and the end."** Of a PDF the app names the pages. Tap the file in the conversation to see what the agents got. If something is missing, split the file or paste the part that matters.
- **"… is a file for passwords or keys, so it was not sent."** The name says so, for example `.env.txt` or `credentials.json`. Copy the part that is safe into a file with another name.
- **"This PDF is locked. Type its password to open it."** The password stays on this device and is not saved.
- **"No text can be read in this PDF. It may be a scan."** The app does not recognise letters in pictures. Send up to three pages as pictures, to an agent that can look at pictures. Or make the text selectable with another app first.
- **"Pages … have no text that can be read, so the agents will not know what is there."** The rest of the PDF is sent.
- **"… is damaged and cannot be read. Save or download it again, then add it again."**, **"… is not really a PDF, so it cannot be read."**, or **"… could not be opened. Add it again."** The file itself has a problem. Try to open it in another app first.
- **"… takes too long to read, so it was not added."** Split the PDF, or add it on the Mac.
- **"… is empty"**, **"… has no pages."**, or **"… does not hold text, so the agents cannot read it."** There is nothing in it that agents could read.
- **"… could not be read here. It may be damaged, or this device needs a newer version of its software."** An iPhone or iPad needs iOS 18 or newer. Older ones can add text files and pictures.
- **"The part of the app that reads PDFs did not load."** Check the connection to your Mac and add the PDF again, or reload the app.
- **"Pictures and files go with your next message, not with a note."** While agents work, the message box sends a note to them. To send the files too, tap **Send when this answer is done**, or wait for the answer.

---

## 13. Messages for later and Try again

A message for later that cannot be sent stays above the message box as "Not sent.", with the reason. **Put it back** brings the text back into the box, **Remove** throws it away.

| The reason | What to do |
| :--- | :--- |
| "This conversation was archived." | Bring it back from the tab **Archived**, then send the message again. |
| "The web was switched off for this conversation.", "The folder of this conversation was changed.", "File changes were switched off for this conversation." | You allowed less after you wrote it. Look at the choices above the prompt, then send it again. |
| "The folder is not there any more.", "The folder is not open for changes any more." | See `npm run projects` on the Mac. |
| "Notion cannot be used in this conversation any more." | You switched this connection off, here or everywhere, or it needs your sign-in. |
| "Claude may do less now than when you wrote this." | Its limit under **Your AIs** was lowered, or a connection was taken away from it. |
| "Claude is signed out.", "Claude is not set up on this Mac." | See [section 5](#5-an-agent-has-to-sign-in-again). |
| "Claude would cost money now." | It moved to a paid API since. Send it yourself if that is what you want. |
| "An older backup was restored." | See [section 9](#9-backups-upgrades-and-the-database). |
| "Something went wrong on your Mac." | Send it again. If it keeps happening, run `npm run doctor`. |

- **"Another message waits here already. Change or cancel that one first."** Each conversation holds one.
- **It was sent although I tapped Stop:** stopping an answer also ends the wait for it. Cancel the message first if you do not want it.
- **"This message does not wait any more."** or **"This message is being sent right now."** It was sent, changed, or cancelled a moment ago.
- **"This conversation is archived. Take it out of the archive first."** Then leave the message again.
- **"Only something that was stopped or failed can be tried again."** The answer was finished meanwhile, for example from another device. **Change and ask again**, in the menu of your message, always works.
- **"The question was not saved. Write it again."** The app cannot repeat what it does not have.
- **"A picture or file of this question is no longer there. Write the question again without it."** This can happen after going back to an older copy.

---

## 14. Teams of your own

- **"This team was changed on another device in the meantime."** Save again to keep your version, or close the sheet to keep the other one.
- **"This team was deleted on another device."** Save again to keep it.
- **"You already have a team called …"** Choose another name. Small and capital letters count as the same.
- **"You can keep 30 teams."** Delete one that you do not need any more.
- **"Your Mac is needed to save a team, and it cannot be reached. Try again later."** Teams are kept on the Mac, so that every device has them.
- **"Changed for this conversation. The team “…” stays as you saved it."** **Change back** brings back the choices of the team.
- **"… was changed since. This conversation keeps the earlier version."** Tap **Use the new version** if you want it here too.
- **File changes are off after choosing a team:** a team with another folder switches them off, and no team switches them on. Do that in the conversation.

---

## 15. The library and scheduled tasks

### A scheduled task did not run

Its conversation says why, above the message box, and so does the list of tasks in the **Library**. Tap a task in that list to see all its times under **So far**. A time that **waits** still comes when the reason is over, unless it gets too late. A time that was **missed** or **did not work** does not come back by itself; **Do it now** makes up for it.

| The reason | What it means, and what to do |
| :--- | :--- |
| "Mac asleep" | AI-Collab cannot wake a Mac. Choose a time at which it is awake, or look at [section 4](#4-the-mac-cannot-be-reached). After three times in a row the app says "Your Mac is always asleep at 6:50." and offers **Choose another time**. |
| "Mac off" | It was off, or nobody had signed in. AI-Collab starts when you sign in to the Mac, also after an update of macOS. |
| "AI-Collab not running" | `npm run doctor` says whether the service is installed and running. |
| "during an update" | AI-Collab was being updated just then. |
| "no internet" | The Mac had no connection. |
| "another answer was being written" | One task runs at a time, and never beside another answer in its conversation. |
| "at a limit" | Every agent that this task may ask was at its limit. In **Change**, under **Who**, you can choose more, or **Whoever has room**. |
| "signed out" | See [section 5](#5-an-agent-has-to-sign-in-again). |
| "the rest was left for you" | More than 85% of your plans is used. While the task waits, **Do it anyway** uses the rest for this one time. |
| "questions of the day used" | All tasks together may ask 30 questions in 24 hours. A task with several steps needs one for each agent in each step. |
| "no answer" | The agent did not answer, and no other one could step in. The conversation shows what happened. |
| "no agent ready" | See [section 3](#3-the-service-cannot-find-or-use-an-agents-program). An agent that only works through a paid API does not count here. |
| "cut off" | AI-Collab was stopped twice in the middle of it. |
| "older backup restored" | You went back to a copy in which this time was still open. |

- **It ran at another time than I chose:** times count in the place where you set the task up, also when you travel. The app then says, for example, "6:50 is the time in London, where you set this up." **Use the time here** changes it.
- **It ran later than the time I chose:** the Mac slept, or something else was in the way. In **Change**, the choice **If your Mac sleeps then** says how late it may still run.
- **"NOTHING NEW"**, or **"nothing new"** in the list: the task only tells you when there is something. There is no notification then.

### A scheduled task is paused

A task that is paused does nothing until you tap **Go on**.

| What the app says | What to do |
| :--- | :--- |
| "You paused it." | Tap **Go on**, or **Go on with all** in the library if you had paused all of them. |
| "This task needs web search, and it is switched off now." | Switch it on under **Your AIs**, on the page of the agent, then tap **Go on**. |
| "This task needs Notion, and it is switched off now.", or another reason after the name | Something it uses is switched off, removed, waits for your sign-in, or has no tool left that runs without asking. Look at it on the Mac with `npm run connections`, or switch it off for this task under **Change**. A task that is still on says the same in its line, "cannot run: …", before its next time comes. |
| "Paused, because its folder is not there any more." | Connect the disk or move the folder back. Or choose another folder with **Change**. |
| "Paused, because it did not work three times in a row: …" | The sentence at the end is the reason of the last time. |
| "Paused, because you have not opened the last 10 results." | It stopped using your subscription for results that nobody reads. |
| "Paused, because you put its conversation away. Switch it on again for a new one." | You archived or deleted the conversation. The old results stay in an archived one. |
| "An older backup was restored." | You had paused or deleted the task after that copy was made, or you brought the copy to another Mac. One that "uses a connection" always waits for a new yes from you after that. Tap **Go on** if you want it, or delete it. |
| "Paused, because the device that switched it on was signed out." | This also happens 30 days after you connected the device, because its connection ends then. [Connect it again](#7-pin-lost-phone-lost-key) in the same browser, and its tasks go on by themselves. Otherwise tap **Go on** in each task. One that "uses a connection" always waits for a new yes from you, also when you have changed it on another device since: tap **Go on**, look at what it may do, and say yes. |

- **"Look at what this task may do, then switch it on again."** Tap **Change** and switch it on there, where it says what the task may do.
- **"This task cannot use its connection. It has to be on, with tools that run without asking. You choose them on your Mac."** Open `npm run connections` there. A task only gets the tools that **run without asking**.
- **"This time is over. Choose another one."** The task was meant for one day, and that day is gone.
- **"You can have 10 tasks switched on. Pause one first."** or **"You can keep 20 tasks. Delete one you do not need any more."** There is no room for another one.
- **A task does less than its conversation may:** what it may use is what stood on its page when you switched it on. If you allow more later, tap **Change** in the task and switch it on again.

### No notification comes

1. On an iPhone, open the app from the Home Screen, not in Safari. Only the app there can show notifications.
2. Look at **Settings → General → Notifications**, on each device. Tap **Turn on**, then **Send a test**.
3. If the test does not come, allow notifications for AI-Collab in the settings of the phone, and look whether a Focus holds them back.
4. While the Mac sleeps it cannot send anything. You hear of a missed time when it is awake again.
5. A task that misses its time again and again stops telling you after the third time. A result without news does not tell you either, if you chose that in the task.

### A workflow stopped

- **"Stopped at step 2 of 3: … What is done stays."** The reason stands in between. **Go on with …** gives the step to another agent, **Try again** asks the same one again, and **Stop here** leaves it as it is.
- **"Fresh ideas needs 2 agents. Only Claude can answer now."** Wait for another agent, or choose another workflow.
- **"… is still at work here."** One workflow works in a conversation at a time. Wait, stop it, or use another conversation.
- **The Mac was restarted:** a workflow goes on by itself with the step it was at.

### Something of the library is missing, or cannot be saved

- **"This was changed on another device a moment ago. Here is the newer version."** Your text was not saved. Look at the newer one, then change it again.
- **"This is not in your library any more."** It was deleted, perhaps on another device. A conversation that uses it keeps its copy.
- **"This name is taken. Choose another one."**, or the same with the name. Small and capital letters count as the same.
- **"This text is too long. 4,000 characters are possible."** Shorten it. What you write goes along with every question for which it is on, so shorter is better anyway.
- **"… and these skills are too long together. Take one off."** or **"2 skills can be on at once. Take one off first."** Use fewer at a time.
- **"You can keep 100 of these. Delete one you do not need any more."** That many of one kind have room.
- **A file that you added to `library/` does not show up:** files are read when the app starts, so build and restart it. If something is wrong in the file, it is left out, and `data/logs/server.log` has a line `library_file_left_out` with the reason. How a file has to look is in the [guide](library.md).

---

## 16. Connections

`npm run doctor` asks each connected service for its tools and says whether that works. `npm run connections -- list` shows what is connected, without asking anybody.

### The page does not open

- **"Another program uses port 8786, or this page is open in another Terminal window."** Connections, other AIs and workspaces are on one page, so use the one that is open: each part has links to the others. Or end it there with Ctrl+C and try again.
- **No browser opens:** copy the address from the Terminal into the browser on this Mac. It does not work on another device.
- **The page is closed, or an old address does not work:** each start has a new address, and the page ends after 30 minutes without use, or when you restore a backup. Run `npm run connections` again.

### A service cannot be connected

| What the page says | What to do |
| :--- | :--- |
| "This service lets in only apps that it knows. This app is not one of them.", "This service did not let the app in." | Figma, Vercel, and Canva are like this. Ask in its help pages for a key, and enter that with **I have a key instead**, if the page offers it. |
| "There is no such service at this address." | Look at the address again. The one of the website is not the right one; the help page of the service has the address for MCP. |
| "This service does not say where to sign in." | Then it wants a key, or the address is not the one for MCP. |
| "The service sent the app on to another address. The app does not follow that." | Enter the address to which it leads, if you find it in its help page. |
| "This address is not on the public internet." | If it is a device in your own home or a program on this Mac, tick **It is in my home network** below the address. |
| "The address has to begin with https://." | The same. Only in your home network may it begin with `http://`. |
| "… sends you to a sign-in that is not its own. The app stopped here.", "That can be a trick, so the app stopped here." | Do not go on, unless you know why this service signs people in at that place. |
| "The service wants a sign-in, or it does not take the key." | Copy the key once more, without a space at its end. Some keys have a day on which they end. |
| "The service does not allow this with your sign-in." | You are signed in, and may not do this there. Look at your rights in the service, or at what you chose for the key. |
| "This service speaks an older form of the connection, which the app does not know." | It cannot be connected. Look in its help page for a newer address. |
| "The service has more than 300 tools." | It cannot be connected. Some services let you choose fewer tools in their address. |
| "This sign-in is over, or it was not begun here. Please begin again." | A sign-in has to be finished in the browser in which you began it, and within 15 minutes. |

### A program cannot be connected

| What the page says | What it means |
| :--- | :--- |
| "Programs need the protection of macOS, and it does not work here." | Without the sandbox no such program starts, whatever `SANDBOX_MODE` says. See [section 6](#6-the-sandbox-does-not-start). |
| "“…” is not a program that can be started." | The package is a building block for other programs. Look at the name in its help page again. |
| "“…” 2.1.0 needs Node >=24. This Mac has Node 22.16.0." | Update Node.js, then run `npm run deploy:mac`. Or choose an older version of the program. |
| "“…” needs “…”, which does not come from npm. AI-Collab cannot check it, so it was not installed." | It cannot be connected. |
| "Give one exact version, such as 1.4.2." | Words such as `latest` work; ranges such as `^1.4` do not. |
| "… did not start: …" | The words at the end are from the program itself. Often a key is missing, or it wants something that is closed to it: another folder, another program, or the internet. |
| "It runs in Docker.", "It is written in Python.", "It starts a file of its own." | Only programs from npm can be connected. |
| "Node was replaced while the app was running. Start AI-Collab again." | [Restart the app](../README.md#update). |

A program that worked and then says that something is missing may need a step during its installation. AI-Collab never runs such steps, so it does not work here.

### A connection cannot be switched on in a conversation

| What the app says | What to do |
| :--- | :--- |
| "First let this device say yes. It takes a minute at your Mac." | Tap **Set this device up**. The [README](../README.md#let-your-phone-say-yes) has the steps. |
| "Open http://localhost:8787 to say yes here." | The browser on the Mac cannot do it at `127.0.0.1`. |
| "This browser cannot say yes. Use a phone that is set up, or your Mac." | The page is not open over `https://`, or the browser is too old. |
| "Face ID was not finished, so it stays off. …" | Try once more. If your phone does not ask for your face at all, it has lost its key: open **Library → Connections → It does not work any more** and enter a new number. |
| "This device was not recognized. If your Mac has a new address, set up Face ID once more." | The key of the device belongs to one address. |
| "This number does not work any more. Get a new one on your Mac." | It works for ten minutes, once, and ends after five wrong tries. |
| "Saying yes does not work at this address." | The address is not in `AI_COLLAB_PUBLIC_URL` or `ALLOWED_HOSTS`. |
| "Update Grok on your Mac to use connections." | The program is too old, or its version could not be read. The versions that are needed are in the [README](../README.md#good-to-know). |
| "Claude answers over the paid API here, so it cannot use connections." | Only answers from your subscriptions can. |
| "Grok cannot use Notion. That is set on your Mac." | `npm run connections`, open the connection, **Who may use it**. |
| "That would be 72 tools, 60 is the most. Switch some off on your Mac." | Switch off another connection here, or tools that you do not need on the Mac. |

**The switch is grey:** the connection is switched off, not finished, or needs your sign-in. The line below it says which.

### An agent does not use a connection, or says that it cannot

- **It was switched on after you sent the question.** It counts from the next message.
- **The model did not think of it.** Name the service: "Look in Notion for…".
- **It may only look things up.** When several agents answer the same question, in a plan, in a check, and in the final answer of a team, no agent can change anything. Ask one agent.
- **"… cannot take all the tools of your connections at once."** The descriptions are too long for the program of this agent. Switch off tools that you do not need. This happens first with Antigravity.
- **"… could not reach your connections and answered without them."** Tap **Retry**. If it keeps happening, `data/logs/server.log` has a line `connections_not_opened`.
- **"ChatGPT could not reach your connections, so it did not answer. Tap Retry."** The program of ChatGPT does not start without them. Tap **Retry**. If it keeps happening, switch the connections off in this conversation and ask again.
- **A tool is gone:** the service changed it. `npm run connections` says "Something changed"; look at the tool and choose again.

### A step was not done

The line below the answer has the reason.

| The reason | What it means |
| :--- | :--- |
| "Nobody answered in time, so this was not done." | You had ten minutes. After that this answer asks you nothing more, unless you answer another question of it that is still open. `TOOL_YES_TIMEOUT_MS` in `.env` changes the time. |
| "This needed your yes, and nobody was there." | A [scheduled task](../README.md#in-a-scheduled-task) only does what you said yes to in advance. |
| "The same was done before, or may have been. Doing it again needed your yes, and nobody was there." | A task makes a change once each time. When it is not known whether an earlier one was made, look in the service. Then tap that earlier step and **I have looked. It may do it again**. |
| "… changed this tool. It is off until you look at it on the Mac." | See above. |
| "… could not be reached. Nothing was changed." | The service was down, or the Mac had no internet. |
| "The connection broke before … answered. It may have been done. Look there before you try again." | Nobody knows. AI-Collab never sends such a change a second time by itself. |
| "… refused: “…”" | The words are from the service. |
| "Claude used 40 steps in this answer. More are not allowed." | Ask again for the rest. |
| "This was too much text to send." | More than 64 KB for one step. |
| "The app was restarted before you answered. Nothing was done.", "… before this was sent. Nothing was done." | Ask again. |

### Skills and plugins from a link

| What the page says | What to do |
| :--- | :--- |
| "Nothing public was found at this link. If it is private, download it and choose the folder instead." | Enter the path of the downloaded folder, such as `~/Downloads/skills`. |
| "This link needs a sign-in. Use the one that begins with https://." | Links that begin with `git@` or `ssh:` do not work. |
| "The program “git” is missing on this Mac." | `xcode-select --install` in the Terminal installs it. |
| "It is larger than 50 MB. Download it, and choose the folder with the skills.", "This took longer than a minute, so it was stopped." | As it says. |
| "There is something in “…” that looks like a key or a password." | The text cannot go into the library. |

---

## 17. Other AIs

`npm run ais` opens the page on the Mac on which you link them. `npm run doctor` looks whether your own computers answer and still have the model, and `npm run ais -- list` shows what is linked, without asking anybody. How to link the first one is in the [guide](other-ais.md#the-first-one-step-by-step).

### The page does not find it, or cannot link it

If the page itself does not open, look [above](#the-page-does-not-open): it is the same one as for connections.

| What the page says | What to do |
| :--- | :--- |
| "Nothing was found" | Open Ollama or LM Studio, wait a moment, and press **Look again**. LM Studio also needs its server: open **Developer** in it and switch on **Start server**. The page looks only at the usual numbers (ports). When yours is another one, press **Choose from a list** and enter the address. |
| "Ollama has no model yet" | Open Ollama, choose a model, and send it a message. It then downloads the model. Come back and press **Look again**. |
| "This Ollama is too old…" | Update Ollama. From 0.18 on it can promise that a question does not leave the computer. |
| "… models are not shown, because ollama.com answers them and not your computer." | These run at a company. If you want one of them, get a key at ollama.com and link `https://ollama.com/v1` with **Another address**. |
| "This is this Mac. Use 127.0.0.1." | You entered the name or number of this Mac itself. Take **It is on this Mac**. |
| "This key would travel unprotected…" | A key does not go through your home network without protection. Enter the address that the other computer has in Tailscale. |
| "This plan does not allow other programs. Use an ordinary key." | The address belongs to a coding plan. The company allows it only for its own programs. |
| "It needs a key.", "… did not accept the key." | Copy it once more, without a space at its end. For Qwen: a key works only in its own region, so take the address that Alibaba shows beside the key. |
| "There is no credit left at …" | Many companies want you to buy credit before the first answer. |
| "This model reads too little at once for this app…" | Take another model, or give it more room in LM Studio (**Context Length**) or with `-c` in llama.cpp, and load it again. |
| The page says for minutes "It reads the question…" | A large model on a small computer. Wait, or press **Stop** and take a smaller one. |
| "It answers, but it has too little room…" | As above: give the model more room in that program, and test it again. |

### It does not answer in the app

- **"Ollama is not open on your Mac. Open it, then try again."** That, and then **Retry**.
- **"… does not answer. Is that computer on and awake?"** Wake it up, and look whether its program is open and lets other computers in; see [another computer of yours](other-ais.md#another-computer-of-yours). In another network the address can be a different one. In Tailscale it stays the same.
- **It worked by hand and not in the service:** macOS can ask whether a program may look for devices in your home network. Look at **System Settings → Privacy & Security → Local Network**, and allow it for Node.js. Nobody has tried this on a Mac yet. An address in Tailscale should not need it.
- **"The model … is not there any more. Choose another one on your Mac."** It was deleted or has a new name. The app never takes another one by itself. Run `npm run ais`, open the AI, and choose under **Model**.
- **"The model was not loaded after 10 minutes. Try a smaller one."**, **"There is not enough memory for this model…"** Close other programs, take a smaller model, or fewer pages.
- **"… has no credit left."** Top up your account at that company, then tap **Try again** above the message box, or **Check again** under **Your AIs**.
- **"This is too long for …"** The question alone is longer than it can read at once. Send less, give it more pages, or ask another agent.
- **"This address does not lead to … any more, so the app stopped."** Another program answers there now, the name leads to another place, or the certificate is not right. Look at it with `npm run ais`. If the address is a new one, enter it there.
- **"… is switched off. Nobody was asked."** Switch it on under **Your AIs**, or ask another agent.
- **"… is not linked any more. Nobody was asked."** Somebody removed it on the Mac. Link it again with `npm run ais`, or ask another agent.
- **"You removed that … The one that is linked now is @…"** An AI that you link again is a new one, with its own name behind the `@`. The old name stays with the old answers. Write the one that the sentence gives, and take the new one into your teams and tasks.
- **"… is not linked on this Mac."** The entry comes from a backup of another Mac. Run `npm run ais`, open it, and link it here.
- **"… may cost money, so it cannot do scheduled tasks."**, **"… answers at a company, so it cannot do scheduled tasks."** Only your own computers can do them, also when a company asks for no money.
- **"… does scheduled tasks only if this Mac never leaves your home network."** Its address can belong to somebody else in another network. Use its address in Tailscale. Or say so on the page, under **Name and choice**.
- **Auto does not ask it:** Auto takes it only when none of the four can answer, and only when **The app may choose this AI** is chosen on the page.
- **It is not in the team:** it reads too little at once. Give it at least about 6 pages.
- **The answers are poor, or in the wrong form:** small models are like that. Take a larger one, or let it answer alone.
- **"… sent its notes without writing its part."**, **"… repeated its task without writing its part."**, **"… sent its verdict without writing an answer."** A small model wrote something that looks like an answer and is none. In a team the app asks it once more by itself, or gives the work to the next one.
- **"From here on … only repeated itself, so that is left out."** The model went round in circles until its room was used up. You see the text up to there. Ask again, or take a larger model.
- **It takes very long:** two AIs on one computer take turns. A long conversation takes longer to read: begin a new one, or choose fewer pages.
- **`Unknown agent "…"`** in the terminal: `npm run ais -- list` shows the short names behind the `@`.

---

## 18. What your AIs remember

It is all in **Your AIs**, at the foot of the conversation list, under **Remembered**. How it works is in the [README](../README.md#what-they-remember).

### The app does not suggest anything

Suggestions are off at first. Switch on **Suggest things to remember** on the page **Remembered**. After three noes in a row the app switches them off by itself. When they are on, one of these can be the reason:

- **Your message had nothing that should hold later,** or the AI did not notice it. That is up to the model. **Remember this** in the menu of your message always works.
- **It was not a whole sentence.** The app takes a sentence only as you wrote it, from its beginning to its end, with 8 to 200 characters. It never takes a part of one, because "never" may stand in the rest.
- **Something in it is better not kept:** a mail or web address, a long number, a word such as password, or something that looks like a key. You can still write such a line yourself, except one with a key.
- **You did not type the message:** it came from a button, a shortcut, a workflow or a scheduled task, or from **Try again**.
- **It was longer than 1,000 characters.** That is more likely pasted than typed.
- **Several agents worked on it together.** Suggestions come after answers of one agent and after answers side by side, not after a team, Work It Out or a Relay. And not where **Suggest file changes** is on.
- **Use what is known about me** is off in this conversation.
- **Enough for now:** the app suggests at most three things in 24 hours, and none while five wait for your answer. They wait on the page **Remembered**, for 14 days.
- **It is remembered already,** or you said no to it before. **Ask me again** on the page **Remembered** forgets your noes.

### An AI does not keep to what is remembered

Open its page under **Your AIs** and tap **What goes along with the next question**. It shows word for word what this AI gets.

- **The line is not there:** it is only for another AI, or **Use what is known about me** is off in this conversation.
- **It is there, and something else counts more.** First comes your question, then what is chosen for the conversation: the brief, a role, a skill, a job in a team, the step of a workflow. Then come the lines only for this AI, then the lines for all, and then the notes about you. Of two lines for all, the later one counts.
- **It was changed a moment ago.** An answer that is being written keeps what it began with. The next one gets the new line.
- **A linked AI with little room** gets only as many lines as fit into a tenth of it, those only for it first. The app says below the answer that it saw only a part of your notes. Give it [more pages](other-ais.md#what-they-can-do-and-what-not).
- **The model does not follow it.** Make the line shorter and say what to do, not what to avoid: "Answer in short paragraphs." One that is about a single kind of text works better as a skill in the [library](library.md).
- **Antigravity** also reads the rules that you set for its own app, in `~/.gemini`. One of them can say the opposite.

When an answer has something in it that you never wrote, run `npm run doctor`. Under **Memory beside the app** it says whether Claude Code keeps notes of its own for the folder of the app, and where they are.

### What the app says

| What it says | What to do |
| :--- | :--- |
| "The memory for Grok is full (2,940 of 3,000 characters). Delete something first." | All lines always go along, so there is a limit for each AI. The lines for all count for everyone. Delete or shorten one, or put longer instructions into a role or skill in the library. |
| "One line can have at most 200 characters. Make it shorter." | Make two lines of it. |
| "This is remembered already." | The same sentence is there for this AI, or for all. |
| "This was changed on another device." | The newest version is shown. Look at it, then change it again. |
| "This was deleted on another device." | Write it again if you still want it. |
| "This can no longer be undone. …" | An answer to a suggestion can be taken back for an hour. After that, delete the line, or write it yourself. |
| "The words were changed since, so they stay. …" | An undo would throw away words that you wrote after the yes. Delete the line on the page **Remembered** if you do not want it. |
| "You said no three times, so the app stops suggesting. …" | Switch it on again on the page **Remembered** if you want it. |

---

## 19. Workspaces

How to set them up and use them is in the [README](../README.md#workspaces). Look at how they stand on the Mac, in the AI-Collab folder:

```bash
npm run workspaces              # the page for them
npm run workspaces -- list      # which there are, and what they take
npm run workspaces -- check     # tries again whether they are closed off
npm run doctor                  # a few lines about them, once they are set up
```

### They cannot be set up

| What the page says | What to do |
| :--- | :--- |
| "This Mac has an Intel chip, and that cannot do it." | They need an Apple chip. There is no way around that. |
| "It needs macOS 14 or newer. …" | Update macOS, then press **Check again**. |
| "It needs 10 GB of free space. …" | Free some space, then press **Check again**. |
| "… could not be loaded. Is this Mac online? …" | Press the button again. In a company the network may close where they come from: `registry.npmjs.org` for the program, and Docker Hub or `public.ecr.aws` for Linux. |
| "The path … is too long by …" | macOS allows only a short path here. Set `AI_COLLAB_WORKSPACES_DIR` in `.env` to a short one, for example `~/.ai-vm`, and [restart the app](../README.md#update). |
| "Other people on this computer can change …" | The line behind it, beginning with `chmod`, takes that right away. |
| "The first workspace did not start on this Mac." | Restart the Mac and try again. If it stays like this, please [tell us](https://github.com/DanielTomaro13/AI-Collab/issues) what `npm run doctor -- --redact` says. |
| On Linux: "You may not use the virtualization of this computer yet. …" or "Virtualization is switched off in this computer. …" | Do what the sentence says: a line for the Terminal, or a switch in the start-up menu of the computer. |
| An agent cannot be ticked | Its program is missing or too old. The page names the version it needs. Claude Code needs 2.1.274 or newer: `claude update`. |

### They stay closed

Nothing starts while something can be reached from inside that should not be, or while nobody could try. The page on the Mac has a line for each place, and so has **Your AIs → Workspaces**.

- **"A VPN is on. The workspace would be inside that network too."** Switch the VPN off and press **Check again**. Or press **Go on anyway**, if whatever is in that network may be reached from the workspace. That counts for this one VPN, and you can take it back on the same page.
- **"Your router answers on your internet address."** Many routers show their settings page there. Switch that off in the router, or make sure that it has a good password, and then press **Go on anyway**.
- **"The workspace can reach your home network, so it stays closed."**, or the same with your Mac or your Tailscale devices. This should never happen, and there is no way to pass it over. Please [tell us](https://github.com/DanielTomaro13/AI-Collab/security).
- **"Your Mac does not reach the internet directly, so nothing was proven."** The Mac is offline, or only a proxy leads out. Workspaces do not work behind a proxy.
- **"The workspace finds no name server, so it does not reach the internet."** Some networks of companies, schools and hotels close this. Try another network.
- **"This workspace was made with older rules, so it stays closed."** It is from before an update. **Start fresh** makes a new one. What is in the old one cannot be opened any more. Everything under **Made for you** is on your Mac and stays, and the files that you added go into the new one again.
- **It may not be used any more:** a hole was found in the program that runs the workspaces. The newest AI-Collab brings a better one: [update](../README.md#update).

After you change the network, the first start takes some seconds longer, because the app tries all of this again.

### An answer goes without the workspace

The app says why, below your question.

| What it says | What to do |
| :--- | :--- |
| "To use the workspace, ask one AI or a Relay." | A team, Ask Selected, and Work It Out do not use one. |
| "… You have not let it use one." | On the Mac: `npm run workspaces`, then **Who may use one**. |
| "… It has to be updated first." | Its program is too old. The page on the Mac says how to update it. |
| "This conversation has used …, and that could leave from there." | A conversation that has used a project folder on your Mac or a connection gets no workspace. Begin a new one; the app offers it. There a [copy of the project](../README.md#a-project-in-a-workspace) can go in. |
| "“…” is in it, and you have not let … read files." | On the page of that agent under **Your AIs**, switch project files on, or ask another one. |
| "“…” was in it, and you have not let … read files." | The same. Or tap **Start fresh**, which deletes everything in the workspace. |
| "Workspaces are switched off. …" | On the Mac: `npm run workspaces`, then **Switch on**. The phone can only switch them off. |
| "Another workspace is in use. One is awake at a time." | Wait, or tap **Answer without it**. |

### It ended before the answer did

The files in it are still there, and **Go on** continues with them.

- **"Stopped after 60 minutes."** One answer may not take longer. **Go on** gives it another hour.
- **"Your Mac is nearly full."** or **"Your Mac has … GB left."** It needs 5 GB of free space. Deleting files inside a workspace does not give your Mac the space back; **Start fresh** or deleting one does.
- **"Your workspaces take up all of the 40 GB they may."**, or nearly all of them. Delete one under **Your AIs → Workspaces**. Those that you have not used for a month say so.
- **"The workspace does not start."** Tap **Retry**. If it happens again, restart your Mac. If that does not help, run `npm run workspaces` on your Mac, open **A workspace does not start**, and press **Prepare it again**. What is in your workspaces stays.
- **"The workspace does not answer."** Tap **Restart it**. If it happens again, **Start fresh** on its page.
- **The Mac slept.** Then everything waits, the workspace too, and goes on when it wakes. If AI-Collab itself was started again meanwhile, the answer says that it was stopped: tap **Retry**.

### A file is missing, or looks wrong

- **Under "Made for you"** you find what an agent put into the folder `results`, up to 50 files with 25 MB each. A larger one stands there with "in the workspace" beside its size, and **Save** fetches it from there. Everything else is on the page of the workspace, under **Files**.
- **After a stop** nothing is fetched. The next answer brings what is finished.
- **"… is a file for passwords or keys, so it was not sent."** A workspace has the internet, so such a file does not go in either.
- **A web page opens as plain text.** That is on purpose: a page out of a workspace never runs in the app. Save it and open it in your browser if you trust it.

### A project does not go in, or does not come back

- **"“…” is too large."**, or "It has more than 20,000 files now." Add a part of the folder to your list, on the Mac: `npm run projects -- add <folder>`.
- **"“…” was not found on your Mac …"** It was moved, or its disk is not connected. Put it back, or add it to the list again.
- **"The workspace is new, so “…” is not in it any more."** Tap **Put it in again**.
- **"… changed on your Mac since the copy went in."** The agents work with the older copy until you tap **Bring them in**.
- **No card appears.** **Suggest file changes** is off, the folder is closed for changes, or that agent may not suggest any. The app says which below the answer. After you have switched it on, tap **Look for changes now**.
- **"… can only be changed by you."**, "It is too big.", or "Save them one by one." The same files as [always](../README.md#let-agents-suggest-file-changes) do not come back by themselves. You find them on the page of the workspace, under **Files**.

### Go back is missing, or refuses

- **There is no button.** It stands at the newest answer only; for older ones it is on the page of the workspace. The details below an answer say when there was no room, or when the workspace is too large for it (over 10 GB).
- **"Not enough room to keep how it is now, so nothing was changed."** The app keeps how it is before it goes back, and leaves 5 GB of your Mac free. Make room on your Mac.
- **"This was kept with an older version of the workspace and cannot come back."** It is from before an update. Nothing was changed.
- **An agent may have been tricked by something it read there?** Do not go back. **Start fresh** deletes everything, also the moments.

### It cannot be removed

`npm run workspaces -- delete all` also works when the program is broken. After **Go back to a copy** all of them are off; the command that did it says so. When you moved the folder, or came from another Mac, the page says "Workspaces were set up before, but not on this Mac or not in this folder.", and you make them again there.

---

## 20. All error codes

A failed answer says what went wrong in a sentence. The code is in its details, in the log, and in the answers of the [API](api-reference.md#4-error-envelope--error_codes-taxonomy).

**From an agent or its company**

| Code | What it means | What to do |
| :--- | :--- | :--- |
| `CLI_NOT_FOUND` | The agent's program was not found on the Mac. | [Section 3](#3-the-service-cannot-find-or-use-an-agents-program) |
| `CLI_AUTH_EXPIRED` | You have to log in again. | [Section 5](#5-an-agent-has-to-sign-in-again) |
| `CLI_SUBSCRIPTION_CAP` | The subscription is used up until the time shown. | Wait, ask another agent, or leave the message for later. |
| `CLI_TIMEOUT_STALL`, `CLI_TIMEOUT_WALL` | It wrote nothing for too long, or needed too much time in total. | **Retry**, choose Fast, or ask for less at once. The limits are `STALL_TIMEOUT_MS` and `WALL_TIMEOUT_MS`. |
| `CLI_EXIT_NONZERO` | The program ended with an error. | **Retry**. The details show what it said. |
| `CLI_PARSE_ERROR` | AI-Collab could not read the reply. | **Retry**. If it keeps happening, update the program. |
| `CLI_MODEL_UNAVAILABLE` | The model name in `.env` is not known, or the model of an AI that you linked is gone. | [A model name is not known](#a-model-name-is-not-known), or `npm run ais` |
| `MODEL_NO_ANSWER` | The model stopped without an answer. | **Retry**, or reword the message. |
| `ACCESS_LOWERED` | You took away web search or the folder while the agent was using it, or the project folder cannot be found. | **Retry**. It then uses only what is still there. If the folder was moved or its disk is not connected, put it back first. |
| `MACHINE_ENDED` | The workspace ended before the answer did, or could not start. | [Section 19](#19-workspaces) |
| `SANDBOX_ERROR` | The sandbox did not start, or a program did something it was not allowed to do. | [Section 6](#6-the-sandbox-does-not-start); then update the program. |
| `API_KEY_MISSING`, `API_AUTH_INVALID` | The key of a paid API is missing or was refused. | Correct it in `.env` and restart. For an AI that you linked, enter a new key with `npm run ais`. |
| `AI_AWAY` | An AI that you linked did not answer: its computer is off, or the company cannot be reached. | [Section 17](#17-other-ais) |
| `AI_NOT_LINKED` | It was removed, switched off, or linked on another Mac. | [Section 17](#17-other-ais) |
| `AI_ASK_FIRST` | Auto would ask a company that costs money, and the screen had not said so yet. | The app asks you. Nobody was asked before that. |
| `API_RATE_LIMITED` | Too many requests at once. | Wait a moment, then **Retry**. |
| `API_QUOTA_EXCEEDED` | The credit of the paid API, or at the company of a linked AI, is used up. | Add credit there, or ask another agent. |
| `API_UPSTREAM_ERROR` | The company's service had a problem. | **Retry** later. |
| `CIRCUIT_OPEN` | The agent failed several times and rests for a minute. | **Retry** after that. |

**From AI-Collab**

| Code | What it means | What to do |
| :--- | :--- | :--- |
| `PROVIDER_UNAVAILABLE` | No agent that is ready can do this. | [Section 8](#8-auto-and-teams) |
| `BUDGET_EXCEEDED` | Your spending limit for paid APIs and linked AIs of companies is reached. | Raise `MAX_RUN_COST_USD` or `MAX_DAILY_COST_USD`, or wait until tomorrow. |
| `SECRET_DETECTED` | The text or a file seems to hold a key or password, so it was not sent. | Take it out. `SECRET_GUARD_MODE` sets what happens with such text. |
| `CONTEXT_BUDGET_EXCEEDED` | The question is too long for the AI that you linked, also without older text. | Send less, or give it more pages with `npm run ais`. |
| `RUN_CONFLICT` | Agents are still working in this conversation. | Wait, stop them, or leave a message for later. |
| `RUN_ABORTED` | The answer was stopped. | **Retry** or **Try again**. |
| `CHANGES_OUTDATED`, `CHANGES_CLOSED`, `CHANGES_WAITING` | Suggested file changes: not as you saw them, the folder cannot be used, or others come first. | [Section 11](#11-suggested-file-changes) |
| `VALIDATION_ERROR` | Something about the request is not right, or came too late. | The message says what. |
| `NOT_FOUND` | The conversation, answer, or file is no longer there. | It was probably deleted on another device. |
| `INTERNAL_ERROR` | Something went wrong on the Mac. | If the message says that the disk is full, free some space. Otherwise look at the end of `data/logs/server.log`. |

**From the entrance**

| Code | What it means | What to do |
| :--- | :--- | :--- |
| `AUTH_UNPAIRED`, `AUTH_PIN_LOCKED` | This device is not connected, or its code no longer works. | [Section 7](#7-pin-lost-phone-lost-key) |
| `TAILSCALE_USER_DENIED`, `TAILSCALE_FUNNEL_BLOCKED`, `FORBIDDEN_HOST` | The address or the Tailscale account is not allowed. | [Section 2](#2-tailscale-certificates-and-funnel) |
| `CSRF_REJECTED` | The request came from another web page. | Open the app at its own address. |
