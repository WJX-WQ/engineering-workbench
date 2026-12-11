param(
  [Parameter(Mandatory=$true)][string]$ReleaseDirectory,
  [Parameter(Mandatory=$true)][string]$InstalledDirectory,
  [Parameter(Mandatory=$true)][string]$Report
)
$ErrorActionPreference = 'Stop'
$releasePath = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$installedPath = (Resolve-Path -LiteralPath $InstalledDirectory).Path
$reportPath = [IO.Path]::GetFullPath($Report)
if (Test-Path -LiteralPath $reportPath) { throw 'Use a new report path; evidence is never replaced.' }
if (-not $installedPath.StartsWith('F:\EngineeringWorkbench-Installer-Verification\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Only an isolated verification installation may be inspected.' }
$manifest = Get-Content -LiteralPath (Join-Path $releasePath 'release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.format -ne 'engineering-workbench-rust-release' -or $manifest.identity -ne 'cn.engineering.workbench.rust.beta') { throw 'Unexpected release identity.' }
$sourcePath = Join-Path $releasePath 'portable\工程工作台-Rust.exe'
$targetPath = Join-Path $installedPath 'engineering-workbench.exe'
$sourceInfo = Get-Item -LiteralPath $sourcePath
$targetInfo = Get-Item -LiteralPath $targetPath
$sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash
$targetHash = (Get-FileHash -LiteralPath $targetPath -Algorithm SHA256).Hash
$expected = @($manifest.portableFiles | Where-Object { $_.file -eq '工程工作台-Rust.exe' })
if ($expected.Count -ne 1 -or $sourceInfo.Length -ne $expected[0].bytes -or $sourceHash -cne $expected[0].sha256) { throw 'Published source executable failed release manifest verification.' }
if ($targetInfo.VersionInfo.ProductVersion -ne $manifest.version) { throw 'Installed version mismatch.' }
if (Test-Path -LiteralPath (Join-Path $installedPath 'portable.flag')) { throw 'Installed application unexpectedly has a portable flag.' }
function NormalizePe([byte[]]$bytes) {
  if ($bytes.Length -lt 64 -or [Text.Encoding]::ASCII.GetString($bytes,0,2) -cne 'MZ') { throw 'Invalid PE DOS header.' }
  $pe = [BitConverter]::ToUInt32($bytes,0x3c)
  if ($pe -lt 64 -or [long]$pe + 24 -gt $bytes.Length -or [Text.Encoding]::ASCII.GetString($bytes,[int]$pe,4) -cne "PE`0`0") { throw 'Invalid PE header.' }
  $optional = [int]$pe + 24
  $optionalSize = [BitConverter]::ToUInt16($bytes,[int]$pe + 20)
  $magic = [BitConverter]::ToUInt16($bytes,$optional)
  if ($magic -notin @(0x20b,0x10b)) { throw 'Unsupported PE format.' }
  $directories = $optional + $(if ($magic -eq 0x20b) { 112 } else { 96 })
  $security = $directories + 4 * 8
  if ($optional + $optionalSize -gt $bytes.Length -or $security + 8 -gt $optional + $optionalSize) { throw 'PE data directories exceed the optional header.' }
  $count = [BitConverter]::ToUInt32($bytes,$directories - 4)
  if ($count -lt 5) { throw 'PE has no security directory.' }
  $certOffset = [BitConverter]::ToUInt32($bytes,$security)
  $certSize = [BitConverter]::ToUInt32($bytes,$security + 4)
  if (-not (($certOffset -eq 0 -and $certSize -eq 0) -or ($certOffset % 8 -eq 0 -and $certSize -ge 8 -and $certOffset -ge $optional + $optionalSize -and [long]$certOffset + $certSize -eq $bytes.Length))) { throw 'Invalid PE certificate table offset or size.' }
  if ($certSize) {
    $sections = [BitConverter]::ToUInt16($bytes,[int]$pe + 6)
    $sectionTable = $optional + $optionalSize
    if ($sectionTable + $sections * 40 -gt $certOffset) { throw 'PE section table overlaps certificate data.' }
    for ($index=0; $index -lt $sections; $index++) {
      $entry = $sectionTable + $index * 40
      $rawSize = [BitConverter]::ToUInt32($bytes,$entry + 16)
      $rawOffset = [BitConverter]::ToUInt32($bytes,$entry + 20)
      if ([long]$rawOffset + $rawSize -gt $certOffset) { throw 'PE certificate table overlaps an executable section.' }
    }
  }
  $payloadLength = if ($certSize) { [int]$certOffset } else { $bytes.Length }
  $payload = New-Object byte[] $payloadLength
  [Array]::Copy($bytes,$payload, $payloadLength)
  [Array]::Clear($payload,$optional + 64,4) # OptionalHeader.CheckSum
  [Array]::Clear($payload,$security,8) # IMAGE_DIRECTORY_ENTRY_SECURITY
  [pscustomobject]@{payload=$payload;certificateBytes=[int]$certSize}
}
function Verify-PublisherSignature([string]$path,[string]$label,[string]$pin) {
  . (Join-Path $PSScriptRoot 'rust-windows-signing.ps1')
  $file = Resolve-WorkbenchPeFile $path
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $publisher = $signature.SignerCertificate
  if ($signature.Status -ne 'Valid' -or -not $publisher -or -not $signature.TimeStamperCertificate -or -not (Test-WorkbenchCodeSigningEku $publisher)) { throw "$label Authenticode trust, timestamp, or code-signing EKU check failed." }
  $actualPin = Get-WorkbenchCertificateSha256 $publisher
  if ($actualPin -cne $pin) { throw "$label publisher does not match the configured SHA-256 pin." }
  $tool = Resolve-WorkbenchSignTool
  $null = & $tool verify /pa /all /tw /v $file 2>&1
  if ($LASTEXITCODE -ne 0) { throw "$label SignTool verification failed with exit code $LASTEXITCODE." }
  [ordered]@{status='valid';publisherSha256=$actualPin;timestamped=$true;signToolExitCode=$LASTEXITCODE}
}
$source = [IO.File]::ReadAllBytes($sourcePath)
$target = [IO.File]::ReadAllBytes($targetPath)
$normalizedSource = NormalizePe $source
$normalizedTarget = NormalizePe $target
if ($normalizedSource.payload.Length -ne $normalizedTarget.payload.Length) { throw 'Normalized source and installed payload sizes differ.' }
$diff = @()
for ($index=0; $index -lt $normalizedSource.payload.Length; $index++) {
  if ($normalizedSource.payload[$index] -ne $normalizedTarget.payload[$index]) {
    $diff += $index
    if ($diff.Count -gt 3) { throw 'Installed payload differs beyond the expected bundle marker.' }
  }
}
if ($diff.Count -ne 3 -or $diff[1] -ne $diff[0]+1 -or $diff[2] -ne $diff[0]+2) { throw 'Installed payload does not have exactly the expected three-byte bundle marker difference.' }
$prefix = '__TAURI_BUNDLE_TYPE_VAR_'
$markerOffset = $diff[0] - $prefix.Length
if ($markerOffset -lt 0) { throw 'Invalid bundle marker offset.' }
$sourceMarker = [Text.Encoding]::ASCII.GetString($normalizedSource.payload,$markerOffset,$prefix.Length+3)
$targetMarker = [Text.Encoding]::ASCII.GetString($normalizedTarget.payload,$markerOffset,$prefix.Length+3)
if ($sourceMarker -cne $prefix+'UNK' -or $targetMarker -cne $prefix+'NSS') { throw 'Executable changes are not the expected Tauri bundle-type marker.' }
$changes = @($diff | ForEach-Object { [ordered]@{offset=$_;sourceByte=$normalizedSource.payload[$_];installedByte=$normalizedTarget.payload[$_]} })
foreach ($offset in $diff) { $normalizedTarget.payload[$offset] = $normalizedSource.payload[$offset] }
$hasher = [Security.Cryptography.SHA256]::Create()
try {
  $sourceNormalizedHash = ([BitConverter]::ToString($hasher.ComputeHash($normalizedSource.payload))).Replace('-','')
  $normalizedHash = ([BitConverter]::ToString($hasher.ComputeHash($normalizedTarget.payload))).Replace('-','')
} finally { $hasher.Dispose() }
if ($normalizedHash -cne $sourceNormalizedHash) { throw 'Normalized installed payload did not match the normalized published source.' }
$authenticode = $null
$publisherPin = if ($env:WORKBENCH_WINDOWS_PUBLISHER_SHA256) { $env:WORKBENCH_WINDOWS_PUBLISHER_SHA256.Trim().ToUpperInvariant() } else { '' }
$requireAuthenticode = $env:WORKBENCH_REQUIRE_AUTHENTICODE -match '^(1|true)$'
if ($publisherPin -or $requireAuthenticode) {
  if ($publisherPin -notmatch '^[A-F0-9]{64}$') { throw 'Authenticode verification requires WORKBENCH_WINDOWS_PUBLISHER_SHA256.' }
  $authenticode = [ordered]@{
    portable=(Verify-PublisherSignature $sourcePath 'Portable executable' $publisherPin)
    installed=(Verify-PublisherSignature $targetPath 'Installed executable' $publisherPin)
  }
}
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\工程工作台 Rust Beta'
$productKey = 'HKCU:\Software\engineering\工程工作台 Rust Beta'
$uninstall = Get-ItemProperty -LiteralPath $uninstallKey
$product = Get-Item -LiteralPath $productKey
if ($uninstall.DisplayName -ne '工程工作台 Rust Beta' -or $uninstall.DisplayVersion -ne $manifest.version -or $uninstall.InstallLocation.Trim('"') -ne $installedPath -or $product.GetValue('') -ne $installedPath) { throw 'Isolated Beta registry identity/path mismatch.' }
function RegistryRecord([string]$path) {
  $key = Get-Item -LiteralPath $path
  $values = [ordered]@{}
  foreach ($name in @($key.GetValueNames() | Sort-Object)) { $values[$name] = $key.GetValue($name) }
  [ordered]@{path=$path;values=$values}
}
$shortcutPath = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\工程工作台 Rust Beta\工程工作台 Rust Beta.lnk'
if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) { throw 'Independent Beta start-menu shortcut missing.' }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
if ($shortcut.TargetPath -ne $targetPath) { throw 'Independent Beta shortcut target mismatch.' }
$shellApp = New-Object -ComObject Shell.Application
$shellItem = $shellApp.NameSpace([IO.Path]::GetDirectoryName($shortcutPath)).ParseName([IO.Path]::GetFileName($shortcutPath))
$aumid = $shellItem.ExtendedProperty('System.AppUserModel.ID')
if ($aumid -ne $manifest.identity) { throw 'Beta start-menu AppUserModelID mismatch.' }
$result = [ordered]@{
  status='passed';capturedAt=[datetime]::UtcNow.ToString('o');version=$manifest.version;identity=$manifest.identity
  verificationScope=$(if ($null -ne $authenticode) { 'payload-identity-and-pinned-authenticode' } else { 'payload-identity-only-authenticode-not-checked' })
  releaseSigningGateSatisfied=($null -ne $authenticode)
  source=[ordered]@{path=$sourcePath;bytes=$sourceInfo.Length;sha256=$sourceHash}
  installed=[ordered]@{path=$targetPath;bytes=$targetInfo.Length;sha256=$targetHash;productVersion=$targetInfo.VersionInfo.ProductVersion}
  bundleMarker=[ordered]@{source=$sourceMarker;installed=$targetMarker;changes=$changes;normalizedSha256=$normalizedHash;sourceNormalizedSha256=$sourceNormalizedHash;sourceCertificateBytes=$normalizedSource.certificateBytes;installedCertificateBytes=$normalizedTarget.certificateBytes;otherwiseByteIdentical=$true}
  authenticode=$authenticode
  registry=@((RegistryRecord $uninstallKey),(RegistryRecord $productKey))
  shortcut=[ordered]@{path=$shortcutPath;target=$shortcut.TargetPath;arguments=$shortcut.Arguments;workingDirectory=$shortcut.WorkingDirectory;appUserModelId=$aumid}
  files=@(Get-ChildItem -LiteralPath $installedPath -File | ForEach-Object { [ordered]@{name=$_.Name;bytes=$_.Length;sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash} })
  mutationsPerformed=$false
}
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($reportPath)) | Out-Null
$result | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportPath -Encoding UTF8
[pscustomobject]@{status=$result.status;verificationScope=$result.verificationScope;releaseSigningGateSatisfied=$result.releaseSigningGateSatisfied;sourceSha256=$sourceHash;installedSha256=$targetHash;onlyBundleMarkerDiffers=$true;report=$reportPath} | ConvertTo-Json
