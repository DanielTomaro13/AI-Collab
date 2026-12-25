## Summary

<!-- Briefly describe what this PR changes and why. Link related issues (e.g., Closes #123). -->

## Type of Change

- [ ] Bug fix
- [ ] Feature / Orchestration improvement
- [ ] Provider adapter (`cli-oneshot` / `api` / `acp-stdio` / `mock`)
- [ ] Security hardening / Sandbox / Auth
- [ ] Documentation / DX / CI
- [ ] Tests / Scrubbed fixtures

## Testing Performed

<!-- List commands run locally (e.g., `npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`). -->

- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm run test:e2e`

## Checklist

- [ ] Mock-adapter tests pass (`npm test` and, for UI/UX changes, `npm run test:e2e`)
- [ ] Security regression tests pass (auth, headers/CSP/XSS, Funnel `403`, Seatbelt/sandbox, subprocess isolation)
- [ ] No secrets, API keys, `.env` files, personal home-directory paths, or real `*.ts.net` hostnames anywhere in the diff (verified with `.githooks/pre-commit`)
- [ ] Documentation (`README.md`, `docs/*`, `CHANGELOG.md`) updated as needed (including `docs/adapters.md` for provider adapter changes)
- [ ] Any new CLI test fixtures were captured and deterministically scrubbed via `npm run fixtures:record`
