import { spawn, type ChildProcess } from 'node:child_process';

const ES_CONTINUOUS = '0x80000000';
const ES_KEEP_SYSTEM_AWAKE = '0x80000001';

const KEEP_AWAKE_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VmImgWakeLock {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
"@
[void][VmImgWakeLock]::SetThreadExecutionState(${ES_KEEP_SYSTEM_AWAKE})
try {
    while ($true) {
        Start-Sleep -Seconds 30
        [void][VmImgWakeLock]::SetThreadExecutionState(${ES_KEEP_SYSTEM_AWAKE})
    }
} finally {
    [void][VmImgWakeLock]::SetThreadExecutionState(${ES_CONTINUOUS})
}
`.trim();

const RELEASE_AWAKE_PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VmImgWakeLockRelease {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
"@
[void][VmImgWakeLockRelease]::SetThreadExecutionState(${ES_CONTINUOUS})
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
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', KEEP_AWAKE_ENCODED],
      { stdio: 'ignore', shell: false, windowsHide: true }
    );
    child.on('error', () => {});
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
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', RELEASE_AWAKE_ENCODED],
        { stdio: 'ignore', shell: false, windowsHide: true, detached: true }
      );
      cleaner.on('error', () => {});
      cleaner.unref();
    } catch {
      // ignore
    }
  }
}

/** Ref-counted system wake-lock manager for Image Studio export queues. */
export class ImageWakeLockManager {
  private holders = new Set<string>();
  private helperProc: ChildProcess | null = null;
  private enabled = true;
  private backend: WakeLockBackend;

  constructor(backend?: WakeLockBackend) {
    this.backend = backend ?? {
      acquireProcess: defaultAcquireWindowsProcess,
      releaseProcess: defaultReleaseWindowsProcess,
    };
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.releaseAll();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isActive(): boolean {
    return this.enabled && this.holders.size > 0;
  }

  acquire(jobId: string): boolean {
    if (!this.enabled) return false;
    const wasEmpty = this.holders.size === 0;
    this.holders.add(jobId);
    if (wasEmpty && !this.helperProc) {
      this.helperProc = this.backend.acquireProcess();
    }
    return true;
  }

  release(jobId: string): void {
    this.holders.delete(jobId);
    if (this.holders.size === 0 && this.helperProc !== null) {
      const proc = this.helperProc;
      this.helperProc = null;
      this.backend.releaseProcess(proc);
    }
  }

  releaseAll(): void {
    this.holders.clear();
    if (this.helperProc !== null) {
      const proc = this.helperProc;
      this.helperProc = null;
      this.backend.releaseProcess(proc);
    }
  }
}
