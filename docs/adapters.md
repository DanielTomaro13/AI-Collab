# Provider Adapters Guide

AI-Collab abstracts every AI backend behind a transport-agnostic **`ProviderAdapter`** interface (`src/shared/types.ts`). Whether a turn executes via a local one-shot CLI (`cli-oneshot`), an official HTTPS API (`api`), an in-process mock (`mock`), or a future warm Agent Client Protocol daemon (`acp-stdio`), the orchestration engine sees the exact same event stream and error taxonomy.

---

## 1. The `ProviderAdapter` Contract

Defined in `src/shared/types.ts`:

```ts
export type TransportMode = 'cli-oneshot' | 'acp-stdio' | 'api' | 'mock';

export interface ProviderCapabilities {
  supportsImages: boolean;
  supportsJsonSchema: boolean;
  models: {
    fast: string;
    deep: string;
  };
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly transport: TransportMode;
  readonly capabilities: ProviderCapabilities;
  healthCheck(): Promise<ProviderHealth>;
  streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void>;
  dispose?(): Promise<void>;
}
```

### Streamed `AdapterEvent` Union
Every `streamTurn(req)` async generator yields normalized events:
- `{ type: 'init', provider, transport, model }` — emitted once the CLI/API identifies the active model.
- `{ type: 'thinking_delta', text }` — optional incremental reasoning/thinking tokens.
- `{ type: 'text_delta', text }` — incremental Markdown response tokens.
- `{ type: 'rate_limit', status: 'allowed' | 'limited', rateLimitType?, resetsAtMs?, message? }` — structured quota telemetry (never treat `status: 'allowed'` as an error!).
- `{ type: 'usage', usage: { inputTokens?, outputTokens?, cachedTokens?, costUsd? } }` — token and cost accounting.
- `{ type: 'done', fullText, thinking, durationMs, ttftMs?, usage? }` — normal terminal frame.
- `{ type: 'error', code, message, retryable, resetsAtMs? }` — typed failure mapped to `ERROR_CODES` (`src/shared/errors.ts`).

---

## 2. Subprocess Safety Invariants (`src/server/adapters/process-runner.ts`)

All CLI adapters share `runNdjsonProcess()` and `wrapWithSeatbelt()` and **must** uphold these six invariants:

1. **No Shell; Prompt Delivery Matches Each CLI:**
   - Always `spawn(resolvedBinary, argv, { shell: false, detached: true })`.
   - Claude and Grok stream prompts over `child.stdin.end(prompt)`. Never pass those prompts as shell-interpolated arguments—this eliminates `--flag` injection, shell metacharacter execution (`$(...)`), `ARG_MAX` limits, and prompt leakage in `ps aux`.
   - **Antigravity (`agy` 1.6.4)** requires `--print=<prompt>` because `-p` / `--print` takes a string argument (bare `-p` would consume the next flag as the prompt). Spawn still uses `shell: false`, and `--print=` keeps a leading `-` from being parsed as a flag. Stdin is closed immediately with no payload.
   - Validate model IDs through `SafeModelIdSchema` (`/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/`).
2. **Minimal Allowlisted `env` (`buildScrubbedEnv()`):**
   - Never spread `process.env`. Only `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` plus explicitly allowlisted provider-only variables (e.g., `AGY_CLI_DISABLE_AUTO_UPDATE=1`, `GROK_HOME`, `GROK_SUBAGENTS=0`) are passed to children.
   - Cloud credentials (`AWS_*`, `GH_TOKEN`, `SSH_AUTH_SOCK`) and sibling provider API keys are never exposed to child CLIs. AI-Collab does not define `SESSION_SECRET` or `VAPID_PRIVATE_KEY` env vars; VAPID keys are stored in `data/vapid.json`.
3. **External Non-Symlink Sandbox `cwd` (`ensureExternalSandboxDir()`):**
   - Runs every CLI inside `~/.local/state/ai-collab/sandbox` (`0700`, verified non-symlink, strictly outside the repository working directory) so coding CLIs walking *up* parent directories never discover `.git`, `.env`, `CLAUDE.md`, or `.mcp.json`.
4. **Targeted-Deny macOS Seatbelt (`wrapWithSeatbelt()`):**
   - Wraps invocations with `/usr/bin/sandbox-exec -f cli-chat.sb -D HOME_DIR=... ... -- <binary> ...argv` using `fs.realpathSync()`-canonicalized paths.
   - Globally blocks writes outside `SANDBOX_DIR`, `TMP_DIR`, and `PROVIDER_WRITE_DIR`; blocks reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/Documents`, `~/Desktop`, `data/` (`ai-collab.db`, `.env`), repo files, and sibling provider config dirs.
5. **Detached Process Group Reaping (`-pgid`) & Caps:**
   - Spawns with `detached: true` and registers `{ pid, pgid, runId, provider, cmdBasename }` in SQLite `active_processes` for boot-time crash recovery.
   - Enforces `StringDecoder('utf8')` NDJSON framing, `2 MB` stdout / `64 KB` stderr caps, dual wall-clock (`WALL_TIMEOUT_MS`, default `180s`) and inactivity-stall (`STALL_TIMEOUT_MS`, default `60s`) timeouts, and sends `SIGTERM` → `3s` grace → `SIGKILL` to `-pgid` (canceling the escalation timer on `exit` to avoid PID-reuse races).
6. **Per-Provider & Global Concurrency Semaphores:**
   - `MAX_CONCURRENT_PER_PROVIDER` (default `2`) prevents concurrent invocations of the same CLI from racing on macOS Keychain OAuth token refreshes; `MAX_CONCURRENT_CHILDREN` (default `6`) caps total active subprocesses.

---

## 3. Built-In Providers & Why Claude Uses `stream-json` (Not `--bare`)

| Provider | CLI Invocation Strategy | App-Isolation Mechanism | API Fallback |
| :--- | :--- | :--- | :--- |
| **Claude** (`src/server/adapters/claude.ts`) | `claude -p --output-format stream-json --verbose --include-partial-messages --no-session-persistence --no-chrome --disable-slash-commands --strict-mcp-config --setting-sources "" --tools "" --system-prompt "<lean>" --effort <low\|high> --fallback-model <id>` | `--no-session-persistence --setting-sources "" --tools ""` writes **zero** files to `~/.claude/projects`. | Anthropic Messages API (`ANTHROPIC_API_KEY`) |
| **Antigravity** (`src/server/adapters/antigravity.ts`) | `AGY_CLI_DISABLE_AUTO_UPDATE=1 agy --output-format stream-json --disable-slash-commands --print-timeout 180s --model <fast\|deep> --print=<prompt>` (`--print-timeout` is a Go duration with an `s` suffix and defaults to **180s** from `WALL_TIMEOUT_MS=180000`; `--model` is always passed; `--print=<prompt>` is last so a leading `-` is safe) | Headless `agy --print=<prompt>` inside Seatbelt + external sandbox `cwd`; never touches `Antigravity.app` conversations. CLI mode sets `supportsImages: false`. | Gemini API (`GEMINI_API_KEY`) |
| **Grok** (`src/server/adapters/grok.ts`) | `GROK_HOME="<data>/grok-home" GROK_SUBAGENTS=0 grok -p --model <fast\|deep> --output-format streaming-json --permission-mode dontAsk --deny '*' --tools todo_write --disallowed-tools todo_write,search_tool,use_tool --disable-web-search --no-alt-screen --no-auto-update --cwd "<sandbox>"` (the tool flags together leave the model with no tools) | Isolated `0700` `data/grok-home` with a deny-all `config.toml` (`[permission]` with `rules = [{ action = "deny" }]`), checked before every run. A file an earlier version generated is upgraded in place; one you edited is kept while it still has that rule, and otherwise saved as `config.toml.bak` and replaced. Login data in the folder is not touched; keeps `~/.grok` and Grok apps untouched. `AI_COLLAB_GROK_HOME_DIR` selects another folder; the sandbox then closes that folder to the other providers. | xAI Chat Completions API (`XAI_API_KEY`) |

### Why Claude Uses `stream-json` and NEVER `--bare` in Subscription Mode
- **`--output-format stream-json --verbose --include-partial-messages`** emits true token-by-token `stream_event` deltas (both `text_delta` and `thinking_delta`), token usage, and structured `rate_limit_event` frames over NDJSON.
- **Why `--bare` is intentionally NOT passed in OAuth/subscription mode:** In Claude Code CLI, `--bare` bypasses macOS Keychain / OAuth login loading and strictly requires `ANTHROPIC_API_KEY`. Instead, AI-Collab achieves zero-tool, zero-persistence isolation safely with `--no-session-persistence --no-chrome --disable-slash-commands --strict-mcp-config --setting-sources "" --tools ""`, preserving personal subscription OAuth while preventing any local project/MCP/session writes.

---

## 4. Subscription-Aware Circuit Breakers (`src/server/adapters/circuit-breaker.ts`)

Every provider's health state is persisted in SQLite (`provider_circuit_state`), surviving server restarts and surfacing countdown badges in the mobile PWA *before* you hit Send (`Claude · Resets 4:15 PM`).

### Three-Way Error Classification
1. **Transient Throttle (`API_RATE_LIMITED` / HTTP `429`/`529`):** Honors `Retry-After` with at most 1 jittered retry.
2. **Subscription Window Cap (`CLI_SUBSCRIPTION_CAP` / `API_QUOTA_EXCEEDED`):**
   - Claude emits structured frames like:
     ```json
     {"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","resetsAt":1766679300,"status":"limited"}}
     ```
   - `parseClaudeNdjsonLine()` explicitly distinguishes `"status": "allowed"` / `"allowed_warning"` (informational—does **not** trip the breaker!) from `"status": "limited"` (opens `open_quota` immediately until `resetsAt` with **zero retries**).
   - Equivalent `RESOURCE_EXHAUSTED` / quota reset frames from `agy` and `grok` follow the same path (falling back to a 15-minute cooldown if no reset timestamp is supplied).
   - Because `AUTO_API_FALLBACK` defaults to **`false`**, AI-Collab never silently spends API money—if an API key is configured, the failed card renders a one-tap **`Retry via API ($)`** button (`POST /api/messages/:id/retry` with `{ transportOverride: "api" }`).
3. **Auth & Infrastructure Circuit Breakers:**
   - `CLI_AUTH_EXPIRED` / `API_AUTH_INVALID` immediately opens `open_auth`. It does not close with time, a health refresh, or a restart. Two things close it: a turn the user asked that provider for (**Retry**, **+ Ask Missing**, or a prompt sent only to it) that succeeds, or `POST /api/providers/:id/reset` (the **I've logged in, try again** button). One such turn runs at a time, and another sign-in failure leaves the circuit open. Auto and team runs skip the provider until then.
   - Consecutive infrastructure/timeout failures (`CLI_TIMEOUT_WALL`, `CLI_TIMEOUT_STALL`, `CLI_EXIT_NONZERO`, `CLI_PARSE_ERROR`, `API_UPSTREAM_ERROR`) increment `consecutive_failures`; after **3** consecutive failures, the breaker opens `open_infra` for **60 seconds**, then permits a single **`half_open`** probe. Any successful turn resets the breaker to `closed`.
   - A turn that ends normally without any answer text is an error, not an empty reply: `CLI_PARSE_ERROR` for a CLI, `API_UPSTREAM_ERROR` for an API. The server log entry `cli_reply_without_text` counts the event types that could not be read.
   - `MODEL_NO_ANSWER` replaces those codes when the API or the Grok CLI says why there is no text: the output limit was reached, or the model declined. It does not count against the breaker, because the provider itself worked. Short internal calls (the routing classifier and automatic titles) have a low token limit and can end this way.
   - `CLI_MODEL_UNAVAILABLE` does not count against the breaker. When the Grok CLI does not know the configured model, the adapter logs `grok_unknown_model` and runs the turn once more without `--model` (the CLI's default). Provider health then names the setting to change in `detail`. The error is returned only if that second run fails too.

---

## 5. How Auto Routing Uses Live Health, Circuit Breakers & Capabilities

The Auto prompt router (`src/server/orchestrator/router.ts`) never guesses from static config alone. Before every `routing: "auto"` decision it calls **`AdapterRegistry.getAllHealth(true)`** (force refresh) and then `listRoutableProviders()`.

A provider is routable only when all of the following are true:

1. `ProviderHealth.enabled` and `ProviderHealth.ready` are true. `getHealth()` folds `ProviderCircuitBreaker` into `ready`.
2. `authStatus` is `ok` or `unknown` (`expired` / `missing` are skipped). An `open_auth` circuit also rewrites `authStatus` to `expired`.
3. `circuitState` is `closed` or `half_open`. States `open_auth`, `open_quota`, and `open_infra` are skipped even when `AUTO_API_FALLBACK=true`. The one exception is outside Auto: a prompt sent to exactly one provider (single selection or a single `@mention`) still reaches it in `open_auth`.
4. `peekCircuit(provider)` reports `allowed: true` and a non-open state.
5. `isUsable(provider)` returns `{ ok: true }` (API key present when transport is `api`, and the circuit currently allows execution).

`GET /api/providers/health` is the same health surface the PWA uses for chips and countdown badges. Auto re-reads it on every turn so a provider that just hit `CLI_SUBSCRIPTION_CAP` or `CLI_AUTH_EXPIRED` is skipped without a client retry.

### Capability flags the router actually reads

`ProviderHealth.capabilities` comes from the active `ProviderAdapter`:

| Flag | CLI (`cli-oneshot`) | API | Mock | Auto use |
| :--- | :--- | :--- | :--- | :--- |
| `supportsImages` | `false` for Claude, Antigravity, and Grok | `true` | `true` by default | Multimodal / attachment prompts prefer a healthy provider with `supportsImages: true`. Antigravity remains eligible when no image-capable peer exists. CLI turns still ignore image bytes. |
| `supportsJsonSchema` | Claude `true`, Antigravity `true`, **Grok `false`** | `true` for all three | `true` by default | The Fast-LLM classifier is the first healthy provider whose `supportsJsonSchema` is true (`PROVIDER_IDS` order: Antigravity, Claude, Grok). If none qualify, or `ROUTER_LLM_ENABLED=false`, Auto stays on heuristics. |

The classifier call uses `quality: "fast"`, `maxOutputTokens: 200`, `wallTimeoutMs` / `stallTimeoutMs` = `ROUTER_TIMEOUT_MS` (default `8000`), and the router JSON schema. Prompts over 4,000 characters are sent as an excerpt of their start and end. Timeouts and parse failures become `source: "heuristic_fallback"` and are answered by one model.

When only one provider is routable, Auto skips the classifier and returns `source: "single_healthy"`. When two are routable, team outcomes use those two ids only. When zero are routable, `routePrompt` throws `PROVIDER_UNAVAILABLE` (`422`).

Escalate (`POST /api/runs/:id/escalate`) uses the same `listRoutableProviders()` filter and requires at least two healthy providers.

---

## 6. How v2 Generic ACP Unlocks the ACP Registry

Both **`agy acp`** and **`grok agent stdio`** already speak **ACP (Agent Client Protocol — JSON-RPC 2.0 over stdio)**. In **v2**, implementing a single ~200-LOC `AcpProviderAdapter` (`transport: 'acp-stdio'`) using `@agentclientprotocol/sdk` gives AI-Collab:

1. **Warm Process Pooling (`session/new` per turn):** Eliminates the 1.5–4s CLI startup overhead per round in Council debates while maintaining clean per-run session boundaries.
2. **Instant ACP Registry Support:** Any CLI implementing ACP—such as `gemini`, `opencode`, `codex`, `copilot`, `cursor-agent`, or `kimi`—can be configured via command/args without writing a custom NDJSON parser.
3. **Same Seatbelt & Semaphore Guards:** ACP worker processes continue to spawn under `wrapWithSeatbelt()`, `buildScrubbedEnv()`, and `ensureExternalSandboxDir()`.

---

## 7. Contributor Guide: Adding a 4th Provider

Want to add **Codex CLI**, **Ollama**, **OpenRouter**, or another local/cloud model? Follow these 7 steps:

### Step 1 — Register the Provider ID & Config
1. Add your provider ID (e.g., `'ollama'` or `'codex'`) to `PROVIDER_IDS` in `src/shared/types.ts` and `PROVIDER_DISPLAY_NAMES` in `src/server/orchestrator/prompts.ts`.
2. Add environment variables (`<NAME>_TRANSPORT`, `<NAME>_BIN`, `<NAME>_MODEL_FAST`, `<NAME>_MODEL_DEEP`, and optional `<NAME>_API_KEY`) to `.env.example` and `src/server/config.ts`.
3. Update `getActionHint()` in `src/shared/errors.ts` with the provider's display name and login hint.

### Step 2 — Implement `ProviderAdapter`
Create `src/server/adapters/<provider>.ts` implementing `ProviderAdapter`:
- Declare accurate `capabilities` (`supportsImages`, `supportsJsonSchema`, `models: { fast, deep }`). Auto routing reads both flags from live `ProviderHealth` (see Section 5).
- Export a pure NDJSON/SSE line parser (e.g., `parse<Provider>NdjsonLine(line, opts)`) so golden fixture tests can exercise it without spawning external binaries.
- For CLI transports:
  - Resolve the binary with `resolveBinaryOnPath()` and verify chat-only, zero-tool flags.
  - Canonicalize paths and wrap with `wrapWithSeatbelt()` (add any provider-specific read/write isolation directory to `resolveSiblingDenyDirs()` in `src/server/sandbox/seatbelt.ts`).
  - Pass prompts via `runNdjsonProcess({ prompt, ... })` (`stdin`, `shell: false`, scrubbed `env`) unless the CLI requires an argv form such as Antigravity `--print=<prompt>`.
- For local/cloud HTTP APIs (e.g., Ollama on `http://127.0.0.1:11434` or OpenRouter):
  - Stream via Node `fetch()` honoring `req.signal` (`AbortSignal`), `wallTimeoutMs`, and `stallTimeoutMs`.
  - Map HTTP `401`/`403` → `API_AUTH_INVALID`, `429` → `API_RATE_LIMITED` (with `Retry-After`), `402`/quota → `API_QUOTA_EXCEEDED`, `5xx` → `API_UPSTREAM_ERROR`.

### Step 3 — Wire into `AdapterRegistry` & UI
1. Register the adapter in `src/server/adapters/registry.ts` (and mock support in `src/server/adapters/mock.ts`).
2. Add chip label/color tokens in `src/web/components/AgentPickerBar.tsx` and `src/web/components/Icons.tsx`.
3. Add a diagnostic check in `scripts/doctor.ts`.

### Step 4 — Record Scrubbed Golden Fixtures
Capture real CLI output safely using the built-in scrubber (which deterministically strips home paths, hostnames, `*.ts.net`, UUIDs, and tokens before writing to `tests/fixtures/<provider>/`):

```bash
npm run fixtures:record -- --provider <provider> --name happy-path
npm run fixtures:record -- --provider <provider> --name rate-limit
```

### Step 5 — Write Contract & Fixture Tests
Add unit tests in `tests/` verifying:
- Happy-path NDJSON streaming (including split multi-byte UTF-8 chunks across TCP/pipe boundaries).
- `rate_limit_event` / quota detection (`status: "allowed"` vs `"limited"`).
- Auth expiration classification (`CLI_AUTH_EXPIRED`).
- Non-zero exit and stall/wall timeout reaping (`-pgid`).
- Seatbelt parameter generation and sibling-config denial.

### Step 6 — Run the Full Verification Suite
```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```
