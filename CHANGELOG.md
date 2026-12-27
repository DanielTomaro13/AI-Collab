# Changelog

All notable changes to **AI-Collab** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Ongoing v0.1.0 implementation across Core Harness Server, Parallel/Council/Relay Orchestrator, Mobile-First PWA, macOS `launchd` hosting, and documentation.
- **Wave 1 — Auto Router + Collaborate Engine:** Health-aware Auto prompt router (`routing: "auto" | "manual"`) with heuristic + optional Fast-LLM classifier (`ROUTER_TIMEOUT_MS`, `ROUTER_LLM_ENABLED`); 4-phase `collaborate` mode (plan → specialists → review → optional revision → converge); SQLite migration `003_collaborate.sql` (`work_items`, `runs.plan_json`, `runs.artifact_md`); `POST /api/runs/:id/escalate` for completed single-model answers; SSE events `run.routed`, `team.plan`, `team.subtask.started`, `team.subtask.done`, `team.subtask.reassigned`, `team.review`, and `team.converged`; mock-adapter and router/collaborate test coverage.
- **Wave 2 — Phone-First Auto UX:** Default **`Auto ▾`** one-box composer that routes focused prompts to the best healthy model or starts Collaborate / Work Together; **`Escalate to Team →`** on single-model answers; live **Team progress** during Collaborate; post-run **`Teamwork (N agents · M steps)`** drawer; mode sheet cards **Auto**, **Work Together (Team)**, **Single Model**, **Ask Selected**, **Work It Out**, and **Relay**.

### Changed
- Wave 3C documentation audit: aligned `README.md`, `docs/phone-tailscale-setup.md`, `docs/architecture.md`, `docs/api-reference.md`, and `docs/troubleshooting.md` with the merged Wave 2A UI. Live Collaborate progress is the **Team progress** card; the **Teamwork** drawer appears after the run finishes. `.env.example` and `docs/adapters.md` already matched `ROUTER_TIMEOUT_MS` / `ROUTER_LLM_ENABLED` and the Auto health/capability contract.

### Fixed
- Antigravity CLI adapter now matches `agy` 1.6.4: `--print-timeout <N>s`, prompt via `--print=<prompt>` (safe for leading `-`), stdin closed immediately, and NDJSON parsing of `event`-keyed `init` / `step_update` (`text_delta`, `usage`) / `result` (`status`, `response`, `usage`) frames without duplicating streamed text.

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
