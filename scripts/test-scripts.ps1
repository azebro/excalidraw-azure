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

# Resolve-ImageDeploymentConfig
$acrDefault = Resolve-ImageDeploymentConfig -BoundParams @{}
Assert-Equal "$($acrDefault.imageSource)|$($acrDefault.deployRegistry)" 'acr|True' 'fresh default uses ACR'

$preTag = Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag 'v1.0.0' -BoundParams @{ UsePrebuiltImages = $true; ImageTag = 'v1.0.0' }
Assert-Equal "$($preTag.imageSource)|$($preTag.deployRegistry)" 'prebuilt|False' 'fresh prebuilt disables ACR'
Assert-Equal $preTag.webImage 'ghcr.io/azebro/excalidraw-web:v1.0.0' 'prebuilt web image tag'
Assert-Equal $preTag.backendImage 'ghcr.io/azebro/excalidraw-backend:v1.0.0' 'prebuilt backend image tag'

$wDigest = 'sha256:' + ('a' * 64)
$bDigest = 'sha256:' + ('b' * 64)
$preDig = Resolve-ImageDeploymentConfig -UsePrebuiltImages -WebImageDigest $wDigest -BackendImageDigest $bDigest `
    -PrebuiltImagePrefix 'ghcr.io/my-org/sub' `
    -BoundParams @{ UsePrebuiltImages = $true; WebImageDigest = $wDigest; BackendImageDigest = $bDigest; PrebuiltImagePrefix = 'ghcr.io/my-org/sub' }
Assert-Equal $preDig.webImage "ghcr.io/my-org/sub/excalidraw-web@$wDigest" 'prebuilt web digest'
Assert-Equal $preDig.backendImage "ghcr.io/my-org/sub/excalidraw-backend@$bDigest" 'prebuilt backend digest'
Assert-Equal $preDig.imageTag '' 'digest mode clears imageTag'

foreach ($badTag in @('latest', 'LATEST', 'bad tag')) {
    Assert-Throws {
        Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag $badTag -BoundParams @{ UsePrebuiltImages = $true; ImageTag = $badTag }
    } "latest|Invalid -ImageTag" "reject tag '$badTag'"
}
foreach ($badPrefix in @('', 'GHCR.IO/Azebro', 'ghcr.io/..', 'ghcr.io/.bad')) {
    Assert-Throws {
        Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag 'v1.0.0' -PrebuiltImagePrefix $badPrefix `
            -BoundParams @{ UsePrebuiltImages = $true; ImageTag = 'v1.0.0'; PrebuiltImagePrefix = $badPrefix }
    } 'empty|Invalid -PrebuiltImagePrefix' "reject prefix '$badPrefix'"
}
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -WebImageDigest $wDigest -BoundParams @{ UsePrebuiltImages = $true; WebImageDigest = $wDigest }
} 'Both -WebImageDigest and -BackendImageDigest' 'single digest rejected'
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag 'v1.0.0' -WebImageDigest $wDigest -BackendImageDigest $bDigest `
        -BoundParams @{ UsePrebuiltImages = $true; ImageTag = 'v1.0.0'; WebImageDigest = $wDigest; BackendImageDigest = $bDigest }
} 'not both' 'tag + digest combined rejected'
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag 'v1.0.0' -LocalDocker -BoundParams @{ UsePrebuiltImages = $true; ImageTag = 'v1.0.0'; LocalDocker = $true }
} '-LocalDocker' 'prebuilt + LocalDocker rejected'
Assert-Throws {
    Resolve-ImageDeploymentConfig -ImageTag 'v1.0.0' -BoundParams @{ ImageTag = 'v1.0.0' }
} 'only valid with prebuilt' 'ImageTag rejected in ACR mode'
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -BoundParams @{ UsePrebuiltImages = $true }
} 'requires an explicit -ImageTag' 'prebuilt without tag/digest rejected on first run'

# Legacy state without imageSource defaults to 'acr' and rejects switching.
$legacyState = [pscustomobject]@{ imageTag = '20261230-abc' }
$legacyRerun = Resolve-ImageDeploymentConfig -SavedState $legacyState -BoundParams @{}
Assert-Equal $legacyRerun.imageSource 'acr' 'legacy state defaults to acr'
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag 'v1.0.0' -SavedState $legacyState -BoundParams @{ UsePrebuiltImages = $true; ImageTag = 'v1.0.0' }
} 'differs from existing deployment mode' 'switching legacy acr to prebuilt rejected'

# Existing prebuilt state inherits mode on bare rerun, -SkipBuild, and tag upgrade.
$preState = [pscustomobject]@{ imageSource = 'prebuilt'; prebuiltImagePrefix = 'ghcr.io/azebro'; imageTag = 'v1.0.0' }
$inheritRerun = Resolve-ImageDeploymentConfig -SavedState $preState -BoundParams @{}
Assert-Equal "$($inheritRerun.imageSource)|$($inheritRerun.webImage)" 'prebuilt|ghcr.io/azebro/excalidraw-web:v1.0.0' 'prebuilt bare rerun inherits mode & tag'
$skipRerun = Resolve-ImageDeploymentConfig -SkipBuild -SavedState $preState -BoundParams @{ SkipBuild = $true }
Assert-Equal $skipRerun.imageTag 'v1.0.0' 'prebuilt -SkipBuild reuses tag'
$upgrade = Resolve-ImageDeploymentConfig -ImageTag 'v1.1.0' -SavedState $preState -BoundParams @{ ImageTag = 'v1.1.0' }
Assert-Equal $upgrade.webImage 'ghcr.io/azebro/excalidraw-web:v1.1.0' 'prebuilt tag upgrade inherits mode'
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages:$false -SavedState $preState -BoundParams @{ UsePrebuiltImages = $false }
} 'differs from existing deployment mode' 'explicit -UsePrebuiltImages:$false rejected on prebuilt stack'
Assert-Throws {
    Resolve-ImageDeploymentConfig -SkipBuild -ImageTag 'v1.1.0' -SavedState $preState -BoundParams @{ SkipBuild = $true; ImageTag = 'v1.1.0' }
} 'differs from saved tag' 'SkipBuild with different tag rejected'
Assert-Throws {
    Resolve-ImageDeploymentConfig -SkipBuild -PrebuiltImagePrefix 'ghcr.io/other' -SavedState $preState -BoundParams @{ SkipBuild = $true; PrebuiltImagePrefix = 'ghcr.io/other' }
} 'differs from saved prefix' 'SkipBuild with different prefix rejected'
foreach ($emptyTag in @('', '   ')) {
    Assert-Throws {
        Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag $emptyTag -BoundParams @{ UsePrebuiltImages = $true; ImageTag = $emptyTag }
    } '-ImageTag cannot be empty' "reject empty tag '$emptyTag'"
}
Assert-Throws {
    Resolve-ImageDeploymentConfig -UsePrebuiltImages -ImageTag $wDigest -BoundParams @{ UsePrebuiltImages = $true; ImageTag = $wDigest }
} 'WebImageDigest and -BackendImageDigest' 'single digest passed to -ImageTag hints paired params'
foreach ($badDigest in @('sha256:' + ('A' * 64), 'sha256:short', 'a' * 64)) {
    Assert-Throws {
        Resolve-ImageDeploymentConfig -UsePrebuiltImages -WebImageDigest $badDigest -BackendImageDigest $bDigest `
            -BoundParams @{ UsePrebuiltImages = $true; WebImageDigest = $badDigest; BackendImageDigest = $bDigest }
    } 'Invalid -WebImageDigest' "reject invalid digest '$badDigest'"
}

# Digest-pinned saved state & -SkipBuild tag<->digest switch rejection.
$digState = [pscustomobject]@{ imageSource = 'prebuilt'; prebuiltImagePrefix = 'ghcr.io/azebro'; imageTag = ''; webImageDigest = $wDigest; backendImageDigest = $bDigest }
$digRerun = Resolve-ImageDeploymentConfig -SavedState $digState -BoundParams @{}
Assert-Equal $digRerun.webImage "ghcr.io/azebro/excalidraw-web@$wDigest" 'digest bare rerun preserves digest'
$digSkip = Resolve-ImageDeploymentConfig -SkipBuild -SavedState $digState -BoundParams @{ SkipBuild = $true }
Assert-Equal $digSkip.backendImage "ghcr.io/azebro/excalidraw-backend@$bDigest" 'digest -SkipBuild reuses digest'
$digToTag = Resolve-ImageDeploymentConfig -ImageTag 'v1.2.0' -SavedState $digState -BoundParams @{ ImageTag = 'v1.2.0' }
Assert-Equal $digToTag.webImage 'ghcr.io/azebro/excalidraw-web:v1.2.0' 'digest->tag upgrade allowed without -SkipBuild'
Assert-Throws {
    Resolve-ImageDeploymentConfig -SkipBuild -ImageTag 'v1.2.0' -SavedState $digState -BoundParams @{ SkipBuild = $true; ImageTag = 'v1.2.0' }
} 'differs from saved tag/digests' 'SkipBuild rejects digest->tag switch'
Assert-Throws {
    Resolve-ImageDeploymentConfig -SkipBuild -WebImageDigest $wDigest -BackendImageDigest $bDigest -SavedState $preState `
        -BoundParams @{ SkipBuild = $true; WebImageDigest = $wDigest; BackendImageDigest = $bDigest }
} 'differs from saved tag/digests' 'SkipBuild rejects tag->digest switch'

# Real PSBoundParametersDictionary binding check (mirrors 2-deploy-infra.ps1 / deploy-all.ps1).
function Invoke-ImageConfigWrapper {
    param([switch]$UsePrebuiltImages, [string]$ImageTag = '', [AllowNull()]$SavedState = $null)
    return Resolve-ImageDeploymentConfig -UsePrebuiltImages:$UsePrebuiltImages -ImageTag $ImageTag -SavedState $SavedState -BoundParams $PSBoundParameters
}
Assert-Throws {
    Invoke-ImageConfigWrapper -UsePrebuiltImages:$false -SavedState $preState
} 'differs from existing deployment mode' 'PSBoundParameters preserves explicit -UsePrebuiltImages:$false'
$wrapTag = Invoke-ImageConfigWrapper -UsePrebuiltImages -ImageTag 'v2.0.0'
Assert-Equal $wrapTag.backendImage 'ghcr.io/azebro/excalidraw-backend:v2.0.0' 'PSBoundParameters wrapper works'

Assert-Throws {
    Resolve-ImageDeploymentConfig -SavedState ([pscustomobject]@{ imageSource = 'bogus' }) -BoundParams @{}
} 'Unknown imageSource' 'unknown imageSource rejected'
Assert-Throws {
    Resolve-ImageDeploymentConfig -SavedState ([pscustomobject]@{ imageSource = 'PREBUILT' }) -BoundParams @{}
} 'Unknown imageSource' 'uppercase imageSource rejected'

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
