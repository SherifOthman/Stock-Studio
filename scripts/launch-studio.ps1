param(
  [ValidateSet('', 'svg', 'video', 'both')]
  [string]$Mode = ''
)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $RepoRoot

# 1. Interactive mode selector when -Mode is not supplied
if (-not $Mode) {
  Clear-Host
  Write-Host '======================================================================' -ForegroundColor Cyan
  Write-Host '  VectorMotion Studio Launcher - Select Active MCP Mode' -ForegroundColor Cyan
  Write-Host '======================================================================' -ForegroundColor Cyan
  Write-Host ''
  Write-Host '  [1] SVG Studio           (Port 4110 - VectorMotion SVG MCP)  [default]' -ForegroundColor White
  Write-Host '  [2] Video Studio         (Port 4120 - vectormotion-video MCP)' -ForegroundColor White
  Write-Host '  [3] Both SVG + Video     (Ports 4110 & 4120)' -ForegroundColor White
  Write-Host ''
  $choice = (Read-Host 'Select mode [1/2/3]').Trim().ToLowerInvariant()
  switch ($choice) {
    ''      { $Mode = 'svg' }
    '1'     { $Mode = 'svg' }
    'svg'   { $Mode = 'svg' }
    '2'     { $Mode = 'video' }
    'video' { $Mode = 'video' }
    '3'     { $Mode = 'both' }
    'both'  { $Mode = 'both' }
    default {
      Write-Host "[WARN] Unrecognized choice '$choice' - defaulting to SVG Studio." -ForegroundColor Yellow
      $Mode = 'svg'
    }
  }
}

$RunSvg   = ($Mode -eq 'svg' -or $Mode -eq 'both')
$RunVideo = ($Mode -eq 'video' -or $Mode -eq 'both')
$ModeLabel = switch ($Mode) {
  'svg'   { 'SVG Studio (Port 4110)' }
  'video' { 'Video Studio (Port 4120)' }
  'both'  { 'Both SVG + Video (Ports 4110 & 4120)' }
}

function Read-EnvMap {
  param([string]$FilePath)
  $map = @{}
  if (Test-Path $FilePath) {
    foreach ($line in Get-Content $FilePath) {
      $trimmed = $line.Trim()
      if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
      $eq = $trimmed.IndexOf('=')
      if ($eq -gt 0) {
        $k = $trimmed.Substring(0, $eq).Trim()
        $v = $trimmed.Substring($eq + 1).Trim().Trim('"').Trim("'")
        $map[$k] = $v
      }
    }
  }
  return $map
}

function Normalize-Domain {
  param([string]$Raw)
  if (-not $Raw) { return '' }
  $v = $Raw.Trim().Trim('"').Trim("'")
  $v = $v -replace '^https?://', ''
  return $v.TrimEnd('/')
}

# Read tunnel domains from active server env files (with clean cross-fallback)
$SvgEnvMap   = Read-EnvMap (Join-Path $RepoRoot 'mcp-server\.env')
$VideoEnvMap = Read-EnvMap (Join-Path $RepoRoot 'video-mcp-server\.env')

$TailscaleDomain = ''
$NgrokDomain     = ''
if ($RunVideo -and -not $RunSvg) {
  $TailscaleDomain = Normalize-Domain ($VideoEnvMap['TAILSCALE_DOMAIN'])
  if (-not $TailscaleDomain) { $TailscaleDomain = Normalize-Domain ($SvgEnvMap['TAILSCALE_DOMAIN']) }
  $NgrokDomain = Normalize-Domain ($VideoEnvMap['NGROK_DOMAIN'])
  if (-not $NgrokDomain) { $NgrokDomain = Normalize-Domain ($SvgEnvMap['NGROK_DOMAIN']) }
} else {
  $TailscaleDomain = Normalize-Domain ($SvgEnvMap['TAILSCALE_DOMAIN'])
  if (-not $TailscaleDomain) { $TailscaleDomain = Normalize-Domain ($VideoEnvMap['TAILSCALE_DOMAIN']) }
  $NgrokDomain = Normalize-Domain ($SvgEnvMap['NGROK_DOMAIN'])
  if (-not $NgrokDomain) { $NgrokDomain = Normalize-Domain ($VideoEnvMap['NGROK_DOMAIN']) }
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
    Write-Host "[WARN] TAILSCALE_DOMAIN ($TailscaleDomain) is configured, but 'tailscale' is not installed." -ForegroundColor Yellow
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
    Write-Host "[WARN] NGROK_DOMAIN ($NgrokDomain) is configured, but 'ngrok' is not installed." -ForegroundColor Yellow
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
    Write-Host '[ERROR] Neither tailscale, ngrok (with NGROK_DOMAIN), nor cloudflared is available.' -ForegroundColor Red
    Write-Host '        Install cloudflared: winget install --id Cloudflare.cloudflared -e' -ForegroundColor Yellow
    Write-Host '        Or install ngrok:    winget install --id Ngrok.Ngrok -e' -ForegroundColor Yellow
    Read-Host 'Press Enter to exit'
    exit 1
  }
}

# One-Click Clean Restart: stop lingering tunnels and listeners on active ports
$ActivePorts = @(3000)
if ($RunSvg)   { $ActivePorts += 4110 }
if ($RunVideo) { $ActivePorts += 4120 }

$CleanedAny = $false
foreach ($procName in @('ngrok', 'cloudflared')) {
  $lingering = Get-Process -Name $procName -ErrorAction SilentlyContinue
  if ($lingering) {
    $CleanedAny = $true
    $lingering | Stop-Process -Force -ErrorAction SilentlyContinue
  }
}

foreach ($port in $ActivePorts) {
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
$ViteOut     = Join-Path $LogDir 'vite.out.log'
$ViteErr     = Join-Path $LogDir 'vite.err.log'
$SvgMcpOut   = Join-Path $LogDir 'mcp.out.log'
$SvgMcpErr   = Join-Path $LogDir 'mcp.err.log'
$VidMcpOut   = Join-Path $LogDir 'video-mcp.out.log'
$VidMcpErr   = Join-Path $LogDir 'video-mcp.err.log'
$CfSvgOut    = Join-Path $LogDir 'cloudflared.out.log'
$CfSvgErr    = Join-Path $LogDir 'cloudflared.err.log'
$CfVidOut    = Join-Path $LogDir 'cloudflared-video.out.log'
$CfVidErr    = Join-Path $LogDir 'cloudflared-video.err.log'
$NgrokOut    = Join-Path $LogDir 'ngrok.out.log'
$NgrokErr    = Join-Path $LogDir 'ngrok.err.log'

foreach ($f in @($ViteOut, $ViteErr, $SvgMcpOut, $SvgMcpErr, $VidMcpOut, $VidMcpErr, $CfSvgOut, $CfSvgErr, $CfVidOut, $CfVidErr, $NgrokOut, $NgrokErr)) {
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
  Write-Host "Starting VectorMotion Studio [$ModeLabel] with $TunnelLabel..." -ForegroundColor Cyan

  $ViteProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm run dev' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ViteOut -RedirectStandardError $ViteErr -PassThru
  $ChildProcs += $ViteProc

  $SvgMcpProc = $null
  if ($RunSvg) {
    $SvgMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $SvgMcpOut -RedirectStandardError $SvgMcpErr -PassThru
    $ChildProcs += $SvgMcpProc
  }

  $VidMcpProc = $null
  if ($RunVideo) {
    $vidCmd = if ($UseTailscale) { 'set VIDEO_PUBLIC_PREFIX=/video&& npm --prefix video-mcp-server run start:http' } else { 'npm --prefix video-mcp-server run start:http' }
    $VidMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $vidCmd -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $VidMcpOut -RedirectStandardError $VidMcpErr -PassThru
    $ChildProcs += $VidMcpProc
  }

  $SvgTunnelProc = $null
  $VidTunnelProc = $null
  $SvgTunnelUrl = $null
  $VidTunnelUrl = $null

  if ($UseTailscale) {
    if ($Mode -eq 'svg') {
      & $TailscaleExe funnel --bg --set-path / 4110 *> $null
      $SvgTunnelUrl = "https://$TailscaleDomain"
    } elseif ($Mode -eq 'video') {
      & $TailscaleExe funnel --bg --set-path /video 4120 *> $null
      $VidTunnelUrl = "https://$TailscaleDomain/video"
    } else {
      & $TailscaleExe funnel --bg --set-path / 4110 *> $null
      & $TailscaleExe funnel --bg --set-path /video 4120 *> $null
      $SvgTunnelUrl = "https://$TailscaleDomain"
      $VidTunnelUrl = "https://$TailscaleDomain/video"
    }
  } elseif ($UseNgrok) {
    $NgrokTargetPort = if ($RunSvg) { '4110' } else { '4120' }
    $SvgTunnelProc = Start-Process -FilePath $NgrokExe -ArgumentList 'http', "--url=$NgrokDomain", $NgrokTargetPort -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $NgrokOut -RedirectStandardError $NgrokErr -PassThru
    $ChildProcs += $SvgTunnelProc
    if ($RunSvg) {
      $SvgTunnelUrl = "https://$NgrokDomain"
    } else {
      $VidTunnelUrl = "https://$NgrokDomain"
    }
  } else {
    if ($RunSvg) {
      $SvgTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfSvgOut -RedirectStandardError $CfSvgErr -PassThru
      $ChildProcs += $SvgTunnelProc
    }
    if ($RunVideo) {
      $VidTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4120' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfVidOut -RedirectStandardError $CfVidErr -PassThru
      $ChildProcs += $VidTunnelProc
    }
  }

  # Hidden watchdog: guarantees all active child servers & ports are killed immediately if window is closed
  $WatchPids = @()
  foreach ($proc in @($ViteProc, $SvgMcpProc, $VidMcpProc, $SvgTunnelProc, $VidTunnelProc)) {
    if ($null -ne $proc) { $WatchPids += $proc.Id }
  }
  $WatchPidsLiteral  = ($WatchPids -join ', ')
  $WatchPortsLiteral = ($ActivePorts -join ', ')

  $WatchdogScript = @"
while (`$true) {
  Start-Sleep -Milliseconds 500
  if (-not (Get-Process -Id $PID -ErrorAction SilentlyContinue)) {
    foreach (`$cid in @($WatchPidsLiteral)) {
      if (`$cid) { & taskkill /PID `$cid /T /F *> `$null }
    }
    Get-Process -Name ngrok, cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    foreach (`$p in @($WatchPortsLiteral)) {
      Get-NetTCPConnection -LocalPort `$p -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
        if (`$_.OwningProcess -gt 0) { Stop-Process -Id `$_.OwningProcess -Force -ErrorAction SilentlyContinue }
      }
    }
    break
  }
}
"@
  $WatchdogBytes   = [System.Text.Encoding]::Unicode.GetBytes($WatchdogScript)
  $WatchdogEncoded = [Convert]::ToBase64String($WatchdogBytes)
  $WatchdogProc    = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $WatchdogEncoded -WindowStyle Hidden -PassThru
  $ChildProcs += $WatchdogProc

  $viteOk = $false
  $svgMcpOk = (-not $RunSvg)
  $vidMcpOk = (-not $RunVideo)
  $ngrokReady = $false
  $ngrokRetried = $false

  for ($i = 0; $i -lt 90; $i++) {
    if ($RunSvg -and $SvgMcpProc -and $SvgMcpProc.HasExited) {
      Write-Host '[ERROR] SVG MCP HTTP Server (port 4110) crashed on startup!' -ForegroundColor Red
      if (Test-Path $SvgMcpErr) { Write-Host '--- mcp.err.log ---' -ForegroundColor Yellow; Get-Content $SvgMcpErr -Raw | Write-Host }
      if (Test-Path $SvgMcpOut) { Write-Host '--- mcp.out.log ---' -ForegroundColor Yellow; Get-Content $SvgMcpOut -Raw | Write-Host }
      Read-Host 'Press Enter to exit'
      exit 1
    }

    if ($RunVideo -and $VidMcpProc -and $VidMcpProc.HasExited) {
      Write-Host '[ERROR] Video MCP HTTP Server (port 4120) crashed on startup!' -ForegroundColor Red
      if (Test-Path $VidMcpErr) { Write-Host '--- video-mcp.err.log ---' -ForegroundColor Yellow; Get-Content $VidMcpErr -Raw | Write-Host }
      if (Test-Path $VidMcpOut) { Write-Host '--- video-mcp.out.log ---' -ForegroundColor Yellow; Get-Content $VidMcpOut -Raw | Write-Host }
      Read-Host 'Press Enter to exit'
      exit 1
    }

    if ($UseNgrok -and $SvgTunnelProc -and $SvgTunnelProc.HasExited) {
      $errText = if (Test-Path $NgrokErr) { Get-Content $NgrokErr -Raw } else { '' }
      if (-not $ngrokRetried -and $errText -match 'ERR_NGROK_334') {
        $ngrokRetried = $true
        Write-Host '[INFO] Waiting for ngrok cloud to release previous endpoint, retrying in 2.5s...' -ForegroundColor Yellow
        Start-Sleep -Milliseconds 2500
        if (Test-Path $NgrokErr) { Remove-Item $NgrokErr -Force -ErrorAction SilentlyContinue }
        if (Test-Path $NgrokOut) { Remove-Item $NgrokOut -Force -ErrorAction SilentlyContinue }
        $NgrokTargetPort = if ($RunSvg) { '4110' } else { '4120' }
        $SvgTunnelProc = Start-Process -FilePath $NgrokExe -ArgumentList 'http', "--url=$NgrokDomain", $NgrokTargetPort -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $NgrokOut -RedirectStandardError $NgrokErr -PassThru
        $ChildProcs += $SvgTunnelProc
        continue
      }
      Write-Host '[ERROR] ngrok tunnel exited on startup!' -ForegroundColor Red
      if ($errText) { Write-Host '--- ngrok.err.log ---' -ForegroundColor Yellow; Write-Host $errText }
      if (Test-Path $NgrokOut) { Write-Host '--- ngrok.out.log ---' -ForegroundColor Yellow; Get-Content $NgrokOut -Raw | Write-Host }
      Read-Host 'Press Enter to exit'
      exit 1
    }

    if (-not $viteOk) {
      try {
        $r1 = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/' -UseBasicParsing -TimeoutSec 2
        if ($r1.StatusCode -eq 200) { $viteOk = $true }
      } catch {}
    }

    if (-not $svgMcpOk) {
      try {
        $r2 = Invoke-WebRequest -Uri 'http://127.0.0.1:4110/health' -UseBasicParsing -TimeoutSec 1
        if ($r2.StatusCode -eq 200) { $svgMcpOk = $true }
      } catch {}
    }

    if (-not $vidMcpOk) {
      try {
        $rVid = Invoke-WebRequest -Uri 'http://127.0.0.1:4120/health' -UseBasicParsing -TimeoutSec 1
        if ($rVid.StatusCode -eq 200) { $vidMcpOk = $true }
      } catch {}
    }

    if ($UseNgrok -and -not $ngrokReady) {
      try {
        $r3 = Invoke-WebRequest -Uri 'http://127.0.0.1:4040/api/tunnels' -UseBasicParsing -TimeoutSec 1
        if ($r3.StatusCode -eq 200) { $ngrokReady = $true }
      } catch {}
    }

    if (-not $UseTailscale -and -not $UseNgrok) {
      if ($RunSvg -and -not $SvgTunnelUrl) {
        foreach ($logFile in @($CfSvgErr, $CfSvgOut)) {
          if (Test-Path $logFile) {
            $text = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
            if ($text -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
              $SvgTunnelUrl = $Matches[0]
              break
            }
          }
        }
      }
      if ($RunVideo -and -not $VidTunnelUrl) {
        foreach ($logFile in @($CfVidErr, $CfVidOut)) {
          if (Test-Path $logFile) {
            $text = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
            if ($text -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
              $VidTunnelUrl = $Matches[0]
              break
            }
          }
        }
      }
    }

    $tunnelsReady = $true
    if ($UseNgrok) {
      $tunnelsReady = ($ngrokReady -or $i -ge 12)
    } elseif (-not $UseTailscale) {
      if ($RunSvg -and -not $SvgTunnelUrl)   { $tunnelsReady = $false }
      if ($RunVideo -and -not $VidTunnelUrl) { $tunnelsReady = $false }
    }

    if ($viteOk -and $svgMcpOk -and $vidMcpOk -and $tunnelsReady) { break }
    Start-Sleep -Milliseconds 300
  }

  $StudioLaunchUrl = if ($Mode -eq 'video') { 'http://localhost:3000/?studio=video' } else { 'http://localhost:3000/' }
  if ($viteOk) {
    Start-Process $StudioLaunchUrl
  } else {
    Write-Host '[WARN] Vite did not respond on http://localhost:3000/ within timeout.' -ForegroundColor Yellow
  }

  $SvgOAuth   = Read-EnvMap (Join-Path $RepoRoot '.env.mcp')
  $VideoOAuth = Read-EnvMap (Join-Path $RepoRoot '.env.video-mcp')

  $SvgMcpUrl = if ($SvgTunnelUrl) { "$SvgTunnelUrl/mcp" } else { 'http://127.0.0.1:4110/mcp' }
  $VidMcpUrl = if ($VidTunnelUrl) { "$VidTunnelUrl/mcp" } else { 'http://127.0.0.1:4120/mcp' }

  $ClipboardUrl = if ($Mode -eq 'video') { $VidMcpUrl } else { $SvgMcpUrl }
  if ($ClipboardUrl) {
    try { Set-Clipboard -Value $ClipboardUrl } catch {}
  }

  Clear-Host
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host "  VectorMotion Studio is RUNNING  [$ModeLabel]" -ForegroundColor Green
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host ''
  Write-Host "  Studio Local URL      : $StudioLaunchUrl" -ForegroundColor White
  Write-Host "  Tunnel Mode           : $TunnelLabel" -ForegroundColor White
  Write-Host ''

  if ($RunSvg) {
    Write-Host '  --- SVG Studio MCP (Port 4110) ------------------------------------' -ForegroundColor Cyan
    Write-Host "  SVG MCP Endpoint URL  : $SvgMcpUrl" -ForegroundColor Cyan
    Write-Host "  SVG Local Health URL  : http://127.0.0.1:4110/health" -ForegroundColor DarkGray
    Write-Host "  OAuth Client ID       : $($SvgOAuth['OAUTH_CLIENT_ID'])" -ForegroundColor Yellow
    Write-Host "  OAuth Client Secret   : $($SvgOAuth['OAUTH_CLIENT_SECRET'])" -ForegroundColor Yellow
    Write-Host "  Approval Passcode     : $($SvgOAuth['OAUTH_PASSCODE'])" -ForegroundColor Yellow
    Write-Host ''
  }

  if ($RunVideo) {
    Write-Host '  --- Video Studio MCP (Port 4120 | vectormotion-video) -------------' -ForegroundColor Magenta
    Write-Host "  Video MCP Endpoint    : $VidMcpUrl" -ForegroundColor Magenta
    Write-Host "  Video Local Health    : http://127.0.0.1:4120/health" -ForegroundColor DarkGray
    if ($UseNgrok -and $RunSvg) {
      Write-Host '  (Note: Single ngrok domain is bound to SVG 4110; Video MCP is local on 4120)' -ForegroundColor DarkYellow
    }
    Write-Host "  Video OAuth Client ID : $($VideoOAuth['VIDEO_OAUTH_CLIENT_ID'])" -ForegroundColor Yellow
    Write-Host "  Video OAuth Secret    : $($VideoOAuth['VIDEO_OAUTH_CLIENT_SECRET'])" -ForegroundColor Yellow
    Write-Host "  Video Passcode        : $($VideoOAuth['VIDEO_OAUTH_PASSCODE'])" -ForegroundColor Yellow
    Write-Host ''
  }

  Write-Host "  (Copied primary MCP URL to clipboard: $ClipboardUrl)" -ForegroundColor DarkGray
  Write-Host ''
  Write-Host '======================================================================' -ForegroundColor Green
  Write-Host '  Keep this window open while working.' -ForegroundColor Gray
  Write-Host '  Press Ctrl+C or close this window to stop all servers cleanly.' -ForegroundColor Gray
  Write-Host '======================================================================' -ForegroundColor Green

  while ($true) {
    Start-Sleep -Seconds 2
    if ($ViteProc.HasExited) {
      Write-Host '[WARN] Vite exited unexpectedly. Shutting down launcher...' -ForegroundColor Yellow
      break
    }
    if ($RunSvg -and $null -ne $SvgMcpProc -and $SvgMcpProc.HasExited) {
      Write-Host '[WARN] SVG MCP (port 4110) exited unexpectedly. Restarting in 2s...' -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $SvgMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $SvgMcpOut -RedirectStandardError $SvgMcpErr -PassThru
      $ChildProcs += $SvgMcpProc
    }
    if ($RunVideo -and $null -ne $VidMcpProc -and $VidMcpProc.HasExited) {
      Write-Host '[WARN] Video MCP (port 4120) exited unexpectedly. Restarting in 2s...' -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $vidCmd = if ($UseTailscale) { 'set VIDEO_PUBLIC_PREFIX=/video&& npm --prefix video-mcp-server run start:http' } else { 'npm --prefix video-mcp-server run start:http' }
      $VidMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $vidCmd -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $VidMcpOut -RedirectStandardError $VidMcpErr -PassThru
      $ChildProcs += $VidMcpProc
    }
  }
} finally {
  Write-Host ''
  Write-Host "Shutting down VectorMotion Studio [$ModeLabel] and $TunnelLabel..." -ForegroundColor Yellow
  Stop-AllChildren
}
