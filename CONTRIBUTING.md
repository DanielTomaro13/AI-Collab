# Contributing to AI-Collab

Thank you for your interest in contributing to **AI-Collab**! This project is built as a small, private app that lets several AI programs work together, with a web app made for the phone.

---

## 30-Second Zero-Cost Local Workflow

You do **not** need API keys, paid subscriptions, Tailscale, or external CLIs installed to develop and test AI-Collab locally.

### Prerequisites
- **Node.js `>=22.16.0`** (CI runs Node `25.x` on Linux and `22.16` on a Mac; see [`.nvmrc`](.nvmrc))
- **Git**
- *(Recommended)* [`gitleaks`](https://github.com/gitleaks/gitleaks) for local pre-commit secret scanning (`brew install gitleaks` on macOS)

### Quick Start
```bash
git clone https://github.com/DanielTomaro13/AI-Collab.git
cd AI-Collab
npm ci
git config core.hooksPath .githooks
npm run dev:mock
```

`npm run dev:mock` starts both the Hono backend and Vite PWA frontend using the deterministic mock provider adapter (`AI_COLLAB_DEFAULT_TRANSPORT=mock`) with local dev auth bypass (`AI_COLLAB_DEV_NO_AUTH=true`) on loopback only—zero external network calls and zero cost.

It can run next to a real AI-Collab on the same Mac. It keeps its conversations in `data-mock/`, listens on port 8788 (set `PORT` to choose another), and ignores the logins, API keys and Tailscale settings in `.env`. Delete `data-mock/` to start again.

> If you also want to run local environment diagnostics at any time, use:
> ```bash
> npm run doctor -- --redact
> ```

---

## Testing & Verification Commands

Run the full local verification suite before opening a pull request:

| Command | What It Checks |
| :--- | :--- |
| `npm run typecheck` | TypeScript compilation checks across both web (`tsconfig.json`) and server (`tsconfig.server.json`) |
| `npm test` | Vitest suites: unit tests, NDJSON/Seatbelt/process-tree tests, real `node:sqlite` WAL & crash-recovery tests, API/SSE integration tests, and security regression tests |
| `npm run test:e2e` | Playwright mobile-viewport E2E tests (`iPhone 15` & `Pixel 7`) against mock adapters. Run `npm run build` first so `GET /` serves the built PWA. First time: `npx playwright install --with-deps chromium` |
| `PLAYWRIGHT_WEBKIT=1 npx playwright test --project "iPhone 15 (WebKit)"` | The same tests in the engine of Safari. First time: `npx playwright install webkit` |
| `npm run build` | Production TypeScript server build + Seatbelt/migration assets + Vite PWA bundle |
| `npm run doctor -- --redact` | Redacted environment, CLI, Seatbelt, SQLite, and Tailscale hygiene checks |

CI also runs the unit tests with the real sandbox on a Mac, installs and removes the login service there, and runs the real programs of the agents against stand-ins for their models. [Tests](docs/architecture.md#9-tests) describes what each run covers.

**Connections** need no account either. `tests/stand-in-service.ts` is a service with a sign-in, a key, and tools, and `[[tool notes_search {"query":"offsite"}]]` in a message makes the mock agent call a tool. Never use a real service in a test. What gives agents more may only go through the page on the Mac or a proof of the owner; `tests/connections-store.test.ts` checks who uses that code.

**Linked AIs** need no account and no model. `npx tsx tests/stand-in-chat.ts --port 11499` is a server that answers like Ollama and like a company, and misbehaves with `--habit`. Link it with `npm run ais` in a copy that has its own `data/`.

**Workspaces** need no virtual machine. `npm run dev:mock` has made-up ones that are set up already: switch one on in a conversation and write "Make a price list", "something slow", or `[[tool workspace_run {"command":"ls","why":"Looking"}]]`. Commands run there as ordinary programs in a folder of `data-mock/`, so type only what you would type in your own Terminal. A test uses `tests/machines-engine.ts`, or `tests/vm-harness.ts` with a stand-in for microsandbox; never start the real one in a test outside of `tests/real-workspace.test.ts`. What gives agents more may only go through `src/server/machines/by-owner.ts`.

---

## Secret & Privacy Hygiene Checklist

AI-Collab is a **public** repository. Every contributor must follow these strict hygiene rules—enforced locally by [`.githooks/pre-commit`](.githooks/pre-commit) and in CI by [`.github/workflows/ci.yml`](.github/workflows/ci.yml):

1. **Activate the repository pre-commit hook** right after cloning:
   ```bash
   git config core.hooksPath .githooks
   ```
2. **Never commit runtime state or secret files:** `.env` (anything other than `.env.example`), `*.pem`, `*.key`, `*.plist`, `*.db*`, `*.sqlite*`, `vapid*.json`, or files under `data/`.
3. **Never commit real credentials or private identifiers:**
   - No API keys, OAuth tokens, or private key blocks.
   - No personal absolute home-directory paths—always use `~` or `$HOME` in docs, scripts, and configs.
   - No real Tailscale hostnames—always use generic placeholders such as `<your-mac>.<your-tailnet>.ts.net`, `your-mac.your-tailnet.ts.net`, `mac.tailnet.ts.net`, `example.ts.net`, or `test.ts.net`.
   - No personal email addresses or personal machine audit tables.
4. **Always scrub fixtures and diagnostics:**
   - Capture live CLI test fixtures only via `npm run fixtures:record -- --provider <provider> --name <name>`, which deterministically scrubs paths, hostnames, UUIDs, and tokens.
   - Always pass `--redact` when sharing `npm run doctor -- --redact` or `npm run trace:export <runId> -- --redact` output in issues or PRs.
5. **Install `gitleaks` locally** (`brew install gitleaks` on macOS) so `.githooks/pre-commit` executes full staged secret scanning before commits reach GitHub.

---

## Adding a New Provider Adapter

AI-Collab uses a transport-agnostic `ProviderAdapter` contract supporting one-shot CLIs (`cli-oneshot`), API fallbacks (`api`), deterministic mocks (`mock`), and a forward-compatible Agent Client Protocol (`acp-stdio`) seam.

Before implementing a new provider adapter, read **[`docs/adapters.md`](docs/adapters.md)** for:
- The `ProviderAdapter` interface, capability declarations (`supportsImages`, `models.fast`, `models.deep`), and stream event schema.
- Typed error taxonomy mapping in `src/shared/errors.ts` (including rate-limit / subscription-cap handling).
- Chat-only zero-tool flags, `stdin` prompt delivery, isolated config directories, and macOS Seatbelt requirements.
- How to record and validate scrubbed golden NDJSON fixtures.

---

## Pull Request Process

1. Fork the repository and create a focused feature or fix branch from `main`.
2. Write or update tests covering your changes (mock-adapter tests are mandatory; include security regression tests for any auth, header, sanitization, or subprocess changes).
3. Update relevant documentation (`README.md`, `docs/*`, `CHANGELOG.md`) when behavior or configuration changes.
4. Run `npm run typecheck`, `npm test`, `npm run build`, and `CI=1 npm run test:e2e`.
5. Complete every item in the Pull Request template checklist and open your PR against `main`.
