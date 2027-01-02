# Deployment example and runbook

This is a template runbook for deploying your own instance. All account
identifiers, resource names, and hostnames below are placeholders — replace
them with values from your own deployment.

By default, Easy Auth uses passwordless **Federated Identity Credentials
(MI-as-FIC)** backed by the Container App's user-assigned managed identity —
there is no rotating Entra client secret. If you opt into the legacy
`-UseClientSecret` fallback, the client secret belongs in gitignored
`scripts/entra-app.local.json` with a backup in a password manager. Local state
and logs contain deployment identifiers; keep them private.

## Select your environment

| Item | Example placeholder / source |
|---|---|
| URL | `https://draw.example.com` |
| Default hostname | `https://<app>.<environment>.<region>.azurecontainerapps.io` (printed by script 2; sign-in works here too) |
| Subscription | `<subscription-id>` |
| Tenant | `<tenant-id>` for the selected subscription |
| Deploying account | `<deploying-account>` with subscription and app-registration permissions |
| Region / resource group | UK South / `<resource-group>` |
| Name suffix | `<generated-suffix>` from your deployment state |

### Resource inventory template

Record actual values privately after deployment, not in this example.

| Resource | Placeholder | Expected configuration |
|---|---|---|
| Container App | `<container-app>` | min 0 / max 1 replica |
| Container Apps Environment | `<container-apps-environment>` | Consumption |
| Managed certificate | `<managed-certificate>` | Subject matches your custom domain; ACA-managed DigiCert certificate |
| Container Registry | `<registry-name>` | Optional (`deployRegistry = true`); Basic, admin user off. Omitted in `-UsePrebuiltImages` zero-ACR mode |
| Storage account | `<storage-account>` | Blob container `excalidraw`; shared keys off; versioning + 30-day soft delete; lock `protect-drawings` (CanNotDelete) |
| Managed identity | `<managed-identity>` | `Storage Blob Data Contributor` on the `excalidraw` container only (plus `AcrPull` on the registry when `deployRegistry = true`) |
| Log Analytics | `<log-analytics-workspace>` | 30-day retention |

Images use either:

- **ACR build mode (default):** `<registry-name>.azurecr.io/excalidraw-web:<build-tag>`
  and `<registry-name>.azurecr.io/excalidraw-backend:<build-tag>`. ACR build
  logs are saved in `scripts/logs/` (gitignored).
- **Prebuilt GHCR mode (`-UsePrebuiltImages`, no ACR):**
  `ghcr.io/azebro/excalidraw-web:<tag>` and
  `ghcr.io/azebro/excalidraw-backend:<tag>` (or paired `-WebImageDigest` and
  `-BackendImageDigest`). `:latest` is rejected.

> **First-time GHCR publishing note (maintainers / forks):** GitHub creates
> new GHCR packages as **private** by default even for public repos. After
> the first `.github/workflows/release.yml` publish, switch both
> `excalidraw-web` and `excalidraw-backend` packages to **Public** in GitHub
> Package Settings so ACA zero-ACR deployments can pull anonymously without
> `401 Unauthorized`.

Verify published provenance attestations locally with:

```sh
gh attestation verify oci://ghcr.io/azebro/excalidraw-backend:<tag> --owner azebro
gh attestation verify oci://ghcr.io/azebro/excalidraw-web:<tag> --owner azebro
```

### Entra ID

| Item | Placeholder / requirement |
|---|---|
| App registration (client) ID | `<client-id>` from script 1 |
| Service principal (enterprise app) | `<service-principal-id>`; assignment required |
| Redirect URIs | `https://draw.example.com/.auth/login/aad/callback` (replace domain) and `https://<app>.<environment>.<region>.azurecontainerapps.io/.auth/login/aad/callback` |
| Auth mode | Passwordless MI-as-FIC (`override-use-mi-fic-assertion-client-id` pointing to the UAMI client ID; Entra FIC `aca-easyauth-uami-<suffix>` trusts the UAMI principal ID with cloud-aware `api://AzureADTokenExchange*` audience). Legacy `-UseClientSecret` fallback retains `clientSecret` rotation in private `entra-app.local.json` |

### DNS (example zone `example.com`)

| Type | Name | Value |
|---|---|---|
| CNAME | `draw` | `<app>.<environment>.<region>.azurecontainerapps.io` (actual value printed by script 2) |
| TXT | `asuid.draw` | `<custom-domain-verification-id>` (actual value printed by script 2) |

Use your DNS provider to create the records for your selected hostname.
If the zone has CAA records, allow `0 issue "digicert.com"` or certificate
issuance/renewal can fail. Keep the CNAME in place: managed certificate
renewal revalidates through it.

## Deployment procedure

From a PowerShell terminal, select your own values:

```powershell
$subscriptionId = '<subscription-id>'
$customDomain = 'draw.example.com' # replace with a hostname you control
az login --tenant <tenant-id>
az account set --subscription $subscriptionId
cd scripts
./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain
# Default: build images into a private Azure Container Registry (~$5-12/mo)
./2-deploy-infra.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain
# Or zero-ACR prebuilt GHCR mode (~$0-5/mo, ~2 min; pin a release tag, never :latest):
# ./2-deploy-infra.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain -UsePrebuiltImages -ImageTag v1.0.0
# Add the CNAME and TXT records printed by script 2 at your DNS provider.
./3-configure-custom-domain.ps1
```

Alternatively, run
`./deploy-all.ps1 -SubscriptionId $subscriptionId` (omit `-CustomDomain` to
deploy on ACA's default `*.azurecontainerapps.io` hostname and skip the DNS
pause and script 3, or pass `-CustomDomain $customDomain` to bind one now or
later). `deploy-all.ps1` forwards `-AdditionalUsers`, `-AdditionalGroups`,
`-LocalDocker`, `-SkipBuild`, `-UsePrebuiltImages`, `-ImageTag`,
`-WebImageDigest`, `-BackendImageDigest`, `-PrebuiltImagePrefix`, and
`-UseClientSecret`. All
scripts run in PowerShell 7+ on Windows, Linux, and macOS (DNS checks use
`Resolve-DnsName` on Windows and `dig` / `nslookup` on Linux/macOS). Script 1
and `deploy-all.ps1` require `-SubscriptionId` explicitly even on reruns;
`-CustomDomain` is optional. Script 2 can restore saved values for ordinary
reruns, such as `./2-deploy-infra.ps1 -SkipBuild`; a fresh deployment
(including `-NewDeployment`) needs `-SubscriptionId`.

To assign a security-enabled Entra group instead of individual users (Entra
ID P1/P2 required; direct group members only — nested groups are not
supported for Enterprise App assignment), pass `-AdditionalGroups` to script 1
or `deploy-all.ps1`. On Entra ID Free tenants, use `-AdditionalUsers`.

To add a custom domain later to a default-hostname deployment:

```powershell
./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain
./2-deploy-infra.ps1 -CustomDomain $customDomain -SkipBuild
./3-configure-custom-domain.ps1
```

Script 1 registers the Entra app, requires assignment and assigns the
deploying user. Script 2 deploys the Bicep foundation, builds the images
with `az acr build`, deploys the app and runs the health gate. Script 3
waits for DNS and certificate issuance, binds the certificate and checks
TLS. See [README](../README.md#deploy) for prerequisites and operations.

### Migrating an existing secret-based deployment to passwordless FIC

Existing `entra-app.local.json` files with a `clientSecret` and no `authMode`
keep using `clientSecret` mode on bare reruns (no silent mode switch). To
migrate to FIC without downtime:

1. `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -UseClientSecret:$false`
   (keeps existing `passwordCredentials` and local `clientSecret` for rollback).
2. `./2-deploy-infra.ps1 -UseClientSecret:$false -SkipBuild`
   (creates/verifies the Entra FIC right after Stage 1, adds
   `override-use-mi-fic-assertion-client-id`, switches `authConfig/current`
   while preserving `preserveUrlFragmentsForLogins` and custom-domain SNI
   bindings, then deploys `infra/app.bicep` and verifies post-deploy config).
3. Verify a **fresh incognito/private browser sign-in** (the automated health
   gate only checks unauthenticated redirects, not the callback token exchange).
4. Delete the old Entra client secret(s) using the `az ad app credential delete`
   commands printed by script 2, and clear `clientSecret` /
   `clientSecretExpiry` from `scripts/entra-app.local.json`.

If the fresh incognito sign-in fails before you delete the old secret(s), roll
back to client-secret mode with:

```powershell
./2-deploy-infra.ps1 -UseClientSecret -SkipBuild
./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -UseClientSecret
```

## Historical deployment lessons

These describe previously encountered mechanisms and fixes, not current
verification of any example environment.

- **Initial script failures:** early deployment runs exposed four script
  bugs (design review round 3, #1–4). They were fixed and the deployment
  rerun with `-SkipBuild`, reusing the already-built images.
- **Certificate issuance race:** `az containerapp hostname bind` stopped
  waiting before DigiCert issued the managed certificate. The hostname
  stayed `Disabled`, causing `ERR_CONNECTION_RESET` in browsers. Waiting
  for the certificate to become `Succeeded` and explicitly binding with
  `--certificate` fixed it (design review round 3, #5). Script 3 now waits
  and binds automatically; it can be rerun after a timeout.
- **Custom domain removed on redeploy:** when `infra/app.bicep` omitted
  the custom domain from ingress, a deployment removed the binding even
  though DNS and the managed certificate remained intact. Rerunning
  `./3-configure-custom-domain.ps1 -Force` restored the existing binding.
  The fix (design review round 6) declares the binding in Bicep; script 2
  resolves it from the live app before deploying, then checks the binding
  and TLS and exits non-zero on failure. Historical probes during a
  `-SkipBuild` redeploy found no interruption during the update; earlier
  cold-start timeouts after scale-to-zero were distinct from binding loss.
- **Health and authentication:** a healthy revision and successful Blob
  probes do not replace interactive sign-in, sharing and collaboration
  tests. Easy Auth can return a 200 login interstitial to browser-like
  requests; checking only the HTTP status can misclassify that response.

> Script 3 is needed for the **first** domain binding (it requests the
> managed certificate). Afterwards, script 2 preserves the existing binding
> on redeploy and fails if the domain or TLS is broken.

## Verification checklist (not yet run for your environment)

| Check | How to verify |
|---|---|
| TLS on custom domain | Certificate valid for your hostname; binding `SniEnabled` |
| Easy Auth enforced on `/` and `/api/v2/*` | Unauthenticated requests are blocked or redirected to sign-in, not served application data |
| Backend → Blob via managed identity | Healthy revision and successful storage health probes |
| Storage hardening | No shared keys or anonymous access; versioning, soft delete and lock enabled |
| Least-privilege identity | Registry pull role and container-scoped Blob role |
| Scale to zero | Observe 0 replicas after idle; allow for a cold start |
| Interactive Entra sign-in | Sign in and confirm the editor opens |
| Live collaboration | Share → Live collaboration; join from a second signed-in private window and edit both ways |
| Export-to-link | Close tabs, reopen the link and confirm the drawing loads; check blobs in `excalidraw` |
| My drawings and workspaces | Save, autosave, open elsewhere; create workspace, New drawing here, move (including drag), delete; **History** preview/restore/open-as-copy and **Recently deleted** restore; custom shape library sync across browsers; lazy raster thumbnails and List/Grid toggle |

### Quick health check

Use actual resource names from your deployment:

```powershell
$resourceGroup = '<resource-group>'
$appName = '<container-app>'
$customDomain = 'draw.example.com' # replace with your deployed hostname
az containerapp hostname list -g $resourceGroup -n $appName -o table # expect SniEnabled
az containerapp revision list -g $resourceGroup -n $appName --query "[].{rev:name,health:properties.healthState,replicas:properties.replicas}" -o table
(Invoke-WebRequest -Uri "https://$customDomain/api/v2/" -MaximumRedirection 0 -SkipHttpErrorCheck).StatusCode # unauthenticated CLI request: expect 401
```
