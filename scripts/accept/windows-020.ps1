#requires -Version 5.1
<#
.SYNOPSIS
  CapyAgent 0.2.0 Windows 10/11 x64 acceptance driver (T28/T29).

.DESCRIPTION
  Validates a single signed candidate installer, performs Clean or Upgrade
  install, runs the installed --smoke, verifies installed signatures, requires
  a tester-signed manual attestation, uninstalls and writes result.json in the
  T29 layout. It never builds, repackages or reads credentials.

  Missing attestation, wrong SHA, invalid Authenticode signature, failed smoke
  or failed cleanup all exit non-zero; a green result is never emitted without
  a tester sign-off for the required scenario table.

.EXAMPLE
  pwsh -NoProfile -File scripts/accept/windows-020.ps1 `
    -Installer C:\candidate\CapyAgent-0.2.0-setup.exe `
    -Previous C:\previous\CapyAgent-0.1.2-setup.exe `
    -Out artifacts/accept/0.2.0/<sha>/T29/win11-x64/Upgrade `
    -Sha <40-hex> -Mode Upgrade
#>
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $false)][string]$Previous = "",
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$Sha,
  [Parameter(Mandatory = $true)][ValidateSet("Clean", "Upgrade")][string]$Mode
)

$ErrorActionPreference = "Stop"
if (Test-Path variable:PSNativeCommandUseErrorActionPreference) {
  $PSNativeCommandUseErrorActionPreference = $true
}

function Sha256Of([string]$file) {
  return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-SignedFile([string]$file, [string]$label, [string]$expectedSubject) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
    throw "$label missing: $file"
  }
  $sig = Get-AuthenticodeSignature -LiteralPath $file
  if ($sig.Status -ne "Valid") {
    throw "$label signature is not Valid ($($sig.Status)): $file"
  }
  if ([string]::IsNullOrWhiteSpace($sig.SignerCertificate.Subject)) {
    throw "$label signature has no signer subject: $file"
  }
  if (-not [string]::IsNullOrWhiteSpace($expectedSubject) -and
      $sig.SignerCertificate.Subject -ne $expectedSubject) {
    throw "$label signer subject mismatch: $($sig.SignerCertificate.Subject) != $expectedSubject"
  }
  if ($sig.TimeStamperCertificate -eq $null) {
    throw "$label is missing a trusted timestamp: $file"
  }
  return [ordered]@{
    path = $file
    status = [string]$sig.Status
    subject = [string]$sig.SignerCertificate.Subject
    thumbprint = [string]$sig.SignerCertificate.Thumbprint
    timestamped = ($sig.TimeStamperCertificate -ne $null)
    sha256 = (Sha256Of $file)
  }
}

function Invoke-Signtool([string]$file) {
  $tool = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($null -eq $tool) {
    return [ordered]@{ skipped = $true; reason = "signtool not installed on this runner" }
  }
  $output = & $tool.Source verify /pa /all /v $file 2>&1
  $code = $LASTEXITCODE
  return [ordered]@{ skipped = $false; exitCode = $code; output = ($output -join "`n") }
}

function Get-SmokeVersion($smoke) {
  if ($null -eq $smoke -or $null -eq $smoke.maaFrameworkVersion) { return $null }
  return "$($smoke.maaFrameworkVersion.major).$($smoke.maaFrameworkVersion.minor).$($smoke.maaFrameworkVersion.patch)"
}

$startedAt = (Get-Date).ToUniversalTime().ToString("o")
$scriptSuccess = $false
$failureReason = ""
$evidenceHashes = [ordered]@{}
$signatures = [ordered]@{}
$smoke = $null
$cleanup = [ordered]@{ uninstalled = $false; dirRemoved = $false; shortcutsRemaining = 0; registryKeysRemaining = 0 }
$runIds = @()
$agentIds = @()
$installDir = Join-Path $env:LOCALAPPDATA "Programs\CapyAgent"
$osBuild = [string][System.Environment]::OSVersion.Version
try {
  if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) {
    throw "installer not found: $Installer"
  }
  $installerSig = Assert-SignedFile $Installer "installer" ""
  $signatures.installer = $installerSig
  $signatures.installer.signtool = (Invoke-Signtool $Installer)
  $installerHash = $installerSig.sha256
  if ($installerHash -ne $Sha.ToLowerInvariant()) {
    throw "installer SHA256 mismatch: $installerHash != $Sha"
  }
  $publisher = $installerSig.subject
  if ($Mode -eq "Upgrade") {
    if ([string]::IsNullOrWhiteSpace($Previous) -or -not (Test-Path -LiteralPath $Previous -PathType Leaf)) {
      throw "Upgrade mode requires a readable -Previous installer"
    }
    $previousSig = Assert-SignedFile $Previous "previous installer" ""
    $signatures.previous = $previousSig
  }

  New-Item -ItemType Directory -Force -Path $Out | Out-Null

  # Tester sign-off is required before a green result. It covers the interactive
  # desktop table performed by the signed-in tester for this OS/mode.
  $attestationFile = Join-Path $Out "attestation.json"
  if (-not (Test-Path -LiteralPath $attestationFile -PathType Leaf)) {
    throw "missing tester attestation: $attestationFile"
  }
  $attestation = Get-Content -LiteralPath $attestationFile -Raw | ConvertFrom-Json
  if ($attestation.schemaVersion -ne 1 -or $attestation.sha -ne $Sha.ToLowerInvariant() -or $attestation.mode -ne $Mode) {
    throw "attestation identity does not match this candidate run"
  }
  if ([string]::IsNullOrWhiteSpace($attestation.tester) -or [string]::IsNullOrWhiteSpace($attestation.signedAt)) {
    throw "attestation needs tester and signedAt"
  }
  $requiredScenarios = @("W01","W02","W03","W04","W05","W06","W07","W08","W09","W10","W11","W12")
  $attested = @{}
  foreach ($entry in @($attestation.scenarios)) {
    if ($entry.id -and $entry.status -eq "pass") { $attested[[string]$entry.id] = $true }
  }
  $missingScenarios = @($requiredScenarios | Where-Object { -not $attested.ContainsKey($_) })
  if ($missingScenarios.Count -gt 0) {
    throw "attestation missing passing scenarios: $($missingScenarios -join ', ')"
  }
  $runIds = @($attestation.runIds | Where-Object { $_ })

  if ($Mode -eq "Upgrade") {
    $previousProc = Start-Process -FilePath $Previous -ArgumentList @("/S") -Wait -PassThru
    if ($previousProc.ExitCode -ne 0) { throw "previous installer exit $($previousProc.ExitCode)" }
  }

  $installProc = Start-Process -FilePath $Installer -ArgumentList @("/S") -Wait -PassThru
  if ($installProc.ExitCode -ne 0) { throw "installer exit $($installProc.ExitCode)" }

  $exe = Join-Path $installDir "CapyAgent.exe"
  $deadline = (Get-Date).AddSeconds(90)
  while (-not (Test-Path -LiteralPath $exe -PathType Leaf) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
  }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "installed executable missing: $exe"
  }
  $signatures.app = Assert-SignedFile $exe "installed app" $publisher
  $uninstallers = @(Get-ChildItem -LiteralPath $installDir -Filter "Uninstall*.exe" -ErrorAction SilentlyContinue)
  if ($uninstallers.Count -ne 1) {
    throw "expected exactly one uninstaller in $installDir, found $($uninstallers.Count)"
  }
  $uninstaller = $uninstallers[0].FullName
  $signatures.uninstaller = Assert-SignedFile $uninstaller "uninstaller" $publisher

  $smokeOut = Join-Path $Out "smoke.json"
  $env:CAPYAGENT_SMOKE_OUT = $smokeOut
  $smokeProc = Start-Process -FilePath $exe -ArgumentList @("--smoke") -Wait -PassThru
  if ($smokeProc.ExitCode -ne 0) { throw "installed --smoke exited $($smokeProc.ExitCode)" }
  if (-not (Test-Path -LiteralPath $smokeOut -PathType Leaf)) { throw "smoke output missing: $smokeOut" }
  $smoke = Get-Content -LiteralPath $smokeOut -Raw | ConvertFrom-Json
  if ($smoke.ok -ne $true) { throw "smoke.ok is not true" }
  if (-not $smoke.maaFrameworkVersion) { throw "smoke has no Maa version" }
  if ([string]::IsNullOrWhiteSpace((Get-SmokeVersion $smoke))) { throw "smoke Maa version unreadable" }

  # Uninstall and verify cleanup.
  $uninstallProc = Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait -PassThru
  if ($uninstallProc.ExitCode -ne 0) { throw "uninstaller exit $($uninstallProc.ExitCode)" }
  $deadline = (Get-Date).AddSeconds(90)
  while ((Test-Path -LiteralPath $installDir) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
  }
  $cleanup.uninstalled = $true
  $cleanup.dirRemoved = -not (Test-Path -LiteralPath $installDir)
  if (-not $cleanup.dirRemoved) { throw "install directory remains after uninstall: $installDir" }
  $shortcutRoots = @(
    (Join-Path ([Environment]::GetFolderPath("Desktop")) "CapyAgent.lnk"),
    (Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs\CapyAgent.lnk")
  )
  $cleanup.shortcutsRemaining = @($shortcutRoots | Where-Object { Test-Path -LiteralPath $_ }).Count
  $uninstallKeys = @(Get-ChildItem "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
    Where-Object { $_.PSChildName -eq "com.capyagent.gui" })
  $cleanup.registryKeysRemaining = $uninstallKeys.Count
  if ($cleanup.shortcutsRemaining -gt 0 -or $cleanup.registryKeysRemaining -gt 0) {
    throw "uninstall left shortcuts ($($cleanup.shortcutsRemaining)) or uninstall keys ($($cleanup.registryKeysRemaining))"
  }
  $scriptSuccess = $true
} catch {
  $failureReason = $_.Exception.Message
} finally {
  $finishedAt = (Get-Date).ToUniversalTime().ToString("o")
  $evidenceHashes["signatures.json"] = "computed"
  $evidenceHashes["smoke.json"] = if (Test-Path -LiteralPath (Join-Path $Out "smoke.json")) {
    (Sha256Of (Join-Path $Out "smoke.json"))
  } else { $null }
  $status = if ($scriptSuccess) { "pass" } else { "fail" }
  $result = [ordered]@{
    schemaVersion = 1
    scenario = "windows-020-$Mode"
    osBuild = $osBuild
    mode = $Mode
    sha = $Sha.ToLowerInvariant()
    installerSha256 = if (Test-Path -LiteralPath $Installer) { (Sha256Of $Installer) } else { $null }
    startedAt = $startedAt
    finishedAt = $finishedAt
    expected = [ordered]@{
      signature = "Valid with trusted timestamp and matching publisher"
      smoke = "exit 0, ok=true, Maa version readable"
      cleanup = "install dir, shortcuts and uninstall key removed"
      attestation = "W01-W12 pass for the signed-in tester"
    }
    actual = [ordered]@{
      smoke = $smoke
      maa = (Get-SmokeVersion $smoke)
      signatures = $signatures
      cleanup = $cleanup
      failure = if ($failureReason) { $failureReason } else { $null }
    }
    status = $status
    runIds = $runIds
    agentIds = $agentIds
    evidenceHashes = $evidenceHashes
    cleanup = $cleanup
  }
  try {
    New-Item -ItemType Directory -Force -Path $Out | Out-Null
    $result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $Out "result.json") -Encoding UTF8
    $signatures | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Out "signatures.json") -Encoding UTF8
  } catch {
    Write-Error "failed to write acceptance evidence: $($_.Exception.Message)"
  }
  if ($scriptSuccess) {
    Write-Host "windows-020: PASS ($Mode, sha $Sha) -> $Out"
  } else {
    Write-Error "windows-020: FAIL ($Mode, sha $Sha): $failureReason"
  }
}
if (-not $scriptSuccess) { exit 1 }
exit 0
