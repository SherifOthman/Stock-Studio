import { createRequire } from 'node:module';

import {
  ColorCompositingError,
  buildNativeRadialGradientDef,
  mixSrgb,
  normalizeStrictOpaqueHex,
  parseStrictOpaqueHex,
  rgbToHexUpper,
} from './colorCompositingEngine.js';

const require = createRequire(import.meta.url);

// Pure-JS headless Paper.js (jsdom-backed, zero node-canvas / node-gyp native dependencies)
// and pure-JS paperjs-offset for parallel offsetting & stroke expansion.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const paperModule: any = require('paper-jsdom');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const offsetModule: any = require('paperjs-offset');
const PaperOffset = offsetModule.PaperOffset ?? offsetModule.default ?? offsetModule;

export interface GeometryBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GeometryTransformOffset {
  x?: number;
  y?: number;
  scaleX?: number;
  scaleY?: number;
  rotation?: number;
}

export interface GeometryPathInput {
  d?: string;
  svg?: string;
  transformOffset?: GeometryTransformOffset;
}

export interface GeometryStyleOptions {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  opacity?: number;
  fillRule?: 'nonzero' | 'evenodd';
}

export type BooleanOperation = 'unite' | 'subtract' | 'intersect' | 'exclude';
export type OffsetJoinType = 'round' | 'miter' | 'bevel';
export type StrokeCapType = 'butt' | 'round' | 'square';

export function roundCoord(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rectToBBox(bounds: any): GeometryBBox {
  if (!bounds || !Number.isFinite(bounds.x)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: roundCoord(bounds.x),
    y: roundCoord(bounds.y),
    width: roundCoord(Math.max(0, bounds.width)),
    height: roundCoord(Math.max(0, bounds.height)),
  };
}

// Pooled lightweight PaperScope for fast zero-allocation sequential geometry ops.
// Falls back to an isolated temporary scope if called re-entrantly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pooledPaperScope: any = null;
let pooledScopeInUse = false;

/**
 * Executes a Paper.js operation inside a clean PaperScope and clears the project
 * in a `finally` block so sequential/concurrent MCP calls never leak paths or memory.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withPaperScope<T>(fn: (scope: any) => T): T {
  const canReusePool = !pooledScopeInUse;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let scope: any;
  let usingPooled = false;

  if (canReusePool) {
    if (!pooledPaperScope) {
      pooledPaperScope = new paperModule.PaperScope();
      pooledPaperScope.setup(new pooledPaperScope.Size(1, 1));
    }
    scope = pooledPaperScope;
    pooledScopeInUse = true;
    usingPooled = true;
  } else {
    scope = new paperModule.PaperScope();
    scope.setup(new scope.Size(1, 1));
  }

  try {
    if (scope.project) {
      scope.project.clear();
    }
    return fn(scope);
  } catch (err) {
    if (usingPooled) {
      // Discard pooled scope on unexpected Paper.js error so next call starts pristine
      try {
        pooledPaperScope?.project?.clear();
        pooledPaperScope?.project?.remove();
      } catch {
        // ignore
      }
      pooledPaperScope = null;
    }
    throw err;
  } finally {
    if (usingPooled) {
      try {
        if (scope.project) scope.project.clear();
      } catch {
        pooledPaperScope = null;
      }
      pooledScopeInUse = false;
    } else {
      try {
        if (scope.project) {
          scope.project.clear();
          scope.project.remove();
        }
      } catch {
        // Ignore teardown cleanup errors
      }
    }
  }
}

/**
 * Returns jsdom's DOMParser and XMLSerializer from the headless paper-jsdom runtime
 * (zero additional npm dependencies).
 */
export function getHeadlessDomConstructors(): {
  DOMParser?: typeof DOMParser;
  XMLSerializer?: typeof XMLSerializer;
} {
  const defaultView = paperModule?.document?.defaultView ?? paperModule?.window;
  return {
    DOMParser: defaultView?.DOMParser,
    XMLSerializer: defaultView?.XMLSerializer,
  };
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildPathElement(d: string, style?: GeometryStyleOptions, extraAttrs?: Record<string, string>): string {
  const attrs: string[] = [`d="${escapeXmlAttr(d)}"`];
  const fill = style?.fill ?? '#64748B';
  attrs.push(`fill="${escapeXmlAttr(fill)}"`);
  if (style?.fillRule === 'evenodd') {
    attrs.push('fill-rule="evenodd"');
  }
  if (style?.stroke) {
    attrs.push(`stroke="${escapeXmlAttr(style.stroke)}"`);
    if (style.strokeWidth !== undefined && style.strokeWidth > 0) {
      attrs.push(`stroke-width="${roundCoord(style.strokeWidth)}"`);
    }
  }
  // Strict EPS-10 Opaque Policy: never emit opacity < 1 on geometry elements.
  if (extraAttrs) {
    for (const [k, v] of Object.entries(extraAttrs)) {
      if (v !== undefined && v !== '') {
        attrs.push(`${k}="${escapeXmlAttr(v)}"`);
      }
    }
  }
  return `<path ${attrs.join(' ')} />`;
}

/**
 * Extracts primary paint attributes (fill, stroke, strokeWidth, opacity) from raw SVG markup
 * so geometry operations can preserve original layer styling when desired.
 */
export function extractPrimarySvgStyle(svgMarkup?: string): GeometryStyleOptions {
  if (!svgMarkup) return {};
  const style: GeometryStyleOptions = {};
  const fillMatch = svgMarkup.match(/\bfill\s*=\s*["']([^"']+)["']/i);
  if (fillMatch && fillMatch[1] && fillMatch[1].toLowerCase() !== 'none') {
    style.fill = fillMatch[1];
  }
  const strokeMatch = svgMarkup.match(/\bstroke\s*=\s*["']([^"']+)["']/i);
  if (strokeMatch && strokeMatch[1] && strokeMatch[1].toLowerCase() !== 'none') {
    style.stroke = strokeMatch[1];
  }
  const swMatch = svgMarkup.match(/\bstroke-width\s*=\s*["']([\d.]+)["']/i);
  if (swMatch) {
    const sw = parseFloat(swMatch[1]);
    if (Number.isFinite(sw) && sw > 0) style.strokeWidth = sw;
  }
  const opMatch = svgMarkup.match(/\bopacity\s*=\s*["']([\d.]+)["']/i);
  if (opMatch) {
    const op = parseFloat(opMatch[1]);
    if (Number.isFinite(op) && op >= 0 && op <= 1) style.opacity = op;
  }
  return style;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyTransformOffset(scope: any, item: any, offset?: GeometryTransformOffset): void {
  if (!offset) return;
  const sx = offset.scaleX ?? 1;
  const sy = offset.scaleY ?? 1;
  const rot = offset.rotation ?? 0;
  const tx = offset.x ?? 0;
  const ty = offset.y ?? 0;
  if (
    Math.abs(tx) < 1e-4 &&
    Math.abs(ty) < 1e-4 &&
    Math.abs(sx - 1) < 1e-4 &&
    Math.abs(sy - 1) < 1e-4 &&
    Math.abs(rot) < 1e-4
  ) {
    return;
  }
  const mat = new scope.Matrix();
  mat.translate(tx, ty);
  if (Math.abs(rot) > 1e-4) mat.rotate(rot);
  if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) mat.scale(sx, sy);
  item.transform(mat);
}

/**
 * Parses a raw path `d` string or SVG markup fragment into normalized world-space Paper.js PathItem(s).
 * Expands primitives (`rect`, `circle`, `ellipse`, `polygon`, `polyline`, `line`), bakes SVG transforms,
 * ignores `<defs>` / `<clipPath>` definition nodes, and avoids double-counting CompoundPath children.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function importInputToPathItems(scope: any, input: GeometryPathInput): any[] {
  let rawPaths: unknown[] = [];

  if (input.d && input.d.trim()) {
    const trimmed = input.d.trim();
    // Multi-subpath M...M strings automatically become CompoundPath when parsed via CompoundPath
    const moveCount = (trimmed.match(/[Mm]/g) || []).length;
    const item =
      moveCount > 1
        ? new scope.CompoundPath(trimmed)
        : new scope.Path(trimmed);
    applyTransformOffset(scope, item, input.transformOffset);
    if (item.bounds && (item.bounds.width > 0 || item.bounds.height > 0)) {
      rawPaths = [item];
    } else {
      item.remove();
      rawPaths = [];
    }
  } else if (input.svg && input.svg.trim()) {
    const trimmed = input.svg.trim();
    // Strip <defs>...</defs> blocks so clipPath/gradient children are not imported as drawable geometry
    const withoutDefs = trimmed.replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, '');
    const wrapped = /^<svg\b/i.test(withoutDefs)
      ? withoutDefs
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000">${withoutDefs}</svg>`;

    const imported = scope.project.importSVG(wrapped, {
      insert: true,
      expandShapes: true,
      applyMatrix: true,
    });

    if (imported) {
      applyTransformOffset(scope, imported, input.transformOffset);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const collected = imported.getItems({
        recursive: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        match: (node: any) => {
          if (node.clipMask) return false;
          if (node.className === 'CompoundPath') return true;
          if (node.className === 'Path') {
            return node.parent?.className !== 'CompoundPath';
          }
          return false;
        },
      });
      // Clone detached path items with baked world coordinates & inherited ancestor <g opacity>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rawPaths = collected.map((p: any) => {
        let effectiveOpacity = 1;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let curr: any = p;
        while (curr && curr.className !== 'Layer') {
          if (typeof curr.opacity === 'number' && Number.isFinite(curr.opacity)) {
            effectiveOpacity *= curr.opacity;
          }
          curr = curr.parent;
        }
        const clone = p.clone({ insert: false });
        clone.opacity = Math.max(0, Math.min(1, effectiveOpacity));
        if (clone.bounds && (clone.bounds.width > 0 || clone.bounds.height > 0)) {
          return clone;
        }
        return null;
      }).filter(Boolean);
      imported.remove();
    }
  }

  return rawPaths;
}

/**
 * Unites an array of Paper.js PathItems into a single normalized closed PathItem for booleans/shadows.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function unitePathItems(scope: any, items: any[], closeOpenPaths = true): any {
  if (items.length === 0) {
    throw new Error('No vector path geometry found in input.');
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prepared = items.map((item: any) => {
    const clone = item.clone({ insert: false });
    if (closeOpenPaths) {
      if (clone.className === 'Path' && !clone.closed && clone.segments.length >= 3) {
        clone.closed = true;
      } else if (clone.className === 'CompoundPath') {
        for (const child of clone.children ?? []) {
          if (!child.closed && child.segments.length >= 3) child.closed = true;
        }
      }
    }
    if (typeof clone.reorient === 'function') {
      clone.reorient();
    }
    return clone;
  });

  let acc = prepared[0];
  for (let i = 1; i < prepared.length; i++) {
    const next = acc.unite(prepared[i], { insert: false });
    acc.remove();
    prepared[i].remove();
    acc = next;
  }
  if (typeof acc.reorient === 'function') {
    acc.reorient();
  }
  return acc;
}

/**
 * Exact analytical circular-arc cubic Bézier corner filleting on a Paper.js Path.
 * Rounds sharp linear vertices by `radius` while clamping each vertex's effective radius
 * to `min(edgePrev, edgeNext) * 0.49` so adjacent fillets never overlap or self-intersect.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function roundSinglePathCorners(scope: any, path: any, radius: number): any {
  if (radius <= 0 || !path.segments || path.segments.length < 3) {
    return path.clone({ insert: false });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const segs: any[] = path.segments;
  const n = segs.length;
  const closed = Boolean(path.closed);
  const out = new scope.Path({ closed, insert: false });

  for (let i = 0; i < n; i++) {
    const curr = segs[i];
    const isEndpoint = !closed && (i === 0 || i === n - 1);
    const hasHandles =
      curr.handleIn.length > 0.05 || curr.handleOut.length > 0.05;

    if (isEndpoint || hasHandles) {
      out.add(curr.clone());
      continue;
    }

    const prev = segs[(i - 1 + n) % n];
    const next = segs[(i + 1) % n];

    // Skip corners whose incoming or outgoing curve is already curved
    if (prev.handleOut.length > 0.05 || next.handleIn.length > 0.05) {
      out.add(curr.clone());
      continue;
    }

    const pCurr = curr.point;
    const vIn = prev.point.subtract(pCurr);
    const vOut = next.point.subtract(pCurr);
    const lenIn = vIn.length;
    const lenOut = vOut.length;

    if (lenIn < 0.5 || lenOut < 0.5) {
      out.add(curr.clone());
      continue;
    }

    const uIn = vIn.normalize();
    const uOut = vOut.normalize();
    const dot = Math.max(-1, Math.min(1, uIn.dot(uOut)));
    const interiorAngle = Math.acos(dot);

    // Nearly collinear (straight or 0-degree spike): skip fillet
    if (interiorAngle > Math.PI - 0.02 || interiorAngle < 0.05) {
      out.add(curr.clone());
      continue;
    }

    const halfAngle = interiorAngle / 2;
    const tanHalf = Math.tan(halfAngle);
    if (tanHalf <= 1e-4) {
      out.add(curr.clone());
      continue;
    }

    // Distance along each edge from the vertex to the arc tangent point
    const maxTrim = Math.min(lenIn, lenOut) * 0.49;
    const desiredTrim = radius / tanHalf;
    const actualTrim = Math.min(desiredTrim, maxTrim);
    const actualRadius = actualTrim * tanHalf;

    // Exact circular arc cubic Bézier handle length: (4/3) * tan(arcSweep / 4) * R
    const arcSweep = Math.PI - interiorAngle;
    const handleLen = (4 / 3) * Math.tan(arcSweep / 4) * actualRadius;

    const pStart = pCurr.add(uIn.multiply(actualTrim));
    const pEnd = pCurr.add(uOut.multiply(actualTrim));
    const hOut = uIn.multiply(-handleLen);
    const hIn = uOut.multiply(-handleLen);

    out.add(new scope.Segment(pStart, null, hOut));
    out.add(new scope.Segment(pEnd, hIn, null));
  }

  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function roundPathItemCorners(scope: any, item: any, radius: number): any {
  if (radius <= 0) return item.clone({ insert: false });
  if (item.className === 'CompoundPath') {
    const cp = new scope.CompoundPath({ insert: false });
    for (const child of item.children ?? []) {
      cp.addChild(roundSinglePathCorners(scope, child, radius));
    }
    return cp;
  }
  return roundSinglePathCorners(scope, item, radius);
}

export interface BooleanPathsResult {
  d: string;
  svg: string;
  bbox: GeometryBBox;
  isCompound: boolean;
  pathCount: number;
}

export function runBooleanPaths(params: {
  operation: BooleanOperation;
  inputs: GeometryPathInput[];
  style?: GeometryStyleOptions;
}): BooleanPathsResult {
  if (!params.inputs || params.inputs.length < 2) {
    throw new Error('boolean_path requires at least 2 path inputs.');
  }

  return withPaperScope((scope) => {
    const subjects = importInputToPathItems(scope, params.inputs[0]);
    let acc = unitePathItems(scope, subjects, true);

    for (let i = 1; i < params.inputs.length; i++) {
      const operandItems = importInputToPathItems(scope, params.inputs[i]);
      const operand = unitePathItems(scope, operandItems, true);
      const result = acc[params.operation](operand, { insert: false });
      acc.remove();
      operand.remove();
      acc = result;
    }

    if (typeof acc.reorient === 'function') {
      acc.reorient();
    }

    const d = (acc.pathData || '').trim();
    const isCompound = acc.className === 'CompoundPath' && (acc.children?.length ?? 0) > 1;
    const pathCount = isCompound ? acc.children.length : d ? 1 : 0;
    const bbox = rectToBBox(acc.bounds);
    const style: GeometryStyleOptions = {
      ...params.style,
      ...(isCompound ? { fillRule: 'evenodd' as const } : {}),
    };
    const svg = d ? buildPathElement(d, style) : '';
    return { d, svg, bbox, isCompound, pathCount };
  });
}

export interface RoundAndOffsetResult {
  d: string;
  svg: string;
  bbox: GeometryBBox;
  appliedRadius: number;
  appliedOffset: number;
  isCompound: boolean;
}

export function runRoundAndOffset(params: {
  input: GeometryPathInput;
  cornerRadius?: number;
  offsetDistance?: number;
  join?: OffsetJoinType;
  miterLimit?: number;
  style?: GeometryStyleOptions;
}): RoundAndOffsetResult {
  const cornerRadius = Math.max(0, params.cornerRadius ?? 0);
  const offsetDistance = params.offsetDistance ?? 0;
  const join: OffsetJoinType = params.join ?? 'round';
  const miterLimit = params.miterLimit ?? 10;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hasCurvedSegments = (item: any): boolean => {
    if (!item) return false;
    if (item.className === 'CompoundPath') {
      return (item.children ?? []).some((child: unknown) => hasCurvedSegments(child));
    }
    const segs = item.segments ?? [];
    for (const seg of segs) {
      if (seg.handleIn?.length > 0.05 || seg.handleOut?.length > 0.05) {
        return true;
      }
    }
    return false;
  };

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    const preserveOpen = items.length === 1 && Math.abs(offsetDistance) <= 1e-4;
    let current = unitePathItems(scope, items, !preserveOpen);
    const originalSnapshot = offsetDistance < -1e-4 ? current.clone({ insert: false }) : null;

    const applyOffset = (target: typeof current, effectiveJoin: OffsetJoinType) => {
      const offsetResult = PaperOffset.offset(target, offsetDistance, {
        join: effectiveJoin,
        limit: miterLimit,
        insert: false,
      });
      const offsetD = offsetResult ? (offsetResult.pathData || '').trim() : '';
      const hasArea =
        Boolean(offsetResult?.bounds) &&
        (offsetResult.bounds.width > 0.01 || offsetResult.bounds.height > 0.01);
      if (!offsetResult || !offsetD || !hasArea) {
        if (offsetResult && typeof offsetResult.remove === 'function') offsetResult.remove();
        throw new Error(
          `Offset of ${offsetDistance}px collapsed the path completely (shape too narrow for negative inset).`
        );
      }
      return offsetResult;
    };

    if (cornerRadius > 0 && offsetDistance < -1e-4 && !hasCurvedSegments(current)) {
      // Inset sharp polygonal geometry first with miter join, then apply exact analytical circular-arc fillets.
      // This completely eliminates Tiller-Hanson control-handle crossover / outward corner bulges (0.00px overshoot).
      const insetPath = applyOffset(current, 'miter');
      current.remove();
      const rounded = roundPathItemCorners(scope, insetPath, cornerRadius);
      insetPath.remove();
      current = rounded;
    } else {
      if (cornerRadius > 0) {
        const rounded = roundPathItemCorners(scope, current, cornerRadius);
        current.remove();
        current = rounded;
      }

      if (Math.abs(offsetDistance) > 1e-4) {
        const offsetResult = applyOffset(current, join);
        current.remove();
        current = offsetResult;
      }
    }

    // Safeguard for negative insets on pre-curved paths: clip any rare Tiller-Hanson handle overshoot to original silhouette
    if (originalSnapshot) {
      const ob = originalSnapshot.bounds;
      const cb = current.bounds;
      const spilled =
        cb &&
        ob &&
        (cb.left < ob.left - 0.05 ||
          cb.right > ob.right + 0.05 ||
          cb.top < ob.top - 0.05 ||
          cb.bottom > ob.bottom + 0.05);
      if (spilled) {
        const clamped = current.intersect(originalSnapshot, { insert: false });
        if (clamped && clamped.bounds && (clamped.bounds.width > 0.01 || clamped.bounds.height > 0.01)) {
          current.remove();
          current = clamped;
        } else if (clamped && typeof clamped.remove === 'function') {
          clamped.remove();
        }
      }
      originalSnapshot.remove();
    }

    if (typeof current.reorient === 'function') {
      current.reorient();
    }

    const d = (current.pathData || '').trim();
    const isCompound = current.className === 'CompoundPath' && (current.children?.length ?? 0) > 1;
    const bbox = rectToBBox(current.bounds);
    const style: GeometryStyleOptions = {
      ...params.style,
      ...(isCompound ? { fillRule: 'evenodd' as const } : {}),
    };
    const svg = d ? buildPathElement(d, style) : '';

    return {
      d,
      svg,
      bbox,
      appliedRadius: cornerRadius,
      appliedOffset: offsetDistance,
      isCompound,
    };
  });
}

export type ShadowBlendMode = 'multiply' | 'opaque' | 'alpha';

export interface ProjectShadowResult {
  d: string;
  svg: string;
  defsSvg?: string;
  bbox: GeometryBBox;
  baselineY: number;
  mode: 'cast' | 'reflection';
  softFalloff: boolean;
  blendMode: ShadowBlendMode;
  clipped: boolean;
  clippedOut?: boolean;
  opaqueBaked: boolean;
  surfaceColor?: string;
  preservedTextureCount?: number;
  textureClipPathId?: string;
}

function parseShadowHexRgb(hex?: string): { r: number; g: number; b: number } | null {
  if (!hex) return null;
  const trimmed = hex.trim();
  if (!trimmed.startsWith('#')) return null;
  const raw = trimmed.slice(1);
  if (raw.length === 3 && /^[0-9a-fA-F]{3}$/.test(raw)) {
    return {
      r: parseInt(raw[0] + raw[0], 16),
      g: parseInt(raw[1] + raw[1], 16),
      b: parseInt(raw[2] + raw[2], 16),
    };
  }
  if (raw.length === 6 && /^[0-9a-fA-F]{6}$/.test(raw)) {
    return {
      r: parseInt(raw.slice(0, 2), 16),
      g: parseInt(raw.slice(2, 4), 16),
      b: parseInt(raw.slice(4, 6), 16),
    };
  }
  return null;
}

function normalizeShadowHex(hex?: string): string | null {
  const rgb = parseShadowHexRgb(hex);
  if (!rgb) return null;
  return (
    '#' +
    [rgb.r, rgb.g, rgb.b]
      .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function blendHexOverSurface(fgHex: string, alpha: number, surfaceHex: string): string {
  const fg = parseStrictOpaqueHex(fgHex, 'shadow fill');
  const bg = parseStrictOpaqueHex(surfaceHex, 'surfaceColor');
  return rgbToHexUpper(mixSrgb(bg, fg, alpha));
}

type TextureMat2D = [number, number, number, number, number, number];
interface TextureRectBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}
interface TexturePoint2D {
  x: number;
  y: number;
}

function mulTextureMat2D(m1: TextureMat2D, m2: TextureMat2D): TextureMat2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyTextureMat2D(m: TextureMat2D, x: number, y: number): TexturePoint2D {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

function parseTextureTransformMat2D(transformAttr?: string | null): TextureMat2D {
  let mat: TextureMat2D = [1, 0, 0, 1, 0, 0];
  if (!transformAttr) return mat;
  const fnRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(transformAttr)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = (match[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [])
      .map(Number)
      .filter(Number.isFinite);
    let step: TextureMat2D = [1, 0, 0, 1, 0, 0];
    if (fn === 'translate' && nums.length >= 1) {
      step = [1, 0, 0, 1, nums[0], nums[1] ?? 0];
    } else if (fn === 'scale' && nums.length >= 1) {
      step = [nums[0], 0, 0, nums[1] ?? nums[0], 0, 0];
    } else if (fn === 'rotate' && nums.length >= 1) {
      const rad = (nums[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      if (nums.length >= 3) {
        const cx = nums[1];
        const cy = nums[2];
        step = mulTextureMat2D(
          mulTextureMat2D([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]),
          [1, 0, 0, 1, -cx, -cy]
        );
      } else {
        step = [cos, sin, -sin, cos, 0, 0];
      }
    } else if (fn === 'skewx' && nums.length >= 1) {
      step = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && nums.length >= 1) {
      step = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === 'matrix' && nums.length >= 6) {
      step = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    }
    mat = mulTextureMat2D(mat, step);
  }
  return mat;
}

function parseTextureColorRgb(raw?: string | null): { r: number; g: number; b: number } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'transparent') {
    return null;
  }
  const hex = parseShadowHexRgb(trimmed);
  if (hex) return hex;
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([0-9.]+%?)\s*,\s*([0-9.]+%?)\s*,\s*([0-9.]+%?)(?:\s*,\s*[0-9.]+)?\s*\)$/i
  );
  if (rgbMatch) {
    const parseCh = (tok: string): number =>
      tok.endsWith('%') ? (parseFloat(tok) / 100) * 255 : parseFloat(tok);
    return {
      r: Math.max(0, Math.min(255, Math.round(parseCh(rgbMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(parseCh(rgbMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(parseCh(rgbMatch[3])))),
    };
  }
  return null;
}

function darkenTextureColorHex(raw: string, darkenFactor: number): string | null {
  const rgb = parseTextureColorRgb(raw);
  if (!rgb) return null;
  const f = Math.max(0.05, Math.min(0.85, darkenFactor));
  const scale = 1 - f;
  const r = Math.max(0, Math.min(255, Math.round(rgb.r * scale)));
  const g = Math.max(0, Math.min(255, Math.round(rgb.g * scale)));
  const b = Math.max(0, Math.min(255, Math.round(rgb.b * scale)));
  return (
    '#' +
    [r, g, b]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function parseTextureInlineStyle(styleAttr?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!styleAttr) return out;
  for (const part of styleAttr.split(';')) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) continue;
    const key = part.slice(0, colonIdx).trim().toLowerCase();
    const val = part.slice(colonIdx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function getTextureAttrOrStyle(el: Element, name: string, styleMap: Record<string, string>): string | null {
  const key = name.toLowerCase();
  if (styleMap[key] !== undefined) return styleMap[key];
  const attr = el.getAttribute(name);
  return attr !== null ? attr.trim() : null;
}

function rectsOverlap(a: TextureRectBounds, b: TextureRectBounds): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

function pointsToRectBounds(pts: TexturePoint2D[]): TextureRectBounds | null {
  if (pts.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

function parseSvgPointsList(pointsStr?: string | null): TexturePoint2D[] {
  if (!pointsStr) return [];
  const nums = (pointsStr.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [])
    .map(Number)
    .filter(Number.isFinite);
  const pts: TexturePoint2D[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    pts.push({ x: nums[i], y: nums[i + 1] });
  }
  return pts;
}

/**
 * Liang-Barsky parametric segment clipping against an axis-aligned rectangle.
 * Returns clipped [x1, y1, x2, y2] strictly inside `rect`, or null if disjoint.
 */
function clipLineSegmentToRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: TextureRectBounds
): [number, number, number, number] | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, x1 - rect.minX],
    [dx, rect.maxX - x1],
    [-dy, y1 - rect.minY],
    [dy, rect.maxY - y1],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-10) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
  }
  return [
    roundCoord(x1 + t0 * dx),
    roundCoord(y1 + t0 * dy),
    roundCoord(x1 + t1 * dx),
    roundCoord(y1 + t1 * dy),
  ];
}

/**
 * Sutherland-Hodgman polygon clipping against an axis-aligned rectangle.
 */
function clipPolygonToRect(pts: TexturePoint2D[], rect: TextureRectBounds): TexturePoint2D[] {
  if (pts.length < 3) return [];
  const edges: Array<{
    inside: (p: TexturePoint2D) => boolean;
    intersect: (a: TexturePoint2D, b: TexturePoint2D) => TexturePoint2D;
  }> = [
    {
      inside: (p) => p.x >= rect.minX,
      intersect: (a, b) => {
        const t = (rect.minX - a.x) / (b.x - a.x || 1e-12);
        return { x: rect.minX, y: a.y + t * (b.y - a.y) };
      },
    },
    {
      inside: (p) => p.x <= rect.maxX,
      intersect: (a, b) => {
        const t = (rect.maxX - a.x) / (b.x - a.x || 1e-12);
        return { x: rect.maxX, y: a.y + t * (b.y - a.y) };
      },
    },
    {
      inside: (p) => p.y >= rect.minY,
      intersect: (a, b) => {
        const t = (rect.minY - a.y) / (b.y - a.y || 1e-12);
        return { x: a.x + t * (b.x - a.x), y: rect.minY };
      },
    },
    {
      inside: (p) => p.y <= rect.maxY,
      intersect: (a, b) => {
        const t = (rect.maxY - a.y) / (b.y - a.y || 1e-12);
        return { x: a.x + t * (b.x - a.x), y: rect.maxY };
      },
    },
  ];

  let output = pts.slice();
  for (const edge of edges) {
    const input = output;
    output = [];
    if (input.length === 0) break;
    let s = input[input.length - 1];
    for (const e of input) {
      const eIn = edge.inside(e);
      const sIn = edge.inside(s);
      if (eIn) {
        if (!sIn) output.push(edge.intersect(s, e));
        output.push(e);
      } else if (sIn) {
        output.push(edge.intersect(s, e));
      }
      s = e;
    }
  }
  return output.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) }));
}

function parseStraightSubpaths(
  dAttr: string,
  worldMat: TextureMat2D
): Array<{ points: TexturePoint2D[]; closed: boolean }> | null {
  if (/[CcSsQqTtAa]/.test(dAttr)) return null;
  const tokens = dAttr.match(/[MmLlHhVvZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return [];
  const subpaths: Array<{ points: TexturePoint2D[]; closed: boolean }> = [];
  let idx = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let currentPts: TexturePoint2D[] = [];

  const flushSubpath = (closed: boolean) => {
    if (currentPts.length >= 2) {
      subpaths.push({ points: currentPts, closed });
    }
    currentPts = [];
  };

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[MmLlHhVvZz]$/.test(tok)) {
      cmd = tok;
      idx++;
      if (cmd === 'Z' || cmd === 'z') {
        curX = startX;
        curY = startY;
        flushSubpath(true);
        continue;
      }
    }
    if (cmd === 'M' || cmd === 'm') {
      if (idx + 1 >= tokens.length) break;
      const nx = Number(tokens[idx++]);
      const ny = Number(tokens[idx++]);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
      flushSubpath(false);
      curX = cmd === 'm' ? curX + nx : nx;
      curY = cmd === 'm' ? curY + ny : ny;
      startX = curX;
      startY = curY;
      currentPts = [applyTextureMat2D(worldMat, curX, curY)];
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'L' || cmd === 'l') {
      if (idx + 1 >= tokens.length) break;
      const nx = Number(tokens[idx++]);
      const ny = Number(tokens[idx++]);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
      curX = cmd === 'l' ? curX + nx : nx;
      curY = cmd === 'l' ? curY + ny : ny;
      currentPts.push(applyTextureMat2D(worldMat, curX, curY));
    } else if (cmd === 'H' || cmd === 'h') {
      const nx = Number(tokens[idx++]);
      if (!Number.isFinite(nx)) break;
      curX = cmd === 'h' ? curX + nx : nx;
      currentPts.push(applyTextureMat2D(worldMat, curX, curY));
    } else if (cmd === 'V' || cmd === 'v') {
      const ny = Number(tokens[idx++]);
      if (!Number.isFinite(ny)) break;
      curY = cmd === 'v' ? curY + ny : ny;
      currentPts.push(applyTextureMat2D(worldMat, curX, curY));
    } else {
      idx++;
    }
  }
  flushSubpath(false);
  return subpaths;
}

function clipPolylinePointsToPathD(pts: TexturePoint2D[], closed: boolean, rect: TextureRectBounds): string {
  const segCount = closed ? pts.length : pts.length - 1;
  const cmds: string[] = [];
  let lastX = NaN;
  let lastY = NaN;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const clipped = clipLineSegmentToRect(a.x, a.y, b.x, b.y, rect);
    if (!clipped) continue;
    const [x1, y1, x2, y2] = clipped;
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-4) continue;
    if (Math.hypot(x1 - lastX, y1 - lastY) < 0.05) {
      cmds.push(`L ${x2} ${y2}`);
    } else {
      cmds.push(`M ${x1} ${y1} L ${x2} ${y2}`);
    }
    lastX = x2;
    lastY = y2;
  }
  return cmds.join(' ');
}

export interface GeometricClipResult {
  d: string;
  isCompound: boolean;
  /** True when an open stroke was expanded via PaperOffset and intersected into a closed filled path */
  expandedToFill: boolean;
}

/**
 * Safely clips any Paper.js Path or CompoundPath (closed filled shape OR open stroke)
 * mathematically against a closed `boundaryItem` with ZERO `<clipPath>` emission.
 * - Closed filled shapes: exact `intersect()` with tangent-nudge retry + centroid containment fallback.
 * - Open strokes: splits subpaths at boundary intersections keeping interior segments, with
 *   defensive `PaperOffset.offsetStroke()` -> `intersect()` fallback on degenerate strokes.
 */
export function clipPaperItemToBoundary(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scope: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  paperItem: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  boundaryItem: any,
  options: {
    isClosedFilled: boolean;
    strokeWidth?: number;
    expandOpenStrokes?: boolean;
  }
): GeometricClipResult | null {
  if (!paperItem || !boundaryItem) return null;
  const ib = paperItem.bounds;
  const bb = boundaryItem.bounds;
  if (!ib || !bb || !Number.isFinite(ib.x) || !Number.isFinite(bb.x)) return null;

  const pad = Math.max(0.5, (options.strokeWidth ?? 0) * 0.5 + 0.5);
  if (
    ib.right + pad < bb.left ||
    ib.left - pad > bb.right ||
    ib.bottom + pad < bb.top ||
    ib.top - pad > bb.bottom
  ) {
    return null;
  }

  const pointInsideBoundary = (pt: { x: number; y: number } | null | undefined): boolean => {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return false;
    try {
      if (boundaryItem.contains(pt)) return true;
      const nearest = boundaryItem.getNearestPoint?.(pt);
      if (nearest && Math.hypot(nearest.x - pt.x, nearest.y - pt.y) <= 0.75) {
        return true;
      }
    } catch {
      // Fallback to bbox check if contains fails on degenerate curve
      return pt.x >= bb.left - 0.5 && pt.x <= bb.right + 0.5 && pt.y >= bb.top - 0.5 && pt.y <= bb.bottom + 0.5;
    }
    return false;
  };

  if (options.isClosedFilled) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const work: any = paperItem.clone({ insert: false });
    try {
      if (work.className === 'Path' && !work.closed && (work.segments?.length ?? 0) >= 3) {
        work.closed = true;
      } else if (work.className === 'CompoundPath') {
        for (const sub of work.children ?? []) {
          if (!sub.closed && (sub.segments?.length ?? 0) >= 3) sub.closed = true;
        }
      }
      if (typeof work.reorient === 'function') work.reorient();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let intersected: any = null;
      try {
        intersected = work.intersect(boundaryItem, { insert: false });
      } catch {
        // Retry once with micro-nudge to resolve exact collinear/tangent Paper.js edge cases
        const nudged = boundaryItem.clone({ insert: false });
        try {
          nudged.translate(new scope.Point(0.02, 0.02));
          intersected = work.intersect(nudged, { insert: false });
        } catch {
          intersected = null;
        } finally {
          nudged.remove?.();
        }
      }

      if (intersected) {
        try {
          if (typeof intersected.reorient === 'function') intersected.reorient();
          const area = Math.abs(intersected.area ?? 0);
          const rBounds = intersected.bounds;
          const d = (intersected.pathData || '').trim();
          const hasArea =
            Boolean(d) &&
            Boolean(rBounds) &&
            (area >= 0.01 || (rBounds.width >= 0.25 && rBounds.height >= 0.25));
          if (!hasArea) return null;
          const isCompound =
            intersected.className === 'CompoundPath' && (intersected.children?.length ?? 0) > 1;
          return { d, isCompound, expandedToFill: false };
        } finally {
          intersected.remove?.();
        }
      }

      // Defensive fallback if Paper.js threw on both attempts: preserve if centroid is inside
      if (pointInsideBoundary(ib.center)) {
        const d = (work.pathData || '').trim();
        if (d) {
          return {
            d,
            isCompound: work.className === 'CompoundPath' && (work.children?.length ?? 0) > 1,
            expandedToFill: false,
          };
        }
      }
      return null;
    } finally {
      work.remove?.();
    }
  }

  // Open stroke / line / polyline clipping
  const sw = options.strokeWidth ?? 0;
  // Optional or fallback expanded-stroke geometric intersection
  const tryExpandAndIntersect = (): GeometricClipResult | null => {
    if (!(sw > 0.05) || !PaperOffset || typeof PaperOffset.offsetStroke !== 'function') {
      return null;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const subPaths: any[] =
      paperItem.className === 'CompoundPath' && paperItem.children
        ? paperItem.children.map((c: { clone: (opts: { insert: boolean }) => unknown }) =>
            c.clone({ insert: false })
          )
        : [paperItem.clone({ insert: false })];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const expandedParts: any[] = [];
    try {
      for (const sp of subPaths) {
        if (!sp || (sp.length ?? 0) < 0.05) {
          sp?.remove?.();
          continue;
        }
        try {
          const outline = PaperOffset.offsetStroke(sp, sw / 2, {
            join: 'round',
            cap: 'round',
            insert: false,
          });
          if (outline) {
            if (typeof outline.reorient === 'function') outline.reorient();
            const clippedOutline = outline.intersect(boundaryItem, { insert: false });
            outline.remove?.();
            if (clippedOutline) {
              const ob = clippedOutline.bounds;
              if (ob && (Math.abs(clippedOutline.area ?? 0) >= 0.01 || (ob.width >= 0.15 && ob.height >= 0.15))) {
                expandedParts.push(clippedOutline);
              } else {
                clippedOutline.remove?.();
              }
            }
          }
        } catch {
          // Ignore single subpath offset failure
        } finally {
          sp.remove?.();
        }
      }
      if (expandedParts.length === 0) return null;
      const merged =
        expandedParts.length === 1 ? expandedParts[0] : unitePathItems(scope, expandedParts, true);
      try {
        if (typeof merged.reorient === 'function') merged.reorient();
        const d = (merged.pathData || '').trim();
        if (!d) return null;
        return {
          d,
          isCompound: merged.className === 'CompoundPath' && (merged.children?.length ?? 0) > 1,
          expandedToFill: true,
        };
      } finally {
        merged.remove?.();
      }
    } catch {
      for (const ep of expandedParts) ep?.remove?.();
      return null;
    }
  };

  if (options.expandOpenStrokes && sw > 0.05) {
    const expanded = tryExpandAndIntersect();
    if (expanded) return expanded;
  }

  // Primary open-stroke clipping: split along exact boundary intersections and keep interior segments
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const subPaths: any[] =
    paperItem.className === 'CompoundPath' && paperItem.children
      ? paperItem.children.map((c: { clone: (opts: { insert: boolean }) => unknown }) =>
          c.clone({ insert: false })
        )
      : [paperItem.clone({ insert: false })];
  const keptParts: string[] = [];

  try {
    for (const sp of subPaths) {
      if (!sp || (sp.length ?? 0) < 0.05) {
        sp?.remove?.();
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pieces: any[] = [sp];
      try {
        const intersections = sp.getIntersections(boundaryItem) ?? [];
        const rawOffsets: number[] = intersections
          .map((ix: { offset: number }) => ix.offset)
          .filter((o: number) => Number.isFinite(o) && o > 1e-3 && o < sp.length - 1e-3)
          .sort((a: number, b: number) => b - a);

        // Deduplicate near-identical offsets before splitting
        const splitOffsets: number[] = [];
        for (const off of rawOffsets) {
          if (splitOffsets.length === 0 || Math.abs(splitOffsets[splitOffsets.length - 1] - off) > 1e-2) {
            splitOffsets.push(off);
          }
        }

        for (const off of splitOffsets) {
          const loc = sp.getLocationAt(off);
          if (loc) {
            const tail = sp.splitAt(loc);
            if (tail) pieces.push(tail);
          }
        }
      } catch {
        // Keep unsplit piece for midpoint test below
      }

      for (const piece of pieces) {
        try {
          if ((piece.length ?? 0) >= 0.05) {
            const midPt = piece.getPointAt(piece.length * 0.5);
            if (pointInsideBoundary(midPt)) {
              const pd = (piece.pathData || '').trim();
              if (pd) keptParts.push(pd);
            }
          }
        } finally {
          piece.remove?.();
        }
      }
    }
  } catch {
    for (const sp of subPaths) sp?.remove?.();
  }

  if (keptParts.length > 0) {
    return {
      d: keptParts.join(' ').trim(),
      isCompound: false,
      expandedToFill: false,
    };
  }

  // Fallback for open strokes touching boundary tangentially or thicker strokes near edge
  if (sw > 0.05) {
    return tryExpandAndIntersect();
  }
  return null;
}

/**
 * Clips an arbitrary SVG markup fragment (`<path>`, `<rect>`, `<circle>`, `<ellipse>`, `<polygon>`, `<line>`, `<polyline>`, nested `<g>`)
 * mathematically against a closed boundary SVG shape/markup using Paper.js — emitting 100% pure EPS-10 paths with ZERO `<clipPath>`.
 */
export function clipSvgMarkupToBoundarySvg(params: {
  contentSvg: string;
  boundarySvg: string;
  /** Optional canvas reference size for Paper.js SVG import (default 5334x3000) */
  artboard?: { width: number; height: number };
}): { innerSvg: string; clippedCount: number; removedCount: number; preservedCount: number } {
  const { DOMParser: HeadlessDOMParser, XMLSerializer: HeadlessXMLSerializer } =
    getHeadlessDomConstructors();
  if (!HeadlessDOMParser || !HeadlessXMLSerializer) {
    return { innerSvg: params.contentSvg, clippedCount: 0, removedCount: 0, preservedCount: 0 };
  }
  const artW = params.artboard?.width ?? 5334;
  const artH = params.artboard?.height ?? 3000;

  const wrappedContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${artW} ${artH}"><g id="__clip_root__">${params.contentSvg}</g></svg>`;
  const doc = new HeadlessDOMParser().parseFromString(wrappedContent, 'image/svg+xml');
  const rootGroup = doc.querySelector('#__clip_root__');
  if (!rootGroup) {
    return { innerSvg: params.contentSvg, clippedCount: 0, removedCount: 0, preservedCount: 0 };
  }

  let clippedCount = 0;
  let removedCount = 0;
  let preservedCount = 0;

  withPaperScope((scope) => {
    const boundaryItems = importInputToPathItems(scope, { svg: params.boundarySvg });
    if (boundaryItems.length === 0) return;
    const boundaryItem = unitePathItems(scope, boundaryItems, true);
    const bBounds = boundaryItem.bounds;

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const walk = (container: Element, containerWorldMat: any) => {
        for (const child of Array.from(container.children)) {
          const tag = child.tagName.toLowerCase();
          if (tag === 'defs' || tag === 'clippath' || tag === 'mask' || tag === 'title' || tag === 'desc') {
            continue;
          }
          if (tag === 'g') {
            // Strip any stale clip-path attributes on nested groups
            child.removeAttribute('clip-path');
            const childMat = containerWorldMat
              .clone()
              .append(parseSvgTransformToPaperMatrix(scope, child.getAttribute('transform')));
            walk(child, childMat);
            continue;
          }
          if (!CLIPPABLE_SHAPE_TAGS.has(tag)) continue;

          child.removeAttribute('clip-path');
          const elWorldMat = containerWorldMat
            .clone()
            .append(parseSvgTransformToPaperMatrix(scope, child.getAttribute('transform')));
          const paperItem = importSingleDomShapeToPaper(scope, child, artW, artH);
          if (!paperItem) {
            preservedCount++;
            continue;
          }
          try {
            paperItem.transform(elWorldMat);
            const ib = paperItem.bounds;
            if (!ib || !Number.isFinite(ib.x)) {
              preservedCount++;
              continue;
            }
            const sw = getEffectiveStrokeHalfWidth(child, rootGroup) * 2;
            const effectiveFill = getEffectiveSvgPaint(child, 'fill', rootGroup);
            const hasVisibleFill = Boolean(
              effectiveFill && effectiveFill !== 'none' && effectiveFill !== 'transparent'
            );
            const isClosedFilled = hasVisibleFill && tag !== 'line' && tag !== 'polyline';

            // Fast-path: completely outside boundary bbox
            if (
              ib.right + sw * 0.5 < bBounds.left - 0.5 ||
              ib.left - sw * 0.5 > bBounds.right + 0.5 ||
              ib.bottom + sw * 0.5 < bBounds.top - 0.5 ||
              ib.top - sw * 0.5 > bBounds.bottom + 0.5
            ) {
              child.parentNode?.removeChild(child);
              removedCount++;
              continue;
            }

            const clipped = clipPaperItemToBoundary(scope, paperItem, boundaryItem, {
              isClosedFilled,
              strokeWidth: sw,
            });

            if (!clipped || !clipped.d) {
              child.parentNode?.removeChild(child);
              removedCount++;
              continue;
            }

            // Transform clipped geometry back into element local space if elWorldMat is non-identity
            let localD = clipped.d;
            if (!isIdentityPaperMatrix(elWorldMat)) {
              const inv = elWorldMat.inverted();
              if (inv) {
                const backItem =
                  scope.CompoundPath && clipped.isCompound
                    ? new scope.CompoundPath({ pathData: clipped.d, insert: false })
                    : new scope.Path({ pathData: clipped.d, insert: false });
                try {
                  backItem.transform(inv);
                  localD = (backItem.pathData || '').trim() || clipped.d;
                } finally {
                  backItem.remove?.();
                }
              }
            }

            const newPathEl = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
            for (const attr of Array.from(child.attributes)) {
              const lower = attr.name.toLowerCase();
              if (!GEOMETRY_ATTRS.has(lower) && lower !== 'clip-path') {
                newPathEl.setAttribute(attr.name, attr.value);
              }
            }
            newPathEl.setAttribute('d', localD);
            if (clipped.expandedToFill) {
              const strokePaint = getEffectiveSvgPaint(child, 'stroke', rootGroup) || '#0F172A';
              newPathEl.setAttribute('fill', strokePaint);
              newPathEl.removeAttribute('stroke');
              newPathEl.removeAttribute('stroke-width');
              newPathEl.removeAttribute('stroke-linecap');
              newPathEl.removeAttribute('stroke-linejoin');
            }
            if (clipped.isCompound && !newPathEl.hasAttribute('fill-rule')) {
              newPathEl.setAttribute('fill-rule', 'evenodd');
            }
            child.parentNode?.replaceChild(newPathEl, child);
            clippedCount++;
          } finally {
            paperItem.remove?.();
          }
        }
      };

      walk(rootGroup, new scope.Matrix());
    } finally {
      boundaryItem.remove?.();
    }
  });

  const serializer = new HeadlessXMLSerializer();
  const innerSvg = Array.from(rootGroup.childNodes)
    .map((node) =>
      serializer.serializeToString(node).replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    )
    .join('');

  return { innerSvg, clippedCount, removedCount, preservedCount };
}

function buildPreservedShadowTextureMarkup(params: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scope: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  shadowItem: any;
  shadowD: string;
  shadowIsCompound: boolean;
  shadowBBox: GeometryBBox;
  prefixBase: string;
  textureLayerSvg: string;
  textureReferencedDefsSvg?: string;
  darkenFactor: number;
}): { groupSvg: string; defsParts: string[]; count: number } {
  const { DOMParser } = getHeadlessDomConstructors();
  if (!DOMParser || !params.textureLayerSvg.trim()) {
    return { groupSvg: '', defsParts: [], count: 0 };
  }

  const shadowRect: TextureRectBounds = {
    minX: params.shadowBBox.x,
    minY: params.shadowBBox.y,
    maxX: params.shadowBBox.x + params.shadowBBox.width,
    maxY: params.shadowBBox.y + params.shadowBBox.height,
  };
  const margin = 2;
  const trimRect: TextureRectBounds = {
    minX: roundCoord(shadowRect.minX - margin),
    minY: roundCoord(shadowRect.minY - margin),
    maxX: roundCoord(shadowRect.maxX + margin),
    maxY: roundCoord(shadowRect.maxY + margin),
  };
  const shadowArea = Math.max(1e-6, params.shadowBBox.width * params.shadowBBox.height);

  const parser = new DOMParser();
  const defsSourceMarkup = params.textureReferencedDefsSvg?.trim() || '';
  const wrappedSvg = `<svg xmlns="http://www.w3.org/2000/svg"><defs>${defsSourceMarkup}</defs>${params.textureLayerSvg}</svg>`;
  const doc = parser.parseFromString(wrappedSvg, 'image/svg+xml');
  const rootSvg = doc?.documentElement;
  if (!rootSvg || rootSvg.tagName.toLowerCase() === 'parsererror') {
    return { groupSvg: '', defsParts: [], count: 0 };
  }

  // Index all available gradients from referencedDefsSvg and inline <defs>
  const sourceGradById = new Map<string, Element>();
  for (const gradEl of Array.from(rootSvg.querySelectorAll('linearGradient, radialGradient'))) {
    const gid = gradEl.getAttribute('id')?.trim();
    if (gid && !sourceGradById.has(gid)) {
      sourceGradById.set(gid, gradEl);
    }
  }

  const clonedGradIdMap = new Map<string, string>();
  const defsParts: string[] = [];
  let gradSeq = 0;

  const cloneDarkenedGradient = (rawGradId: string): string | null => {
    const existing = clonedGradIdMap.get(rawGradId);
    if (existing) return existing;
    const srcEl = sourceGradById.get(rawGradId);
    if (!srcEl) return null;
    const newId = `${params.prefixBase}_tex_g${gradSeq++}`;
    const tagOut = srcEl.tagName.toLowerCase() === 'radialgradient' ? 'radialGradient' : 'linearGradient';
    const attrs: string[] = [`id="${escapeXmlAttr(newId)}"`];
    for (const a of Array.from(srcEl.attributes)) {
      if (a.name === 'id' || a.name === 'xmlns') continue;
      attrs.push(`${a.name}="${escapeXmlAttr(a.value)}"`);
    }
    const stopParts: string[] = [];
    for (const child of Array.from(srcEl.children)) {
      if (child.tagName.toLowerCase() !== 'stop') continue;
      const sMap = parseTextureInlineStyle(child.getAttribute('style'));
      const offset = child.getAttribute('offset') ?? '0%';
      const rawStopColor = getTextureAttrOrStyle(child, 'stop-color', sMap) ?? '#000000';
      const darkHex = darkenTextureColorHex(rawStopColor, params.darkenFactor) ?? rawStopColor;
      stopParts.push(`<stop offset="${escapeXmlAttr(offset)}" stop-color="${escapeXmlAttr(darkHex)}" />`);
    }
    defsParts.push(`<${tagOut} ${attrs.join(' ')}>${stopParts.join('')}</${tagOut}>`);
    clonedGradIdMap.set(rawGradId, newId);
    return newId;
  };

  const darkenPaintToken = (rawVal: string | null): string | null => {
    if (!rawVal) return null;
    const trimmed = rawVal.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (lower === 'none' || lower === 'transparent') return 'none';
    const urlMatch = trimmed.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
    if (urlMatch) {
      const clonedId = cloneDarkenedGradient(urlMatch[1]);
      return clonedId ? `url(#${clonedId})` : trimmed;
    }
    return darkenTextureColorHex(trimmed, params.darkenFactor) ?? trimmed;
  };

  const isBaseSlabToSkip = (elBounds: TextureRectBounds, hasVisibleFill: boolean): boolean => {
    if (!hasVisibleFill) return false;
    const interW = Math.max(0, Math.min(elBounds.maxX, shadowRect.maxX) - Math.max(elBounds.minX, shadowRect.minX));
    const interH = Math.max(0, Math.min(elBounds.maxY, shadowRect.maxY) - Math.max(elBounds.minY, shadowRect.minY));
    const coverageRatio = (interW * interH) / shadowArea;
    const elW = elBounds.maxX - elBounds.minX;
    const elH = elBounds.maxY - elBounds.minY;
    return coverageRatio >= 0.9 && elW > params.shadowBBox.width * 0.25 && elH > params.shadowBBox.height * 0.25;
  };

  const buildPresentationAttrs = (
    el: Element,
    inherited: { fill?: string; stroke?: string; strokeWidth?: string }
  ): { attrs: string[]; hasVisibleFill: boolean; hasVisibleStroke: boolean } => {
    const styleMap = parseTextureInlineStyle(el.getAttribute('style'));
    const rawFill = getTextureAttrOrStyle(el, 'fill', styleMap) ?? inherited.fill ?? null;
    const rawStroke = getTextureAttrOrStyle(el, 'stroke', styleMap) ?? inherited.stroke ?? null;
    const tag = el.tagName.toLowerCase();
    // SVG default fill is black for shapes except <line> which has no interior
    const effectiveRawFill = rawFill ?? (tag === 'line' || tag === 'polyline' ? 'none' : '#000000');
    const darkFill = darkenPaintToken(effectiveRawFill) ?? 'none';
    const darkStroke = darkenPaintToken(rawStroke);

    const hasVisibleFill = darkFill !== 'none';
    const hasVisibleStroke = Boolean(darkStroke && darkStroke !== 'none');

    const attrs: string[] = [`fill="${escapeXmlAttr(darkFill)}"`];
    const fillRule = getTextureAttrOrStyle(el, 'fill-rule', styleMap);
    if (fillRule && fillRule !== 'nonzero') {
      attrs.push(`fill-rule="${escapeXmlAttr(fillRule)}"`);
    }
    if (hasVisibleStroke && darkStroke) {
      attrs.push(`stroke="${escapeXmlAttr(darkStroke)}"`);
      const sw = getTextureAttrOrStyle(el, 'stroke-width', styleMap) ?? inherited.strokeWidth;
      if (sw) attrs.push(`stroke-width="${escapeXmlAttr(sw)}"`);
      const cap = getTextureAttrOrStyle(el, 'stroke-linecap', styleMap);
      if (cap) attrs.push(`stroke-linecap="${escapeXmlAttr(cap)}"`);
      const join = getTextureAttrOrStyle(el, 'stroke-linejoin', styleMap);
      if (join) attrs.push(`stroke-linejoin="${escapeXmlAttr(join)}"`);
      const dash = getTextureAttrOrStyle(el, 'stroke-dasharray', styleMap);
      if (dash) attrs.push(`stroke-dasharray="${escapeXmlAttr(dash)}"`);
    }
    return { attrs, hasVisibleFill, hasVisibleStroke };
  };

  const clonedElements: string[] = [];
  const SKIP_TAGS = new Set(['defs', 'clippath', 'mask', 'filter', 'style', 'title', 'desc', 'metadata']);

  const walkNode = (
    el: Element,
    parentMat: TextureMat2D,
    inherited: { fill?: string; stroke?: string; strokeWidth?: string }
  ) => {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    const styleMap = parseTextureInlineStyle(el.getAttribute('style'));
    if (
      (getTextureAttrOrStyle(el, 'display', styleMap) || '').toLowerCase() === 'none' ||
      (getTextureAttrOrStyle(el, 'visibility', styleMap) || '').toLowerCase() === 'hidden'
    ) {
      return;
    }

    const worldMat = mulTextureMat2D(parentMat, parseTextureTransformMat2D(el.getAttribute('transform')));
    const nextInherited = {
      fill: getTextureAttrOrStyle(el, 'fill', styleMap) ?? inherited.fill,
      stroke: getTextureAttrOrStyle(el, 'stroke', styleMap) ?? inherited.stroke,
      strokeWidth: getTextureAttrOrStyle(el, 'stroke-width', styleMap) ?? inherited.strokeWidth,
    };

    if (tag === 'svg' || tag === 'g') {
      for (const child of Array.from(el.children)) {
        walkNode(child, worldMat, nextInherited);
      }
      return;
    }

    if (tag === 'line' || tag === 'rect' || tag === 'polygon' || tag === 'polyline' || tag === 'path' || tag === 'circle' || tag === 'ellipse') {
      const pres = buildPresentationAttrs(el, inherited);
      if (!pres.hasVisibleFill && !pres.hasVisibleStroke) return;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let paperItem: any = null;
      try {
        paperItem = importSingleDomShapeToPaper(params.scope, el, 5334, 3000);
        if (!paperItem) return;
        paperItem.transform(
          new params.scope.Matrix(
            worldMat[0],
            worldMat[1],
            worldMat[2],
            worldMat[3],
            worldMat[4],
            worldMat[5]
          )
        );
        const pb = paperItem.bounds;
        if (!pb || !Number.isFinite(pb.x)) return;
        const b: TextureRectBounds = {
          minX: pb.left,
          minY: pb.top,
          maxX: pb.right,
          maxY: pb.bottom,
        };
        if (!rectsOverlap(b, shadowRect)) return;
        if (isBaseSlabToSkip(b, pres.hasVisibleFill)) return;

        const isClosedFilled =
          pres.hasVisibleFill &&
          tag !== 'line' &&
          tag !== 'polyline' &&
          (tag !== 'path' || Boolean(paperItem.closed) || (paperItem.className === 'CompoundPath'));

        const swAttr = pres.attrs.find((a) => a.startsWith('stroke-width='));
        const swMatch = swAttr?.match(/stroke-width="([^"]+)"/);
        const swVal = swMatch ? parseFloat(swMatch[1]) : 0;

        const clipped = clipPaperItemToBoundary(params.scope, paperItem, params.shadowItem, {
          isClosedFilled,
          strokeWidth: Number.isFinite(swVal) ? swVal : 0,
        });
        if (!clipped || !clipped.d) return;

        let attrsOut = [...pres.attrs];
        if (clipped.expandedToFill) {
          const strokeAttr = attrsOut.find((a) => a.startsWith('stroke='));
          const strokeVal = strokeAttr?.match(/stroke="([^"]+)"/)?.[1] || '#1E293B';
          attrsOut = attrsOut.filter(
            (a) =>
              !a.startsWith('fill=') &&
              !a.startsWith('stroke=') &&
              !a.startsWith('stroke-width=') &&
              !a.startsWith('stroke-linecap=') &&
              !a.startsWith('stroke-linejoin=')
          );
          attrsOut.unshift(`fill="${escapeXmlAttr(strokeVal)}"`);
        }
        if (clipped.isCompound && !attrsOut.some((a) => a.startsWith('fill-rule='))) {
          attrsOut.push('fill-rule="evenodd"');
        }
        clonedElements.push(`<path d="${escapeXmlAttr(clipped.d)}" ${attrsOut.join(' ')} />`);
      } catch {
        // Defensive guard: never crash project_shadow on a degenerate texture shape
      } finally {
        if (paperItem && typeof paperItem.remove === 'function') paperItem.remove();
      }
      return;
    }
  };

  walkNode(rootSvg, [1, 0, 0, 1, 0, 0], {});

  if (clonedElements.length === 0) {
    return { groupSvg: '', defsParts: [], count: 0 };
  }

  // Strictly ZERO <clipPath>: every texture path is mathematically clipped to the shadow silhouette!
  const groupSvg = `<g data-vm-role="shadow-texture">\n${clonedElements.join('\n')}\n</g>`;
  return { groupSvg, defsParts, count: clonedElements.length };
}

export function runProjectShadow(params: {
  source: GeometryPathInput;
  mode?: 'cast' | 'reflection';
  baselineY?: number;
  baseline?: { x1: number; y1: number; x2: number; y2: number };
  lightAngleDeg?: number;
  stretch?: number;
  direction?: 'down' | 'up';
  fill?: string;
  opacity?: number;
  surfaceColor?: string;
  blendMode?: ShadowBlendMode;
  softFalloff?: boolean;
  contactBoost?: boolean;
  gradientIdPrefix?: string;
  clipPolygon?: Array<{ x: number; y: number }>;
  clipInput?: GeometryPathInput;
  preserveTexture?: boolean;
  textureLayerSvg?: string;
  textureReferencedDefsSvg?: string;
  textureDarkenFactor?: number;
  /** Optional artboard bounds to geometrically clamp projected shadows strictly inside [0..width, 0..height] */
  artboard?: { width: number; height: number };
  contactOnly?: { cx?: number; cy?: number; rx?: number; ry?: number; color?: string; strength?: number; cutoffSigma?: number };
}): ProjectShadowResult {
  const mode = params.mode ?? 'cast';
  const lightAngleDeg = Math.max(-80, Math.min(80, params.lightAngleDeg ?? 30));
  const stretch = Math.max(0.05, Math.min(3.5, params.stretch ?? 0.45));
  const dirSign = params.direction === 'up' ? -1 : 1;
  const fill = params.fill ?? '#0B1220';
  const opacity = Math.max(0.02, Math.min(1, params.opacity ?? 0.28));
  const softFalloff = params.softFalloff ?? mode === 'cast';
  const contactBoost = params.contactBoost ?? false;
  if (!params.surfaceColor || !params.surfaceColor.trim()) {
    throw new ColorCompositingError(
      'UNSUPPORTED_UNKNOWN_BACKGROUND',
      'project_shadow requires a known opaque receiving background (pass `surfaceColor: "#RRGGBB"` or a resolvable `receiverLayerId` / `clipToLayerId`). Refusing to fabricate transparency against a fake default background.'
    );
  }
  const validSurfaceHex = normalizeStrictOpaqueHex(params.surfaceColor, 'surfaceColor');
  const validFillHex = normalizeShadowHex(fill) ?? '#0B1220';
  // Strictly 100% Opaque EPS-10 Standard: always pre-blend shadow fills & gradients against
  // the explicit known `surfaceColor` via shared sRGB prototype math (ZERO mix-blend-mode,
  // ZERO opacity < 1, ZERO stop-opacity < 1).
  const resolvedBlendMode: ShadowBlendMode = 'opaque';
  const canOpaqueBake = true;

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.source);
    const sourceUnion = unitePathItems(scope, items, true);
    const srcBounds = sourceUnion.bounds;
    if (params.contactOnly) {
      const opt = params.contactOnly;
      const cutoff = opt.cutoffSigma ?? 3;
      const baselineY = params.baselineY ?? srcBounds.bottom;
      const width = Math.max(1, srcBounds.width);
      // Dark center at the object contact point, not a floating projection tip.
      const cx = opt.cx ?? srcBounds.center.x;
      const cy = opt.cy ?? baselineY;
      const rx = opt.rx ?? width * 0.38;
      const ry = opt.ry ?? width * 0.035;
      const gradId = (params.gradientIdPrefix ?? 'contact_shadow').replace(/[^a-zA-Z0-9_-]/g, '_') + '_contact';
      const defsSvg = buildNativeRadialGradientDef({
        id: gradId, baseColor: validSurfaceHex,
        light: { id: gradId, kind: 'radial', cx, cy, rx, ry,
          color: opt.color ?? validFillHex, strength: opt.strength ?? params.opacity ?? 0.72, cutoffSigma: cutoff },
      });
      let ellipse = new scope.Path.Ellipse({ center: [cx, cy], radius: [cutoff * rx, cutoff * ry], insert: false });
      let clipped = false;
      try {
        const trim = (boundary: any) => {
          const next = ellipse.intersect(boundary, { insert: false });
          ellipse.remove();
          ellipse = next;
          boundary.remove();
          clipped = true;
        };
        if (params.clipPolygon && params.clipPolygon.length >= 3) {
          trim(new scope.Path({ segments: params.clipPolygon.map(p => [p.x, p.y]), closed: true, insert: false }));
        } else if (params.clipInput) {
          const inputs = importInputToPathItems(scope, params.clipInput);
          if (inputs.length) trim(unitePathItems(scope, inputs, true));
        }
        if (params.artboard) {
          const b = ellipse.bounds;
          if (b.left < 0 || b.top < 0 || b.right > params.artboard.width || b.bottom > params.artboard.height) {
            trim(new scope.Path.Rectangle({ rectangle: new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height), insert: false }));
          }
        }
        const d = (ellipse.pathData || '').trim();
        const bbox = rectToBBox(ellipse.bounds);
        return {
          d, svg: d ? buildPathElement(d, { fill: 'url(#' + gradId + ')', ...(ellipse.className === 'CompoundPath' ? { fillRule: 'evenodd' } : {}) }, { 'data-vm-role': 'shadow' }) : '',
          defsSvg, bbox, baselineY, mode, softFalloff: true, blendMode: 'opaque', clipped,
          ...(!d ? { clippedOut: true } : {}), opaqueBaked: true, surfaceColor: validSurfaceHex,
        };
      } finally { ellipse.remove(); sourceUnion.remove(); }
    }

    let silhouette = sourceUnion.clone({ insert: false });
    let contactCore = softFalloff && contactBoost ? sourceUnion.clone({ insert: false }) : null;
    sourceUnion.remove();

    let resolvedBaselineY: number;
    let gradStart = { x: srcBounds.center.x, y: srcBounds.bottom };
    let gradEnd = { x: srcBounds.center.x, y: srcBounds.bottom + 100 };

    const applyProjectionToItem = (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      item: any,
      effectiveStretch: number
    ): { start: { x: number; y: number }; end: { x: number; y: number }; baseY: number } => {
      if (params.baseline) {
        const rawB = params.baseline;
        const [p1, p2] =
          rawB.x1 <= rawB.x2
            ? [
                { x: rawB.x1, y: rawB.y1 },
                { x: rawB.x2, y: rawB.y2 },
              ]
            : [
                { x: rawB.x2, y: rawB.y2 },
                { x: rawB.x1, y: rawB.y1 },
              ];
        const { x: x1, y: y1 } = p1;
        const { x: x2, y: y2 } = p2;
        const segLen = Math.hypot(x2 - x1, y2 - y1);
        const angleDeg = segLen > 1e-6 ? (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI : 0;
        const pivot = new scope.Point(x1, y1);

        // Rotate into baseline-local frame (where baseline lies along y = y1)
        item.rotate(-angleDeg, pivot);
        const localBounds = item.bounds;
        const localBaseAnchor = new scope.Point(localBounds.center.x, y1);
        const localFarSrcY =
          Math.abs(localBounds.top - y1) >= Math.abs(localBounds.bottom - y1)
            ? localBounds.top
            : localBounds.bottom;
        const localFarSrc = new scope.Point(localBounds.center.x, localFarSrcY);

        const shear = mode === 'cast' ? Math.tan((lightAngleDeg * Math.PI) / 180) * effectiveStretch : 0;
        const sy = -effectiveStretch * dirSign;

        const projMat = new scope.Matrix(1, 0, -shear, sy, shear * y1, y1 * (1 - sy));
        item.transform(projMat);

        const localTip = projMat.transform(localFarSrc);
        const worldStart = localBaseAnchor.rotate(angleDeg, pivot);
        const worldEnd = localTip.rotate(angleDeg, pivot);
        item.rotate(angleDeg, pivot);

        return {
          start: { x: worldStart.x, y: worldStart.y },
          end: { x: worldEnd.x, y: worldEnd.y },
          baseY: roundCoord((y1 + y2) / 2),
        };
      }

      const baselineY = params.baselineY ?? roundCoord(srcBounds.bottom);
      const shear = mode === 'cast' ? Math.tan((lightAngleDeg * Math.PI) / 180) * effectiveStretch : 0;
      const sy = -effectiveStretch * dirSign;

      const mat = new scope.Matrix(1, 0, -shear, sy, shear * baselineY, baselineY * (1 - sy));
      const basePt = new scope.Point(srcBounds.center.x, baselineY);
      const farSrcY =
        Math.abs(srcBounds.top - baselineY) >= Math.abs(srcBounds.bottom - baselineY)
          ? srcBounds.top
          : srcBounds.bottom;
      const farSrcPt = new scope.Point(srcBounds.center.x, farSrcY);
      const tipPt = mat.transform(farSrcPt);
      item.transform(mat);

      return {
        start: { x: basePt.x, y: basePt.y },
        end: { x: tipPt.x, y: tipPt.y },
        baseY: roundCoord(baselineY),
      };
    };

    const mainProj = applyProjectionToItem(silhouette, stretch);
    resolvedBaselineY = mainProj.baseY;
    gradStart = mainProj.start;
    gradEnd = mainProj.end;

    let contactGradEnd = mainProj.end;
    if (contactCore) {
      const contactProj = applyProjectionToItem(contactCore, Math.max(0.05, stretch * 0.28));
      contactGradEnd = contactProj.end;
    }

    // Build optional clip mask once and apply to both main shadow and contact core
    let clipped = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let clipShape: any = null;
    if (params.clipPolygon && params.clipPolygon.length >= 3) {
      const clipPath = new scope.Path({ closed: true, insert: false });
      for (const pt of params.clipPolygon) {
        if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          clipPath.add(new scope.Point(pt.x, pt.y));
        }
      }
      if (clipPath.segments.length >= 3) {
        if (typeof clipPath.reorient === 'function') clipPath.reorient();
        clipShape = clipPath;
      } else {
        clipPath.remove();
      }
    } else if (params.clipInput) {
      const clipItems = importInputToPathItems(scope, params.clipInput);
      if (clipItems.length > 0) {
        clipShape = unitePathItems(scope, clipItems, true);
      }
    }

    if (clipShape) {
      const intersected = silhouette.intersect(clipShape, { insert: false });
      silhouette.remove();
      silhouette = intersected;
      if (contactCore) {
        const contactClipped = contactCore.intersect(clipShape, { insert: false });
        contactCore.remove();
        contactCore = contactClipped;
      }
      clipShape.remove();
      clipped = true;
    }

    // Auto-clamp projected shadow strictly inside artboard bounds [0..width, 0..height] (ZERO bleed, ZERO <clipPath>)
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      const sb = silhouette.bounds;
      if (
        sb &&
        (sb.left < -0.5 ||
          sb.top < -0.5 ||
          sb.right > params.artboard.width + 0.5 ||
          sb.bottom > params.artboard.height + 0.5)
      ) {
        const artRect = new scope.Path.Rectangle(
          new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
        );
        artRect.remove();
        try {
          const clampedSil = silhouette.intersect(artRect, { insert: false });
          silhouette.remove();
          silhouette = clampedSil;
          if (contactCore) {
            const clampedCore = contactCore.intersect(artRect, { insert: false });
            contactCore.remove();
            contactCore = clampedCore;
          }
          clipped = true;
        } finally {
          artRect.remove?.();
        }
      }
    }

    if (typeof silhouette.reorient === 'function') silhouette.reorient();

    const d = (silhouette.pathData || '').trim();
    const isCompound =
      silhouette.className === 'CompoundPath' && (silhouette.children?.length ?? 0) > 1;
    const bbox = rectToBBox(silhouette.bounds);
    const hasArea = Boolean(d) && (bbox.width > 0.01 || bbox.height > 0.01);
    if (!hasArea) {
      if (contactCore && typeof contactCore.remove === 'function') contactCore.remove();
      return {
        d: '',
        svg: '',
        bbox: { x: 0, y: 0, width: 0, height: 0 },
        baselineY: resolvedBaselineY,
        mode,
        softFalloff,
        blendMode: resolvedBlendMode,
        clipped,
        ...(clipped ? { clippedOut: true } : {}),
        opaqueBaked: canOpaqueBake,
        ...(validSurfaceHex ? { surfaceColor: validSurfaceHex } : {}),
      };
    }

    const prefixBase = (params.gradientIdPrefix || `shd_${Math.round(bbox.x)}_${Math.round(bbox.y)}_${Math.round(lightAngleDeg)}`)
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'shd';

    const textureDarkenFactor = Math.max(0.05, Math.min(0.85, params.textureDarkenFactor ?? 0.28));
    const preservedTexture =
      params.preserveTexture && params.textureLayerSvg
        ? buildPreservedShadowTextureMarkup({
            scope,
            shadowItem: silhouette,
            shadowD: d,
            shadowIsCompound: isCompound,
            shadowBBox: bbox,
            prefixBase,
            textureLayerSvg: params.textureLayerSvg,
            textureReferencedDefsSvg: params.textureReferencedDefsSvg,
            darkenFactor: textureDarkenFactor,
          })
        : null;

    if (!softFalloff) {
      if (contactCore && typeof contactCore.remove === 'function') contactCore.remove();
      const resolvedStyle: GeometryStyleOptions = {
        fill: blendHexOverSurface(validFillHex, opacity, validSurfaceHex),
        ...(isCompound ? { fillRule: 'evenodd' } : {}),
      };
      const extraAttrs: Record<string, string> = {
        'data-vm-role': mode === 'reflection' ? 'reflection' : 'shadow',
      };
      const basePathSvg = buildPathElement(d, resolvedStyle, extraAttrs);
      const svg =
        preservedTexture && preservedTexture.groupSvg
          ? `${basePathSvg}\n${preservedTexture.groupSvg}`
          : basePathSvg;
      const defsSvg =
        preservedTexture && preservedTexture.defsParts.length > 0
          ? preservedTexture.defsParts.join('\n')
          : undefined;
      return {
        d,
        svg,
        ...(defsSvg ? { defsSvg } : {}),
        bbox,
        baselineY: resolvedBaselineY,
        mode,
        softFalloff: false,
        blendMode: resolvedBlendMode,
        clipped,
        opaqueBaked: canOpaqueBake,
        surfaceColor: validSurfaceHex,
        ...(preservedTexture
          ? {
              preservedTextureCount: preservedTexture.count,
            }
          : {}),
      };
    }

    // Ensure gradient vector has non-zero length even for ultra-flat shadows
    if (Math.hypot(gradEnd.x - gradStart.x, gradEnd.y - gradStart.y) < 1) {
      gradEnd = { x: gradStart.x, y: gradStart.y + Math.max(4, bbox.height) * dirSign };
    }

    const gradId = `${prefixBase}_falloff`;
    const defsParts: string[] = [];

    // 100% opaque EPS-10 native gradient baked against surfaceColor (zero opacity, zero mix-blend-mode)
    const startHex = blendHexOverSurface(validFillHex, opacity, validSurfaceHex);
    const midHex = blendHexOverSurface(validFillHex, Math.max(0.02, opacity * 0.5), validSurfaceHex);
    const endHex = validSurfaceHex;
    defsParts.push(
      `<linearGradient id="${escapeXmlAttr(gradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(gradEnd.x)}" y2="${roundCoord(gradEnd.y)}">` +
        `<stop offset="0%" stop-color="${startHex}" />` +
        `<stop offset="50%" stop-color="${midHex}" />` +
        `<stop offset="100%" stop-color="${endHex}" />` +
        `</linearGradient>`
    );

    const mainExtraAttrs: Record<string, string> = {
      'data-vm-role': 'shadow',
    };

    const svgParts: string[] = [
      buildPathElement(
        d,
        { fill: `url(#${gradId})`, ...(isCompound ? { fillRule: 'evenodd' } : {}) },
        mainExtraAttrs
      ),
    ];

    if (contactCore) {
      if (typeof contactCore.reorient === 'function') contactCore.reorient();
      const contactD = (contactCore.pathData || '').trim();
      const contactBox = rectToBBox(contactCore.bounds);
      const contactCompound =
        contactCore.className === 'CompoundPath' && (contactCore.children?.length ?? 0) > 1;
      if (contactD && (contactBox.width > 0.5 || contactBox.height > 0.5)) {
        const cEnd =
          Math.hypot(contactGradEnd.x - gradStart.x, contactGradEnd.y - gradStart.y) >= 1
            ? contactGradEnd
            : { x: gradStart.x, y: gradStart.y + Math.max(3, contactBox.height) * dirSign };
        const contactGradId = `${prefixBase}_contact`;
        const contactStartHex = blendHexOverSurface(
          validFillHex,
          Math.min(0.85, opacity * 1.35),
          validSurfaceHex
        );
        const contactEndHex = blendHexOverSurface(validFillHex, opacity, validSurfaceHex);
        defsParts.push(
          `<linearGradient id="${escapeXmlAttr(contactGradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(cEnd.x)}" y2="${roundCoord(cEnd.y)}">` +
            `<stop offset="0%" stop-color="${contactStartHex}" />` +
            `<stop offset="100%" stop-color="${contactEndHex}" />` +
            `</linearGradient>`
        );
        const contactExtraAttrs: Record<string, string> = {
          'data-vm-role': 'shadow',
        };
        svgParts.push(
          buildPathElement(
            contactD,
            { fill: `url(#${contactGradId})`, ...(contactCompound ? { fillRule: 'evenodd' } : {}) },
            contactExtraAttrs
          )
        );
      }
      contactCore.remove();
    }

    if (preservedTexture && preservedTexture.groupSvg) {
      defsParts.push(...preservedTexture.defsParts);
      svgParts.push(preservedTexture.groupSvg);
    }

    return {
      d,
      svg: svgParts.join('\n'),
      defsSvg: defsParts.join('\n'),
      bbox,
      baselineY: resolvedBaselineY,
      mode,
      softFalloff: true,
      blendMode: resolvedBlendMode,
      clipped,
      opaqueBaked: canOpaqueBake,
      ...(validSurfaceHex ? { surfaceColor: validSurfaceHex } : {}),
      ...(preservedTexture
        ? {
            preservedTextureCount: preservedTexture.count,
          }
        : {}),
    };
  });
}

export interface MirrorAndArrayInstance {
  x: number;
  y: number;
  scale: number;
  bbox: GeometryBBox;
}

export interface MirrorAndArrayResult {
  svg: string;
  paths: string[];
  instances: MirrorAndArrayInstance[];
  bbox: GeometryBBox;
}

export function runMirrorAndArray(params: {
  input: GeometryPathInput;
  mode: 'mirror_unite' | 'mirror_copy' | 'linear_array' | 'perspective_array';
  axis?: 'vertical' | 'horizontal';
  axisCoord?: number;
  count?: number;
  dx?: number;
  dy?: number;
  startAnchor?: { x: number; y: number };
  endAnchor?: { x: number; y: number };
  vp?: { x: number; y: number };
  style?: GeometryStyleOptions;
}): MirrorAndArrayResult {
  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    const base = unitePathItems(scope, items, true);
    const baseBounds = base.bounds;

    if (params.mode === 'mirror_unite' || params.mode === 'mirror_copy') {
      const axis = params.axis ?? 'vertical';
      const coord =
        params.axisCoord ?? (axis === 'vertical' ? baseBounds.right : baseBounds.bottom);
      const mirrored = base.clone({ insert: false });
      const pivot =
        axis === 'vertical'
          ? new scope.Point(coord, baseBounds.center.y)
          : new scope.Point(baseBounds.center.x, coord);
      mirrored.scale(axis === 'vertical' ? -1 : 1, axis === 'horizontal' ? -1 : 1, pivot);

      if (params.mode === 'mirror_unite') {
        const united = base.unite(mirrored, { insert: false });
        if (typeof united.reorient === 'function') united.reorient();
        const d = (united.pathData || '').trim();
        const isCompound =
          united.className === 'CompoundPath' && (united.children?.length ?? 0) > 1;
        const bbox = rectToBBox(united.bounds);
        const svg = d
          ? buildPathElement(d, {
              ...params.style,
              ...(isCompound ? { fillRule: 'evenodd' } : {}),
            })
          : '';
        return {
          svg,
          paths: d ? [d] : [],
          instances: [{ x: bbox.x, y: bbox.y, scale: 1, bbox }],
          bbox,
        };
      }

      const d1 = (base.pathData || '').trim();
      const d2 = (mirrored.pathData || '').trim();
      const isCompound1 = base.className === 'CompoundPath' && (base.children?.length ?? 0) > 1;
      const isCompound2 = mirrored.className === 'CompoundPath' && (mirrored.children?.length ?? 0) > 1;
      const b1 = rectToBBox(base.bounds);
      const b2 = rectToBBox(mirrored.bounds);
      const unionRect = base.bounds.unite(mirrored.bounds);
      const style1: GeometryStyleOptions = {
        ...params.style,
        ...(isCompound1 ? { fillRule: 'evenodd' as const } : {}),
      };
      const style2: GeometryStyleOptions = {
        ...params.style,
        ...(isCompound2 ? { fillRule: 'evenodd' as const } : {}),
      };
      return {
        svg: [buildPathElement(d1, style1), buildPathElement(d2, style2)].join('\n'),
        paths: [d1, d2],
        instances: [
          { x: b1.x, y: b1.y, scale: 1, bbox: b1 },
          { x: b2.x, y: b2.y, scale: 1, bbox: b2 },
        ],
        bbox: rectToBBox(unionRect),
      };
    }

    const count = Math.max(2, Math.min(100, Math.round(params.count ?? 4)));
    const paths: string[] = [];
    const svgParts: string[] = [];
    const instances: MirrorAndArrayInstance[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let unionBounds: any = null;

    if (params.mode === 'linear_array') {
      const dx = params.dx ?? Math.round(baseBounds.width * 1.25);
      const dy = params.dy ?? 0;

      for (let i = 0; i < count; i++) {
        const clone = base.clone({ insert: false });
        clone.translate(new scope.Point(dx * i, dy * i));
        const d = (clone.pathData || '').trim();
        const isCompound =
          clone.className === 'CompoundPath' && (clone.children?.length ?? 0) > 1;
        const bbox = rectToBBox(clone.bounds);
        unionBounds = unionBounds ? unionBounds.unite(clone.bounds) : clone.bounds;
        paths.push(d);
        svgParts.push(
          buildPathElement(d, {
            ...params.style,
            ...(isCompound ? { fillRule: 'evenodd' } : {}),
          })
        );
        instances.push({ x: bbox.x, y: bbox.y, scale: 1, bbox });
      }
    } else {
      // Exact 1-point perspective harmonic foreshortening toward vanishing point `vp`
      const start = params.startAnchor ?? { x: baseBounds.center.x, y: baseBounds.center.y };
      const end = params.endAnchor ?? {
        x: start.x + (params.dx ?? baseBounds.width * 3),
        y: start.y + (params.dy ?? 0),
      };
      const vp = params.vp ?? { x: end.x + (end.x - start.x), y: end.y + (end.y - start.y) };

      const dStart = Math.hypot(start.x - vp.x, start.y - vp.y);
      const dEnd = Math.hypot(end.x - vp.x, end.y - vp.y);
      const canHarmonic = dStart > 1 && dEnd > 1 && Math.abs(dStart - dEnd) > 1;

      const baseRefX = baseBounds.center.x;
      const baseRefY = baseBounds.center.y;

      for (let i = 0; i < count; i++) {
        const u = i / (count - 1);
        let px: number;
        let py: number;
        let scale: number;

        if (canHarmonic) {
          // Projective harmonic interpolation: reciprocal distance to VP varies linearly
          const invD = (1 - u) * (1 / dStart) + u * (1 / dEnd);
          const dk = 1 / invD;
          scale = dk / dStart;
          const screenT = (dStart - dk) / (dStart - dEnd);
          px = start.x + (end.x - start.x) * screenT;
          py = start.y + (end.y - start.y) * screenT;
        } else {
          scale = 1;
          px = start.x + (end.x - start.x) * u;
          py = start.y + (end.y - start.y) * u;
        }

        const clone = base.clone({ insert: false });
        clone.translate(new scope.Point(px - baseRefX, py - baseRefY));
        if (Math.abs(scale - 1) > 1e-4) {
          clone.scale(scale, new scope.Point(px, py));
        }

        const d = (clone.pathData || '').trim();
        const isCompound =
          clone.className === 'CompoundPath' && (clone.children?.length ?? 0) > 1;
        const bbox = rectToBBox(clone.bounds);
        unionBounds = unionBounds ? unionBounds.unite(clone.bounds) : clone.bounds;
        paths.push(d);
        svgParts.push(
          buildPathElement(d, {
            ...params.style,
            ...(isCompound ? { fillRule: 'evenodd' } : {}),
          })
        );
        instances.push({
          x: roundCoord(px),
          y: roundCoord(py),
          scale: Math.round(scale * 10000) / 10000,
          bbox,
        });
      }
    }

    return {
      svg: svgParts.join('\n'),
      paths,
      instances,
      bbox: rectToBBox(unionBounds),
    };
  });
}

export interface ExpandStrokeResult {
  d: string;
  svg: string;
  bbox: GeometryBBox;
  isCompound: boolean;
}

export function runExpandStroke(params: {
  input: GeometryPathInput;
  strokeWidth: number;
  cap?: StrokeCapType;
  join?: OffsetJoinType;
  miterLimit?: number;
  fill?: string;
  opacity?: number;
}): ExpandStrokeResult {
  if (!Number.isFinite(params.strokeWidth) || params.strokeWidth <= 0) {
    throw new Error('expand_stroke requires strokeWidth > 0.');
  }

  const halfWidth = params.strokeWidth / 2;
  const cap: StrokeCapType = params.cap ?? 'round';
  const join: OffsetJoinType = params.join ?? 'round';
  const miterLimit = params.miterLimit ?? 10;

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    if (items.length === 0) {
      throw new Error('No vector paths found to expand.');
    }

    // paperjs-offset natively supports 'butt' and 'round' caps only.
    // For SVG 'square' caps on open paths, extend start/end endpoints along their exact tangents by halfWidth and expand with 'butt'.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extendOpenPathForSquareCap = (path: any): any => {
      const clone = path.clone({ insert: false });
      if (clone.closed || !clone.segments || clone.segments.length < 2 || clone.length <= 1e-4) {
        return clone;
      }
      const startTan = clone.getTangentAt(0);
      const endTan = clone.getTangentAt(clone.length);
      if (startTan && startTan.length > 1e-4) {
        const p0 = clone.firstSegment.point.subtract(startTan.normalize(halfWidth));
        clone.insert(0, new scope.Segment(p0));
      }
      if (endTan && endTan.length > 1e-4) {
        const pEnd = clone.lastSegment.point.add(endTan.normalize(halfWidth));
        clone.add(new scope.Segment(pEnd));
      }
      return clone;
    };

    const effectiveCap = cap === 'square' ? 'butt' : cap;

    // Expand each path individually and unite into one clean filled silhouette
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const expandedList: any[] = [];
    for (const item of items) {
      let preparedItem = item;
      let createdTemp = false;
      if (cap === 'square') {
        if (item.className === 'CompoundPath') {
          const cp = new scope.CompoundPath({ insert: false });
          for (const child of item.children ?? []) {
            cp.addChild(extendOpenPathForSquareCap(child));
          }
          preparedItem = cp;
          createdTemp = true;
        } else {
          preparedItem = extendOpenPathForSquareCap(item);
          createdTemp = true;
        }
      }
      const expanded = PaperOffset.offsetStroke(preparedItem, halfWidth, {
        cap: effectiveCap,
        join,
        limit: miterLimit,
        insert: false,
      });
      if (createdTemp && typeof preparedItem.remove === 'function') {
        preparedItem.remove();
      }
      if (expanded) {
        expandedList.push(expanded);
      }
    }

    if (expandedList.length === 0) {
      throw new Error('Stroke expansion produced empty geometry.');
    }

    let acc = expandedList[0];
    for (let i = 1; i < expandedList.length; i++) {
      const next = acc.unite(expandedList[i], { insert: false });
      acc.remove();
      expandedList[i].remove();
      acc = next;
    }

    if (typeof acc.reorient === 'function') {
      acc.reorient();
    }

    const d = (acc.pathData || '').trim();
    const isCompound = acc.className === 'CompoundPath' && (acc.children?.length ?? 0) > 1;
    const bbox = rectToBBox(acc.bounds);
    const fill = params.fill ?? '#F8FAFC';
    const svg = d
      ? buildPathElement(d, {
          fill,
          opacity: params.opacity,
          ...(isCompound ? { fillRule: 'evenodd' } : {}),
        })
      : '';

    return { d, svg, bbox, isCompound };
  });
}

export interface ClipLayerToArtboardParams {
  layerOuterSvg: string;
  artboard: { width: number; height: number };
  mode?: 'boolean' | 'clipPath';
  clipIdPrefix?: string;
  inheritedTransformOffset?: GeometryTransformOffset;
}

export interface ClipLayerToArtboardResult {
  innerSvg: string;
  defsSvg?: string;
  modeUsed: 'boolean' | 'clipPath';
  clippedShapeCount: number;
  removedShapeCount: number;
  preservedShapeCount: number;
  fallbackClipPathCount: number;
  changed: boolean;
}

const CLIPPABLE_SHAPE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

const GEOMETRY_ATTRS = new Set([
  'd',
  'x',
  'y',
  'width',
  'height',
  'rx',
  'ry',
  'cx',
  'cy',
  'r',
  'points',
  'x1',
  'y1',
  'x2',
  'y2',
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseSvgTransformToPaperMatrix(scope: any, transformStr: string | null | undefined): any {
  const mat = new scope.Matrix();
  if (!transformStr || !transformStr.trim()) return mat;
  const regex = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(transformStr)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = match[2]
      .trim()
      .split(/[\s,]+/)
      .map((s) => parseFloat(s))
      .filter((n) => Number.isFinite(n));
    if (fn === 'matrix' && nums.length >= 6) {
      mat.append(new scope.Matrix(nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]));
    } else if (fn === 'translate' && nums.length >= 1) {
      mat.translate(nums[0], nums[1] ?? 0);
    } else if (fn === 'scale' && nums.length >= 1) {
      mat.scale(nums[0], nums[1] ?? nums[0]);
    } else if (fn === 'rotate' && nums.length >= 1) {
      if (nums.length >= 3) {
        mat.rotate(nums[0], nums[1], nums[2]);
      } else {
        mat.rotate(nums[0], 0, 0);
      }
    } else if (fn === 'skewx' && nums.length >= 1) {
      mat.skew(nums[0], 0);
    } else if (fn === 'skewy' && nums.length >= 1) {
      mat.skew(0, nums[0]);
    }
  }
  return mat;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isIdentityPaperMatrix(m: any): boolean {
  return (
    Math.abs(m.a - 1) < 1e-5 &&
    Math.abs(m.b) < 1e-5 &&
    Math.abs(m.c) < 1e-5 &&
    Math.abs(m.d - 1) < 1e-5 &&
    Math.abs(m.tx) < 1e-4 &&
    Math.abs(m.ty) < 1e-4
  );
}

function getEffectiveSvgPaint(el: Element, prop: 'fill' | 'stroke', stopAt: Element | null): string | null {
  let curr: Element | null = el;
  while (curr) {
    const style = curr.getAttribute('style') || '';
    const styleMatch = style.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'));
    if (styleMatch && styleMatch[1].trim()) {
      return styleMatch[1].trim().toLowerCase();
    }
    const attr = curr.getAttribute(prop);
    if (attr && attr.trim()) {
      return attr.trim().toLowerCase();
    }
    if (curr === stopAt) break;
    curr = curr.parentElement;
  }
  return prop === 'fill' ? 'black' : 'none';
}

function getEffectiveStrokeHalfWidth(el: Element, stopAt: Element | null): number {
  const stroke = getEffectiveSvgPaint(el, 'stroke', stopAt);
  if (!stroke || stroke === 'none' || stroke === 'transparent') return 0;
  let curr: Element | null = el;
  while (curr) {
    const style = curr.getAttribute('style') || '';
    const styleMatch = style.match(/(?:^|;)\s*stroke-width\s*:\s*([0-9.]+)/i);
    if (styleMatch) {
      const n = parseFloat(styleMatch[1]);
      if (Number.isFinite(n) && n > 0) return n / 2;
    }
    const attr = curr.getAttribute('stroke-width');
    if (attr) {
      const n = parseFloat(attr);
      if (Number.isFinite(n) && n > 0) return n / 2;
    }
    if (curr === stopAt) break;
    curr = curr.parentElement;
  }
  return 0.5;
}

function hasMixBlendMode(el: Element): boolean {
  const style = (el.getAttribute('style') || '').toLowerCase();
  return /mix-blend-mode\s*:\s*(screen|multiply|overlay|darken|lighten|color-dodge|color-burn)/i.test(
    style
  );
}

function sanitizeClipPrefix(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return cleaned || 'layer';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function importSingleDomShapeToPaper(scope: any, el: Element, artW: number, artH: number): any | null {
  const tag = el.tagName.toLowerCase();
  const geomAttrs: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    if (GEOMETRY_ATTRS.has(attr.name.toLowerCase())) {
      geomAttrs.push(`${attr.name}="${escapeXmlAttr(attr.value)}"`);
    }
  }
  const snippet = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${artW} ${artH}"><${tag} ${geomAttrs.join(' ')} /></svg>`;
  const imported = scope.project.importSVG(snippet, {
    insert: true,
    expandShapes: true,
    applyMatrix: true,
  });
  if (!imported) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const found = imported.getItems({
    recursive: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    match: (node: any) => {
      if (node.clipMask) return false;
      if (node.className === 'CompoundPath') return true;
      if (node.className === 'Path') return node.parent?.className !== 'CompoundPath';
      return false;
    },
  });

  const cloned = found[0] ? found[0].clone({ insert: false }) : null;
  imported.remove();
  return cloned;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildArtboardClipPathDef(scope: any, clipId: string, elementWorldMatrix: any, artW: number, artH: number): string {
  if (isIdentityPaperMatrix(elementWorldMatrix)) {
    return `<clipPath id="${escapeXmlAttr(clipId)}"><rect x="0" y="0" width="${roundCoord(artW)}" height="${roundCoord(artH)}" /></clipPath>`;
  }
  const inv = elementWorldMatrix.inverted();
  if (!inv) {
    return `<clipPath id="${escapeXmlAttr(clipId)}"><rect x="0" y="0" width="${roundCoord(artW)}" height="${roundCoord(artH)}" /></clipPath>`;
  }
  const corners = [
    new scope.Point(0, 0),
    new scope.Point(artW, 0),
    new scope.Point(artW, artH),
    new scope.Point(0, artH),
  ].map((pt) => inv.transform(pt));
  const pointsStr = corners.map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`).join(' ');
  return `<clipPath id="${escapeXmlAttr(clipId)}"><polygon points="${pointsStr}" /></clipPath>`;
}

/**
 * Clips a Studio `<g>` layer cleanly to `[0, 0, artboard.width, artboard.height]`.
 * - `mode: 'boolean'` (default): geometrically intersects overflowing closed filled paths against
 *   the artboard rectangle (pure EPS-10 paths with zero `<clipPath>` stacking-context side effects),
 *   removes shapes lying 100% outside the artboard, leaves in-bounds shapes untouched, and applies
 *   direct leaf-level `clip-path` only as a safe fallback for overflowing open stroke-only paths.
 * - `mode: 'clipPath'`: removes 100% off-canvas shapes and applies an exact artboard `<clipPath>`
 *   directly on overflowing leaf shapes without creating isolated wrapper `<g>` groups.
 */
export function clipSvgLayerToArtboard(params: ClipLayerToArtboardParams): ClipLayerToArtboardResult {
  // Strict EPS-10 Zero-<clipPath> Policy: always use exact geometric Paper.js boolean/split clipping.
  const modeUsed: 'boolean' | 'clipPath' = 'boolean';
  const artW = params.artboard.width;
  const artH = params.artboard.height;
  if (!(artW > 0 && artH > 0)) {
    throw new Error('Artboard width and height must be positive numbers.');
  }

  const { DOMParser: HeadlessDOMParser, XMLSerializer: HeadlessXMLSerializer } =
    getHeadlessDomConstructors();
  if (!HeadlessDOMParser || !HeadlessXMLSerializer) {
    throw new Error('Headless SVG DOM parser is unavailable in geometryEngine.');
  }

  const wrappedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${artW} ${artH}">${params.layerOuterSvg}</svg>`;
  const doc = new HeadlessDOMParser().parseFromString(wrappedSvg, 'image/svg+xml');
  const svgEl = doc.documentElement;
  const rootGroup = Array.from(svgEl.children).find((el) => el.tagName.toLowerCase() === 'g');
  if (!rootGroup) {
    throw new Error('Layer outerSvg did not contain a root <g> element.');
  }

  const safePrefix = sanitizeClipPrefix(params.clipIdPrefix || rootGroup.getAttribute('id') || 'layer');
  const sharedIdentityClipId = `${safePrefix}_artboard_clip`;
  let usedSharedIdentityClip = false;
  let customClipCounter = 0;
  const extraClipDefs: string[] = [];

  let clippedShapeCount = 0;
  let removedShapeCount = 0;
  let preservedShapeCount = 0;
  let fallbackClipPathCount = 0;
  let changed = false;

  withPaperScope((scope) => {
    const artboardRect = new scope.Path.Rectangle(new scope.Rectangle(0, 0, artW, artH));
    artboardRect.remove();

    const applyDirectClipPath = (
      el: Element,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      elWorldMatrix: any,
      isFallback: boolean
    ) => {
      let clipId: string;
      if (isIdentityPaperMatrix(elWorldMatrix)) {
        clipId = sharedIdentityClipId;
        usedSharedIdentityClip = true;
      } else {
        customClipCounter += 1;
        clipId = `${safePrefix}_artboard_clip_${customClipCounter}`;
        extraClipDefs.push(buildArtboardClipPathDef(scope, clipId, elWorldMatrix, artW, artH));
      }

      const existingClip = (el.getAttribute('clip-path') || '').trim();
      if (existingClip && existingClip !== `url(#${clipId})`) {
        // Preserve existing clip-path by wrapping only non-blended elements in a local clip group
        if (!hasMixBlendMode(el) && el.parentNode) {
          const wrapper = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
          wrapper.setAttribute('clip-path', `url(#${clipId})`);
          el.parentNode.insertBefore(wrapper, el);
          wrapper.appendChild(el);
        } else {
          // Blended elements must never be wrapped in an isolated <g clip-path>
          el.setAttribute('clip-path', `url(#${clipId})`);
        }
      } else {
        el.setAttribute('clip-path', `url(#${clipId})`);
      }

      clippedShapeCount += 1;
      if (isFallback) fallbackClipPathCount += 1;
      changed = true;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const walkContainer = (container: Element, containerWorldMatrix: any) => {
      const children = Array.from(container.children);
      for (const child of children) {
        const tag = child.tagName.toLowerCase();
        if (tag === 'defs' || tag === 'clippath' || tag === 'mask' || tag === 'title' || tag === 'desc') {
          continue;
        }
        if (tag === 'g') {
          const childMat = containerWorldMatrix
            .clone()
            .append(parseSvgTransformToPaperMatrix(scope, child.getAttribute('transform')));
          walkContainer(child, childMat);
          continue;
        }
        if (!CLIPPABLE_SHAPE_TAGS.has(tag)) {
          continue;
        }

        const elWorldMatrix = containerWorldMatrix
          .clone()
          .append(parseSvgTransformToPaperMatrix(scope, child.getAttribute('transform')));

        const paperItem = importSingleDomShapeToPaper(scope, child, artW, artH);
        if (!paperItem) {
          preservedShapeCount += 1;
          continue;
        }

        try {
          paperItem.transform(elWorldMatrix);
          const bounds = paperItem.bounds;
          if (!bounds || !Number.isFinite(bounds.x)) {
            preservedShapeCount += 1;
            continue;
          }

          const strokePad = getEffectiveStrokeHalfWidth(child, rootGroup);
          const left = bounds.left - strokePad;
          const top = bounds.top - strokePad;
          const right = bounds.right + strokePad;
          const bottom = bounds.bottom + strokePad;

          // Already strictly inside artboard bounds (within 0.5px tolerance)
          if (left >= -0.5 && top >= -0.5 && right <= artW + 0.5 && bottom <= artH + 0.5) {
            preservedShapeCount += 1;
            continue;
          }

          // Completely outside artboard bounds: remove cleanly
          if (right <= 0 || left >= artW || bottom <= 0 || top >= artH) {
            child.parentNode?.removeChild(child);
            removedShapeCount += 1;
            changed = true;
            continue;
          }

          const effectiveFill = getEffectiveSvgPaint(child, 'fill', rootGroup);
          const hasVisibleFill = Boolean(
            effectiveFill && effectiveFill !== 'none' && effectiveFill !== 'transparent'
          );
          const isClosedFilled = hasVisibleFill && tag !== 'line' && tag !== 'polyline';
          const sw = getEffectiveStrokeHalfWidth(child, rootGroup) * 2;

          // Strict EPS-10 Zero-<clipPath> Policy: geometrically clip BOTH closed shapes AND open strokes via Paper.js
          const clippedResult = clipPaperItemToBoundary(scope, paperItem, artboardRect, {
            isClosedFilled,
            strokeWidth: sw,
          });

          if (!clippedResult || !clippedResult.d) {
            child.parentNode?.removeChild(child);
            removedShapeCount += 1;
            changed = true;
            continue;
          }

          let localD = clippedResult.d;
          if (!isIdentityPaperMatrix(elWorldMatrix)) {
            const inv = elWorldMatrix.inverted();
            if (inv) {
              const backItem =
                scope.CompoundPath && clippedResult.isCompound
                  ? new scope.CompoundPath({ pathData: clippedResult.d, insert: false })
                  : new scope.Path({ pathData: clippedResult.d, insert: false });
              try {
                backItem.transform(inv);
                localD = (backItem.pathData || '').trim() || clippedResult.d;
              } finally {
                backItem.remove?.();
              }
            }
          }

          const newPathEl = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
          for (const attr of Array.from(child.attributes)) {
            const lower = attr.name.toLowerCase();
            if (!GEOMETRY_ATTRS.has(lower) && lower !== 'clip-path') {
              newPathEl.setAttribute(attr.name, attr.value);
            }
          }
          newPathEl.setAttribute('d', localD);
          if (clippedResult.expandedToFill) {
            const strokePaint = getEffectiveSvgPaint(child, 'stroke', rootGroup) || '#0F172A';
            newPathEl.setAttribute('fill', strokePaint);
            newPathEl.removeAttribute('stroke');
            newPathEl.removeAttribute('stroke-width');
            newPathEl.removeAttribute('stroke-linecap');
            newPathEl.removeAttribute('stroke-linejoin');
          }
          if (clippedResult.isCompound && !newPathEl.hasAttribute('fill-rule')) {
            newPathEl.setAttribute('fill-rule', 'evenodd');
          }

          child.parentNode?.replaceChild(newPathEl, child);
          clippedShapeCount += 1;
          changed = true;
        } finally {
          if (typeof paperItem.remove === 'function') {
            paperItem.remove();
          }
        }
      }
    };

    const ancestorMatrix = new scope.Matrix();
    if (params.inheritedTransformOffset) {
      const tx = params.inheritedTransformOffset.x ?? 0;
      const ty = params.inheritedTransformOffset.y ?? 0;
      const rot = params.inheritedTransformOffset.rotation ?? 0;
      const sx = params.inheritedTransformOffset.scaleX ?? 1;
      const sy = params.inheritedTransformOffset.scaleY ?? 1;
      if (Math.abs(tx) > 1e-4 || Math.abs(ty) > 1e-4) ancestorMatrix.translate(tx, ty);
      if (Math.abs(rot) > 1e-4) ancestorMatrix.rotate(rot);
      if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) ancestorMatrix.scale(sx, sy);
    }
    const rootMatrix = ancestorMatrix.append(
      parseSvgTransformToPaperMatrix(scope, rootGroup.getAttribute('transform'))
    );
    walkContainer(rootGroup, rootMatrix);
  });

  const serializer = new HeadlessXMLSerializer();
  const innerSvg = Array.from(rootGroup.childNodes)
    .map((node) =>
      serializer
        .serializeToString(node)
        .replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    )
    .join('');

  const allClipDefs: string[] = [];
  if (usedSharedIdentityClip) {
    allClipDefs.push(
      `<clipPath id="${escapeXmlAttr(sharedIdentityClipId)}"><rect x="0" y="0" width="${roundCoord(artW)}" height="${roundCoord(artH)}" /></clipPath>`
    );
  }
  allClipDefs.push(...extraClipDefs);

  return {
    innerSvg,
    ...(allClipDefs.length > 0 ? { defsSvg: allClipDefs.join('') } : {}),
    modeUsed,
    clippedShapeCount,
    removedShapeCount,
    preservedShapeCount,
    fallbackClipPathCount,
    changed,
  };
}

// =========================================================================
// Read-Only Geometry Query Helpers: sample_path_points & check_path_contact
// =========================================================================

export interface PathPointSample {
  t: number;
  x: number;
  y: number;
  /** Path forward tangent angle in degrees (-180..180] in SVG Y-down artboard coordinates. */
  tangentAngleDeg: number;
  /** Right-hand perpendicular normal angle in degrees: normalizeDeg(tangentAngleDeg + 90) in SVG Y-down coordinates. */
  normalAngleDeg: number;
}

export interface NearestPathPointSample {
  query: { x: number; y: number };
  x: number;
  y: number;
  t: number;
  distancePx: number;
  /** Path forward tangent angle in degrees (-180..180] in SVG Y-down artboard coordinates. */
  tangentAngleDeg: number;
  /** Right-hand perpendicular normal angle in degrees: normalizeDeg(tangentAngleDeg + 90) in SVG Y-down coordinates. */
  normalAngleDeg: number;
}

export interface SamplePathPointsResult {
  totalLength: number;
  pathCount: number;
  bbox: GeometryBBox;
  samples?: PathPointSample[];
  nearest?: NearestPathPointSample[];
}

export interface CheckPathContactResult {
  intersects: boolean;
  touching: boolean;
  minDistancePx: number;
  thresholdPx: number;
  nearestSourcePoint: { x: number; y: number };
  nearestTargetPoint: { x: number; y: number };
}

function normalizeAngleDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a <= -180) a += 360;
  return roundCoord(a);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function flattenPaperPathItems(items: any[]): any[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: any[] = [];
  for (const item of items) {
    if (!item) continue;
    if (item.className === 'CompoundPath') {
      for (const child of item.children ?? []) {
        if (child && child.className === 'Path') {
          out.push(child);
        }
      }
    } else if (item.className === 'Path') {
      out.push(item);
    }
  }
  return out;
}

function evalSubpathAnglesAtOffset(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  path: any,
  offset: number
): { tangentAngleDeg: number; normalAngleDeg: number } {
  const len = Number.isFinite(path.length) ? Math.max(0, path.length) : 0;
  if (len <= 1e-6) {
    return { tangentAngleDeg: 0, normalAngleDeg: 90 };
  }
  const clamped = Math.max(0, Math.min(len, offset));
  let tan = path.getTangentAt(clamped);
  if (!tan || !Number.isFinite(tan.x) || !Number.isFinite(tan.y) || tan.length < 1e-6) {
    const eps = Math.min(len * 0.01, 0.5);
    const p1 = path.getPointAt(Math.max(0, clamped - eps));
    const p2 = path.getPointAt(Math.min(len, clamped + eps));
    if (p1 && p2) {
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      if (Math.hypot(dx, dy) > 1e-6) {
        tan = { x: dx, y: dy };
      }
    }
  }
  if (!tan || !Number.isFinite(tan.x) || !Number.isFinite(tan.y)) {
    return { tangentAngleDeg: 0, normalAngleDeg: 90 };
  }
  const tangentAngleDeg = normalizeAngleDeg((Math.atan2(tan.y, tan.x) * 180) / Math.PI);
  // Deterministic SVG Y-down normal convention: tangentAngleDeg + 90
  const normalAngleDeg = normalizeAngleDeg(tangentAngleDeg + 90);
  return { tangentAngleDeg, normalAngleDeg };
}

/**
 * Pure-JS, read-only path point sampler in artboard coordinates.
 * Samples exact points along cumulative arc length (or a specific `pathIndex`) and/or projects
 * `nearestTo` query coordinates onto the true Bézier/polygon/primitive boundary.
 */
export function runSamplePathPoints(params: {
  input: GeometryPathInput;
  pathIndex?: number;
  tValues?: number[];
  count?: number;
  nearestTo?: Array<{ x: number; y: number }>;
}): SamplePathPointsResult {
  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    let subpaths = flattenPaperPathItems(items);

    // Gracefully support degenerate zero-length single-point `d` inputs (e.g. "M 100 100 L 100 100")
    let degenerateAnchor: { x: number; y: number } | null = null;
    if (subpaths.length === 0 && params.input.d && params.input.d.trim()) {
      try {
        const probe = new scope.Path(params.input.d.trim());
        applyTransformOffset(scope, probe, params.input.transformOffset);
        if (probe.segments && probe.segments.length > 0) {
          const pt = probe.segments[0].point;
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            degenerateAnchor = { x: roundCoord(pt.x), y: roundCoord(pt.y) };
          }
        }
        probe.remove();
      } catch {
        // Fall through to standard error below
      }
    }

    if (subpaths.length === 0 && !degenerateAnchor) {
      throw new Error('sample_path_points found no measurable vector geometry in input.');
    }

    const totalPathCount = subpaths.length > 0 ? subpaths.length : 1;

    if (params.pathIndex !== undefined) {
      const idx = Math.trunc(params.pathIndex);
      if (!Number.isFinite(idx) || idx < 0 || idx >= totalPathCount) {
        throw new Error(
          `pathIndex ${params.pathIndex} is out of range (found ${totalPathCount} subpath${totalPathCount === 1 ? '' : 's'}).`
        );
      }
      if (subpaths.length > 0) {
        subpaths = [subpaths[idx]];
      }
    }

    // Build cumulative arc-length segments and union bbox
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let unionBounds: any = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: Array<{ path: any; startLen: number; len: number }> = [];
    let totalLength = 0;

    for (const sp of subpaths) {
      const len = Number.isFinite(sp.length) && sp.length > 1e-6 ? sp.length : 0;
      entries.push({ path: sp, startLen: totalLength, len });
      totalLength += len;
      if (sp.bounds) {
        unionBounds = unionBounds ? unionBounds.unite(sp.bounds) : sp.bounds.clone();
      }
    }

    const fallbackPoint =
      degenerateAnchor ??
      (() => {
        const segPt = subpaths[0]?.firstSegment?.point;
        return segPt && Number.isFinite(segPt.x) && Number.isFinite(segPt.y)
          ? { x: roundCoord(segPt.x), y: roundCoord(segPt.y) }
          : { x: 0, y: 0 };
      })();

    const bbox: GeometryBBox = unionBounds
      ? rectToBBox(unionBounds)
      : { x: fallbackPoint.x, y: fallbackPoint.y, width: 0, height: 0 };

    const wantsSamples =
      (Array.isArray(params.tValues) && params.tValues.length > 0) ||
      (typeof params.count === 'number' && params.count > 0) ||
      !(Array.isArray(params.nearestTo) && params.nearestTo.length > 0);

    let samples: PathPointSample[] | undefined;
    if (wantsSamples) {
      let resolvedTs: number[];
      if (Array.isArray(params.tValues) && params.tValues.length > 0) {
        resolvedTs = params.tValues.map((rawT) => {
          const v = Number.isFinite(rawT) ? rawT : 0;
          return Math.max(0, Math.min(1, v));
        });
      } else {
        const count = Math.max(1, Math.min(200, Math.round(params.count ?? 5)));
        const isSingleClosed = subpaths.length === 1 && Boolean(subpaths[0]?.closed);
        if (count === 1) {
          resolvedTs = [0.5];
        } else if (isSingleClosed) {
          resolvedTs = Array.from({ length: count }, (_, i) => i / count);
        } else {
          resolvedTs = Array.from({ length: count }, (_, i) => i / (count - 1));
        }
      }

      samples = resolvedTs.map((t) => {
        const clampedT = Math.max(0, Math.min(1, t));
        const roundedT = Math.round(clampedT * 10000) / 10000;
        if (totalLength <= 1e-6 || entries.length === 0) {
          return {
            t: roundedT,
            x: fallbackPoint.x,
            y: fallbackPoint.y,
            tangentAngleDeg: 0,
            normalAngleDeg: 90,
          };
        }

        const targetOffset = clampedT * totalLength;
        let chosen = entries[entries.length - 1];
        for (const entry of entries) {
          if (entry.len > 0 && targetOffset <= entry.startLen + entry.len + 1e-6) {
            chosen = entry;
            break;
          }
        }
        const localOffset = Math.max(0, Math.min(chosen.len, targetOffset - chosen.startLen));
        const pt = chosen.path.getPointAt(localOffset);
        const { tangentAngleDeg, normalAngleDeg } = evalSubpathAnglesAtOffset(
          chosen.path,
          localOffset
        );
        return {
          t: roundedT,
          x: roundCoord(pt?.x ?? fallbackPoint.x),
          y: roundCoord(pt?.y ?? fallbackPoint.y),
          tangentAngleDeg,
          normalAngleDeg,
        };
      });
    }

    let nearest: NearestPathPointSample[] | undefined;
    if (Array.isArray(params.nearestTo) && params.nearestTo.length > 0) {
      nearest = params.nearestTo.map((q) => {
        const qx = Number.isFinite(q.x) ? q.x : 0;
        const qy = Number.isFinite(q.y) ? q.y : 0;
        const queryPt = new scope.Point(qx, qy);

        if (totalLength <= 1e-6 || entries.length === 0) {
          const dist = Math.hypot(fallbackPoint.x - qx, fallbackPoint.y - qy);
          return {
            query: { x: roundCoord(qx), y: roundCoord(qy) },
            x: fallbackPoint.x,
            y: fallbackPoint.y,
            t: 0,
            distancePx: roundCoord(dist),
            tangentAngleDeg: 0,
            normalAngleDeg: 90,
          };
        }

        let bestDist = Infinity;
        let bestX = fallbackPoint.x;
        let bestY = fallbackPoint.y;
        let bestGlobalOffset = 0;
        let bestAngles = { tangentAngleDeg: 0, normalAngleDeg: 90 };

        for (const entry of entries) {
          if (entry.len <= 1e-6) {
            const p0 = entry.path.firstSegment?.point;
            if (!p0) continue;
            const d0 = Math.hypot(p0.x - qx, p0.y - qy);
            if (d0 < bestDist) {
              bestDist = d0;
              bestX = p0.x;
              bestY = p0.y;
              bestGlobalOffset = entry.startLen;
              bestAngles = { tangentAngleDeg: 0, normalAngleDeg: 90 };
            }
            continue;
          }
          const loc = entry.path.getNearestLocation(queryPt);
          if (!loc || !loc.point) continue;
          const dist = Math.hypot(loc.point.x - qx, loc.point.y - qy);
          if (dist < bestDist) {
            bestDist = dist;
            bestX = loc.point.x;
            bestY = loc.point.y;
            bestGlobalOffset = entry.startLen + (Number.isFinite(loc.offset) ? loc.offset : 0);
            bestAngles = evalSubpathAnglesAtOffset(
              entry.path,
              Number.isFinite(loc.offset) ? loc.offset : 0
            );
          }
        }

        const normT = totalLength > 1e-6 ? Math.max(0, Math.min(1, bestGlobalOffset / totalLength)) : 0;
        return {
          query: { x: roundCoord(qx), y: roundCoord(qy) },
          x: roundCoord(bestX),
          y: roundCoord(bestY),
          t: Math.round(normT * 10000) / 10000,
          distancePx: roundCoord(bestDist),
          tangentAngleDeg: bestAngles.tangentAngleDeg,
          normalAngleDeg: bestAngles.normalAngleDeg,
        };
      });
    }

    for (const it of items) {
      if (it && typeof it.remove === 'function') it.remove();
    }

    return {
      totalLength: roundCoord(totalLength),
      pathCount: totalPathCount,
      bbox,
      ...(samples ? { samples } : {}),
      ...(nearest ? { nearest } : {}),
    };
  });
}

/**
 * Pure-JS, read-only contact & intersection checker between two vector geometries in artboard coordinates.
 * Checks curve-curve boundary intersections first, then CompoundPath-aware closed interior containment
 * (so hollow rings/frames do not falsely report interior overlap in their hole), and finally refines
 * exact minimum boundary-to-boundary distance via bidirectional sampling + alternating projection.
 */
export function runCheckPathContact(params: {
  source: GeometryPathInput;
  target: GeometryPathInput;
  thresholdPx?: number;
}): CheckPathContactResult {
  const thresholdPx =
    typeof params.thresholdPx === 'number' && Number.isFinite(params.thresholdPx)
      ? Math.max(0, params.thresholdPx)
      : 2;

  return withPaperScope((scope) => {
    const srcItems = importInputToPathItems(scope, params.source);
    const tgtItems = importInputToPathItems(scope, params.target);

    const srcSubpaths = flattenPaperPathItems(srcItems);
    const tgtSubpaths = flattenPaperPathItems(tgtItems);

    if (srcSubpaths.length === 0) {
      throw new Error('check_path_contact found no measurable geometry in `source`.');
    }
    if (tgtSubpaths.length === 0) {
      throw new Error('check_path_contact found no measurable geometry in `target`.');
    }

    const cleanup = () => {
      for (const it of srcItems) {
        if (it && typeof it.remove === 'function') it.remove();
      }
      for (const it of tgtItems) {
        if (it && typeof it.remove === 'function') it.remove();
      }
    };

    try {
      // 1. Exact boundary-to-boundary curve intersections
      for (const sp of srcSubpaths) {
        for (const tp of tgtSubpaths) {
          if (sp.bounds && tp.bounds && !sp.bounds.intersects(tp.bounds.expand(1))) {
            continue;
          }
          const hits = sp.getIntersections(tp);
          if (Array.isArray(hits) && hits.length > 0 && hits[0]?.point) {
            const pt = {
              x: roundCoord(hits[0].point.x),
              y: roundCoord(hits[0].point.y),
            };
            return {
              intersects: true,
              touching: true,
              minDistancePx: 0,
              thresholdPx: roundCoord(thresholdPx),
              nearestSourcePoint: pt,
              nearestTargetPoint: pt,
            };
          }
        }
      }

      // 2. CompoundPath-aware closed interior containment check
      // Run `.contains()` on the CompoundPath itself (never flattened children) so hollow rings/frames
      // with holes never falsely flag an inner object sitting cleanly inside the hole as intersecting.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prepareContainmentItem = (item: any): any | null => {
        if (!item) return null;
        if (item.className === 'Path') {
          return item.closed ? item : null;
        }
        if (item.className === 'CompoundPath') {
          const hasClosedChild = (item.children ?? []).some(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (c: any) => Boolean(c && c.closed)
          );
          if (!hasClosedChild) return null;
          const clone = item.clone({ insert: false });
          // Reorient nested subpaths so holes always wind opposite to outer contours for `.contains()`
          if (typeof clone.reorient === 'function') {
            clone.reorient(false, true);
          }
          return clone;
        }
        return null;
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const getProbePointsForItem = (item: any, preparedContainer: any | null): any[] => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pts: any[] = [];
        const subpaths = flattenPaperPathItems([item]);
        for (const sp of subpaths) {
          if (sp.firstSegment?.point) pts.push(sp.firstSegment.point);
          if (Number.isFinite(sp.length) && sp.length > 1e-4) {
            const mid = sp.getPointAt(sp.length * 0.5);
            if (mid) pts.push(mid);
          }
        }
        // Only take interiorPoint from the prepared Path/CompoundPath container itself
        // (never from flattened children, whose interiorPoint may land inside a CompoundPath hole!).
        if (preparedContainer && preparedContainer.interiorPoint) {
          const ip = preparedContainer.interiorPoint;
          if (preparedContainer.contains(ip)) {
            pts.push(ip);
          }
        }
        return pts;
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tempClones: any[] = [];
      try {
        const tgtEntries = tgtItems.map((it) => {
          const prep = prepareContainmentItem(it);
          if (prep && prep !== it) tempClones.push(prep);
          return { item: it, prep };
        });
        const srcEntries = srcItems.map((it) => {
          const prep = prepareContainmentItem(it);
          if (prep && prep !== it) tempClones.push(prep);
          return { item: it, prep };
        });

        const closedTargets = tgtEntries.map((e) => e.prep).filter(Boolean);
        const closedSources = srcEntries.map((e) => e.prep).filter(Boolean);

        for (const { item: srcIt, prep: srcPrep } of srcEntries) {
          const probes = getProbePointsForItem(srcIt, srcPrep);
          for (const tgtContainer of closedTargets) {
            if (srcIt.bounds && tgtContainer.bounds && !tgtContainer.bounds.intersects(srcIt.bounds.expand(1))) {
              continue;
            }
            for (const pt of probes) {
              if (tgtContainer.contains(pt)) {
                const hit = { x: roundCoord(pt.x), y: roundCoord(pt.y) };
                return {
                  intersects: true,
                  touching: true,
                  minDistancePx: 0,
                  thresholdPx: roundCoord(thresholdPx),
                  nearestSourcePoint: hit,
                  nearestTargetPoint: hit,
                };
              }
            }
          }
        }

        for (const { item: tgtIt, prep: tgtPrep } of tgtEntries) {
          const probes = getProbePointsForItem(tgtIt, tgtPrep);
          for (const srcContainer of closedSources) {
            if (tgtIt.bounds && srcContainer.bounds && !srcContainer.bounds.intersects(tgtIt.bounds.expand(1))) {
              continue;
            }
            for (const pt of probes) {
              if (srcContainer.contains(pt)) {
                const hit = { x: roundCoord(pt.x), y: roundCoord(pt.y) };
                return {
                  intersects: true,
                  touching: true,
                  minDistancePx: 0,
                  thresholdPx: roundCoord(thresholdPx),
                  nearestSourcePoint: hit,
                  nearestTargetPoint: hit,
                };
              }
            }
          }
        }
      } finally {
        for (const cl of tempClones) {
          if (cl && typeof cl.remove === 'function') cl.remove();
        }
      }

      // 3. Exact minimum boundary-to-boundary distance via bidirectional sampling + alternating projection
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sampleBoundaryPoints = (path: any): any[] => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pts: any[] = [];
        for (const seg of path.segments ?? []) {
          if (seg?.point) pts.push(seg.point);
        }
        const len = Number.isFinite(path.length) ? path.length : 0;
        if (len > 1e-4) {
          const steps = Math.max(16, Math.min(72, Math.ceil(len / 20)));
          for (let i = 0; i <= steps; i++) {
            const p = path.getPointAt((i / steps) * len);
            if (p) pts.push(p);
          }
        }
        return pts;
      };

      interface CandidatePair {
        dist: number;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sp: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tp: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pSrc: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pTgt: any;
      }

      const srcSamplesByPath = srcSubpaths.map(sampleBoundaryPoints);
      const tgtSamplesByPath = tgtSubpaths.map(sampleBoundaryPoints);

      let best: CandidatePair | null = null;

      for (let si = 0; si < srcSubpaths.length; si++) {
        const sp = srcSubpaths[si];
        const sPts = srcSamplesByPath[si];
        for (let ti = 0; ti < tgtSubpaths.length; ti++) {
          const tp = tgtSubpaths[ti];
          const tPts = tgtSamplesByPath[ti];

          let pairBest: CandidatePair | null = null;

          for (const p of sPts) {
            const q = tp.getNearestPoint(p);
            if (!q) continue;
            const d = p.getDistance(q);
            if (!pairBest || d < pairBest.dist) {
              pairBest = { dist: d, sp, tp, pSrc: p, pTgt: q };
            }
          }

          for (const q of tPts) {
            const p = sp.getNearestPoint(q);
            if (!p) continue;
            const d = p.getDistance(q);
            if (!pairBest || d < pairBest.dist) {
              pairBest = { dist: d, sp, tp, pSrc: p, pTgt: q };
            }
          }

          if (pairBest) {
            // Alternating nearest-point projection rapidly converges to exact sub-0.01px closest pair
            let curSrc = pairBest.pSrc;
            let curTgt = pairBest.pTgt;
            let curDist = pairBest.dist;
            for (let iter = 0; iter < 8; iter++) {
              const nextTgt = tp.getNearestPoint(curSrc);
              if (!nextTgt) break;
              const nextSrc = sp.getNearestPoint(nextTgt);
              if (!nextSrc) break;
              const nextDist = nextSrc.getDistance(nextTgt);
              curSrc = nextSrc;
              curTgt = nextTgt;
              if (Math.abs(curDist - nextDist) < 1e-4) {
                curDist = nextDist;
                break;
              }
              curDist = nextDist;
            }
            if (!best || curDist < best.dist) {
              best = { dist: curDist, sp, tp, pSrc: curSrc, pTgt: curTgt };
            }
          }
        }
      }

      if (!best) {
        throw new Error('check_path_contact could not compute distance between geometries.');
      }

      const intersects = best.dist <= 1e-3;
      const minDistancePx = intersects ? 0 : roundCoord(best.dist);
      const touching = intersects || best.dist <= thresholdPx;

      return {
        intersects,
        touching,
        minDistancePx,
        thresholdPx: roundCoord(thresholdPx),
        nearestSourcePoint: {
          x: roundCoord(best.pSrc.x),
          y: roundCoord(best.pSrc.y),
        },
        nearestTargetPoint: {
          x: roundCoord(best.pTgt.x),
          y: roundCoord(best.pTgt.y),
        },
      };
    } finally {
      cleanup();
    }
  });
}


