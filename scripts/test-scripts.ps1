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
} 'differ from saved tag/digests' 'SkipBuild rejects tag->digest switch'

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

# Format-ODataStringLiteral & Test-GuidString
Assert-Equal (Format-ODataStringLiteral -Value "Bob's Group") "Bob''s Group" 'OData escapes single quote'
Assert-Equal (Format-ODataStringLiteral -Value '') '' 'OData empty string'
Assert-Equal (Format-ODataStringLiteral -Value $null) '' 'OData null'
Assert-Equal (Test-GuidString -Value '11111111-2222-3333-4444-555555555555') $true 'valid GUID lowercase'
Assert-Equal (Test-GuidString -Value ' 11111111-2222-3333-4444-555555555555 ') $true 'valid GUID trimmed'
Assert-Equal (Test-GuidString -Value 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE') $true 'valid GUID uppercase'
Assert-Equal (Test-GuidString -Value 'Engineering Team') $false 'display name is not GUID'
Assert-Equal (Test-GuidString -Value '') $false 'empty is not GUID'
Assert-Equal (Test-GuidString -Value $null) $false 'null is not GUID'

# Resolve-NormalizedCustomDomain & Resolve-CustomDomainConfig
Assert-Equal (Resolve-NormalizedCustomDomain -CustomDomain '' -IsBound $false) '' 'unbound empty domain allowed'
Assert-Equal (Resolve-NormalizedCustomDomain -CustomDomain '  Draw.Example.COM ' -IsBound $true) 'draw.example.com' 'domain trimmed and lowercased'
foreach ($badDom in @('', '   ', 'https://draw.example.com', 'draw.example.com/app', 'draw.example.com:443', '*.example.com', '1.2.3.4', 'localhost', '.draw.example.com', 'draw.example.com.', 'draw..example.com', (('a' * 64) + '.example.com'))) {
    Assert-Throws { Resolve-NormalizedCustomDomain -CustomDomain $badDom -IsBound $true } 'empty|Invalid -CustomDomain' "reject bad domain '$badDom'"
}
Assert-Equal (Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain '' -EntraDomain '' -HasBoundCustomDomain $false) '' 'fresh deploy without custom domain'
Assert-Equal (Resolve-CustomDomainConfig -CustomDomain 'draw.example.com' -SavedDomain '' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $true) 'draw.example.com' 'fresh deploy with matching domain'
Assert-Equal (Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain 'draw.example.com' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $false) 'draw.example.com' 'rerun inherits saved domain'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain 'other.example.com' -SavedDomain 'draw.example.com' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $true
} 'differs from the existing deployment' 'reject conflicting custom domain'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain 'draw.example.com' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $true
} 'cannot be empty' 'reject explicitly empty domain on existing stack'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain 'draw.example.com' -SavedDomain '' -EntraDomain '' -HasBoundCustomDomain $true
} 'does not yet have a redirect URI' 'reject custom domain missing from Entra app'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain '' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $false
} 'configures customDomain' 'reject missing domain when Entra has one'
Assert-Equal (Resolve-CustomDomainConfig -CustomDomain 'draw.example.com' -SavedDomain '' -EntraDomain '' -HasBoundCustomDomain $true -SkipEntraCheck) 'draw.example.com' 'deploy-all allows upgrade before Step 1'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain '' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $false -SkipEntraCheck
} 'already configures customDomain' 'deploy-all rejects unbound domain when Entra has one'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain 'other.example.com' -SavedDomain '' -EntraDomain 'draw.example.com' -HasBoundCustomDomain $true -SkipEntraCheck
} 'Entra app redirect URI is for' 'deploy-all rejects conflicting Entra domain before Step 1'
Assert-Throws {
    Resolve-CustomDomainConfig -CustomDomain '' -SavedDomain 'draw.example.com' -EntraDomain '' -HasBoundCustomDomain $false -SkipEntraCheck
} 'has no customDomain' 'deploy-all rejects saved domain missing from Entra before Step 1'

# Resolve-CustomDomainBinding empty domain guard
$emptyBind = Resolve-CustomDomainBinding -Domain '' -EnvironmentId $envId -CurrentDomains $null -ManagedCertificates @()
Assert-Equal "$($emptyBind.name)|$($emptyBind.certificateId)" '|' 'empty domain with no live binding returns empty'
$nullArrBind = Resolve-CustomDomainBinding -Domain '' -EnvironmentId $envId -CurrentDomains @($null) -ManagedCertificates @()
Assert-Equal "$($nullArrBind.name)|$($nullArrBind.certificateId)" '|' 'empty domain with @($null) domains returns empty'
Assert-Throws {
    Resolve-CustomDomainBinding -Domain '' -EnvironmentId $envId `
        -CurrentDomains @(@{ name = 'draw.example.com'; bindingType = 'SniEnabled'; certificateId = $certInEnv.id }) `
        -ManagedCertificates @()
} 'Refusing to redeploy and unbind' 'empty domain refuses to unbind live custom domain'

# Resolve-GroupLookupResult
$secGrp = [pscustomobject]@{ id = '11111111-1111-1111-1111-111111111111'; displayName = 'Team'; securityEnabled = $true }
$secGrp2 = [pscustomobject]@{ id = '22222222-2222-2222-2222-222222222222'; displayName = 'Team'; securityEnabled = $true }
$distGrp = [pscustomobject]@{ id = '33333333-3333-3333-3333-333333333333'; displayName = 'Mail'; securityEnabled = $false }
$nullSecGrp = [pscustomobject]@{ id = '44444444-4444-4444-4444-444444444444'; displayName = 'Unknown'; securityEnabled = $null }
Assert-Equal (Resolve-GroupLookupResult -Query 'Team' -Groups @($secGrp)) $secGrp.id 'single security-enabled group resolves'
Assert-Throws { Resolve-GroupLookupResult -Query 'Missing' -Groups @() } 'not found' 'missing group rejected'
Assert-Throws { Resolve-GroupLookupResult -Query 'Team' -Groups @($secGrp, $secGrp2) } '11111111-1111-1111-1111-111111111111' 'ambiguous group lists IDs'
Assert-Throws { Resolve-GroupLookupResult -Query 'Mail' -Groups @($distGrp) } 'not security-enabled' 'non-security-enabled group rejected'
Assert-Throws { Resolve-GroupLookupResult -Query 'Unknown' -Groups @($nullSecGrp) } 'not security-enabled' 'null securityEnabled group rejected'

# Format-GroupAssignmentError
$licErr = Format-GroupAssignmentError -GroupRef 'Team' -RawError 'ERROR: Group-based assignment requires an Entra ID P1 license.'
Assert-Equal ($licErr -match 'Entra ID P1 or P2' -and $licErr -match '-AdditionalUsers') $true 'license error recommends -AdditionalUsers'
$genErr = Format-GroupAssignmentError -GroupRef 'Team' -RawError 'ERROR: Authorization_RequestDenied: Insufficient privileges.'
Assert-Equal ($genErr -match 'Authorization_RequestDenied' -and $genErr -match 'Entra ID Free' -and $genErr -match 'lacks permissions') $true 'generic 403 mentions both license and permissions'
$badReqErr = Format-GroupAssignmentError -GroupRef 'Team' -RawError 'ERROR: Request_BadRequest: Invalid request.'
Assert-Equal ($badReqErr -match 'Request_BadRequest' -and $badReqErr -match 'Entra ID Free' -and $badReqErr -match 'lacks permissions') $true 'generic Request_BadRequest mentions both license and permissions'
$emptyErr = Format-GroupAssignmentError -GroupRef 'Team' -RawError $null
Assert-Equal ($emptyErr -match 'no error details returned') $true 'null raw error handled cleanly'
$otherErr = Format-GroupAssignmentError -GroupRef 'Team' -RawError 'Network timeout (correlation 40312345)'
Assert-Equal ($otherErr -match 'correlation 40312345' -and $otherErr -notmatch 'Entra ID Free') $true 'unrelated error with 403 substring does not falsely claim license issue'

# Resolve-EntraAuthMode
$authFresh = Resolve-EntraAuthMode -BoundParams @{}
Assert-Equal "$($authFresh.authMode)|$($authFresh.useFederatedIdentityCredential)" 'fic|True' 'fresh default uses FIC'

$legacySecretEntra = [pscustomobject]@{ clientSecret = 'existing-secret' }
$authLegacy = Resolve-EntraAuthMode -EntraState $legacySecretEntra -BoundParams @{}
Assert-Equal "$($authLegacy.authMode)|$($authLegacy.useFederatedIdentityCredential)" 'clientSecret|False' 'legacy clientSecret state inherits clientSecret'

$authMigrate = Resolve-EntraAuthMode -UseClientSecret:$false -EntraState $legacySecretEntra -BoundParams @{ UseClientSecret = $false }
Assert-Equal "$($authMigrate.authMode)|$($authMigrate.useFederatedIdentityCredential)" 'fic|True' 'explicit -UseClientSecret:$false migrates legacy stack to FIC'

$authRotate = Resolve-EntraAuthMode -RotateSecret -EntraState ([pscustomobject]@{ authMode = 'fic' }) -BoundParams @{ RotateSecret = $true }
Assert-Equal $authRotate.authMode 'clientSecret' '-RotateSecret selects clientSecret'

$authInheritFic = Resolve-EntraAuthMode -EntraState ([pscustomobject]@{ authMode = 'fic' }) -DeployState ([pscustomobject]@{ authMode = 'fic' }) -BoundParams @{}
Assert-Equal $authInheritFic.authMode 'fic' 'saved fic inherits fic'

$authRollback = Resolve-EntraAuthMode -UseClientSecret -EntraState ([pscustomobject]@{ authMode = 'fic' }) -DeployState ([pscustomobject]@{ authMode = 'fic' }) -BoundParams @{ UseClientSecret = $true }
Assert-Equal "$($authRollback.authMode)|$($authRollback.useFederatedIdentityCredential)" 'clientSecret|False' '-UseClientSecret rolls back saved fic to clientSecret'

$authLegacyEmpty = Resolve-EntraAuthMode -EntraState ([pscustomobject]@{ clientSecret = '' }) -BoundParams @{}
Assert-Equal $authLegacyEmpty.authMode 'fic' 'legacy empty clientSecret defaults to fic'

Assert-Throws {
    Resolve-EntraAuthMode -EntraState ([pscustomobject]@{ authMode = 'fic' }) -DeployState ([pscustomobject]@{ authMode = 'clientSecret' }) -BoundParams @{}
} 'authMode differs' 'mismatched saved authMode rejected without explicit override'
Assert-Throws {
    Resolve-EntraAuthMode -UseClientSecret:$false -RotateSecret -BoundParams @{ UseClientSecret = $false; RotateSecret = $true }
} 'cannot be combined' '-RotateSecret rejected with -UseClientSecret:$false'
Assert-Throws {
    Resolve-EntraAuthMode -SecretYears 2 -BoundParams @{ SecretYears = 2 }
} 'only valid with -UseClientSecret' '-SecretYears rejected in fic mode'
Assert-Throws {
    Resolve-EntraAuthMode -UseClientSecret -SecretYears 0 -BoundParams @{ UseClientSecret = $true; SecretYears = 0 }
} 'at least 1' '-SecretYears < 1 rejected in clientSecret mode'
Assert-Throws {
    Resolve-EntraAuthMode -EntraState ([pscustomobject]@{ authMode = 'FIC' }) -BoundParams @{}
} 'Unknown authMode' 'unknown/uppercase entra authMode rejected'
Assert-Throws {
    Resolve-EntraAuthMode -DeployState ([pscustomobject]@{ authMode = 'bogus' }) -BoundParams @{}
} 'Unknown authMode' 'unknown deploy authMode rejected'

function Invoke-AuthModeWrapper {
    param([switch]$UseClientSecret, [switch]$RotateSecret, [AllowNull()]$EntraState = $null)
    return Resolve-EntraAuthMode -UseClientSecret:$UseClientSecret -RotateSecret:$RotateSecret -EntraState $EntraState -BoundParams $PSBoundParameters
}
$wrapMigrate = Invoke-AuthModeWrapper -UseClientSecret:$false -EntraState $legacySecretEntra
Assert-Equal $wrapMigrate.authMode 'fic' 'PSBoundParameters preserves explicit -UseClientSecret:$false'
$wrapInherit = Invoke-AuthModeWrapper -EntraState $legacySecretEntra
Assert-Equal $wrapInherit.authMode 'clientSecret' 'PSBoundParameters inherits legacy clientSecret when unbound'

# Resolve-FederatedCredentialSpec
$tid = '11111111-2222-3333-4444-555555555555'
$uamiPid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'
$ficPub = Resolve-FederatedCredentialSpec -NameSuffix 'abc123' -TenantId $tid -IdentityPrincipalId $uamiPid -CloudName 'AzureCloud' -LoginEndpoint 'https://LOGIN.MicrosoftOnline.com/'
Assert-Equal $ficPub.name 'aca-easyauth-uami-abc123' 'FIC name includes suffix'
Assert-Equal $ficPub.issuer "https://login.microsoftonline.com/$tid/v2.0" 'FIC issuer trims trailing slash and lowercases endpoint'
Assert-Equal $ficPub.subject $uamiPid.ToLowerInvariant() 'FIC subject lowercased'
Assert-ArrayEqual $ficPub.audiences @('api://AzureADTokenExchange') 'AzureCloud FIC audience'
Assert-Equal (($ficPub | ConvertTo-Json -Compress) -match '"audiences":\["api://AzureADTokenExchange"\]') $true 'audiences serializes as JSON array'

$ficGov = Resolve-FederatedCredentialSpec -NameSuffix 'gov1' -TenantId $tid -IdentityPrincipalId $uamiPid -CloudName 'AzureUSGovernment' -LoginEndpoint 'https://login.microsoftonline.us'
Assert-ArrayEqual $ficGov.audiences @('api://AzureADTokenExchangeUSGov') 'AzureUSGovernment FIC audience'
$ficCn = Resolve-FederatedCredentialSpec -NameSuffix 'chn12345' -TenantId $tid -IdentityPrincipalId $uamiPid -CloudName 'AzureChinaCloud' -LoginEndpoint 'https://login.chinacloudapi.cn'
Assert-ArrayEqual $ficCn.audiences @('api://AzureADTokenExchangeChina') 'AzureChinaCloud FIC audience'
Assert-Equal $ficCn.issuer "https://login.partner.microsoftonline.cn/$tid/v2.0" 'AzureChinaCloud maps legacy login.chinacloudapi.cn to Entra v2 issuer'

Assert-Throws {
    Resolve-FederatedCredentialSpec -NameSuffix 'abc123' -TenantId $tid -IdentityPrincipalId $uamiPid -CloudName 'AzureGermanCloud'
} 'Unsupported Azure cloud' 'unknown cloud rejected'
Assert-Throws {
    Resolve-FederatedCredentialSpec -NameSuffix 'BAD!' -TenantId $tid -IdentityPrincipalId $uamiPid
} 'Invalid NameSuffix' 'invalid NameSuffix rejected'
Assert-Throws {
    Resolve-FederatedCredentialSpec -NameSuffix 'abc123' -TenantId 'not-a-guid' -IdentityPrincipalId $uamiPid
} 'Invalid TenantId' 'invalid TenantId rejected'
Assert-Throws {
    Resolve-FederatedCredentialSpec -NameSuffix 'abc123' -TenantId $tid -IdentityPrincipalId 'not-a-guid'
} 'Invalid IdentityPrincipalId' 'invalid IdentityPrincipalId rejected'
Assert-Throws {
    Resolve-FederatedCredentialSpec -NameSuffix 'abc123' -TenantId $tid -IdentityPrincipalId $uamiPid -LoginEndpoint 'http://login.microsoftonline.com'
} 'Invalid LoginEndpoint' 'non-HTTPS login endpoint rejected'

# Get-FederatedCredentialAction
$createPlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @()
Assert-Equal $createPlan.action 'create' 'empty FIC list creates'
Assert-Equal $createPlan.payload.name $ficPub.name 'create payload includes name'

$exactCred = [pscustomobject]@{ id = 'cred-1'; name = $ficPub.name; issuer = $ficPub.issuer; subject = $ficPub.subject; audiences = @('api://AzureADTokenExchange') }
$noopPlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($exactCred)
Assert-Equal $noopPlan.action 'noop' 'exact case-sensitive FIC is noop'

$caseMismatchCred = [pscustomobject]@{ id = 'cred-2'; name = $ficPub.name; issuer = $ficPub.issuer; subject = $ficPub.subject.ToUpperInvariant(); audiences = @('api://AzureADTokenExchange') }
$casePlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($caseMismatchCred)
Assert-Equal "$($casePlan.action)|$($casePlan.targetId)|$($casePlan.payload.Contains('name'))" 'update|cred-2|False' 'case-mismatch subject triggers update without immutable name'

$collisionCred = [pscustomobject]@{ id = 'cred-3'; name = 'other-name'; issuer = $ficPub.issuer; subject = $ficPub.subject; audiences = @('api://wrong') }
$collisionPlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($collisionCred)
Assert-Equal "$($collisionPlan.action)|$($collisionPlan.targetId)|$($collisionPlan.payload.Contains('name'))" 'update|cred-3|False' '(issuer, subject) collision triggers update instead of create 409'

$staleNameCred = [pscustomobject]@{ id = 'cred-4'; name = $ficPub.name; issuer = $ficPub.issuer; subject = '99999999-9999-9999-9999-999999999999'; audiences = @('api://AzureADTokenExchange') }
$staleNamePlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($staleNameCred)
Assert-Equal "$($staleNamePlan.action)|$($staleNamePlan.targetId)|$($staleNamePlan.payload.Contains('name'))" 'update|cred-4|False' 'same name with stale subject triggers update without immutable name'

$exactOtherName = [pscustomobject]@{ id = 'cred-1b'; name = 'legacy-name'; issuer = $ficPub.issuer; subject = $ficPub.subject; audiences = @('api://AzureADTokenExchange') }
$noopOtherNamePlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($exactOtherName)
Assert-Equal "$($noopOtherNamePlan.action)|$($noopOtherNamePlan.existingName)" 'noop|legacy-name' 'exact match under different name is noop'

$nullAudCred = [pscustomobject]@{ id = 'cred-1c'; name = $ficPub.name; issuer = $ficPub.issuer; subject = $ficPub.subject; audiences = $null }
$nullAudPlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($nullAudCred)
Assert-Equal "$($nullAudPlan.action)|$($nullAudPlan.targetId)" 'update|cred-1c' 'null audiences triggers update'

$multiAudCred = [pscustomobject]@{ id = 'cred-1d'; name = $ficPub.name; issuer = $ficPub.issuer; subject = $ficPub.subject; audiences = @('api://AzureADTokenExchange', 'api://extra') }
$multiAudPlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($multiAudCred)
Assert-Equal "$($multiAudPlan.action)|$($multiAudPlan.targetId)" 'update|cred-1d' 'multi-element audiences triggers update'

$caseNameCred = [pscustomobject]@{ id = 'cred-4b'; name = $ficPub.name.ToUpperInvariant(); issuer = $ficPub.issuer; subject = '99999999-9999-9999-9999-999999999999'; audiences = @('api://AzureADTokenExchange') }
$caseNamePlan = Get-FederatedCredentialAction -Spec $ficPub -ExistingCredentials @($caseNameCred)
Assert-Equal "$($caseNamePlan.action)|$($caseNamePlan.targetId)|$($caseNamePlan.payload.Contains('name'))" 'update|cred-4b|False' 'case-insensitive name match triggers update without immutable name'

# Format-LegacySecretCleanupHints & Format-FederatedCredentialError
$hintLines = @(Format-LegacySecretCleanupHints -AppId $tid -PasswordCredentials @(
    [pscustomobject]@{ keyId = '22222222-2222-2222-2222-222222222222'; displayName = $null; endDateTime = "2027-10-20T00:00:00Z`nrm -rf /" },
    [pscustomobject]@{ keyId = '33333333-3333-3333-3333-333333333333'; displayName = "line1`r`nline2"; endDateTime = '2027-10-21T00:00:00Z' },
    [pscustomobject]@{ keyId = 'not-a-guid'; displayName = 'skip-me' }
) -HasLocalSecret $true)
$hintText = $hintLines -join "`n"
Assert-Equal ($hintText -match '22222222-2222-2222-2222-222222222222') $true 'cleanup hint includes valid keyId'
Assert-Equal ($hintText -match 'not-a-guid') $false 'cleanup hint skips invalid keyId'
Assert-Equal ($hintText -match '\(unnamed\)') $true 'cleanup hint tolerates null displayName'
Assert-Equal ($hintText -match 'entra-app\.local\.json') $true 'cleanup hint mentions local secret cleanup'
Assert-Equal ($hintLines.Count -eq 5) $true 'cleanup hint strips newlines from displayName and endDateTime'

$localOnlyHints = @(Format-LegacySecretCleanupHints -AppId $tid -PasswordCredentials @() -HasLocalSecret $true)
Assert-Equal ($localOnlyHints.Count -eq 1 -and $localOnlyHints[0] -match 'entra-app\.local\.json') $true 'empty credentials with local secret prints local cleanup hint only'
Assert-Throws {
    Format-LegacySecretCleanupHints -AppId 'not-a-guid' -PasswordCredentials @() -HasLocalSecret $true
} 'Invalid AppId' 'invalid AppId rejected in cleanup hints'

$ficErr = Format-FederatedCredentialError -Action 'create' -AppId $tid -RawError 'Insufficient privileges'
Assert-Equal ($ficErr -match '20 federated identity credentials' -and $ficErr -match '-UseClientSecret') $true 'FIC error includes quota and fallback guidance'

# Get-AuthConfigRegistration (PS 7.0-safe, avoids null-conditional variable-name trap)
$populatedAuth = [pscustomobject]@{
    properties = [pscustomobject]@{
        identityProviders = [pscustomobject]@{
            azureActiveDirectory = [pscustomobject]@{
                registration = [pscustomobject]@{ clientSecretSettingName = 'entra-client-secret' }
            }
        }
    }
}
$foundReg = Get-AuthConfigRegistration -AuthConfig $populatedAuth
Assert-Equal ($null -ne $foundReg -and $foundReg.clientSecretSettingName -ceq 'entra-client-secret') $true 'Get-AuthConfigRegistration returns populated registration'
Assert-Equal (Get-AuthConfigRegistration -AuthConfig $null) $null 'Get-AuthConfigRegistration returns null for null input'
Assert-Equal (Get-AuthConfigRegistration -AuthConfig ([pscustomobject]@{})) $null 'Get-AuthConfigRegistration returns null for empty object'
Assert-Equal (Get-AuthConfigRegistration -AuthConfig ([pscustomobject]@{ properties = [pscustomobject]@{} })) $null 'Get-AuthConfigRegistration returns null when identityProviders missing'
Assert-Equal (Get-AuthConfigRegistration -AuthConfig ([pscustomobject]@{ properties = [pscustomobject]@{ identityProviders = [pscustomobject]@{} } })) $null 'Get-AuthConfigRegistration returns null when azureActiveDirectory missing'
Assert-Equal (Get-AuthConfigRegistration -AuthConfig ([pscustomobject]@{ properties = [pscustomobject]@{ identityProviders = [pscustomobject]@{ azureActiveDirectory = [pscustomobject]@{} } } })) $null 'Get-AuthConfigRegistration returns null when registration missing'

# Test-ArmNotFoundError
Assert-Equal (Test-ArmNotFoundError 'ResourceNotFound: The Resource was not found.') $true 'matches ResourceNotFound'
Assert-Equal (Test-ArmNotFoundError 'ParentResourceNotFound') $true 'matches ParentResourceNotFound'
Assert-Equal (Test-ArmNotFoundError 'ERROR: Not Found') $true 'matches Not Found'
Assert-Equal (Test-ArmNotFoundError 'ERROR: NotFound') $true 'matches NotFound'
Assert-Equal (Test-ArmNotFoundError 'HTTP 404 from ARM') $true 'matches HTTP 404'
Assert-Equal (Test-ArmNotFoundError '{"status": 404}') $true 'matches JSON status 404'
Assert-Equal (Test-ArmNotFoundError '404 Client Error: Not Found') $true 'matches 404 Client Error'
Assert-Equal (Test-ArmNotFoundError '') $false 'empty error is not 404'
Assert-Equal (Test-ArmNotFoundError 'Forbidden (correlation 12340499)') $false '403 with 404 in correlation ID is not 404'
Assert-Equal (Test-ArmNotFoundError 'InternalServerError id=404123') $false '500 with 404 in id is not 404'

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
