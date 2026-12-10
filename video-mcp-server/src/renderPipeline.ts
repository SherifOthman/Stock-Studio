import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import {
  auditFramePurityAndFraming,
  auditLoopContinuity,
  auditSceneSource,
  combineVideoAuditReport,
  type PixelFrameSample,
} from './auditEngine.js';
import type { VideoStudioWebSocketBridge } from './bridge.js';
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
} from './outputPaths.js';
import type { VideoAuditState, VideoSessionStore } from './sessionState.js';
import { appendVideoCatalogEntry, type VideoCatalogEntry } from './videoCatalog.js';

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
  __vmRenderDispose?: () => void;
}

const DRAFT_WIDTH = 640;
const DRAFT_HEIGHT = 360;
const DRAFT_FPS = 15;
const AUDIT_WIDTH = 320;
const AUDIT_HEIGHT = 180;
const MAX_INGEST_PAYLOAD_BYTES = 64 * 1024 * 1024; // 64MB (supports 4K RGBA raw frames)

interface ActiveRenderHandle {
  cancelled: boolean;
  cancel: () => Promise<void>;
}

export interface VideoRenderResult {
  ok: boolean;
  cancelled?: boolean;
  tier: 'draft' | 'final';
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
  frameIndex?: number;
  percent?: number;
}

export interface VideoInspectionPackageOptions {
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
  folderPath: string;
  clearedPreviousFiles: boolean;
  totalItems: number;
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

function sanitizeFileSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'video_scene'
  );
}

function formatTimestampTag(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`;
}

const INSPECTION_STILL_WIDTH = 1280;
const INSPECTION_STILL_HEIGHT = 720;

function cleanStaleDraftFiles(draftsDir: string): void {
  try {
    const entries = fs.readdirSync(draftsDir);
    for (const name of entries) {
      const isManagedDraft =
        (name.startsWith('draft_') && name.endsWith('.mp4')) ||
        (name.startsWith('sheet_') && name.endsWith('.jpg')) ||
        (/^\d{2}_/.test(name) &&
          (name.endsWith('.mp4') || name.endsWith('.jpg') || name.endsWith('.png'))) ||
        (name.startsWith('_tmp_seam_') && name.endsWith('.jpg'));
      if (isManagedDraft) {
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

/** Composite a top-down RGBA frame over a dark neutral checkerboard so transparent halos are unmistakable in JPG inspection stills. */
function compositeAlphaOverCheckerboard(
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

async function encodeRgbaBufferToJpg(
  ffmpegBin: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  outPath: string
): Promise<void> {
  const args = buildRgbaStillJpgArgs({ width, height, outPath, quality: 2 });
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

async function launchHeadlessBrowser(): Promise<Browser> {
  const args =
    process.platform === 'win32'
      ? [
          '--use-gl=angle',
          '--use-angle=d3d11',
          '--enable-webgl',
          '--ignore-gpu-blocklist',
          '--disable-gpu-sandbox',
        ]
      : ['--enable-webgl', '--ignore-gpu-blocklist', '--no-sandbox'];

  const channels: Array<'chrome' | 'msedge' | undefined> =
    process.platform === 'win32' ? ['chrome', 'msedge', undefined] : ['chrome', undefined];

  let lastErr: unknown = null;
  for (const channel of channels) {
    try {
      return await chromium.launch({
        headless: true,
        ...(channel ? { channel } : {}),
        args,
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
  if (!child || child.killed) return;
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
      if (!child.killed) {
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
  private httpPort: number;
  private activeHandle: ActiveRenderHandle | null = null;

  constructor(
    sessionStore: VideoSessionStore,
    bridge: VideoStudioWebSocketBridge,
    httpPort = Number(process.env.VIDEO_MCP_HTTP_PORT || 4120)
  ) {
    this.sessionStore = sessionStore;
    this.bridge = bridge;
    this.httpPort = httpPort;
  }

  setHttpPort(port: number): void {
    this.httpPort = port;
  }

  isBusy(): boolean {
    return this.activeHandle !== null;
  }

  private getRunnerUrl(): string {
    const base = (process.env.VIDEO_STUDIO_UI_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    return `${base}/?renderRunner=1`;
  }

  private buildArtifactUrl(bucket: 'drafts' | 'exports', fileName: string): string {
    return `http://127.0.0.1:${this.httpPort}/artifacts/${bucket}/${encodeURIComponent(
      fileName
    )}?v=${Date.now()}`;
  }

  async cancelActiveRender(): Promise<{ cancelled: boolean; message: string }> {
    const handle = this.activeHandle;
    if (!handle) {
      return { cancelled: false, message: 'No active video render job to cancel.' };
    }
    handle.cancelled = true;
    await handle.cancel();
    this.sessionStore.updateRenderJob({
      status: 'cancelled',
      etaSec: null,
      message: 'Render cancelled cleanly (zero orphan processes).',
    });
    this.bridge.broadcastStateSync();
    return { cancelled: true, message: 'Active video render cancelled cleanly.' };
  }

  async renderDraft(options?: {
    draftFileName?: string;
    contactSheetFileName?: string;
    includeContactSheet?: boolean;
    clearDrafts?: boolean;
  }): Promise<VideoRenderResult> {
    return this.executeRender('draft', options);
  }

  async renderFinal(): Promise<VideoRenderResult> {
    return this.executeRender('final');
  }

  private async executeRender(
    tier: 'draft' | 'final',
    draftOpts?: {
      draftFileName?: string;
      contactSheetFileName?: string;
      includeContactSheet?: boolean;
      clearDrafts?: boolean;
    }
  ): Promise<VideoRenderResult> {
    if (this.activeHandle) {
      return {
        ok: false,
        tier,
        error: 'A video render job is already in progress. Cancel or wait for it to finish.',
      };
    }

    const snapshot = this.sessionStore.getSnapshot();
    const scene = snapshot.scene;
    if (!scene) {
      return {
        ok: false,
        tier,
        error: 'No active video scene loaded. Load a starter or call create_or_update_scene first.',
      };
    }

    const { settings } = snapshot;
    const isDraft = tier === 'draft';
    const width = isDraft ? DRAFT_WIDTH : settings.resolution === '4k' ? 3840 : 1920;
    const height = isDraft ? DRAFT_HEIGHT : settings.resolution === '4k' ? 2160 : 1080;
    const fps = isDraft ? DRAFT_FPS : settings.fps;
    const totalFrames = Math.max(1, Math.round(settings.durationSec * fps));
    const expectedFrameBytes = width * height * 4;
    const useProRes =
      !isDraft && (settings.backgroundMode === 'transparent' || settings.format === 'mov-prores4444');
    const ext = useProRes ? 'mov' : 'mp4';

    const dirs = ensureVideoOutputDirs();
    const bucket = isDraft ? 'drafts' : 'exports';
    const targetDir = isDraft ? dirs.draftsDir : dirs.exportsDir;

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
      this.sessionStore.updateRenderJob({
        status: 'error',
        tier,
        error: msg,
        etaSec: null,
      });
      this.bridge.broadcastStateSync();
      return { ok: false, tier, error: msg };
    }

    const startedAt = Date.now();
    let browser: Browser | null = null;
    let page: Page | null = null;
    let ffmpegProc: ChildProcess | null = null;
    let ingestWss: WebSocketServer | null = null;
    let activeSocket: WebSocket | null = null;
    let framesWritten = 0;
    let lastBroadcastAt = 0;
    let ffmpegStderr = '';

    const handle: ActiveRenderHandle = {
      cancelled: false,
      cancel: async () => {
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
      },
    };
    this.activeHandle = handle;

    this.sessionStore.updateRenderJob({
      status: isDraft ? 'drafting' : 'rendering',
      tier,
      frame: 0,
      totalFrames,
      elapsedSec: 0,
      etaSec: null,
      message: isDraft
        ? `Rendering Fast Draft (${width}×${height} @ ${fps}fps)...`
        : `Rendering Final ${settings.resolution.toUpperCase()} (${width}×${height} @ ${fps}fps)...`,
      error: undefined,
    });
    this.bridge.broadcastStateSync();

    try {
      // 1. Start ephemeral loopback Binary Ingest WebSocket server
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

      // 2. Spawn FFmpeg encoder reading raw RGBA frames from stdin (with -vf vflip for 3D WebGL)
      const ffmpegArgs = buildFfmpegEncodeArgs({
        tier,
        engine: scene.engine,
        width,
        height,
        fps,
        backgroundMode: settings.backgroundMode,
        format: settings.format,
        outPath,
      });

      ffmpegProc = spawn(ffmpegBin, ffmpegArgs, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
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

      // 3. Wire backpressure-aware Binary WS -> FFmpeg stdin streaming
      const streamDonePromise = new Promise<void>((resolve, reject) => {
        ingestWss!.on('connection', (ws) => {
          activeSocket = ws;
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
                ffmpegProc?.stdin?.end();
                resolve();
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

            const finishFrameAck = () => {
              framesWritten++;
              const now = Date.now();
              const elapsedSec = (now - startedAt) / 1000;
              const rate = framesWritten / Math.max(0.05, elapsedSec);
              const remaining = Math.max(0, totalFrames - framesWritten);
              const etaSec = remaining > 0 ? remaining / Math.max(0.1, rate) : 0;

              if (now - lastBroadcastAt >= 250 || framesWritten === totalFrames) {
                lastBroadcastAt = now;
                this.sessionStore.updateRenderJob({
                  frame: framesWritten,
                  totalFrames,
                  elapsedSec: Number(elapsedSec.toFixed(1)),
                  etaSec: Number(etaSec.toFixed(1)),
                });
                this.bridge.broadcastStateSync();
              }

              if (ws.readyState === WebSocket.OPEN) {
                ws.send(handle.cancelled ? 'abort' : 'ok');
              }
            };

            const ok = stdin.write(buf);
            if (ok) {
              finishFrameAck();
            } else {
              stdin.once('drain', finishFrameAck);
            }
          });

          ws.on('error', (err) => {
            if (!handle.cancelled) reject(err);
          });
        });
      });

      // 4. Launch Playwright headless browser & stream frames from /?renderRunner=1
      browser = await launchHeadlessBrowser();
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
      });
      page = await context.newPage();

      const runnerUrl = this.getRunnerUrl();
      await page.goto(runnerUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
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

      const streamRes = await page.evaluate(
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
          frameTimeoutMs: isDraft ? 15_000 : 30_000,
        }
      );

      if (handle.cancelled) {
        throw new Error('Render cancelled');
      }

      if (!streamRes.ok) {
        throw new Error(streamRes.error || 'Headless frame streaming failed.');
      }

      await streamDonePromise;
      const ffmpegCode = await ffmpegExitPromise;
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

      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));

      // 5. Post-render actions: Contact Sheet (Draft) or FFprobe Pillar 4 Audit (Final)
      if (isDraft) {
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
              // Fallback without drawtext if FFmpeg lacks libfreetype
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
            // Non-fatal: Draft MP4 is still ready
          }
        }

        const draftMp4Url = this.buildArtifactUrl('drafts', fileName);
        this.sessionStore.updateArtifacts({
          draftMp4Path: outPath,
          draftMp4Url,
          contactSheetPath: contactSheetPath ?? null,
          contactSheetUrl: contactSheetUrl ?? null,
          renderedAt: new Date().toISOString(),
        });
        this.sessionStore.updateRenderJob({
          status: 'complete',
          tier: 'draft',
          frame: totalFrames,
          totalFrames,
          elapsedSec,
          etaSec: 0,
          message: `Draft ready (${width}×${height} @ ${fps}fps in ${elapsedSec}s).`,
        });
        this.bridge.broadcastStateSync();

        return {
          ok: true,
          tier: 'draft',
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
          probeStats = await probeVideoFile(ffprobeBin, outPath);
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
          this.sessionStore.setAudit(updatedAudit);
        } catch {
          // Non-fatal probe skip
        }
      }

      // Auto-record lightweight metadata-only entry into <VIDEO_OUTPUT_DIR>/video-catalog.json
      let catalogEntry: VideoCatalogEntry | undefined;
      try {
        const saved = appendVideoCatalogEntry({
          title: scene.title,
          engine: scene.engine,
          niche: scene.niche || '',
          summary: scene.description || '',
          tags: scene.tags || [],
          backgroundMode: settings.backgroundMode,
          resolution: settings.resolution,
          fps: settings.fps,
          durationSec: settings.durationSec,
          loopMode: settings.loopMode,
          exportFilename: fileName,
        });
        catalogEntry = saved.entry;
      } catch {
        // Non-fatal: final render output is still valid
      }

      const finalOutputUrl = this.buildArtifactUrl(bucket, fileName);
      this.sessionStore.updateArtifacts({
        finalOutputPath: outPath,
        finalOutputUrl,
        renderedAt: new Date().toISOString(),
      });
      this.sessionStore.updateRenderJob({
        status: 'complete',
        tier: 'final',
        frame: totalFrames,
        totalFrames,
        elapsedSec,
        etaSec: 0,
        message: `Final ${settings.resolution.toUpperCase()} ${ext.toUpperCase()} exported in ${elapsedSec}s.`,
      });
      this.bridge.broadcastStateSync();

      return {
        ok: true,
        tier: 'final',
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

      // Clean up partial incomplete file on cancel/error
      if (fs.existsSync(outPath)) {
        try {
          fs.unlinkSync(outPath);
        } catch {
          // ignore
        }
      }

      if (wasCancelled) {
        this.sessionStore.updateRenderJob({
          status: 'cancelled',
          tier,
          etaSec: null,
          message: 'Render cancelled cleanly.',
        });
        this.bridge.broadcastStateSync();
        return { ok: false, cancelled: true, tier, error: 'Render cancelled by user.' };
      }

      this.sessionStore.updateRenderJob({
        status: 'error',
        tier,
        etaSec: null,
        error: errMsg,
        message: `Render failed: ${errMsg}`,
      });
      this.bridge.broadcastStateSync();
      return { ok: false, tier, error: errMsg };
    } finally {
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
      }
      this.activeHandle = null;
    }
  }

  /**
   * Executes the deterministic Video Audit Engine (Pillar 1 source hygiene + Pillars 2 & 3 pixel probe).
   * Gracefully falls back to source-only audit if the local UI or Chromium is unavailable.
   */
  async runSceneAudit(options?: { includePixelProbe?: boolean }): Promise<VideoAuditRunResult> {
    const snapshot = this.sessionStore.getSnapshot();
    const scene = snapshot.scene;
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
            detail: 'Load a starter or call set_video_scene before running audit.',
          },
        ],
      };
      this.sessionStore.setAudit(emptyAudit);
      this.bridge.broadcastStateSync();
      return { ok: false, pixelProbeUsed: false, audit: emptyAudit };
    }

    const { settings } = snapshot;
    const sourceChecks = auditSceneSource(scene.code, scene.engine);
    const includePixelProbe = options?.includePixelProbe !== false;

    if (!includePixelProbe) {
      const audit = combineVideoAuditReport({ sourceChecks });
      this.sessionStore.setAudit(audit);
      this.bridge.broadcastStateSync();
      return { ok: true, pixelProbeUsed: false, audit };
    }

    // Attempt fast 320x180 headless pixel capture for Pillar 2 (Loop MAE) & Pillar 3 (Purity/Exposure)
    const totalFrames = Math.max(4, Math.round(settings.durationSec * settings.fps));
    const midA = Math.floor(totalFrames * 0.5);
    const midB = Math.min(totalFrames - 1, midA + 1);
    const frameIndices =
      settings.loopMode === 'seamless'
        ? [0, midA, midB, totalFrames - 1, totalFrames]
        : [0, Math.floor(totalFrames * 0.35), midA, totalFrames - 1];

    let browser: Browser | null = null;
    try {
      browser = await launchHeadlessBrowser();
      const context = await browser.newContext({
        viewport: { width: AUDIT_WIDTH, height: AUDIT_HEIGHT },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      await page.goto(this.getRunnerUrl(), { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await page.waitForFunction(
        () => Boolean((window as unknown as VmRunnerWindow).__vmRunnerReady),
        null,
        { timeout: 10_000 }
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
      const purityResult = auditFramePurityAndFraming({
        frames: purityFrames,
        backgroundMode: settings.backgroundMode,
      });

      const audit = combineVideoAuditReport({
        sourceChecks,
        loopResult,
        purityResult,
      });
      this.sessionStore.setAudit(audit);
      this.bridge.broadcastStateSync();
      return { ok: true, pixelProbeUsed: true, audit };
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
      this.sessionStore.setAudit(audit);
      this.bridge.broadcastStateSync();
      return { ok: true, pixelProbeUsed: false, pixelProbeNote: note, audit };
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
   * Video-native visual inspection protocol (mirroring SVG's flat-wiped inspection-shots UX).
   * Saves <= 10 numbered flat files into `<VIDEO_OUTPUT_DIR>/drafts/` for drag-and-drop into Gemini Web Chat:
   * - Default 2-item pack: `01_draft_preview.mp4` + `02_contact_sheet_3x3.jpg`
   * - Optional `seamCompare`: side-by-side `F0 vs F-end` seamless loop check (`NN_seam_F0_vs_Fend.jpg`)
   * - Optional crisp 720p targeted keyframe stills (`NN_kf_XXpct_FYYY.jpg`, with checkerboard behind transparent alpha)
   */
  async captureInspectionPackage(
    options?: VideoInspectionPackageOptions
  ): Promise<VideoInspectionPackageResult> {
    const dirs = ensureVideoOutputDirs();
    const snapshot = this.sessionStore.getSnapshot();
    const scene = snapshot.scene;
    if (!scene) {
      return {
        ok: false,
        folderPath: dirs.draftsDir,
        clearedPreviousFiles: false,
        totalItems: 0,
        maxItems: MAX_GEMINI_VISUAL_ITEMS,
        truncatedKeyframes: 0,
        files: [],
        draftMp4Path: null,
        contactSheetPath: null,
        seamComparePath: null,
        explorerOpened: false,
        dragDropNote: 'No active video scene loaded.',
        error: 'No active video scene loaded. Load a starter or call create_or_update_scene first.',
      };
    }

    const { settings } = snapshot;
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

    const files: VideoInspectionFileItem[] = [];
    const warnings: string[] = [];
    let nextIndex = 1;
    let draftMp4Path: string | null = null;
    let contactSheetPath: string | null = null;
    let seamComparePath: string | null = null;

    const padIdx = (n: number) => String(n).padStart(2, '0');

    // 1. Draft MP4 + 3x3 Contact Sheet (if requested)
    if (plan.includeDraftVideo || plan.includeContactSheet) {
      const draftFilename = `${padIdx(nextIndex)}_draft_preview.mp4`;
      const sheetIndex = plan.includeDraftVideo ? nextIndex + 1 : nextIndex;
      const sheetFilename = `${padIdx(sheetIndex)}_contact_sheet_3x3.jpg`;

      const draftRes = await this.renderDraft({
        draftFileName: draftFilename,
        contactSheetFileName: sheetFilename,
        includeContactSheet: plan.includeContactSheet,
        clearDrafts: false, // already cleared above if requested
      });

      if (!draftRes.ok) {
        return {
          ok: false,
          folderPath: dirs.draftsDir,
          clearedPreviousFiles: clearFolder,
          totalItems: 0,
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
        draftMp4Path = draftRes.outputPath;
        files.push({
          index: nextIndex++,
          filename: path.basename(draftRes.outputPath),
          fullPath: draftRes.outputPath,
          url: draftRes.outputUrl,
          kind: 'draft-video',
          label: `Fast Draft Preview (640×360 @ 15fps, ${settings.durationSec}s)`,
        });
      } else if (!plan.includeDraftVideo && draftRes.outputPath && fs.existsSync(draftRes.outputPath)) {
        // Remove temporary draft MP4 if only contact sheet was requested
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
          label: '3×3 Timestamped Contact Sheet (F0 → F-end)',
        });
      }
    }

    // 2. Crisp 720p Seam Compare & Targeted Keyframes (single Playwright pass)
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

        let browser: Browser | null = null;
        try {
          browser = await launchHeadlessBrowser();
          const context = await browser.newContext({
            viewport: { width: INSPECTION_STILL_WIDTH, height: INSPECTION_STILL_HEIGHT },
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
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
              width: INSPECTION_STILL_WIDTH,
              height: INSPECTION_STILL_HEIGHT,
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

          // Write optional side-by-side F0 vs F-end seam comparison image
          if (plan.includeSeamCompare) {
            const f0Buf = byFrame.get(0);
            const fEndBuf = byFrame.get(targetTotalFrames - 1);
            if (f0Buf && fEndBuf) {
              const tmpLeft = path.join(dirs.draftsDir, '_tmp_seam_left.jpg');
              const tmpRight = path.join(dirs.draftsDir, '_tmp_seam_right.jpg');
              const seamName = `${padIdx(nextIndex)}_seam_F0_vs_Fend.jpg`;
              const seamPath = path.join(dirs.draftsDir, seamName);
              assertPathInsideDir(dirs.draftsDir, tmpLeft);
              assertPathInsideDir(dirs.draftsDir, tmpRight);
              assertPathInsideDir(dirs.draftsDir, seamPath);
              try {
                await encodeRgbaBufferToJpg(
                  ffmpegBin,
                  f0Buf,
                  INSPECTION_STILL_WIDTH,
                  INSPECTION_STILL_HEIGHT,
                  tmpLeft
                );
                await encodeRgbaBufferToJpg(
                  ffmpegBin,
                  fEndBuf,
                  INSPECTION_STILL_WIDTH,
                  INSPECTION_STILL_HEIGHT,
                  tmpRight
                );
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

          // Write targeted crisp 720p keyframes
          for (const kf of plan.keyframes) {
            const buf = byFrame.get(kf.frameIndex);
            if (!buf) continue;
            const pctStr = String(kf.percent).padStart(2, '0');
            const kfName = `${padIdx(nextIndex)}_kf_${pctStr}pct_F${kf.frameIndex}.jpg`;
            const kfPath = path.join(dirs.draftsDir, kfName);
            assertPathInsideDir(dirs.draftsDir, kfPath);
            await encodeRgbaBufferToJpg(
              ffmpegBin,
              buf,
              INSPECTION_STILL_WIDTH,
              INSPECTION_STILL_HEIGHT,
              kfPath
            );
            files.push({
              index: nextIndex++,
              filename: kfName,
              fullPath: kfPath,
              url: this.buildArtifactUrl('drafts', kfName),
              kind: 'keyframe',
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

    const dragDropNote =
      files.length > 0
        ? `Ready for visual inspection (${files.length}/${plan.maxItems} items in ${dirs.draftsDir}). Drag and drop these numbered file(s) into chat: ${files
            .map((f) => f.filename)
            .join(', ')}`
        : 'No inspection files were produced.';

    return {
      ok: files.length > 0,
      folderPath: dirs.draftsDir,
      clearedPreviousFiles: clearFolder,
      totalItems: files.length,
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
