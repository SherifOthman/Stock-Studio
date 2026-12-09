import { createRequire } from 'node:module';
import {
  buildPathElement,
  clipPaperItemToBoundary,
  escapeXmlAttr,
  GeometryBBox,
  GeometryPathInput,
  GeometryStyleOptions,
  importInputToPathItems,
  OffsetJoinType,
  rectToBBox,
  roundCoord,
  runExpandStroke,
  StrokeCapType,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';
import {
  buildTemperatureCylindricalPalette,
  extractInlineDefsSvg,
  extractRawElementPaintRefs,
  LightingMoodInput,
  ResolvedLightingMood,
  resolveLightingMood,
  transformGradientForWarp,
} from './shadingAndLightingEngine.js';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const offsetModule: any = require('paperjs-offset');
const PaperOffset = offsetModule.PaperOffset ?? offsetModule.default ?? offsetModule;

export interface Point2D {
  x: number;
  y: number;
}

export interface SplinePointInput {
  x: number;
  y: number;
  corner?: boolean;
}

export interface SourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TargetQuad {
  tl: Point2D;
  tr: Point2D;
  br: Point2D;
  bl: Point2D;
}

// =========================================================================
// Shared Color & BBox Math Utilities
// =========================================================================

interface RgbTriple {
  r: number;
  g: number;
  b: number;
}

function parseHexColor(hex: string): RgbTriple | null {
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

function rgbToHex(r: number, g: number, b: number): string {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function lerpHexColor(colorA: string, colorB: string, t: number): string {
  const u = Math.max(0, Math.min(1, t));
  const a = parseHexColor(colorA);
  const b = parseHexColor(colorB);
  if (!a || !b) {
    return u < 0.5 ? colorA : colorB;
  }
  return rgbToHex(
    a.r + (b.r - a.r) * u,
    a.g + (b.g - a.g) * u,
    a.b + (b.b - a.b) * u
  );
}

function tintHex(hex: string, factor: number): string {
  const c = parseHexColor(hex);
  if (!c) return hex;
  if (factor >= 0) {
    return rgbToHex(
      c.r + (255 - c.r) * factor,
      c.g + (255 - c.g) * factor,
      c.b + (255 - c.b) * factor
    );
  }
  const f = 1 + factor;
  return rgbToHex(c.r * f, c.g * f, c.b * f);
}

function computePointsBBox(points: Point2D[]): GeometryBBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: roundCoord(minX),
    y: roundCoord(minY),
    width: roundCoord(Math.max(0, maxX - minX)),
    height: roundCoord(Math.max(0, maxY - minY)),
  };
}

function unionBBoxes(boxes: GeometryBBox[]): GeometryBBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    if (b.width <= 0 && b.height <= 0) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: roundCoord(minX),
    y: roundCoord(minY),
    width: roundCoord(Math.max(0, maxX - minX)),
    height: roundCoord(Math.max(0, maxY - minY)),
  };
}

function sanitizeIdToken(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'rev';
}

// =========================================================================
// 1. project_to_quad — Exact 3×3 2D Projective Homography Mapper
// =========================================================================

export type HomographyMatrix = [
  number, number, number,
  number, number, number,
  number, number, number,
];

/**
 * Solves an 8×8 linear system via Gaussian elimination with partial pivoting
 * to find the exact 3×3 projective homography H mapping sourceRect corners to targetQuad.
 */
export function solveHomography(src: SourceRect, dst: TargetQuad): HomographyMatrix {
  const { x, y, width, height } = src;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error('sourceRect must have finite coordinates and positive width and height.');
  }

  const srcPts: Point2D[] = [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
  const dstPts: Point2D[] = [dst.tl, dst.tr, dst.br, dst.bl];

  for (const p of dstPts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      throw new Error('targetQuad corner coordinates must be finite numbers.');
    }
  }

  // Build 8×9 augmented matrix [A | b] for h0..h7 (with h8 = 1)
  const M: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = srcPts[i].x;
    const v = srcPts[i].y;
    const X = dstPts[i].x;
    const Y = dstPts[i].y;
    M.push([u, v, 1, 0, 0, 0, -u * X, -v * X, X]);
    M.push([0, 0, 0, u, v, 1, -u * Y, -v * Y, Y]);
  }

  // Forward elimination with partial pivoting
  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < 8; r++) {
      const val = Math.abs(M[r][col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-10) {
      throw new Error(
        'Degenerate targetQuad: corners are collinear or collapsed, so homography cannot be solved.'
      );
    }
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let c = col; c < 9; c++) {
      M[col][c] /= pivot;
    }

    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let c = col; c < 9; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  const h: HomographyMatrix = [
    M[0][8], M[1][8], M[2][8],
    M[3][8], M[4][8], M[5][8],
    M[6][8], M[7][8], 1,
  ];
  if (h.some((v) => !Number.isFinite(v))) {
    throw new Error('Homography solver produced non-finite values.');
  }
  return h;
}

export function applyHomographyPoint(H: HomographyMatrix, p: Point2D): Point2D {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  const safeW = Math.abs(w) < 1e-6 ? (w < 0 ? -1e-6 : 1e-6) : w;
  return {
    x: (H[0] * p.x + H[1] * p.y + H[2]) / safeW,
    y: (H[3] * p.x + H[4] * p.y + H[5]) / safeW,
  };
}

/**
 * Exact 2×2 Jacobian J_H(p) of projective homography H applied to tangent vector v.
 * Preserves exact C1/G1 tangent directions at every cubic Bézier anchor.
 */
function applyHomographyTangent(H: HomographyMatrix, p: Point2D, v: Point2D): Point2D {
  const nx = H[0] * p.x + H[1] * p.y + H[2];
  const ny = H[3] * p.x + H[4] * p.y + H[5];
  const d = H[6] * p.x + H[7] * p.y + H[8];
  const safeD = Math.abs(d) < 1e-6 ? (d < 0 ? -1e-6 : 1e-6) : d;
  const d2 = safeD * safeD;

  const dxdu = (H[0] * safeD - nx * H[6]) / d2;
  const dxdv = (H[1] * safeD - nx * H[7]) / d2;
  const dydu = (H[3] * safeD - ny * H[6]) / d2;
  const dydv = (H[4] * safeD - ny * H[7]) / d2;

  return {
    x: dxdu * v.x + dxdv * v.y,
    y: dydu * v.x + dydv * v.y,
  };
}

interface CubicPiece {
  p0: Point2D;
  c1: Point2D;
  c2: Point2D;
  p3: Point2D;
}

function evalCubic(piece: CubicPiece, t: number): Point2D {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * piece.p0.x + 3 * mt2 * t * piece.c1.x + 3 * mt * t2 * piece.c2.x + t2 * t * piece.p3.x,
    y: mt2 * mt * piece.p0.y + 3 * mt2 * t * piece.c1.y + 3 * mt * t2 * piece.c2.y + t2 * t * piece.p3.y,
  };
}

function splitCubicMid(piece: CubicPiece): [CubicPiece, CubicPiece] {
  const mid = (a: Point2D, b: Point2D): Point2D => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const m01 = mid(piece.p0, piece.c1);
  const m12 = mid(piece.c1, piece.c2);
  const m23 = mid(piece.c2, piece.p3);
  const m012 = mid(m01, m12);
  const m123 = mid(m12, m23);
  const m0123 = mid(m012, m123);
  return [
    { p0: piece.p0, c1: m01, c2: m012, p3: m0123 },
    { p0: m0123, c1: m123, c2: m23, p3: piece.p3 },
  ];
}

function isStraightCubic(piece: CubicPiece): boolean {
  const d1 = Math.hypot(piece.c1.x - piece.p0.x, piece.c1.y - piece.p0.y);
  const d2 = Math.hypot(piece.c2.x - piece.p3.x, piece.c2.y - piece.p3.y);
  return d1 < 1e-4 && d2 < 1e-4;
}

function projectCubicAdaptive(
  H: HomographyMatrix,
  src: CubicPiece,
  tolerancePx: number,
  depth: number,
  out: CubicPiece[],
  stats: { subdivisions: number }
): void {
  const q0 = applyHomographyPoint(H, src.p0);
  const q3 = applyHomographyPoint(H, src.p3);

  // Straight lines stay straight under projective homography (exact geometric invariance)
  if (isStraightCubic(src)) {
    out.push({ p0: q0, c1: q0, c2: q3, p3: q3 });
    return;
  }

  const hOut = { x: src.c1.x - src.p0.x, y: src.c1.y - src.p0.y };
  const hIn = { x: src.c2.x - src.p3.x, y: src.c2.y - src.p3.y };
  const projOut = applyHomographyTangent(H, src.p0, hOut);
  const projIn = applyHomographyTangent(H, src.p3, hIn);

  const approx: CubicPiece = {
    p0: q0,
    c1: { x: q0.x + projOut.x, y: q0.y + projOut.y },
    c2: { x: q3.x + projIn.x, y: q3.y + projIn.y },
    p3: q3,
  };

  if (depth < 6) {
    // Check projective error at t = 0.25, 0.5, 0.75
    let maxErr = 0;
    for (const t of [0.25, 0.5, 0.75]) {
      const truePt = applyHomographyPoint(H, evalCubic(src, t));
      const approxPt = evalCubic(approx, t);
      const err = Math.hypot(truePt.x - approxPt.x, truePt.y - approxPt.y);
      if (err > maxErr) maxErr = err;
    }
    if (maxErr > tolerancePx) {
      stats.subdivisions++;
      const [left, right] = splitCubicMid(src);
      projectCubicAdaptive(H, left, tolerancePx, depth + 1, out, stats);
      projectCubicAdaptive(H, right, tolerancePx, depth + 1, out, stats);
      return;
    }
  }

  out.push(approx);
}

function serializeSubpathPieces(pieces: CubicPiece[], closed: boolean): string {
  if (pieces.length === 0) return '';
  const cmds: string[] = [`M ${roundCoord(pieces[0].p0.x)} ${roundCoord(pieces[0].p0.y)}`];
  for (const piece of pieces) {
    if (isStraightCubic(piece)) {
      cmds.push(`L ${roundCoord(piece.p3.x)} ${roundCoord(piece.p3.y)}`);
    } else {
      cmds.push(
        `C ${roundCoord(piece.c1.x)} ${roundCoord(piece.c1.y)} ${roundCoord(piece.c2.x)} ${roundCoord(piece.c2.y)} ${roundCoord(piece.p3.x)} ${roundCoord(piece.p3.y)}`
      );
    }
  }
  if (closed) cmds.push('Z');
  return cmds.join(' ');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractPaperItemStyle(item: any, fallbackStyle?: GeometryStyleOptions): GeometryStyleOptions {
  const out: GeometryStyleOptions = { ...(fallbackStyle ?? {}) };
  try {
    if (!out.fill && item.fillColor) {
      const hex = typeof item.fillColor.toCSS === 'function' ? item.fillColor.toCSS(true) : null;
      if (hex) out.fill = hex;
    }
    if (item.fillColor === null && !out.fill && item.strokeColor) {
      out.fill = 'none';
    }
    if (!out.stroke && item.strokeColor) {
      const hex = typeof item.strokeColor.toCSS === 'function' ? item.strokeColor.toCSS(true) : null;
      if (hex) out.stroke = hex;
    }
    if (out.stroke && out.strokeWidth === undefined && Number.isFinite(item.strokeWidth) && item.strokeWidth > 0) {
      out.strokeWidth = item.strokeWidth;
    }
    let effectiveOpacity = Number.isFinite(item.opacity) ? item.opacity : 1;
    const hasFill = Boolean(out.fill && out.fill !== 'none');
    const hasStroke = Boolean(out.stroke && out.stroke !== 'none');
    if (
      hasFill &&
      !hasStroke &&
      item.fillColor &&
      Number.isFinite(item.fillColor.alpha) &&
      item.fillColor.alpha < 0.999
    ) {
      effectiveOpacity *= item.fillColor.alpha;
    } else if (
      hasStroke &&
      !hasFill &&
      item.strokeColor &&
      Number.isFinite(item.strokeColor.alpha) &&
      item.strokeColor.alpha < 0.999
    ) {
      effectiveOpacity *= item.strokeColor.alpha;
    }
    if (out.opacity === undefined && effectiveOpacity < 0.999) {
      out.opacity = Math.max(0, Math.min(1, effectiveOpacity));
    }
    if (item.className === 'CompoundPath' && (item.children?.length ?? 0) > 1) {
      out.fillRule = 'evenodd';
    }
  } catch {
    // Fallback cleanly to default style
  }
  return out;
}

export interface ProjectToQuadResult {
  svg: string;
  defsSvg?: string;
  paths: string[];
  homography: HomographyMatrix;
  bbox: GeometryBBox;
  subdivisionCount: number;
  pathCount: number;
}

export function runProjectToQuad(params: {
  input: GeometryPathInput;
  sourceRect: SourceRect;
  targetQuad: TargetQuad;
  subdivideTolerancePx?: number;
  style?: GeometryStyleOptions;
  defsSvg?: string;
  gradientIdPrefix?: string;
}): ProjectToQuadResult {
  const H = solveHomography(params.sourceRect, params.targetQuad);
  const tolerancePx = Math.max(0.25, Math.min(50, params.subdivideTolerancePx ?? 1.5));
  const rawPaintRefs = extractRawElementPaintRefs(params.input.svg);
  const defsPoolSvg = [params.defsSvg ?? '', extractInlineDefsSvg(params.input.svg)]
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const gradPrefix = sanitizeIdToken(params.gradientIdPrefix || 'pquad_grad');

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    if (items.length === 0) {
      throw new Error('No vector path geometry found in input to project.');
    }

    const stats = { subdivisions: 0 };
    const paths: string[] = [];
    const svgElements: string[] = [];
    const allPoints: Point2D[] = [];
    const defsOut: string[] = [];
    const gradCache = new Map<string, string>();
    const mapHomogPt = (p: { x: number; y: number }) => applyHomographyPoint(H, p);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const projectSinglePath = (p: any): string => {
      const pieces: CubicPiece[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const curves: any[] = p.curves ?? [];
      for (const curve of curves) {
        const srcPiece: CubicPiece = {
          p0: { x: curve.point1.x, y: curve.point1.y },
          c1: { x: curve.point1.x + curve.handle1.x, y: curve.point1.y + curve.handle1.y },
          c2: { x: curve.point2.x + curve.handle2.x, y: curve.point2.y + curve.handle2.y },
          p3: { x: curve.point2.x, y: curve.point2.y },
        };
        projectCubicAdaptive(H, srcPiece, tolerancePx, 0, pieces, stats);
      }
      for (const pc of pieces) {
        allPoints.push(pc.p0, pc.c1, pc.c2, pc.p3);
      }
      return serializeSubpathPieces(pieces, Boolean(p.closed));
    };

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const itemSourceBBox = rectToBBox(item.bounds);
      let d = '';
      let isCompound = false;
      if (item.className === 'CompoundPath') {
        const subDs: string[] = [];
        for (const child of item.children ?? []) {
          const subD = projectSinglePath(child);
          if (subD) subDs.push(subD);
        }
        d = subDs.join(' ');
        isCompound = subDs.length > 1;
      } else {
        d = projectSinglePath(item);
      }
      if (!d) continue;

      const itemStyle = extractPaperItemStyle(item, params.style);
      if (isCompound) itemStyle.fillRule = 'evenodd';

      // Preserve EPS-10-safe <linearGradient> / <radialGradient> url(#...) fills & strokes across homography
      const rawRef = rawPaintRefs[idx];
      if (defsPoolSvg && rawRef) {
        if (!params.style?.fill && rawRef.fill) {
          const fillUrl = rawRef.fill.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
          if (fillUrl?.[1]) {
            const newGradId = transformGradientForWarp({
              rawGradId: fillUrl[1],
              defsPoolSvg,
              shapeSourceBBox: itemSourceBBox,
              mapPoint: mapHomogPt,
              idPrefix: gradPrefix,
              gradCache,
              defsOut,
            });
            if (newGradId) itemStyle.fill = `url(#${newGradId})`;
          }
        }
        if (!params.style?.stroke && rawRef.stroke) {
          const strokeUrl = rawRef.stroke.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
          if (strokeUrl?.[1]) {
            const newGradId = transformGradientForWarp({
              rawGradId: strokeUrl[1],
              defsPoolSvg,
              shapeSourceBBox: itemSourceBBox,
              mapPoint: mapHomogPt,
              idPrefix: gradPrefix,
              gradCache,
              defsOut,
            });
            if (newGradId) itemStyle.stroke = `url(#${newGradId})`;
          }
        }
      }

      // Ensure open paths NEVER have solid fill (strict EPS-10 compliance)
      const isClosedPath = /[Zz]\s*$/.test(d);
      if (!isClosedPath) {
        if (!itemStyle.stroke) {
          itemStyle.stroke =
            itemStyle.fill && itemStyle.fill !== 'none' ? itemStyle.fill : '#F8FAFC';
          itemStyle.strokeWidth = itemStyle.strokeWidth ?? 2;
        }
        itemStyle.fill = 'none';
      }
      paths.push(d);
      svgElements.push(buildPathElement(d, itemStyle));
    }

    if (paths.length === 0) {
      throw new Error('Homography projection produced no drawable paths.');
    }

    return {
      svg: svgElements.join('\n'),
      ...(defsOut.length > 0 ? { defsSvg: defsOut.join('\n') } : {}),
      paths,
      homography: H.map((v) => Math.round(v * 1e8) / 1e8) as HomographyMatrix,
      bbox: computePointsBBox(allPoints),
      subdivisionCount: stats.subdivisions,
      pathCount: paths.length,
    };
  });
}

// =========================================================================
// 2. spline_path — Centripetal Catmull-Rom Pen-Tool Builder
// =========================================================================

/**
 * Generates exact cusp-free, loop-free centripetal Catmull-Rom cubic Bézier path `d`
 * with clean tangency breaks at `corner: true` vertices.
 */
export function buildCentripetalCatmullRomD(
  rawPoints: SplinePointInput[],
  closed = false,
  tension = 0.5
): { d: string; sampledBounds: GeometryBBox; segmentCount: number } {
  if (!rawPoints || rawPoints.length < 2) {
    throw new Error('spline_path requires at least 2 points.');
  }
  for (const pt of rawPoints) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      throw new Error('All spline_path points must have finite x and y coordinates.');
    }
  }

  // Deduplicate consecutive coincident points
  const pts: SplinePointInput[] = [rawPoints[0]];
  for (let i = 1; i < rawPoints.length; i++) {
    const prev = pts[pts.length - 1];
    const curr = rawPoints[i];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) >= 1e-3) {
      pts.push(curr);
    } else if (curr.corner) {
      prev.corner = true;
    }
  }
  // If closed and last point equals first point, drop redundant closing duplicate
  if (
    closed &&
    pts.length > 2 &&
    Math.hypot(pts[pts.length - 1].x - pts[0].x, pts[pts.length - 1].y - pts[0].y) < 1e-3
  ) {
    if (pts[pts.length - 1].corner) pts[0].corner = true;
    pts.pop();
  }

  if (pts.length < 2) {
    throw new Error('spline_path requires at least 2 distinct points.');
  }

  const clampedTension = Math.max(0, Math.min(1, tension));
  // tension = 0.5 -> scale = 1.0 (canonical centripetal Catmull-Rom), tension = 0 -> straight lines
  const tangentScale = clampedTension * 2;
  const n = pts.length;
  const segCount = closed ? n : n - 1;

  const getNeighborBefore = (idx: number): Point2D => {
    if (idx > 0) return pts[idx - 1];
    if (closed) return pts[n - 1];
    return { x: 2 * pts[0].x - pts[1].x, y: 2 * pts[0].y - pts[1].y };
  };

  const getNeighborAfter = (idx: number): Point2D => {
    if (idx < n - 1) return pts[idx + 1];
    if (closed) return pts[0];
    return { x: 2 * pts[n - 1].x - pts[n - 2].x, y: 2 * pts[n - 1].y - pts[n - 2].y };
  };

  const cmds: string[] = [`M ${roundCoord(pts[0].x)} ${roundCoord(pts[0].y)}`];
  const bboxSamples: Point2D[] = [{ x: pts[0].x, y: pts[0].y }];

  const alpha = 0.5; // Centripetal parameterization — mathematically guarantees zero cusps/loops
  const knotDelta = (a: Point2D, b: Point2D): number => {
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    return Math.max(1e-4, Math.pow(dist, alpha));
  };

  for (let i = 0; i < segCount; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];

    if (clampedTension < 1e-4 || (p1.corner && p2.corner)) {
      cmds.push(`L ${roundCoord(p2.x)} ${roundCoord(p2.y)}`);
      bboxSamples.push({ x: p2.x, y: p2.y });
      continue;
    }

    const p0 = p1.corner ? { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y } : getNeighborBefore(i);
    const p3 = p2.corner ? { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y } : getNeighborAfter((i + 1) % n);

    const t0 = 0;
    const t1 = t0 + knotDelta(p0, p1);
    const t2 = t1 + knotDelta(p1, p2);
    const t3 = t2 + knotDelta(p2, p3);

    const dt01 = t1 - t0;
    const dt12 = t2 - t1;
    const dt23 = t3 - t2;
    const dt02 = t2 - t0;
    const dt13 = t3 - t1;

    // Exact non-uniform centripetal Catmull-Rom tangents at p1 and p2
    let c1: Point2D;
    if (p1.corner) {
      c1 = { x: p1.x, y: p1.y };
    } else {
      const m1x =
        dt12 *
        ((p1.x - p0.x) / dt01 - (p2.x - p0.x) / dt02 + (p2.x - p1.x) / dt12);
      const m1y =
        dt12 *
        ((p1.y - p0.y) / dt01 - (p2.y - p0.y) / dt02 + (p2.y - p1.y) / dt12);
      c1 = {
        x: p1.x + (m1x / 3) * tangentScale,
        y: p1.y + (m1y / 3) * tangentScale,
      };
    }

    let c2: Point2D;
    if (p2.corner) {
      c2 = { x: p2.x, y: p2.y };
    } else {
      const m2x =
        dt12 *
        ((p2.x - p1.x) / dt12 - (p3.x - p1.x) / dt13 + (p3.x - p2.x) / dt23);
      const m2y =
        dt12 *
        ((p2.y - p1.y) / dt12 - (p3.y - p1.y) / dt13 + (p3.y - p2.y) / dt23);
      c2 = {
        x: p2.x - (m2x / 3) * tangentScale,
        y: p2.y - (m2y / 3) * tangentScale,
      };
    }

    cmds.push(
      `C ${roundCoord(c1.x)} ${roundCoord(c1.y)} ${roundCoord(c2.x)} ${roundCoord(c2.y)} ${roundCoord(p2.x)} ${roundCoord(p2.y)}`
    );
    const piece: CubicPiece = { p0: p1, c1, c2, p3: p2 };
    for (const u of [0.25, 0.5, 0.75, 1]) {
      bboxSamples.push(evalCubic(piece, u));
    }
  }

  if (closed) {
    cmds.push('Z');
  }

  return {
    d: cmds.join(' '),
    sampledBounds: computePointsBBox(bboxSamples),
    segmentCount: segCount,
  };
}

export interface SplinePathResult {
  d: string;
  svg: string;
  bbox: GeometryBBox;
  closed: boolean;
  expanded: boolean;
  tapered: boolean;
  segmentCount: number;
  anchorCount: number;
}

function countSvgPathAnchors(d: string): number {
  const matches = d.match(/[MLHVCSQTAmlhvcsqta]/g);
  return matches ? matches.length : 0;
}

/**
 * Builds a smooth closed variable-width (tapered) EPS-10 ribbon silhouette along a centerline path `d`.
 * Smoothly interpolates stroke thickness from `startWidth` at t=0 to `endWidth` at t=1.
 * Simplifies left & right rails independently via Paper.js `simplify(simplifyTolerancePx)` before
 * attaching start/end caps so anchor counts stay lean (~10–25 anchors) while caps stay crisp.
 */
function buildTaperedSplineRibbon(params: {
  centerD: string;
  startWidth: number;
  endWidth: number;
  cap: StrokeCapType;
  fill: string;
  opacity?: number;
  simplifyTolerancePx?: number;
}): { d: string; svg: string; bbox: GeometryBBox; anchorCount: number } {
  const wStart = Math.max(0.2, Math.min(2000, params.startWidth));
  const wEnd = Math.max(0.2, Math.min(2000, params.endWidth));
  const simplifyTolerance = Math.max(0, Math.min(20, params.simplifyTolerancePx ?? 0.75));

  return withPaperScope((scope) => {
    const center = new scope.Path(params.centerD);
    const totalLen = center.length;
    if (!Number.isFinite(totalLen) || totalLen < 0.5) {
      center.remove();
      throw new Error('Cannot taper a spline with zero length.');
    }

    const sampleCount = Math.max(24, Math.min(160, Math.ceil(totalLen / 8)));
    const leftPts: SplinePointInput[] = [];
    const rightPts: SplinePointInput[] = [];

    const getUnitTangent = (offset: number): Point2D => {
      const t = center.getTangentAt(offset);
      if (t && Number.isFinite(t.x) && Number.isFinite(t.y)) {
        const len = Math.hypot(t.x, t.y);
        if (len > 1e-6) return { x: t.x / len, y: t.y / len };
      }
      const dOff = Math.min(1, totalLen * 0.01);
      const a = center.getPointAt(Math.max(0, offset - dOff));
      const b = center.getPointAt(Math.min(totalLen, offset + dOff));
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      return { x: dx / len, y: dy / len };
    };

    for (let i = 0; i <= sampleCount; i++) {
      const u = i / sampleCount;
      const offset = Math.min(totalLen, u * totalLen);
      const pt = center.getPointAt(offset);
      const tan = getUnitTangent(offset);
      // Left normal in Y-down coordinates: (-tan.y, tan.x)
      const nx = -tan.y;
      const ny = tan.x;
      const hw = (wStart + (wEnd - wStart) * u) / 2;
      leftPts.push({ x: pt.x + nx * hw, y: pt.y + ny * hw });
      rightPts.push({ x: pt.x - nx * hw, y: pt.y - ny * hw });
    }

    const startPt = center.getPointAt(0);
    const endPt = center.getPointAt(totalLen);
    const startTan = getUnitTangent(0);
    const endTan = getUnitTangent(totalLen);
    center.remove();

    const simplifyRail = (railPts: SplinePointInput[]): string => {
      const rawSpline = buildCentripetalCatmullRomD(railPts, false, 0.5).d;
      if (simplifyTolerance <= 0) return rawSpline;
      try {
        const railPath = new scope.Path(rawSpline);
        railPath.simplify(simplifyTolerance);
        const simplifiedD = (railPath.pathData || '').trim();
        railPath.remove();
        return simplifiedD || rawSpline;
      } catch {
        return rawSpline;
      }
    };

    const leftRailD = simplifyRail(leftPts);
    const rightRailD = simplifyRail([...rightPts].reverse());

    const buildEndCapCmds = (
      fromPt: Point2D,
      toPt: Point2D,
      tipCenter: Point2D,
      outwardDir: Point2D,
      radius: number
    ): string[] => {
      if (radius < 0.6 || params.cap === 'butt') {
        return [`L ${roundCoord(toPt.x)} ${roundCoord(toPt.y)}`];
      }
      if (params.cap === 'square') {
        const extA = { x: fromPt.x + outwardDir.x * radius, y: fromPt.y + outwardDir.y * radius };
        const extB = { x: toPt.x + outwardDir.x * radius, y: toPt.y + outwardDir.y * radius };
        return [
          `L ${roundCoord(extA.x)} ${roundCoord(extA.y)}`,
          `L ${roundCoord(extB.x)} ${roundCoord(extB.y)}`,
          `L ${roundCoord(toPt.x)} ${roundCoord(toPt.y)}`,
        ];
      }
      // Smooth semicircular round cap via two cubic quarter-arcs
      const apex = { x: tipCenter.x + outwardDir.x * radius, y: tipCenter.y + outwardDir.y * radius };
      const k = ELLIPSE_KAPPA;
      const vFrom = { x: fromPt.x - tipCenter.x, y: fromPt.y - tipCenter.y };
      const vTo = { x: toPt.x - tipCenter.x, y: toPt.y - tipCenter.y };
      const c1 = { x: fromPt.x + outwardDir.x * radius * k, y: fromPt.y + outwardDir.y * radius * k };
      const c2 = { x: apex.x + vFrom.x * k, y: apex.y + vFrom.y * k };
      const c3 = { x: apex.x + vTo.x * k, y: apex.y + vTo.y * k };
      const c4 = { x: toPt.x + outwardDir.x * radius * k, y: toPt.y + outwardDir.y * radius * k };
      return [
        `C ${roundCoord(c1.x)} ${roundCoord(c1.y)} ${roundCoord(c2.x)} ${roundCoord(c2.y)} ${roundCoord(apex.x)} ${roundCoord(apex.y)}`,
        `C ${roundCoord(c3.x)} ${roundCoord(c3.y)} ${roundCoord(c4.x)} ${roundCoord(c4.y)} ${roundCoord(toPt.x)} ${roundCoord(toPt.y)}`,
      ];
    };

    const rawD = [
      `M ${roundCoord(leftPts[0].x)} ${roundCoord(leftPts[0].y)}`,
      stripLeadingMoveCmd(leftRailD),
      ...buildEndCapCmds(
        leftPts[leftPts.length - 1],
        rightPts[rightPts.length - 1],
        { x: endPt.x, y: endPt.y },
        endTan,
        wEnd / 2
      ),
      stripLeadingMoveCmd(rightRailD),
      ...buildEndCapCmds(
        rightPts[0],
        leftPts[0],
        { x: startPt.x, y: startPt.y },
        { x: -startTan.x, y: -startTan.y },
        wStart / 2
      ),
      'Z',
    ]
      .filter(Boolean)
      .join(' ');

    // Cleanly orient & compute accurate Paper.js bounds + anchor count
    let finalD = rawD;
    let bbox = computePointsBBox([...leftPts, ...rightPts]);
    let anchorCount = countSvgPathAnchors(rawD);
    try {
      const ribbonItem = new scope.Path(rawD);
      ribbonItem.closed = true;
      if (typeof ribbonItem.reorient === 'function') ribbonItem.reorient();
      bbox = rectToBBox(ribbonItem.bounds);
      const cleaned = (ribbonItem.pathData || '').trim();
      if (cleaned && /[Zz]\s*$/.test(cleaned)) {
        finalD = cleaned;
      }
      anchorCount = ribbonItem.segments?.length ?? countSvgPathAnchors(finalD);
      ribbonItem.remove();
    } catch {
      // Fallback safely to rawD
    }

    return {
      d: finalD,
      svg: buildPathElement(finalD, {
        fill: params.fill,
        opacity: params.opacity,
      }),
      bbox,
      anchorCount,
    };
  });
}

export function runSplinePath(params: {
  points: SplinePointInput[];
  closed?: boolean;
  tension?: number;
  strokeWidth?: number;
  startWidth?: number;
  endWidth?: number;
  expandToFilledShape?: boolean;
  simplifyTolerancePx?: number;
  cap?: StrokeCapType;
  join?: OffsetJoinType;
  fill?: string;
  stroke?: string;
  opacity?: number;
}): SplinePathResult {
  const closed = Boolean(params.closed);
  const tension = params.tension ?? 0.5;
  const { d, sampledBounds, segmentCount } = buildCentripetalCatmullRomD(
    params.points,
    closed,
    tension
  );

  if (params.expandToFilledShape) {
    const baseWidth = params.strokeWidth ?? 8;
    const hasTaper =
      (params.startWidth !== undefined || params.endWidth !== undefined) &&
      Math.abs((params.startWidth ?? baseWidth) - (params.endWidth ?? baseWidth)) >= 0.1;

    if (hasTaper) {
      const wStart = params.startWidth ?? baseWidth;
      const wEnd = params.endWidth ?? baseWidth;
      const tapered = buildTaperedSplineRibbon({
        centerD: d,
        startWidth: wStart,
        endWidth: wEnd,
        cap: params.cap ?? 'round',
        fill: params.fill ?? params.stroke ?? '#F8FAFC',
        opacity: params.opacity,
        simplifyTolerancePx: params.simplifyTolerancePx,
      });
      return {
        d: tapered.d,
        svg: tapered.svg,
        bbox: tapered.bbox,
        closed: true,
        expanded: true,
        tapered: true,
        segmentCount,
        anchorCount: tapered.anchorCount,
      };
    }

    const expanded = runExpandStroke({
      input: { d },
      strokeWidth: params.startWidth ?? params.endWidth ?? baseWidth,
      cap: params.cap ?? 'round',
      join: params.join ?? 'round',
      fill: params.fill ?? params.stroke ?? '#F8FAFC',
      opacity: params.opacity,
    });
    return {
      d: expanded.d,
      svg: expanded.svg,
      bbox: expanded.bbox,
      closed: true,
      expanded: true,
      tapered: false,
      segmentCount,
      anchorCount: countSvgPathAnchors(expanded.d),
    };
  }

  // EPS-10 rule: open paths MUST use fill="none" so they never trigger OPEN_FILLED_PATH
  const style: GeometryStyleOptions = closed
    ? {
        fill: params.fill ?? '#64748B',
        stroke: params.stroke,
        strokeWidth: params.strokeWidth,
        opacity: params.opacity,
      }
    : {
        fill: 'none',
        stroke: params.stroke ?? params.fill ?? '#F8FAFC',
        strokeWidth: params.strokeWidth ?? 4,
        opacity: params.opacity,
      };

  const extraAttrs: Record<string, string> = {};
  if (!closed && style.stroke) {
    if (params.cap) extraAttrs['stroke-linecap'] = params.cap;
    if (params.join) extraAttrs['stroke-linejoin'] = params.join;
  }

  return {
    d,
    svg: buildPathElement(d, style, extraAttrs),
    bbox: sampledBounds,
    closed,
    expanded: false,
    tapered: false,
    segmentCount,
    anchorCount: countSvgPathAnchors(d),
  };
}

// =========================================================================
// 3. revolve_profile — 3D Revolve for Cylindrical & Domed Objects
// =========================================================================

export type RevolveMaterial = 'glass' | 'brass' | 'wood' | 'ceramic';

export interface RevolveProfileStation {
  y: number;
  r: number;
  crease?: boolean;
}

interface MaterialGradientStop {
  offset: number;
  color: string;
  opacity?: number;
}

interface MaterialGradientSpec {
  bodyStops: MaterialGradientStop[];
  rimStops: MaterialGradientStop[];
  cavityColor: string;
  cavityOpacity: number;
  specularColor: string;
  specularOpacity: number;
  secondarySpecularOpacity: number;
  rimRingColor: string;
  rimRingOpacity: number;
}

const MATERIAL_SPECS: Record<RevolveMaterial, MaterialGradientSpec> = {
  ceramic: {
    bodyStops: [
      { offset: 0, color: '#CBD5E1' },
      { offset: 22, color: '#F8FAFC' },
      { offset: 48, color: '#E2E8F0' },
      { offset: 76, color: '#94A3B8' },
      { offset: 100, color: '#64748B' },
    ],
    rimStops: [
      { offset: 0, color: '#64748B' },
      { offset: 60, color: '#94A3B8' },
      { offset: 100, color: '#CBD5E1' },
    ],
    cavityColor: '#475569',
    cavityOpacity: 0.52,
    specularColor: '#FFFFFF',
    specularOpacity: 0.42,
    secondarySpecularOpacity: 0,
    rimRingColor: '#FFFFFF',
    rimRingOpacity: 0.28,
  },
  glass: {
    // Pro Microstock zero-opacity-mask glass: flat solid translucent body + rim colors
    // paired with 100% opaque *_Screen Fresnel rim & specular highlights (ZERO stop-opacity < 1).
    bodyStops: [
      { offset: 0, color: '#94A3B8' },
      { offset: 48, color: '#E2E8F0' },
      { offset: 100, color: '#64748B' },
    ],
    rimStops: [
      { offset: 0, color: '#CBD5E1' },
      { offset: 100, color: '#F8FAFC' },
    ],
    cavityColor: '#475569',
    cavityOpacity: 0.24,
    specularColor: '#FFFFFF',
    specularOpacity: 0.68,
    secondarySpecularOpacity: 0.44,
    rimRingColor: '#F8FAFC',
    rimRingOpacity: 0.42,
  },
  brass: {
    bodyStops: [
      { offset: 0, color: '#92400E' },
      { offset: 20, color: '#FEF08A' },
      { offset: 42, color: '#D97706' },
      { offset: 74, color: '#78350F' },
      { offset: 92, color: '#F59E0B' },
      { offset: 100, color: '#451A03' },
    ],
    rimStops: [
      { offset: 0, color: '#451A03' },
      { offset: 55, color: '#92400E' },
      { offset: 100, color: '#FDE68A' },
    ],
    cavityColor: '#3B1602',
    cavityOpacity: 0.56,
    specularColor: '#FEF9C3',
    specularOpacity: 0.72,
    secondarySpecularOpacity: 0.42,
    rimRingColor: '#FEF08A',
    rimRingOpacity: 0.5,
  },
  wood: {
    bodyStops: [
      { offset: 0, color: '#78350F' },
      { offset: 24, color: '#B45309' },
      { offset: 52, color: '#92400E' },
      { offset: 80, color: '#5C2D0C' },
      { offset: 100, color: '#3E1C06' },
    ],
    rimStops: [
      { offset: 0, color: '#3E1C06' },
      { offset: 60, color: '#78350F' },
      { offset: 100, color: '#A16207' },
    ],
    cavityColor: '#2E1404',
    cavityOpacity: 0.56,
    specularColor: '#FDE68A',
    specularOpacity: 0.22,
    secondarySpecularOpacity: 0,
    rimRingColor: '#D97706',
    rimRingOpacity: 0.3,
  },
};

function deriveMaterialSpecFromBaseColor(
  material: RevolveMaterial,
  baseColor: string,
  resolvedMood?: ResolvedLightingMood | null
): MaterialGradientSpec {
  const baseSpec = MATERIAL_SPECS[material];
  if (resolvedMood) {
    const temp = buildTemperatureCylindricalPalette({
      baseColor,
      material,
      mood: resolvedMood,
    });
    return {
      bodyStops: temp.bodyStops,
      rimStops: temp.rimStops,
      cavityColor: temp.cavityColor,
      cavityOpacity: baseSpec.cavityOpacity,
      specularColor: temp.specularColor,
      specularOpacity: baseSpec.specularOpacity,
      secondarySpecularOpacity: baseSpec.secondarySpecularOpacity,
      rimRingColor: temp.rimRingColor,
      rimRingOpacity: baseSpec.rimRingOpacity,
    };
  }
  if (material === 'glass') {
    return {
      bodyStops: [
        { offset: 0, color: tintHex(baseColor, -0.18) },
        { offset: 48, color: tintHex(baseColor, 0.34) },
        { offset: 100, color: tintHex(baseColor, -0.3) },
      ],
      rimStops: [
        { offset: 0, color: tintHex(baseColor, 0.18) },
        { offset: 100, color: tintHex(baseColor, 0.62) },
      ],
      cavityColor: tintHex(baseColor, -0.52),
      cavityOpacity: 0.24,
      specularColor: tintHex(baseColor, 0.88),
      specularOpacity: baseSpec.specularOpacity,
      secondarySpecularOpacity: baseSpec.secondarySpecularOpacity,
      rimRingColor: tintHex(baseColor, 0.65),
      rimRingOpacity: baseSpec.rimRingOpacity,
    };
  }

  if (material === 'brass') {
    return {
      bodyStops: [
        { offset: 0, color: tintHex(baseColor, -0.28) },
        { offset: 20, color: tintHex(baseColor, 0.62) },
        { offset: 42, color: baseColor },
        { offset: 74, color: tintHex(baseColor, -0.45) },
        { offset: 92, color: tintHex(baseColor, 0.18) },
        { offset: 100, color: tintHex(baseColor, -0.62) },
      ],
      rimStops: [
        { offset: 0, color: tintHex(baseColor, -0.58) },
        { offset: 55, color: tintHex(baseColor, -0.22) },
        { offset: 100, color: tintHex(baseColor, 0.48) },
      ],
      cavityColor: tintHex(baseColor, -0.65),
      cavityOpacity: baseSpec.cavityOpacity,
      specularColor: tintHex(baseColor, 0.82),
      specularOpacity: baseSpec.specularOpacity,
      secondarySpecularOpacity: baseSpec.secondarySpecularOpacity,
      rimRingColor: tintHex(baseColor, 0.52),
      rimRingOpacity: baseSpec.rimRingOpacity,
    };
  }

  if (material === 'wood') {
    return {
      bodyStops: [
        { offset: 0, color: tintHex(baseColor, -0.18) },
        { offset: 24, color: tintHex(baseColor, 0.24) },
        { offset: 52, color: baseColor },
        { offset: 80, color: tintHex(baseColor, -0.34) },
        { offset: 100, color: tintHex(baseColor, -0.52) },
      ],
      rimStops: [
        { offset: 0, color: tintHex(baseColor, -0.5) },
        { offset: 60, color: tintHex(baseColor, -0.18) },
        { offset: 100, color: tintHex(baseColor, 0.26) },
      ],
      cavityColor: tintHex(baseColor, -0.6),
      cavityOpacity: baseSpec.cavityOpacity,
      specularColor: tintHex(baseColor, 0.58),
      specularOpacity: baseSpec.specularOpacity,
      secondarySpecularOpacity: baseSpec.secondarySpecularOpacity,
      rimRingColor: tintHex(baseColor, 0.3),
      rimRingOpacity: baseSpec.rimRingOpacity,
    };
  }

  // ceramic
  return {
    bodyStops: [
      { offset: 0, color: tintHex(baseColor, -0.18) },
      { offset: 22, color: tintHex(baseColor, 0.42) },
      { offset: 48, color: baseColor },
      { offset: 76, color: tintHex(baseColor, -0.35) },
      { offset: 100, color: tintHex(baseColor, -0.52) },
    ],
    rimStops: [
      { offset: 0, color: tintHex(baseColor, -0.48) },
      { offset: 58, color: tintHex(baseColor, -0.16) },
      { offset: 100, color: tintHex(baseColor, 0.36) },
    ],
    cavityColor: tintHex(baseColor, -0.58),
    cavityOpacity: baseSpec.cavityOpacity,
    specularColor: tintHex(baseColor, 0.85),
    specularOpacity: baseSpec.specularOpacity,
    secondarySpecularOpacity: baseSpec.secondarySpecularOpacity,
    rimRingColor: tintHex(baseColor, 0.48),
    rimRingOpacity: baseSpec.rimRingOpacity,
  };
}

const ELLIPSE_KAPPA = 0.5522847498;

/**
 * Builds a closed cubic Bézier ellipse `<path d>` centered at (cx, cy) with radii (rx, ry).
 */
function buildClosedEllipseD(cx: number, cy: number, rx: number, ry: number): string {
  const kx = rx * ELLIPSE_KAPPA;
  const ky = ry * ELLIPSE_KAPPA;
  return [
    `M ${roundCoord(cx + rx)} ${roundCoord(cy)}`,
    `C ${roundCoord(cx + rx)} ${roundCoord(cy + ky)} ${roundCoord(cx + kx)} ${roundCoord(cy + ry)} ${roundCoord(cx)} ${roundCoord(cy + ry)}`,
    `C ${roundCoord(cx - kx)} ${roundCoord(cy + ry)} ${roundCoord(cx - rx)} ${roundCoord(cy + ky)} ${roundCoord(cx - rx)} ${roundCoord(cy)}`,
    `C ${roundCoord(cx - rx)} ${roundCoord(cy - ky)} ${roundCoord(cx - kx)} ${roundCoord(cy - ry)} ${roundCoord(cx)} ${roundCoord(cy - ry)}`,
    `C ${roundCoord(cx + kx)} ${roundCoord(cy - ry)} ${roundCoord(cx + rx)} ${roundCoord(cy - ky)} ${roundCoord(cx + rx)} ${roundCoord(cy)}`,
    'Z',
  ].join(' ');
}

/**
 * Appends a smooth cubic Bézier front-half elliptical arc from right (cx+rx, cy) through bottom (cx, cy+ry) to left (cx-rx, cy).
 */
function buildFrontHalfEllipseArcCmds(cx: number, cy: number, rx: number, ry: number, rightToLeft: boolean): string[] {
  if (rx < 0.2) {
    return [`L ${roundCoord(cx)} ${roundCoord(cy)}`];
  }
  const kx = rx * ELLIPSE_KAPPA;
  const ky = ry * ELLIPSE_KAPPA;
  if (rightToLeft) {
    return [
      `C ${roundCoord(cx + rx)} ${roundCoord(cy + ky)} ${roundCoord(cx + kx)} ${roundCoord(cy + ry)} ${roundCoord(cx)} ${roundCoord(cy + ry)}`,
      `C ${roundCoord(cx - kx)} ${roundCoord(cy + ry)} ${roundCoord(cx - rx)} ${roundCoord(cy + ky)} ${roundCoord(cx - rx)} ${roundCoord(cy)}`,
    ];
  }
  return [
    `C ${roundCoord(cx - rx)} ${roundCoord(cy + ky)} ${roundCoord(cx - kx)} ${roundCoord(cy + ry)} ${roundCoord(cx)} ${roundCoord(cy + ry)}`,
    `C ${roundCoord(cx + kx)} ${roundCoord(cy + ry)} ${roundCoord(cx + rx)} ${roundCoord(cy + ky)} ${roundCoord(cx + rx)} ${roundCoord(cy)}`,
  ];
}

function buildBackHalfEllipseArcCmds(cx: number, cy: number, rx: number, ry: number): string[] {
  if (rx < 0.2) {
    return [`L ${roundCoord(cx)} ${roundCoord(cy)}`];
  }
  const kx = rx * ELLIPSE_KAPPA;
  const ky = ry * ELLIPSE_KAPPA;
  return [
    `C ${roundCoord(cx - rx)} ${roundCoord(cy - ky)} ${roundCoord(cx - kx)} ${roundCoord(cy - ry)} ${roundCoord(cx)} ${roundCoord(cy - ry)}`,
    `C ${roundCoord(cx + kx)} ${roundCoord(cy - ry)} ${roundCoord(cx + rx)} ${roundCoord(cy - ky)} ${roundCoord(cx + rx)} ${roundCoord(cy)}`,
  ];
}

/**
 * Strips the leading `M x y` from an open spline `d` string so it can be chained seamlessly into a closed silhouette.
 */
function stripLeadingMoveCmd(d: string): string {
  return d.replace(/^M\s+[-+]?[\d.]+\s+[-+]?[\d.]+\s*/i, '').trim();
}

/**
 * Monotonic Fritsch-Carlson cubic Hermite builder for revolved lathe side profiles `r(y)`.
 * Eliminates vertical overshoot and sharp protruding corner "ears" when the top steps inward (`r_top < r_below`).
 */
function buildMonotonicRevolveSideCmds(
  stations: Array<{ screenY: number; r: number; crease: boolean }>,
  cx: number,
  sideSign: 1 | -1,
  reverseOrder: boolean
): string[] {
  const n = stations.length;
  // Compute secant slopes s[i] = dr/dy between station i and i+1
  const secants: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dy = stations[i + 1].screenY - stations[i].screenY;
    if (dy <= 1e-3) {
      secants.push(0);
    } else {
      secants.push((stations[i + 1].r - stations[i].r) / dy);
    }
  }

  // Compute Fritsch-Carlson monotonic radial slopes m[i] = dr/dy at each station
  const slopes: number[] = new Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    if (stations[i].crease) {
      slopes[i] = 0;
      continue;
    }
    const sPrev = secants[i - 1];
    const sNext = secants[i];
    if (sPrev * sNext <= 0) {
      // Local extremum (waist/belly/shoulder): strictly vertical tangent prevents lateral ear bulge
      slopes[i] = 0;
    } else {
      // Weighted harmonic mean guarantees monotonicity without overshoot
      const dyPrev = Math.max(1e-3, stations[i].screenY - stations[i - 1].screenY);
      const dyNext = Math.max(1e-3, stations[i + 1].screenY - stations[i].screenY);
      const w1 = 2 * dyNext + dyPrev;
      const w2 = dyNext + 2 * dyPrev;
      slopes[i] = (w1 + w2) / (w1 / sPrev + w2 / sNext);
    }
  }

  // Endpoint slopes:
  // When top steps inward (stations[0].r < stations[1].r), gently ease slope toward vertical
  // so the silhouette meets the top elliptical rim smoothly without sharp protruding corner "ears".
  if (n >= 2) {
    const topStepsInward = stations[0].r < stations[1].r - 0.5;
    if (stations[0].crease) {
      slopes[0] = secants[0];
    } else if (topStepsInward) {
      slopes[0] = Math.min(secants[0] * 1.4, Math.max(0, secants[0] * 0.45));
    } else {
      slopes[0] = secants[0];
    }

    slopes[n - 1] = stations[n - 1].crease ? secants[n - 2] : secants[n - 2] * 0.85;
  }

  interface SideSeg {
    p0: Point2D;
    c1: Point2D;
    c2: Point2D;
    p3: Point2D;
    straight: boolean;
  }

  const segs: SideSeg[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = stations[i];
    const b = stations[i + 1];
    const dy = b.screenY - a.screenY;
    const p0: Point2D = { x: cx + sideSign * a.r, y: a.screenY };
    const p3: Point2D = { x: cx + sideSign * b.r, y: b.screenY };

    if (dy <= 0.25 || (a.crease && b.crease)) {
      segs.push({ p0, c1: p0, c2: p3, p3, straight: true });
      continue;
    }

    const minR = Math.min(a.r, b.r);
    const maxR = Math.max(a.r, b.r);
    const clampR = (val: number) => Math.max(minR, Math.min(maxR, val));

    const mA = a.crease ? secants[i] : slopes[i];
    const mB = b.crease ? secants[i] : slopes[i + 1];

    const r1 = clampR(a.r + (mA * dy) / 3);
    const r2 = clampR(b.r - (mB * dy) / 3);
    const y1 = a.screenY + dy / 3;
    const y2 = b.screenY - dy / 3;

    segs.push({
      p0,
      c1: { x: cx + sideSign * r1, y: y1 },
      c2: { x: cx + sideSign * r2, y: y2 },
      p3,
      straight: false,
    });
  }

  const cmds: string[] = [];
  if (!reverseOrder) {
    for (const seg of segs) {
      if (seg.straight) {
        cmds.push(`L ${roundCoord(seg.p3.x)} ${roundCoord(seg.p3.y)}`);
      } else {
        cmds.push(
          `C ${roundCoord(seg.c1.x)} ${roundCoord(seg.c1.y)} ${roundCoord(seg.c2.x)} ${roundCoord(seg.c2.y)} ${roundCoord(seg.p3.x)} ${roundCoord(seg.p3.y)}`
        );
      }
    }
  } else {
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i];
      if (seg.straight) {
        cmds.push(`L ${roundCoord(seg.p0.x)} ${roundCoord(seg.p0.y)}`);
      } else {
        cmds.push(
          `C ${roundCoord(seg.c2.x)} ${roundCoord(seg.c2.y)} ${roundCoord(seg.c1.x)} ${roundCoord(seg.c1.y)} ${roundCoord(seg.p0.x)} ${roundCoord(seg.p0.y)}`
        );
      }
    }
  }

  return cmds;
}

export interface RevolveRimSandwich {
  openingClipPathD: string;
  frontRimLipD: string;
  frontRimLipSvg: string;
}

export interface RevolveMaterialBand {
  yStart: number;
  yEnd: number;
  material?: RevolveMaterial;
  baseColor: string;
  seamShadow?: boolean;
}

export interface RevolveProfileResult {
  svg: string;
  defsSvg: string;
  gradientIds: {
    body: string;
    rim: string;
    specular: string;
  };
  bbox: GeometryBBox;
  stationCount: number;
  highlightCount: number;
  rimRingCount: number;
  rimSandwich?: RevolveRimSandwich;
}

export function runRevolveProfile(params: {
  cx: number;
  baseY: number;
  pitchDeg?: number;
  profile: RevolveProfileStation[];
  material?: RevolveMaterial;
  lightSide?: 'left' | 'right';
  highlightInsetRatio?: number;
  baseColor?: string;
  backdropColor?: string;
  emitRimRings?: boolean;
  gradientIdPrefix?: string;
  materialBands?: RevolveMaterialBand[];
  lightingMood?: LightingMoodInput;
}): RevolveProfileResult {
  if (!Number.isFinite(params.cx) || !Number.isFinite(params.baseY)) {
    throw new Error('revolve_profile requires finite cx and baseY coordinates.');
  }
  if (!params.profile || params.profile.length < 2) {
    throw new Error('revolve_profile requires at least 2 profile stations.');
  }

  for (const st of params.profile) {
    if (!Number.isFinite(st.y) || !Number.isFinite(st.r) || st.r < 0) {
      throw new Error('All profile stations must have finite y and non-negative r.');
    }
  }

  const pitchDeg = Math.max(0, Math.min(75, params.pitchDeg ?? 14));
  const sinPitch = Math.sin((pitchDeg * Math.PI) / 180);
  const material: RevolveMaterial = params.material ?? 'ceramic';
  const lightSide: 'left' | 'right' = params.lightSide ?? 'left';
  const highlightInsetRatio = Math.max(0.04, Math.min(0.45, params.highlightInsetRatio ?? 0.14));

  // Detect whether caller supplied negative SVG upward offsets (all y <= 0, some < 0)
  // vs positive height-above-baseY values (standard: y = 0 at base, y = H at top).
  const allNonPositive = params.profile.every((p) => p.y <= 0) && params.profile.some((p) => p.y < 0);

  // Convert to world screenY and sort TOP (smallest screenY) -> BOTTOM (largest screenY)
  const rawStations = params.profile
    .map((p) => ({
      screenY: allNonPositive ? params.baseY + p.y : params.baseY - p.y,
      r: p.r,
      crease: Boolean(p.crease),
    }))
    .sort((a, b) => a.screenY - b.screenY);

  // Deduplicate stations with identical screenY & r (preserving explicit crease flag)
  const stations: Array<{ screenY: number; r: number; crease: boolean }> = [rawStations[0]];
  for (let i = 1; i < rawStations.length; i++) {
    const prev = stations[stations.length - 1];
    const curr = rawStations[i];
    if (Math.abs(curr.screenY - prev.screenY) > 0.05 || Math.abs(curr.r - prev.r) > 0.05) {
      stations.push(curr);
    } else if (curr.crease) {
      prev.crease = true;
    }
  }

  if (stations.length < 2) {
    throw new Error('revolve_profile requires at least 2 distinct vertical stations.');
  }
  const maxR = Math.max(...stations.map((s) => s.r));
  if (maxR <= 0.1) {
    throw new Error('revolve_profile requires at least one station with positive radius r > 0.');
  }

  const cx = params.cx;
  const topSt = stations[0];
  const botSt = stations[stations.length - 1];
  const topRy = topSt.r * sinPitch;
  const botRy = botSt.r * sinPitch;

  // Build monotonic, ear-free right edge (top -> bottom) and left edge (bottom -> top)
  const rightSideCmds = buildMonotonicRevolveSideCmds(stations, cx, 1, false);
  const leftSideCmds = buildMonotonicRevolveSideCmds(stations, cx, -1, true);

  const bodyCmds: string[] = [
    `M ${roundCoord(cx + topSt.r)} ${roundCoord(topSt.screenY)}`,
    ...rightSideCmds,
    ...buildFrontHalfEllipseArcCmds(cx, botSt.screenY, botSt.r, botRy, true),
    ...leftSideCmds,
    ...buildBackHalfEllipseArcCmds(cx, topSt.screenY, topSt.r, topRy),
    'Z',
  ];
  const bodyD = bodyCmds.filter(Boolean).join(' ');

  // Deterministic unique gradient IDs
  const basePrefix = sanitizeIdToken(
    params.gradientIdPrefix ||
      `rev_${material}_${Math.round(cx)}_${Math.round(params.baseY)}_${Math.round(maxR)}`
  );
  const bodyGradId = `${basePrefix}_body_grad`;
  const rimGradId = `${basePrefix}_rim_grad`;
  const specGradId = `${basePrefix}_spec_grad`;

  // Derive ALL body, rim, cavity, and highlight stops mathematically from baseColor and optional lightingMood
  const resolvedMood = resolveLightingMood(params.lightingMood);
  const defaultMaterialBaseHex: Record<RevolveMaterial, string> = {
    ceramic: '#E2E8F0',
    glass: '#94A3B8',
    brass: '#D97706',
    wood: '#92400E',
  };
  const spec: MaterialGradientSpec =
    params.baseColor && parseHexColor(params.baseColor)
      ? deriveMaterialSpecFromBaseColor(material, params.baseColor, resolvedMood)
      : resolvedMood
        ? deriveMaterialSpecFromBaseColor(material, defaultMaterialBaseHex[material], resolvedMood)
        : MATERIAL_SPECS[material];

  const orientedBodyStops =
    lightSide === 'left'
      ? spec.bodyStops
      : [...spec.bodyStops]
          .map((s) => ({ ...s, offset: 100 - s.offset }))
          .sort((a, b) => a.offset - b.offset);

  const orientedRimStops =
    lightSide === 'left'
      ? spec.rimStops
      : [...spec.rimStops]
          .map((s) => ({ ...s, offset: 100 - s.offset }))
          .sort((a, b) => a.offset - b.offset);

  const blendOpaqueHex = (fgHex: string, alpha: number, bgHex: string): string => {
    const fg = parseHexColor(fgHex);
    const bg = parseHexColor(bgHex);
    if (!fg || !bg) return fgHex;
    const a = Math.max(0, Math.min(1, alpha));
    const ch = (v: number) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
    return `#${ch(fg.r * a + bg.r * (1 - a))}${ch(fg.g * a + bg.g * (1 - a))}${ch(fg.b * a + bg.b * (1 - a))}`;
  };

  const serializeStops = (stops: MaterialGradientStop[]) =>
    stops
      .map(
        (s) =>
          `<stop offset="${roundCoord(s.offset)}%" stop-color="${escapeXmlAttr(s.color)}" />`
      )
      .join('');

  const isGlass = material === 'glass';
  const backdropHex =
    params.backdropColor && parseHexColor(params.backdropColor)
      ? params.backdropColor
      : '#E8EEF5';
  const glassBodyRawHex = spec.bodyStops[1]?.color ?? spec.bodyStops[0]?.color ?? '#E2E8F0';
  const glassRimRawHex = spec.rimStops[spec.rimStops.length - 1]?.color ?? '#F8FAFC';
  // 100% Opaque EPS-10 glass tones pre-blended cleanly over backdropHex
  const glassBodyFillHex = blendOpaqueHex(glassBodyRawHex, 0.34, backdropHex);
  const glassBodyEdgeHex = blendOpaqueHex(glassBodyRawHex, 0.54, backdropHex);
  const glassRimFillHex = blendOpaqueHex(glassRimRawHex, 0.56, backdropHex);

  const surfaceRefHex = isGlass
    ? glassBodyFillHex
    : (spec.bodyStops[1]?.color ?? spec.bodyStops[0]?.color ?? '#94A3B8');
  const rimRefHex = isGlass
    ? glassRimFillHex
    : (spec.rimStops[Math.floor(spec.rimStops.length / 2)]?.color ?? surfaceRefHex);

  // 100% Opaque EPS-10 specular & Fresnel gradients blended cleanly into the vessel body tone
  const specPeakHex = blendOpaqueHex(spec.specularColor, Math.min(0.95, spec.specularOpacity), surfaceRefHex);
  const specMidHex = blendOpaqueHex(spec.specularColor, Math.min(0.85, spec.specularOpacity * 0.65), surfaceRefHex);
  const specEdgeHex = blendOpaqueHex(spec.specularColor, Math.min(0.3, spec.specularOpacity * 0.2), surfaceRefHex);
  const fresnelGradId = `${basePrefix}_fresnel_grad`;
  const fresnelPeakHex = blendOpaqueHex(spec.specularColor, 0.68, glassBodyEdgeHex);
  const fresnelMidHex = blendOpaqueHex(spec.specularColor, 0.45, glassBodyEdgeHex);

  const defsParts: string[] = [];
  if (isGlass) {
    defsParts.push(
      `<linearGradient id="${bodyGradId}" x1="0%" y1="0%" x2="100%" y2="0%">` +
        `<stop offset="0%" stop-color="${glassBodyEdgeHex}" />` +
        `<stop offset="28%" stop-color="${glassBodyFillHex}" />` +
        `<stop offset="72%" stop-color="${glassBodyFillHex}" />` +
        `<stop offset="100%" stop-color="${glassBodyEdgeHex}" />` +
        `</linearGradient>`,
      `<linearGradient id="${rimGradId}" x1="0%" y1="0%" x2="100%" y2="0%">` +
        `<stop offset="0%" stop-color="${glassRimFillHex}" />` +
        `<stop offset="50%" stop-color="${blendOpaqueHex('#FFFFFF', 0.68, backdropHex)}" />` +
        `<stop offset="100%" stop-color="${glassRimFillHex}" />` +
        `</linearGradient>`
    );
  } else {
    defsParts.push(
      `<linearGradient id="${bodyGradId}" x1="0%" y1="0%" x2="100%" y2="0%">${serializeStops(orientedBodyStops)}</linearGradient>`,
      `<linearGradient id="${rimGradId}" x1="0%" y1="0%" x2="100%" y2="0%">${serializeStops(orientedRimStops)}</linearGradient>`
    );
  }
  defsParts.push(
    `<linearGradient id="${specGradId}" x1="0%" y1="0%" x2="0%" y2="100%">` +
      `<stop offset="0%" stop-color="${specEdgeHex}" />` +
      `<stop offset="28%" stop-color="${specPeakHex}" />` +
      `<stop offset="76%" stop-color="${specMidHex}" />` +
      `<stop offset="100%" stop-color="${specEdgeHex}" />` +
      `</linearGradient>`
  );
  if (isGlass) {
    defsParts.push(
      `<linearGradient id="${fresnelGradId}" x1="0%" y1="0%" x2="0%" y2="100%">` +
        `<stop offset="0%" stop-color="${glassBodyEdgeHex}" />` +
        `<stop offset="22%" stop-color="${fresnelPeakHex}" />` +
        `<stop offset="78%" stop-color="${fresnelMidHex}" />` +
        `<stop offset="100%" stop-color="${glassBodyEdgeHex}" />` +
        `</linearGradient>`
    );
  }
  const svgParts: string[] = [];
  svgParts.push(`<path d="${bodyD}" fill="url(#${bodyGradId})" data-vm-part="revolve-body" />`);

  const totalHeight = Math.max(1, botSt.screenY - topSt.screenY);

  // Sample interpolated profile radius at any world screenY
  const sampleRadiusAtY = (targetY: number): number => {
    for (let i = 0; i < stations.length - 1; i++) {
      const a = stations[i];
      const b = stations[i + 1];
      if (targetY >= a.screenY && targetY <= b.screenY) {
        const span = Math.max(1e-4, b.screenY - a.screenY);
        const t = (targetY - a.screenY) / span;
        return a.r + (b.r - a.r) * t;
      }
    }
    return targetY <= topSt.screenY ? topSt.r : botSt.r;
  };

  // Optional multi-material cylindrical bands clipped strictly inside the continuous revolve-body silhouette.
  // Rendered right above revolve-body and strictly UNDER the unified *_Highlight_Screen specular strip.
  if (params.materialBands && params.materialBands.length > 0) {
    const bandElements: string[] = [];
    const bandHalfW = Math.max(maxR * 1.18, maxR + 10);
    const creaseH = Math.max(1.5, Math.min(4.5, totalHeight * 0.01));

    const buildBandSeamCreaseD = (y: number, rx: number, ry: number): string => {
      const topY = y - creaseH * 0.35;
      const botY = y + creaseH * 0.65;
      const seamRx = Math.max(1, rx);
      return [
        `M ${roundCoord(cx - bandHalfW)} ${roundCoord(topY)}`,
        `L ${roundCoord(cx - seamRx)} ${roundCoord(topY)}`,
        ...buildFrontHalfEllipseArcCmds(cx, topY, seamRx, ry, false),
        `L ${roundCoord(cx + bandHalfW)} ${roundCoord(topY)}`,
        `L ${roundCoord(cx + bandHalfW)} ${roundCoord(botY)}`,
        `L ${roundCoord(cx + seamRx)} ${roundCoord(botY)}`,
        ...buildFrontHalfEllipseArcCmds(cx, botY, seamRx, ry, true),
        `L ${roundCoord(cx - bandHalfW)} ${roundCoord(botY)}`,
        'Z',
      ].join(' ');
    };

    for (let bIdx = 0; bIdx < params.materialBands.length; bIdx++) {
      const band = params.materialBands[bIdx];
      if (!Number.isFinite(band.yStart) || !Number.isFinite(band.yEnd)) continue;

      const rawScreenA = allNonPositive ? params.baseY + band.yStart : params.baseY - band.yStart;
      const rawScreenB = allNonPositive ? params.baseY + band.yEnd : params.baseY - band.yEnd;
      const topBandY = Math.min(rawScreenA, rawScreenB);
      const botBandY = Math.max(rawScreenA, rawScreenB);
      if (botBandY - topBandY <= 0.1) continue;

      const rTop = Math.max(1, sampleRadiusAtY(topBandY));
      const rBot = Math.max(1, sampleRadiusAtY(botBandY));
      const ryTop = rTop * sinPitch;
      const ryBot = rBot * sinPitch;

      let bandLocalMaxR = Math.max(rTop, rBot, 1);
      for (const st of stations) {
        if (st.screenY >= topBandY && st.screenY <= botBandY && st.r > bandLocalMaxR) {
          bandLocalMaxR = st.r;
        }
      }

      const bandMat: RevolveMaterial = band.material ?? material;
      const bandSpec: MaterialGradientSpec =
        band.baseColor && parseHexColor(band.baseColor)
          ? deriveMaterialSpecFromBaseColor(bandMat, band.baseColor, resolvedMood)
          : resolvedMood
            ? deriveMaterialSpecFromBaseColor(bandMat, defaultMaterialBaseHex[bandMat], resolvedMood)
            : MATERIAL_SPECS[bandMat];

      const orientedBandStops =
        lightSide === 'left'
          ? bandSpec.bodyStops
          : [...bandSpec.bodyStops]
              .map((s) => ({ ...s, offset: 100 - s.offset }))
              .sort((a, b) => a.offset - b.offset);

      const bandGradId = `${basePrefix}_band_${bIdx}_grad`;
      defsParts.push(
        `<linearGradient id="${bandGradId}" gradientUnits="userSpaceOnUse" x1="${roundCoord(cx - bandLocalMaxR)}" y1="${roundCoord(topBandY)}" x2="${roundCoord(cx + bandLocalMaxR)}" y2="${roundCoord(topBandY)}">${serializeStops(orientedBandStops)}</linearGradient>`
      );

      const reachesTop = topBandY <= topSt.screenY + 0.5;
      const reachesBottom = botBandY >= botSt.screenY - 0.5;
      const topCapEdgeY = topSt.screenY - topRy - 2;
      const botCapEdgeY = botSt.screenY + botRy + 2;

      const bandCmds: string[] = [];
      if (reachesTop) {
        bandCmds.push(
          `M ${roundCoord(cx - bandHalfW)} ${roundCoord(topCapEdgeY)}`,
          `L ${roundCoord(cx + bandHalfW)} ${roundCoord(topCapEdgeY)}`
        );
      } else {
        bandCmds.push(
          `M ${roundCoord(cx - bandHalfW)} ${roundCoord(topBandY)}`,
          `L ${roundCoord(cx - rTop)} ${roundCoord(topBandY)}`,
          ...buildFrontHalfEllipseArcCmds(cx, topBandY, rTop, ryTop, false),
          `L ${roundCoord(cx + bandHalfW)} ${roundCoord(topBandY)}`
        );
      }

      if (reachesBottom) {
        bandCmds.push(
          `L ${roundCoord(cx + bandHalfW)} ${roundCoord(botCapEdgeY)}`,
          `L ${roundCoord(cx - bandHalfW)} ${roundCoord(botCapEdgeY)}`,
          'Z'
        );
      } else {
        bandCmds.push(
          `L ${roundCoord(cx + bandHalfW)} ${roundCoord(botBandY)}`,
          `L ${roundCoord(cx + rBot)} ${roundCoord(botBandY)}`,
          ...buildFrontHalfEllipseArcCmds(cx, botBandY, rBot, ryBot, true),
          `L ${roundCoord(cx - bandHalfW)} ${roundCoord(botBandY)}`,
          'Z'
        );
      }

      const bandD = bandCmds.filter(Boolean).join(' ');
      bandElements.push(
        `<path d="${bandD}" fill="url(#${bandGradId})" data-vm-part="revolve-material-band" />`
      );

      if (band.seamShadow !== false) {
        const bandMidHex = bandSpec.bodyStops[1]?.color ?? bandSpec.bodyStops[0]?.color ?? surfaceRefHex;
        const seamDarkRawHex =
          band.baseColor && parseHexColor(band.baseColor)
            ? tintHex(band.baseColor, -0.72)
            : '#181412';
        const seamOpaqueHex = blendOpaqueHex(seamDarkRawHex, 0.35, bandMidHex);
        if (!reachesTop && topBandY > topSt.screenY + 0.5 && topBandY < botSt.screenY - 0.5) {
          const topSeamD = buildBandSeamCreaseD(topBandY, rTop, ryTop);
          bandElements.push(
            `<path d="${topSeamD}" fill="${escapeXmlAttr(seamOpaqueHex)}" data-vm-part="revolve-band-seam" />`
          );
        }
        if (!reachesBottom && botBandY > topSt.screenY + 0.5 && botBandY < botSt.screenY - 0.5) {
          const botSeamD = buildBandSeamCreaseD(botBandY, rBot, ryBot);
          bandElements.push(
            `<path d="${botSeamD}" fill="${escapeXmlAttr(seamOpaqueHex)}" data-vm-part="revolve-band-seam" />`
          );
        }
      }
    }

    if (bandElements.length > 0) {
      // Strict EPS-10 Zero-<clipPath> Policy: mathematically intersect every material band and seam crease
      // against the exact revolve-body silhouette using Paper.js so bands sit 100% flush with ZERO <clipPath>.
      const clippedBandElements: string[] = [];
      withPaperScope((scope) => {
        const bodyPaper = new scope.Path({ pathData: bodyD, insert: false });
        if (!bodyPaper.closed && bodyPaper.segments.length >= 3) bodyPaper.closed = true;
        if (typeof bodyPaper.reorient === 'function') bodyPaper.reorient();
        try {
          for (const rawEl of bandElements) {
            const dMatch = rawEl.match(/\bd="([^"]+)"/);
            if (!dMatch) continue;
            const rawBandD = dMatch[1];
            const bandPaper = new scope.Path({ pathData: rawBandD, insert: false });
            try {
              const clipped = clipPaperItemToBoundary(scope, bandPaper, bodyPaper, {
                isClosedFilled: true,
              });
              if (clipped && clipped.d) {
                const updatedEl = rawEl.replace(
                  /\bd="[^"]+"/,
                  `d="${escapeXmlAttr(clipped.d)}"${clipped.isCompound ? ' fill-rule="evenodd"' : ''}`
                );
                clippedBandElements.push(updatedEl);
              }
            } finally {
              bandPaper.remove?.();
            }
          }
        } finally {
          bodyPaper.remove?.();
        }
      });

      if (clippedBandElements.length > 0) {
        svgParts.push(
          `<g data-vm-part="revolve-material-bands">\n${clippedBandElements.join('\n')}\n</g>`
        );
      }
    }
  }

  const defsSvg = defsParts.join('\n');

  // Opt-in rim rings ONLY when a profile station explicitly marks `crease: true` OR caller passes `emitRimRings: true`
  let rimRingCount = 0;
  for (let i = 1; i < stations.length - 1; i++) {
    const prev = stations[i - 1];
    const curr = stations[i];
    const next = stations[i + 1];
    const dr1 = curr.r - prev.r;
    const dr2 = next.r - curr.r;
    const isInflection = curr.r > 4 && (dr1 * dr2 <= 0 || Math.abs(dr2 - dr1) > maxR * 0.14);
    const shouldEmitRing = curr.r > 4 && (curr.crease || (params.emitRimRings === true && isInflection));
    if (!shouldEmitRing) continue;

    // Clamped strictly inside silhouette by 0.96 so ring never overhangs body edges
    const ringRx = curr.r * 0.96;
    const ringRy = ringRx * sinPitch;
    const bandHalfH = Math.max(1.5, Math.min(5, (botSt.screenY - topSt.screenY) * 0.012));
    const ringD = [
      `M ${roundCoord(cx + ringRx)} ${roundCoord(curr.screenY - bandHalfH * 0.4)}`,
      ...buildFrontHalfEllipseArcCmds(cx, curr.screenY - bandHalfH * 0.4, ringRx, ringRy, true),
      `L ${roundCoord(cx - ringRx)} ${roundCoord(curr.screenY + bandHalfH * 0.6)}`,
      ...buildFrontHalfEllipseArcCmds(cx, curr.screenY + bandHalfH * 0.6, ringRx, ringRy, false),
      'Z',
    ].join(' ');
    const opaqueRimRingHex = blendOpaqueHex(spec.rimRingColor, spec.rimRingOpacity, surfaceRefHex);
    svgParts.push(
      `<path d="${ringD}" fill="${escapeXmlAttr(opaqueRimRingHex)}" data-vm-part="revolve-rim-ring" />`
    );
    rimRingCount++;
  }

  // Mathematically clamped internal specular highlight strips
  // Radial factor `insetScale = 1 - highlightInsetRatio` strictly guarantees |x - cx| < r(y) at every station!
  const insetScale = 1 - highlightInsetRatio;
  const yPad = Math.max(2, totalHeight * 0.06);

  const buildClampedHighlightStrip = (
    innerFrac: number,
    outerFrac: number,
    sideOverride?: 'left' | 'right'
  ): string | null => {
    const startY = topSt.screenY + yPad;
    const endY = botSt.screenY - yPad;
    if (endY <= startY + 2) return null;

    const sampleYs: number[] = [startY];
    for (const s of stations) {
      if (s.screenY > startY + 2 && s.screenY < endY - 2) {
        sampleYs.push(s.screenY);
      }
    }
    sampleYs.push(endY);

    const activeSide = sideOverride ?? lightSide;
    const sign = activeSide === 'left' ? -1 : 1;
    const fInner = Math.min(innerFrac, outerFrac) * insetScale;
    const fOuter = Math.max(innerFrac, outerFrac) * insetScale;

    const edgeA: SplinePointInput[] = [];
    const edgeB: SplinePointInput[] = [];
    for (const y of sampleYs) {
      const r = sampleRadiusAtY(y);
      if (r < 2) continue;
      // Add subtle elliptical Y-curvature along front surface for 3D realism
      const xOuter = cx + sign * r * fOuter;
      const xInner = cx + sign * r * fInner;
      const zOuter = Math.sqrt(Math.max(0, 1 - fOuter * fOuter));
      const zInner = Math.sqrt(Math.max(0, 1 - fInner * fInner));
      const yOuter = y + r * sinPitch * zOuter * 0.35;
      const yInner = y + r * sinPitch * zInner * 0.35;
      edgeA.push({ x: xOuter, y: yOuter });
      edgeB.push({ x: xInner, y: yInner });
    }
    if (edgeA.length < 2) return null;

    const downSpline = buildCentripetalCatmullRomD(edgeA, false, 0.45);
    const upSpline = buildCentripetalCatmullRomD([...edgeB].reverse(), false, 0.45);

    return [
      `M ${roundCoord(edgeA[0].x)} ${roundCoord(edgeA[0].y)}`,
      stripLeadingMoveCmd(downSpline.d),
      `L ${roundCoord(edgeB[edgeB.length - 1].x)} ${roundCoord(edgeB[edgeB.length - 1].y)}`,
      stripLeadingMoveCmd(upSpline.d),
      'Z',
    ].join(' ');
  };

  let highlightCount = 0;
  if (isGlass) {
    // Crisp 100% opaque Fresnel rim sheen along both glass edges (zero blend modes, zero opacity)
    const fresnelLitD = buildClampedHighlightStrip(0.76, 0.96, lightSide);
    if (fresnelLitD) {
      svgParts.push(
        `<path id="${basePrefix}_FresnelLit" d="${fresnelLitD}" fill="url(#${fresnelGradId})" data-vm-part="revolve-rim-highlight" />`
      );
      highlightCount++;
    }
    const counterSide: 'left' | 'right' = lightSide === 'left' ? 'right' : 'left';
    const fresnelCounterD = buildClampedHighlightStrip(0.78, 0.96, counterSide);
    if (fresnelCounterD) {
      svgParts.push(
        `<path id="${basePrefix}_FresnelRim" d="${fresnelCounterD}" fill="url(#${fresnelGradId})" data-vm-part="revolve-rim-highlight" />`
      );
      highlightCount++;
    }
  }

  const primarySpecD = buildClampedHighlightStrip(0.28, 0.56);
  if (primarySpecD) {
    svgParts.push(
      `<path id="${basePrefix}_Highlight" d="${primarySpecD}" fill="url(#${specGradId})" data-vm-part="revolve-highlight" />`
    );
    highlightCount++;
  }

  if (spec.secondarySpecularOpacity > 0) {
    const secondarySpecD = buildClampedHighlightStrip(0.62, 0.74);
    if (secondarySpecD) {
      const secondaryOpaqueHex = blendOpaqueHex(
        spec.specularColor,
        spec.secondarySpecularOpacity,
        surfaceRefHex
      );
      svgParts.push(
        `<path d="${secondarySpecD}" fill="${escapeXmlAttr(secondaryOpaqueHex)}" data-vm-part="revolve-rim-highlight" />`
      );
      highlightCount++;
    }
  }

  // Top opening / cap ellipse (rendered on top when top radius > 1.5px)
  if (topSt.r > 1.5 && topRy > 0.5) {
    const outerRimD = buildClosedEllipseD(cx, topSt.screenY, topSt.r, topRy);
    svgParts.push(
      `<path d="${outerRimD}" fill="url(#${rimGradId})" data-vm-part="revolve-top-cap" />`
    );
    // Subtle inner cavity rim derived cleanly from baseColor / material spec (100% opaque)
    const innerLipRx = topSt.r * 0.88;
    const innerLipRy = topRy * 0.84;
    if (innerLipRx > 2 && innerLipRy > 1) {
      const innerRimD = buildClosedEllipseD(cx, topSt.screenY + topRy * 0.04, innerLipRx, innerLipRy);
      const opaqueCavityHex = blendOpaqueHex(spec.cavityColor, spec.cavityOpacity, rimRefHex);
      svgParts.push(
        `<path d="${innerRimD}" fill="${escapeXmlAttr(opaqueCavityHex)}" data-vm-part="revolve-cavity" />`
      );
    }
  }

  // Optional read-only rim-sandwich metadata whenever top station is open (r > 0) and pitched (pitchDeg > 0).
  // Uses the exact same ellipse coordinates as revolve-top-cap and revolve-cavity with zero pixel offset.
  let rimSandwich: RevolveRimSandwich | undefined;
  if (topSt.r > 0 && pitchDeg > 0) {
    const outerRx = topSt.r;
    const outerRy = topRy;
    const innerLipRx = topSt.r * 0.88;
    const innerLipRy = topRy * 0.84;
    const innerLipCy = topSt.screenY + topRy * 0.04;

    // 1. Front half-rim crescent: left outer edge -> outer-front arc -> right outer edge ->
    //    right inner cavity edge -> inner-front cavity arc -> left inner cavity edge -> Z
    const frontRimLipD = [
      `M ${roundCoord(cx - outerRx)} ${roundCoord(topSt.screenY)}`,
      ...buildFrontHalfEllipseArcCmds(cx, topSt.screenY, outerRx, outerRy, false),
      `L ${roundCoord(cx + innerLipRx)} ${roundCoord(innerLipCy)}`,
      ...buildFrontHalfEllipseArcCmds(cx, innerLipCy, innerLipRx, innerLipRy, true),
      'Z',
    ].join(' ');

    const frontRimLipSvg = `<path d="${frontRimLipD}" fill="url(#${rimGradId})" data-vm-part="revolve-front-rim-lip" />`;

    // 2. Opening clip path: covers vertical space above the rim down to and bounded by the inner-front cavity arc,
    //    widening cleanly above the rim plane so splayed stems/foliage/brushes aren't chopped laterally
    //    while interior portions below the rim plane never bleed past the front lip.
    const verticalSpan = Math.max(totalHeight * 2.5, maxR * 4, 200);
    const horizontalSpread = Math.max(outerRx * 3, maxR * 2.5, totalHeight * 1.2);
    const clipTopY =
      topSt.screenY > 1
        ? Math.max(0, topSt.screenY - verticalSpan)
        : topSt.screenY - verticalSpan;
    const clipLeftX =
      cx - innerLipRx > 1
        ? Math.min(cx - innerLipRx, Math.max(0, cx - horizontalSpread))
        : cx - horizontalSpread;
    const clipRightX = Math.max(cx + innerLipRx, cx + horizontalSpread);

    const openingClipPathD = [
      `M ${roundCoord(clipLeftX)} ${roundCoord(clipTopY)}`,
      `L ${roundCoord(clipRightX)} ${roundCoord(clipTopY)}`,
      `L ${roundCoord(clipRightX)} ${roundCoord(innerLipCy)}`,
      `L ${roundCoord(cx + innerLipRx)} ${roundCoord(innerLipCy)}`,
      ...buildFrontHalfEllipseArcCmds(cx, innerLipCy, innerLipRx, innerLipRy, true),
      `L ${roundCoord(clipLeftX)} ${roundCoord(innerLipCy)}`,
      'Z',
    ].join(' ');

    rimSandwich = {
      openingClipPathD,
      frontRimLipD,
      frontRimLipSvg,
    };
  }

  const bbox: GeometryBBox = {
    x: roundCoord(cx - maxR),
    y: roundCoord(topSt.screenY - topRy),
    width: roundCoord(maxR * 2),
    height: roundCoord((botSt.screenY + botRy) - (topSt.screenY - topRy)),
  };

  return {
    svg: svgParts.join('\n'),
    defsSvg,
    gradientIds: {
      body: bodyGradId,
      rim: rimGradId,
      specular: specGradId,
    },
    bbox,
    stationCount: stations.length,
    highlightCount,
    rimRingCount,
    ...(rimSandwich ? { rimSandwich } : {}),
  };
}

// =========================================================================
// 4. extrude_path — 2.5D Extrude & Bevel for Rigid Forms
// =========================================================================

export interface ExtrudePalette {
  front: string;
  sideLit: string;
  sideDark: string;
  bevelHighlight?: string;
}

export interface ExtrudePathResult {
  svg: string;
  frontD: string;
  backD: string;
  sideWallCount: number;
  hasBevel: boolean;
  bevelFacetCount: number;
  bbox: GeometryBBox;
}

function signedAreaYDown(ring: Point2D[]): number {
  let area2 = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 / 2;
}

export function runExtrudePath(params: {
  input: GeometryPathInput;
  vector: { dx: number; dy: number };
  bevelPx?: number;
  lightAngleDeg?: number;
  palette: ExtrudePalette;
}): ExtrudePathResult {
  const { dx, dy } = params.vector;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    throw new Error('extrude_path vector dx and dy must be finite numbers.');
  }
  if (Math.hypot(dx, dy) < 0.25) {
    throw new Error('extrude_path vector must have non-zero magnitude (>= 0.25px).');
  }

  const bevelPx = Math.max(0, Math.min(200, params.bevelPx ?? 0));
  const lightAngleDeg = params.lightAngleDeg ?? -35;
  const lightRad = (lightAngleDeg * Math.PI) / 180;
  const lx = Math.cos(lightRad);
  const ly = Math.sin(lightRad);

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    const frontItem = unitePathItems(scope, items, true);
    const frontD = (frontItem.pathData || '').trim();
    if (!frontD) {
      throw new Error('extrude_path could not extract valid closed geometry from input.');
    }

    const frontIsCompound =
      frontItem.className === 'CompoundPath' && (frontItem.children?.length ?? 0) > 1;

    // Cloned back face shifted by (dx, dy)
    const backItem = frontItem.clone({ insert: false });
    backItem.translate(new scope.Point(dx, dy));
    const backD = (backItem.pathData || '').trim();

    // Extract polygonal sub-rings by flattening curves adaptively for smooth extruded side walls
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extractSubPaths = (item: any): any[] =>
      item.className === 'CompoundPath' ? item.children ?? [] : [item];

    const subPaths = extractSubPaths(frontItem);
    const sideWalls: Array<{ d: string; fill: string; depthOrder: number }> = [];

    // Determine largest area ring (outer silhouette) vs inner holes
    const ringsWithArea: Array<{ pts: Point2D[]; absArea: number; isHole: boolean }> = [];
    for (const sp of subPaths) {
      const flat = sp.clone({ insert: false });
      flat.closed = true;
      // Only flatten if curves exist; keeps straight polygons razor-clean with exact corners
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hasCurves = (flat.curves ?? []).some((c: any) => !c.isStraight());
      if (hasCurves) {
        flat.flatten(2.5);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pts: Point2D[] = (flat.segments ?? []).map((seg: any) => ({
        x: seg.point.x,
        y: seg.point.y,
      }));
      flat.remove();
      if (pts.length < 3) continue;
      const area = signedAreaYDown(pts);
      ringsWithArea.push({ pts, absArea: Math.abs(area), isHole: false });
    }

    // Mark smaller nested rings as holes only if compound path has multiple rings
    if (ringsWithArea.length > 1) {
      const maxArea = Math.max(...ringsWithArea.map((r) => r.absArea));
      for (const r of ringsWithArea) {
        if (r.absArea < maxArea * 0.999) {
          r.isHole = true;
        }
      }
    }

    // Store oriented rings so both side walls AND directional bevel facets share exact outward normals
    const orientedRings: Array<{ pts: Point2D[]; isHole: boolean }> = [];

    for (const ring of ringsWithArea) {
      // Normalize winding in Y-down SVG coordinates:
      // Outer silhouette -> CW (signedArea > 0) so outward normal is (dy_e, -dx_e).
      // Inner hole -> CCW (signedArea < 0) so normal pointing INTO the hole is (dy_e, -dx_e).
      const area = signedAreaYDown(ring.pts);
      const pts =
        (!ring.isHole && area < 0) || (ring.isHole && area > 0)
          ? [...ring.pts].reverse()
          : ring.pts;
      orientedRings.push({ pts, isHole: ring.isHole });

      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const len = Math.hypot(ex, ey);
        if (len < 0.1) continue;

        // Outward unit normal in SVG Y-down coords for CW outer / CCW hole
        const nx = ey / len;
        const ny = -ex / len;

        // Side wall is visible when facing toward the extrusion vector V = (dx, dy)
        const visibility = nx * dx + ny * dy;
        if (visibility <= 1e-3) continue;

        const litFactor = (nx * lx + ny * ly + 1) / 2;
        const fill = lerpHexColor(params.palette.sideDark, params.palette.sideLit, litFactor);
        const quadD = [
          `M ${roundCoord(a.x)} ${roundCoord(a.y)}`,
          `L ${roundCoord(b.x)} ${roundCoord(b.y)}`,
          `L ${roundCoord(b.x + dx)} ${roundCoord(b.y + dy)}`,
          `L ${roundCoord(a.x + dx)} ${roundCoord(a.y + dy)}`,
          'Z',
        ].join(' ');

        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        // Painter's depth along extrusion direction (further back drawn first)
        const depthOrder = -(midX * dx + midY * dy);
        sideWalls.push({ d: quadD, fill, depthOrder });
      }
    }

    sideWalls.sort((a, b) => a.depthOrder - b.depthOrder);

    const svgParts: string[] = [];
    // 1. Back cap silhouette behind side walls prevents hairline anti-aliasing gaps
    svgParts.push(
      buildPathElement(
        backD,
        {
          fill: params.palette.sideDark,
          ...(frontIsCompound ? { fillRule: 'evenodd' } : {}),
        },
        { 'data-vm-part': 'extrude-back' }
      )
    );

    // 2. Visible shaded side-wall facets
    for (const wall of sideWalls) {
      svgParts.push(
        buildPathElement(wall.d, { fill: wall.fill }, { 'data-vm-part': 'extrude-side' })
      );
    }

    // 3. Crisp front face
    svgParts.push(
      buildPathElement(
        frontD,
        {
          fill: params.palette.front,
          ...(frontIsCompound ? { fillRule: 'evenodd' } : {}),
        },
        { 'data-vm-part': 'extrude-front' }
      )
    );

    // 4. Optional directionally shaded inner chamfer/bevel facets using `lightAngleDeg`
    let hasBevel = false;
    let bevelFacetCount = 0;
    if (bevelPx > 0.25) {
      try {
        const inset = PaperOffset.offset(frontItem, -bevelPx, {
          join: 'miter',
          limit: 6,
          insert: false,
        });
        const insetD = inset ? (inset.pathData || '').trim() : '';
        if (inset && insetD && inset.bounds && (inset.bounds.width > 0.5 || inset.bounds.height > 0.5)) {
          const bevelRing = frontItem.subtract(inset, { insert: false });
          inset.remove();
          if (bevelRing) {
            if (typeof bevelRing.reorient === 'function') bevelRing.reorient();
            const bevelLitColor =
              params.palette.bevelHighlight ??
              (parseHexColor(params.palette.sideLit)
                ? tintHex(params.palette.sideLit, 0.38)
                : '#FFFFFF');
            const bevelDarkColor = parseHexColor(params.palette.sideDark)
              ? tintHex(params.palette.sideDark, -0.1)
              : params.palette.sideDark;

            for (const ring of orientedRings) {
              const pts = ring.pts;
              const m = pts.length;
              if (m < 3) continue;

              // Precompute outward unit normals for every edge
              const edgeNormals: Point2D[] = [];
              for (let i = 0; i < m; i++) {
                const a = pts[i];
                const b = pts[(i + 1) % m];
                const len = Math.max(1e-6, Math.hypot(b.x - a.x, b.y - a.y));
                edgeNormals.push({ x: (b.y - a.y) / len, y: -(b.x - a.x) / len });
              }

              // Compute clean mitered inward bevel vertices for each ring vertex
              const insetPts: Point2D[] = [];
              for (let i = 0; i < m; i++) {
                const nPrev = edgeNormals[(i - 1 + m) % m];
                const nCurr = edgeNormals[i];
                const inPrevX = -nPrev.x;
                const inPrevY = -nPrev.y;
                const inCurrX = -nCurr.x;
                const inCurrY = -nCurr.y;
                const bx = inPrevX + inCurrX;
                const by = inPrevY + inCurrY;
                const bLen = Math.hypot(bx, by);
                if (bLen < 1e-4) {
                  insetPts.push({
                    x: pts[i].x + inCurrX * bevelPx,
                    y: pts[i].y + inCurrY * bevelPx,
                  });
                } else {
                  const ux = bx / bLen;
                  const uy = by / bLen;
                  const cosHalf = Math.max(0.4, ux * inCurrX + uy * inCurrY);
                  const miterDist = Math.min(bevelPx * 2.4, bevelPx / cosHalf);
                  insetPts.push({
                    x: pts[i].x + ux * miterDist,
                    y: pts[i].y + uy * miterDist,
                  });
                }
              }

              // Emit one directionally shaded bevel facet per edge, clipped cleanly to bevelRing
              for (let i = 0; i < m; i++) {
                const a = pts[i];
                const b = pts[(i + 1) % m];
                const aIn = insetPts[i];
                const bIn = insetPts[(i + 1) % m];
                if (Math.hypot(b.x - a.x, b.y - a.y) < 0.25) continue;

                const norm = edgeNormals[i];
                // Directionally shade each bevel slope against lightAngleDeg (matching side walls)
                const litFactor = (norm.x * lx + norm.y * ly + 1) / 2;
                const facetFill = lerpHexColor(bevelDarkColor, bevelLitColor, litFactor);

                const rawQuad = new scope.Path({
                  segments: [
                    [a.x, a.y],
                    [b.x, b.y],
                    [bIn.x, bIn.y],
                    [aIn.x, aIn.y],
                  ],
                  closed: true,
                  insert: false,
                });

                let facetD = '';
                try {
                  const clipped = rawQuad.intersect(bevelRing, { insert: false });
                  if (clipped) {
                    if (typeof clipped.reorient === 'function') clipped.reorient();
                    facetD = (clipped.pathData || '').trim();
                    clipped.remove();
                  }
                } catch {
                  facetD = (rawQuad.pathData || '').trim();
                }
                rawQuad.remove();

                if (facetD) {
                  svgParts.push(
                    buildPathElement(
                      facetD,
                      {
                        fill: facetFill,
                      },
                      { 'data-vm-part': 'extrude-bevel' }
                    )
                  );
                  bevelFacetCount++;
                  hasBevel = true;
                }
              }
            }

            bevelRing.remove();
          }
        } else if (inset && typeof inset.remove === 'function') {
          inset.remove();
        }
      } catch {
        // Gracefully skip bevel if shape is narrower than 2 * bevelPx
      }
    }

    const totalBBox = unionBBoxes([rectToBBox(frontItem.bounds), rectToBBox(backItem.bounds)]);
    frontItem.remove();
    backItem.remove();

    return {
      svg: svgParts.join('\n'),
      frontD,
      backD,
      sideWallCount: sideWalls.length,
      hasBevel,
      bevelFacetCount,
      bbox: totalBBox,
    };
  });
}
