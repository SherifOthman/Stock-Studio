import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  VideoBackgroundMode,
  VideoEngineMode,
  VideoLoopMode,
  VideoOutputFormat,
} from './sessionState.js';

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

export const MAX_GEMINI_VISUAL_ITEMS = 10;

export interface FfmpegEncodeOptions {
  tier: 'draft' | 'final';
  engine: VideoEngineMode;
  width: number;
  height: number;
  fps: number;
  backgroundMode: VideoBackgroundMode;
  format: VideoOutputFormat;
  outPath: string;
}

export interface VideoProbeStats {
  width: number;
  height: number;
  codec: string;
  pixFmt: string;
  frames: number;
  fps: number;
  durationSec: number;
  bitrateMbps: number;
  sizeMB: number;
  sizeBytes: number;
  colorSpace: string | null;
  colorPrimaries: string | null;
  colorTransfer: string | null;
  hasAlpha: boolean;
}

export interface DeliverableAuditCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface VideoBinaryDiagnostics {
  ffmpegFound: boolean;
  ffprobeFound: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  platform: NodeJS.Platform;
  notes: string[];
}

export function getCandidateBinaryPaths(
  name: 'ffmpeg' | 'ffprobe',
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  }
): string[] {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const candidates: string[] = [];

  const envOverride = name === 'ffmpeg' ? env.FFMPEG_PATH : env.FFPROBE_PATH;
  if (envOverride && envOverride.trim()) {
    candidates.push(envOverride.trim());
  }

  // If only FFMPEG_PATH is set and we need ffprobe, check sibling ffprobe(.exe)
  if (name === 'ffprobe' && env.FFMPEG_PATH && env.FFMPEG_PATH.trim()) {
    const ext = platform === 'win32' ? '.exe' : '';
    const sibling = path.join(path.dirname(env.FFMPEG_PATH.trim()), `ffprobe${ext}`);
    candidates.push(sibling);
  }

  // Optional bundled npm binary (ffmpeg-static / ffprobe-static) if installed
  try {
    if (name === 'ffmpeg') {
      const staticPath = requireFromHere('ffmpeg-static') as string | null;
      if (typeof staticPath === 'string' && staticPath.trim()) {
        candidates.push(staticPath.trim());
      }
    } else {
      const mod = requireFromHere('ffprobe-static') as { path?: string } | null;
      if (mod && typeof mod.path === 'string' && mod.path.trim()) {
        candidates.push(mod.path.trim());
      }
    }
  } catch {
    // Optional package not installed
  }

  // Common Windows FFmpeg install locations (WinGet, Scoop, Chocolatey, Manual C:\ffmpeg)
  if (platform === 'win32') {
    const exe = `${name}.exe`;
    const localAppData = env.LOCALAPPDATA || '';
    const userProfile = env.USERPROFILE || '';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const winPaths = [
      path.win32.join('C:\\ffmpeg', 'bin', exe),
      path.win32.join(programFiles, 'ffmpeg', 'bin', exe),
      localAppData ? path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links', exe) : '',
      userProfile ? path.win32.join(userProfile, 'scoop', 'shims', exe) : '',
      path.win32.join('C:\\ProgramData', 'chocolatey', 'bin', exe),
    ].filter(Boolean);
    candidates.push(...winPaths);
  }

  return Array.from(new Set(candidates));
}

export async function resolveFfmpegBinary(name: 'ffmpeg' | 'ffprobe'): Promise<string> {
  // 1. Explicit env override first (highest priority)
  const envOverride =
    name === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH;
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  // 2. System PATH
  try {
    await execFileAsync(name, ['-version']);
    return name;
  } catch {
    // Fall through to bundled & well-known Windows install paths
  }

  // 3. Bundled npm static binary or common Windows paths
  for (const candidate of getCandidateBinaryPaths(name)) {
    if (fs.existsSync(candidate)) {
      try {
        await execFileAsync(candidate, ['-version']);
        return candidate;
      } catch {
        // Keep checking next candidate
      }
    }
  }

  throw new Error(
    `Required binary "${name}" was not found in PATH or common Windows install directories. Install FFmpeg (e.g. winget install Gyan.FFmpeg) or set ${
      name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'
    }.`
  );
}

export async function checkVideoBinaries(): Promise<VideoBinaryDiagnostics> {
  const notes: string[] = [];
  let ffmpegPath: string | null = null;
  let ffprobePath: string | null = null;

  try {
    ffmpegPath = await resolveFfmpegBinary('ffmpeg');
  } catch (err) {
    notes.push(err instanceof Error ? err.message : String(err));
  }

  try {
    ffprobePath = await resolveFfmpegBinary('ffprobe');
  } catch (err) {
    notes.push(err instanceof Error ? err.message : String(err));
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

/**
 * Unified FFmpeg rawvideo RGBA stdin encoder arguments for BOTH Draft Preview and Final Export.
 * - Enforces FFmpeg-side `-vf vflip` for WebGL 3D frames (zero CPU row flipping in JS).
 * - Draft Preview: 854x480 @ 24fps (or 480x854 vertical), bandwidth-optimized `-preset medium -crf 26 -maxrate 650k -bufsize 1300k`.
 * - Final MP4 (studio/black/greenscreen): 1080p/4K (16:9 or 9:16) H.264 High Profile BT.709.
 * - Final Transparent MOV: 10-bit ProRes 4444 (`yuva444p10le`) preserving true alpha === 0.
 */
export function buildFfmpegEncodeArgs(opts: FfmpegEncodeOptions): string[] {
  const args: string[] = [
    '-y',
    '-f',
    'rawvideo',
    '-pixel_format',
    'rgba',
    '-video_size',
    `${opts.width}x${opts.height}`,
    '-framerate',
    String(opts.fps),
    '-i',
    'pipe:0',
  ];

  // Offload WebGL vertical flip cleanly to FFmpeg's native filter thread
  if (opts.engine === '3d-webgl') {
    args.push('-vf', 'vflip');
  }

  if (opts.tier === 'draft') {
    args.push(
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'medium',
      '-crf',
      '26',
      '-maxrate',
      '650k',
      '-bufsize',
      '1300k',
      '-profile:v',
      'high',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-movflags',
      '+faststart',
      opts.outPath
    );
    return args;
  }

  if (opts.backgroundMode === 'transparent' || opts.format === 'mov-prores4444') {
    args.push(
      '-c:v',
      'prores_ks',
      '-profile:v',
      '4',
      '-pix_fmt',
      'yuva444p10le',
      '-vendor',
      'apl0',
      '-bits_per_mb',
      '8000',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      opts.outPath
    );
    return args;
  }

  const is4k = Math.max(opts.width, opts.height) > 1920;
  const level = is4k ? (opts.fps > 30 ? '5.2' : '5.1') : '4.2';
  const maxrate = is4k ? '55M' : '22M';
  const bufsize = is4k ? '110M' : '44M';
  // Reserve CPU and limit lookahead memory on integrated graphics systems.
  const logicalCpus = os.cpus()?.length || 8;
  const stable = process.env.VM_RENDER_MODE !== 'performance';
  const balancedThreads = String(Math.max(1, Math.min(stable ? 4 : 12, Math.floor(logicalCpus * 0.75))));

  const gopFrames = String(Math.max(15, Math.round(opts.fps / 2)));
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-threads',
    balancedThreads,
    ...(stable ? ['-x264-params', 'rc-lookahead=12'] : []),
    '-g',
    gopFrames,
    '-crf',
    '16',
    '-maxrate',
    maxrate,
    '-bufsize',
    bufsize,
    '-pix_fmt',
    'yuv420p',
    '-profile:v',
    'high',
    '-level:v',
    level,
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    '+faststart',
    opts.outPath
  );

  return args;
}

/**
 * Compute 9 evenly-spaced frame indices for a 3x3 Contact Sheet.
 * Always anchors slot 0 = Frame 0 and slot 8 = Frame N-1 so seamless loop start vs end is visually obvious.
 */
export function selectContactSheetFrames(totalFrames: number): number[] {
  const maxIdx = Math.max(0, totalFrames - 1);
  if (maxIdx === 0) return Array(9).fill(0);
  const out: number[] = [];
  for (let i = 0; i < 9; i++) {
    out.push(Math.round((i / 8) * maxIdx));
  }
  return out;
}

/** Build FFmpeg arguments to generate a 3x3 Contact Sheet JPG from a rendered draft/final video. */
export function buildContactSheetArgs(opts: {
  inputVideoPath: string;
  outputJpgPath: string;
  totalFrames: number;
  fps: number;
  loopMode: VideoLoopMode;
  withTimestamps?: boolean;
}): string[] {
  const indices = selectContactSheetFrames(opts.totalFrames);
  const uniqueExpr = indices.map((n) => `eq(n\\,${n})`).join('+');
  const filters: string[] = [
    `select='${uniqueExpr}'`,
    'scale=426:240:flags=lanczos',
  ];

  if (opts.withTimestamps) {
    const loopHint = opts.loopMode === 'seamless' ? 'LOOP ' : '';
    filters.push(
      `drawtext=text='${loopHint}F%{n}  %{pts\\:hms}':x=10:y=10:fontsize=15:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`
    );
  }

  filters.push('tile=3x3:padding=6:margin=8:color=0x0B0F18');

  return [
    '-y',
    '-i',
    opts.inputVideoPath,
    '-vf',
    filters.join(','),
    '-vsync',
    'vfr',
    '-frames:v',
    '1',
    '-q:v',
    '5',
    opts.outputJpgPath,
  ];
}

export interface InspectionPlanInput {
  totalFrames: number;
  loopMode: VideoLoopMode;
  includeDraftVideo?: boolean;
  includeContactSheet?: boolean;
  includeSeamCompare?: boolean;
  keyframePercents?: number[];
  keyframeFrames?: number[];
  maxItems?: number;
}

export interface InspectionKeyframeSpec {
  frameIndex: number;
  percent: number;
}

export interface InspectionPlanResult {
  includeDraftVideo: boolean;
  includeContactSheet: boolean;
  includeSeamCompare: boolean;
  keyframes: InspectionKeyframeSpec[];
  totalItems: number;
  maxItems: number;
  truncatedKeyframes: number;
}

/**
 * Enforces the Gemini Web Chat <=10 attachment cap for video visual inspection packs.
 * Priority order: Draft MP4 (1) + Contact Sheet 3x3 (1) + Seam Compare F0 vs F-end (optional 1) + targeted 720p keyframes (remaining budget).
 */
export function computeInspectionPlan(input: InspectionPlanInput): InspectionPlanResult {
  const maxItems = Math.max(1, Math.min(MAX_GEMINI_VISUAL_ITEMS, input.maxItems ?? MAX_GEMINI_VISUAL_ITEMS));
  const includeDraftVideo = input.includeDraftVideo !== false;
  const includeContactSheet = input.includeContactSheet !== false;
  const includeSeamCompare =
    Boolean(input.includeSeamCompare) && input.loopMode === 'seamless';

  let used = 0;
  const finalDraft = includeDraftVideo && used < maxItems ? (used++, true) : false;
  const finalSheet = includeContactSheet && used < maxItems ? (used++, true) : false;
  const finalSeam = includeSeamCompare && used < maxItems ? (used++, true) : false;

  const remainingSlots = Math.max(0, maxItems - used);
  const maxFrameIdx = Math.max(0, input.totalFrames - 1);
  const rawSpecs: InspectionKeyframeSpec[] = [];
  const seenFrames = new Set<number>();

  if (Array.isArray(input.keyframeFrames)) {
    for (const f of input.keyframeFrames) {
      const clamped = Math.max(0, Math.min(maxFrameIdx, Math.round(Number(f))));
      if (Number.isFinite(clamped) && !seenFrames.has(clamped)) {
        seenFrames.add(clamped);
        const pct = maxFrameIdx > 0 ? Math.round((clamped / maxFrameIdx) * 100) : 0;
        rawSpecs.push({ frameIndex: clamped, percent: pct });
      }
    }
  }

  if (Array.isArray(input.keyframePercents)) {
    for (const p of input.keyframePercents) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(p))));
      if (!Number.isFinite(pct)) continue;
      const idx = Math.round((pct / 100) * maxFrameIdx);
      if (!seenFrames.has(idx)) {
        seenFrames.add(idx);
        rawSpecs.push({ frameIndex: idx, percent: pct });
      }
    }
  }

  const keyframes = rawSpecs.slice(0, remainingSlots);
  const truncatedKeyframes = Math.max(0, rawSpecs.length - keyframes.length);

  return {
    includeDraftVideo: finalDraft,
    includeContactSheet: finalSheet,
    includeSeamCompare: finalSeam,
    keyframes,
    totalItems: used + keyframes.length,
    maxItems,
    truncatedKeyframes,
  };
}

/** Build FFmpeg arguments to encode a single top-down raw RGBA buffer piped on stdin into a crisp JPG still. */
export function buildRgbaStillJpgArgs(opts: {
  width: number;
  height: number;
  outPath: string;
  quality?: number;
}): string[] {
  return [
    '-y',
    '-f',
    'rawvideo',
    '-pixel_format',
    'rgba',
    '-video_size',
    `${opts.width}x${opts.height}`,
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    '-q:v',
    String(opts.quality ?? 5),
    opts.outPath,
  ];
}

/** Build FFmpeg arguments to composite F0 (left) vs F-end (right) side-by-side seam comparison JPG with a 2px center divider. */
export function buildSeamCompareArgs(opts: {
  leftImagePath: string;
  rightImagePath: string;
  outPath: string;
  withLabels?: boolean;
}): string[] {
  const baseScale = 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2:color=0x0B0F18';
  const filter = opts.withLabels
    ? `[0:v]${baseScale},drawtext=text='F0 START':x=14:y=14:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=5,pad=iw+2:ih:0:0:color=0x38BDF8[l];[1:v]${baseScale},drawtext=text='F-END':x=14:y=14:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=5[r];[l][r]hstack=inputs=2`
    : `[0:v]${baseScale},pad=iw+2:ih:0:0:color=0x38BDF8[l];[1:v]${baseScale}[r];[l][r]hstack=inputs=2`;

  return [
    '-y',
    '-i',
    opts.leftImagePath,
    '-i',
    opts.rightImagePath,
    '-filter_complex',
    filter,
    '-frames:v',
    '1',
    '-q:v',
    '5',
    opts.outPath,
  ];
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 0;
  const parts = raw.split('/').map(Number);
  if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] > 0) {
    return parts[0] / parts[1];
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export async function probeVideoFile(
  ffprobeBin: string,
  videoPath: string
): Promise<VideoProbeStats> {
  const { stdout } = await execFileAsync(ffprobeBin, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    videoPath,
  ]);
  const info = JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const vStream = (info.streams || []).find((s) => s.codec_type === 'video');
  if (!vStream) {
    throw new Error('ffprobe found no video stream in rendered output.');
  }
  const format = info.format || {};
  const bytes = Number(format.size || 0);
  const bitRateBps = Number(vStream.bit_rate || format.bit_rate || 0);
  const pixFmt = String(vStream.pix_fmt || '');
  const fps = parseFrameRate(String(vStream.avg_frame_rate || vStream.r_frame_rate || '0'));
  const durationSec = Number(format.duration || vStream.duration || 0);
  const nbFramesRaw = Number(vStream.nb_frames || 0);
  const frames = nbFramesRaw > 0 ? nbFramesRaw : Math.round(durationSec * fps);

  return {
    width: Number(vStream.width || 0),
    height: Number(vStream.height || 0),
    codec: String(vStream.codec_name || ''),
    pixFmt,
    frames,
    fps,
    durationSec,
    bitrateMbps: bitRateBps / 1_000_000,
    sizeMB: bytes / (1024 * 1024),
    sizeBytes: bytes,
    colorSpace: vStream.color_space ? String(vStream.color_space) : null,
    colorPrimaries: vStream.color_primaries ? String(vStream.color_primaries) : null,
    colorTransfer: vStream.color_transfer ? String(vStream.color_transfer) : null,
    hasAlpha: pixFmt.includes('yuva') || pixFmt.includes('rgba') || pixFmt.includes('argb'),
  };
}

/** Pillar 4 Audit: Validate rendered file metadata against commercial microstock deliverables. */
export function auditDeliverableStats(
  stats: VideoProbeStats,
  expected: {
    width: number;
    height: number;
    fps: number;
    totalFrames: number;
    backgroundMode: VideoBackgroundMode;
    format: VideoOutputFormat;
  }
): DeliverableAuditCheck[] {
  const checks: DeliverableAuditCheck[] = [];

  const resMatch = stats.width === expected.width && stats.height === expected.height;
  checks.push({
    id: 'deliverable_resolution',
    label: 'Resolution',
    status: resMatch ? 'pass' : 'fail',
    detail: resMatch
      ? `${stats.width}×${stats.height}`
      : `Expected ${expected.width}×${expected.height}, got ${stats.width}×${stats.height}`,
  });

  const frameDelta = Math.abs(stats.frames - expected.totalFrames);
  checks.push({
    id: 'deliverable_frames',
    label: 'Exact Frame Count',
    status: frameDelta === 0 ? 'pass' : 'fail',
    detail:
      frameDelta === 0
        ? `${stats.frames} frames @ ${stats.fps.toFixed(2)} fps`
        : `Expected ${expected.totalFrames} frames, got ${stats.frames}`,
  });

  const expectAlpha =
    expected.backgroundMode === 'transparent' || expected.format === 'mov-prores4444';
  if (expectAlpha) {
    const okAlpha = stats.codec === 'prores' && stats.pixFmt === 'yuva444p10le';
    checks.push({
      id: 'deliverable_codec',
      label: 'ProRes 4444 Alpha Codec',
      status: okAlpha ? 'pass' : 'fail',
      detail: `${stats.codec} (${stats.pixFmt})`,
    });
  } else {
    const okMp4 = stats.codec === 'h264' && stats.pixFmt === 'yuv420p';
    checks.push({
      id: 'deliverable_codec',
      label: 'H.264 Commercial Codec',
      status: okMp4 ? 'pass' : 'fail',
      detail: `${stats.codec} (${stats.pixFmt})`,
    });

    const okBt709 =
      stats.colorSpace === 'bt709' &&
      stats.colorPrimaries === 'bt709' &&
      stats.colorTransfer === 'bt709';
    checks.push({
      id: 'deliverable_colorspace',
      label: 'BT.709 Color Tags',
      status: okBt709 ? 'pass' : 'warn',
      detail: okBt709
        ? 'bt709 / bt709 / bt709'
        : `Got ${stats.colorSpace ?? 'unknown'} / ${stats.colorPrimaries ?? 'unknown'} / ${stats.colorTransfer ?? 'unknown'}`,
    });
  }

  const minBitrate = expectAlpha ? 40 : 0.15;
  const maxBitrate = expectAlpha ? 950 : Math.max(expected.width, expected.height) > 1920 ? 120 : 45;
  const bitrateOk = stats.bitrateMbps >= minBitrate && stats.bitrateMbps <= maxBitrate;
  checks.push({
    id: 'deliverable_bitrate',
    label: 'Commercial Bitrate',
    status: bitrateOk ? 'pass' : 'warn',
    detail: `${stats.bitrateMbps.toFixed(2)} Mbps (${stats.sizeMB.toFixed(2)} MB)`,
  });

  // Enforce Adobe Stock 3.9 GB (3900 MB) safe file-size ceiling across all agencies
  const sizeOk = stats.sizeMB <= 3850;
  checks.push({
    id: 'deliverable_filesize',
    label: 'Agency File Size Ceiling (<= 3.85 GB)',
    status: sizeOk ? 'pass' : 'fail',
    detail: `${stats.sizeMB.toFixed(2)} MB / 3850 MB max`,
  });

  return checks;
}
