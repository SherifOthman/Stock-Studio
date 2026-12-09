import {
  buildPathElement,
  clipPaperItemToBoundary,
  GeometryBBox,
  GeometryPathInput,
  importInputToPathItems,
  rectToBBox,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';
import { applyHomographyPoint, Point2D, solveHomography, TargetQuad } from './formEngine.js';
import {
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

// =========================================================================
// generate_surface_detail — Perspective / Host-Clipped Architectural Detail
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

  // Compute safe rows/columns fitting cleanly inside path budget, accounting for staggered extra edge columns
  // and reserving 1 path for the full-coverage mortar/base underlay quad.
  const pathsPerUnit =
    params.pattern === 'terracotta_tiles' ||
    params.pattern === 'shutter_louvers' ||
    params.pattern === 'wood_planks'
      ? 2
      : 1.5;
  const staggerFactor = params.pattern === 'shutter_louvers' ? 1 : 1.2;
  const maxUnits = Math.max(
    4,
    Math.floor(((limits.maxPaths - 1) * 0.9) / (pathsPerUnit * staggerFactor))
  );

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

  let gridScaled = false;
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
    gridScaled = true;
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

    const emitUnitPoly = (
      unitPts: Point2D[],
      fill: string,
      extraAttrs?: Record<string, string>
    ): boolean => {
      const worldPts = unitPts.map((pt) => mapUnitPoint(pt.x, pt.y));
      const rawD = buildClosedPolyD(worldPts);
      if (!rawD) return false;
      const clipped = clipClosedPathAgainstBoundaries(scope, rawD, hostBoundary, artboardRect);
      if (!clipped) return false;
      if (!tracker.commit(clipped.d)) return false;
      svgParts.push(
        buildPathElement(
          clipped.d,
          {
            fill,
            ...(clipped.isCompound ? { fillRule: 'evenodd' } : {}),
          },
          extraAttrs
        )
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
      // Reserve & emit 1 full-coverage 100% opaque base/mortar underlay quad FIRST so there are zero hairline gaps
      const baseFill = params.pattern === 'shutter_louvers' ? baseHex : shadowHex;
      emitUnitPoly(
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
        baseFill,
        { 'data-vm-role': 'surface-base' }
      );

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
            const rawLeft = c * du + stagger;
            const rawRight = (c + 1) * du + stagger;
            if (rawRight <= 0 || rawLeft >= 1) continue;
            const u0 = rawLeft <= 0 ? 0 : Math.min(1, rawLeft + seamU * 0.5);
            const u1 = rawRight >= 1 ? 1 : Math.max(0, rawRight - seamU * 0.5);
            if (u1 - u0 < 0.002) continue;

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
      budgetCapped: gridScaled || tracker.budgetCapped,
      seed,
      bbox: finalizeBounds(acc),
    };
  });
}
