import {
  buildPathElement,
  escapeXmlAttr,
  GeometryBBox,
  GeometryPathInput,
  GeometryStyleOptions,
  importInputToPathItems,
  rectToBBox,
  roundCoord,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';

export interface Vec2 {
  x: number;
  y: number;
}

export interface Quad2D {
  tl: Vec2;
  tr: Vec2;
  br: Vec2;
  bl: Vec2;
}

// =========================================================================
// Shared Pure-Math Helpers (Deterministic PRNG, Color Lerp, BBox)
// =========================================================================

function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseHexColor(hex: string): { r: number; g: number; b: number } | null {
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

function computePointsBBox(points: Vec2[]): GeometryBBox {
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

function lineIntersection2D(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): Vec2 | null {
  const x1 = a1.x;
  const y1 = a1.y;
  const x2 = a2.x;
  const y2 = a2.y;
  const x3 = b1.x;
  const y3 = b1.y;
  const x4 = b2.x;
  const y4 = b2.y;

  const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(denom) < 1e-8) return null;

  const px =
    ((x1 * y2 - y1 * x2) * (x3 - x4) - (x1 - x2) * (x3 * y4 - y3 * x4)) / denom;
  const py =
    ((x1 * y2 - y1 * x2) * (y3 - y4) - (y1 - y2) * (x3 * y4 - y3 * x4)) / denom;

  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  return { x: px, y: py };
}

function quadToClosedPathD(q: Quad2D): string {
  return [
    `M ${roundCoord(q.tl.x)} ${roundCoord(q.tl.y)}`,
    `L ${roundCoord(q.tr.x)} ${roundCoord(q.tr.y)}`,
    `L ${roundCoord(q.br.x)} ${roundCoord(q.br.y)}`,
    `L ${roundCoord(q.bl.x)} ${roundCoord(q.bl.y)}`,
    'Z',
  ].join(' ');
}

function roundVec2(p: Vec2): Vec2 {
  return { x: roundCoord(p.x), y: roundCoord(p.y) };
}

function roundQuad(q: Quad2D): Quad2D {
  return {
    tl: roundVec2(q.tl),
    tr: roundVec2(q.tr),
    br: roundVec2(q.br),
    bl: roundVec2(q.bl),
  };
}

// =========================================================================
// 1. create_2pt_perspective_box — Exact 2-Point Architectural Box Solver
// =========================================================================

export interface Perspective2PtBoxInput {
  vpLeft: Vec2;
  vpRight: Vec2;
  frontEdge: {
    x: number;
    topY: number;
    bottomY: number;
  };
  leftWidthRatio?: number;
  rightWidthRatio?: number;
  colors?: {
    left?: string;
    right?: string;
    top?: string;
    bottom?: string;
  };
}

export interface Perspective2PtBoxResult {
  vpLeft: Vec2;
  vpRight: Vec2;
  horizonY: number;
  visibleFaces: string[];
  hiddenFaces: string[];
  quads: {
    leftQuad: Quad2D;
    rightQuad: Quad2D;
    topQuad?: Quad2D;
    bottomQuad?: Quad2D;
  };
  bbox: GeometryBBox;
  svg: string;
}

export function runCreate2PtPerspectiveBox(
  input: Perspective2PtBoxInput
): Perspective2PtBoxResult {
  const { vpLeft, vpRight, frontEdge } = input;
  if (
    !Number.isFinite(vpLeft.x) ||
    !Number.isFinite(vpLeft.y) ||
    !Number.isFinite(vpRight.x) ||
    !Number.isFinite(vpRight.y) ||
    !Number.isFinite(frontEdge.x) ||
    !Number.isFinite(frontEdge.topY) ||
    !Number.isFinite(frontEdge.bottomY)
  ) {
    throw new Error('vpLeft, vpRight, and frontEdge coordinates must be finite numbers.');
  }

  if (frontEdge.bottomY <= frontEdge.topY + 0.5) {
    throw new Error('frontEdge.bottomY must be strictly greater than frontEdge.topY.');
  }
  if (Math.abs(vpRight.x - vpLeft.x) < 1) {
    throw new Error('vpLeft and vpRight must have distinct X coordinates.');
  }

  // Ensure vpLeft is visually left of vpRight if caller swapped them
  const [vl, vr] = vpLeft.x <= vpRight.x ? [vpLeft, vpRight] : [vpRight, vpLeft];
  if (frontEdge.x <= vl.x + 1 || frontEdge.x >= vr.x - 1) {
    throw new Error('frontEdge.x must lie strictly between vpLeft.x and vpRight.x.');
  }

  const leftRatio = Math.max(0.04, Math.min(0.92, input.leftWidthRatio ?? 0.35));
  const rightRatio = Math.max(0.04, Math.min(0.92, input.rightWidthRatio ?? 0.35));

  const lerpPt = (a: Vec2, b: Vec2, t: number): Vec2 => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });

  const fTop: Vec2 = { x: frontEdge.x, y: frontEdge.topY };
  const fBot: Vec2 = { x: frontEdge.x, y: frontEdge.bottomY };

  const lTop = lerpPt(fTop, vl, leftRatio);
  const lBot = lerpPt(fBot, vl, leftRatio);
  const rTop = lerpPt(fTop, vr, rightRatio);
  const rBot = lerpPt(fBot, vr, rightRatio);

  const bTop = lineIntersection2D(lTop, vr, rTop, vl);
  const bBot = lineIntersection2D(lBot, vr, rBot, vl);

  // Horizon Y evaluated at the front corner X
  const horizonY =
    vl.y + (vr.y - vl.y) * ((frontEdge.x - vl.x) / (vr.x - vl.x));

  const showTop = frontEdge.topY > horizonY + 0.5 && bTop !== null;
  const showBottom = frontEdge.bottomY < horizonY - 0.5 && bBot !== null;

  const colors = {
    left: input.colors?.left ?? '#475569',
    right: input.colors?.right ?? '#64748B',
    top: input.colors?.top ?? '#94A3B8',
    bottom: input.colors?.bottom ?? '#334155',
  };

  const leftQuad = roundQuad({ tl: lTop, tr: fTop, br: fBot, bl: lBot });
  const rightQuad = roundQuad({ tl: fTop, tr: rTop, br: rBot, bl: fBot });
  const topQuad = showTop && bTop ? roundQuad({ tl: bTop, tr: rTop, br: fTop, bl: lTop }) : undefined;
  const bottomQuad =
    showBottom && bBot ? roundQuad({ tl: lBot, tr: fBot, br: rBot, bl: bBot }) : undefined;

  const visibleFaces: string[] = [];
  const hiddenFaces: string[] = ['backLeft', 'backRight'];
  const svgParts: string[] = [];
  const allPts: Vec2[] = [
    leftQuad.tl,
    leftQuad.tr,
    leftQuad.br,
    leftQuad.bl,
    rightQuad.tl,
    rightQuad.tr,
    rightQuad.br,
    rightQuad.bl,
  ];

  // Draw top or bottom cap first (back-to-front painter's order), then left & right front walls
  if (topQuad) {
    visibleFaces.push('top');
    allPts.push(topQuad.tl, topQuad.tr, topQuad.br, topQuad.bl);
    svgParts.push(
      buildPathElement(
        quadToClosedPathD(topQuad),
        { fill: colors.top },
        {
          'data-vm-face': 'top',
          'data-vm-above-eye': 'false',
        }
      )
    );
  } else {
    hiddenFaces.push('top');
  }

  if (bottomQuad) {
    visibleFaces.push('bottom');
    allPts.push(bottomQuad.tl, bottomQuad.tr, bottomQuad.br, bottomQuad.bl);
    svgParts.push(
      buildPathElement(
        quadToClosedPathD(bottomQuad),
        { fill: colors.bottom },
        {
          'data-vm-face': 'bottom',
          'data-vm-above-eye': 'true',
        }
      )
    );
  } else {
    hiddenFaces.push('bottom');
  }

  visibleFaces.push('left', 'right');
  svgParts.push(
    buildPathElement(
      quadToClosedPathD(leftQuad),
      { fill: colors.left },
      {
        'data-vm-face': 'left',
        'data-vm-plane': `${leftQuad.tl.x},${leftQuad.tl.y},${leftQuad.tr.x},${leftQuad.tr.y}`,
      }
    )
  );
  svgParts.push(
    buildPathElement(
      quadToClosedPathD(rightQuad),
      { fill: colors.right },
      {
        'data-vm-face': 'right',
        'data-vm-plane': `${rightQuad.tl.x},${rightQuad.tl.y},${rightQuad.tr.x},${rightQuad.tr.y}`,
      }
    )
  );

  return {
    vpLeft: roundVec2(vl),
    vpRight: roundVec2(vr),
    horizonY: roundCoord(horizonY),
    visibleFaces,
    hiddenFaces,
    quads: {
      leftQuad,
      rightQuad,
      ...(topQuad ? { topQuad } : {}),
      ...(bottomQuad ? { bottomQuad } : {}),
    },
    bbox: computePointsBBox(allPts),
    svg: svgParts.join('\n'),
  };
}

// =========================================================================
// 2. wrap_to_cylinder — Exact Cylindrical UV Label & Artwork Wrapper
// =========================================================================

export interface CylinderSpec {
  cx: number;
  radius: number;
  topY: number;
  bottomY: number;
  pitchDeg?: number;
  angleStartDeg?: number;
  angleEndDeg?: number;
  /** Optional symmetric arc span in degrees (used when angleStartDeg and angleEndDeg are omitted) */
  spanAngleDeg?: number;
}

export interface WrapToCylinderResult {
  svg: string;
  paths: string[];
  /** Exact closed EPS-10 cylindrical body silhouette path matching cx, radius, topY, bottomY, and pitchDeg across ±90° */
  silhouetteD: string;
  bbox: GeometryBBox;
  subdivisionCount: number;
  pathCount: number;
}

interface CubicPiece2D {
  p0: Vec2;
  c1: Vec2;
  c2: Vec2;
  p3: Vec2;
}

function evalCubic2D(piece: CubicPiece2D, t: number): Vec2 {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x:
      mt2 * mt * piece.p0.x +
      3 * mt2 * t * piece.c1.x +
      3 * mt * t2 * piece.c2.x +
      t2 * t * piece.p3.x,
    y:
      mt2 * mt * piece.p0.y +
      3 * mt2 * t * piece.c1.y +
      3 * mt * t2 * piece.c2.y +
      t2 * t * piece.p3.y,
  };
}

function splitCubicMid2D(piece: CubicPiece2D): [CubicPiece2D, CubicPiece2D] {
  const mid = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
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

function isStraightPiece(piece: CubicPiece2D): boolean {
  return (
    Math.hypot(piece.c1.x - piece.p0.x, piece.c1.y - piece.p0.y) < 1e-4 &&
    Math.hypot(piece.c2.x - piece.p3.x, piece.c2.y - piece.p3.y) < 1e-4
  );
}

/**
 * Builds the exact closed cubic Bézier cylinder front-wall silhouette spanning θ ∈ [-90°, +90°]
 * and v ∈ [0, 1] (`topY` to `bottomY`), matching `mapPoint(u, v)` at every boundary point.
 */
function buildCylinderSilhouetteD(
  cx: number,
  radius: number,
  topY: number,
  bottomY: number,
  sinPitch: number
): string {
  const KAPPA = 0.5522847498307936;
  const ry = radius * sinPitch;
  const leftX = roundCoord(cx - radius);
  const rightX = roundCoord(cx + radius);
  const midX = roundCoord(cx);
  const kR = radius * KAPPA;
  const kRy = ry * KAPPA;

  if (Math.abs(ry) < 0.01) {
    return [
      `M ${leftX} ${roundCoord(topY)}`,
      `L ${rightX} ${roundCoord(topY)}`,
      `L ${rightX} ${roundCoord(bottomY)}`,
      `L ${leftX} ${roundCoord(bottomY)}`,
      'Z',
    ].join(' ');
  }

  // Top curve: (-90° -> 0° -> +90°): (cx - R, topY) -> (cx, topY + ry) -> (cx + R, topY)
  // Bottom curve: (+90° -> 0° -> -90°): (cx + R, bottomY) -> (cx, bottomY + ry) -> (cx - R, bottomY)
  return [
    `M ${leftX} ${roundCoord(topY)}`,
    `C ${leftX} ${roundCoord(topY + kRy)} ${roundCoord(cx - kR)} ${roundCoord(topY + ry)} ${midX} ${roundCoord(topY + ry)}`,
    `C ${roundCoord(cx + kR)} ${roundCoord(topY + ry)} ${rightX} ${roundCoord(topY + kRy)} ${rightX} ${roundCoord(topY)}`,
    `L ${rightX} ${roundCoord(bottomY)}`,
    `C ${rightX} ${roundCoord(bottomY + kRy)} ${roundCoord(cx + kR)} ${roundCoord(bottomY + ry)} ${midX} ${roundCoord(bottomY + ry)}`,
    `C ${roundCoord(cx - kR)} ${roundCoord(bottomY + ry)} ${leftX} ${roundCoord(bottomY + kRy)} ${leftX} ${roundCoord(bottomY)}`,
    'Z',
  ].join(' ');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractPaperStyle(item: any, fallbackStyle?: GeometryStyleOptions): GeometryStyleOptions {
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
    if (
      out.stroke &&
      out.strokeWidth === undefined &&
      Number.isFinite(item.strokeWidth) &&
      item.strokeWidth > 0
    ) {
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
    // Fallback cleanly
  }
  return out;
}

export function runWrapToCylinder(params: {
  input: GeometryPathInput;
  sourceRect: { x: number; y: number; width: number; height: number };
  cylinder: CylinderSpec;
  subdivideTolerancePx?: number;
  style?: GeometryStyleOptions;
}): WrapToCylinderResult {
  const { sourceRect, cylinder } = params;
  if (sourceRect.width <= 0 || sourceRect.height <= 0) {
    throw new Error('sourceRect width and height must be positive.');
  }
  if (!Number.isFinite(cylinder.radius) || cylinder.radius <= 0) {
    throw new Error('cylinder.radius must be a positive finite number.');
  }
  if (Math.abs(cylinder.bottomY - cylinder.topY) < 0.5) {
    throw new Error('cylinder.topY and cylinder.bottomY must differ.');
  }

  const pitchDeg = Math.max(-75, Math.min(75, cylinder.pitchDeg ?? 14));
  const halfSpanFromAlias =
    cylinder.spanAngleDeg !== undefined && Number.isFinite(cylinder.spanAngleDeg)
      ? Math.max(1, Math.min(180, Math.abs(cylinder.spanAngleDeg))) / 2
      : 65;
  const rawStartDeg = cylinder.angleStartDeg ?? -halfSpanFromAlias;
  const rawEndDeg = cylinder.angleEndDeg ?? halfSpanFromAlias;
  const angleStartDeg = Math.max(-90, Math.min(90, rawStartDeg));
  const angleEndDeg = Math.max(-90, Math.min(90, rawEndDeg));
  if (Math.abs(angleEndDeg - angleStartDeg) < 0.5) {
    throw new Error('cylinder angleStartDeg and angleEndDeg must span a non-zero arc.');
  }

  const tolerancePx = Math.max(0.25, Math.min(50, params.subdivideTolerancePx ?? 1.5));
  const sinPitch = Math.sin((pitchDeg * Math.PI) / 180);
  const startRad = (angleStartDeg * Math.PI) / 180;
  const spanRad = ((angleEndDeg - angleStartDeg) * Math.PI) / 180;
  const dThetaDsx = spanRad / sourceRect.width;
  const dy0Dsy = (cylinder.bottomY - cylinder.topY) / sourceRect.height;
  const R = cylinder.radius;
  const HALF_PI = Math.PI / 2;

  const clampTheta = (rawTheta: number): number =>
    Math.max(-HALF_PI, Math.min(HALF_PI, rawTheta));

  const mapPoint = (p: Vec2): Vec2 => {
    const u = (p.x - sourceRect.x) / sourceRect.width;
    const v = (p.y - sourceRect.y) / sourceRect.height;
    const theta = clampTheta(startRad + u * spanRad);
    const cosT = Math.abs(Math.cos(theta)) < 1e-9 ? 0 : Math.cos(theta);
    const y0 = cylinder.topY + v * (cylinder.bottomY - cylinder.topY);
    return {
      x: cylinder.cx + R * Math.sin(theta),
      y: y0 + R * sinPitch * cosT,
    };
  };

  const mapTangent = (p: Vec2, v: Vec2): Vec2 => {
    const u = (p.x - sourceRect.x) / sourceRect.width;
    const rawTheta = startRad + u * spanRad;
    const theta = clampTheta(rawTheta);
    // Clamp cos(theta) cleanly at ±90° so tangent handles remain exact & bounded without grazing overshoot
    const rawCos = Math.cos(theta);
    const cosT = Math.abs(rawCos) < 1e-9 ? 0 : rawCos;
    const sinT = Math.sin(theta);
    const dXdsx = R * cosT * dThetaDsx;
    const dYdsx = -R * sinPitch * sinT * dThetaDsx;
    return {
      x: dXdsx * v.x,
      y: dYdsx * v.x + dy0Dsy * v.y,
    };
  };

  const wrapCubicAdaptive = (
    rawSrc: CubicPiece2D,
    depth: number,
    out: CubicPiece2D[],
    stats: { subdivisions: number }
  ): void => {
    // Convert straight segments to uniform 1/3–2/3 cubics so horizontal edges curve smoothly around the cylinder
    const src: CubicPiece2D = isStraightPiece(rawSrc)
      ? {
          p0: rawSrc.p0,
          c1: {
            x: rawSrc.p0.x + (rawSrc.p3.x - rawSrc.p0.x) / 3,
            y: rawSrc.p0.y + (rawSrc.p3.y - rawSrc.p0.y) / 3,
          },
          c2: {
            x: rawSrc.p0.x + ((rawSrc.p3.x - rawSrc.p0.x) * 2) / 3,
            y: rawSrc.p0.y + ((rawSrc.p3.y - rawSrc.p0.y) * 2) / 3,
          },
          p3: rawSrc.p3,
        }
      : rawSrc;

    const q0 = mapPoint(src.p0);
    const q3 = mapPoint(src.p3);
    const hOut = { x: src.c1.x - src.p0.x, y: src.c1.y - src.p0.y };
    const hIn = { x: src.c2.x - src.p3.x, y: src.c2.y - src.p3.y };
    const jOut = mapTangent(src.p0, hOut);
    const jIn = mapTangent(src.p3, hIn);

    // Clamp tangent handle X strictly inside [cx - R, cx + R] so curves near ±90° never overshoot the silhouette
    const minCylX = cylinder.cx - R;
    const maxCylX = cylinder.cx + R;
    const approx: CubicPiece2D = {
      p0: q0,
      c1: {
        x: Math.max(minCylX, Math.min(maxCylX, q0.x + jOut.x)),
        y: q0.y + jOut.y,
      },
      c2: {
        x: Math.max(minCylX, Math.min(maxCylX, q3.x + jIn.x)),
        y: q3.y + jIn.y,
      },
      p3: q3,
    };

    if (depth < 7) {
      let maxErr = 0;
      for (const t of [0.25, 0.5, 0.75]) {
        const truePt = mapPoint(evalCubic2D(src, t));
        const approxPt = evalCubic2D(approx, t);
        const err = Math.hypot(truePt.x - approxPt.x, truePt.y - approxPt.y);
        if (err > maxErr) maxErr = err;
      }
      // Also force a split when a single piece spans > 95° of arc so ±90° quarter-ellipses remain exact
      const spanPieceRad = Math.abs((src.p3.x - src.p0.x) * dThetaDsx);
      if (maxErr > tolerancePx || spanPieceRad > Math.PI * 0.52) {
        stats.subdivisions++;
        const [left, right] = splitCubicMid2D(src);
        wrapCubicAdaptive(left, depth + 1, out, stats);
        wrapCubicAdaptive(right, depth + 1, out, stats);
        return;
      }
    }

    out.push(approx);
  };

  const serializePieces = (pieces: CubicPiece2D[], closed: boolean): string => {
    if (pieces.length === 0) return '';
    const cmds: string[] = [`M ${roundCoord(pieces[0].p0.x)} ${roundCoord(pieces[0].p0.y)}`];
    for (const pc of pieces) {
      cmds.push(
        `C ${roundCoord(pc.c1.x)} ${roundCoord(pc.c1.y)} ${roundCoord(pc.c2.x)} ${roundCoord(pc.c2.y)} ${roundCoord(pc.p3.x)} ${roundCoord(pc.p3.y)}`
      );
    }
    if (closed) cmds.push('Z');
    return cmds.join(' ');
  };

  const silhouetteD = buildCylinderSilhouetteD(
    cylinder.cx,
    R,
    cylinder.topY,
    cylinder.bottomY,
    sinPitch
  );

  return withPaperScope((scope) => {
    const items = importInputToPathItems(scope, params.input);
    if (items.length === 0) {
      throw new Error('No vector path geometry found in input to wrap onto cylinder.');
    }

    const stats = { subdivisions: 0 };
    const paths: string[] = [];
    const svgParts: string[] = [];
    const allPts: Vec2[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wrapSinglePath = (p: any): string => {
      const pieces: CubicPiece2D[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const curves: any[] = p.curves ?? [];
      for (const curve of curves) {
        const srcPiece: CubicPiece2D = {
          p0: { x: curve.point1.x, y: curve.point1.y },
          c1: { x: curve.point1.x + curve.handle1.x, y: curve.point1.y + curve.handle1.y },
          c2: { x: curve.point2.x + curve.handle2.x, y: curve.point2.y + curve.handle2.y },
          p3: { x: curve.point2.x, y: curve.point2.y },
        };
        wrapCubicAdaptive(srcPiece, 0, pieces, stats);
      }
      for (const pc of pieces) {
        allPts.push(pc.p0, evalCubic2D(pc, 0.5), pc.p3);
      }
      return serializePieces(pieces, Boolean(p.closed));
    };

    for (const item of items) {
      let d = '';
      let isCompound = false;
      if (item.className === 'CompoundPath') {
        const subDs: string[] = [];
        for (const child of item.children ?? []) {
          const subD = wrapSinglePath(child);
          if (subD) subDs.push(subD);
        }
        d = subDs.join(' ');
        isCompound = subDs.length > 1;
      } else {
        d = wrapSinglePath(item);
      }
      if (!d) continue;

      const itemStyle = extractPaperStyle(item, params.style);
      if (isCompound) itemStyle.fillRule = 'evenodd';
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
      svgParts.push(buildPathElement(d, itemStyle));
    }

    if (paths.length === 0) {
      throw new Error('Cylindrical wrap produced no drawable paths.');
    }

    return {
      svg: svgParts.join('\n'),
      paths,
      silhouetteD,
      bbox: computePointsBBox(allPts),
      subdivisionCount: stats.subdivisions,
      pathCount: paths.length,
    };
  });
}

// =========================================================================
// 3. blend_paths — Illustrator Object → Blend Morph Interpolator
// =========================================================================

export type BlendEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut';

export interface BlendPathsResult {
  svg: string;
  paths: string[];
  colors: string[];
  stepCount: number;
  bbox: GeometryBBox;
}

function applyBlendEasing(t: number, easing: BlendEasing): number {
  const u = Math.max(0, Math.min(1, t));
  if (easing === 'easeIn') return u * u;
  if (easing === 'easeOut') return 1 - (1 - u) * (1 - u);
  if (easing === 'easeInOut') {
    return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
  }
  return u;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractPrimaryPath(scope: any, input: GeometryPathInput): any {
  const items = importInputToPathItems(scope, input);
  if (items.length === 0) {
    throw new Error('blend_paths input contains no measurable vector path.');
  }
  const first = items[0];
  let primary = first;
  if (first.className === 'CompoundPath' && (first.children?.length ?? 0) > 0) {
    // Pick the longest subpath from a CompoundPath
    let longest = first.children[0];
    for (const child of first.children) {
      if ((child.length ?? 0) > (longest.length ?? 0)) longest = child;
    }
    primary = longest.clone({ insert: false });
  } else {
    primary = first.clone({ insert: false });
  }
  for (const it of items) it.remove();
  return primary;
}

function samplePathUniform(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  path: any,
  count: number,
  closed: boolean
): Vec2[] {
  const len = path.length ?? 0;
  const pts: Vec2[] = [];
  if (len <= 1e-4) {
    const p = path.firstSegment?.point ?? { x: 0, y: 0 };
    for (let i = 0; i < count; i++) pts.push({ x: p.x, y: p.y });
    return pts;
  }
  const denom = closed ? count : Math.max(1, count - 1);
  for (let i = 0; i < count; i++) {
    const offset = Math.min(len, (i / denom) * len);
    const pt = path.getPointAt(offset);
    pts.push({ x: pt.x, y: pt.y });
  }
  return pts;
}

/**
 * Aligns starting index (and optional reversal on open paths) between two sampled point rings
 * so morphing never twists or crosses over itself.
 */
function alignPointSequence(a: Vec2[], b: Vec2[], closed: boolean): Vec2[] {
  const n = a.length;
  if (n !== b.length || n === 0) return b;

  const distSq = (arr: Vec2[]) => {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const dx = a[i].x - arr[i].x;
      const dy = a[i].y - arr[i].y;
      sum += dx * dx + dy * dy;
    }
    return sum;
  };

  if (!closed) {
    const rev = [...b].reverse();
    return distSq(rev) < distSq(b) ? rev : b;
  }

  let best = b;
  let bestScore = Infinity;
  for (const candidateBase of [b, [...b].reverse()]) {
    for (let shift = 0; shift < n; shift++) {
      let score = 0;
      for (let i = 0; i < n; i++) {
        const bp = candidateBase[(i + shift) % n];
        const dx = a[i].x - bp.x;
        const dy = a[i].y - bp.y;
        score += dx * dx + dy * dy;
        if (score >= bestScore) break;
      }
      if (score < bestScore) {
        bestScore = score;
        best = [];
        for (let i = 0; i < n; i++) {
          best.push(candidateBase[(i + shift) % n]);
        }
      }
    }
  }
  return best;
}

export function runBlendPaths(params: {
  pathA: GeometryPathInput;
  pathB: GeometryPathInput;
  steps: number;
  easing?: BlendEasing;
  colorA?: string;
  colorB?: string;
  opacityA?: number;
  opacityB?: number;
  strokeWidth?: number;
  inferredStyleA?: GeometryStyleOptions;
  inferredStyleB?: GeometryStyleOptions;
}): BlendPathsResult {
  const steps = Math.max(2, Math.min(32, Math.round(params.steps)));
  const easing: BlendEasing = params.easing ?? 'linear';

  return withPaperScope((scope) => {
    const pA = extractPrimaryPath(scope, params.pathA);
    const pB = extractPrimaryPath(scope, params.pathB);

    const closed = Boolean(pA.closed && pB.closed);
    if (closed) {
      if (pA.clockwise === false) pA.reverse();
      if (pB.clockwise === false) pB.reverse();
    }

    const sampleCount = closed ? 48 : 40;
    const ptsA = samplePathUniform(pA, sampleCount, closed);
    const ptsBRaw = samplePathUniform(pB, sampleCount, closed);
    const ptsB = alignPointSequence(ptsA, ptsBRaw, closed);

    pA.remove();
    pB.remove();

    const defaultColorA =
      params.colorA ??
      (closed
        ? params.inferredStyleA?.fill ?? '#3B82F6'
        : params.inferredStyleA?.stroke ?? params.inferredStyleA?.fill ?? '#3B82F6');
    const defaultColorB =
      params.colorB ??
      (closed
        ? params.inferredStyleB?.fill ?? '#F59E0B'
        : params.inferredStyleB?.stroke ?? params.inferredStyleB?.fill ?? '#F59E0B');

    const opA = Math.max(0.05, Math.min(1, params.opacityA ?? params.inferredStyleA?.opacity ?? 1));
    const opB = Math.max(0.05, Math.min(1, params.opacityB ?? params.inferredStyleB?.opacity ?? 1));
    const sw = params.strokeWidth ?? params.inferredStyleA?.strokeWidth ?? 4;

    const paths: string[] = [];
    const colors: string[] = [];
    const svgParts: string[] = [];
    const allPts: Vec2[] = [];

    for (let i = 0; i < steps; i++) {
      const linearT = steps === 1 ? 0 : i / (steps - 1);
      const u = applyBlendEasing(linearT, easing);
      const stepColor = lerpHexColor(defaultColorA, defaultColorB, u);
      const stepOpacity = roundCoord(opA + (opB - opA) * u);

      const stepPath = new scope.Path({ closed, insert: false });
      for (let k = 0; k < sampleCount; k++) {
        const x = ptsA[k].x + (ptsB[k].x - ptsA[k].x) * u;
        const y = ptsA[k].y + (ptsB[k].y - ptsA[k].y) * u;
        stepPath.add(new scope.Point(x, y));
        allPts.push({ x, y });
      }
      stepPath.simplify(0.6);
      if (closed) {
        stepPath.closed = true;
        if (typeof stepPath.reorient === 'function') stepPath.reorient();
      }
      const d = (stepPath.pathData || '').trim();
      stepPath.remove();
      if (!d) continue;

      paths.push(d);
      colors.push(stepColor);
      const style: GeometryStyleOptions = closed
        ? {
            fill: stepColor,
            opacity: stepOpacity,
          }
        : {
            fill: 'none',
            stroke: stepColor,
            strokeWidth: sw,
            opacity: stepOpacity,
          };
      svgParts.push(buildPathElement(d, style));
    }

    return {
      svg: svgParts.join('\n'),
      paths,
      colors,
      stepCount: paths.length,
      bbox: computePointsBBox(allPts),
    };
  });
}

// =========================================================================
// 4. generate_organic_asset — Deterministic Seeded Pure-Vector Organic Forms
// =========================================================================

export type OrganicAssetKind = 'cloud_bank' | 'foliage_cluster' | 'water_ripples';

export interface OrganicAssetPalette {
  shadow: string;
  midtone: string;
  highlight: string;
}

export interface GenerateOrganicAssetResult {
  svg: string;
  kind: OrganicAssetKind;
  seed: number;
  pathCount: number;
  groups: ['shadow_mass', 'midtone_body', 'sunlit_rim'];
  bbox: GeometryBBox;
}

const DEFAULT_ORGANIC_PALETTES: Record<OrganicAssetKind, OrganicAssetPalette> = {
  cloud_bank: {
    shadow: '#94A3B8',
    midtone: '#E2E8F0',
    highlight: '#FFFFFF',
  },
  foliage_cluster: {
    shadow: '#14532D',
    midtone: '#15803D',
    highlight: '#4ADE80',
  },
  water_ripples: {
    shadow: '#0C4A6E',
    midtone: '#0284C7',
    highlight: '#BAE6FD',
  },
};

export function runGenerateOrganicAsset(params: {
  kind: OrganicAssetKind;
  bbox: { x: number; y: number; width: number; height: number };
  seed?: number;
  lightAngleDeg?: number;
  palette?: OrganicAssetPalette;
  density?: number;
}): GenerateOrganicAssetResult {
  const { kind, bbox } = params;
  if (
    !Number.isFinite(bbox.x) ||
    !Number.isFinite(bbox.y) ||
    !Number.isFinite(bbox.width) ||
    !Number.isFinite(bbox.height) ||
    bbox.width < 4 ||
    bbox.height < 4
  ) {
    throw new Error('generate_organic_asset requires a finite bbox with width >= 4 and height >= 4.');
  }

  const seed = Math.round(params.seed ?? 42);
  const rand = mulberry32(seed);
  const density = Math.max(1, Math.min(10, Math.round(params.density ?? 5)));
  const lightAngleDeg = params.lightAngleDeg ?? -55;
  const lightRad = (lightAngleDeg * Math.PI) / 180;
  const lx = Math.cos(lightRad);
  const ly = Math.sin(lightRad);
  const palette = params.palette ?? DEFAULT_ORGANIC_PALETTES[kind];

  return withPaperScope((scope) => {
    interface StyledOrganicPath {
      d: string;
      opacity?: number;
    }

    const shadowPaths: StyledOrganicPath[] = [];
    const midtonePaths: StyledOrganicPath[] = [];
    const highlightPaths: StyledOrganicPath[] = [];

    const padX = bbox.width * 0.04;
    const padY = bbox.height * 0.055;
    const innerX = bbox.x + padX;
    const innerY = bbox.y + padY;
    const innerW = Math.max(2, bbox.width - padX * 2);
    const innerH = Math.max(2, bbox.height - padY * 2);

    // Smoothly scale/translate an item into the inset safe box if needed — NEVER hard-clip with a guillotine rectangle!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fitInsideBoxWithoutClip = (item: any, targetX: number, targetY: number, targetW: number, targetH: number): void => {
      if (!item || !item.bounds || item.bounds.width <= 0.01 || item.bounds.height <= 0.01) return;
      const b = item.bounds;
      const sx = b.width > targetW ? targetW / b.width : 1;
      const sy = b.height > targetH ? targetH / b.height : 1;
      const s = Math.min(sx, sy);
      if (s < 0.999) {
        item.scale(s, b.center);
      }
      const nb = item.bounds;
      let dx = 0;
      let dy = 0;
      if (nb.left < targetX) dx = targetX - nb.left;
      else if (nb.right > targetX + targetW) dx = targetX + targetW - nb.right;
      if (nb.top < targetY) dy = targetY - nb.top;
      else if (nb.bottom > targetY + targetH) dy = targetY + targetH - nb.bottom;
      if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
        item.translate(new scope.Point(dx, dy));
      }
    };

    // Keeps only the largest single connected outer component so organic canopies/clouds never emit detached islands
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const keepLargestConnectedComponent = (item: any): any => {
      if (!item) return null;
      if (item.className !== 'CompoundPath' || !item.children || item.children.length <= 1) {
        return item;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let best: any = item.children[0];
      let bestArea = Math.abs(best.area ?? 0);
      for (let i = 1; i < item.children.length; i++) {
        const ch = item.children[i];
        const a = Math.abs(ch.area ?? 0);
        if (a > bestArea) {
          bestArea = a;
          best = ch;
        }
      }
      const single = best.clone({ insert: false });
      item.remove();
      return single;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extractOrganicD = (item: any, keepSingleComponent = false): string => {
      if (!item) return '';
      let target = keepSingleComponent ? keepLargestConnectedComponent(item) : item;
      if (!target) return '';
      if (typeof target.reorient === 'function') target.reorient();
      const d = (target.pathData || '').trim();
      const hasArea =
        Boolean(target.bounds) &&
        (target.bounds.width > 0.2 || target.bounds.height > 0.2);
      target.remove();
      return hasArea ? d : '';
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const makeEllipse = (cx: number, cy: number, rx: number, ry: number): any => {
      const e = new scope.Path.Ellipse(
        new scope.Rectangle(cx - rx, cy - ry, rx * 2, ry * 2)
      );
      e.remove();
      return e;
    };

    const makeTaperedHorizontalWisp = (
      cx: number,
      cy: number,
      halfW: number,
      halfH: number
    ) => {
      const p = new scope.Path({ closed: true, insert: false });
      const left = new scope.Point(cx - halfW, cy);
      const top = new scope.Point(cx, cy - halfH);
      const right = new scope.Point(cx + halfW, cy);
      const bottom = new scope.Point(cx, cy + halfH);
      const hw = halfW * 0.56;
      const tipK = halfW * 0.22;
      p.add(
        new scope.Segment(
          left,
          new scope.Point(tipK, halfH * 0.14),
          new scope.Point(tipK, -halfH * 0.14)
        )
      );
      p.add(new scope.Segment(top, new scope.Point(-hw, 0), new scope.Point(hw, 0)));
      p.add(
        new scope.Segment(
          right,
          new scope.Point(-tipK, -halfH * 0.14),
          new scope.Point(-tipK, halfH * 0.14)
        )
      );
      p.add(new scope.Segment(bottom, new scope.Point(hw, 0), new scope.Point(-hw, 0)));
      return p;
    };

    const allBoundsPts: Vec2[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recordItemBounds = (item: any) => {
      if (!item || !item.bounds) return;
      allBoundsPts.push(
        { x: item.bounds.left, y: item.bounds.top },
        { x: item.bounds.right, y: item.bounds.bottom }
      );
    };

    if (kind === 'cloud_bank') {
      // Painterly multi-scale billowing cumulus cloud strictly inside inset bbox (zero hard bbox clipping!)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lobes: any[] = [];
      const baseLineY = innerY + innerH * 0.78;

      // 1. Smoothly tapered left & right horizontal tail wisps + softly undulating base lobes
      const baseSpanWisp = makeTaperedHorizontalWisp(
        innerX + innerW * 0.5,
        baseLineY + innerH * 0.04,
        innerW * 0.49,
        innerH * 0.15
      );
      lobes.push(baseSpanWisp);

      // Left & right tapering tail wisps with gentle vertical variation
      const leftTailW = innerW * (0.17 + rand() * 0.05);
      const leftTailH = innerH * (0.09 + rand() * 0.03);
      lobes.push(
        makeTaperedHorizontalWisp(
          innerX + leftTailW * 0.96,
          baseLineY + innerH * (0.05 + (rand() - 0.5) * 0.04),
          leftTailW,
          leftTailH
        )
      );
      const rightTailW = innerW * (0.17 + rand() * 0.05);
      const rightTailH = innerH * (0.09 + rand() * 0.03);
      lobes.push(
        makeTaperedHorizontalWisp(
          innerX + innerW - rightTailW * 0.96,
          baseLineY + innerH * (0.05 + (rand() - 0.5) * 0.04),
          rightTailW,
          rightTailH
        )
      );

      // Gently undulating soft belly pillows (NO straight guillotine cut!)
      const bellyCount = 4;
      for (let i = 0; i < bellyCount; i++) {
        const u = 0.2 + (i / (bellyCount - 1)) * 0.6;
        const bx = innerX + innerW * u;
        const rx = innerW * (0.13 + rand() * 0.05);
        const ry = innerH * (0.14 + rand() * 0.04);
        const by = baseLineY + innerH * (0.03 + (rand() - 0.5) * 0.05);
        lobes.push(makeEllipse(bx, Math.min(innerY + innerH - ry, by), rx, ry));
      }

      // 2. Asymmetric multi-scale Hero Main Dome(s)
      const heroU = 0.38 + rand() * 0.24; // off-center natural composition
      const heroRx = Math.min(innerW * 0.24, innerH * (0.44 + rand() * 0.08));
      const heroRy = Math.min(innerH * 0.42, heroRx * (0.86 + rand() * 0.14));
      const heroCx = innerX + innerW * heroU;
      const heroCy = Math.max(innerY + heroRy + 1, baseLineY - heroRy * 0.72);
      lobes.push(makeEllipse(heroCx, heroCy, heroRx, heroRy));

      // Companion secondary hero peak shifted asymmetrically from primary hero
      const compSide = heroU > 0.5 ? -1 : 1;
      const compRx = heroRx * (0.72 + rand() * 0.14);
      const compRy = heroRy * (0.74 + rand() * 0.14);
      const compCx = Math.max(
        innerX + compRx + 2,
        Math.min(innerX + innerW - compRx - 2, heroCx + compSide * heroRx * (0.95 + rand() * 0.35))
      );
      const compCy = Math.max(innerY + compRy + 2, baseLineY - compRy * 0.62);
      lobes.push(makeEllipse(compCx, compCy, compRx, compRy));

      // 3. Multi-scale shoulder billows & smaller organic valley puffs stepping down toward the wisps
      const shoulderCount = 3 + Math.min(5, Math.ceil(density * 0.7));
      for (let i = 0; i < shoulderCount; i++) {
        const u = 0.14 + (i / Math.max(1, shoulderCount - 1)) * 0.72 + (rand() - 0.5) * 0.05;
        const clampedU = Math.max(0.12, Math.min(0.88, u));
        const arch = Math.sin(clampedU * Math.PI);
        const scale = (0.34 + 0.48 * arch) * (0.72 + rand() * 0.46);
        const rx = Math.max(innerW * 0.06, Math.min(innerW * 0.18, heroRx * scale * (1.05 + rand() * 0.25)));
        const ry = Math.max(innerH * 0.09, Math.min(innerH * 0.34, rx * (0.72 + rand() * 0.26)));
        const cx = Math.max(innerX + rx + 1, Math.min(innerX + innerW - rx - 1, innerX + innerW * clampedU));
        const cy = Math.max(
          innerY + ry + 1,
          Math.min(baseLineY - ry * 0.15, baseLineY - ry * (0.45 + 0.4 * arch) + (rand() - 0.5) * innerH * 0.06)
        );
        lobes.push(makeEllipse(cx, cy, rx, ry));
      }

      const rawBody = unitePathItems(scope, lobes, true);
      for (const l of lobes) l.remove();
      const bodyShape = keepLargestConnectedComponent(rawBody);
      fitInsideBoxWithoutClip(bodyShape, innerX, innerY, innerW, innerH);
      recordItemBounds(bodyShape);

      // 3-tone painterly shading strictly inside smooth bodyShape (zero sharp corner L-artifacts!)
      const shadowMass = bodyShape.clone({ insert: false });

      // Midtone body: gently shifted toward light/upward to reveal soft shaded underside cushion
      const upLightY = Math.min(-0.4, ly);
      const midShiftX = lx * innerW * 0.02;
      const midShiftY = upLightY * innerH * 0.14;
      const bodyForMid = bodyShape.clone({ insert: false });
      bodyForMid.translate(new scope.Point(midShiftX, midShiftY));
      const midtoneShape = bodyShape.intersect(bodyForMid, { insert: false });
      bodyForMid.remove();

      // Subtle inner-clipped sunlit rim highlight along upper dome crests ONLY (never thick harsh rim or bottom wrap!)
      const rimShiftMag = Math.max(2, Math.min(innerH * 0.065, 14));
      const rimShiftX = -lx * rimShiftMag * 0.7;
      const rimShiftY = -upLightY * rimShiftMag;
      const bodyForRim = bodyShape.clone({ insert: false });
      bodyForRim.translate(new scope.Point(rimShiftX, rimShiftY));
      const rawRim = bodyShape.subtract(bodyForRim, { insert: false });
      bodyForRim.remove();

      // Soft upper-crown elliptical mask prevents any rim sliver from wrapping down onto the cloud belly
      const bb = bodyShape.bounds;
      const upperCrownMask = makeEllipse(
        bb.center.x + lx * bb.width * 0.06,
        bb.top + bb.height * 0.22,
        bb.width * 0.54,
        bb.height * 0.52
      );
      const sunlitRim = rawRim.intersect(upperCrownMask, { insert: false });
      rawRim.remove();
      upperCrownMask.remove();
      bodyShape.remove();

      const shadowD = extractOrganicD(shadowMass, true);
      const midD = extractOrganicD(midtoneShape, false);
      const rimD = extractOrganicD(sunlitRim, false);
      if (shadowD) shadowPaths.push({ d: shadowD });
      if (midD) midtonePaths.push({ d: midD });
      if (rimD) highlightPaths.push({ d: rimD, opacity: 0.78 });
    } else if (kind === 'foliage_cluster') {
      // Cohesive botanical canopy domes with grounded base, scalloped leaf-cluster silhouette & sunlit crown crescents
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const crownParts: any[] = [];
      const cxMid = innerX + innerW * 0.5;
      const baseCenterY = innerY + innerH * 0.78;
      const minDim = Math.min(innerW, innerH);

      // 1. Grounded softly-curved base core (anchors the canopy firmly and prevents any detached blobs)
      const baseRx = innerW * 0.42;
      const baseRy = innerH * 0.2;
      crownParts.push(makeEllipse(cxMid, baseCenterY, baseRx, baseRy));

      // 2. Cohesive overlapping primary rounded canopy domes (central peak + left & right shoulders)
      const peakShift = (rand() - 0.5) * innerW * 0.14;
      const mainDomeRx = Math.min(innerW * 0.28, innerH * 0.42);
      const mainDomeRy = Math.min(innerH * 0.4, mainDomeRx * (0.9 + rand() * 0.12));
      const mainDomeCx = cxMid + peakShift;
      const mainDomeCy = Math.max(innerY + mainDomeRy + 2, innerY + innerH * 0.42);
      const domes: Array<{ cx: number; cy: number; rx: number; ry: number }> = [
        { cx: mainDomeCx, cy: mainDomeCy, rx: mainDomeRx, ry: mainDomeRy },
      ];

      const sideSpecs = [
        { dir: -1, dist: 0.72 + rand() * 0.16, scale: 0.74 + rand() * 0.14, yDrop: 0.14 + rand() * 0.08 },
        { dir: 1, dist: 0.72 + rand() * 0.16, scale: 0.72 + rand() * 0.16, yDrop: 0.14 + rand() * 0.08 },
        { dir: -1, dist: 1.18 + rand() * 0.16, scale: 0.52 + rand() * 0.12, yDrop: 0.28 + rand() * 0.06 },
        { dir: 1, dist: 1.18 + rand() * 0.16, scale: 0.52 + rand() * 0.12, yDrop: 0.28 + rand() * 0.06 },
      ];

      for (const spec of sideSpecs) {
        const rx = Math.max(minDim * 0.12, mainDomeRx * spec.scale);
        const ry = Math.max(minDim * 0.12, mainDomeRy * spec.scale * (0.88 + rand() * 0.16));
        const cx = Math.max(
          innerX + rx + 2,
          Math.min(innerX + innerW - rx - 2, mainDomeCx + spec.dir * mainDomeRx * spec.dist)
        );
        const cy = Math.max(
          innerY + ry + 2,
          Math.min(baseCenterY, mainDomeCy + innerH * spec.yDrop)
        );
        domes.push({ cx, cy, rx, ry });
      }

      for (const d of domes) {
        crownParts.push(makeEllipse(d.cx, d.cy, d.rx, d.ry));
      }

      // 3. Smooth scalloped botanical leaf-cluster tufts hugging the outer dome arcs (>55% overlapped = zero detached blobs!)
      const scallopCount = 8 + density * 2;
      for (let i = 0; i < scallopCount; i++) {
        const host = domes[i % domes.length];
        // Upper 220° arc around each host dome so bottom stays softly grounded
        const t = (i / scallopCount) * Math.PI * 1.15 - Math.PI * 1.075 + (rand() - 0.5) * 0.22;
        const tuftR = Math.max(4, minDim * (0.065 + rand() * 0.048));
        const tx = host.cx + Math.cos(t) * host.rx * 0.78;
        const ty = host.cy + Math.sin(t) * host.ry * 0.78;
        const clampedTx = Math.max(innerX + tuftR, Math.min(innerX + innerW - tuftR, tx));
        const clampedTy = Math.max(innerY + tuftR, Math.min(innerY + innerH - tuftR, ty));
        crownParts.push(makeEllipse(clampedTx, clampedTy, tuftR * (1.0 + rand() * 0.18), tuftR));
      }

      const rawMid = unitePathItems(scope, crownParts, true);
      for (const p of crownParts) p.remove();
      const midShape = keepLargestConnectedComponent(rawMid);
      fitInsideBoxWithoutClip(midShape, innerX + innerW * 0.02, innerY, innerW * 0.96, innerH * 0.94);

      // Rear / under-canopy shadow mass tucked cleanly beneath and opposite lightAngleDeg
      const upLightY = Math.min(-0.35, ly);
      const shadowMass = midShape.clone({ insert: false });
      shadowMass.scale(1.03, 1.02, midShape.bounds.center);
      shadowMass.translate(
        new scope.Point(
          -lx * innerW * 0.025,
          Math.max(innerH * 0.045, -upLightY * innerH * 0.06)
        )
      );
      fitInsideBoxWithoutClip(shadowMass, innerX, innerY, innerW, innerH);
      recordItemBounds(shadowMass);
      recordItemBounds(midShape);

      // Sunlit top-edge crown crescents oriented strictly toward lightAngleDeg
      const rimDepth = Math.max(3, Math.min(innerH * 0.11, 24));
      const midShiftedAway = midShape.clone({ insert: false });
      midShiftedAway.translate(new scope.Point(-lx * rimDepth * 0.85, -upLightY * rimDepth));
      const rawSunCrescent = midShape.subtract(midShiftedAway, { insert: false });
      midShiftedAway.remove();

      // Restrict sunlit highlights to the upper light-facing crown hemisphere via smooth elliptical mask
      const mb = midShape.bounds;
      const lightHemisphere = makeEllipse(
        mb.center.x + lx * mb.width * 0.18,
        mb.top + mb.height * 0.24,
        mb.width * 0.56,
        mb.height * 0.5
      );
      const sunlitCrescent = rawSunCrescent.intersect(lightHemisphere, { insert: false });
      rawSunCrescent.remove();
      lightHemisphere.remove();

      const shadowD = extractOrganicD(shadowMass, true);
      const midD = extractOrganicD(midShape, true);
      const hiD = extractOrganicD(sunlitCrescent, false);
      if (shadowD) shadowPaths.push({ d: shadowD });
      if (midD) midtonePaths.push({ d: midD });
      if (hiD) highlightPaths.push({ d: hiD, opacity: 0.85 });
    } else {
      // water_ripples — thin, delicate perspective-foreshortened horizontal shimmer strokes
      // Brightest & densest near the top/horizon (2–4px tall), fading softer & sparser toward foreground (6–12px max)
      const totalRipples = 12 + density * 4;
      const sunAxisX = innerX + innerW * (0.5 + lx * 0.18);

      const buildShimmerStroke = (cx: number, cy: number, halfW: number, halfH: number) => {
        const p = new scope.Path({ closed: true, insert: false });
        const left = new scope.Point(cx - halfW, cy);
        const top = new scope.Point(cx, cy - halfH);
        const right = new scope.Point(cx + halfW, cy);
        const bottom = new scope.Point(cx, cy + halfH);
        const hw = halfW * 0.46;
        const tipLead = halfW * 0.24;
        p.add(
          new scope.Segment(
            left,
            new scope.Point(tipLead, halfH * 0.08),
            new scope.Point(tipLead, -halfH * 0.08)
          )
        );
        p.add(new scope.Segment(top, new scope.Point(-hw, 0), new scope.Point(hw, 0)));
        p.add(
          new scope.Segment(
            right,
            new scope.Point(-tipLead, -halfH * 0.08),
            new scope.Point(-tipLead, halfH * 0.08)
          )
        );
        p.add(new scope.Segment(bottom, new scope.Point(hw, 0), new scope.Point(-hw, 0)));
        return p;
      };

      const emitRipple = (
        vPersp: number,
        forcedBand?: 'shadow' | 'midtone' | 'highlight'
      ) => {
        const v = Math.max(0, Math.min(1, vPersp));
        // Perspective height: 1.8..3.8px near horizon (v=0) -> 6..11.2px max in foreground (v=1)
        const maxAllowedH = Math.min(11.5, bbox.height * 0.06);
        const minHorizonH = Math.min(2.2, maxAllowedH * 0.45);
        const horizonCapH = Math.min(3.8, maxAllowedH * 0.65);
        const rawH =
          (minHorizonH + (horizonCapH - minHorizonH) * rand()) * (1 - v) +
          (Math.min(6.2, maxAllowedH * 0.72) +
            Math.max(0.5, maxAllowedH - Math.min(6.2, maxAllowedH * 0.72)) * rand()) *
            v;
        const strokeH = Math.max(1.4, Math.min(v < 0.25 ? 3.9 : 11.8, rawH));
        const halfH = strokeH / 2;

        const cy = Math.max(
          innerY + halfH,
          Math.min(innerY + innerH - halfH, innerY + v * innerH)
        );

        // Slender elongated horizontal shimmer width (foreshortened shorter near horizon, wider in foreground)
        const halfW = Math.max(
          halfH * 6,
          Math.min(
            innerW * 0.26,
            innerW * (0.045 + 0.11 * v) * (0.7 + rand() * 0.7)
          )
        );
        // Tighter horizontal clustering around sun reflection axis near horizon, broader across water in foreground
        const spread = innerW * (0.28 + 0.22 * v);
        const rawCx = sunAxisX + (rand() - 0.5) * 2 * spread;
        const cx = Math.max(
          innerX + halfW,
          Math.min(innerX + innerW - halfW, rawCx)
        );

        // Opacity brightest near horizon (0.58..0.75) fading softer toward bottom foreground (0.18..0.36)
        const opacity = roundCoord(
          Math.max(
            0.18,
            Math.min(0.75, 0.72 - v * 0.46 + (rand() - 0.5) * 0.12)
          )
        );

        const stroke = buildShimmerStroke(cx, cy, halfW, halfH);
        recordItemBounds(stroke);
        const d = extractOrganicD(stroke, false);
        if (!d) return;

        const band =
          forcedBand ??
          (v < 0.32
            ? rand() < 0.72
              ? 'highlight'
              : 'midtone'
            : v < 0.68
              ? rand() < 0.55
                ? 'midtone'
                : rand() < 0.5
                  ? 'highlight'
                  : 'shadow'
              : rand() < 0.62
                ? 'shadow'
                : 'midtone');

        if (band === 'shadow') shadowPaths.push({ d, opacity });
        else if (band === 'midtone') midtonePaths.push({ d, opacity });
        else highlightPaths.push({ d, opacity });
      };

      for (let i = 0; i < totalRipples; i++) {
        // Steep power curve concentrates shimmer density near the top/horizon (v ~ 0)
        // and spreads ripples sparser toward the foreground (v ~ 1)
        const u = (i + 0.25 + rand() * 0.5) / totalRipples;
        const vPersp = Math.pow(Math.max(0, Math.min(1, u)), 1.85);
        emitRipple(vPersp);
      }

      // Guarantee each semantic group has at least 1 balanced ripple
      if (highlightPaths.length === 0) emitRipple(0.08, 'highlight');
      if (midtonePaths.length === 0) emitRipple(0.45, 'midtone');
      if (shadowPaths.length === 0) emitRipple(0.84, 'shadow');
    }

    const buildGroup = (
      groupRole: string,
      items: StyledOrganicPath[],
      fill: string
    ): string => {
      const inner = items
        .map((item) =>
          buildPathElement(item.d, {
            fill,
            ...(item.opacity !== undefined ? { opacity: item.opacity } : {}),
          })
        )
        .join('\n  ');
      return `<g data-vm-organic-group="${escapeXmlAttr(groupRole)}">\n  ${inner}\n</g>`;
    };

    const groupsSvg = [
      buildGroup('shadow_mass', shadowPaths, palette.shadow),
      buildGroup('midtone_body', midtonePaths, palette.midtone),
      buildGroup('sunlit_rim', highlightPaths, palette.highlight),
    ].join('\n');

    const totalPaths = shadowPaths.length + midtonePaths.length + highlightPaths.length;
    const computedBBox =
      allBoundsPts.length > 0
        ? computePointsBBox(allBoundsPts)
        : {
            x: roundCoord(bbox.x),
            y: roundCoord(bbox.y),
            width: roundCoord(bbox.width),
            height: roundCoord(bbox.height),
          };

    return {
      svg: groupsSvg,
      kind,
      seed,
      pathCount: totalPaths,
      groups: ['shadow_mass', 'midtone_body', 'sunlit_rim'],
      bbox: computedBBox,
    };
  });
}
