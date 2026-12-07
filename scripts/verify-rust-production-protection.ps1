param(
  [string]$Baseline = (Join-Path $PSScriptRoot '..\test-results\rust-production-protection\before.json'),
  [string]$Report = (Join-Path $PSScriptRoot '..\test-results\rust-production-protection\after.json')
)
$ErrorActionPreference = 'Stop'
$baselinePath = (Resolve-Path -LiteralPath $Baseline).Path
$reportPath = [IO.Path]::GetFullPath($Report)
if (Test-Path -LiteralPath $reportPath) { throw 'Use a new protection report path; evidence is never replaced.' }
$before = Get-Content -LiteralPath $baselinePath -Raw -Encoding UTF8 | ConvertFrom-Json
$files = @($before.files | ForEach-Object {
  $exists = Test-Path -LiteralPath $_.path -PathType Leaf
  $actual = if ($exists) { Get-Item -LiteralPath $_.path } else { $null }
  $hash = if ($exists) { (Get-FileHash -LiteralPath $_.path -Algorithm SHA256).Hash } else { $null }
  [ordered]@{
    path = $_.path
    exists = $exists
    expectedBytes = $_.bytes
    actualBytes = if ($exists) { $actual.Length } else { $null }
    expectedSHA256 = $_.sha256
    actualSHA256 = $hash
    unchanged = [bool]($exists -and $actual.Length -eq $_.bytes -and $hash -ceq $_.sha256)
  }
})
$registry = @($before.registry | ForEach-Object {
  $expected = $_
  $exists = Test-Path -LiteralPath $expected.path
  $actual = [ordered]@{}
  if ($exists) {
    $key = Get-Item -LiteralPath $expected.path
    foreach ($name in @($key.GetValueNames() | Sort-Object)) { $actual[$name] = $key.GetValue($name) }
  }
  $expectedNames = @($expected.values.PSObject.Properties.Name | Sort-Object)
  $actualNames = @($actual.Keys | Sort-Object)
  $sameNames = ($expectedNames -join "`0") -ceq ($actualNames -join "`0")
  $sameValues = $true
  foreach ($name in $expectedNames) {
    $expectedJSON = ConvertTo-Json -InputObject $expected.values.$name -Compress -Depth 10
    $actualJSON = ConvertTo-Json -InputObject $actual[$name] -Compress -Depth 10
    if ($expectedJSON -cne $actualJSON) { $sameValues = $false }
  }
  [ordered]@{ path = $expected.path; exists = $exists; expectedValues = $expected.values; actualValues = $actual; unchanged = [bool]($exists -and $sameNames -and $sameValues) }
})
$unchanged = @($files | Where-Object { -not $_.unchanged }).Count -eq 0 -and @($registry | Where-Object { -not $_.unchanged }).Count -eq 0
$result = [ordered]@{
  capturedAt = [datetime]::UtcNow.ToString('o')
  baseline = $baselinePath
  status = if ($unchanged) { 'unchanged' } else { 'mismatch' }
  files = $files
  registry = $registry
  mutationsPerformed = $false
}
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($reportPath)) | Out-Null
$result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportPath -Encoding UTF8
[pscustomobject]@{ status = $result.status; filesChecked = $files.Count; registryKeysChecked = $registry.Count; report = $reportPath } | ConvertTo-Json
if (-not $unchanged) { exit 1 }
