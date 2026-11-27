param(
    [ValidateSet('Check', 'Sign', 'Verify')][string]$Action = 'Check',
    [string]$Path,
    [switch]$AllowLocalCertificate
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Find-SignTool {
    if ($env:NEXUS_SIGNTOOL) {
        return (Get-Item -LiteralPath $env:NEXUS_SIGNTOOL -ErrorAction Stop).FullName
    }
    $command = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    $sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $versions = Get-ChildItem -LiteralPath $sdk -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.Name } -Descending
    foreach ($version in $versions) {
        $candidate = Join-Path $version.FullName 'x64\signtool.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    throw 'Install the Windows SDK Signing Tools or set NEXUS_SIGNTOOL to signtool.exe.'
}

function Assert-Signature([string]$File) {
    & $script:signTool verify /pa /all /tw $File
    if ($LASTEXITCODE -ne 0) { throw "Signature or timestamp verification failed: $File" }
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate) {
        throw "A trusted, timestamped Authenticode signature is required: $File"
    }
    if ($env:NEXUS_SIGN_CERT_THUMBPRINT -and $signature.SignerCertificate.Thumbprint -ne $script:thumbprint) {
        throw "The file was signed by a different certificate: $File"
    }
}

try {
    $signTool = Find-SignTool
    $thumbprint = ($env:NEXUS_SIGN_CERT_THUMBPRINT -replace '\s', '').ToUpperInvariant()
    $cloud = [bool]($env:NEXUS_SIGN_DLIB -or $env:NEXUS_SIGN_METADATA)
    if ($thumbprint -and $cloud) { throw 'Choose a certificate thumbprint OR an Artifact Signing profile, not both.' }

    # Verification needs no private key or cloud login.
    if ($Action -eq 'Verify') {
        if (!$Path) { throw 'A file path is required for signature verification.' }
        Assert-Signature (Get-Item -LiteralPath $Path -ErrorAction Stop).FullName
        exit 0
    }

    if (!$thumbprint -and !$cloud) {
        throw 'No signing identity configured. Set NEXUS_SIGN_CERT_THUMBPRINT for an installed code-signing certificate, or NEXUS_SIGN_DLIB and NEXUS_SIGN_METADATA for Azure Artifact Signing. See README.md. No unsigned release will be produced.'
    }

    $identityArgs = @()
    if ($cloud) {
        if (!$env:NEXUS_SIGN_DLIB -or !$env:NEXUS_SIGN_METADATA) {
            throw 'Azure Artifact Signing requires both NEXUS_SIGN_DLIB and NEXUS_SIGN_METADATA.'
        }
        $dlib = (Get-Item -LiteralPath $env:NEXUS_SIGN_DLIB -ErrorAction Stop).FullName
        $metadataFile = (Get-Item -LiteralPath $env:NEXUS_SIGN_METADATA -ErrorAction Stop).FullName
        $metadata = Get-Content -LiteralPath $metadataFile -Raw | ConvertFrom-Json
        foreach ($field in @('Endpoint', 'CodeSigningAccountName', 'CertificateProfileName')) {
            if (!$metadata.PSObject.Properties[$field] -or !($metadata.$field -is [string]) -or [string]::IsNullOrWhiteSpace($metadata.$field)) {
                throw "Artifact Signing metadata is missing $field."
            }
        }
        $endpoint = [uri]$metadata.Endpoint
        if (!$endpoint.IsAbsoluteUri -or $endpoint.Scheme -ne 'https') {
            throw 'Artifact Signing Endpoint must be an absolute HTTPS URL.'
        }
        $identityArgs = @('/dlib', $dlib, '/dmdf', $metadataFile)
        $timestamp = 'http://timestamp.acs.microsoft.com'
    } else {
        if ($thumbprint -notmatch '^[A-F0-9]{40}$') { throw 'NEXUS_SIGN_CERT_THUMBPRINT must contain 40 hexadecimal characters.' }
        $store = 'CurrentUser'
        if ($env:NEXUS_SIGN_CERT_STORE) { $store = $env:NEXUS_SIGN_CERT_STORE }
        if ($store -notin @('CurrentUser', 'LocalMachine')) { throw 'NEXUS_SIGN_CERT_STORE must be CurrentUser or LocalMachine.' }
        $cert = Get-ChildItem "Cert:\$store\My" -CodeSigningCert | Where-Object { $_.Thumbprint -eq $thumbprint } | Select-Object -First 1
        if (!$cert) { throw "The code-signing certificate was not found in Cert:\$store\My." }
        if (!$cert.HasPrivateKey) { throw 'The selected code-signing certificate has no accessible private key.' }
        $now = Get-Date
        if ($now -lt $cert.NotBefore -or $now -ge $cert.NotAfter) { throw 'The selected code-signing certificate is not currently valid.' }
        if ($cert.Subject -eq $cert.Issuer -and !$AllowLocalCertificate) { throw 'Self-signed certificates require the explicit --local-sign build option.' }
        if (!$cert.Verify()) { throw 'The selected certificate is not trusted by this Windows account.' }
        $identityArgs = @('/sha1', $thumbprint, '/s', 'My')
        if ($store -eq 'LocalMachine') { $identityArgs += '/sm' }
        $timestamp = 'http://timestamp.digicert.com'
    }
    if ($env:NEXUS_SIGN_TIMESTAMP_URL) { $timestamp = $env:NEXUS_SIGN_TIMESTAMP_URL }
    $timestampUri = [uri]$timestamp
    if (!$timestampUri.IsAbsoluteUri -or $timestampUri.Scheme -notin @('http', 'https')) {
        throw 'NEXUS_SIGN_TIMESTAMP_URL must be an absolute HTTP or HTTPS RFC 3161 timestamp URL.'
    }
    if ($Action -eq 'Check') {
        Write-Output 'Signing configuration checked. Private-key/cloud access is verified when signing.'
        exit 0
    }
    if (!$Path) { throw 'A file path is required for signing.' }
    $file = (Get-Item -LiteralPath $Path -ErrorAction Stop).FullName
    $signArgs = @('sign', '/fd', 'SHA256', '/tr', $timestamp, '/td', 'SHA256', '/d', 'Nexus Server') + $identityArgs + @($file)
    & $signTool @signArgs
    if ($LASTEXITCODE -ne 0) { throw "Signing or timestamping failed: $file" }
    Assert-Signature $file
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
