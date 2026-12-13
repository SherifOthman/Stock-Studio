import { clamp01, seededRandom } from './mathAndMotion';
import type { VideoSdkBackgroundMode } from './types';

export interface Point2D {
  x: number;
  y: number;
}

export interface SmoothCurveLookup {
  pts: Point2D[];
  normalizedArc: number[];
  milestoneU: number[];
  totalLen: number;
}

export interface SampledCurvePoint {
  x: number;
  y: number;
  angle: number;
  maxIndex: number;
  partialPoint: Point2D;
}

/**
 * Paint background strictly honoring commercial microstock backgroundMode:
 * - transparent: clears to exact alpha === 0 (zero fill)
 * - greenscreen: pure #00FF00 chroma key green
 * - black: pure #000000 for Screen/Add overlays
 * - studio: invokes custom studio backdrop callback (or paints luxury navy default)
 */
export function paintBackground2D(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  backgroundMode: VideoSdkBackgroundMode,
  drawStudioBackdrop?: (ctx: CanvasRenderingContext2D, width: number, height: number) => void
): void {
  ctx.clearRect(0, 0, width, height);
  if (backgroundMode === 'transparent') {
    return;
  }
  if (backgroundMode === 'greenscreen') {
    ctx.fillStyle = '#00FF00';
    ctx.fillRect(0, 0, width, height);
    return;
  }
  if (backgroundMode === 'black') {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    return;
  }
  if (drawStudioBackdrop) {
    drawStudioBackdrop(ctx, width, height);
  } else {
    const grad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.46,
      width * 0.06,
      width * 0.5,
      height * 0.5,
      width * 0.65
    );
    grad.addColorStop(0, '#10203d');
    grad.addColorStop(0.55, '#0a1428');
    grad.addColorStop(1, '#050b17');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
}

/** Execute drawing commands in resolution-independent 1920x1080 virtual coordinates. */
export function withVirtualSpace(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D) => void
): void {
  ctx.save();
  ctx.scale(width / 1920, height / 1080);
  draw(ctx);
  ctx.restore();
}

export function drawDotGrid(
  ctx: CanvasRenderingContext2D,
  opts: {
    left?: number;
    top?: number;
    right?: number;
    bottom?: number;
    spacing?: number;
    size?: number;
    color?: string;
  } = {}
): void {
  const left = opts.left ?? 60;
  const top = opts.top ?? 60;
  const right = opts.right ?? 1860;
  const bottom = opts.bottom ?? 1020;
  const spacing = opts.spacing ?? 60;
  const size = opts.size ?? 2;
  const half = size * 0.5;
  ctx.fillStyle = opts.color ?? 'rgba(130, 175, 225, 0.055)';
  for (let gx = left; gx <= right; gx += spacing) {
    for (let gy = top; gy <= bottom; gy += spacing) {
      ctx.fillRect(gx - half, gy - half, size, size);
    }
  }
}

export function drawRoundedTopBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
): void {
  const r = Math.min(radius, w * 0.5, Math.max(0, h));
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
}

function catmullRomPoint(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number
): Point2D {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      0.5 *
      (2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y:
      0.5 *
      (2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
  };
}

export function buildSmoothCurve(
  controlPts: Point2D[],
  samplesPerSeg = 70
): SmoothCurveLookup {
  const pts: Point2D[] = [];
  const milestoneIndices: number[] = [];

  for (let i = 0; i < controlPts.length - 1; i++) {
    const p0 = controlPts[Math.max(0, i - 1)];
    const p1 = controlPts[i];
    const p2 = controlPts[i + 1];
    const p3 = controlPts[Math.min(controlPts.length - 1, i + 2)];

    if (i === 0) milestoneIndices.push(0);
    for (let s = 1; s <= samplesPerSeg; s++) {
      pts.push(catmullRomPoint(p0, p1, p2, p3, s / samplesPerSeg));
      if (s === samplesPerSeg) {
        milestoneIndices.push(pts.length - 1);
      }
    }
  }
  pts.unshift(controlPts[0]);
  for (let m = 1; m < milestoneIndices.length; m++) {
    milestoneIndices[m] += 1;
  }

  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    totalLen += Math.hypot(dx, dy);
    cumLen.push(totalLen);
  }

  const normalizedArc = cumLen.map((l) => (totalLen > 0 ? l / totalLen : 0));
  const milestoneU = milestoneIndices.map((idx) => normalizedArc[idx] ?? 0);

  return { pts, normalizedArc, milestoneU, totalLen };
}

export function sampleSmoothCurve(lookup: SmoothCurveLookup, u: number): SampledCurvePoint {
  const target = clamp01(u);
  const { pts, normalizedArc } = lookup;
  let lo = 0;
  let hi = normalizedArc.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (normalizedArc[mid] <= target) lo = mid;
    else hi = mid;
  }
  const u0 = normalizedArc[lo];
  const u1 = normalizedArc[hi];
  const frac = u1 > u0 ? (target - u0) / (u1 - u0) : 0;
  const pA = pts[lo];
  const pB = pts[hi];
  const x = pA.x + (pB.x - pA.x) * frac;
  const y = pA.y + (pB.y - pA.y) * frac;

  const prev = pts[Math.max(0, lo - 2)];
  const next = pts[Math.min(pts.length - 1, hi + 2)];
  const angle = Math.atan2(next.y - prev.y, next.x - prev.x);

  return { x, y, angle, maxIndex: lo, partialPoint: { x, y } };
}

export function drawGlowingCurve(
  ctx: CanvasRenderingContext2D,
  activePts: Point2D[],
  opts: {
    outerColor?: string;
    midColor?: string;
    coreGradient?: [string, string, string];
    coreWidth?: number;
    disableBloom?: boolean;
  } = {}
): void {
  if (activePts.length < 2) return;
  const strokePath = () => {
    ctx.beginPath();
    ctx.moveTo(activePts[0].x, activePts[0].y);
    for (let i = 1; i < activePts.length; i++) {
      ctx.lineTo(activePts[i].x, activePts[i].y);
    }
  };

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (!opts.disableBloom) {
    strokePath();
    ctx.strokeStyle = opts.outerColor ?? 'rgba(245, 158, 11, 0.22)';
    ctx.lineWidth = (opts.coreWidth ?? 4.5) * 3.8;
    ctx.stroke();

    strokePath();
    ctx.strokeStyle = opts.midColor ?? 'rgba(251, 191, 36, 0.52)';
    ctx.lineWidth = (opts.coreWidth ?? 4.5) * 1.95;
    ctx.stroke();
  }

  const first = activePts[0];
  const last = activePts[activePts.length - 1];
  const gradStops = opts.coreGradient ?? ['#f59e0b', '#ffd166', '#fff3c4'];
  const lineGrad = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
  lineGrad.addColorStop(0, gradStops[0]);
  lineGrad.addColorStop(0.55, gradStops[1]);
  lineGrad.addColorStop(1, gradStops[2]);
  strokePath();
  ctx.strokeStyle = lineGrad;
  ctx.lineWidth = opts.coreWidth ?? 4.5;
  ctx.stroke();
  ctx.restore();
}

export function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angleRad: number,
  scale = 1,
  opts: { fill?: string; glowColor?: string; glowBlur?: number } = {}
): void {
  if (scale <= 0.001) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angleRad);
  ctx.scale(scale, scale);
  if (opts.glowColor && (opts.glowBlur ?? 0) > 0) {
    ctx.shadowColor = opts.glowColor;
    ctx.shadowBlur = opts.glowBlur ?? 14;
  }
  ctx.fillStyle = opts.fill ?? '#fff5cf';
  ctx.beginPath();
  ctx.moveTo(15, 0);
  ctx.lineTo(-11, -11);
  ctx.lineTo(-5, 0);
  ctx.lineTo(-11, 11);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function drawHudArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  startRad: number,
  endRad: number,
  opts: { strokeStyle?: string; lineWidth?: number; dash?: number[] } = {}
): void {
  ctx.save();
  ctx.strokeStyle = opts.strokeStyle ?? 'rgba(56, 189, 248, 0.45)';
  ctx.lineWidth = opts.lineWidth ?? 2;
  ctx.lineCap = 'round';
  if (opts.dash) ctx.setLineDash(opts.dash);
  ctx.beginPath();
  ctx.arc(cx, cy, radius, startRad, endRad);
  ctx.stroke();
  ctx.restore();
}

export function drawAmbientParticles2D(
  ctx: CanvasRenderingContext2D,
  phase: number,
  opts: {
    count?: number;
    seed?: number;
    color?: string;
    maxRadius?: number;
    bounds?: { left: number; top: number; width: number; height: number };
  } = {}
): void {
  const count = opts.count ?? 28;
  const rand = seededRandom(opts.seed ?? 9137);
  const bounds = opts.bounds ?? { left: 120, top: 90, width: 1680, height: 900 };
  const maxR = opts.maxRadius ?? 3.5;

  ctx.save();
  ctx.fillStyle = opts.color ?? 'rgba(148, 210, 255, 0.28)';
  for (let i = 0; i < count; i++) {
    const bx = bounds.left + rand() * bounds.width;
    const by = bounds.top + rand() * bounds.height;
    const r = 1.2 + rand() * maxR;
    const seedPhase = rand() * Math.PI * 2;
    const orbitX = 12 + rand() * 24;
    const orbitY = 8 + rand() * 18;
    const x = bx + Math.sin(phase + seedPhase) * orbitX;
    const y = by + Math.cos(phase + seedPhase * 1.3) * orbitY;
    const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(phase + seedPhase * 2));
    ctx.globalAlpha = pulse * 0.45;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

export function drawGlassCard(
  ctx: CanvasRenderingContext2D,
  opts: {
    x: number;
    y: number;
    width: number;
    height: number;
    radius?: number;
    fillTop?: string;
    fillBottom?: string;
    borderColor?: string;
  }
): void {
  const { x, y, width, height } = opts;
  const r = Math.min(opts.radius ?? 18, width * 0.5, height * 0.5);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();

  const grad = ctx.createLinearGradient(x, y, x, y + height);
  grad.addColorStop(0, opts.fillTop ?? 'rgba(255, 255, 255, 0.14)');
  grad.addColorStop(1, opts.fillBottom ?? 'rgba(255, 255, 255, 0.03)');
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.strokeStyle = opts.borderColor ?? 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

export function drawRadialGlow(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  innerColor = 'rgba(56, 189, 248, 0.35)',
  outerColor = 'rgba(56, 189, 248, 0)'
): void {
  if (radius <= 0) return;
  ctx.save();
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  grad.addColorStop(0, innerColor);
  grad.addColorStop(1, outerColor);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Sample an open or closed Catmull-Rom spline into evenly distributed polyline points.
 */
export function sampleCatmullRom(
  points: Point2D[],
  segments = 96,
  closed = false
): Point2D[] {
  if (points.length < 2) return [...points];
  const n = points.length;
  const segCount = closed ? n : n - 1;
  const totalSamples = Math.max(segCount * 2, Math.round(segments));
  const perSeg = Math.max(2, Math.round(totalSamples / segCount));
  const out: Point2D[] = [];

  for (let i = 0; i < segCount; i++) {
    const p0 = closed ? points[(i - 1 + n) % n] : points[Math.max(0, i - 1)];
    const p1 = points[i % n];
    const p2 = points[(i + 1) % n];
    const p3 = closed ? points[(i + 2) % n] : points[Math.min(n - 1, i + 2)];
    const startS = i === 0 ? 0 : 1;
    for (let s = startS; s <= perSeg; s++) {
      out.push(catmullRomPoint(p0, p1, p2, p3, s / perSeg));
    }
  }
  return out;
}

/**
 * After Effects Trim-Path stroke reveal along a smooth Catmull-Rom curve for `[startT, endT]` in `[0, 1]`.
 */
export function drawTrimmedCurve(
  ctx: CanvasRenderingContext2D,
  points: Point2D[],
  startT: number,
  endT: number,
  opts: {
    closed?: boolean;
    segments?: number;
    strokeStyle?: string | CanvasGradient;
    lineWidth?: number;
    lineCap?: CanvasLineCap;
    glowColor?: string;
    glowBlur?: number;
  } = {}
): void {
  if (points.length < 2) return;
  const s = clamp01(Math.min(startT, endT));
  const e = clamp01(Math.max(startT, endT));
  if (e - s <= 0.0005) return;

  const sampled = sampleCatmullRom(points, opts.segments ?? 96, Boolean(opts.closed));
  if (sampled.length < 2) return;

  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < sampled.length; i++) {
    totalLen += Math.hypot(sampled[i].x - sampled[i - 1].x, sampled[i].y - sampled[i - 1].y);
    cumLen.push(totalLen);
  }
  if (totalLen <= 0.0001) return;

  const targetStart = s * totalLen;
  const targetEnd = e * totalLen;
  const subPts: Point2D[] = [];

  for (let i = 0; i < sampled.length - 1; i++) {
    const d0 = cumLen[i];
    const d1 = cumLen[i + 1];
    const segLen = Math.max(1e-6, d1 - d0);
    if (d1 < targetStart) continue;
    if (d0 > targetEnd) break;

    if (subPts.length === 0) {
      const fStart = clamp01((targetStart - d0) / segLen);
      subPts.push({
        x: sampled[i].x + (sampled[i + 1].x - sampled[i].x) * fStart,
        y: sampled[i].y + (sampled[i + 1].y - sampled[i].y) * fStart,
      });
    }
    if (d1 <= targetEnd) {
      subPts.push(sampled[i + 1]);
    } else {
      const fEnd = clamp01((targetEnd - d0) / segLen);
      subPts.push({
        x: sampled[i].x + (sampled[i + 1].x - sampled[i].x) * fEnd,
        y: sampled[i].y + (sampled[i + 1].y - sampled[i].y) * fEnd,
      });
      break;
    }
  }

  if (subPts.length < 2) return;
  ctx.save();
  ctx.lineCap = opts.lineCap ?? 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = opts.lineWidth ?? 4;
  ctx.strokeStyle = opts.strokeStyle ?? '#38BDF8';
  if (opts.glowColor && (opts.glowBlur ?? 0) > 0) {
    ctx.shadowColor = opts.glowColor;
    ctx.shadowBlur = opts.glowBlur ?? 16;
  }
  ctx.beginPath();
  ctx.moveTo(subPts[0].x, subPts[0].y);
  for (let i = 1; i < subPts.length; i++) {
    ctx.lineTo(subPts[i].x, subPts[i].y);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * Clean bridge to render & animate any SVG path `d` string inside 2D Canvas via native `Path2D`.
 */
export function drawSvgPath(
  ctx: CanvasRenderingContext2D,
  pathData: string,
  opts: {
    x?: number;
    y?: number;
    scale?: number;
    scaleX?: number;
    scaleY?: number;
    rotation?: number;
    fillStyle?: string | CanvasGradient;
    strokeStyle?: string | CanvasGradient;
    lineWidth?: number;
    glowColor?: string;
    glowBlur?: number;
    trimEnd?: number;
    pathTotalLength?: number;
  } = {}
): void {
  if (!pathData.trim() || typeof Path2D === 'undefined') return;
  const path = new Path2D(pathData);
  ctx.save();
  ctx.translate(opts.x ?? 0, opts.y ?? 0);
  if (opts.rotation) ctx.rotate(opts.rotation);
  const sx = opts.scaleX ?? opts.scale ?? 1;
  const sy = opts.scaleY ?? opts.scale ?? 1;
  if (sx !== 1 || sy !== 1) ctx.scale(sx, sy);

  if (opts.glowColor && (opts.glowBlur ?? 0) > 0) {
    ctx.shadowColor = opts.glowColor;
    ctx.shadowBlur = opts.glowBlur ?? 14;
  }
  if (opts.fillStyle) {
    ctx.fillStyle = opts.fillStyle;
    ctx.fill(path);
  }
  if (opts.strokeStyle) {
    ctx.strokeStyle = opts.strokeStyle;
    ctx.lineWidth = opts.lineWidth ?? 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (opts.trimEnd !== undefined && opts.pathTotalLength && opts.pathTotalLength > 0) {
      const vis = clamp01(opts.trimEnd) * opts.pathTotalLength;
      ctx.setLineDash([vis, opts.pathTotalLength]);
      ctx.lineDashOffset = 0;
    }
    ctx.stroke(path);
  }
  ctx.restore();
}

/**
 * Execute a drawing callback under soft depth shadow / ambient glow safely scoped to `ctx.save/restore`.
 */
export function drawSoftShadowLayer(
  ctx: CanvasRenderingContext2D,
  drawFn: (ctx: CanvasRenderingContext2D) => void,
  opts: {
    blur?: number;
    color?: string;
    offsetX?: number;
    offsetY?: number;
  } = {}
): void {
  ctx.save();
  ctx.shadowBlur = opts.blur ?? 24;
  ctx.shadowColor = opts.color ?? 'rgba(0, 0, 0, 0.45)';
  ctx.shadowOffsetX = opts.offsetX ?? 0;
  ctx.shadowOffsetY = opts.offsetY ?? 10;
  drawFn(ctx);
  ctx.restore();
}

/**
 * Deterministic multi-ray optical starburst + chromatic anamorphic flare (`transparent` PNG & `black` Screen overlays).
 */
export function drawStarburstFlare(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  opts: {
    radius?: number;
    rayCount?: number;
    coreColor?: string;
    tintColor?: string;
    chromaticColor?: string;
    anamorphicStreak?: boolean;
    rotation?: number;
    intensity?: number;
    seed?: number;
  } = {}
): void {
  const radius = Math.max(20, opts.radius ?? 420);
  const rayCount = Math.max(4, Math.round(opts.rayCount ?? 18));
  const coreColor = opts.coreColor ?? '#FFFFFF';
  const tintColor = opts.tintColor ?? '#60A5FA';
  const chromaticColor = opts.chromaticColor ?? '#EC4899';
  const intensity = clamp01(opts.intensity ?? 0.92);
  const rot = opts.rotation ?? 0;
  const rand = seededRandom(opts.seed ?? 3107);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);

  // Soft outer chromatic halo
  const halo = ctx.createRadialGradient(0, 0, radius * 0.02, 0, 0, radius);
  halo.addColorStop(0, coreColor);
  halo.addColorStop(0.18, tintColor);
  halo.addColorStop(0.5, chromaticColor);
  halo.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = 0.48 * intensity;
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fill();

  // Sharp tapered diffraction spikes
  for (let i = 0; i < rayCount; i++) {
    const angle = (i / rayCount) * Math.PI * 2 + (rand() - 0.5) * 0.08;
    const len = radius * (0.42 + rand() * 0.62);
    const width = Math.max(1.5, radius * (0.008 + rand() * 0.012));
    ctx.save();
    ctx.rotate(angle);
    const rayGrad = ctx.createLinearGradient(0, 0, len, 0);
    rayGrad.addColorStop(0, coreColor);
    rayGrad.addColorStop(0.35, i % 2 === 0 ? tintColor : chromaticColor);
    rayGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = (0.35 + rand() * 0.5) * intensity;
    ctx.fillStyle = rayGrad;
    ctx.beginPath();
    ctx.moveTo(0, -width);
    ctx.lineTo(len, 0);
    ctx.lineTo(0, width);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Horizontal anamorphic streak
  if (opts.anamorphicStreak !== false) {
    const streakW = radius * 1.9;
    const streakH = Math.max(4, radius * 0.045);
    const sGrad = ctx.createLinearGradient(-streakW, 0, streakW, 0);
    sGrad.addColorStop(0, 'rgba(0,0,0,0)');
    sGrad.addColorStop(0.3, tintColor);
    sGrad.addColorStop(0.5, coreColor);
    sGrad.addColorStop(0.7, chromaticColor);
    sGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = 0.65 * intensity;
    ctx.fillStyle = sGrad;
    ctx.beginPath();
    ctx.ellipse(0, 0, streakW, streakH, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Crisp bright core
  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 0.22);
  core.addColorStop(0, coreColor);
  core.addColorStop(0.45, tintColor);
  core.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = 0.95 * intensity;
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.22, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Deterministic refractive 3D-shaded water condensation droplets (`Pixora_light` style PNG / glass overlay).
 */
export function drawWaterCondensation(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: {
    count?: number;
    minRadius?: number;
    maxRadius?: number;
    tint?: string;
    highlightColor?: string;
    seed?: number;
  } = {}
): void {
  const count = Math.max(1, Math.min(800, Math.round(opts.count ?? 140)));
  const minR = Math.max(2, opts.minRadius ?? Math.min(width, height) * 0.004);
  const maxR = Math.max(minR + 2, opts.maxRadius ?? Math.min(width, height) * 0.028);
  const tint = opts.tint ?? 'rgba(210, 232, 255, 0.32)';
  const highlight = opts.highlightColor ?? '#FFFFFF';
  const rand = seededRandom(opts.seed ?? 7719);

  ctx.save();
  for (let i = 0; i < count; i++) {
    const r = minR + Math.pow(rand(), 1.8) * (maxR - minR);
    const x = rand() * width;
    const y = rand() * height;
    const stretchY = 1.0 + rand() * 0.22;

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, stretchY);

    // Subtle lower contact shadow
    const sh = ctx.createRadialGradient(0, r * 0.24, r * 0.2, 0, r * 0.24, r * 1.15);
    sh.addColorStop(0, 'rgba(0, 12, 28, 0.28)');
    sh.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = sh;
    ctx.beginPath();
    ctx.arc(0, r * 0.18, r * 1.12, 0, Math.PI * 2);
    ctx.fill();

    // Translucent lens body with lower caustic brightening
    const body = ctx.createRadialGradient(-r * 0.28, -r * 0.28, r * 0.08, 0, r * 0.15, r);
    body.addColorStop(0, 'rgba(255,255,255,0.12)');
    body.addColorStop(0.65, tint);
    body.addColorStop(0.92, 'rgba(255,255,255,0.52)');
    body.addColorStop(1, 'rgba(15,23,42,0.22)');
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    // Rim specular glint
    ctx.fillStyle = highlight;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.ellipse(-r * 0.34, -r * 0.34, r * 0.24, r * 0.14, -0.65, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }
  ctx.restore();
}

/**
 * Fast tileable deterministic analog film grain overlay (`yun visual` / `PixPacks` grainy gradient texture).
 */
export function drawGrainNoiseOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: {
    alpha?: number;
    tileSize?: number;
    scale?: number;
    monochrome?: boolean;
    seed?: number;
  } = {}
): void {
  if (typeof document === 'undefined') return;
  const tileSize = Math.max(64, Math.min(512, Math.round(opts.tileSize ?? 256)));
  const alpha = clamp01(opts.alpha ?? 0.07);
  const scale = Math.max(0.5, opts.scale ?? 1.5);
  const mono = opts.monochrome !== false;
  const rand = seededRandom(opts.seed ?? 9133);

  const tile = document.createElement('canvas');
  tile.width = tileSize;
  tile.height = tileSize;
  const tctx = tile.getContext('2d');
  if (!tctx) return;

  const img = tctx.createImageData(tileSize, tileSize);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (mono) {
      const v = Math.floor(rand() * 255);
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
    } else {
      d[i] = Math.floor(rand() * 255);
      d[i + 1] = Math.floor(rand() * 255);
      d[i + 2] = Math.floor(rand() * 255);
    }
    d[i + 3] = 255;
  }
  tctx.putImageData(img, 0, 0);

  const pattern = ctx.createPattern(tile, 'repeat');
  if (!pattern) return;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = pattern;
  if (scale !== 1) {
    ctx.scale(scale, scale);
    ctx.fillRect(0, 0, width / scale, height / scale);
  } else {
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

/**
 * Deterministic radial shattered glass fracture web + crystalline shards (`Vitaliy` transparent PNG / VFX overlay).
 */
export function drawShatteredGlass(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  opts: {
    radius?: number;
    radialSpokes?: number;
    rings?: number;
    strokeColor?: string;
    shardFill?: string;
    lineWidth?: number;
    seed?: number;
  } = {}
): void {
  const radius = Math.max(60, opts.radius ?? 680);
  const spokes = Math.max(6, Math.round(opts.radialSpokes ?? 22));
  const rings = Math.max(2, Math.round(opts.rings ?? 6));
  const strokeColor = opts.strokeColor ?? 'rgba(255, 255, 255, 0.85)';
  const shardFill = opts.shardFill ?? 'rgba(215, 240, 255, 0.14)';
  const baseLineW = Math.max(0.8, opts.lineWidth ?? 2.4);
  const rand = seededRandom(opts.seed ?? 4421);

  const ringPts: Point2D[][] = [];
  for (let rIdx = 0; rIdx < rings; rIdx++) {
    const row: Point2D[] = [];
    const baseDist = radius * Math.pow((rIdx + 0.65) / rings, 1.15);
    for (let s = 0; s < spokes; s++) {
      const ang = (s / spokes) * Math.PI * 2 + (rand() - 0.5) * (Math.PI / spokes) * 0.45;
      const dist = baseDist * (0.78 + rand() * 0.42);
      row.push({ x: cx + Math.cos(ang) * dist, y: cy + Math.sin(ang) * dist });
    }
    ringPts.push(row);
  }

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Translucent faceted shards
  for (let rIdx = 0; rIdx < rings - 1; rIdx++) {
    for (let s = 0; s < spokes; s++) {
      if (rand() > 0.62) continue;
      const sNext = (s + 1) % spokes;
      const a = ringPts[rIdx][s];
      const b = ringPts[rIdx][sNext];
      const c = ringPts[rIdx + 1][sNext];
      const d = ringPts[rIdx + 1][s];
      ctx.fillStyle = shardFill;
      ctx.globalAlpha = 0.25 + rand() * 0.75;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(c.x, c.y);
      ctx.lineTo(d.x, d.y);
      ctx.closePath();
      ctx.fill();
    }
  }

  // Concentric fracture webs & radial cracks
  ctx.globalAlpha = 1;
  ctx.strokeStyle = strokeColor;
  for (let s = 0; s < spokes; s++) {
    ctx.lineWidth = baseLineW * (0.65 + rand() * 0.85);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    for (let rIdx = 0; rIdx < rings; rIdx++) {
      ctx.lineTo(ringPts[rIdx][s].x, ringPts[rIdx][s].y);
    }
    ctx.stroke();
  }
  for (let rIdx = 0; rIdx < rings; rIdx++) {
    ctx.lineWidth = Math.max(0.8, baseLineW * (1 - rIdx / (rings + 1)));
    ctx.beginPath();
    for (let s = 0; s <= spokes; s++) {
      const p = ringPts[rIdx][s % spokes];
      if (s === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Organic multi-bristle paint / ink stroke & edge splatter along a smooth curve (PNG strokes & Video luma wipes).
 */
export function drawPaintStrokeOrSplatter(
  ctx: CanvasRenderingContext2D,
  points: Point2D[],
  opts: {
    width?: number;
    color?: string;
    bristles?: number;
    splatters?: number;
    progress?: number;
    seed?: number;
  } = {}
): void {
  if (points.length < 2) return;
  const strokeW = Math.max(6, opts.width ?? 72);
  const color = opts.color ?? '#FFFFFF';
  const bristles = Math.max(3, Math.min(28, Math.round(opts.bristles ?? 14)));
  const splatters = Math.max(0, Math.min(120, Math.round(opts.splatters ?? 24)));
  const progress = clamp01(opts.progress ?? 1);
  if (progress <= 0.001) return;
  const rand = seededRandom(opts.seed ?? 6103);

  const curvePts = sampleCatmullRom(points, 96, false);
  const maxIdx = Math.max(1, Math.floor((curvePts.length - 1) * progress));

  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let b = 0; b < bristles; b++) {
    const offset = ((b / Math.max(1, bristles - 1)) - 0.5) * strokeW * 0.85;
    const lw = Math.max(2, strokeW * (0.14 + rand() * 0.22));
    ctx.lineWidth = lw;
    ctx.globalAlpha = 0.55 + rand() * 0.45;
    ctx.beginPath();
    for (let i = 0; i <= maxIdx; i++) {
      const p = curvePts[i];
      const next = curvePts[Math.min(curvePts.length - 1, i + 1)];
      const prev = curvePts[Math.max(0, i - 1)];
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const taper = Math.sin((i / Math.max(1, curvePts.length - 1)) * Math.PI);
      const px = p.x + nx * offset * (0.35 + 0.65 * taper);
      const py = p.y + ny * offset * (0.35 + 0.65 * taper);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  for (let s = 0; s < splatters; s++) {
    const tPos = rand() * progress;
    const idx = Math.min(curvePts.length - 1, Math.floor(tPos * (curvePts.length - 1)));
    const p = curvePts[idx];
    const ang = rand() * Math.PI * 2;
    const dist = strokeW * (0.45 + rand() * 1.15);
    const rad = Math.max(1.5, strokeW * (0.02 + rand() * 0.08));
    ctx.globalAlpha = 0.4 + rand() * 0.55;
    ctx.beginPath();
    ctx.arc(p.x + Math.cos(ang) * dist, p.y + Math.sin(ang) * dist, rad, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Soft botanical leaf / window gobo dappled light-and-shadow overlay (`Pixora_light` / `Vitaliy` aesthetic).
 */
export function drawDappledShadowOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: {
    leafCount?: number;
    angleDeg?: number;
    shadowColor?: string;
    softness?: number;
    seed?: number;
  } = {}
): void {
  const leafCount = Math.max(4, Math.min(80, Math.round(opts.leafCount ?? 26)));
  const ang = ((opts.angleDeg ?? -28) * Math.PI) / 180;
  const shadowColor = opts.shadowColor ?? 'rgba(15, 23, 42, 0.28)';
  const softness = Math.max(8, opts.softness ?? Math.min(width, height) * 0.028);
  const rand = seededRandom(opts.seed ?? 8317);

  ctx.save();
  ctx.fillStyle = shadowColor;
  ctx.shadowColor = shadowColor;
  ctx.shadowBlur = softness;

  for (let i = 0; i < leafCount; i++) {
    const cx = rand() * width;
    const cy = rand() * height;
    const len = Math.min(width, height) * (0.14 + rand() * 0.24);
    const wid = len * (0.18 + rand() * 0.16);
    const rot = ang + (rand() - 0.5) * 0.55;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.moveTo(-len * 0.5, 0);
    ctx.quadraticCurveTo(0, -wid, len * 0.5, 0);
    ctx.quadraticCurveTo(0, wid, -len * 0.5, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

/**
 * Deterministic 35mm vintage film dust specks, hair fibers & subtle vertical hairline scratches.
 */
export function drawFilmDustScratches(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  seed: number,
  opts: {
    speckCount?: number;
    scratchCount?: number;
    fiberCount?: number;
    color?: string;
    opacity?: number;
  } = {}
): void {
  const speckCount = Math.max(0, Math.min(400, Math.round(opts.speckCount ?? 65)));
  const scratchCount = Math.max(0, Math.min(40, Math.round(opts.scratchCount ?? 6)));
  const fiberCount = Math.max(0, Math.min(80, Math.round(opts.fiberCount ?? 14)));
  const color = opts.color ?? '#E2E8F0';
  const opacity = clamp01(opts.opacity ?? 0.55);
  const rand = seededRandom(seed);

  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = color;

  for (let i = 0; i < speckCount; i++) {
    ctx.globalAlpha = opacity * (0.35 + rand() * 0.65);
    const r = Math.max(0.8, Math.min(width, height) * (0.0006 + rand() * 0.002));
    ctx.beginPath();
    ctx.arc(rand() * width, rand() * height, r, 0, Math.PI * 2);
    ctx.fill();
  }

  for (let i = 0; i < scratchCount; i++) {
    ctx.globalAlpha = opacity * (0.2 + rand() * 0.55);
    ctx.lineWidth = Math.max(0.8, width * 0.0008);
    const x = rand() * width;
    const y0 = rand() * height * 0.5;
    const y1 = y0 + height * (0.25 + rand() * 0.65);
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.lineTo(x + (rand() - 0.5) * width * 0.005, y1);
    ctx.stroke();
  }

  for (let i = 0; i < fiberCount; i++) {
    ctx.globalAlpha = opacity * (0.3 + rand() * 0.6);
    ctx.lineWidth = Math.max(0.9, Math.min(width, height) * 0.0011);
    const x = rand() * width;
    const y = rand() * height;
    const len = Math.min(width, height) * (0.015 + rand() * 0.035);
    const a = rand() * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(
      x + Math.cos(a + 0.5) * len * 0.5,
      y + Math.sin(a + 0.5) * len * 0.5,
      x + Math.cos(a) * len,
      y + Math.sin(a) * len
    );
    ctx.stroke();
  }
  ctx.restore();
}

export const canvas2d = {
  paintBackground2D,
  withVirtualSpace,
  drawDotGrid,
  drawRoundedTopBar,
  drawGlassCard,
  drawRadialGlow,
  buildSmoothCurve,
  sampleSmoothCurve,
  sampleCatmullRom,
  drawTrimmedCurve,
  drawGlowingCurve,
  drawSvgPath,
  drawSoftShadowLayer,
  drawStarburstFlare,
  drawWaterCondensation,
  drawGrainNoiseOverlay,
  drawShatteredGlass,
  drawPaintStrokeOrSplatter,
  drawDappledShadowOverlay,
  drawFilmDustScratches,
  drawArrowhead,
  drawHudArc,
  drawAmbientParticles2D,
};
