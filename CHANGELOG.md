# Changelog

All notable changes to **AI-Collab** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Ongoing v0.1.0 implementation across Core Harness Server, Parallel/Council/Relay Orchestrator, Mobile-First PWA, macOS `launchd` hosting, and documentation.
- Wave 1 Auto-Orchestrated Collaborative Multi-Agent backend: health-aware Auto prompt router, `collaborate` mode (plan → specialists → review → optional revision → converge), `POST /api/runs/:id/escalate`, SQLite `work_items` / `plan_json` / `artifact_md`, and mock-adapter coverage. Wave 2 will add the full PWA UX.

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
