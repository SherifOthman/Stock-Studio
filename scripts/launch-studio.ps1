param(
  [ValidateSet('', 'hub', 'svg', 'video', 'image', 'both', 'all')]
  [string]$Mode = '',
  [ValidateSet('stable','performance')][string]$RenderMode = 'stable',
  [ValidateRange(1024,65535)][int]$UiPort = 3000
)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $RepoRoot
$env:VM_RENDER_MODE = $RenderMode
$env:VM_UI_URL = "http://127.0.0.1:$UiPort"
$env:VIDEO_STUDIO_UI_URL = $env:VM_UI_URL
$env:IMAGE_STUDIO_UI_URL = $env:VM_UI_URL

# 1. Default straight to Unified Hub (1 URL -> All 3 Studios: SVG + Video + Image)
if (-not $Mode) {
  $Mode = 'hub'
}

$RunHub   = ($Mode -eq 'hub')
$RunSvg   = ($Mode -eq 'hub' -or $Mode -eq 'svg'   -or $Mode -eq 'both' -or $Mode -eq 'all')
$RunVideo = ($Mode -eq 'hub' -or $Mode -eq 'video' -or $Mode -eq 'both' -or $Mode -eq 'all')
$RunImage = ($Mode -eq 'hub' -or $Mode -eq 'image' -or $Mode -eq 'all')
$ModeLabel = switch ($Mode) {
  'hub'   { 'Unified Studio Hub (1 URL -> SVG + Video + Image, Port 4100)' }
  'svg'   { 'SVG Studio (Port 4110)' }
  'video' { 'Video Studio (Port 4120)' }
  'image' { 'Image Studio (Port 4130)' }
  'both'  { 'SVG + Video (Ports 4110 & 4120)' }
  'all'   { 'All 3 Studios Separate (Ports 4110, 4120 & 4130)' }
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
$ImageEnvMap = Read-EnvMap (Join-Path $RepoRoot 'image-mcp-server\.env')

$TailscaleDomain = Normalize-Domain ($SvgEnvMap['TAILSCALE_DOMAIN'])
if (-not $TailscaleDomain) { $TailscaleDomain = Normalize-Domain ($VideoEnvMap['TAILSCALE_DOMAIN']) }
if (-not $TailscaleDomain) { $TailscaleDomain = Normalize-Domain ($ImageEnvMap['TAILSCALE_DOMAIN']) }
$NgrokDomain = Normalize-Domain ($SvgEnvMap['NGROK_DOMAIN'])
if (-not $NgrokDomain) { $NgrokDomain = Normalize-Domain ($VideoEnvMap['NGROK_DOMAIN']) }
if (-not $NgrokDomain) { $NgrokDomain = Normalize-Domain ($ImageEnvMap['NGROK_DOMAIN']) }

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

# Auto-clean any previous studio instance, AI-started background service, or listener on our ports
$ActivePorts = @($UiPort)
if ($RunHub)   { $ActivePorts += 4100 }
if ($RunSvg)   { $ActivePorts += 4110 }
if ($RunVideo) { $ActivePorts += 4120 }
if ($RunImage) { $ActivePorts += 4130 }

$ProtectedPids = New-Object 'System.Collections.Generic.HashSet[int]'
[void]$ProtectedPids.Add([int]$PID)
try {
  $allWmi = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $parentMap = @{}
  foreach ($wp in $allWmi) { $parentMap[[int]$wp.ProcessId] = [int]$wp.ParentProcessId }
  $cursor = [int]$PID
  for ($depth = 0; $depth -lt 16 -and $parentMap.ContainsKey($cursor); $depth++) {
    $parentPid = $parentMap[$cursor]
    if ($parentPid -le 4 -or -not $ProtectedPids.Add($parentPid)) { break }
    $cursor = $parentPid
  }
} catch {}

function Test-IsAdmin {
  try {
    return ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Stop-PidTree {
  param([int]$TargetPid, [string]$Reason = '')
  if ($TargetPid -le 4 -or $ProtectedPids.Contains($TargetPid)) { return }
  $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (-not $proc) { return }
  if ($Reason) {
    Write-Host "[CLEANUP] Stopping $($proc.ProcessName) (PID $TargetPid) - $Reason" -ForegroundColor Yellow
  }
  try {
    Stop-Process -Id $TargetPid -Force -ErrorAction Stop
  } catch {
    Write-Host "[WARN] Stop-Process failed for PID $TargetPid ($($proc.ProcessName)): $($_.Exception.Message)" -ForegroundColor DarkYellow
  }
  Start-Sleep -Milliseconds 150
  if (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) {
    try {
      $tkOut = & taskkill /PID $TargetPid /T /F 2>&1
      if ($LASTEXITCODE -ne 0 -and $tkOut) {
        Write-Host "[WARN] taskkill failed for PID $TargetPid ($($proc.ProcessName)): $($tkOut -join ' ')" -ForegroundColor DarkYellow
      }
    } catch {}
  }
}

function Clear-StudioPortsAndBackground {
  param([int[]]$Ports, [string]$RootPath, [string]$ConfiguredNgrokDomain)

  # 1. Stop any prior launcher instances, repo HTTP servers, or tunnels bound to our ports
  $hasRoot = -not [string]::IsNullOrWhiteSpace($RootPath)
  $escapedRoot = if ($hasRoot) { [regex]::Escape($RootPath) } else { '' }
  $escapedForwardRoot = if ($hasRoot) { [regex]::Escape(($RootPath -replace '\\', '/')) } else { '' }
  $portRegex = '(:|\s|=)(' + (($Ports | ForEach-Object { [regex]::Escape("$_") }) -join '|') + ')(\b|/|$)'
  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  if ($procs) {
    foreach ($p in $procs) {
      $cid = [int]$p.ProcessId
      if ($cid -le 4 -or $ProtectedPids.Contains($cid)) { continue }
      $cmd = [string]$p.CommandLine
      if (-not $cmd) { continue }

      $isPreviousLauncher = ($p.Name -match 'powershell' -and $cmd -match '(-File|-f)\s+["'']?[^"'']*launch-studio\.ps1')
      $isRepoHttpOrVite = (
        $hasRoot -and
        ($cmd -match $escapedRoot -or $cmd -match $escapedForwardRoot) -and
        ($cmd -match '(start:http|httpServer\.|vite\b|npm(\.cmd)?\s+run\s+dev\b|--http\b)')
      )
      $isStudioTunnel = (
        ($p.Name -match 'cloudflared|ngrok') -and
        (
          ($cmd -match $portRegex) -or
          ($ConfiguredNgrokDomain -and $cmd -match [regex]::Escape($ConfiguredNgrokDomain))
        )
      )

      if ($isPreviousLauncher -or $isRepoHttpOrVite -or $isStudioTunnel) {
        Stop-PidTree -TargetPid $cid -Reason 'previous studio background service'
      }
    }
  }

  # 2. Stop anything still listening or bound on any required studio port (e.g. an AI-launched server or stray bound socket)
  foreach ($port in $Ports) {
    $holders = Get-NetTCPConnection -LocalPort $port -State Listen, Bound -ErrorAction SilentlyContinue
    if ($holders) {
      $ownerPids = $holders | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 4 }
      foreach ($opid in $ownerPids) {
        $holderProc = Get-Process -Id ([int]$opid) -ErrorAction SilentlyContinue
        if ($holderProc -and $holderProc.ProcessName -eq 'tailscaled') {
          Write-Host "[CLEANUP] Windows assigned ephemeral port $port to tailscaled (PID $opid); restarting Tailscale service..." -ForegroundColor Yellow
          try {
            Restart-Service -Name 'Tailscale' -Force -ErrorAction Stop
            continue
          } catch {
            Write-Host "[WARN] Could not restart Tailscale service without Administrator rights." -ForegroundColor Yellow
          }
        }
        Stop-PidTree -TargetPid ([int]$opid) -Reason "holding port $port"
      }
    }
  }

  # 3. Wait cleanly until all target ports are released by the OS (up to 5s)
  for ($attempt = 0; $attempt -lt 25; $attempt++) {
    $stillBusy = $false
    foreach ($port in $Ports) {
      if (Get-NetTCPConnection -LocalPort $port -State Listen, Bound -ErrorAction SilentlyContinue) {
        $stillBusy = $true
        break
      }
    }
    if (-not $stillBusy) { break }
    Start-Sleep -Milliseconds 200
  }

  foreach ($port in $Ports) {
    $leftover = Get-NetTCPConnection -LocalPort $port -State Listen, Bound -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($leftover) {
      $leftProc = Get-Process -Id ([int]$leftover.OwningProcess) -ErrorAction SilentlyContinue
      $procLabel = if ($leftProc) { "$($leftProc.ProcessName) (PID $($leftover.OwningProcess))" } else { "PID $($leftover.OwningProcess)" }
      if ($leftProc -and $leftProc.ProcessName -eq 'tailscaled') {
        throw "Port $port is held ($($leftover.State)) by $procLabel as an ephemeral Windows outbound port. Run PowerShell as Administrator once and execute:`n  netsh int ipv4 set dynamicport tcp start=49152 num=16384`n  netsh int ipv6 set dynamicport tcp start=49152 num=16384`n  Restart-Service Tailscale"
      }
      if (-not (Test-IsAdmin)) {
        throw "Port $port is still in use ($($leftover.State)) by $procLabel. It appears to be running elevated (for example, started by an Administrator Antigravity session) and this terminal is not running as Administrator."
      }
      throw "Port $port is still in use ($($leftover.State)) by $procLabel even after cleanup."
    }
  }
}

try {
  Clear-StudioPortsAndBackground -Ports $ActivePorts -RootPath $RepoRoot -ConfiguredNgrokDomain $NgrokDomain
} catch {
  Write-Host ''
  Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
  Read-Host 'Press Enter to exit'
  exit 1
}

$LogDir = Join-Path $RepoRoot '.tmp'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$ViteOut     = Join-Path $LogDir 'vite.out.log'
$ViteErr     = Join-Path $LogDir 'vite.err.log'
$SvgMcpOut   = Join-Path $LogDir 'mcp.out.log'
$SvgMcpErr   = Join-Path $LogDir 'mcp.err.log'
$VidMcpOut   = Join-Path $LogDir 'video-mcp.out.log'
$VidMcpErr   = Join-Path $LogDir 'video-mcp.err.log'
$ImgMcpOut   = Join-Path $LogDir 'image-mcp.out.log'
$ImgMcpErr   = Join-Path $LogDir 'image-mcp.err.log'
$HubMcpOut   = Join-Path $LogDir 'hub-mcp.out.log'
$HubMcpErr   = Join-Path $LogDir 'hub-mcp.err.log'
$CfHubOut    = Join-Path $LogDir 'cloudflared-hub.out.log'
$CfHubErr    = Join-Path $LogDir 'cloudflared-hub.err.log'
$CfSvgOut    = Join-Path $LogDir 'cloudflared.out.log'
$CfSvgErr    = Join-Path $LogDir 'cloudflared.err.log'
$CfVidOut    = Join-Path $LogDir 'cloudflared-video.out.log'
$CfVidErr    = Join-Path $LogDir 'cloudflared-video.err.log'
$CfImgOut    = Join-Path $LogDir 'cloudflared-image.out.log'
$CfImgErr    = Join-Path $LogDir 'cloudflared-image.err.log'
$NgrokOut    = Join-Path $LogDir 'ngrok.out.log'
$NgrokErr    = Join-Path $LogDir 'ngrok.err.log'

$DiagDir = if ($env:VM_MCP_DIAG_DIR) { $env:VM_MCP_DIAG_DIR } else { Join-Path $LogDir 'diagnostics' }
$DiagLogFile = if ($env:VM_MCP_DIAG_LOG) { $env:VM_MCP_DIAG_LOG } else { Join-Path $DiagDir 'mcp-diagnostics.jsonl' }
$ProcLogArchiveDir = Join-Path $DiagDir 'process-logs'
$MaxArchivedLogsPerStream = 5
$MaxDiagFileBytes = 5 * 1024 * 1024
$MaxDiagFiles = 5
$RestartCounts = @{ hub = 0; svg = 0; video = 0; image = 0 }

function Redact-DiagText {
  param([string]$Text, [int]$MaxChars = 400)
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  $out = $Text
  $out = [regex]::Replace($out, 'data:image/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=\s_-]+', '[IMAGE_DATA_REDACTED]')
  $out = [regex]::Replace($out, '(?is)<svg\b.*?(?:</svg>|$)', '[SVG_REDACTED]')
  $out = [regex]::Replace($out, '(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+', '$1 [REDACTED]')
  $out = [regex]::Replace($out, '(?i)((?:x-vm-hub-key|authorization|cookie|set-cookie|client_secret|oauth_client_secret|hub_oauth_client_secret|hub_internal_key|vm_hub_internal_key|passcode|oauth_passcode|hub_oauth_passcode|access_token|refresh_token|id_token|api[_-]?key|password|secret)\s*["'']?\s*[:=]\s*["'']?)([^"'',;\s}&]+)', '$1[REDACTED]')
  $out = [regex]::Replace($out, '(?i)\b(vmh|vmv|vmi|vm)_[0-9a-f]{12,}\b', '$1_[REDACTED]')
  $out = ($out -replace '[\r\n\t]+', ' ').Trim()
  if ($out.Length -gt $MaxChars) { $out = $out.Substring(0, $MaxChars) + '...[TRUNCATED]' }
  return $out
}

function Rotate-StudioProcessLog {
  param([string]$FilePath, [string]$Label = '')
  try {
    if (-not (Test-Path $FilePath)) { return }
    $info = Get-Item $FilePath -ErrorAction SilentlyContinue
    if ($null -eq $info -or $info.Length -eq 0) {
      Remove-Item $FilePath -Force -ErrorAction SilentlyContinue
      return
    }
    New-Item -ItemType Directory -Force -Path $ProcLogArchiveDir | Out-Null
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss-fff')
    $suffix = if ($Label) { "_$Label" } else { '' }
    $archiveName = "$($info.Name).$stamp$suffix.bak"
    $archivePath = Join-Path $ProcLogArchiveDir $archiveName
    Copy-Item -Path $FilePath -Destination $archivePath -Force -ErrorAction SilentlyContinue
    $pattern = "$($info.Name).*.bak"
    $existing = Get-ChildItem -Path $ProcLogArchiveDir -Filter $pattern -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending
    if ($existing -and $existing.Count -gt $MaxArchivedLogsPerStream) {
      $existing | Select-Object -Skip $MaxArchivedLogsPerStream | Remove-Item -Force -ErrorAction SilentlyContinue
    }
    Remove-Item $FilePath -Force -ErrorAction SilentlyContinue
  } catch {}
}

function Get-RedactedLogTail {
  param([string]$FilePath, [int]$Lines = 8)
  try {
    if (-not (Test-Path $FilePath)) { return '' }
    $raw = (Get-Content -Path $FilePath -Tail $Lines -ErrorAction SilentlyContinue) -join ' '
    return (Redact-DiagText -Text $raw -MaxChars 400)
  } catch {
    return ''
  }
}

function Write-LauncherDiagnosticEvent {
  param(
    [string]$EventName,
    [string]$Target,
    [int]$TargetPid = 0,
    [object]$ExitCode = $null,
    [string]$Reason = '',
    [int]$RestartCount = 0,
    [string]$StderrTail = ''
  )
  try {
    $parent = Split-Path -Parent $DiagLogFile
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $rec = [ordered]@{
      ts = (Get-Date).ToUniversalTime().ToString('o')
      service = 'launcher'
      kind = 'process_event'
      event = $EventName
      target = $Target
      pid = $TargetPid
      exitCode = $ExitCode
      status = if ($EventName -match 'exit|crash|restart') { 'error' } else { 'ok' }
      reason = (Redact-DiagText -Text $Reason)
    }
    if ($RestartCount -gt 0) { $rec.restartCount = $RestartCount }
    if ($StderrTail) { $rec.stderrTail = (Redact-DiagText -Text $StderrTail) }
    $line = ($rec | ConvertTo-Json -Compress) + "`n"
    $lineBytes = [System.Text.Encoding]::UTF8.GetByteCount($line)
    if (Test-Path $DiagLogFile) {
      $len = (Get-Item $DiagLogFile -ErrorAction SilentlyContinue).Length
      if ($len + $lineBytes -gt $MaxDiagFileBytes) {
        $stem = [System.IO.Path]::GetFileNameWithoutExtension($DiagLogFile)
        $ext = [System.IO.Path]::GetExtension($DiagLogFile)
        $oldest = Join-Path $parent "$stem.$($MaxDiagFiles - 1)$ext"
        if (Test-Path $oldest) { Remove-Item $oldest -Force -ErrorAction SilentlyContinue }
        for ($idx = $MaxDiagFiles - 2; $idx -ge 1; $idx--) {
          $src = Join-Path $parent "$stem.$idx$ext"
          $dst = Join-Path $parent "$stem.$($idx + 1)$ext"
          if (Test-Path $src) { Move-Item -Path $src -Destination $dst -Force -ErrorAction SilentlyContinue }
        }
        Move-Item -Path $DiagLogFile -Destination (Join-Path $parent "$stem.1$ext") -Force -ErrorAction SilentlyContinue
      }
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::AppendAllText($DiagLogFile, $line, $utf8NoBom)
  } catch {}
}

foreach ($f in @($ViteOut, $ViteErr, $SvgMcpOut, $SvgMcpErr, $VidMcpOut, $VidMcpErr, $ImgMcpOut, $ImgMcpErr, $HubMcpOut, $HubMcpErr, $CfHubOut, $CfHubErr, $CfSvgOut, $CfSvgErr, $CfVidOut, $CfVidErr, $CfImgOut, $CfImgErr, $NgrokOut, $NgrokErr)) {
  if (Test-Path $f) {
    if ($f -match '\.err\.log$') {
      Rotate-StudioProcessLog -FilePath $f -Label 'prev'
    } else {
      Remove-Item $f -Force -ErrorAction SilentlyContinue
    }
  }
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

  $ViteProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "npm run dev -- --host 127.0.0.1 --port $UiPort --strictPort" -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ViteOut -RedirectStandardError $ViteErr -PassThru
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

  $ImgMcpProc = $null
  if ($RunImage) {
    $imgCmd = if ($UseTailscale -and -not $RunHub) { 'set IMAGE_PUBLIC_PREFIX=/image&& npm --prefix image-mcp-server run start:http' } else { 'npm --prefix image-mcp-server run start:http' }
    $ImgMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $imgCmd -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ImgMcpOut -RedirectStandardError $ImgMcpErr -PassThru
    $ChildProcs += $ImgMcpProc
  }

  $HubMcpProc = $null
  if ($RunHub) {
    $HubMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix unified-mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $HubMcpOut -RedirectStandardError $HubMcpErr -PassThru
    $ChildProcs += $HubMcpProc
  }

  $SvgTunnelProc = $null
  $VidTunnelProc = $null
  $ImgTunnelProc = $null
  $HubTunnelUrl = $null
  $SvgTunnelUrl = $null
  $VidTunnelUrl = $null
  $ImgTunnelUrl = $null

  if ($UseTailscale) {
    if ($RunHub) {
      & $TailscaleExe funnel --bg --set-path / 4100 *> $null
      $HubTunnelUrl = "https://$TailscaleDomain"
    } else {
      if ($RunSvg) {
        & $TailscaleExe funnel --bg --set-path / 4110 *> $null
        $SvgTunnelUrl = "https://$TailscaleDomain"
      }
      if ($RunVideo) {
        & $TailscaleExe funnel --bg --set-path /video 4120 *> $null
        $VidTunnelUrl = "https://$TailscaleDomain/video"
      }
      if ($RunImage) {
        & $TailscaleExe funnel --bg --set-path /image 4130 *> $null
        $ImgTunnelUrl = "https://$TailscaleDomain/image"
      }
    }
  } elseif ($UseNgrok) {
    $NgrokTargetPort = if ($RunHub) { '4100' } elseif ($RunSvg) { '4110' } elseif ($RunVideo) { '4120' } else { '4130' }
    $SvgTunnelProc = Start-Process -FilePath $NgrokExe -ArgumentList 'http', "--url=$NgrokDomain", $NgrokTargetPort -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $NgrokOut -RedirectStandardError $NgrokErr -PassThru
    $ChildProcs += $SvgTunnelProc
    if ($RunHub) { $HubTunnelUrl = "https://$NgrokDomain" }
    elseif ($RunSvg) { $SvgTunnelUrl = "https://$NgrokDomain" }
    elseif ($RunVideo) { $VidTunnelUrl = "https://$NgrokDomain" }
    else { $ImgTunnelUrl = "https://$NgrokDomain" }
  } else {
    if ($RunHub) {
      $SvgTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4100' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfHubOut -RedirectStandardError $CfHubErr -PassThru
      $ChildProcs += $SvgTunnelProc
    } else {
      if ($RunSvg) {
        $SvgTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4110' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfSvgOut -RedirectStandardError $CfSvgErr -PassThru
        $ChildProcs += $SvgTunnelProc
      }
      if ($RunVideo) {
        $VidTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4120' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfVidOut -RedirectStandardError $CfVidErr -PassThru
        $ChildProcs += $VidTunnelProc
      }
      if ($RunImage) {
        $ImgTunnelProc = Start-Process -FilePath $CloudflaredExe -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:4130' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $CfImgOut -RedirectStandardError $CfImgErr -PassThru
        $ChildProcs += $ImgTunnelProc
      }
    }
  }

  # Hidden watchdog: guarantees all active child servers & ports are killed immediately if window is closed
  $WatchPids = @()
  foreach ($proc in @($ViteProc, $HubMcpProc, $SvgMcpProc, $VidMcpProc, $ImgMcpProc, $SvgTunnelProc, $VidTunnelProc, $ImgTunnelProc)) {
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
    break
  }
}
"@
  $WatchdogBytes   = [System.Text.Encoding]::Unicode.GetBytes($WatchdogScript)
  $WatchdogEncoded = [Convert]::ToBase64String($WatchdogBytes)
  $WatchdogProc    = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $WatchdogEncoded -WindowStyle Hidden -PassThru
  $ChildProcs += $WatchdogProc

  $viteOk = $false
  $hubMcpOk = (-not $RunHub)
  $svgMcpOk = (-not $RunSvg)
  $vidMcpOk = (-not $RunVideo)
  $imgMcpOk = (-not $RunImage)
  $ngrokReady = $false
  $ngrokRetried = $false

  for ($i = 0; $i -lt 90; $i++) {
    if ($ViteProc -and $ViteProc.HasExited) {
      Write-Host "[ERROR] Vite UI Server (port $UiPort) crashed on startup!" -ForegroundColor Red
      if (Test-Path $ViteErr) { Write-Host '--- vite.err.log ---' -ForegroundColor Yellow; Get-Content $ViteErr -Raw | Write-Host }
      if (Test-Path $ViteOut) { Write-Host '--- vite.out.log ---' -ForegroundColor Yellow; Get-Content $ViteOut -Raw | Write-Host }
      Read-Host 'Press Enter to exit'
      exit 1
    }

    if ($RunHub -and $HubMcpProc -and $HubMcpProc.HasExited) {
      Write-Host '[ERROR] Unified Studio Hub (port 4100) crashed on startup!' -ForegroundColor Red
      if (Test-Path $HubMcpErr) { Write-Host '--- hub-mcp.err.log ---' -ForegroundColor Yellow; Get-Content $HubMcpErr -Raw | Write-Host }
      if (Test-Path $HubMcpOut) { Write-Host '--- hub-mcp.out.log ---' -ForegroundColor Yellow; Get-Content $HubMcpOut -Raw | Write-Host }
      Read-Host 'Press Enter to exit'
      exit 1
    }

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

    if ($RunImage -and $ImgMcpProc -and $ImgMcpProc.HasExited) {
      Write-Host '[ERROR] Image MCP HTTP Server (port 4130) crashed on startup!' -ForegroundColor Red
      if (Test-Path $ImgMcpErr) { Write-Host '--- image-mcp.err.log ---' -ForegroundColor Yellow; Get-Content $ImgMcpErr -Raw | Write-Host }
      if (Test-Path $ImgMcpOut) { Write-Host '--- image-mcp.out.log ---' -ForegroundColor Yellow; Get-Content $ImgMcpOut -Raw | Write-Host }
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

    if (-not $hubMcpOk) {
      try {
        $rHub = Invoke-WebRequest -Uri 'http://127.0.0.1:4100/health' -UseBasicParsing -TimeoutSec 1
        if ($rHub.StatusCode -eq 200) { $hubMcpOk = $true }
      } catch {}
    }

    if (-not $viteOk) {
      try {
        $r1 = Invoke-WebRequest -Uri $env:VM_UI_URL -UseBasicParsing -TimeoutSec 2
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

    if (-not $imgMcpOk) {
      try {
        $rImg = Invoke-WebRequest -Uri 'http://127.0.0.1:4130/health' -UseBasicParsing -TimeoutSec 1
        if ($rImg.StatusCode -eq 200) { $imgMcpOk = $true }
      } catch {}
    }

    if ($UseNgrok -and -not $ngrokReady) {
      try {
        $r3 = Invoke-WebRequest -Uri 'http://127.0.0.1:4040/api/tunnels' -UseBasicParsing -TimeoutSec 1
        if ($r3.StatusCode -eq 200) { $ngrokReady = $true }
      } catch {}
    }

    if (-not $UseTailscale -and -not $UseNgrok) {
      if ($RunHub -and -not $HubTunnelUrl) {
        foreach ($logFile in @($CfHubErr, $CfHubOut)) {
          if (Test-Path $logFile) {
            $text = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
            if ($text -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
              $HubTunnelUrl = $Matches[0]
              break
            }
          }
        }
      }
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
      if ($RunImage -and -not $ImgTunnelUrl) {
        foreach ($logFile in @($CfImgErr, $CfImgOut)) {
          if (Test-Path $logFile) {
            $text = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
            if ($text -match 'https://[a-zA-Z0-9-]+\.trycloudflare\.com') {
              $ImgTunnelUrl = $Matches[0]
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
      if ($RunHub -and -not $HubTunnelUrl)   { $tunnelsReady = $false }
      if (-not $RunHub -and $RunSvg -and -not $SvgTunnelUrl)   { $tunnelsReady = $false }
      if (-not $RunHub -and $RunVideo -and -not $VidTunnelUrl) { $tunnelsReady = $false }
      if (-not $RunHub -and $RunImage -and -not $ImgTunnelUrl) { $tunnelsReady = $false }
    }

    if ($viteOk -and $hubMcpOk -and $svgMcpOk -and $vidMcpOk -and $imgMcpOk -and $tunnelsReady) { break }
    Start-Sleep -Milliseconds 300
  }

  $StudioLaunchUrl = if ($Mode -eq 'video') { "http://localhost:$UiPort/?studio=video" } elseif ($Mode -eq 'image') { "http://localhost:$UiPort/?studio=image" } else { "http://localhost:$UiPort/" }
  if ($viteOk) {
    $StudioBrowserProfile = Join-Path $env:LOCALAPPDATA 'VectorMotion\StudioBrowserProfile'
    New-Item -ItemType Directory -Force -Path $StudioBrowserProfile | Out-Null
    $BrowserExe = @(
      "${env:ProgramFiles}\Google\Chrome\Application\chrome.exe",
      "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
      "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
      "${env:ProgramFiles}\Microsoft\Edge\Application\msedge.exe"
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1

    if ($BrowserExe) {
      # Separate browser profile. The graphics driver is shared by all processes.
      $BrowserArgs = @(
        "--user-data-dir=$StudioBrowserProfile",
        "--app=$StudioLaunchUrl",
        '--no-first-run',
        '--no-default-browser-check'
      )
      Start-Process -FilePath $BrowserExe -ArgumentList $BrowserArgs | Out-Null
    } else {
      Start-Process $StudioLaunchUrl
    }
  } else {
    Write-Host '[WARN] Vite did not respond on http://localhost:3000/ within timeout.' -ForegroundColor Yellow
  }

  $HubOAuth   = Read-EnvMap (Join-Path $RepoRoot '.env.hub-mcp')
  $SvgOAuth   = Read-EnvMap (Join-Path $RepoRoot '.env.mcp')
  $VideoOAuth = Read-EnvMap (Join-Path $RepoRoot '.env.video-mcp')
  $ImageOAuth = Read-EnvMap (Join-Path $RepoRoot '.env.image-mcp')

  $HubMcpUrl = if ($HubTunnelUrl) { "$HubTunnelUrl/mcp" } else { 'http://127.0.0.1:4100/mcp' }
  $SvgMcpUrl = if ($SvgTunnelUrl) { "$SvgTunnelUrl/mcp" } else { 'http://127.0.0.1:4110/mcp' }
  $VidMcpUrl = if ($VidTunnelUrl) { "$VidTunnelUrl/mcp" } else { 'http://127.0.0.1:4120/mcp' }
  $ImgMcpUrl = if ($ImgTunnelUrl) { "$ImgTunnelUrl/mcp" } else { 'http://127.0.0.1:4130/mcp' }

  $ClipboardUrl = if ($RunHub) { $HubMcpUrl } elseif ($Mode -eq 'video') { $VidMcpUrl } elseif ($Mode -eq 'image') { $ImgMcpUrl } else { $SvgMcpUrl }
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

  if ($RunHub) {
    Write-Host '  --- UNIFIED STUDIO HUB (1 URL -> ALL 3 STUDIOS | Port 4100) ---------' -ForegroundColor Green
    Write-Host "  Gemini / Chat MCP URL : $HubMcpUrl" -ForegroundColor Green
    Write-Host "  Hub Local Health      : http://127.0.0.1:4100/health" -ForegroundColor DarkGray
    Write-Host "  Hub OAuth Client ID   : $($HubOAuth['HUB_OAUTH_CLIENT_ID'])" -ForegroundColor Yellow
    Write-Host "  Hub OAuth Secret      : $($HubOAuth['HUB_OAUTH_CLIENT_SECRET'])" -ForegroundColor Yellow
    Write-Host "  Hub Approval Passcode : $($HubOAuth['HUB_OAUTH_PASSCODE'])" -ForegroundColor Yellow
    Write-Host ''
  }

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

  if ($RunImage) {
    Write-Host '  --- Image Studio MCP (Port 4130 | vectormotion-image) -------------' -ForegroundColor Cyan
    Write-Host "  Image MCP Endpoint    : $ImgMcpUrl" -ForegroundColor Cyan
    Write-Host "  Image Local Health    : http://127.0.0.1:4130/health" -ForegroundColor DarkGray
    Write-Host "  Image OAuth Client ID : $($ImageOAuth['IMAGE_OAUTH_CLIENT_ID'])" -ForegroundColor Yellow
    Write-Host "  Image OAuth Secret    : $($ImageOAuth['IMAGE_OAUTH_CLIENT_SECRET'])" -ForegroundColor Yellow
    Write-Host "  Image Passcode        : $($ImageOAuth['IMAGE_OAUTH_PASSCODE'])" -ForegroundColor Yellow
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
      $exitCode = try { $ViteProc.ExitCode } catch { $null }
      $tail = Get-RedactedLogTail -FilePath $ViteErr
      Write-LauncherDiagnosticEvent -EventName 'child_exit_shutdown' -Target 'vite' -TargetPid $ViteProc.Id -ExitCode $exitCode -Reason 'unexpected_exit' -StderrTail $tail
      Rotate-StudioProcessLog -FilePath $ViteErr -Label 'exit'
      Write-Host "[WARN] Vite exited unexpectedly (exitCode=$exitCode). Shutting down launcher..." -ForegroundColor Yellow
      break
    }
    if ($RunHub -and $null -ne $HubMcpProc -and $HubMcpProc.HasExited) {
      $exitCode = try { $HubMcpProc.ExitCode } catch { $null }
      $RestartCounts.hub += 1
      $tail = Get-RedactedLogTail -FilePath $HubMcpErr
      Write-LauncherDiagnosticEvent -EventName 'child_exit_restart' -Target 'hub' -TargetPid $HubMcpProc.Id -ExitCode $exitCode -Reason 'unexpected_exit' -RestartCount $RestartCounts.hub -StderrTail $tail
      Rotate-StudioProcessLog -FilePath $HubMcpErr -Label "restart$($RestartCounts.hub)"
      Rotate-StudioProcessLog -FilePath $HubMcpOut -Label "restart$($RestartCounts.hub)"
      Write-Host "[WARN] Unified Hub (port 4100) exited unexpectedly (exitCode=$exitCode, restart #$($RestartCounts.hub)). Restarting in 2s..." -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $HubMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix unified-mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $HubMcpOut -RedirectStandardError $HubMcpErr -PassThru
      $ChildProcs += $HubMcpProc
    }
    if ($RunSvg -and $null -ne $SvgMcpProc -and $SvgMcpProc.HasExited) {
      $exitCode = try { $SvgMcpProc.ExitCode } catch { $null }
      $RestartCounts.svg += 1
      $tail = Get-RedactedLogTail -FilePath $SvgMcpErr
      Write-LauncherDiagnosticEvent -EventName 'child_exit_restart' -Target 'svg-mcp' -TargetPid $SvgMcpProc.Id -ExitCode $exitCode -Reason 'unexpected_exit' -RestartCount $RestartCounts.svg -StderrTail $tail
      Rotate-StudioProcessLog -FilePath $SvgMcpErr -Label "restart$($RestartCounts.svg)"
      Rotate-StudioProcessLog -FilePath $SvgMcpOut -Label "restart$($RestartCounts.svg)"
      Write-Host "[WARN] SVG MCP (port 4110) exited unexpectedly (exitCode=$exitCode, restart #$($RestartCounts.svg)). Restarting in 2s..." -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $SvgMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm --prefix mcp-server run start:http' -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $SvgMcpOut -RedirectStandardError $SvgMcpErr -PassThru
      $ChildProcs += $SvgMcpProc
    }
    if ($RunVideo -and $null -ne $VidMcpProc -and $VidMcpProc.HasExited) {
      $exitCode = try { $VidMcpProc.ExitCode } catch { $null }
      $RestartCounts.video += 1
      $tail = Get-RedactedLogTail -FilePath $VidMcpErr
      Write-LauncherDiagnosticEvent -EventName 'child_exit_restart' -Target 'video-mcp' -TargetPid $VidMcpProc.Id -ExitCode $exitCode -Reason 'unexpected_exit' -RestartCount $RestartCounts.video -StderrTail $tail
      Rotate-StudioProcessLog -FilePath $VidMcpErr -Label "restart$($RestartCounts.video)"
      Rotate-StudioProcessLog -FilePath $VidMcpOut -Label "restart$($RestartCounts.video)"
      Write-Host "[WARN] Video MCP (port 4120) exited unexpectedly (exitCode=$exitCode, restart #$($RestartCounts.video)). Restarting in 2s..." -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $vidCmd = if ($UseTailscale) { 'set VIDEO_PUBLIC_PREFIX=/video&& npm --prefix video-mcp-server run start:http' } else { 'npm --prefix video-mcp-server run start:http' }
      $VidMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $vidCmd -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $VidMcpOut -RedirectStandardError $VidMcpErr -PassThru
      $ChildProcs += $VidMcpProc
    }
    if ($RunImage -and $null -ne $ImgMcpProc -and $ImgMcpProc.HasExited) {
      $exitCode = try { $ImgMcpProc.ExitCode } catch { $null }
      $RestartCounts.image += 1
      $tail = Get-RedactedLogTail -FilePath $ImgMcpErr
      Write-LauncherDiagnosticEvent -EventName 'child_exit_restart' -Target 'image-mcp' -TargetPid $ImgMcpProc.Id -ExitCode $exitCode -Reason 'unexpected_exit' -RestartCount $RestartCounts.image -StderrTail $tail
      Rotate-StudioProcessLog -FilePath $ImgMcpErr -Label "restart$($RestartCounts.image)"
      Rotate-StudioProcessLog -FilePath $ImgMcpOut -Label "restart$($RestartCounts.image)"
      Write-Host "[WARN] Image MCP (port 4130) exited unexpectedly (exitCode=$exitCode, restart #$($RestartCounts.image)). Restarting in 2s..." -ForegroundColor Yellow
      Start-Sleep -Seconds 2
      $imgCmd = if ($UseTailscale) { 'set IMAGE_PUBLIC_PREFIX=/image&& npm --prefix image-mcp-server run start:http' } else { 'npm --prefix image-mcp-server run start:http' }
      $ImgMcpProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $imgCmd -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $ImgMcpOut -RedirectStandardError $ImgMcpErr -PassThru
      $ChildProcs += $ImgMcpProc
    }
  }
} catch {
  Write-Host ''
  Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
  Read-Host 'Press Enter to exit'
  exit 1
} finally {
  Write-Host ''
  Write-Host "Shutting down VectorMotion Studio [$ModeLabel] and $TunnelLabel..." -ForegroundColor Yellow
  Stop-AllChildren
}
