#Requires -Version 7.0
<#
.SYNOPSIS
  Binds the custom domain (e.g. draw.example.com) to the Container App and
  provisions ACA's free managed TLS certificate.

.DESCRIPTION
  Run AFTER 2-deploy-infra.ps1 and AFTER the CNAME + asuid TXT records it
  printed have been added at your DNS provider and have propagated. Safe to rerun:
  it skips work already done, waits for the certificate to be issued
  (usually 5-20 min), binds it explicitly (SNI) and verifies TLS.
#>
param(
    [switch]$Force,                 # skip the interactive DNS confirmation
    [int]$CertTimeoutMinutes = 45   # how long to wait for DigiCert to issue the managed cert
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

$deploy = Read-LocalJson (Join-Path $PSScriptRoot "deploy-output.local.json")
if (-not $deploy -or -not $deploy.containerAppName) {
    throw "Missing/incomplete scripts/deploy-output.local.json - run ./2-deploy-infra.ps1 first."
}
if ([string]::IsNullOrWhiteSpace($deploy.customDomain)) {
    throw "No custom domain is configured in scripts/deploy-output.local.json (the app is currently using the default ACA hostname). To add one:`n  ./1-register-entra-app.ps1 -SubscriptionId '$($deploy.subscriptionId)' -CustomDomain '<your-domain>'`n  ./2-deploy-infra.ps1 -CustomDomain '<your-domain>' -SkipBuild`n  ./3-configure-custom-domain.ps1"
}
Set-TargetSubscription -SubscriptionId $deploy.subscriptionId | Out-Null

$domain = $deploy.customDomain
$expectedFqdn = "$($deploy.defaultFqdn)".TrimEnd('.')

Write-Host "Checking DNS for $domain..." -ForegroundColor Cyan
$dnsOk = $true
$dnsToolMissing = $false
try {
    $cnames = @(Resolve-DnsRecord -Name $domain -Type CNAME)
    if ($cnames.Count -eq 0) {
        Write-Warning "CNAME $domain not resolvable yet."
        $dnsOk = $false
    } elseif ($cnames -inotcontains $expectedFqdn) {
        Write-Warning "CNAME points to '$($cnames -join ', ')', expected '$expectedFqdn'."
        $dnsOk = $false
    } else {
        Write-Host "CNAME OK -> $expectedFqdn" -ForegroundColor Green
    }
} catch {
    if ($_.FullyQualifiedErrorId -like 'DnsToolNotFound*') {
        Write-Warning "$($_.Exception.Message) Install dnsutils/bind-tools or rerun with -Force."
        $dnsOk = $false
        $dnsToolMissing = $true
    } else {
        Write-Warning "CNAME lookup for $domain failed: $($_.Exception.Message)"
        $dnsOk = $false
    }
}

if (-not $dnsToolMissing) {
    try {
        $txts = @(Resolve-DnsRecord -Name "asuid.$domain" -Type TXT)
        if ($txts.Count -eq 0) {
            Write-Warning "TXT asuid.$domain not resolvable yet."
            $dnsOk = $false
        } elseif ($txts -notcontains $deploy.customDomainVerificationId) {
            Write-Warning "asuid TXT value does not match the verification ID."
            $dnsOk = $false
        } else {
            Write-Host "asuid TXT OK" -ForegroundColor Green
        }
    } catch {
        Write-Warning "TXT lookup for asuid.$domain failed: $($_.Exception.Message)"
        $dnsOk = $false
    }
}

if (-not $dnsOk -and -not $Force) {
    $answer = Read-Host "DNS checks did not all pass. Continue anyway? (y/n)"
    if ($answer -ne 'y') { Write-Host "Aborting - rerun once DNS has propagated."; exit 0 }
}

$rg = $deploy.resourceGroupName
$app = $deploy.containerAppName
$envId = Invoke-Az containerapp show -g $rg -n $app --query properties.environmentId -o tsv
$envName = ($envId -split '/')[-1]

$existing = Invoke-Az containerapp hostname list -g $rg -n $app -o json | ConvertFrom-Json
if (-not ($existing.name -contains $domain)) {
    Write-Host "Adding hostname $domain..." -ForegroundColor Cyan
    Invoke-Az containerapp hostname add --hostname $domain -g $rg -n $app | Out-Null
}

function Get-BindingType {
    $h = Invoke-Az containerapp hostname list -g $rg -n $app -o json | ConvertFrom-Json
    return ($h | Where-Object name -eq $domain).bindingType
}
function Get-ManagedCert {
    # --managed-certificates-only prints a preview warning on stderr; discard it.
    $json = & az containerapp env certificate list -g $rg -n $envName --managed-certificates-only `
        --query "[?properties.subjectName=='$domain'] | [0]" -o json 2>$null
    if ($LASTEXITCODE -ne 0) { throw "az containerapp env certificate list failed" }
    if (-not $json -or $json -eq 'null') { return $null }
    return ($json | Out-String | ConvertFrom-Json)
}
function Bind-WithCert([string]$CertName) {
    Write-Host "Binding $domain to certificate $CertName (SNI)..." -ForegroundColor Cyan
    Invoke-Az containerapp hostname bind --hostname $domain -g $rg -n $app `
        --environment $envName --certificate $CertName --validation-method CNAME | Out-Null
}

if ((Get-BindingType) -eq 'SniEnabled') {
    Write-Host "$domain is already bound with SNI." -ForegroundColor Green
} else {
    $cert = Get-ManagedCert
    if (-not $cert) {
        # Creates the managed certificate. The CLI only waits a few minutes for
        # issuance; DigiCert often takes longer, in which case it gives up and
        # leaves the hostname 'Disabled' (browsers then get ERR_CONNECTION_RESET).
        # So don't rely on it - poll below and bind explicitly.
        Write-Host "Requesting a free ACA-managed certificate for $domain (CNAME validation)..." -ForegroundColor Cyan
        try {
            Invoke-Az containerapp hostname bind --hostname $domain -g $rg -n $app `
                --environment $envName --validation-method CNAME | Out-Null
        } catch {
            Write-Warning "az hostname bind did not complete ($($_.Exception.Message)); waiting for the certificate instead."
        }
    }

    $started = Get-Date
    while ((Get-BindingType) -ne 'SniEnabled') {
        $cert = Get-ManagedCert
        $state = if ($cert) { $cert.properties.provisioningState } else { 'NotFound' }
        Write-Host ("     certificate: {0,-10} {1:mm\:ss}" -f $state, ((Get-Date) - $started)) -ForegroundColor DarkGray
        if ($state -eq 'Succeeded') { Bind-WithCert $cert.name; continue }
        if ($state -in 'Failed', 'Canceled', 'DeleteFailed') {
            throw "Managed certificate $($cert.name) is '$state'. Check the CNAME/asuid records and for CAA records blocking DigiCert, delete the certificate, then rerun."
        }
        if (((Get-Date) - $started).TotalMinutes -ge $CertTimeoutMinutes) {
            throw "Certificate not issued after $CertTimeoutMinutes min (state '$state'). Rerun this script later - it resumes where it left off."
        }
        Start-Sleep -Seconds 30
    }
    Write-Host "$domain bound with SNI." -ForegroundColor Green
}

# TLS check: the served certificate must match the domain and validate.
Write-Host "Verifying TLS on https://$domain ..." -ForegroundColor Cyan
if (-not (Test-DomainTls -Domain $domain)) { throw "TLS handshake to $domain still failing after binding - check 'az containerapp hostname list'." }

Write-Host "`nDone. Browse to https://$domain and sign in with Entra ID." -ForegroundColor Green
Write-Host "The managed certificate renews automatically while the CNAME stays in place." -ForegroundColor DarkGray
