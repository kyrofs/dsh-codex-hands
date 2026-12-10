<#
.SYNOPSIS
  dsh-codex-hands — Windows side installer.

.DESCRIPTION
  Turns this Windows box into the "hands" half of the bridge: enables OpenSSH
  Server, authorises the Linux key, installs the MCP server into
  %LOCALAPPDATA%\codex-hands and verifies it by running --selftest.

  Run in an elevated PowerShell (Administrator), because enabling the OpenSSH
  Server capability and editing administrators_authorized_keys need it.

.EXAMPLE
  .\install\windows.ps1 -LinuxPubKey (Get-Content C:\key.pub -Raw)

.EXAMPLE
  .\install\windows.ps1 -LinuxPubKey "ssh-ed25519 AAAA... dsh-codex-hands" -Port 2222
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$LinuxPubKey,

  [int]$Port = 22,

  [string]$Workspace = "",

  [switch]$SkipFirewall
)

$ErrorActionPreference = "Stop"

function Assert-Admin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this script from an elevated PowerShell (Run as Administrator)."
  }
}

function Enable-Sshd {
  $capability = Get-WindowsCapability -Online -Name "OpenSSH.Server*" | Select-Object -First 1
  if (-not $capability) {
    throw "OpenSSH.Server capability not found. This script supports Windows 10/11 client SKUs."
  }
  if ($capability.State -ne "Installed") {
    Write-Host "Installing OpenSSH.Server ..."
    Add-WindowsCapability -Online -Name $capability.Name | Out-Null
  }
  Set-Service -Name sshd -StartupType Automatic
  if ((Get-Service sshd).Status -ne "Running") { Start-Service sshd }
  Write-Host "sshd: $((Get-Service sshd).Status), port $Port"
}

function Set-FirewallRule {
  if ($SkipFirewall) { return }
  $name = "OpenSSH-Server-In-TCP"
  $existing = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Host "firewall rule $name already exists"
    return
  }
  New-NetFirewallRule -Name $name -DisplayName "OpenSSH Server (sshd)" -Enabled True `
    -Direction Inbound -Protocol TCP -Action Allow -LocalPort $Port | Out-Null
  Write-Host "firewall rule $name created for tcp/$Port"
}

function Add-AuthorizedKey {
  param([string]$Key)

  $key = $Key.Trim()
  if ($key -notmatch '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com) ') {
    throw "LinuxPubKey does not look like an OpenSSH public key."
  }

  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)

  if ($isAdmin) {
    # Elevated sessions authenticate as the Administrators group, so sshd reads
    # administrators_authorized_keys (Match Group administrators in sshd_config).
    $file = Join-Path $env:ProgramData "ssh\administrators_authorized_keys"
    $acl = @("/inheritance:r", "/grant:r", "*S-1-5-32-544:F", "/grant:r", "*S-1-5-18:F")
  } else {
    $dir = Join-Path $env:USERPROFILE ".ssh"
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $file = Join-Path $dir "authorized_keys"
    $acl = @("/inheritance:r", "/grant:r", "*S-1-5-32-544:F", "/grant:r", "*S-1-5-18:F")
  }

  New-Item -ItemType Directory -Force -Path (Split-Path $file) | Out-Null
  $current = if (Test-Path $file) { Get-Content $file -Raw } else { "" }
  if ($current -notmatch [regex]::Escape($key)) {
    Add-Content -Path $file -Value $key -Encoding ascii
    Write-Host "key added to $file"
  } else {
    Write-Host "key already present in $file"
  }
  & icacls.exe $file @acl | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $file" }
}

function Install-Bridge {
  param([string]$Destination)

  $source = Join-Path $PSScriptRoot "..\bridge"
  if (-not (Test-Path $source)) { throw "bridge/ not found next to install/ ($source)" }

  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  Copy-Item -Path (Join-Path $source "*") -Destination $Destination -Recurse -Force

  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    throw "node.exe not found on PATH. Install Node.js 20+ and re-run."
  }

  $cmdPath = Join-Path $Destination "codex-hands.cmd"
  $lines = @(
    "@echo off"
    "set CODEX_HANDS_WORKSPACE=$Workspace"
    "`"$node`" `"$Destination\server.mjs`" %*"
  )
  Set-Content -Path $cmdPath -Value $lines -Encoding ascii
  Write-Host "wrapper: $cmdPath"
  return $cmdPath
}

function Test-Bridge {
  param([string]$CmdPath)
  $output = & cmd.exe /c "`"$CmdPath`" --selftest" 2>&1 | Out-String
  Write-Host $output.Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "bridge selftest failed (exit $LASTEXITCODE). Is Codex CLI installed and logged in?"
  }
}

Assert-Admin
Enable-Sshd
Set-FirewallRule
Add-AuthorizedKey -Key $LinuxPubKey

$destination = Join-Path $env:LOCALAPPDATA "codex-hands"
$cmdPath = Install-Bridge -Destination $destination
Test-Bridge -CmdPath $cmdPath

Write-Host ""
Write-Host "Windows side ready."
Write-Host "Run on the Linux box:"
Write-Host ""
Write-Host "  ./install/linux.sh --host <this-box-ip> --user $env:USERNAME --remote-cmd `"$cmdPath`""
Write-Host ""
Write-Host "Or pass --remote-cmd only; both forms resolve to the same wrapper."
