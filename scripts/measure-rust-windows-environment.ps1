$ErrorActionPreference = 'Stop'

# Environment inventory only. This script deliberately has no switches, does not
# create evidence files, and never attempts a write test or changes OS settings.
function Get-OptionalFeatureState([string]$FeatureName) {
  if (-not (Get-Command Get-WindowsOptionalFeature -ErrorAction SilentlyContinue)) {
    return 'query-unavailable'
  }
  try {
    $feature = Get-WindowsOptionalFeature -Online -FeatureName $FeatureName -ErrorAction Stop -WarningAction SilentlyContinue
    if ($null -eq $feature) { return 'not-found' }
    return [string]$feature.State
  } catch {
    return 'query-failed'
  }
}

$runtimeRecords = [System.Collections.Generic.List[object]]::new()
$runtimeVersions = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$registryRoots = @(
  @{ Label = 'HKLM-64'; Path = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\EdgeUpdate\Clients' },
  @{ Label = 'HKLM-32'; Path = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients' },
  @{ Label = 'HKCU-64'; Path = 'Registry::HKEY_CURRENT_USER\SOFTWARE\Microsoft\EdgeUpdate\Clients' },
  @{ Label = 'HKCU-32'; Path = 'Registry::HKEY_CURRENT_USER\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients' }
)
foreach ($root in $registryRoots) {
  if (-not (Test-Path -LiteralPath $root.Path)) { continue }
  try {
    foreach ($key in @(Get-ChildItem -LiteralPath $root.Path -ErrorAction Stop)) {
      try {
        $value = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop
        $name = [string]$value.name
        $version = [string]$value.pv
        if ($name -match 'WebView2') {
          if ($version) { [void]$runtimeVersions.Add($version) }
          $runtimeRecords.Add([ordered]@{
            source = $root.Label
            version = if ($version) { $version } else { $null }
            identifiedBy = 'registry-name'
          })
        }
      } catch {
        # Continue inventory; inaccessible entries must not be guessed as absent.
      }
    }
  } catch {
    # Preserve the remaining read-only probes when one registry view is inaccessible.
  }
}

$programRoots = @(
  @{ Label = 'ProgramFiles-x86'; Path = (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application') },
  @{ Label = 'ProgramFiles'; Path = (Join-Path $env:ProgramFiles 'Microsoft\EdgeWebView\Application') }
)
foreach ($root in $programRoots) {
  if (-not $root.Path -or -not (Test-Path -LiteralPath $root.Path -PathType Container)) { continue }
  try {
    foreach ($appDirectory in @(Get-ChildItem -LiteralPath $root.Path -Directory -ErrorAction Stop)) {
      $runtimeExe = Join-Path $appDirectory.FullName 'msedgewebview2.exe'
      if (-not (Test-Path -LiteralPath $runtimeExe -PathType Leaf)) { continue }
      try {
        $version = [string](Get-Item -LiteralPath $runtimeExe -ErrorAction Stop).VersionInfo.ProductVersion
        if ($version) { [void]$runtimeVersions.Add($version) }
        $runtimeRecords.Add([ordered]@{ source = $root.Label; version = if ($version) { $version } else { $null }; identifiedBy = 'runtime-executable-version' })
      } catch {
        $runtimeRecords.Add([ordered]@{ source = $root.Label; version = $null; identifiedBy = 'runtime-executable-unreadable' })
      }
    }
  } catch {
    # A failed optional path is represented by the absence of that inventory source.
  }
}

$os = $null
try {
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
} catch {}
$computer = $null
try {
  $computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
} catch {}
$processor = $null
try {
  $processor = Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | Select-Object -First 1
} catch {}
$windowsSandboxExe = Join-Path $env:SystemRoot 'System32\WindowsSandbox.exe'
$fixedDisks = @()
try {
  foreach ($disk in @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop)) {
    $fixedDisks += [ordered]@{
      drive = [string]$disk.DeviceID
      totalBytes = if ($disk.Size) { [uint64]$disk.Size } else { $null }
      freeBytes = if ($disk.FreeSpace) { [uint64]$disk.FreeSpace } else { $null }
    }
  }
} catch {}
$administrator = $null
try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $administrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {}
$installedVersion = $null
$productRegistrationPresent = $false
try {
  $productRegistration = Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\工程工作台 Rust Beta' -ErrorAction Stop
  $productRegistrationPresent = $true
  $installedVersion = [string]$productRegistration.DisplayVersion
} catch {}
$hypervisorPresent = $null
if ($null -ne $computer) { $hypervisorPresent = [bool]$computer.HypervisorPresent }
$firmwareVirtualization = $null
if ($null -ne $processor) { $firmwareVirtualization = [bool]$processor.VirtualizationFirmwareEnabled }
$osBuild = $null
if ($null -ne $os) { $osBuild = [string]$os.BuildNumber }
$osCaption = $null
if ($null -ne $os) { $osCaption = [string]$os.Caption }
$osArchitecture = $null
if ($null -ne $os) { $osArchitecture = [string]$os.OSArchitecture }

$result = [ordered]@{
  schemaVersion = 1
  probeKind = 'read-only-environment-inventory-not-acceptance'
  capturedAtUtc = [DateTime]::UtcNow.ToString('o')
  environment = [ordered]@{
    operatingSystem = [ordered]@{
      caption = $osCaption
      version = if ($null -ne $os) { [string]$os.Version } else { $null }
      build = $osBuild
      architecture = $osArchitecture
      windows10BuildFamily = if ($null -ne $os -and [int]$os.BuildNumber -lt 22000) { 'Windows 10 family' } else { $null }
      windows11BuildFamily = if ($null -ne $os -and [int]$os.BuildNumber -ge 22000) { 'Windows 11 family' } else { $null }
    }
    currentUserIsAdministrator = $administrator
    webView2 = [ordered]@{
      detected = ($runtimeRecords.Count -gt 0)
      versions = @($runtimeVersions | Sort-Object)
      inventoryRecords = @($runtimeRecords.ToArray())
      absenceConfirmedByProbe = $false
      detectionIsNotACompatibilityOrInstallTest = $true
    }
    resources = [ordered]@{
      fixedDrives = $fixedDisks
      freeSpaceCheckDoesNotTestInstallerCapacityOrWritePermissions = $true
    }
    isolation = [ordered]@{
      windowsSandboxExecutablePresent = [bool](Test-Path -LiteralPath $windowsSandboxExe -PathType Leaf)
      windowsSandboxOptionalFeatureState = Get-OptionalFeatureState 'Containers-DisposableClientVM'
      hyperVOptionalFeatureState = Get-OptionalFeatureState 'Microsoft-Hyper-V-All'
      hypervisorPresent = $hypervisorPresent
      firmwareVirtualizationEnabled = $firmwareVirtualization
      productRegistrationForCurrentUserExists = $productRegistrationPresent
      productVersionForCurrentUser = $installedVersion
      installedLocationOmitted = $true
    }
    networkReachability = 'not-probed'
    chinesePathReadWriteBehavior = 'not-probed-no-files-or-directories-created'
    installerOrUpdaterExecution = 'not-attempted'
  }
  mutations = [ordered]@{
    registryWrites = $false
    registryDeletion = $false
    firewallChanges = $false
    windowsFeatureChanges = $false
    webView2UninstallOrInstall = $false
    installerExecution = $false
    updaterExecution = $false
    userFilesOrLedgersCreatedChangedOrDeleted = $false
    networkRequests = $false
    evidenceFilesWritten = $false
  }
  interpretation = 'This inventory is not a Windows/WebView2 acceptance result; missing or inaccessible data remains unknown, never passed.'
}
$result | ConvertTo-Json -Depth 12 -Compress
