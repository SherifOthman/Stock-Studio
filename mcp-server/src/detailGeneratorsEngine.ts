import {
  buildPathElement,
  clipPaperItemToBoundary,
  escapeXmlAttr,
  GeometryBBox,
  GeometryPathInput,
  importInputToPathItems,
  rectToBBox,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';
import { applyHomographyPoint, Point2D, solveHomography, TargetQuad } from './formEngine.js';
import {
  mixOklabHex,
  parseHexColorStrict,
  rgbToHexUpper,
  shiftOklabTemperature,
} from './shadingAndLightingEngine.js';

// =========================================================================
// Shared Deterministic PRNG, Coordinate Compactor & Anchor/Path Budget Guard
// =========================================================================

export const DEFAULT_GENERATOR_MAX_PATHS = 120;
export const DEFAULT_GENERATOR_MAX_ANCHORS = 1600;
const HARD_MAX_PATHS = 300;
const HARD_MAX_ANCHORS = 4000;

function createMulberry32(seed: number): () => number {
  let a = (Math.floor(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Compact 1-decimal coordinate rounder for lean, Illustrator-friendly SVG path output. */
function r1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const v = Math.round(n * 10) / 10;
  return Object.is(v, -0) ? 0 : v;
}

/** Formats any Paper.js pathData coordinates down to at most 2 decimals to keep output compact. */
function compactPathData(d: string): string {
  return d
    .replace(/-?\d+\.\d{3,}/g, (match) => {
      const n = parseFloat(match);
      if (!Number.isFinite(n)) return '0';
      const rounded = Math.round(n * 100) / 100;
      return String(Object.is(rounded, -0) ? 0 : rounded);
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** Counts geometric anchor vertices (M/L/C/Q/S/T/H/V/A commands) in a serialized SVG path `d`. */
export function countPathAnchors(d: string): number {
  if (!d) return 0;
  const matches = d.match(/[MLCQSTHVAmlcqsthva]/g);
  return matches ? matches.length : 0;
}

function normalizeOpaqueHex(raw: string | undefined, fallback: string): string {
  const parsed = parseHexColorStrict(raw);
  if (parsed) return rgbToHexUpper(parsed.r, parsed.g, parsed.b);
  const fb = parseHexColorStrict(fallback);
  return fb ? rgbToHexUpper(fb.r, fb.g, fb.b) : '#64748B';
}

interface BudgetLimits {
  maxPaths: number;
  maxAnchors: number;
}

function resolveBudgetLimits(maxPaths?: number, maxAnchors?: number): BudgetLimits {
  const p =
    typeof maxPaths === 'number' && Number.isFinite(maxPaths)
      ? Math.max(8, Math.min(HARD_MAX_PATHS, Math.round(maxPaths)))
      : DEFAULT_GENERATOR_MAX_PATHS;
  const a =
    typeof maxAnchors === 'number' && Number.isFinite(maxAnchors)
      ? Math.max(48, Math.min(HARD_MAX_ANCHORS, Math.round(maxAnchors)))
      : DEFAULT_GENERATOR_MAX_ANCHORS;
  return { maxPaths: p, maxAnchors: a };
}

class BudgetTracker {
  pathCount = 0;
  anchorCount = 0;
  budgetCapped = false;
  readonly maxPaths: number;
  readonly maxAnchors: number;

  constructor(limits: BudgetLimits) {
    this.maxPaths = limits.maxPaths;
    this.maxAnchors = limits.maxAnchors;
  }

  canAccept(d: string): boolean {
    const anchors = countPathAnchors(d);
    if (this.pathCount + 1 > this.maxPaths || this.anchorCount + anchors > this.maxAnchors) {
      this.budgetCapped = true;
      return false;
    }
    return true;
  }

  commit(d: string): boolean {
    const anchors = countPathAnchors(d);
    if (this.pathCount + 1 > this.maxPaths || this.anchorCount + anchors > this.maxAnchors) {
      this.budgetCapped = true;
      return false;
    }
    this.pathCount += 1;
    this.anchorCount += anchors;
    return true;
  }
}

interface BoundsAccumulator {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function createBoundsAcc(): BoundsAccumulator {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function extendBoundsFromPath(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scope: any,
  acc: BoundsAccumulator,
  d: string,
  isCompound = false
): void {
  try {
    const item =
      isCompound && scope.CompoundPath
        ? new scope.CompoundPath({ pathData: d, insert: false })
        : new scope.Path({ pathData: d, insert: false });
    try {
      const b = item.bounds;
      if (b && Number.isFinite(b.x)) {
        if (b.left < acc.minX) acc.minX = b.left;
        if (b.top < acc.minY) acc.minY = b.top;
        if (b.right > acc.maxX) acc.maxX = b.right;
        if (b.bottom > acc.maxY) acc.maxY = b.bottom;
      }
    } finally {
      item.remove?.();
    }
  } catch {
    // Ignore bounds fallback
  }
}

function finalizeBounds(acc: BoundsAccumulator): GeometryBBox {
  if (!Number.isFinite(acc.minX) || !Number.isFinite(acc.minY)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return rectToBBox({
    x: acc.minX,
    y: acc.minY,
    width: Math.max(0, acc.maxX - acc.minX),
    height: Math.max(0, acc.maxY - acc.minY),
  });
}

/**
 * Clips a closed path `d` against an optional `clipBoundary` and/or `artboardRect` via Paper.js,
 * guaranteeing ZERO `<clipPath>` and ZERO `OUT_OF_BOUNDS` bleed.
 */
function clipClosedPathAgainstBoundaries(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scope: any,
  rawD: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  clipBoundary: any | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  artboardRect: any | null
): { d: string; isCompound: boolean } | null {
  let currentD = compactPathData(rawD);
  let isCompound = false;

  const applyClip = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    boundary: any
  ): boolean => {
    const item =
      isCompound && scope.CompoundPath
        ? new scope.CompoundPath({ pathData: currentD, insert: false })
        : new scope.Path({ pathData: currentD, insert: false });
    try {
      const b = item.bounds;
      const bb = boundary.bounds;
      if (!b || !bb) return false;
      // Fast-path: strictly inside boundary rectangle (when boundary is an axis-aligned rect)
      if (
        boundary === artboardRect &&
        b.left >= bb.left + 0.1 &&
        b.top >= bb.top + 0.1 &&
        b.right <= bb.right - 0.1 &&
        b.bottom <= bb.bottom - 0.1
      ) {
        return true;
      }
      const res = clipPaperItemToBoundary(scope, item, boundary, { isClosedFilled: true });
      if (!res || !res.d) return false;
      currentD = compactPathData(res.d);
      isCompound = res.isCompound;
      return Boolean(currentD);
    } finally {
      item.remove?.();
    }
  };

  if (clipBoundary && !applyClip(clipBoundary)) return null;
  if (artboardRect && !applyClip(artboardRect)) return null;
  if (!/[Zz]\s*$/.test(currentD)) currentD = `${currentD} Z`;
  return { d: currentD, isCompound };
}

function buildClosedPolyD(pts: Point2D[]): string {
  if (pts.length < 3) return '';
  const parts = [`M ${r1(pts[0].x)} ${r1(pts[0].y)}`];
  for (let i = 1; i < pts.length; i++) {
    parts.push(`L ${r1(pts[i].x)} ${r1(pts[i].y)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

function buildOrganicBlobD(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  lobes: number,
  roughness: number,
  rotRad: number,
  rng: () => number
): string {
  const count = Math.max(5, Math.min(10, Math.round(lobes)));
  const pts: Point2D[] = [];
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  for (let i = 0; i < count; i++) {
    const ang = (i / count) * Math.PI * 2;
    const mod = 1 + (rng() * 2 - 1) * roughness;
    const lx = Math.cos(ang) * rx * mod;
    const ly = Math.sin(ang) * ry * mod;
    pts.push({
      x: cx + lx * cosR - ly * sinR,
      y: cy + lx * sinR + ly * cosR,
    });
  }
  // Smooth closed Catmull-Rom to cubic Bézier ring
  const cmds: string[] = [`M ${r1(pts[0].x)} ${r1(pts[0].y)}`];
  for (let i = 0; i < count; i++) {
    const p0 = pts[(i - 1 + count) % count];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % count];
    const p3 = pts[(i + 2) % count];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    cmds.push(`C ${r1(c1x)} ${r1(c1y)} ${r1(c2x)} ${r1(c2y)} ${r1(p2.x)} ${r1(p2.y)}`);
  }
  cmds.push('Z');
  return cmds.join(' ');
}

function buildLanceLeafD(
  cx: number,
  cy: number,
  length: number,
  width: number,
  angleRad: number,
  bend = 0
): string {
  const halfL = length * 0.5;
  const halfW = width * 0.5;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const xf = (lx: number, ly: number): Point2D => ({
    x: cx + lx * cosA - ly * sinA,
    y: cy + lx * sinA + ly * cosA,
  });
  const base = xf(-halfL, 0);
  const tip = xf(halfL, bend * halfW * 0.6);
  const c1Top = xf(-halfL * 0.35, -halfW * 1.15);
  const c2Top = xf(halfL * 0.45, -halfW * 0.95 + bend * halfW * 0.4);
  const c1Bot = xf(halfL * 0.45, halfW * 0.95 + bend * halfW * 0.4);
  const c2Bot = xf(-halfL * 0.35, halfW * 1.15);
  return [
    `M ${r1(base.x)} ${r1(base.y)}`,
    `C ${r1(c1Top.x)} ${r1(c1Top.y)} ${r1(c2Top.x)} ${r1(c2Top.y)} ${r1(tip.x)} ${r1(tip.y)}`,
    `C ${r1(c1Bot.x)} ${r1(c1Bot.y)} ${r1(c2Bot.x)} ${r1(c2Bot.y)} ${r1(base.x)} ${r1(base.y)}`,
    'Z',
  ].join(' ');
}

function buildPineNeedleFanD(
  cx: number,
  cy: number,
  length: number,
  spreadW: number,
  angleRad: number
): string {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const xf = (lx: number, ly: number): Point2D => ({
    x: cx + lx * cosA - ly * sinA,
    y: cy + lx * sinA + ly * cosA,
  });
  const base = xf(-length * 0.45, 0);
  const t1 = xf(length * 0.45, -spreadW * 0.52);
  const v1 = xf(length * 0.1, -spreadW * 0.18);
  const t2 = xf(length * 0.62, 0);
  const v2 = xf(length * 0.1, spreadW * 0.18);
  const t3 = xf(length * 0.45, spreadW * 0.52);
  return buildClosedPolyD([base, t1, v1, t2, v2, t3]);
}

function buildPalmFrondD(
  originX: number,
  originY: number,
  length: number,
  width: number,
  angleRad: number,
  droop: number
): string {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const xf = (lx: number, ly: number): Point2D => ({
    x: originX + lx * cosA - ly * sinA,
    y: originY + lx * sinA + ly * cosA,
  });
  const p0 = xf(0, 0);
  const tip = xf(length, droop * length * 0.28);
  const top1 = xf(length * 0.28, -width * 0.55);
  const notch1 = xf(length * 0.46, -width * 0.18);
  const top2 = xf(length * 0.68, -width * 0.44 + droop * length * 0.1);
  const bot2 = xf(length * 0.72, width * 0.36 + droop * length * 0.18);
  const notch2 = xf(length * 0.48, width * 0.15 + droop * length * 0.08);
  const bot1 = xf(length * 0.26, width * 0.48);
  return [
    `M ${r1(p0.x)} ${r1(p0.y)}`,
    `Q ${r1(top1.x)} ${r1(top1.y)} ${r1(notch1.x)} ${r1(notch1.y)}`,
    `Q ${r1(top2.x)} ${r1(top2.y)} ${r1(tip.x)} ${r1(tip.y)}`,
    `Q ${r1(bot2.x)} ${r1(bot2.y)} ${r1(notch2.x)} ${r1(notch2.y)}`,
    `Q ${r1(bot1.x)} ${r1(bot1.y)} ${r1(p0.x)} ${r1(p0.y)}`,
    'Z',
  ].join(' ');
}

// =========================================================================
// 1. generate_botanical_cluster — Multi-Depth Opaque Editorial Foliage
// =========================================================================

export type BotanicalStyle = 'olive' | 'oak' | 'pine' | 'cypress' | 'bougainvillea' | 'palm';

export interface BotanicalContourEllipse {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
}

export interface BotanicalPalette {
  deep: string;
  mid: string;
  lit: string;
  rimHighlight: string;
  /** Optional blossom / berry accent hex (used strongly on `bougainvillea`, subtle flecks on others). */
  accent?: string;
}

export interface GenerateBotanicalClusterResult {
  svg: string;
  pathCount: number;
  anchorCount: number;
  budgetCapped: boolean;
  seed: number;
  bbox: GeometryBBox;
}

export function runGenerateBotanicalCluster(params: {
  style: BotanicalStyle;
  contour?: BotanicalContourEllipse;
  points?: Point2D[];
  sunAngleDeg?: number;
  palette: BotanicalPalette;
  density?: number;
  seed?: number;
  maxPaths?: number;
  maxAnchors?: number;
  artboard?: { width: number; height: number };
}): GenerateBotanicalClusterResult {
  const seed = Math.floor(params.seed ?? 1337);
  const rng = createMulberry32(seed);
  const density = Math.max(0.2, Math.min(1.0, params.density ?? 0.72));
  const sunRad = ((params.sunAngleDeg ?? -40) * Math.PI) / 180;
  const sunDirX = Math.cos(sunRad);
  const sunDirY = Math.sin(sunRad);

  const pal: BotanicalPalette = {
    deep: normalizeOpaqueHex(params.palette.deep, '#1E3A2F'),
    mid: normalizeOpaqueHex(params.palette.mid, '#3D6B4C'),
    lit: normalizeOpaqueHex(params.palette.lit, '#6E9A64'),
    rimHighlight: normalizeOpaqueHex(params.palette.rimHighlight, '#C9D68A'),
    accent: params.palette.accent ? normalizeOpaqueHex(params.palette.accent, '#D9468F') : undefined,
  };

  // Resolve guide geometry from either ellipse contour or polygon/spline waypoints
  let cx = 0;
  let cy = 0;
  let rx = 180;
  let ry = 140;
  let guidePoints: Point2D[] | null = null;

  if (params.points && params.points.length >= 2) {
    guidePoints = params.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (guidePoints.length < 2) {
      throw new Error('generate_botanical_cluster requires at least 2 finite contour points.');
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of guidePoints) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    cx = (minX + maxX) / 2;
    cy = (minY + maxY) / 2;
    rx = Math.max(24, (maxX - minX) / 2);
    ry = Math.max(24, (maxY - minY) / 2);
  } else if (params.contour) {
    cx = params.contour.cx;
    cy = params.contour.cy;
    rx = Math.max(16, Math.abs(params.contour.rx));
    ry = Math.max(16, Math.abs(params.contour.ry));
  } else {
    throw new Error('generate_botanical_cluster requires either `contour` ({ cx, cy, rx, ry }) or `points`.');
  }

  const limits = resolveBudgetLimits(params.maxPaths, params.maxAnchors);
  const tracker = new BudgetTracker(limits);
  const acc = createBoundsAcc();

  const deepPaths: string[] = [];
  const midPaths: string[] = [];
  const leafPaths: string[] = [];
  const rimPaths: string[] = [];

  const sampleGuideCenter = (): { x: number; y: number; localRx: number; localRy: number } => {
    if (guidePoints && guidePoints.length >= 2) {
      const segIdx = Math.min(
        guidePoints.length - 2,
        Math.floor(rng() * (guidePoints.length - 1))
      );
      const a = guidePoints[segIdx];
      const b = guidePoints[segIdx + 1];
      const t = rng();
      const spread = Math.max(18, Math.min(rx, ry) * 0.42);
      return {
        x: a.x + (b.x - a.x) * t + (rng() * 2 - 1) * spread,
        y: a.y + (b.y - a.y) * t + (rng() * 2 - 1) * spread,
        localRx: spread,
        localRy: spread * 0.85,
      };
    }
    const ang = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng());
    return {
      x: cx + Math.cos(ang) * rx * rad,
      y: cy + Math.sin(ang) * ry * rad,
      localRx: rx,
      localRy: ry,
    };
  };

  const jitterColor = (hex: string, amount = 0.05): string => {
    const dL = (rng() * 2 - 1) * amount;
    return shiftOklabTemperature(hex, dL, pal.rimHighlight, Math.max(0, dL * 1.4));
  };

  return withPaperScope((scope) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let artboardRect: any = null;
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      artboardRect = new scope.Path.Rectangle(
        new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
      );
      artboardRect.remove();
    }

    const tryPush = (bucket: string[], rawD: string, fill: string): boolean => {
      if (!rawD) return false;
      const clipped = clipClosedPathAgainstBoundaries(scope, rawD, null, artboardRect);
      if (!clipped) return false;
      if (!tracker.commit(clipped.d)) return false;
      bucket.push(
        buildPathElement(clipped.d, {
          fill,
          ...(clipped.isCompound ? { fillRule: 'evenodd' } : {}),
        })
      );
      extendBoundsFromPath(scope, acc, clipped.d, clipped.isCompound);
      return true;
    };

    try {
      // Reserve path budgets across the 4 depth passes so every pass stays balanced even when capped
      const totalTarget = Math.max(
        16,
        Math.min(limits.maxPaths, Math.round((32 + density * 78)))
      );
      const deepQuota = Math.max(2, Math.min(8, Math.round(totalTarget * 0.08)));
      const midQuota = Math.max(5, Math.round(totalTarget * 0.24));
      const leafQuota = Math.max(6, Math.round(totalTarget * 0.42));
      const rimQuota = Math.max(4, totalTarget - deepQuota - midQuota - leafQuota);

      const scaleBase = Math.sqrt(rx * ry);

      if (params.style === 'palm') {
        // Radiating arched palm fronds from crown center
        const crownX = cx;
        const crownY = cy;
        const frondCount = Math.max(7, Math.min(20, Math.round(8 + density * 10)));
        const deepCount = Math.min(deepQuota, Math.max(3, Math.floor(frondCount * 0.35)));
        const midCount = Math.min(midQuota, Math.max(4, Math.floor(frondCount * 0.45)));

        // Pass 1: Back shadow fronds
        for (let i = 0; i < deepCount; i++) {
          const ang = -Math.PI + (i / Math.max(1, deepCount - 1)) * Math.PI + (rng() - 0.5) * 0.22;
          const len = scaleBase * (0.85 + rng() * 0.3);
          const wid = len * (0.22 + rng() * 0.06);
          const d = buildPalmFrondD(crownX, crownY, len, wid, ang, 0.45 + rng() * 0.3);
          tryPush(deepPaths, d, jitterColor(pal.deep, 0.035));
        }

        // Pass 2: Main mid-tone arched fronds
        for (let i = 0; i < midCount; i++) {
          const ang = -Math.PI * 1.05 + (i / Math.max(1, midCount - 1)) * Math.PI * 1.1 + (rng() - 0.5) * 0.16;
          const len = scaleBase * (0.95 + rng() * 0.32);
          const wid = len * (0.24 + rng() * 0.06);
          const sunDot = Math.cos(ang) * sunDirX + Math.sin(ang) * sunDirY;
          const col = sunDot > 0.15 ? jitterColor(pal.lit, 0.04) : jitterColor(pal.mid, 0.04);
          const d = buildPalmFrondD(crownX, crownY, len, wid, ang, 0.35 + rng() * 0.35);
          tryPush(midPaths, d, col);
        }

        // Pass 3 & 4: Crisp individual drooping leaflet tips + sunlit highlights
        const leafletBudget = Math.min(leafQuota + rimQuota, Math.max(10, limits.maxPaths - tracker.pathCount));
        for (let i = 0; i < leafletBudget; i++) {
          const ang = -Math.PI * 1.1 + rng() * Math.PI * 1.25;
          const dist = scaleBase * (0.45 + rng() * 0.62);
          const lx = crownX + Math.cos(ang) * dist;
          const ly = crownY + Math.sin(ang) * dist * 0.72 + Math.abs(Math.cos(ang)) * dist * 0.18;
          const leafAng = ang + (Math.cos(ang) >= 0 ? 0.35 : -0.35) + (rng() - 0.5) * 0.25;
          const len = scaleBase * (0.2 + rng() * 0.16);
          const wid = len * 0.24;
          const sunDot = Math.cos(ang) * sunDirX + Math.sin(ang) * sunDirY;
          const d = buildLanceLeafD(lx, ly, len, wid, leafAng, (rng() - 0.5) * 0.5);
          if (sunDot > 0.25) {
            if (!tryPush(rimPaths, d, jitterColor(pal.rimHighlight, 0.04))) break;
          } else {
            if (!tryPush(leafPaths, d, sunDot > -0.15 ? jitterColor(pal.lit, 0.04) : jitterColor(pal.mid, 0.04))) break;
          }
        }
      } else {
        // Pass 1: Deep interior shadow core (shifted subtly away from sun for depth)
        for (let i = 0; i < deepQuota; i++) {
          const t = deepQuota === 1 ? 0.5 : i / (deepQuota - 1);
          let bx = cx - sunDirX * rx * 0.12;
          let by = cy - sunDirY * ry * 0.12;
          let brx = rx * (0.62 + rng() * 0.18);
          let bry = ry * (0.58 + rng() * 0.18);

          if (params.style === 'cypress') {
            by = cy - ry * 0.65 + t * ry * 1.3;
            const taper = Math.max(0.24, Math.sin(Math.pow(t, 0.72) * Math.PI * 0.88));
            brx = rx * taper * (0.72 + rng() * 0.16);
            bry = ry * (0.24 + rng() * 0.08);
          } else if (guidePoints && guidePoints.length >= 2) {
            const pIdx = Math.min(guidePoints.length - 1, Math.round(t * (guidePoints.length - 1)));
            bx = guidePoints[pIdx].x - sunDirX * scaleBase * 0.08;
            by = guidePoints[pIdx].y - sunDirY * scaleBase * 0.08;
            brx = Math.max(20, rx * 0.42);
            bry = Math.max(20, ry * 0.42);
          } else if (i > 0) {
            const a = (i / deepQuota) * Math.PI * 2 + rng() * 0.6;
            bx += Math.cos(a) * rx * 0.28;
            by += Math.sin(a) * ry * 0.25;
            brx *= 0.68;
            bry *= 0.68;
          }
          const d = buildOrganicBlobD(bx, by, brx, bry, 7, 0.18, rng() * Math.PI, rng);
          if (!tryPush(deepPaths, d, jitterColor(pal.deep, 0.03))) break;
        }

        // Pass 2: Mid-tone interlocking foliage sub-clusters (with intentional sky-gap spacing)
        for (let i = 0; i < midQuota; i++) {
          let px: number;
          let py: number;
          let crx: number;
          let cry: number;

          if (params.style === 'cypress') {
            const v = 0.06 + (i / Math.max(1, midQuota)) * 0.88;
            const taper = Math.max(0.18, Math.sin(Math.pow(v, 0.72) * Math.PI * 0.92));
            px = cx + (rng() * 2 - 1) * rx * taper * 0.62;
            py = cy - ry * 0.92 + v * ry * 1.84;
            crx = rx * taper * (0.36 + rng() * 0.24);
            cry = ry * (0.12 + rng() * 0.08);
          } else {
            const sample = sampleGuideCenter();
            px = sample.x;
            py = sample.y;
            const clusterScale = params.style === 'oak' ? 0.3 : params.style === 'pine' ? 0.28 : 0.24;
            crx = scaleBase * clusterScale * (0.72 + rng() * 0.52);
            cry = crx * (params.style === 'pine' ? 0.55 + rng() * 0.2 : 0.72 + rng() * 0.35);
          }

          const dirX = (px - cx) / Math.max(1, rx);
          const dirY = (py - cy) / Math.max(1, ry);
          const sunDot = dirX * sunDirX + dirY * sunDirY;
          const col =
            sunDot > 0.28
              ? jitterColor(pal.lit, 0.045)
              : sunDot < -0.25
                ? mixOklabHex(pal.deep, pal.mid, 0.45 + rng() * 0.25)
                : jitterColor(pal.mid, 0.045);

          const d = buildOrganicBlobD(
            px,
            py,
            crx,
            cry,
            params.style === 'oak' ? 7 : 6,
            params.style === 'pine' ? 0.26 : 0.2,
            rng() * Math.PI,
            rng
          );
          if (!tryPush(midPaths, d, col)) break;
        }

        // Pass 3: Crisp individual perimeter & canopy silhouette leaves (breaks blob contour!)
        for (let i = 0; i < leafQuota; i++) {
          let lx: number;
          let ly: number;
          let outAng: number;

          if (params.style === 'cypress') {
            const v = rng();
            const taper = Math.max(0.14, Math.sin(Math.pow(v, 0.72) * Math.PI * 0.95));
            const side = rng() < 0.5 ? -1 : 1;
            const edgeBias = 0.55 + rng() * 0.55;
            lx = cx + side * rx * taper * edgeBias;
            ly = cy - ry * 0.96 + v * ry * 1.9;
            outAng = -Math.PI / 2 + side * (0.22 + rng() * 0.38);
          } else {
            const ang = (i / Math.max(1, leafQuota)) * Math.PI * 2 + (rng() - 0.5) * 0.35;
            // Bias 70% toward outer perimeter to carve delicate botanical silhouette & sky gaps
            const radFrac = rng() < 0.72 ? 0.72 + rng() * 0.36 : 0.22 + rng() * 0.55;
            lx = cx + Math.cos(ang) * rx * radFrac;
            ly = cy + Math.sin(ang) * ry * radFrac;
            outAng = ang + (rng() - 0.5) * 0.75;
          }

          const dirX = (lx - cx) / Math.max(1, rx);
          const dirY = (ly - cy) / Math.max(1, ry);
          const sunDot = dirX * sunDirX + dirY * sunDirY;

          let leafD: string;
          if (params.style === 'pine') {
            const len = scaleBase * (0.14 + rng() * 0.11);
            leafD = buildPineNeedleFanD(lx, ly, len, len * 0.78, outAng);
          } else if (params.style === 'bougainvillea') {
            const rLeaf = scaleBase * (0.075 + rng() * 0.065);
            leafD = buildOrganicBlobD(lx, ly, rLeaf * 1.2, rLeaf * 0.85, 5, 0.22, outAng, rng);
          } else if (params.style === 'olive') {
            const len = scaleBase * (0.13 + rng() * 0.1);
            leafD = buildLanceLeafD(lx, ly, len, len * 0.34, outAng, (rng() - 0.5) * 0.45);
          } else if (params.style === 'cypress') {
            const len = scaleBase * (0.12 + rng() * 0.09);
            leafD = buildLanceLeafD(lx, ly, len, len * 0.42, outAng, (rng() - 0.5) * 0.25);
          } else {
            // oak
            const len = scaleBase * (0.12 + rng() * 0.09);
            leafD = buildLanceLeafD(lx, ly, len, len * 0.56, outAng, (rng() - 0.5) * 0.35);
          }

          const useAccent =
            pal.accent &&
            ((params.style === 'bougainvillea' && rng() < 0.55) ||
              (params.style !== 'bougainvillea' && rng() < 0.12));
          const col = useAccent
            ? jitterColor(pal.accent!, 0.05)
            : sunDot > 0.2
              ? jitterColor(pal.lit, 0.05)
              : sunDot < -0.3
                ? jitterColor(pal.deep, 0.04)
                : jitterColor(pal.mid, 0.05);

          if (!tryPush(leafPaths, leafD, col)) break;
        }

        // Pass 4: Backlit golden/warm sun-rim leaves concentrated on sun-facing hemisphere
        for (let i = 0; i < rimQuota; i++) {
          const spreadAng = sunRad + (rng() * 2 - 1) * (Math.PI * 0.48);
          let lx: number;
          let ly: number;
          let leafAng: number;

          if (params.style === 'cypress') {
            const v = 0.04 + rng() * 0.72;
            const taper = Math.max(0.14, Math.sin(Math.pow(v, 0.72) * Math.PI * 0.92));
            const sunSign = sunDirX >= 0 ? 1 : -1;
            lx = cx + sunSign * rx * taper * (0.45 + rng() * 0.58);
            ly = cy - ry * 0.94 + v * ry * 1.84;
            leafAng = -Math.PI / 2 + sunSign * (0.18 + rng() * 0.32);
          } else {
            const radFrac = 0.62 + rng() * 0.42;
            lx = cx + Math.cos(spreadAng) * rx * radFrac;
            ly = cy + Math.sin(spreadAng) * ry * radFrac;
            leafAng = spreadAng + (rng() - 0.5) * 0.65;
          }

          const len = scaleBase * (0.1 + rng() * 0.085);
          const rimD =
            params.style === 'pine'
              ? buildPineNeedleFanD(lx, ly, len, len * 0.72, leafAng)
              : params.style === 'bougainvillea'
                ? buildOrganicBlobD(lx, ly, len * 0.62, len * 0.46, 5, 0.2, leafAng, rng)
                : buildLanceLeafD(lx, ly, len, len * (params.style === 'olive' ? 0.34 : 0.48), leafAng, (rng() - 0.5) * 0.4);

          const col =
            params.style === 'bougainvillea' && pal.accent && rng() < 0.55
              ? shiftOklabTemperature(pal.accent, 0.14, pal.rimHighlight, 0.45)
              : jitterColor(pal.rimHighlight, 0.045);

          if (!tryPush(rimPaths, rimD, col)) break;
        }
      }
    } finally {
      artboardRect?.remove?.();
    }

    const groups = [
      formatSubpartBucket('deep-core', deepPaths),
      formatSubpartBucket('mid-clusters', midPaths),
      formatSubpartBucket('silhouette-leaves', leafPaths),
      formatSubpartBucket('sun-rim-leaves', rimPaths),
    ].filter((g): g is string => Boolean(g));

    return {
      svg: groups.join('\n'),
      pathCount: tracker.pathCount,
      anchorCount: tracker.anchorCount,
      budgetCapped: tracker.budgetCapped,
      seed,
      bbox: finalizeBounds(acc),
    };
  });
}

function formatSubpartBucket(name: string, parts: string[]): string | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    return parts[0].replace(/^<([a-zA-Z0-9_-]+)/, `<$1 data-vm-subpart="${name}"`);
  }
  return `<g data-vm-subpart="${name}">\n${parts.join('\n')}\n</g>`;
}

// =========================================================================
// 2. generate_surface_detail — Perspective / Host-Clipped Architectural Detail
// =========================================================================

export type SurfaceDetailPattern =
  | 'terracotta_tiles'
  | 'ashlar_stone'
  | 'cobble_stone'
  | 'wood_planks'
  | 'shutter_louvers';

export interface GenerateSurfaceDetailResult {
  svg: string;
  pathCount: number;
  anchorCount: number;
  budgetCapped: boolean;
  seed: number;
  bbox: GeometryBBox;
}

export function runGenerateSurfaceDetail(params: {
  pattern: SurfaceDetailPattern;
  targetQuad?: TargetQuad;
  host?: GeometryPathInput;
  rows?: number;
  columns?: number;
  baseColor: string;
  shadowColor?: string;
  highlightColor?: string;
  variation?: number;
  seed?: number;
  maxPaths?: number;
  maxAnchors?: number;
  artboard?: { width: number; height: number };
}): GenerateSurfaceDetailResult {
  if (!params.targetQuad && !params.host) {
    throw new Error('generate_surface_detail requires either `targetQuad` or `host` silhouette.');
  }

  const seed = Math.floor(params.seed ?? 2025);
  const rng = createMulberry32(seed);
  const variation = Math.max(0, Math.min(0.45, params.variation ?? 0.14));
  const baseHex = normalizeOpaqueHex(params.baseColor, '#C46849');
  const shadowHex = params.shadowColor
    ? normalizeOpaqueHex(params.shadowColor, '#5C2C1D')
    : shiftOklabTemperature(baseHex, -0.22, '#2B3350', 0.42);
  const highlightHex = params.highlightColor
    ? normalizeOpaqueHex(params.highlightColor, '#F2B892')
    : shiftOklabTemperature(baseHex, 0.14, '#FFF2CC', 0.36);

  const limits = resolveBudgetLimits(params.maxPaths, params.maxAnchors);
  const tracker = new BudgetTracker(limits);
  const acc = createBoundsAcc();

  // Compute safe rows/columns fitting cleanly inside the path budget (each unit emits 1-2 paths)
  const pathsPerUnit = params.pattern === 'terracotta_tiles' || params.pattern === 'shutter_louvers' ? 2 : 1.5;
  const maxUnits = Math.max(4, Math.floor((limits.maxPaths * 0.92) / pathsPerUnit));

  let rows = Math.max(
    2,
    Math.round(
      params.rows ??
        (params.pattern === 'shutter_louvers'
          ? 14
          : params.pattern === 'wood_planks'
            ? 8
            : params.pattern === 'terracotta_tiles'
              ? 6
              : 6)
    )
  );
  let cols = Math.max(
    1,
    Math.round(
      params.columns ??
        (params.pattern === 'shutter_louvers'
          ? 1
          : params.pattern === 'wood_planks'
            ? 3
            : params.pattern === 'terracotta_tiles'
              ? 8
              : 7)
    )
  );

  // Proportionally scale grid down if caller requested more units than budget permits, keeping full surface coverage
  if (rows * cols > maxUnits) {
    const scale = Math.sqrt(maxUnits / (rows * cols));
    rows = Math.max(2, Math.floor(rows * scale));
    cols = Math.max(1, Math.floor(cols * scale));
    while (rows * cols > maxUnits && (rows > 2 || cols > 1)) {
      if (cols >= rows && cols > 1) cols--;
      else if (rows > 2) rows--;
      else break;
    }
    tracker.budgetCapped = true;
  }

  return withPaperScope((scope) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hostBoundary: any = null;
    let mapUnitPoint: (u: number, v: number) => Point2D;

    if (params.targetQuad) {
      const H = solveHomography({ x: 0, y: 0, width: 1, height: 1 }, params.targetQuad);
      mapUnitPoint = (u, v) => applyHomographyPoint(H, { x: u, y: v });
    } else {
      const hostItems = importInputToPathItems(scope, params.host!);
      if (hostItems.length === 0) {
        throw new Error('generate_surface_detail host contains no measurable vector geometry.');
      }
      hostBoundary = unitePathItems(scope, hostItems, true);
      if (!hostBoundary || !hostBoundary.bounds) {
        throw new Error('Failed to build host silhouette for generate_surface_detail.');
      }
      if (typeof hostBoundary.reorient === 'function') hostBoundary.reorient();
      const hb = hostBoundary.bounds;
      mapUnitPoint = (u, v) => ({
        x: hb.left + u * hb.width,
        y: hb.top + v * hb.height,
      });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let artboardRect: any = null;
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      artboardRect = new scope.Path.Rectangle(
        new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
      );
      artboardRect.remove();
    }

    const svgParts: string[] = [];

    const emitUnitPoly = (unitPts: Point2D[], fill: string): boolean => {
      const worldPts = unitPts.map((pt) => mapUnitPoint(pt.x, pt.y));
      const rawD = buildClosedPolyD(worldPts);
      if (!rawD) return false;
      const clipped = clipClosedPathAgainstBoundaries(scope, rawD, hostBoundary, artboardRect);
      if (!clipped) return false;
      if (!tracker.commit(clipped.d)) return false;
      svgParts.push(
        buildPathElement(clipped.d, {
          fill,
          ...(clipped.isCompound ? { fillRule: 'evenodd' } : {}),
        })
      );
      extendBoundsFromPath(scope, acc, clipped.d, clipped.isCompound);
      return true;
    };

    const varyHex = (hex: string, scale = 1): string => {
      const dL = (rng() * 2 - 1) * variation * 0.55 * scale;
      const target = dL >= 0 ? highlightHex : shadowHex;
      return shiftOklabTemperature(hex, dL, target, Math.min(0.45, Math.abs(dL) * 2.2));
    };

    try {
      const du = 1 / cols;
      const dv = 1 / rows;

      if (params.pattern === 'terracotta_tiles') {
        // Overlapping Spanish barrel roof courses: bottom shadow lip + arched barrel body
        for (let r = 0; r < rows; r++) {
          const v0 = r * dv;
          const v1 = (r + 1) * dv;
          const stagger = (r % 2) * 0.25 * du;
          for (let c = -1; c <= cols; c++) {
            const rawU0 = c * du + stagger;
            const rawU1 = rawU0 + du;
            if (rawU1 <= 0.001 || rawU0 >= 0.999) continue;
            const u0 = Math.max(0, rawU0 + du * 0.04);
            const u1 = Math.min(1, rawU1 - du * 0.04);
            if (u1 - u0 < 0.005) continue;
            const uMid = (u0 + u1) * 0.5;
            const archDip = dv * 0.18;

            // Crisp underside cast lip shadow
            const lipPts: Point2D[] = [
              { x: u0, y: Math.min(1, v1 - dv * 0.16) },
              { x: uMid, y: Math.min(1, v1 - dv * 0.16 + archDip * 0.6) },
              { x: u1, y: Math.min(1, v1 - dv * 0.16) },
              { x: u1, y: Math.min(1, v1) },
              { x: uMid, y: Math.min(1, v1 + archDip * 0.4) },
              { x: u0, y: Math.min(1, v1) },
            ];
            if (!emitUnitPoly(lipPts, varyHex(shadowHex, 0.5))) break;

            // Sunlit curved barrel tile face
            const tilePts: Point2D[] = [
              { x: u0, y: v0 },
              { x: u1, y: v0 },
              { x: u1, y: Math.min(1, v1 - dv * 0.14) },
              { x: uMid, y: Math.min(1, v1 - dv * 0.06) },
              { x: u0, y: Math.min(1, v1 - dv * 0.14) },
            ];
            const tileCol = rng() < 0.28 ? varyHex(highlightHex, 0.7) : varyHex(baseHex, 1);
            if (!emitUnitPoly(tilePts, tileCol)) break;
          }
          if (tracker.budgetCapped) break;
        }
      } else if (params.pattern === 'ashlar_stone' || params.pattern === 'cobble_stone') {
        // Staggered weathered stone blocks with dark recessed mortar shadow bevels
        const isCobble = params.pattern === 'cobble_stone';
        const gapU = du * (isCobble ? 0.11 : 0.06);
        const gapV = dv * (isCobble ? 0.13 : 0.07);
        for (let r = 0; r < rows; r++) {
          const v0 = r * dv + gapV * 0.5;
          const v1 = (r + 1) * dv - gapV * 0.5;
          const stagger = (r % 2) * 0.45 * du;
          for (let c = -1; c <= cols; c++) {
            const rawU0 = c * du + stagger + gapU * 0.5;
            const rawU1 = (c + 1) * du + stagger - gapU * 0.5;
            const u0 = Math.max(0.002, rawU0);
            const u1 = Math.min(0.998, rawU1);
            if (u1 - u0 < du * 0.2) continue;

            const chamfer = isCobble ? Math.min(du, dv) * 0.16 : Math.min(du, dv) * 0.04;
            const jx = (rng() - 0.5) * gapU * 0.4;
            const jy = (rng() - 0.5) * gapV * 0.4;
            const stonePts: Point2D[] = isCobble
              ? [
                  { x: u0 + chamfer + jx, y: v0 + jy },
                  { x: u1 - chamfer + jx, y: v0 - jy },
                  { x: u1, y: v0 + chamfer },
                  { x: u1, y: v1 - chamfer },
                  { x: u1 - chamfer, y: v1 },
                  { x: u0 + chamfer, y: v1 },
                  { x: u0, y: v1 - chamfer },
                  { x: u0, y: v0 + chamfer },
                ]
              : [
                  { x: u0, y: v0 },
                  { x: u1, y: v0 },
                  { x: u1, y: v1 },
                  { x: u0, y: v1 },
                ];

            const stoneCol = varyHex(baseHex, 1.15);
            if (!emitUnitPoly(stonePts, stoneCol)) break;

            // Subtle underside mortar/bevel shadow strip on alternating blocks to stay well under anchor budget
            if ((r + c) % 2 === 0 && tracker.pathCount + 1 < limits.maxPaths) {
              const shadowBandH = (v1 - v0) * 0.18;
              const bevelPts: Point2D[] = [
                { x: u0 + chamfer * 0.5, y: v1 - shadowBandH },
                { x: u1 - chamfer * 0.5, y: v1 - shadowBandH },
                { x: u1 - chamfer * 0.5, y: v1 },
                { x: u0 + chamfer * 0.5, y: v1 },
              ];
              emitUnitPoly(bevelPts, varyHex(shadowHex, 0.4));
            }
          }
          if (tracker.budgetCapped) break;
        }
      } else if (params.pattern === 'wood_planks') {
        const seamV = dv * 0.08;
        const seamU = du * 0.025;
        for (let r = 0; r < rows; r++) {
          const v0 = r * dv + seamV * 0.5;
          const v1 = (r + 1) * dv - seamV * 0.5;
          const stagger = ((r * 0.37) % 1) * du;
          for (let c = -1; c <= cols; c++) {
            const u0 = Math.max(0, c * du + stagger + seamU);
            const u1 = Math.min(1, (c + 1) * du + stagger - seamU);
            if (u1 - u0 < 0.04) continue;

            // Plank face
            const plankPts: Point2D[] = [
              { x: u0, y: v0 },
              { x: u1, y: v0 },
              { x: u1, y: v1 },
              { x: u0, y: v1 },
            ];
            if (!emitUnitPoly(plankPts, varyHex(baseHex, 1.0))) break;

            // Dark plank groove edge
            const groovePts: Point2D[] = [
              { x: u0, y: v1 },
              { x: u1, y: v1 },
              { x: u1, y: Math.min(1, v1 + seamV * 0.9) },
              { x: u0, y: Math.min(1, v1 + seamV * 0.9) },
            ];
            emitUnitPoly(groovePts, shadowHex);
          }
          if (tracker.budgetCapped) break;
        }
      } else {
        // shutter_louvers: crisp sunlit slat face + recessed dark shadow gap per slat
        const insetU = 0.06;
        for (let r = 0; r < rows; r++) {
          const v0 = r * dv + dv * 0.08;
          const vMid = r * dv + dv * 0.62;
          const v1 = (r + 1) * dv - dv * 0.04;

          const slatPts: Point2D[] = [
            { x: insetU, y: v0 },
            { x: 1 - insetU, y: v0 },
            { x: 1 - insetU, y: vMid },
            { x: insetU, y: vMid },
          ];
          if (!emitUnitPoly(slatPts, varyHex(highlightHex, 0.45))) break;

          const recessPts: Point2D[] = [
            { x: insetU, y: vMid },
            { x: 1 - insetU, y: vMid },
            { x: 1 - insetU, y: v1 },
            { x: insetU, y: v1 },
          ];
          if (!emitUnitPoly(recessPts, varyHex(shadowHex, 0.35))) break;
        }
      }
    } finally {
      hostBoundary?.remove?.();
      artboardRect?.remove?.();
    }

    return {
      svg: svgParts.join('\n'),
      pathCount: tracker.pathCount,
      anchorCount: tracker.anchorCount,
      budgetCapped: tracker.budgetCapped,
      seed,
      bbox: finalizeBounds(acc),
    };
  });
}

// =========================================================================
// 3. generate_terrain_strata — Stratified Geological Cliffs & Rock Facets
// =========================================================================

export interface TerrainStrataPalette {
  sunlitFace: string;
  midRock: string;
  shadowCrevice: string;
  rimLight?: string;
}

export interface GenerateTerrainStrataResult {
  svg: string;
  defsSvg?: string;
  pathCount: number;
  anchorCount: number;
  budgetCapped: boolean;
  seed: number;
  bbox: GeometryBBox;
}

export function runGenerateTerrainStrata(params: {
  ridgePoints?: Point2D[];
  baseY?: number;
  host?: GeometryPathInput;
  sunAngleDeg?: number;
  palette: TerrainStrataPalette;
  strataCount?: number;
  jaggedness?: number;
  seed?: number;
  maxPaths?: number;
  maxAnchors?: number;
  artboard?: { width: number; height: number };
  idPrefix?: string;
}): GenerateTerrainStrataResult {
  const seed = Math.floor(params.seed ?? 7001);
  const rng = createMulberry32(seed);
  const sunRad = ((params.sunAngleDeg ?? -35) * Math.PI) / 180;
  const sunDirX = Math.cos(sunRad);
  const sunDirY = Math.sin(sunRad);
  const jaggedness = Math.max(0.05, Math.min(1.0, params.jaggedness ?? 0.55));
  const strataCount = Math.max(2, Math.min(12, Math.round(params.strataCount ?? 5)));

  const pal: TerrainStrataPalette = {
    sunlitFace: normalizeOpaqueHex(params.palette.sunlitFace, '#D8A47F'),
    midRock: normalizeOpaqueHex(params.palette.midRock, '#9C6B53'),
    shadowCrevice: normalizeOpaqueHex(params.palette.shadowCrevice, '#4A384A'),
    rimLight: params.palette.rimLight
      ? normalizeOpaqueHex(params.palette.rimLight, '#F7DFC2')
      : shiftOklabTemperature(normalizeOpaqueHex(params.palette.sunlitFace, '#D8A47F'), 0.14, '#FFF3D1', 0.45),
  };

  const limits = resolveBudgetLimits(params.maxPaths, params.maxAnchors);
  const tracker = new BudgetTracker(limits);
  const acc = createBoundsAcc();

  return withPaperScope((scope) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let cliffSilhouette: any = null;
    let ridgePts: Point2D[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    if (params.host) {
      const hostItems = importInputToPathItems(scope, params.host);
      if (hostItems.length === 0) {
        throw new Error('generate_terrain_strata host contains no measurable vector geometry.');
      }
      cliffSilhouette = unitePathItems(scope, hostItems, true);
      if (!cliffSilhouette || !cliffSilhouette.bounds) {
        throw new Error('Failed to build closed cliff silhouette for generate_terrain_strata.');
      }
      if (typeof cliffSilhouette.reorient === 'function') cliffSilhouette.reorient();
      const b = cliffSilhouette.bounds;
      minX = b.left;
      maxX = b.right;
      minY = b.top;
      maxY = b.bottom;
      // Synthesize a top ridge polyline spanning the host silhouette
      const steps = 8;
      for (let i = 0; i <= steps; i++) {
        const x = minX + (i / steps) * (maxX - minX);
        const y = minY + Math.sin((i / steps) * Math.PI) * (maxY - minY) * 0.08;
        ridgePts.push({ x, y });
      }
    } else if (params.ridgePoints && params.ridgePoints.length >= 2) {
      ridgePts = params.ridgePoints
        .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
        .sort((a, b) => a.x - b.x);
      if (ridgePts.length < 2) {
        throw new Error('generate_terrain_strata requires at least 2 finite ridgePoints.');
      }
      for (const p of ridgePts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const baseY =
        typeof params.baseY === 'number' && Number.isFinite(params.baseY)
          ? Math.max(maxY + 20, params.baseY)
          : maxY + Math.max(120, (maxX - minX) * 0.35);
      maxY = baseY;

      const closedCliffPts: Point2D[] = [
        ...ridgePts,
        { x: ridgePts[ridgePts.length - 1].x, y: baseY },
        { x: ridgePts[0].x, y: baseY },
      ];
      const baseD = buildClosedPolyD(closedCliffPts);
      cliffSilhouette = new scope.Path({ pathData: baseD, insert: false });
      cliffSilhouette.closed = true;
      if (typeof cliffSilhouette.reorient === 'function') cliffSilhouette.reorient();
    } else {
      throw new Error('generate_terrain_strata requires either `ridgePoints` or `host` silhouette.');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let artboardRect: any = null;
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      artboardRect = new scope.Path.Rectangle(
        new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
      );
      artboardRect.remove();
    }

    const width = Math.max(20, maxX - minX);
    const height = Math.max(20, maxY - minY);
    const safePrefix = (params.idPrefix || `terrain_${seed}`)
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .slice(0, 40);
    const baseGradId = `${safePrefix}_base_grad`;
    const defsParts: string[] = [
      `<linearGradient id="${escapeXmlAttr(baseGradId)}" gradientUnits="userSpaceOnUse" x1="${r1(minX)}" y1="${r1(minY)}" x2="${r1(minX)}" y2="${r1(maxY)}">` +
        `<stop offset="0%" stop-color="${pal.midRock}" />` +
        `<stop offset="68%" stop-color="${mixOklabHex(pal.midRock, pal.shadowCrevice, 0.42)}" />` +
        `<stop offset="100%" stop-color="${pal.shadowCrevice}" />` +
        `</linearGradient>`,
    ];

    const baseParts: string[] = [];
    const strataParts: string[] = [];
    const facetParts: string[] = [];
    const rimParts: string[] = [];

    const emitClipped = (bucket: string[], rawD: string, fill: string, clipToCliff = true): boolean => {
      if (!rawD) return false;
      const clipped = clipClosedPathAgainstBoundaries(
        scope,
        rawD,
        clipToCliff ? cliffSilhouette : null,
        artboardRect
      );
      if (!clipped) return false;
      if (!tracker.commit(clipped.d)) return false;
      bucket.push(
        buildPathElement(clipped.d, {
          fill,
          ...(clipped.isCompound ? { fillRule: 'evenodd' } : {}),
        })
      );
      extendBoundsFromPath(scope, acc, clipped.d, clipped.isCompound);
      return true;
    };

    try {
      // 1. Base cliff mass (clamped to artboard if provided)
      const cliffD = (cliffSilhouette.pathData || '').trim();
      emitClipped(baseParts, cliffD, `url(#${baseGradId})`, false);

      // 2. Geological strata bands dipping slightly across cliff face, intersected strictly inside cliff
      const dipSlope = (rng() * 2 - 1) * 0.14;
      const bandNodes = 7;
      for (let s = 0; s < strataCount; s++) {
        const fracTop = 0.1 + (s / strataCount) * 0.78;
        const bandH = (height / strataCount) * (0.34 + rng() * 0.28);
        const topEdge: Point2D[] = [];
        const botEdge: Point2D[] = [];
        for (let k = 0; k <= bandNodes; k++) {
          const u = k / bandNodes;
          const x = minX - width * 0.04 + u * width * 1.08;
          const baseLineY = minY + fracTop * height + (u - 0.5) * width * dipSlope;
          const jag = (rng() * 2 - 1) * bandH * 0.45 * jaggedness;
          topEdge.push({ x, y: baseLineY + jag });
          botEdge.push({ x, y: baseLineY + bandH + (rng() * 2 - 1) * bandH * 0.35 * jaggedness });
        }
        const bandPts = [...topEdge, ...botEdge.reverse()];
        const bandCol =
          s % 2 === 0
            ? mixOklabHex(pal.midRock, pal.sunlitFace, 0.28 + rng() * 0.22)
            : mixOklabHex(pal.midRock, pal.shadowCrevice, 0.35 + rng() * 0.25);
        if (!emitClipped(strataParts, buildClosedPolyD(bandPts), bandCol, true)) break;
      }

      // 3. Interlocking sunlit rock faces & dark fracture shadow crevices
      const remainingPaths = Math.max(4, limits.maxPaths - tracker.pathCount - 6);
      const facetCols = Math.max(3, Math.min(10, Math.round(4 + width / 320)));
      const facetRows = Math.max(2, Math.min(5, Math.floor(remainingPaths / (facetCols * 2))));

      for (let r = 0; r < facetRows; r++) {
        for (let c = 0; c < facetCols; c++) {
          const cx0 = minX + ((c + 0.15 + rng() * 0.7) / facetCols) * width;
          const cy0 = minY + ((r + 0.18 + rng() * 0.65) / facetRows) * height;
          const fw = (width / facetCols) * (0.45 + rng() * 0.55);
          const fh = (height / facetRows) * (0.5 + rng() * 0.55);

          // Split each rock buttress into a sun-facing plane + shadow-side crevice wedge
          const sunRight = sunDirX >= 0;
          const ridgeOffsetX = (rng() * 2 - 1) * fw * 0.22 * jaggedness;
          const apex: Point2D = { x: cx0 + ridgeOffsetX, y: cy0 - fh * 0.5 };
          const foot: Point2D = { x: cx0 - ridgeOffsetX * 0.6, y: cy0 + fh * 0.52 };
          const leftWing: Point2D = {
            x: cx0 - fw * (0.55 + rng() * 0.22),
            y: cy0 + (rng() * 2 - 1) * fh * 0.25,
          };
          const rightWing: Point2D = {
            x: cx0 + fw * (0.55 + rng() * 0.22),
            y: cy0 + (rng() * 2 - 1) * fh * 0.25,
          };

          const litPoly = sunRight ? [apex, rightWing, foot] : [apex, leftWing, foot];
          const shadowPoly = sunRight ? [apex, leftWing, foot] : [apex, rightWing, foot];

          const litCol = shiftOklabTemperature(
            pal.sunlitFace,
            (rng() * 2 - 1) * 0.06,
            pal.rimLight,
            0.22
          );
          const shCol = shiftOklabTemperature(
            pal.shadowCrevice,
            (rng() * 2 - 1) * 0.05,
            pal.shadowCrevice,
            0.15
          );

          if (!emitClipped(facetParts, buildClosedPolyD(litPoly), litCol, true)) break;
          if (!emitClipped(facetParts, buildClosedPolyD(shadowPoly), shCol, true)) break;
        }
        if (tracker.budgetCapped) break;
      }

      // 4. Crisp sun-catching ridge rim highlights along sun-facing ridge segments
      const rimThickness = Math.max(4, Math.min(24, height * 0.028));
      for (let i = 0; i < ridgePts.length - 1; i++) {
        const a = ridgePts[i];
        const b = ridgePts[i + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        if (len < 6) continue;
        // Outward upward normal
        const nx = dy / len;
        const ny = -dx / len;
        const sunDot = nx * sunDirX + ny * sunDirY;
        if (sunDot < -0.1) continue;
        const rimPoly: Point2D[] = [
          a,
          b,
          { x: b.x - nx * rimThickness, y: b.y - ny * rimThickness + rimThickness * 0.5 },
          { x: a.x - nx * rimThickness, y: a.y - ny * rimThickness + rimThickness * 0.5 },
        ];
        if (!emitClipped(rimParts, buildClosedPolyD(rimPoly), pal.rimLight!, true)) break;
      }
    } finally {
      cliffSilhouette?.remove?.();
      artboardRect?.remove?.();
    }

    const groups = [
      formatSubpartBucket('cliff-mass', baseParts),
      formatSubpartBucket('rock-strata', strataParts),
      formatSubpartBucket('rock-facets', facetParts),
      formatSubpartBucket('ridge-rim', rimParts),
    ].filter((g): g is string => Boolean(g));

    return {
      svg: groups.join('\n'),
      ...(defsParts.length > 0 ? { defsSvg: defsParts.join('\n') } : {}),
      pathCount: tracker.pathCount,
      anchorCount: tracker.anchorCount,
      budgetCapped: tracker.budgetCapped,
      seed,
      bbox: finalizeBounds(acc),
    };
  });
}
