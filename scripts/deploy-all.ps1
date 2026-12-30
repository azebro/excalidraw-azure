#Requires -Version 7.0
<#
.SYNOPSIS
  Runs the full deployment: Entra app registration -> infra deploy ->
  (pause for DNS setup) -> custom domain binding.
#>
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$SubscriptionId,
    [string]$Location = "uksouth",
    [string]$ResourceGroupName = "rg-excalidraw",
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$CustomDomain,
    [string[]]$AdditionalUsers = @(),
    [switch]$LocalDocker,
    [switch]$SkipBuild,
    [switch]$UsePrebuiltImages,
    [string]$ImageTag = "",
    [string]$WebImageDigest = "",
    [string]$BackendImageDigest = "",
    [string]$PrebuiltImagePrefix = ""
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

# Fail fast on invalid image options before mutating Entra ID.
$existingState = Read-LocalJson (Join-Path $PSScriptRoot "deploy-output.local.json")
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

$step1Params = @{
    SubscriptionId = $SubscriptionId
    CustomDomain   = $CustomDomain
}
if ($AdditionalUsers.Count -gt 0) { $step1Params.AdditionalUsers = $AdditionalUsers }
& (Join-Path $PSScriptRoot "1-register-entra-app.ps1") @step1Params

$step2Params = @{
    SubscriptionId = $SubscriptionId
    CustomDomain   = $CustomDomain
}
if ($PSBoundParameters.ContainsKey('Location')) { $step2Params.Location = $Location }
if ($PSBoundParameters.ContainsKey('ResourceGroupName')) { $step2Params.ResourceGroupName = $ResourceGroupName }
if ($LocalDocker) { $step2Params.LocalDocker = $true }
if ($SkipBuild) { $step2Params.SkipBuild = $true }
if ($PSBoundParameters.ContainsKey('UsePrebuiltImages')) { $step2Params.UsePrebuiltImages = $UsePrebuiltImages }
if ($PSBoundParameters.ContainsKey('ImageTag')) { $step2Params.ImageTag = $ImageTag }
if ($PSBoundParameters.ContainsKey('WebImageDigest')) { $step2Params.WebImageDigest = $WebImageDigest }
if ($PSBoundParameters.ContainsKey('BackendImageDigest')) { $step2Params.BackendImageDigest = $BackendImageDigest }
if ($PSBoundParameters.ContainsKey('PrebuiltImagePrefix')) { $step2Params.PrebuiltImagePrefix = $PrebuiltImagePrefix }

$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot "2-deploy-infra.ps1") @step2Params
if ($LASTEXITCODE) { throw "2-deploy-infra.ps1 reported an unhealthy deployment - fix before binding the domain." }

Write-Host "`nAdd the DNS records above at your DNS provider. Press Enter once they're live..." -ForegroundColor Yellow
Read-Host | Out-Null

& (Join-Path $PSScriptRoot "3-configure-custom-domain.ps1")
