<#
Quick install of Oracle Access Admin on Windows 10/11.

  irm https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.ps1 | iex

With options:

  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.ps1))) -Network

From a clone or download:

  powershell -ExecutionPolicy Bypass -File .\install.ps1 [-Dir C:\apps\oracle-admin] [-NoStart] [-Network]

Options:
  -Dir DIR    Where to put the app (default %USERPROFILE%\oracle-access-admin)
  -NoStart    Install only, do not start the app
  -Network    Make it reachable from other computers: HTTPS on port 8443 with sign-in.
              Saved in .env, so "npm start" keeps using it.

Installs Git and Node.js LTS with winget if they are missing.
Run it again to update. connections.json, audit-log.jsonl and .env are kept.
Works in Windows PowerShell 5.1 and PowerShell 7.
#>
param(
  [string]$Dir = $(if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path $HOME 'oracle-access-admin' }),
  [switch]$NoStart,
  [switch]$Network
)

$ErrorActionPreference = 'Stop'
$RepoUrl = 'https://github.com/adamhalvars/oracle-access-admin.git'
$MinNodeMajor = 22

function Log([string]$msg) { Write-Host '==> ' -ForegroundColor Green -NoNewline; Write-Host $msg }
function Warn([string]$msg) { Write-Host 'Note: ' -ForegroundColor Yellow -NoNewline; Write-Host $msg }
function Die([string]$msg) { Write-Host 'Error: ' -ForegroundColor Red -NoNewline; Write-Host $msg; throw $msg }

function Test-Cmd([string]$name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }

# winget installs into PATH entries that this session does not see yet.
function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
}

function Install-WithWinget([string]$id, [string]$what) {
  if (-not (Test-Cmd 'winget')) {
    Die "$what is missing and winget is not available. Install $what yourself and run this again."
  }
  Log "Installing $what with winget"
  & winget install --id $id --exact --source winget --silent --accept-package-agreements --accept-source-agreements
  # 0 = installed; -1978335189 = already installed / no newer version
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { Die "winget could not install $what (exit code $LASTEXITCODE)." }
  Update-SessionPath
}

function Get-NodeMajor {
  if (-not (Test-Cmd 'node')) { return 0 }
  try { return [int](& node -p "process.versions.node.split('.')[0]") } catch { return 0 }
}

# Native commands do not throw on failure, so check the exit code.
function Invoke-Native([string]$exe, [string[]]$arguments) {
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { Die "$exe $($arguments -join ' ') failed (exit code $LASTEXITCODE)." }
}

# ---------- 1. Git ----------
if (-not (Test-Cmd 'git')) { Install-WithWinget 'Git.Git' 'Git' }
if (-not (Test-Cmd 'git')) { Die 'Git was installed but is not on the PATH yet. Open a new PowerShell window and run this again.' }

# ---------- 2. Node.js 22+ ----------
if ((Get-NodeMajor) -lt $MinNodeMajor) {
  Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js LTS'
  $major = Get-NodeMajor
  if ($major -lt $MinNodeMajor) {
    $found = if (Test-Cmd 'node') { & node -v } else { 'none' }
    Die "Node.js $MinNodeMajor or newer is required, found $found. Install it from https://nodejs.org (or open a new PowerShell window) and run this again."
  }
}
# npm.cmd, not npm.ps1: the .ps1 shim is blocked when scripts are disabled.
$Npm = (Get-Command 'npm.cmd' -ErrorAction SilentlyContinue).Source
if (-not $Npm) { Die 'npm was not found. Reinstall Node.js from https://nodejs.org and run this again.' }
Log "Using Node.js $(& node -v)"

# ---------- 3. Get or update the code ----------
if (Test-Path (Join-Path $Dir '.git')) {
  Log "Updating $Dir"
  Invoke-Native 'git' @('-C', $Dir, 'pull', '--ff-only')
} elseif ((Test-Path $Dir) -and (Get-ChildItem -Force $Dir | Select-Object -First 1)) {
  Die "$Dir exists and is not a git clone. Move it away or use -Dir."
} else {
  Log "Downloading the app to $Dir"
  Invoke-Native 'git' @('clone', '--depth', '1', $RepoUrl, $Dir)
}

# ---------- 4. Dependencies ----------
Log 'Installing dependencies'
Push-Location $Dir
try {
  Invoke-Native $Npm @('ci', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error')
} finally { Pop-Location }

# ---------- 5. Network access ----------
$EnvFile = Join-Path $Dir '.env'
$hasHost = (Test-Path $EnvFile) -and (Select-String -Path $EnvFile -Pattern '^HOST=' -Quiet)
if ($Network) {
  if ($hasHost) {
    Log "Keeping the existing HOST setting in $EnvFile"
  } else {
    # The app puts this computer's own IP addresses in the certificate by itself.
    Log "Turning on network access (saved in $EnvFile)"
    $lines = @(
      '# Network access: HTTPS on port 8443 with sign-in. Remove this line to go back to 127.0.0.1:3000.',
      'HOST=0.0.0.0'
    )
    $prefix = ''
    if ((Test-Path $EnvFile) -and (Get-Item $EnvFile).Length -gt 0) {
      $last = [IO.File]::ReadAllText($EnvFile)
      if (-not $last.EndsWith("`n")) { $prefix = "`n" }
    }
    [IO.File]::AppendAllText($EnvFile, $prefix + ($lines -join "`n") + "`n")
  }
}
$networkOn = (Test-Path $EnvFile) -and (Select-String -Path $EnvFile -Pattern '^HOST=0\.0\.0\.0' -Quiet)

if ($networkOn -and -not (Test-Cmd 'openssl')) {
  $gitOpenssl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
  if (-not (Test-Path $gitOpenssl)) {
    Warn 'openssl was not found. It is needed for the self-signed HTTPS certificate. Install Git for Windows (it includes openssl) or set TLS=files in .env.'
  }
}

# ---------- 6. Done ----------
Write-Host ''
Log "Done. Oracle Access Admin is in $Dir"
Write-Host "    Start it later with:  cd `"$Dir`"; npm start"
if ($networkOn) {
  $ips = @()
  try {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
      Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback' } |
      Select-Object -ExpandProperty IPAddress
  } catch { }
  foreach ($ip in $ips) { Write-Host "    Then open:            https://${ip}:8443" }
  Write-Host '    The certificate is self-signed, so the browser warns the first time.'
  Write-Host '    First time: create the admin account with the setup code printed when the app starts.'
  Write-Host '    If it cannot be reached, open the port in Windows Firewall (PowerShell as administrator):'
  Write-Host '      New-NetFirewallRule -DisplayName "Oracle Access Admin" -Direction Inbound -Protocol TCP -LocalPort 8443 -Action Allow'
} else {
  Write-Host '    Then open:            http://127.0.0.1:3000'
}
Write-Host '    Update:               run this installer again'

if (-not $NoStart) {
  Write-Host ''
  Log 'Starting (press Ctrl+C to stop)'
  Push-Location $Dir
  try { & $Npm start } finally { Pop-Location }
}
