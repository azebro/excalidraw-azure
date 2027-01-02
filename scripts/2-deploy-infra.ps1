#Requires -Version 7.0
<#
.SYNOPSIS
  Deploys / updates the Excalidraw-on-ACA stack:
    1. infra/main.bicep  - RG, Log Analytics, ACA env, ACR, Storage, identity
    2. builds images     - web (Excalidraw SPA + nginx) and backend (Node)
    3. infra/app.bicep   - the Container App + Entra ID auth

.DESCRIPTION
  Run 1-register-entra-app.ps1 first. Idempotent: the name suffix and last
  image tag are persisted in scripts/deploy-output.local.json and reused on
  reruns. Use -NewDeployment to deliberately create a separate stack.

  Images are built in Azure with `az acr build` by default (no local Docker
  needed). Use -LocalDocker to build with a local Docker engine and push
  instead (e.g. if ACR Tasks are unavailable for your subscription type).

.PARAMETER SkipBuild
  Redeploy using the image tag/digests from the previous run (infra/config changes only).

.PARAMETER UsePrebuiltImages
  Pull prebuilt public GHCR images without provisioning an Azure Container Registry.

.PARAMETER ImageTag
  Pinned release tag (e.g. v1.0.0 or sha-...) for prebuilt GHCR images. ':latest' is rejected.

.PARAMETER WebImageDigest
  Immutable sha256:... digest for excalidraw-web (must be paired with -BackendImageDigest).

.PARAMETER BackendImageDigest
  Immutable sha256:... digest for excalidraw-backend (must be paired with -WebImageDigest).

.PARAMETER PrebuiltImagePrefix
  Registry path prefix for prebuilt images (default: ghcr.io/azebro).

.PARAMETER UseClientSecret
  Use legacy Entra client-secret Easy Auth instead of passwordless Federated
  Identity Credentials (MI-as-FIC). Pass -UseClientSecret:$false to migrate an
  existing secret-based deployment to FIC.
#>
param(
    [string]$SubscriptionId = "",
    [string]$Location = "uksouth",
    [string]$ResourceGroupName = "rg-excalidraw",
    [string]$CustomDomain = "",
    [string]$NameSuffix = "",
    [switch]$NewDeployment,
    [switch]$SkipBuild,
    [switch]$LocalDocker,
    [switch]$UsePrebuiltImages,
    [string]$ImageTag = "",
    [string]$WebImageDigest = "",
    [string]$BackendImageDigest = "",
    [string]$PrebuiltImagePrefix = "",
    [switch]$UseClientSecret
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")
$repoRoot = Split-Path -Parent $PSScriptRoot

$stateFile = Join-Path $PSScriptRoot "deploy-output.local.json"
$state = if ($NewDeployment) { $null } else { Read-LocalJson $stateFile }

# Deployment identity: values from an existing deployment win over defaults.
# Explicitly passing a DIFFERENT value is rejected (it would create a second,
# colliding stack) unless -NewDeployment is used.
$identityParams = [ordered]@{
    SubscriptionId    = 'subscriptionId'
    Location          = 'location'
    ResourceGroupName = 'resourceGroupName'
    NameSuffix        = 'nameSuffix'
}
foreach ($param in $identityParams.Keys) {
    $saved = if ($state) { $state.($identityParams[$param]) } else { $null }
    if (-not $saved) { continue }
    if ($PSBoundParameters.ContainsKey($param) -and $PSBoundParameters[$param] -ne $saved) {
        throw "-$param '$($PSBoundParameters[$param])' differs from the existing deployment ('$saved') recorded in $stateFile. Use -NewDeployment for a separate stack, or move that file aside deliberately."
    }
    Set-Variable -Name $param -Value $saved
}

$imageConfig = Resolve-ImageDeploymentConfig `
    -UsePrebuiltImages:$UsePrebuiltImages `
    -ImageTag $ImageTag `
    -WebImageDigest $WebImageDigest `
    -BackendImageDigest $BackendImageDigest `
    -PrebuiltImagePrefix $PrebuiltImagePrefix `
    -LocalDocker:$LocalDocker `
    -SkipBuild:$SkipBuild `
    -SavedState $state `
    -BoundParams $PSBoundParameters

if ([string]::IsNullOrWhiteSpace($SubscriptionId)) {
    throw "Specify -SubscriptionId for a first or -NewDeployment run. Reruns restore it from $stateFile."
}

$entra = Read-LocalJson (Join-Path $PSScriptRoot "entra-app.local.json")
if (-not $entra) { throw "Missing scripts/entra-app.local.json - run ./1-register-entra-app.ps1 first." }
$authConfig = Resolve-EntraAuthMode `
    -UseClientSecret:$UseClientSecret `
    -EntraState $entra `
    -DeployState $state `
    -BoundParams $PSBoundParameters
if ($authConfig.authMode -ceq 'clientSecret' -and [string]::IsNullOrWhiteSpace($entra.clientSecret)) {
    throw "scripts/entra-app.local.json has no clientSecret for clientSecret auth mode. Run ./1-register-entra-app.ps1 -SubscriptionId <id> -UseClientSecret (or omit -UseClientSecret for passwordless FIC)."
}
$targetAuthSecretName = if ($authConfig.useFederatedIdentityCredential) {
    'override-use-mi-fic-assertion-client-id'
} else {
    'entra-client-secret'
}
$CustomDomain = Resolve-CustomDomainConfig `
    -CustomDomain $CustomDomain `
    -SavedDomain $(if ($state) { $state.customDomain } else { '' }) `
    -EntraDomain $entra.customDomain `
    -HasBoundCustomDomain $PSBoundParameters.ContainsKey('CustomDomain')

$account = Set-TargetSubscription -SubscriptionId $SubscriptionId
if ($entra.tenantId -ne $account.tenantId) {
    throw "Entra app is in tenant $($entra.tenantId) but subscription is in $($account.tenantId)."
}

if (-not $NameSuffix) {
    $NameSuffix = -join (1..6 | ForEach-Object { 'abcdefghijkmnpqrstuvwxyz23456789'[[System.Security.Cryptography.RandomNumberGenerator]::GetInt32(32)] })
    Write-Host "New deployment - generated nameSuffix: $NameSuffix" -ForegroundColor Yellow
} else {
    $domainLabel = if ($CustomDomain) { $CustomDomain } else { '(default ACA hostname)' }
    Write-Host "Existing deployment: suffix=$NameSuffix rg=$ResourceGroupName location=$Location domain=$domainLabel" -ForegroundColor Cyan
}

# Only persist a newly upgraded customDomain after Stage 3 succeeds, so a
# failed/typo'd upgrade doesn't get locked into deploy-output.local.json.
$savedDomainForState = if ($state -and -not [string]::IsNullOrWhiteSpace($state.customDomain)) {
    "$($state.customDomain)"
} elseif (-not $state) {
    $CustomDomain
} else {
    ''
}
function Save-State([hashtable]$extra) {
    $s = [ordered]@{
        subscriptionId    = $SubscriptionId
        location          = $Location
        resourceGroupName = $ResourceGroupName
        nameSuffix        = $NameSuffix
        customDomain      = $savedDomainForState
    }
    if ($state) { foreach ($p in $state.PSObject.Properties) { if (-not $s.Contains($p.Name)) { $s[$p.Name] = $p.Value } } }
    foreach ($k in $extra.Keys) { $s[$k] = $extra[$k] }
    Write-LocalJson -Path $stateFile -Object $s
    $script:state = [pscustomobject]$s
}
# Persist identity and image mode up-front so a failed run is resumed, not
# duplicated or misclassified as ACR. Only seed prebuiltImagePrefix on a first
# deploy so a typo'd upgrade prefix isn't cached before Stage 3 succeeds.
$initialExtra = @{ imageSource = $imageConfig.imageSource }
if ($imageConfig.imageSource -eq 'prebuilt' -and (-not $state -or [string]::IsNullOrWhiteSpace($state.prebuiltImagePrefix))) {
    $initialExtra.prebuiltImagePrefix = $imageConfig.prebuiltImagePrefix
}
Save-State $initialExtra

# --- Stage 1: foundation -------------------------------------------------------
Write-Host "`n[1/3] Deploying foundation (infra/main.bicep, deployRegistry=$($imageConfig.deployRegistry))..." -ForegroundColor Cyan
$deployRegistryStr = if ($imageConfig.deployRegistry) { 'true' } else { 'false' }
$found = Invoke-Az deployment sub create `
    --name "excalidraw-foundation-$NameSuffix" `
    --location $Location `
    --template-file (Join-Path $repoRoot "infra" "main.bicep") `
    --parameters location=$Location resourceGroupName=$ResourceGroupName nameSuffix=$NameSuffix deployRegistry=$deployRegistryStr `
    -o json | ConvertFrom-Json
$f = $found.properties.outputs
Save-State @{
    resourceGroupName   = $f.resourceGroupName.value
    registryName        = $f.registryName.value
    storageAccountName  = $f.storageAccountName.value
    containerAppName    = $f.containerAppName.value
}

$cloud = Invoke-Az cloud show --query "{name:name,loginEndpoint:endpoints.activeDirectory,armEndpoint:endpoints.resourceManager}" -o json | ConvertFrom-Json
$armEndpoint = "$($cloud.armEndpoint)".TrimEnd('/')

# Configure Entra Federated Identity Credential immediately after Stage 1
# (before Stage 2 image builds) to fail fast on missing Entra permissions and
# allow propagation time before the Container App starts.
if ($authConfig.useFederatedIdentityCredential) {
    Write-Host "`nEnsuring Entra Federated Identity Credential (MI-as-FIC)..." -ForegroundColor Cyan
    $ficSpec = Resolve-FederatedCredentialSpec `
        -NameSuffix $NameSuffix `
        -TenantId $entra.tenantId `
        -IdentityPrincipalId $f.identityPrincipalId.value `
        -CloudName $cloud.name `
        -LoginEndpoint $cloud.loginEndpoint

    $ficListRaw = (Invoke-Az ad app federated-credential list --id $entra.appId -o json) | Out-String
    if ($ficListRaw.Trim() -notmatch '^\[') {
        throw "Unexpected 'az ad app federated-credential list' output (expected a JSON array): '$($ficListRaw.Trim())'"
    }
    $existingFics = @($ficListRaw | ConvertFrom-Json)
    $ficPlan = Get-FederatedCredentialAction -Spec $ficSpec -ExistingCredentials $existingFics

    if ($ficPlan.action -ceq 'noop') {
        Write-Host "  FIC '$($ficPlan.existingName)' already matches UAMI principalId $($ficSpec.subject)." -ForegroundColor DarkGray
    } else {
        $ficFile = Join-Path ([System.IO.Path]::GetTempPath()) "excalidraw-fic-$([guid]::NewGuid()).json"
        Write-LocalJson -Path $ficFile -Object $ficPlan.payload
        try {
            if ($ficPlan.action -ceq 'create') {
                Write-Host "  Creating FIC '$($ficSpec.name)' (issuer=$($ficSpec.issuer), subject=$($ficSpec.subject))..." -ForegroundColor Cyan
                $ficRes = Invoke-AzWithOutput ad app federated-credential create --id $entra.appId --parameters $ficFile
            } else {
                Write-Host "  Updating FIC '$($ficPlan.existingName)' (id=$($ficPlan.targetId))..." -ForegroundColor Cyan
                $ficRes = Invoke-AzWithOutput ad app federated-credential update --id $entra.appId --federated-credential-id $ficPlan.targetId --parameters $ficFile
            }
            if ($ficRes.exitCode -ne 0) {
                throw (Format-FederatedCredentialError -Action $ficPlan.action -AppId $entra.appId -RawError $ficRes.output)
            }
        } finally {
            Remove-Item -LiteralPath $ficFile -Force -ErrorAction SilentlyContinue
        }

        # Read back with short retries to allow Microsoft Graph replication.
        $verifyPlan = $null
        for ($attempt = 1; $attempt -le 5; $attempt++) {
            $verifyRaw = (Invoke-Az ad app federated-credential list --id $entra.appId -o json) | Out-String
            if ($verifyRaw.Trim() -notmatch '^\[') {
                throw "Unexpected FIC read-back output (expected a JSON array): '$($verifyRaw.Trim())'"
            }
            $verifyPlan = Get-FederatedCredentialAction -Spec $ficSpec -ExistingCredentials @($verifyRaw | ConvertFrom-Json)
            if ($verifyPlan.action -ceq 'noop') { break }
            if ($attempt -lt 5) { Start-Sleep -Seconds 2 }
        }
        if ($verifyPlan.action -cne 'noop') {
            throw "Entra FIC read-back did not match the desired spec after 5 attempts (action='$($verifyPlan.action)')."
        }
        Write-Host "  FIC verified." -ForegroundColor DarkGray
    }
}

# --- Stage 2: images -----------------------------------------------------------
$registry = $f.registryName.value
$loginServer = $f.registryLoginServer.value
$tag = ''
if ($imageConfig.imageSource -eq 'prebuilt') {
    $webImage = $imageConfig.webImage
    $backendImage = $imageConfig.backendImage
    $loginServer = ''
    Write-Host "`n[2/3] Skipping ACR build; using prebuilt GHCR images:" -ForegroundColor Yellow
    Write-Host "  web:     $webImage" -ForegroundColor DarkGray
    Write-Host "  backend: $backendImage" -ForegroundColor DarkGray
} elseif ($SkipBuild) {
    if (-not $state.imageTag) { throw "-SkipBuild requested but no previous imageTag in $stateFile." }
    $tag = $state.imageTag
    foreach ($repo in 'excalidraw-web', 'excalidraw-backend') {
        & az acr repository show --name $registry --image "${repo}:$tag" -o none 2>$null
        if ($LASTEXITCODE -ne 0) { throw "-SkipBuild: image ${repo}:$tag not found in registry $registry. Run without -SkipBuild." }
    }
    $webImage = "$loginServer/excalidraw-web:$tag"
    $backendImage = "$loginServer/excalidraw-backend:$tag"
    Write-Host "`n[2/3] Skipping build, reusing verified tag $tag" -ForegroundColor Yellow
} else {
    $sha = (& git -C $repoRoot rev-parse --short HEAD 2>$null)
    $tag = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss') + ($(if ($sha) { "-$sha" } else { "" }))
    Write-Host "`n[2/3] Building images with tag $tag ..." -ForegroundColor Cyan
    $images = @(
        @{ name = 'excalidraw-backend'; context = Join-Path $repoRoot 'backend' },
        @{ name = 'excalidraw-web'; context = Join-Path $repoRoot 'web' }  # ~5-10 min
    )
    if ($LocalDocker) {
        Invoke-Az acr login --name $registry | Out-Null
    }
    foreach ($img in $images) {
        $ref = "$loginServer/$($img.name):$tag"
        Write-Host "  -> $ref" -ForegroundColor Cyan
        if ($LocalDocker) {
            & docker build --platform linux/amd64 -t $ref $img.context
            if ($LASTEXITCODE -ne 0) { throw "docker build failed for $($img.name)" }
            & docker push $ref
            if ($LASTEXITCODE -ne 0) { throw "docker push failed for $($img.name)" }
        } else {
            Invoke-AcrBuild -Registry $registry -Image "$($img.name):$tag" -Context $img.context `
                -LogDir (Join-Path $PSScriptRoot 'logs')
        }
    }
    $webImage = "$loginServer/excalidraw-web:$tag"
    $backendImage = "$loginServer/excalidraw-backend:$tag"
    Save-State @{ imageTag = $tag; webImageDigest = ''; backendImageDigest = '' }
}

# --- Stage 3: Container App ----------------------------------------------------
Write-Host "`n[3/3] Deploying Container App (infra/app.bicep)..." -ForegroundColor Cyan
$rg = $f.resourceGroupName.value
$appName = $f.containerAppName.value
$envId = $f.environmentId.value
$envName = ($envId.TrimEnd('/') -split '/')[-1]

# Keep the custom domain bound: app.bicep replaces ingress.customDomains on
# every deployment. Always check the live app (even when $CustomDomain is empty)
# so a manually bound domain is never silently unbound.
$appRaw = (Invoke-Az containerapp list -g $rg `
    --query "[?name=='$appName'] | [0].{name: name, domains: properties.configuration.ingress.customDomains}" `
    -o json) | Out-String
if ([string]::IsNullOrWhiteSpace($appRaw)) { throw "az containerapp list returned no output; not redeploying without knowing the custom domain binding." }
$appState = $appRaw | ConvertFrom-Json  # JSON null = the app doesn't exist yet
if ($appState -and $appState.name -ne $appName) { throw "Unexpected az containerapp list output: $appRaw" }
$certs = @()
if ($CustomDomain) {
    # --managed-certificates-only prints a preview warning on stderr; discard it.
    $certRaw = (& az containerapp env certificate list -g $rg -n $envName --managed-certificates-only -o json 2>$null) | Out-String
    if ($LASTEXITCODE -ne 0) { throw "az containerapp env certificate list failed; not redeploying without knowing the custom domain certificate." }
    if ($certRaw.Trim() -notmatch '^\[') { throw "Unexpected az containerapp env certificate list output (expected a JSON array): '$($certRaw.Trim())'" }
    $certs = @($certRaw | ConvertFrom-Json)
}
$binding = Resolve-CustomDomainBinding -Domain $CustomDomain -EnvironmentId $envId `
    -CurrentDomains $(if ($appState) { @($appState.domains) } else { $null }) `
    -ManagedCertificates $certs
if ($binding.certificateId) {
    Write-Host "Keeping $($binding.name) bound to certificate $(($binding.certificateId -split '/')[-1]) (SNI)" -ForegroundColor DarkGray
} elseif ($binding.name) {
    Write-Host "Keeping hostname $($binding.name) (certificate not issued yet; run 3-configure-custom-domain.ps1)" -ForegroundColor Yellow
}
# Zero-downtime auth-mode switch: app.bicep deploys containerApp (and replaces
# configuration.secrets) BEFORE updating child authConfig/current. If an
# existing app currently references a different secret name, pre-add the target
# secret while keeping the active secret intact, switch authConfig/current via
# PUT (preserving all other fields), and then let app.bicep prune the old secret.
$authArmUrl = "$armEndpoint/subscriptions/$SubscriptionId/resourceGroups/$rg/providers/Microsoft.App/containerApps/$appName/authConfigs/current?api-version=2025-07-01"
if ($appState) {
    $liveAuthRes = Invoke-AzRestWithOutput --only-show-errors --method GET --url $authArmUrl -o json
    $liveAuth = $null
    if ($liveAuthRes.exitCode -ne 0) {
        if (Test-ArmNotFoundError $liveAuthRes.output) {
            Write-Host "  No existing authConfig found on $appName; proceeding straight to app.bicep." -ForegroundColor DarkGray
        } else {
            throw "Failed to read live authConfig for ${appName}: $($liveAuthRes.output)"
        }
    } elseif ([string]::IsNullOrWhiteSpace($liveAuthRes.output)) {
        throw 'Empty authConfig response; not redeploying without knowing the active secret reference.'
    } else {
        $liveAuth = $liveAuthRes.output | ConvertFrom-Json
    }

    $aadReg = Get-AuthConfigRegistration -AuthConfig $liveAuth
    $liveSecretName = if ($aadReg -and $aadReg.PSObject.Properties['clientSecretSettingName']) {
        "$($aadReg.clientSecretSettingName)"
    } else { '' }
    if ($liveSecretName -and $liveSecretName -cne $targetAuthSecretName) {
        Write-Host "Transitioning live Easy Auth secret reference '$liveSecretName' -> '$targetAuthSecretName' without downtime..." -ForegroundColor Yellow
        if ($authConfig.useFederatedIdentityCredential) {
            # Non-secret UAMI clientId: adds the new secret while keeping the active secret intact.
            Invoke-Az containerapp secret set -g $rg -n $appName --secrets "$targetAuthSecretName=$($f.identityClientId.value)" | Out-Null
        } else {
            if ($liveSecretName -cne 'override-use-mi-fic-assertion-client-id') {
                throw "Refusing to replace Container App secrets during rollback while active authConfig references unexpected secret '$liveSecretName'."
            }
            # Switching back to clientSecret: pass via temp mode-600 JSON PATCH (never argv).
            $appArmUrl = "$armEndpoint/subscriptions/$SubscriptionId/resourceGroups/$rg/providers/Microsoft.App/containerApps/$appName`?api-version=2025-07-01"
            $secretPatchFile = Join-Path ([System.IO.Path]::GetTempPath()) "excalidraw-secret-patch-$([guid]::NewGuid()).json"
            Write-LocalJson -Path $secretPatchFile -Object ([ordered]@{
                properties = [ordered]@{
                    configuration = [ordered]@{
                        secrets = @(
                            [ordered]@{ name = 'override-use-mi-fic-assertion-client-id'; value = $f.identityClientId.value }
                            [ordered]@{ name = 'entra-client-secret'; value = $entra.clientSecret }
                        )
                    }
                }
            })
            try {
                Invoke-Az rest --method PATCH --url $appArmUrl --headers "Content-Type=application/json" --body "@$secretPatchFile" | Out-Null
            } finally {
                Remove-Item -LiteralPath $secretPatchFile -Force -ErrorAction SilentlyContinue
            }
            # ARM PATCH on containerApps is async (202); wait for completion before switching authConfig.
            $provState = ''
            for ($poll = 0; $poll -lt 60; $poll++) {
                $pollApp = Invoke-Az rest --method GET --url $appArmUrl -o json | ConvertFrom-Json
                $pollProps = if ($pollApp -and $pollApp.PSObject.Properties['properties']) { $pollApp.properties } else { $null }
                $provState = if ($pollProps -and $pollProps.PSObject.Properties['provisioningState'] -and $null -ne $pollProps.provisioningState) { "$($pollProps.provisioningState)" } else { '' }
                if ($provState -and $provState -cne 'InProgress') { break }
                Start-Sleep -Seconds 3
            }
            if ($provState -cne 'Succeeded') {
                throw "Container App secret PATCH did not reach provisioningState 'Succeeded' before authConfig switch (last state: '$provState')."
            }
        }
        $aadReg.clientSecretSettingName = $targetAuthSecretName
        $authPutFile = Join-Path ([System.IO.Path]::GetTempPath()) "excalidraw-auth-put-$([guid]::NewGuid()).json"
        Write-LocalJson -Path $authPutFile -Object ([ordered]@{ properties = $liveAuth.properties })
        try {
            Invoke-Az rest --method PUT --url $authArmUrl --headers "Content-Type=application/json" --body "@$authPutFile" | Out-Null
        } finally {
            Remove-Item -LiteralPath $authPutFile -Force -ErrorAction SilentlyContinue
        }
    }
}

# The Entra client secret (when in legacy clientSecret mode) goes via a temp
# user-only parameters file, not argv.
$paramsFile = Join-Path ([System.IO.Path]::GetTempPath()) "excalidraw-app-$([guid]::NewGuid()).json"
Write-LocalJson -Path $paramsFile -Object ([ordered]@{
    '$schema'      = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'
    contentVersion = '1.0.0.0'
    parameters     = [ordered]@{
        location                        = @{ value = $Location }
        containerAppName                = @{ value = $f.containerAppName.value }
        environmentId                   = @{ value = $f.environmentId.value }
        registryLoginServer             = @{ value = $loginServer }
        identityId                      = @{ value = $f.identityId.value }
        identityClientId                = @{ value = $f.identityClientId.value }
        storageBlobEndpoint             = @{ value = $f.storageBlobEndpoint.value }
        storageContainerName            = @{ value = $f.storageContainerName.value }
        webImage                        = @{ value = $webImage }
        backendImage                    = @{ value = $backendImage }
        entraTenantId                   = @{ value = $entra.tenantId }
        entraClientId                   = @{ value = $entra.appId }
        useFederatedIdentityCredential  = @{ value = $authConfig.useFederatedIdentityCredential }
        entraClientSecret               = @{ value = $(if ($authConfig.useFederatedIdentityCredential) { '' } else { $entra.clientSecret }) }
        customDomainName                = @{ value = $binding.name }
        customDomainCertificateId       = @{ value = $binding.certificateId }
    }
})
try {
    $app = Invoke-Az deployment group create `
        --name "excalidraw-app-$NameSuffix" `
        --resource-group $rg `
        --template-file (Join-Path $repoRoot "infra" "app.bicep") `
        --parameters "@$paramsFile" `
        -o json | ConvertFrom-Json
} finally {
    Remove-Item $paramsFile -Force -ErrorAction SilentlyContinue
}
$a = $app.properties.outputs
$savedDomainForState = $CustomDomain
$stage3State = @{
    customDomain               = $CustomDomain
    authMode                   = $authConfig.authMode
    defaultFqdn                = $a.defaultFqdn.value
    customDomainVerificationId = $a.customDomainVerificationId.value
    latestRevisionName         = $a.latestRevisionName.value
}
if ($imageConfig.imageSource -eq 'prebuilt') {
    $stage3State.prebuiltImagePrefix = $imageConfig.prebuiltImagePrefix
    $stage3State.imageTag = $imageConfig.imageTag
    $stage3State.webImageDigest = $imageConfig.webImageDigest
    $stage3State.backendImageDigest = $imageConfig.backendImageDigest
}
Save-State $stage3State

# --- Allow sign-in on the default hostname too ---------------------------------
# Lets you sign in via https://<app>.<env>.azurecontainerapps.io before (or
# without) the custom domain. Merged into the existing redirect URIs. Also
# read passwordCredentials in the same Graph call for post-migration hints.
$defaultCallback = "https://$($a.defaultFqdn.value)/.auth/login/aad/callback"
$appInfo = Invoke-Az ad app show --id $entra.appId --query "{redirectUris:web.redirectUris,passwordCredentials:passwordCredentials}" -o json | ConvertFrom-Json
$uris = @($appInfo.redirectUris | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($uris -notcontains $defaultCallback) {
    Write-Host "Registering $defaultCallback on the Entra app..." -ForegroundColor Cyan
    Invoke-Az ad app update --id $entra.appId --web-redirect-uris @($uris + $defaultCallback) | Out-Null
}

# --- Health gate ---------------------------------------------------------------
# ARM success doesn't prove the revision runs. Wake it (min replicas = 0) and
# wait for the revision to report Healthy. The backend's startup/readiness
# probes call Blob Storage with the managed identity, so Healthy == storage
# reachable. Also assert Easy Auth is enforcing: API calls without a session
# must get 401, and the page must be a 302 or Easy Auth's login interstitial
# (a 200 page that preserves the #fragment, used because
# preserveUrlFragmentsForLogins is on) - never the app itself.
$rev = $a.latestRevisionName.value
$base = "https://$($a.defaultFqdn.value)"
Write-Host "`nVerifying revision $rev (cold start + probes, up to ~5 min)..." -ForegroundColor Cyan
$healthy = $false
$deadline = (Get-Date).AddMinutes(5)
# Protected = Easy Auth answered instead of the app: 302/401/403, or its
# 200 login interstitial (browser-like clients) that calls /oauth2/v2.0/authorize.
function Test-LoginResponse($r) {
    $code = [int]$r.StatusCode
    return $code -in 302, 401, 403 -or ($code -eq 200 -and "$($r.Content)" -match '/oauth2/v2\.0/authorize')
}
while ((Get-Date) -lt $deadline) {
    $pageCode = 0; $apiCode = 0; $pageOk = $false; $apiOk = $false
    try {
        $page = Invoke-WebRequest -Uri "$base/" -MaximumRedirection 0 -SkipHttpErrorCheck -TimeoutSec 60
        $api = Invoke-WebRequest -Uri "$base/api/v2/health" -MaximumRedirection 0 -SkipHttpErrorCheck -TimeoutSec 60
        $pageCode = [int]$page.StatusCode; $apiCode = [int]$api.StatusCode
        $pageOk = Test-LoginResponse $page; $apiOk = Test-LoginResponse $api
    } catch { }
    $s = & az containerapp revision show -g $rg -n $appName --revision $rev `
        --query "{health:properties.healthState, running:properties.runningState}" -o json 2>$null | ConvertFrom-Json
    Write-Host ("  page={0}{1} api={2}{3} health={4} running={5}" -f $pageCode, $(if ($pageOk) { '(login)' } else { '' }),
        $apiCode, $(if ($apiOk) { '(login)' } else { '' }), $s.health, $s.running)
    if ($s.health -eq 'Healthy' -and $pageOk -and $apiOk) { $healthy = $true; break }
    if (($pageCode -eq 200 -and -not $pageOk) -or ($apiCode -eq 200 -and -not $apiOk)) {
        Write-Warning "The app answered WITHOUT sign-in - Easy Auth is not enforcing. Check: az containerapp auth show -g $rg -n $appName"
        break
    }
    if ($s.running -eq 'Failed') { break }
    Start-Sleep -Seconds 15
}
Save-State @{ lastHealthCheck = $(if ($healthy) { 'Healthy' } else { 'NOT healthy' }) }

# The health gate above uses the default hostname; also prove the custom
# domain survived the deployment.
$domainOk = $true
if ($binding.name) {
    Write-Host "`nVerifying custom domain $($binding.name)..." -ForegroundColor Cyan
    $bound = Invoke-Az containerapp show -g $rg -n $appName `
        --query "properties.configuration.ingress.customDomains[?name=='$($binding.name)'] | [0]" -o json | ConvertFrom-Json
    if ($binding.certificateId) {
        if (-not $bound -or $bound.bindingType -ne 'SniEnabled' -or $bound.certificateId -ne $binding.certificateId) {
            Write-Warning "$($binding.name) is not bound to its certificate after the deployment."
            $domainOk = $false
        } elseif (-not (Test-DomainTls -Domain $binding.name)) {
            Write-Warning "TLS on https://$($binding.name) is failing after the deployment."
            $domainOk = $false
        }
    } elseif (-not $bound) {
        Write-Warning "Hostname $($binding.name) is missing after the deployment."
        $domainOk = $false
    } elseif ($bound.bindingType -ne 'SniEnabled') {
        # The certificate may have been issued while this deployment ran
        # (e.g. script 3 bound it meanwhile and was overwritten).
        $issued = & az containerapp env certificate list -g $rg -n $envName --managed-certificates-only `
            --query "[?properties.provisioningState=='Succeeded'].properties.subjectName" -o json 2>$null | Out-String | ConvertFrom-Json
        if (@($issued) -icontains $binding.name) {
            Write-Warning "The certificate for $($binding.name) is issued but the hostname isn't bound to it."
            $domainOk = $false
        }
    }
    if (-not $domainOk) {
        Write-Warning "Restore it with: ./3-configure-custom-domain.ps1 -Force"
    }
}
Save-State @{ lastCustomDomainCheck = $(if (-not $CustomDomain) { 'Not configured' } elseif (-not $binding.name) { 'Not bound yet' } elseif (-not $domainOk) { 'FAILED' } elseif ($binding.certificateId) { 'OK' } else { 'Certificate pending' }) }

# Verify post-deploy authConfig, secret pruning, and managed identity attachment.
$postAuth = Invoke-Az rest --method GET --url $authArmUrl -o json | ConvertFrom-Json
$postReg = Get-AuthConfigRegistration -AuthConfig $postAuth
$postSecretName = if ($postReg -and $postReg.PSObject.Properties['clientSecretSettingName']) { "$($postReg.clientSecretSettingName)" } else { '' }
if ($postSecretName -cne $targetAuthSecretName) {
    throw "Post-deploy authConfig clientSecretSettingName is '$postSecretName', expected '$targetAuthSecretName'."
}
$postApp = Invoke-Az containerapp show -g $rg -n $appName --query "{uami:identity.userAssignedIdentities,secretNames:properties.configuration.secrets[].name}" -o json | ConvertFrom-Json
$postIdentity = $postApp.uami
if (-not $postIdentity -or -not ($postIdentity.PSObject.Properties.Name | Where-Object { $_ -ieq $f.identityId.value })) {
    throw "Post-deploy check failed: user-assigned identity '$($f.identityId.value)' is not attached to $appName."
}
$postSecretNames = @($postApp.secretNames | Where-Object { $_ })
$inactiveAuthSecretName = if ($authConfig.useFederatedIdentityCredential) { 'entra-client-secret' } else { 'override-use-mi-fic-assertion-client-id' }
if ($postSecretNames -cnotcontains $targetAuthSecretName) {
    throw "Post-deploy check failed: expected secret '$targetAuthSecretName' missing from $appName."
}
if ($postSecretNames -ccontains $inactiveAuthSecretName) {
    throw "Post-deploy check failed: inactive auth secret '$inactiveAuthSecretName' was not pruned from $appName."
}

if ($healthy) {
    Write-Host "`nDeployment complete and healthy (Easy Auth enforcing sign-in, authMode=$($authConfig.authMode), storage reachable)." -ForegroundColor Green
} else {
    Write-Warning "Revision $rev did not become healthy. Inspect with:`n  az containerapp logs show -g $rg -n $appName --type system --tail 50`n  az containerapp logs show -g $rg -n $appName --container backend --tail 100`n  az containerapp revision show -g $rg -n $appName --revision $rev"
}
if ($authConfig.useFederatedIdentityCredential) {
    Write-Host "Verify a fresh incognito/private browser sign-in to confirm MI-as-FIC token exchange (the automated health gate cannot exercise /.auth/login/aad/callback)." -ForegroundColor Cyan
    $legacyPassCreds = if ($appInfo -and $appInfo.PSObject.Properties['passwordCredentials']) { @($appInfo.passwordCredentials | Where-Object { $_ }) } else { @() }
    $hasLocalSecret = -not [string]::IsNullOrWhiteSpace("$($entra.clientSecret)")
    if ($legacyPassCreds.Count -gt 0 -or $hasLocalSecret) {
        Write-Host ""
        foreach ($line in (Format-LegacySecretCleanupHints -AppId $entra.appId -PasswordCredentials $legacyPassCreds -HasLocalSecret $hasLocalSecret)) {
            Write-Host $line -ForegroundColor Yellow
        }
    }
}
Write-Host "Resource group:   $rg"
Write-Host "Container App:    $appName  (revision $rev)"
Write-Host "Default hostname: https://$($a.defaultFqdn.value)"
Write-Host "Web image:        $webImage"
Write-Host "Backend image:    $backendImage"
Write-Host "Drawings stored:  $($f.storageBlobEndpoint.value)$($f.storageContainerName.value)"
if (-not $CustomDomain) {
    Write-Host "`nNo custom domain configured - browse to https://$($a.defaultFqdn.value) and sign in with Entra ID." -ForegroundColor Green
    Write-Host "To add a custom domain later:" -ForegroundColor DarkGray
    Write-Host "  ./1-register-entra-app.ps1 -SubscriptionId '$SubscriptionId' -CustomDomain '<your-domain>'" -ForegroundColor DarkGray
    Write-Host "  ./2-deploy-infra.ps1 -CustomDomain '<your-domain>' -SkipBuild" -ForegroundColor DarkGray
    Write-Host "  ./3-configure-custom-domain.ps1" -ForegroundColor DarkGray
} elseif (-not $binding.certificateId) {
    $sub = ($CustomDomain -split '\.')[0]
    Write-Host "`nIf not done yet, add these DNS records at your DNS provider, then run ./3-configure-custom-domain.ps1 :" -ForegroundColor Yellow
    Write-Host "  CNAME  $sub        ->  $($a.defaultFqdn.value)"
    Write-Host "  TXT    asuid.$sub  ->  $($a.customDomainVerificationId.value)"
} else {
    Write-Host "Custom domain:    https://$($binding.name) $(if ($domainOk) { '(TLS OK)' } else { '(FAILED - see above)' })"
}
if (-not $healthy -or -not $domainOk) { exit 1 } else { exit 0 }
