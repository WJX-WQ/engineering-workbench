param(
  [ValidateSet('install','dev','build','start','seed','test','test:e2e','verify','desktop:prepare','desktop:start','desktop:dev','desktop:pack','desktop:dist','test:desktop','verify:desktop')]
  [string]$Task = 'desktop:start'
)
$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCommand) {
  $workbenchNode = $nodeCommand.Source
} else {
  $workbenchNode = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
}
if (-not (Test-Path -LiteralPath $workbenchNode)) {
  throw '未找到 Node.js。请先安装 Node.js 22.12 或更高版本。'
}
$env:PATH = (Split-Path -Parent $workbenchNode) + [IO.Path]::PathSeparator + $env:PATH
$pnpmCommand = Get-Command pnpm -ErrorAction SilentlyContinue
$bundledPnpm = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
if ($pnpmCommand) {
  if ($Task -eq 'install') { & $pnpmCommand.Source install --frozen-lockfile }
  else { & $pnpmCommand.Source run $Task }
} elseif (Test-Path -LiteralPath $bundledPnpm) {
  if ($Task -eq 'install') { & $workbenchNode $bundledPnpm install --frozen-lockfile }
  else { & $workbenchNode $bundledPnpm run $Task }
} else {
  throw '未找到 pnpm。请安装 pnpm 后重试：npm install -g pnpm@11。'
}
exit $LASTEXITCODE
