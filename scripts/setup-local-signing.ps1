# Creates or reuses a code-signing identity for PCs whose trust you manage.
# The private key is non-exportable and stays in CurrentUser\My on this PC.
param([Parameter(Mandatory = $true)][string]$Directory)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
try {
    New-Item -ItemType Directory -Path $Directory -Force | Out-Null
    $metadataPath = Join-Path $Directory 'identity.json'
    $cert = $null
    if (Test-Path -LiteralPath $metadataPath) {
        $metadata = Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json
        if ($metadata.Thumbprint -notmatch '^[A-Fa-f0-9]{40}$') { throw 'Invalid local signing identity file.' }
        $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($metadata.Thumbprint)" -ErrorAction Stop
        if (!$cert.HasPrivateKey -or $cert.NotAfter -le (Get-Date)) {
            throw 'The existing local signing identity is expired or its private key is unavailable. Restore the signing account or explicitly create a replacement identity.'
        }
    } else {
        $cert = New-SelfSignedCertificate -Type CodeSigningCert `
            -Subject 'CN=Nexus Server Local Signing' -FriendlyName 'Nexus Server - privately managed PCs' `
            -CertStoreLocation 'Cert:\CurrentUser\My' -KeyAlgorithm RSA -KeyLength 3072 `
            -HashAlgorithm SHA256 -KeyExportPolicy NonExportable `
            -NotAfter (Get-Date).AddYears(3)
        @{ Thumbprint = $cert.Thumbprint; Subject = $cert.Subject; Expires = $cert.NotAfter.ToUniversalTime().ToString('o') } |
            ConvertTo-Json | Set-Content -LiteralPath $metadataPath -Encoding UTF8
    }
    $publicPath = Join-Path $Directory 'NexusLocalSigning.cer'
    Export-Certificate -Cert $cert -FilePath $publicPath -Force | Out-Null
    # User-scoped trust lets this account validate the build. The distributed trust
    # script separately installs machine-wide trust for installation on owned PCs.
    foreach ($store in @('Root', 'TrustedPublisher')) {
        if (!(Test-Path -LiteralPath "Cert:\CurrentUser\$store\$($cert.Thumbprint)")) {
            if ($store -eq 'Root') {
                Write-Output 'Windows may ask you to confirm trust for Nexus Server Local Signing.'
                & certutil.exe -user -f -addstore Root $publicPath
                if ($LASTEXITCODE -ne 0) { throw 'Windows did not accept the Nexus certificate trust request.' }
            } else {
                Import-Certificate -FilePath $publicPath -CertStoreLocation "Cert:\CurrentUser\$store" | Out-Null
            }
        }
    }
    Write-Output "Local signing identity ready: $($cert.Thumbprint)"
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
