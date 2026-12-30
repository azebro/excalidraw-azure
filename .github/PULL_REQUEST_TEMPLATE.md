## Summary

<!-- Briefly describe what changed and why. -->

Closes #

## Affected areas

- [ ] Backend (`backend/`)
- [ ] Frontend overlay or patches (`web/`)
- [ ] Infrastructure / scripts (`infra/`, `scripts/`)
- [ ] CI / tooling (`.github/`, `e2e/`)
- [ ] Docs (`docs/`, `README.md`)

## Validation

- [ ] `npm --prefix backend test`
- [ ] `node backend/test/azurite.integration.mjs` (if storage changed)
- [ ] `az bicep build` on `infra/main.bicep` and `infra/app.bicep` (if Bicep changed)
- [ ] `pwsh -NoProfile -NonInteractive -File scripts/test-scripts.ps1` (if scripts changed)
- [ ] `docker build --target build web` + `tsc` / lint / `nginx -t` (if web changed)
- [ ] Browser E2E in `e2e/` (if user-facing changes)

## Review & docs

- [ ] Independent review recorded in `docs/design-review.md` (see `AGENTS.md`)
- [ ] `docs/` and `README.md` updated (if applicable)
- [ ] No secrets or `scripts/*.local.json` values included
