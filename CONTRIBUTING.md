# Contributing

Thanks for contributing to `excalidraw-azure`.

## Prerequisites

- Node.js 22+ (Node 26 recommended; CI runs Node 26; `backend/package.json` keeps `engines.node >=22` for local dev compatibility)
- PowerShell 7+ (`pwsh`) for validating deployment scripts
- Azure CLI with Bicep (`az bicep`) for template checks
- Docker (for building `web/` and `backend/` images locally)

## Local development & validation

Run the relevant checks before opening a pull request:

```bash
# Backend unit tests (in-memory store)
npm --prefix backend ci
npm --prefix backend test

# Backend integration test against local Azurite (pinned in backend/devDependencies;
# enable Blob versioning to match infra/modules/storage.bicep)
./backend/node_modules/.bin/azurite-blob --location .azurite --silent --accountConfigAsJson '{"isBlobVersioningEnabled":true}'
# In another shell:
AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;" \
  node backend/test/azurite.integration.mjs

# Bicep templates (no Azure login required)
AZURE_BICEP_CHECK_VERSION=false az bicep build --file infra/main.bicep --stdout > /dev/null
AZURE_BICEP_CHECK_VERSION=false az bicep build --file infra/app.bicep --stdout > /dev/null

# PowerShell 7 script AST & helper checks
pwsh -NoProfile -NonInteractive -File scripts/test-scripts.ps1

# Frontend patch check, build, typecheck, and nginx check
# (ESLint/Prettier checks on overlay files run in .github/workflows/ci.yml)
docker build --target build -t excalidraw-web:build web
docker run --rm excalidraw-web:build yarn test:typecheck
docker build -t excalidraw-web:ci web
docker run --rm excalidraw-web:ci nginx -t
```

### Browser E2E tests

```bash
npm --prefix e2e ci
./e2e/node_modules/.bin/playwright-core install chromium
# With Azurite, backend (DEV_USER_ID set), and e2e/proxy.mjs running:
npm --prefix e2e test
npm --prefix e2e run test:drawings
```

Set `E2E_BROWSER_CHANNEL` (`chromium`, `msedge`, or `chrome`) to choose a
specific browser.

## Pull requests & review process

- Follow [AGENTS.md](AGENTS.md) for design and code review expectations.
- Record review rounds in [docs/design-review.md](docs/design-review.md).
- Update `docs/` and `README.md` in the same PR when behavior, setup, or
  configuration changes.
- Use `.github/ISSUE_TEMPLATE/feature_request.yml` when proposing new
  features.
- Never commit secrets, `scripts/*.local.json`, or personal deployment
  identifiers.

## Supply chain

- Docker base images in `backend/Dockerfile` and `web/Dockerfile` are
  pinned by multi-arch `@sha256:` digest.
- GitHub Actions workflows pin actions by full commit SHA.
- Dependabot opens weekly PRs for `npm` (`/backend`, `/e2e`), `docker`
  (`/backend`, `/web`), and `github-actions` (`/`).
- A weekly workflow (`.github/workflows/upstream-drift.yml`) tracks new
  commits in `kitsteam/excalidraw` and checks patch compatibility.
