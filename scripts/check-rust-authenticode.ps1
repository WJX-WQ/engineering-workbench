param(
  [Parameter(Mandatory=$true)][string]$InputFile,
  [switch]$RequireValid,
  [string]$ExpectedPublisherSha256 = $env:WORKBENCH_WINDOWS_PUBLISHER_SHA256,
  [string]$OutputFile
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'rust-windows-signing.ps1')
$path = Resolve-WorkbenchPeFile $InputFile
$pin = if ($ExpectedPublisherSha256) { $ExpectedPublisherSha256.Trim().ToUpperInvariant() } else { '' }
if ($pin -and $pin -notmatch '^[A-F0-9]{64}$') { throw 'ExpectedPublisherSha256 must be the 64-character SHA-256 of the publisher certificate DER.' }
if ($RequireValid -and -not $pin) { throw 'A pinned publisher SHA-256 is required for release verification.' }
if ($OutputFile) {
  if (-not [IO.Path]::IsPathRooted($OutputFile)) { throw 'OutputFile must be absolute.' }
  $reportPath = [IO.Path]::GetFullPath($OutputFile)
  if (Test-Path -LiteralPath $reportPath) { throw 'OutputFile already exists; use a new evidence path.' }
}
$signature = Get-AuthenticodeSignature -LiteralPath $path
$publisher = $signature.SignerCertificate
$timestamp = $signature.TimeStamperCertificate
$publisherHash = if ($publisher) { Get-WorkbenchCertificateSha256 $publisher } else { $null }
$eku = if ($publisher) { Test-WorkbenchCodeSigningEku $publisher } else { $false }
$problems = @()
if ($signature.Status -ne 'Valid') { $problems += ('Authenticode status is {0}.' -f $signature.Status) }
if (-not $publisher) { $problems += 'Publisher certificate is missing.' }
if (-not $timestamp) { $problems += 'An RFC3161 timestamp is required.' }
if (-not $eku) { $problems += 'Certificate does not explicitly allow code signing.' }
if ($pin -and $publisherHash -cne $pin) { $problems += 'Publisher certificate SHA-256 does not match the configured pin.' }
$toolOutput = $null
$toolExit = $null
if ($RequireValid -and -not $problems.Count) {
  $tool = Resolve-WorkbenchSignTool
  $toolOutput = (& $tool verify /pa /all /tw /v $path 2>&1 | Out-String)
  $toolExit = $LASTEXITCODE
  if ($toolExit -ne 0) { $problems += ('SignTool verification failed with exit code {0}.' -f $toolExit) }
}
$result = [ordered]@{
  format='engineering-workbench-authenticode-verification-v1'; capturedAt=[datetime]::UtcNow.ToString('o')
  file=[IO.Path]::GetFileName($path); status=[string]$signature.Status; signed=($null -ne $publisher)
  valid=($problems.Count -eq 0); required=[bool]$RequireValid
  publisherSha256=$publisherHash; expectedPublisherSha256=$(if ($pin) { $pin } else { $null })
  publisherSubject=$(if ($publisher) { $publisher.Subject } else { $null }); codeSigningEku=$eku
  timestamped=($null -ne $timestamp); timestampSubject=$(if ($timestamp) { $timestamp.Subject } else { $null })
  signToolExitCode=$toolExit; signToolOutput=$toolOutput; problems=@($problems)
}
$json = $result | ConvertTo-Json -Depth 6
if ($OutputFile) {
  $utf8 = New-Object Text.UTF8Encoding($false)
  $stream = [IO.File]::Open($reportPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  try { $bytes = $utf8.GetBytes($json + "`n"); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
}
Write-Output $json
if ($RequireValid -and -not $result.valid) { exit 1 }
