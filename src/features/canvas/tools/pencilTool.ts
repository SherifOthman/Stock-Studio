import { BezierAnchor, serializeBezierToSvgPath } from './bezierPath';

export interface Point2D {
  x: number;
  y: number;
}

function perpendicularDistance(pt: Point2D, lineStart: Point2D, lineEnd: Point2D): number {
  const dx = lineEnd.x - lineStart.x;
  const dy = lineEnd.y - lineStart.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - lineStart.x, pt.y - lineStart.y);
  const t = Math.max(0, Math.min(1, ((pt.x - lineStart.x) * dx + (pt.y - lineStart.y) * dy) / lenSq));
  const projX = lineStart.x + t * dx;
  const projY = lineStart.y + t * dy;
  return Math.hypot(pt.x - projX, pt.y - projY);
}

/**
 * Ramer-Douglas-Peucker polyline simplification to remove hand tremor while preserving key corners & curves.
 */
export function simplifyRdp(points: Point2D[], epsilon: number): Point2D[] {
  if (points.length <= 2) return points;

  let maxDist = 0;
  let splitIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyRdp(points.slice(0, splitIdx + 1), epsilon);
    const right = simplifyRdp(points.slice(splitIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }

  return [first, last];
}

/**
 * Fits smooth cubic Bézier curves through simplified freehand points using Catmull-Rom -> Cubic Bézier conversion.
 * Produces a clean, editable SVG `<path d="...">` string compatible with Direct Selection (`A`).
 */
export function fitFreehandToBezierPath(
  rawPoints: Point2D[],
  options: {
    epsilon: number;
    closeThreshold: number;
    tension?: number;
  }
): {
  d: string;
  closed: boolean;
  anchors: BezierAnchor[];
  originX: number;
  originY: number;
} | null {
  if (rawPoints.length < 2) return null;

  // Check if user released near the starting point -> auto-close loop cleanly
  const firstRaw = rawPoints[0];
  const lastRaw = rawPoints[rawPoints.length - 1];
  let totalPathLen = 0;
  for (let i = 1; i < rawPoints.length; i++) {
    totalPathLen += Math.hypot(
      rawPoints[i].x - rawPoints[i - 1].x,
      rawPoints[i].y - rawPoints[i - 1].y
    );
  }
  if (totalPathLen < 4) return null;

  const shouldClose =
    rawPoints.length >= 6 &&
    totalPathLen > options.closeThreshold * 2.5 &&
    Math.hypot(lastRaw.x - firstRaw.x, lastRaw.y - firstRaw.y) <= options.closeThreshold;

  const workingRaw = shouldClose ? rawPoints.slice(0, -1) : rawPoints;
  const simplified = simplifyRdp(workingRaw, options.epsilon);
  if (simplified.length < 2) return null;

  const closed = shouldClose && simplified.length >= 3;
  const tension = options.tension ?? 1;
  const factor = tension / 6;
  const n = simplified.length;

  const getPt = (idx: number): Point2D => {
    if (closed) return simplified[((idx % n) + n) % n];
    return simplified[Math.max(0, Math.min(n - 1, idx))];
  };

  const anchors: BezierAnchor[] = simplified.map((pt, i) => {
    const prev = getPt(i - 1);
    const next = getPt(i + 1);
    const tx = (next.x - prev.x) * factor;
    const ty = (next.y - prev.y) * factor;

    const isEndpoint = !closed && (i === 0 || i === n - 1);
    return {
      x: pt.x,
      y: pt.y,
      inX: isEndpoint && i === 0 ? pt.x : pt.x - tx,
      inY: isEndpoint && i === 0 ? pt.y : pt.y - ty,
      outX: isEndpoint && i === n - 1 ? pt.x : pt.x + tx,
      outY: isEndpoint && i === n - 1 ? pt.y : pt.y + ty,
      smooth: !isEndpoint,
    };
  });

  const d = serializeBezierToSvgPath({ anchors, closed });
  const xs = simplified.map((p) => p.x);
  const ys = simplified.map((p) => p.y);
  const originX = Math.round(((Math.min(...xs) + Math.max(...xs)) / 2) * 10) / 10;
  const originY = Math.round(((Math.min(...ys) + Math.max(...ys)) / 2) * 10) / 10;

  return { d, closed, anchors, originX, originY };
}
