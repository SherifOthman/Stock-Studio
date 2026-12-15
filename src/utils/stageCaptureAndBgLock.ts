import { saveUnifiedReviewShot } from './unifiedBackup';

export type LockedBgMode = 'black' | 'greenscreen' | 'studio' | 'transparent' | null;

// Read only a small downscaled copy, never the full WebGL buffer.
export function previewHasAlpha(canvas: HTMLCanvasElement): boolean | null {
  try {
    const probe = document.createElement('canvas');
    probe.width = probe.height = 96;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx || !canvas.width || !canvas.height) return null;
    ctx.drawImage(canvas, 0, 0, 96, 96);
    const pixels = ctx.getImageData(0, 0, 96, 96).data;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < 255) return true;
    return false;
  } catch { return null; }
}

export function backgroundOptions<T extends { id: string }>(
  choices: T[], code: string | undefined, lock: LockedBgMode
): T[] {
  const declared = code?.match(/["']?supportedBackgroundModes["']?\s*:\s*\[([^\]]+)\]/i)?.[1];
  const supported = declared?.split(',').map(value => value.replace(/['"\s]/g, '').toLowerCase());
  const matching = choices.filter(({id}) => lock ? id === lock : !supported || supported.includes(id));
  return matching.length ? matching : choices;
}

export interface LockedBackgroundInfo {
  lockedMode: LockedBgMode;
  reason: string | null;
}

/**
 * Inspects scene code for explicit background-mode locks (e.g. Screen/Add
 * pure-black overlays or chroma-key green screens) so incompatible background
 * buttons can be cleanly disabled with an explanatory tooltip.
 */
export function detectLockedBackgroundMode(
  sceneCode?: string | null
): LockedBackgroundInfo {
  if (!sceneCode || typeof sceneCode !== 'string') {
    return { lockedMode: null, reason: null };
  }

  const explicitLock = sceneCode.match(
    /["']?lockedBackgroundMode["']?\s*:\s*['"](black|greenscreen|transparent|studio)['"]/i
  );
  if (explicitLock) {
    const mode = explicitLock[1].toLowerCase();
    if (mode === 'transparent' || mode === 'studio') {
      return { lockedMode: mode, reason: 'Background fixed by the scene.' };
    }
    if (mode === 'black') {
      return {
        lockedMode: 'black',
        reason: 'Locked on pure black for Screen/Add blend compositing',
      };
    }
    if (mode === 'greenscreen') {
      return {
        lockedMode: 'greenscreen',
        reason: 'Locked on chroma green for key compositing',
      };
    }
  }

  const supportedMatch = sceneCode.match(
    /supportedBackgroundModes\s*:\s*\[([^\]]+)\]/i
  );
  if (supportedMatch) {
    const tokens = supportedMatch[1]
      .split(',')
      .map((s) => s.replace(/['"\s]/g, '').toLowerCase())
      .filter(Boolean);
    if (tokens.length === 1) {
      if (tokens[0] === 'black') {
        return {
          lockedMode: 'black',
          reason: 'Locked on pure black for Screen/Add blend compositing',
        };
      }
      if (tokens[0] === 'greenscreen') {
        return {
          lockedMode: 'greenscreen',
          reason: 'Locked on chroma green for key compositing',
        };
      }
    }
  }

  if (!/backgroundMode|isTransparent|isPureBlack|isGreenscreen|supportedBackgroundModes/.test(sceneCode) &&
      /\.background\s*=\s*new\s+(?:THREE|T)\.Color\(\s*(?:0x000000|0|['"]#(?:000|000000|black)['"])\s*\)|setClearColor\(\s*0x000000\s*,\s*1\s*\)/i.test(sceneCode)) {
    return { lockedMode: 'black', reason: 'Black is drawn into this scene. Use Screen blending for overlays.' };
  }

  const supportsAlphaOrStudio =
    /\bisTransparent\b|\bbackgroundMode\s*!==\s*['"]studio['"]|\bbackgroundMode\s*===\s*['"]transparent['"]/.test(
      sceneCode
    );
  const usesAdditive = /THREE\.AdditiveBlending|globalCompositeOperation\s*=\s*['"](?:lighter|screen)['"]/.test(
    sceneCode
  );
  const forcesBlack =
    /setClearColor\(\s*0x000000\s*,\s*1\s*\)|new THREE\.Color\(\s*0x000000\s*\)|fillStyle\s*=\s*['"]#000000['"]/.test(
      sceneCode
    );

  if (!supportsAlphaOrStudio && usesAdditive && forcesBlack) {
    return {
      lockedMode: 'black',
      reason: 'Locked on pure black for Screen/Add blend compositing',
    };
  }

  return { lockedMode: null, reason: null };
}

export function sanitizeShotSlug(raw: string, fallback = 'shot'): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Failed to encode canvas frame to PNG'));
        }
      },
      'image/png',
      1
    );
  });
}

export async function copyCanvasPngWithFallback(
  canvas: HTMLCanvasElement,
  fallbackFilename: string
): Promise<{ status: 'clipboard' | 'saved-review'; filePath?: string }> {
  const blob = await canvasToPngBlob(canvas);
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return { status: 'clipboard' };
    } catch {
      // Clipboard blocked or unfocused; fall back cleanly to unified review-shots
    }
  }
  const saved = await saveUnifiedReviewShot(blob, fallbackFilename);
  return { status: 'saved-review', filePath: saved.filePath };
}

export async function saveCanvasToReviewFolder(
  canvas: HTMLCanvasElement,
  filename: string
): Promise<{ saved: boolean; filename: string; filePath?: string }> {
  const blob = await canvasToPngBlob(canvas);
  return saveUnifiedReviewShot(blob, filename);
}

let activeVideoCaptureFn: (() => Promise<Blob | null>) | null = null;

export function registerVideoStageCapture(fn: (() => Promise<Blob | null>) | null): void {
  activeVideoCaptureFn = fn;
}

export async function copyVideoStageFrameWithFallback(
  fallbackCanvas: HTMLCanvasElement | null,
  fallbackFilename: string
): Promise<{ status: 'clipboard' | 'saved-review'; filePath?: string }> {
  const blob =
    (activeVideoCaptureFn ? await activeVideoCaptureFn() : null) ??
    (fallbackCanvas ? await canvasToPngBlob(fallbackCanvas) : null);
  if (!blob) {
    throw new Error('Could not capture current video frame');
  }
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return { status: 'clipboard' };
    } catch {
      // Clipboard blocked or unfocused; fall back cleanly to unified review-shots
    }
  }
  const saved = await saveUnifiedReviewShot(blob, fallbackFilename);
  return { status: 'saved-review', filePath: saved.filePath };
}

export async function saveVideoStageShot(
  fallbackCanvas: HTMLCanvasElement | null,
  filename: string
): Promise<{ saved: boolean; filename: string; filePath?: string }> {
  const blob =
    (activeVideoCaptureFn ? await activeVideoCaptureFn() : null) ??
    (fallbackCanvas ? await canvasToPngBlob(fallbackCanvas) : null);
  if (!blob) {
    throw new Error('Could not capture current video frame');
  }
  return saveUnifiedReviewShot(blob, filename);
}
