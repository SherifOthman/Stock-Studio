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

export const canvas2d = {
  paintBackground2D,
  withVirtualSpace,
  drawDotGrid,
  drawRoundedTopBar,
  buildSmoothCurve,
  sampleSmoothCurve,
  drawGlowingCurve,
  drawArrowhead,
  drawHudArc,
  drawAmbientParticles2D,
};
