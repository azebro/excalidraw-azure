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
    $Object | ConvertTo-Json | Set-Content -Path $Path -Encoding utf8
    # Restrict the file to the current user - it contains secrets. icacls only
    # rewrites the DACL (Set-Acl round-trips the SACL too, which needs
    # SeSecurityPrivilege on files whose ACL was already protected).
    if ($IsWindows) {
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $out = & icacls $Path /inheritance:r /grant:r "${me}:(F)" 2>&1
        if ($LASTEXITCODE -ne 0) { throw "icacls failed for ${Path}: $out" }
    } else {
        chmod 600 $Path
    }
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
