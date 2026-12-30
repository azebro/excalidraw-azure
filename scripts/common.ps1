#Requires -Version 7.0
# Shared helpers for the deployment scripts.

function Invoke-AcrBuild {
    <#
      Builds an image with ACR Tasks without streaming logs through the az CLI.
      az.cmd runs Python in isolated mode (-I), so PYTHONIOENCODING is ignored
      and log streaming crashes on non-ASCII output (e.g. the check-mark Vite prints) whenever
      stdout is redirected. Instead: queue (--no-wait), poll the run status,
      then download the full log via the run's log SAS URL and save it.
    #>
    param(
        [Parameter(Mandatory)][string]$Registry,
        [Parameter(Mandatory)][string]$Image,
        [Parameter(Mandatory)][string]$Context,
        [Parameter(Mandatory)][string]$LogDir,
        [int]$TimeoutMinutes = 60
    )
    # With --no-wait the run id is only reported on stderr ("Queued a build with ID: xx").
    $out = & az acr build --registry $Registry --image $Image --platform linux/amd64 `
        --timeout ($TimeoutMinutes * 60) --no-wait $Context 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "az acr build failed to queue ${Image}:`n$($out -join "`n")" }
    $m = [regex]::Match(($out -join "`n"), 'Queued a build with ID:\s*(\S+)')
    if (-not $m.Success) { throw "Could not find the ACR run id in az output for ${Image}:`n$($out -join "`n")" }
    $runId = $m.Groups[1].Value
    Write-Host "     queued ACR run $runId" -ForegroundColor DarkGray

    $started = Get-Date
    $terminal = 'Succeeded', 'Failed', 'Canceled', 'Error', 'Timeout'
    do {
        Start-Sleep -Seconds 15
        $status = Invoke-Az acr task show-run --registry $Registry --run-id $runId --query status -o tsv
        Write-Host ("     {0,-9} {1:mm\:ss}" -f $status, ((Get-Date) - $started)) -ForegroundColor DarkGray
    } while ($status -notin $terminal -and ((Get-Date) - $started).TotalMinutes -lt ($TimeoutMinutes + 5))

    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $logFile = Join-Path $LogDir "acr-$runId-$($Image -replace '[:/]', '_').log"
    try {
        $registryId = Invoke-Az acr show --name $Registry --query id -o tsv
        $sas = Invoke-Az rest --method post `
            --url "https://management.azure.com$registryId/runs/$runId/listLogSasUrl?api-version=2019-06-01-preview" `
            --query logLink -o tsv
        (Invoke-WebRequest -Uri $sas -UseBasicParsing).Content | Set-Content -Path $logFile -Encoding utf8
        Write-Host "     log: $logFile" -ForegroundColor DarkGray
    } catch {
        Write-Warning "Could not download build log for run ${runId}: $($_.Exception.Message)"
    }

    if ($status -ne 'Succeeded') {
        if (Test-Path $logFile) {
            Write-Host "----- last 60 log lines -----" -ForegroundColor Red
            Get-Content $logFile -Tail 60 | Write-Host
        }
        throw "ACR build $runId for $Image ended with status '$status'"
    }
}

function Invoke-Az {
    # Runs an az CLI command and throws if it exits non-zero.
    # $ErrorActionPreference = 'Stop' does not reliably turn native-process
    # failures into terminating errors, so every az call goes through here.
    # Deliberately a simple (non-advanced) function so that az-style flags
    # such as --id / -o are passed through untouched via $args.
    $output = & az @args
    if ($LASTEXITCODE -ne 0) {
        throw "az $($args[0..1] -join ' ') failed with exit code $LASTEXITCODE"
    }
    return $output
}

function Set-TargetSubscription {
    param([Parameter(Mandatory)][string]$SubscriptionId)
    Invoke-Az account set --subscription $SubscriptionId | Out-Null
    $account = Invoke-Az account show -o json | ConvertFrom-Json
    if ($account.id -ne $SubscriptionId) {
        throw "Active subscription is $($account.id), expected $SubscriptionId"
    }
    Write-Host "Signed in as $($account.user.name) | tenant: $($account.tenantId) | subscription: $($account.name) ($($account.id))" -ForegroundColor Cyan
    return $account
}

function Read-LocalJson {
    param([Parameter(Mandatory)][string]$Path)
    if (Test-Path $Path) { return Get-Content $Path -Raw | ConvertFrom-Json }
    return $null
}

function Write-LocalJson {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Object)
    # Create (if needed) and lock down permissions BEFORE writing secrets so
    # there is no world-readable window (especially in shared temp dirs).
    # icacls only rewrites the DACL (Set-Acl round-trips the SACL too, which
    # needs SeSecurityPrivilege on files whose ACL was already protected).
    $created = $false
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType File -Path $Path | Out-Null
        $created = $true
    }
    try {
        if ($IsWindows) {
            $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
            $out = & icacls $Path /inheritance:r /grant:r "${me}:(F)" 2>&1
            if ($LASTEXITCODE -ne 0) { throw "icacls failed for ${Path}: $out" }
        } else {
            $out = & chmod 600 -- $Path 2>&1
            if ($LASTEXITCODE -ne 0) { throw "chmod 600 failed for ${Path}: $out" }
        }
        $Object | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Path -Encoding utf8
    } catch {
        if ($created) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }
        throw
    }
}

function ConvertFrom-QuotedTxtRecord {
    <#
      Extracts and concatenates quoted TXT record chunks on a single line
      (as returned by dig/nslookup) while unescaping backslash-escaped chars.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param([Parameter(Mandatory)][string]$Line)
    $txtMatches = [regex]::Matches($Line, '"((?:[^"\\]|\\.)*)"')
    if ($txtMatches.Count -gt 0) {
        return -join ($txtMatches | ForEach-Object { [regex]::Replace($_.Groups[1].Value, '\\(.)', '$1') })
    }
    return $Line.Trim()
}

function ConvertFrom-DigOutput {
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [AllowNull()][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Mandatory)][ValidateSet('CNAME', 'TXT')][string]$Type
    )
    $values = @()
    foreach ($raw in @($Lines)) {
        $line = "$raw".Trim()
        if (-not $line -or $line.StartsWith(';')) { continue }
        if ($Type -eq 'CNAME') {
            $val = $line.TrimEnd('.')
            if ($val) { $values += $val }
        } else {
            $val = ConvertFrom-QuotedTxtRecord -Line $line
            if ($val) { $values += $val }
        }
    }
    return $values
}

function ConvertFrom-NslookupOutput {
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [AllowNull()][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Mandatory)][ValidateSet('CNAME', 'TXT')][string]$Type
    )
    $values = @()
    foreach ($raw in @($Lines)) {
        $line = "$raw".Trim()
        if (-not $line) { continue }
        if ($Type -eq 'CNAME') {
            $m = [regex]::Match($line, 'canonical name\s*=\s*(\S+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
            if ($m.Success) {
                $val = $m.Groups[1].Value.TrimEnd('.')
                if ($val) { $values += $val }
            }
        } else {
            $m = [regex]::Match($line, 'text\s*=\s*(.+)$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
            if ($m.Success) {
                $val = ConvertFrom-QuotedTxtRecord -Line $m.Groups[1].Value
                if ($val) { $values += $val }
            }
        }
    }
    return $values
}

function Resolve-DnsRecord {
    <#
    .SYNOPSIS
      Cross-platform DNS lookup for CNAME and TXT records.
    .DESCRIPTION
      Uses Resolve-DnsName on Windows, and dig (falling back to nslookup) on
      Linux/macOS. Returns an empty array when no matching record exists
      (including NXDOMAIN/NODATA). Throws ErrorId 'DnsToolNotFound' if neither
      dig nor nslookup is installed on non-Windows.
    #>
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Name,
        [Parameter(Mandatory)][ValidateSet('CNAME', 'TXT')][string]$Type
    )
    $PSNativeCommandUseErrorActionPreference = $false
    $cleanName = $Name.Trim()
    if (-not $cleanName -or $cleanName -match '^[-+@]' -or $cleanName -match '\s') {
        throw "Invalid DNS name: '$Name'"
    }
    if ($IsWindows) {
        try {
            $records = @(Resolve-DnsName -Name $cleanName -Type $Type -DnsOnly -ErrorAction Stop)
        } catch {
            # NXDOMAIN / DNS_INFO_NO_RECORDS: treat as not resolvable yet.
            return @()
        }
        if ($Type -eq 'CNAME') {
            $values = @($records | Where-Object { $_.Type -eq 'CNAME' -and $_.NameHost } | ForEach-Object { $_.NameHost.TrimEnd('.') })
            return $values
        }
        $values = @($records | Where-Object { $_.Type -eq 'TXT' -and $_.Strings } | ForEach-Object { $_.Strings -join '' })
        return $values
    }

    if (Get-Command dig -ErrorAction SilentlyContinue) {
        $out = @(& dig +short +tries=2 +time=5 $cleanName $Type 2>&1 | ForEach-Object { "$_" })
        if ($LASTEXITCODE -ne 0) {
            throw "dig lookup for $Type $cleanName failed (exit $LASTEXITCODE): $($out -join ' ')"
        }
        $parsed = @(ConvertFrom-DigOutput -Lines $out -Type $Type)
        return $parsed
    }

    if (Get-Command nslookup -ErrorAction SilentlyContinue) {
        $out = @(& nslookup "-type=$Type" $cleanName 2>&1 | ForEach-Object { "$_" })
        $joined = $out -join "`n"
        $parsed = @(ConvertFrom-NslookupOutput -Lines $out -Type $Type)
        if ($LASTEXITCODE -ne 0 -and $parsed.Count -eq 0 -and $joined -notmatch "NXDOMAIN|can't find|No answer|Non-existent domain") {
            throw "nslookup for $Type $cleanName failed (exit $LASTEXITCODE): $joined"
        }
        return $parsed
    }

    $err = [System.Management.Automation.ErrorRecord]::new(
        [System.InvalidOperationException]::new("Neither 'dig' nor 'nslookup' is installed; cannot verify DNS records on this platform."),
        'DnsToolNotFound',
        [System.Management.Automation.ErrorCategory]::ResourceUnavailable,
        $cleanName
    )
    $PSCmdlet.ThrowTerminatingError($err)
}

function Resolve-CustomDomainBinding {
    <#
    .SYNOPSIS
      Decides which custom domain binding app.bicep must declare so that a
      redeploy keeps it. ingress.customDomains is replaced on every
      deployment, so anything not declared is unbound.
    .DESCRIPTION
      The live app's binding is authoritative; a Succeeded managed
      certificate restores a binding that was dropped. Throws instead of
      guessing whenever the state is ambiguous, because returning "no domain"
      for a live binding takes the site offline.
    .OUTPUTS
      [hashtable] @{ name; certificateId } - empty name means no custom
      domain yet (first deployment; 3-configure-custom-domain.ps1 binds it),
      and a name without certificateId keeps a hostname whose certificate is
      still being issued.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)][string]$Domain,
        [Parameter(Mandatory)][string]$EnvironmentId,
        # The app's ingress.customDomains; $null when the app doesn't exist yet.
        [AllowNull()][object[]]$CurrentDomains,
        [AllowNull()][object[]]$ManagedCertificates
    )
    $envPrefix = "$($EnvironmentId.TrimEnd('/'))/"
    $inEnvironment = { param($id) $id -and $id.StartsWith($envPrefix, [StringComparison]::OrdinalIgnoreCase) }

    $others = @($CurrentDomains | Where-Object { $_ -and $_.name -ine $Domain })
    if ($others.Count) {
        throw "The app has custom domain(s) other than ${Domain}: $($others.name -join ', '). app.bicep manages exactly one; remove them or extend the template."
    }
    $current = @($CurrentDomains | Where-Object { $_ -and $_.name -ieq $Domain }) | Select-Object -First 1
    if ($current -and $current.bindingType -eq 'SniEnabled') {
        if (-not (& $inEnvironment $current.certificateId)) {
            throw "$Domain is bound to certificate '$($current.certificateId)', which is not in environment $EnvironmentId. Refusing to redeploy without it."
        }
        return @{ name = $current.name; certificateId = $current.certificateId }
    }
    $issued = @($ManagedCertificates | Where-Object {
            $_ -and $_.properties.subjectName -ieq $Domain -and
            $_.properties.provisioningState -eq 'Succeeded' -and (& $inEnvironment $_.id)
        })
    if ($issued.Count) {
        # Restores a dropped binding, or completes one whose certificate was
        # issued after 3-configure-custom-domain.ps1 stopped waiting.
        return @{ name = $Domain; certificateId = $issued[0].id }
    }
    if ($current) {
        return @{ name = $current.name; certificateId = '' }
    }
    return @{ name = ''; certificateId = '' }
}

function Test-DomainTls {
    <#
    .SYNOPSIS
      Returns $true once https://<Domain> presents a valid certificate for
      the domain (retrying for about 2.5 minutes while a binding propagates).
    #>
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)][string]$Domain,
        [int]$Attempts = 10
    )
    for ($i = 0; $i -lt $Attempts; $i++) {
        $tcp = $null; $ssl = $null
        try {
            $tcp = [Net.Sockets.TcpClient]::new($Domain, 443)
            $ssl = [Net.Security.SslStream]::new($tcp.GetStream())
            $ssl.AuthenticateAsClient($Domain)
            $c = [Security.Cryptography.X509Certificates.X509Certificate2]::new($ssl.RemoteCertificate)
            Write-Host "TLS OK: $($c.Subject), issuer $($c.Issuer), expires $($c.NotAfter.ToString('yyyy-MM-dd'))" -ForegroundColor Green
            return $true
        } catch {
            if ($i -lt $Attempts - 1) { Start-Sleep -Seconds 15 }
        } finally {
            if ($ssl) { $ssl.Dispose() }; if ($tcp) { $tcp.Dispose() }
        }
    }
    return $false
}
