# CapyAgent 0.2.0 独立安装/冒烟/卸载走查（Windows 10/11 x64，非虚拟机）
#
# 做五件事并写证据 JSON：
#   1. 定位唯一候选安装包 dist-gui/CapyAgent-0.2.0-setup.exe（禁用“最新 exe”）；
#   2. 核对签名与发布者、signtool verify /pa /all /v、SHA-256；
#   3. 静默安装（/S），确认默认目录、快捷方式、卸载注册项、合规文件；
#   4. 安装目录运行 `CapyAgent.exe --smoke`，核对分项结果；核对已安装 exe 与卸载程序签名；
#   5. 静默卸载（/S），确认程序文件、快捷方式、注册项、用户数据保留策略。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/accept/install-walkthrough.ps1 `
#     -Installer .\dist-gui\CapyAgent-0.2.0-setup.exe -InstallDir "$env:RUNNER_TEMP\capyagent-install" `
#     -OutFile artifacts/accept/g4/install-walkthrough.json
# 退出码：0 全部通过；1 有检查失败；2 参数/环境错误。

param(
  [string]$Installer = "",
  [string]$InstallDir = "",
  [string]$OutFile = "",
  [string]$ExpectedSha = "",
  [string]$ExpectedPublisher = ""
)

$ErrorActionPreference = "Stop"
if (Test-Path variable:PSNativeCommandUseErrorActionPreference) {
  $PSNativeCommandUseErrorActionPreference = $true
}
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if ($OutFile -eq "") { $OutFile = Join-Path $repo "artifacts\accept\g4\install-walkthrough.json" }
if ($Installer -eq "") { $Installer = Join-Path $repo "dist-gui\CapyAgent-0.2.0-setup.exe" }
if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) {
  Write-Error "expected exact candidate installer not found: $Installer (run npm run package; do not select the newest exe)"
  exit 2
}
$Installer = (Resolve-Path -LiteralPath $Installer).Path
$expectedName = "CapyAgent-0.2.0-setup.exe"
if ((Split-Path $Installer -Leaf) -ne $expectedName) {
  Write-Error "installer must be the exact 0.2.0 candidate ($expectedName), got $(Split-Path $Installer -Leaf)"
  exit 2
}
$InstallDirExplicit = $PSBoundParameters.ContainsKey("InstallDir")
if ($InstallDir -eq "") { $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\CapyAgent" }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

$checks = New-Object System.Collections.ArrayList
function Add-Check([string]$name, [bool]$ok, [string]$detail) {
  [void]$checks.Add([ordered]@{ name = $name; status = $(if ($ok) { "PASS" } else { "FAIL" }); detail = $detail })
  $line = "{0,-4} {1} - {2}" -f $(if ($ok) { "PASS" } else { "FAIL" }), $name, $detail
  Write-Host $line
}

function Get-Sha256([string]$file) {
  return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-SignedFile([string]$file, [string]$label, [string]$expectedSubject = "") {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
    Add-Check "$label.exists" $false "$file missing"
    return $null
  }
  $sig = Get-AuthenticodeSignature -LiteralPath $file
  $status = [string]$sig.Status
  $subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { "" }
  $timestamped = ($sig.TimeStamperCertificate -ne $null)
  Add-Check "$label.signature-valid" ($status -eq "Valid") "status=$status file=$file"
  Add-Check "$label.signature-subject" ($subject.Length -gt 0) "subject=$subject"
  if ($expectedSubject -ne "") {
    Add-Check "$label.signature-publisher-match" ($subject -eq $expectedSubject) "expected=$expectedSubject actual=$subject"
  }
  Add-Check "$label.signature-timestamped" $timestamped "timestamped=$timestamped"
  $signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($null -eq $signtool) {
    Add-Check "$label.signtool-verify" $false "signtool.exe not available on runner"
  } else {
    $out = & $signtool.Source verify /pa /all /v $file 2>&1
    Add-Check "$label.signtool-verify" ($LASTEXITCODE -eq 0) ("signtool exit $LASTEXITCODE")
  }
  return [ordered]@{
    file = $file
    sha256 = (Get-Sha256 $file)
    status = $status
    subject = $subject
    thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { "" }
    timestamped = $timestamped
  }
}

function Get-ShortcutPaths {
  $paths = @()
  $desktop = [Environment]::GetFolderPath("Desktop")
  if ($desktop) { $paths += (Join-Path $desktop "CapyAgent.lnk") }
  $publicDesktop = Join-Path $env:PUBLIC "Desktop"
  $paths += (Join-Path $publicDesktop "CapyAgent.lnk")
  $startMenu = [Environment]::GetFolderPath("StartMenu")
  if ($startMenu) { $paths += (Join-Path $startMenu "Programs\CapyAgent.lnk") }
  $paths += (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\CapyAgent.lnk")
  return $paths | Select-Object -Unique
}

function Get-UninstallKeys {
  $roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
  )
  $found = @()
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    foreach ($key in Get-ChildItem $root -ErrorAction SilentlyContinue) {
      $props = Get-ItemProperty $key.PSPath -ErrorAction SilentlyContinue
      if ($props.DisplayName -eq "CapyAgent" -or $key.PSChildName -eq "com.capyagent.gui") {
        $found += [ordered]@{ path = $key.Name; displayName = $props.DisplayName; uninstallString = $props.UninstallString }
      }
    }
  }
  return $found
}

function Wait-Until([scriptblock]$condition, [int]$timeoutSeconds = 60) {
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

New-Item -ItemType Directory -Force -Path (Split-Path $OutFile) | Out-Null
$installerHash = Get-Sha256 $Installer
$evidence = [ordered]@{
  schemaVersion = 1
  performedAt = (Get-Date).ToUniversalTime().ToString("o")
  operator = "测试发布工程师"
  machine = [ordered]@{
    caption = (Get-CimInstance Win32_OperatingSystem).Caption
    version = [System.Environment]::OSVersion.VersionString
    build = (Get-CimInstance Win32_OperatingSystem).BuildNumber
  }
  installer = [ordered]@{
    path = $Installer
    bytes = (Get-Item $Installer).Length
    sha256 = $installerHash
  }
  installDir = $InstallDir
  checks = $checks
  signatures = [ordered]@{}
}

if ($ExpectedSha -ne "") {
  Add-Check "installer.sha256-match" ($installerHash -eq $ExpectedSha.ToLowerInvariant()) "expected=$ExpectedSha actual=$installerHash"
} else {
  Add-Check "installer.sha256-pinned" $false "pass -ExpectedSha from the approved release manifest"
}

# --- 安装前快照 -------------------------------------------------------------
$shortcutPaths = Get-ShortcutPaths
$beforeShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
$beforeKeys = @(Get-UninstallKeys)
$installExistedBefore = Test-Path $InstallDir
Add-Check "pre.clean-install-dir" (-not $installExistedBefore) $(if ($installExistedBefore) { "install dir already exists: $InstallDir" } else { "install dir absent before install" })
Add-Check "pre.no-existing-install" ($beforeKeys.Count -eq 0) $(if ($beforeKeys.Count -eq 0) { "no prior CapyAgent uninstall entry" } else { "existing entries: $($beforeKeys.Count)" })

# --- 候选安装包签名 ---------------------------------------------------------
$installerSig = Test-SignedFile $Installer "installer" $ExpectedPublisher
$evidence.signatures.installer = $installerSig
$publisher = if ($installerSig -and $installerSig.subject) { $installerSig.subject } else { $ExpectedPublisher }

# --- 静默安装 ---------------------------------------------------------------
$installArgs = @("/S")
if ($InstallDirExplicit) { $installArgs += "/D=$InstallDir" }
$installProc = Start-Process -FilePath $Installer -ArgumentList $installArgs -Wait -PassThru
Add-Check "install.exit-code" ($installProc.ExitCode -eq 0) "installer /S $(if ($InstallDirExplicit) { "/D=$InstallDir " })exit $($installProc.ExitCode)"
$installed = Wait-Until { Test-Path (Join-Path $InstallDir "CapyAgent.exe") } 90
if (-not $installed) {
  $found = Get-ChildItem (Join-Path $env:LOCALAPPDATA "Programs") -Recurse -Depth 2 -Filter "CapyAgent.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($found) {
    $InstallDir = Split-Path $found.FullName -Parent
    $installed = $true
    Add-Check "install.detected-dir" $true $InstallDir
  }
}
$evidence.installDir = $InstallDir
Add-Check "install.exe-present" $installed (Join-Path $InstallDir "CapyAgent.exe")
$requiredCompliance = @(
  "LICENSE", "NOTICE", "LICENSES", "THIRD_PARTY_NOTICES.md", "SBOM.json",
  "BUILD-INFO.json", "LGPL-COMPLIANCE.json", "LGPL-COMPLIANCE.md", "replacement-verification.json"
)
$missingCompliance = @($requiredCompliance | Where-Object { -not (Test-Path (Join-Path $InstallDir $_)) })
Add-Check "install.compliance-files" ($missingCompliance.Count -eq 0) $(if ($missingCompliance.Count -eq 0) { "$($requiredCompliance.Count) compliance files present" } else { "missing: $($missingCompliance -join ', ')" })

$afterShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
$desktopShortcut = @($afterShortcuts | Where-Object { $_ -match "Desktop" })
$startShortcut = @($afterShortcuts | Where-Object { $_ -match "Start Menu" })
Add-Check "install.desktop-shortcut" ($desktopShortcut.Count -ge 1) ($desktopShortcut -join "; ")
Add-Check "install.start-menu-shortcut" ($startShortcut.Count -ge 1) ($startShortcut -join "; ")

$afterKeys = @(Get-UninstallKeys)
Add-Check "install.uninstall-registry" ($afterKeys.Count -eq 1) "entries=$($afterKeys.Count)"

# --- 已安装文件签名 ---------------------------------------------------------
$installedExe = Join-Path $InstallDir "CapyAgent.exe"
$evidence.signatures.app = Test-SignedFile $installedExe "installed-app" $publisher
$uninstaller = Get-ChildItem $InstallDir -Filter "Uninstall*.exe" -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $uninstaller) {
  Add-Check "installed.uninstaller-present" $false "no Uninstall*.exe in $InstallDir"
} else {
  Add-Check "installed.uninstaller-present" $true $uninstaller
  if ($publisher -ne "") {
    $evidence.signatures.uninstaller = Test-SignedFile $uninstaller "uninstaller" $publisher
  }
}

# --- 安装目录冒烟 -----------------------------------------------------------
$smokeOut = Join-Path $env:TEMP ("capyagent-smoke-" + [guid]::NewGuid().ToString("N") + ".json")
$env:CAPYAGENT_SMOKE_OUT = $smokeOut
$smokeProc = $null
$smoke = $null
$maa = $null
$smokeError = $null
try {
  if ($installed) {
    $smokeProc = Start-Process -FilePath (Join-Path $InstallDir "CapyAgent.exe") -ArgumentList "--smoke" -Wait -PassThru
    if (Test-Path $smokeOut) { $smoke = Get-Content $smokeOut -Raw | ConvertFrom-Json }
    if ($smoke -and $smoke.maaFrameworkVersion) {
      $maa = "$($smoke.maaFrameworkVersion.major).$($smoke.maaFrameworkVersion.minor).$($smoke.maaFrameworkVersion.patch)"
    }
  }
} catch {
  $smokeError = $_.Exception.Message
}
$smokeExit = if ($null -ne $smokeProc) { $smokeProc.ExitCode } else { $null }
Add-Check "installed.smoke-exit" ($null -ne $smokeExit -and $smokeExit -eq 0) "$(if ($smokeError) { $smokeError } else { "CapyAgent.exe --smoke exit $smokeExit" })"
Add-Check "installed.smoke-maa" ($maa -eq "5.14.2") "Maa $maa"
Add-Check "installed.smoke-ok" ($smoke -and $smoke.ok -eq $true) "smoke.ok=$($smoke.ok)"
foreach ($field in @("piRuntimeLoaded", "maaInitialized", "ocrRecognized", "templateMatched", "hookLifecycle", "uiOpened")) {
  Add-Check "installed.smoke-$field" ($smoke -and $smoke.$field -eq $true) "$field=$($smoke.$field)"
}

# --- 静默卸载 ---------------------------------------------------------------
if ($uninstaller) {
  $uninstallProc = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
  Add-Check "uninstall.exit-code" ($uninstallProc.ExitCode -eq 0) "uninstaller /S exit $($uninstallProc.ExitCode)"
} else {
  Add-Check "uninstall.exit-code" $false "no uninstaller to run"
}

$dirGone = Wait-Until { -not (Test-Path $InstallDir) } 90
$leftovers = @()
if (Test-Path $InstallDir) {
  $leftovers = @(Get-ChildItem $InstallDir -Recurse -File -ErrorAction SilentlyContinue |
    ForEach-Object { $_.FullName.Substring($InstallDir.Length).TrimStart("\") })
}
Add-Check "uninstall.program-files" $dirGone $(if ($dirGone) { "install dir removed" } else { "leftovers: " + ($leftovers -join ", ") })

$leftShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
Add-Check "uninstall.shortcuts" ($leftShortcuts.Count -eq 0) $(if ($leftShortcuts.Count -eq 0) { "no CapyAgent shortcuts" } else { $leftShortcuts -join "; " })
$leftKeys = @(Get-UninstallKeys)
Add-Check "uninstall.registry" ($leftKeys.Count -eq 0) $(if ($leftKeys.Count -eq 0) { "no uninstall entry" } else { ($leftKeys | ForEach-Object { $_.path }) -join "; " })

$userDataPaths = @(
  (Join-Path $env:APPDATA "CapyAgent"),
  (Join-Path $env:APPDATA "capyagent"),
  (Join-Path $env:LOCALAPPDATA "CapyAgent"),
  (Join-Path $env:LOCALAPPDATA "capyagent")
)
$userDataGone = Wait-Until { -not (@($userDataPaths | Where-Object { Test-Path $_ }).Count -gt 0) } 60
$userDataFinal = @($userDataPaths | Where-Object { Test-Path $_ })
Add-Check "uninstall.user-data" $true $(if ($userDataFinal.Count -eq 0) { "no user data dir remains" } else { "retained (deleteAppDataOnUninstall=false): " + ($userDataFinal -join "; ") })

$evidence.after = [ordered]@{
  shortcuts = $afterShortcuts
  uninstallKeys = $afterKeys
  smoke = $smoke
  smokeExitCode = $smokeExit
  maa = $maa
}
$evidence.uninstall = [ordered]@{
  leftovers = $leftovers
  shortcutsLeft = $leftShortcuts
  registryLeft = $leftKeys
  userDataAtCheck = $userDataPaths
  userDataRetained = $userDataFinal
}
$failed = @($checks | Where-Object { $_.status -eq "FAIL" })
$evidence.verdict = if ($failed.Count -eq 0) { "pass" } else { "fail" }
$evidence | ConvertTo-Json -Depth 12 | Set-Content -Path $OutFile -Encoding UTF8
Write-Host ""
Write-Host ("install-walkthrough: {0} ({1} checks, {2} failed) -> {3}" -f $evidence.verdict, $checks.Count, $failed.Count, $OutFile)
exit $(if ($failed.Count -eq 0) { 0 } else { 1 })
