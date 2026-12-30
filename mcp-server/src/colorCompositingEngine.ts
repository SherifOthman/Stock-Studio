/**
 * Pure, zero-dependency mathematical color-compositing, analytical lighting/shadow field,
 * receiver validation, and source-aware adaptive EPS-10 baking engine.
 *
 * Implements ONLY the verified `srgb-prototype` mathematical model proven against real
 * Adobe Illustrator CC EPS-10 round-trips and Ghostscript renders:
 *   - Direct sRGB channel lerp: MIX(a, b, t) = (1 - t) * a + t * b
 *   - Sequential compositing: base -> lights[] -> shadows[]
 *   - Gaussian radial lights with cutoff = 3 * sigma (default)
 *   - Cast shadow umbra (inside projected polygon) + Gaussian penumbra (outside)
 *   - Native-first userSpaceOnUse <radialGradient> (10 stops, zero fx/fy) for
 *     uniform solid receiver + single isotropic light
 *   - Source-aware adaptive horizontal <linearGradient> strips with solid center-sample
 *     underlay, +0.025px seam overlap, coarse/local error tolerances, and horizontal
 *     stop pruning — NEVER blindly merging disconnected geometry.
 */

import { getHeadlessDomConstructors, roundCoord } from './geometryEngine.js';

export type RgbTuple = [number, number, number];

export interface Point2D {
  x: number;
  y: number;
}

export type CompositingErrorCode =
  | 'INVALID_OR_TRANSLUCENT_COLOR'
  | 'UNSUPPORTED_UNKNOWN_BACKGROUND'
  | 'UNSUPPORTED_RASTER_IMAGE'
  | 'UNSUPPORTED_PATTERN_PAINT'
  | 'UNSUPPORTED_FILTER'
  | 'UNSUPPORTED_MASK'
  | 'UNSUPPORTED_USE_OR_SYMBOL'
  | 'UNSUPPORTED_LIVE_TEXT'
  | 'UNSUPPORTED_CLIP_PATH'
  | 'UNSUPPORTED_TRANSLUCENT_PAINT'
  | 'UNSUPPORTED_BLEND_MODE'
  | 'UNSUPPORTED_RADIAL_FOCAL_OFFSET'
  | 'UNSUPPORTED_GRADIENT_TRANSFORM'
  | 'UNSUPPORTED_GRADIENT_STROKE'
  | 'BROKEN_GRADIENT_REF'
  | 'EMPTY_RECEIVER_GEOMETRY'
  | 'OPEN_FILLED_PATH'
  | 'INVALID_LIGHT_SPEC'
  | 'INVALID_SHADOW_SPEC'
  | 'UNSUPPORTED_COMPACT_EFFECT'
  | 'BUDGET_EXCEEDED';

export class ColorCompositingError extends Error {
  readonly code: CompositingErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: CompositingErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ColorCompositingError';
    this.code = code;
    this.details = details;
  }
}

// =========================================================================
// 1. Strict Opaque Color Parsing & Proven Prototype sRGB Math
// =========================================================================

const STRICT_HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * Strictly parses an opaque `#RGB` or `#RRGGBB` color.
 * NEVER silently strips alpha from `#RGBA`, `#RRGGBBAA`, `rgba()`, or `transparent`.
 */
export function parseStrictOpaqueHex(raw: string | null | undefined, label = 'color'): RgbTuple {
  if (typeof raw !== 'string') {
    throw new ColorCompositingError(
      'INVALID_OR_TRANSLUCENT_COLOR',
      `Invalid ${label}: expected opaque #RGB or #RRGGBB hex string.`
    );
  }
  const trimmed = raw.trim();
  const match = trimmed.match(STRICT_HEX_RE);
  if (!match) {
    throw new ColorCompositingError(
      'INVALID_OR_TRANSLUCENT_COLOR',
      `Unsupported or translucent ${label} "${trimmed}". Use strict 100% opaque #RRGGBB hex (no alpha, rgba(), transparent, or url()).`
    );
  }
  const hex = match[1];
  if (hex.length === 3) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

export function rgbToHexUpper(rgb: RgbTuple): string {
  const ch = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

export function normalizeStrictOpaqueHex(raw: string | null | undefined, label = 'color'): string {
  return rgbToHexUpper(parseStrictOpaqueHex(raw, label));
}

/**
 * Exact prototype sRGB channel lerp: `MIX(a, b, t) = (1 - t) * a + t * b`.
 */
export function mixSrgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const u = Math.max(0, Math.min(1, t));
  const inv = 1 - u;
  return [
    inv * a[0] + u * b[0],
    inv * a[1] + u * b[1],
    inv * a[2] + u * b[2],
  ];
}

export function mixSrgbHex(hexA: string, hexB: string, t: number): string {
  return rgbToHexUpper(mixSrgb(parseStrictOpaqueHex(hexA, 'colorA'), parseStrictOpaqueHex(hexB, 'colorB'), t));
}

export function maxAbsRgbDiff(a: RgbTuple, b: RgbTuple): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

// =========================================================================
// 2. Analytical Base Paint, Light & Shadow Field Specs
// =========================================================================

export interface GradientStopSpec {
  offset: number;
  color: string;
}

export type BasePaintFieldSpec =
  | {
      kind: 'solid';
      color: string;
    }
  | {
      kind: 'linearGradient';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      stops: GradientStopSpec[];
    }
  | {
      kind: 'radialGradient';
      cx: number;
      cy: number;
      r: number;
      stops: GradientStopSpec[];
    };

export interface LightEffectSpec {
  id: string;
  kind: 'radial';
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  color: string;
  strength: number;
  /** Gaussian cutoff in multiples of sigma (default: 3, matching verified prototype). */
  cutoffSigma?: number;
}

export type ShadowEffectSpec =
  | {
      id: string;
      kind: 'cast';
      polygon: Point2D[];
      softnessPx: number;
      color: string;
      strength: number;
    }
  | {
      id: string;
      kind: 'contact';
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      color: string;
      strength: number;
      cutoffSigma?: number;
    };

export interface LightingBudgetConfig {
  /** Hard maximum number of emitted vector paths across a single baked receiver layer (server ceiling: 800). */
  maxPaths: number;
  /** Hard maximum number of emitted gradient definitions across a single baked receiver layer (server ceiling: 800). */
  maxGradientDefs: number;
  /** Hard maximum total path anchor vertices (server ceiling: 24000). */
  maxAnchors: number;
  /** Hard maximum estimated emitted SVG byte size (server ceiling: 1,200,000 bytes). */
  maxEstimatedSvgBytes: number;
  /** Hard maximum field sample evaluations (work cap; server ceiling: 250,000). */
  maxSampleEvaluations: number;
  /** Minimum adaptive strip height in px (server floor: 0.25, caller may only raise). */
  minRowHeightPx: number;
  /** Maximum adaptive strip height in px (default: 18, server cap: 120). */
  maxRowHeightPx: number;
  /** Vertical color-difference tolerance outside narrow hotspot bands (default: 2.5 RGB). */
  coarseTolRgb: number;
  /** Tighter vertical tolerance inside declared hotspot / narrow-light bands (default: 0.9 RGB). */
  localTolRgb: number;
  /** Horizontal linear-gradient stop pruning threshold (default: 1.0 RGB). */
  stopPruneErrRgb: number;
  /** Uniform horizontal grid interval count before adding source-aware knots (default: 32, server cap: 128). */
  uniformXIntervals: number;
}

/**
 * Finite server-owned hard ceilings. Caller-provided `budget` overrides may ONLY tighten
 * these limits — never relax them above the server ceilings.
 */
export const SERVER_HARD_LIGHTING_BUDGET = {
  maxPaths: 800,
  maxGradientDefs: 800,
  maxAnchors: 24_000,
  maxEstimatedSvgBytes: 1_200_000,
  maxSampleEvaluations: 250_000,
  minRowHeightPx: 0.25,
  maxRowHeightPx: 120,
  minCoarseTolRgb: 0.25,
  maxCoarseTolRgb: 20,
  minLocalTolRgb: 0.25,
  maxLocalTolRgb: 10,
  minStopPruneErrRgb: 0.2,
  maxStopPruneErrRgb: 8,
  minUniformXIntervals: 8,
  maxUniformXIntervals: 128,
  // Call-wide hard maximums across ALL receivers in a single multi-receiver call
  maxTotalPaths: 2_000,
  maxTotalGradientDefs: 2_000,
  maxTotalAnchors: 60_000,
  maxTotalEstimatedSvgBytes: 3_000_000,
  maxTotalSampleEvaluations: 500_000,
} as const;

export const DEFAULT_LIGHTING_BUDGET: LightingBudgetConfig = {
  maxPaths: SERVER_HARD_LIGHTING_BUDGET.maxPaths,
  maxGradientDefs: SERVER_HARD_LIGHTING_BUDGET.maxGradientDefs,
  maxAnchors: SERVER_HARD_LIGHTING_BUDGET.maxAnchors,
  maxEstimatedSvgBytes: SERVER_HARD_LIGHTING_BUDGET.maxEstimatedSvgBytes,
  maxSampleEvaluations: SERVER_HARD_LIGHTING_BUDGET.maxSampleEvaluations,
  minRowHeightPx: SERVER_HARD_LIGHTING_BUDGET.minRowHeightPx,
  maxRowHeightPx: 18,
  coarseTolRgb: 2.5,
  localTolRgb: 0.9,
  stopPruneErrRgb: 1.0,
  uniformXIntervals: 32,
};

/**
 * Resolves a caller-supplied budget by strictly clamping every field so callers
 * can only TIGHTEN server-owned hard maximums (never raise them).
 */
export function resolveLightingBudget(
  overrides?: Partial<LightingBudgetConfig>
): LightingBudgetConfig {
  if (!overrides) return { ...DEFAULT_LIGHTING_BUDGET };
  const clampTightMax = (val: unknown, fallback: number, serverMax: number, minVal: number): number => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.min(serverMax, Math.max(minVal, Math.round(val)));
  };
  return {
    maxPaths: clampTightMax(
      overrides.maxPaths,
      DEFAULT_LIGHTING_BUDGET.maxPaths,
      SERVER_HARD_LIGHTING_BUDGET.maxPaths,
      1
    ),
    maxGradientDefs: clampTightMax(
      overrides.maxGradientDefs,
      DEFAULT_LIGHTING_BUDGET.maxGradientDefs,
      SERVER_HARD_LIGHTING_BUDGET.maxGradientDefs,
      1
    ),
    maxAnchors: clampTightMax(
      overrides.maxAnchors,
      DEFAULT_LIGHTING_BUDGET.maxAnchors,
      SERVER_HARD_LIGHTING_BUDGET.maxAnchors,
      4
    ),
    maxEstimatedSvgBytes: clampTightMax(
      overrides.maxEstimatedSvgBytes,
      DEFAULT_LIGHTING_BUDGET.maxEstimatedSvgBytes,
      SERVER_HARD_LIGHTING_BUDGET.maxEstimatedSvgBytes,
      1024
    ),
    maxSampleEvaluations: clampTightMax(
      overrides.maxSampleEvaluations,
      DEFAULT_LIGHTING_BUDGET.maxSampleEvaluations,
      SERVER_HARD_LIGHTING_BUDGET.maxSampleEvaluations,
      16
    ),
    minRowHeightPx:
      typeof overrides.minRowHeightPx === 'number' && Number.isFinite(overrides.minRowHeightPx)
        ? Math.max(SERVER_HARD_LIGHTING_BUDGET.minRowHeightPx, Math.min(18, overrides.minRowHeightPx))
        : DEFAULT_LIGHTING_BUDGET.minRowHeightPx,
    maxRowHeightPx:
      typeof overrides.maxRowHeightPx === 'number' && Number.isFinite(overrides.maxRowHeightPx)
        ? Math.max(0.5, Math.min(SERVER_HARD_LIGHTING_BUDGET.maxRowHeightPx, overrides.maxRowHeightPx))
        : DEFAULT_LIGHTING_BUDGET.maxRowHeightPx,
    coarseTolRgb:
      typeof overrides.coarseTolRgb === 'number' && Number.isFinite(overrides.coarseTolRgb)
        ? Math.max(SERVER_HARD_LIGHTING_BUDGET.minCoarseTolRgb, Math.min(SERVER_HARD_LIGHTING_BUDGET.maxCoarseTolRgb, overrides.coarseTolRgb))
        : DEFAULT_LIGHTING_BUDGET.coarseTolRgb,
    localTolRgb:
      typeof overrides.localTolRgb === 'number' && Number.isFinite(overrides.localTolRgb)
        ? Math.max(SERVER_HARD_LIGHTING_BUDGET.minLocalTolRgb, Math.min(SERVER_HARD_LIGHTING_BUDGET.maxLocalTolRgb, overrides.localTolRgb))
        : DEFAULT_LIGHTING_BUDGET.localTolRgb,
    stopPruneErrRgb:
      typeof overrides.stopPruneErrRgb === 'number' && Number.isFinite(overrides.stopPruneErrRgb)
        ? Math.max(SERVER_HARD_LIGHTING_BUDGET.minStopPruneErrRgb, Math.min(SERVER_HARD_LIGHTING_BUDGET.maxStopPruneErrRgb, overrides.stopPruneErrRgb))
        : DEFAULT_LIGHTING_BUDGET.stopPruneErrRgb,
    uniformXIntervals: clampTightMax(
      overrides.uniformXIntervals,
      DEFAULT_LIGHTING_BUDGET.uniformXIntervals,
      SERVER_HARD_LIGHTING_BUDGET.maxUniformXIntervals,
      SERVER_HARD_LIGHTING_BUDGET.minUniformXIntervals
    ),
  };
}

export function validateLightSpec(light: LightEffectSpec): LightEffectSpec {
  if (!light || typeof light !== 'object') {
    throw new ColorCompositingError('INVALID_LIGHT_SPEC', 'Light entry must be an object.');
  }
  if (
    !Number.isFinite(light.cx) ||
    !Number.isFinite(light.cy) ||
    !Number.isFinite(light.rx) ||
    !Number.isFinite(light.ry) ||
    light.rx <= 0 ||
    light.ry <= 0
  ) {
    throw new ColorCompositingError(
      'INVALID_LIGHT_SPEC',
      `Light "${light.id || 'unnamed'}" requires finite cx, cy and strictly positive rx, ry.`
    );
  }
  if (!Number.isFinite(light.strength) || light.strength < 0 || light.strength > 1) {
    throw new ColorCompositingError(
      'INVALID_LIGHT_SPEC',
      `Light "${light.id || 'unnamed'}" strength must be within [0, 1] (got ${light.strength}).`
    );
  }
  const cutoff = light.cutoffSigma ?? 3;
  if (!Number.isFinite(cutoff) || cutoff <= 0.5 || cutoff > 6) {
    throw new ColorCompositingError(
      'INVALID_LIGHT_SPEC',
      `Light "${light.id || 'unnamed'}" cutoffSigma must be within (0.5, 6].`
    );
  }
  return {
    id: (light.id || 'light').trim(),
    kind: 'radial',
    cx: light.cx,
    cy: light.cy,
    rx: light.rx,
    ry: light.ry,
    color: normalizeStrictOpaqueHex(light.color, `light "${light.id || 'unnamed'}" color`),
    strength: light.strength,
    cutoffSigma: cutoff,
  };
}

export function validateShadowSpec(shadow: ShadowEffectSpec): ShadowEffectSpec {
  if (!shadow || typeof shadow !== 'object') {
    throw new ColorCompositingError('INVALID_SHADOW_SPEC', 'Shadow entry must be an object.');
  }
  if (!Number.isFinite(shadow.strength) || shadow.strength < 0 || shadow.strength > 1) {
    throw new ColorCompositingError(
      'INVALID_SHADOW_SPEC',
      `Shadow "${shadow.id || 'unnamed'}" strength must be within [0, 1].`
    );
  }
  const color = normalizeStrictOpaqueHex(shadow.color, `shadow "${shadow.id || 'unnamed'}" color`);
  if (shadow.kind === 'contact') {
    if (
      !Number.isFinite(shadow.cx) ||
      !Number.isFinite(shadow.cy) ||
      !Number.isFinite(shadow.rx) ||
      !Number.isFinite(shadow.ry) ||
      shadow.rx <= 0 ||
      shadow.ry <= 0
    ) {
      throw new ColorCompositingError(
        'INVALID_SHADOW_SPEC',
        `Contact shadow "${shadow.id || 'unnamed'}" requires finite cx, cy and positive rx, ry.`
      );
    }
    const cutoff = shadow.cutoffSigma ?? 3;
    return {
      id: (shadow.id || 'contact').trim(),
      kind: 'contact',
      cx: shadow.cx,
      cy: shadow.cy,
      rx: shadow.rx,
      ry: shadow.ry,
      color,
      strength: shadow.strength,
      cutoffSigma: cutoff,
    };
  }
  if (!Array.isArray(shadow.polygon) || shadow.polygon.length < 3) {
    throw new ColorCompositingError(
      'INVALID_SHADOW_SPEC',
      `Cast shadow "${shadow.id || 'unnamed'}" requires polygon with at least 3 vertices.`
    );
  }
  for (const pt of shadow.polygon) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      throw new ColorCompositingError(
        'INVALID_SHADOW_SPEC',
        `Cast shadow "${shadow.id || 'unnamed'}" polygon contains non-finite coordinates.`
      );
    }
  }
  if (!Number.isFinite(shadow.softnessPx) || shadow.softnessPx < 0) {
    throw new ColorCompositingError(
      'INVALID_SHADOW_SPEC',
      `Cast shadow "${shadow.id || 'unnamed'}" softnessPx must be >= 0.`
    );
  }
  return {
    id: (shadow.id || 'cast').trim(),
    kind: 'cast',
    polygon: shadow.polygon.map((p) => ({ x: p.x, y: p.y })),
    softnessPx: shadow.softnessPx,
    color,
    strength: shadow.strength,
  };
}

// =========================================================================
// 3. Exact Point-in-Polygon & Distance Helpers (for Cast Shadow Penumbra)
// =========================================================================

function pointInPolygon(x: number, y: number, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-15) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToPolygonBoundary(px: number, py: number, poly: Point2D[]): number {
  let minD = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const d = distToSegment(px, py, poly[j].x, poly[j].y, poly[i].x, poly[i].y);
    if (d < minD) minD = d;
  }
  return minD;
}

function sampleStops(stops: Array<{ offset: number; color: RgbTuple }>, tRaw: number): RgbTuple {
  if (stops.length === 0) return [0, 0, 0];
  if (stops.length === 1) return stops[0].color;
  const t = Math.max(0, Math.min(1, tRaw));
  if (t <= stops[0].offset) return stops[0].color;
  const last = stops[stops.length - 1];
  if (t >= last.offset) return last.color;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a.offset && t <= b.offset) {
      const span = b.offset - a.offset;
      const localT = span <= 1e-12 ? 0 : (t - a.offset) / span;
      return mixSrgb(a.color, b.color, localT);
    }
  }
  return last.color;
}

export interface CompiledEffectField {
  eval: (x: number, y: number) => RgbTuple;
  extraX: number[];
  extraY: number[];
  /** Y intervals `[yMin, yMax]` requiring tighter `localTolRgb` (e.g. narrow light hotspots). */
  localRefinementYRanges: Array<[number, number]>;
  /** Exact targeted test points around narrow lights / contact shadows for hotspot error verification. */
  targetedSamplePoints: Point2D[];
  /** Bounding boxes of all effects so untouched shapes can short-circuit cleanly. */
  effectBounds: Array<{ minX: number; minY: number; maxX: number; maxY: number }>;
}

function compileBaseEvaluator(base: BasePaintFieldSpec): (x: number, y: number) => RgbTuple {
  if (base.kind === 'solid') {
    const rgb = parseStrictOpaqueHex(base.color, 'base solid color');
    return () => rgb;
  }
  const compiledStops = [...base.stops]
    .map((s) => ({
      offset: Math.max(0, Math.min(1, s.offset)),
      color: parseStrictOpaqueHex(s.color, 'base gradient stop'),
    }))
    .sort((a, b) => a.offset - b.offset);

  if (base.kind === 'linearGradient') {
    const dx = base.x2 - base.x1;
    const dy = base.y2 - base.y1;
    const denom = dx * dx + dy * dy;
    if (denom <= 1e-12) {
      const first = compiledStops[0]?.color ?? [0, 0, 0];
      return () => first;
    }
    return (x, y) => {
      const t = Math.max(0, Math.min(1, ((x - base.x1) * dx + (y - base.y1) * dy) / denom));
      return sampleStops(compiledStops, t);
    };
  }

  const invR = 1 / Math.max(1e-6, base.r);
  return (x, y) => {
    const t = Math.max(0, Math.min(1, Math.hypot(x - base.cx, y - base.cy) * invR));
    return sampleStops(compiledStops, t);
  };
}

/**
 * Compiles the verified sequential `srgb-prototype` field: `base -> lights[] -> shadows[]`.
 */
export function compileEffectField(
  base: BasePaintFieldSpec,
  lights: LightEffectSpec[],
  shadows: ShadowEffectSpec[]
): CompiledEffectField {
  const baseEval = compileBaseEvaluator(base);
  const compiledEffects: Array<(x: number, y: number) => { rgb: RgbTuple; a: number }> = [];
  const extraX: number[] = [];
  const extraY: number[] = [];
  const localRefinementYRanges: Array<[number, number]> = [];
  const targetedSamplePoints: Point2D[] = [];
  const effectBounds: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];

  for (const rawLight of lights) {
    const light = validateLightSpec(rawLight);
    const rgb = parseStrictOpaqueHex(light.color, `light "${light.id}"`);
    const cutoff = light.cutoffSigma ?? 3;
    const cutoffSq = cutoff * cutoff;
    const invRx = 1 / light.rx;
    const invRy = 1 / light.ry;
    const strength = light.strength;

    compiledEffects.push((x, y) => {
      const nx = (x - light.cx) * invRx;
      const ny = (y - light.cy) * invRy;
      const d2 = nx * nx + ny * ny;
      if (d2 >= cutoffSq) return { rgb, a: 0 };
      return { rgb, a: strength * Math.exp(-0.5 * d2) };
    });

    effectBounds.push({
      minX: light.cx - light.rx * cutoff,
      minY: light.cy - light.ry * cutoff,
      maxX: light.cx + light.rx * cutoff,
      maxY: light.cy + light.ry * cutoff,
    });

    const isNarrow = Math.min(light.rx, light.ry) <= 28;
    const knotFactors = isNarrow
      ? [-4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]
      : [-3, -2, -1, -0.5, 0, 0.5, 1, 2, 3];
    for (const k of knotFactors) {
      extraX.push(light.cx + k * light.rx);
      extraY.push(light.cy + k * light.ry);
    }

    if (isNarrow) {
      const padY = Math.max(light.ry * 4.5, 28);
      localRefinementYRanges.push([light.cy - padY, light.cy + padY]);
      targetedSamplePoints.push(
        { x: light.cx, y: light.cy },
        { x: light.cx + 0.5 * light.rx, y: light.cy },
        { x: light.cx, y: light.cy + 0.5 * light.ry },
        { x: light.cx, y: light.cy - 0.7 * light.ry },
        { x: light.cx + 1.6 * light.rx, y: light.cy },
        { x: light.cx - 1.6 * light.rx, y: light.cy },
        { x: light.cx, y: light.cy + 1.7 * light.ry }
      );
    } else {
      targetedSamplePoints.push(
        { x: light.cx, y: light.cy },
        { x: light.cx + 0.75 * light.rx, y: light.cy },
        { x: light.cx, y: light.cy + 0.75 * light.ry }
      );
    }
  }

  for (const rawShadow of shadows) {
    const sh = validateShadowSpec(rawShadow);
    const rgb = parseStrictOpaqueHex(sh.color, `shadow "${sh.id}"`);
    const strength = sh.strength;

    if (sh.kind === 'contact') {
      const cutoff = sh.cutoffSigma ?? 3;
      const cutoffSq = cutoff * cutoff;
      const invRx = 1 / sh.rx;
      const invRy = 1 / sh.ry;
      compiledEffects.push((x, y) => {
        const nx = (x - sh.cx) * invRx;
        const ny = (y - sh.cy) * invRy;
        const d2 = nx * nx + ny * ny;
        if (d2 >= cutoffSq) return { rgb, a: 0 };
        return { rgb, a: strength * Math.exp(-0.5 * d2) };
      });
      effectBounds.push({
        minX: sh.cx - sh.rx * cutoff,
        minY: sh.cy - sh.ry * cutoff,
        maxX: sh.cx + sh.rx * cutoff,
        maxY: sh.cy + sh.ry * cutoff,
      });
      for (const k of [-3, -2, -1, 0, 1, 2, 3]) {
        extraX.push(sh.cx + k * sh.rx);
        extraY.push(sh.cy + k * sh.ry);
      }
      if (Math.min(sh.rx, sh.ry) <= 28) {
        const padY = Math.max(sh.ry * 2.5, 18);
        localRefinementYRanges.push([sh.cy - padY, sh.cy + padY]);
      }
      targetedSamplePoints.push(
        { x: sh.cx, y: sh.cy },
        { x: sh.cx + sh.rx * 0.5, y: sh.cy }
      );
    } else {
      const poly = sh.polygon;
      const soft = sh.softnessPx;
      const cutoffDist = soft > 0 ? soft * 4 : 0;
      let pMinX = Infinity;
      let pMinY = Infinity;
      let pMaxX = -Infinity;
      let pMaxY = -Infinity;
      for (const pt of poly) {
        if (pt.x < pMinX) pMinX = pt.x;
        if (pt.y < pMinY) pMinY = pt.y;
        if (pt.x > pMaxX) pMaxX = pt.x;
        if (pt.y > pMaxY) pMaxY = pt.y;
        extraX.push(pt.x);
        extraY.push(pt.y);
      }
      effectBounds.push({
        minX: pMinX - cutoffDist,
        minY: pMinY - cutoffDist,
        maxX: pMaxX + cutoffDist,
        maxY: pMaxY + cutoffDist,
      });
      if (soft > 0) {
        extraX.push(pMinX - soft, pMaxX + soft);
        extraY.push(pMinY - soft, pMaxY + soft);
      }
      const centroid = poly.reduce(
        (acc, p) => ({ x: acc.x + p.x / poly.length, y: acc.y + p.y / poly.length }),
        { x: 0, y: 0 }
      );
      targetedSamplePoints.push(centroid);

      compiledEffects.push((x, y) => {
        if (
          x < pMinX - cutoffDist ||
          x > pMaxX + cutoffDist ||
          y < pMinY - cutoffDist ||
          y > pMaxY + cutoffDist
        ) {
          return { rgb, a: 0 };
        }
        if (pointInPolygon(x, y, poly)) {
          return { rgb, a: strength };
        }
        if (soft <= 1e-6) {
          return { rgb, a: 0 };
        }
        const dist = distToPolygonBoundary(x, y, poly);
        if (dist >= cutoffDist) return { rgb, a: 0 };
        return { rgb, a: strength * Math.exp(-0.5 * (dist / soft) * (dist / soft)) };
      });
    }
  }

  return {
    eval: (x, y) => {
      let c = baseEval(x, y);
      for (let i = 0; i < compiledEffects.length; i++) {
        const eff = compiledEffects[i](x, y);
        if (eff.a > 0) {
          c = mixSrgb(c, eff.rgb, eff.a);
        }
      }
      return c;
    },
    extraX,
    extraY,
    localRefinementYRanges,
    targetedSamplePoints,
    effectBounds,
  };
}

// =========================================================================
// 4. Native-First Gradient Definition & Adaptive Strip Planning
// =========================================================================

const NATIVE_RADIAL_STOP_TS = [0, 0.12, 0.24, 0.36, 0.48, 0.6, 0.72, 0.84, 0.95, 1];

/**
 * Emits a strictly EPS-10-safe `userSpaceOnUse` `<radialGradient>` (10 stops, ZERO `fx`/`fy`)
 * matching `vector_light_shadow_qa.py`'s `native_radial` output verbatim.
 */
export function buildNativeRadialGradientDef(params: {
  id: string;
  baseColor: string;
  light: LightEffectSpec;
}): string {
  const baseRgb = parseStrictOpaqueHex(params.baseColor, 'baseColor');
  const light = validateLightSpec(params.light);
  const lightRgb = parseStrictOpaqueHex(light.color, 'light color');
  const cutoff = light.cutoffSigma ?? 3;
  const r = roundCoord(cutoff * light.rx);

  const stops = NATIVE_RADIAL_STOP_TS.map((t) => {
    const alpha = t < 1 ? light.strength * Math.exp(-0.5 * (t * cutoff) * (t * cutoff)) : 0;
    const hex = rgbToHexUpper(mixSrgb(baseRgb, lightRgb, alpha));
    const offsetStr = String(Math.round(t * 1e8) / 1e8);
    return `<stop offset="${offsetStr}" stop-color="${hex}" />`;
  }).join('');

  // A native elliptical gradient is still a single editable fill (verified by
  // Illustrator EPS10 export/reopen). The outer stop matches the solid receiver.
  if (Math.abs(light.rx - light.ry) > 1e-3) {
    return `<radialGradient id="${params.id}" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="matrix(${r} 0 0 ${roundCoord(cutoff * light.ry)} ${roundCoord(light.cx)} ${roundCoord(light.cy)})">${stops}</radialGradient>`;
  }
  return `<radialGradient id="${params.id}" gradientUnits="userSpaceOnUse" cx="${roundCoord(light.cx)}" cy="${roundCoord(light.cy)}" r="${r}">${stops}</radialGradient>`;
}

export interface AdaptiveStripPlanRow {
  y0: number;
  y1: number;
  ym: number;
  stops: Array<{ offset: number; color: string }>;
}

export function buildSourceAwareXKnots(params: {
  x0: number;
  x1: number;
  extraX: number[];
  uniformIntervals: number;
}): number[] {
  const { x0, x1, extraX, uniformIntervals } = params;
  const w = Math.max(1e-6, x1 - x0);
  const raw: number[] = [];
  for (let k = 0; k <= uniformIntervals; k++) {
    raw.push(x0 + (w * k) / uniformIntervals);
  }
  for (const vx of extraX) {
    if (vx > x0 + 1e-4 && vx < x1 - 1e-4) {
      raw.push(vx);
    }
  }
  raw.sort((a, b) => a - b);
  const deduped: number[] = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] - deduped[deduped.length - 1] > 1e-3) {
      deduped.push(raw[i]);
    }
  }
  if (deduped[deduped.length - 1] < x1 - 1e-4) deduped.push(x1);
  return deduped;
}

function getEffectiveRowTol(y: number, budget: LightingBudgetConfig, ranges: Array<[number, number]>): number {
  for (const [rMin, rMax] of ranges) {
    if (y >= rMin && y <= rMax) return budget.localTolRgb;
  }
  return budget.coarseTolRgb;
}

/**
 * Exact prototype source-aware adaptive horizontal strip planner.
 * Throws `ColorCompositingError('BUDGET_EXCEEDED', ...)` explicitly if strip count exceeds
 * `remainingPaths` or `remainingGradientDefs` — NEVER silently skips rows or degrades hotspots.
 */
export function planAdaptiveHorizontalStrips(params: {
  bounds: { x0: number; y0: number; x1: number; y1: number };
  field: CompiledEffectField;
  budget: LightingBudgetConfig;
  remainingPaths: number;
  remainingGradientDefs: number;
  remainingSampleEvaluations?: number;
  statsOut?: { sampleEvaluations: number };
}): AdaptiveStripPlanRow[] {
  const { bounds, field, budget } = params;
  const maxSamples = Math.min(
    budget.maxSampleEvaluations,
    params.remainingSampleEvaluations ?? budget.maxSampleEvaluations
  );
  const x0 = bounds.x0;
  const y0 = bounds.y0;
  const x1 = bounds.x1;
  const y1 = bounds.y1;
  const w = Math.max(1e-6, x1 - x0);

  const X = buildSourceAwareXKnots({
    x0,
    x1,
    extraX: field.extraX,
    uniformIntervals: budget.uniformXIntervals,
  });
  const Y = Array.from(new Set(field.extraY.filter((vy) => vy > y0 + 1e-4 && vy < y1 - 1e-4))).sort(
    (a, b) => a - b
  );

  let sampleEvaluations = 0;
  const cache = new Map<string, RgbTuple>();
  const samp = (x: number, y: number): RgbTuple => {
    const key = `${Math.round(x * 1e4)}|${Math.round(y * 1e4)}`;
    let val = cache.get(key);
    if (!val) {
      sampleEvaluations++;
      if (sampleEvaluations > maxSamples) {
        if (params.statsOut) params.statsOut.sampleEvaluations = sampleEvaluations;
        throw new ColorCompositingError(
          'BUDGET_EXCEEDED',
          `Adaptive baking exceeded sample evaluation work cap (sampleEvaluations=${sampleEvaluations}, maxSampleEvaluations=${maxSamples}).`,
          { sampleEvaluations, maxSampleEvaluations: maxSamples }
        );
      }
      val = field.eval(x, y);
      cache.set(key, val);
    }
    return val;
  };

  const rows: AdaptiveStripPlanRow[] = [];
  let y = y0;
  let yIdx = 0;

  while (y < y1 - 1e-5) {
    while (yIdx < Y.length && Y[yIdx] <= y + 1e-4) yIdx++;
    const nextY = yIdx < Y.length ? Y[yIdx] : y1;
    let hi = Math.min(y1, y + budget.maxRowHeightPx, nextY);
    const tol = getEffectiveRowTol(y, budget, field.localRefinementYRanges);

    while (hi - y > budget.minRowHeightPx) {
      let maxDiff = 0;
      for (let i = 0; i < X.length; i++) {
        const diff = maxAbsRgbDiff(samp(X[i], y), samp(X[i], hi));
        if (diff > maxDiff) {
          maxDiff = diff;
          if (maxDiff > tol) break;
        }
      }
      if (maxDiff <= tol) break;
      hi = y + (hi - y) * 0.65;
    }

    if (hi - y < 1e-4) {
      hi = Math.min(y1, y + budget.minRowHeightPx);
    }

    const ym = (y + hi) * 0.5;
    const pts: Array<{ x: number; c: RgbTuple }> = X.map((x) => ({ x, c: samp(x, ym) }));
    const keep: Array<{ x: number; c: RgbTuple }> = [pts[0]];
    for (let k = 1; k < pts.length - 1; k++) {
      const curr = pts[k];
      const prev = keep[keep.length - 1];
      const next = pts[k + 1];
      const span = Math.max(1e-9, next.x - prev.x);
      const interp = mixSrgb(prev.c, next.c, (curr.x - prev.x) / span);
      if (maxAbsRgbDiff(curr.c, interp) > budget.stopPruneErrRgb) {
        keep.push(curr);
      }
    }
    keep.push(pts[pts.length - 1]);

    const stops = keep.map((pt) => ({
      offset: Math.round(Math.max(0, Math.min(1, (pt.x - x0) / w)) * 1e6) / 1e6,
      color: rgbToHexUpper(pt.c),
    }));

    rows.push({
      y0: y,
      y1: Math.min(y1, hi + 0.025), // +0.025px vertical overlap prevents hairline seams
      ym,
      stops,
    });

    if (rows.length > params.remainingPaths || rows.length > params.remainingGradientDefs) {
      throw new ColorCompositingError(
        'BUDGET_EXCEEDED',
        `Adaptive baking exceeded complexity budget (strips=${rows.length}, remainingPaths=${params.remainingPaths}, remainingGradientDefs=${params.remainingGradientDefs}). Simplify light/shadow count, soften narrow hotspots, or explicitly raise budget.`,
        {
          emittedStrips: rows.length,
          remainingPaths: params.remainingPaths,
          remainingGradientDefs: params.remainingGradientDefs,
        }
      );
    }

    y = hi;
  }

  if (params.statsOut) params.statsOut.sampleEvaluations = sampleEvaluations;
  return rows;
}

// =========================================================================
// 5. Analytical Error Measurement (Global + Targeted Hotspot)
// =========================================================================

export interface ApproximationErrorSummary {
  meanAbsRgb: number;
  p95AbsRgb: number;
  maxAbsRgb: number;
  sampleCount: number;
}

function summarizeErrors(diffs: number[]): ApproximationErrorSummary {
  if (diffs.length === 0) {
    return { meanAbsRgb: 0, p95AbsRgb: 0, maxAbsRgb: 0, sampleCount: 0 };
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return {
    meanAbsRgb: Math.round((sum / sorted.length) * 100) / 100,
    p95AbsRgb: Math.round(sorted[p95Idx] * 100) / 100,
    maxAbsRgb: Math.round(sorted[sorted.length - 1] * 100) / 100,
    sampleCount: sorted.length,
  };
}

export function evalStripPlanAt(
  rows: AdaptiveStripPlanRow[],
  x0: number,
  x1: number,
  x: number,
  y: number
): RgbTuple | null {
  if (rows.length === 0) return null;
  let lo = 0;
  let hi = rows.length - 1;
  let match: AdaptiveStripPlanRow | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = rows[mid];
    if (y < r.y0) hi = mid - 1;
    else if (y > r.y1) lo = mid + 1;
    else {
      match = r;
      break;
    }
  }
  if (!match) return null;
  const w = Math.max(1e-6, x1 - x0);
  const t = Math.max(0, Math.min(1, (x - x0) / w));
  const compiled = match.stops.map((s) => ({
    offset: s.offset,
    color: parseStrictOpaqueHex(s.color, 'strip stop'),
  }));
  return sampleStops(compiled, t);
}

export function measureStripPlanError(params: {
  rows: AdaptiveStripPlanRow[];
  bounds: { x0: number; y0: number; x1: number; y1: number };
  field: CompiledEffectField;
  sampleCount?: number;
}): {
  global: ApproximationErrorSummary;
  targeted: ApproximationErrorSummary;
} {
  const { rows, bounds, field } = params;
  const w = Math.max(1, bounds.x1 - bounds.x0);
  const h = Math.max(1, bounds.y1 - bounds.y0);
  const globalDiffs: number[] = [];
  const targetedDiffs: number[] = [];

  // Deterministic Halton-like / grid interior samples (zero RNG drift across runs)
  const target = params.sampleCount ?? 120;
  const cols = Math.max(4, Math.ceil(Math.sqrt((target * w) / h)));
  const nRows = Math.max(4, Math.ceil(target / cols));
  for (let r = 0; r < nRows; r++) {
    const sy = bounds.y0 + ((r + 0.5) / nRows) * h;
    for (let c = 0; c < cols; c++) {
      const sx = bounds.x0 + ((c + 0.5) / cols) * w;
      const approx = evalStripPlanAt(rows, bounds.x0, bounds.x1, sx, sy);
      if (!approx) continue;
      const expected = field.eval(sx, sy);
      globalDiffs.push(
        Math.abs(approx[0] - expected[0]),
        Math.abs(approx[1] - expected[1]),
        Math.abs(approx[2] - expected[2])
      );
    }
  }

  for (const pt of field.targetedSamplePoints) {
    if (pt.x < bounds.x0 || pt.x > bounds.x1 || pt.y < bounds.y0 || pt.y > bounds.y1) continue;
    const approx = evalStripPlanAt(rows, bounds.x0, bounds.x1, pt.x, pt.y);
    if (!approx) continue;
    const expected = field.eval(pt.x, pt.y);
    targetedDiffs.push(
      Math.abs(approx[0] - expected[0]),
      Math.abs(approx[1] - expected[1]),
      Math.abs(approx[2] - expected[2])
    );
  }

  return {
    global: summarizeErrors(globalDiffs),
    targeted: summarizeErrors(targetedDiffs),
  };
}

// =========================================================================
// 6. Strict Receiver SVG Validator (Hard Rejection of Unsupported Features)
// =========================================================================

function getAttrOrInlineStyle(el: Element, prop: string): string | undefined {
  const styleAttr = el.getAttribute('style');
  if (styleAttr) {
    const rx = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
    const m = styleAttr.match(rx);
    if (m && m[1]?.trim()) return m[1].trim();
  }
  const attr = el.getAttribute(prop);
  if (attr !== null && attr.trim() !== '') return attr.trim();
  return undefined;
}

function parseOptionalFraction(raw?: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const s = raw.trim();
  const isPct = s.endsWith('%');
  const num = parseFloat(isPct ? s.slice(0, -1) : s);
  if (!Number.isFinite(num)) return null;
  return isPct ? num / 100 : num;
}

function parseGradCoordUnit(raw: string | null, fallbackPct: number): { value: number; isPct: boolean } {
  if (!raw || !raw.trim()) return { value: fallbackPct, isPct: true };
  const s = raw.trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? { value: n, isPct: true } : { value: fallbackPct, isPct: true };
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? { value: n, isPct: false } : { value: fallbackPct, isPct: true };
}

const VALID_SHAPE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

export interface ValidatedReceiverInfo {
  root: Element;
  defsById: Map<string, Element>;
  shapeCount: number;
}

/**
 * Validates that a receiver SVG fragment (plus its referenced `<defs>`) is 100% pure,
 * opaque, EPS-10-compatible vector geometry eligible for deterministic lighting/shadow baking.
 * Rejects unsupported constructs with explicit `ColorCompositingError` codes.
 */
export function validateReceiverSvg(
  receiverSvg: string,
  defsSvg = ''
): ValidatedReceiverInfo {
  const { DOMParser: HeadlessDOMParser } = getHeadlessDomConstructors();
  if (!HeadlessDOMParser) {
    throw new Error('DOMParser is unavailable for receiver validation.');
  }
  if (!receiverSvg || !receiverSvg.trim()) {
    throw new ColorCompositingError(
      'EMPTY_RECEIVER_GEOMETRY',
      'Receiver SVG markup is empty.'
    );
  }

  const wrapped = `<svg xmlns="http://www.w3.org/2000/svg"><defs>${defsSvg}</defs>${receiverSvg}</svg>`;
  const doc = new HeadlessDOMParser().parseFromString(wrapped, 'image/svg+xml');
  const root = doc?.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
    throw new ColorCompositingError(
      'EMPTY_RECEIVER_GEOMETRY',
      'Receiver SVG could not be parsed as valid XML.'
    );
  }

  const defsById = new Map<string, Element>();
  for (const defsEl of Array.from(root.querySelectorAll('defs'))) {
    for (const child of Array.from(defsEl.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'filter') {
        throw new ColorCompositingError(
          'UNSUPPORTED_FILTER',
          'Receiver references an SVG <filter>; filters rasterize in EPS-10 and are rejected.'
        );
      }
      if (tag === 'mask') {
        throw new ColorCompositingError(
          'UNSUPPORTED_MASK',
          'Receiver contains an SVG <mask>; opacity masks are rejected in EPS-10.'
        );
      }
      if (tag === 'clippath') {
        throw new ColorCompositingError(
          'UNSUPPORTED_CLIP_PATH',
          'Receiver contains a <clipPath>; clipping masks are rejected in strict EPS-10.'
        );
      }
      if (tag === 'pattern') {
        throw new ColorCompositingError(
          'UNSUPPORTED_PATTERN_PAINT',
          'Receiver contains a <pattern> paint server; patterns are unsupported.'
        );
      }
      if (tag === 'symbol') {
        throw new ColorCompositingError(
          'UNSUPPORTED_USE_OR_SYMBOL',
          'Receiver contains a <symbol>; expand symbols into inline paths first.'
        );
      }
      const id = child.getAttribute('id')?.trim();
      if (id) defsById.set(id, child);
    }
  }

  let shapeCount = 0;
  const usedGradIds = new Set<string>();

  const validatePaintAttr = (el: Element, prop: 'fill' | 'stroke', val: string | undefined) => {
    if (!val) return;
    const trimmed = val.trim();
    const low = trimmed.toLowerCase();
    if (!trimmed || low === 'none') return;
    if (low === 'transparent') {
      throw new ColorCompositingError(
        'UNSUPPORTED_TRANSLUCENT_PAINT',
        `Receiver <${el.tagName}> uses ${prop}="transparent".`
      );
    }
    const urlMatch = trimmed.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
    if (urlMatch?.[1]) {
      if (prop === 'stroke') {
        throw new ColorCompositingError(
          'UNSUPPORTED_GRADIENT_STROKE',
          `Receiver <${el.tagName}> uses gradient stroke "${trimmed}".`
        );
      }
      const gid = urlMatch[1];
      const defEl = defsById.get(gid);
      if (!defEl) {
        throw new ColorCompositingError(
          'BROKEN_GRADIENT_REF',
          `Receiver references missing gradient "#${gid}".`
        );
      }
      const defTag = defEl.tagName.toLowerCase();
      if (defTag === 'pattern') {
        throw new ColorCompositingError(
          'UNSUPPORTED_PATTERN_PAINT',
          `Receiver references <pattern id="${gid}"> which is unsupported.`
        );
      }
      if (defTag !== 'lineargradient' && defTag !== 'radialgradient') {
        throw new ColorCompositingError(
          'BROKEN_GRADIENT_REF',
          `Receiver paint "#${gid}" is <${defTag}>, not a linearGradient or radialGradient.`
        );
      }
      usedGradIds.add(gid);
      return;
    }
    if (/^#[0-9a-f]{4}$/i.test(trimmed) || /^#[0-9a-f]{8}$/i.test(trimmed)) {
      throw new ColorCompositingError(
        'UNSUPPORTED_TRANSLUCENT_PAINT',
        `Receiver <${el.tagName}> uses alpha hex ${prop}="${trimmed}".`
      );
    }
    const rgbaMatch = trimmed.match(/^rgba?\([^)]*[,/]\s*([\d.]+%?)\s*\)$/i);
    if (rgbaMatch) {
      const a = parseOptionalFraction(rgbaMatch[1]);
      if (a === null || a < 0.999) {
        throw new ColorCompositingError(
          'UNSUPPORTED_TRANSLUCENT_PAINT',
          `Receiver <${el.tagName}> uses translucent ${prop}="${trimmed}".`
        );
      }
    }
  };

  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (el.closest('defs')) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'image') {
      throw new ColorCompositingError('UNSUPPORTED_RASTER_IMAGE', 'Receiver contains an embedded <image>.');
    }
    if (tag === 'use' || tag === 'symbol') {
      throw new ColorCompositingError('UNSUPPORTED_USE_OR_SYMBOL', `Receiver contains <${tag}>.`);
    }
    if (tag === 'text' || tag === 'tspan') {
      throw new ColorCompositingError('UNSUPPORTED_LIVE_TEXT', `Receiver contains live <${tag}>.`);
    }
    if (tag === 'filter') {
      throw new ColorCompositingError('UNSUPPORTED_FILTER', 'Receiver contains <filter>.');
    }
    if (tag === 'mask') {
      throw new ColorCompositingError('UNSUPPORTED_MASK', 'Receiver contains <mask>.');
    }
    if (tag === 'clippath') {
      throw new ColorCompositingError('UNSUPPORTED_CLIP_PATH', 'Receiver contains <clipPath>.');
    }

    const op = parseOptionalFraction(getAttrOrInlineStyle(el, 'opacity'));
    const fop = parseOptionalFraction(getAttrOrInlineStyle(el, 'fill-opacity'));
    const sop = parseOptionalFraction(getAttrOrInlineStyle(el, 'stroke-opacity'));
    if ((op !== null && op < 0.999) || (fop !== null && fop < 0.999) || (sop !== null && sop < 0.999)) {
      throw new ColorCompositingError(
        'UNSUPPORTED_TRANSLUCENT_PAINT',
        `Receiver <${tag}> contains live transparency (opacity < 1).`
      );
    }

    const blend = (getAttrOrInlineStyle(el, 'mix-blend-mode') ?? '').trim().toLowerCase();
    const elId = (el.getAttribute('id') ?? '').trim();
    if ((blend && blend !== 'normal') || /_(Screen|Multiply)(?:$|_)/i.test(elId)) {
      throw new ColorCompositingError(
        'UNSUPPORTED_BLEND_MODE',
        `Receiver <${tag}> uses non-normal blend mode "${blend || elId}".`
      );
    }

    const clipAttr = (getAttrOrInlineStyle(el, 'clip-path') ?? '').trim();
    if (clipAttr && clipAttr.toLowerCase() !== 'none') {
      throw new ColorCompositingError(
        'UNSUPPORTED_CLIP_PATH',
        `Receiver <${tag}> uses clip-path="${clipAttr}".`
      );
    }
    const maskAttr = (getAttrOrInlineStyle(el, 'mask') ?? '').trim();
    if (maskAttr && maskAttr.toLowerCase() !== 'none') {
      throw new ColorCompositingError(
        'UNSUPPORTED_MASK',
        `Receiver <${tag}> uses mask="${maskAttr}".`
      );
    }
    const filterAttr = (getAttrOrInlineStyle(el, 'filter') ?? '').trim();
    if (filterAttr && filterAttr.toLowerCase() !== 'none') {
      throw new ColorCompositingError(
        'UNSUPPORTED_FILTER',
        `Receiver <${tag}> uses filter="${filterAttr}".`
      );
    }

    if (VALID_SHAPE_TAGS.has(tag)) {
      shapeCount++;
      const fillVal = getAttrOrInlineStyle(el, 'fill');
      const strokeVal = getAttrOrInlineStyle(el, 'stroke');
      validatePaintAttr(el, 'fill', fillVal);
      validatePaintAttr(el, 'stroke', strokeVal);

      if (tag === 'path') {
        const d = (el.getAttribute('d') ?? '').trim();
        const hasFill = !fillVal || fillVal.toLowerCase() !== 'none';
        if (hasFill && d && !/[Zz]\s*$/.test(d)) {
          throw new ColorCompositingError(
            'OPEN_FILLED_PATH',
            'Receiver contains an open filled <path> missing closing Z.'
          );
        }
      }
    }
  }

  for (const gid of usedGradIds) {
    const gradEl = defsById.get(gid)!;
    const tag = gradEl.tagName.toLowerCase();
    if (gradEl.getAttribute('gradientTransform')) {
      throw new ColorCompositingError(
        'UNSUPPORTED_GRADIENT_TRANSFORM',
        `Gradient "#${gid}" uses gradientTransform which is unsupported for EPS-10 baking.`
      );
    }
    if (tag === 'radialgradient') {
      const fxAttr = gradEl.getAttribute('fx');
      const fyAttr = gradEl.getAttribute('fy');
      if (fxAttr !== null || fyAttr !== null) {
        const cx = parseGradCoordUnit(gradEl.getAttribute('cx'), 50);
        const cy = parseGradCoordUnit(gradEl.getAttribute('cy'), 50);
        const fx = fxAttr !== null ? parseGradCoordUnit(fxAttr, cx.value) : cx;
        const fy = fyAttr !== null ? parseGradCoordUnit(fyAttr, cy.value) : cy;
        if (
          fx.isPct !== cx.isPct ||
          Math.abs(fx.value - cx.value) > 0.01 ||
          fy.isPct !== cy.isPct ||
          Math.abs(fy.value - cy.value) > 0.01
        ) {
          throw new ColorCompositingError(
            'UNSUPPORTED_RADIAL_FOCAL_OFFSET',
            `radialGradient "#${gid}" offsets fx/fy from cx/cy.`
          );
        }
      }
    }
    const stops = Array.from(gradEl.children).filter((c) => c.tagName.toLowerCase() === 'stop');
    if (stops.length === 0) {
      throw new ColorCompositingError(
        'BROKEN_GRADIENT_REF',
        `Gradient "#${gid}" has zero <stop> elements.`
      );
    }
    for (const st of stops) {
      const stOp = parseOptionalFraction(getAttrOrInlineStyle(st, 'stop-opacity'));
      if (stOp !== null && stOp < 0.999) {
        throw new ColorCompositingError(
          'UNSUPPORTED_TRANSLUCENT_PAINT',
          `Gradient "#${gid}" contains translucent stop-opacity="${stOp}".`
        );
      }
      const stCol = (getAttrOrInlineStyle(st, 'stop-color') ?? '').trim();
      parseStrictOpaqueHex(stCol, `gradient "#${gid}" stop-color`);
    }
  }

  if (shapeCount === 0) {
    throw new ColorCompositingError(
      'EMPTY_RECEIVER_GEOMETRY',
      'Receiver contains no measurable vector shapes.'
    );
  }

  return { root, defsById, shapeCount };
}
