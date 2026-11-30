import { createRequire } from 'node:module';
import {
  buildPathElement,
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
    if (out.opacity === undefined && Number.isFinite(item.opacity) && item.opacity < 0.999) {
      out.opacity = item.opacity;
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
}): ProjectToQuadResult {
  const H = solveHomography(params.sourceRect, params.targetQuad);
  const tolerancePx = Math.max(0.25, Math.min(50, params.subdivideTolerancePx ?? 1.5));

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    if (items.length === 0) {
      throw new Error('No vector path geometry found in input to project.');
    }

    const stats = { subdivisions: 0 };
    const paths: string[] = [];
    const svgElements: string[] = [];
    const allPoints: Point2D[] = [];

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

    for (const item of items) {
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
  segmentCount: number;
}

export function runSplinePath(params: {
  points: SplinePointInput[];
  closed?: boolean;
  tension?: number;
  strokeWidth?: number;
  expandToFilledShape?: boolean;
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
    const strokeWidth = params.strokeWidth ?? 8;
    const expanded = runExpandStroke({
      input: { d },
      strokeWidth,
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
      segmentCount,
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
    segmentCount,
  };
}

// =========================================================================
// 3. revolve_profile — 3D Revolve for Cylindrical & Domed Objects
// =========================================================================

export type RevolveMaterial = 'glass' | 'brass' | 'wood' | 'ceramic';

export interface RevolveProfileStation {
  y: number;
  r: number;
}

interface MaterialGradientSpec {
  bodyStops: Array<{ offset: number; color: string; opacity?: number }>;
  rimStops: Array<{ offset: number; color: string }>;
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
    specularColor: '#FFFFFF',
    specularOpacity: 0.42,
    secondarySpecularOpacity: 0,
    rimRingColor: '#FFFFFF',
    rimRingOpacity: 0.28,
  },
  glass: {
    bodyStops: [
      { offset: 0, color: '#7DD3FC', opacity: 0.55 },
      { offset: 18, color: '#E0F2FE', opacity: 0.38 },
      { offset: 50, color: '#BAE6FD', opacity: 0.24 },
      { offset: 82, color: '#38BDF8', opacity: 0.44 },
      { offset: 100, color: '#0284C7', opacity: 0.62 },
    ],
    rimStops: [
      { offset: 0, color: '#0369A1' },
      { offset: 50, color: '#7DD3FC' },
      { offset: 100, color: '#E0F2FE' },
    ],
    specularColor: '#FFFFFF',
    specularOpacity: 0.65,
    secondarySpecularOpacity: 0.45,
    rimRingColor: '#E0F2FE',
    rimRingOpacity: 0.48,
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
    specularColor: '#FDE68A',
    specularOpacity: 0.22,
    secondarySpecularOpacity: 0,
    rimRingColor: '#D97706',
    rimRingOpacity: 0.3,
  },
};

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
  gradientIdPrefix?: string;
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
    }))
    .sort((a, b) => a.screenY - b.screenY);

  // Deduplicate stations with identical screenY & r
  const stations: Array<{ screenY: number; r: number }> = [rawStations[0]];
  for (let i = 1; i < rawStations.length; i++) {
    const prev = stations[stations.length - 1];
    const curr = rawStations[i];
    if (Math.abs(curr.screenY - prev.screenY) > 0.05 || Math.abs(curr.r - prev.r) > 0.05) {
      stations.push(curr);
    }
  }

  if (stations.length < 2) {
    throw new Error('revolve_profile requires at least 2 distinct vertical stations.');
  }
  const maxR = Math.max(...stations.map((s) => s.r));
  if (maxR <= 0.1) {
    throw new Error('revolve_profile requires at least one station with positive radius r > 0.');
  }

  // Detect sharp radius transitions so shoulder/neck joints remain crisp
  const isCornerStation = (idx: number): boolean => {
    if (idx === 0 || idx === stations.length - 1) return true;
    const prev = stations[idx - 1];
    const curr = stations[idx];
    const next = stations[idx + 1];
    const dy1 = Math.max(0.5, curr.screenY - prev.screenY);
    const dy2 = Math.max(0.5, next.screenY - curr.screenY);
    const s1 = (curr.r - prev.r) / dy1;
    const s2 = (next.r - curr.r) / dy2;
    return Math.abs(s2 - s1) > 1.25;
  };

  const cx = params.cx;
  const topSt = stations[0];
  const botSt = stations[stations.length - 1];
  const topRy = topSt.r * sinPitch;
  const botRy = botSt.r * sinPitch;

  // Build smooth right edge (top -> bottom) and left edge (bottom -> top)
  const rightPts: SplinePointInput[] = stations.map((s, idx) => ({
    x: cx + s.r,
    y: s.screenY,
    corner: isCornerStation(idx),
  }));
  const leftPts: SplinePointInput[] = [...stations]
    .reverse()
    .map((s, revIdx) => ({
      x: cx - s.r,
      y: s.screenY,
      corner: isCornerStation(stations.length - 1 - revIdx),
    }));

  const rightSpline = buildCentripetalCatmullRomD(rightPts, false, 0.45);
  const leftSpline = buildCentripetalCatmullRomD(leftPts, false, 0.45);

  // Assemble 100% closed outer silhouette path:
  // Start at top-right -> right silhouette -> curved bottom front-arc -> left silhouette -> curved top back-arc -> Z
  const bodyCmds: string[] = [
    `M ${roundCoord(cx + topSt.r)} ${roundCoord(topSt.screenY)}`,
    stripLeadingMoveCmd(rightSpline.d),
    ...buildFrontHalfEllipseArcCmds(cx, botSt.screenY, botSt.r, botRy, true),
    stripLeadingMoveCmd(leftSpline.d),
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

  // Material stops (optionally tinted by baseColor) and oriented to lightSide
  const spec = MATERIAL_SPECS[material];
  const bodyStopsRaw = params.baseColor && parseHexColor(params.baseColor)
    ? [
        { offset: 0, color: tintHex(params.baseColor, -0.18) },
        { offset: 22, color: tintHex(params.baseColor, 0.42) },
        { offset: 48, color: params.baseColor },
        { offset: 76, color: tintHex(params.baseColor, -0.35) },
        { offset: 100, color: tintHex(params.baseColor, -0.52) },
      ]
    : spec.bodyStops;

  const orientedBodyStops =
    lightSide === 'left'
      ? bodyStopsRaw
      : [...bodyStopsRaw]
          .map((s) => ({ ...s, offset: 100 - s.offset }))
          .sort((a, b) => a.offset - b.offset);

  const orientedRimStops =
    lightSide === 'left'
      ? spec.rimStops
      : [...spec.rimStops]
          .map((s) => ({ ...s, offset: 100 - s.offset }))
          .sort((a, b) => a.offset - b.offset);

  const serializeStops = (stops: Array<{ offset: number; color: string; opacity?: number }>) =>
    stops
      .map(
        (s) =>
          `<stop offset="${roundCoord(s.offset)}%" stop-color="${escapeXmlAttr(s.color)}"${
            s.opacity !== undefined && s.opacity < 0.999 ? ` stop-opacity="${roundCoord(s.opacity)}"` : ''
          } />`
      )
      .join('');

  const defsSvg = [
    `<linearGradient id="${bodyGradId}" x1="0%" y1="0%" x2="100%" y2="0%">${serializeStops(orientedBodyStops)}</linearGradient>`,
    `<linearGradient id="${rimGradId}" x1="0%" y1="0%" x2="100%" y2="0%">${serializeStops(orientedRimStops)}</linearGradient>`,
    `<linearGradient id="${specGradId}" x1="0%" y1="0%" x2="0%" y2="100%">`,
    `<stop offset="0%" stop-color="${escapeXmlAttr(spec.specularColor)}" stop-opacity="0.15" />`,
    `<stop offset="28%" stop-color="${escapeXmlAttr(spec.specularColor)}" stop-opacity="${roundCoord(spec.specularOpacity)}" />`,
    `<stop offset="76%" stop-color="${escapeXmlAttr(spec.specularColor)}" stop-opacity="${roundCoord(spec.specularOpacity * 0.72)}" />`,
    `<stop offset="100%" stop-color="${escapeXmlAttr(spec.specularColor)}" stop-opacity="0.1" />`,
    `</linearGradient>`,
  ].join('\n');

  const svgParts: string[] = [];
  svgParts.push(`<path d="${bodyD}" fill="url(#${bodyGradId})" data-vm-part="revolve-body" />`);

  // Optional transition rim rings at middle stations where radius inflects noticeably
  let rimRingCount = 0;
  for (let i = 1; i < stations.length - 1; i++) {
    const prev = stations[i - 1];
    const curr = stations[i];
    const next = stations[i + 1];
    const dr1 = curr.r - prev.r;
    const dr2 = next.r - curr.r;
    const isInflection = curr.r > 4 && (dr1 * dr2 <= 0 || Math.abs(dr2 - dr1) > maxR * 0.14);
    if (!isInflection) continue;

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
    svgParts.push(
      `<path d="${ringD}" fill="${escapeXmlAttr(spec.rimRingColor)}" opacity="${roundCoord(spec.rimRingOpacity)}" data-vm-part="revolve-rim-ring" />`
    );
    rimRingCount++;
  }

  // Mathematically clamped internal specular highlight strips
  // Radial factor `insetScale = 1 - highlightInsetRatio` strictly guarantees |x - cx| < r(y) at every station!
  const insetScale = 1 - highlightInsetRatio;
  const totalHeight = Math.max(1, botSt.screenY - topSt.screenY);
  const yPad = Math.max(2, totalHeight * 0.06);

  // Sample interpolated stations strictly inside [top + yPad .. bottom - yPad]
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

  const buildClampedHighlightStrip = (innerFrac: number, outerFrac: number): string | null => {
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

    const sign = lightSide === 'left' ? -1 : 1;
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
  const primarySpecD = buildClampedHighlightStrip(0.28, 0.56);
  if (primarySpecD) {
    svgParts.push(
      `<path d="${primarySpecD}" fill="url(#${specGradId})" data-vm-part="revolve-highlight" />`
    );
    highlightCount++;
  }

  if (spec.secondarySpecularOpacity > 0) {
    const secondarySpecD = buildClampedHighlightStrip(0.66, 0.80);
    if (secondarySpecD) {
      svgParts.push(
        `<path d="${secondarySpecD}" fill="${escapeXmlAttr(spec.specularColor)}" opacity="${roundCoord(spec.secondarySpecularOpacity)}" data-vm-part="revolve-rim-highlight" />`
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
    // Subtle bright inner rim lip inset cleanly inside top ellipse
    const innerLipRx = topSt.r * 0.88;
    const innerLipRy = topRy * 0.84;
    if (innerLipRx > 2 && innerLipRy > 1) {
      const innerRimD = buildClosedEllipseD(cx, topSt.screenY + topRy * 0.04, innerLipRx, innerLipRy);
      svgParts.push(
        `<path d="${innerRimD}" fill="${escapeXmlAttr(spec.rimStops[0].color)}" opacity="0.55" data-vm-part="revolve-cavity" />`
      );
    }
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
          // Check if first vertex lies inside the front shape's outer ring -> inner hole
          r.isHole = true;
        }
      }
    }

    for (const ring of ringsWithArea) {
      // Normalize winding in Y-down SVG coordinates:
      // Outer silhouette -> CW (signedArea > 0) so outward normal is (dy_e, -dx_e).
      // Inner hole -> CCW (signedArea < 0) so normal pointing INTO the hole is (dy_e, -dx_e).
      const area = signedAreaYDown(ring.pts);
      const pts =
        (!ring.isHole && area < 0) || (ring.isHole && area > 0)
          ? [...ring.pts].reverse()
          : ring.pts;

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
        // (For holes, inner cavity wall is visible when facing OPPOSITE to V, i.e., dot(N, V) > 0 because hole N points inward!)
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

    // 4. Optional inner chamfer/bevel highlight rim via PaperOffset inset + boolean subtract
    let hasBevel = false;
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
            const bevelD = (bevelRing.pathData || '').trim();
            if (bevelD) {
              const bevelColor = params.palette.bevelHighlight ?? '#FFFFFF';
              const bevelOpacity = params.palette.bevelHighlight ? 0.65 : 0.26;
              svgParts.push(
                buildPathElement(
                  bevelD,
                  {
                    fill: bevelColor,
                    opacity: bevelOpacity,
                    fillRule: 'evenodd',
                  },
                  { 'data-vm-part': 'extrude-bevel' }
                )
              );
              hasBevel = true;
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
      bbox: totalBBox,
    };
  });
}

// =========================================================================
// 5. blend_shapes — Pure EPS-10 Illustrator Blend Tool
// =========================================================================

export interface BlendEndpointInput {
  d: string;
  fill: string;
  opacity?: number;
}

export interface BlendStepOutput {
  step: number;
  t: number;
  d: string;
  fill: string;
  opacity: number;
}

export interface BlendShapesResult {
  svg: string;
  stepsCount: number;
  steps: BlendStepOutput[];
  bbox: GeometryBBox;
}

function resamplePaperPath(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  path: any,
  sampleCount: number,
  closed: boolean
): Point2D[] {
  const totalLen = path.length;
  if (!Number.isFinite(totalLen) || totalLen <= 1e-4) {
    throw new Error('blend_shapes path has zero length.');
  }
  const pts: Point2D[] = [];
  const denom = closed ? sampleCount : sampleCount - 1;
  for (let i = 0; i < sampleCount; i++) {
    const offset = Math.min(totalLen, (i / denom) * totalLen);
    const p = path.getPointAt(offset);
    pts.push({ x: p.x, y: p.y });
  }
  return pts;
}

/**
 * Aligns two closed resampled rings (winding + optimal cyclic start shift)
 * so shape morphing never twists into a self-intersecting bowtie.
 */
function alignClosedRings(fromPts: Point2D[], toPtsRaw: Point2D[]): Point2D[] {
  const n = fromPts.length;
  const areaFrom = signedAreaYDown(fromPts);
  const areaTo = signedAreaYDown(toPtsRaw);
  const toPts =
    (areaFrom >= 0 && areaTo < 0) || (areaFrom < 0 && areaTo >= 0)
      ? [...toPtsRaw].reverse()
      : toPtsRaw;

  let bestShift = 0;
  let bestDistSq = Infinity;
  for (let shift = 0; shift < n; shift++) {
    let distSq = 0;
    for (let i = 0; i < n; i++) {
      const a = fromPts[i];
      const b = toPts[(i + shift) % n];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      distSq += dx * dx + dy * dy;
    }
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestShift = shift;
    }
  }

  if (bestShift === 0) return toPts;
  return toPts.map((_, i) => toPts[(i + bestShift) % n]);
}

export function runBlendShapes(params: {
  from: BlendEndpointInput;
  to: BlendEndpointInput;
  steps: number;
}): BlendShapesResult {
  const stepsCount = Math.max(2, Math.min(24, Math.round(params.steps)));
  const opFrom = Math.max(0.01, Math.min(1, params.from.opacity ?? 1));
  const opTo = Math.max(0.01, Math.min(1, params.to.opacity ?? 1));

  return withPaperScope((scope) => {
    const fromItems = importInputToPathItems(scope, { d: params.from.d });
    const toItems = importInputToPathItems(scope, { d: params.to.d });
    if (fromItems.length === 0 || toItems.length === 0) {
      throw new Error('blend_shapes requires valid non-empty vector geometry for both `from` and `to`.');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const getPrimaryPath = (item: any) =>
      item.className === 'CompoundPath' && item.children?.length ? item.children[0] : item;

    const fromPath = getPrimaryPath(fromItems[0]);
    const toPath = getPrimaryPath(toItems[0]);

    const closed = Boolean(fromPath.closed || toPath.closed);
    if (closed) {
      fromPath.closed = true;
      toPath.closed = true;
    }

    const sampleCount = Math.max(
      36,
      Math.min(72, Math.max(fromPath.segments?.length ?? 4, toPath.segments?.length ?? 4) * 6)
    );

    const fromRing = resamplePaperPath(fromPath, sampleCount, closed);
    const toRingRaw = resamplePaperPath(toPath, sampleCount, closed);
    const toRing = closed ? alignClosedRings(fromRing, toRingRaw) : toRingRaw;

    const stepOutputs: BlendStepOutput[] = [];
    const svgParts: string[] = [];
    const allPts: Point2D[] = [];

    for (let i = 0; i < stepsCount; i++) {
      const t = i / (stepsCount - 1);
      const interpPts: SplinePointInput[] = [];
      for (let k = 0; k < sampleCount; k++) {
        const pt = {
          x: fromRing[k].x + (toRing[k].x - fromRing[k].x) * t,
          y: fromRing[k].y + (toRing[k].y - fromRing[k].y) * t,
        };
        interpPts.push(pt);
        allPts.push(pt);
      }

      // Fit smooth closed (or open) cubic Bézier path through interpolated samples
      const { d } = buildCentripetalCatmullRomD(interpPts, closed, 0.5);
      const fill = closed ? lerpHexColor(params.from.fill, params.to.fill, t) : 'none';
      const stroke = closed ? undefined : lerpHexColor(params.from.fill, params.to.fill, t);
      const opacity = roundCoord(opFrom + (opTo - opFrom) * t);

      stepOutputs.push({
        step: i,
        t: Math.round(t * 10000) / 10000,
        d,
        fill: closed ? fill : stroke!,
        opacity,
      });

      svgParts.push(
        buildPathElement(
          d,
          {
            fill,
            ...(stroke ? { stroke, strokeWidth: 3 } : {}),
            ...(opacity < 0.999 ? { opacity } : {}),
          },
          { 'data-vm-blend-step': String(i) }
        )
      );
    }

    return {
      svg: svgParts.join('\n'),
      stepsCount,
      steps: stepOutputs,
      bbox: computePointsBBox(allPts),
    };
  });
}
