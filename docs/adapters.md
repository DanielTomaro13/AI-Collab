# Provider Adapters Guide

AI-Collab abstracts every AI backend behind a transport-agnostic **`ProviderAdapter`** interface (`src/shared/types.ts`). Whether a turn executes via a local one-shot CLI (`cli-oneshot`), an official HTTPS API (`api`), an AI that the owner linked (`linked`, see [below](#linked-ais)), an in-process mock (`mock`), or a future warm Agent Client Protocol daemon (`acp-stdio`), the orchestration engine sees the exact same event stream and error taxonomy.

---

## 1. The `ProviderAdapter` Contract

Defined in `src/shared/types.ts`:

```ts
export type TransportMode = 'cli-oneshot' | 'acp-stdio' | 'api' | 'linked' | 'mock';

export interface ProviderCapabilities {
  supportsImages: boolean;
  supportsJsonSchema: boolean;
  models: {
    fast: string;
    deep: string;
  };
  /** What this transport can be allowed to use. Absent means chat only. */
  access?: { web: boolean; files: boolean; changes: boolean };
  /** Whether it can use connections. Absent: this transport cannot. `too_old`: a newer version of the program could. */
  connections?: 'yes' | 'too_old';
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
- `{ type: 'activity', activity: { kind, outcome, detail? } }` — one finished tool call: a web search, or reading, listing or searching files. The engine adds `change_file` for suggested changes and `connection`, with a `callId`, for a step in a connection; no adapter reports these. `outcome` is `used`, `refused` or `failed`. `detail` holds the search words or a path relative to the project folder, never a full path.
- `{ type: 'citation', citation: { url, title? } }` — a web page the answer is based on.
- `{ type: 'rate_limit', status: 'allowed' | 'limited', rateLimitType?, resetsAtMs?, message? }` — structured quota telemetry (never treat `status: 'allowed'` as an error!).
- `{ type: 'usage', usage: { inputTokens?, outputTokens?, cachedTokens?, costUsd? } }` — token and cost accounting.
- `{ type: 'done', fullText, thinking, durationMs, ttftMs?, usage? }` — normal terminal frame.
- `{ type: 'error', code, message, retryable, resetsAtMs? }` — typed failure mapped to `ERROR_CODES` (`src/shared/errors.ts`).

---

## 2. Subprocess Safety Invariants (`src/server/adapters/process-runner.ts`)

All CLI adapters share `runNdjsonProcess()` and `wrapWithSeatbelt()` and **must** uphold these six invariants:

1. **No Shell; Prompt Delivery Matches Each CLI:**
   - Always `spawn(resolvedBinary, argv, { shell: false, detached: true })`.
   - Claude, Grok and ChatGPT (`codex`) stream prompts over `child.stdin.end(prompt)`. Never pass those prompts as shell-interpolated arguments—this eliminates `--flag` injection, shell metacharacter execution (`$(...)`), `ARG_MAX` limits, and prompt leakage in `ps aux`.
   - **Antigravity (`agy` 1.6.4)** requires `--print=<prompt>` because `-p` / `--print` takes a string argument (bare `-p` would consume the next flag as the prompt). Spawn still uses `shell: false`, and `--print=` keeps a leading `-` from being parsed as a flag. Stdin is closed immediately with no payload.
   - Validate model IDs through `SafeModelIdSchema` (`/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/`).
2. **Minimal Allowlisted `env` (`buildScrubbedEnv()`):**
   - Never spread `process.env`. Only `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` plus explicitly allowlisted provider-only variables (e.g., `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` on Linux when a file token exists, `CLAUDE_CODE_DISABLE_ATTACHMENTS=1`, `GROK_HOME`, `GROK_SUBAGENTS=0`, `CODEX_HOME`) are passed to children.
   - `cli-env.ts` lists what is passed on from `.env` or the server's environment: the proxy settings (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`) and certificates (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) for every CLI, and for Claude alone `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_CLIENT_*`. `NODE_TLS_REJECT_UNAUTHORIZED` and `NODE_OPTIONS` are left out on purpose.
   - Cloud credentials (`AWS_*`, `GH_TOKEN`, `SSH_AUTH_SOCK`) and sibling provider API keys are never exposed to child CLIs. AI-Collab does not define `SESSION_SECRET` or `VAPID_PRIVATE_KEY` env vars; VAPID keys are stored in `data/vapid.json`.
3. **External Non-Symlink Sandbox `cwd` (`ensureExternalSandboxDir()`):**
   - Runs every CLI inside `~/.local/state/ai-collab/sandbox` (`0700`, verified non-symlink, strictly outside the repository working directory) so coding CLIs walking *up* parent directories never discover `.git`, `.env`, `CLAUDE.md`, or `.mcp.json`.
4. **Targeted-Deny macOS Seatbelt (`wrapWithSeatbelt()`):**
   - Wraps invocations with `/usr/bin/sandbox-exec -f cli-chat.sb -D HOME_DIR=... ... -- <binary> ...argv` using paths from `canonicalizePath()`, which follows links and returns the letter case that is on the disk.
   - Globally blocks writes outside `SANDBOX_DIR`, `TMP_DIR`, `PROVIDER_WRITE_DIR` and the CLI's login folder; blocks reads of logins, histories, personal folders, browser profiles and cloud drives (the full list is in `cli-chat.sb`), `data/` (`ai-collab.db`, `.env`), repo files, and sibling provider config dirs.
   - `projectDir` opens the one project folder of a turn for reading, also inside `~/Documents`, without the files in `secret-files.ts`. Its neighbours are closed. Where changes are on, it is the copy of the run, and all copies (`COPIES_DIR`) are closed for writing.
   - Codex and Grok resolve the full path of their settings folder when they start. The `PROVIDER_PARENT_*` parameters allow `stat()`, but no reading, on the folders above it.
   - `npm run doctor` starts a harmless program with the profile on a Mac and reports when macOS does not accept it.
   - The last rule that matches decides, but only among rules that name the same operation: a rule for `file-read-data` wins over every rule for `file-read*`, wherever it stands. So a new rule about reading has to name the single operations too. `tests/sandbox-access.test.ts` judges the profile this way for each CLI on any system, and `tests/seatbelt-macos.test.ts` runs it on a Mac; extend them when you add a rule or a parameter.
5. **Detached Process Group Reaping (`-pgid`) & Caps:**
   - Spawns with `detached: true` and registers `{ pid, pgid, runId, provider, cmdBasename }` in SQLite `active_processes` for boot-time crash recovery.
   - Any output counts as progress for the stall timer, so tool use keeps a turn alive.
   - Enforces `StringDecoder('utf8')` NDJSON framing, `2 MB` stdout (`24 MB` for turns with access or with connections, whose streams contain what the agent read) / `64 KB` stderr caps, an inactivity limit (`STALL_TIMEOUT_MS`, default 2 minutes; three times that for ChatGPT and Antigravity, whose programs print nothing while they think) and a generous limit for the whole answer (`WALL_TIMEOUT_MS`, default 15 minutes; the time in which a step in a connection is open does not count for the first, and waiting for the owner's yes does not count for either), and sends `SIGTERM` → `3s` grace → `SIGKILL` to `-pgid` (canceling the escalation timer on `exit` to avoid PID-reuse races).
   - The turn ends when the CLI itself ends, even when a helper that it started still holds its output open. Helpers left in the process group are then stopped (`SIGTERM`, after 1 second `SIGKILL`), for every CLI and also after a normal end.
6. **Per-Provider & Global Concurrency Semaphores:**
   - `MAX_CONCURRENT_PER_PROVIDER` (default `2`) prevents concurrent invocations of the same CLI from racing on macOS Keychain OAuth token refreshes; `MAX_CONCURRENT_CHILDREN` (default `6`) caps total active subprocesses.

---

## 3. Built-In Providers & Why Claude Uses `stream-json` (Not `--bare`)

| Provider | CLI Invocation Strategy | App-Isolation Mechanism | API Fallback |
| :--- | :--- | :--- | :--- |
| **Claude** (`src/server/adapters/claude.ts`) | `claude -p --output-format stream-json --verbose --include-partial-messages --no-session-persistence --no-chrome --disable-slash-commands --strict-mcp-config --setting-sources "" --tools "" --settings <deny Read(//**)> --system-prompt-file <file> --effort <low\|high> --fallback-model <id>` (`--fallback-model` is left off when it would match `--model`; default fallback is `haiku`) | `--no-session-persistence --setting-sources ""` writes **zero** files to `~/.claude/projects`. | Anthropic Messages API (`ANTHROPIC_API_KEY`) |
| **Antigravity** (`src/server/adapters/antigravity.ts`) | `AGY_CLI_DISABLE_AUTO_UPDATE=true agy --output-format stream-json --disable-slash-commands --print-timeout 900s --model <fast\|deep> --settings <limits file> --print=<prompt>` (`--print-timeout` is a Go duration with an `s` suffix and defaults to **900s** from `WALL_TIMEOUT_MS=900000`; `--model` is always passed; `--print=<prompt>` is last so a leading `-` is safe). On Linux, when `~/.gemini/antigravity-cli/antigravity-oauth-token-unified` or `antigravity-oauth-token` exists, the process also gets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so `agy` reads that file login. The token file is never opened. | Headless `agy --print=<prompt>` inside Seatbelt + external sandbox `cwd`; never touches `Antigravity.app` conversations. CLI mode sets `supportsImages: false`. | Gemini API (`GEMINI_API_KEY`) |
| **Grok** (`src/server/adapters/grok.ts`) | `GROK_HOME="<data>/grok-home" GROK_SUBAGENTS=0 grok -p --model <fast\|deep> --output-format streaming-json --permission-mode dontAsk --deny '*' --tools todo_write --disallowed-tools todo_write,search_tool,use_tool --disable-web-search --no-alt-screen --no-auto-update --cwd "<sandbox>"` (the tool flags together leave the model with no tools) | Isolated `0700` `data/grok-home` with a deny-all `config.toml` (`[permission]` with `rules = [{ action = "deny" }]`), checked before every run. A file an earlier version generated is upgraded in place; one you edited is kept while it still has that rule, and otherwise saved as `config.toml.bak` and replaced. Login data in the folder is not touched; keeps `~/.grok` and Grok apps untouched. `AI_COLLAB_GROK_HOME_DIR` selects another folder; the sandbox then closes that folder to the other providers. | xAI Chat Completions API (`XAI_API_KEY`) |
| **ChatGPT** (`src/server/adapters/codex.ts`, optional) | `CODEX_HOME="<data>/codex-home" HOME="<data>/codex-home" codex exec --json --ephemeral --strict-config --ignore-rules --skip-git-repo-check --no-subagents --sandbox read-only --web-search <disabled\|cached> --reasoning-summary auto --effort <low\|high>`, plus `--model` when one is configured and `--image` per attachment | Isolated `0700` `data/codex-home` with a `config.toml` and an `environments.toml` that are checked word for word before every run. See [ChatGPT](#chatgpt-the-codex-cli) below. | None |

The commands in the table are those of a chat-only turn.

### What each program remembers by itself

What AI-Collab [remembers](architecture.md#what-is-remembered) stands in the system prompt, for the plan's own program and for a paid API alike; an adapter needs no code for it. What a program keeps for itself is something else. The page of each AI under **Your AIs** says it under **Beside this app**.

| | Its own memory | What it reads of the owner's own settings |
| :--- | :--- | :--- |
| **Claude** | Claude Code keeps [notes for each folder](https://code.claude.com/docs/en/memory) in `~/.claude/projects/<folder>/memory/` and reads them at the start. AI-Collab starts it in an empty folder of its own and gives it no tool that writes, so there should be none. Nobody has checked this with a real account. `npm run doctor` looks for them (**Memory beside the app**), by their names only | Nothing (`--setting-sources ""`) |
| **Grok** | Off (`GROK_MEMORY=0`) | Nothing; it has a home folder of its own |
| **ChatGPT** | Off (`memories = false`, and no history) | Nothing; it has a home folder of its own |
| **Antigravity** | Not known. It keeps a record of what it was asked, in `~/.gemini/antigravity-cli`, and AI-Collab does not delete it | The rules in `~/.gemini`, hooks included |
| **Linked AI** | It gets only what the app sends. What a company keeps of it is up to that company | Nothing |

For `<folder>`, Claude Code writes the path of the folder with a `-` for every sign that is not a letter or a digit. When the folder is part of a Git project, it takes the path of that project. `scripts/check-memory.ts` looks for both, for the folder that `AI_COLLAB_SANDBOX_DIR` names.

### Is somebody signed in?

`login-check.ts` asks the CLI itself, which costs no quota: `claude auth status --json`, `grok models`, and `agy login --status`; the Codex adapter runs `codex login status`. The answer is kept for 10 minutes, unless it is that nobody is signed in. A CLI that says it is signed out is shown as `open_auth` with the command that signs it in, and Auto and teams skip it. A message sent only to it still tries. `agy` is asked only from version 1.5.28 on, the first one whose changelog names the option, because an older one could try to sign in. It ends with 0 when somebody is signed in, and with 1 when not. A 1 with a message about something else does not count. Otherwise its `authStatus` stays `unknown` until a turn fails.

On a headless Linux host, `agy login --no-browser` stores the login in `~/.gemini/antigravity-cli/`. `agy` reads that file when it sees an SSH session, or when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set. AI-Collab does not pass `SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY`. When the token file exists, it sets the official flag for the version probe, the sign-in check, usage and every run. It only checks that the file is there.

When Claude refuses the login in the middle of a turn, the turn ends after the third try instead of the tenth.

### Models of the paid APIs

`<PROVIDER>_API_MODEL_FAST` and `<PROVIDER>_API_MODEL_DEEP` set them apart from those of the CLI. Without them, `sonnet`, `opus` and `haiku` become the current Claude models, and Antigravity's CLI names become Gemini API names (`gemini-2.5-flash`, `gemini-2.5-pro`). An API that does not know a model answers with HTTP 404: the turn ends with `CLI_MODEL_UNAVAILABLE` and the provider's own sentence. With a key in `.env`, `npm run doctor` looks the models up for free.

An answer that stops at `MAX_OUTPUT_TOKENS` (default 32,000, thinking included) is kept with a note that it is not complete. An answer that broke off for another reason ends with an error.

### What an agent may use (`AdapterTurnRequest.access`)

| | Web search | Read project files | Suggest file changes | Connections, from version |
| :--- | :--- | :--- | :--- | :--- |
| Claude | Yes | Yes | Yes | 2.1.120 |
| Grok | Yes | Yes | Yes | 1.0.116 |
| ChatGPT | Yes | No tool for it; gets texts where changes are on | Yes | 0.180.0 |
| Antigravity | Yes | Yes | Yes | 1.5.30 |
| Mock | Yes | Yes | Yes | Yes |

The first three are `capabilities.access` of each adapter, the last one is `capabilities.connections` ([below](#connections-adapterturnrequestgateway)). The owner's limits and the choices of a conversation can only take away from it. An API transport has no `access`.

`access` is absent for a chat-only turn. Otherwise it holds `web: boolean`, `projectDir: string | null`, a canonical path, and `changes: boolean`; `text: true` stands for an agent that gets texts instead of a folder. The working directory stays the empty sandbox folder, so `withFolderNote()` in `tool-use.ts` adds the project path to the system prompt.

Claude Code and Grok also put a file into the prompt themselves when the text names it with an `@`, without a tool call. The text of a turn can come from another agent or a file, so the limits of the turn have to hold for this too. The points below say how.

- **Claude** (`buildClaudeAccessArgs`): `--tools` lists `Read,Grep,Glob` and/or `WebSearch`. `--permission-mode dontAsk` refuses whatever is not allowed, `--add-dir` allows the folder, and `--settings` carries deny rules for every other tool, the secret files and the sandbox folder. Claude Code resolves links before it applies these rules. `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` keeps files that the text names out of every prompt, and turns without a folder also deny `Read(//**)`.
- **Grok** (`grok-access.ts`): Grok reads any file without asking, and its rules can close paths but cannot open just one folder. Turns with access therefore use a second home, `data/grok-home/access`, with deny rules and a `PreToolUse` hook. The hook is a small script that refuses each call outside the folder, with `failClosed = true`. It also refuses a search for names whose pattern leads out of the folder or names a file with passwords. Grok's own guide says that it holds hooks back in a folder it does not trust, so `GROK_FOLDER_TRUST=0` is set; a company that manages Grok can override that, and then the `--deny` rules and the check in `ToolLog` are left. The hook does not run for files that the text names, so `grokAccessRuleArgs` adds `--deny` rules: `Read` and `Grep` without a folder, and otherwise one rule for every way in which a path can differ from that of the folder. They cannot express a folder name with a comma, a backslash or a line break, or a path of more than 500 characters; such a turn ends with an error, and so does one for which Grok reports that it does not follow a rule. Grok keeps a record of each turn in its home, in `sessions` and since version 2 also in `agent-host/sessions` and `agent-host/projects`. AI-Collab deletes these records from its own homes when the last running Grok turn ends, but never from `~/.grok`. `GROK_AUTH_PATH` points at the login in the main home. `--tools` offers `read_file,list_dir,grep` and/or `web_search`. Grok 2 takes the same names and shows its model `Read`, `Glob` and `Grep`; in the events its `Glob` is called `glob`, and in the hook `list_dir`. Grok 2 reads a rule word for word only when it has no `?` and every character class in it holds a `/`, so `grokAccessRuleArgs` writes all rules that way. `GROK_SHARED_DAEMON=0` keeps the background service of Grok 2 from serving two turns with different limits. `GROK_BACKEND_SEARCH` is `0`, except in turns with web access from version 2 on: only with `1` does Grok 2 offer its `WebSearch`. The hook decides about each search, and Grok 2 then makes a separate request that offers the search and nothing else. For Grok 1 it stays `0`: there the search is offered without it, and that is the form the hook decides about. The version comes from the health check; a turn asks `grok --version` itself only when no check has. Grok 2 lists no sources for a search, so they are taken from the links in its result. All Grok runs set `GROK_CLAUDE_*`, `GROK_CURSOR_*` and `GROK_CODEX_*` to `0`, so Grok does not load hooks or MCP servers of other assistants.
- **Antigravity** (`antigravity-access.ts`): every turn passes `--settings` with a generated file in `data/antigravity-home` (`0600`, written again when it differs, one file per set of limits). It sets `"agentMode": ""`, the mode that asks before it acts, because since 1.5.7 a headless `agy` starts in Auto mode. `--mode` has no value for it. Deny rules win in every mode. What `agy` would have to ask about is refused in headless runs. `--sandbox` is not passed, because it may fail inside the macOS sandbox.
  - Versions before 1.5.8 are not known to take `--settings`. They chat without it, and a turn with access ends with an error that asks for `agy update`.
  - If `agy` rejects a flag or the file, or its first event reports Auto mode, the turn ends with `SANDBOX_ERROR` and the fix.
  - A folder whose name contains brackets, a comma, `*`, `?` or a backslash gets no access, because the name would change the meaning of a rule.
  - A file tool that does not report a full path ends the turn, because nothing shows that it stayed in the folder.
  - The rules in the settings file only use actions that `agy` knows: `command`, `unsandboxed`, `read_file`, `write_file`, `read_url`, `execute_url`, `download_url` and `mcp`. It skips others, so there is no rule for web search. A rule for a folder covers everything below it, and `*` only works on its own.
  - `antigravity-guard.ts` covers what the rules cannot. `agy` runs `ai-collab-guard.cjs` before every tool call (`PreToolUse`). The script lets `finish` through, `search_web` when web search is on, and the file, list and search tools when every path they name exists inside the project folder, links followed, and does not hold secrets. It takes plain paths only, so an address that starts with `file:` is refused. It refuses everything else, apart from the tools of a turn with connections, and also refuses calls it cannot read, because `agy` would let a call through if the script failed.
  - The hook is registered in `.agents/hooks.json` in an empty working folder, `antigravity-<hash>` in the sandbox folder, one per set of limits. Your own Antigravity settings are not changed. The Seatbelt profile keeps the script and the hook file closed for writing.
  - `agy` offers its model no tool that lists files unless it may run commands on this computer, which it never may. `folder-list.ts` therefore adds the paths of up to 300 files to the system prompt of a turn with a folder, without secrets, links, hidden folders and folders such as `node_modules`.
  - `withoutFileMentions()` puts a space after an `@` in front of a path that exists, so the prompt never pulls in a file by itself.
  - `tests/real-agy.test.ts` runs the real program on a Mac against a stand-in for its model that asks for every tool. It needs no account, so what `agy` does with yours is not covered: run `npm run doctor -- --check-access` with the real program before you switch its access on. `tests/real-clis.test.ts` does the same for Claude, Grok and ChatGPT. It takes the names of the tools from the version of Grok it is given in `AI_COLLAB_REAL_GROK`.

`ToolLog` in `tool-use.ts` is shared by the three adapters:

- It turns finished tool calls into `activity` events and web results into `citation` events (the pages the answer names, or else the first five results).
- Short texts before a tool call ("Let me look at the file") go to `thinking_delta` instead of the answer. For that, the first 240 characters of each text are held back in turns with access; a longer text is part of the answer. With a JSON schema, everything before a tool call is kept out.
- It compares every finished call with the access of the turn. A call that should have been refused ends the turn with `SANDBOX_ERROR`.

`npm run doctor -- --check-access` runs each installed CLI with a harmless test file: once chat only and, when it can read files, once with access to the folder next to it. The prompt names the closed file with an `@`, so the check also notices a CLI that adds files by itself. A last question asks for three small changes to test files and counts how many the app could use. This takes up to three short model calls per CLI, so it is not part of the normal check.

### Suggesting file changes (`capabilities.access.changes`)

An agent suggests changes as text in its answer, never with a tool, so an adapter needs no code for it. The turn stays as limited as one that only reads: no command, and no tool that writes.

- **`projectText` and `changeRules`** of the request hold the texts from the folder and the rules for the blocks. The registry puts them in front of `prompt` and `systemPrompt` for the plan's own CLI (`withProjectText`) and drops them, together with `access`, when a turn moves to the paid API. An adapter never sees them apart.
- **`planOnly`** marks a turn that must not move to the paid API, such as a further round about changes that did not fit.
- **The rules** (`src/server/changes/blocks.ts`) are the same for every agent. One with file tools reads the copy; one without gets the texts and may ask for more with `OPEN`.
- **`changes: true`** says that this CLI may be used for it. Set it only after `tests/real-clis.test.ts` or `tests/real-agy.test.ts` passed on a Mac: the program reads its own copy of the folder and nothing beside it, writes nothing, and passes on a long answer unchanged. As long as it is `false`, the switch on its page under **Your AIs** stays grey and the agent only reads.
- Those tests use stand-ins for the models. Whether a model writes good changes is only shown by `npm run doctor -- --check-access` with a real account.

How the blocks are placed, looked at, and written is in the [architecture guide](architecture.md#suggested-file-changes).

### Connections (`AdapterTurnRequest.gateway`)

An agent's program never reaches a service itself. For each turn with connections the engine opens the app's own gateway: an MCP server at `http://127.0.0.1:<random port>/mcp` with a key that ends with the turn (`src/server/connections/gateway.ts`). It offers exactly the tools of this turn, decides about every call, and waits in the call while the owner is asked. The [architecture guide](architecture.md#connections) has the rest.

`gateway` of the request holds the port, the key and the names of the tools. An adapter does two things with it: it registers this one server under the name `collab`, and it opens the way to its tools while everything else stays closed. What all of them share is in `turn-gateway.ts`:

- **From which version on** (`TOOLS_SINCE`). An older program refuses the settings and gives no answer at all, so it gets no gateway. A version that cannot be read counts as too old. `AdapterRegistry.learnVersions` asks the programs when it is not known yet.
- **The key** never stands in the arguments of a program, because other programs can see them. It is in the variable `AI_COLLAB_GATEWAY_KEY`, for Antigravity in a file.
- **No proxy:** `NO_PROXY` gets `127.0.0.1` and `localhost` in addition.
- **Long calls:** the programs may wait an hour for a call. The limits of the app end a turn earlier: `heldMs()` and `ownerMs()` of the gateway say how much of the time a call was open and how much of it was the owner's (`clocks` in `process-runner.ts`).

| | How the server is registered | What opens its tools |
| :--- | :--- | :--- |
| **Claude** | `--mcp-config` with `${AI_COLLAB_GATEWAY_KEY}` in place of the key, and `alwaysLoad`. `--strict-mcp-config` stays, so no other server is loaded | an allow rule for `mcp__collab` in `dontAsk` mode. `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` and `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0` keep a call from being left behind |
| **Grok** | a third home, `data/grok-home/tools`, whose `config.toml` names the server, with the port and the key from the environment. `GROK_MANAGED_MCPS_ENABLED=0` and `GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED=0` leave out servers from an xAI account or a company | `--tools` with `search_tool` and `use_tool`, `--allow 'MCPTool(collab__*)'`, and a rule in the script that decides about every call |
| **ChatGPT** | `-c mcp_servers.collab={…}` with `bearer_token_env_var` and `required=true`, so a turn without the gateway fails instead of answering without it | `default_tools_approval_mode="approve"`, because the app asks the owner itself, and `direct_only_tool_namespaces`, so that the model can call the tools directly |
| **Antigravity** | a folder for this turn inside the sandbox folder, `antigravity-<random>`, with `.agents/plugins/ai-collab/mcp_config.json` (`0600`). `agy` fills in no variables, so the key stands there; the folder is removed after the turn | an allow rule for this server in the settings file, and the names of the tools in the script `ai-collab-guard-tools.cjs` |

- **Too much for one program:** at most 60 tools are offered, with 200,000 bytes of descriptions, for Antigravity 55,000. What does not fit is named in a notice (`leftOut`). A long result comes in parts that the program takes over whole, and the tool `app_read_more` reads on.
- **The paid API** gets no gateway. A turn that has already sent something to a service is never begun anew over the paid API, because the second try would not know of it (`mayBeginAnew` in `registry.ts`).
- **Tested** in `tests/adapters-gateway.test.ts` with the command lines, and in `tests/real-gateway.test.ts` with the real programs against stand-ins for their models: each one sees exactly these tools, waits long enough for a call, and everything else stays closed. The mock calls the tools that a message names (`mock-tools.ts`).

### A workspace (`AdapterTurnRequest.access.machine`)

In a conversation with a workspace the same gateway offers five other tools in place of those of connections: `workspace_run`, `workspace_job`, `workspace_read`, `workspace_write` and `workspace_change` (`src/server/machines/tools.ts`). A turn has either these or connections, never both. The program itself still runs on this computer inside the same limits: it opens no file and starts no command here. Each call goes to the workspace through the app (`turn.ts`).

- **From which version on** (`MACHINE_SINCE` in `turn-gateway.ts`). An older program answers without the workspace, and the answer says so.
- **The sizes** are those of the program (`bytesInOneAnswer` in `connections/results.ts`), because what is longer a program cuts or hides from its model. A command gives its beginning and its end, a file comes in parts of whole lines.
- **The clocks:** a call counts as waiting, so the limit on the whole answer covers only the time in which the program thinks. The time in the workspace has a limit of its own, 60 minutes, and one call waits 4 minutes at most.
- **What the agent is told** is a paragraph in `machines/texts.ts` with a hash of its own (`MACHINE_PROMPT_HASH`), and after it, as marked data, what is in the workspace (`machines/state.ts`). With a copy of a project in it there is one more paragraph (`told-project.ts`, `PROJECT_PROMPT_HASH`). ChatGPT also gets a third instruction text, because the others say that it cannot run commands (`WORKSPACE_INSTRUCTIONS` in `codex.ts`).
- **Files and pictures** of a message go into the workspace and not into the question, so `attachments` stays empty. The paid API gets no workspace and never steps in for a program that has one.
- **Tested** in `tests/machines-*.test.ts`, and in `tests/real-machine.test.ts` with the real programs in a pretend workspace: these five tools and no others, a long output, 200 calls in one answer, a wait of 4 minutes, and a stop in the middle. The mock works there with made-up answers (`mock-workspace.ts`).

### Why Claude Uses `stream-json` and NEVER `--bare` in Subscription Mode
- **`--output-format stream-json --verbose --include-partial-messages`** emits true token-by-token `stream_event` deltas (both `text_delta` and `thinking_delta`), token usage, and structured `rate_limit_event` frames over NDJSON.
- **Why `--bare` is intentionally NOT passed in OAuth/subscription mode:** In Claude Code CLI, `--bare` bypasses macOS Keychain / OAuth login loading and strictly requires `ANTHROPIC_API_KEY`. Instead, AI-Collab achieves zero-tool, zero-persistence isolation safely with `--no-session-persistence --no-chrome --disable-slash-commands --strict-mcp-config --setting-sources "" --tools ""`, preserving personal subscription OAuth while preventing any local project/MCP/session writes.

### ChatGPT (the Codex CLI)

ChatGPT is the fourth subscription and is **optional**. Until the official [Codex CLI](https://github.com/openai/codex) is installed and signed in, it is simply "not set up": nothing is reported as an error, Auto and `@all` leave it out, it is never retried, and no folder is created for it. A message sent only to ChatGPT then says how to set it up.

**Set it up:** install the CLI (`brew install --cask codex` or `npm install -g @openai/codex`), then run `npm run codex:login`. The sign-in goes into `data/codex-home`, so the owner's own `~/.codex` stays as it is. There is no API key setting: `forced_login_method = "chatgpt"` makes the CLI refuse API keys, and none is passed to it, so a turn can only use the ChatGPT plan that is signed in (and credits bought for that plan).

**Chat only.** Codex is a coding agent, and its read-only sandbox still lets the model run commands that read files. AI-Collab therefore takes the tools away instead:

- `config.toml` switches off the shell, image viewing, apps, plugins, hooks, subagents, memories, browser and computer use, and the project instructions.
- `environments.toml` contains `include_local = false`, which leaves the CLI without a computer to work on. A patch or command the model asks for anyway is refused by the CLI, and shown as refused.
- `HOME` points at the same private folder, because a `$name` in a message would otherwise load a skill from the owner's home folder.
- `--strict-config` stops a CLI version that does not know one of these settings. The reply then fails with `SANDBOX_ERROR` instead of running with more access.
- It names no MCP server. Only a turn with [connections](#connections-adapterturnrequestgateway) or a [workspace](#a-workspace-adapterturnrequestaccessmachine) gets one, that of the app, on the command line.
- If a command, a file change, or an app that is not from AI-Collab shows up in the output in spite of all this, the adapter ends the process and the reply fails.

A few tools without access to the computer stay, because the CLI has no switch for them: a JavaScript calculator without files, network or modules, a clock, and a list of connected servers, which is empty or names only that of the app.

**Web access** is the CLI's own web search in its `cached` mode. Answers come from OpenAI's index, so no address the model picks is opened from outside it. The CLI does not output its sources, so the links in the answer become the reply's sources.

**No tool for files** (`capabilities.access.files` is `false`). Where the owner has switched file changes on, the app puts the text of the files it needs into the prompt instead; with reading alone ChatGPT gets nothing from a folder. Codex reads files only by running commands, which agents never do on this computer. Its sandbox can limit reads to a folder, but leaves system folders such as `/etc` readable, and on macOS it cannot run inside the Seatbelt wrapper that AI-Collab uses.

**Images** work: ChatGPT is the only CLI that accepts them. Each run gets copies with neutral names in its own folder inside the sandbox folder, which is deleted afterwards.

**Models:** `CODEX_MODEL_FAST` and `CODEX_MODEL_DEEP` default to `default`, which lets the CLI choose. Fast and Deep then differ in reasoning effort (`low` and `high`). A model name that the plan does not offer is handled as for Grok: one more try with the default, and a note in provider health.

**Output:** the CLI prints whole messages, not single words, so a reply appears at once and long silence is normal. ChatGPT therefore gets three times the usual limit on silence.

---

### Linked AIs

`LinkedAdapter` (`src/server/linked/adapter.ts`) is one class for all of them, with one object for each id, made at the first use. It has the transport `linked` and starts no program. How it works is in the [architecture guide](architecture.md#linked-ais). What the contract sees of it:

- `capabilities.access` is `{ web: false, files: false, changes: true }`, as for ChatGPT without web search, and `connections` is missing. `supportsImages` depends on the model.
- `{ type: 'stage', stage: 'loading' | 'reading' }` comes before the first word.
- `req.shorter(room)` builds the same question again in less room, when the server counts more than the app did.
- `usage.costUsd` is counted by the adapter itself. `costIsAssumed` says that the price is not known, so nobody is shown it.
- It checks each second whether it is still switched on and still the same address. If not, it ends with `ACCESS_LOWERED`.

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
   - The Codex CLI prints the reset time in its message (`try again at 6:15 AM`), which `parseCodexResetMs()` reads. Equivalent `RESOURCE_EXHAUSTED` / quota reset frames from `agy` and `grok` follow the same path (falling back to a 15-minute cooldown if no reset timestamp is supplied).
   - Because `AUTO_API_FALLBACK` defaults to **`false`**, a used-up plan never costs API money by itself. Images are the exception: Claude, Antigravity and Grok cannot take them through their CLIs, so with an API key set, a turn with an image goes through that paid API, with a notice in the run; without a key it is rejected. In a conversation with a workspace pictures go there as files, and nothing is paid. If an API key is configured, the failed card renders a one-tap **`Retry via API ($)`** button (`POST /api/messages/:id/retry` with `{ transportOverride: "api" }`).
3. **Auth & Infrastructure Circuit Breakers:**
   - `CLI_AUTH_EXPIRED` / `API_AUTH_INVALID` immediately opens `open_auth`. It does not close with time, a health refresh, or a restart. Two things close it: a turn the user asked that provider for (**Retry**, **+ Ask …**, or a prompt sent only to it) that succeeds, or `POST /api/providers/:id/reset` (the **I've logged in, try again** button). One such turn runs at a time, and another sign-in failure leaves the circuit open. Auto and team runs skip the provider until then.
   - Consecutive infrastructure/timeout failures (`CLI_TIMEOUT_WALL`, `CLI_TIMEOUT_STALL`, `CLI_EXIT_NONZERO`, `CLI_PARSE_ERROR`, `API_UPSTREAM_ERROR`) increment `consecutive_failures`; after **3** consecutive failures, the breaker opens `open_infra` for **60 seconds**, then permits a single **`half_open`** probe. Any successful turn resets the breaker to `closed`.
   - A turn that ends normally without any answer text is an error, not an empty reply: `CLI_PARSE_ERROR` for a CLI, `API_UPSTREAM_ERROR` for an API. The server log entry `cli_reply_without_text` counts the event types that could not be read. Antigravity ends this way now and then for no reason, so its CLI adapter runs the turn once more by itself (`antigravity_silent` in the log), within the same time limit. It does not when something was already shown, a tool was tried, or a call went out to a service. The API adapter never repeats a turn.
   - `MODEL_NO_ANSWER` replaces those codes when the API, the Grok CLI or the Codex CLI says why there is no text: the output limit was reached, or the model declined. It does not count against the breaker, because the provider itself worked. Short internal calls (the routing classifier and automatic titles) have a low token limit and can end this way.
   - `VALIDATION_ERROR`, for a request that the provider refused, for example because the prompt is too long, does not count against the breaker either.
   - `CLI_MODEL_UNAVAILABLE` does not count against the breaker. When the Grok or Codex CLI does not offer the configured model, the adapter logs `grok_unknown_model` or `codex_unknown_model` and runs the turn once more without `--model` (the CLI's default). Provider health then names the setting to change in `detail`. The error is returned only if that second run fails too.

---

## 5. How Auto Routing Uses Live Health, Circuit Breakers & Capabilities

The Auto prompt router (`src/server/orchestrator/router.ts`) never guesses from static config alone. Before every `routing: "auto"` decision it calls **`AdapterRegistry.getAllHealth(true)`** (force refresh) and then `listRoutableProviders()`.

A provider is routable only when all of the following are true:

1. `ProviderHealth.enabled` and `ProviderHealth.ready` are true. `getHealth()` folds `ProviderCircuitBreaker` into `ready`.
2. `authStatus` is `ok` or `unknown` (`expired` / `missing` are skipped, so `@all` means every agent that is set up). An `open_auth` circuit also rewrites `authStatus` to `expired`.
3. `circuitState` is `closed` or `half_open`. States `open_auth`, `open_quota`, and `open_infra` are skipped even when `AUTO_API_FALLBACK=true`. The one exception is outside Auto: a prompt sent to exactly one provider (single selection or a single `@mention`) still reaches it in `open_auth`.
4. `peekCircuit(provider)` reports `allowed: true` and a non-open state.
5. `isUsable(provider)` returns `{ ok: true }` (API key present when transport is `api`, the circuit currently allows execution, and ChatGPT is installed and signed in).

`GET /api/providers/health` is the same health surface the PWA uses for chips and countdown badges. Auto re-reads it on every turn so a provider that just hit `CLI_SUBSCRIPTION_CAP` or `CLI_AUTH_EXPIRED` is skipped without a client retry.

### Capability flags the router actually reads

`ProviderHealth.capabilities` comes from the active `ProviderAdapter`:

| Flag | CLI (`cli-oneshot`) | API | Mock | Auto use |
| :--- | :--- | :--- | :--- | :--- |
| `supportsImages` | `true` for ChatGPT, `false` for Claude, Antigravity, and Grok | `true` | `true` by default | A message with an image goes to a healthy provider with `supportsImages: true` before one that would need its paid API for it. |
| `supportsJsonSchema` | Claude `true`, Antigravity `true`, Grok and ChatGPT `false` | `true` for all three | `true` by default | The Fast-LLM classifier is the first healthy provider whose `supportsJsonSchema` is true, in the order Claude, ChatGPT, Grok, Antigravity. If none qualify, or `ROUTER_LLM_ENABLED=false`, Auto stays on heuristics. |

The classifier call uses `quality: "fast"`, `maxOutputTokens: 200`, `wallTimeoutMs` / `stallTimeoutMs` = `ROUTER_TIMEOUT_MS` (default `8000`), and the router JSON schema. Prompts over 4,000 characters are sent as an excerpt of their start and end. Timeouts and parse failures become `source: "heuristic_fallback"` and are answered by one model.

When only one provider is routable, Auto skips the classifier and returns `source: "single_healthy"`. When two are routable, team outcomes use those two ids only. When all four are, a team that Auto puts together has three: the specialist for the kind of task (Claude for coding, Grok for reasoning and news, Antigravity for research and images), then Claude, ChatGPT, Grok, Antigravity in that order. An agent that should do less, or whose plan is nearly used up, can lose its place to another one ([Less and more](architecture.md#collaboration-modes)). `@all` and a manual selection use everyone asked for. When zero are routable, `routePrompt` throws `PROVIDER_UNAVAILABLE` (`422`).

Escalate (`POST /api/runs/:id/escalate`) uses the same `listRoutableProviders()` filter and requires at least two healthy providers.

---

## 6. How v2 Generic ACP Unlocks the ACP Registry

Both **`agy acp`** and **`grok agent stdio`** already speak **ACP (Agent Client Protocol — JSON-RPC 2.0 over stdio)**. In **v2**, implementing a single ~200-LOC `AcpProviderAdapter` (`transport: 'acp-stdio'`) using `@agentclientprotocol/sdk` gives AI-Collab:

1. **Warm Process Pooling (`session/new` per turn):** Eliminates the 1.5–4s CLI startup overhead per round in Council debates while maintaining clean per-run session boundaries.
2. **Instant ACP Registry Support:** Any CLI implementing ACP—such as `gemini`, `opencode`, `copilot`, `cursor-agent`, or `kimi`—can be configured via command/args without writing a custom NDJSON parser.
3. **Same Seatbelt & Semaphore Guards:** ACP worker processes continue to spawn under `wrapWithSeatbelt()`, `buildScrubbedEnv()`, and `ensureExternalSandboxDir()`.

---

## 7. Contributor Guide: Adding a Provider

**Ollama, OpenRouter, and everything else that works "like OpenAI" need no code:** the owner [links them](other-ais.md) on the Mac. Another ready choice on that page is one entry in `src/server/linked/known-ais.ts`, with its address, what its fields for thinking are called, and its prices with a date.

The steps below are for an agent with a program or a way of signing in of its own, like the four:

### Step 1 — Register the Provider ID & Config
1. Add your provider ID to `PROVIDER_IDS` in `src/shared/types.ts` and `PROVIDER_DISPLAY_NAMES` in `src/shared/wording.ts`.
2. Add environment variables (`<NAME>_TRANSPORT`, `<NAME>_BIN`, `<NAME>_MODEL_FAST`, `<NAME>_MODEL_DEEP`, and optional `<NAME>_API_KEY`) to `.env.example` and `src/server/config.ts`.
3. Update `getActionHint()` in `src/shared/errors.ts` with the provider's display name and login hint.

### Step 2 — Implement `ProviderAdapter`
Create `src/server/adapters/<provider>.ts` implementing `ProviderAdapter`:
- Declare accurate `capabilities` (`supportsImages`, `supportsJsonSchema`, `models: { fast, deep }`). Auto routing reads both flags from live `ProviderHealth` (see Section 5).
- Export a pure NDJSON/SSE line parser (e.g., `parse<Provider>NdjsonLine(line, opts)`) so golden fixture tests can exercise it without spawning external binaries.
- For CLI transports:
  - Resolve the binary with `resolveBinaryOnPath()` and verify that a turn without `access` has no tools.
  - Set `capabilities.access` only when the CLI can be limited to web search and one folder. Leave `changes` at `false` until the CLI has shown that it keeps to the [form for changes](#suggesting-file-changes-capabilitiesaccesschanges). Use `ToolLog` for its tool events and `SECRET_GLOBS` for its deny rules.
  - `TOOLS_SINCE` in `turn-gateway.ts` names the first version that can use [connections](#connections-adapterturnrequestgateway). Take one with which `tests/real-gateway.test.ts` passed.
  - Canonicalize paths and wrap with `wrapWithSeatbelt()` (add any provider-specific read/write isolation directory to `resolveSiblingDenyDirs()` in `src/server/sandbox/seatbelt.ts`).
  - Pass prompts via `runNdjsonProcess({ prompt, ... })` (`stdin`, `shell: false`, scrubbed `env`) unless the CLI requires an argv form such as Antigravity `--print=<prompt>`.
- For an HTTP API of its own:
  - Stream via Node `fetch()` honoring `req.signal` (`AbortSignal`), `wallTimeoutMs`, and `stallTimeoutMs`.
  - Map HTTP `401`/`403` → `API_AUTH_INVALID`, `429` → `API_RATE_LIMITED` (with `Retry-After`), `402`/quota → `API_QUOTA_EXCEEDED`, `5xx` → `API_UPSTREAM_ERROR`.

### Step 3 — Wire into `AdapterRegistry` & UI
1. Register the adapter in `src/server/adapters/registry.ts` (and mock support in `src/server/adapters/mock.ts`).
2. Add its name to `AGENT_META` in `src/web/lib/format.ts`, its sign to `src/web/components/AgentMark.tsx`, and its colours to `src/web/styles/app.css`. Other names that models use for it go into `PROVIDER_ALIASES` in `src/server/orchestrator/trailer-json.ts`.
3. Add a diagnostic check in `scripts/doctor.ts`.

### Step 4 — Record Scrubbed Golden Fixtures
Capture real CLI output safely using the built-in scrubber (which deterministically strips home paths, hostnames, `*.ts.net`, UUIDs, and tokens before writing to `tests/fixtures/<provider>/<CLI version>-<name>.ndjson`). It uses the adapter's own command line:

```bash
npm run fixtures:record -- --provider <provider> --name happy-path
npm run fixtures:record -- --provider <provider> --name rate-limit
```

`tests/adapters-recordings.test.ts` plays recordings back through the adapters. Those of Claude Code 2.1.358 and Grok 1.0.116 come from the real programs, with a small local server in place of the provider; there are none of `agy` yet. `npm run doctor` compares the options that the adapters pass with the CLI's own `--help`.

### Step 5 — Write Contract & Fixture Tests
`setupCli()` in `tests/adapters-harness.ts` runs a real adapter with a small script in place of the CLI, so the test sees the real command line, environment and stdin. Add tests in `tests/` verifying:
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
