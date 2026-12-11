import { spawn, type ChildProcess } from 'node:child_process';

const ES_CONTINUOUS = '0x80000000';
const ES_SYSTEM_REQUIRED = '0x00000001';
const ES_KEEP_SYSTEM_AWAKE = '0x80000001'; // ES_CONTINUOUS | ES_SYSTEM_REQUIRED

const KEEP_AWAKE_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VmWakeLock {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
"@
[void][VmWakeLock]::SetThreadExecutionState(${ES_KEEP_SYSTEM_AWAKE})
try {
    while ($true) {
        Start-Sleep -Seconds 30
        [void][VmWakeLock]::SetThreadExecutionState(${ES_KEEP_SYSTEM_AWAKE})
    }
} finally {
    [void][VmWakeLock]::SetThreadExecutionState(${ES_CONTINUOUS})
}
`.trim();

const RELEASE_AWAKE_PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VmWakeLockRelease {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
"@
[void][VmWakeLockRelease]::SetThreadExecutionState(${ES_CONTINUOUS})
`.trim();

const KEEP_AWAKE_ENCODED = Buffer.from(KEEP_AWAKE_PS_SCRIPT, 'utf16le').toString('base64');
const RELEASE_AWAKE_ENCODED = Buffer.from(RELEASE_AWAKE_PS_SCRIPT, 'utf16le').toString('base64');

export interface WakeLockBackend {
  acquireProcess: () => ChildProcess | null;
  releaseProcess: (proc: ChildProcess | null) => void;
}

function defaultAcquireWindowsProcess(): ChildProcess | null {
  if (process.platform !== 'win32') return null;
  try {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        KEEP_AWAKE_ENCODED,
      ],
      {
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      }
    );
    child.on('error', () => {
      // Ignore PowerShell launch failure cleanly
    });
    return child;
  } catch {
    return null;
  }
}

function defaultReleaseWindowsProcess(proc: ChildProcess | null): void {
  if (proc && !proc.killed) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  if (process.platform === 'win32') {
    try {
      const cleaner = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          RELEASE_AWAKE_ENCODED,
        ],
        {
          stdio: 'ignore',
          shell: false,
          windowsHide: true,
          detached: true,
        }
      );
      cleaner.on('error', () => {});
      cleaner.unref();
    } catch {
      // ignore
    }
  }
}

/**
 * Reference-counted Windows anti-sleep wake lock (`SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`).
 * Keeps Windows awake during headless FFmpeg/Playwright renders even when the browser is minimized,
 * and guarantees clean `ES_CONTINUOUS` release on queue completion, SIGINT, SIGTERM, and process exit.
 */
export class WindowsWakeLockController {
  private holders = new Set<string>();
  private child: ChildProcess | null = null;
  private enabled = true;
  private backend: WakeLockBackend;
  private hooksRegistered = false;

  constructor(options?: { backend?: WakeLockBackend; registerExitHooks?: boolean }) {
    this.backend = options?.backend ?? {
      acquireProcess: defaultAcquireWindowsProcess,
      releaseProcess: defaultReleaseWindowsProcess,
    };
    if (options?.registerExitHooks !== false) {
      this.registerProcessExitHooks();
    }
  }

  private registerProcessExitHooks(): void {
    if (this.hooksRegistered) return;
    this.hooksRegistered = true;
    const onExit = () => {
      this.forceReleaseAll();
    };
    process.once('exit', onExit);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isActive(): boolean {
    return this.holders.size > 0 && this.enabled;
  }

  setEnabled(enabled: boolean): boolean {
    this.enabled = enabled;
    if (!enabled) {
      this.releaseUnderlying();
    } else if (this.holders.size > 0 && !this.child) {
      this.acquireUnderlying();
    }
    return this.isActive();
  }

  acquire(holderId: string): boolean {
    this.holders.add(holderId);
    if (this.enabled && !this.child) {
      this.acquireUnderlying();
    }
    return this.isActive();
  }

  release(holderId: string): boolean {
    this.holders.delete(holderId);
    if (this.holders.size === 0) {
      this.releaseUnderlying();
    }
    return this.isActive();
  }

  forceReleaseAll(): void {
    this.holders.clear();
    this.releaseUnderlying();
  }

  private acquireUnderlying(): void {
    if (this.child && !this.child.killed) return;
    this.child = this.backend.acquireProcess();
  }

  private releaseUnderlying(): void {
    if (!this.child && this.holders.size === 0) return;
    const prev = this.child;
    this.child = null;
    this.backend.releaseProcess(prev);
  }
}

export const SYSTEM_WAKE_LOCK_CONSTANTS = {
  ES_CONTINUOUS,
  ES_SYSTEM_REQUIRED,
  ES_KEEP_SYSTEM_AWAKE,
};
