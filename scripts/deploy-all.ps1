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
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$CustomDomain
)

$ErrorActionPreference = "Stop"

& (Join-Path $PSScriptRoot "1-register-entra-app.ps1") -SubscriptionId $SubscriptionId -CustomDomain $CustomDomain
& (Join-Path $PSScriptRoot "2-deploy-infra.ps1") -SubscriptionId $SubscriptionId -Location $Location -ResourceGroupName $ResourceGroupName -CustomDomain $CustomDomain
if ($LASTEXITCODE) { throw "2-deploy-infra.ps1 reported an unhealthy deployment - fix before binding the domain." }

Write-Host "`nAdd the DNS records above at your DNS provider. Press Enter once they're live..." -ForegroundColor Yellow
Read-Host | Out-Null

& (Join-Path $PSScriptRoot "3-configure-custom-domain.ps1")
