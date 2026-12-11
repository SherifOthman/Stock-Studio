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
  LayerBoundingBox,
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

export interface RulerLayoutMetrics {
  topRulerH: number;
  leftRulerW: number;
  totalWidth: number;
  totalHeight: number;
  artworkOffsetX: number;
  artworkOffsetY: number;
  rulerFontPx: number;
  bboxFontPx: number;
  majorStepX: number;
  majorStepY: number;
  minorStepX: number;
  minorStepY: number;
}

const RULER_STEPS = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000];

/**
 * Picks a clean 1-2-5 adaptive tick step targeting 5–9 labeled major ticks while keeping
 * labels well separated in rendered pixels so coordinates stay razor-sharp after JPEG downscaling.
 */
export function chooseAdaptiveRulerStep(
  viewSpan: number,
  pixelSpan: number,
  minLabelPixelGap: number
): number {
  const safeSpan = Math.max(1, viewSpan);
  const safePx = Math.max(1, pixelSpan);
  for (const step of RULER_STEPS) {
    const tickCount = safeSpan / step;
    const pxGap = (step / safeSpan) * safePx;
    if (tickCount <= 9 && pxGap >= minLabelPixelGap) {
      return step;
    }
  }
  return 2000;
}

/**
 * Computes outward-expanding canvas dimensions for optional banner & coordinate ruler gutters
 * so artwork retains its exact aspect ratio with 0px clipping and 0px occlusion.
 */
export function computeRulerLayout(params: {
  artworkWidth: number;
  artworkHeight: number;
  viewX: number;
  viewY: number;
  viewWidth: number;
  viewHeight: number;
  bannerH: number;
  showRulers: boolean;
}): RulerLayoutMetrics {
  const maxCoord = Math.max(
    Math.abs(params.viewX + params.viewWidth),
    Math.abs(params.viewY + params.viewHeight),
    Math.abs(params.viewX),
    Math.abs(params.viewY)
  );
  const topRulerH = params.showRulers ? 34 : 0;
  const leftRulerW = params.showRulers ? (maxCoord >= 1000 ? 76 : 68) : 0;
  const rulerFontPx = params.artworkWidth >= 1500 ? 16 : params.artworkWidth >= 1200 ? 15 : 14;
  const bboxFontPx = 13;

  const majorStepX = chooseAdaptiveRulerStep(params.viewWidth, params.artworkWidth, 84);
  const majorStepY = chooseAdaptiveRulerStep(params.viewHeight, params.artworkHeight, 44);
  const minorStepX = majorStepX >= 50 ? majorStepX / 2 : majorStepX / 5;
  const minorStepY = majorStepY >= 50 ? majorStepY / 2 : majorStepY / 5;

  return {
    topRulerH,
    leftRulerW,
    totalWidth: params.artworkWidth + leftRulerW,
    totalHeight: params.artworkHeight + params.bannerH + topRulerH,
    artworkOffsetX: leftRulerW,
    artworkOffsetY: params.bannerH + topRulerH,
    rulerFontPx,
    bboxFontPx,
    majorStepX,
    majorStepY,
    minorStepX,
    minorStepY,
  };
}

/**
 * Draws non-occluding outward coordinate ruler gutters along the top & left margins plus
 * subtle dual-tone dashed reference gridlines inside the artwork viewport.
 * Never mutates the SVG document and never covers a single pixel of the inspected artwork.
 */
function drawCoordinateRulerOverlay(
  ctx: CanvasRenderingContext2D,
  layout: RulerLayoutMetrics,
  artworkWidth: number,
  artworkHeight: number,
  viewX: number,
  viewY: number,
  viewWidth: number,
  viewHeight: number,
  bannerH: number
): void {
  const { leftRulerW, topRulerH, rulerFontPx, majorStepX, majorStepY, minorStepX, minorStepY } =
    layout;
  const ox = layout.artworkOffsetX;
  const oy = layout.artworkOffsetY;

  ctx.save();

  // 1. Subtle dual-tone dashed gridlines inside artwork viewport (readable on light AND dark art)
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, artworkWidth, artworkHeight);
  ctx.clip();
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);

  const firstMajorX = Math.ceil(viewX / majorStepX) * majorStepX;
  for (let gx = firstMajorX; gx <= viewX + viewWidth; gx += majorStepX) {
    const px = Math.round(ox + ((gx - viewX) / viewWidth) * artworkWidth) + 0.5;
    if (px <= ox || px >= ox + artworkWidth) continue;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.18)';
    ctx.beginPath();
    ctx.moveTo(px, oy);
    ctx.lineTo(px, oy + artworkHeight);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(248, 250, 252, 0.24)';
    ctx.beginPath();
    ctx.moveTo(px + 1, oy);
    ctx.lineTo(px + 1, oy + artworkHeight);
    ctx.stroke();
  }

  const firstMajorY = Math.ceil(viewY / majorStepY) * majorStepY;
  for (let gy = firstMajorY; gy <= viewY + viewHeight; gy += majorStepY) {
    const py = Math.round(oy + ((gy - viewY) / viewHeight) * artworkHeight) + 0.5;
    if (py <= oy || py >= oy + artworkHeight) continue;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.18)';
    ctx.beginPath();
    ctx.moveTo(ox, py);
    ctx.lineTo(ox + artworkWidth, py);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(248, 250, 252, 0.24)';
    ctx.beginPath();
    ctx.moveTo(ox, py + 1);
    ctx.lineTo(ox + artworkWidth, py + 1);
    ctx.stroke();
  }
  ctx.restore();

  // 2. High-contrast solid dark slate outward ruler gutters
  ctx.fillStyle = '#0B1120';
  ctx.fillRect(0, bannerH, layout.totalWidth, topRulerH);
  ctx.fillRect(0, oy, leftRulerW, artworkHeight);

  // Subtle gutter border hairlines framing the artwork viewport
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, oy - 0.5);
  ctx.lineTo(layout.totalWidth, oy - 0.5);
  ctx.moveTo(ox - 0.5, bannerH);
  ctx.lineTo(ox - 0.5, layout.totalHeight);
  ctx.stroke();

  // Origin corner label "x/y"
  ctx.font = `700 ${Math.max(12, rulerFontPx - 2)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  ctx.fillStyle = '#94A3B8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('x / y', leftRulerW / 2, bannerH + topRulerH / 2);

  // 3. Top X minor ticks
  if (minorStepX > 0) {
    ctx.strokeStyle = '#64748B';
    ctx.lineWidth = 1;
    const firstMinX = Math.ceil(viewX / minorStepX) * minorStepX;
    for (let gx = firstMinX; gx <= viewX + viewWidth + 0.001; gx += minorStepX) {
      const px = ox + ((gx - viewX) / viewWidth) * artworkWidth;
      if (px < ox + 1 || px > ox + artworkWidth - 1) continue;
      const xTick = Math.round(px) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xTick, oy - 6);
      ctx.lineTo(xTick, oy - 1);
      ctx.stroke();
    }
  }

  // Top X major ticks & crisp bold labels
  ctx.font = `700 ${rulerFontPx}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let lastLabelRightX = ox + 4;
  for (let gx = firstMajorX; gx <= viewX + viewWidth + 0.001; gx += majorStepX) {
    const px = ox + ((gx - viewX) / viewWidth) * artworkWidth;
    if (px < ox + 2 || px > ox + artworkWidth - 2) continue;
    const xTick = Math.round(px) + 0.5;
    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xTick, oy - 10);
    ctx.lineTo(xTick, oy - 1);
    ctx.stroke();

    const label = String(Math.round(gx));
    const labelW = ctx.measureText(label).width;
    const drawX = Math.max(ox + labelW / 2 + 4, Math.min(ox + artworkWidth - labelW / 2 - 4, px));
    if (drawX - labelW / 2 >= lastLabelRightX) {
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText(label, drawX, bannerH + topRulerH / 2 - 3);
      lastLabelRightX = drawX + labelW / 2 + 12;
    }
  }

  // 4. Left Y minor ticks
  if (minorStepY > 0) {
    ctx.strokeStyle = '#64748B';
    ctx.lineWidth = 1;
    const firstMinY = Math.ceil(viewY / minorStepY) * minorStepY;
    for (let gy = firstMinY; gy <= viewY + viewHeight + 0.001; gy += minorStepY) {
      const py = oy + ((gy - viewY) / viewHeight) * artworkHeight;
      if (py < oy + 1 || py > oy + artworkHeight - 1) continue;
      const yTick = Math.round(py) + 0.5;
      ctx.beginPath();
      ctx.moveTo(ox - 6, yTick);
      ctx.lineTo(ox - 1, yTick);
      ctx.stroke();
    }
  }

  // Left Y major ticks & crisp bold labels
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  let lastLabelBottomY = oy + 4;
  for (let gy = firstMajorY; gy <= viewY + viewHeight + 0.001; gy += majorStepY) {
    const py = oy + ((gy - viewY) / viewHeight) * artworkHeight;
    if (py < oy + 2 || py > oy + artworkHeight - 2) continue;
    const yTick = Math.round(py) + 0.5;
    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(ox - 10, yTick);
    ctx.lineTo(ox - 1, yTick);
    ctx.stroke();

    const drawY = Math.max(oy + rulerFontPx * 0.65, Math.min(oy + artworkHeight - rulerFontPx * 0.65, py));
    if (drawY - rulerFontPx * 0.55 >= lastLabelBottomY) {
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText(String(Math.round(gy)), ox - 12, drawY);
      lastLabelBottomY = drawY + rulerFontPx * 0.75;
    }
  }

  ctx.restore();
}

const BBOX_OVERLAY_PALETTE = ['#06B6D4', '#F59E0B', '#EC4899', '#10B981'];

/**
 * Draws non-intrusive high-contrast dashed bounding boxes and compact `id [x,y w×h]` labels
 * strictly inside the artwork viewport (capped at top 24 visible intersecting non-backdrop layers).
 */
function drawBboxLabelsOverlay(
  ctx: CanvasRenderingContext2D,
  layout: RulerLayoutMetrics,
  artworkWidth: number,
  artworkHeight: number,
  viewX: number,
  viewY: number,
  viewWidth: number,
  viewHeight: number,
  boxes: LayerBoundingBox[]
): void {
  if (!boxes || boxes.length === 0) return;
  const ox = layout.artworkOffsetX;
  const oy = layout.artworkOffsetY;
  const viewRight = viewX + viewWidth;
  const viewBottom = viewY + viewHeight;
  const viewArea = Math.max(1, viewWidth * viewHeight);

  // Filter to visible intersecting non-backdrop layers, prioritizing detailed/smaller elements
  const visibleIntersecting = boxes
    .filter((b) => {
      if (b.width <= 0 || b.height <= 0) return false;
      if (/^(?:BG|Background)(?:_|\s|$)/i.test(b.layerId)) return false;
      const area = b.width * b.height;
      if (area >= viewArea * 0.94 && boxes.length > 1) return false;
      return b.x < viewRight && b.x + b.width > viewX && b.y < viewBottom && b.y + b.height > viewY;
    })
    .sort((a, b) => a.width * a.height - b.width * b.height)
    .slice(0, 24);

  if (visibleIntersecting.length === 0) return;

  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, artworkWidth, artworkHeight);
  ctx.clip();

  const fontPx = layout.bboxFontPx;
  ctx.font = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  const placedLabelRects: Array<{ x: number; y: number; w: number; h: number }> = [];

  for (let i = 0; i < visibleIntersecting.length; i++) {
    const b = visibleIntersecting[i];
    const color = BBOX_OVERLAY_PALETTE[i % BBOX_OVERLAY_PALETTE.length];

    const rx = ox + ((b.x - viewX) / viewWidth) * artworkWidth;
    const ry = oy + ((b.y - viewY) / viewHeight) * artworkHeight;
    const rw = (b.width / viewWidth) * artworkWidth;
    const rh = (b.height / viewHeight) * artworkHeight;

    // Dark contrast halo + colored dashed box outline
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(11, 17, 32, 0.72)';
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(2, rw), Math.max(2, rh));

    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(2, rw), Math.max(2, rh));
    ctx.restore();

    const shortId = b.layerId.length > 22 ? `${b.layerId.slice(0, 20)}…` : b.layerId;
    const tagText = `${shortId} [${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}×${Math.round(b.height)}]`;
    const padX = 6;
    const tagH = fontPx + 8;
    const tagW = Math.min(artworkWidth - 8, Math.ceil(ctx.measureText(tagText).width) + padX * 2);

    let lx = Math.max(ox + 4, Math.min(ox + artworkWidth - tagW - 4, rx));
    let ly = Math.max(oy + 4, Math.min(oy + artworkHeight - tagH - 4, ry - tagH - 2 < oy + 4 ? ry + 3 : ry - tagH - 2));

    // Simple vertical collision-nudge so labels never stack illegibly
    for (let attempt = 0; attempt < 6; attempt++) {
      const collides = placedLabelRects.some(
        (r) => lx < r.x + r.w + 3 && lx + tagW + 3 > r.x && ly < r.y + r.h + 2 && ly + tagH + 2 > r.y
      );
      if (!collides) break;
      const nextY = ly + tagH + 3;
      if (nextY + tagH <= oy + artworkHeight - 4) {
        ly = nextY;
      } else {
        break;
      }
    }
    placedLabelRects.push({ x: lx, y: ly, w: tagW, h: tagH });

    ctx.fillStyle = 'rgba(11, 17, 32, 0.90)';
    ctx.fillRect(lx, ly, tagW, tagH);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.strokeRect(lx + 0.5, ly + 0.5, tagW - 1, tagH - 1);

    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(tagText, lx + padX, ly + tagH / 2 + 0.5, tagW - padX * 2);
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
  if (lower.endsWith('.mov')) {
    return [{ description: 'QuickTime Video (.mov)', accept: { 'video/quicktime': ['.mov'] } }];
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
    } else if (options?.precomputedExportSvg) {
      preparedSvg = options.precomputedExportSvg;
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
    const showRulers = Boolean(options?.drawCoordinateRuler);
    const rulerLayout = computeRulerLayout({
      artworkWidth: dims.width,
      artworkHeight: dims.height,
      viewX,
      viewY,
      viewWidth: srcWidth,
      viewHeight: srcHeight,
      bannerH,
      showRulers,
    });

    const canvas = document.createElement('canvas');
    canvas.width = rulerLayout.totalWidth;
    canvas.height = rulerLayout.totalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.save();
    ctx.translate(rulerLayout.artworkOffsetX, rulerLayout.artworkOffsetY);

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
    ctx.restore();

    if (showRulers) {
      drawCoordinateRulerOverlay(
        ctx,
        rulerLayout,
        dims.width,
        dims.height,
        viewX,
        viewY,
        srcWidth,
        srcHeight,
        bannerH
      );
    }

    if (options?.showBboxLabels && options.overlayBoundingBoxes && options.overlayBoundingBoxes.length > 0) {
      drawBboxLabelsOverlay(
        ctx,
        rulerLayout,
        dims.width,
        dims.height,
        viewX,
        viewY,
        srcWidth,
        srcHeight,
        options.overlayBoundingBoxes
      );
    }

    if (bannerH > 0 && bannerText) {
      ctx.save();
      ctx.fillStyle = '#0B0F19';
      ctx.fillRect(0, 0, rulerLayout.totalWidth, bannerH);

      // Subtle 1px bottom divider separating label bar from ruler/artwork
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(0, bannerH - 1, rulerLayout.totalWidth, 1);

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
      ctx.fillText(bannerText, 28, bannerH / 2 + 0.5, Math.max(40, rulerLayout.totalWidth - 42));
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
