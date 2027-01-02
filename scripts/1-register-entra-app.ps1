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
   - By default, Easy Auth uses passwordless Federated Identity Credentials
     (MI-as-FIC) and NO Entra client secret is created. Pass -UseClientSecret
     (or -RotateSecret) only if you need the legacy client-secret fallback.
   - The enterprise app is set to "assignment required" and the signed-in
     user is assigned, so only explicitly assigned users/groups can sign in.

  Requires Entra rights to create app registrations in that tenant
  (Application Administrator / Cloud Application Administrator, or the
  tenant default "users can register applications" setting).

.PARAMETER CustomDomain
  Optional custom domain hostname (e.g. draw.example.com). Omit to deploy on
  the default *.azurecontainerapps.io hostname; pass later to add one.

.PARAMETER UseClientSecret
  Use a legacy rotating Entra client secret instead of passwordless Federated
  Identity Credentials (MI-as-FIC). Pass -UseClientSecret:$false to migrate an
  existing secret-based registration to FIC.

.PARAMETER RotateSecret
  Append a fresh client secret (implies legacy client-secret mode; then redeploy).

.PARAMETER AdditionalUsers
  UPNs / object IDs of extra users to allow (they must exist in the tenant,
  e.g. as invited guests).

.PARAMETER AdditionalGroups
  Display names or object ID GUIDs of security-enabled Entra groups to allow.
  Note: Group-based Enterprise App assignment requires Entra ID P1/P2 (direct
  group members only — Entra does not support nested groups here). On Entra ID
  Free tenants, use -AdditionalUsers.
#>
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$SubscriptionId,
    [string]$CustomDomain = "",
    [string]$DisplayName = "",
    [int]$SecretYears = 1,
    [switch]$UseClientSecret,
    [switch]$RotateSecret,
    [string[]]$AdditionalUsers = @(),
    [string[]]$AdditionalGroups = @()
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

$localFile = Join-Path $PSScriptRoot "entra-app.local.json"
$state = Read-LocalJson $localFile

# Validate auth mode up-front before mutating Entra ID. Bare reruns inherit
# the saved mode (legacy files with a clientSecret infer 'clientSecret').
$authConfig = Resolve-EntraAuthMode `
    -UseClientSecret:$UseClientSecret `
    -RotateSecret:$RotateSecret `
    -SecretYears $SecretYears `
    -EntraState $state `
    -BoundParams $PSBoundParameters

if ($PSBoundParameters.ContainsKey('CustomDomain')) {
    $CustomDomain = Resolve-NormalizedCustomDomain -CustomDomain $CustomDomain -IsBound $true
} elseif ($state -and -not [string]::IsNullOrWhiteSpace($state.customDomain)) {
    $CustomDomain = Resolve-NormalizedCustomDomain -CustomDomain $state.customDomain -IsBound $false
} else {
    $CustomDomain = ""
}

$cleanUsers = @()
foreach ($u in $AdditionalUsers) {
    if ([string]::IsNullOrWhiteSpace($u)) { throw "-AdditionalUsers contains an empty entry." }
    $cleanUsers += $u.Trim()
}
$cleanGroups = @()
foreach ($g in $AdditionalGroups) {
    if ([string]::IsNullOrWhiteSpace($g)) { throw "-AdditionalGroups contains an empty entry." }
    $cleanGroups += $g.Trim()
}

if (-not $DisplayName) {
    $DisplayName = if ($CustomDomain) { "Excalidraw ($CustomDomain)" } else { "Excalidraw (ACA)" }
}

$account = Set-TargetSubscription -SubscriptionId $SubscriptionId
$redirectUri = if ($CustomDomain) { "https://$CustomDomain/.auth/login/aad/callback" } else { "" }

if ($state -and $state.tenantId -ne $account.tenantId) {
    throw "entra-app.local.json belongs to tenant $($state.tenantId) but subscription is in $($account.tenantId). Move/delete the file deliberately before continuing."
}

# --- Resolve & validate users/groups before mutating Entra ID -------------------
$userAssignments = @()
$signedInId = (Invoke-Az ad signed-in-user show --query id -o tsv).Trim()
$userAssignments += @{ id = $signedInId; label = 'signed-in user' }
foreach ($u in $cleanUsers) {
    $uid = (Invoke-Az ad user show --id $u --query id -o tsv).Trim()
    $userAssignments += @{ id = $uid; label = $u }
}

$groupAssignments = @()
foreach ($g in $cleanGroups) {
    if (Test-GuidString $g) {
        $grp = Invoke-Az ad group show --group $g --query "{id:id,displayName:displayName,securityEnabled:securityEnabled}" -o json | ConvertFrom-Json
        $gid = Resolve-GroupLookupResult -Query $g -Groups @($grp)
    } else {
        $escapedGroup = Format-ODataStringLiteral $g
        $grps = @(Invoke-Az ad group list --filter "displayName eq '$escapedGroup'" --query "[].{id:id,displayName:displayName,securityEnabled:securityEnabled}" -o json | ConvertFrom-Json)
        $gid = Resolve-GroupLookupResult -Query $g -Groups $grps
    }
    $groupAssignments += @{ id = $gid; label = $g }
}

# --- Resolve the app registration ------------------------------------------------
$appId = $state.appId
if (-not $appId) {
    $escapedDisplayName = Format-ODataStringLiteral $DisplayName
    $found = @(Invoke-Az ad app list --filter "displayName eq '$escapedDisplayName'" -o json | ConvertFrom-Json)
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
    if ($redirectUri) {
        $app = Invoke-Az ad app create `
            --display-name $DisplayName `
            --sign-in-audience AzureADMyOrg `
            --web-redirect-uris $redirectUri `
            --enable-id-token-issuance true `
            -o json | ConvertFrom-Json
    } else {
        $app = Invoke-Az ad app create `
            --display-name $DisplayName `
            --sign-in-audience AzureADMyOrg `
            --enable-id-token-issuance true `
            -o json | ConvertFrom-Json
    }
    $appId = $app.appId
} else {
    $app = Invoke-Az ad app show --id $appId -o json | ConvertFrom-Json
    Write-Host "Ensuring redirect URIs and ID-token issuance on appId=$appId..." -ForegroundColor Cyan
    if ($redirectUri) {
        $existingUris = @($app.web.redirectUris | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $uris = @($existingUris + $redirectUri | Select-Object -Unique)
        Invoke-Az ad app update --id $appId --web-redirect-uris @uris --enable-id-token-issuance true | Out-Null
    } else {
        # Leave existing redirect URIs (e.g. defaultFqdn callback) untouched.
        Invoke-Az ad app update --id $appId --enable-id-token-issuance true | Out-Null
    }
}

# --- Service principal + assignment-required ------------------------------------
$sp = & az ad sp show --id $appId -o json 2>$null | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $sp) {
    Write-Host "Creating service principal..." -ForegroundColor Cyan
    $sp = Invoke-Az ad sp create --id $appId -o json | ConvertFrom-Json
}
Invoke-Az ad sp update --id $sp.id --set appRoleAssignmentRequired=true | Out-Null

# Persist appId/servicePrincipalId before appRoleAssignedTo mutations so a
# later failure (e.g. Entra ID Free rejecting group assignment) never loses
# the app registration and causes a duplicate app on retry. Preserve any
# existing authMode and clientSecret until assignments/credentials succeed.
$existingSecret = if ($state -and $state.clientSecret) { $state.clientSecret } else { '' }
$existingSecretExpiry = if ($state -and $state.clientSecretExpiry) { $state.clientSecretExpiry } else { '' }
$checkpoint = [ordered]@{
    tenantId           = $account.tenantId
    appId              = $appId
    servicePrincipalId = $sp.id
    clientSecret       = $existingSecret
    clientSecretExpiry = $existingSecretExpiry
    redirectUri        = $redirectUri
    customDomain       = $CustomDomain
}
if ($state -and $state.PSObject.Properties['authMode'] -and -not [string]::IsNullOrWhiteSpace("$($state.authMode)")) {
    $checkpoint.authMode = "$($state.authMode)"
}
Write-LocalJson -Path $localFile -Object $checkpoint

$defaultRoleId = '00000000-0000-0000-0000-000000000000'
$assignedSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$nextUrl = "https://graph.microsoft.com/v1.0/servicePrincipals/$($sp.id)/appRoleAssignedTo"
$pageCount = 0
while ($nextUrl) {
    $pageCount++
    if ($pageCount -gt 100) {
        throw "Exceeded 100 pages reading appRoleAssignedTo for service principal $($sp.id)."
    }
    if ($nextUrl -notmatch '^https://graph\.microsoft\.com/') {
        throw "Unexpected @odata.nextLink host returned by Graph: '$nextUrl'"
    }
    $page = Invoke-Az rest --method GET --url $nextUrl -o json | ConvertFrom-Json
    foreach ($item in @($page.value)) {
        if ($item -and $item.principalId -and (-not $item.appRoleId -or $item.appRoleId -eq $defaultRoleId)) {
            [void]$assignedSet.Add("$($item.principalId)")
        }
    }
    $nextUrl = if ($page.PSObject.Properties['@odata.nextLink'] -and $page.'@odata.nextLink') { "$($page.'@odata.nextLink')" } else { $null }
}

foreach ($entry in $userAssignments) {
    if ($assignedSet.Contains($entry.id)) { continue }
    Write-Host "Assigning user '$($entry.label)' ($($entry.id)) to the app..." -ForegroundColor Cyan
    $body = @{ principalId = $entry.id; resourceId = $sp.id; appRoleId = $defaultRoleId } | ConvertTo-Json -Compress
    $bodyFile = New-TemporaryFile
    Set-Content -Path $bodyFile -Value $body -Encoding utf8
    try {
        Invoke-Az rest --method POST `
            --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($sp.id)/appRoleAssignedTo" `
            --headers "Content-Type=application/json" --body "@$bodyFile" | Out-Null
    } finally { Remove-Item $bodyFile -Force }
    [void]$assignedSet.Add($entry.id)
}

foreach ($entry in $groupAssignments) {
    if ($assignedSet.Contains($entry.id)) { continue }
    Write-Host "Assigning group '$($entry.label)' ($($entry.id)) to the app..." -ForegroundColor Cyan
    $body = @{ principalId = $entry.id; resourceId = $sp.id; appRoleId = $defaultRoleId } | ConvertTo-Json -Compress
    $bodyFile = New-TemporaryFile
    Set-Content -Path $bodyFile -Value $body -Encoding utf8
    try {
        $result = Invoke-AzRestWithOutput --method POST `
            --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($sp.id)/appRoleAssignedTo" `
            --headers "Content-Type=application/json" --body "@$bodyFile"
        if ($result.exitCode -ne 0) {
            throw (Format-GroupAssignmentError -GroupRef $entry.label -RawError $result.output)
        }
    } finally { Remove-Item $bodyFile -Force }
    [void]$assignedSet.Add($entry.id)
}

# --- Credentials (passwordless FIC by default; optional client secret) ----------
$secret = $existingSecret
$secretExpiry = $existingSecretExpiry
if ($authConfig.authMode -ceq 'clientSecret') {
    if (-not $secret -or $RotateSecret) {
        Write-Host "Appending a new client secret (valid $SecretYears year(s))..." -ForegroundColor Cyan
        $cred = Invoke-Az ad app credential reset --id $appId --append `
            --display-name "aca-easyauth-$(Get-Date -Format yyyyMMdd)" --years $SecretYears -o json | ConvertFrom-Json
        $secret = $cred.password
        $secretExpiry = (Get-Date).AddYears($SecretYears).ToString('yyyy-MM-dd')
    }
}

Write-LocalJson -Path $localFile -Object ([ordered]@{
    tenantId           = $account.tenantId
    appId              = $appId
    servicePrincipalId = $sp.id
    authMode           = $authConfig.authMode
    clientSecret       = $secret
    clientSecretExpiry = $secretExpiry
    redirectUri        = $redirectUri
    customDomain       = $CustomDomain
})

$domainArg = if ($CustomDomain) { " -CustomDomain '$CustomDomain'" } else { "" }
Write-Host "`nSaved to $localFile (gitignored, user-only ACL)." -ForegroundColor Green
Write-Host "tenantId: $($account.tenantId)"
Write-Host "appId:    $appId"
if ($authConfig.authMode -ceq 'fic') {
    Write-Host "Auth mode: Federated Identity Credential (passwordless - zero Entra client secrets created)" -ForegroundColor Green
    $existingPassCreds = if ($app -and $app.PSObject.Properties['passwordCredentials']) { @($app.passwordCredentials | Where-Object { $_ }) } else { @() }
    if ($existingPassCreds.Count -gt 0 -or $secret) {
        Write-Host "`nLegacy secret(s) detected and kept for rollback. Do NOT delete them yet: run ./2-deploy-infra.ps1 -UseClientSecret:`$false first, verify a fresh incognito sign-in, then use the cleanup commands script 2 prints." -ForegroundColor Yellow
    }
} else {
    Write-Host "Auth mode: clientSecret (legacy fallback)" -ForegroundColor Yellow
    Write-Host "Secret expires: $secretExpiry  -> rotate with: ./1-register-entra-app.ps1 -SubscriptionId '$SubscriptionId'$domainArg -RotateSecret; ./2-deploy-infra.ps1 -UseClientSecret -SkipBuild" -ForegroundColor Yellow
}
$authArg = if ($authConfig.authMode -ceq 'clientSecret') { ' -UseClientSecret' } else { ' -UseClientSecret:$false' }
Write-Host "`nNext: run ./2-deploy-infra.ps1 -SubscriptionId '$SubscriptionId'$domainArg$authArg" -ForegroundColor Green
