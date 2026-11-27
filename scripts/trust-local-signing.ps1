[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [ValidateSet('LocalMachine', 'CurrentUser')][string]$Scope = 'LocalMachine',
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Replaced by the local build; accepts only this specific public certificate.
$expectedThumbprint = '__NEXUS_LOCAL_THUMBPRINT__'
try {
    if ($expectedThumbprint -notmatch '^[A-F0-9]{40}$') { throw 'Use the trust script supplied with a locally signed Nexus build.' }
    if ($Scope -eq 'LocalMachine' -and !$WhatIfPreference) {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'Open PowerShell as administrator and run this script again to configure trust for this PC.'
        }
    }
    if ($Remove) {
        foreach ($store in @('TrustedPublisher', 'Root')) {
            $item = "Cert:\$Scope\$store\$expectedThumbprint"
            if ((Test-Path -LiteralPath $item) -and $PSCmdlet.ShouldProcess($item, 'Remove Nexus signing trust')) {
                Remove-Item -LiteralPath $item
            }
        }
        if (!$WhatIfPreference) {
            @{ Computer = $env:COMPUTERNAME; Scope = $Scope; Thumbprint = $expectedThumbprint;
               RootTrusted = (Test-Path -LiteralPath "Cert:\$Scope\Root\$expectedThumbprint");
               PublisherTrusted = (Test-Path -LiteralPath "Cert:\$Scope\TrustedPublisher\$expectedThumbprint");
               VerifiedAt = (Get-Date).ToUniversalTime().ToString('o') } |
                ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'Trust-Result.json') -Encoding UTF8
        }
        Write-Output 'Nexus signing trust removal complete. Existing program files were not changed.'
        exit 0
    }
    $publicPath = Join-Path $PSScriptRoot 'NexusLocalSigning.cer'
    $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2($publicPath)
    if ($cert.Thumbprint -ne $expectedThumbprint -or $cert.HasPrivateKey) { throw 'The public certificate does not match this Nexus trust script.' }
    if ($cert.NotBefore -gt (Get-Date) -or $cert.NotAfter -le (Get-Date)) { throw 'The Nexus certificate is not currently valid.' }
    $codeSigning = @($cert.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } |
        ForEach-Object { $_.EnhancedKeyUsages } | Where-Object { $_.Value -eq '1.3.6.1.5.5.7.3.3' })
    if (!$codeSigning.Count) { throw 'This is not a code-signing certificate.' }
    foreach ($store in @('Root', 'TrustedPublisher')) {
        $destination = "Cert:\$Scope\$store"
        if (!(Test-Path -LiteralPath "$destination\$expectedThumbprint") -and $PSCmdlet.ShouldProcess($destination, "Trust Nexus certificate $expectedThumbprint")) {
            Import-Certificate -FilePath $publicPath -CertStoreLocation $destination | Out-Null
        }
    }
    if ($WhatIfPreference) {
        Write-Output 'Preview complete. No certificate trust was changed.'
        exit 0
    }
    $rootTrusted = Test-Path -LiteralPath "Cert:\$Scope\Root\$expectedThumbprint"
    $publisherTrusted = Test-Path -LiteralPath "Cert:\$Scope\TrustedPublisher\$expectedThumbprint"
    if (!$rootTrusted -or !$publisherTrusted) { throw 'Certificate trust installation could not be verified.' }
    @{ Computer = $env:COMPUTERNAME; Scope = $Scope; Thumbprint = $expectedThumbprint;
       RootTrusted = $rootTrusted; PublisherTrusted = $publisherTrusted; VerifiedAt = (Get-Date).ToUniversalTime().ToString('o') } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'Trust-Result.json') -Encoding UTF8
    Write-Output "Nexus certificate trust configured for $Scope."
    Write-Output 'SmartScreen and Smart App Control use additional checks; local trust does not guarantee acceptance.'
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
