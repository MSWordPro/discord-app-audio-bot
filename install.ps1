#Requires -RunAsAdministrator
<#
.SYNOPSIS
    One-shot installer for Discord App Audio Bot.
    Run this once; afterwards use  npm start  /  npm run setup.

.DESCRIPTION
    1. Checks Windows build (requires 20348+ for WASAPI process loopback).
    2. Installs Node.js LTS via winget if it isn't already installed.
    3. Runs  npm install  in the project directory.
    4. Reminds you to place AudioCapture.exe in native\bin\.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step([string]$msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-OK([string]$msg)   { Write-Host "  OK  $msg" -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host "  !!  $msg" -ForegroundColor Yellow }
function Write-Fail([string]$msg) { Write-Host " FAIL $msg" -ForegroundColor Red }

# ── 1. Windows build check ────────────────────────────────────────────────────
Write-Step "Checking Windows build"

$build = [System.Environment]::OSVersion.Version.Build
Write-Host "  Build: $build"

if ($build -lt 20348) {
    Write-Fail "This bot requires Windows 10 build 20348 or Windows 11 (you have build $build)."
    Write-Warn "WASAPI process loopback is not available on older builds."
    Write-Host ""
    Write-Host "Press any key to exit..."
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    exit 1
}
Write-OK "Windows build $build — process loopback supported."

# ── 2. Node.js ────────────────────────────────────────────────────────────────
Write-Step "Checking for Node.js"

# Refresh PATH from registry before checking — covers the case where Node was
# just installed in a previous run but this session hasn't seen it yet.
$env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" +
            [System.Environment]::GetEnvironmentVariable("PATH", "User")

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue

if ($nodeCmd) {
    $nodeVer = & node --version
    Write-OK "Node.js $nodeVer already installed."
} else {
    Write-Warn "Node.js not found. Installing via winget..."

    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        Write-Fail "winget is not available on this machine."
        Write-Warn "Install Node.js manually:"
        Write-Warn "  1. Go to https://nodejs.org"
        Write-Warn "  2. Click the LTS download button and run the installer"
        Write-Warn "  3. Re-open PowerShell and run this script again"
        Write-Host "`nPress any key to exit..."
        $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
        exit 1
    }

    winget install --id OpenJS.NodeJS.LTS --silent --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "winget install failed (exit code $LASTEXITCODE)."
        Write-Warn "Install Node.js manually:"
        Write-Warn "  1. Go to https://nodejs.org"
        Write-Warn "  2. Click the LTS download button and run the installer"
        Write-Warn "  3. Re-open PowerShell and run this script again"
        Write-Host "`nPress any key to exit..."
        $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
        exit 1
    }

    # Reload PATH so the newly installed node/npm are visible in this session
    $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" +
                [System.Environment]::GetEnvironmentVariable("PATH", "User")

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Warn "Node.js was installed but is still not on PATH in this session."
        Write-Warn "Close this window, reopen PowerShell, and run install.ps1 again."
        Write-Host "`nPress any key to exit..."
        $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
        exit 1
    }

    $nodeVer = & node --version
    Write-OK "Node.js $nodeVer installed successfully."
}

# Verify minimum version (18)
$major = [int]($nodeVer -replace 'v(\d+)\..*', '$1')
if ($major -lt 18) {
    Write-Fail "Node.js $nodeVer is too old — minimum required is v18."
    Write-Warn "Download the latest LTS from https://nodejs.org and re-run this script."
    Write-Host "`nPress any key to exit..."
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    exit 1
}

# Confirm npm is also available
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npmCmd) {
    Write-Fail "npm not found even though Node.js is installed. Try closing and reopening PowerShell, then run install.ps1 again."
    Write-Host "`nPress any key to exit..."
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    exit 1
}

# ── 3. Execution policy ───────────────────────────────────────────────────────
Write-Step "Checking PowerShell execution policy"

$policy = Get-ExecutionPolicy -Scope CurrentUser
if ($policy -eq 'Restricted' -or $policy -eq 'Undefined') {
    Write-Warn "Execution policy is '$policy' — npm scripts will be blocked."
    Write-Host "  Setting execution policy to RemoteSigned for current user..." -ForegroundColor Gray
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
    Write-OK "Execution policy set to RemoteSigned."
} else {
    Write-OK "Execution policy is '$policy' — OK."
}

# ── 5. npm install ────────────────────────────────────────────────────────────
Write-Step "Installing npm packages"

$projectDir = $PSScriptRoot
Set-Location $projectDir

Write-Host "  Running: npm install" -ForegroundColor Gray
npm install
if ($LASTEXITCODE -ne 0) {
    Write-Fail "npm install failed. Check the output above."
    Write-Host "`nPress any key to exit..."
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    exit 1
}
Write-OK "All npm packages installed."

# ── 6. Native binary check ────────────────────────────────────────────────────
Write-Step "Checking native helper"

$helperPath = Join-Path $projectDir "native\bin\AudioCapture.exe"
if (Test-Path $helperPath) {
    Write-OK "AudioCapture.exe found at native\bin\"
} else {
    Write-Warn "AudioCapture.exe NOT found at native\bin\"
    Write-Warn ""
    Write-Warn "Download it from the GitHub Releases page into native\bin\, or build it"
    Write-Warn "(needs the .NET SDK 8+ — https://dotnet.microsoft.com/download):"
    Write-Warn ""
    Write-Warn "  dotnet build native\AudioCapture\AudioCapture.csproj -c Release -o native\bin"
    Write-Warn ""
    Write-Warn "Run that command in this folder, then start the bot."
}

# ── Done ──────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Installation complete!" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "  Next steps:"
Write-Host "  1. Build AudioCapture.exe (see above) if not already done"
Write-Host "  2. Run the setup wizard:   npm run setup"
Write-Host "  3. Start the bot:          npm start"
Write-Host ""
Write-Host "Press any key to close..."
$null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
