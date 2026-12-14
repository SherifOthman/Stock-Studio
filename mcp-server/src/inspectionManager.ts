import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRepoRoot } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works cleanly from both mcp-server/src/ (tsx) and mcp-server/dist/ (compiled js)
const REPO_ROOT = resolveRepoRoot(__dirname);
const DEFAULT_INSPECTION_DIR = path.join(REPO_ROOT, 'review-shots');
const MAX_UNIFIED_REVIEW_FILES = 10;

function readConfiguredReviewDir(): string | null {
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
  return null;
}

export function getInspectionShotsDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir);
  }
  return readConfiguredReviewDir() || DEFAULT_INSPECTION_DIR;
}

function enforceUnifiedReviewMaxFiles(dir: string, maxFiles = MAX_UNIFIED_REVIEW_FILES, keepNames?: Set<string>): void {
  try {
    const candidates = fs
      .readdirSync(dir)
      .filter((name) => /\.(?:jpg|jpeg|png|webp|mp4)$/i.test(name) && !name.startsWith('_tmp_'))
      .map((name) => {
        const full = path.join(dir, name);
        return { name, full, mtimeMs: fs.statSync(full).mtimeMs };
      });
    if (candidates.length <= maxFiles) return;
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = candidates.length;
    for (const item of candidates) {
      if (remaining <= maxFiles) break;
      if (keepNames?.has(item.name)) continue;
      assertPathConfined(dir, item.full);
      try {
        fs.unlinkSync(item.full);
        remaining--;
      } catch {
        // ignore locked files
      }
    }
  } catch {
    // non-fatal
  }
}

export interface InspectionShotImageInput {
  label: string;
  dataUrl: string;
}

export interface SaveInspectionShotsOptions {
  overrideDir?: string;
  clearFolder?: boolean;
  filenamePrefix?: string;
}

export interface SaveInspectionShotsResult {
  folderPath: string;
  files: string[];
}

export function sanitizeShotSlug(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'shot';
}

function assertPathConfined(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Refusing to access file outside inspection-shots directory.');
  }
}

function decodeBase64Image(dataUrl: string): Buffer {
  const match = dataUrl.match(/^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  const rawBase64 = match ? match[1] : dataUrl.replace(/^data:[^;]+;base64,/i, '');
  const trimmed = rawBase64.replace(/\s+/g, '');
  if (!trimmed) {
    throw new Error('Inspection shot returned empty image data.');
  }
  return Buffer.from(trimmed, 'base64');
}

/**
 * Deletes every file and leftover subdirectory inside `dir` while keeping `dir` itself intact.
 */
function clearInspectionDirContents(dir: string): void {
  for (const entry of fs.readdirSync(dir)) {
    const entryPath = path.resolve(dir, entry);
    assertPathConfined(dir, entryPath);
    try {
      fs.rmSync(entryPath, { recursive: true, force: true });
    } catch {
      // Ignore transient removal errors
    }
  }
}

/**
 * Saves `01_<label>.jpg` ... `10_<label>.jpg` (or `<prefix>_01_<label>.jpg` when `filenamePrefix`
 * is provided) flat inside `inspection-shots/`.
 * Clears all previous files and leftover subdirectories in `inspection-shots/` by default
 * (`clearFolder !== false`); pass `clearFolder: false` to preserve existing shots.
 */
export function saveInspectionShotsToDisk(
  shots: InspectionShotImageInput[],
  optionsOrOverrideDir?: string | SaveInspectionShotsOptions
): SaveInspectionShotsResult {
  if (!shots || shots.length === 0) {
    throw new Error('No inspection shots were rendered to save.');
  }
  if (shots.length > 10) {
    throw new Error('At most 10 inspection shots can be saved per request.');
  }

  const options: SaveInspectionShotsOptions =
    typeof optionsOrOverrideDir === 'string'
      ? { overrideDir: optionsOrOverrideDir }
      : (optionsOrOverrideDir ?? {});

  const targetDir = getInspectionShotsDir(options.overrideDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const shouldClear = options.clearFolder !== false;
  if (shouldClear) {
    clearInspectionDirContents(targetDir);
  }

  const safePrefix =
    options.filenamePrefix && options.filenamePrefix.trim().length > 0
      ? sanitizeTabOverviewFilename(options.filenamePrefix)
      : '';

  const files: string[] = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const indexStr = String(i + 1).padStart(2, '0');
    const slug = sanitizeShotSlug(shot.label);
    const filename = safePrefix ? `${safePrefix}_${indexStr}_${slug}.jpg` : `${indexStr}_${slug}.jpg`;
    const fullPath = path.resolve(targetDir, filename);
    assertPathConfined(targetDir, fullPath);

    const bytes = decodeBase64Image(shot.dataUrl);
    fs.writeFileSync(fullPath, bytes);
    files.push(filename);
  }

  enforceUnifiedReviewMaxFiles(targetDir, MAX_UNIFIED_REVIEW_FILES, new Set(files));

  return {
    folderPath: targetDir,
    files,
  };
}

export interface TabOverviewShotInput {
  tabName: string;
  dataUrl: string;
}

/**
 * Produces a clean, readable filename stem for tab overview JPEGs (e.g.
 * `"Ramadan Lanterns Seamless Pattern"` -> `"Ramadan_Lanterns_Seamless_Pattern"`),
 * strictly rejecting path separators, dots, and illegal OS filename characters.
 */
export function sanitizeTabOverviewFilename(tabName: string): string {
  const cleaned = tabName
    .trim()
    .replace(/\.[^.]+$/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || 'Untitled_Tab';
}

/**
 * Saves 1 full-artboard preview JPEG per tab named cleanly after each tab flat into `inspection-shots/`.
 * Clears all previous files and leftover subdirectories in `inspection-shots/` by default
 * (`clearFolder !== false`); pass `clearFolder: false` to keep existing files.
 */
export function saveTabOverviewShotsToDisk(
  shots: TabOverviewShotInput[],
  options?: { clearFolder?: boolean; overrideDir?: string }
): SaveInspectionShotsResult {
  if (!shots || shots.length === 0) {
    throw new Error('No tab overview shots were rendered to save.');
  }

  const baseDir = getInspectionShotsDir(options?.overrideDir);
  fs.mkdirSync(baseDir, { recursive: true });

  if (options?.clearFolder !== false) {
    clearInspectionDirContents(baseDir);
  }

  const usedStems = new Set<string>();
  const files: string[] = [];

  for (const shot of shots) {
    const baseStem = sanitizeTabOverviewFilename(shot.tabName);
    let stem = baseStem;
    let suffix = 2;
    while (usedStems.has(stem.toLowerCase())) {
      stem = `${baseStem}_${suffix++}`;
    }
    usedStems.add(stem.toLowerCase());

    const filename = `${stem}.jpg`;
    const fullPath = path.resolve(baseDir, filename);
    assertPathConfined(baseDir, fullPath);

    const bytes = decodeBase64Image(shot.dataUrl);
    fs.writeFileSync(fullPath, bytes);
    files.push(filename);
  }

  enforceUnifiedReviewMaxFiles(baseDir, MAX_UNIFIED_REVIEW_FILES, new Set(files));

  return {
    folderPath: baseDir,
    files,
  };
}

export interface OpenInspectionFolderResult {
  opened: boolean;
  reusedExistingWindow?: boolean;
  folderPath: string;
  platform: NodeJS.Platform;
  error?: string;
}

export interface OpenFolderRuntimeOverrides {
  platform?: NodeJS.Platform;
  focusWindowsExplorer?: (folderPath: string) => Promise<boolean>;
  spawnDetached?: (cmd: string, args: string[]) => void;
}

/**
 * Hidden Windows PowerShell script that checks whether File Explorer already has
 * `$env:VM_TARGET_FOLDER` open (case-insensitive, ignoring trailing slashes).
 * - Path is passed exclusively via environment variable (`VM_TARGET_FOLDER`) — zero string interpolation.
 * - If found, restores minimized windows (`SW_RESTORE = 9`) or shows (`SW_SHOW = 5`) and brings the
 *   window to the foreground reliably even under Windows focus-stealing prevention (`AllowSetForegroundWindow`
 *   + `AttachThreadInput` fallback), then prints `FOUND`.
 * - If not found, prints `NOT_FOUND` immediately without invoking `Add-Type`.
 */
export const WINDOWS_FOCUS_EXPLORER_PS_SCRIPT = `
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

public static class VmExplorerFocus {
    private const int SW_SHOW = 5;
    private const int SW_MINIMIZE = 6;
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

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    public static void FocusWindow(long hwndValue) {
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) return;

        if (IsIconic(hwnd)) {
            ShowWindowAsync(hwnd, SW_RESTORE);
        } else {
            ShowWindowAsync(hwnd, SW_SHOW);
        }

        AllowSetForegroundWindow(ASFW_ANY);
        BringWindowToTop(hwnd);
        if (SetForegroundWindow(hwnd)) {
            return;
        }

        IntPtr fgHwnd = GetForegroundWindow();
        uint dummyPid;
        uint fgThread = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, out dummyPid) : 0;
        uint targetThread = GetWindowThreadProcessId(hwnd, out dummyPid);
        uint curThread = GetCurrentThreadId();

        bool attachedFg = false;
        bool attachedTarget = false;
        try {
            if (fgThread != 0 && fgThread != curThread) {
                attachedFg = AttachThreadInput(curThread, fgThread, true);
            }
            if (targetThread != 0 && targetThread != curThread && targetThread != fgThread) {
                attachedTarget = AttachThreadInput(curThread, targetThread, true);
            }

            if (IsIconic(hwnd)) {
                ShowWindowAsync(hwnd, SW_RESTORE);
            } else {
                ShowWindowAsync(hwnd, SW_SHOW);
            }
            BringWindowToTop(hwnd);
            if (!SetForegroundWindow(hwnd)) {
                ShowWindowAsync(hwnd, SW_MINIMIZE);
                ShowWindowAsync(hwnd, SW_RESTORE);
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
        } finally {
            if (attachedTarget) {
                AttachThreadInput(curThread, targetThread, false);
            }
            if (attachedFg) {
                AttachThreadInput(curThread, fgThread, false);
            }
        }
    }
}
"@

[VmExplorerFocus]::FocusWindow($matchedHwnd)
Write-Output 'FOUND'
`.trim();

const WINDOWS_FOCUS_EXPLORER_PS_ENCODED = Buffer.from(
  WINDOWS_FOCUS_EXPLORER_PS_SCRIPT,
  'utf16le'
).toString('base64');

/**
 * Builds the exact hidden PowerShell argv + env invocation for Windows Explorer deduplication.
 * Uses `-EncodedCommand` (UTF-16LE Base64) so multi-line C# here-strings and quotes are never
 * altered by Windows argv escaping, while passing the folder path strictly via `VM_TARGET_FOLDER`.
 * Exposed for deterministic unit testing.
 */
export function buildWindowsExplorerFocusSpawnSpec(folderPath: string): {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  options: {
    shell: false;
    windowsHide: true;
    stdio: ['ignore', 'pipe', 'pipe'];
  };
} {
  return {
    command: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      WINDOWS_FOCUS_EXPLORER_PS_ENCODED,
    ],
    env: {
      ...process.env,
      VM_TARGET_FOLDER: folderPath,
    },
    options: {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  };
}

function tryFocusExistingWindowsExplorer(folderPath: string, timeoutMs = 5000): Promise<boolean> {
  const spec = buildWindowsExplorerFocusSpawnSpec(folderPath);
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
      child = spawn(spec.command, spec.args, {
        ...spec.options,
        env: spec.env,
      });
    } catch {
      resolve(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore termination errors
      }
      finish(false);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });

    child.on('error', () => {
      finish(false);
    });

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
    // Ignore headless OS errors where no GUI file manager exists
  });
  child.unref();
}

const inFlightOpenByFolder = new Map<string, Promise<OpenInspectionFolderResult>>();

/**
 * Opens `inspection-shots/` in the host OS file manager.
 * - On Windows (`win32`), first checks via hidden PowerShell + `Shell.Application` whether a File Explorer
 *   window is already open at that exact folder path and focuses/restores it instead of spawning a duplicate.
 *   Only falls back to `explorer.exe` when no matching window exists.
 * - On macOS (`darwin`) and Linux, opens directly via `open` / `xdg-open` with `shell: false`.
 */
export function openInspectionFolderInOS(
  overrideDir?: string,
  runtimeOverrides?: OpenFolderRuntimeOverrides
): Promise<OpenInspectionFolderResult> {
  const folderPath = getInspectionShotsDir(overrideDir);
  const platform = runtimeOverrides?.platform ?? process.platform;
  const dedupeKey = `${platform}::${folderPath.toLowerCase()}`;

  const existingInFlight = inFlightOpenByFolder.get(dedupeKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = (async (): Promise<OpenInspectionFolderResult> => {
    try {
      fs.mkdirSync(folderPath, { recursive: true });

      const spawnFn = runtimeOverrides?.spawnDetached ?? spawnDetachedFileManager;

      if (platform === 'win32') {
        const focusFn = runtimeOverrides?.focusWindowsExplorer ?? tryFocusExistingWindowsExplorer;
        let reusedExistingWindow = false;
        try {
          reusedExistingWindow = await focusFn(folderPath);
        } catch {
          reusedExistingWindow = false;
        }

        if (reusedExistingWindow) {
          return { opened: true, reusedExistingWindow: true, folderPath, platform };
        }

        spawnFn('explorer.exe', [folderPath]);
        return { opened: true, reusedExistingWindow: false, folderPath, platform };
      }

      const cmd = platform === 'darwin' ? 'open' : 'xdg-open';
      spawnFn(cmd, [folderPath]);
      return { opened: true, reusedExistingWindow: false, folderPath, platform };
    } catch (err) {
      return {
        opened: false,
        folderPath,
        platform,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      inFlightOpenByFolder.delete(dedupeKey);
    }
  })();

  inFlightOpenByFolder.set(dedupeKey, run);
  return run;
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

export const SVG_SHOTS_QUIET_DELAY_MS = 10_000;

let pendingShotsTimer: ReturnType<typeof setTimeout> | null = null;
let pendingShotsCount = 0;
let pendingShotsTitle = 'VectorMotion SVG — Shots Ready';
let pendingShotsUnitLabel: 'shot' | 'file' = 'shot';
let pendingShotsDelayMs = SVG_SHOTS_QUIET_DELAY_MS;
let pendingShotsOnReady: ((total: number, unitLabel: 'shot' | 'file') => boolean | void) | null = null;
let activeSvgToolCalls = 0;

function armSvgShotsTimer(): void {
  if (pendingShotsTimer !== null) {
    clearTimeout(pendingShotsTimer);
    pendingShotsTimer = null;
  }
  if (pendingShotsCount <= 0 || activeSvgToolCalls > 0) return;

  pendingShotsTimer = setTimeout(() => {
    pendingShotsTimer = null;
    if (activeSvgToolCalls > 0) return;
    const total = pendingShotsCount;
    const unitLabel = pendingShotsUnitLabel;
    const title = pendingShotsTitle;
    const onReady = pendingShotsOnReady;
    pendingShotsCount = 0;
    pendingShotsOnReady = null;
    if (total <= 0) return;
    const handledByClient = onReady ? onReady(total, unitLabel) === true : false;
    if (!handledByClient) {
      notifyWindowsShotsReady(
        title,
        `AI finished preparing ${total} inspection ${unitLabel}${total === 1 ? '' : 's'} and is waiting for you.`
      );
    }
  }, pendingShotsDelayMs);
  if (typeof pendingShotsTimer.unref === 'function') {
    pendingShotsTimer.unref();
  }
}

/**
 * Cancels any pending batch notification timer when the AI starts a new MCP tool call,
 * preventing premature chimes while the AI is still working across multiple tabs.
 */
export function cancelPendingWindowsShotsAlert(): void {
  if (pendingShotsTimer !== null) {
    clearTimeout(pendingShotsTimer);
    pendingShotsTimer = null;
  }
}

export function noteSvgMcpToolStart(): void {
  activeSvgToolCalls++;
  cancelPendingWindowsShotsAlert();
}

export function noteSvgMcpToolEnd(): void {
  activeSvgToolCalls = Math.max(0, activeSvgToolCalls - 1);
  if (activeSvgToolCalls === 0 && pendingShotsCount > 0) {
    armSvgShotsTimer();
  }
}

/**
 * Debounces shot-ready Windows alerts across multi-tab tool bursts so ONE single chime
 * and notification fire only after the AI stops calling tools (`delayMs` of quiet).
 */
export function scheduleWindowsShotsReady(
  title: string,
  count: number,
  unitLabel: 'shot' | 'file' = 'shot',
  delayMs = SVG_SHOTS_QUIET_DELAY_MS,
  onQuietReady?: (total: number, unitLabel: 'shot' | 'file') => boolean | void
): void {
  if (count <= 0) return;
  cancelPendingWindowsShotsAlert();
  pendingShotsTitle = title;
  pendingShotsUnitLabel = unitLabel;
  pendingShotsDelayMs = delayMs;
  pendingShotsCount += count;
  if (onQuietReady) {
    pendingShotsOnReady = onQuietReady;
  }
  if (activeSvgToolCalls === 0) {
    armSvgShotsTimer();
  }
}

/**
 * Plays a native Windows chime and shows a desktop notification when the AI finishes preparing shots.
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
