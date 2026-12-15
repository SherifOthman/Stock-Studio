import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRepoRoot } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);

export type VideoOutputBucket = 'root' | 'drafts' | 'exports';

export interface VideoOutputDirs {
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
 * Resolves the configurable Video Studio output directories.
 * Priority:
 * 1. Explicit override / `process.env.VIDEO_OUTPUT_DIR`
 * 2. Unified `<REPO_ROOT>/review-shots` (or configured `review-config.json`) for inspection drafts (`<= 10` files)
 *    + `D:\Stock Content\_INBOX\VectorMotion\Video` for Final exports
 * 3. `<repoRoot>/video-outputs` fallback
 */
export function resolveVideoOutputDirs(options?: {
  overrideRoot?: string;
  platform?: NodeJS.Platform;
  hasDDrive?: boolean;
}): VideoOutputDirs {
  const platform = options?.platform ?? process.platform;
  const envRoot = (options?.overrideRoot ?? process.env.VIDEO_OUTPUT_DIR ?? '').trim();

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
      rootDir: path.win32.join(appDataBase, 'video'),
      draftsDir: unifiedReviewDir,
      exportsDir: hasDDrive
        ? path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'Video')
        : path.win32.join(appDataBase, 'exports', 'video'),
    };
  }

  const fallbackRoot = path.resolve(REPO_ROOT, 'video-outputs');
  return {
    rootDir: fallbackRoot,
    draftsDir: unifiedReviewDir,
    exportsDir: path.join(fallbackRoot, 'exports'),
  };
}

export function ensureVideoOutputDirs(dirs?: VideoOutputDirs): VideoOutputDirs {
  const resolved = dirs ?? resolveVideoOutputDirs();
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
    throw new Error('Refusing to access path outside Video Studio output directory.');
  }
}

export function resolveVideoBucketDir(
  bucket: VideoOutputBucket = 'root',
  overrideRoot?: string
): string {
  const dirs = resolveVideoOutputDirs({ overrideRoot });
  if (bucket === 'drafts') return dirs.draftsDir;
  if (bucket === 'exports') return dirs.exportsDir;
  return dirs.rootDir;
}

export interface OpenVideoFolderResult {
  opened: boolean;
  reusedExistingWindow?: boolean;
  folderPath: string;
  bucket: VideoOutputBucket;
  platform: NodeJS.Platform;
  error?: string;
}

export interface OpenFolderRuntimeOverrides {
  platform?: NodeJS.Platform;
  focusWindowsExplorer?: (folderPath: string) => Promise<boolean>;
  spawnDetached?: (cmd: string, args: string[]) => void;
}

const WINDOWS_FOCUS_EXPLORER_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$targetRaw = $env:VM_TARGET_FOLDER
if ([string]::IsNullOrWhiteSpace($targetRaw)) {
  Write-Output 'NOT_FOUND'
  exit 0
}
$targetNormalized = [System.IO.Path]::GetFullPath($targetRaw).TrimEnd('\\', '/')

$shell = New-Object -ComObject Shell.Application
$matchedHwnd = [Int64]0

foreach ($win in @($shell.Windows())) {
  try {
    $url = $win.LocationURL
    if ([string]::IsNullOrWhiteSpace($url)) { continue }
    if ($url -notmatch '^file://') { continue }
    $localPath = (New-Object System.Uri($url)).LocalPath
    if ([string]::IsNullOrWhiteSpace($localPath)) { continue }
    $winNormalized = [System.IO.Path]::GetFullPath($localPath).TrimEnd('\\', '/')
    if ($winNormalized.Equals($targetNormalized, [System.StringComparison]::OrdinalIgnoreCase)) {
      $hwndVal = [Int64]$win.HWND
      if ($hwndVal -ne 0) {
        $matchedHwnd = $hwndVal
        break
      }
    }
  } catch {
    continue
  }
}

if ($matchedHwnd -eq 0) {
  Write-Output 'NOT_FOUND'
  exit 0
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class VmVideoExplorerFocus {
    private const int SW_SHOW = 5;
    private const int SW_RESTORE = 9;
    private const int ASFW_ANY = -1;

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int dwProcessId);

    public static void FocusWindow(long hwndValue) {
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) return;
        ShowWindowAsync(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
        AllowSetForegroundWindow(ASFW_ANY);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
    }
}
"@

[VmVideoExplorerFocus]::FocusWindow($matchedHwnd)
Write-Output 'FOUND'
`.trim();

const WINDOWS_FOCUS_EXPLORER_PS_ENCODED = Buffer.from(
  WINDOWS_FOCUS_EXPLORER_PS_SCRIPT,
  'utf16le'
).toString('base64');

function tryFocusExistingWindowsExplorer(folderPath: string, timeoutMs = 5000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let stdout = '';

    const finish = (found: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(found);
    };

    let child;
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          WINDOWS_FOCUS_EXPLORER_PS_ENCODED,
        ],
        {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            VM_TARGET_FOLDER: folderPath,
          },
        }
      );
    } catch {
      resolve(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.on('error', () => finish(false));
    child.on('close', (code) => {
      const matched = code === 0 && stdout.trim().split(/\r?\n/).pop()?.trim() === 'FOUND';
      finish(matched);
    });
  });
}

function spawnDetachedFileManager(cmd: string, args: string[]): void {
  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: false,
  });
  child.on('error', () => {
    // Ignore headless environments with no GUI file manager
  });
  child.unref();
}

export async function openVideoOutputFolderInOS(
  bucket: VideoOutputBucket = 'root',
  overrideRoot?: string,
  runtimeOverrides?: OpenFolderRuntimeOverrides
): Promise<OpenVideoFolderResult> {
  const platform = runtimeOverrides?.platform ?? process.platform;
  const dirs = resolveVideoOutputDirs({ overrideRoot, platform });
  const folderPath =
    bucket === 'drafts' ? dirs.draftsDir : bucket === 'exports' ? dirs.exportsDir : dirs.rootDir;

  try {
    ensureVideoOutputDirs(dirs);
    const spawnFn = runtimeOverrides?.spawnDetached ?? spawnDetachedFileManager;

    if (platform === 'win32') {
      const focusFn = runtimeOverrides?.focusWindowsExplorer ?? tryFocusExistingWindowsExplorer;
      let reused = false;
      try {
        reused = await focusFn(folderPath);
      } catch {
        reused = false;
      }
      if (reused) {
        return { opened: true, reusedExistingWindow: true, folderPath, bucket, platform };
      }
      spawnFn('explorer.exe', [folderPath]);
      return { opened: true, reusedExistingWindow: false, folderPath, bucket, platform };
    }

    const cmd = platform === 'darwin' ? 'open' : 'xdg-open';
    spawnFn(cmd, [folderPath]);
    return { opened: true, reusedExistingWindow: false, folderPath, bucket, platform };
  } catch (err) {
    return {
      opened: false,
      folderPath,
      bucket,
      platform,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const WINDOWS_NOTIFY_PS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Media.SystemSounds]::Asterisk.Play()
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Information
$notify.BalloonTipTitle = $env:VM_NOTIFY_TITLE
$notify.BalloonTipText = $env:VM_NOTIFY_BODY
$notify.Visible = $true
$notify.ShowBalloonTip(5500)
Start-Sleep -Milliseconds 6000
$notify.Dispose()
`.trim();

const WINDOWS_NOTIFY_PS_ENCODED = Buffer.from(WINDOWS_NOTIFY_PS_SCRIPT, 'utf16le').toString('base64');

export const VIDEO_SHOTS_QUIET_DELAY_MS = 10_000;

let pendingVideoShotsTimer: ReturnType<typeof setTimeout> | null = null;
let pendingVideoShotsCount = 0;
let pendingVideoShotsTitle = 'VectorMotion Video — Shots Ready';
let pendingVideoShotsUnitLabel: 'shot' | 'file' = 'file';
let pendingVideoShotsDelayMs = VIDEO_SHOTS_QUIET_DELAY_MS;
let pendingVideoShotsOnReady: ((total: number, unitLabel: 'shot' | 'file') => boolean | void) | null = null;
let activeVideoToolCalls = 0;

function armVideoShotsTimer(): void {
  if (pendingVideoShotsTimer !== null) {
    clearTimeout(pendingVideoShotsTimer);
    pendingVideoShotsTimer = null;
  }
  if (pendingVideoShotsCount <= 0 || activeVideoToolCalls > 0) return;

  pendingVideoShotsTimer = setTimeout(() => {
    pendingVideoShotsTimer = null;
    if (activeVideoToolCalls > 0) return;
    const total = pendingVideoShotsCount;
    const unitLabel = pendingVideoShotsUnitLabel;
    const title = pendingVideoShotsTitle;
    const onReady = pendingVideoShotsOnReady;
    pendingVideoShotsCount = 0;
    pendingVideoShotsOnReady = null;
    if (total <= 0) return;
    const handledByClient = onReady ? onReady(total, unitLabel) === true : false;
    if (!handledByClient) {
      notifyWindowsShotsReady(
        title,
        `AI finished preparing ${total} inspection ${unitLabel}${total === 1 ? '' : 's'} and is waiting for you.`
      );
    }
  }, pendingVideoShotsDelayMs);
  if (typeof pendingVideoShotsTimer.unref === 'function') {
    pendingVideoShotsTimer.unref();
  }
}

/**
 * Cancels any pending batch notification timer when the AI starts a new Video MCP tool call,
 * preventing premature chimes while the AI is still capturing multiple tabs.
 */
export function cancelPendingWindowsShotsAlert(): void {
  if (pendingVideoShotsTimer !== null) {
    clearTimeout(pendingVideoShotsTimer);
    pendingVideoShotsTimer = null;
  }
}

export function noteVideoMcpToolStart(): void {
  activeVideoToolCalls++;
  cancelPendingWindowsShotsAlert();
}

export function noteVideoMcpToolEnd(): void {
  activeVideoToolCalls = Math.max(0, activeVideoToolCalls - 1);
  if (activeVideoToolCalls === 0 && pendingVideoShotsCount > 0) {
    armVideoShotsTimer();
  }
}

/**
 * Debounces shot-ready Windows alerts across multi-tab tool bursts so ONE single chime
 * and notification fire only after the AI stops calling tools (`delayMs` of quiet).
 */
export function scheduleWindowsShotsReady(
  title: string,
  count: number,
  unitLabel: 'shot' | 'file' = 'file',
  delayMs = VIDEO_SHOTS_QUIET_DELAY_MS,
  onQuietReady?: (total: number, unitLabel: 'shot' | 'file') => boolean | void
): void {
  if (count <= 0) return;
  cancelPendingWindowsShotsAlert();
  pendingVideoShotsTitle = title;
  pendingVideoShotsUnitLabel = unitLabel;
  pendingVideoShotsDelayMs = delayMs;
  pendingVideoShotsCount += count;
  if (onQuietReady) {
    pendingVideoShotsOnReady = onQuietReady;
  }
  if (activeVideoToolCalls === 0) {
    armVideoShotsTimer();
  }
}

/**
 * Plays a native Windows chime and shows a desktop notification when Video inspection files are ready.
 * Fire-and-forget so it adds 0ms latency and is skipped automatically inside automated test runners.
 */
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
      [
        '-NoProfile',
        '-STA',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        WINDOWS_NOTIFY_PS_ENCODED,
      ],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          VM_NOTIFY_TITLE: title,
          VM_NOTIFY_BODY: message,
        },
      }
    );
    child.on('error', () => {
      // Ignore if PowerShell cannot launch
    });
    child.unref();
  } catch {
    // Non-fatal
  }
}
