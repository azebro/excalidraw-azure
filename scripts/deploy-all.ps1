#Requires -Version 7.0
<#
.SYNOPSIS
  Runs the full deployment: Entra app registration -> infra deploy ->
  optional (pause for DNS setup -> custom domain binding).
#>
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$SubscriptionId,
    [string]$Location = "uksouth",
    [string]$ResourceGroupName = "rg-excalidraw",
    [string]$CustomDomain = "",
    [string[]]$AdditionalUsers = @(),
    [string[]]$AdditionalGroups = @(),
    [switch]$LocalDocker,
    [switch]$SkipBuild,
    [switch]$UsePrebuiltImages,
    [string]$ImageTag = "",
    [string]$WebImageDigest = "",
    [string]$BackendImageDigest = "",
    [string]$PrebuiltImagePrefix = "",
    [switch]$UseClientSecret
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

$deployStateFile = Join-Path $PSScriptRoot "deploy-output.local.json"
$existingState = Read-LocalJson $deployStateFile
$existingEntra = Read-LocalJson (Join-Path $PSScriptRoot "entra-app.local.json")

# Fail fast on invalid auth/image/domain options before mutating Entra ID.
[void](Resolve-EntraAuthMode `
    -UseClientSecret:$UseClientSecret `
    -EntraState $existingEntra `
    -DeployState $existingState `
    -BoundParams $PSBoundParameters)
[void](Resolve-ImageDeploymentConfig `
    -UsePrebuiltImages:$UsePrebuiltImages `
    -ImageTag $ImageTag `
    -WebImageDigest $WebImageDigest `
    -BackendImageDigest $BackendImageDigest `
    -PrebuiltImagePrefix $PrebuiltImagePrefix `
    -LocalDocker:$LocalDocker `
    -SkipBuild:$SkipBuild `
    -SavedState $existingState `
    -BoundParams $PSBoundParameters)

$effectiveDomain = Resolve-CustomDomainConfig `
    -CustomDomain $CustomDomain `
    -SavedDomain $(if ($existingState) { $existingState.customDomain } else { '' }) `
    -EntraDomain $(if ($existingEntra) { $existingEntra.customDomain } else { '' }) `
    -HasBoundCustomDomain $PSBoundParameters.ContainsKey('CustomDomain') `
    -SkipEntraCheck

$step1Params = @{
    SubscriptionId = $SubscriptionId
}
if ($PSBoundParameters.ContainsKey('CustomDomain')) { $step1Params.CustomDomain = $effectiveDomain }
if ($AdditionalUsers.Count -gt 0) { $step1Params.AdditionalUsers = $AdditionalUsers }
if ($AdditionalGroups.Count -gt 0) { $step1Params.AdditionalGroups = $AdditionalGroups }
if ($PSBoundParameters.ContainsKey('UseClientSecret')) { $step1Params.UseClientSecret = $UseClientSecret }
& (Join-Path $PSScriptRoot "1-register-entra-app.ps1") @step1Params

$step2Params = @{
    SubscriptionId = $SubscriptionId
}
if ($PSBoundParameters.ContainsKey('CustomDomain')) { $step2Params.CustomDomain = $effectiveDomain }
if ($PSBoundParameters.ContainsKey('Location')) { $step2Params.Location = $Location }
if ($PSBoundParameters.ContainsKey('ResourceGroupName')) { $step2Params.ResourceGroupName = $ResourceGroupName }
if ($LocalDocker) { $step2Params.LocalDocker = $true }
if ($SkipBuild) { $step2Params.SkipBuild = $true }
if ($PSBoundParameters.ContainsKey('UsePrebuiltImages')) { $step2Params.UsePrebuiltImages = $UsePrebuiltImages }
if ($PSBoundParameters.ContainsKey('ImageTag')) { $step2Params.ImageTag = $ImageTag }
if ($PSBoundParameters.ContainsKey('WebImageDigest')) { $step2Params.WebImageDigest = $WebImageDigest }
if ($PSBoundParameters.ContainsKey('BackendImageDigest')) { $step2Params.BackendImageDigest = $BackendImageDigest }
if ($PSBoundParameters.ContainsKey('PrebuiltImagePrefix')) { $step2Params.PrebuiltImagePrefix = $PrebuiltImagePrefix }
if ($PSBoundParameters.ContainsKey('UseClientSecret')) { $step2Params.UseClientSecret = $UseClientSecret }

$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot "2-deploy-infra.ps1") @step2Params
if ($LASTEXITCODE) { throw "2-deploy-infra.ps1 reported an unhealthy deployment - fix before continuing." }

$updatedState = Read-LocalJson $deployStateFile
if (-not $updatedState -or [string]::IsNullOrWhiteSpace($updatedState.customDomain)) {
    $fqdnHint = if ($updatedState -and $updatedState.defaultFqdn) { "https://$($updatedState.defaultFqdn)" } else { "the default ACA hostname printed above" }
    Write-Host "`nDeployment complete (no custom domain configured). Browse to $fqdnHint and sign in with Entra ID." -ForegroundColor Green
    exit 0
}

Write-Host "`nAdd the DNS records above at your DNS provider. Press Enter once they're live..." -ForegroundColor Yellow
Read-Host | Out-Null

& (Join-Path $PSScriptRoot "3-configure-custom-domain.ps1")
