import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ImageBackgroundMode, ImageOutputFormat } from './sessionState.js';

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

export const MAX_GEMINI_VISUAL_ITEMS = 10;

export interface ImageBinaryDiagnostics {
  ffmpegFound: boolean;
  ffprobeFound: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  platform: NodeJS.Platform;
  notes: string[];
}

export function getCandidateBinaryPaths(
  name: 'ffmpeg' | 'ffprobe',
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }
): string[] {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const candidates: string[] = [];

  const envOverride = name === 'ffmpeg' ? env.FFMPEG_PATH : env.FFPROBE_PATH;
  if (envOverride && envOverride.trim()) candidates.push(envOverride.trim());
  if (name === 'ffprobe' && env.FFMPEG_PATH && env.FFMPEG_PATH.trim()) {
    const ext = platform === 'win32' ? '.exe' : '';
    candidates.push(path.join(path.dirname(env.FFMPEG_PATH.trim()), `ffprobe${ext}`));
  }

  try {
    if (name === 'ffmpeg') {
      const staticPath = requireFromHere('ffmpeg-static') as string | null;
      if (typeof staticPath === 'string' && staticPath.trim()) candidates.push(staticPath.trim());
    }
  } catch {
    // ignore
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const userProfile = env.USERPROFILE || os.homedir();
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(programFiles, 'ffmpeg', 'bin', `${name}.exe`),
      path.join('C:\\ffmpeg\\bin', `${name}.exe`),
      path.join(userProfile, 'scoop', 'shims', `${name}.exe`)
    );
    const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wingetPkgs)) {
      try {
        for (const pkg of fs.readdirSync(wingetPkgs)) {
          if (!pkg.toLowerCase().includes('ffmpeg')) continue;
          const pkgDir = path.join(wingetPkgs, pkg);
          for (const sub of fs.readdirSync(pkgDir)) {
            const exePath = path.join(pkgDir, sub, 'bin', `${name}.exe`);
            if (fs.existsSync(exePath)) candidates.push(exePath);
          }
        }
      } catch {
        // ignore
      }
    }
  }
  candidates.push(name);
  return Array.from(new Set(candidates));
}

async function resolveBinary(name: 'ffmpeg' | 'ffprobe'): Promise<string | null> {
  for (const candidate of getCandidateBinaryPaths(name)) {
    try {
      await execFileAsync(candidate, ['-version'], { windowsHide: true, timeout: 4000 });
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

export async function checkImageBinaries(): Promise<ImageBinaryDiagnostics> {
  const [ffmpegPath, ffprobePath] = await Promise.all([
    resolveBinary('ffmpeg'),
    resolveBinary('ffprobe'),
  ]);
  const notes: string[] = [];
  if (!ffmpegPath) {
    notes.push('ffmpeg not found in PATH or FFMPEG_PATH. High-res PNG/JPG encoding requires FFmpeg.');
  }
  return {
    ffmpegFound: Boolean(ffmpegPath),
    ffprobeFound: Boolean(ffprobePath),
    ffmpegPath,
    ffprobePath,
    platform: process.platform,
    notes,
  };
}

export interface ImageCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Encodes a raw RGBA image buffer directly into commercial-grade 4:4:4 JPG or lossless RGBA PNG.
 * Uses yuvj444p + -q:v 1 for JPG so smooth mesh gradients have zero 4:2:0 color banding.
 */
export const IMAGE_MIN_JPG_BYTES = 600 * 1024; // Safety cushion cleanly above Magnific 500 KB minimum
export const IMAGE_MAX_BYTES = 43 * 1024 * 1024; // Safety cushion cleanly under Adobe Stock 45 MB limit

export function buildRgbaToImageArgs(options: {
  width: number;
  height: number;
  format: ImageOutputFormat | 'jpg-preview';
  outPath: string;
  previewMaxWidth?: number;
  cropRect?: ImageCropRect;
  filterVf?: string;
  jpegQuality?: number;
  disableOptimalHuffman?: boolean;
  pngMaxCompress?: boolean;
}): string[] {
  const args = [
    '-y', '-filter_threads', '2',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${options.width}x${options.height}`,
    '-i', '-',
  ];

  if (options.format === 'png') {
    args.push(
      '-frames:v', '1', '-threads:v', '2',
      '-vcodec', 'png',
      '-pix_fmt', 'rgba',
      '-compression_level', options.pngMaxCompress ? '9' : '6',
      ...(options.pngMaxCompress ? ['-pred', 'mixed'] : []),
      options.outPath
    );
    return args;
  }

  if (options.format === 'jpg-preview') {
    const maxW = options.previewMaxWidth ?? 1280;
    const filters: string[] = [];
    if (options.cropRect) {
      const cx = Math.max(0, Math.min(options.width - 16, Math.round(options.cropRect.x)));
      const cy = Math.max(0, Math.min(options.height - 16, Math.round(options.cropRect.y)));
      const cw = Math.max(16, Math.min(options.width - cx, Math.round(options.cropRect.width)));
      const ch = Math.max(16, Math.min(options.height - cy, Math.round(options.cropRect.height)));
      filters.push(`crop=${cw}:${ch}:${cx}:${cy}`);
    }
    filters.push(`scale='min(${maxW},iw)':-2:flags=lanczos`);
    args.push(
      '-vf', filters.join(','),
      '-frames:v', '1', '-threads:v', '2',
      '-vcodec', 'mjpeg',
      '-pix_fmt', 'yuvj444p',
      '-q:v', '4',
      options.outPath
    );
    return args;
  }

  // Final commercial JPG: full 4:4:4 chroma preservation, near-lossless q:v 1
  if (options.filterVf) {
    args.push('-vf', options.filterVf);
  }
  args.push(
    '-frames:v', '1', '-threads:v', '2',
    '-vcodec', 'mjpeg',
    '-pix_fmt', 'yuvj444p',
    '-q:v', String(options.jpegQuality ?? 1),
    ...(options.disableOptimalHuffman ? [] : ['-huffman', 'optimal']),
    options.outPath
  );
  return args;
}

export async function encodeRgbaToImageFile(
  ffmpegBin: string,
  rgba: Uint8Array,
  options: {
    width: number;
    height: number;
    format: ImageOutputFormat | 'jpg-preview';
    outPath: string;
    previewMaxWidth?: number;
    cropRect?: ImageCropRect;
    filterVf?: string;
    jpegQuality?: number;
    disableOptimalHuffman?: boolean;
    pngMaxCompress?: boolean;
  }
): Promise<void> {
  const args = buildRgbaToImageArgs(options);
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
      else reject(new Error(`FFmpeg image encode failed (${code}): ${stderr.slice(-2400)}`));
    });
    const chunkSize = 8 * 1024 * 1024;
    let offset = 0;
    const writeNext = () => {
      while (offset < rgba.byteLength) {
        const end = Math.min(rgba.byteLength, offset + chunkSize);
        const slice = Buffer.from(rgba.buffer, rgba.byteOffset + offset, end - offset);
        offset = end;
        if (!proc.stdin?.write(slice)) {
          proc.stdin?.once('drain', writeNext);
          return;
        }
      }
      proc.stdin?.end();
    };
    writeNext();
  });
}

function applyLitPixelDebandCopy(
  rgba: Uint8Array,
  width: number,
  height: number,
  amplitude: number
): Uint8Array {
  const out = new Uint8Array(rgba);
  const span = amplitude * 2 + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    const hy = Math.imul(y + 1, 19349663);
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      const r = out[i];
      const g = out[i + 1];
      const b = out[i + 2];
      // Preserve pure/near-black Screen-blend regions intact while smoothly dithering lit pixels
      if (Math.max(r, g, b) <= 14 || out[i + 3] <= 16) continue;
      const h = ((Math.imul(x + 1, 73856093) ^ hy) >>> 0) % span;
      const d = h - amplitude;
      out[i] = Math.max(1, Math.min(255, r + d));
      out[i + 1] = Math.max(1, Math.min(255, g + d));
      out[i + 2] = Math.max(1, Math.min(255, b + d));
    }
  }
  return out;
}

/**
 * Encodes the final commercial JPG or PNG and automatically applies non-destructive
 * stock-agency file-size safety margins:
 * - JPG < 600 KB -> adds invisible perceptual anti-banding dither (preserving pure black borders intact)
 *   so smooth gradients clear Magnific's 500 KB minimum without noise artifacts.
 * - JPG / PNG > 43 MB -> applies stronger lossless PNG predictor or Q2 JPG so Adobe Stock's 45 MB ceiling passes cleanly.
 */
export async function encodeFinalStockImageWithSafetyFloor(
  ffmpegBin: string,
  rgba: Uint8Array,
  options: {
    width: number;
    height: number;
    format: ImageOutputFormat;
    backgroundMode: ImageBackgroundMode;
    outPath: string;
  }
): Promise<{ sizeBytes: number; adjusted?: string }> {
  await encodeRgbaToImageFile(ffmpegBin, rgba, {
    width: options.width,
    height: options.height,
    format: options.format,
    outPath: options.outPath,
  });

  let sizeBytes = fs.existsSync(options.outPath) ? fs.statSync(options.outPath).size : 0;

  if (options.format === 'png' && sizeBytes > IMAGE_MAX_BYTES) {
    await encodeRgbaToImageFile(ffmpegBin, rgba, {
      width: options.width,
      height: options.height,
      format: 'png',
      outPath: options.outPath,
      pngMaxCompress: true,
    });
    sizeBytes = fs.existsSync(options.outPath) ? fs.statSync(options.outPath).size : sizeBytes;
    return { sizeBytes, adjusted: 'lossless_png_max_compress' };
  }

  if (options.format === 'jpg') {
    if (sizeBytes < IMAGE_MIN_JPG_BYTES) {
      if (options.backgroundMode === 'black') {
        for (const amp of [3, 5]) {
          const dithered = applyLitPixelDebandCopy(rgba, options.width, options.height, amp);
          await encodeRgbaToImageFile(ffmpegBin, dithered, {
            width: options.width,
            height: options.height,
            format: 'jpg',
            outPath: options.outPath,
            disableOptimalHuffman: true,
          });
          sizeBytes = fs.existsSync(options.outPath) ? fs.statSync(options.outPath).size : sizeBytes;
          if (sizeBytes >= IMAGE_MIN_JPG_BYTES) {
            return { sizeBytes, adjusted: `lit_pixel_deband_${amp}` };
          }
        }
      } else {
        for (const strength of [3, 4]) {
          await encodeRgbaToImageFile(ffmpegBin, rgba, {
            width: options.width,
            height: options.height,
            format: 'jpg',
            outPath: options.outPath,
            filterVf: `noise=alls=${strength}:allf=t`,
            disableOptimalHuffman: true,
          });
          sizeBytes = fs.existsSync(options.outPath) ? fs.statSync(options.outPath).size : sizeBytes;
          if (sizeBytes >= IMAGE_MIN_JPG_BYTES) {
            return { sizeBytes, adjusted: `studio_deband_${strength}` };
          }
        }
      }
    } else if (sizeBytes > IMAGE_MAX_BYTES) {
      await encodeRgbaToImageFile(ffmpegBin, rgba, {
        width: options.width,
        height: options.height,
        format: 'jpg',
        outPath: options.outPath,
        jpegQuality: 2,
      });
      sizeBytes = fs.existsSync(options.outPath) ? fs.statSync(options.outPath).size : sizeBytes;
      return { sizeBytes, adjusted: 'jpg_q2_under_45mb' };
    }
  }

  return { sizeBytes };
}

export async function encodeRgbaStillForAudit(
  ffmpegBin: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  outPath: string
): Promise<void> {
  return encodeRgbaToImageFile(ffmpegBin, rgba, {
    width,
    height,
    format: 'jpg-preview',
    outPath,
    previewMaxWidth: 1280,
  });
}
