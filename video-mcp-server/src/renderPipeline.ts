import { exportJournal } from '../../shared/exportJournal.mjs';
import { stageExport } from '../../shared/exportFile.mjs';
import {
  acquireYieldableRenderSlot,
  browserOptions,
  mode,
  withRenderSlot,
  type YieldableRenderSlot,
} from '../../shared/renderHost.mjs';
import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import {
  auditFramePurityAndFraming,
  auditLoopContinuity,
  auditMotionActivity,
  auditSceneSource,
  combineVideoAuditReport,
  type PixelFrameSample,
} from './auditEngine.js';
import type { VideoStudioWebSocketBridge } from './bridge.js';
import {
  CancellableFifoLock,
  cleanStaleDraftFiles,
  compositeAlphaOverCheckerboard,
  enforceDraftsMaxItems,
  formatTimestampTag,
  getFileSizeKb,
  makeShortTabPrefix,
  sanitizeFileSlug,
} from './draftQueueUtils.js';
import {
  auditDeliverableStats,
  buildContactSheetArgs,
  buildFfmpegEncodeArgs,
  buildRgbaStillJpgArgs,
  buildSeamCompareArgs,
  computeInspectionPlan,
  MAX_GEMINI_VISUAL_ITEMS,
  probeVideoFile,
  resolveFfmpegBinary,
  type VideoProbeStats,
} from './ffmpegBuilder.js';
import {
  assertPathInsideDir,
  ensureVideoOutputDirs,
  openVideoOutputFolderInOS,
  scheduleWindowsShotsReady,
} from './outputPaths.js';
import type {
  VideoAuditState,
  VideoRenderQueueItem,
  VideoSceneRecord,
  VideoSessionStore,
  VideoSettings,
} from './sessionState.js';
import {
  appendVideoCatalogEntry,
  saveCatalogThumbnailBuffer,
  type VideoCatalogEntry,
} from './videoCatalog.js';
import { WindowsWakeLockController } from './wakeLock.js';

const execFileAsync = promisify(execFile);

interface VmRunnerWindow {
  __vmRunnerReady?: boolean;
  __vmRenderInit?: (cfg: Record<string, unknown>) => Promise<{
    ok: boolean;
    glRenderer?: string;
    usesWebGL2Pbo?: boolean;
    error?: string;
  }>;
  __vmRenderStreamAll?: (cfg: {
    wsIngestUrl: string;
    totalFrames: number;
    frameTimeoutMs?: number;
  }) => Promise<{ ok: boolean; framesSent: number; error?: string }>;
  __vmCaptureAuditSamples?: (req: {
    frameIndices: number[];
    totalFrames: number;
  }) => Promise<{
    ok: boolean;
    samples: Array<{ frameIndex: number; width: number; height: number; rgbaBase64: string }>;
    error?: string;
  }>;
  __vmRenderAbort?: () => void;
  __vmRenderSetPaused?: (paused: boolean) => void;
  __vmRenderDispose?: () => void;
}

const DRAFT_FPS = 24;
const AUDIT_WIDTH = 320;
const AUDIT_HEIGHT = 180;
const MAX_INGEST_PAYLOAD_BYTES = 64 * 1024 * 1024;
const INSPECTION_STILL_WIDTH = 1280;
const INSPECTION_STILL_HEIGHT = 720;

export type DraftResolutionPreset = '360p' | '480p' | '720p';

function resolveDraftDimensions(
  preset: DraftResolutionPreset = '480p',
  aspectRatio: '16:9' | '9:16' = '16:9'
): { width: number; height: number } {
  const pair =
    preset === '360p'
      ? { long: 640, short: 360 }
      : preset === '720p'
        ? { long: 1280, short: 720 }
        : { long: 854, short: 480 };
  return aspectRatio === '9:16'
    ? { width: pair.short, height: pair.long }
    : { width: pair.long, height: pair.short };
}

interface ActiveRenderHandle {
  jobId: string;
  cancelled: boolean;
  paused: boolean;
  pause: () => void;
  resume: () => void;
  cancel: () => Promise<void>;
}

interface QueuedFinalJobInternal {
  item: VideoRenderQueueItem;
  scene: VideoSceneRecord;
  settings: VideoSettings;
  resolveWaiters: Array<(res: VideoRenderResult) => void>;
}

export interface VideoRenderResult {
  ok: boolean;
  cancelled?: boolean;
  tier: 'draft' | 'final';
  tabId?: string;
  jobId?: string;
  outputPath?: string;
  outputUrl?: string;
  contactSheetPath?: string;
  contactSheetUrl?: string;
  framesRendered?: number;
  totalFrames?: number;
  elapsedSec?: number;
  probeStats?: VideoProbeStats;
  audit?: VideoAuditState;
  catalogEntry?: VideoCatalogEntry;
  error?: string;
}

export interface VideoAuditRunResult {
  ok: boolean;
  tabId?: string;
  pixelProbeUsed: boolean;
  pixelProbeNote?: string;
  audit: VideoAuditState;
}

export interface VideoInspectionFileItem {
  index: number;
  filename: string;
  fullPath: string;
  url: string;
  kind: 'draft-video' | 'contact-sheet' | 'seam-compare' | 'keyframe';
  label: string;
  fileSizeKb: number;
  frameIndex?: number;
  percent?: number;
}

export interface VideoInspectionPackageOptions {
  tabId?: string;
  draftResolution?: DraftResolutionPreset;
  includeDraftVideo?: boolean;
  includeContactSheet?: boolean;
  includeSeamCompare?: boolean;
  keyframePercents?: number[];
  keyframeFrames?: number[];
  clearFolder?: boolean;
  openDraftsFolder?: boolean;
  purpose?: string;
}

export interface VideoInspectionPackageResult {
  ok: boolean;
  tabId?: string;
  folderPath: string;
  clearedPreviousFiles: boolean;
  totalItems: number;
  totalSizeKb: number;
  maxItems: number;
  truncatedKeyframes: number;
  files: VideoInspectionFileItem[];
  draftMp4Path: string | null;
  contactSheetPath: string | null;
  seamComparePath: string | null;
  explorerOpened: boolean;
  reusedExplorerWindow?: boolean;
  dragDropNote: string;
  warnings?: string[];
  error?: string;
}

// Draft slug/cleanup/checkerboard helpers live in ./draftQueueUtils.ts


async function encodeRgbaBufferToJpg(
  ffmpegBin: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  outPath: string
): Promise<void> {
  const args = buildRgbaStillJpgArgs({ width, height, outPath, quality: 5 });
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpegBin, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    proc.once('error', (err) => reject(err));
    proc.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg still encode failed (${code}): ${stderr.slice(-240)}`));
    });
    proc.stdin?.end(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  });
}

async function launchHeadlessBrowser(engine: '2d-canvas' | '3d-webgl' = '3d-webgl'): Promise<Browser> {
  const channels: Array<'chrome' | 'msedge' | undefined> =
    process.platform === 'win32' ? ['chrome', 'msedge', undefined] : ['chrome', undefined];

  let lastErr: unknown = null;
  for (const channel of channels) {
    try {
      return await chromium.launch({
        ...browserOptions(engine),
        ...(channel ? { channel } : {}),
      });
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `Could not launch headless Chromium/Chrome/Edge for Video rendering: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

function killProcessCleanly(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.killed) return;
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
}

export class VideoRenderPipeline {
  private sessionStore: VideoSessionStore;
  private bridge: VideoStudioWebSocketBridge;
  private wakeLock: WindowsWakeLockController;
  private httpPort: number;

  // Strictly isolated render slots so Draft/Audit NEVER collide with Final Export Queue!
  private activeDraftHandle: ActiveRenderHandle | null = null;
  private draftFifoLock = new CancellableFifoLock();
  private activeFinalHandle: ActiveRenderHandle | null = null;
  private finalQueue: QueuedFinalJobInternal[] = [];
  private isProcessingQueue = false;
  private exportedPathByFilename = new Map<string, string>();

  constructor(
    sessionStore: VideoSessionStore,
    bridge: VideoStudioWebSocketBridge,
    httpPort = Number(process.env.VIDEO_MCP_HTTP_PORT || 4120),
    wakeLock?: WindowsWakeLockController
  ) {
    this.sessionStore = sessionStore;
    this.bridge = bridge;
    this.httpPort = httpPort;
    this.wakeLock = wakeLock ?? new WindowsWakeLockController();
  }

  setHttpPort(port: number): void {
    this.httpPort = port;
  }

  getWakeLock(): WindowsWakeLockController {
    return this.wakeLock;
  }

  setKeepAwakeEnabled(enabled: boolean): boolean {
    const active = this.wakeLock.setEnabled(enabled);
    this.sessionStore.setKeepAwakeEnabled(enabled);
    this.sessionStore.setWakeLockActive(active);
    this.bridge.broadcastStateSync();
    return active;
  }

  resolveExportedFilePath(fileName: string): string | null {
    const mapped = this.exportedPathByFilename.get(fileName);
    if (mapped && fs.existsSync(mapped)) return mapped;
    const exportsDir = this.sessionStore.getEffectiveExportsDir();
    const candidate = path.join(exportsDir, fileName);
    try {
      assertPathInsideDir(exportsDir, candidate);
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
    const defaultExports = ensureVideoOutputDirs().exportsDir;
    const defaultCandidate = path.join(defaultExports, fileName);
    try {
      assertPathInsideDir(defaultExports, defaultCandidate);
      if (fs.existsSync(defaultCandidate)) return defaultCandidate;
    } catch {
      // ignore
    }
    return null;
  }

  isBusy(): boolean {
    return this.activeDraftHandle !== null || this.draftFifoLock.isBusy() || this.activeFinalHandle !== null;
  }

  isDraftBusy(): boolean {
    return this.activeDraftHandle !== null || this.draftFifoLock.isBusy();
  }

  isFinalQueueBusy(): boolean {
    return this.activeFinalHandle !== null || this.finalQueue.some((j) => j.item.status === 'queued' || j.item.status === 'rendering');
  }

  private getRunnerUrl(): string {
    const base = (process.env.VIDEO_STUDIO_UI_URL || process.env.VM_UI_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    return `${base}/?renderRunner=1&mode=${mode}`;
  }

  private buildArtifactUrl(bucket: 'drafts' | 'exports', fileName: string): string {
    return `http://127.0.0.1:${this.httpPort}/artifacts/${bucket}/${encodeURIComponent(
      fileName
    )}?v=${Date.now()}`;
  }

  pauseActiveExport(): { ok: boolean; paused: boolean; message: string } {
    const handle = this.activeFinalHandle;
    if (!handle) {
      return { ok: false, paused: false, message: 'No active final export running.' };
    }
    if (!handle.paused) {
      handle.pause();
    }
    return { ok: true, paused: true, message: 'Export paused.' };
  }

  resumeActiveExport(): { ok: boolean; paused: boolean; message: string } {
    const handle = this.activeFinalHandle;
    if (!handle) {
      return { ok: false, paused: false, message: 'No active final export running.' };
    }
    if (handle.paused) {
      handle.resume();
    }
    return { ok: true, paused: false, message: 'Export resumed.' };
  }

  private journal?: ReturnType<typeof exportJournal<QueuedFinalJobInternal>>;

  preserveForShutdown(): void {
    this.journal?.save(this.finalQueue);
    this.journal = undefined;
  }

  enableRecovery(): void {
    if (this.journal) return;
    this.journal = exportJournal<QueuedFinalJobInternal>(ensureVideoOutputDirs().rootDir, 'video');
    const interrupted = this.journal.read();
    if (!interrupted.length) return;
    this.finalQueue.push(...interrupted);
    this.syncQueueSnapshot();
    void this.pumpFinalQueue();
  }

  retryExport(jobId: string): boolean {
    const job = this.finalQueue.find(q => q.item.jobId === jobId && q.item.status === 'error');
    if (!job) return false;
    // The project may have changed or closed. Retry its immutable snapshot independently.
    job.item = { ...job.item, jobId: 'retry_' + crypto.randomBytes(8).toString('hex'), tabId: 'retry_' + crypto.randomBytes(8).toString('hex'),
      status: 'queued', elapsedSec: 0, error: undefined, frame: 0, etaSec: null, paused: false, };
    this.syncQueueSnapshot();
    void this.pumpFinalQueue();
    return true;
  }

  private syncQueueSnapshot(): void {
    this.journal?.save(this.finalQueue);
    this.sessionStore.setExportQueue(this.finalQueue.map((q) => ({ ...q.item })));
    this.sessionStore.setWakeLockActive(this.wakeLock.isActive());
    this.bridge.broadcastStateSync();
  }

  async cancelActiveRender(options?: {
    jobId?: string;
    tier?: 'draft' | 'final';
  }): Promise<{ cancelled: boolean; message: string }> {
    if (options?.jobId) {
      const targetIdx = this.finalQueue.findIndex((q) => q.item.jobId === options.jobId);
      if (targetIdx >= 0) {
        const job = this.finalQueue[targetIdx];
        if (job.item.status === 'queued') {
          job.item.status = 'cancelled';
          job.item.etaSec = null;
          if (this.sessionStore.listTabs().some(tab => tab.tabId === job.item.tabId)) {
            this.sessionStore.setTabStatus('ready', job.item.tabId);
            this.sessionStore.updateRenderJob(
              { status: 'cancelled', etaSec: null, message: 'Removed from export queue.' },
              job.item.tabId
            );
          }
          for (const resFn of job.resolveWaiters) {
            resFn({ ok: false, cancelled: true, tier: 'final', tabId: job.item.tabId, jobId: job.item.jobId, error: 'Cancelled from queue.' });
          }
          job.resolveWaiters = [];
          this.syncQueueSnapshot();
          return { cancelled: true, message: `Cancelled queued export job ${options.jobId}.` };
        }
        if (this.activeFinalHandle && this.activeFinalHandle.jobId === options.jobId) {
          this.activeFinalHandle.cancelled = true;
          await this.activeFinalHandle.cancel();
          return { cancelled: true, message: `Cancelling active final export ${options.jobId}.` };
        }
      }
    }

    let cancelledAny = false;
    if (options?.tier !== 'final') {
      const pendingDraftCancelled = this.draftFifoLock.cancelPending();
      if (pendingDraftCancelled > 0) {
        cancelledAny = true;
      }
      if (this.activeDraftHandle) {
        this.activeDraftHandle.cancelled = true;
        await this.activeDraftHandle.cancel();
        cancelledAny = true;
      }
    }

    if (options?.tier !== 'draft') {
      for (const job of this.finalQueue) {
        if (job.item.status === 'queued') {
          job.item.status = 'cancelled';
          job.item.etaSec = null;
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
      return { cancelled: true, message: 'Active render/queue cancelled cleanly.' };
    }

    return { cancelled: false, message: 'No active video render job to cancel.' };
  }

  async renderDraft(options?: {
    tabId?: string;
    draftResolution?: DraftResolutionPreset;
    draftFileName?: string;
    contactSheetFileName?: string;
    includeContactSheet?: boolean;
    clearDrafts?: boolean;
  }): Promise<VideoRenderResult> {
    return this.draftFifoLock.enqueue(
      () => this.renderDraftInternal(options),
      () => ({
        ok: false,
        cancelled: true,
        tier: 'draft',
        tabId: options?.tabId,
        error: 'Queued Draft Preview render was cancelled.',
      })
    );
  }

  private async renderDraftInternal(options?: {
    tabId?: string;
    draftResolution?: DraftResolutionPreset;
    draftFileName?: string;
    contactSheetFileName?: string;
    includeContactSheet?: boolean;
    clearDrafts?: boolean;
  }): Promise<VideoRenderResult> {
    const tab = this.sessionStore.getTabState(options?.tabId);
    if (!tab.scene) {
      return {
        ok: false,
        tier: 'draft',
        tabId: tab.tabId,
        error: 'No video scene loaded in this tab. Call create_or_update_scene first.',
      };
    }
    return this.executeRender(
      'draft',
      tab.tabId,
      tab.scene,
      tab.settings,
      undefined,
      options
    );
  }

  enqueueFinalExport(options?: {
    tabId?: string;
    outputDirOverride?: string;
  }): {
    ok: boolean;
    status: 'queued' | 'rendering' | 'error';
    jobId?: string;
    tabId?: string;
    queuePosition?: number;
    message?: string;
    error?: string;
  } {
    const tab = this.sessionStore.getTabState(options?.tabId);
    if (!tab.scene) {
      return {
        ok: false,
        status: 'error',
        tabId: tab.tabId,
        error: 'No video scene loaded in this tab. Author a scene first before exporting.',
      };
    }

    // Avoid duplicate queued/rendering entry for the same tab
    const existing = this.finalQueue.find(
      (q) =>
        q.item.tabId === tab.tabId &&
        (q.item.status === 'queued' || q.item.status === 'rendering')
    );
    if (existing) {
      return {
        ok: true,
        status: existing.item.status === 'rendering' ? 'rendering' : 'queued',
        jobId: existing.item.jobId,
        tabId: tab.tabId,
        queuePosition: this.finalQueue.filter((q) => q.item.status === 'queued').indexOf(existing) + 1,
        message: `Tab "${tab.title}" is already in the export queue (${existing.item.status}).`,
      };
    }

    const dirs = ensureVideoOutputDirs();
    const targetExportDir =
      options?.outputDirOverride?.trim() ||
      this.sessionStore.getEffectiveExportsDir() ||
      dirs.exportsDir;

    const aspect = tab.settings.aspectRatio ?? '16:9';
    const longEdge = tab.settings.resolution === '4k' ? 3840 : 1920;
    const shortEdge = tab.settings.resolution === '4k' ? 2160 : 1080;
    const w = aspect === '9:16' ? shortEdge : longEdge;
    const h = aspect === '9:16' ? longEdge : shortEdge;
    const totalFrames = Math.max(1, Math.round(tab.settings.durationSec * tab.settings.fps));
    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;

    const item: VideoRenderQueueItem = {
      jobId,
      tabId: tab.tabId,
      title: tab.scene.title,
      resolution: tab.settings.resolution,
      aspectRatio: aspect,
      fps: tab.settings.fps,
      backgroundMode: tab.settings.backgroundMode,
      format: tab.settings.format,
      status: 'queued',
      frame: 0,
      totalFrames,
      elapsedSec: 0,
      etaSec: null,
      outputDir: targetExportDir,
      createdAt: new Date().toISOString(),
    };

    this.finalQueue.push({
      item,
      scene: { ...tab.scene },
      settings: { ...tab.settings },
      resolveWaiters: [],
    });

    // Keep finished items trimmed to latest 8
    const finished = this.finalQueue.filter(
      (q) => q.item.status === 'complete' || q.item.status === 'cancelled' || q.item.status === 'error'
    );
    if (finished.length > 8) {
      const dropSet = new Set(finished.slice(0, finished.length - 8));
      this.finalQueue = this.finalQueue.filter((q) => !dropSet.has(q));
    }

    this.sessionStore.setTabStatus('queued', tab.tabId);
    this.sessionStore.updateRenderJob(
      {
        status: 'rendering',
        tier: 'final',
        jobId,
        frame: 0,
        totalFrames,
        elapsedSec: 0,
        etaSec: null,
        error: undefined,
        message: `Queued Final ${tab.settings.resolution.toUpperCase()} (${w}×${h} @ ${tab.settings.fps}fps)...`,
      },
      tab.tabId
    );
    this.syncQueueSnapshot();

    void this.pumpFinalQueue();

    const activeCount = this.finalQueue.filter(
      (q) => q.item.status === 'queued' || q.item.status === 'rendering'
    ).length;

    return {
      ok: true,
      status: activeCount === 1 && !this.activeFinalHandle ? 'rendering' : 'queued',
      jobId,
      tabId: tab.tabId,
      queuePosition: activeCount,
      message: `Added "${tab.scene.title}" to sequential export queue (${w}×${h} @ ${tab.settings.fps}fps, ${totalFrames} frames).`,
    };
  }

  startFinalRenderAsync(options?: { tabId?: string; outputDirOverride?: string }) {
    return this.enqueueFinalExport(options);
  }

  async renderFinal(options?: {
    tabId?: string;
    outputDirOverride?: string;
  }): Promise<VideoRenderResult> {
    const enq = this.enqueueFinalExport(options);
    if (!enq.ok || !enq.jobId) {
      return {
        ok: false,
        tier: 'final',
        tabId: enq.tabId,
        error: enq.error || 'Could not enqueue final export.',
      };
    }
    const job = this.finalQueue.find((q) => q.item.jobId === enq.jobId);
    if (!job) {
      return { ok: false, tier: 'final', error: 'Export job missing from queue.' };
    }
    return new Promise<VideoRenderResult>((resolve) => {
      job.resolveWaiters.push(resolve);
    });
  }

  // Called only in the detached process, with no editor or MCP transport attached.
  runWorkerJob(job: QueuedFinalJobInternal): Promise<VideoRenderResult> {
    return this.executeRender('final',job.item.tabId,job.scene,job.settings,job.item.jobId,undefined,job);
  }

  private async followWorker(job: QueuedFinalJobInternal): Promise<VideoRenderResult> {
    const journal = this.journal!;
    const id = job.item.jobId;
    const tabId = job.item.tabId;
    this.activeFinalHandle = {
      jobId: id, cancelled: false,
      cancel: async () => journal.worker.command(id,'cancel'),
      paused:false,
      pause: () => journal.worker.command(id,'pause'),
      resume: () => journal.worker.command(id,'resume'),
    };
    try {
      const result = await journal.monitor<VideoRenderResult>(job.item, progress => {
        if (this.activeFinalHandle) this.activeFinalHandle.paused = Boolean(progress.paused);
        try { this.sessionStore.updateRenderJob({frame: progress.frame, elapsedSec: progress.elapsedSec,
          etaSec: progress.etaSec, paused: progress.paused, message: progress.message, status:'rendering'},tabId); } catch { /* closed */ }
        this.syncQueueSnapshot();
      });
      if (result.ok && result.outputPath) {
        this.exportedPathByFilename.set(path.basename(result.outputPath),result.outputPath);
        try {
          this.sessionStore.updateArtifacts({ finalOutputPath: result.outputPath,
            finalOutputUrl: result.outputUrl ?? null, renderedAt:new Date().toISOString() }, tabId);
        } catch { /* tab closed */ }
      }
      return result;
    } finally { this.activeFinalHandle = null; }
  }

  private async pumpFinalQueue(): Promise<void> {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    try {
      while (true) {
        const nextJob = this.finalQueue.find((q) => q.item.status === 'queued');
        if (!nextJob) break;

        nextJob.item.status = 'rendering';
        try {
          this.sessionStore.setTabStatus('rendering', nextJob.item.tabId);
        } catch {
          // User may have closed the tab right after clicking Export — continue exporting safely in background
        }
        this.wakeLock.acquire(nextJob.item.jobId);
        this.syncQueueSnapshot();

        let result: VideoRenderResult;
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
          nextJob.item.frame = nextJob.item.totalFrames;
          nextJob.item.etaSec = 0;
          nextJob.item.elapsedSec = result.elapsedSec ?? nextJob.item.elapsedSec;
          nextJob.item.outputPath = result.outputPath ?? null;
          nextJob.item.outputUrl = result.outputUrl ?? null;
          try {
            this.sessionStore.setTabStatus('in_progress', nextJob.item.tabId);
          } catch {
            // Tab was already closed manually
          }
        } else if (result.cancelled) {
          nextJob.item.status = 'cancelled';
          nextJob.item.etaSec = null;
          try {
            this.sessionStore.setTabStatus('ready', nextJob.item.tabId);
          } catch {
            // ignore
          }
        } else {
          nextJob.item.status = 'error';
          nextJob.item.etaSec = null;
          nextJob.item.error = result.error;
          try {
            this.sessionStore.setTabStatus('in_progress', nextJob.item.tabId);
          } catch {
            // ignore
          }
        }

        for (const resFn of nextJob.resolveWaiters) {
          resFn(result);
        }
        nextJob.resolveWaiters = [];
        this.syncQueueSnapshot();
      }
    } finally {
      this.isProcessingQueue = false;
      this.sessionStore.setWakeLockActive(this.wakeLock.isActive());
      this.bridge.broadcastStateSync();
    }
  }

  private async executeRender(
    tier: 'draft' | 'final',
    tabId: string,
    scene: VideoSceneRecord,
    settings: VideoSettings,
    preassignedJobId?: string,
    draftOpts?: {
      draftResolution?: DraftResolutionPreset;
      draftFileName?: string;
      contactSheetFileName?: string;
      includeContactSheet?: boolean;
      clearDrafts?: boolean;
    },
    queueJobRef?: QueuedFinalJobInternal
  ): Promise<VideoRenderResult> {
    if (tier === 'draft' && this.activeDraftHandle) {
      return {
        ok: false,
        tier: 'draft',
        tabId,
        error: 'A Draft Preview render is already in progress.',
      };
    }
    if (tier === 'final' && this.activeFinalHandle) {
      return {
        ok: false,
        tier: 'final',
        tabId,
        error: 'A Final Export is already executing.',
      };
    }

    const isDraft = tier === 'draft';
    const aspect = settings.aspectRatio ?? '16:9';
    const draftDims = resolveDraftDimensions(draftOpts?.draftResolution ?? '480p', aspect);
    const finalLong = settings.resolution === '4k' ? 3840 : 1920;
    const finalShort = settings.resolution === '4k' ? 2160 : 1080;
    const width = isDraft ? draftDims.width : aspect === '9:16' ? finalShort : finalLong;
    const height = isDraft ? draftDims.height : aspect === '9:16' ? finalLong : finalShort;
    const fps = isDraft ? DRAFT_FPS : settings.fps;
    const totalFrames = Math.max(1, Math.round(settings.durationSec * fps));
    const expectedFrameBytes = width * height * 4;
    const useProRes =
      !isDraft && (settings.backgroundMode === 'transparent' || settings.format === 'mov-prores4444');
    const ext = useProRes ? 'mov' : 'mp4';

    const dirs = ensureVideoOutputDirs();
    const bucket = isDraft ? 'drafts' : 'exports';
    const targetDir = isDraft
      ? dirs.draftsDir
      : queueJobRef?.item.outputDir || this.sessionStore.getEffectiveExportsDir() || dirs.exportsDir;
    fs.mkdirSync(targetDir, { recursive: true });

    if (isDraft && draftOpts?.clearDrafts !== false) {
      cleanStaleDraftFiles(dirs.draftsDir);
    }

    const slug = sanitizeFileSlug(scene.sceneId || scene.title);
    const ts = formatTimestampTag();
    const fileName = isDraft
      ? draftOpts?.draftFileName || `01_draft_preview.mp4`
      : `${slug}_${settings.resolution}_${fps}fps_${settings.backgroundMode}_${ts}.${ext}`;
    const outPath = path.join(targetDir, fileName);
    assertPathInsideDir(targetDir, outPath);
    const staged = stageExport(outPath);

    const jobId =
      preassignedJobId ??
      `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;

    const updateTabJob = (patch: Parameters<VideoSessionStore['updateRenderJob']>[0]) => {
      try {
        this.sessionStore.updateRenderJob(patch, tabId);
      } catch {
        // Tab closed while export running — non-fatal
      }
      if (queueJobRef) {
        if (typeof patch.frame === 'number') queueJobRef.item.frame = patch.frame;
        if (typeof patch.totalFrames === 'number') queueJobRef.item.totalFrames = patch.totalFrames;
        if (typeof patch.elapsedSec === 'number') queueJobRef.item.elapsedSec = patch.elapsedSec;
        if (patch.etaSec !== undefined) queueJobRef.item.etaSec = patch.etaSec;
        if (patch.paused !== undefined) queueJobRef.item.paused = patch.paused;
        if (patch.message !== undefined) queueJobRef.item.message = patch.message;
      }
    };

    let ffmpegBin: string;
    let ffprobeBin: string | null = null;
    try {
      ffmpegBin = await resolveFfmpegBinary('ffmpeg');
      if (!isDraft) {
        try {
          ffprobeBin = await resolveFfmpegBinary('ffprobe');
        } catch {
          ffprobeBin = null;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateTabJob({ status: 'error', tier, jobId, error: msg, etaSec: null });
      this.syncQueueSnapshot();
      return { ok: false, tier, tabId, jobId, error: msg };
    }

    const startedAt = Date.now();
    let firstFrameAt: number | null = null;
    let pausedAtMs: number | null = null;
    let totalPausedMs = 0;
    let browser: Browser | null = null;
    let page: Page | null = null;
    let ffmpegProc: ChildProcess | null = null;
    let ingestWss: WebSocketServer | null = null;
    let activeSocket: WebSocket | null = null;
    let yieldableSlot: YieldableRenderSlot | null = null;
    let unsubFastLane: (() => void) | null = null;
    let wakePauseWaiters: (() => void) | null = null;
    let ackQueue: Promise<void> = Promise.resolve();
    let framesWritten = 0;
    let lastBroadcastAt = 0;
    let ffmpegStderr = '';

    const notifyPauseGate = () => {
      if (wakePauseWaiters) {
        const fn = wakePauseWaiters;
        wakePauseWaiters = null;
        fn();
      }
    };

    const awaitInterFrameGate = async (): Promise<void> => {
      while (!handle.cancelled && (handle.paused || yieldableSlot?.hasFastLanePending())) {
        if (yieldableSlot?.hasFastLanePending()) {
          const wasManuallyPaused = handle.paused;
          const yieldStart = Date.now();
          if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
            try { activeSocket.send('pause'); } catch { /* ignore */ }
          }
          updateTabJob({ paused: true, message: 'Paused for quick preview...' });
          this.syncQueueSnapshot();

          await yieldableSlot.yieldIfFastLanePending();

          if (!wasManuallyPaused) {
            totalPausedMs += Math.max(0, Date.now() - yieldStart);
          }
          if (handle.cancelled) break;

          if (wasManuallyPaused || handle.paused) {
            updateTabJob({ paused: true, message: 'Export paused — click Resume to continue' });
            this.syncQueueSnapshot();
          } else {
            updateTabJob({
              paused: false,
              message: `Rendering Final ${settings.resolution.toUpperCase()} (${width}×${height} @ ${fps}fps)...`,
            });
            this.syncQueueSnapshot();
            if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
              try { activeSocket.send('resume'); } catch { /* ignore */ }
            }
          }
          continue;
        }

        if (handle.paused) {
          await new Promise<void>((resolve) => {
            wakePauseWaiters = resolve;
          });
        }
      }
    };

    const handle: ActiveRenderHandle = {
      jobId,
      cancelled: false,
      paused: false,
      pause: () => {
        if (handle.paused || handle.cancelled) return;
        handle.paused = true;
        pausedAtMs = Date.now();
        if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
          try {
            activeSocket.send('pause');
          } catch {
            // ignore
          }
        }
        if (page) {
          void page
            .evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderSetPaused?.(true))
            .catch(() => {});
        }
        updateTabJob({ paused: true, message: 'Export paused — click Resume to continue' });
        this.syncQueueSnapshot();
      },
      resume: () => {
        if (!handle.paused || handle.cancelled) return;
        handle.paused = false;
        if (pausedAtMs !== null) {
          totalPausedMs += Math.max(0, Date.now() - pausedAtMs);
          pausedAtMs = null;
        }
        if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
          try {
            activeSocket.send('resume');
          } catch {
            // ignore
          }
        }
        if (page) {
          void page
            .evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderSetPaused?.(false))
            .catch(() => {});
        }
        updateTabJob({
          paused: false,
          message: isDraft
            ? `Rendering Fast Draft (${width}×${height} @ ${fps}fps)...`
            : `Rendering Final ${settings.resolution.toUpperCase()} (${width}×${height} @ ${fps}fps)...`,
        });
        this.syncQueueSnapshot();
        notifyPauseGate();
      },
      cancel: async () => {
        notifyPauseGate();
        if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
          try {
            activeSocket.send('abort');
            activeSocket.terminate();
          } catch {
            // ignore
          }
        }
        if (page) {
          try {
            await page.evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderAbort?.());
          } catch {
            // ignore
          }
        }
        killProcessCleanly(ffmpegProc);
        if (ingestWss) {
          try {
            ingestWss.close();
          } catch {
            // ignore
          }
        }
        if (browser) {
          try {
            await browser.close();
          } catch {
            // ignore
          }
          browser = null;
        }
        yieldableSlot?.release();
      },
    };

    if (isDraft) this.activeDraftHandle = handle;
    else this.activeFinalHandle = handle;

    updateTabJob({
      status: isDraft ? 'drafting' : 'rendering',
      tier,
      jobId,
      frame: 0,
      totalFrames,
      elapsedSec: 0,
      etaSec: null,
      message: isDraft
        ? `Rendering Fast Draft (${width}×${height} @ ${fps}fps)...`
        : `Rendering Final ${settings.resolution.toUpperCase()} (${width}×${height} @ ${fps}fps)...`,
      error: undefined,
    });
    this.syncQueueSnapshot();

    try {
      ingestWss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        maxPayload: MAX_INGEST_PAYLOAD_BYTES,
      });
      await new Promise<void>((resolve, reject) => {
        ingestWss!.once('listening', () => resolve());
        ingestWss!.once('error', (err) => reject(err));
      });
      const addr = ingestWss.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind local Binary Ingest WebSocket port.');
      }
      const wsIngestUrl = `ws://127.0.0.1:${addr.port}`;

      const ffmpegArgs = buildFfmpegEncodeArgs({
        tier,
        engine: scene.engine,
        width,
        height,
        fps,
        backgroundMode: settings.backgroundMode,
        format: settings.format,
        outPath: staged.path,
      });

      ffmpegProc = spawn(ffmpegBin, ffmpegArgs, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
      if (typeof ffmpegProc.pid === 'number') {
        try {
          // Run FFmpeg at below-normal OS priority: full speed when idle, zero UI lag when browsing
          os.setPriority(ffmpegProc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // Non-fatal on restricted environments
        }
      }
      ffmpegProc.stderr?.on('data', (chunk: Buffer | string) => {
        ffmpegStderr += chunk.toString();
        if (ffmpegStderr.length > 8192) {
          ffmpegStderr = ffmpegStderr.slice(-8192);
        }
      });

      const ffmpegExitPromise = new Promise<number>((resolve, reject) => {
        ffmpegProc!.once('error', (err) => reject(err));
        ffmpegProc!.once('close', (code) => resolve(code ?? 1));
      });

      const streamDonePromise = new Promise<void>((resolve, reject) => {
        ffmpegProc!.stdin?.on('error', reject);
        let receivedDone = false;
        let waitingForDrain = false;
        let heldAck = false;

        const maybeFinishStream = () => {
          if (receivedDone && !waitingForDrain) {
            ffmpegProc?.stdin?.end();
            resolve();
          }
        };

        const reportFrameProgress = () => {
          framesWritten++;
          const now = Date.now();
          if (firstFrameAt === null) {
            firstFrameAt = now;
          }
          const pausedDelta = totalPausedMs + (pausedAtMs !== null ? now - pausedAtMs : 0);
          const elapsedSec = Math.max(0.05, (now - startedAt - pausedDelta) / 1000);
          const encodeElapsedSec = Math.max(0.05, (now - firstFrameAt - pausedDelta) / 1000);
          const rate = framesWritten / encodeElapsedSec;
          const remaining = Math.max(0, totalFrames - framesWritten);
          const etaSec =
            remaining === 0
              ? 0
              : framesWritten < 5
                ? null
                : Number((remaining / Math.max(0.1, rate)).toFixed(1));

          if (now - lastBroadcastAt >= 250 || framesWritten === totalFrames) {
            lastBroadcastAt = now;
            updateTabJob({
              frame: framesWritten,
              totalFrames,
              elapsedSec: Number(elapsedSec.toFixed(1)),
              etaSec,
            });
            this.syncQueueSnapshot();
          }
        };

        ingestWss!.on('connection', (ws) => {
          if (activeSocket) { ws.terminate(); return; }
          activeSocket = ws;
          ws.once('close', () => {
            if (!receivedDone) reject(new Error('Video stream closed before the final frame.'));
          });
          ws.on('message', (data, isBinary) => {
            if (handle.cancelled) {
              try {
                ws.send('abort');
              } catch {
                // ignore
              }
              return;
            }
            if (!isBinary) {
              const txt = data.toString();
              if (txt === 'done') {
                receivedDone = true;
                maybeFinishStream();
              }
              return;
            }

            const buf = Buffer.isBuffer(data)
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data);

            if (buf.length !== expectedFrameBytes) {
              reject(
                new Error(
                  `Frame byte-length mismatch: expected ${expectedFrameBytes}, received ${buf.length}`
                )
              );
              return;
            }

            const stdin = ffmpegProc?.stdin;
            if (!stdin || stdin.destroyed) {
              reject(new Error('FFmpeg stdin closed unexpectedly during render.'));
              return;
            }

            if (heldAck || receivedDone || framesWritten >= totalFrames) {
              reject(new Error('Unexpected video frame while encoder is busy or finished.'));
              return;
            }
            const scheduleAck = (isLastFrame: boolean) => {
              ackQueue = ackQueue.then(async () => {
                if (!isLastFrame) {
                  await awaitInterFrameGate();
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(handle.cancelled ? 'abort' : 'ok');
                }
              });
            };

            const ok = stdin.write(buf);
            if (ok) {
              reportFrameProgress();
              scheduleAck(framesWritten >= totalFrames);
              maybeFinishStream();
            } else if (!waitingForDrain) {
              // Stable waits for drain; also pause overlap whenever Fast-Lane or manual pause is pending.
              waitingForDrain = true;
              heldAck = mode === 'stable' || handle.paused || Boolean(yieldableSlot?.hasFastLanePending());
              reportFrameProgress();
              if (!heldAck) {
                scheduleAck(framesWritten >= totalFrames);
              }
              stdin.once('drain', () => {
                waitingForDrain = false;
                if (heldAck) {
                  heldAck = false;
                  scheduleAck(framesWritten >= totalFrames);
                }
                maybeFinishStream();
              });
            } else {
              // Second write while draining: hold ack until drain clears to bound memory
              heldAck = true;
              reportFrameProgress();
            }
          });

          ws.on('error', (err) => {
            if (!handle.cancelled) reject(err);
          });
        });
      });

      // Observe pipe/stream errors immediately, even while Chromium starts.
      const encoding = Promise.all([streamDonePromise, ffmpegExitPromise]);
      void encoding.catch(() => {});
      if (isDraft) {
        browser = await withRenderSlot(
          'video',
          scene.engine,
          () => launchHeadlessBrowser(scene.engine),
          () => handle.cancelled,
          { priority: 'fast-lane' }
        );
      } else {
        yieldableSlot = await acquireYieldableRenderSlot('video', scene.engine, () => handle.cancelled);
        unsubFastLane = yieldableSlot.onFastLanePending(notifyPauseGate);
        if (yieldableSlot.hasFastLanePending()) {
          const initialYieldStart = Date.now();
          updateTabJob({ paused: true, message: 'Paused for quick preview...' });
          this.syncQueueSnapshot();
          await yieldableSlot.yieldIfFastLanePending();
          totalPausedMs += Math.max(0, Date.now() - initialYieldStart);
          updateTabJob({
            paused: false,
            message: `Rendering Final ${settings.resolution.toUpperCase()} (${width}×${height} @ ${fps}fps)...`,
          });
          this.syncQueueSnapshot();
        }
        browser = await launchHeadlessBrowser(scene.engine);
      }
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
      });
      page = await context.newPage();
      page.on('crash', () => console.error('[render] Chromium page crashed', new Date().toISOString()));

      await page.goto(this.getRunnerUrl(), { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForFunction(
        () => Boolean((window as unknown as VmRunnerWindow).__vmRunnerReady),
        null,
        { timeout: 15_000 }
      );

      const initRes = await page.evaluate(
        async (cfg) => {
          const w = window as unknown as VmRunnerWindow;
          if (!w.__vmRenderInit) {
            return { ok: false, error: 'Render runner init hook unavailable.' };
          }
          return w.__vmRenderInit(cfg);
        },
        {
          code: scene.code,
          engine: scene.engine,
          width,
          height,
          fps,
          durationSec: settings.durationSec,
          loopMode: settings.loopMode,
          introSec: settings.introSec,
          outroSec: settings.outroSec,
          backgroundMode: settings.backgroundMode,
        }
      );

      if (!initRes.ok) {
        throw new Error(initRes.error || 'Failed to initialize scene in headless renderer.');
      }

      const stream = page.evaluate(
        async (cfg) => {
          const w = window as unknown as VmRunnerWindow;
          if (!w.__vmRenderStreamAll) {
            return { ok: false, framesSent: 0, error: 'Render stream hook unavailable.' };
          }
          return w.__vmRenderStreamAll(cfg);
        },
        {
          wsIngestUrl,
          totalFrames,
          frameTimeoutMs: isDraft ? 20_000 : 45_000,
        }
      );

      // A failed runner may never send "done". An encoder error may leave it waiting for ACK.
      const [streamRes, [, ffmpegCode]] = await Promise.all([
        stream.then((result) => {
          if (handle.cancelled) throw new Error('Render cancelled');
          if (!result.ok) throw new Error(result.error || 'Headless frame streaming failed.');
          return result;
        }),
        encoding,
      ]);
      if (streamRes.framesSent !== totalFrames || framesWritten !== totalFrames) {
        throw new Error(`Incomplete video: expected ${totalFrames} frames, received ${framesWritten}.`);
      }
      if (ffmpegCode !== 0) {
        throw new Error(
          `FFmpeg exited with code ${ffmpegCode}: ${ffmpegStderr.trim().slice(-400)}`
        );
      }

      try {
        await page.evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderDispose?.());
      } catch {
        // ignore
      }

      const elapsedSec = Number(((Date.now() - startedAt - totalPausedMs) / 1000).toFixed(2));

      if (handle.cancelled) throw new Error('Render cancelled');
      if (isDraft) {
        staged.publish();
        const sheetName = draftOpts?.contactSheetFileName || `02_contact_sheet_3x3.jpg`;
        const sheetPath = path.join(dirs.draftsDir, sheetName);
        assertPathInsideDir(dirs.draftsDir, sheetPath);

        let contactSheetPath: string | undefined;
        let contactSheetUrl: string | undefined;
        if (draftOpts?.includeContactSheet !== false) {
          try {
            try {
              await execFileAsync(
                ffmpegBin,
                buildContactSheetArgs({
                  inputVideoPath: outPath,
                  outputJpgPath: sheetPath,
                  totalFrames,
                  fps,
                  loopMode: settings.loopMode,
                  withTimestamps: true,
                })
              );
            } catch {
              await execFileAsync(
                ffmpegBin,
                buildContactSheetArgs({
                  inputVideoPath: outPath,
                  outputJpgPath: sheetPath,
                  totalFrames,
                  fps,
                  loopMode: settings.loopMode,
                  withTimestamps: false,
                })
              );
            }
            if (fs.existsSync(sheetPath)) {
              contactSheetPath = sheetPath;
              contactSheetUrl = this.buildArtifactUrl('drafts', sheetName);
            }
          } catch {
            // Non-fatal
          }
        }

        const draftMp4Url = this.buildArtifactUrl('drafts', fileName);
        try {
          this.sessionStore.updateArtifacts(
            {
              draftMp4Path: outPath,
              draftMp4Url,
              contactSheetPath: contactSheetPath ?? null,
              contactSheetUrl: contactSheetUrl ?? null,
              renderedAt: new Date().toISOString(),
            },
            tabId
          );
        } catch {
          // ignore if tab removed
        }
        updateTabJob({
          status: 'complete',
          tier: 'draft',
          jobId,
          frame: totalFrames,
          totalFrames,
          elapsedSec,
          etaSec: 0,
          message: `Draft ready (${width}×${height} @ ${fps}fps in ${elapsedSec}s).`,
        });
        this.syncQueueSnapshot();

        return {
          ok: true,
          tier: 'draft',
          tabId,
          jobId,
          outputPath: outPath,
          outputUrl: draftMp4Url,
          contactSheetPath,
          contactSheetUrl,
          framesRendered: framesWritten,
          totalFrames,
          elapsedSec,
        };
      }

      // Final Export: Run FFprobe Pillar 4 Deliverable Audit
      let probeStats: VideoProbeStats | undefined;
      let updatedAudit: VideoAuditState | undefined;
      if (ffprobeBin) {
        try {
          probeStats = await probeVideoFile(ffprobeBin, staged.path);
          const deliverableChecks = auditDeliverableStats(probeStats, {
            width,
            height,
            fps,
            totalFrames,
            backgroundMode: settings.backgroundMode,
            format: settings.format,
          });
          const sourceChecks = auditSceneSource(scene.code, scene.engine);
          updatedAudit = combineVideoAuditReport({
            sourceChecks,
            deliverableChecks,
          });
          this.sessionStore.setAudit(updatedAudit, tabId);
        } catch {
          // Non-fatal probe skip
        }
      }

      if (handle.cancelled) throw new Error('Render cancelled');
      staged.publish();
      this.exportedPathByFilename.set(fileName, outPath);

      let catalogEntry: VideoCatalogEntry | undefined;
      try {
        const saved = appendVideoCatalogEntry({
          id: scene.sceneId,
          title: scene.title,
          engine: scene.engine,
          niche: scene.niche || '',
          summary: scene.description || '',
          tags: scene.tags || [],
          backgroundMode: settings.backgroundMode,
          resolution: settings.resolution,
          aspectRatio: settings.aspectRatio ?? '16:9',
          fps: settings.fps,
          durationSec: settings.durationSec,
          loopMode: settings.loopMode,
          exportFilename: fileName,
          status: 'exported',
          code: scene.code,
        }, this.sessionStore.overrideRoot);
        catalogEntry = saved.entry;
      } catch {
        // Non-fatal
      }

      const finalOutputUrl = this.buildArtifactUrl(bucket, fileName);
      try {
        this.sessionStore.updateArtifacts(
          {
            finalOutputPath: outPath,
            finalOutputUrl,
            renderedAt: new Date().toISOString(),
          },
          tabId
        );
      } catch {
        // ignore if tab removed
      }
      updateTabJob({
        status: 'complete',
        tier: 'final',
        jobId,
        frame: totalFrames,
        totalFrames,
        elapsedSec,
        etaSec: 0,
        message: `Final ${settings.resolution.toUpperCase()} ${ext.toUpperCase()} exported in ${elapsedSec}s.`,
      });
      this.syncQueueSnapshot();

      return {
        ok: true,
        tier: 'final',
        tabId,
        jobId,
        outputPath: outPath,
        outputUrl: finalOutputUrl,
        framesRendered: framesWritten,
        totalFrames,
        elapsedSec,
        probeStats,
        audit: updatedAudit,
        catalogEntry,
      };
    } catch (err) {
      const wasCancelled = handle.cancelled;
      const errMsg = err instanceof Error ? err.message : String(err);

      if (wasCancelled) {
        updateTabJob({
          status: 'cancelled',
          tier,
          jobId,
          etaSec: null,
          message: 'Render cancelled cleanly.',
        });
        this.syncQueueSnapshot();
        return { ok: false, cancelled: true, tier, tabId, jobId, error: 'Render cancelled by user.' };
      }

      updateTabJob({
        status: 'error',
        tier,
        jobId,
        etaSec: null,
        error: errMsg,
        message: `Render failed: ${errMsg}`,
      });
      this.syncQueueSnapshot();
      return { ok: false, tier, tabId, jobId, error: errMsg };
    } finally {
      killProcessCleanly(ffmpegProc);
      await staged.discard();
      if (ingestWss) {
        try {
          ingestWss.close();
        } catch {
          // ignore
        }
      }
      if (browser) {
        try {
          await browser.close();
        } catch {
          // ignore
        }
      }
      unsubFastLane?.();
      unsubFastLane = null;
      yieldableSlot?.release();
      yieldableSlot = null;
      if (isDraft) this.activeDraftHandle = null;
      else this.activeFinalHandle = null;
    }
  }

  /**
   * Executes the deterministic Video Audit Engine (Pillar 1 source hygiene + Pillars 2 & 3 pixel + 4x4 regional glare probe).
   */
  async runSceneAudit(options?: {
    tabId?: string;
    includePixelProbe?: boolean;
  }): Promise<VideoAuditRunResult> {
    const includePixelProbe = options?.includePixelProbe !== false;
    if (!includePixelProbe) {
      return this.runSceneAuditInternal(options);
    }
    return this.draftFifoLock.enqueue(
      () => this.runSceneAuditInternal(options),
      () => {
        const cancelledAudit: VideoAuditState = {
          status: 'warn',
          checkedAt: new Date().toISOString(),
          summary: 'Queued video pixel audit was cancelled.',
          loopDeltaMae: null,
          backgroundPurityOk: null,
          framingIssues: [],
          checks: [],
        };
        return {
          ok: false,
          tabId: options?.tabId,
          pixelProbeUsed: false,
          pixelProbeNote: 'Cancelled before execution.',
          audit: cancelledAudit,
        };
      }
    );
  }

  private async runSceneAuditInternal(options?: {
    tabId?: string;
    includePixelProbe?: boolean;
  }): Promise<VideoAuditRunResult> {
    const tab = this.sessionStore.getTabState(options?.tabId);
    const scene = tab.scene;
    if (!scene) {
      const emptyAudit: VideoAuditState = {
        status: 'fail',
        checkedAt: new Date().toISOString(),
        summary: 'No active video scene loaded.',
        loopDeltaMae: null,
        backgroundPurityOk: null,
        framingIssues: [],
        checks: [
          {
            id: 'scene_present',
            label: 'Active Scene',
            status: 'fail',
            detail: 'Create or load a scene before running audit.',
          },
        ],
      };
      this.sessionStore.setAudit(emptyAudit, tab.tabId);
      this.bridge.broadcastStateSync();
      return { ok: false, tabId: tab.tabId, pixelProbeUsed: false, audit: emptyAudit };
    }

    const { settings } = tab;
    const sourceChecks = auditSceneSource(scene.code, scene.engine);
    const includePixelProbe = options?.includePixelProbe !== false;

    if (!includePixelProbe) {
      const audit = combineVideoAuditReport({ sourceChecks });
      this.sessionStore.setAudit(audit, tab.tabId);
      this.bridge.broadcastStateSync();
      return { ok: true, tabId: tab.tabId, pixelProbeUsed: false, audit };
    }

    const totalFrames = Math.max(4, Math.round(settings.durationSec * settings.fps));
    const midA = Math.floor(totalFrames * 0.5);
    const midB = Math.min(totalFrames - 1, midA + 1);
    const sampleSet = new Set<number>([
      0,
      Math.floor(totalFrames * 0.25),
      midA,
      midB,
      Math.floor(totalFrames * 0.65),
      Math.floor(totalFrames * 0.75),
      totalFrames - 1,
    ]);
    if (settings.loopMode === 'seamless') {
      sampleSet.add(totalFrames);
    }
    const frameIndices = Array.from(sampleSet).sort((a, b) => a - b);

    let browser: Browser | null = null;
    try {
      browser = await withRenderSlot(
        'video',
        scene.engine,
        () => launchHeadlessBrowser(scene.engine),
        undefined,
        { priority: 'fast-lane' }
      );
      const context = await browser.newContext({
        viewport: { width: AUDIT_WIDTH, height: AUDIT_HEIGHT },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      page.on('crash', () => console.error('[render] Chromium page crashed', new Date().toISOString()));
      await page.goto(this.getRunnerUrl(), { waitUntil: 'domcontentloaded', timeout: 12_000 });
      await page.waitForFunction(
        () => Boolean((window as unknown as VmRunnerWindow).__vmRunnerReady),
        null,
        { timeout: 12_000 }
      );

      const initRes = await page.evaluate(
        async (cfg) => {
          const w = window as unknown as VmRunnerWindow;
          if (!w.__vmRenderInit) return { ok: false, error: 'Render runner unavailable' };
          return w.__vmRenderInit(cfg);
        },
        {
          code: scene.code,
          engine: scene.engine,
          width: AUDIT_WIDTH,
          height: AUDIT_HEIGHT,
          fps: settings.fps,
          durationSec: settings.durationSec,
          loopMode: settings.loopMode,
          introSec: settings.introSec,
          outroSec: settings.outroSec,
          backgroundMode: settings.backgroundMode,
        }
      );

      if (!initRes.ok) {
        throw new Error(initRes.error || 'Scene failed to initialize during pixel audit.');
      }

      const captureRes = await page.evaluate(
        async (req) => {
          const w = window as unknown as VmRunnerWindow;
          if (!w.__vmCaptureAuditSamples) {
            return { ok: false, samples: [], error: 'Audit capture hook unavailable' };
          }
          return w.__vmCaptureAuditSamples(req);
        },
        { frameIndices, totalFrames }
      );

      try {
        await page.evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderDispose?.());
      } catch {
        // ignore
      }

      if (!captureRes.ok) {
        throw new Error(captureRes.error || 'Pixel audit capture failed.');
      }

      const decoded: PixelFrameSample[] = captureRes.samples.map((s) => ({
        frameIndex: s.frameIndex,
        width: s.width,
        height: s.height,
        rgba: new Uint8Array(Buffer.from(s.rgbaBase64, 'base64')),
      }));

      const byIndex = new Map<number, PixelFrameSample>();
      for (const sample of decoded) {
        byIndex.set(sample.frameIndex, sample);
      }

      const loopResult = auditLoopContinuity({
        loopMode: settings.loopMode,
        frameStart: byIndex.get(0) ?? null,
        frameLoopEnd: byIndex.get(totalFrames) ?? null,
        framePenultimate: byIndex.get(totalFrames - 1) ?? null,
        frameMidStepA: byIndex.get(midA) ?? null,
        frameMidStepB: byIndex.get(midB) ?? null,
      });

      const purityFrames = decoded.filter((d) => d.frameIndex < totalFrames);
      const motionCheck = auditMotionActivity(purityFrames);
      const purityResult = auditFramePurityAndFraming({
        frames: purityFrames,
        backgroundMode: settings.backgroundMode,
        sceneCode: scene.code,
      });

      const audit = combineVideoAuditReport({
        sourceChecks,
        loopResult,
        motionCheck,
        purityResult,
      });

      // Auto-save 320x180 visual thumbnail from middle sampled frame for Saved Projects grid
      const thumbSample = byIndex.get(midA) ?? decoded[0];
      if (thumbSample) {
        try {
          const ffmpegBin = await resolveFfmpegBinary('ffmpeg');
          const displayRgba =
            settings.backgroundMode === 'transparent'
              ? compositeAlphaOverCheckerboard(thumbSample.rgba, thumbSample.width, thumbSample.height)
              : thumbSample.rgba;
          const tmpThumbPath = path.join(
            ensureVideoOutputDirs().rootDir,
            `_tmp_thumb_${process.pid}_${Date.now()}.jpg`
          );
          await encodeRgbaBufferToJpg(
            ffmpegBin,
            displayRgba,
            thumbSample.width,
            thumbSample.height,
            tmpThumbPath
          );
          if (fs.existsSync(tmpThumbPath)) {
            saveCatalogThumbnailBuffer(scene.sceneId, fs.readFileSync(tmpThumbPath), this.sessionStore.overrideRoot);
            try {
              fs.unlinkSync(tmpThumbPath);
            } catch {
              // ignore
            }
          }
        } catch {
          // Non-fatal: browser live stage also captures thumbnails automatically
        }
      }

      this.sessionStore.setAudit(audit, tab.tabId);
      this.bridge.broadcastStateSync();
      return { ok: true, tabId: tab.tabId, pixelProbeUsed: true, audit };
    } catch (err) {
      const note = `Pixel probe skipped (${
        err instanceof Error ? err.message : String(err)
      }) — source hygiene audit completed.`;
      const audit = combineVideoAuditReport({
        sourceChecks: [
          ...sourceChecks,
          {
            id: 'pixel_probe_availability',
            label: 'Pixel Audit Probe',
            status: 'warn',
            detail: note,
          },
        ],
      });
      this.sessionStore.setAudit(audit, tab.tabId);
      this.bridge.broadcastStateSync();
      return {
        ok: true,
        tabId: tab.tabId,
        pixelProbeUsed: false,
        pixelProbeNote: note,
        audit,
      };
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Video-native visual inspection protocol (strict <= 10 items in `<VIDEO_OUTPUT_DIR>/drafts/`).
   * Supports `clearFolder: false` multi-tab prefixing (`t1_01_...`, `t2_01_...`) while strictly capping total files <= 10.
   */
  async captureInspectionPackage(
    options?: VideoInspectionPackageOptions
  ): Promise<VideoInspectionPackageResult> {
    return this.draftFifoLock.enqueue(
      () => this.captureInspectionPackageInternal(options),
      () => ({
        ok: false,
        tabId: options?.tabId,
        folderPath: ensureVideoOutputDirs().draftsDir,
        clearedPreviousFiles: false,
        totalItems: 0,
        totalSizeKb: 0,
        maxItems: MAX_GEMINI_VISUAL_ITEMS,
        truncatedKeyframes: 0,
        files: [],
        draftMp4Path: null,
        contactSheetPath: null,
        seamComparePath: null,
        explorerOpened: false,
        dragDropNote: 'Queued video inspection package was cancelled.',
        error: 'Queued video inspection package was cancelled.',
      })
    );
  }

  private async captureInspectionPackageInternal(
    options?: VideoInspectionPackageOptions
  ): Promise<VideoInspectionPackageResult> {
    const dirs = ensureVideoOutputDirs();
    const tab = this.sessionStore.getTabState(options?.tabId);
    const scene = tab.scene;
    if (!scene) {
      return {
        ok: false,
        tabId: tab.tabId,
        folderPath: dirs.draftsDir,
        clearedPreviousFiles: false,
        totalItems: 0,
        totalSizeKb: 0,
        maxItems: MAX_GEMINI_VISUAL_ITEMS,
        truncatedKeyframes: 0,
        files: [],
        draftMp4Path: null,
        contactSheetPath: null,
        seamComparePath: null,
        explorerOpened: false,
        dragDropNote: 'No active video scene loaded.',
        error: 'No video scene loaded in this tab. Call create_or_update_scene first.',
      };
    }

    const { settings } = tab;
    const targetTotalFrames = Math.max(2, Math.round(settings.durationSec * settings.fps));
    const plan = computeInspectionPlan({
      totalFrames: targetTotalFrames,
      loopMode: settings.loopMode,
      includeDraftVideo: options?.includeDraftVideo,
      includeContactSheet: options?.includeContactSheet,
      includeSeamCompare: options?.includeSeamCompare,
      keyframePercents: options?.keyframePercents,
      keyframeFrames: options?.keyframeFrames,
      maxItems: MAX_GEMINI_VISUAL_ITEMS,
    });

    const clearFolder = options?.clearFolder !== false;
    if (clearFolder) {
      cleanStaleDraftFiles(dirs.draftsDir);
    }

    const namePrefix = clearFolder ? '' : `${makeShortTabPrefix(tab.tabId)}_`;
    const files: VideoInspectionFileItem[] = [];
    const warnings: string[] = [];
    let nextIndex = 1;
    let draftMp4Path: string | null = null;
    let contactSheetPath: string | null = null;
    let seamComparePath: string | null = null;
    const padIdx = (n: number) => String(n).padStart(2, '0');

    if (plan.includeDraftVideo || plan.includeContactSheet) {
      const draftFilename = `${namePrefix}${padIdx(nextIndex)}_draft_preview.mp4`;
      const sheetIndex = plan.includeDraftVideo ? nextIndex + 1 : nextIndex;
      const sheetFilename = `${namePrefix}${padIdx(sheetIndex)}_contact_sheet_3x3.jpg`;

      const draftRes = await this.renderDraftInternal({
        tabId: tab.tabId,
        draftResolution: options?.draftResolution,
        draftFileName: draftFilename,
        contactSheetFileName: sheetFilename,
        includeContactSheet: plan.includeContactSheet,
        clearDrafts: false,
      });

      if (!draftRes.ok) {
        return {
          ok: false,
          tabId: tab.tabId,
          folderPath: dirs.draftsDir,
          clearedPreviousFiles: clearFolder,
          totalItems: 0,
          totalSizeKb: 0,
          maxItems: plan.maxItems,
          truncatedKeyframes: plan.truncatedKeyframes,
          files: [],
          draftMp4Path: null,
          contactSheetPath: null,
          seamComparePath: null,
          explorerOpened: false,
          dragDropNote: draftRes.error || 'Draft inspection render failed.',
          error: draftRes.error || 'Draft inspection render failed.',
        };
      }

      if (plan.includeDraftVideo && draftRes.outputPath && draftRes.outputUrl) {
        const aspect = settings.aspectRatio ?? '16:9';
        const dDims = resolveDraftDimensions(options?.draftResolution ?? '480p', aspect);
        draftMp4Path = draftRes.outputPath;
        files.push({
          index: nextIndex++,
          filename: path.basename(draftRes.outputPath),
          fullPath: draftRes.outputPath,
          url: draftRes.outputUrl,
          kind: 'draft-video',
          fileSizeKb: getFileSizeKb(draftRes.outputPath),
          label: `Fast Draft Preview (${dDims.width}×${dDims.height} @ ${DRAFT_FPS}fps, ${settings.durationSec}s)`,
        });
      } else if (!plan.includeDraftVideo && draftRes.outputPath && fs.existsSync(draftRes.outputPath)) {
        try {
          fs.unlinkSync(draftRes.outputPath);
        } catch {
          // ignore
        }
      }

      if (plan.includeContactSheet && draftRes.contactSheetPath && draftRes.contactSheetUrl) {
        contactSheetPath = draftRes.contactSheetPath;
        files.push({
          index: nextIndex++,
          filename: path.basename(draftRes.contactSheetPath),
          fullPath: draftRes.contactSheetPath,
          url: draftRes.contactSheetUrl,
          kind: 'contact-sheet',
          fileSizeKb: getFileSizeKb(draftRes.contactSheetPath),
          label: '3×3 Timestamped Contact Sheet (F0 → F-end)',
        });
      }
    }

    const needStills = plan.includeSeamCompare || plan.keyframes.length > 0;
    if (needStills) {
      let ffmpegBin: string | null = null;
      try {
        ffmpegBin = await resolveFfmpegBinary('ffmpeg');
      } catch (err) {
        warnings.push(
          `Skipped 720p keyframe/seam stills: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (ffmpegBin) {
        const frameSet = new Set<number>();
        if (plan.includeSeamCompare) {
          frameSet.add(0);
          frameSet.add(targetTotalFrames - 1);
        }
        for (const kf of plan.keyframes) {
          frameSet.add(kf.frameIndex);
        }
        const uniqueFrames = Array.from(frameSet).sort((a, b) => a - b);

        const stillW = settings.aspectRatio === '9:16' ? INSPECTION_STILL_HEIGHT : INSPECTION_STILL_WIDTH;
        const stillH = settings.aspectRatio === '9:16' ? INSPECTION_STILL_WIDTH : INSPECTION_STILL_HEIGHT;
        let browser: Browser | null = null;
        try {
          browser = await withRenderSlot(
            'video',
            scene.engine,
            () => launchHeadlessBrowser(scene.engine),
            undefined,
            { priority: 'fast-lane' }
          );
          const context = await browser.newContext({
            viewport: { width: stillW, height: stillH },
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
      page.on('crash', () => console.error('[render] Chromium page crashed', new Date().toISOString()));
          await page.goto(this.getRunnerUrl(), { waitUntil: 'domcontentloaded', timeout: 15_000 });
          await page.waitForFunction(
            () => Boolean((window as unknown as VmRunnerWindow).__vmRunnerReady),
            null,
            { timeout: 15_000 }
          );

          const initRes = await page.evaluate(
            async (cfg) => {
              const w = window as unknown as VmRunnerWindow;
              if (!w.__vmRenderInit) return { ok: false, error: 'Render runner unavailable' };
              return w.__vmRenderInit(cfg);
            },
            {
              code: scene.code,
              engine: scene.engine,
              width: stillW,
              height: stillH,
              fps: settings.fps,
              durationSec: settings.durationSec,
              loopMode: settings.loopMode,
              introSec: settings.introSec,
              outroSec: settings.outroSec,
              backgroundMode: settings.backgroundMode,
            }
          );

          if (!initRes.ok) {
            throw new Error(initRes.error || 'Failed to initialize 720p inspection renderer.');
          }

          const captureRes = await page.evaluate(
            async (req) => {
              const w = window as unknown as VmRunnerWindow;
              if (!w.__vmCaptureAuditSamples) {
                return { ok: false, samples: [], error: 'Capture hook unavailable' };
              }
              return w.__vmCaptureAuditSamples(req);
            },
            { frameIndices: uniqueFrames, totalFrames: targetTotalFrames }
          );

          try {
            await page.evaluate(() => (window as unknown as VmRunnerWindow).__vmRenderDispose?.());
          } catch {
            // ignore
          }

          if (!captureRes.ok) {
            throw new Error(captureRes.error || 'Failed to capture 720p inspection frames.');
          }

          const byFrame = new Map<number, Uint8Array>();
          for (const sample of captureRes.samples) {
            const rawRgba = new Uint8Array(Buffer.from(sample.rgbaBase64, 'base64'));
            const displayRgba =
              settings.backgroundMode === 'transparent'
                ? compositeAlphaOverCheckerboard(rawRgba, sample.width, sample.height)
                : rawRgba;
            byFrame.set(sample.frameIndex, displayRgba);
          }

          if (plan.includeSeamCompare) {
            const f0Buf = byFrame.get(0);
            const fEndBuf = byFrame.get(targetTotalFrames - 1);
            if (f0Buf && fEndBuf) {
              const tmpLeft = path.join(dirs.rootDir, '_tmp_seam_left.jpg');
              const tmpRight = path.join(dirs.rootDir, '_tmp_seam_right.jpg');
              const seamName = `${namePrefix}${padIdx(nextIndex)}_seam_F0_vs_Fend.jpg`;
              const seamPath = path.join(dirs.draftsDir, seamName);
              assertPathInsideDir(dirs.rootDir, tmpLeft);
              assertPathInsideDir(dirs.rootDir, tmpRight);
              assertPathInsideDir(dirs.draftsDir, seamPath);
              try {
                await encodeRgbaBufferToJpg(ffmpegBin, f0Buf, stillW, stillH, tmpLeft);
                await encodeRgbaBufferToJpg(ffmpegBin, fEndBuf, stillW, stillH, tmpRight);
                try {
                  await execFileAsync(
                    ffmpegBin,
                    buildSeamCompareArgs({
                      leftImagePath: tmpLeft,
                      rightImagePath: tmpRight,
                      outPath: seamPath,
                      withLabels: true,
                    })
                  );
                } catch {
                  await execFileAsync(
                    ffmpegBin,
                    buildSeamCompareArgs({
                      leftImagePath: tmpLeft,
                      rightImagePath: tmpRight,
                      outPath: seamPath,
                      withLabels: false,
                    })
                  );
                }
                if (fs.existsSync(seamPath)) {
                  seamComparePath = seamPath;
                  files.push({
                    index: nextIndex++,
                    filename: seamName,
                    fullPath: seamPath,
                    url: this.buildArtifactUrl('drafts', seamName),
                    kind: 'seam-compare',
                    fileSizeKb: getFileSizeKb(seamPath),
                    label: `Loop Seam Compare (F0 Start vs F${targetTotalFrames - 1} End)`,
                  });
                }
              } finally {
                try {
                  if (fs.existsSync(tmpLeft)) fs.unlinkSync(tmpLeft);
                  if (fs.existsSync(tmpRight)) fs.unlinkSync(tmpRight);
                } catch {
                  // ignore
                }
              }
            }
          }

          for (const kf of plan.keyframes) {
            const buf = byFrame.get(kf.frameIndex);
            if (!buf) continue;
            const pctStr = String(kf.percent).padStart(2, '0');
            const kfName = `${namePrefix}${padIdx(nextIndex)}_kf_${pctStr}pct_F${kf.frameIndex}.jpg`;
            const kfPath = path.join(dirs.draftsDir, kfName);
            assertPathInsideDir(dirs.draftsDir, kfPath);
            await encodeRgbaBufferToJpg(ffmpegBin, buf, stillW, stillH, kfPath);
            files.push({
              index: nextIndex++,
              filename: kfName,
              fullPath: kfPath,
              url: this.buildArtifactUrl('drafts', kfName),
              kind: 'keyframe',
              fileSizeKb: getFileSizeKb(kfPath),
              label: `720p Keyframe ${kf.percent}% (Frame ${kf.frameIndex}/${targetTotalFrames})${
                settings.backgroundMode === 'transparent' ? ' [Alpha Checkerboard]' : ''
              }`,
              frameIndex: kf.frameIndex,
              percent: kf.percent,
            });
          }
        } catch (err) {
          warnings.push(
            `720p keyframe capture warning: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          if (browser) {
            try {
              await browser.close();
            } catch {
              // ignore
            }
          }
        }
      }
    }

    if (!clearFolder) {
      const keepSet = new Set(files.map((f) => f.filename));
      const pruned = enforceDraftsMaxItems(dirs.draftsDir, MAX_GEMINI_VISUAL_ITEMS, keepSet);
      if (pruned > 0) {
        warnings.push(
          `Pruned ${pruned} oldest file(s) in drafts/ to respect Gemini Web Chat's ${MAX_GEMINI_VISUAL_ITEMS}-item cap.`
        );
      }
    }

    if (plan.truncatedKeyframes > 0) {
      warnings.push(
        `Truncated ${plan.truncatedKeyframes} extra keyframe(s) to respect Gemini Web Chat's ${plan.maxItems}-item attachment limit.`
      );
    }

    let explorerOpened = false;
    let reusedExplorerWindow: boolean | undefined;
    if (options?.openDraftsFolder !== false) {
      const opened = await openVideoOutputFolderInOS('drafts');
      explorerOpened = opened.opened;
      reusedExplorerWindow = opened.reusedExistingWindow;
    }

    if (files.length > 0) {
      this.bridge.broadcastInspectionReady({
        count: files.length,
        folderPath: dirs.draftsDir,
        files: files.map((f) => f.filename),
      });
      scheduleWindowsShotsReady(
        'VectorMotion Video — Shots Ready',
        files.length,
        'file',
        10_000,
        (total, unitLabel) => {
          if (this.bridge.isConnected()) {
            this.bridge.broadcastInspectionAlertReady(total, unitLabel);
            return true;
          }
          return false;
        }
      );
    }

    const totalSizeKb = Math.round(files.reduce((sum, f) => sum + f.fileSizeKb, 0) * 10) / 10;

    const dragDropNote =
      files.length > 0
        ? `Ready for visual inspection (${files.length}/${plan.maxItems} items, ${totalSizeKb} KB in ${dirs.draftsDir}). Drag and drop: ${files
            .map((f) => f.filename)
            .join(', ')}`
        : 'No inspection files were produced.';

    return {
      ok: files.length > 0,
      tabId: tab.tabId,
      folderPath: dirs.draftsDir,
      clearedPreviousFiles: clearFolder,
      totalItems: files.length,
      totalSizeKb,
      maxItems: plan.maxItems,
      truncatedKeyframes: plan.truncatedKeyframes,
      files,
      draftMp4Path,
      contactSheetPath,
      seamComparePath,
      explorerOpened,
      reusedExplorerWindow,
      dragDropNote,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}
