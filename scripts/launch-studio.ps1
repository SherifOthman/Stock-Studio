$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $RepoRoot

# Optional: Read TAILSCALE_DOMAIN or NGROK_DOMAIN from mcp-server/.env for permanent HTTPS tunnel support
$McpServerEnvPath = Join-Path $RepoRoot 'mcp-server\.env'
$TailscaleDomain = ''
$NgrokDomain = ''
if (Test-Path $McpServerEnvPath) {
  foreach ($line in Get-Content $McpServerEnvPath) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    if ($trimmed -match '^TAILSCALE_DOMAIN\s*=\s*(.+)$') {
      $val = $Matches[1].Trim().Trim('"').Trim("'")
      $val = $val -replace '^https?://', ''
      $val = $val.TrimEnd('/')
      if ($val) { $TailscaleDomain = $val }
    } elseif ($trimmed -match '^NGROK_DOMAIN\s*=\s*(.+)$') {
      $val = $Matches[1].Trim().Trim('"').Trim("'")
      $val = $val -replace '^https?://', ''
      $val = $val.TrimEnd('/')
      if ($val) { $NgrokDomain = $val }
    }
  }
}

$UseTailscale = $false
$TailscaleExe = $null
$UseNgrok = $false
$NgrokExe = $null
$CloudflaredExe = $null

if ($TailscaleDomain) {
  $TailscaleExe = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
  if (-not $TailscaleExe -and (Test-Path 'C:\Program Files\Tailscale\tailscale.exe')) {
    $TailscaleExe = 'C:\Program Files\Tailscale\tailscale.exe'
  }
  if ($TailscaleExe) {
    $UseTailscale = $true
  } else {
    Write-Host "[WARN] TAILSCALE_DOMAIN ($TailscaleDomain) is configured in mcp-server\.env, but 'tailscale' is not installed." -ForegroundColor Yellow
  }
}

if (-not $UseTailscale -and $NgrokDomain) {
  $NgrokExe = (Get-Command ngrok -ErrorAction SilentlyContinue).Source
  if (-not $NgrokExe) {
    foreach ($candidate in @(
      "$env:LOCALAPPDATA\Microsoft\WinGet\Links\ngrok.exe",
      'C:\Program Files\ngrok\ngrok.exe',
      "$env:USERPROFILE\scoop\shims\ngrok.exe"
    )) {
      if (Test-Path $candidate) { $NgrokExe = $candidate; break }
    }
  }
  if ($NgrokExe) {
    $UseNgrok = $true
  } else {
    Write-Host "[WARN] NGROK_DOMAIN ($NgrokDomain) is configured in mcp-server\.env, but 'ngrok' is not installed." -ForegroundColor Yellow
    Write-Host '       Falling back to Cloudflare Quick Tunnel (cloudflared)...' -ForegroundColor Yellow
  }
}

if (-not $UseTailscale -and -not $UseNgrok) {
  $CloudflaredExe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
  if (-not $CloudflaredExe) {
    $FallbackCf = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
    if (Test-Path $FallbackCf) { $CloudflaredExe = $FallbackCf }
  }
  if (-not $CloudflaredExe) {
    Write-Host '[ERROR] Neither ngrok (with NGROK_DOMAIN) nor cloudflared is available.' -ForegroundColor Red
    Write-Host '        Install cloudflared: winget install --id Cloudflare.cloudflared -e' -ForegroundColor Yellow
    Write-Host '        Or install ngrok:    winget install --id Ngrok.Ngrok -e' -ForegroundColor Yellow
    Read-Host 'Press Enter to exit'
    exit 1
  }
}

# One-Click Clean Restart: silently stop any lingering tunnel processes and stale
# Vite/MCP listeners on ports 3000 and 4110 so every click starts cleanly.
$CleanedAny = $false

foreach ($procName in @('ngrok', 'cloudflared')) {
  $lingering = Get-Process -Name $procName -ErrorAction SilentlyContinue
  if ($lingering) {
    $CleanedAny = $true
    $lingering | Stop-Process -Force -ErrorAction SilentlyContinue
  }
}

foreach ($port in @(3000, 4110)) {
  $listeners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  if ($listeners) {
    $pids = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($ownerPid in $pids) {
      if ($ownerPid -and $ownerPid -gt 0 -and $ownerPid -ne $PID) {
        $CleanedAny = $true
        Stop-Process -Id $ownerPid -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

if ($CleanedAny) {
  Write-Host '[INFO] Cleaned up previous VectorMotion Studio / tunnel processes. Waiting 1s for ports to release...' -ForegroundColor Yellow
  Start-Sleep -Seconds 1
}

$LogDir = Join-Path $RepoRoot '.tmp'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$ViteOut = Join-Path $LogDir 'vite.out.log'
$ViteErr = Join-Path $LogDir 'vite.err.log'
$McpOut  = Join-Path $LogDir 'mcp.out.log'
$McpErr  = Join-Path $LogDir 'mcp.err.log'
$CfOut   = Join-Path $LogDir 'cloudflared.out.log'
$CfErr   = Join-Path $LogDir 'cloudflared.err.log'
$NgrokOut = Join-Path $LogDir 'ngrok.out.log'
$NgrokErr = Join-Path $LogDir 'ngrok.err.log'

foreach ($f in @($ViteOut, $ViteErr, $McpOut, $McpErr, $CfOut, $CfErr, $NgrokOut, $NgrokErr)) {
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
  $TunnelLabel = if ($UseTailscale) { "Permanent Tailscale Funnel ($TailscaleDomain)" } elseif ($UseNgrok) { "Permanent ngrok ($NgrokDomain)" } else { 'Cloudflare Quick Tunnel' }
  Write-Host "Starting Vite, MCP HTTP Bridge, and $TunnelLabel in parallel..." -ForegroundColor Cyan

  $ViteProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm run dev' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ViteOut -RedirectStandardError $ViteErr -PassThru
  $ChildProcs += $ViteProc

  $McpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $McpOut -RedirectStandardError $McpErr -PassThru
  $ChildProcs += $McpProc

  $TunnelProc = $null
  if ($UseTailscale) {
    & $TailscaleExe funnel --bg 4110 *> $null
  } elseif ($UseNgrok) {
    $TunnelProc = Start-Process -FilePath $NgrokExe -ArgumentList 'http', "--url=$NgrokDomain", '4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $NgrokOut -RedirectStandardError $NgrokErr -PassThru
    $ChildProcs += $TunnelProc
  } else {
    $TunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfOut -RedirectStandardError $CfErr -PassThru
    $ChildProcs += $TunnelProc
  }

  # Hidden watchdog: guarantees all child servers (Vite, MCP, ngrok/cloudflared) and ports 3000/4110
  # are killed immediately even if the user closes this console window with the X button.
  $WatchdogScript = @"
while (`$true) {
  Start-Sleep -Milliseconds 500
  if (-not (Get-Process -Id $PID -ErrorAction SilentlyContinue)) {
    foreach (`$cid in @($($ViteProc.Id), $($McpProc.Id), $($TunnelProc.Id))) {
      if (`$cid) { & taskkill /PID `$cid /T /F *> `$null }
    }
    Get-Process -Name ngrok, cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    foreach (`$p in @(3000, 4110)) {
      Get-NetTCPConnection -LocalPort `$p -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
        if (`$_.OwningProcess -gt 0) { Stop-Process -Id `$_.OwningProcess -Force -ErrorAction SilentlyContinue }
      }
    }
    break
  }
}
"@
  $WatchdogBytes = [System.Text.Encoding]::Unicode.GetBytes($WatchdogScript)
  $WatchdogEncoded = [Convert]::ToBase64String($WatchdogBytes)
  $WatchdogProc = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $WatchdogEncoded -WindowStyle Hidden -PassThru
  $ChildProcs += $WatchdogProc

  $viteOk = $false
  $mcpOk = $false
  $TunnelUrl = if ($UseTailscale) { "https://$TailscaleDomain" } elseif ($UseNgrok) { "https://$NgrokDomain" } else { $null }
  $ngrokReady = $false
  $ngrokRetried = $false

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

    if ($UseNgrok -and $TunnelProc.HasExited) {
      $errText = if (Test-Path $NgrokErr) { Get-Content $NgrokErr -Raw } else { '' }
      if (-not $ngrokRetried -and $errText -match 'ERR_NGROK_334') {
        $ngrokRetried = $true
        Write-Host '[INFO] Waiting for ngrok cloud to release previous endpoint, retrying in 2.5s...' -ForegroundColor Yellow
        Start-Sleep -Milliseconds 2500
        if (Test-Path $NgrokErr) { Remove-Item $NgrokErr -Force -ErrorAction SilentlyContinue }
        if (Test-Path $NgrokOut) { Remove-Item $NgrokOut -Force -ErrorAction SilentlyContinue }
        $TunnelProc = Start-Process -FilePath $NgrokExe -ArgumentList 'http', "--url=$NgrokDomain", '4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $NgrokOut -RedirectStandardError $NgrokErr -PassThru
        $ChildProcs += $TunnelProc
        continue
      }
      Write-Host '[ERROR] ngrok tunnel exited on startup!' -ForegroundColor Red
      if ($errText) {
        Write-Host '--- ngrok.err.log ---' -ForegroundColor Yellow
        Write-Host $errText
      }
      if (Test-Path $NgrokOut) {
        Write-Host '--- ngrok.out.log ---' -ForegroundColor Yellow
        Get-Content $NgrokOut -Raw | Write-Host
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

    if ($UseNgrok -and -not $ngrokReady) {
      try {
        $r3 = Invoke-WebRequest -Uri 'http://127.0.0.1:4040/api/tunnels' -UseBasicParsing -TimeoutSec 1
        if ($r3.StatusCode -eq 200) { $ngrokReady = $true }
      } catch {}
    }

    if (-not $UseTailscale -and -not $UseNgrok -and -not $TunnelUrl) {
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

    if ($viteOk -and $mcpOk -and ($TunnelUrl -and (-not $UseNgrok -or $ngrokReady -or $i -ge 12))) { break }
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
  Write-Host "  Tunnel Mode           : $TunnelLabel" -ForegroundColor White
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
  Write-Host "Shutting down Studio, MCP Server, and $TunnelLabel..." -ForegroundColor Yellow
  Stop-AllChildren
}
