$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $RepoRoot

$CloudflaredExe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $CloudflaredExe) {
  $FallbackCf = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
  if (Test-Path $FallbackCf) { $CloudflaredExe = $FallbackCf }
}
if (-not $CloudflaredExe) {
  Write-Host '[ERROR] cloudflared is not installed. Run: winget install --id Cloudflare.cloudflared -e' -ForegroundColor Red
  Read-Host 'Press Enter to exit'
  exit 1
}

# Check if port 4110 is already occupied before starting httpServer.js
$PortListeners = Get-NetTCPConnection -LocalPort 4110 -State Listen -ErrorAction SilentlyContinue
if ($PortListeners) {
  $OwnerPid = ($PortListeners | Select-Object -First 1).OwningProcess
  $OwnerProc = Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue
  $ProcName = if ($OwnerProc) { $OwnerProc.ProcessName } else { 'unknown' }
  if ($ProcName -eq 'node') {
    Write-Host "[INFO] Stopping stale node process on port 4110 (PID $OwnerPid)..." -ForegroundColor Yellow
    Stop-Process -Id $OwnerPid -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
  } else {
    Write-Host "[ERROR] Port 4110 is already in use by '$ProcName' (PID $OwnerPid)." -ForegroundColor Red
    Write-Host 'Close the existing process and try again.' -ForegroundColor Yellow
    Read-Host 'Press Enter to exit'
    exit 1
  }
}

$LogDir = Join-Path $RepoRoot '.tmp'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$ViteOut = Join-Path $LogDir 'vite.out.log'
$ViteErr = Join-Path $LogDir 'vite.err.log'
$McpOut  = Join-Path $LogDir 'mcp.out.log'
$McpErr  = Join-Path $LogDir 'mcp.err.log'
$CfOut   = Join-Path $LogDir 'cloudflared.out.log'
$CfErr   = Join-Path $LogDir 'cloudflared.err.log'

foreach ($f in @($ViteOut, $ViteErr, $McpOut, $McpErr, $CfOut, $CfErr)) {
  if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}

$ChildProcs = @()

function Stop-AllChildren {
  foreach ($p in $ChildProcs) {
    if ($null -ne $p -and -not $p.HasExited) {
      try {
        & taskkill /PID $p.Id /T /F *> $null
      } catch {
        try { $p.Kill() } catch {}
      }
    }
  }
}

try {
  Write-Host 'Starting Vite, MCP HTTP Bridge, and Cloudflare Tunnel in parallel...' -ForegroundColor Cyan

  $ViteProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm run dev' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ViteOut -RedirectStandardError $ViteErr -PassThru
  $ChildProcs += $ViteProc

  $McpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $McpOut -RedirectStandardError $McpErr -PassThru
  $ChildProcs += $McpProc

  $CfProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfOut -RedirectStandardError $CfErr -PassThru
  $ChildProcs += $CfProc

  $viteOk = $false
  $mcpOk = $false
  $TunnelUrl = $null

  for ($i = 0; $i -lt 80; $i++) {
    if ($McpProc.HasExited) {
      Write-Host '[ERROR] MCP HTTP Server crashed on startup!' -ForegroundColor Red
      if (Test-Path $McpErr) {
        Write-Host '--- mcp.err.log ---' -ForegroundColor Yellow
        Get-Content $McpErr -Raw | Write-Host
      }
      if (Test-Path $McpOut) {
        Write-Host '--- mcp.out.log ---' -ForegroundColor Yellow
        Get-Content $McpOut -Raw | Write-Host
      }
      Read-Host 'Press Enter to exit'
      exit 1
    }

    if (-not $viteOk) {
      try {
        $r1 = Invoke-WebRequest -Uri 'http://localhost:3000/' -UseBasicParsing -TimeoutSec 1
        if ($r1.StatusCode -eq 200) { $viteOk = $true }
      } catch {}
    }

    if (-not $mcpOk) {
      try {
        $r2 = Invoke-WebRequest -Uri 'http://127.0.0.1:4110/health' -UseBasicParsing -TimeoutSec 1
        if ($r2.StatusCode -eq 200) { $mcpOk = $true }
      } catch {}
    }

    if (-not $TunnelUrl) {
      foreach ($logFile in @($CfErr, $CfOut)) {
        if (Test-Path $logFile) {
          $text = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
          if ($text -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
            $TunnelUrl = $Matches[0]
            break
          }
        }
      }
    }

    if ($viteOk -and $mcpOk -and $TunnelUrl) { break }
    Start-Sleep -Milliseconds 300
  }

  if ($viteOk) {
    Start-Process 'http://localhost:3000/'
  } else {
    Write-Host '[WARN] Vite did not respond on http://localhost:3000/ within timeout.' -ForegroundColor Yellow
  }

  # Read .env.mcp
  $EnvMcpPath = Join-Path $RepoRoot '.env.mcp'
  $ClientId = ''
  $ClientSecret = ''
  $Passcode = ''
  if (Test-Path $EnvMcpPath) {
    foreach ($line in Get-Content $EnvMcpPath) {
      if ($line -match '^OAUTH_CLIENT_ID=(.+)$') { $ClientId = $Matches[1].Trim() }
      elseif ($line -match '^OAUTH_CLIENT_SECRET=(.+)$') { $ClientSecret = $Matches[1].Trim() }
      elseif ($line -match '^OAUTH_PASSCODE=(.+)$') { $Passcode = $Matches[1].Trim() }
    }
  }

  $McpUrl = if ($TunnelUrl) { "$TunnelUrl/mcp" } else { 'http://127.0.0.1:4110/mcp (tunnel URL not detected yet)' }
  if ($TunnelUrl) {
    try { Set-Clipboard -Value $McpUrl } catch {}
  }

  Clear-Host
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host '  VectorMotion Studio + Gemini MCP Connector is RUNNING' -ForegroundColor Green
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host ''
  Write-Host '  Studio Local URL      : http://localhost:3000/' -ForegroundColor White
  Write-Host "  Gemini MCP Server URL : $McpUrl" -ForegroundColor Cyan
  if ($TunnelUrl) {
    Write-Host '  (Copied MCP URL to clipboard!)' -ForegroundColor DarkGray
  }
  Write-Host ''
  Write-Host "  OAuth Client ID       : $ClientId" -ForegroundColor Yellow
  Write-Host "  OAuth Client Secret   : $ClientSecret" -ForegroundColor Yellow
  Write-Host "  Approval Passcode     : $Passcode" -ForegroundColor Yellow
  Write-Host ''
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host '  Keep this window open while working.' -ForegroundColor Gray
  Write-Host '  Press Ctrl+C or close this window to stop all servers cleanly.' -ForegroundColor Gray
  Write-Host '======================================================================' -ForegroundColor Green

  while ($true) {
    Start-Sleep -Seconds 2
    if ($McpProc.HasExited -and $ViteProc.HasExited) { break }
  }
} finally {
  Write-Host ''
  Write-Host 'Shutting down Studio, MCP Server, and Cloudflare Tunnel...' -ForegroundColor Yellow
  Stop-AllChildren
}
