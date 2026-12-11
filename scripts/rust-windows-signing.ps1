# Shared helpers: no registry, certificate-store or filesystem mutations.
Set-StrictMode -Version Latest
function Resolve-WorkbenchSignTool {
  if ($env:WORKBENCH_SIGNTOOL) {
    if (-not [IO.Path]::IsPathRooted($env:WORKBENCH_SIGNTOOL)) { throw 'WORKBENCH_SIGNTOOL must be an absolute path.' }
    $path = (Resolve-Path -LiteralPath $env:WORKBENCH_SIGNTOOL -ErrorAction Stop).Path
  } else {
    $command = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($command) { $path = $command.Source } else {
      $roots = @()
      if (${env:ProgramFiles(x86)}) { $roots += (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin') }
      $toolRoot = if ($env:WORKBENCH_TOOLCHAIN_ROOT) { $env:WORKBENCH_TOOLCHAIN_ROOT } else { 'F:\EngineeringWorkbench-Toolchain' }
      $roots += (Join-Path $toolRoot 'sdk\c\bin')
      $candidates = @($roots | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | ForEach-Object { Get-ChildItem -LiteralPath $_ -Directory | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
      if (-not $candidates.Count) { throw 'Windows SDK signtool.exe was not found.' }
      $path = $candidates[0]
    }
  }
  $item = Get-Item -LiteralPath $path
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'SignTool cannot be a reparse point.' }
  return $item.FullName
}
function Get-WorkbenchCertificateSha256($Certificate) {
  $hasher = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($hasher.ComputeHash($Certificate.RawData))).Replace('-', '') } finally { $hasher.Dispose() }
}
function Resolve-WorkbenchPeFile([string]$InputFile) {
  if (-not [IO.Path]::IsPathRooted($InputFile)) { throw 'InputFile must be absolute.' }
  $item = Get-Item -LiteralPath (Resolve-Path -LiteralPath $InputFile -ErrorAction Stop).Path
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Extension -notin @('.exe', '.dll')) { throw 'InputFile must be a regular .exe or .dll PE file.' }
  $stream = [IO.File]::Open($item.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    if ($stream.Length -lt 64) { throw 'InputFile is too short to be a PE file.' }
    $reader = New-Object IO.BinaryReader($stream)
    if ($reader.ReadUInt16() -ne 0x5A4D) { throw 'InputFile has no DOS MZ signature.' }
    $stream.Position = 0x3c
    $peOffset = $reader.ReadUInt32()
    if ($peOffset -lt 64 -or [long]$peOffset + 24 -gt $stream.Length) { throw 'InputFile has an invalid PE header offset.' }
    $stream.Position = $peOffset
    if ($reader.ReadUInt32() -ne 0x00004550) { throw 'InputFile has no PE signature.' }
  } finally { $stream.Dispose() }
  return $item.FullName
}
function Test-WorkbenchCodeSigningEku($Certificate) {
  foreach ($extension in $Certificate.Extensions) {
    if ($extension.Oid.Value -eq '2.5.29.37') {
      $eku = New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension
      $eku.CopyFrom($extension)
      foreach ($oid in $eku.EnhancedKeyUsages) { if ($oid.Value -eq '1.3.6.1.5.5.7.3.3') { return $true } }
    }
  }
  return $false
}
