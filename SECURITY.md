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
- All requests are checked against strict `Host`, `Origin`, and `Sec-Fetch-Site` allowlists, plus a body limit of 256 KB (8 MB for a message, which can hold pictures and text files).

### 2. Tailscale Serve Only — Never Enable Tailscale Funnel
- Private remote HTTPS access is designed exclusively for **Tailscale Serve** (`tailscale serve --bg http://127.0.0.1:8787`), which serves `https://<your-mac>.<your-tailnet>.ts.net` **only to devices on your private tailnet**.
- If Tailscale Funnel or another Serve app already occupies port **443**, publish AI-Collab on **8443** instead of clobbering that listener: `tailscale serve --bg --https=8443 http://127.0.0.1:8787`, then set `AI_COLLAB_PUBLIC_URL` and `ALLOWED_HOSTS` to the `:8443` origin.
- **`tailscale funnel` must NEVER be enabled for AI-Collab's own Serve port.** Tailscale Funnel exposes a local service to the public internet, bypassing tailnet membership. An unrelated Funnel on a different port is a warning, not permission to Funnel AI-Collab.
- As an active fail-safe, AI-Collab inspects every incoming request and **immediately rejects any request carrying the `Tailscale-Funnel-Request` header with HTTP `403 Forbidden`** while logging a high-severity warning.
- `scripts/uninstall-launchd.sh --disable-tailscale` turns off only AI-Collab's Serve HTTPS port (from `AI_COLLAB_PUBLIC_URL`, default 443) and never runs global `tailscale serve off`.

### 3. Dual-Layer Authentication (AND, Never OR)
- Remote sessions require **both** layers simultaneously:
  1. **Layer 1 — Tailscale Identity:** A single-valued `Tailscale-User-Login` header matching `TAILSCALE_ALLOWED_LOGINS` (trusted only when connected over loopback from Tailscale Serve).
  2. **Layer 2 — Paired Session Cookie:** An opaque 256-bit `__Host-ai_collab_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) stored as a SHA-256 hash in local SQLite (`data/ai-collab.db`). A browser on the Mac itself that opens the plain `http://127.0.0.1` or `http://localhost` address gets an `ai_collab_session` cookie without `Secure` instead, because Safari does not keep a `Secure` cookie there. Such a cookie is refused over HTTPS and for every other address.
- Device pairing uses single-use, short-lived (5 minutes) 256-bit QR fragment tokens (stripped immediately via `history.replaceState`) or manual PINs with **hard invalidation after 5 failed attempts** and constant-time comparison.
- iOS Shortcuts / Action Button automation (`POST /api/shortcuts/ask`) requires Layer 1 Tailscale Identity **and** a dedicated, revocable SHA-256-hashed scoped bearer token restricted strictly to thread/run creation (never admin, export, or token management).
- `AI_COLLAB_DEV_NO_AUTH=true` is strictly for local `dev:mock` testing on loopback and must never be enabled for Tailscale or remote access.

### 4. Chat Only by Default, More Only Where You Switch It On
- AI-Collab invokes provider CLIs (`claude`, `agy`, `grok`, `codex`) in **non-interactive** modes, and a turn is **chat only** unless you gave the agent access: it gets no tools at all.
- You can give an agent four things, separately: **web search**, **reading the files of one project folder**, **suggesting changes** to these files, and the tools of a **connection** that you made. Nothing else can be switched on. Running commands, writing files, MCP servers from other apps, subagents, slash commands and opening web pages stay off in every turn. An agent suggests a change as text in its answer; no agent has a tool that writes to your Mac. See [Suggested file changes](#suggested-file-changes) and [Connections](#connections).
- Each limit is set on the command line of the CLI, and checked again while its answer arrives. When a CLI reports that it did something the turn does not allow, AI-Collab stops the turn and shows an error instead of the answer. That second check depends on what the CLI reports, so it is a safety net and not the lock itself.

  | | Chat only | Web search | Files of one folder |
  | :--- | :--- | :--- | :--- |
  | **Claude** | `--tools ""` and no files | `WebSearch`, never `WebFetch` | `Read`, `Grep`, `Glob` with `--add-dir <folder>` in `dontAsk` mode, which refuses other paths |
  | **Grok** | `--deny '*'` and a config that denies every tool | `web_search` (in Grok 2 `WebSearch`), never `web_fetch` | `read_file`, `list_dir`, `grep` (in Grok 2 `Read`, `Glob`, `Grep`); a script from AI-Collab decides about every call, and a call is refused when the script cannot run. Rules close every path outside the folder as well |
  | **Antigravity** | Default mode, a settings file that denies commands, file access, MCP servers and web pages, and a script from AI-Collab that refuses every tool call | the script lets `search_web` through, never `read_url_content` | the settings allow `read_file` for the folder, and the script checks the path of every call. The prompt names up to 300 files of the folder, without those that stay closed |
  | **ChatGPT** | `codex exec` with its tools switched off, in a read-only sandbox of its own | its web search | no tool for it, because it reads files only by running commands. Only where changes are on, AI-Collab puts the text of files into its prompt |

  The tools of a connection come in addition, and only through the app itself. In all four programs they are the only tools of this kind, and everything in the table stays closed.
- **Files that a message names** with an `@`, such as `@/etc/hosts`, get no exception. Some CLIs add such a file to the prompt by themselves. AI-Collab switches that off for Claude, and Grok's rules cover it. For Antigravity its documentation does not say what happens, so AI-Collab puts a space after an `@` in front of a path that exists on your Mac, which leaves it as plain text. The check below tests all of them.
- **Files with passwords or keys stay closed** in a project folder: `.env`, `.env.*` and `*.env`, `*.pem`, `*.key`, key stores, SSH keys, `.npmrc`, `.netrc`, `.git/config`, `passwords.txt`, `*.tfvars`, `wp-config.php`, shell histories, credentials files, key files of Google, Firebase and AWS under their usual names, and a few more. The list is in `src/server/sandbox/secret-files.ts`. It goes by name, so a password in an ordinary file such as `notes.txt` can be read.
- **Links** in the folder that lead outside it do not open what they point at.
- What an agent reads is sent to its provider, like the text of your prompt. Files and search results can contain text that tries to give the agent instructions. It still cannot do more than the table above allows, but its answer can be influenced. With web search and files both switched on, words from a file can end up in a search query.
- **What was tested.** On a Mac, the real programs of all four agents run inside these limits against stand-ins for their models that ask for things they may not have: Claude and Grok (versions 1 and 2) for a file outside the folder, a file with passwords, and a command; ChatGPT for a file and a command; Antigravity for every tool it has. Grok is also tested with web search, alone and next to a folder. Where agents suggest changes, Claude, Grok and Antigravity are also tested with the copy of a folder: they can open neither the real folder nor the copy of another run. This happens on GitHub whenever the code that starts them changes (`.github/workflows/real-clis.yml`). The same tests run with the tools of a connection: each program sees exactly those of its turn, and the rest stays closed. All this does not cover a real account, a real model, or a version that comes out later. Antigravity's switches in Settings → Access start off. Run `npm run doctor -- --check-access` on your Mac before you switch them on, and after updating a CLI. It tests all of them with a harmless file, asks for three small changes to test files, and uses up to three short model calls per CLI.
- All subprocesses are spawned with `shell: false`, detached process groups (`-pgid` reaping), and prompts streamed via **`stdin`** (preventing `--flag` injection, shell metacharacter interpretation, `ARG_MAX` truncation, and prompt leakage in `ps`).
- **Antigravity is the exception:** `agy` takes the prompt on its command line. While it answers, other programs that run under your user can see the whole prompt in the process list, with the brief, the profile and the recent messages.
- Child processes receive a **minimal allowlisted environment** (`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`, plus only that specific adapter's required variables). Proxy and certificate settings (`HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` and similar) are passed to every CLI, so a password in a proxy address is, too. `CLAUDE_CODE_OAUTH_TOKEN` and Claude's client certificate settings go to Claude alone. On Linux, Antigravity also gets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` when a saved file login exists; the token file itself is never read. Settings that switch certificate checks off are never passed. Unrelated cloud credentials (`AWS_*`, `GH_TOKEN`, `SSH_AUTH_SOCK`) and sibling provider API keys are never inherited. SSH session variables are not passed either. AI-Collab does not use `SESSION_SECRET` or `VAPID_PRIVATE_KEY` environment variables; session cookies are hashed in SQLite, the Mac CLI token lives in `data/cli-token`, and the Web Push VAPID keypair is auto-generated into `data/vapid.json`.
- Every turn, with or without access, runs with an empty working folder: child processes execute inside an empty external sandbox working directory (`~/.local/state/ai-collab/sandbox`, `0700`, non-symlink) placed outside this repository so CLIs walking parent directories cannot discover `.git`, `.env`, `CLAUDE.md`, or `.mcp.json`.

#### Suggested file changes

- **Off in three places at first, and all three must be on:** the folder, the limit of each agent in Settings → Access, and the conversation. A folder is opened for changes with `npm run projects -- changes <name> on` on the Mac; no request to the app can do it. Choosing another folder in a conversation switches changes off again, and a saved team never switches them on.
- **Agents never touch the folder itself.** For each run the app makes a copy beside the sandbox folder (`0700`, files `0600`). The agents' programs can read the copy of their own run and write to none, and the copy is removed when the run ends, is stopped, or waits for you.
- **What never gets into the copy, and is never written:** files made for passwords and keys, text in which the secret guard finds a key, links, folders that tools fill (`.git`, `node_modules`, `build` and others), and the settings of agent programs (`.claude`, `.codex`, `.cursor`, `.mcp.json` and others). Other names with a dot at the start can be read but not changed, apart from a short list such as `.gitignore`. The lists are in `src/server/changes/rules.ts` and `src/server/sandbox/secret-files.ts`.
- **Only the app writes, and only what you applied.** It writes exactly the versions of files that you looked at. When a file has changed since, on the Mac or by an agent, nothing is written and you are asked to look again. All chosen files are written or none. No setting, waiting time or agent can apply changes.
- **The review points out** files that can start programs, files that tell AIs how to work in the folder, and characters that cannot be seen. These lists can never be complete, and nobody has run or tested a change before you apply it. Look at changes to code as you would at code from somebody you do not know.
- **A lower limit counts at once.** When you lower the limit of an agent, close the folder or remove it, changes of an answer that is still being written are not kept. An agent that is just using a folder or web search that you take away is stopped within seconds.
- **Undo** puts back the old texts for 90 days, unless the files changed after that. The old and new texts are kept in `data/ai-collab.db`: for these 90 days when they were applied, otherwise until you throw them away or delete the conversation. They are never saved on the phone, and the log leaves them out.
- **The app sends texts from a project folder only through the agents' own programs** and your subscriptions, never to a paid API. The one exception is an AI that you [linked](#other-ais), where you switched on **Suggest file changes** for it: the app then sends it the texts of the files it needs, and when it is one of a company, they go to that company. What agents write about them in their answers is part of the conversation like any other answer.

#### Connections

A connection lets agents use a service on the web, or a program from npm that runs on your Mac. This is the only part of AI-Collab with which an agent can change something outside of it.

- **Three choices, and all are yours:** on the Mac, which tools exist for agents and which agent may use them; in each conversation, that the connection is on; and for a tool that asks first, every single step, until you answer **Always in this conversation**.
- **Only the page on the Mac connects a service and lets a tool run without asking everywhere.** `npm run connections` opens it at `127.0.0.1:8786`, under an address that nobody can guess and that ends with it. The app on the phone can lower and switch off. Only with your yes, signed as below, can it do three things more: switch a connection on in one conversation, let a tool that asks first always run in that conversation, and let a scheduled task use tools that run without asking. No setting, no agent and no text from a service can allow more.
- **A yes on the phone needs its owner.** Switching a connection on, and every yes to a step or to a scheduled task, is signed by the device after Face ID, Touch ID, or its code. The signature is for exactly this one act, such as this step with exactly these values, counts once, and only from a device that you set up with a number from the page on the Mac. It ends when the device is signed out. That goes for a scheduled task too, also when another device has changed the task since. "No" needs no signature.
- **What you see is what is sent.** The card shows all values, and a long text has to be read to its end before **Allow once** can be tapped. Signs that nobody can see are made visible. When the values, the tool, or its description changes, the yes does not count.
- **A tool that runs without asking** still asks when the text looks like it holds a password, when it holds a mail address that is neither in your question nor of the service, when it is long for looking something up, when it has a field that the service did not describe, when it repeats a change, and when the agents already got something for the same question from another connection, from your project folder, or from an AI that you [linked](#other-ais). Only the same question counts: what they got for earlier questions of the conversation, also from a linked AI, is no reason to ask. A tool that only looks things up also asks when it leads to such an address on the web. One that changes something does not: a page on the web may stand in what it sends. After **Always in this conversation** all this still asks, except what the agents got from elsewhere.
- **Agents never get a key.** Their programs talk to the app, with a key that ends with the turn. The app adds the sign-in and goes to the service: only over `https://` and only to public addresses, except for an address in your home network that you entered yourself. A sign-in goes to no other place than the service it is for. Keys that a service sends back are taken out.
- **Sign-ins and keys** are in `data/connections/`, one file for each connection (`0600` in a `0700` folder). They are not in the database, not in a copy, and not in a log. Going back to an older copy brings back no connection, agent, or rule for a tool that you have taken away since, and what you corrected under **Only looks things up** stays corrected; when the data of now cannot be read, the command says so. In conversations all connections are off after that, and a scheduled task with a connection waits for a new yes. They are not encrypted: a program that runs under your user can read them, as it can read those of other command line programs. The sandbox closes them to the agents' programs.
- **Programs from npm** are installed in one exact version, with a checksum for every part and without running any step of their own. They run in a sandbox in which everything is closed at first: they can read the one folder that you chose, without files for passwords and keys, write only to a folder of their own, and start no other program. With **It may use the internet** they reach every address on the web and in your home network, so together with a folder they could send its content elsewhere. AI-Collab has not checked any of them.
- **Skills and plugins from a link** are texts. They are fetched without running anything, shown to you whole, and only what you tick gets into the library. Hooks and scripts are left out.
- **What this does not protect from:**
  - What an agent reads in a service goes to the company of that agent, and a text in a service can try to give it instructions. What it can do because of that is limited by your tools and your yes, and what it says can be wrong.
  - At first a tool counts as only looking things up when the service says so and its name fits. A service or a program that lies about this can do something else than its description says. The app notices when the description changes, and not when the behaviour does.
  - Whoever knows the code of a phone that you set up can say yes on it, until you sign that phone out. At your unlocked Mac the page asks for neither Touch ID nor a password.
  - Every device that is signed in can read what came back from a connection, and use the tools that run without asking in conversations where the connection is on, also those that you always allowed there. It can change the question and the times of a scheduled task that uses a connection, and have it done now, without a new yes, as long as the device that gave the yes is signed in.
  - **Remove** deletes the key on your Mac. To end the access at the service as well, take AI-Collab out of the list of connected apps there.
- **What the tests cover:** the whole way with a stand-in for a service, the real programs of all four agents with stand-ins for their models, and on a Mac the sandbox for programs. No service has been used with a real account yet.

#### Other AIs

You can link AIs that are not one of the four: on this Mac, on another computer of yours, or at a company. No program is started for them. The app itself sends them a question over HTTP and reads the text that comes back.

- **They get text and give text.** They have no tools: no web search, no folder, no connection, no commands. What they write is cleaned, marked for the other agents as material, and checked in the same way as the answers of the four.
- **Only the page on the Mac links, changes, and removes.** `npm run ais` opens it at the same place and with the same protection as the page for connections. A signed-in phone can switch a linked AI on and off, choose it, and with that spend money up to your limits. It cannot add an address, change one, or enter a key, and no answer of the server to it holds an address with its port, a path, or a key. A test reads which parts of the code can write them.
- **Two places have to agree.** The address is in the database and in a file in `data/linked/`, with the key. Only when both say the same is anything sent. So a database from elsewhere cannot send your questions or your key to another place.
- **A key** is in that file alone (`0600` in a `0700` folder), not in the database, a copy, a log, or a prompt. It goes only to the address for which you entered it: over `https://`, or without it to this Mac itself or to a computer in your Tailscale network. The app follows no redirect. It takes the key out of answers where it recognises it, but a service that has the key could still show it in other forms. The file is not encrypted: a program that runs under your user can read it. The sandbox closes the folder to the agents' programs, and also those of Ollama, LM Studio and Hugging Face in your home folder.
- **Where a question goes** follows from the address, and a linked AI never moves from one of your computers to a company or from one company to another: that is another AI, which you link anew. The app checks where the name leads each time before it connects: an address on this Mac leads nowhere else, one at home only into your own network, and one of a company only to a public address, with a valid certificate. When that is not so any more, it stops and says so.
- **At home without `https`,** what you send can be read by others in the same network, and in another network the same address can belong to somebody else's computer. So the app asks such an AI only when you choose it yourself, unless you said on the page that this Mac never leaves your home network. An address in Tailscale has neither problem.
- **The app chooses a linked AI by itself only when none of the four can answer,** and only when you allowed it. It never asks a company that way before the screen has named it, and never in a scheduled task. It puts nobody in the place of an AI that you chose.
- **Money:** `MAX_RUN_COST_USD` and `MAX_DAILY_COST_USD` count what companies cost, with the price that is known or with a high one. Answers that are written at the same time do not see each other's cost, so a limit can be passed by a little. Set a limit at the company as well.
- **What this does not protect from:**
  - What a company does with your questions is up to its own rules. Hugging Face and OpenRouter pass them on to others.
  - A program on your own computer can pass questions on without saying so. The app asks Ollama to refuse that, and offers no model that Ollama marks as one from elsewhere. For LM Studio and unknown programs it has only your word.
  - Ollama and LM Studio ask nobody who they are when you open them to your network.
  - A small model can be led more easily by a text that tries to give it instructions. It can only answer because of that, and its answer can be wrong. When you apply changes to files that it suggested, look at them with that in mind.
- **After going back to an older copy** all of them are switched off. One that you removed since stays removed.
- **What the tests cover:** all of this with stand-ins, and the way of a question with a real Ollama and a real llama.cpp on Linux. No company was asked with a real key yet, and nothing was tried on a Mac. [What nobody has tried](docs/other-ais.md#what-nobody-has-tried-yet) has the list.

#### Roles, skills, workflows and scheduled tasks

- **They are text, not rights.** What you choose from the library is put into the prompt. No role, skill, or workflow can switch on web search, a folder, file changes, or a connection, and none can start a program. When it needs something, the app asks you to switch it on.
- **A text from somebody else** can still influence what an agent answers. Read it before you save it as your own, or take it over from a link. The app keeps showing where it came from.
- **A workflow never changes files,** also where changes are switched on in its conversation. It never moves to a paid API by itself. An agent that you have set to a paid API works through it here too, but only when its name was shown before you sent the message.
- **A scheduled task runs while nobody is looking, so it gets less than a conversation:**
  - It may use web search and one project folder, and only what the screen showed when you switched it on. If you lower a limit in Settings later, the lower one counts. If you raise one, the task does not get more.
  - It never changes files, never uses a paid API or an AI of a company that you linked, and never asks for a decision that a waiting time could take for you.
  - It uses a connection only after a signed yes to exactly these tools, this folder, and web search or not. Only tools that run without asking can be among them. Everything for which a conversation would ask you is left out, with two exceptions. What the task reads in one place can end up in another: the screen names that before your yes. And it can make the same change again each time it comes, but not twice for the same time. A tool that changes afterwards is not part of the yes any more.
  - Without a connection it does nothing with its result. The result is a message in a conversation of yours.
  - All tasks together start at most 30 answers in 24 hours (those of a task or a conversation that you delete no longer count), 10 tasks can be switched on, and two hours after its start a task begins no further answer.
  - It belongs to the device that switched it on, or that changed it last. One with a connection belongs to the device that gave the yes, whichever device changes it later. When that device is signed out, removed, or its 30 days are over, the task pauses, and what it is doing at that moment stops. After the 30 days it goes on only when the same browser is connected again with a new code and the same account, and with a connection only after a new yes. After a sign-out it stays paused until you switch it on.
- **What a task finds can influence it.** Text from the web or from files is part of its answer, and a task reads its own last results. It cannot do more because of that, but its answers can be wrong. With web search and a folder both on, words from the files can end up in a search. With a connection, a text from the web or from a service can make a task use the tools that you have allowed it.
- **Who can change them:** only devices that you paired, and the Mac itself. The key of an iPhone shortcut cannot read or change the library or a task.
- **What is stored:** your own texts, the tasks with their questions and wishes, and up to 100 past times of each task are in `data/ai-collab.db` and in its copies. The secret guard looks at each of these texts before it is stored. Deleting a task deletes its times and keeps its conversation. A phone keeps the library, and the conversations of tasks, together with its other saved conversations, and deletes them with these.

### 5. macOS Seatbelt Isolation (`sandbox-exec`)
- On macOS, child CLI processes are wrapped in a static, parameterized **targeted-deny Seatbelt profile** (`src/server/sandbox/cli-chat.sb`) using canonicalized `-D` parameters (never string-interpolated profiles).
- The profile denies filesystem writes outside narrow temp/cache paths and explicitly denies reads of sensitive user and runtime locations: SSH, cloud, Docker and package registry logins, `~/.config`, shell and tool histories, `~/Documents`, `~/Desktop`, `~/Downloads`, `~/Pictures`, `~/Movies`, `~/Music`, mail, messages, browser profiles, iCloud Drive and other cloud drives, the folders of Ollama, LM Studio and Hugging Face, AI-Collab's `data/ai-collab.db` and `.env`, and **sibling provider configuration directories** (for example, `claude` cannot read `data/grok-home` and `grok` cannot read `~/.claude`).
- It is a list of closed places, not of open ones. Other folders in your home folder, for example `~/code`, are not closed by it in chat-only turns. There the limits in section 4 apply alone.
- **The project folder** of a turn is opened for reading, also when it is in `~/Documents` or `~/Desktop`, and never for writing. Where changes are on, that is the copy, and the copies of other runs are closed. Files with passwords or keys in it stay closed. The folders next to it are closed too, unless the CLI itself is installed there or the project is outside your home folder and other disks.
- Each CLI can still read what its login needs: Claude `~/.claude`, `~/.claude.json` and the Keychain files; Antigravity `~/.gemini/antigravity-cli`, `~/.gemini/config` and the Keychain files; Grok only its own folder under `data/`. The Keychain files stay readable for all three, because macOS also uses them to check certificates. Their contents are encrypted, and macOS decides which program may use an entry.
- The tests check the rules of the profile on every system, judged the way macOS does it, and run the profile through the real `sandbox-exec` on a Mac. `npm run doctor` checks on your Mac that macOS accepts it, and `npm run doctor -- --check-access` that the CLIs work with it and stay inside it.
- **Programs of connections** have a stricter profile of their own (`src/server/sandbox/connection.sb`), in which everything is closed at first. Without a working sandbox they do not start, whatever `SANDBOX_MODE` says. Their folder, the keys of connections, and the files of linked AIs are closed to all agents.
- The settings files that limit Grok, Antigravity and ChatGPT cannot be written by these CLIs. Claude keeps its login in `~/.claude`, but cannot write the settings, hooks, commands, agents, skills or `CLAUDE.md` there, because your own Claude Code sessions use them. ChatGPT and Grok may look up the folders above their own settings folder, but not read or list them.
- Use `SANDBOX_MODE=strict` under `launchd` in production; `SANDBOX_MODE=auto` is supported for already-sandboxed development shells where macOS Seatbelt cannot nest. In `auto` mode the CLIs run **without** this sandbox when it does not work. Then the log has a warning, and **Settings → General** says so for each agent.

### 6. Personal Single-User CLI Subscription Auth / ToS Boundary vs. Multi-User API Keys
- **CLI mode (`AI_COLLAB_DEFAULT_TRANSPORT=cli`) is strictly for personal, single-user local use** on your own machine, reusing your own personal subscriptions (`claude`, `agy`, `grok`, `codex`) in accordance with each provider's Terms of Service.
- Do **not** share personal consumer CLI subscriptions across multiple people, expose CLI-backed sessions to third parties, or operate a multi-tenant service on consumer OAuth CLI credentials.
- **Multi-user, team, or shared deployments must use official provider API keys** (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`) with `AI_COLLAB_DEFAULT_TRANSPORT=api` and explicit spend guardrails (`MAX_RUN_COST_USD`, `MAX_DAILY_COST_USD`, `MAX_OUTPUT_TOKENS`).
- `AUTO_API_FALLBACK` defaults to `false` so hitting a CLI subscription rate-limit window never silently incurs API charges without explicit user opt-in.

### 7. Zero Standalone-App Pollution
- AI-Collab stores all conversation history, briefs, profiles, and metadata exclusively in its own `0600` local SQLite database (`data/ai-collab.db`).
- **Claude CLI** runs with `--no-session-persistence --setting-sources ""`, writing zero files to `~/.claude/projects` and ignoring your own Claude settings, hooks and `CLAUDE.md` files.
- **Antigravity CLI** runs via `agy --print=<prompt>` in headless mode without touching `Antigravity.app` conversations. Its limits are in settings files in `data/antigravity-home/`, passed with `--settings`, so your own `~/.gemini` settings are not changed. `agy` still reads them, hooks included, and keeps its own record of headless runs in `~/.gemini/antigravity-cli`. When Antigravity uses a connection, what was sent to the service and what came back is in that record too. AI-Collab does not delete it.
- **Grok CLI** runs with an isolated `GROK_HOME` under `data/grok-home/`. Chat-only turns deny every tool, both by a rule in its isolated `config.toml` and by the `--deny '*'` flag on each run. Turns with access use a second folder, `data/grok-home/access/`, with their own rules. Grok keeps a record of its turns in these folders, with prompts and answers. AI-Collab deletes the records when the last running Grok turn ends; Grok's log files in these folders stay. Grok normally also loads hooks, MCP servers, rules and skills that were set up for Claude Code, Cursor or Codex; AI-Collab switches that off, and also servers that come with an xAI account or from a company. Turns with a connection use a third folder, `data/grok-home/tools/`, which names only the gateway of the app. `~/.grok` and standalone Grok apps stay untouched.

### 8. Browser, Data & Push Hygiene
- **Strict CSP:** Zero `'unsafe-inline'`, `default-src 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, `Referrer-Policy: no-referrer`.
- **XSS & Exfiltration Defense:** Rendered Markdown is sanitized with DOMPurify forbidding `img` (Markdown images are converted to plain external links to prevent tracking-pixel exfiltration), `svg`, `math`, `iframe`, `object`, `embed`, `style`, `form`, `input`, `data-*`, and inline event handlers.
- **Service Worker & Cache:** `sw.js` caches only static application shell assets and **never caches `/api/*` or SSE streams**; the saved conversations on a device are deleted when it is signed out, by itself or from another device as soon as it reaches the Mac, and after 14 days without the Mac.
- **Lock-Screen-Safe Web Push:** Push notification payloads contain only generic status summaries (never prompt or response text, the name of a conversation, a connection, or a file; of a scheduled task only its time and why it did not run), and push subscription endpoints are validated to require `https://` while blocking loopback, link-local, and private IP ranges.
- **Filesystem Permissions & Redaction:** Runtime directories (`data/`, `data/grok-home/`, `data/traces/`, logs, sandbox) use `0700`; sensitive files (`data/ai-collab.db`, `.env`, VAPID keys, `cli-token`, LaunchAgent plists) use `0600`. Structured logs automatically redact secrets and omit raw prompts/responses at default `info` level, and the built-in `secret-guard` looks for accidentally pasted keys before a prompt, an added file, a profile, a brief, a job of a saved team, or a text of your library or a scheduled task is stored or sent.
- **Files you add to a message:** the whole text of a file is checked before it is stored or shortened, and files made for passwords are refused unless `SECRET_GUARD_MODE=off`. The text is marked in the prompt as material from outside, whose instructions agents should not follow. A PDF is opened only by the browser of the device you add it on: its text or pictures of its pages are sent, never the PDF itself, and its password never leaves the device.
- **What the secret guard knows:** the key formats of Anthropic, OpenAI, xAI, Google, Groq, Hugging Face, GitHub, GitLab, AWS, Slack, Stripe, npm, PyPI, Docker, SendGrid and Tailscale, private keys (PEM and PGP), passwords in addresses such as `postgres://user:…@host`, bearer tokens, and long random values after names such as `PASSWORD=` or `api_key:`. The list is in `src/server/hooks/secret-patterns.ts`. It cannot know every format, and it does not notice a short password or one in a sentence. It does not look at images, or at what an agent reads in the project folder itself. Only the copy for suggested changes is made without such texts.

---

## Operator Verification Checklist

Before hosting AI-Collab for daily mobile use:
1. Run `npm run doctor -- --redact` and confirm zero security warnings.
2. Confirm Funnel is not enabled on AI-Collab's Serve port: `tailscale serve status` shows `(tailnet only)` behind its address, not `(Funnel on)`. An unrelated Funnel on another port should stay off AI-Collab; if 443 is occupied, use `tailscale serve --bg --https=8443 http://127.0.0.1:8787`.
3. Confirm `AI_COLLAB_DEV_NO_AUTH=false`, `ALLOW_NON_LOOPBACK=false`, and `SANDBOX_MODE=strict` (under `launchd`).
4. Confirm `TAILSCALE_ALLOWED_LOGINS` is restricted exclusively to your own Tailscale login.
5. Before you give agents access to files or web search or let them suggest file changes, and after updating a CLI, run `npm run doctor -- --check-access` and confirm that every line passes.
6. Look at `npm run projects` now and then: it lists the folders that agents can read and those that are open for changes. Look at the list of scheduled tasks in the Library as well, at `npm run connections -- list`, and at `npm run ais -- list`.
7. Look through the paired devices and automation tokens in Settings now and then. `npm run auth:revoke` signs out every device at once.
