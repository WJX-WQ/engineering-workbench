param([Parameter(Mandatory=$true)][string]$InputFile)
$ErrorActionPreference = 'Stop'
foreach ($name in @('TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'TAURI_PRIVATE_KEY', 'TAURI_PRIVATE_KEY_PATH', 'TAURI_KEY_PASSWORD', 'WORKBENCH_WINDOWS_PFX_BASE64', 'WORKBENCH_WINDOWS_PFX_PASSWORD')) {
  [Environment]::SetEnvironmentVariable($name, $null, 'Process')
}
. (Join-Path $PSScriptRoot 'rust-windows-signing.ps1')
$path = Resolve-WorkbenchPeFile $InputFile
$thumbprint = if ($env:WORKBENCH_WINDOWS_CERT_SHA1) { $env:WORKBENCH_WINDOWS_CERT_SHA1.Trim().ToUpperInvariant() } else { '' }
$pin = if ($env:WORKBENCH_WINDOWS_PUBLISHER_SHA256) { $env:WORKBENCH_WINDOWS_PUBLISHER_SHA256.Trim().ToUpperInvariant() } else { '' }
if ($thumbprint -notmatch '^[A-F0-9]{40}$' -or $pin -notmatch '^[A-F0-9]{64}$') { throw 'Signing requires WORKBENCH_WINDOWS_CERT_SHA1 and WORKBENCH_WINDOWS_PUBLISHER_SHA256.' }
$certificate = Get-Item -LiteralPath ('Cert:\CurrentUser\My\' + $thumbprint) -ErrorAction Stop
if (-not $certificate.HasPrivateKey) { throw 'The configured CurrentUser code-signing certificate has no private key.' }
if (-not (Test-WorkbenchCodeSigningEku $certificate)) { throw 'The certificate does not explicitly allow code signing.' }
if ((Get-WorkbenchCertificateSha256 $certificate) -cne $pin) { throw 'The signing certificate does not match the publisher SHA-256 pin.' }
if ($certificate.NotBefore.ToUniversalTime() -gt [datetime]::UtcNow -or $certificate.NotAfter.ToUniversalTime() -lt [datetime]::UtcNow) { throw 'The code-signing certificate is not currently valid.' }
$timestamp = if ($env:WORKBENCH_WINDOWS_TIMESTAMP_URL) { $env:WORKBENCH_WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
$uri = $null
if (-not [uri]::TryCreate($timestamp, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @('https','http') -or $uri.UserInfo -or $uri.Fragment) { throw 'An absolute HTTP(S) RFC3161 timestamp URL is required.' }
$tool = Resolve-WorkbenchSignTool
# Select the existing key by thumbprint. No password or PFX contents enter process arguments.
& $tool sign /sha1 $thumbprint /s My /fd SHA256 /tr $timestamp /td SHA256 $path
if ($LASTEXITCODE -ne 0) { throw ('SignTool signing failed with exit code {0}.' -f $LASTEXITCODE) }
& powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'check-rust-authenticode.ps1') -InputFile $path -RequireValid -ExpectedPublisherSha256 $pin
if ($LASTEXITCODE -ne 0) { throw 'The signed executable failed publisher, timestamp or trust verification.' }
