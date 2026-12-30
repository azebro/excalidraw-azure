#Requires -Version 7.0
<#
.SYNOPSIS
  Offline validation for scripts/*.ps1: PowerShell 7 AST syntax check plus
  unit assertions on pure helpers in scripts/common.ps1.
#>
$ErrorActionPreference = 'Stop'

function Assert-Equal($Actual, $Expected, [string]$Message) {
    if ($Actual -cne $Expected) {
        throw "ASSERT FAILED: $Message (expected: '$Expected', actual: '$Actual')"
    }
}

function Assert-ArrayEqual([string[]]$Actual, [string[]]$Expected, [string]$Message) {
    $a = @($Actual)
    $e = @($Expected)
    if ($a.Count -ne $e.Count) {
        throw "ASSERT FAILED: $Message (expected $($e.Count) item(s): [$($e -join ', ')], actual $($a.Count): [$($a -join ', ')])"
    }
    for ($i = 0; $i -lt $e.Count; $i++) {
        if ($a[$i] -cne $e[$i]) {
            throw "ASSERT FAILED: $Message at index $i (expected: '$($e[$i])', actual: '$($a[$i])')"
        }
    }
}

function Assert-Throws([scriptblock]$Block, [string]$ExpectedPattern, [string]$Message) {
    $threw = $false
    try {
        & $Block | Out-Null
    } catch {
        $threw = $true
        if ($ExpectedPattern -and $_.Exception.Message -notmatch $ExpectedPattern) {
            throw "ASSERT FAILED: $Message (unexpected error: '$($_.Exception.Message)')"
        }
    }
    if (-not $threw) {
        throw "ASSERT FAILED: $Message (expected exception matching '$ExpectedPattern')"
    }
}

# 1. AST parse check for every scripts/*.ps1 file.
$scriptFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1' -File | Sort-Object Name)
if ($scriptFiles.Count -lt 5) {
    throw "Expected at least 5 scripts in $PSScriptRoot, found $($scriptFiles.Count)"
}
foreach ($file in $scriptFiles) {
    $tokens = $null
    $parseErrors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count -gt 0) {
        $details = ($parseErrors | ForEach-Object { "  line $($_.Extent.StartLineNumber): $($_.Message)" }) -join "`n"
        throw "Parse errors in $($file.Name):`n$details"
    }
    Write-Host "AST OK: $($file.Name)" -ForegroundColor Green
}

# 2. Offline unit checks for helpers in scripts/common.ps1.
. (Join-Path $PSScriptRoot 'common.ps1')

# ConvertFrom-QuotedTxtRecord
Assert-Equal (ConvertFrom-QuotedTxtRecord -Line '"abc123"') 'abc123' 'single quoted TXT'
Assert-Equal (ConvertFrom-QuotedTxtRecord -Line '"part1" "part2"') 'part1part2' 'multi-chunk quoted TXT'
Assert-Equal (ConvertFrom-QuotedTxtRecord -Line '"a\"b\\c"') 'a"b\c' 'escaped quote and backslash in TXT'
Assert-Equal (ConvertFrom-QuotedTxtRecord -Line 'plain-value') 'plain-value' 'unquoted TXT fallback'

# ConvertFrom-DigOutput
$digCname = @(ConvertFrom-DigOutput -Type CNAME -Lines @(
    ';; connection timed out'
    ''
    'app.example.azurecontainerapps.io.'
))
Assert-Equal $digCname.Count 1 'dig CNAME count'
Assert-ArrayEqual $digCname @('app.example.azurecontainerapps.io') 'dig CNAME trims dot and ignores comments'
$digTxt = @(ConvertFrom-DigOutput -Type TXT -Lines @(
    '; comment'
    '"verify-1" "234"'
    '"other"'
))
Assert-Equal $digTxt.Count 2 'dig TXT count'
Assert-ArrayEqual $digTxt @('verify-1234', 'other') 'dig TXT parses chunks'
Assert-Equal @(ConvertFrom-DigOutput -Type CNAME -Lines @()).Count 0 'dig empty output'

# ConvertFrom-NslookupOutput
$nsCname = @(ConvertFrom-NslookupOutput -Type CNAME -Lines @(
    'Server: 127.0.0.53'
    'draw.example.com canonical name = app.example.azurecontainerapps.io.'
))
Assert-ArrayEqual $nsCname @('app.example.azurecontainerapps.io') 'nslookup CNAME'
$nsTxt = @(ConvertFrom-NslookupOutput -Type TXT -Lines @(
    'asuid.draw.example.com text = "hello" "world"'
))
Assert-ArrayEqual $nsTxt @('helloworld') 'nslookup TXT multi-chunk'
Assert-Equal @(ConvertFrom-NslookupOutput -Type CNAME -Lines @("** server can't find x: NXDOMAIN")).Count 0 'nslookup NXDOMAIN'

# Resolve-DnsRecord rejects invalid names before invoking external tools.
foreach ($badName in @('   ', '-flag', '+short', '@1.1.1.1', 'has space.example.com')) {
    Assert-Throws { Resolve-DnsRecord -Name $badName -Type CNAME } 'Invalid DNS name' "reject invalid DNS name '$badName'"
}

# Resolve-CustomDomainBinding
$envId = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/cae-1'
$certInEnv = @{ id = "$envId/managedCertificates/cert-1"; properties = @{ subjectName = 'draw.example.com'; provisioningState = 'Succeeded' } }
$b1 = Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId -CurrentDomains $null -ManagedCertificates @()
Assert-Equal $b1.name '' 'first deploy has no domain'
$b2 = Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId `
    -CurrentDomains @(@{ name = 'draw.example.com'; bindingType = 'SniEnabled'; certificateId = $certInEnv.id }) `
    -ManagedCertificates @()
Assert-Equal $b2.certificateId $certInEnv.id 'live SNI binding preserved'
$b3 = Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId -CurrentDomains @() -ManagedCertificates @($certInEnv)
Assert-Equal $b3.certificateId $certInEnv.id 'issued certificate restores dropped binding'
$b4 = Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId `
    -CurrentDomains @(@{ name = 'draw.example.com'; bindingType = 'Disabled'; certificateId = '' }) `
    -ManagedCertificates @()
Assert-Equal "$($b4.name)|$($b4.certificateId)" 'draw.example.com|' 'pending hostname preserved'
Assert-Throws {
    Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId `
        -CurrentDomains @(@{ name = 'other.example.com'; bindingType = 'SniEnabled'; certificateId = $certInEnv.id }) `
        -ManagedCertificates @()
} 'other than draw.example.com' 'extra domain rejected'
Assert-Throws {
    Resolve-CustomDomainBinding -Domain 'draw.example.com' -EnvironmentId $envId `
        -CurrentDomains @(@{ name = 'draw.example.com'; bindingType = 'SniEnabled'; certificateId = '/other/env/cert' }) `
        -ManagedCertificates @()
} 'not in environment' 'foreign cert rejected'

# Write-LocalJson deep serialization + restrictive file mode.
$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) "excalidraw-script-test-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $tmpDir | Out-Null
try {
    $tmpFile = Join-Path $tmpDir 'nested.json'
    Write-LocalJson -Path $tmpFile -Object @{ a = @{ b = @{ c = @{ d = 'deep' } } } }
    $roundTrip = Get-Content -LiteralPath $tmpFile -Raw | ConvertFrom-Json
    Assert-Equal $roundTrip.a.b.c.d 'deep' 'Write-LocalJson preserves nested depth'
    if ($IsLinux) {
        $mode = (& stat -c '%a' -- $tmpFile).Trim()
        Assert-Equal $mode '600' 'Write-LocalJson sets mode 600 on Linux'
    } elseif ($IsMacOS) {
        $mode = (& stat -f '%Lp' -- $tmpFile).Trim()
        Assert-Equal $mode '600' 'Write-LocalJson sets mode 600 on macOS'
    }
} finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "All script checks passed ($($scriptFiles.Count) scripts)." -ForegroundColor Green
