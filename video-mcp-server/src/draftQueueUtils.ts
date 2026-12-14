import fs from 'node:fs';
import path from 'node:path';
import { MAX_GEMINI_VISUAL_ITEMS } from './ffmpegBuilder.js';
import { assertPathInsideDir } from './outputPaths.js';

interface FifoWaiter<T> {
  run: () => Promise<T>;
  onCancelled: () => T;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  cancelled: boolean;
}

/**
 * Cancel-safe FIFO async lock for serializing Video Studio draft renders,
 * inspection packages, and headless pixel audits without rejecting parallel calls.
 * Cancelling pending tasks resolves their Promises immediately (never hangs).
 */
export class CancellableFifoLock {
  private running = false;
  private queue: Array<FifoWaiter<unknown>> = [];

  isBusy(): boolean {
    return this.running || this.queue.length > 0;
  }

  pendingCount(): number {
    return this.queue.length;
  }

  enqueue<T>(run: () => Promise<T>, onCancelled: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const item: FifoWaiter<T> = {
        run,
        onCancelled,
        resolve,
        reject,
        cancelled: false,
      };
      this.queue.push(item as FifoWaiter<unknown>);
      if (!this.running) {
        void this.pump();
      }
    });
  }

  /**
   * Immediately cancels and resolves all queued (not-yet-started) tasks cleanly
   * so callers never hang on an orphaned Promise.
   */
  cancelPending(): number {
    if (this.queue.length === 0) return 0;
    const toCancel = this.queue.splice(0, this.queue.length);
    let count = 0;
    for (const item of toCancel) {
      if (item.cancelled) continue;
      item.cancelled = true;
      count++;
      try {
        item.resolve(item.onCancelled());
      } catch (err) {
        item.reject(err);
      }
    }
    return count;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift();
        if (!next || next.cancelled) continue;
        try {
          const result = await next.run();
          next.resolve(result);
        } catch (err) {
          next.reject(err);
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0) {
        void this.pump();
      }
    }
  }
}

export function sanitizeFileSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'video_scene'
  );
}

export function makeShortTabPrefix(tabId: string): string {
  const clean = tabId
    .trim()
    .toLowerCase()
    .replace(/^tab_/, 't')
    .replace(/[^a-z0-9_-]+/g, '')
    .slice(0, 12);
  return clean || 'tab';
}

export function formatTimestampTag(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`;
}

export function isManagedDraftFilename(name: string): boolean {
  return (
    (name.startsWith('draft_') && name.endsWith('.mp4')) ||
    (name.startsWith('sheet_') && name.endsWith('.jpg')) ||
    (/^(?:[a-z0-9-]+_)?\d{2}_/.test(name) &&
      (name.endsWith('.mp4') || name.endsWith('.jpg') || name.endsWith('.png'))) ||
    (name.startsWith('_tmp_seam_') && name.endsWith('.jpg'))
  );
}

export function cleanStaleDraftFiles(draftsDir: string): void {
  try {
    const entries = fs.readdirSync(draftsDir);
    for (const name of entries) {
      if (isManagedDraftFilename(name)) {
        const fullPath = path.join(draftsDir, name);
        assertPathInsideDir(draftsDir, fullPath);
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // Ignore locked preview file
        }
      }
    }
  } catch {
    // Ignore non-fatal cleanup failure
  }
}

export function enforceDraftsMaxItems(
  draftsDir: string,
  maxItems = MAX_GEMINI_VISUAL_ITEMS,
  keepNames?: Set<string>
): number {
  try {
    const candidates = fs
      .readdirSync(draftsDir)
      .filter((name) => isManagedDraftFilename(name) && !name.startsWith('_tmp_seam_'))
      .map((name) => {
        const full = path.join(draftsDir, name);
        const stat = fs.statSync(full);
        return { name, full, mtimeMs: stat.mtimeMs };
      });
    if (candidates.length <= maxItems) return 0;

    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let removed = 0;
    let remaining = candidates.length;
    for (const item of candidates) {
      if (remaining <= maxItems) break;
      if (keepNames?.has(item.name)) continue;
      assertPathInsideDir(draftsDir, item.full);
      try {
        fs.unlinkSync(item.full);
        removed++;
        remaining--;
      } catch {
        // ignore locked file
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export function getFileSizeKb(filePath: string): number {
  try {
    const bytes = fs.statSync(filePath).size;
    return Math.round((bytes / 1024) * 10) / 10;
  } catch {
    return 0;
  }
}

export function compositeAlphaOverCheckerboard(
  rgba: Uint8Array,
  width: number,
  height: number,
  tileSize = 16
): Uint8Array {
  const out = new Uint8Array(rgba.length);
  for (let y = 0; y < height; y++) {
    const ty = Math.floor(y / tileSize);
    for (let x = 0; x < width; x++) {
      const tx = Math.floor(x / tileSize);
      const bg = (tx + ty) % 2 === 0 ? 44 : 70;
      const i = (y * width + x) * 4;
      const a = rgba[i + 3] / 255;
      const inv = 1 - a;
      out[i] = Math.round(rgba[i] * a + bg * inv);
      out[i + 1] = Math.round(rgba[i + 1] * a + bg * inv);
      out[i + 2] = Math.round(rgba[i + 2] * a + bg * inv);
      out[i + 3] = 255;
    }
  }
  return out;
}
