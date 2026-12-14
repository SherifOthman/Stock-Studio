import { saveUnifiedReviewShot } from './unifiedBackup';

export type LockedBgMode = 'black' | 'greenscreen' | null;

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
    /lockedBackgroundMode\s*:\s*['"](black|greenscreen|transparent|studio)['"]/i
  );
  if (explicitLock) {
    const mode = explicitLock[1].toLowerCase();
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
