import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import {
  buildAnimatedSvgFrame,
  filterSvgToIsolatedLayers,
  prepareExportSvg,
  prepareIsolatedSnapshotSvg,
} from '../core/document/svgEngine';
import { exportCleanSvg } from '../core/export/exportCleanSvg';
import {
  ArtboardBackgroundMode,
  SnapshotCropRegion,
  SnapshotRenderOptions,
  StudioDocument,
} from '../core/types';

export interface SvgExportOptions {
  filename: string;
  backgroundMode: ArtboardBackgroundMode;
  flattenOpacity?: boolean;
  includeHiddenLayers: boolean;
  clipToArtboard?: boolean;
}

export interface ImageExportOptions {
  filename: string;
  format: 'png' | 'jpg';
  resolutionPreset: '1080p' | '2k' | '4k' | '16mp' | 'native' | 'custom';
  customWidth?: number;
  customHeight?: number;
  backgroundMode: ArtboardBackgroundMode;
  quality?: number;
}

export interface VideoExportOptions {
  filename: string;
  resolutionPreset: '1080p' | '4k';
  fps: 30 | 60;
  duration: number;
  seamlessLoop: boolean;
  backgroundMode: ArtboardBackgroundMode;
  onProgress?: (progress: number, statusText: string) => void;
  signal?: AbortSignal;
}

export interface StudioRenderAdapter {
  readonly kind: 'browser' | 'native-desktop';
  readonly supportsProRes4444: boolean;
  exportSvg(doc: StudioDocument, options: SvgExportOptions): Promise<Blob>;
  exportImage(doc: StudioDocument, options: ImageExportOptions): Promise<Blob>;
  exportVideo(
    doc: StudioDocument,
    options: VideoExportOptions
  ): Promise<{ blob: Blob; mimeType: string; extension: string }>;
  renderSnapshotBase64(
    doc: StudioDocument,
    maxDim?: number,
    crop?: SnapshotCropRegion,
    options?: SnapshotRenderOptions
  ): Promise<string>;
}

function computeTargetDimensions(
  artboardWidth: number,
  artboardHeight: number,
  maxLongEdge: number
): { width: number; height: number } {
  const aspect = artboardWidth / artboardHeight;
  let w: number;
  let h: number;
  if (aspect >= 1) {
    w = maxLongEdge;
    h = Math.round(maxLongEdge / aspect);
  } else {
    h = maxLongEdge;
    w = Math.round(maxLongEdge * aspect);
  }
  // H.264 / WebCodecs requires even pixel dimensions; clamp to >= 2 for ultra-thin crops
  const evenW = Math.max(2, w % 2 === 0 ? w : w - 1);
  const evenH = Math.max(2, h % 2 === 0 ? h : h - 1);
  return {
    width: evenW,
    height: evenH,
  };
}

function svgStringToImage(svgString: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to rasterize SVG frame onto canvas'));
    };
    img.src = url;
  });
}

async function drawSvgToCanvas(
  ctx: CanvasRenderingContext2D,
  svgString: string,
  width: number,
  height: number,
  backgroundMode: ArtboardBackgroundMode,
  backgroundColor: string
): Promise<void> {
  ctx.clearRect(0, 0, width, height);
  if (backgroundMode === 'solid') {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, width, height);
  } else if (backgroundMode === 'black') {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
  } else if (backgroundMode === 'chroma-green') {
    ctx.fillStyle = '#00FF00';
    ctx.fillRect(0, 0, width, height);
  }

  const img = await svgStringToImage(svgString);
  ctx.drawImage(img, 0, 0, width, height);
}

/**
 * Neutral mid-gray checkerboard backdrop (#64748B / #78869B) used during Solo / isolated
 * layer inspection so both light (clouds, highlights, glass) and dark (shadows, foliage)
 * vector details remain clearly visible with zero background interference.
 */
function drawNeutralCheckerboard(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  tileSize = 16
): void {
  const step = Math.max(4, Math.round(tileSize));
  ctx.fillStyle = '#64748B';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#78869B';
  for (let y = 0; y < height; y += step) {
    const row = Math.floor(y / step);
    for (let x = (row % 2) * step; x < width; x += step * 2) {
      ctx.fillRect(x, y, step, step);
    }
  }
}

/**
 * Draws an unobtrusive artboard coordinate tick ruler along the top & left edges
 * plus faint 250px/500px reference gridlines — used EXCLUSIVELY on Vision Critic snapshots
 * so the critic reads exact artboard (x, y) coordinates and left/right orientation cleanly.
 */
function drawCoordinateRulerOverlay(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  viewX: number,
  viewY: number,
  viewWidth: number,
  viewHeight: number
): void {
  const maxSpan = Math.max(viewWidth, viewHeight);
  const step = maxSpan <= 400 ? 50 : maxSpan <= 1100 ? 100 : maxSpan <= 3200 ? 250 : 500;
  const topBarH = 18;
  const leftBarW = 36;

  ctx.save();

  // Faint reference gridlines (dual-tone light/dark hairlines so readable on any background)
  ctx.lineWidth = 1;
  const firstX = Math.ceil(viewX / step) * step;
  const firstY = Math.ceil(viewY / step) * step;

  for (let gx = firstX; gx <= viewX + viewWidth; gx += step) {
    const px = Math.round(((gx - viewX) / viewWidth) * canvasWidth) + 0.5;
    if (px < leftBarW || px > canvasWidth) continue;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.beginPath();
    ctx.moveTo(px, topBarH);
    ctx.lineTo(px, canvasHeight);
    ctx.stroke();
  }

  for (let gy = firstY; gy <= viewY + viewHeight; gy += step) {
    const py = Math.round(((gy - viewY) / viewHeight) * canvasHeight) + 0.5;
    if (py < topBarH || py > canvasHeight) continue;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.beginPath();
    ctx.moveTo(leftBarW, py);
    ctx.lineTo(canvasWidth, py);
    ctx.stroke();
  }

  // Top & left semi-transparent ruler strips
  ctx.fillStyle = 'rgba(10, 14, 24, 0.76)';
  ctx.fillRect(0, 0, canvasWidth, topBarH);
  ctx.fillRect(0, topBarH, leftBarW, Math.max(0, canvasHeight - topBarH));

  // Subtle ruler border hairlines
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
  ctx.beginPath();
  ctx.moveTo(0, topBarH + 0.5);
  ctx.lineTo(canvasWidth, topBarH + 0.5);
  ctx.moveTo(leftBarW + 0.5, 0);
  ctx.lineTo(leftBarW + 0.5, canvasHeight);
  ctx.stroke();

  // Origin corner label "x/y"
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#94A3B8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('x/y', leftBarW / 2, topBarH / 2);

  // Top X ticks & labels
  ctx.fillStyle = '#F8FAFC';
  ctx.strokeStyle = '#CBD5E1';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let lastLabelRightX = leftBarW + 4;
  for (let gx = firstX; gx <= viewX + viewWidth; gx += step) {
    const px = ((gx - viewX) / viewWidth) * canvasWidth;
    if (px < leftBarW + 2 || px > canvasWidth - 6) continue;
    const xTick = Math.round(px) + 0.5;
    ctx.beginPath();
    ctx.moveTo(xTick, topBarH - 5);
    ctx.lineTo(xTick, topBarH);
    ctx.stroke();

    const label = String(Math.round(gx));
    const labelW = ctx.measureText(label).width;
    if (px + 3 >= lastLabelRightX && px + 3 + labelW <= canvasWidth - 2) {
      ctx.fillText(label, px + 3, topBarH / 2 - 0.5);
      lastLabelRightX = px + 3 + labelW + 10;
    }
  }

  // Left Y ticks & labels
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  let lastLabelBottomY = topBarH + 4;
  for (let gy = firstY; gy <= viewY + viewHeight; gy += step) {
    const py = ((gy - viewY) / viewHeight) * canvasHeight;
    if (py < topBarH + 4 || py > canvasHeight - 6) continue;
    const yTick = Math.round(py) + 0.5;
    ctx.beginPath();
    ctx.moveTo(leftBarW - 5, yTick);
    ctx.lineTo(leftBarW, yTick);
    ctx.stroke();

    if (py - 5 >= lastLabelBottomY) {
      ctx.fillText(String(Math.round(gy)), leftBarW - 7, py);
      lastLabelBottomY = py + 11;
    }
  }

  ctx.restore();
}

interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}

interface SaveFilePickerOptions {
  id?: string;
  suggestedName?: string;
  startIn?: unknown;
  types?: FilePickerAcceptType[];
}

interface WritableFileHandleLike {
  name?: string;
  createWritable: () => Promise<{
    write: (data: Blob) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

type ShowSaveFilePickerFn = (options?: SaveFilePickerOptions) => Promise<WritableFileHandleLike>;

const SAVE_HANDLE_DB = 'VectorMotionSaveLocationDB';
const SAVE_HANDLE_STORE = 'handles';
const SAVE_HANDLE_KEY = 'last-export-handle';
const SAVE_PICKER_ID = 'vectormotion-export';

let cachedLastSaveHandle: WritableFileHandleLike | null = null;

function openSaveHandleDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SAVE_HANDLE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SAVE_HANDLE_STORE)) {
          db.createObjectStore(SAVE_HANDLE_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function loadLastSaveHandle(): Promise<WritableFileHandleLike | null> {
  if (cachedLastSaveHandle) return cachedLastSaveHandle;
  const db = await openSaveHandleDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SAVE_HANDLE_STORE, 'readonly');
      const req = tx.objectStore(SAVE_HANDLE_STORE).get(SAVE_HANDLE_KEY);
      req.onsuccess = () => {
        const val = (req.result as WritableFileHandleLike | undefined) ?? null;
        if (val) cachedLastSaveHandle = val;
        resolve(val);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function persistLastSaveHandle(handle: WritableFileHandleLike): Promise<void> {
  cachedLastSaveHandle = handle;
  const db = await openSaveHandleDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(SAVE_HANDLE_STORE, 'readwrite');
      tx.objectStore(SAVE_HANDLE_STORE).put(handle, SAVE_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function buildPickerTypes(filename: string, mimeType: string): FilePickerAcceptType[] | undefined {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.svg')) {
    return [{ description: 'Scalable Vector Graphics (.svg)', accept: { 'image/svg+xml': ['.svg'] } }];
  }
  if (lower.endsWith('.png')) {
    return [{ description: 'PNG Image (.png)', accept: { 'image/png': ['.png'] } }];
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return [{ description: 'JPEG Image (.jpg)', accept: { 'image/jpeg': ['.jpg', '.jpeg'] } }];
  }
  if (lower.endsWith('.mp4')) {
    return [{ description: 'MP4 Video (.mp4)', accept: { 'video/mp4': ['.mp4'] } }];
  }
  if (lower.endsWith('.webm')) {
    return [{ description: 'WebM Video (.webm)', accept: { 'video/webm': ['.webm'] } }];
  }
  if (lower.endsWith('.json')) {
    return [{ description: 'JSON Backup (.json)', accept: { 'application/json': ['.json'] } }];
  }
  if (mimeType) {
    const extMatch = lower.match(/(\.[a-z0-9]+)$/);
    if (extMatch) {
      return [{ description: extMatch[1].toUpperCase(), accept: { [mimeType.split(';')[0]]: [extMatch[1]] } }];
    }
  }
  return undefined;
}

function fallbackAnchorDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export interface BlobDownloadResult {
  saved: boolean;
  cancelled?: boolean;
  filename: string;
}

export async function triggerBlobDownload(
  blob: Blob,
  filename: string
): Promise<BlobDownloadResult> {
  const picker =
    typeof window !== 'undefined'
      ? (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker
      : undefined;

  if (typeof picker === 'function') {
    const types = buildPickerTypes(filename, blob.type);
    const lastHandle = await loadLastSaveHandle();

    const tryPick = async (withStartIn: boolean): Promise<WritableFileHandleLike> => {
      const opts: SaveFilePickerOptions = {
        id: SAVE_PICKER_ID,
        suggestedName: filename,
        ...(types ? { types } : {}),
        ...(withStartIn && lastHandle ? { startIn: lastHandle } : {}),
      };
      return picker(opts);
    };

    try {
      let handle: WritableFileHandleLike;
      try {
        handle = await tryPick(Boolean(lastHandle));
      } catch (firstErr) {
        const name = firstErr instanceof Error ? firstErr.name : '';
        if (name === 'AbortError') {
          return { saved: false, cancelled: true, filename };
        }
        // If startIn handle is stale/deleted/invalid (NotFoundError, InvalidStateError, TypeError),
        // clear cached handle and retry once with persistent picker id alone
        if (lastHandle && name !== 'SecurityError') {
          cachedLastSaveHandle = null;
          handle = await tryPick(false);
        } else {
          throw firstErr;
        }
      }

      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      await persistLastSaveHandle(handle);
      return { saved: true, filename: handle.name || filename };
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError') {
        return { saved: false, cancelled: true, filename };
      }
      // Cross-origin iframe / unsupported security context: fall back seamlessly to <a download>
    }
  }

  fallbackAnchorDownload(blob, filename);
  return { saved: true, filename };
}

export class BrowserRenderAdapter implements StudioRenderAdapter {
  readonly kind = 'browser' as const;
  readonly supportsProRes4444 = false;

  async exportSvg(doc: StudioDocument, options: SvgExportOptions): Promise<Blob> {
    const prepared = exportCleanSvg(doc.svgString, {
      backgroundMode: options.backgroundMode ?? 'solid',
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: options.flattenOpacity ?? false,
      includeHiddenLayers: options.includeHiddenLayers,
      clipToArtboard: options.clipToArtboard ?? true,
    });
    return new Blob([prepared], { type: 'image/svg+xml;charset=utf-8' });
  }

  async exportImage(doc: StudioDocument, options: ImageExportOptions): Promise<Blob> {
    let dims: { width: number; height: number };

    if (options.resolutionPreset === 'custom') {
      const cw = Math.max(64, Math.min(10000, Math.round(options.customWidth ?? doc.artboard.width)));
      const ch = Math.max(64, Math.min(10000, Math.round(options.customHeight ?? doc.artboard.height)));
      dims = { width: cw, height: ch };
    } else if (options.resolutionPreset === 'native') {
      dims = { width: doc.artboard.width, height: doc.artboard.height };
    } else if (options.resolutionPreset === '16mp') {
      // Exact ~16 MP preserving artboard aspect ratio (5334x3000 for 16:9)
      const aspect = doc.artboard.width / Math.max(1, doc.artboard.height);
      const targetPixels = 16_000_000;
      const w = Math.max(64, Math.min(10000, Math.round(Math.sqrt(targetPixels * aspect))));
      const h = Math.max(64, Math.min(10000, Math.round(w / aspect)));
      dims = { width: w, height: h };
    } else {
      const targetLongEdge =
        options.resolutionPreset === '1080p'
          ? 1920
          : options.resolutionPreset === '2k'
            ? 2560
            : 3840;
      dims = computeTargetDimensions(doc.artboard.width, doc.artboard.height, targetLongEdge);
    }

    const effectiveBg: ArtboardBackgroundMode =
      options.format === 'jpg' && options.backgroundMode === 'transparent'
        ? 'solid'
        : options.backgroundMode;

    const preparedSvg = prepareExportSvg(doc.svgString, {
      backgroundMode: effectiveBg,
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: false,
      includeHiddenLayers: false,
    });

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not acquire 2D canvas context');

    await drawSvgToCanvas(
      ctx,
      preparedSvg,
      dims.width,
      dims.height,
      effectiveBg,
      doc.artboard.backgroundColor
    );

    const mime = options.format === 'jpg' ? 'image/jpeg' : 'image/png';
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Image encoding failed'));
        },
        mime,
        options.quality ?? 0.96
      );
    });
  }

  async renderSnapshotBase64(
    doc: StudioDocument,
    maxDim = 960,
    crop?: SnapshotCropRegion,
    options?: SnapshotRenderOptions
  ): Promise<string> {
    const format = options?.format ?? 'jpeg';
    const quality = options?.quality ?? 0.88;
    const targetMaxDim = Math.max(64, Math.min(4096, Math.round(options?.maxDim ?? maxDim ?? 960)));

    const srcWidth = crop ? Math.max(1, crop.width) : doc.artboard.width;
    const srcHeight = crop ? Math.max(1, crop.height) : doc.artboard.height;
    const dims = computeTargetDimensions(srcWidth, srcHeight, targetMaxDim);

    const isolateIds = options?.isolateLayerIds?.filter(Boolean) ?? [];
    const isIsolated = isolateIds.length > 0;
    const resolvedBackdropMode: 'document' | 'checkerboard' | 'solid' =
      options?.backdropMode ?? (isIsolated ? 'solid' : 'document');
    const resolvedSolidColor =
      options?.backdropColor && /^#[0-9a-fA-F]{6}$/.test(options.backdropColor.trim())
        ? options.backdropColor.trim()
        : '#F1F5F9';

    // JPEG has no alpha channel: paint solid document background so transparent regions never turn black
    const effectiveBgMode: ArtboardBackgroundMode =
      resolvedBackdropMode === 'checkerboard' || resolvedBackdropMode === 'solid'
        ? 'transparent'
        : format === 'jpeg' && doc.artboard.backgroundMode === 'transparent'
          ? 'solid'
          : doc.artboard.backgroundMode;
    const effectiveBgColor = doc.artboard.backgroundColor || '#0D1220';

    let preparedSvg: string;
    if (isIsolated) {
      // Non-destructively isolate only the requested layer(s) + ancestor wrappers + <defs>.
      // Do NOT run applyBackgroundOverride so an explicitly isolated BG_* layer is preserved.
      preparedSvg = filterSvgToIsolatedLayers(doc.svgString, isolateIds);
    } else {
      preparedSvg = prepareExportSvg(doc.svgString, {
        backgroundMode: effectiveBgMode,
        backgroundColor: effectiveBgColor,
        flattenOpacity: false,
        includeHiddenLayers: false,
      });
    }

    const viewX = crop ? crop.x : 0;
    const viewY = crop ? crop.y : 0;
    const viewBoxStr = `${viewX} ${viewY} ${srcWidth} ${srcHeight}`;

    if (isIsolated) {
      preparedSvg = prepareIsolatedSnapshotSvg(preparedSvg, {
        viewBox: { x: viewX, y: viewY, width: srcWidth, height: srcHeight },
        outputWidth: dims.width,
        outputHeight: dims.height,
        backdropMode: resolvedBackdropMode,
        backdropColor: resolvedSolidColor,
      });
    } else {
      preparedSvg = preparedSvg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
        const cleaned = attrs
          .replace(/\s+viewBox\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+width\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+height\s*=\s*"[^"]*"/gi, '');
        return `<svg${cleaned} viewBox="${viewBoxStr}" width="${dims.width}" height="${dims.height}">`;
      });
    }

    const bannerText = options?.headerBannerText?.trim();
    const bannerH = bannerText ? 34 : 0;

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height + bannerH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.save();
    if (bannerH > 0) {
      ctx.translate(0, bannerH);
    }

    if (resolvedBackdropMode === 'checkerboard') {
      drawNeutralCheckerboard(ctx, dims.width, dims.height, 16);
      const img = await svgStringToImage(preparedSvg);
      ctx.drawImage(img, 0, 0, dims.width, dims.height);
    } else if (resolvedBackdropMode === 'solid') {
      ctx.fillStyle = resolvedSolidColor;
      ctx.fillRect(0, 0, dims.width, dims.height);
      const img = await svgStringToImage(preparedSvg);
      ctx.drawImage(img, 0, 0, dims.width, dims.height);
    } else {
      await drawSvgToCanvas(
        ctx,
        preparedSvg,
        dims.width,
        dims.height,
        effectiveBgMode,
        effectiveBgColor
      );
    }

    if (options?.drawCoordinateRuler) {
      drawCoordinateRulerOverlay(
        ctx,
        dims.width,
        dims.height,
        crop ? crop.x : 0,
        crop ? crop.y : 0,
        srcWidth,
        srcHeight
      );
    }
    ctx.restore();

    if (bannerH > 0 && bannerText) {
      ctx.save();
      ctx.fillStyle = '#0B0F19';
      ctx.fillRect(0, 0, dims.width, bannerH);

      // Subtle 1px bottom divider separating label bar from artwork
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(0, bannerH - 1, dims.width, 1);

      // Small blue status dot
      ctx.fillStyle = '#3B82F6';
      ctx.beginPath();
      ctx.arc(16, bannerH / 2, 4, 0, Math.PI * 2);
      ctx.fill();

      // Crisp high-contrast label text
      ctx.fillStyle = '#F8FAFC';
      ctx.font = '600 13px Inter, ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(bannerText, 28, bannerH / 2 + 0.5, Math.max(40, dims.width - 42));
      ctx.restore();
    }

    if (format === 'png') {
      return canvas.toDataURL('image/png');
    }
    return canvas.toDataURL('image/jpeg', Math.max(0.1, Math.min(1, quality)));
  }

  async exportVideo(
    doc: StudioDocument,
    options: VideoExportOptions
  ): Promise<{ blob: Blob; mimeType: string; extension: string }> {
    const maxEdge = options.resolutionPreset === '4k' ? 3840 : 1920;
    const { width, height } = computeTargetDimensions(
      doc.artboard.width,
      doc.artboard.height,
      maxEdge
    );

    const supportsWebCodecs =
      typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';

    // Transparent alpha requires WebM VP9 alpha; opaque backgrounds prefer crisp WebCodecs H.264 MP4
    if (options.backgroundMode !== 'transparent' && supportsWebCodecs) {
      try {
        const mp4Blob = await this.encodeMp4WebCodecs(doc, width, height, options);
        return { blob: mp4Blob, mimeType: 'video/mp4', extension: 'mp4' };
      } catch (err) {
        if (options.signal?.aborted) throw err;
        // Fallback smoothly to MediaRecorder WebM if hardware H.264 encoder is unavailable
      }
    }

    const webmBlob = await this.encodeWebmMediaRecorder(doc, width, height, options);
    return { blob: webmBlob, mimeType: 'video/webm', extension: 'webm' };
  }

  private async encodeMp4WebCodecs(
    doc: StudioDocument,
    width: number,
    height: number,
    options: VideoExportOptions
  ): Promise<Blob> {
    const codecCandidates = ['avc1.640028', 'avc1.4d002a', 'avc1.42001f'];
    let selectedCodec: string | null = null;
    const bitrate = width >= 3000 ? 18_000_000 : 10_000_000;

    for (const codec of codecCandidates) {
      const check = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: options.fps,
      });
      if (check.supported) {
        selectedCodec = codec;
        break;
      }
    }
    if (!selectedCodec) {
      throw new Error('No supported H.264 WebCodecs profile available');
    }

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width,
        height,
      },
      fastStart: 'in-memory',
    });

    let encoderError: Error | null = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => {
        encoderError = e instanceof Error ? e : new Error(String(e));
      },
    });

    encoder.configure({
      codec: selectedCodec,
      width,
      height,
      bitrate,
      framerate: options.fps,
    });

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D Canvas unavailable');

    const totalFrames = Math.max(1, Math.round(options.duration * options.fps));
    const frameDurationUs = Math.round(1_000_000 / options.fps);

    for (let i = 0; i < totalFrames; i++) {
      if (options.signal?.aborted) {
        encoder.close();
        throw new Error('Export cancelled');
      }
      if (encoderError) {
        encoder.close();
        throw encoderError;
      }

      const t = options.seamlessLoop
        ? i / totalFrames
        : totalFrames > 1
          ? i / (totalFrames - 1)
          : 0;

      const frameSvg = buildAnimatedSvgFrame(
        doc.svgString,
        doc.motions,
        t,
        options.seamlessLoop,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      await drawSvgToCanvas(
        ctx,
        frameSvg,
        width,
        height,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      const frame = new VideoFrame(canvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });

      const keyFrame = i % options.fps === 0;
      encoder.encode(frame, { keyFrame });
      frame.close();

      // Prevent encoder queue overflow on high resolutions
      while (encoder.encodeQueueSize > 8) {
        await new Promise((r) => setTimeout(r, 8));
      }

      options.onProgress?.(
        (i + 1) / totalFrames,
        `Encoding MP4 frame ${i + 1} / ${totalFrames}`
      );
    }

    await encoder.flush();
    encoder.close();
    muxer.finalize();

    return new Blob([target.buffer], { type: 'video/mp4' });
  }

  private async encodeWebmMediaRecorder(
    doc: StudioDocument,
    width: number,
    height: number,
    options: VideoExportOptions
  ): Promise<Blob> {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Browser video recording is not supported in this environment');
    }

    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    const mimeType =
      mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: options.backgroundMode === 'transparent' });
    if (!ctx) throw new Error('2D Canvas unavailable');

    const stream = canvas.captureStream(options.fps);
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: width >= 3000 ? 16_000_000 : 8_000_000,
    });

    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    const stopped = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      recorder.onerror = () => reject(new Error('MediaRecorder encoding failed'));
    });

    const totalFrames = Math.max(1, Math.round(options.duration * options.fps));
    const frameIntervalMs = 1000 / options.fps;

    recorder.start();

    for (let i = 0; i < totalFrames; i++) {
      if (options.signal?.aborted) {
        recorder.stop();
        throw new Error('Export cancelled');
      }

      const frameStart = performance.now();
      const t = options.seamlessLoop
        ? i / totalFrames
        : totalFrames > 1
          ? i / (totalFrames - 1)
          : 0;

      const frameSvg = buildAnimatedSvgFrame(
        doc.svgString,
        doc.motions,
        t,
        options.seamlessLoop,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      await drawSvgToCanvas(
        ctx,
        frameSvg,
        width,
        height,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      options.onProgress?.(
        (i + 1) / totalFrames,
        `Recording WebM frame ${i + 1} / ${totalFrames}`
      );

      const elapsed = performance.now() - frameStart;
      const waitMs = Math.max(4, frameIntervalMs - elapsed);
      await new Promise((r) => setTimeout(r, waitMs));
    }

    recorder.stop();
    return stopped;
  }
}

export const defaultBrowserRenderAdapter = new BrowserRenderAdapter();
