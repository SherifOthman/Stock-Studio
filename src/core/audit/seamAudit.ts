import { LayerBoundingBox, SeamAuditReport, SeamDefect, VectorLayerMeta } from '../types.js';
import { parseSvgPathCommands } from '../document/svgPathTokens.js';
import { isPatternSvgDocument, resolveClipAwareLayerBox } from './stockAudit.js';

export function isBackdropLayer(meta: VectorLayerMeta, area: number, artboardArea: number): boolean {
  if (meta.role === 'backdrop') return true;
  return (
    /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(meta.id) ||
    /^(?:BG|Background)(?:_|\s|$)/i.test(meta.name.trim()) ||
    area >= artboardArea * 0.88
  );
}

export function isLightingOrShadowLayer(meta: VectorLayerMeta): boolean {
  if (meta.role === 'lighting') return true;
  return (
    /(?:^|[_\s-])(?:Light|Lighting|Glow|Bloom|Shadow|Shadows|Atmosphere|Sunbeam|LightBeam|Cone|Reflection|Reflections|Refl|Mirror|Caustic|Shimmer|Highlight|Glare)(?:$|[_\s-])/i.test(
      meta.id
    ) ||
    /(?:^|[_\s-])(?:Light|Lighting|Glow|Bloom|Shadow|Shadows|Atmosphere|Sunbeam|LightBeam|Cone|Reflection|Reflections|Refl|Mirror|Caustic|Shimmer|Highlight|Glare)(?:$|[_\s-])/i.test(
      meta.name.trim()
    )
  );
}

export function hasExcludedNonStructuralAncestor(
  meta: VectorLayerMeta | undefined,
  layerById: Map<string, VectorLayerMeta>,
  boxById: Map<string, LayerBoundingBox>,
  artboardArea: number
): boolean {
  let curr = meta;
  let guard = 0;
  while (curr && guard++ < 24) {
    const b = boxById.get(curr.id);
    const area = b ? b.width * b.height : 0;
    if (isBackdropLayer(curr, area, artboardArea) || isLightingOrShadowLayer(curr)) {
      return true;
    }
    curr = curr.parentId ? layerById.get(curr.parentId) : undefined;
  }
  return false;
}

const NATURAL_ORGANIC_TOKEN_RE =
  /\b(?:pine[a-z]*|spruce[a-z]*|trees?|treeline|treetops?|treetrunks?|forests?|foliage|bush(?:es|y)?|grass(?:es|y|land)?|reeds?|reedy|rocks?|rocky|boulders?|(?:lake|sea|river)?shores?(?:line)?s?|mountains?(?:side|range|peak)?s?|(?:foot)?hills?(?:side|top)?s?|clouds?(?:scape|bank|y)?|waters?(?:line|way|fall)?s?|waves?|smoke|birds?)\b/i;

function matchesNaturalOrganicPattern(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^a-zA-Z]+/g, ' ')
    .trim();
  return normalized.length > 0 && NATURAL_ORGANIC_TOKEN_RE.test(normalized);
}

export function isNaturalOrganicLayerOrAncestor(
  layerId: string,
  layerById: Map<string, VectorLayerMeta>
): boolean {
  if (matchesNaturalOrganicPattern(layerId)) return true;
  let curr = layerById.get(layerId);
  let guard = 0;
  while (curr && guard++ < 24) {
    if (matchesNaturalOrganicPattern(curr.id) || matchesNaturalOrganicPattern(curr.name)) {
      return true;
    }
    curr = curr.parentId ? layerById.get(curr.parentId) : undefined;
  }
  return false;
}

export function hasExcludedDomRoleAncestor(el: Element): boolean {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const vmRole = (curr.getAttribute('data-vm-role') ?? '').trim().toLowerCase();
    if (
      vmRole === 'shadow' ||
      vmRole === 'reflection' ||
      vmRole === 'lighting' ||
      vmRole === 'backdrop'
    ) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function fmtCoords(x: number, y: number): string {
  return `(${Math.round(x)}, ${Math.round(y)})`;
}

function roundBox(b: { x: number; y: number; width: number; height: number }) {
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height),
  };
}

function getNearestManagedLayerId(el: Element): string | undefined {
  let curr: Element | null = el.parentElement;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    if (curr.tagName.toLowerCase() === 'g') {
      const id = curr.getAttribute('id')?.trim();
      if (id && !id.startsWith('__VM_')) {
        return id;
      }
    }
    curr = curr.parentElement;
  }
  return undefined;
}

interface PathBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  hasGeometry: boolean;
}

/**
 * Deterministic SVG path coordinate span walker (handles absolute & relative M/L/H/V/C/S/Q/T/A/Z).
 * Used strictly to detect empty or microscopic (< 2px) stray <path> elements with zero false positives.
 */
function measurePathCommandBounds(d: string): PathBounds {
  const commands = parseSvgPathCommands(d);

  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasGeometry = false;

  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    hasGeometry = true;
  };

  for (const { upper, rel: isRel, args } of commands) {
    if (upper === 'Z') {
      cx = sx;
      cy = sy;
      continue;
    }

    if (upper === 'M' || upper === 'L' || upper === 'T') {
      const [x, y] = args;
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      if (upper === 'M') {
        sx = cx;
        sy = cy;
      }
      includePt(cx, cy);
    } else if (upper === 'H') {
      cx = isRel ? cx + args[0] : args[0];
      includePt(cx, cy);
    } else if (upper === 'V') {
      cy = isRel ? cy + args[0] : args[0];
      includePt(cx, cy);
    } else if (upper === 'C') {
      const [x1, y1, x2, y2, x, y] = args;
      includePt(isRel ? cx + x1 : x1, isRel ? cy + y1 : y1);
      includePt(isRel ? cx + x2 : x2, isRel ? cy + y2 : y2);
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      includePt(cx, cy);
    } else if (upper === 'S' || upper === 'Q') {
      const [x1, y1, x, y] = args;
      includePt(isRel ? cx + x1 : x1, isRel ? cy + y1 : y1);
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      includePt(cx, cy);
    } else if (upper === 'A') {
      const [rx, ry, , , , x, y] = args;
      const nx = isRel ? cx + x : x;
      const ny = isRel ? cy + y : y;
      includePt(cx, cy);
      includePt(nx, ny);
      const arx = Math.abs(rx);
      const ary = Math.abs(ry);
      if (arx > 0 || ary > 0) {
        const midX = (cx + nx) / 2;
        const midY = (cy + ny) / 2;
        includePt(midX - arx, midY - ary);
        includePt(midX + arx, midY + ary);
      }
      cx = nx;
      cy = ny;
    }
  }

  return { minX, minY, maxX, maxY, hasGeometry };
}

export interface Point2D {
  x: number;
  y: number;
}

// 2D affine matrix [a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f
export type Matrix2D = [number, number, number, number, number, number];

export const IDENTITY_MATRIX: Matrix2D = [1, 0, 0, 1, 0, 0];

export function mulMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function invertMatrix(m: Matrix2D): Matrix2D {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-10) {
    return IDENTITY_MATRIX;
  }
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

export function applyMatrix(m: Matrix2D, x: number, y: number): Point2D {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

export function parseTransformAttr(attr: string | null): Matrix2D {
  if (!attr || !attr.trim()) return IDENTITY_MATRIX;
  let mat: Matrix2D = IDENTITY_MATRIX;
  const fnRegex = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = fnRegex.exec(attr)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = match[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isFinite(n));

    let next: Matrix2D | null = null;
    if (fn === 'translate' && nums.length >= 1) {
      next = [1, 0, 0, 1, nums[0], nums[1] ?? 0];
    } else if (fn === 'scale' && nums.length >= 1) {
      next = [nums[0], 0, 0, nums[1] ?? nums[0], 0, 0];
    } else if (fn === 'rotate' && nums.length >= 1) {
      const rad = (nums[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rot: Matrix2D = [cos, sin, -sin, cos, 0, 0];
      if (nums.length >= 3) {
        const cx = nums[1];
        const cy = nums[2];
        next = mulMatrix(mulMatrix([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
      } else {
        next = rot;
      }
    } else if (fn === 'skewx' && nums.length >= 1) {
      next = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && nums.length >= 1) {
      next = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === 'matrix' && nums.length >= 6) {
      next = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    }
    if (next) {
      mat = mulMatrix(mat, next);
    }
  }
  return mat;
}

export function getWorldMatrix(el: Element): Matrix2D {
  const chain: Matrix2D[] = [];
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const tf = curr.getAttribute('transform');
    if (tf && tf.trim()) {
      chain.push(parseTransformAttr(tf));
    }
    curr = curr.parentElement;
  }
  let acc: Matrix2D = IDENTITY_MATRIX;
  for (let i = chain.length - 1; i >= 0; i--) {
    acc = mulMatrix(acc, chain[i]);
  }
  return acc;
}

function getMatrixXAxisAngleDeg(m: Matrix2D): number {
  let deg = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
  if (deg > 90) deg -= 180;
  if (deg < -90) deg += 180;
  return deg;
}

interface PathSampleResult {
  rings: Point2D[][];
  straightSegments: Array<{ a: Point2D; b: Point2D }>;
}

/**
 * SVG 1.1 F.6.5 endpoint-to-center elliptical arc sampler (emits zero straightSegments).
 */
function sampleEllipticalArcLocal(
  x1: number,
  y1: number,
  rawRx: number,
  rawRy: number,
  xAxisRotationDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
  steps = 10
): Point2D[] {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return [{ x: x2, y: y2 }];
  let rx = Math.abs(rawRx);
  let ry = Math.abs(rawRy);
  if (rx < 1e-6 || ry < 1e-6) return [{ x: x2, y: y2 }];

  const phi = (xAxisRotationDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;

  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1pSq - ry2 * x1pSq);
  const den = rx2 * y1pSq + ry2 * x1pSq;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * (den > 1e-12 ? Math.sqrt(num / den) : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const cosA = len > 1e-12 ? Math.max(-1, Math.min(1, dot / len)) : 1;
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(cosA);
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
  else if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;

  const out: Point2D[] = [];
  const count = Math.max(4, Math.min(24, Math.ceil((Math.abs(dTheta) / (Math.PI / 2)) * Math.max(4, steps / 2))));
  for (let i = 1; i <= count; i++) {
    const t = theta1 + (dTheta * i) / count;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    out.push({
      x: cx + cosPhi * rx * ct - sinPhi * ry * st,
      y: cy + sinPhi * rx * ct + cosPhi * ry * st,
    });
  }
  return out;
}

/**
 * Samples a `<path d="...">` into world-space point rings (subdividing cubic/quadratic/arc curves)
 * AND collects strictly straight `L`/`H`/`V`/`Z` segments for architectural miter checks.
 */
export function samplePathGeometry(d: string, mat: Matrix2D): PathSampleResult {
  const commands = parseSvgPathCommands(d);

  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let prevCtrlX = 0;
  let prevCtrlY = 0;
  let prevCmd = '';

  const rings: Point2D[][] = [];
  let currentRing: Point2D[] = [];
  const straightSegments: Array<{ a: Point2D; b: Point2D }> = [];

  const pushPt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    currentRing.push(applyMatrix(mat, x, y));
  };

  for (const { upper, rel: isRel, args } of commands) {
    if (upper === 'Z') {
      if (Math.hypot(sx - cx, sy - cy) > 0.5) {
        straightSegments.push({
          a: applyMatrix(mat, cx, cy),
          b: applyMatrix(mat, sx, sy),
        });
      }
      cx = sx;
      cy = sy;
      if (currentRing.length >= 2) rings.push(currentRing);
      currentRing = [];
      prevCmd = 'Z';
      continue;
    }

    if (upper === 'M') {
      const [x, y] = args;
      if (currentRing.length >= 2) rings.push(currentRing);
      currentRing = [];
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      sx = cx;
      sy = cy;
      pushPt(cx, cy);
      prevCmd = 'M';
    } else if (upper === 'L') {
      const [x, y] = args;
      const nx = isRel ? cx + x : x;
      const ny = isRel ? cy + y : y;
      straightSegments.push({
        a: applyMatrix(mat, cx, cy),
        b: applyMatrix(mat, nx, ny),
      });
      cx = nx;
      cy = ny;
      pushPt(cx, cy);
      prevCmd = 'L';
    } else if (upper === 'H') {
      const nx = isRel ? cx + args[0] : args[0];
      straightSegments.push({
        a: applyMatrix(mat, cx, cy),
        b: applyMatrix(mat, nx, cy),
      });
      cx = nx;
      pushPt(cx, cy);
      prevCmd = 'H';
    } else if (upper === 'V') {
      const ny = isRel ? cy + args[0] : args[0];
      straightSegments.push({
        a: applyMatrix(mat, cx, cy),
        b: applyMatrix(mat, cx, ny),
      });
      cy = ny;
      pushPt(cx, cy);
      prevCmd = 'V';
    } else if (upper === 'C' || upper === 'S') {
      let x1: number;
      let y1: number;
      let rx2: number;
      let ry2: number;
      let rx: number;
      let ry: number;
      if (upper === 'C') {
        const [rx1, ry1, a2, b2, ax, ay] = args;
        x1 = isRel ? cx + rx1 : rx1;
        y1 = isRel ? cy + ry1 : ry1;
        rx2 = a2;
        ry2 = b2;
        rx = ax;
        ry = ay;
      } else {
        if (prevCmd === 'C' || prevCmd === 'S') {
          x1 = 2 * cx - prevCtrlX;
          y1 = 2 * cy - prevCtrlY;
        } else {
          x1 = cx;
          y1 = cy;
        }
        [rx2, ry2, rx, ry] = args;
      }
      const x2 = isRel ? cx + rx2 : rx2;
      const y2 = isRel ? cy + ry2 : ry2;
      const nx = isRel ? cx + rx : rx;
      const ny = isRel ? cy + ry : ry;

      const STEPS = 6;
      for (let s = 1; s <= STEPS; s++) {
        const t = s / STEPS;
        const mt = 1 - t;
        const px =
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * nx;
        const py =
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * ny;
        pushPt(px, py);
      }
      prevCtrlX = x2;
      prevCtrlY = y2;
      cx = nx;
      cy = ny;
      prevCmd = upper;
    } else if (upper === 'Q' || upper === 'T') {
      let x1: number;
      let y1: number;
      let rx: number;
      let ry: number;
      if (upper === 'Q') {
        const [rx1, ry1, ax, ay] = args;
        x1 = isRel ? cx + rx1 : rx1;
        y1 = isRel ? cy + ry1 : ry1;
        rx = ax;
        ry = ay;
      } else {
        if (prevCmd === 'Q' || prevCmd === 'T') {
          x1 = 2 * cx - prevCtrlX;
          y1 = 2 * cy - prevCtrlY;
        } else {
          x1 = cx;
          y1 = cy;
        }
        [rx, ry] = args;
      }
      const nx = isRel ? cx + rx : rx;
      const ny = isRel ? cy + ry : ry;
      const STEPS = 6;
      for (let s = 1; s <= STEPS; s++) {
        const t = s / STEPS;
        const mt = 1 - t;
        const px = mt * mt * cx + 2 * mt * t * x1 + t * t * nx;
        const py = mt * mt * cy + 2 * mt * t * y1 + t * t * ny;
        pushPt(px, py);
      }
      prevCtrlX = x1;
      prevCtrlY = y1;
      cx = nx;
      cy = ny;
      prevCmd = upper;
    } else if (upper === 'A') {
      const [arx, ary, rotDeg, largeArc, sweep, x, y] = args;
      const nx = isRel ? cx + x : x;
      const ny = isRel ? cy + y : y;
      const arcPts = sampleEllipticalArcLocal(cx, cy, arx, ary, rotDeg, largeArc, sweep, nx, ny, 10);
      for (const pt of arcPts) {
        pushPt(pt.x, pt.y);
      }
      cx = nx;
      cy = ny;
      prevCmd = 'A';
    }
  }

  if (currentRing.length >= 2) rings.push(currentRing);
  return { rings, straightSegments };
}

function parsePointsAttr(pointsAttr: string): Point2D[] {
  const nums = pointsAttr
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const pts: Point2D[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    pts.push({ x: nums[i], y: nums[i + 1] });
  }
  return pts;
}

export function sampleShapePolygons(el: Element): Point2D[][] {
  const tag = el.tagName.toLowerCase();
  const mat = getWorldMatrix(el);

  if (tag === 'rect') {
    const x = parseFloat(el.getAttribute('x') ?? '0');
    const y = parseFloat(el.getAttribute('y') ?? '0');
    const w = parseFloat(el.getAttribute('width') ?? '0');
    const h = parseFloat(el.getAttribute('height') ?? '0');
    if (!(w > 0 && h > 0)) return [];
    const rxRaw = el.getAttribute('rx');
    const ryRaw = el.getAttribute('ry');
    let rx = rxRaw !== null ? parseFloat(rxRaw) : ryRaw !== null ? parseFloat(ryRaw) : 0;
    let ry = ryRaw !== null ? parseFloat(ryRaw) : rxRaw !== null ? parseFloat(rxRaw) : 0;
    if (!Number.isFinite(rx) || rx < 0) rx = 0;
    if (!Number.isFinite(ry) || ry < 0) ry = 0;
    rx = Math.min(rx, w / 2);
    ry = Math.min(ry, h / 2);

    if (rx <= 0.5 && ry <= 0.5) {
      return [
        [
          applyMatrix(mat, x, y),
          applyMatrix(mat, x + w, y),
          applyMatrix(mat, x + w, y + h),
          applyMatrix(mat, x, y + h),
        ],
      ];
    }

    // Sample rounded rectangle corners cleanly (6 steps per corner arc)
    const ring: Point2D[] = [];
    const STEPS = 6;
    const corners: Array<{ cx: number; cy: number; startA: number; endA: number }> = [
      { cx: x + w - rx, cy: y + ry, startA: -Math.PI / 2, endA: 0 }, // top-right
      { cx: x + w - rx, cy: y + h - ry, startA: 0, endA: Math.PI / 2 }, // bottom-right
      { cx: x + rx, cy: y + h - ry, startA: Math.PI / 2, endA: Math.PI }, // bottom-left
      { cx: x + rx, cy: y + ry, startA: Math.PI, endA: (Math.PI * 3) / 2 }, // top-left
    ];
    for (const c of corners) {
      for (let s = 0; s <= STEPS; s++) {
        const a = c.startA + ((c.endA - c.startA) * s) / STEPS;
        ring.push(applyMatrix(mat, c.cx + Math.cos(a) * rx, c.cy + Math.sin(a) * ry));
      }
    }
    return [ring];
  }

  if (tag === 'polygon' || tag === 'polyline') {
    const pts = parsePointsAttr(el.getAttribute('points') ?? '');
    if (pts.length < 3) return [];
    return [pts.map((p) => applyMatrix(mat, p.x, p.y))];
  }

  if (tag === 'circle' || tag === 'ellipse') {
    const cx = parseFloat(el.getAttribute('cx') ?? '0');
    const cy = parseFloat(el.getAttribute('cy') ?? '0');
    const rx =
      tag === 'circle'
        ? parseFloat(el.getAttribute('r') ?? '0')
        : parseFloat(el.getAttribute('rx') ?? '0');
    const ry =
      tag === 'circle'
        ? rx
        : parseFloat(el.getAttribute('ry') ?? '0');
    if (!(rx > 0 && ry > 0)) return [];
    const ring: Point2D[] = [];
    const N = 32;
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      ring.push(applyMatrix(mat, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry));
    }
    return [ring];
  }

  if (tag === 'path') {
    const d = (el.getAttribute('d') ?? '').trim();
    if (!d) return [];
    return samplePathGeometry(d, mat).rings.filter((r) => r.length >= 3);
  }

  return [];
}

function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function isPointInRing(pt: Point2D, ring: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function distanceOutsidePolygons(pt: Point2D, polygons: Point2D[][], edgeTol = 2.5): number {
  let minEdgeDist = Infinity;
  for (const ring of polygons) {
    if (ring.length < 3) continue;
    if (isPointInRing(pt, ring)) return 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const d = pointToSegmentDist(pt, a, b);
      if (d <= edgeTol) return 0;
      if (d < minEdgeDist) minEdgeDist = d;
    }
  }
  return minEdgeDist;
}

/**
 * Resolves all active `<clipPath>` world polygons applied to `el` or any ancestor up to `<svg>`.
 * Returns an array of clip-region polygon sets (one per active clip-path on the ancestor chain).
 */
export function resolveElementClipPolygons(
  svg: Element,
  el: Element,
  stopAtAncestor?: Element | null
): Point2D[][][] {
  const clipSets: Point2D[][][] = [];
  const SHAPE_SEL = 'path, rect, polygon, polyline, circle, ellipse';
  const clipUrlRx = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/i;

  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const attrClip = curr.getAttribute('clip-path') ?? '';
    const styleClip = curr.getAttribute('style') ?? '';
    const rawClip =
      attrClip ||
      (styleClip.match(/clip-path\s*:\s*([^;]+)/i)?.[1] ?? '');
    const m = rawClip.match(clipUrlRx);
    if (m && m[1]) {
      const clipId = m[1].trim();
      let clipEl: Element | null = null;
      for (const candidate of Array.from(svg.querySelectorAll('clipPath[id]'))) {
        if (candidate.getAttribute('id') === clipId) {
          clipEl = candidate;
          break;
        }
      }
      if (clipEl) {
        const holderWorldMat = getWorldMatrix(curr);
        const clipSelfMat = parseTransformAttr(clipEl.getAttribute('transform'));
        const baseMat = mulMatrix(holderWorldMat, clipSelfMat);
        const shapes = Array.from(clipEl.querySelectorAll(SHAPE_SEL));
        const polys: Point2D[][] = [];
        for (const s of shapes) {
          // Sample shape in clipPath-local coords then transform by holder world matrix
          const localRings = sampleShapePolygons(s);
          // Note: sampleShapePolygons includes clipEl/s own transforms relative to svg (clipPath is inside <defs>),
          // so compute relative to clipEl by applying holderWorldMat on top of clip-local coordinates.
          const sMat = mulMatrix(baseMat, parseTransformAttr(s.getAttribute('transform')));
          const tag = s.tagName.toLowerCase();
          if (tag === 'rect' || tag === 'circle' || tag === 'ellipse' || tag === 'polygon' || tag === 'polyline' || tag === 'path') {
            // Re-sample using sMat (holderWorldMat * clipSelfMat * sTransform)
            const invSelf = invertMatrix(getWorldMatrix(s));
            const deltaMat = mulMatrix(sMat, invSelf);
            for (const ring of localRings) {
              polys.push(ring.map((pt) => applyMatrix(deltaMat, pt.x, pt.y)));
            }
          }
        }
        if (polys.length > 0) {
          clipSets.push(polys);
        }
      }
    }
    if (stopAtAncestor && curr === stopAtAncestor) break;
    curr = curr.parentElement;
  }
  return clipSets;
}

/**
 * Returns true if `el` (or an ancestor) has an active `<clipPath>` whose entire boundary lies
 * inside `containerPolygons` within `tolPx` — preventing false overflow warnings on clipped shapes.
 */
export function isElementClippedWithinPolygons(
  svg: Element,
  el: Element,
  containerPolygons: Point2D[][],
  tolPx = 2.5
): boolean {
  const clipSets = resolveElementClipPolygons(svg, el);
  if (clipSets.length === 0) return false;
  for (const clipPolys of clipSets) {
    let allInside = true;
    for (const ring of clipPolys) {
      for (const pt of ring) {
        if (distanceOutsidePolygons(pt, containerPolygons, tolPx) > tolPx) {
          allInside = false;
          break;
        }
      }
      if (!allInside) break;
    }
    if (allInside) return true;
  }
  return false;
}

interface StructuralEdge {
  ownerId: string;
  isBackdropOrLighting: boolean;
  hasRotateTransform: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  length: number;
  slopeDeg: number;
}

export function hasRotateTransformOnSelfOrAncestor(el: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur.tagName.toLowerCase() !== 'svg') {
    const transformAttr = cur.getAttribute('transform') ?? '';
    const styleAttr = cur.getAttribute('style') ?? '';
    if (/\brotate\s*\(/i.test(transformAttr) || /\brotate\s*\(/i.test(styleAttr)) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function makeStructuralEdge(
  ownerId: string,
  isBackdropOrLighting: boolean,
  hasRotateTransform: boolean,
  a: Point2D,
  b: Point2D,
  minLength: number
): StructuralEdge | null {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length < minLength) return null;
  const [p1, p2] = a.x <= b.x ? [a, b] : [b, a];
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  // Require non-vertical structural edge (horizontal or sloped surface/beam edge)
  if (Math.abs(dx) <= Math.abs(dy) * 0.5) return null;
  const slopeDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  return {
    ownerId,
    isBackdropOrLighting,
    hasRotateTransform,
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    length,
    slopeDeg,
  };
}

/**
 * Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, zero external APIs).
 * Reports 6 objective geometry checks:
 *  1. OUT_OF_BOUNDS — visible non-backdrop layers extending outside [0, width] x [0, height]
 *  2. STRAY_OR_EMPTY_PATH — empty <path d=""> or microscopic (< 2px) stray paths
 *  3. INTRA_GROUP_OCCLUSION — small leaf detail (< 15% of parent group area) overlapped >= 30%
 *     by a higher Z-order sibling leaf inside the same semantic group
 *  4. CONTAINMENT_VIOLATION (high) — elements tagged data-vm-inside="parentId" spilling outside parent silhouette
 *  5. MITER_STEP_MISMATCH (medium) — 2–30px vertical step mismatches at shared architectural corner X (structural edges >= 60px only)
 *  6. SLOPED_SURFACE_FLAT_SHADOW (medium) — flat horizontal shadow ellipse (|rot| < 2°) crossing a sloped surface (> 4°)
 */
export function runSeamAudit(
  svgString: string,
  artboard: { width: number; height: number },
  layers: VectorLayerMeta[],
  boundingBoxes: LayerBoundingBox[],
  targetLayerId?: string,
  options?: { documentName?: string; isPattern?: boolean }
): SeamAuditReport {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  const artboardArea = Math.max(1, artboard.width * artboard.height);
  const isPatternDoc =
    options?.isPattern === true || (Boolean(svg) && isPatternSvgDocument(svg, options?.documentName));

  const boxById = new Map<string, LayerBoundingBox>();
  for (const b of boundingBoxes) {
    boxById.set(b.layerId, b);
  }

  const layerById = new Map<string, VectorLayerMeta>();
  const zIndexById = new Map<string, number>();
  layers.forEach((l, idx) => {
    layerById.set(l.id, l);
    zIndexById.set(l.id, idx);
  });

  // Resolve target scope (either full scene or subtree rooted at targetLayerId)
  let scopedIds: Set<string> | null = null;
  if (targetLayerId) {
    if (!layerById.has(targetLayerId)) {
      throw new Error(`Layer "${targetLayerId}" not found for geometry audit`);
    }
    scopedIds = new Set<string>();
    const stack = [targetLayerId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (scopedIds.has(id)) continue;
      scopedIds.add(id);
      const item = layerById.get(id);
      if (item) {
        for (const cid of item.childIds) stack.push(cid);
      }
    }
  }

  const scopedLayers = layers.filter(
    (l) => l.visible && (!scopedIds || scopedIds.has(l.id))
  );
  const checkedGroupCount = scopedLayers.filter((l) => l.isGroup && l.childIds.length > 0).length;

  const defects: SeamDefect[] = [];
  const reportedKeys = new Set<string>();

  const pushDefect = (dedupeKey: string, defect: SeamDefect) => {
    if (reportedKeys.has(dedupeKey)) return;
    reportedKeys.add(dedupeKey);
    defects.push(defect);
  };

  // 1. Objective Out-of-Bounds Geometry Check ([0, width] x [0, height], clipPath-aware)
  // Seamless/bleed pattern documents intentionally extend motifs across artboard edges and are clipped cleanly at export.
  const OOB_TOLERANCE_PX = 1;
  if (!isPatternDoc) {
    for (const meta of scopedLayers) {
      const rawBox = boxById.get(meta.id);
      if (!rawBox || (rawBox.width <= 0 && rawBox.height <= 0)) continue;
      const box = svg ? resolveClipAwareLayerBox(svg, meta.id, rawBox) : rawBox;
      if (box.width <= 0 && box.height <= 0) continue;
      const area = box.width * box.height;
      if (isBackdropLayer(meta, area, artboardArea)) continue;

      const right = box.x + box.width;
      const bottom = box.y + box.height;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;

      const overLeft = box.x < -OOB_TOLERANCE_PX ? Math.round(-box.x) : 0;
      const overTop = box.y < -OOB_TOLERANCE_PX ? Math.round(-box.y) : 0;
      const overRight =
        right > artboard.width + OOB_TOLERANCE_PX ? Math.round(right - artboard.width) : 0;
      const overBottom =
        bottom > artboard.height + OOB_TOLERANCE_PX ? Math.round(bottom - artboard.height) : 0;

      if (overLeft || overTop || overRight || overBottom) {
        const edges: string[] = [];
        if (overLeft) edges.push(`left by ${overLeft}px`);
        if (overTop) edges.push(`top by ${overTop}px`);
        if (overRight) edges.push(`right by ${overRight}px`);
        if (overBottom) edges.push(`bottom by ${overBottom}px`);
        const maxOver = Math.max(overLeft, overTop, overRight, overBottom);

        pushDefect(`oob:${meta.id}`, {
          type: 'OUT_OF_BOUNDS',
          severity: maxOver >= 20 ? 'high' : 'medium',
          groupId: meta.parentId ?? undefined,
          layerId: meta.id,
          approxCoords: fmtCoords(
            Math.max(0, Math.min(artboard.width, cx)),
            Math.max(0, Math.min(artboard.height, cy))
          ),
          bbox: roundBox(box),
          detail: `"${meta.id}" extends outside the ${artboard.width}×${artboard.height} artboard (${edges.join(', ')}).`,
          suggestedFix: `Move or trim "${meta.id}" back inside [0..${artboard.width}, 0..${artboard.height}] so clean EPS-10 export requires no artboard clipPath.`,
          metrics: { overLeft, overTop, overRight, overBottom },
        });
      }
    }
  }

  // 2. Objective Stray or Empty <path> Check (empty d="" or microscopic < 2px span)
  const MICROSCOPIC_PX = 2;
  if (svg && svg.tagName.toLowerCase() === 'svg') {
    const pathIndexByOwner = new Map<string, number>();

    for (const pathEl of Array.from(svg.querySelectorAll('path'))) {
      if (pathEl.closest('defs')) continue;
      const ownerId = getNearestManagedLayerId(pathEl);
      if (scopedIds && (!ownerId || !scopedIds.has(ownerId))) continue;

      const ownerMeta = ownerId ? layerById.get(ownerId) : undefined;
      if (ownerMeta && !ownerMeta.visible) continue;

      const ownerKey = ownerId ?? 'Scene';
      const pathIndex = pathIndexByOwner.get(ownerKey) ?? 0;
      pathIndexByOwner.set(ownerKey, pathIndex + 1);

      const d = (pathEl.getAttribute('d') ?? '').trim();
      const ownerBox = ownerId ? boxById.get(ownerId) : undefined;

      if (!d) {
        pushDefect(`empty-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'medium',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: ownerBox
            ? fmtCoords(ownerBox.x + ownerBox.width / 2, ownerBox.y + ownerBox.height / 2)
            : '(0, 0)',
          bbox: ownerBox ? roundBox(ownerBox) : { x: 0, y: 0, width: 0, height: 0 },
          detail: `Empty <path d=""> at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Remove the empty <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: { pathIndex, reason: 'empty_d' },
        });
        continue;
      }

      const bounds = measurePathCommandBounds(d);
      if (!bounds.hasGeometry) {
        pushDefect(`invalid-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'medium',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: ownerBox
            ? fmtCoords(ownerBox.x + ownerBox.width / 2, ownerBox.y + ownerBox.height / 2)
            : '(0, 0)',
          bbox: ownerBox ? roundBox(ownerBox) : { x: 0, y: 0, width: 0, height: 0 },
          detail: `Degenerate <path> with no drawable coordinates at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Remove the degenerate <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: { pathIndex, reason: 'no_coords' },
        });
        continue;
      }

      const spanW = bounds.maxX - bounds.minX;
      const spanH = bounds.maxY - bounds.minY;
      const strokeAttr = (pathEl.getAttribute('stroke') ?? '').trim().toLowerCase();
      const strokeWidth = parseFloat(pathEl.getAttribute('stroke-width') ?? '0');
      const hasVisibleStroke =
        strokeAttr !== '' && strokeAttr !== 'none' && Number.isFinite(strokeWidth) && strokeWidth >= MICROSCOPIC_PX;

      if (spanW < MICROSCOPIC_PX && spanH < MICROSCOPIC_PX && !hasVisibleStroke) {
        const pathBox = {
          x: bounds.minX,
          y: bounds.minY,
          width: spanW,
          height: spanH,
        };
        pushDefect(`micro-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'low',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: fmtCoords(
            (bounds.minX + bounds.maxX) / 2,
            (bounds.minY + bounds.maxY) / 2
          ),
          bbox: roundBox(pathBox),
          detail: `Microscopic stray <path> (${spanW.toFixed(1)}×${spanH.toFixed(1)}px < ${MICROSCOPIC_PX}px) at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Delete the microscopic stray <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: {
            pathIndex,
            spanW: Math.round(spanW * 100) / 100,
            spanH: Math.round(spanH * 100) / 100,
            reason: 'microscopic',
          },
        });
      }
    }
  }

  // 3. Lightweight 0ms Intra-Group Z-Order Clipping Check (`INTRA_GROUP_OCCLUSION`)
  // Compares visible leaf layers ONLY (never hollow parent group bounding boxes): flags small leaf
  // details (area < 15% of parent group) overlapped >= 30% by a higher Z-order sibling leaf.
  const MAX_DETAIL_AREA_RATIO = 0.15;
  const MIN_OCCLUSION_RATIO = 0.30;

  const isContainerGroup = (node: VectorLayerMeta): boolean =>
    node.isGroup && node.childIds.length > 0;

  const collectVisibleLeafLayers = (root: VectorLayerMeta): VectorLayerMeta[] => {
    if (!root.visible || isLightingOrShadowLayer(root)) return [];
    if (!isContainerGroup(root)) return [root];
    const out: VectorLayerMeta[] = [];
    const stack = [...root.childIds];
    while (stack.length > 0) {
      const cid = stack.pop()!;
      const node = layerById.get(cid);
      if (!node || !node.visible || isLightingOrShadowLayer(node)) continue;
      if (isContainerGroup(node)) {
        for (const grandChild of node.childIds) stack.push(grandChild);
      } else {
        out.push(node);
      }
    }
    return out;
  };

  // Measure individual drawable child element bounds inside a leaf layer so sparse multi-element
  // scatter groups (e.g., spaced trees, street lamps, stars) do not cause false occlusion alerts
  // from the empty whitespace inside their combined outer bounding box.
  const leafElementBoundsCache = new Map<
    string,
    Array<{ x: number; y: number; right: number; bottom: number; area: number }> | null
  >();

  const getLeafChildShapeBoxes = (
    leafId: string
  ): Array<{ x: number; y: number; right: number; bottom: number; area: number }> | null => {
    if (leafElementBoundsCache.has(leafId)) {
      return leafElementBoundsCache.get(leafId) ?? null;
    }
    if (!svg || svg.tagName.toLowerCase() !== 'svg') {
      leafElementBoundsCache.set(leafId, null);
      return null;
    }
    let gEl: Element | null = null;
    for (const candidate of Array.from(svg.querySelectorAll('g[id]'))) {
      if (candidate.getAttribute('id') === leafId) {
        gEl = candidate;
        break;
      }
    }
    if (!gEl) {
      leafElementBoundsCache.set(leafId, null);
      return null;
    }

    const shapes = Array.from(
      gEl.querySelectorAll('path, rect, polygon, polyline, circle, ellipse')
    ).filter((s) => !s.closest('defs'));

    if (shapes.length < 2) {
      leafElementBoundsCache.set(leafId, null);
      return null;
    }

    const boxes: Array<{ x: number; y: number; right: number; bottom: number; area: number }> = [];
    for (const shape of shapes) {
      const rings = sampleShapePolygons(shape);
      if (rings.length === 0) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const ring of rings) {
        for (const pt of ring) {
          if (pt.x < minX) minX = pt.x;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.y > maxY) maxY = pt.y;
        }
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        boxes.push({
          x: minX,
          y: minY,
          right: maxX,
          bottom: maxY,
          area: (maxX - minX) * (maxY - minY),
        });
      }
    }

    const result = boxes.length >= 2 ? boxes : null;
    leafElementBoundsCache.set(leafId, result);
    return result;
  };

  for (const parent of scopedLayers) {
    if (!parent.isGroup || parent.childIds.length < 2) continue;
    const parentBox = boxById.get(parent.id);
    if (!parentBox || parentBox.width <= 0 || parentBox.height <= 0) continue;
    const parentArea = parentBox.width * parentBox.height;
    if (isBackdropLayer(parent, parentArea, artboardArea) || isLightingOrShadowLayer(parent)) {
      continue;
    }

    const directChildren = parent.childIds
      .map((cid) => layerById.get(cid))
      .filter((c): c is VectorLayerMeta => Boolean(c && c.visible))
      .sort((a, b) => (zIndexById.get(a.id) ?? 0) - (zIndexById.get(b.id) ?? 0));

    if (directChildren.length < 2) continue;

    for (let i = 0; i < directChildren.length; i++) {
      const lowerBranch = directChildren[i];
      const detailLeafCandidates = collectVisibleLeafLayers(lowerBranch);

      for (const detail of detailLeafCandidates) {
        const detailBox = boxById.get(detail.id);
        if (!detailBox || detailBox.width <= 0 || detailBox.height <= 0) continue;
        const detailArea = detailBox.width * detailBox.height;
        if (detailArea >= parentArea * MAX_DETAIL_AREA_RATIO) continue;

        const detailRight = detailBox.x + detailBox.width;
        const detailBottom = detailBox.y + detailBox.height;

        for (let j = i + 1; j < directChildren.length; j++) {
          const upperSibling = directChildren[j];
          const upperLeafCandidates = collectVisibleLeafLayers(upperSibling);

          for (const upperLeaf of upperLeafCandidates) {
            const upperBox = boxById.get(upperLeaf.id);
            if (!upperBox || upperBox.width <= 0 || upperBox.height <= 0) continue;

            const ix = Math.max(detailBox.x, upperBox.x);
            const iy = Math.max(detailBox.y, upperBox.y);
            const ir = Math.min(detailRight, upperBox.x + upperBox.width);
            const ib = Math.min(detailBottom, upperBox.y + upperBox.height);
            if (ir <= ix || ib <= iy) continue;

            // Refine occlusion against individual child element bounds inside multi-element upperLeaf
            let effectiveInterArea = (ir - ix) * (ib - iy);
            let hitCx = (ix + ir) / 2;
            let hitCy = (iy + ib) / 2;

            const childBoxes = getLeafChildShapeBoxes(upperLeaf.id);
            if (childBoxes && childBoxes.length >= 2) {
              let childInterAreaSum = 0;
              let bestChildInter = 0;
              for (const cb of childBoxes) {
                const cix = Math.max(detailBox.x, cb.x);
                const ciy = Math.max(detailBox.y, cb.y);
                const cir = Math.min(detailRight, cb.right);
                const cib = Math.min(detailBottom, cb.bottom);
                if (cir > cix && cib > ciy) {
                  const ca = (cir - cix) * (cib - ciy);
                  childInterAreaSum += ca;
                  if (ca > bestChildInter) {
                    bestChildInter = ca;
                    hitCx = (cix + cir) / 2;
                    hitCy = (ciy + cib) / 2;
                  }
                }
              }
              effectiveInterArea = Math.min(effectiveInterArea, childInterAreaSum);
            }

            const overlapRatio = effectiveInterArea / detailArea;
            if (overlapRatio >= MIN_OCCLUSION_RATIO) {
              const overlapPct = Math.round(overlapRatio * 100);
              const areaPctOfParent = Math.round((detailArea / parentArea) * 1000) / 10;

              pushDefect(`intra-occlusion:${parent.id}:${detail.id}:${upperLeaf.id}`, {
                type: 'INTRA_GROUP_OCCLUSION',
                severity: 'medium',
                groupId: parent.id,
                layerId: detail.id,
                relatedLayerId: upperLeaf.id,
                approxCoords: fmtCoords(hitCx, hitCy),
                bbox: roundBox(detailBox),
                detail: `Z-order clipping inside "${parent.id}": small detail "${detail.id}" (${areaPctOfParent}% of group area) is ${overlapPct}% overlapped by higher Z-order sibling leaf "${upperLeaf.id}".`,
                suggestedFix: `Move "${detail.id}" above "${upperLeaf.id}" in Z-order (arrange_layer / move_layer_in_tree) or trim "${upperLeaf.id}" so it does not slice "${detail.id}".`,
                metrics: {
                  overlapPct,
                  areaPctOfParent,
                },
              });
            }
          }
        }
      }
    }
  }

  // 4. Deterministic Containment Overhang Check (`CONTAINMENT_VIOLATION`, severity: 'high')
  // Checks elements/groups explicitly tagged `data-vm-inside="parentId"` against parent silhouette polygons.
  if (svg && svg.tagName.toLowerCase() === 'svg') {
    const SHAPE_SELECTOR = 'path, rect, polygon, polyline, circle, ellipse';
    const elementById = new Map<string, Element>();
    for (const el of Array.from(svg.querySelectorAll('[id]'))) {
      const id = el.getAttribute('id')?.trim();
      if (id) elementById.set(id, el);
    }

    const taggedElements = Array.from(svg.querySelectorAll('[data-vm-inside]'));
    for (let idx = 0; idx < taggedElements.length; idx++) {
      const childEl = taggedElements[idx];
      if (childEl.closest('defs')) continue;

      const ownerId =
        (childEl.tagName.toLowerCase() === 'g' ? childEl.getAttribute('id')?.trim() : undefined) ||
        getNearestManagedLayerId(childEl) ||
        `element_${idx}`;

      if (scopedIds && !scopedIds.has(ownerId)) continue;
      const ownerMeta = layerById.get(ownerId);
      if (ownerMeta && !ownerMeta.visible) continue;

      const targetParentId = (childEl.getAttribute('data-vm-inside') ?? '').trim();
      if (!targetParentId) continue;

      const parentEl = elementById.get(targetParentId);
      if (!parentEl) continue;

      // Collect parent silhouette polygons (excluding childEl itself and any tagged inner highlights)
      const parentShapes = parentEl.matches(SHAPE_SELECTOR)
        ? [parentEl]
        : Array.from(parentEl.querySelectorAll(SHAPE_SELECTOR)).filter(
            (s) =>
              !s.closest('defs') &&
              s !== childEl &&
              !childEl.contains(s) &&
              !s.hasAttribute('data-vm-inside')
          );

      const parentPolygons: Point2D[][] = [];
      for (const ps of parentShapes) {
        parentPolygons.push(...sampleShapePolygons(ps));
      }
      if (parentPolygons.length === 0) continue;

      // Skip if childEl (or an ancestor) is already clipped within the parent silhouette
      if (isElementClippedWithinPolygons(svg, childEl, parentPolygons, 2.5)) {
        continue;
      }

      // Collect sample points from childEl
      const childShapes = childEl.matches(SHAPE_SELECTOR)
        ? [childEl]
        : Array.from(childEl.querySelectorAll(SHAPE_SELECTOR)).filter((s) => !s.closest('defs'));

      const childPoints: Point2D[] = [];
      for (const cs of childShapes) {
        if (cs !== childEl && isElementClippedWithinPolygons(svg, cs, parentPolygons, 2.5)) {
          continue;
        }
        const rings = sampleShapePolygons(cs);
        for (const r of rings) childPoints.push(...r);
      }
      if (childPoints.length === 0) continue;

      const OVERHANG_TOLERANCE_PX = 2.5;
      let maxOverhang = 0;
      let outsideCount = 0;
      let worstPoint: Point2D = childPoints[0];

      for (const pt of childPoints) {
        const dist = distanceOutsidePolygons(pt, parentPolygons, OVERHANG_TOLERANCE_PX);
        if (dist > OVERHANG_TOLERANCE_PX) {
          outsideCount++;
          if (dist > maxOverhang) {
            maxOverhang = dist;
            worstPoint = pt;
          }
        }
      }

      if (outsideCount > 0) {
        const ownerBox = boxById.get(ownerId) ?? {
          x: Math.min(...childPoints.map((p) => p.x)),
          y: Math.min(...childPoints.map((p) => p.y)),
          width:
            Math.max(...childPoints.map((p) => p.x)) - Math.min(...childPoints.map((p) => p.x)),
          height:
            Math.max(...childPoints.map((p) => p.y)) - Math.min(...childPoints.map((p) => p.y)),
        };

        pushDefect(`containment:${ownerId}:${targetParentId}:${idx}`, {
          type: 'CONTAINMENT_VIOLATION',
          severity: 'high',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerId,
          relatedLayerId: targetParentId,
          approxCoords: fmtCoords(worstPoint.x, worstPoint.y),
          bbox: roundBox(ownerBox),
          detail: `Containment overhang: "${ownerId}" (tagged data-vm-inside="${targetParentId}") spills ${Math.round(maxOverhang)}px outside "${targetParentId}" (${outsideCount}/${childPoints.length} sampled points outside).`,
          suggestedFix: `Use boolean_path({ operation: "intersect", inputs: [{ layerId: "${ownerId}" }, { layerId: "${targetParentId}" }] }) or clip "${ownerId}" cleanly inside "${targetParentId}".`,
          metrics: {
            maxOverhangPx: Math.round(maxOverhang * 10) / 10,
            outsidePointCount: outsideCount,
            totalPointCount: childPoints.length,
          },
        });
      }
    }

    // Collect Structural Edges ONCE for Checks 5 & 6.
    // Strictly scoped to architectural/structural edges only:
    // <rect>, <polygon>, data-vm-plane, and long straight <path> L/H/V/Z segments (>= 60px).
    // Curved paths and short organic segments (< 60px) are excluded to prevent false positives on vases/leaves/props.
    const MIN_STRUCTURAL_EDGE_PX = 60;
    const structuralEdges: StructuralEdge[] = [];

    const allStructuralCandidates = Array.from(
      svg.querySelectorAll('rect, polygon, path, [data-vm-plane]')
    );

    for (const el of allStructuralCandidates) {
      if (el.closest('defs')) continue;
      const ownerId = getNearestManagedLayerId(el);
      if (!ownerId) continue;

      const ownerMeta = layerById.get(ownerId);
      if (ownerMeta && !ownerMeta.visible) continue;

      const isBgOrLight =
        hasExcludedNonStructuralAncestor(ownerMeta, layerById, boxById, artboardArea) ||
        hasExcludedDomRoleAncestor(el);
      const isRotated = hasRotateTransformOnSelfOrAncestor(el);

      const mat = getWorldMatrix(el);
      const tag = el.tagName.toLowerCase();

      const planeAttr = el.getAttribute('data-vm-plane');
      if (planeAttr) {
        const nums = planeAttr.split(/[\s,]+/).map(Number);
        if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
          const edge = makeStructuralEdge(
            ownerId,
            isBgOrLight,
            isRotated,
            applyMatrix(mat, nums[0], nums[1]),
            applyMatrix(mat, nums[2], nums[3]),
            MIN_STRUCTURAL_EDGE_PX
          );
          if (edge) structuralEdges.push(edge);
        }
      }

      if (tag === 'rect') {
        const x = parseFloat(el.getAttribute('x') ?? '0');
        const y = parseFloat(el.getAttribute('y') ?? '0');
        const w = parseFloat(el.getAttribute('width') ?? '0');
        const h = parseFloat(el.getAttribute('height') ?? '0');
        const rx = parseFloat(el.getAttribute('rx') ?? '0') || 0;
        const ry = parseFloat(el.getAttribute('ry') ?? '0') || 0;
        // Skip rounded cards/badges (rx > 2 or ry > 2) so curved card corners never trigger false MITER_STEP_MISMATCH
        if (w >= MIN_STRUCTURAL_EDGE_PX && h > 0 && rx <= 2 && ry <= 2) {
          const topE = makeStructuralEdge(
            ownerId,
            isBgOrLight,
            isRotated,
            applyMatrix(mat, x, y),
            applyMatrix(mat, x + w, y),
            MIN_STRUCTURAL_EDGE_PX
          );
          const botE = makeStructuralEdge(
            ownerId,
            isBgOrLight,
            isRotated,
            applyMatrix(mat, x, y + h),
            applyMatrix(mat, x + w, y + h),
            MIN_STRUCTURAL_EDGE_PX
          );
          if (topE) structuralEdges.push(topE);
          if (botE) structuralEdges.push(botE);
        }
      } else if (tag === 'polygon') {
        const pts = parsePointsAttr(el.getAttribute('points') ?? '').map((p) =>
          applyMatrix(mat, p.x, p.y)
        );
        for (let k = 0; k < pts.length; k++) {
          const edge = makeStructuralEdge(
            ownerId,
            isBgOrLight,
            isRotated,
            pts[k],
            pts[(k + 1) % pts.length],
            MIN_STRUCTURAL_EDGE_PX
          );
          if (edge) structuralEdges.push(edge);
        }
      } else if (tag === 'path') {
        const d = (el.getAttribute('d') ?? '').trim();
        if (d) {
          const { straightSegments } = samplePathGeometry(d, mat);
          for (const seg of straightSegments) {
            const edge = makeStructuralEdge(
              ownerId,
              isBgOrLight,
              isRotated,
              seg.a,
              seg.b,
              MIN_STRUCTURAL_EDGE_PX
            );
            if (edge) structuralEdges.push(edge);
          }
        }
      }
    }

    // 5. Structural Miter/Step Mismatch Check (`MITER_STEP_MISMATCH`, severity: 'medium')
    // Flags 2–30px vertical step mismatches where two structural edges from different non-backdrop,
    // non-organic architectural/furniture layers meet end-to-end horizontally within <= 4px at a shared corner X.
    // Exempts elements/ancestors with `rotate(...)` transforms (e.g., clock hands, angled needles).
    const miterEdges = structuralEdges.filter(
      (e) =>
        !e.isBackdropOrLighting &&
        !e.hasRotateTransform &&
        !isNaturalOrganicLayerOrAncestor(e.ownerId, layerById) &&
        (!scopedIds || scopedIds.has(e.ownerId))
    );

    const CORNER_X_TOL = 4;
    const MIN_STEP_Y = 2;
    const MAX_STEP_Y = 30;
    const FLUSH_Y_TOL = 1.5;

    // Pre-scan exact flush joints (<= 1.5px vertical delta at the same corner X) between layer pairs.
    // If two layers (e.g. a 2-point wall box and its projected cornice/facade overlay) already meet
    // cleanly flush at corner X, do not flag secondary trim/cornice edges at that same X as a miter step defect.
    const flushJointBuckets = new Set<string>();
    for (let i = 0; i < miterEdges.length; i++) {
      const a = miterEdges[i];
      for (let j = i + 1; j < miterEdges.length; j++) {
        const b = miterEdges[j];
        if (a.ownerId === b.ownerId) continue;
        if (Math.abs(a.x2 - b.x1) <= CORNER_X_TOL && Math.abs(a.y2 - b.y1) <= FLUSH_Y_TOL) {
          const pk = [a.ownerId, b.ownerId].sort().join('::');
          const jx = (a.x2 + b.x1) / 2;
          flushJointBuckets.add(`${pk}:${Math.round(jx / 10)}`);
        } else if (Math.abs(b.x2 - a.x1) <= CORNER_X_TOL && Math.abs(b.y2 - a.y1) <= FLUSH_Y_TOL) {
          const pk = [a.ownerId, b.ownerId].sort().join('::');
          const jx = (b.x2 + a.x1) / 2;
          flushJointBuckets.add(`${pk}:${Math.round(jx / 10)}`);
        }
      }
    }

    for (let i = 0; i < miterEdges.length; i++) {
      const a = miterEdges[i];
      for (let j = i + 1; j < miterEdges.length; j++) {
        const b = miterEdges[j];
        if (a.ownerId === b.ownerId) continue;

        // Check end-to-end abutment: a.right meets b.left OR b.right meets a.left
        let jointX = 0;
        let stepY = 0;
        let matched = false;

        if (Math.abs(a.x2 - b.x1) <= CORNER_X_TOL) {
          const dy = Math.abs(a.y2 - b.y1);
          if (dy >= MIN_STEP_Y && dy <= MAX_STEP_Y) {
            jointX = (a.x2 + b.x1) / 2;
            stepY = dy;
            matched = true;
          }
        } else if (Math.abs(b.x2 - a.x1) <= CORNER_X_TOL) {
          const dy = Math.abs(b.y2 - a.y1);
          if (dy >= MIN_STEP_Y && dy <= MAX_STEP_Y) {
            jointX = (b.x2 + a.x1) / 2;
            stepY = dy;
            matched = true;
          }
        }

        if (matched) {
          const pairKey = [a.ownerId, b.ownerId].sort().join('::');
          const cornerBucket = Math.round(jointX / 10);
          if (flushJointBuckets.has(`${pairKey}:${cornerBucket}`)) continue;
          const ownerMeta = layerById.get(a.ownerId);
          const jointY =
            Math.abs(a.x2 - b.x1) <= CORNER_X_TOL ? (a.y2 + b.y1) / 2 : (b.y2 + a.y1) / 2;
          const bBox = boxById.get(a.ownerId) ?? {
            x: jointX - 10,
            y: jointY - 10,
            width: 20,
            height: 20,
          };

          pushDefect(`miter:${pairKey}:${cornerBucket}`, {
            type: 'MITER_STEP_MISMATCH',
            severity: 'medium',
            groupId: ownerMeta?.parentId ?? undefined,
            layerId: a.ownerId,
            relatedLayerId: b.ownerId,
            approxCoords: fmtCoords(jointX, jointY),
            bbox: roundBox(bBox),
            detail: `Structural miter step mismatch (${Math.round(stepY)}px vertical step) where "${a.ownerId}" meets "${b.ownerId}" at x≈${Math.round(jointX)}.`,
            suggestedFix: `Align the meeting corner Y coordinates of "${a.ownerId}" and "${b.ownerId}" (or generate both with create_perspective_box / mount_on_plane) so the miter joins seamlessly.`,
            metrics: {
              stepYPx: Math.round(stepY * 10) / 10,
              cornerX: Math.round(jointX),
            },
          });
        }
      }
    }

    // 6. Sloped Surface Flat Shadow Check (`SLOPED_SURFACE_FLAT_SHADOW`, severity: 'medium')
    // Detects flat horizontal shadow ellipses (|rot| < 2°) resting across sloped structural edges (|slopeDeg| > 4°).
    // Strictly exclude `lighting` (sunbeams/light cones) and `backdrop` (walls/hills) layers as supporting surfaces.
    const slopedEdges = structuralEdges.filter((e) => {
      if (e.isBackdropOrLighting) return false;
      const edgeOwner = layerById.get(e.ownerId);
      if (edgeOwner?.role === 'lighting' || edgeOwner?.role === 'backdrop') return false;
      return Math.abs(e.slopeDeg) > 4 && Math.abs(e.slopeDeg) < 65;
    });

    if (slopedEdges.length > 0) {
      for (const el of Array.from(svg.querySelectorAll('ellipse'))) {
        if (el.closest('defs')) continue;
        const ownerId = getNearestManagedLayerId(el);
        if (!ownerId) continue;
        if (scopedIds && !scopedIds.has(ownerId)) continue;

        const ownerMeta = layerById.get(ownerId);
        if (ownerMeta && !ownerMeta.visible) continue;

        const rx = parseFloat(el.getAttribute('rx') ?? '0');
        const ry = parseFloat(el.getAttribute('ry') ?? '0');
        if (!(rx > 0 && ry > 0)) continue;

        const roleAttr = (el.getAttribute('data-vm-role') ?? '').toLowerCase();
        const opAttr = parseFloat(
          el.getAttribute('opacity') ?? el.getAttribute('fill-opacity') ?? '1'
        );
        const isShadowEllipse =
          roleAttr === 'shadow' ||
          Boolean(ownerMeta && isLightingOrShadowLayer(ownerMeta)) ||
          (rx > ry * 1.8 && Number.isFinite(opAttr) && opAttr < 0.75);

        if (!isShadowEllipse) continue;

        const mat = getWorldMatrix(el);
        const rotDeg = getMatrixXAxisAngleDeg(mat);
        if (Math.abs(rotDeg) >= 2) continue;

        const localCx = parseFloat(el.getAttribute('cx') ?? '0');
        const localCy = parseFloat(el.getAttribute('cy') ?? '0');
        const worldCenter = applyMatrix(mat, localCx, localCy);
        const worldScaleY = Math.hypot(mat[2], mat[3]) || 1;
        const worldRy = ry * worldScaleY;
        const worldScaleX = Math.hypot(mat[0], mat[1]) || 1;
        const worldRx = rx * worldScaleX;

        for (const edge of slopedEdges) {
          if (edge.ownerId === ownerId) continue;
          if (worldCenter.x < edge.x1 - 10 || worldCenter.x > edge.x2 + 10) continue;

          const edgeDx = edge.x2 - edge.x1;
          if (Math.abs(edgeDx) < 1e-4) continue;
          const t = (worldCenter.x - edge.x1) / edgeDx;
          const edgeY = edge.y1 + (edge.y2 - edge.y1) * t;
          const verticalDist = Math.abs(worldCenter.y - edgeY);

          if (verticalDist <= Math.max(worldRy * 2.5, 24)) {
            pushDefect(`flat-shadow:${ownerId}:${edge.ownerId}`, {
              type: 'SLOPED_SURFACE_FLAT_SHADOW',
              severity: 'medium',
              groupId: ownerMeta?.parentId ?? undefined,
              layerId: ownerId,
              relatedLayerId: edge.ownerId,
              approxCoords: fmtCoords(worldCenter.x, worldCenter.y),
              bbox: roundBox({
                x: worldCenter.x - worldRx,
                y: worldCenter.y - worldRy,
                width: worldRx * 2,
                height: worldRy * 2,
              }),
              detail: `Flat horizontal shadow ellipse (rotation ${rotDeg.toFixed(1)}°) in "${ownerId}" crosses sloped surface edge in "${edge.ownerId}" (${edge.slopeDeg.toFixed(1)}°).`,
              suggestedFix: `Rotate the contact shadow ellipse by ${edge.slopeDeg.toFixed(1)}° around (${Math.round(worldCenter.x)}, ${Math.round(worldCenter.y)}) or regenerate it via mount_on_plane.`,
              metrics: {
                shadowRotDeg: Math.round(rotDeg * 10) / 10,
                surfaceSlopeDeg: Math.round(edge.slopeDeg * 10) / 10,
              },
            });
            break;
          }
        }
      }
    }
  }

  // Sort high -> medium -> low
  const rank: Record<SeamDefect['severity'], number> = { high: 0, medium: 1, low: 2 };
  defects.sort((a, b) => rank[a.severity] - rank[b.severity]);

  const highCount = defects.filter((d) => d.severity === 'high').length;
  const mediumCount = defects.filter((d) => d.severity === 'medium').length;
  const lowCount = defects.filter((d) => d.severity === 'low').length;

  const summary =
    defects.length === 0
      ? `Clean objective geometry — 0 defects across ${scopedLayers.length} checked layer(s) (bounds, stray paths, Z-order occlusion, containment, structural miters, sloped shadows).`
      : `Found ${defects.length} objective geometry/perspective bug(s) (${highCount} high, ${mediumCount} medium, ${lowCount} low).`;

  return {
    scope: targetLayerId ? 'layer' : 'scene',
    ...(targetLayerId ? { targetLayerId } : {}),
    artboard: { width: artboard.width, height: artboard.height },
    checkedGroupCount,
    checkedLayerCount: scopedLayers.length,
    defectCount: defects.length,
    highCount,
    mediumCount,
    lowCount,
    defects,
    summary,
  };
}
