/**
 * Shared spec-compliant SVG path tokenizer, command parser, arc-flag-safe number rounder,
 * and pure 2D affine matrix utilities for export, bounding-box estimation, and stock/seam audits.
 */

export interface ParsedSvgPathCommand {
  cmd: string;
  upper: string;
  rel: boolean;
  /** Numeric arguments for this command invocation (for A/a: [rx, ry, rot, largeArcFlag, sweepFlag, x, y]). */
  args: number[];
  /** Raw token strings corresponding 1-to-1 with `args` (flags are strictly '0' or '1'). */
  rawArgs: string[];
}

const ARG_COUNTS: Record<string, number> = {
  M: 2,
  L: 2,
  T: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  A: 7,
  Z: 0,
};

const CMD_RE = /^[MLCQSTAHVZmlcqstahvz]/;
const NUM_RE = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/;
const WS_COMMA_RE = /^[\s,]+/;

/**
 * Parses an SVG `<path d="...">` attribute into individual command invocations per the W3C SVG
 * path grammar — properly reading elliptical arc `large-arc-flag` and `sweep-flag` as single
 * `'0'` or `'1'` digits even in compact notation (e.g. `A10 10 0 01100.1234 50` or `a5 5 0 10.5.5`).
 */
export function parseSvgPathCommands(d: string): ParsedSvgPathCommand[] {
  const result: ParsedSvgPathCommand[] = [];
  if (!d || typeof d !== 'string') return result;

  const len = d.length;
  let pos = 0;
  let currentCmd = '';

  const skipSeparators = () => {
    const rest = d.slice(pos);
    const m = WS_COMMA_RE.exec(rest);
    if (m) pos += m[0].length;
  };

  const readNumber = (): { raw: string; value: number } | null => {
    skipSeparators();
    if (pos >= len) return null;
    const m = NUM_RE.exec(d.slice(pos));
    if (!m) return null;
    const raw = m[0];
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value)) return null;
    pos += raw.length;
    return { raw, value };
  };

  const readArcFlag = (): { raw: '0' | '1'; value: 0 | 1 } | null => {
    skipSeparators();
    if (pos >= len) return null;
    const ch = d[pos];
    if (ch !== '0' && ch !== '1') return null;
    pos += 1;
    return { raw: ch, value: ch === '1' ? 1 : 0 };
  };

  while (pos < len) {
    skipSeparators();
    if (pos >= len) break;

    const cmdMatch = CMD_RE.exec(d.slice(pos));
    if (cmdMatch) {
      currentCmd = cmdMatch[0];
      pos += 1;
      if (currentCmd === 'Z' || currentCmd === 'z') {
        result.push({
          cmd: currentCmd,
          upper: 'Z',
          rel: currentCmd === 'z',
          args: [],
          rawArgs: [],
        });
        currentCmd = '';
        continue;
      }
    } else if (!currentCmd) {
      // Unrecognized leading token; advance safely to avoid infinite loop
      pos += 1;
      continue;
    }

    const upper = currentCmd.toUpperCase();
    const rel = currentCmd !== upper;
    const expected = ARG_COUNTS[upper];
    if (expected === undefined || expected === 0) {
      currentCmd = '';
      continue;
    }

    const args: number[] = [];
    const rawArgs: string[] = [];
    let failed = false;

    if (upper === 'A') {
      // A/a grammar: rx, ry, x-axis-rotation, large-arc-flag (0|1), sweep-flag (0|1), x, y
      const rx = readNumber();
      const ry = rx ? readNumber() : null;
      const rot = ry ? readNumber() : null;
      const laf = rot ? readArcFlag() : null;
      const sf = laf ? readArcFlag() : null;
      const x = sf ? readNumber() : null;
      const y = x ? readNumber() : null;
      if (!rx || !ry || !rot || !laf || !sf || !x || !y) {
        failed = true;
      } else {
        args.push(rx.value, ry.value, rot.value, laf.value, sf.value, x.value, y.value);
        rawArgs.push(rx.raw, ry.raw, rot.raw, laf.raw, sf.raw, x.raw, y.raw);
      }
    } else {
      for (let k = 0; k < expected; k++) {
        const num = readNumber();
        if (!num) {
          failed = true;
          break;
        }
        args.push(num.value);
        rawArgs.push(num.raw);
      }
    }

    if (failed) {
      // If another command letter follows immediately (e.g. `M 0 0 L 10 10` after trailing space), let the loop read it
      skipSeparators();
      if (pos < len && CMD_RE.test(d.slice(pos))) {
        currentCmd = '';
        continue;
      }
      break;
    }

    result.push({
      cmd: currentCmd,
      upper,
      rel,
      args,
      rawArgs,
    });

    // Per SVG spec, subsequent coordinate pairs after M/m are implicit L/l
    if (upper === 'M') {
      currentCmd = rel ? 'l' : 'L';
    }
  }

  return result;
}

function cleanRoundedFloat(n: number, decimals: number): string {
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(n * factor) / factor;
  if (Object.is(rounded, -0) || Math.abs(rounded) < 1e-12) return '0';
  return String(rounded);
}

/**
 * Rounds noisy floating-point numbers (3+ decimal places or scientific notation) in SVG path `d`
 * data while strictly preserving elliptical arc `large-arc-flag` and `sweep-flag` bits (`0`/`1`).
 */
export function roundSvgPathDataNumbers(d: string, decimals = 2): string {
  if (!d || !/(?:\.\d{3,}|[eE][+-]?\d+)/.test(d)) return d;

  const commands = parseSvgPathCommands(d);
  if (commands.length === 0) return d;

  const parts: string[] = [];
  for (const item of commands) {
    if (item.upper === 'Z') {
      parts.push(item.cmd);
      continue;
    }
    const formattedArgs = item.rawArgs.map((raw, idx) => {
      // Never touch arc flags at indices 3 and 4
      if (item.upper === 'A' && (idx === 3 || idx === 4)) {
        return raw;
      }
      if (!/(?:\.\d{3,}|[eE][+-]?\d+)/.test(raw)) {
        return raw;
      }
      const num = item.args[idx];
      if (!Number.isFinite(num)) return raw;
      return cleanRoundedFloat(num, decimals);
    });
    parts.push(`${item.cmd}${formattedArgs.join(' ')}`);
  }

  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Pure 2D Affine Matrix Utilities (environment-independent, no DOMMatrix needed)
// Matrix2D = [a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f
// ---------------------------------------------------------------------------

export type Matrix2D = [number, number, number, number, number, number];

export const IDENTITY_MATRIX_2D: Matrix2D = [1, 0, 0, 1, 0, 0];

export function mulMatrix2D(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function applyMatrix2D(m: Matrix2D, x: number, y: number): { x: number; y: number } {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

export function invertMatrix2D(m: Matrix2D): Matrix2D | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-10) return null;
  const invDet = 1 / det;
  const a = m[3] * invDet;
  const b = -m[1] * invDet;
  const c = -m[2] * invDet;
  const d = m[0] * invDet;
  const e = -(a * m[4] + c * m[5]);
  const f = -(b * m[4] + d * m[5]);
  return [a, b, c, d, e, f];
}

export function isIdentityMatrix2D(m: Matrix2D, eps = 1e-5): boolean {
  return (
    Math.abs(m[0] - 1) <= eps &&
    Math.abs(m[1]) <= eps &&
    Math.abs(m[2]) <= eps &&
    Math.abs(m[3] - 1) <= eps &&
    Math.abs(m[4]) <= eps &&
    Math.abs(m[5]) <= eps
  );
}

/**
 * Parses a full SVG `transform="..."` attribute list into a single 2D affine matrix.
 * Supports chained `translate`, `scale`, `rotate(a[, cx, cy])`, `skewX`, `skewY`, and `matrix`.
 */
export function parseSvgTransformToMatrix2D(attr: string | null): Matrix2D {
  if (!attr || !attr.trim()) return IDENTITY_MATRIX_2D;
  let mat: Matrix2D = IDENTITY_MATRIX_2D;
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
        next = mulMatrix2D(mulMatrix2D([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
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
      mat = mulMatrix2D(mat, next);
    }
  }
  return mat;
}

/**
 * Computes the cumulative world-space 2D affine matrix from `<svg>` down to `el` (inclusive).
 */
export function getElementWorldMatrix2D(el: Element): Matrix2D {
  const chain: Matrix2D[] = [];
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const tf = curr.getAttribute('transform');
    if (tf && tf.trim()) {
      chain.push(parseSvgTransformToMatrix2D(tf));
    }
    curr = curr.parentElement;
  }
  let acc: Matrix2D = IDENTITY_MATRIX_2D;
  for (let i = chain.length - 1; i >= 0; i--) {
    acc = mulMatrix2D(acc, chain[i]);
  }
  return acc;
}

/**
 * Transforms a local axis-aligned bounding box through a 2D affine matrix by mapping all 4 corners
 * and computing the enclosing world-space AABB.
 */
export function transformLocalBoundsByMatrix2D(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  m: Matrix2D
): { minX: number; minY: number; maxX: number; maxY: number } {
  const p1 = applyMatrix2D(m, bounds.minX, bounds.minY);
  const p2 = applyMatrix2D(m, bounds.maxX, bounds.minY);
  const p3 = applyMatrix2D(m, bounds.minX, bounds.maxY);
  const p4 = applyMatrix2D(m, bounds.maxX, bounds.maxY);
  return {
    minX: Math.min(p1.x, p2.x, p3.x, p4.x),
    minY: Math.min(p1.y, p2.y, p3.y, p4.y),
    maxX: Math.max(p1.x, p2.x, p3.x, p4.x),
    maxY: Math.max(p1.y, p2.y, p3.y, p4.y),
  };
}

interface EllipticalArcCenterParams {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  cosPhi: number;
  sinPhi: number;
  theta1: number;
  dTheta: number;
}

function resolveEllipticalArcCenterParams(
  x1: number,
  y1: number,
  rawRx: number,
  rawRy: number,
  xAxisRotationDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number
): EllipticalArcCenterParams | null {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return null;
  let rx = Math.abs(rawRx);
  let ry = Math.abs(rawRy);
  if (rx < 1e-6 || ry < 1e-6) return null;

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
  const largeArc = largeArcFlag !== 0;
  const sweep = sweepFlag !== 0;
  const coef = (largeArc === sweep ? -1 : 1) * (den > 1e-12 ? Math.sqrt(num / den) : 0);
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
  if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
  else if (sweep && dTheta < 0) dTheta += Math.PI * 2;

  return { cx, cy, rx, ry, cosPhi, sinPhi, theta1, dTheta };
}

/**
 * SVG 1.1 F.6.5 endpoint-to-center elliptical arc sampler.
 */
export function sampleEllipticalArcPoints(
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
): Array<{ x: number; y: number }> {
  const arc = resolveEllipticalArcCenterParams(
    x1,
    y1,
    rawRx,
    rawRy,
    xAxisRotationDeg,
    largeArcFlag,
    sweepFlag,
    x2,
    y2
  );
  if (!arc) return [{ x: x2, y: y2 }];

  const { cx, cy, rx, ry, cosPhi, sinPhi, theta1, dTheta } = arc;
  const out: Array<{ x: number; y: number }> = [];
  const count = Math.max(
    4,
    Math.min(24, Math.ceil((Math.abs(dTheta) / (Math.PI / 2)) * Math.max(4, steps / 2)))
  );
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
 * Computes the exact tight axis-aligned bounding box of an SVG elliptical arc segment (`A`/`a`)
 * using SVG 1.1 F.6.5 center parameterization and analytical X/Y extrema.
 */
export function computeEllipticalArcBounds(
  x1: number,
  y1: number,
  rawRx: number,
  rawRy: number,
  xAxisRotationDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Math.min(x1, x2);
  let minY = Math.min(y1, y2);
  let maxX = Math.max(x1, x2);
  let maxY = Math.max(y1, y2);

  const arc = resolveEllipticalArcCenterParams(
    x1,
    y1,
    rawRx,
    rawRy,
    xAxisRotationDeg,
    largeArcFlag,
    sweepFlag,
    x2,
    y2
  );
  if (!arc) {
    return { minX, minY, maxX, maxY };
  }

  const { cx, cy, rx, ry, cosPhi, sinPhi, theta1, dTheta } = arc;
  const TWO_PI = Math.PI * 2;
  const isAngleInSweep = (angle: number): boolean => {
    const pos = (((angle - theta1) % TWO_PI) + TWO_PI) % TWO_PI;
    if (dTheta >= 0) return pos <= dTheta + 1e-9;
    const neg = pos === 0 ? 0 : pos - TWO_PI;
    return neg >= dTheta - 1e-9;
  };

  const tX = Math.atan2(-ry * sinPhi, rx * cosPhi);
  const tY = Math.atan2(ry * cosPhi, rx * sinPhi);
  const candidates = [tX, tX + Math.PI, tY, tY + Math.PI];

  for (const t of candidates) {
    if (!isAngleInSweep(t)) continue;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const px = cx + cosPhi * rx * ct - sinPhi * ry * st;
    const py = cy + sinPhi * rx * ct + cosPhi * ry * st;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }

  return { minX, minY, maxX, maxY };
}
