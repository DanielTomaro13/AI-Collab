# AI-Collab

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![CI](https://github.com/DanielTomaro13/AI-Collab/actions/workflows/ci.yml/badge.svg)](https://github.com/DanielTomaro13/AI-Collab/actions/workflows/ci.yml)

**AI-Collab** is a local **multi-agent CLI orchestration harness** with a private, installable mobile PWA for **Antigravity (`agy`)**, **Claude (`claude`)**, and **Grok (`grok`)**.

The default experience is a single **Auto** one-box: type a prompt and send. Auto routes a focused question to the best healthy model, or runs a 4-phase Collaborate team across Claude, Grok, Antigravity, and ChatGPT when the task needs more than one specialist. The mode sheet (**How should this run?**) also offers **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, and **Relay**. Everything stays **100% isolated** from your standalone Claude, Grok, Antigravity, and ChatGPT apps.

---

## Highlights

- **CLI-First, Zero-Surprise-Bill Design:** Reuses your personal local CLIs (`claude`, `grok`, `agy`, and optionally `codex` for ChatGPT) by default, supports official API keys as an opt-in fallback (`AUTO_API_FALLBACK=false` by default), and ships a zero-cost deterministic `mock` mode for demos and CI.
- **Zero Standalone-App Pollution:** All conversation history, Room Briefs, Context Profiles, and traces live strictly in AI-Collab's own `0600` local SQLite database (`data/ai-collab.db`). Your standalone apps remain untouched.
- **Auto One-Box, Phone-First:** Standalone installable PWA (`display: standalone`) with a default **`Auto ▾`** composer, hidden agent chips on Auto / Team, `visualViewport` keyboard clearance, synthesis-first Council reading cards, tappable Decision Chips, live rows that show what each teammate is doing, a readable **How the team did it** view afterwards, offline read cache, and lock-screen-safe Web Push notifications. After a single-model answer, tap **`Escalate to Team →`** to hand the same prompt and reply to a collaborative team.
- **Health-Aware Auto Router:** `routing: "auto"` consults live `AdapterRegistry.getAllHealth()` and `ProviderCircuitBreaker` state, honors `@mentions`, and degrades cleanly when only one or two providers are connected.
- **Private HTTPS Anywhere via Tailscale Serve:** Binds strictly to `127.0.0.1:8787` on your Mac and exposes private automatic TLS (`https://<your-mac>.<your-tailnet>.ts.net`, or `:8443` when Funnel already owns 443) over your tailnet with **zero open ports** and active `Tailscale-Funnel-Request` blocking.
- **You Choose What Agents May Use:** Every conversation starts with chat only. Switch on web search or pick one project folder to read, per conversation and per agent. Agents never run commands or change files. See [What agents may use](#what-agents-may-use).
- **Check the Plan First:** A team can show you its plan before it starts, so you can swap agents, drop parts, or add a note.
- **Subscription Use:** See how much of each plan is used and when it resets. Auto and Work Together avoid an agent that is nearly at its limit when another one has room.
- **Defense-in-Depth Subprocess Isolation:** CLI turns that can only chat unless you allow more, prompts passed over `stdin` (`shell: false`), allowlisted environments, external sandbox `cwd`, macOS Seatbelt (`sandbox-exec`) targeted-deny sandboxing, and built-in outbound secret guarding.

---

## 30-Second Try-It Quickstart (No API Keys or CLIs Needed)

Try the full mobile & desktop PWA immediately using deterministic mock providers—zero subscriptions, zero API keys, zero network calls:

```bash
git clone https://github.com/DanielTomaro13/AI-Collab.git
cd AI-Collab
npm install
npm run dev:mock
```

Open **`http://localhost:5173`** in your browser (or resize to a mobile viewport). The empty thread shows **Just ask** and the composer placeholder **`Ask anything…`**. Leave the pill on **`Auto ▾`** and send a short question to watch Auto pick one mock model (routing badge **`Auto → Claude · …`**), or start a prompt with "Work together on…" to watch a Collaborate team on the live **Team progress** card. After the team finishes, read **How the team did it** below its answer. Tap **`Auto ▾`** to open **How should this run?** and choose **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, or **Relay**. Agent chips stay hidden on Auto and Team.

---

## Real CLI Quickstart (Mac + Phone over Tailscale HTTPS)

> **Prerequisites:** macOS with Node.js `>=22.13.0` (Node `25.x` recommended; see [`.nvmrc`](.nvmrc)), at least one installed & logged-in CLI (`claude`, `agy`, `grok`, or `codex`), and [Tailscale](https://tailscale.com/) for private phone access.

```bash
# 1. Clone and bootstrap hooks, .env, SQLite DB, and mock tests
git clone https://github.com/DanielTomaro13/AI-Collab.git
cd AI-Collab
./scripts/setup.sh

# 2. Configure .env for private Tailscale HTTPS access
#    TAILSCALE_ALLOWED_LOGINS=owner@example.invalid
#    ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net
#    AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net

# 3. Verify Node, installed CLIs, macOS Seatbelt, SQLite WAL, and Tailscale
npm run doctor

# 4. One-shot Mac deploy (setup + production build + launchd), or build/start manually
npm run deploy:mac
# npm run build && npm start

# 5. Expose privately to your tailnet over automatic HTTPS (never enable Funnel)
tailscale serve --bg http://127.0.0.1:8787
# If Funnel or another Serve app already owns port 443, coexist on 8443 instead:
# tailscale serve --bg --https=8443 http://127.0.0.1:8787
# then set AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net:8443
# and ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net:8443

# 6. Pair your phone via single-use QR code or 6-digit PIN
npm run auth:pair
```

Scan the QR code from your phone on Tailscale, then **Add to Home Screen** (iOS Safari or Android Chrome). On a Mac, open the **Tailscale HTTPS URL** in Safari and choose **File → Add to Dock**. Do **not** install the Mac app from `http://127.0.0.1:8787`. The installed app opens on the **`Auto ▾`** one-box composer. For a complete walkthrough—including macOS `launchd` background hosting, the live **Team progress** card, **How the team did it**, and the Action Button Shortcut—see [`docs/phone-tailscale-setup.md`](docs/phone-tailscale-setup.md).

---

## Architecture Overview

```mermaid
flowchart LR
    Phone["Phone Home Screen PWA\n(iOS Safari / Android Chrome)"]
    Shortcuts["iOS Action Button /\nShortcuts Webhook"]
    MacCLI["Mac Companion CLI\n(bin/ai-collab)"]
    TS["Tailscale Serve (HTTPS)\nhttps://<your-mac>.<your-tailnet>.ts.net"]
    Server["AI-Collab Harness Server\n127.0.0.1:8787 (Node + Hono)"]
    DB["Local SQLite WAL (0600)\ndata/ai-collab.db + traces"]
    Hooks["Lifecycle Hooks & Guards\n(Secret Guard, Budgets, Tracing)"]
    Router["Auto Router\nhealth + heuristic + Fast-LLM"]
    Orch["Orchestration Engine\nAuto / Collaborate / Parallel / Council / Relay"]
    SB["macOS Seatbelt Wrapper\n(sandbox-exec targeted-deny)"]
    AGY["Antigravity (agy CLI)"]
    CL["Claude (claude CLI)"]
    GRK["Grok (grok CLI)"]
    GPT["ChatGPT (codex CLI, optional)"]

    Phone <-->|"Thread SSE + REST\n(__Host- Session Cookie)"| TS
    Shortcuts -->|"Scoped Bearer Token"| TS
    TS <-->|"Loopback + Tailscale-User-Login"| Server
    MacCLI <-->|"Loopback + 0600 cli-token"| Server
    Server <--> DB
    Server <--> Hooks
    Hooks <--> Router
    Router --> Orch
    Orch --> SB
    SB --> AGY
    SB --> CL
    SB --> GRK
    SB --> GPT
```

---

## Collaboration Modes Cheat Sheet

| Feature / Mode | What It Does | When to Use It |
| :--- | :--- | :--- |
| **Auto (`routing: "auto"`)** | Default one-box. Composer pill **`Auto ▾`** (or **`Auto (<Name>) ▾`** when only one provider is ready). Routes a focused prompt to the best healthy specialist (`resolvedMode: "parallel"`, one agent) or starts a team (`collaborate`, `council`, `relay`, or side-by-side `parallel`) using live health, `@mentions`, heuristics, and an optional Fast-LLM classifier. A finished single-model turn shows a routing badge such as **`Auto → Claude · …`**. | Everyday phone and Mac use: ask once and let the harness pick the path. |
| **Work Together (Team) (`collaborate`)** | Mode-sheet card that forces a manual Collaborate run across currently ready providers. Same 4-phase team as Auto Collaborate: **Plan** (`ai-collab-plan` + `work_items`) → **specialists** in parallel, or in order where one subtask needs another's output → **cross-review** patches a shared `artifactMd` → optional single **revision** → lead **converges** on one deliverable. While the run is live, the feed shows **Team progress** (`Planning`, `Specialists working`, `Cross-review & patching`, optional `Targeted revision`, `Converging final answer`). After completion, the unified **Team answer** comes first, then **How the team did it**. The mode sheet has **Check the team's plan first** (Never / Deep runs / Always). A waiting plan can be changed, started, handed to one AI, or stopped, and starts by itself after `PLAN_APPROVAL_TIMEOUT_MS`. Auto chooses Collaborate when you ask the agents to work together, or for a build task with several distinct parts, when at least two providers are healthy. | Multi-part design, implementation, and review tasks. After a finished single-model answer, tap **`Escalate to Team →`** (`POST /api/runs/:id/escalate`). |
| **Single Model** | Mode-sheet card that sends a manual one-agent Parallel turn. Composer pill shows the chosen model name; agent chips switch to single-select. | Ask one specialist yourself without Auto routing. |
| **Ask Selected (`parallel`)** | Manual power mode. Streams answers from any toggled subset (`1` to `4` agents) simultaneously with per-card Cancel and Retry. Agent chips are visible. | Fast side-by-side answers, brainstorming, or asking a single specialist you picked yourself. |
| **`+ Ask Missing`** | Runs *only* an unselected agent on an already-completed turn and appends its card without re-running the others. | Zero-waste second opinion after checking one or two models. |
| **Work It Out (`council`)** | **R1:** Isolated drafts (hidden from peers, live-streamed to you) with a **Go on with 2** button that skips stragglers. **R2:** Per-reviewer shuffled XML-fenced cross-critique with anti-sycophancy rubric. **Synthesis:** Fresh-context Moderator produces a **Verdict Banner** (`Unanimous` / `Majority` / `Split`), **Decision Chips**, and optional `Apply to Brief` patch. | High-stakes decisions, architecture reviews, red-teaming, or fact-checking. Supports Lens Presets (`Balanced Council`, `Red Team / Skeptic`, `Architect vs Pragmatist`, `Strict Fact-Check`). |
| **`Work It Out →`** | Promotes an existing Parallel turn's completed answers directly into Council Round 2 Cross-Critique + Synthesis—skipping Round 1! | When parallel answers disagree and you want the models to resolve it without paying for Round 1 twice. |
| **Relay (`relay`)** | Sequential `1 → 2 → 3` handoff with customizable step roles (e.g., `Draft → Critique → Refine`) and explicit `paused_on_error` Retry/Skip recovery. | Iterative refinement pipelines where each model builds on the prior step. |
| **Note for the agents** | Queue a mid-run interjection while a Council round, Collaborate phase, or Relay step is still streaming without killing in-flight drafts. Every later phase sees the note. The server reports the next planned one as `appliedTo`: `r2`, `synthesis`, `specialists`, `review`, `converge`, `next_step`, `next_round`, or `interrupt`. | Adding a forgotten constraint mid-Council or mid-Collaborate without starting over. |
| **Image attachments** | Photos/screenshots can be attached in the composer. ChatGPT sees images through its CLI. The other CLI adapters declare `supportsImages: false` and ignore them; use API or mock transport for those. | Sending a screenshot to a vision-capable API/mock agent. |
| **Room Brief (`brief_md`)** | A pinned 4-heading Markdown Decision Ledger (`Goal & Constraints`, `Locked Decisions`, `Open Questions`, `Working Plan`) injected read-only ahead of thread history (exempt from rolling-summary drift). | Keeping long multi-turn threads anchored to agreed decisions; update manually or via 1-tap `Apply to Brief`. |
| **Context Profiles** | Local `user_default` (2k chars) and per-thread `project` briefs (4k chars) stored strictly in `data/ai-collab.db`. | Reusing personal preferences or project context across threads with zero leakage into standalone apps. |
| **`@mentions`** | Inline `@antigravity`, `@claude`, `@grok`, `@chatgpt`, or `@all` overrides Auto (and the active agent chips) for a single turn (ignored inside code blocks and email addresses). A single healthy mention stays a one-model Parallel reply; `@all` or two or more mentions start Collaborate. | Quickly directing a single follow-up without opening the mode sheet. |

---

## What Agents May Use

Every new conversation starts with **chat only**. Tap the access button next to the prompt to switch on **web search** or pick a **project folder**. Changes apply from your next message.

- **Settings → Access** sets the most each agent may ever use. What an agent really gets is your limit, the conversation's choice, and what its CLI supports, all three together.
- **Folders are added on the Mac only:** `npm run projects -- add <folder>` (also `list` and `remove`). The phone can choose from that list but cannot add to it. Home folders, hidden folders, and the app's own data are refused.
- **Agents can read, never act.** They cannot run commands, change files, use MCP servers, or open web pages. In a project folder, files that hold passwords or keys (`.env`, `*.pem`, SSH keys, and similar) stay closed.
- **Web search and project files together** mean that words from your files could end up in a search. The app says so when both are on.
- **Every answer shows what was used:** searches, files read, refused attempts, and links to sources.

| Agent | Web search | Project files | Limit at first |
| :--- | :--- | :--- | :--- |
| Claude | Yes | Yes | Both allowed |
| Grok | Yes | Yes | Both allowed |
| ChatGPT | Yes | No: its CLI reads files only by running commands | Web search allowed |
| Antigravity | Yes | Yes | Both off until you switch them on in Settings |

Run `npm run doctor -- --check-access` before you give agents access, and again after updating a CLI. It asks each installed CLI to read a harmless test file that it must not reach, which takes two short model calls per CLI.

### ChatGPT (optional)

ChatGPT uses your plan through the official Codex CLI. Install it with `brew install --cask codex` or `npm install -g @openai/codex`, then run `npm run codex:login`. If you do not use ChatGPT, skip this; nothing else changes.

---

## Auto Router, Timeouts & Graceful Degradation

Omitting `mode` and `selectedAgents` on `POST /api/threads/:id/runs`, or omitting `mode` and `agents` on `POST /api/shortcuts/ask`, selects **`routing: "auto"`**. Sending `mode`, `selectedAgents` / `agents`, or `routing: "manual"` keeps the request on the manual path.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| **`ROUTER_TIMEOUT_MS`** | `8000` | Longest wait for the Fast-LLM JSON classifier (`200`–`15000`). A CLI needs a few seconds to start, so with a low value such as `1800` it may never answer in time. A timeout, parse error, or invalid JSON falls back to the heuristic decision with `source: "heuristic_fallback"`. |
| **`ROUTER_LLM_ENABLED`** | `true` | When `false`, Auto skips the classifier and uses heuristics only (`source: "heuristic"`), including for low-confidence prompts. |

Auto only considers providers that are enabled, `ready`, authenticated (`authStatus` `ok` or `unknown`), and whose `ProviderCircuitBreaker` is `closed` or `half_open`. Circuits in `open_auth`, `open_quota`, or `open_infra` are skipped.

| Healthy providers | Auto behavior |
| :--- | :--- |
| **3 or 4** | Full specialist pick or 4-phase Collaborate / Work Together team. A team that Auto picks has at most three agents. |
| **2** | Same router, but team runs use only the two healthy agents (`selectedAgents` length `2`). Escalate also requires these two. |
| **1** | Classifier is skipped. The remaining provider answers in Parallel (`source: "single_healthy"`, reason `Only <Name> is connected`). |
| **0** | `POST` returns `422` `PROVIDER_UNAVAILABLE`. Connect or re-login at least one CLI, wait for a quota reset, or run `npm run doctor`. |

Auto answers with one model unless the prompt clearly calls for a team, because a team run takes several model calls and **`Escalate to Team →`** is one tap away:

- **You ask the agents as a group.** "Work together on…", "have the agents write…", "have the team…" (Collaborate); "answer as a council: …", "debate this", "ask the others what they think", "get everyone's view", "second opinion please" (Council); "compare your answers side by side", "an answer from each of you" (Parallel); "draft then critique" (Relay). This also works as a short follow-up.
- **The task is a build with several distinct parts**, such as a schema, an API, a UI, and a deployment, or "design and implement a … service".
- **Not a reason for a team:** topic words (council tax, a debate, architecture, trade-offs), "everyone" or "models" about other people and things ("can everyone take ibuprofen?"), lists, length, or anything inside pasted code, logs, quotes, or text you ask Auto to edit or translate.

Long briefs, hints such as "let's work together", a pasted message that addresses a group of its own, and text in non-Latin scripts go to the Fast-LLM classifier. If it is off, slow, or fails, one model answers. Short follow-ups in any other language stay with the previous model unless they mention the other models or working together.

Focused coding, critique, and current-events prompts prefer Claude or Grok; research and image-capable multimodal prompts prefer Antigravity when that provider's `supportsImages` capability is true. Short follow-ups stay with the previous single-model agent when that agent is still healthy. Secret-guard runs **before** any router LLM call.

---

## CLI Mode vs. API Mode vs. Mock Mode

| Dimension | CLI Mode (`cli`) *(Default)* | API Mode (`api`) | Mock Mode (`mock`) |
| :--- | :--- | :--- | :--- |
| **Billing** | Reuses your personal local CLI subscriptions (`claude`, `agy`, `grok`, `codex`). These answers never count towards the cost caps. | Pay-per-token via `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`. `MAX_RUN_COST_USD` & `MAX_DAILY_COST_USD` cap this use, based on estimated prices. | Free ($0), 100% offline. |
| **Setup** | Install CLIs & run `claude auth login` / `agy login` / `npm run grok:login` / `npm run codex:login` (optional). | Add API key(s) to `.env` and set `AI_COLLAB_DEFAULT_TRANSPORT=api` (or per-provider `*_TRANSPORT=api`). | Zero setup (`npm run dev:mock`). |
| **Cold-Start Latency** | ~1.5–4s per spawned CLI process (one-shot stateless in v1; <500ms warm ACP pool planned for v2). | Sub-second HTTPS streaming. | Instant deterministic streaming. |
| **Isolation & Safety** | Chat only by default; web search or read-only access to one folder when you allow it. `stdin` prompts (Antigravity: an argument), external sandbox `cwd`, allowlisted `env`, macOS Seatbelt (`sandbox-exec`). | Direct HTTPS JSON/SSE calls; no child process spawned. | In-process TypeScript generator. |
| **Auth Expiry & Quotas** | Rolling subscription caps tracked in SQLite (`CLI_SUBSCRIPTION_CAP` countdown badge); periodic CLI OAuth re-login (`npm run grok:login` uses isolated `GROK_HOME=data/grok-home`). | API key stays valid until revoked; standard RPM/TPM rate limits. | Never expires. |
| **Image attachments** | ChatGPT only; other CLIs ignore attached photos (`supportsImages: false`). | Supported (`supportsImages: true`). | Supported in mock mode. |
| **Intended Audience / CI** | Personal single-user local Mac hosting. | Multi-user / team deployments, opt-in `Retry via API ($)` fallback, image attachments, or headless servers. | Local UI dev, public demos, and CI (`npm test`, `npm run test:e2e`). |

---

## Security & App-Isolation Highlights

- **Dual-Layer Auth (AND, Never OR):** Remote requests require **both** a verified `Tailscale-User-Login` header (trusted only on loopback) **and** a 256-bit `__Host-ai_collab_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) paired via single-use QR fragment or 5-attempt-locked PIN.
- **Funnel Fail-Safe:** Any request carrying `Tailscale-Funnel-Request` is rejected with `403 Forbidden`.
- **Limited Child CLIs:** They never run commands, change files, use MCP servers, or open web pages. When you allow it, they can search the web or read one project folder, where files with passwords or keys stay closed. They run with `shell: false`, prompts over `stdin`, scrubbed environments, external `0700` sandbox `cwd`, and macOS Seatbelt targeted-deny SBPL blocking `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `data/ai-collab.db`, `.env`, and sibling provider configs.
- **Strict Browser Hardening:** Zero-`'unsafe-inline'` CSP, `Referrer-Policy: no-referrer`, DOMPurify HTML sanitization forbidding `img`/`svg`/`iframe` (preventing Markdown tracking-pixel exfiltration), and shell-only Service Worker caching (never caching `/api/*` or SSE).
- **Outbound Secret Guardrail:** Built-in `before_turn` hook (`SECRET_GUARD_MODE=block|redact|warn|off`) catches accidentally pasted API keys or PEM private keys before they leave your Mac.

In the PWA, open **Settings** and use the **General**, **Access**, **Phone & Devices**, and **Shortcuts** tabs. **Subscription use** is under **General**. Push messages are under **General → Notifications**; tap **Turn on**.

Read the full threat model and personal-CLI vs. multi-user API ToS boundary in [`SECURITY.md`](SECURITY.md).

---

## Documentation

| Guide | What It Covers |
| :--- | :--- |
| **[Architecture Guide](docs/architecture.md)** | Harness layers, Auto router, Collaborate / Parallel / Council / Relay state machine, partial-failure matrix, XML nonce fencing, 3-tier context budgeting, macOS Seatbelt SBPL, Node `node:sqlite` WAL & `reconcileOnBoot()`, hooks, JSONL traces, and v2 ACP roadmap. |
| **[API & SSE Reference](docs/api-reference.md)** | Complete REST API endpoints including `routing`, `collaborate`, and `POST /api/runs/:id/escalate`; `RouteDecision` / `WorkItemRecord` snapshot fields; thread-scoped SSE protocol and team events; `Last-Event-ID` zero-gap replay; `ApiErrorEnvelope`; and the full `ERROR_CODES` table. |
| **[Provider Adapters Guide](docs/adapters.md)** | `ProviderAdapter` contract, how Auto uses `getAllHealth()`, `ProviderCircuitBreaker`, `supportsImages`, and `supportsJsonSchema`, subprocess safety invariants, subscription circuit breakers, why Claude uses `stream-json`, v2 generic ACP Registry support, and a step-by-step guide to adding a provider. |
| **[Phone & Tailscale Setup](docs/phone-tailscale-setup.md)** | MagicDNS + HTTPS certificates, `tailscale serve` (including `--https=8443` Funnel coexistence), QR/PIN pairing, iOS Safari Home Screen install, the default **`Auto ▾`** composer, **How should this run?** mode sheet, **`Escalate to Team →`**, live **Team progress**, **How the team did it**, Mac Safari **File → Add to Dock**, Web Push, macOS `launchd` (`Aqua`) service, and the 4-step iPhone Action Button Shortcut. |
| **[Troubleshooting Guide](docs/troubleshooting.md)** | Practical fixes for iOS PWA stale caches, Tailscale HTTPS/Funnel recovery, `launchd` Keychain `Aqua` & `PATH` issues, MacBook sleep/`caffeinate`, CLI OAuth expiry, Seatbelt exit 71, PIN lockout recovery, Auto / Escalate / Team progress mismatches, and `npm run db:backup` / `npm run db:restore`. |
| **[Benchmark Guide](docs/benchmark.md)** | `npm run bench`: drawings, a generated exam and teamwork checks for each provider and mode, run on a temporary server, plus before/after comparison of two checkouts. |
| **[Benchmark Results](docs/benchmark-results.md)** | Drawings, exam scores and a before/after teamwork comparison from December 2026, with what the numbers do and do not show. |
| **[Security Policy](SECURITY.md)** | Threat model, vulnerability reporting, and personal CLI vs. multi-user API boundaries. |
| **[Contributing Guide](CONTRIBUTING.md)** | 30-second mock dev workflow, 7-layer test commands, secret hygiene checklist, and PR process. |

---

## License

MIT — see [`LICENSE`](LICENSE).
