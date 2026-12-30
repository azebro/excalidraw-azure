#Requires -Version 7.0
<#
.SYNOPSIS
  Creates (or reuses) the Entra ID app registration used by Azure Container
  Apps' built-in authentication (Easy Auth) for the Excalidraw deployment.

.DESCRIPTION
  Run this BEFORE 2-deploy-infra.ps1. Idempotent:
   - The app is created in the tenant that owns -SubscriptionId.
   - The appId is persisted in scripts/entra-app.local.json and reused on
     reruns (never picked by a fuzzy display-name match).
   - Redirect URIs are merged, not replaced.
   - A client secret is only created on first run or with -RotateSecret,
     and is APPENDED (existing secrets keep working until you remove them).
   - The enterprise app is set to "assignment required" and the signed-in
     user is assigned, so only explicitly assigned users can sign in.

  Requires Entra rights to create app registrations in that tenant
  (Application Administrator / Cloud Application Administrator, or the
  tenant default "users can register applications" setting).

.PARAMETER RotateSecret
  Append a fresh client secret (use for yearly rotation, then redeploy).

.PARAMETER AdditionalUsers
  UPNs / object IDs of extra users to allow (they must exist in the tenant,
  e.g. as invited guests).
#>
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$SubscriptionId,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$CustomDomain,
    [string]$DisplayName = "",
    [int]$SecretYears = 1,
    [switch]$RotateSecret,
    [string[]]$AdditionalUsers = @()
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

if (-not $DisplayName) { $DisplayName = "Excalidraw ($CustomDomain)" }

$account = Set-TargetSubscription -SubscriptionId $SubscriptionId
$localFile = Join-Path $PSScriptRoot "entra-app.local.json"
$state = Read-LocalJson $localFile
$redirectUri = "https://$CustomDomain/.auth/login/aad/callback"

if ($state -and $state.tenantId -ne $account.tenantId) {
    throw "entra-app.local.json belongs to tenant $($state.tenantId) but subscription is in $($account.tenantId). Move/delete the file deliberately before continuing."
}

# --- Resolve the app registration ------------------------------------------------
$appId = $state.appId
if (-not $appId) {
    $escapedDisplayName = $DisplayName -replace "'", "''"
    $found = Invoke-Az ad app list --filter "displayName eq '$escapedDisplayName'" -o json | ConvertFrom-Json
    if ($found.Count -gt 1) {
        throw "Multiple app registrations named '$DisplayName' exist. Put the intended appId in $localFile or use a unique -DisplayName."
    }
    if ($found.Count -eq 1) {
        $appId = $found[0].appId
        Write-Host "Reusing existing app registration '$DisplayName' (appId=$appId)." -ForegroundColor Yellow
    }
}

if (-not $appId) {
    Write-Host "Creating app registration '$DisplayName'..." -ForegroundColor Cyan
    $app = Invoke-Az ad app create `
        --display-name $DisplayName `
        --sign-in-audience AzureADMyOrg `
        --web-redirect-uris $redirectUri `
        --enable-id-token-issuance true `
        -o json | ConvertFrom-Json
    $appId = $app.appId
} else {
    $app = Invoke-Az ad app show --id $appId -o json | ConvertFrom-Json
    $uris = @($app.web.redirectUris) + $redirectUri | Where-Object { $_ } | Select-Object -Unique
    Write-Host "Ensuring redirect URIs and ID-token issuance on appId=$appId..." -ForegroundColor Cyan
    Invoke-Az ad app update --id $appId --web-redirect-uris @uris --enable-id-token-issuance true | Out-Null
}

# --- Service principal + assignment-required ------------------------------------
$sp = & az ad sp show --id $appId -o json 2>$null | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $sp) {
    Write-Host "Creating service principal..." -ForegroundColor Cyan
    $sp = Invoke-Az ad sp create --id $appId -o json | ConvertFrom-Json
}
Invoke-Az ad sp update --id $sp.id --set appRoleAssignmentRequired=true | Out-Null

$principals = @((Invoke-Az ad signed-in-user show --query id -o tsv))
foreach ($u in $AdditionalUsers) {
    $principals += (Invoke-Az ad user show --id $u --query id -o tsv)
}
$existing = Invoke-Az rest --method GET `
    --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($sp.id)/appRoleAssignedTo" -o json | ConvertFrom-Json
foreach ($principalId in ($principals | Select-Object -Unique)) {
    if ($existing.value.principalId -contains $principalId) { continue }
    Write-Host "Assigning principal $principalId to the app..." -ForegroundColor Cyan
    $body = @{ principalId = $principalId; resourceId = $sp.id; appRoleId = '00000000-0000-0000-0000-000000000000' } | ConvertTo-Json -Compress
    $bodyFile = New-TemporaryFile
    Set-Content -Path $bodyFile -Value $body -Encoding utf8
    try {
        Invoke-Az rest --method POST `
            --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($sp.id)/appRoleAssignedTo" `
            --headers "Content-Type=application/json" --body "@$bodyFile" | Out-Null
    } finally { Remove-Item $bodyFile -Force }
}

# --- Client secret -----------------------------------------------------------------
$secret = $state.clientSecret
$secretExpiry = $state.clientSecretExpiry
if (-not $secret -or $RotateSecret) {
    Write-Host "Appending a new client secret (valid $SecretYears year(s))..." -ForegroundColor Cyan
    $cred = Invoke-Az ad app credential reset --id $appId --append `
        --display-name "aca-easyauth-$(Get-Date -Format yyyyMMdd)" --years $SecretYears -o json | ConvertFrom-Json
    $secret = $cred.password
    $secretExpiry = (Get-Date).AddYears($SecretYears).ToString('yyyy-MM-dd')
}

Write-LocalJson -Path $localFile -Object ([ordered]@{
    tenantId           = $account.tenantId
    appId              = $appId
    servicePrincipalId = $sp.id
    clientSecret       = $secret
    clientSecretExpiry = $secretExpiry
    redirectUri        = $redirectUri
    customDomain       = $CustomDomain
})

Write-Host "`nSaved to $localFile (gitignored, user-only ACL)." -ForegroundColor Green
Write-Host "tenantId: $($account.tenantId)"
Write-Host "appId:    $appId"
Write-Host "Secret expires: $secretExpiry  -> rotate with: ./1-register-entra-app.ps1 -SubscriptionId '$SubscriptionId' -CustomDomain '$CustomDomain' -RotateSecret; ./2-deploy-infra.ps1 -SkipBuild" -ForegroundColor Yellow
Write-Host "`nNext: run ./2-deploy-infra.ps1 -SubscriptionId '$SubscriptionId' -CustomDomain '$CustomDomain'" -ForegroundColor Green
