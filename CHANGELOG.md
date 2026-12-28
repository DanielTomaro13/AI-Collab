# Changelog

All notable changes to **AI-Collab** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Choose what agents may use.** A button next to the prompt shows the current access and switches on web search or one project folder for the conversation. Settings → Access holds the limits per agent. New conversations start with chat only. Agents can never run commands, change files, or open web pages.
- `npm run projects -- add <folder>` registers a folder that agents may read. Folders can only be added on the Mac. Files with passwords or keys stay closed, and links that lead out of the folder do not work.
- Answers show which files were read, what was searched, what was refused, and links to sources. Sources found by one agent reach its teammates and the final answer.
- **ChatGPT as an optional fourth agent**, through the official Codex CLI and your ChatGPT plan (`npm run codex:login`). It can look at images and, when allowed, search the web. Without it nothing changes.
- **Check the team's plan first** (Never / Deep runs / Always): give parts to other agents, leave parts out, add a note, let one agent answer, or stop. Without an answer the team starts after `PLAN_APPROVAL_TIMEOUT_MS` (5 minutes by default). A push message says when a plan is ready.
- **Subscription use** in Settings, with bars, reset times, and totals for the last seven days (`GET /api/usage`). Auto and Work Together avoid an agent whose plan is nearly used up when another one has room, and say why. Agents you choose yourself are never swapped.
- `npm run doctor -- --check-access` tests with a harmless file that each installed CLI keeps to its limits. It uses two short model calls per CLI.
- **Prompt benchmark:** `npm run bench` compares providers and modes with drawings, a generated exam and teamwork checks on a temporary server, and writes a readable report. `--server-dir <checkout>` and `--compare` give a before/after comparison of two versions of the app. See `docs/benchmark.md`, and `docs/benchmark-results.md` for the first results.
- An **"I've logged in, try again"** button in Settings → Agent Status, and above the message box when no provider is ready.
- Collaborate shows the team's assembled work with a short notice when the final merge fails, is stopped, or comes back without an answer.
- Error codes `MODEL_NO_ANSWER` and `CLI_MODEL_UNAVAILABLE`, and the optional `AI_COLLAB_GROK_HOME_DIR` setting for a Grok login folder outside the data folder.
- Ongoing v0.1.0 implementation across Core Harness Server, Parallel/Council/Relay Orchestrator, Mobile-First PWA, macOS `launchd` hosting, and documentation.
- **Wave 1 — Auto Router + Collaborate Engine:** Health-aware Auto prompt router (`routing: "auto" | "manual"`) with heuristic + optional Fast-LLM classifier (`ROUTER_TIMEOUT_MS`, `ROUTER_LLM_ENABLED`); 4-phase `collaborate` mode (plan → specialists → review → optional revision → converge); SQLite migration `003_collaborate.sql` (`work_items`, `runs.plan_json`, `runs.artifact_md`); `POST /api/runs/:id/escalate` for completed single-model answers; SSE events `run.routed`, `team.plan`, `team.subtask.started`, `team.subtask.done`, `team.subtask.reassigned`, `team.review`, and `team.converged`; mock-adapter and router/collaborate test coverage.
- **Wave 2 — Phone-First Auto UX:** Default **`Auto ▾`** one-box composer that routes focused prompts to the best healthy model or starts Collaborate / Work Together; **`Escalate to Team →`** on single-model answers; live **Team progress** during Collaborate; post-run **`Teamwork (N agents · M steps)`** drawer; mode sheet cards **Auto**, **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, and **Relay**.

### Changed
- A team run shows each agent's step, elapsed time, and activity. Afterwards the answer comes first, followed by **How the team did it** in plain words.
- The prompt box grows with its text up to about 40% of the visible height.
- Agents are told today's date and whether they can search the web or read files, and are asked to say what needs checking when they cannot.
- Auto asks Claude first to classify a prompt, puts at most three agents on a team, and sends images to an agent that can see them without a paid API.
- When the lead cannot write a team's final answer, another agent writes it.
- Antigravity starts in Default mode with limits from AI-Collab, and a script checks each of its tool calls. Versions before 1.5.8 can chat but cannot get access; run `agy update`.
- `npm run doctor` checks that macOS accepts the sandbox profile.
- Signing out takes a second tap.
- A turn stops with an error when a CLI reports that it did something the turn does not allow.
- Grok no longer loads hooks, MCP servers, rules, and skills that were set up for other tools.
- **Auto routing:** a team starts only when you ask the agents as a group (for example "as a council", "work together on", "ask the others") or set a build task with several distinct parts. Topic words, lists, length, and pasted code, logs or quotes no longer start one. When routing is uncertain and the classifier is off, slow or fails, one model answers.
- **Collaborate:** a reviser receives its own draft and each reviewer's comments on it; the lead receives every review in full with the goal and success criteria; subtasks run in dependency order and receive their inputs' output; the planner may answer with a single model only when Auto's classifier guessed that a team was needed, not when you asked for one.
- **Council:** a +1 Round works from the original answers, all critiques and the previous synthesis. Critiques reach the moderator word for word.
- **Steering:** a note sent during a Council, Collaborate or Relay run reaches every later phase and takes precedence over the original request.
- **Memory:** recent turns, and text passed between agents, are carried word for word while they fit in `CONTEXT_BUDGET_TOKENS`, instead of being cut at a fixed length. Long threads and team runs use more input tokens than before; lower that value to limit it.
- `ROUTER_TIMEOUT_MS` is now `8000` by default, so a subscription CLI has time to answer when Auto asks it to classify an unclear prompt.
- Collaborate: when one agent wrote everything, its teammates review it instead of the author.
- Default Grok models are now `grok-4.5` (fast) and `grok-4.6` (deep). If the Grok CLI does not know the configured model, the turn runs once on the CLI's default, and Settings names the setting to change.
- The isolated Grok config follows the format and flags of the current CLI. Generated configs are upgraded in place; an edited one that lacks the deny-all rule is saved as `config.toml.bak` and replaced.
- Starting a run, retrying a card or adding an agent in a conversation that is being deleted returns `404`.
- Wave 3C documentation audit: aligned `README.md`, `docs/phone-tailscale-setup.md`, `docs/architecture.md`, `docs/api-reference.md`, and `docs/troubleshooting.md` with the merged Wave 2A UI. Live Collaborate progress is the **Team progress** card; the **Teamwork** drawer appears after the run finishes. `.env.example` and `docs/adapters.md` already matched `ROUTER_TIMEOUT_MS` / `ROUTER_LLM_ENABLED` and the Auto health/capability contract.

### Fixed
- **Mac: answers and project folders work again.** Antigravity's own program refused an option of the app and every answer stopped. Claude could not create its temporary folder. The sandbox kept project folders closed that the owner had opened. All four real programs are now tested on a Mac with every change.
- Antigravity is told which files a project folder holds, because it can open files but not list them.
- Safari: menus are as high as other controls, and the conversation list gives the focus back to its button.
- The app asks for Node.js 22.16 or newer. It never started on 22.13 to 22.15.
- The benchmark repeats a task that the app refused before any model was asked.
- Retrying a team's final answer, a part, a revision, a review, or a relay step sends that step's real prompt, and a successful retry of the final answer updates the run. Retrying a plan is refused with an explanation.
- Retries and added agents can be stopped, attachments are sent again with them, and they follow the daily limit for paid API use. A retried team or council step gets the same material as the first time. For a team run made before this update, sending the message again works better than retrying its final answer.
- A Claude service that is overloaded no longer pauses Claude.
- The first message of a conversation is kept when sending fails.
- The price of Gemini and xAI API answers includes their thinking.
- Answers from your subscriptions no longer count towards `MAX_RUN_COST_USD` and `MAX_DAILY_COST_USD`; the price shown on them is only an estimate. Paid API use now counts towards both, estimated from the tokens used.
- Plans, reviews, and verdicts are never shown as raw data, also not while an answer is being written.
- The conversation keeps following new text while several agents write at once.
- Grok replies and reasoning from the current Grok CLI are shown again.
- A turn that ends without any answer text is reported as an error with a Retry, not saved as a completed empty reply. It does not pause the provider when the model reached its output limit or declined.
- In a follow-up to side-by-side answers, each agent is told which earlier replies are its own.
- After logging in to a provider again, Retry or a prompt sent only to that provider brings it back. Login instructions name working commands (`claude auth login`, `npm run grok:login`).
- Deleting a conversation that is still answering stops its work first and leaves other conversations alone.
- Plans, reviews and verdicts with null, over-long, mis-cased or aliased fields, trailing commas, comments, or one invalid list item are used instead of being discarded. A run is marked degraded when part of its plan was unusable.
- Machine-readable trailer blocks no longer appear in finished messages, and answers that quote code mentioning a trailer tag are stored unchanged.
- Rolling summaries are written from the full text of older turns. A summary or automatic title that failed, was cut off, or came back empty is not saved.
- Text passed from other agents is trimmed when needed so an Antigravity CLI prompt fits in one command-line argument.
- Antigravity CLI adapter now matches `agy` 1.6.4: `--print-timeout <N>s`, prompt via `--print=<prompt>` (safe for leading `-`), stdin closed immediately, and NDJSON parsing of `event`-keyed `init` / `step_update` (`text_delta`, `usage`) / `result` (`status`, `response`, `usage`) frames without duplicating streamed text.

### Security
- Files that a message names with an `@` follow the limits of the turn for every agent.
- More kinds of key and password files stay closed.
- On a Mac, the CLIs can no longer read shell histories, Docker and package logins, browser profiles, cloud drives, or the Pictures, Movies, and Music folders. Each CLI can read only its own login.

## [0.1.0] - 2026-12-25

### Added
- Public repository governance (`LICENSE` MIT, `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, GitHub issue forms, PR template, and Dependabot configuration).
- Local pre-commit secret and privacy leak guardrails (`.githooks/pre-commit`) blocking forbidden secret/state files, credential prefixes, personal home paths, and non-placeholder Tailscale hostnames, with automatic `gitleaks` integration.
- GitHub Actions CI pipeline (`.github/workflows/ci.yml`) with pinned actions, minimal `contents: read` permissions, Node 25.x typecheck, Vitest suites, production build, Playwright mobile E2E tests, `npm audit`, `gitleaks`, and tracked-file hygiene verification.
- Project toolchain scaffolding (`package.json`, TypeScript web/server configs, Vite, Vitest, `.env.example`, `.gitignore`, `.nvmrc`).

### Security
- Documented local-hosting threat model: loopback-only default (`127.0.0.1:8787`), active `403` rejection of `Tailscale-Funnel-Request`, dual-layer Tailscale + `__Host-` session cookie auth, chat-only tool-less CLI defaults, macOS Seatbelt isolation, personal CLI auth/ToS boundary vs. multi-user API keys, and zero standalone-app pollution.

[Unreleased]: https://github.com/DanielTomaro13/AI-Collab/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/DanielTomaro13/AI-Collab/releases/tag/v0.1.0
