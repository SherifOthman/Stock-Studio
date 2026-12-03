/**
 * Pure Illustrator-grade Cubic Bézier Path parser, serializer, and anchor/handle manipulation engine.
 * Supports M/m, L/l, H/h, V/v, C/c, S/s, Q/q, T/t, A/a, Z/z SVG path commands.
 */

export interface BezierAnchor {
  x: number;
  y: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
  /** True when incoming & outgoing handles maintain colinear symmetry */
  smooth: boolean;
}

export interface EditablePathData {
  anchors: BezierAnchor[];
  closed: boolean;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function hasHandleOffset(anchor: BezierAnchor, which: 'in' | 'out'): boolean {
  const hx = which === 'in' ? anchor.inX : anchor.outX;
  const hy = which === 'in' ? anchor.inY : anchor.outY;
  return Math.hypot(hx - anchor.x, hy - anchor.y) > 0.75;
}

function isColinearSymmetric(a: BezierAnchor): boolean {
  const inDx = a.inX - a.x;
  const inDy = a.inY - a.y;
  const outDx = a.outX - a.x;
  const outDy = a.outY - a.y;
  const inLen = Math.hypot(inDx, inDy);
  const outLen = Math.hypot(outDx, outDy);
  if (inLen < 0.75 || outLen < 0.75) return false;
  const dot = (inDx * outDx + inDy * outDy) / (inLen * outLen);
  return dot < -0.985;
}

/**
 * Converts an SVG elliptical arc segment (x1, y1 -> x2, y2) into 1..4 exact cubic Bézier curves.
 */
function arcToCubicBeziers(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  angleDeg: number,
  largeArc: number,
  sweep: number,
  x2: number,
  y2: number
): Array<[number, number, number, number, number, number]> {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6 || (Math.abs(x1 - x2) < 1e-6 && Math.abs(y1 - y2) < 1e-6)) {
    return [[x1, y1, x2, y2, x2, y2]];
  }

  const phi = (angleDeg * Math.PI) / 180;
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
  const sign = largeArc === sweep ? -1 : 1;
  const coef = den > 1e-9 ? sign * Math.sqrt(num / den) : 0;

  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = Math.max(-1, Math.min(1, len > 1e-9 ? dot / len : 1));
    const ang = Math.acos(ratio);
    return ux * vy - uy * vx < 0 ? -ang : ang;
  };

  const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = vecAngle(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry
  );
  if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweep && dTheta < 0) dTheta += Math.PI * 2;

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const segCount = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segCount;
  const alpha = (4 / 3) * Math.tan(delta / 4);

  const mapPt = (px: number, py: number): [number, number] => [
    cx + cosPhi * rx * px - sinPhi * ry * py,
    cy + sinPhi * rx * px + cosPhi * ry * py,
  ];

  const out: Array<[number, number, number, number, number, number]> = [];
  for (let i = 0; i < segCount; i++) {
    const t1 = theta1 + i * delta;
    const t2 = t1 + delta;
    const cos1 = Math.cos(t1);
    const sin1 = Math.sin(t1);
    const cos2 = Math.cos(t2);
    const sin2 = Math.sin(t2);

    const [c1x, c1y] = mapPt(cos1 - alpha * sin1, sin1 + alpha * cos1);
    const [c2x, c2y] = mapPt(cos2 + alpha * sin2, sin2 - alpha * cos2);
    const [ex, ey] = mapPt(cos2, sin2);
    out.push([c1x, c1y, c2x, c2y, ex, ey]);
  }
  return out;
}

/**
 * Parses an SVG path `d` attribute into editable cubic Bézier anchors.
 * Note: For compound multi-subpath `d` strings, parses the first primary subpath cleanly.
 */
export function parseSvgPathToBezier(d: string): EditablePathData | null {
  if (!d || !d.trim()) return null;
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return null;

  const anchors: BezierAnchor[] = [];
  let closed = false;
  let i = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let lastCubicC2X = 0;
  let lastCubicC2Y = 0;
  let lastQuadCx = 0;
  let lastQuadCy = 0;
  let prevCmd = '';
  let startedSubpath = false;

  const nextNum = () => {
    const v = parseFloat(tokens[i++]);
    return Number.isFinite(v) ? v : 0;
  };
  /**
   * SVG 1.1 path grammar allows compact arc flags with no separating whitespace
   * (e.g., `A 50 50 0 01100 50` or `a 50 50 0 10-100 0`).
   * Consumes a single '0'/'1' flag character and preserves any remaining digits/number on the token stream.
   */
  const nextArcFlag = (): number => {
    const tok = tokens[i];
    if (tok === undefined) return 0;
    if (tok === '0' || tok === '1') {
      i++;
      return tok === '1' ? 1 : 0;
    }
    if (tok.length > 1 && (tok[0] === '0' || tok[0] === '1')) {
      const flag = tok[0] === '1' ? 1 : 0;
      const rest = tok.slice(1);
      // Replace current token with the remaining suffix (which may itself be another flag + coordinate)
      tokens[i] = rest;
      return flag;
    }
    return nextNum() ? 1 : 0;
  };
  const hasNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);

  const addLineSegment = (nx: number, ny: number) => {
    anchors.push({ x: nx, y: ny, inX: nx, inY: ny, outX: nx, outY: ny, smooth: false });
    curX = nx;
    curY = ny;
  };

  const addCubicSegment = (
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    nx: number,
    ny: number
  ) => {
    const prev = anchors[anchors.length - 1];
    if (prev) {
      prev.outX = c1x;
      prev.outY = c1y;
    }
    anchors.push({
      x: nx,
      y: ny,
      inX: c2x,
      inY: c2y,
      outX: nx,
      outY: ny,
      smooth: false,
    });
    lastCubicC2X = c2x;
    lastCubicC2Y = c2y;
    curX = nx;
    curY = ny;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      break;
    }

    const isRel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === 'M') {
      if (startedSubpath && anchors.length >= 2) {
        // Only edit the first subpath to avoid merging disjoint compound paths
        break;
      }
      const x = nextNum() + (isRel ? curX : 0);
      const y = nextNum() + (isRel ? curY : 0);
      anchors.push({ x, y, inX: x, inY: y, outX: x, outY: y, smooth: false });
      curX = x;
      curY = y;
      startedSubpath = true;
      prevCmd = upper;
      cmd = isRel ? 'l' : 'L';
      continue;
    }

    if (upper === 'Z') {
      closed = true;
      prevCmd = 'Z';
      break;
    }

    if (upper === 'L') {
      while (hasNum()) {
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        addLineSegment(x, y);
        prevCmd = 'L';
      }
      continue;
    }

    if (upper === 'H') {
      while (hasNum()) {
        const x = nextNum() + (isRel ? curX : 0);
        addLineSegment(x, curY);
        prevCmd = 'H';
      }
      continue;
    }

    if (upper === 'V') {
      while (hasNum()) {
        const y = nextNum() + (isRel ? curY : 0);
        addLineSegment(curX, y);
        prevCmd = 'V';
      }
      continue;
    }

    if (upper === 'C') {
      while (hasNum()) {
        const c1x = nextNum() + (isRel ? curX : 0);
        const c1y = nextNum() + (isRel ? curY : 0);
        const c2x = nextNum() + (isRel ? curX : 0);
        const c2y = nextNum() + (isRel ? curY : 0);
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        addCubicSegment(c1x, c1y, c2x, c2y, x, y);
        prevCmd = 'C';
      }
      continue;
    }

    if (upper === 'S') {
      while (hasNum()) {
        const c1x = prevCmd === 'C' || prevCmd === 'S' ? 2 * curX - lastCubicC2X : curX;
        const c1y = prevCmd === 'C' || prevCmd === 'S' ? 2 * curY - lastCubicC2Y : curY;
        const c2x = nextNum() + (isRel ? curX : 0);
        const c2y = nextNum() + (isRel ? curY : 0);
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        addCubicSegment(c1x, c1y, c2x, c2y, x, y);
        prevCmd = 'S';
      }
      continue;
    }

    if (upper === 'Q') {
      while (hasNum()) {
        const qx = nextNum() + (isRel ? curX : 0);
        const qy = nextNum() + (isRel ? curY : 0);
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        const c1x = curX + (2 / 3) * (qx - curX);
        const c1y = curY + (2 / 3) * (qy - curY);
        const c2x = x + (2 / 3) * (qx - x);
        const c2y = y + (2 / 3) * (qy - y);
        addCubicSegment(c1x, c1y, c2x, c2y, x, y);
        lastQuadCx = qx;
        lastQuadCy = qy;
        prevCmd = 'Q';
      }
      continue;
    }

    if (upper === 'T') {
      while (hasNum()) {
        const qx = prevCmd === 'Q' || prevCmd === 'T' ? 2 * curX - lastQuadCx : curX;
        const qy = prevCmd === 'Q' || prevCmd === 'T' ? 2 * curY - lastQuadCy : curY;
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        const c1x = curX + (2 / 3) * (qx - curX);
        const c1y = curY + (2 / 3) * (qy - curY);
        const c2x = x + (2 / 3) * (qx - x);
        const c2y = y + (2 / 3) * (qy - y);
        addCubicSegment(c1x, c1y, c2x, c2y, x, y);
        lastQuadCx = qx;
        lastQuadCy = qy;
        prevCmd = 'T';
      }
      continue;
    }

    if (upper === 'A') {
      while (hasNum()) {
        const rx = nextNum();
        const ry = nextNum();
        const rot = nextNum();
        const largeArc = nextArcFlag();
        const sweep = nextArcFlag();
        const x = nextNum() + (isRel ? curX : 0);
        const y = nextNum() + (isRel ? curY : 0);
        const cubics = arcToCubicBeziers(curX, curY, rx, ry, rot, largeArc, sweep, x, y);
        for (const [c1x, c1y, c2x, c2y, ex, ey] of cubics) {
          addCubicSegment(c1x, c1y, c2x, c2y, ex, ey);
        }
        prevCmd = 'A';
      }
      continue;
    }

    // Unknown command fallback
    break;
  }

  if (anchors.length < 2) return null;

  // If closed and last anchor duplicates the first anchor's coordinates, merge its `in` handle into anchor[0]
  if (closed && anchors.length >= 3) {
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < 0.8) {
      first.inX = last.inX;
      first.inY = last.inY;
      anchors.pop();
    }
  }

  // Detect smooth symmetry for each anchor
  for (const a of anchors) {
    a.smooth = isColinearSymmetric(a);
  }

  return { anchors, closed };
}

/**
 * Serializes editable cubic Bézier anchors back into a clean SVG `d` string.
 */
export function serializeBezierToSvgPath(data: EditablePathData): string {
  const { anchors, closed } = data;
  if (anchors.length === 0) return '';

  let d = `M ${r1(anchors[0].x)} ${r1(anchors[0].y)}`;

  const appendSegment = (a: BezierAnchor, b: BezierAnchor) => {
    if (hasHandleOffset(a, 'out') || hasHandleOffset(b, 'in')) {
      return ` C ${r1(a.outX)} ${r1(a.outY)}, ${r1(b.inX)} ${r1(b.inY)}, ${r1(b.x)} ${r1(b.y)}`;
    }
    return ` L ${r1(b.x)} ${r1(b.y)}`;
  };

  for (let i = 1; i < anchors.length; i++) {
    d += appendSegment(anchors[i - 1], anchors[i]);
  }
  if (closed && anchors.length >= 2) {
    d += appendSegment(anchors[anchors.length - 1], anchors[0]) + ' Z';
  }
  return d;
}

/**
 * Converts a `<polygon>` or `<polyline>` `points` attribute into EditablePathData.
 */
export function parsePolygonPointsToBezier(pointsAttr: string, closed: boolean): EditablePathData | null {
  const nums = pointsAttr
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  if (nums.length < 4) return null;
  const anchors: BezierAnchor[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = nums[i];
    const y = nums[i + 1];
    anchors.push({ x, y, inX: x, inY: y, outX: x, outY: y, smooth: false });
  }
  return anchors.length >= 2 ? { anchors, closed } : null;
}

/**
 * Moves an anchor and carries its incoming & outgoing handles by (dx, dy).
 */
export function moveBezierAnchor(
  anchors: BezierAnchor[],
  index: number,
  dx: number,
  dy: number
): BezierAnchor[] {
  return anchors.map((a, idx) =>
    idx === index
      ? {
          ...a,
          x: a.x + dx,
          y: a.y + dy,
          inX: a.inX + dx,
          inY: a.inY + dy,
          outX: a.outX + dx,
          outY: a.outY + dy,
        }
      : a
  );
}

/**
 * Moves an `in` or `out` Bézier control handle.
 * - Normal drag: mirrors the opposite handle direction symmetrically when `smooth` is true (or both handles exist).
 * - `breakSymmetry` (Alt+Drag): moves ONLY the dragged handle and marks `smooth = false` (cusp/corner curve).
 */
export function moveBezierHandle(
  anchors: BezierAnchor[],
  index: number,
  which: 'in' | 'out',
  targetX: number,
  targetY: number,
  breakSymmetry: boolean
): BezierAnchor[] {
  return anchors.map((a, idx) => {
    if (idx !== index) return a;
    if (breakSymmetry) {
      return which === 'in'
        ? { ...a, inX: targetX, inY: targetY, smooth: false }
        : { ...a, outX: targetX, outY: targetY, smooth: false };
    }

    const dx = targetX - a.x;
    const dy = targetY - a.y;
    const len = Math.hypot(dx, dy);

    if (which === 'in') {
      if (a.smooth) {
        const oppLen = Math.hypot(a.outX - a.x, a.outY - a.y);
        const useLen = oppLen > 0.75 ? oppLen : len;
        const ux = len > 1e-4 ? -dx / len : 0;
        const uy = len > 1e-4 ? -dy / len : 0;
        return {
          ...a,
          inX: targetX,
          inY: targetY,
          outX: a.x + ux * useLen,
          outY: a.y + uy * useLen,
          smooth: true,
        };
      }
      return { ...a, inX: targetX, inY: targetY };
    } else {
      if (a.smooth) {
        const oppLen = Math.hypot(a.inX - a.x, a.inY - a.y);
        const useLen = oppLen > 0.75 ? oppLen : len;
        const ux = len > 1e-4 ? -dx / len : 0;
        const uy = len > 1e-4 ? -dy / len : 0;
        return {
          ...a,
          outX: targetX,
          outY: targetY,
          inX: a.x + ux * useLen,
          inY: a.y + uy * useLen,
          smooth: true,
        };
      }
      return { ...a, outX: targetX, outY: targetY };
    }
  });
}

/**
 * Alt + Click on an anchor: converts between sharp corner point (handles collapsed)
 * and smooth symmetric Bézier point (tangent computed from adjacent anchors).
 */
export function toggleBezierAnchorSmooth(
  anchors: BezierAnchor[],
  index: number,
  closed: boolean
): BezierAnchor[] {
  const n = anchors.length;
  if (index < 0 || index >= n) return anchors;

  return anchors.map((a, idx) => {
    if (idx !== index) return a;
    const hasHandles = hasHandleOffset(a, 'in') || hasHandleOffset(a, 'out');
    if (hasHandles) {
      // Convert smooth/curved point -> sharp corner point
      return {
        ...a,
        inX: a.x,
        inY: a.y,
        outX: a.x,
        outY: a.y,
        smooth: false,
      };
    }

    // Convert sharp corner point -> smooth symmetric Bézier point
    const prev = idx > 0 ? anchors[idx - 1] : closed ? anchors[n - 1] : null;
    const next = idx < n - 1 ? anchors[idx + 1] : closed ? anchors[0] : null;

    let tx = 1;
    let ty = 0;
    let handleLen = 80;

    if (prev && next) {
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const d = Math.hypot(dx, dy);
      if (d > 1e-4) {
        tx = dx / d;
        ty = dy / d;
      }
      const dPrev = Math.hypot(a.x - prev.x, a.y - prev.y);
      const dNext = Math.hypot(next.x - a.x, next.y - a.y);
      handleLen = Math.max(16, Math.min(dPrev, dNext) * 0.32);
    } else if (next) {
      const dx = next.x - a.x;
      const dy = next.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d > 1e-4) {
        tx = dx / d;
        ty = dy / d;
      }
      handleLen = Math.max(16, d * 0.28);
    } else if (prev) {
      const dx = a.x - prev.x;
      const dy = a.y - prev.y;
      const d = Math.hypot(dx, dy);
      if (d > 1e-4) {
        tx = dx / d;
        ty = dy / d;
      }
      handleLen = Math.max(16, d * 0.28);
    }

    return {
      ...a,
      inX: a.x - tx * handleLen,
      inY: a.y - ty * handleLen,
      outX: a.x + tx * handleLen,
      outY: a.y + ty * handleLen,
      smooth: true,
    };
  });
}

/**
 * Deletes an anchor cleanly while keeping the path valid (minimum 2 anchors).
 */
export function deleteBezierAnchor(
  data: EditablePathData,
  index: number
): EditablePathData | null {
  if (data.anchors.length <= 2) return null;
  if (index < 0 || index >= data.anchors.length) return data;
  const nextAnchors = data.anchors.filter((_, idx) => idx !== index);
  const closed = data.closed && nextAnchors.length >= 3;
  return { anchors: nextAnchors, closed };
}

/**
 * Constrains a dragged point to 45°/90° angles relative to its origin when Shift is held.
 */
export function constrainAnchorDrag45(
  originX: number,
  originY: number,
  targetX: number,
  targetY: number
): { x: number; y: number } {
  const dx = targetX - originX;
  const dy = targetY - originY;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.5) return { x: targetX, y: targetY };
  const angle = Math.atan2(dy, dx);
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  return {
    x: originX + Math.cos(snapped) * dist,
    y: originY + Math.sin(snapped) * dist,
  };
}
