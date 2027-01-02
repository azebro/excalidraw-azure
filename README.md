# Excalidraw on Azure Container Apps

[![CI](https://github.com/azebro/excalidraw-azure/actions/workflows/ci.yml/badge.svg)](https://github.com/azebro/excalidraw-azure/actions/workflows/ci.yml)

Self-hosted [Excalidraw](https://excalidraw.com) with Entra ID sign-in, live
collaboration, and drawings stored in Azure Blob Storage. It runs as one
Azure Container App that scales to zero. Expected cost is about **$0–5/month**
using prebuilt GHCR images (no ACR), or about $5–12/month with a private ACR.

- **Deployment inputs:** choose your own Azure subscription, deploying
  account, and custom domain (examples use `https://draw.example.com`).
- **Deployment runbook:** see [docs/deployment.md](docs/deployment.md) for
  the step-by-step setup and post-deploy verification checklist.

## How it works

```
Browser ──HTTPS──> ACA ingress ──> Easy Auth (Entra ID) ──> web (nginx :8080)
                                                             ├─ /            Excalidraw SPA
                                                             ├─ /api/v2/*  ─┐
                                                             └─ /socket.io ─┴─> backend (Node :3002) ──> Blob Storage
```

- **web**: Excalidraw (the Firebase-free [kitsteam fork](https://github.com/kitsteam/excalidraw)),
  built from a pinned commit with same-origin URLs. Its landing page and
  PWA service worker are patched out.
- **backend**: Socket.IO collaboration relay plus the storage API, writing
  to Blob with a managed identity. There are no keys or passwords.
- **My drawings**: a per-user cloud library. Save the canvas once and it
  autosaves to Blob from then on (including `keepalive` flushes on tab
  hide/unload for small scenes); open it from any browser you sign in
  from. It's scoped to your Entra identity, shows your signed-in account
  with a safe **Sign out** control in both the dialog and main menu
  (flushing pending edits and clearing local canvas/link state before
  navigating to `/.auth/logout`), and surfaces autosave status in the
  main menu for mobile viewports. Supports search, sort, storage summary,
  inline rename, server-side duplicate, client-side ZIP backup
  export/import (with preview, collision copies, and ZIP-bomb guards),
  append-vs-replace when dropping `.excalidraw` files onto a canvas,
  in-app version history & trash restore, lazy raster drawing thumbnails
  with a **List / Grid** toggle, cloud-synced Excalidraw shape libraries,
  and cloud-synced editor preferences (theme mode including `system`,
  grid visibility, and default element styles) across devices. Group drawings into personal **workspaces**; anything not in one shows under **Personal**.
- Share links and collaboration rooms are end-to-end encrypted in the
  browser, so the server only stores ciphertext. My drawings are stored as
  plain JSON, protected by sign-in, per-user scoping and Azure encryption
  at rest.

Details: [docs/architecture.md](docs/architecture.md) · deployment runbook: [docs/deployment.md](docs/deployment.md) · requirements: [docs/requirements.md](docs/requirements.md) ·
storage options: [docs/data-storage-options.md](docs/data-storage-options.md) · reviews: [docs/design-review.md](docs/design-review.md)

## Repository layout

```
backend/                Node service: collab relay + Blob storage API (+ tests)
web/                    Dockerfile building the Excalidraw frontend + nginx.conf
infra/main.bicep        stage 1 (subscription scope): RG, Log Analytics, ACA env, ACR, Storage, identity
infra/app.bicep         stage 2: Container App + Easy Auth
infra/modules/          logAnalytics, containerAppsEnvironment, registry, storage, identity, acrPullRole
scripts/                1-register-entra-app, 2-deploy-infra, 3-configure-custom-domain, deploy-all
e2e/                    local browser E2E harness (Playwright + Chromium/Edge)
docs/                   requirements, architecture, storage options, design reviews, deployment runbook
```

## Prerequisites

- PowerShell 7+, Azure CLI (with the `containerapp` extension), Bicep (`az bicep upgrade`)
- Signed in with your deploying account, with **Owner** on the selected subscription
  (role assignments are created). You also need rights to create app
  registrations in the subscription's Entra tenant.
- Access to your DNS provider for the custom domain's zone
- No local Docker needed: images build in Azure with `az acr build`.

```powershell
$subscriptionId = '<subscription-id>' # replace with your subscription ID
$customDomain = 'draw.example.com'   # replace with a hostname in your DNS zone
az login --tenant <tenant-of-subscription>
az account set --subscription $subscriptionId
```

## Deploy

```powershell
cd scripts
./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain
# Entra app: assignment required, you assigned
./2-deploy-infra.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain
# foundation -> az acr build (web ~5-10 min) -> Container App -> health gate
# Add at your DNS provider (values printed by step 2):
#   CNAME  draw        -> <ACA default hostname>
#   TXT    asuid.draw  -> <verification ID>
./3-configure-custom-domain.ps1   # verifies DNS, requests the free managed cert, waits for it, binds (SNI), checks TLS
```

Script 3 usually takes 5–20 minutes while DigiCert issues the
certificate. Until the binding is `SniEnabled`, browsers get
`ERR_CONNECTION_RESET` on the custom domain. If the script times out,
just rerun it, and it picks up where it left off.

Or deploy **without an Azure Container Registry** (~$0–5/month, ~2 min) using
prebuilt public images from GitHub Container Registry (pin an explicit release
tag — `:latest` is rejected — or paired `-WebImageDigest` / `-BackendImageDigest`):

```powershell
./2-deploy-infra.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain -UsePrebuiltImages -ImageTag v1.0.0
```

Or run `./deploy-all.ps1 -SubscriptionId $subscriptionId` (omit
`-CustomDomain` to deploy straight onto ACA's default
`https://<app>.<env>.<region>.azurecontainerapps.io` hostname and skip DNS
setup, or pass `-CustomDomain $customDomain` to bind one now or later).
`deploy-all.ps1` also forwards `-AdditionalUsers`, `-AdditionalGroups`,
`-LocalDocker`, `-SkipBuild`, `-UsePrebuiltImages`, `-ImageTag`,
`-WebImageDigest`, `-BackendImageDigest`, `-PrebuiltImagePrefix`, and
`-UseClientSecret`. The
scripts work in PowerShell 7+ on Windows, Linux, and macOS (script 3 uses
`Resolve-DnsName` on Windows and `dig` / `nslookup` on Linux/macOS). Script 1
and `deploy-all` require `-SubscriptionId` explicitly on every run;
`-CustomDomain` is optional. Script 2 can restore saved values for reruns; a
fresh deployment (including `-NewDeployment`) requires `-SubscriptionId`.
Switching between ACR and prebuilt GHCR modes requires `-NewDeployment`. State lives in gitignored `scripts/*.local.json` files (user-only ACL). By
default, Easy Auth uses passwordless **Federated Identity Credentials
(MI-as-FIC)** so there are **zero rotating secrets** in the stack. (Pass
`-UseClientSecret` only if you need the legacy client-secret fallback; keep
a copy in a password manager.) ACR build logs are saved to `scripts/logs/`.

> **Group assignment note:** `-AdditionalGroups` accepts security-enabled
> Entra group display names or object IDs and requires **Entra ID P1/P2**
> (direct group members only — Entra does not support nested groups for
> Enterprise Application assignment). On Entra ID Free tenants, assign
> individual users with `-AdditionalUsers`.

> Before DNS is set up, you can already sign in at the default
> `https://<app>.<env>.<region>.azurecontainerapps.io` hostname printed by
> step 2. Script 2 registers its callback on the Entra app.

> If `az acr build` is unavailable for your subscription type, start
> Docker locally and use `./2-deploy-infra.ps1 -LocalDocker`.

### Verify after deploying

1. Open your custom domain (example: `https://draw.example.com`) →
   Entra sign-in → the editor opens.
2. **Share → Live collaboration → Start session**. Open the link in a
   private window, sign in, and check that you land in the same room and
   that edits sync both ways.
3. **Share → Export to link**. Close all tabs, reopen the link, and check
   that the drawing loads.
4. Click **My drawings** (top right) → **Save to My drawings**. Edit the
   drawing, wait for `Saved`, then open My drawings in a private window and
   check that the drawing opens with your edits.
5. In the Azure portal: the storage account → container `excalidraw`
   should contain `scenes/…`, `rooms/…` and `users/…` blobs.

## Operations

| Task | How |
|---|---|
| Redeploy after code changes | `./2-deploy-infra.ps1` (ACR mode rebuilds; prebuilt mode upgrades with `-ImageTag vX.Y.Z`; keeps custom domain bound) |
| Config-only redeploy | `./2-deploy-infra.ps1 -SkipBuild` |
| Add a user or group | Invite guests in the tenant → `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -AdditionalUsers user@example.com` (or `-AdditionalGroups "Excalidraw Team"` on Entra ID P1/P2; direct members only) |
| Migrate existing secret-based auth to passwordless FIC | `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -UseClientSecret:$false; ./2-deploy-infra.ps1 -UseClientSecret:$false -SkipBuild` → verify fresh incognito sign-in → delete old credentials printed by script 2 |
| Rotate legacy Entra secret (only if using `-UseClientSecret`) | `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain -RotateSecret; ./2-deploy-infra.ps1 -UseClientSecret -SkipBuild`, then delete the old credential in the app registration |
| Update Excalidraw | Bump `EXCALIDRAW_REF` in `web/Dockerfile`, run the local E2E, redeploy |
| Logs | `az containerapp logs show -g rg-excalidraw -n <app> --container backend --follow`, or Log Analytics `ContainerAppConsoleLogs_CL` |
| Restore a drawing | **My drawings → History** (previous versions with read-only preview) or **My drawings → Recently deleted** (deleted drawings). Backed by Azure Blob versioning and soft delete (at least 30 days). |
| TLS certificate | Free ACA-managed DigiCert cert, auto-renewed. Keep the `draw` CNAME in place, and if you ever add CAA records, allow `digicert.com`. Check with `az containerapp hostname list -g rg-excalidraw -n <app> -o table` (expect `SniEnabled`) |
| Tear down | Remove the `protect-drawings` lock on the storage account, then `az group delete -n rg-excalidraw` |

## Local development & tests

```powershell
cd backend; npm install; npm test                  # 48 unit tests (in-memory store)

# Integration against Azurite (Blob emulator, pinned in backend/devDependencies;
# enable Blob versioning to match Azure storage.bicep):
./node_modules/.bin/azurite-blob --location ../.azurite --accountConfigAsJson '{"isBlobVersioningEnabled":true}'   # separate terminal
$env:AZURE_STORAGE_CONNECTION_STRING = "<Azurite dev connection string>"
node test/azurite.integration.mjs
```

PowerShell 7 deployment script syntax and helper checks:

```powershell
pwsh -NoProfile -NonInteractive -File scripts/test-scripts.ps1
```

**Browser E2E** (share link, live collab between 3 browsers, late joiner,
no service worker; and My drawings: save, autosave, open elsewhere,
conflict, reload, rename, delete, workspaces create/move/drag/bulk/group/
rename/delete, signed-in user badge and `/api/v2/me` fallbacks, mobile
menu status indicator, `keepalive` flush and reload ETag reconciliation,
safe sign-out flows, search/sort/summary/inline rename, duplicate, ZIP
backup export/import round-trip, drag-and-drop append vs replace, version
history burst grouping/read-only preview/open-as-copy/restore/`If-Match`,
recently deleted restore, 375×812 mobile layout, cloud-synced shape
libraries across browsers, stale-tab merge, `#addLibrary=`, user-switch
isolation, sign-out cleanup, and lazy raster thumbnails with List/Grid
view, `304` revalidation, duplicate copy, delete cleanup, and
cloud-synced editor preferences across contexts, `system` theme
auto-follow, cross-tab sync, active-drawing preservation, `412` merge,
and sign-out cleanup):

1. Build the frontend the same way `web/Dockerfile` does, outside the repo
   (or `docker build --target build web` and copy out
   `/src/excalidraw-app/build`).
2. Run Azurite.
3. Start the backend with `AZURE_STORAGE_CONNECTION_STRING` and, for the
   My drawings test, `DEV_USER_ID=<any GUID>`. This stands in for the
   Easy Auth identity header; never set it in Azure.
4. Run `node e2e/proxy.mjs <excalidraw-app/build>`.
5. Run `cd e2e; npm ci; npm test; npm run test:drawings`. By default
   this launches Playwright's bundled Chromium (`./node_modules/.bin/playwright-core install chromium`)
   and falls back to installed Microsoft Edge or Google Chrome. Set
   `E2E_BROWSER_CHANNEL` (for example `msedge`, `chrome`, or `chromium`) to
   pin a specific browser.

## Known limitations

- Drawings that aren't saved to **My drawings** autosave only in the
  browser (upstream behaviour).
- My drawings are not end-to-end encrypted (unlike share links and
  rooms). A linked drawing open in two places at once gets a conflict
  prompt rather than live merging; use live collaboration for that.
- Cold start of about 5–15 s after idle (scale to zero).
- Single replica by design (collaboration rooms are held in memory).
- No offline/PWA mode (deliberately disabled behind sign-in).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `AADSTS50105` / not assigned | `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain -AdditionalUsers user@example.com` |
| Sign-in error about ID tokens | `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain` (it enables ID-token issuance) |
| Health gate fails | `az containerapp logs show … --container backend`. Look for `storage not ready` (RBAC still propagating: wait and rerun with `-SkipBuild`) |
| ACR build failed | Full log in `scripts/logs/acr-<run>-<image>.log`; the last 60 lines are printed on failure |
| `curl` gets 401 but a browser gets a "Redirecting to login page..." page | Expected: that's Easy Auth's fragment-preserving login interstitial |
| `ERR_CONNECTION_RESET` on the custom domain | The hostname isn't bound to a certificate yet (`az containerapp hostname list` shows `Disabled`). Rerun script 3, which waits for the cert and binds it |
| Custom-domain bind fails | Check CNAME/TXT records (`Resolve-DnsName` on Windows, or `dig +short $customDomain CNAME` and `dig +short "asuid.$customDomain" TXT` on Linux/macOS), then rerun script 3 |
| "Server busy" on save | Upload budget hit. Retry, or raise `UPLOAD_BUDGET_BYTES` in `infra/app.bicep` |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, CI checks, and review expectations.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
