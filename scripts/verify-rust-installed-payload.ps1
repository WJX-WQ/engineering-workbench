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
if ($sourceInfo.Length -ne $targetInfo.Length -or $targetInfo.VersionInfo.ProductVersion -ne $manifest.version) { throw 'Installed size/version mismatch.' }
if (Test-Path -LiteralPath (Join-Path $installedPath 'portable.flag')) { throw 'Installed application unexpectedly has a portable flag.' }
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
public static class RustPayloadCompare {
  public static int[] Differences(byte[] a,byte[] b) {
    if(a.Length!=b.Length) throw new Exception("Payload sizes differ");
    var result=new List<int>();
    for(int i=0;i<a.Length;i++) if(a[i]!=b[i]) result.Add(i);
    return result.ToArray();
  }
}
'@
$source = [IO.File]::ReadAllBytes($sourcePath)
$target = [IO.File]::ReadAllBytes($targetPath)
$diff = @([RustPayloadCompare]::Differences($source,$target))
if ($diff.Count -ne 3 -or $diff[1] -ne $diff[0]+1 -or $diff[2] -ne $diff[0]+2) { throw 'Installed payload differs beyond the expected three-byte bundle marker.' }
$prefix = '__TAURI_BUNDLE_TYPE_VAR_'
$markerOffset = $diff[0] - $prefix.Length
if ($markerOffset -lt 0) { throw 'Invalid bundle marker offset.' }
$sourceMarker = [Text.Encoding]::ASCII.GetString($source,$markerOffset,$prefix.Length+3)
$targetMarker = [Text.Encoding]::ASCII.GetString($target,$markerOffset,$prefix.Length+3)
if ($sourceMarker -cne $prefix+'UNK' -or $targetMarker -cne $prefix+'NSS') { throw 'Executable changes are not the expected Tauri bundle-type marker.' }
$changes = @($diff | ForEach-Object { [ordered]@{offset=$_;sourceByte=$source[$_];installedByte=$target[$_]} })
foreach ($offset in $diff) { $target[$offset] = $source[$offset] }
$hasher = [Security.Cryptography.SHA256]::Create()
try { $normalizedHash = ([BitConverter]::ToString($hasher.ComputeHash($target))).Replace('-','') } finally { $hasher.Dispose() }
if ($normalizedHash -cne $sourceHash) { throw 'Normalized installed payload did not match the published source.' }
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
  source=[ordered]@{path=$sourcePath;bytes=$sourceInfo.Length;sha256=$sourceHash}
  installed=[ordered]@{path=$targetPath;bytes=$targetInfo.Length;sha256=$targetHash;productVersion=$targetInfo.VersionInfo.ProductVersion}
  bundleMarker=[ordered]@{source=$sourceMarker;installed=$targetMarker;changes=$changes;normalizedSha256=$normalizedHash;otherwiseByteIdentical=$true}
  registry=@((RegistryRecord $uninstallKey),(RegistryRecord $productKey))
  shortcut=[ordered]@{path=$shortcutPath;target=$shortcut.TargetPath;arguments=$shortcut.Arguments;workingDirectory=$shortcut.WorkingDirectory;appUserModelId=$aumid}
  files=@(Get-ChildItem -LiteralPath $installedPath -File | ForEach-Object { [ordered]@{name=$_.Name;bytes=$_.Length;sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash} })
  mutationsPerformed=$false
}
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($reportPath)) | Out-Null
$result | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportPath -Encoding UTF8
[pscustomobject]@{status=$result.status;sourceSha256=$sourceHash;installedSha256=$targetHash;onlyBundleMarkerDiffers=$true;report=$reportPath} | ConvertTo-Json
