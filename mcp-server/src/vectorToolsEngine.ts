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
}

export interface WrapToCylinderResult {
  svg: string;
  paths: string[];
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
    if (out.opacity === undefined && Number.isFinite(item.opacity) && item.opacity < 0.999) {
      out.opacity = item.opacity;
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
  const angleStartDeg = Math.max(-88, Math.min(88, cylinder.angleStartDeg ?? -65));
  const angleEndDeg = Math.max(-88, Math.min(88, cylinder.angleEndDeg ?? 65));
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

  const mapPoint = (p: Vec2): Vec2 => {
    const u = (p.x - sourceRect.x) / sourceRect.width;
    const v = (p.y - sourceRect.y) / sourceRect.height;
    const theta = startRad + u * spanRad;
    const y0 = cylinder.topY + v * (cylinder.bottomY - cylinder.topY);
    return {
      x: cylinder.cx + R * Math.sin(theta),
      y: y0 + R * sinPitch * Math.cos(theta),
    };
  };

  const mapTangent = (p: Vec2, v: Vec2): Vec2 => {
    const u = (p.x - sourceRect.x) / sourceRect.width;
    const theta = startRad + u * spanRad;
    const dXdsx = R * Math.cos(theta) * dThetaDsx;
    const dYdsx = -R * sinPitch * Math.sin(theta) * dThetaDsx;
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

    const approx: CubicPiece2D = {
      p0: q0,
      c1: { x: q0.x + jOut.x, y: q0.y + jOut.y },
      c2: { x: q3.x + jIn.x, y: q3.y + jIn.y },
      p3: q3,
    };

    if (depth < 6) {
      let maxErr = 0;
      for (const t of [0.25, 0.5, 0.75]) {
        const truePt = mapPoint(evalCubic2D(src, t));
        const approxPt = evalCubic2D(approx, t);
        const err = Math.hypot(truePt.x - approxPt.x, truePt.y - approxPt.y);
        if (err > maxErr) maxErr = err;
      }
      if (maxErr > tolerancePx) {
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
    const clipRect = new scope.Path.Rectangle(
      new scope.Rectangle(bbox.x, bbox.y, bbox.width, bbox.height)
    );
    clipRect.remove();

    const shadowPaths: string[] = [];
    const midtonePaths: string[] = [];
    const highlightPaths: string[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const clampAndExtractD = (item: any): string => {
      if (!item) return '';
      const clipped = item.intersect(clipRect, { insert: false });
      item.remove();
      if (!clipped) return '';
      if (typeof clipped.reorient === 'function') clipped.reorient();
      const d = (clipped.pathData || '').trim();
      const hasArea =
        Boolean(clipped.bounds) &&
        (clipped.bounds.width > 0.2 || clipped.bounds.height > 0.2);
      clipped.remove();
      return hasArea ? d : '';
    };

    if (kind === 'cloud_bank') {
      const puffCount = 4 + density;
      const baseY = bbox.y + bbox.height * 0.92;
      const maxR = Math.min(bbox.height * 0.52, bbox.width / (puffCount * 0.58));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const puffCircles: any[] = [];
      for (let i = 0; i < puffCount; i++) {
        const u = puffCount === 1 ? 0.5 : i / (puffCount - 1);
        // Arch envelope taller near center, tapering smoothly toward left/right flanks
        const arch = Math.sin(u * Math.PI);
        const r = Math.max(
          bbox.height * 0.14,
          maxR * (0.42 + 0.58 * arch) * (0.86 + rand() * 0.28)
        );
        const cx = bbox.x + r * 0.85 + u * Math.max(2, bbox.width - r * 1.7);
        const cy = baseY - r * (0.45 + 0.45 * arch) - rand() * bbox.height * 0.08;
        const clampedCy = Math.max(bbox.y + r, Math.min(baseY - r * 0.2, cy));
        const circle = new scope.Path.Circle(new scope.Point(cx, clampedCy), r);
        circle.remove();
        puffCircles.push(circle);
      }

      // Flat cloud belly connector
      const bellyRect = new scope.Path.Rectangle(
        new scope.Rectangle(
          bbox.x + bbox.width * 0.08,
          baseY - bbox.height * 0.24,
          bbox.width * 0.84,
          bbox.height * 0.24
        )
      );
      bellyRect.remove();
      puffCircles.push(bellyRect);

      const fullCloud = unitePathItems(scope, puffCircles, true);
      for (const c of puffCircles) c.remove();

      // Cut flat bottom horizon at baseY
      const cutAbove = new scope.Path.Rectangle(
        new scope.Rectangle(bbox.x, bbox.y, bbox.width, baseY - bbox.y)
      );
      cutAbove.remove();
      const bodyShape = fullCloud.intersect(cutAbove, { insert: false });
      fullCloud.remove();
      cutAbove.remove();

      // Shadow mass: full cloud silhouette forms the shaded underside base
      const shadowMass = bodyShape.clone({ insert: false });

      // Midtone body: subtract the lower opposite-light shadow crescent so the shadow band stays visible underneath
      const shadowShiftX = -lx * bbox.width * 0.04;
      const shadowShiftY = Math.max(bbox.height * 0.12, -ly * bbox.height * 0.16);
      const bodyCloneForMid = bodyShape.clone({ insert: false });
      bodyCloneForMid.translate(new scope.Point(-shadowShiftX, -shadowShiftY));
      const midtoneShape = bodyShape.intersect(bodyCloneForMid, { insert: false });
      bodyCloneForMid.remove();

      // Sunlit rim: light-side top crescent clipped strictly inside bodyShape
      const rimShiftX = lx * bbox.width * 0.035;
      const rimShiftY = Math.min(-bbox.height * 0.07, ly * bbox.height * 0.11);
      const bodyCloneForRim = bodyShape.clone({ insert: false });
      bodyCloneForRim.translate(new scope.Point(-rimShiftX, -rimShiftY));
      const sunlitCrescent = bodyShape.subtract(bodyCloneForRim, { insert: false });
      bodyCloneForRim.remove();
      bodyShape.remove();

      const shadowD = clampAndExtractD(shadowMass);
      const midD = clampAndExtractD(midtoneShape);
      const rimD = clampAndExtractD(sunlitCrescent);
      if (shadowD) shadowPaths.push(shadowD);
      if (midD) midtonePaths.push(midD);
      if (rimD) highlightPaths.push(rimD);
    } else if (kind === 'foliage_cluster') {
      const clusterCount = 6 + density * 2;
      const centerX = bbox.x + bbox.width / 2;
      const centerY = bbox.y + bbox.height / 2;
      const rxBound = bbox.width * 0.42;
      const ryBound = bbox.height * 0.42;
      const goldenAngle = 2.399963229728653;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const shadowBlobs: any[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const midBlobs: any[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hiBlobs: any[] = [];

      for (let i = 0; i < clusterCount; i++) {
        const frac = Math.sqrt((i + 0.5) / clusterCount);
        const ang = i * goldenAngle + rand() * 0.35;
        const px = centerX + Math.cos(ang) * rxBound * frac * (0.85 + rand() * 0.25);
        const py = centerY + Math.sin(ang) * ryBound * frac * (0.85 + rand() * 0.25);
        const baseR = Math.min(bbox.width, bbox.height) * (0.14 + (1 - frac * 0.45) * 0.14) * (0.85 + rand() * 0.3);

        // Build organic scalloped leaf rosette (5-lobed closed cubic path)
        const buildScallop = (cx: number, cy: number, r: number, phase: number) => {
          const p = new scope.Path({ closed: true, insert: false });
          const lobes = 10;
          for (let k = 0; k < lobes; k++) {
            const theta = phase + (k / lobes) * Math.PI * 2;
            const lobeR = r * (k % 2 === 0 ? 1.0 : 0.78);
            p.add(new scope.Point(cx + Math.cos(theta) * lobeR, cy + Math.sin(theta) * lobeR));
          }
          p.smooth({ type: 'catmull-rom', factor: 0.4 });
          return p;
        };

        const phase = rand() * Math.PI * 2;
        const dotLight = (px - centerX) * lx + (py - centerY) * ly;

        shadowBlobs.push(buildScallop(px - lx * baseR * 0.22, py - ly * baseR * 0.22, baseR * 1.04, phase));
        midBlobs.push(buildScallop(px, py, baseR * 0.92, phase + 0.2));
        if (dotLight >= -Math.min(bbox.width, bbox.height) * 0.08) {
          hiBlobs.push(buildScallop(px + lx * baseR * 0.18, py + ly * baseR * 0.18, baseR * 0.62, phase + 0.4));
        }
      }

      const shadowUnion = unitePathItems(scope, shadowBlobs, true);
      for (const b of shadowBlobs) b.remove();
      const midUnion = unitePathItems(scope, midBlobs, true);
      for (const b of midBlobs) b.remove();

      const shadowD = clampAndExtractD(shadowUnion);
      if (shadowD) shadowPaths.push(shadowD);
      const midD = clampAndExtractD(midUnion);
      if (midD) midtonePaths.push(midD);

      if (hiBlobs.length > 0) {
        const hiUnion = unitePathItems(scope, hiBlobs, true);
        for (const b of hiBlobs) b.remove();
        const hiD = clampAndExtractD(hiUnion);
        if (hiD) highlightPaths.push(hiD);
      }
    } else {
      // water_ripples — perspective-foreshortened closed horizontal wave capsules & specular bands
      const bandCount = 4 + density * 2;
      const buildTaperedWave = (cx: number, cy: number, halfW: number, halfH: number) => {
        const p = new scope.Path({ closed: true, insert: false });
        const left = new scope.Point(cx - halfW, cy);
        const top = new scope.Point(cx, cy - halfH);
        const right = new scope.Point(cx + halfW, cy);
        const bottom = new scope.Point(cx, cy + halfH);
        const hw = halfW * 0.55;
        p.add(new scope.Segment(left, null, new scope.Point(hw * 0.35, -halfH * 0.95)));
        p.add(new scope.Segment(top, new scope.Point(-hw, 0), new scope.Point(hw, 0)));
        p.add(new scope.Segment(right, new scope.Point(-hw * 0.35, -halfH * 0.95), new scope.Point(-hw * 0.35, halfH * 0.95)));
        p.add(new scope.Segment(bottom, new scope.Point(hw, 0), new scope.Point(-hw, 0)));
        return p;
      };

      for (let i = 0; i < bandCount; i++) {
        // Quadratic vertical spacing mimics water perspective foreshortening toward horizon
        const u = (i + 0.5) / bandCount;
        const vPersp = Math.pow(u, 1.35);
        const cy = bbox.y + bbox.height * (0.08 + vPersp * 0.84);
        const scale = 0.35 + vPersp * 0.65;
        const halfW = Math.max(8, bbox.width * (0.14 + rand() * 0.22) * scale);
        const halfH = Math.max(1.5, bbox.height * (0.015 + rand() * 0.018) * scale);
        const margin = Math.min(bbox.width * 0.45, halfW);
        const cx = bbox.x + margin + rand() * Math.max(1, bbox.width - margin * 2);

        const roleRoll = rand();
        const wave = buildTaperedWave(cx, cy, halfW, halfH);
        const d = clampAndExtractD(wave);
        if (!d) continue;

        if (roleRoll < 0.32) {
          shadowPaths.push(d);
        } else if (roleRoll < 0.72) {
          midtonePaths.push(d);
        } else {
          highlightPaths.push(d);
        }
      }

      // Guarantee each semantic band has at least 1 ripple element for balanced water depth
      const ensureBand = (arr: string[], yFrac: number, wScale: number) => {
        if (arr.length > 0) return;
        const w = buildTaperedWave(
          bbox.x + bbox.width * 0.5,
          bbox.y + bbox.height * yFrac,
          bbox.width * wScale,
          Math.max(2, bbox.height * 0.025)
        );
        const d = clampAndExtractD(w);
        if (d) arr.push(d);
      };
      ensureBand(shadowPaths, 0.78, 0.34);
      ensureBand(midtonePaths, 0.52, 0.28);
      ensureBand(highlightPaths, 0.28, 0.2);
    }

    clipRect.remove();

    const buildGroup = (groupRole: string, ds: string[], fill: string): string => {
      const inner = ds.map((d) => buildPathElement(d, { fill })).join('\n  ');
      return `<g data-vm-organic-group="${escapeXmlAttr(groupRole)}">\n  ${inner}\n</g>`;
    };

    const groupsSvg = [
      buildGroup('shadow_mass', shadowPaths, palette.shadow),
      buildGroup('midtone_body', midtonePaths, palette.midtone),
      buildGroup('sunlit_rim', highlightPaths, palette.highlight),
    ].join('\n');

    const totalPaths = shadowPaths.length + midtonePaths.length + highlightPaths.length;

    return {
      svg: groupsSvg,
      kind,
      seed,
      pathCount: totalPaths,
      groups: ['shadow_mass', 'midtone_body', 'sunlit_rim'],
      bbox: {
        x: roundCoord(bbox.x),
        y: roundCoord(bbox.y),
        width: roundCoord(bbox.width),
        height: roundCoord(bbox.height),
      },
    };
  });
}
