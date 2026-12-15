import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRepoRoot } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);

export type ImageOutputBucket = 'root' | 'drafts' | 'exports';

export interface ImageOutputDirs {
  rootDir: string;
  draftsDir: string;
  exportsDir: string;
}

function resolveUnifiedReviewDir(fallbackDefault: string): string {
  const envDir = (process.env.VM_REVIEW_DIR ?? '').trim();
  if (envDir) return path.resolve(envDir);
  try {
    const cfgBase =
      process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'VectorMotion')
        : path.join(os.homedir(), '.vectormotion');
    const cfgPath = path.join(cfgBase, 'review-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { reviewDir?: string };
      if (typeof parsed.reviewDir === 'string' && parsed.reviewDir.trim()) {
        return path.resolve(parsed.reviewDir.trim());
      }
    }
  } catch {
    // Ignore malformed config file
  }
  return path.resolve(fallbackDefault);
}

/**
 * Resolves the configurable Image Studio output directories.
 * Uses the unified `<REPO_ROOT>/review-shots` (or configured `review-config.json`) for drafts
 * and `D:\Stock Content\_INBOX\VectorMotion\Images` for commercial exports.
 */
export function resolveImageOutputDirs(options?: {
  overrideRoot?: string;
  platform?: NodeJS.Platform;
  hasDDrive?: boolean;
}): ImageOutputDirs {
  const platform = options?.platform ?? process.platform;
  const envRoot = (options?.overrideRoot ?? process.env.IMAGE_OUTPUT_DIR ?? '').trim();

  if (envRoot.length > 0) {
    const rootDir = path.resolve(envRoot);
    return {
      rootDir,
      draftsDir: path.join(rootDir, 'drafts'),
      exportsDir: path.join(rootDir, 'exports'),
    };
  }

  const hasDDrive =
    options?.hasDDrive !== undefined
      ? options.hasDDrive
      : platform === 'win32' && fs.existsSync('D:\\');
  const defaultReviewDir =
    platform === 'win32'
      ? path.win32.join(
          process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local'),
          'VectorMotion',
          'review-shots'
        )
      : path.join(os.homedir(), '.vectormotion', 'review-shots');
  const unifiedReviewDir = resolveUnifiedReviewDir(defaultReviewDir);

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local');
    const appDataBase = path.win32.join(localAppData, 'VectorMotion');
    return {
      rootDir: path.win32.join(appDataBase, 'image'),
      draftsDir: unifiedReviewDir,
      exportsDir: hasDDrive
        ? path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'Images')
        : path.win32.join(appDataBase, 'exports', 'images'),
    };
  }

  const fallbackRoot = path.resolve(REPO_ROOT, 'image-outputs');
  return {
    rootDir: fallbackRoot,
    draftsDir: unifiedReviewDir,
    exportsDir: path.join(fallbackRoot, 'exports'),
  };
}

export function ensureImageOutputDirs(dirs?: ImageOutputDirs): ImageOutputDirs {
  const resolved = dirs ?? resolveImageOutputDirs();
  fs.mkdirSync(resolved.rootDir, { recursive: true });
  fs.mkdirSync(resolved.draftsDir, { recursive: true });
  fs.mkdirSync(resolved.exportsDir, { recursive: true });
  return resolved;
}

export function assertPathInsideDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error('Refusing to access path outside Image Studio output directory.');
  }
}

export function resolveImageBucketDir(
  bucket: ImageOutputBucket = 'root',
  overrideRoot?: string
): string {
  const dirs = resolveImageOutputDirs({ overrideRoot });
  if (bucket === 'drafts') return dirs.draftsDir;
  if (bucket === 'exports') return dirs.exportsDir;
  return dirs.rootDir;
}

export interface OpenImageFolderResult {
  opened: boolean;
  reusedExistingWindow?: boolean;
  folderPath: string;
  bucket: ImageOutputBucket;
  platform: NodeJS.Platform;
  error?: string;
}

const WINDOWS_FOCUS_EXPLORER_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$targetRaw = $env:VM_TARGET_FOLDER
if (-not $targetRaw) { exit 2 }
$target = [System.IO.Path]::GetFullPath($targetRaw).TrimEnd('\\')
$targetLower = $target.ToLowerInvariant()

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFocusHelper {
    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@

$shell = New-Object -ComObject Shell.Application
foreach ($w in @($shell.Windows())) {
    try {
        $locUrl = [string]$w.LocationURL
        if (-not $locUrl) { continue }
        $uri = [System.Uri]$locUrl
        if (-not $uri.IsFile) { continue }
        $openPath = [System.IO.Path]::GetFullPath($uri.LocalPath).TrimEnd('\\').ToLowerInvariant()
        if ($openPath -eq $targetLower) {
            $hwnd = [IntPtr]::new([int64]$w.HWND)
            if ($hwnd -ne [IntPtr]::Zero) {
                [void][WinFocusHelper]::ShowWindowAsync($hwnd, 9)
                [void][WinFocusHelper]::BringWindowToTop($hwnd)
                [void][WinFocusHelper]::SetForegroundWindow($hwnd)
                Write-Output 'FOCUSED'
                exit 0
            }
        }
    } catch { }
}
Write-Output 'NOT_FOUND'
exit 1
`.trim();

const WINDOWS_FOCUS_ENCODED = Buffer.from(WINDOWS_FOCUS_EXPLORER_PS_SCRIPT, 'utf16le').toString('base64');

async function tryFocusWindowsExplorer(folderPath: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', WINDOWS_FOCUS_ENCODED],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          shell: false,
          windowsHide: true,
          env: { ...process.env, VM_TARGET_FOLDER: folderPath },
        }
      );
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve(false);
      }, 2200);
      child.once('error', () => { clearTimeout(timer); resolve(false); });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 && stdout.includes('FOCUSED'));
      });
    } catch {
      resolve(false);
    }
  });
}

export async function openImageOutputFolderInOS(
  bucket: ImageOutputBucket = 'root',
  overrideRoot?: string
): Promise<OpenImageFolderResult> {
  ensureImageOutputDirs(resolveImageOutputDirs({ overrideRoot }));
  const targetDir = resolveImageBucketDir(bucket, overrideRoot);
  if (process.platform === 'win32') {
    const reused = await tryFocusWindowsExplorer(targetDir);
    if (reused) {
      return { opened: true, reusedExistingWindow: true, folderPath: targetDir, bucket, platform: process.platform };
    }
  }
  const cmd =
    process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
  try {
    const child = spawn(cmd, [targetDir], { detached: true, stdio: 'ignore', shell: false });
    child.on('error', () => {});
    child.unref();
    return { opened: true, reusedExistingWindow: false, folderPath: targetDir, bucket, platform: process.platform };
  } catch (err) {
    return {
      opened: false,
      folderPath: targetDir,
      bucket,
      platform: process.platform,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const WINDOWS_NOTIFY_PS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
try {
    $snd = Join-Path $env:WINDIR 'Media\\Windows Notify System Generic.wav'
    if (Test-Path $snd) {
        (New-Object System.Media.SoundPlayer $snd).Play()
    } else {
        [System.Media.SystemSounds]::Asterisk.Play()
    }
} catch {
    [System.Media.SystemSounds]::Asterisk.Play()
}
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Information
$notify.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Info
$notify.BalloonTipTitle = $env:VM_NOTIFY_TITLE
$notify.BalloonTipText = $env:VM_NOTIFY_BODY
$notify.Visible = $true
$notify.ShowBalloonTip(5500)
Start-Sleep -Milliseconds 6000
$notify.Dispose()
`.trim();

const WINDOWS_NOTIFY_PS_ENCODED = Buffer.from(WINDOWS_NOTIFY_PS_SCRIPT, 'utf16le').toString('base64');

export const IMAGE_SHOTS_QUIET_DELAY_MS = 10_000;

let pendingImageShotsTimer: ReturnType<typeof setTimeout> | null = null;
let pendingImageShotsCount = 0;
let pendingImageShotsTitle = 'VectorMotion Image — Shots Ready';
let pendingImageShotsUnitLabel: 'shot' | 'file' = 'shot';
let pendingImageShotsDelayMs = IMAGE_SHOTS_QUIET_DELAY_MS;
let pendingImageShotsOnReady: ((total: number, unitLabel: 'shot' | 'file') => boolean | void) | null = null;
let activeImageToolCalls = 0;

function armImageShotsTimer(): void {
  if (pendingImageShotsTimer !== null) {
    clearTimeout(pendingImageShotsTimer);
    pendingImageShotsTimer = null;
  }
  if (pendingImageShotsCount <= 0 || activeImageToolCalls > 0) return;

  pendingImageShotsTimer = setTimeout(() => {
    pendingImageShotsTimer = null;
    if (activeImageToolCalls > 0) return;
    const total = pendingImageShotsCount;
    const unitLabel = pendingImageShotsUnitLabel;
    const title = pendingImageShotsTitle;
    const onReady = pendingImageShotsOnReady;
    pendingImageShotsCount = 0;
    pendingImageShotsOnReady = null;
    if (total <= 0) return;
    const handledByClient = onReady ? onReady(total, unitLabel) === true : false;
    if (!handledByClient) {
      notifyWindowsShotsReady(
        title,
        `AI finished preparing ${total} inspection ${unitLabel}${total === 1 ? '' : 's'} and is waiting for you.`
      );
    }
  }, pendingImageShotsDelayMs);
  if (typeof pendingImageShotsTimer.unref === 'function') {
    pendingImageShotsTimer.unref();
  }
}

export function cancelPendingWindowsShotsAlert(): void {
  if (pendingImageShotsTimer !== null) {
    clearTimeout(pendingImageShotsTimer);
    pendingImageShotsTimer = null;
  }
}

export function noteImageMcpToolStart(): void {
  activeImageToolCalls++;
  cancelPendingWindowsShotsAlert();
}

export function noteImageMcpToolEnd(): void {
  activeImageToolCalls = Math.max(0, activeImageToolCalls - 1);
  if (activeImageToolCalls === 0 && pendingImageShotsCount > 0) {
    armImageShotsTimer();
  }
}

export function scheduleWindowsShotsReady(
  title: string,
  count: number,
  unitLabel: 'shot' | 'file' = 'shot',
  delayMs = IMAGE_SHOTS_QUIET_DELAY_MS,
  onQuietReady?: (total: number, unitLabel: 'shot' | 'file') => boolean | void
): void {
  if (count <= 0) return;
  cancelPendingWindowsShotsAlert();
  pendingImageShotsTitle = title;
  pendingImageShotsUnitLabel = unitLabel;
  pendingImageShotsDelayMs = delayMs;
  pendingImageShotsCount += count;
  if (onQuietReady) {
    pendingImageShotsOnReady = onQuietReady;
  }
  if (activeImageToolCalls === 0) {
    armImageShotsTimer();
  }
}

export function notifyWindowsShotsReady(title: string, message: string): void {
  if (
    process.platform !== 'win32' ||
    process.env.NODE_TEST_CONTEXT ||
    process.env.VITEST ||
    process.env.VM_DISABLE_OS_ALERTS === '1'
  ) {
    return;
  }
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', WINDOWS_NOTIFY_PS_ENCODED],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
        env: { ...process.env, VM_NOTIFY_TITLE: title, VM_NOTIFY_BODY: message },
      }
    );
    child.on('error', () => {});
    child.unref();
  } catch {
    // Non-fatal
  }
}
