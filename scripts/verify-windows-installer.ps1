param(
  [Parameter(Mandatory=$true)][string]$Installer,
  [ValidateSet('Inspect','Install')][string]$Action = 'Inspect',
  [Parameter(Mandatory=$true)][string]$Destination,
  [Parameter(Mandatory=$true)][string]$Report,
  [ValidatePattern('^$|^[A-Fa-f0-9]{64}$')][string]$PublishedRustSha256 = ''
)
$ErrorActionPreference = 'Stop'
$reportPath = [IO.Path]::GetFullPath($Report)
if (Test-Path -LiteralPath $reportPath) { throw 'Use a new report path; evidence is never replaced.' }
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$destinationPath = [IO.Path]::GetFullPath($Destination)
$verifiedPublishedRust = $false
$installerSha256 = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash
if ($PublishedRustSha256) {
  $publishedRoot = [IO.Path]::GetFullPath('F:\EngineeringWorkbench-Releases\')
  if (-not $installerPath.StartsWith($publishedRoot, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($installerPath) -notmatch '^\u5de5\u7a0b\u5de5\u4f5c\u53f0-Rust-.+-x64-setup\.exe$' -or $installerSha256 -ne $PublishedRustSha256.ToUpperInvariant()) {
    throw 'Published Rust installer path, name or SHA256 did not match the explicitly verified artifact.'
  }
  $verifiedPublishedRust = $true
}
$isVerificationCopy = [IO.Path]::GetFileName($installerPath) -like 'EngineeringWorkbench-InstallerVerification-*.exe'
if ($Action -eq 'Install' -and ((-not $isVerificationCopy -and -not $verifiedPublishedRust) -or -not $destinationPath.StartsWith('F:\EngineeringWorkbench-Installer-Verification\', [StringComparison]::OrdinalIgnoreCase))) {
  throw 'Automatic installation is restricted to an isolated verification artifact or an explicitly hashed published Rust artifact, and an isolated destination.'
}
if (Test-Path -LiteralPath $destinationPath) { throw 'Use a new empty verification destination.' }
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class InstallerNative {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder t, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder t, int n);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string text);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")] public static extern IntPtr ReadText(IntPtr h, uint m, IntPtr size, StringBuilder text);
  public static string Text(IntPtr h) { var s=new StringBuilder(4096); if(Class(h)=="Edit") ReadText(h,0x000D,(IntPtr)s.Capacity,s); else GetWindowText(h,s,s.Capacity); return s.ToString(); }
  public static string Class(IntPtr h) { var s=new StringBuilder(256); GetClassName(h,s,s.Capacity); return s.ToString(); }
  public static IntPtr[] Windows(int pid) { var a=new List<IntPtr>(); EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); if(p==pid && IsWindowVisible(h)) a.Add(h); return true; },IntPtr.Zero); return a.ToArray(); }
  public static IntPtr[] Children(IntPtr root) { var a=new List<IntPtr>(); EnumChildWindows(root,(h,l)=>{ if(IsWindowVisible(h)) a.Add(h); return true; },IntPtr.Zero); return a.ToArray(); }
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] public static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  public static void Click(IntPtr h) { if(h==IntPtr.Zero || !IsWindowEnabled(h)) throw new Exception("Button unavailable"); var parent=GetParent(h); if(parent==IntPtr.Zero) throw new Exception("Button parent unavailable"); if(!PostMessage(parent,0x0111,(IntPtr)GetDlgCtrlID(h),h)) throw new Exception("Button command could not be posted"); }
  public static void SetText(IntPtr h,string s) { SendMessage(h,0x000C,IntPtr.Zero,s); }
}
'@
function Controls([IntPtr]$rootHandle) {
  @([InstallerNative]::Children($rootHandle) | ForEach-Object {
    [ordered]@{handle=$_.ToInt64(); id=[InstallerNative]::GetDlgCtrlID($_); class=[InstallerNative]::Class($_); text=[InstallerNative]::Text($_); enabled=[InstallerNative]::IsWindowEnabled($_)}
  })
}
$clock = [Diagnostics.Stopwatch]::StartNew()
$startInfo = New-Object Diagnostics.ProcessStartInfo
$startInfo.FileName = $installerPath
$startInfo.WorkingDirectory = [IO.Path]::GetDirectoryName($installerPath)
$startInfo.UseShellExecute = $false
$process = [Diagnostics.Process]::Start($startInfo)
$result = [ordered]@{installer=$installerPath; installerSha256=$installerSha256; verifiedPublishedRust=$verifiedPublishedRust; action=$Action; pid=$process.Id; startedAtUtc=$process.StartTime.ToUniversalTime().ToString('o'); destination=$destinationPath; pages=@(); samples=@(); success=$false}
try {
  $rootHandle = [IntPtr]::Zero
  while ($clock.Elapsed.TotalSeconds -lt 30) {
    $windows = @([InstallerNative]::Windows($process.Id))
    if ($windows.Count -gt 0) { $rootHandle=$windows[0]; break }
    if ($process.HasExited) { throw ('Installer exited early: ' + $process.ExitCode) }
    Start-Sleep -Milliseconds 150
  }
  if ($rootHandle -eq [IntPtr]::Zero) { throw 'Installer window did not appear.' }
  $process.Refresh()
  $result.startupSeconds = $clock.Elapsed.TotalSeconds
  $result.startupCpuSeconds = $process.TotalProcessorTime.TotalSeconds
  $pathControl = $null
  $clickedPages=@{}
  $navigationDeadline=$clock.Elapsed.TotalSeconds+30
  while ($clock.Elapsed.TotalSeconds -lt $navigationDeadline) {
    Start-Sleep -Milliseconds 150
    $process.Refresh()
    if($process.HasExited){throw 'Installer exited during navigation.'}
    $controls = @(Controls $rootHandle)
    $pathControl = $controls | Where-Object { $_.class -eq 'Edit' -and $_.enabled } | Select-Object -First 1
    if ($null -ne $pathControl) {
      $result.pages += [ordered]@{title=[InstallerNative]::Text($rootHandle); controls=$controls}
      break
    }
    $pageKey=$null
    if($controls | Where-Object {$_.text -match '\u5b89\u88c5\u5411\u5bfc$' -or ($verifiedPublishedRust -and $_.id -eq 1201 -and $_.text -match '^\u6b22\u8fce\u4f7f\u7528\s+.+\u5b89\u88c5\u7a0b\u5e8f$')}){$pageKey='welcome'}
    if($controls | Where-Object {$_.class -eq 'Button' -and $_.enabled -and $_.text -match '^\u4ec5\u4e3a\u6211\u5b89\u88c5'}){$pageKey='scope'}
    if(-not $pageKey -or $clickedPages.ContainsKey($pageKey)){continue}
    $nextButton=[InstallerNative]::GetDlgItem($rootHandle,1)
    if(-not [InstallerNative]::IsWindowEnabled($nextButton)){continue}
    if([InstallerNative]::Text($nextButton) -notmatch '\u4e0b\u4e00\u6b65|Next'){throw 'Refusing to click a non-navigation button before the directory field is ready.'}
    $result.pages += [ordered]@{title=[InstallerNative]::Text($rootHandle); controls=$controls}
    $clickedPages[$pageKey]=$true
    [InstallerNative]::Click($nextButton)
  }
  if ($null -eq $pathControl) { throw 'The installation directory page was not found.' }
  $result.originalDirectory = $pathControl.text
  [InstallerNative]::SetText([IntPtr]$pathControl.handle,$destinationPath)
  $result.selectedDirectory = [InstallerNative]::Text([IntPtr]$pathControl.handle)
  if ($result.selectedDirectory -ne $destinationPath) { throw 'Directory selection did not persist.' }
  if ($Action -eq 'Inspect') {
    [InstallerNative]::Click([InstallerNative]::GetDlgItem($rootHandle,2))
    Start-Sleep -Milliseconds 250
    foreach ($h in @([InstallerNative]::Windows($process.Id))) {
      $yes=[InstallerNative]::GetDlgItem($h,6)
      if ($yes -ne [IntPtr]::Zero) { [InstallerNative]::Click($yes) }
    }
    if (-not $process.WaitForExit(10000)) { throw 'Installer did not cancel.' }
    if (Test-Path -LiteralPath $destinationPath) { throw 'Inspect/cancel unexpectedly created an installation directory.' }
  } else {
    $installButton=[InstallerNative]::GetDlgItem($rootHandle,1)
    if ($verifiedPublishedRust -and [InstallerNative]::Text($installButton) -match '\u4e0b\u4e00\u6b65|Next') {
      [InstallerNative]::Click($installButton)
      $menuDeadline=$clock.Elapsed.TotalSeconds+10
      $menuReady=$false
      while ($clock.Elapsed.TotalSeconds -lt $menuDeadline) {
        Start-Sleep -Milliseconds 100
        if ($process.HasExited) { throw 'Installer exited before its start-menu page.' }
        $menuControls=@(Controls $rootHandle)
        $installButton=[InstallerNative]::GetDlgItem($rootHandle,1)
        if ([InstallerNative]::IsWindowEnabled($installButton) -and [InstallerNative]::Text($installButton) -match '\u5b89\u88c5|Install' -and ($menuControls | Where-Object {$_.text -match '\u5f00\u59cb\u83dc\u5355|Start Menu'})) {
          $result.pages += [ordered]@{title=[InstallerNative]::Text($rootHandle); controls=$menuControls}
          $menuReady=$true
          break
        }
      }
      if (-not $menuReady) { throw 'Verified Rust start-menu page did not become ready.' }
    }
    if ([InstallerNative]::Text($installButton) -notmatch '\u5b89\u88c5|Install') { throw 'Refusing to click a non-install button after directory selection.' }
    $installStart=$clock.Elapsed.TotalSeconds
    $lastWall=$installStart
    $lastCpu=$process.TotalProcessorTime.TotalSeconds
    [InstallerNative]::Click($installButton)
    $complete=$false
    while ($clock.Elapsed.TotalSeconds - $installStart -lt 120) {
      Start-Sleep -Milliseconds 250
      $process.Refresh()
      if ($process.HasExited) { throw ('Installer exited before finish page: ' + $process.ExitCode) }
      foreach ($dialog in @([InstallerNative]::Windows($process.Id))) {
        if ($dialog -eq $rootHandle) { continue }
        $dialogControls=@(Controls $dialog)
        $errorText=($dialogControls | Where-Object { $_.class -eq 'Static' -and $_.text } | ForEach-Object { $_.text }) -join ' '
        if ($errorText) {
          $result.errorDialog=[ordered]@{title=[InstallerNative]::Text($dialog);controls=$dialogControls}
          throw ('Installer displayed a modal message: ' + $errorText)
        }
      }
      $wall=$clock.Elapsed.TotalSeconds
      $cpu=$process.TotalProcessorTime.TotalSeconds
      if ($wall-$lastWall -ge 0.9) {
        $result.samples += [ordered]@{seconds=$wall-$installStart; cpuSeconds=$cpu; oneCorePercent=100*($cpu-$lastCpu)/($wall-$lastWall); machinePercent=100*($cpu-$lastCpu)/(($wall-$lastWall)*[Environment]::ProcessorCount); workingSet=$process.WorkingSet64}
        $lastCpu=$cpu; $lastWall=$wall
      }
      $next=[InstallerNative]::GetDlgItem($rootHandle,1)
      if ([InstallerNative]::IsWindowEnabled($next) -and [InstallerNative]::Text($next) -match '\u5b8c\u6210|Finish') { $complete=$true; break }
      if ($verifiedPublishedRust -and [InstallerNative]::IsWindowEnabled($next) -and [InstallerNative]::Text($next) -match '\u4e0b\u4e00\u6b65|Next') {
        $completedControls=@(Controls $rootHandle)
        if (($completedControls | Where-Object {$_.id -eq 1037 -and $_.text -eq ([regex]::Unescape('\u5b89\u88c5\u5b8c\u6210'))}) -and ($completedControls | Where-Object {$_.id -eq 1006 -and $_.text -eq ([regex]::Unescape('\u5df2\u5b8c\u6210'))})) {
          if (-not $result.Contains('payloadInstallSeconds')) {
            $result.payloadInstallSeconds=$clock.Elapsed.TotalSeconds-$installStart
            $result.pages += [ordered]@{title=[InstallerNative]::Text($rootHandle); controls=$completedControls}
            [InstallerNative]::Click($next)
          }
        }
      }
    }
    $result.installSeconds=$clock.Elapsed.TotalSeconds-$installStart
    $result.finishControls=@(Controls $rootHandle)
    if (-not $complete) { throw 'Installation did not finish within 120 seconds.' }
    $launchChoices = @($result.finishControls | Where-Object { $_.class -eq 'Button' -and $_.text -match '\u8fd0\u884c|\u542f\u52a8|Run|Launch' })
    if ($verifiedPublishedRust -and $launchChoices.Count -ne 1) { throw 'Expected exactly one Rust finish-page launch checkbox.' }
    $result.finishLaunchCheckboxStates = @()
    foreach ($choice in $launchChoices) {
      $choiceHandle = [IntPtr]$choice.handle
      $buttonType = [InstallerNative]::GetWindowLong($choiceHandle,-16) -band 15
      if ($verifiedPublishedRust -and $buttonType -notin @(2,3,5,6)) { throw 'Finish-page launch control is not a checkbox.' }
      $beforeState = [InstallerNative]::SendMessage($choiceHandle,0x00F0,[IntPtr]::Zero,$null).ToInt32()
      [void][InstallerNative]::SendMessage($choiceHandle,0x00F1,[IntPtr]::Zero,$null)
      $afterState = [InstallerNative]::SendMessage($choiceHandle,0x00F0,[IntPtr]::Zero,$null).ToInt32()
      $result.finishLaunchCheckboxStates += [ordered]@{text=$choice.text;buttonType=$buttonType;before=$beforeState;after=$afterState}
      if ($afterState -ne 0) { throw 'Finish-page launch checkbox remained checked.' }
    }
    $result.finishAutoLaunchDisabled = @($launchChoices | ForEach-Object { $_.text })
    $executables=@(Get-ChildItem -LiteralPath $destinationPath -File -Filter '*.exe' | Where-Object { $_.Name -notlike 'Uninstall*' })
    if ($executables.Count -ne 1) { throw 'Installed application executable missing or ambiguous.' }
    $result.executable=$executables[0].FullName
    $result.version=$executables[0].VersionInfo.ProductVersion
    $result.installedFiles=@(Get-ChildItem -LiteralPath $destinationPath -Recurse -File).Count
    [InstallerNative]::Click([InstallerNative]::GetDlgItem($rootHandle,1))
    if (-not $process.WaitForExit(10000)) { throw 'Installer did not close after Finish.' }
  }
  $result.exitCode=$process.ExitCode
  if (($Action -eq 'Install' -and $process.ExitCode -ne 0) -or ($Action -eq 'Inspect' -and $process.ExitCode -notin @(0,1))) { throw ('Installer returned ' + $process.ExitCode) }
  $result.success=$true
} catch {
  $caught = $_
  $result.error=$caught.Exception.Message
  if ($rootHandle -ne [IntPtr]::Zero) { $result.failureControls=@(Controls $rootHandle) }
  try {
    if (-not $process.HasExited) {
      [void]$process.CloseMainWindow()
      $closed = $process.WaitForExit(3000)
      $forced = $false
      if (-not $closed) { $process.Kill(); $forced = $true; $closed = $process.WaitForExit(5000) }
      $result.failureCleanup = [ordered]@{ exited=$closed; forced=$forced }
    }
  } catch { $result.failureCleanupError=$_.Exception.Message }
  throw $caught
} finally {
  $result.totalSeconds=$clock.Elapsed.TotalSeconds
  $reportPath=[IO.Path]::GetFullPath($Report)
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($reportPath)) | Out-Null
  $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding UTF8
  [pscustomobject]$result | Select-Object success,action,exitCode,startupSeconds,startupCpuSeconds,installSeconds,originalDirectory,selectedDirectory,executable,version,installedFiles,error | ConvertTo-Json -Depth 3
}
