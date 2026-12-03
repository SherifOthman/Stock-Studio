import { createRequire } from 'node:module';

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

/**
 * Executes a Paper.js operation inside an isolated PaperScope and tears down the project
 * in a `finally` block so sequential/concurrent MCP calls never leak paths or memory.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withPaperScope<T>(fn: (scope: any) => T): T {
  const scope = new paperModule.PaperScope();
  scope.setup(new scope.Size(5334, 3000));
  try {
    return fn(scope);
  } finally {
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
  if (style?.opacity !== undefined && style.opacity < 0.999) {
    attrs.push(`opacity="${roundCoord(Math.max(0, Math.min(1, style.opacity)))}"`);
  }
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
  const fg = parseShadowHexRgb(fgHex);
  const bg = parseShadowHexRgb(surfaceHex);
  if (!fg || !bg) return fgHex;
  const a = Math.max(0, Math.min(1, alpha));
  const r = Math.max(0, Math.min(255, Math.round(fg.r * a + bg.r * (1 - a))));
  const g = Math.max(0, Math.min(255, Math.round(fg.g * a + bg.g * (1 - a))));
  const b = Math.max(0, Math.min(255, Math.round(fg.b * a + bg.b * (1 - a))));
  return (
    '#' +
    [r, g, b]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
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
}): ProjectShadowResult {
  const mode = params.mode ?? 'cast';
  const lightAngleDeg = Math.max(-80, Math.min(80, params.lightAngleDeg ?? 30));
  const stretch = Math.max(0.05, Math.min(3.5, params.stretch ?? 0.45));
  const dirSign = params.direction === 'up' ? -1 : 1;
  const fill = params.fill ?? '#0B1220';
  const opacity = Math.max(0.02, Math.min(1, params.opacity ?? 0.28));
  const softFalloff = params.softFalloff ?? mode === 'cast';
  const contactBoost = params.contactBoost ?? false;
  const validSurfaceHex = normalizeShadowHex(params.surfaceColor);
  const validFillHex = normalizeShadowHex(fill);
  // Pro Microstock default: when softFalloff is enabled and surfaceColor is NOT provided,
  // default to `"multiply"` (100% opaque gradient fading to #FFFFFF + mix-blend-mode: multiply + _Multiply ID).
  const resolvedBlendMode: ShadowBlendMode =
    params.blendMode ??
    (softFalloff ? (validSurfaceHex ? 'opaque' : 'multiply') : validSurfaceHex ? 'opaque' : 'alpha');
  const isMultiplyMode = resolvedBlendMode === 'multiply';
  const canOpaqueBake =
    resolvedBlendMode === 'opaque'
      ? Boolean(validSurfaceHex && validFillHex)
      : isMultiplyMode;

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.source);
    const sourceUnion = unitePathItems(scope, items, true);
    const srcBounds = sourceUnion.bounds;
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
    const multiplyBaseId = /_Multiply$/i.test(prefixBase) ? prefixBase : `${prefixBase}_Multiply`;

    if (!softFalloff) {
      if (contactCore && typeof contactCore.remove === 'function') contactCore.remove();
      const tintFillHex = validFillHex ?? '#0B1220';
      const resolvedStyle: GeometryStyleOptions = isMultiplyMode
        ? {
            fill: blendHexOverSurface(tintFillHex, opacity, '#FFFFFF'),
            ...(isCompound ? { fillRule: 'evenodd' } : {}),
          }
        : canOpaqueBake
          ? {
              fill: blendHexOverSurface(validFillHex!, opacity, validSurfaceHex!),
              ...(isCompound ? { fillRule: 'evenodd' } : {}),
            }
          : {
              fill,
              opacity,
              ...(isCompound ? { fillRule: 'evenodd' } : {}),
            };
      const extraAttrs: Record<string, string> = {
        'data-vm-role': mode === 'reflection' ? 'reflection' : 'shadow',
        ...(isMultiplyMode
          ? { id: multiplyBaseId, style: 'mix-blend-mode: multiply' }
          : {}),
      };
      const svg = buildPathElement(d, resolvedStyle, extraAttrs);
      return {
        d,
        svg,
        bbox,
        baselineY: resolvedBaselineY,
        mode,
        softFalloff: false,
        blendMode: resolvedBlendMode,
        clipped,
        opaqueBaked: canOpaqueBake,
        ...(validSurfaceHex ? { surfaceColor: validSurfaceHex } : {}),
      };
    }

    // Ensure gradient vector has non-zero length even for ultra-flat shadows
    if (Math.hypot(gradEnd.x - gradStart.x, gradEnd.y - gradStart.y) < 1) {
      gradEnd = { x: gradStart.x, y: gradStart.y + Math.max(4, bbox.height) * dirSign };
    }

    const gradId = `${prefixBase}_falloff`;
    const tintFillHex = validFillHex ?? '#0B1220';

    const defsParts: string[] = [];
    if (isMultiplyMode) {
      // Pro Microstock Multiply Mode: 100% opaque gradient fading from soft shadow tint (mixed over #FFFFFF)
      // to pure #FFFFFF, paired with style="mix-blend-mode: multiply" and a *_Multiply element ID
      // so Illustrator restores BlendModes.MULTIPLY with ZERO Opacity Masks and ZERO bitmap rasterization.
      const startHex = blendHexOverSurface(tintFillHex, opacity, '#FFFFFF');
      const midHex = blendHexOverSurface(tintFillHex, Math.max(0.02, opacity * 0.45), '#FFFFFF');
      defsParts.push(
        `<linearGradient id="${escapeXmlAttr(gradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(gradEnd.x)}" y2="${roundCoord(gradEnd.y)}">` +
          `<stop offset="0%" stop-color="${startHex}" />` +
          `<stop offset="50%" stop-color="${midHex}" />` +
          `<stop offset="100%" stop-color="#FFFFFF" />` +
          `</linearGradient>`
      );
    } else if (canOpaqueBake && validSurfaceHex) {
      // 100% opaque EPS-10 native gradient baked against explicit surfaceColor
      const startHex = blendHexOverSurface(tintFillHex, opacity, validSurfaceHex);
      const midHex = blendHexOverSurface(tintFillHex, Math.max(0.02, opacity * 0.5), validSurfaceHex);
      const endHex = validSurfaceHex;
      defsParts.push(
        `<linearGradient id="${escapeXmlAttr(gradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(gradEnd.x)}" y2="${roundCoord(gradEnd.y)}">` +
          `<stop offset="0%" stop-color="${startHex}" />` +
          `<stop offset="50%" stop-color="${midHex}" />` +
          `<stop offset="100%" stop-color="${endHex}" />` +
          `</linearGradient>`
      );
    } else {
      const midOpacity = roundCoord(Math.max(0.02, opacity * 0.5));
      defsParts.push(
        `<linearGradient id="${escapeXmlAttr(gradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(gradEnd.x)}" y2="${roundCoord(gradEnd.y)}">` +
          `<stop offset="0%" stop-color="${escapeXmlAttr(fill)}" stop-opacity="${roundCoord(opacity)}" />` +
          `<stop offset="50%" stop-color="${escapeXmlAttr(fill)}" stop-opacity="${midOpacity}" />` +
          `<stop offset="100%" stop-color="${escapeXmlAttr(fill)}" stop-opacity="0.02" />` +
          `</linearGradient>`
      );
    }

    const mainExtraAttrs: Record<string, string> = {
      'data-vm-role': 'shadow',
      ...(isMultiplyMode
        ? { id: multiplyBaseId, style: 'mix-blend-mode: multiply' }
        : {}),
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
        if (isMultiplyMode) {
          const contactStartHex = blendHexOverSurface(
            tintFillHex,
            Math.min(0.75, opacity * 1.15),
            '#FFFFFF'
          );
          defsParts.push(
            `<linearGradient id="${escapeXmlAttr(contactGradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(cEnd.x)}" y2="${roundCoord(cEnd.y)}">` +
              `<stop offset="0%" stop-color="${contactStartHex}" />` +
              `<stop offset="100%" stop-color="#FFFFFF" />` +
              `</linearGradient>`
          );
        } else if (canOpaqueBake && validSurfaceHex) {
          const contactStartHex = blendHexOverSurface(
            tintFillHex,
            Math.min(0.85, opacity * 1.35),
            validSurfaceHex
          );
          const contactEndHex = blendHexOverSurface(tintFillHex, opacity, validSurfaceHex);
          defsParts.push(
            `<linearGradient id="${escapeXmlAttr(contactGradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(cEnd.x)}" y2="${roundCoord(cEnd.y)}">` +
              `<stop offset="0%" stop-color="${contactStartHex}" />` +
              `<stop offset="100%" stop-color="${contactEndHex}" />` +
              `</linearGradient>`
          );
        } else {
          const contactOp = roundCoord(Math.min(0.65, opacity * 0.72));
          defsParts.push(
            `<linearGradient id="${escapeXmlAttr(contactGradId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(gradStart.x)}" y1="${roundCoord(gradStart.y)}" x2="${roundCoord(cEnd.x)}" y2="${roundCoord(cEnd.y)}">` +
              `<stop offset="0%" stop-color="${escapeXmlAttr(fill)}" stop-opacity="${contactOp}" />` +
              `<stop offset="100%" stop-color="${escapeXmlAttr(fill)}" stop-opacity="0" />` +
              `</linearGradient>`
          );
        }
        const contactExtraAttrs: Record<string, string> = {
          'data-vm-role': 'shadow',
          ...(isMultiplyMode
            ? { id: `${prefixBase}_Contact_Multiply`, style: 'mix-blend-mode: multiply' }
            : {}),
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
  const modeUsed: 'boolean' | 'clipPath' = params.mode ?? 'boolean';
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
          const canBooleanClosedFill =
            modeUsed === 'boolean' &&
            hasVisibleFill &&
            tag !== 'line' &&
            tag !== 'polyline';

          if (canBooleanClosedFill) {
            if (paperItem.className === 'Path' && !paperItem.closed && paperItem.segments.length >= 3) {
              paperItem.closed = true;
            } else if (paperItem.className === 'CompoundPath') {
              for (const sub of paperItem.children ?? []) {
                if (!sub.closed && sub.segments.length >= 3) sub.closed = true;
              }
            }
            if (typeof paperItem.reorient === 'function') {
              paperItem.reorient();
            }

            const clipped = paperItem.intersect(artboardRect, { insert: false });
            try {
              const clippedArea = Math.abs(clipped?.area ?? 0);
              const clippedBounds = clipped?.bounds;
              const isEmptyClip =
                !clipped ||
                !clippedBounds ||
                (clippedArea < 0.01 && clippedBounds.width < 0.1 && clippedBounds.height < 0.1);

              if (isEmptyClip) {
                child.parentNode?.removeChild(child);
                removedShapeCount += 1;
                changed = true;
                continue;
              }

              const inv = elWorldMatrix.inverted();
              if (!inv) {
                applyDirectClipPath(child, elWorldMatrix, true);
                continue;
              }
              clipped.transform(inv);
              const d = (clipped.pathData || '').trim();
              if (!d) {
                child.parentNode?.removeChild(child);
                removedShapeCount += 1;
                changed = true;
                continue;
              }

              const newPathEl = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
              for (const attr of Array.from(child.attributes)) {
                if (!GEOMETRY_ATTRS.has(attr.name.toLowerCase())) {
                  newPathEl.setAttribute(attr.name, attr.value);
                }
              }
              newPathEl.setAttribute('d', d);
              if (
                clipped.className === 'CompoundPath' &&
                (clipped.children?.length ?? 0) > 1 &&
                !newPathEl.hasAttribute('fill-rule')
              ) {
                newPathEl.setAttribute('fill-rule', 'evenodd');
              }

              child.parentNode?.replaceChild(newPathEl, child);
              clippedShapeCount += 1;
              changed = true;
            } finally {
              if (clipped && typeof clipped.remove === 'function') {
                clipped.remove();
              }
            }
          } else {
            applyDirectClipPath(child, elWorldMatrix, modeUsed === 'boolean');
          }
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

