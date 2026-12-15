import { exportJournal } from '../../shared/exportJournal.mjs';
import { stageExport } from '../../shared/exportFile.mjs';
import { browserOptions, withRenderSlot, mode } from '../../shared/renderHost.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import {
  measureImageRgbaBufferMetrics,
  runImageCodeAudit,
  type LiveImagePixelMetrics,
} from './auditEngine.js';
import type { ImageStudioWebSocketBridge } from './bridge.js';
import {
  checkImageBinaries,
  encodeFinalStockImageWithSafetyFloor,
  encodeRgbaStillForAudit,
  encodeRgbaToImageFile,
  MAX_GEMINI_VISUAL_ITEMS,
  type ImageCropRect,
} from './ffmpegBuilder.js';
import {
  appendImageCatalogEntry,
  saveCatalogThumbnailBuffer,
} from './imageCatalog.js';
import {
  assertPathInsideDir,
  ensureImageOutputDirs,
  resolveImageOutputDirs,
} from './outputPaths.js';
import type {
  ImageAuditState,
  ImageExportQueueItem,
  ImageRenderJobState,
  ImageSceneRecord,
  ImageSessionStore,
  ImageSettings,
} from './sessionState.js';
import { ImageWakeLockManager } from './wakeLock.js';

export interface ImageInspectionShotSpec {
  label?: string;
  mode?: 'full' | 'zoom' | 'rect';
  cx?: number;
  cy?: number;
  zoom?: number;
  rect?: ImageCropRect;
  phase?: number;
  checkerboard?: boolean;
}

export interface ImageInspectionFileInfo {
  name: string;
  path: string;
  mode: 'full' | 'zoom' | 'rect';
  fileSizeKb: number;
  width: number;
  height: number;
}

export interface ImageRenderResult {
  ok: boolean;
  cancelled?: boolean;
  tier: 'draft' | 'final';
  tabId: string;
  jobId: string;
  outputPath?: string;
  outputUrl?: string;
  previewPath?: string;
  previewUrl?: string;
  files?: ImageInspectionFileInfo[];
  fileSizeKb?: number;
  elapsedSec?: number;
  metrics?: LiveImagePixelMetrics;
  audit?: ImageAuditState;
  error?: string;
}

interface ActiveRenderHandle {
  jobId: string;
  cancelled: boolean;
  cancel: () => Promise<void>;
}

interface InternalQueuedExportJob {
  item: ImageExportQueueItem;
  scene: ImageSceneRecord;
  settings: ImageSettings;
  customOutDir?: string;
  resolveWaiters: Array<(result: ImageRenderResult) => void>;
}

const DEFAULT_EDGE_WIN = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const DEFAULT_CHROME_WIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function resolveChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    DEFAULT_CHROME_WIN,
    DEFAULT_EDGE_WIN,
  ].filter((c): c is string => Boolean(c && c.trim()));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function slugifyTitle(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'VectorMotion_Image'
  );
}

function isManagedDraftFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.mp4') || lower.endsWith('.webp');
}

function clearManagedDraftFiles(draftsDir: string): void {
  try {
    for (const entry of fs.readdirSync(draftsDir)) {
      if (!isManagedDraftFilename(entry)) continue;
      const full = path.join(draftsDir, entry);
      assertPathInsideDir(draftsDir, full);
      try { fs.unlinkSync(full); } catch { /* ignore */ }
    }
  } catch {
    // ignore
  }
}

function enforceDraftsMaxItems(draftsDir: string, maxItems = MAX_GEMINI_VISUAL_ITEMS, keepNames?: Set<string>): number {
  try {
    const candidates = fs
      .readdirSync(draftsDir)
      .filter((name) => isManagedDraftFilename(name) && !name.startsWith('_tmp_'))
      .map((name) => {
        const full = path.join(draftsDir, name);
        return { name, full, mtimeMs: fs.statSync(full).mtimeMs };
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
        // ignore
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

function getFileSizeKb(filePath: string): number {
  try {
    return Math.round((fs.statSync(filePath).size / 1024) * 10) / 10;
  } catch {
    return 0;
  }
}

function compositeAlphaOverCheckerboard(rgba: Uint8Array, width: number, height: number, tileSize = 16): Uint8Array {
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

async function launchHeadlessBrowser(engine: '2d-canvas' | '3d-webgl'): Promise<Browser> {
  const executablePath = resolveChromiumExecutable();
  return chromium.launch({ ...browserOptions(engine), executablePath });
}

export function computeInspectionCropRect(params: {
  shot: ImageInspectionShotSpec;
  bufferWidth: number;
  bufferHeight: number;
  nativeWidth: number;
  nativeHeight: number;
}): ImageCropRect | undefined {
  const mode = params.shot.mode ?? 'full';
  if (mode === 'full') return undefined;

  if (mode === 'rect' && params.shot.rect) {
    const sx = params.bufferWidth / Math.max(1, params.nativeWidth);
    const sy = params.bufferHeight / Math.max(1, params.nativeHeight);
    const rx = Math.max(0, params.shot.rect.x * sx);
    const ry = Math.max(0, params.shot.rect.y * sy);
    const rw = Math.max(16, Math.min(params.bufferWidth - rx, params.shot.rect.width * sx));
    const rh = Math.max(16, Math.min(params.bufferHeight - ry, params.shot.rect.height * sy));
    return { x: rx, y: ry, width: rw, height: rh };
  }

  // mode === 'zoom' (normalized center + zoom factor)
  const zoom = Math.max(1.25, Math.min(10, Number(params.shot.zoom ?? 3)));
  const cx = Math.max(0, Math.min(1, Number(params.shot.cx ?? 0.5)));
  const cy = Math.max(0, Math.min(1, Number(params.shot.cy ?? 0.5)));
  const cropW = Math.max(32, Math.round(params.bufferWidth / zoom));
  const cropH = Math.max(32, Math.round(params.bufferHeight / zoom));
  const x = Math.max(0, Math.min(params.bufferWidth - cropW, Math.round(cx * params.bufferWidth - cropW * 0.5)));
  const y = Math.max(0, Math.min(params.bufferHeight - cropH, Math.round(cy * params.bufferHeight - cropH * 0.5)));
  return { x, y, width: cropW, height: cropH };
}

/**
 * Matches FFmpeg's `scale='min(maxW,iw)':-2:flags=lanczos` output dimensions exactly.
 */
export function computePreviewOutputDimensions(
  sourceWidth: number,
  sourceHeight: number,
  previewMaxWidth = 1280
): { width: number; height: number } {
  const sw = Math.max(2, Math.round(sourceWidth));
  const sh = Math.max(2, Math.round(sourceHeight));
  if (sw <= previewMaxWidth) {
    return {
      width: sw,
      height: Math.max(2, Math.round(sh / 2) * 2),
    };
  }
  const scale = previewMaxWidth / sw;
  const outW = previewMaxWidth;
  const outH = Math.max(2, Math.round((sh * scale) / 2) * 2);
  return { width: outW, height: outH };
}

/**
 * Reads exact pixel width & height directly from a saved JPEG file's SOF header.
 * Zero external dependencies; returns null if unreadable or non-JPEG.
 */
export function readJpegDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      // Standalone markers without length
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += segLen;
    }
    return null;
  } catch {
    return null;
  }
}

function computeDraftDimensions(width: number, height: number, maxDim = 1280): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxDim) {
    return { width: Math.max(2, width - (width % 2)), height: Math.max(2, height - (height % 2)) };
  }
  const scale = maxDim / longest;
  const w = Math.max(2, Math.round(width * scale / 2) * 2);
  const h = Math.max(2, Math.round(height * scale / 2) * 2);
  return { width: w, height: h };
}

export type DraftRenderExecutor = (params: {
  tabId: string;
  scene: ImageSceneRecord;
  settings: ImageSettings;
  clearFolder?: boolean;
  phases?: number[];
  shots?: ImageInspectionShotSpec[];
}) => Promise<ImageRenderResult>;

export class ImageRenderPipeline {
  private sessionStore: ImageSessionStore;
  private bridge: ImageStudioWebSocketBridge;
  private httpPort: number;
  private activeDraftHandle: ActiveRenderHandle | null = null;
  private activeFinalHandle: ActiveRenderHandle | null = null;
  private inspectionQueueTail: Promise<void> = Promise.resolve();
  private pendingInspectionCount = 0;
  private draftExecutorOverride?: DraftRenderExecutor;
  private finalQueue: InternalQueuedExportJob[] = [];
  private isProcessingQueue = false;
  readonly wakeLock = new ImageWakeLockManager();

  constructor(
    sessionStore: ImageSessionStore,
    bridge: ImageStudioWebSocketBridge,
    httpPort = Number(process.env.IMAGE_MCP_HTTP_PORT || 4130),
    options?: { draftExecutorOverride?: DraftRenderExecutor }
  ) {
    this.sessionStore = sessionStore;
    this.bridge = bridge;
    this.httpPort = httpPort;
    this.draftExecutorOverride = options?.draftExecutorOverride;
  }

  hasPendingInspections(): boolean {
    return this.pendingInspectionCount > 0;
  }

  private getRunnerUrl(): string {
    const base = (process.env.IMAGE_STUDIO_UI_URL || process.env.VM_UI_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    return `${base}/?renderImageRunner=1`;
  }

  private buildArtifactUrl(bucket: 'drafts' | 'exports', fileName: string): string {
    return `http://127.0.0.1:${this.httpPort}/artifacts/${bucket}/${encodeURIComponent(fileName)}?v=${Date.now()}`;
  }

  private journal?: ReturnType<typeof exportJournal<InternalQueuedExportJob>>;

  enableRecovery(): void {
    if (this.journal) return;
    this.journal = exportJournal<InternalQueuedExportJob>(resolveImageOutputDirs({overrideRoot:this.sessionStore.overrideOutputRoot}).rootDir, 'image');
    const interrupted = this.journal.read();
    if (!interrupted.length) return;
    this.finalQueue.push(...interrupted);
    this.syncQueueSnapshot();
    void this.processQueueLoop();
  }

  retryExport(jobId: string): boolean {
    const job = this.finalQueue.find(q => q.item.jobId === jobId && q.item.status === 'error');
    if (!job) return false;
    // The project may have changed or closed. Retry its immutable snapshot independently.
    job.item = { ...job.item, jobId: 'retry_' + crypto.randomBytes(8).toString('hex'), tabId: 'retry_' + crypto.randomBytes(8).toString('hex'),
      status: 'queued', elapsedSec: 0, error: undefined, };
    this.syncQueueSnapshot();
    void this.processQueueLoop();
    return true;
  }

  private syncQueueSnapshot(): void {
    this.journal?.save(this.finalQueue);
    this.sessionStore.setExportQueue(this.finalQueue.map((q) => ({ ...q.item })));
    this.sessionStore.setWakeLockActive(this.wakeLock.isActive());
    this.bridge.broadcastStateSync();
  }

  async cancelActiveRender(options?: { jobId?: string; tier?: 'draft' | 'final' }): Promise<{ cancelled: boolean; message: string }> {
    if (options?.jobId) {
      const targetIdx = this.finalQueue.findIndex((q) => q.item.jobId === options.jobId);
      if (targetIdx >= 0) {
        const job = this.finalQueue[targetIdx];
        if (job.item.status === 'queued') {
          job.item.status = 'cancelled';
          if (this.sessionStore.listTabs().some(tab => tab.tabId === job.item.tabId)) {
            this.sessionStore.setTabStatus('ready', job.item.tabId);
            this.sessionStore.updateRenderJob({ status: 'cancelled', message: 'Removed from export queue.' }, job.item.tabId);
          }
          for (const resFn of job.resolveWaiters) {
            resFn({ ok: false, cancelled: true, tier: 'final', tabId: job.item.tabId, jobId: job.item.jobId, error: 'Cancelled.' });
          }
          job.resolveWaiters = [];
          this.syncQueueSnapshot();
          return { cancelled: true, message: `Cancelled queued image export ${options.jobId}.` };
        }
        if (this.activeFinalHandle?.jobId === options.jobId) {
          this.activeFinalHandle.cancelled = true;
          await this.activeFinalHandle.cancel();
          return { cancelled: true, message: `Cancelling active image export ${options.jobId}.` };
        }
      }
    }

    let cancelledAny = false;
    if (options?.tier !== 'final' && this.activeDraftHandle) {
      this.activeDraftHandle.cancelled = true;
      await this.activeDraftHandle.cancel();
      cancelledAny = true;
    }
    if (options?.tier !== 'draft') {
      for (const job of this.finalQueue) {
        if (job.item.status === 'queued') {
          job.item.status = 'cancelled';
          if (this.sessionStore.listTabs().some(tab => tab.tabId === job.item.tabId)) {
            this.sessionStore.setTabStatus('ready', job.item.tabId);
          }
          for (const resFn of job.resolveWaiters) {
            resFn({ ok: false, cancelled: true, tier: 'final', tabId: job.item.tabId, jobId: job.item.jobId, error: 'Queue cancelled.' });
          }
          job.resolveWaiters = [];
          cancelledAny = true;
        }
      }
      if (this.activeFinalHandle) {
        this.activeFinalHandle.cancelled = true;
        await this.activeFinalHandle.cancel();
        cancelledAny = true;
      }
    }
    if (cancelledAny) {
      this.syncQueueSnapshot();
      return { cancelled: true, message: 'Active render/queue cancelled.' };
    }
    return { cancelled: false, message: 'No active render or queued export to cancel.' };
  }

  async renderPreviewAndAudit(options?: {
    tabId?: string;
    clearFolder?: boolean;
    phases?: number[];
    shots?: ImageInspectionShotSpec[];
  }): Promise<ImageRenderResult> {
    this.pendingInspectionCount++;
    const previous = this.inspectionQueueTail;
    let releaseQueue!: () => void;
    this.inspectionQueueTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      const tab = this.sessionStore.getTab(options?.tabId);
      if (!tab.scene) {
        return {
          ok: false,
          tier: 'draft',
          tabId: tab.tabId,
          jobId: '',
          error: 'No scene loaded in the active Image Studio tab.',
        };
      }
      if (this.draftExecutorOverride) {
        return await this.draftExecutorOverride({
          tabId: tab.tabId,
          scene: tab.scene,
          settings: tab.settings,
          clearFolder: options?.clearFolder,
          phases: options?.phases,
          shots: options?.shots,
        });
      }
      return await this.executeSingleRender('draft', tab.tabId, tab.scene, tab.settings, undefined, {
        clearFolder: options?.clearFolder,
        phases: options?.phases,
        shots: options?.shots,
      });
    } finally {
      this.pendingInspectionCount = Math.max(0, this.pendingInspectionCount - 1);
      releaseQueue();
    }
  }

  enqueueFinalExport(options?: {
    tabId?: string;
    settingsPatch?: Partial<ImageSettings>;
    outputDir?: string;
  }): { jobId: string; tabId: string; queuePosition: number; promise: Promise<ImageRenderResult> } {
    const tab = this.sessionStore.getTab(options?.tabId);
    if (!tab.scene) {
      throw new Error(`Image tab "${tab.tabId}" has no scene to export.`);
    }
    if (options?.settingsPatch) {
      this.sessionStore.updateSettings(options.settingsPatch, tab.tabId);
    }
    const freshTab = this.sessionStore.getTab(tab.tabId);
    const jobId = `img_export_${crypto.randomBytes(4).toString('hex')}`;
    const item: ImageExportQueueItem = {
      jobId,
      tabId: freshTab.tabId,
      title: freshTab.scene!.title,
      status: 'queued',
      width: freshTab.settings.width,
      height: freshTab.settings.height,
      format: freshTab.settings.format,
      backgroundMode: freshTab.settings.backgroundMode,
      elapsedSec: 0,
    };

    const existingActiveOrQueued = this.finalQueue.find(
      (q) => q.item.tabId === freshTab.tabId && (q.item.status === 'queued' || q.item.status === 'rendering')
    );
    if (existingActiveOrQueued) {
      return {
        jobId: existingActiveOrQueued.item.jobId,
        tabId: freshTab.tabId,
        queuePosition: this.finalQueue.filter((q) => q.item.status === 'queued').length,
        promise: new Promise<ImageRenderResult>((resolve) => {
          existingActiveOrQueued.resolveWaiters.push(resolve);
        }),
      };
    }

    let resolveFn!: (r: ImageRenderResult) => void;
    const promise = new Promise<ImageRenderResult>((resolve) => { resolveFn = resolve; });
    this.finalQueue.push({
      item,
      scene: { ...freshTab.scene! },
      settings: { ...freshTab.settings },
      customOutDir: options?.outputDir,
      resolveWaiters: [resolveFn],
    });
    this.sessionStore.setTabStatus('queued', freshTab.tabId);
    this.sessionStore.updateRenderJob({ status: 'rendering', tier: 'final', jobId, message: 'Queued for high-res export' }, freshTab.tabId);
    this.syncQueueSnapshot();
    void this.processQueueLoop();

    const pos = this.finalQueue.filter((q) => q.item.status === 'queued' || q.item.status === 'rendering').length;
    return { jobId, tabId: freshTab.tabId, queuePosition: pos, promise };
  }

  enqueueReadyTabsExport(options?: { outputDir?: string; onlyReady?: boolean }): Array<{ jobId: string; tabId: string; title: string }> {
    const readyTabs = this.sessionStore.listTabs().filter((t) => t.status === 'ready' && t.hasScene && (!options?.onlyReady || t.auditStatus === 'pass'));
    const targets = readyTabs.length > 0 ? readyTabs : options?.onlyReady ? [] : [this.sessionStore.getTab()];
    const started: Array<{ jobId: string; tabId: string; title: string }> = [];
    for (const t of targets) {
      if (!t || !('tabId' in t)) continue;
      const queued = this.enqueueFinalExport({ tabId: t.tabId, outputDir: options?.outputDir });
      started.push({ jobId: queued.jobId, tabId: t.tabId, title: t.title });
    }
    return started;
  }

  // Called only in the detached process, with no editor or MCP transport attached.
  runWorkerJob(job: InternalQueuedExportJob): Promise<ImageRenderResult> {
    return this.executeSingleRender('final',job.item.tabId,job.scene,job.settings,job.item.jobId,undefined,job);
  }

  private async followWorker(job: InternalQueuedExportJob): Promise<ImageRenderResult> {
    const journal = this.journal!;
    const id = job.item.jobId;
    const tabId = job.item.tabId;
    this.activeFinalHandle = {
      jobId: id, cancelled: false,
      cancel: async () => journal.worker.command(id,'cancel'),
    };
    try {
      const result = await journal.monitor<ImageRenderResult>(job.item, progress => {
        
        this.syncQueueSnapshot();
      });
      if (result.ok && result.outputPath) {
        
        try {
          this.sessionStore.setArtifacts({ finalOutputPath: result.outputPath,
            finalOutputUrl: result.outputUrl ?? null, renderedAt:new Date().toISOString() }, tabId);
        } catch { /* tab closed */ }
      }
      return result;
    } finally { this.activeFinalHandle = null; }
  }

  private async processQueueLoop(): Promise<void> {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;
    try {
      while (true) {
        const nextJob = this.finalQueue.find((q) => q.item.status === 'queued');
        if (!nextJob) break;
        nextJob.item.status = 'rendering';
        try { this.sessionStore.setTabStatus('rendering', nextJob.item.tabId); } catch { /* ignore */ }
        this.wakeLock.acquire(nextJob.item.jobId);
        this.syncQueueSnapshot();

        let result: ImageRenderResult;
        try {
          result = this.journal ? await this.followWorker(nextJob) : await this.runWorkerJob(nextJob);
        } catch (err) {
          result = {
            ok: false,
            tier: 'final',
            tabId: nextJob.item.tabId,
            jobId: nextJob.item.jobId,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          this.wakeLock.release(nextJob.item.jobId);
        }

        if (this.journal) {
          try {
            this.sessionStore.updateRenderJob({
              status: result.ok ? 'complete' : result.cancelled ? 'cancelled' : 'error',
              tier:'final', jobId:nextJob.item.jobId, error:result.error, elapsedSec:result.elapsedSec ?? 0,
              message:result.ok ? 'Export complete' : result.error || 'Cancelled',
            }, nextJob.item.tabId);
          } catch { /* tab closed */ }
        }
        if (result.ok) {
          nextJob.item.status = 'complete';
          nextJob.item.elapsedSec = result.elapsedSec ?? nextJob.item.elapsedSec;
          nextJob.item.outputPath = result.outputPath ?? null;
          nextJob.item.outputUrl = result.outputUrl ?? null;
          try { this.sessionStore.setTabStatus('in_progress', nextJob.item.tabId); } catch { /* ignore */ }
        } else if (result.cancelled) {
          nextJob.item.status = 'cancelled';
          try { this.sessionStore.setTabStatus('ready', nextJob.item.tabId); } catch { /* ignore */ }
        } else {
          nextJob.item.status = 'error';
          nextJob.item.error = result.error;
          try { this.sessionStore.setTabStatus('in_progress', nextJob.item.tabId); } catch { /* ignore */ }
        }

        for (const r of nextJob.resolveWaiters) r(result);
        nextJob.resolveWaiters = [];
        this.syncQueueSnapshot();
      }
    } finally {
      this.isProcessingQueue = false;
      this.sessionStore.setWakeLockActive(this.wakeLock.isActive());
      this.bridge.broadcastStateSync();
    }
  }

  private async captureSingleFrameBuffer(params: {
    scene: ImageSceneRecord;
    width: number;
    height: number;
    backgroundMode: ImageSettings['backgroundMode'];
    phase: number;
    handle: ActiveRenderHandle;
    priority?: 'normal' | 'fast-lane';
  }): Promise<Uint8Array> {
    const expectedBytes = params.width * params.height * 4;
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: expectedBytes });
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve());
      wss.once('error', reject);
    });
    const addr = wss.address();
    const wsPort = typeof addr === 'object' && addr ? addr.port : 0;

    let capturedBuffer: Uint8Array | null = null;
    let activeSocket: WebSocket | null = null;
    let frameDoneResolve!: () => void;
    let frameDoneReject!: (err: Error) => void;
    const frameDonePromise = new Promise<void>((resolve, reject) => {
      frameDoneResolve = resolve;
      frameDoneReject = reject;
    });

    // Socket errors may arrive before Playwright finishes evaluating the scene.
    void frameDonePromise.catch(() => {});
    wss.on('connection', (ws) => {
      if (activeSocket) { ws.terminate(); return; }
      ws.once('close', () => {
        if (!capturedBuffer) frameDoneReject(new Error('Image stream closed before receiving pixels.'));
      });
      activeSocket = ws;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (buf.byteLength === expectedBytes) {
          capturedBuffer = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          frameDoneResolve();
        } else {
          frameDoneReject(new Error(`Pixel size mismatch: got ${buf.byteLength} expected ${expectedBytes}`));
        }
      });
      ws.once('error', (err) => frameDoneReject(err instanceof Error ? err : new Error(String(err))));
    });

    let browser: Browser | null = null;
    let page: Page | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    params.handle.cancel = async () => {
      frameDoneReject(new Error('Image render cancelled.'));
      await browser?.close().catch(() => {});
    };
    try {
      browser = await withRenderSlot(
        'image',
        params.scene.engine,
        () => launchHeadlessBrowser(params.scene.engine),
        () => params.handle.cancelled,
        { priority: params.priority ?? 'normal' }
      );
      const context = await browser.newContext({ viewport: { width: params.width, height: params.height }, deviceScaleFactor: 1 });
      page = await context.newPage();
      page.on('crash', () => console.error('[render] Chromium page crashed', new Date().toISOString()));

      await page.goto(this.getRunnerUrl(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForFunction(() => '__vmImageRenderAndStream' in window, null, {timeout:30_000});
      const render = page.evaluate(async (cfg) => {
        const win = window as unknown as {
          __vmImageRenderAndStream: (cfg: Record<string, unknown>) => Promise<void>;
        };
        if (typeof win.__vmImageRenderAndStream !== 'function') {
          throw new Error('Image runner unavailable. Verify VM_UI_URL and restart the studio.');
        }
        await win.__vmImageRenderAndStream(cfg);
      }, {
        code: params.scene.code,
        engine: params.scene.engine,
        width: params.width,
        height: params.height,
        backgroundMode: params.backgroundMode,
        phase: params.phase,
        wsUrl: `ws://127.0.0.1:${wsPort}`,
      });

      await Promise.race([
        Promise.all([render, frameDonePromise]),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`Image frame capture timed out (${params.width}x${params.height})`)), 120_000);
        }),
      ]);

      if (!capturedBuffer) throw new Error('No pixel buffer received from headless runner.');
      return capturedBuffer;
    } finally {
      clearTimeout(timer);
      params.handle.cancel = async () => {};
      const sock = activeSocket as WebSocket | null;
      if (sock) { try { sock.close(); } catch { /* ignore */ } }
      try { wss.close(); } catch { /* ignore */ }
      if (page) { try { await page.close(); } catch { /* ignore */ } }
      if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    }
  }

  private async executeSingleRender(
    tier: 'draft' | 'final',
    tabId: string,
    scene: ImageSceneRecord,
    settings: ImageSettings,
    preassignedJobId?: string,
    draftOpts?: { clearFolder?: boolean; phases?: number[]; shots?: ImageInspectionShotSpec[] },
    queueJob?: InternalQueuedExportJob
  ): Promise<ImageRenderResult> {
    const startMs = Date.now();
    const isDraft = tier === 'draft';
    const jobId = preassignedJobId || `img_${tier}_${crypto.randomBytes(4).toString('hex')}`;
    const dirs = ensureImageOutputDirs(resolveImageOutputDirs({overrideRoot:this.sessionStore.overrideOutputRoot}));
    const bins = await checkImageBinaries();
    if (!bins.ffmpegFound || !bins.ffmpegPath) {
      return {
        ok: false,
        tier,
        tabId,
        jobId,
        error: 'FFmpeg binary not found. Set FFMPEG_PATH or install FFmpeg to encode high-res JPG/PNG files.',
      };
    }

    const handle: ActiveRenderHandle = {
      jobId,
      cancelled: false,
      cancel: async () => {},
    };
    if (isDraft) this.activeDraftHandle = handle;
    else this.activeFinalHandle = handle;

    const updateTabJob = (patch: Partial<ImageRenderJobState>) => {
      try { this.sessionStore.updateRenderJob(patch, tabId); } catch { /* tab may close */ }
    };

    updateTabJob({
      status: isDraft ? 'drafting' : 'rendering',
      tier,
      jobId,
      elapsedSec: 0,
      message: isDraft ? 'Capturing inspection preview...' : `Rendering ${settings.width}×${settings.height} ${settings.format.toUpperCase()}...`,
      error: undefined,
    });

    try {
      const slug = slugifyTitle(scene.title);
      if (isDraft) {
        if (draftOpts?.clearFolder !== false) {
          clearManagedDraftFiles(dirs.draftsDir);
        }

        const requestedShots: ImageInspectionShotSpec[] =
          Array.isArray(draftOpts?.shots) && draftOpts.shots.length > 0
            ? draftOpts.shots.slice(0, MAX_GEMINI_VISUAL_ITEMS)
            : Array.isArray(draftOpts?.phases) && draftOpts.phases.length > 0
              ? draftOpts.phases.slice(0, MAX_GEMINI_VISUAL_ITEMS).map((p, i) => ({
                  label: `variant_${i + 1}`,
                  mode: 'full' as const,
                  phase: p,
                }))
              : [{ label: 'full_overview', mode: 'full' as const, phase: settings.seedPhase }];

        const maxZoomFactor = requestedShots.reduce((acc, s) => {
          const mode = s.mode ?? 'full';
          if (mode === 'zoom') {
            return Math.max(acc, Math.max(1.25, Math.min(10, Number(s.zoom ?? 3))));
          }
          if (mode === 'rect' && s.rect) {
            return Math.max(
              acc,
              settings.width / Math.max(16, s.rect.width),
              settings.height / Math.max(16, s.rect.height)
            );
          }
          return acc;
        }, 1);
        const nativeLongEdge = Math.max(settings.width, settings.height);
        const captureMaxDim =
          maxZoomFactor > 1
            ? Math.min(nativeLongEdge, Math.max(3840, Math.round(1280 * maxZoomFactor)))
            : 1280;
        const draftDims = computeDraftDimensions(settings.width, settings.height, captureMaxDim);

        const files: ImageInspectionFileInfo[] = [];
        const keepNames = new Set<string>();
        const cachedRawByPhase = new Map<string, Uint8Array>();
        let lastMetrics: LiveImagePixelMetrics | undefined;
        let firstPreviewPath = '';
        let firstPreviewUrl = '';

        for (let idx = 0; idx < requestedShots.length; idx++) {
          if (handle.cancelled) throw new Error('Inspection cancelled');
          const shot = requestedShots[idx];
          const shotMode = shot.mode ?? 'full';
          const phase = typeof shot.phase === 'number' && Number.isFinite(shot.phase) ? shot.phase : settings.seedPhase;
          const phaseKey = phase.toFixed(4);

          let rgba = cachedRawByPhase.get(phaseKey);
          if (!rgba) {
            rgba = await this.captureSingleFrameBuffer({
              scene,
              width: draftDims.width,
              height: draftDims.height,
              backgroundMode: settings.backgroundMode,
              phase,
              handle,
              priority: 'fast-lane',
            });
            cachedRawByPhase.set(phaseKey, rgba);
            if (!lastMetrics) {
              lastMetrics = measureImageRgbaBufferMetrics(rgba, draftDims.width, draftDims.height);
            }
          }

          const useChecker =
            shot.checkerboard !== undefined ? shot.checkerboard : settings.backgroundMode === 'transparent';
          const previewBytes = useChecker
            ? compositeAlphaOverCheckerboard(rgba, draftDims.width, draftDims.height)
            : rgba;

          const cropRect = computeInspectionCropRect({
            shot,
            bufferWidth: draftDims.width,
            bufferHeight: draftDims.height,
            nativeWidth: settings.width,
            nativeHeight: settings.height,
          });

          const multiTabs = this.sessionStore.listTabs().length > 1;
          const tabPrefix = multiTabs ? `${tabId}_` : '';
          const idxStr = String(idx + 1).padStart(2, '0');
          const shotSlug = slugifyTitle(shot.label || (shotMode === 'full' ? slug : `${shotMode}_${idx + 1}`));
          const fileName =
            requestedShots.length === 1 && !draftOpts?.shots?.length
              ? `${tabPrefix}${slug}_preview.jpg`
              : `${tabPrefix}${idxStr}_${shotSlug}.jpg`;
          const outPath = path.join(dirs.draftsDir, fileName);
          assertPathInsideDir(dirs.draftsDir, outPath);

          await encodeRgbaToImageFile(bins.ffmpegPath, previewBytes, {
            width: draftDims.width,
            height: draftDims.height,
            format: 'jpg-preview',
            outPath,
            previewMaxWidth: 1280,
            cropRect,
          });

          if (idx === 0) {
            firstPreviewPath = outPath;
            firstPreviewUrl = this.buildArtifactUrl('drafts', fileName);
            const tmpThumb = path.join(dirs.rootDir, `_tmp_thumb_${crypto.randomBytes(3).toString('hex')}.jpg`);
            await encodeRgbaToImageFile(bins.ffmpegPath, previewBytes, {
              width: draftDims.width,
              height: draftDims.height,
              format: 'jpg-preview',
              outPath: tmpThumb,
              previewMaxWidth: 640,
            });
            if (fs.existsSync(tmpThumb)) {
              saveCatalogThumbnailBuffer(scene.sceneId, fs.readFileSync(tmpThumb), this.sessionStore.overrideOutputRoot);
              try { fs.unlinkSync(tmpThumb); } catch { /* ignore */ }
            }
          }

          keepNames.add(fileName);
          const srcW = cropRect ? Math.max(16, Math.min(draftDims.width, Math.round(cropRect.width))) : draftDims.width;
          const srcH = cropRect ? Math.max(16, Math.min(draftDims.height, Math.round(cropRect.height))) : draftDims.height;
          const measuredDims = readJpegDimensions(outPath) ?? computePreviewOutputDimensions(srcW, srcH, 1280);
          files.push({
            name: fileName,
            path: outPath,
            mode: shotMode,
            fileSizeKb: getFileSizeKb(outPath),
            width: measuredDims.width,
            height: measuredDims.height,
          });
        }

        enforceDraftsMaxItems(dirs.draftsDir, MAX_GEMINI_VISUAL_ITEMS, keepNames);

        const audit = runImageCodeAudit(scene, settings, lastMetrics);
        try {
          this.sessionStore.setAudit(audit, tabId);
          this.sessionStore.setArtifacts({
            previewImagePath: firstPreviewPath || null,
            previewImageUrl: firstPreviewUrl || null,
          }, tabId);
        } catch { /* ignore */ }

        const elapsedSec = Math.round(((Date.now() - startMs) / 1000) * 10) / 10;
        updateTabJob({ status: 'complete', tier: 'draft', jobId, elapsedSec, message: `Preview ready (${files.length} file${files.length === 1 ? '' : 's'}).` });

        return {
          ok: true,
          tier: 'draft',
          tabId,
          jobId,
          previewPath: firstPreviewPath,
          previewUrl: firstPreviewUrl,
          files,
          fileSizeKb: files[0]?.fileSizeKb,
          elapsedSec,
          metrics: lastMetrics,
          audit,
        };
      }

      // FINAL NATIVE HIGH-RES EXPORT (6K–10K JPG/PNG)
      const rgba = await this.captureSingleFrameBuffer({
        scene,
        width: settings.width,
        height: settings.height,
        backgroundMode: settings.backgroundMode,
        phase: settings.seedPhase,
        handle,
      });

      if (handle.cancelled) throw new Error('Image export cancelled');
      const metrics = measureImageRgbaBufferMetrics(rgba, settings.width, settings.height);
      const audit = runImageCodeAudit(scene, settings, metrics);
      try { this.sessionStore.setAudit(audit, tabId); } catch { /* ignore */ }

      const outDir = queueJob?.customOutDir ? path.resolve(queueJob.customOutDir) : dirs.exportsDir;
      fs.mkdirSync(outDir, { recursive: true });
      const ext = settings.backgroundMode === 'transparent' ? 'png' : settings.format;
      const outName = `${slug}_${settings.width}x${settings.height}.${ext}`;
      const outPath = path.join(outDir, outName);

      const staged = stageExport(outPath);
      try {
        await encodeFinalStockImageWithSafetyFloor(bins.ffmpegPath, rgba, {
          width: settings.width,
          height: settings.height,
          format: ext,
          backgroundMode: settings.backgroundMode,
          outPath: staged.path,
        });
        if (handle.cancelled) throw new Error('Image export cancelled');
        staged.publish();
      } finally {
        await staged.discard();
      }

      // Also save catalog thumbnail
      const previewBytes =
        settings.backgroundMode === 'transparent'
          ? compositeAlphaOverCheckerboard(rgba, settings.width, settings.height, 48)
          : rgba;
      const tmpThumb = path.join(dirs.rootDir, `_tmp_thumb_${crypto.randomBytes(3).toString('hex')}.jpg`);
      await encodeRgbaStillForAudit(bins.ffmpegPath, previewBytes, settings.width, settings.height, tmpThumb);
      let thumbFile: string | undefined;
      if (fs.existsSync(tmpThumb)) {
        thumbFile = saveCatalogThumbnailBuffer(scene.sceneId, fs.readFileSync(tmpThumb), this.sessionStore.overrideOutputRoot) ?? undefined;
        try { fs.unlinkSync(tmpThumb); } catch { /* ignore */ }
      }

      appendImageCatalogEntry({
        id: scene.sceneId,
        title: scene.title,
        engine: scene.engine,
        niche: scene.niche,
        summary: scene.description,
        tags: scene.tags,
        preset: settings.preset,
        width: settings.width,
        height: settings.height,
        backgroundMode: settings.backgroundMode,
        format: ext,
        seedPhase: settings.seedPhase,
        exportFilename: outName,
        thumbnailFilename: thumbFile,
        status: 'exported',
        code: scene.code,
      }, this.sessionStore.overrideOutputRoot);

      const elapsedSec = Math.round(((Date.now() - startMs) / 1000) * 10) / 10;
      const outUrl =
        path.resolve(outDir) === path.resolve(dirs.exportsDir)
          ? this.buildArtifactUrl('exports', outName)
          : undefined;
      try {
        this.sessionStore.setArtifacts({ finalOutputPath: outPath, finalOutputUrl: outUrl ?? null, renderedAt: new Date().toISOString() }, tabId);
      } catch { /* ignore */ }
      updateTabJob({ status: 'complete', tier: 'final', jobId, elapsedSec, message: `Exported ${outName}` });

      return {
        ok: true,
        tier: 'final',
        tabId,
        jobId,
        outputPath: outPath,
        outputUrl: outUrl,
        fileSizeKb: getFileSizeKb(outPath),
        elapsedSec,
        metrics,
        audit,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (handle.cancelled) {
        updateTabJob({ status: 'cancelled', tier, jobId, message: 'Render cancelled.' });
        return { ok: false, cancelled: true, tier, tabId, jobId, error: 'Render cancelled.' };
      }
      updateTabJob({ status: 'error', tier, jobId, error: msg, message: msg });
      return { ok: false, tier, tabId, jobId, error: msg };
    } finally {
      if (isDraft && this.activeDraftHandle?.jobId === jobId) this.activeDraftHandle = null;
      if (!isDraft && this.activeFinalHandle?.jobId === jobId) this.activeFinalHandle = null;
    }
  }
}
