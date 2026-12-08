import {
  buildPathElement,
  escapeXmlAttr,
  GeometryBBox,
  GeometryPathInput,
  GeometryStyleOptions,
  getHeadlessDomConstructors,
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

function sanitizeIdToken(raw: string, fallback = 'vm'): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function shiftHexLightness(hex: string, deltaPct: number): string {
  const parsed = parseHexColor(hex);
  if (!parsed) return hex;
  const r = parsed.r / 255;
  const g = parsed.g / 255;
  const b = parsed.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  let l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  l = Math.max(0.03, Math.min(0.98, l + deltaPct));
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let rr: number;
  let gg: number;
  let bb: number;
  if (s === 0) {
    rr = gg = bb = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    rr = hue2rgb(p, q, h + 1 / 3);
    gg = hue2rgb(p, q, h);
    bb = hue2rgb(p, q, h - 1 / 3);
  }
  return rgbToHex(rr * 255, gg * 255, bb * 255);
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
  /** When true, generates subtle 12–18% lightness-shifted <linearGradient> defs per visible face for atmospheric depth */
  autoGradient?: boolean;
  /** Optional deterministic prefix for generated <linearGradient> IDs (derived from targetLayerId on auto-upsert) */
  gradientIdPrefix?: string;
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
  defsSvg?: string;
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

  const useAutoGradient = Boolean(input.autoGradient);
  const gradPrefix = sanitizeIdToken(
    input.gradientIdPrefix ||
      `box2pt_${Math.round(frontEdge.x)}_${Math.round(frontEdge.topY)}_${Math.round(frontEdge.bottomY)}`,
    'box2pt'
  );
  const defsEntries: string[] = [];

  const resolveFaceFill = (
    role: 'left' | 'right' | 'top' | 'bottom',
    baseColor: string
  ): string => {
    if (!useAutoGradient || !parseHexColor(baseColor)) return baseColor;
    const gradId = `${gradPrefix}_${role}_grad`;
    // Subtle editorial depth: ~14–16% lightness shift per face
    const cfg: Record<
      typeof role,
      { x1: string; y1: string; x2: string; y2: string; topDelta: number; botDelta: number }
    > = {
      left: { x1: '100%', y1: '0%', x2: '0%', y2: '100%', topDelta: 0.075, botDelta: -0.08 },
      right: { x1: '0%', y1: '0%', x2: '100%', y2: '100%', topDelta: 0.08, botDelta: -0.075 },
      top: { x1: '50%', y1: '100%', x2: '50%', y2: '0%', topDelta: 0.08, botDelta: -0.07 },
      bottom: { x1: '50%', y1: '0%', x2: '50%', y2: '100%', topDelta: -0.03, botDelta: -0.15 },
    };
    const c = cfg[role];
    const startHex = shiftHexLightness(baseColor, c.topDelta);
    const endHex = shiftHexLightness(baseColor, c.botDelta);
    defsEntries.push(
      `<linearGradient id="${escapeXmlAttr(gradId)}" x1="${c.x1}" y1="${c.y1}" x2="${c.x2}" y2="${c.y2}">` +
        `<stop offset="0%" stop-color="${startHex}" />` +
        `<stop offset="100%" stop-color="${endHex}" />` +
        `</linearGradient>`
    );
    return `url(#${gradId})`;
  };

  // Draw top or bottom cap first (back-to-front painter's order), then left & right front walls
  if (topQuad) {
    visibleFaces.push('top');
    allPts.push(topQuad.tl, topQuad.tr, topQuad.br, topQuad.bl);
    svgParts.push(
      buildPathElement(
        quadToClosedPathD(topQuad),
        { fill: resolveFaceFill('top', colors.top) },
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
        { fill: resolveFaceFill('bottom', colors.bottom) },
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
      { fill: resolveFaceFill('left', colors.left) },
      {
        'data-vm-face': 'left',
        'data-vm-plane': `${leftQuad.tl.x},${leftQuad.tl.y},${leftQuad.tr.x},${leftQuad.tr.y}`,
      }
    )
  );
  svgParts.push(
    buildPathElement(
      quadToClosedPathD(rightQuad),
      { fill: resolveFaceFill('right', colors.right) },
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
    ...(defsEntries.length > 0 ? { defsSvg: defsEntries.join('\n') } : {}),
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
  /** Optional independent pitch angle at bottomY (defaults to pitchDeg; pass 0 for flat ground-anchored towers) */
  bottomPitchDeg?: number;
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
 * and v ∈ [0, 1] (`topY` to `bottomY`), matching `mapPoint(u, v)` with independent top/bottom pitch.
 */
function buildCylinderSilhouetteD(
  cx: number,
  radius: number,
  topY: number,
  bottomY: number,
  sinTopPitch: number,
  sinBottomPitch: number = sinTopPitch
): string {
  const KAPPA = 0.5522847498307936;
  const ryTop = radius * sinTopPitch;
  const ryBot = radius * sinBottomPitch;
  const leftX = roundCoord(cx - radius);
  const rightX = roundCoord(cx + radius);
  const midX = roundCoord(cx);
  const kR = radius * KAPPA;
  const kRyTop = ryTop * KAPPA;
  const kRyBot = ryBot * KAPPA;

  const cmds: string[] = [`M ${leftX} ${roundCoord(topY)}`];

  if (Math.abs(ryTop) < 0.01) {
    cmds.push(`L ${rightX} ${roundCoord(topY)}`);
  } else {
    cmds.push(
      `C ${leftX} ${roundCoord(topY + kRyTop)} ${roundCoord(cx - kR)} ${roundCoord(topY + ryTop)} ${midX} ${roundCoord(topY + ryTop)}`,
      `C ${roundCoord(cx + kR)} ${roundCoord(topY + ryTop)} ${rightX} ${roundCoord(topY + kRyTop)} ${rightX} ${roundCoord(topY)}`
    );
  }

  cmds.push(`L ${rightX} ${roundCoord(bottomY)}`);

  if (Math.abs(ryBot) < 0.01) {
    cmds.push(`L ${leftX} ${roundCoord(bottomY)}`);
  } else {
    cmds.push(
      `C ${rightX} ${roundCoord(bottomY + kRyBot)} ${roundCoord(cx + kR)} ${roundCoord(bottomY + ryBot)} ${midX} ${roundCoord(bottomY + ryBot)}`,
      `C ${roundCoord(cx - kR)} ${roundCoord(bottomY + ryBot)} ${leftX} ${roundCoord(bottomY + kRyBot)} ${leftX} ${roundCoord(bottomY)}`
    );
  }

  cmds.push('Z');
  return cmds.join(' ');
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
  const bottomPitchDeg = Math.max(-75, Math.min(75, cylinder.bottomPitchDeg ?? pitchDeg));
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
  const topPitchRad = (pitchDeg * Math.PI) / 180;
  const bottomPitchRad = (bottomPitchDeg * Math.PI) / 180;
  const dPitchRadDv = bottomPitchRad - topPitchRad;
  const sinTopPitch = Math.sin(topPitchRad);
  const sinBottomPitch = Math.sin(bottomPitchRad);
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
    const pitchRadV = topPitchRad + dPitchRadDv * v;
    const sinPitchV = Math.sin(pitchRadV);
    const y0 = cylinder.topY + v * (cylinder.bottomY - cylinder.topY);
    return {
      x: cylinder.cx + R * Math.sin(theta),
      y: y0 + R * sinPitchV * cosT,
    };
  };

  const mapTangent = (p: Vec2, vVec: Vec2): Vec2 => {
    const u = (p.x - sourceRect.x) / sourceRect.width;
    const v = (p.y - sourceRect.y) / sourceRect.height;
    const rawTheta = startRad + u * spanRad;
    const theta = clampTheta(rawTheta);
    // Clamp cos(theta) cleanly at ±90° so tangent handles remain exact & bounded without grazing overshoot
    const rawCos = Math.cos(theta);
    const cosT = Math.abs(rawCos) < 1e-9 ? 0 : rawCos;
    const sinT = Math.sin(theta);
    const pitchRadV = topPitchRad + dPitchRadDv * v;
    const sinPitchV = Math.sin(pitchRadV);
    const dSinPitchDv = Math.cos(pitchRadV) * dPitchRadDv;
    const dXdsx = R * cosT * dThetaDsx;
    const dYdsx = -R * sinPitchV * sinT * dThetaDsx;
    const dYdsy = dy0Dsy + (R * cosT * dSinPitchDv) / sourceRect.height;
    return {
      x: dXdsx * vVec.x,
      y: dYdsx * vVec.x + dYdsy * vVec.y,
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
    sinTopPitch,
    sinBottomPitch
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
  defsSvg: string;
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
  /** Optional deterministic prefix for generated <defs> gradient IDs (derived from targetLayerId on auto-upsert) */
  gradientIdPrefix?: string;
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
  const gradScope = sanitizeIdToken(
    params.gradientIdPrefix ||
      `${kind}_${Math.round(bbox.x)}_${Math.round(bbox.y)}_${Math.round(bbox.width)}`,
    kind
  );
  const gradPrefix = `org_${gradScope}_${seed}`;

  return withPaperScope((scope) => {
    interface StyledOrganicPath {
      d: string;
      fill?: string;
      opacity?: number;
    }

    const defsEntries: string[] = [];
    const shadowPaths: StyledOrganicPath[] = [];
    const midtonePaths: StyledOrganicPath[] = [];
    const highlightPaths: StyledOrganicPath[] = [];

    const padX = bbox.width * 0.045;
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
      const target = keepSingleComponent ? keepLargestConnectedComponent(item) : item;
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
      // v3.2 Atmospheric Multi-Puff Clouds — feathered vertical <linearGradient> shading, tucked soft flanks,
      // full-width notch-free midtone_body & sunlit_rim coverage across every puff (zero corner wedges).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const baseLobes: any[] = [];
      const bellyY = innerY + innerH * 0.72;

      // 1. Soft cumulus base pillows tucked upward at left/right ends (zero stiff protruding flat oval wing lips!)
      const pillowCount = 5;
      for (let i = 0; i < pillowCount; i++) {
        const frac = i / (pillowCount - 1); // 0..1
        const u = 0.21 + frac * 0.58;
        const arch = Math.sin(frac * Math.PI); // 0 at outer flanks, 1 at center
        const isFlank = i === 0 || i === pillowCount - 1;
        // Keep flank lobes plumper & tucked slightly higher so tails blend seamlessly into the lower contour
        const ry = innerH * (0.145 + 0.085 * arch + rand() * 0.025);
        const maxFlankRx = isFlank ? Math.min(innerW * 0.145, ry * 1.48) : innerW * 0.2;
        const rawRx = innerW * (0.11 + 0.065 * arch + rand() * 0.025);
        const rx = Math.max(innerW * 0.095, Math.min(maxFlankRx, rawRx));
        const cx = Math.max(innerX + rx + 2, Math.min(innerX + innerW - rx - 2, innerX + innerW * u));
        // Outer flanks tuck upward (`-0.065 * innerH`) while central belly sits softly lower
        const flankLift = (1 - arch) * innerH * 0.065;
        const cy = Math.min(
          innerY + innerH - ry - 1,
          bellyY - flankLift + innerH * (0.025 * arch + (rand() - 0.5) * 0.02)
        );
        baseLobes.push(makeEllipse(cx, cy, rx, ry));
      }

      // 2. Two asymmetric multi-scale billowing cumulus hero domes
      const heroU = 0.36 + rand() * 0.28;
      const heroRx = Math.min(innerW * 0.24, innerH * (0.42 + rand() * 0.08));
      const heroRy = Math.min(innerH * 0.4, heroRx * (0.84 + rand() * 0.14));
      const heroCx = innerX + innerW * heroU;
      const heroCy = Math.max(innerY + heroRy + 1, bellyY - heroRy * 0.66);
      baseLobes.push(makeEllipse(heroCx, heroCy, heroRx, heroRy));

      const compSide = heroU > 0.5 ? -1 : 1;
      const compRx = heroRx * (0.74 + rand() * 0.14);
      const compRy = heroRy * (0.76 + rand() * 0.14);
      const compCx = Math.max(
        innerX + compRx + 2,
        Math.min(innerX + innerW - compRx - 2, heroCx + compSide * heroRx * (0.9 + rand() * 0.25))
      );
      const compCy = Math.max(innerY + compRy + 2, bellyY - compRy * 0.56);
      baseLobes.push(makeEllipse(compCx, compCy, compRx, compRy));

      // Secondary shoulder billows smoothly crowning both flanks so left/right edges round off organically
      const shoulderCount = 3 + Math.min(4, Math.ceil(density * 0.5));
      for (let i = 0; i < shoulderCount; i++) {
        const frac = shoulderCount === 1 ? 0.5 : i / (shoulderCount - 1);
        const u = 0.2 + frac * 0.6 + (rand() - 0.5) * 0.035;
        const clampedU = Math.max(0.18, Math.min(0.82, u));
        const arch = Math.sin(clampedU * Math.PI);
        const rx = Math.max(
          innerW * 0.085,
          Math.min(innerW * 0.17, heroRx * (0.46 + 0.42 * arch) * (0.88 + rand() * 0.24))
        );
        const ry = Math.max(innerH * 0.125, Math.min(innerH * 0.32, rx * (0.78 + rand() * 0.18)));
        const cx = Math.max(innerX + rx + 2, Math.min(innerX + innerW - rx - 2, innerX + innerW * clampedU));
        const cy = Math.max(
          innerY + ry + 1,
          Math.min(bellyY - ry * 0.28, bellyY - ry * (0.44 + 0.32 * arch))
        );
        baseLobes.push(makeEllipse(cx, cy, rx, ry));
      }

      const rawBody = unitePathItems(scope, baseLobes, true);
      for (const l of baseLobes) l.remove();
      const bodyShape = keepLargestConnectedComponent(rawBody);
      fitInsideBoxWithoutClip(bodyShape, innerX, innerY, innerW, innerH);
      recordItemBounds(bodyShape);
      const bb = bodyShape.bounds;

      // Build cohesive full-width notch-free midtone_body:
      // Expand horizontally (1.08x around center) and lift purely vertically (-0.11 * bb.height)
      // with ZERO horizontal translation so BOTH the far-left and far-right flank puffs are 100%
      // covered cleanly without exposing a dark triangular corner wedge on either flank, while
      // shadow_mass softly cradles the undulating lower cloud belly.
      const midMask = bodyShape.clone({ insert: false });
      midMask.scale(1.08, 1.0, bb.center);
      midMask.translate(new scope.Point(0, -Math.max(4, bb.height * 0.11)));
      const midPuffClipped = midMask.intersect(bodyShape, { insert: false });
      midMask.remove();

      // Build continuous directional sunlit upper-crown highlight spanning ALL upper billowing puffs
      // including both far-left and far-right shoulders with ZERO diagonal corner clip notch.
      const crownDropY = Math.max(5, bb.height * 0.22);
      const bodyShiftedDown = bodyShape.clone({ insert: false });
      bodyShiftedDown.translate(new scope.Point(-lx * bb.width * 0.01, crownDropY));
      const rawCrownCrescent = bodyShape.subtract(bodyShiftedDown, { insert: false });
      bodyShiftedDown.remove();

      // Wide gentle upper canopy band covering both flank shoulders cleanly without slicing off the far-right/left puff
      const upperCrownBand = makeEllipse(
        bb.center.x,
        bb.top + bb.height * 0.24,
        bb.width * 0.68,
        bb.height * 0.58
      );
      const crownClipped = rawCrownCrescent.intersect(upperCrownBand, { insert: false });
      rawCrownCrescent.remove();
      upperCrownBand.remove();

      // Pure 100% Opaque EPS-10 vertical <linearGradient> definitions (zero stop-opacity, zero opacity)
      const shadowGradId = `${gradPrefix}_cloud_shadow`;
      const midGradId = `${gradPrefix}_cloud_mid`;
      const rimGradId = `${gradPrefix}_cloud_rim`;
      const shadowTopHex = lerpHexColor(palette.midtone, palette.shadow, 0.35);
      const midTopHex = lerpHexColor(palette.highlight, palette.midtone, 0.22);
      const shadowSoftBaseHex = lerpHexColor(palette.shadow, palette.midtone, 0.45);
      const rimSoftBaseHex = lerpHexColor(palette.highlight, palette.midtone, 0.65);

      defsEntries.push(
        `<linearGradient id="${escapeXmlAttr(shadowGradId)}" x1="0%" y1="0%" x2="0%" y2="100%">` +
          `<stop offset="0%" stop-color="${shadowTopHex}" />` +
          `<stop offset="68%" stop-color="${escapeXmlAttr(palette.shadow)}" />` +
          `<stop offset="100%" stop-color="${shadowSoftBaseHex}" />` +
          `</linearGradient>`,
        `<linearGradient id="${escapeXmlAttr(midGradId)}" x1="0%" y1="0%" x2="0%" y2="100%">` +
          `<stop offset="0%" stop-color="${midTopHex}" />` +
          `<stop offset="62%" stop-color="${escapeXmlAttr(palette.midtone)}" />` +
          `<stop offset="100%" stop-color="${shadowTopHex}" />` +
          `</linearGradient>`,
        `<linearGradient id="${escapeXmlAttr(rimGradId)}" x1="${roundCoord(50 - lx * 18)}%" y1="0%" x2="${roundCoord(50 + lx * 18)}%" y2="100%">` +
          `<stop offset="0%" stop-color="${escapeXmlAttr(palette.highlight)}" />` +
          `<stop offset="55%" stop-color="${midTopHex}" />` +
          `<stop offset="100%" stop-color="${rimSoftBaseHex}" />` +
          `</linearGradient>`
      );

      const shadowD = extractOrganicD(bodyShape, true);
      const midD = extractOrganicD(midPuffClipped, false);
      const rimD = extractOrganicD(crownClipped, false);
      if (shadowD) shadowPaths.push({ d: shadowD, fill: `url(#${shadowGradId})` });
      if (midD) midtonePaths.push({ d: midD, fill: `url(#${midGradId})` });
      if (rimD) highlightPaths.push({ d: rimD, fill: `url(#${rimGradId})` });
    } else if (kind === 'foliage_cluster') {
      // v3 Multi-Crown Botanical Foliage — NO giant flat horizontal saucer base!
      // Builds 3–6 overlapping multi-scale botanical domes with varied heights, scalloped leaf tufts,
      // directional gradient-shaded tiers, deeper interior shadow pockets, and soft sunlit crown accents.
      const domeCount = Math.max(3, Math.min(6, 3 + Math.floor(density / 2)));
      const minDim = Math.min(innerW, innerH);
      const domes: Array<{ cx: number; cy: number; rx: number; ry: number }> = [];

      // Distribute overlapping canopy domes evenly across full innerW with natural height rhythm
      const baseFootY = innerY + innerH * 0.92;
      for (let i = 0; i < domeCount; i++) {
        const u = domeCount === 1 ? 0.5 : (i + 0.5) / domeCount;
        // Arch envelope: central domes taller, outer flanks slightly more compact, with organic asymmetry
        const arch = Math.sin(u * Math.PI);
        const jitterX = (rand() - 0.5) * (innerW / domeCount) * 0.24;
        // Wide enough overlap between adjacent domes so the entire bush unites cleanly without a saucer base
        const rx = Math.max(
          minDim * 0.16,
          Math.min(innerW * 0.34, (innerW / domeCount) * (0.86 + 0.26 * arch + rand() * 0.14))
        );
        const ry = Math.max(
          minDim * 0.18,
          Math.min(innerH * 0.44, innerH * (0.24 + 0.19 * arch + (rand() - 0.35) * 0.08))
        );
        const cx = Math.max(innerX + rx * 0.92, Math.min(innerX + innerW - rx * 0.92, innerX + innerW * u + jitterX));
        const bottomTarget = baseFootY - (1 - arch) * innerH * (0.04 + rand() * 0.04);
        const cy = Math.max(innerY + ry + 2, bottomTarget - ry * (0.88 + rand() * 0.12));
        domes.push({ cx, cy, rx, ry });
      }

      // Add 1–2 upper secondary crown lobes bridging dome valleys for lush layered silhouette
      const bridgeCount = Math.max(1, Math.min(3, domeCount - 2));
      for (let i = 0; i < bridgeCount; i++) {
        const a = domes[i];
        const b = domes[i + 1];
        if (!a || !b) continue;
        const bx = (a.cx + b.cx) / 2 + (rand() - 0.5) * innerW * 0.03;
        const rx = Math.max(a.rx, b.rx) * (0.68 + rand() * 0.14);
        const ry = Math.max(a.ry, b.ry) * (0.72 + rand() * 0.16);
        const by = Math.max(innerY + ry + 2, Math.min(a.cy, b.cy) - innerH * (0.05 + rand() * 0.08));
        domes.push({ cx: bx, cy: by, rx, ry });
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const crownParts: any[] = domes.map((d) => makeEllipse(d.cx, d.cy, d.rx, d.ry));

      // Smooth scalloped botanical leaf-cluster tufts hugging upper/outer dome arcs (grounded bottom, zero detached blobs)
      const scallopCount = 8 + density * 2;
      for (let i = 0; i < scallopCount; i++) {
        const host = domes[i % domes.length];
        const t = -Math.PI * 0.96 + (i / Math.max(1, scallopCount - 1)) * Math.PI * 0.92 + (rand() - 0.5) * 0.18;
        const tuftR = Math.max(4, minDim * (0.065 + rand() * 0.045));
        const tx = host.cx + Math.cos(t) * host.rx * 0.76;
        const ty = host.cy + Math.sin(t) * host.ry * 0.74;
        const clampedTx = Math.max(innerX + tuftR, Math.min(innerX + innerW - tuftR, tx));
        const clampedTy = Math.max(innerY + tuftR, Math.min(baseFootY - tuftR * 0.6, ty));
        crownParts.push(makeEllipse(clampedTx, clampedTy, tuftR * (1.02 + rand() * 0.16), tuftR));
      }

      const rawMid = unitePathItems(scope, crownParts, true);
      for (const p of crownParts) p.remove();
      const midShape = keepLargestConnectedComponent(rawMid);
      fitInsideBoxWithoutClip(midShape, innerX + innerW * 0.015, innerY, innerW * 0.97, innerH * 0.95);

      // Rear / under-canopy shadow mass tucked cleanly beneath and opposite lightAngleDeg
      const upLightY = Math.min(-0.35, ly);
      const shadowMass = midShape.clone({ insert: false });
      shadowMass.scale(1.015, 1.015, midShape.bounds.center);
      shadowMass.translate(
        new scope.Point(
          -lx * innerW * 0.018,
          Math.max(innerH * 0.032, -upLightY * innerH * 0.045)
        )
      );
      fitInsideBoxWithoutClip(shadowMass, innerX, innerY, innerW, innerH);
      recordItemBounds(shadowMass);
      recordItemBounds(midShape);

      // Interior shaded canopy pockets nestled between crowns for lush editorial depth
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pocketItems: any[] = [];
      for (let i = 0; i < Math.min(3, domes.length - 1); i++) {
        const dA = domes[i];
        const dB = domes[i + 1];
        const px = (dA.cx + dB.cx) / 2 - lx * minDim * 0.05;
        const py = Math.max(dA.cy, dB.cy) + minDim * 0.1;
        const pEll = makeEllipse(px, py, Math.min(dA.rx, dB.rx) * 0.56, Math.min(dA.ry, dB.ry) * 0.44);
        const clippedPocket = pEll.intersect(midShape, { insert: false });
        pEll.remove();
        pocketItems.push(clippedPocket);
      }

      // Sunlit top-edge crown crescents oriented strictly toward lightAngleDeg
      const rimDepth = Math.max(4, Math.min(innerH * 0.14, 28));
      const midShiftedAway = midShape.clone({ insert: false });
      midShiftedAway.translate(new scope.Point(-lx * rimDepth * 0.8, -upLightY * rimDepth));
      const rawSunCrescent = midShape.subtract(midShiftedAway, { insert: false });
      midShiftedAway.remove();

      const mb = midShape.bounds;
      const lightHemisphere = makeEllipse(
        mb.center.x + lx * mb.width * 0.16,
        mb.top + mb.height * 0.24,
        mb.width * 0.58,
        mb.height * 0.52
      );
      const sunlitCrescent = rawSunCrescent.intersect(lightHemisphere, { insert: false });
      rawSunCrescent.remove();
      lightHemisphere.remove();

      // Pure EPS-10 directional gradient defs for lush botanical shading
      const shadowGradId = `${gradPrefix}_foliage_shadow`;
      const midGradId = `${gradPrefix}_foliage_mid`;
      const pocketGradId = `${gradPrefix}_foliage_pocket`;
      const rimGradId = `${gradPrefix}_foliage_rim`;
      const deepShadowHex = shiftHexLightness(palette.shadow, -0.07);
      const litMidHex = shiftHexLightness(palette.midtone, 0.08);
      const shadedMidHex = lerpHexColor(palette.midtone, palette.shadow, 0.55);

      defsEntries.push(
        `<linearGradient id="${escapeXmlAttr(shadowGradId)}" x1="${roundCoord(50 + lx * 28)}%" y1="0%" x2="${roundCoord(50 - lx * 28)}%" y2="100%">` +
          `<stop offset="0%" stop-color="${escapeXmlAttr(palette.shadow)}" />` +
          `<stop offset="100%" stop-color="${deepShadowHex}" />` +
          `</linearGradient>`,
        `<linearGradient id="${escapeXmlAttr(midGradId)}" x1="${roundCoord(50 + lx * 32)}%" y1="0%" x2="${roundCoord(50 - lx * 32)}%" y2="100%">` +
          `<stop offset="0%" stop-color="${litMidHex}" />` +
          `<stop offset="56%" stop-color="${escapeXmlAttr(palette.midtone)}" />` +
          `<stop offset="100%" stop-color="${shadedMidHex}" />` +
          `</linearGradient>`,
        `<radialGradient id="${escapeXmlAttr(pocketGradId)}" cx="50%" cy="55%" r="55%">` +
          `<stop offset="0%" stop-color="${lerpHexColor(palette.midtone, deepShadowHex, 0.55)}" />` +
          `<stop offset="100%" stop-color="${escapeXmlAttr(palette.midtone)}" />` +
          `</radialGradient>`,
        `<linearGradient id="${escapeXmlAttr(rimGradId)}" x1="${roundCoord(50 + lx * 30)}%" y1="0%" x2="${roundCoord(50 - lx * 30)}%" y2="100%">` +
          `<stop offset="0%" stop-color="${lerpHexColor(litMidHex, palette.highlight, 0.85)}" />` +
          `<stop offset="72%" stop-color="${litMidHex}" />` +
          `<stop offset="100%" stop-color="${escapeXmlAttr(palette.midtone)}" />` +
          `</linearGradient>`
      );

      const shadowD = extractOrganicD(shadowMass, true);
      const midD = extractOrganicD(midShape, true);
      const hiD = extractOrganicD(sunlitCrescent, false);
      if (shadowD) shadowPaths.push({ d: shadowD, fill: `url(#${shadowGradId})` });
      if (midD) midtonePaths.push({ d: midD, fill: `url(#${midGradId})` });
      for (const pocket of pocketItems) {
        const pd = extractOrganicD(pocket, false);
        if (pd) midtonePaths.push({ d: pd, fill: `url(#${pocketGradId})` });
      }
      if (hiD) highlightPaths.push({ d: hiD, fill: `url(#${rimGradId})` });
    } else {
      // v3 water_ripples — 100% opaque tapered horizontal shimmer strokes blended cleanly into water midtone
      const totalRipples = 12 + density * 4;
      const sunAxisX = innerX + innerW * (0.5 + lx * 0.18);

      const shadowRippleGrad = `${gradPrefix}_ripple_shadow`;
      const midRippleGrad = `${gradPrefix}_ripple_mid`;
      const hiRippleGrad = `${gradPrefix}_ripple_hi`;
      const makeOpaqueRippleGrad = (id: string, color: string, edgeColor: string) =>
        `<linearGradient id="${escapeXmlAttr(id)}" x1="0%" y1="0%" x2="100%" y2="0%">` +
        `<stop offset="0%" stop-color="${escapeXmlAttr(edgeColor)}" />` +
        `<stop offset="24%" stop-color="${escapeXmlAttr(color)}" />` +
        `<stop offset="76%" stop-color="${escapeXmlAttr(color)}" />` +
        `<stop offset="100%" stop-color="${escapeXmlAttr(edgeColor)}" />` +
        `</linearGradient>`;
      defsEntries.push(
        makeOpaqueRippleGrad(shadowRippleGrad, palette.shadow, palette.midtone),
        makeOpaqueRippleGrad(midRippleGrad, palette.midtone, lerpHexColor(palette.shadow, palette.midtone, 0.5)),
        makeOpaqueRippleGrad(hiRippleGrad, palette.highlight, palette.midtone)
      );

      const buildShimmerStroke = (cx: number, cy: number, halfW: number, halfH: number) => {
        const p = new scope.Path({ closed: true, insert: false });
        const left = new scope.Point(cx - halfW, cy);
        const top = new scope.Point(cx, cy - halfH);
        const right = new scope.Point(cx + halfW, cy);
        const bottom = new scope.Point(cx, cy + halfH);
        const hw = halfW * 0.48;
        const tipLead = halfW * 0.22;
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

        const halfW = Math.max(
          halfH * 6,
          Math.min(
            innerW * 0.26,
            innerW * (0.045 + 0.11 * v) * (0.7 + rand() * 0.7)
          )
        );
        const spread = innerW * (0.28 + 0.22 * v);
        const rawCx = sunAxisX + (rand() - 0.5) * 2 * spread;
        const cx = Math.max(
          innerX + halfW,
          Math.min(innerX + innerW - halfW, rawCx)
        );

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

        if (band === 'shadow') shadowPaths.push({ d, fill: `url(#${shadowRippleGrad})`, opacity });
        else if (band === 'midtone') midtonePaths.push({ d, fill: `url(#${midRippleGrad})`, opacity });
        else highlightPaths.push({ d, fill: `url(#${hiRippleGrad})`, opacity });
      };

      for (let i = 0; i < totalRipples; i++) {
        const u = (i + 0.25 + rand() * 0.5) / totalRipples;
        const vPersp = Math.pow(Math.max(0, Math.min(1, u)), 1.85);
        emitRipple(vPersp);
      }

      if (highlightPaths.length === 0) emitRipple(0.08, 'highlight');
      if (midtonePaths.length === 0) emitRipple(0.45, 'midtone');
      if (shadowPaths.length === 0) emitRipple(0.84, 'shadow');
    }

    const buildGroup = (
      groupRole: string,
      items: StyledOrganicPath[],
      defaultFill: string
    ): string => {
      const inner = items
        .map((item) =>
          buildPathElement(item.d, {
            fill: item.fill ?? defaultFill,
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
      defsSvg: defsEntries.join('\n'),
      kind,
      seed,
      pathCount: totalPaths,
      groups: ['shadow_mass', 'midtone_body', 'sunlit_rim'],
      bbox: computedBBox,
    };
  });
}

// =========================================================================
// 5. create_water_reflection — Pure EPS-10 Continuous Wave-Warped Reflection
// =========================================================================

export interface WaterReflectionSource {
  layerId: string;
  outerSvg: string;
  referencedDefsSvg?: string;
  bbox: GeometryBBox;
}

export interface WaterReflectionShadowZone {
  points: string;
  darkenFactor?: number;
}

export interface CreateWaterReflectionResult {
  svg: string;
  defsSvg: string;
  bbox: GeometryBBox;
  waterlineY: number;
  verticalScale: number;
  sliceCount: number;
  waveCycles: number;
  preservedDefCount: number;
  opaqueBake: boolean;
  artboardClamped: boolean;
  skippedTranslucentOverlayCount: number;
  preservedScreenCount: number;
  preservedMultiplyCount: number;
  shadowZoneCount?: number;
}

type ReflectionBlendMode = 'normal' | 'screen' | 'multiply';

interface ReflectionPaintAttrs {
  fill: string;
  stroke?: string;
  strokeWidth?: string;
  strokeLinecap?: string;
  strokeLinejoin?: string;
  fillRule?: string;
  opacity: number;
  fillOpacity?: string;
  strokeOpacity?: string;
  blendMode?: ReflectionBlendMode;
  emittedId?: string;
  clipPathRef?: string;
}

const REFLECTION_PRIMITIVE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

const REFLECTION_SKIP_TAGS = new Set([
  'defs',
  'clippath',
  'mask',
  'filter',
  'style',
  'title',
  'desc',
  'metadata',
]);

const DEFAULT_REFLECTION_WATER_HEX = '#1E3A5F';

function parseCssColorWithAlpha(raw?: string): { r: number; g: number; b: number; a: number } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'transparent') {
    return null;
  }
  const hex = parseHexColor(trimmed);
  if (hex) return { ...hex, a: 1 };

  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i
  );
  if (rgbaMatch) {
    const parseChannel = (token: string): number =>
      token.endsWith('%') ? (parseFloat(token) / 100) * 255 : parseFloat(token);
    const r = parseChannel(rgbaMatch[1]);
    const g = parseChannel(rgbaMatch[2]);
    const b = parseChannel(rgbaMatch[3]);
    let a = 1;
    if (rgbaMatch[4] !== undefined) {
      a = rgbaMatch[4].endsWith('%') ? parseFloat(rgbaMatch[4]) / 100 : parseFloat(rgbaMatch[4]);
    }
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return {
        r: Math.max(0, Math.min(255, r)),
        g: Math.max(0, Math.min(255, g)),
        b: Math.max(0, Math.min(255, b)),
        a: Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1,
      };
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'white') return { r: 255, g: 255, b: 255, a: 1 };
  if (lower === 'black') return { r: 0, g: 0, b: 0, a: 1 };
  return null;
}

function blendCssColorOverHex(fgRaw: string, keepAlpha: number, bgHex: string): string {
  const bg = parseHexColor(bgHex) ?? { r: 30, g: 58, b: 95 };
  const fg = parseCssColorWithAlpha(fgRaw);
  if (!fg) return bgHex;
  const a = Math.max(0, Math.min(1, keepAlpha * fg.a));
  return rgbToHex(
    fg.r * a + bg.r * (1 - a),
    fg.g * a + bg.g * (1 - a),
    fg.b * a + bg.b * (1 - a)
  );
}

/**
 * Computes reflected 100% opaque RGB color for a source paint under a given blend mode:
 * - `screen`: attenuates toward pure black `#000000` (`C_reflected = k * C_s`) so `#000000`
 *   edges remain 100% invisible over reflected walls, windows, AND water under `mix-blend-mode: screen`.
 * - `multiply`: attenuates toward pure white `#FFFFFF` (`C_reflected = 1 - k * (1 - C_s)`) so `#FFFFFF`
 *   edges remain 100% invisible under `mix-blend-mode: multiply`.
 * - `normal`: pre-blends opaquely toward water `fadeColor`.
 */
function blendCssColorForReflectionMode(
  fgRaw: string,
  keepAlpha: number,
  blendMode: ReflectionBlendMode,
  waterHex: string
): string {
  if (blendMode === 'screen') {
    return blendCssColorOverHex(fgRaw, keepAlpha, '#000000');
  }
  if (blendMode === 'multiply') {
    return blendCssColorOverHex(fgRaw, keepAlpha, '#FFFFFF');
  }
  return blendCssColorOverHex(fgRaw, keepAlpha, waterHex);
}

function parseOptionalOpacity(raw?: string): number {
  if (raw === undefined || raw === '') return 1;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}

function parseGradientOffsetFrac(raw?: string | null): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  const n = parseFloat(trimmed);
  if (!Number.isFinite(n)) return 0;
  return trimmed.endsWith('%') ? Math.max(0, Math.min(1, n / 100)) : Math.max(0, Math.min(1, n));
}

function parseUnitOrPercent(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const n = parseFloat(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return trimmed.endsWith('%') ? n / 100 : n;
}

function flipGradientCoordValue(
  raw: string,
  isUserSpace: boolean,
  waterlineY: number,
  verticalScale: number
): string {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed);
    if (!Number.isFinite(pct)) return raw;
    if (isUserSpace) {
      return `${roundCoord(waterlineY - verticalScale * (pct - waterlineY))}%`;
    }
    return `${roundCoord(100 - pct)}%`;
  }
  const num = parseFloat(trimmed);
  if (!Number.isFinite(num)) return raw;
  if (isUserSpace) {
    return String(roundCoord(waterlineY - verticalScale * (num - waterlineY)));
  }
  return String(roundCoord(1 - num));
}

/**
 * Vertically flips Y coordinates on reflected `<linearGradient>` / `<radialGradient>` definitions
 * so gradients invert optically with the reflected geometry.
 */
function flipReflectedGradientDefs(
  defsMarkup: string,
  waterlineY: number,
  verticalScale: number
): string {
  return defsMarkup.replace(
    /<(linearGradient|radialGradient)\b([^>]*)>/gi,
    (_full, tag: string, attrs: string) => {
      const isUserSpace = /gradientUnits\s*=\s*["']userSpaceOnUse["']/i.test(attrs);
      const isLinear = tag.toLowerCase() === 'lineargradient';
      const targetAttrNames = isLinear ? ['y1', 'y2'] : ['cy', 'fy'];
      let nextAttrs = attrs;

      for (const attrName of targetAttrNames) {
        const rx = new RegExp(`(\\b${attrName}\\s*=\\s*)(["'])([^"']+)\\2`, 'i');
        if (rx.test(nextAttrs)) {
          nextAttrs = nextAttrs.replace(rx, (_m, prefix: string, q: string, val: string) => {
            const flipped = flipGradientCoordValue(val, isUserSpace, waterlineY, verticalScale);
            return `${prefix}${q}${flipped}${q}`;
          });
        }
      }
      return `<${tag}${nextAttrs}>`;
    }
  );
}

function parseStyleProp(styleAttr: string | null, prop: string): string | undefined {
  if (!styleAttr) return undefined;
  const rx = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
  const match = styleAttr.match(rx);
  return match ? match[1].trim() : undefined;
}

function getSvgAttrOrStyle(el: Element, attr: string): string | undefined {
  const inline = parseStyleProp(el.getAttribute('style'), attr);
  if (inline !== undefined && inline !== '') return inline;
  const val = el.getAttribute(attr);
  return val !== null && val !== '' ? val.trim() : undefined;
}

function buildWarpedPathElement(d: string, paint: ReflectionPaintAttrs, forceOpaque = false): string {
  const attrs: string[] = [];
  if (paint.emittedId) {
    attrs.push(`id="${escapeXmlAttr(paint.emittedId)}"`);
  }
  attrs.push(`d="${escapeXmlAttr(d)}"`);
  attrs.push(`fill="${escapeXmlAttr(paint.fill)}"`);
  if (paint.fillRule && paint.fillRule !== 'nonzero') {
    attrs.push(`fill-rule="${escapeXmlAttr(paint.fillRule)}"`);
  }
  if (!forceOpaque && paint.fillOpacity !== undefined && paint.fillOpacity !== '1') {
    attrs.push(`fill-opacity="${escapeXmlAttr(paint.fillOpacity)}"`);
  }
  if (paint.stroke && paint.stroke.toLowerCase() !== 'none') {
    attrs.push(`stroke="${escapeXmlAttr(paint.stroke)}"`);
    if (paint.strokeWidth) {
      attrs.push(`stroke-width="${escapeXmlAttr(paint.strokeWidth)}"`);
    }
    if (paint.strokeLinecap) {
      attrs.push(`stroke-linecap="${escapeXmlAttr(paint.strokeLinecap)}"`);
    }
    if (paint.strokeLinejoin) {
      attrs.push(`stroke-linejoin="${escapeXmlAttr(paint.strokeLinejoin)}"`);
    }
    if (!forceOpaque && paint.strokeOpacity !== undefined && paint.strokeOpacity !== '1') {
      attrs.push(`stroke-opacity="${escapeXmlAttr(paint.strokeOpacity)}"`);
    }
  }
  if (!forceOpaque && Number.isFinite(paint.opacity) && paint.opacity < 0.999) {
    attrs.push(`opacity="${roundCoord(Math.max(0, Math.min(1, paint.opacity)))}"`);
  }
  if (paint.clipPathRef) {
    attrs.push(`clip-path="url(#${escapeXmlAttr(paint.clipPathRef)})"`);
  }
  if (paint.blendMode === 'screen') {
    attrs.push('style="mix-blend-mode: screen"');
  } else if (paint.blendMode === 'multiply') {
    attrs.push('style="mix-blend-mode: multiply"');
  }
  return `<path ${attrs.join(' ')} />`;
}

/**
 * Reflects one or more live colored vector layers (preserving their exact gradients, strokes,
 * cylindrical curves, and nested group transforms) vertically across `waterlineY` using
 * continuous sinusoidal cubic Bézier wave warping (zero stair-stepping, zero slice seam lines):
 *
 * - Converts reflected source primitives (`path`, `polygon`, `rect`, `circle`, `ellipse`, `line`)
 *   into cubic Béziers, flips vertically around `waterlineY` with `verticalScale`, adaptively
 *   subdivides vertical/sloped edges, and smoothly displaces all points & cubic control handles via:
 *     `dx(y) = waveAmplitudePx * t^0.85 * sin(2π * waveCycles * t^0.72)`
 * - Clamps all generated clip/fade `<rect>` bounds strictly inside `[0, artboard.width] x [0, artboard.height]`
 *   so wave padding never causes EPS-10 BoundingBox artboard bleed.
 * - Default `opaqueBake: true` (EPS-10 Zero-Raster commercial mode): mathematically pre-blends every
 *   reflected path's fills, strokes, and gradient stop colors toward `fadeColor` (or deep water default)
 *   based on vertical distance below `waterlineY`, emitting 100% opaque pure vector paths with ZERO
 *   `<g opacity < 1>`, ZERO `stop-opacity < 1`, and ZERO fade-overlay raster triggers.
 * - Opt-in `opaqueBake: false`: legacy translucent `<g opacity>` + `fadeColor` wash or flush `<clipPath>` bands.
 */
export function runCreateWaterReflection(params: {
  sources: WaterReflectionSource[];
  waterlineY: number;
  verticalScale?: number;
  opacity?: number;
  fadeExponent?: number;
  rippleSlices?: number;
  waveAmplitudePx?: number;
  fadeColor?: string;
  opaqueBake?: boolean;
  shadowZones?: WaterReflectionShadowZone[];
  artboard?: { width: number; height: number };
  idPrefix?: string;
}): CreateWaterReflectionResult {
  if (!params.sources || params.sources.length === 0) {
    throw new Error('create_water_reflection requires at least one source layer.');
  }
  if (!Number.isFinite(params.waterlineY)) {
    throw new Error('waterlineY must be a finite number.');
  }

  // Strictly 100% Opaque EPS-10 Standard: always bake reflected fills/gradients opaque toward fadeColor
  const opaqueBake = true;
  const waterlineY = roundCoord(params.waterlineY);
  const verticalScale = Math.max(0.15, Math.min(1.0, params.verticalScale ?? 0.55));
  const peakOpacity = Math.max(0.05, Math.min(1.0, params.opacity ?? 0.38));
  const fadeExponent = Math.max(0.8, Math.min(3.0, params.fadeExponent ?? 1.65));
  const rippleSlices = Math.max(0, Math.min(32, Math.round(params.rippleSlices ?? 14)));
  const waveAmplitudePx = Math.max(0, Math.min(60, params.waveAmplitudePx ?? 8));
  const waveCycles =
    rippleSlices === 0 || waveAmplitudePx <= 0.01
      ? 0
      : Math.max(3, Math.min(8, Math.round(rippleSlices / 3) || 5));
  const prefix = sanitizeIdToken(
    params.idPrefix || `wrefl_${params.sources[0].layerId}_${Math.round(waterlineY)}`,
    'wrefl'
  );

  // 1. Collect & deduplicate all referenced <defs> blocks across source layers
  const rawDefsChunks: string[] = [];
  const defIdMap = new Map<string, string>();
  const seenDefIds = new Set<string>();

  for (const src of params.sources) {
    if (!src.referencedDefsSvg?.trim()) continue;
    const innerDefs = src.referencedDefsSvg
      .trim()
      .replace(/^<defs\b[^>]*>/i, '')
      .replace(/<\/defs>\s*$/i, '')
      .trim();
    if (!innerDefs) continue;

    const idScan = /\bid\s*=\s*["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = idScan.exec(innerDefs)) !== null) {
      const oldId = m[1];
      if (!defIdMap.has(oldId)) {
        defIdMap.set(oldId, `${prefix}_def_${sanitizeIdToken(oldId, 'd')}`);
      }
    }

    const sig = Array.from(innerDefs.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi))
      .map((x) => x[1])
      .join('|');
    if (sig && !seenDefIds.has(sig)) {
      seenDefIds.add(sig);
      rawDefsChunks.push(innerDefs);
    } else if (!sig) {
      rawDefsChunks.push(innerDefs);
    }
  }

  const rewriteDefRefs = (markup: string): string => {
    let out = markup;
    for (const [oldId, newId] of defIdMap.entries()) {
      const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out
        .replace(new RegExp(`url\\(\\s*['"]?#${escaped}['"]?\\s*\\)`, 'g'), `url(#${newId})`)
        .replace(new RegExp(`(xlink:href|href)\\s*=\\s*["']#${escaped}["']`, 'g'), `$1="#${newId}"`);
    }
    return out;
  };

  const rewriteDefsIdsAndRefs = (defsMarkup: string): string => {
    let out = rewriteDefRefs(defsMarkup);
    for (const [oldId, newId] of defIdMap.entries()) {
      const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\bid\\s*=\\s*["']${escaped}["']`, 'g'), `id="${newId}"`);
    }
    return flipReflectedGradientDefs(out, waterlineY, verticalScale);
  };

  const flippedSourceDefsChunks: string[] = rawDefsChunks.map((chunk) =>
    rewriteDefsIdsAndRefs(chunk)
  );

  // 2. Prepare cloned source artwork markup & determine vertical reflection extent
  const cleanedSourceSnippets: string[] = [];
  let srcMinX = Infinity;
  let srcMaxX = -Infinity;
  let srcMinY = Infinity;
  let srcMaxY = -Infinity;

  for (const src of params.sources) {
    const b = src.bbox;
    if (Number.isFinite(b.x) && Number.isFinite(b.width) && b.width > 0) {
      srcMinX = Math.min(srcMinX, b.x);
      srcMaxX = Math.max(srcMaxX, b.x + b.width);
    }
    if (Number.isFinite(b.y) && Number.isFinite(b.height) && b.height > 0) {
      srcMinY = Math.min(srcMinY, b.y);
      srcMaxY = Math.max(srcMaxY, b.y + b.height);
    }

    // Keep original `id` intact until `walkAndTag` inspects it for `*_Screen` / `*_Multiply` suffixes;
    // `walkAndTag` strips all container IDs and replaces primitive IDs with transient `__vmw_*` tags so
    // zero duplicate element IDs ever appear in the reflected output.
    const cleaned = rewriteDefRefs(src.outerSvg)
      .replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, '')
      .replace(/\s+data-vm-[a-z0-9-]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(
        /\s+xmlns(?::svg)?\s*=\s*(?:"http:\/\/www\.w3\.org\/2000\/svg"|'http:\/\/www\.w3\.org\/2000\/svg')/gi,
        ''
      )
      .trim();

    if (cleaned) {
      cleanedSourceSnippets.push(cleaned);
    }
  }

  if (!Number.isFinite(srcMinX) || !Number.isFinite(srcMinY)) {
    srcMinX = 0;
    srcMaxX = 600;
    srcMinY = Math.max(0, waterlineY - 400);
    srcMaxY = waterlineY;
  }

  const aboveSpan = Math.max(24, waterlineY - srcMinY);
  const reflHeight = roundCoord(aboveSpan * verticalScale);
  const reflBottomY = roundCoord(waterlineY + reflHeight);

  // 3. Continuous sinusoidal cubic Bézier wave warping via Paper.js
  interface WarpedPathRecord {
    d: string;
    paint: ReflectionPaintAttrs;
    elementSvg: string;
    isClosed: boolean;
    hasFill: boolean;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    midY: number;
  }

  const warpedRecords: WarpedPathRecord[] = [];
  let warpedMinX = Infinity;
  let warpedMaxX = -Infinity;
  let warpedMinY = Infinity;
  let warpedMaxY = -Infinity;

  const recordWarpedPoint = (
    p: Vec2,
    localBounds?: { minX: number; maxX: number; minY: number; maxY: number }
  ): void => {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (p.x < warpedMinX) warpedMinX = p.x;
    if (p.x > warpedMaxX) warpedMaxX = p.x;
    if (p.y < warpedMinY) warpedMinY = p.y;
    if (p.y > warpedMaxY) warpedMaxY = p.y;
    if (localBounds) {
      if (p.x < localBounds.minX) localBounds.minX = p.x;
      if (p.x > localBounds.maxX) localBounds.maxX = p.x;
      if (p.y < localBounds.minY) localBounds.minY = p.y;
      if (p.y > localBounds.maxY) localBounds.maxY = p.y;
    }
  };

  const evalNormalizedT = (yRefl: number): number =>
    Math.max(0, Math.min(1, (yRefl - waterlineY) / Math.max(1, reflHeight)));

  const evalWavePhase = (yRefl: number): number => {
    if (waveCycles <= 0) return 0;
    const t = evalNormalizedT(yRefl);
    return waveCycles * Math.pow(t, 0.72);
  };

  const evalWaveDx = (yRefl: number): number => {
    if (waveCycles <= 0 || waveAmplitudePx <= 0.01) return 0;
    const t = evalNormalizedT(yRefl);
    if (t <= 0) return 0;
    return (
      waveAmplitudePx *
      Math.pow(t, 0.85) *
      Math.sin(2 * Math.PI * waveCycles * Math.pow(t, 0.72))
    );
  };

  // Exact analytical d(dx)/d(yRefl) for C1-continuous cubic Bézier tangent handles
  const evalWaveDdxDy = (yRefl: number): number => {
    if (waveCycles <= 0 || waveAmplitudePx <= 0.01) return 0;
    const rawT = (yRefl - waterlineY) / Math.max(1, reflHeight);
    if (rawT <= 1e-4 || rawT >= 1) return 0;
    const t = rawT;
    const phi = 2 * Math.PI * waveCycles * Math.pow(t, 0.72);
    const dAmp = 0.85 * Math.pow(t, -0.15) * Math.sin(phi);
    const dOsc =
      Math.pow(t, 0.85) *
      Math.cos(phi) *
      (2 * Math.PI * waveCycles * 0.72 * Math.pow(t, -0.28));
    return (waveAmplitudePx * (dAmp + dOsc)) / Math.max(1, reflHeight);
  };

  const warpPoint = (srcPt: Vec2): Vec2 => {
    const yRefl = waterlineY - verticalScale * (srcPt.y - waterlineY);
    const xRefl = srcPt.x + evalWaveDx(yRefl);
    return { x: xRefl, y: yRefl };
  };

  const mapTangentVec = (srcPt: Vec2, tangent: Vec2): Vec2 => {
    const yRefl = waterlineY - verticalScale * (srcPt.y - waterlineY);
    const dyRefl = -verticalScale * tangent.y;
    const ddxDy = evalWaveDdxDy(yRefl);
    return {
      x: tangent.x + ddxDy * dyRefl,
      y: dyRefl,
    };
  };

  const MAX_WAVE_SUBDIV_DEPTH = 6;
  const WAVE_ERROR_TOLERANCE_PX = 0.75;
  const MAX_PHASE_SPAN_PER_CUBIC = 0.18;

  const warpCubicAdaptive = (piece: CubicPiece2D, depth: number): CubicPiece2D[] => {
    const q0 = warpPoint(piece.p0);
    const q3 = warpPoint(piece.p3);
    const h0 = mapTangentVec(piece.p0, { x: piece.c1.x - piece.p0.x, y: piece.c1.y - piece.p0.y });
    const h1 = mapTangentVec(piece.p3, { x: piece.c2.x - piece.p3.x, y: piece.c2.y - piece.p3.y });

    const mapped: CubicPiece2D = {
      p0: q0,
      c1: { x: q0.x + h0.x, y: q0.y + h0.y },
      c2: { x: q3.x + h1.x, y: q3.y + h1.y },
      p3: q3,
    };

    if (depth < MAX_WAVE_SUBDIV_DEPTH) {
      // Force subdivision across wave phase spans so straight vertical edges bend into silky S-waves
      const phaseSpan = Math.abs(evalWavePhase(q3.y) - evalWavePhase(q0.y));
      let mustSplit =
        waveCycles > 0 && waveAmplitudePx > 0.05 && phaseSpan > MAX_PHASE_SPAN_PER_CUBIC;

      if (!mustSplit) {
        for (const s of [0.25, 0.5, 0.75]) {
          const expected = warpPoint(evalCubic2D(piece, s));
          const approx = evalCubic2D(mapped, s);
          if (Math.hypot(expected.x - approx.x, expected.y - approx.y) > WAVE_ERROR_TOLERANCE_PX) {
            mustSplit = true;
            break;
          }
        }
      }

      if (mustSplit) {
        const [left, right] = splitCubicMid2D(piece);
        return [...warpCubicAdaptive(left, depth + 1), ...warpCubicAdaptive(right, depth + 1)];
      }
    }

    return [mapped];
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const warpSinglePaperPathToD = (
    pathItem: any,
    localBounds: { minX: number; maxX: number; minY: number; maxY: number }
  ): string => {
    const curves = pathItem.curves ?? [];
    if (curves.length === 0) return '';
    const closed = Boolean(pathItem.closed);
    const cmds: string[] = [];

    for (let i = 0; i < curves.length; i++) {
      const c = curves[i];
      const srcPiece: CubicPiece2D = {
        p0: { x: c.point1.x, y: c.point1.y },
        c1: { x: c.point1.x + c.handle1.x, y: c.point1.y + c.handle1.y },
        c2: { x: c.point2.x + c.handle2.x, y: c.point2.y + c.handle2.y },
        p3: { x: c.point2.x, y: c.point2.y },
      };

      const warpedPieces = warpCubicAdaptive(srcPiece, 0);
      for (let j = 0; j < warpedPieces.length; j++) {
        const wp = warpedPieces[j];
        recordWarpedPoint(wp.p0, localBounds);
        recordWarpedPoint(wp.p3, localBounds);
        if (i === 0 && j === 0) {
          cmds.push(`M ${roundCoord(wp.p0.x)} ${roundCoord(wp.p0.y)}`);
        }
        const isFlatHoriz =
          Math.abs(wp.p3.y - wp.p0.y) < 0.05 &&
          isStraightPiece(srcPiece) &&
          Math.abs(wp.c1.y - wp.p0.y) < 0.05 &&
          Math.abs(wp.c2.y - wp.p3.y) < 0.05;
        if (isFlatHoriz || (waveCycles === 0 && isStraightPiece(srcPiece))) {
          cmds.push(`L ${roundCoord(wp.p3.x)} ${roundCoord(wp.p3.y)}`);
        } else {
          cmds.push(
            `C ${roundCoord(wp.c1.x)} ${roundCoord(wp.c1.y)} ${roundCoord(wp.c2.x)} ${roundCoord(wp.c2.y)} ${roundCoord(wp.p3.x)} ${roundCoord(wp.p3.y)}`
          );
        }
      }
    }

    if (closed) cmds.push('Z');
    return cmds.join(' ');
  };

  const combinedSourceBody = cleanedSourceSnippets.join('\n');

  if (combinedSourceBody.trim()) {
    withPaperScope((scope) => {
      // Tag every drawable primitive in exact Z-order via jsdom DOMParser so we preserve
      // 100% of original paint attributes (including url(#...) gradients, strokes, opacity, fill-rule)
      // while letting Paper.js bake all nested <g transform> matrices & expand all primitives to Béziers.
      const styleByTagId = new Map<string, ReflectionPaintAttrs>();
      const { DOMParser: DomParserCtor, XMLSerializer: XmlSerializerCtor } =
        getHeadlessDomConstructors();

      let taggedSvgForPaper = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000">${combinedSourceBody}</svg>`;

      if (DomParserCtor && XmlSerializerCtor) {
        const parser = new DomParserCtor();
        const parsedDoc = parser.parseFromString(taggedSvgForPaper, 'image/svg+xml');
        const svgRoot = parsedDoc?.documentElement;
        if (svgRoot) {
          let seq = 0;
          const detectElementBlendMode = (node: Element): ReflectionBlendMode | undefined => {
            const blend = (getSvgAttrOrStyle(node, 'mix-blend-mode') ?? '').trim().toLowerCase();
            if (blend === 'screen') return 'screen';
            if (blend === 'multiply') return 'multiply';
            const nodeId = node.getAttribute('id') ?? '';
            if (/_Screen($|_| )/i.test(nodeId)) return 'screen';
            if (/_Multiply($|_| )/i.test(nodeId)) return 'multiply';
            return undefined;
          };

          const walkAndTag = (
            el: Element,
            inherited: {
              fill?: string;
              stroke?: string;
              strokeWidth?: string;
              strokeLinecap?: string;
              strokeLinejoin?: string;
              fillRule?: string;
              fillOpacity?: string;
              strokeOpacity?: string;
              opacity: number;
              blendMode: ReflectionBlendMode;
            }
          ): void => {
            const tag = el.tagName.toLowerCase();
            if (REFLECTION_SKIP_TAGS.has(tag)) return;
            const display = getSvgAttrOrStyle(el, 'display');
            const visibility = getSvgAttrOrStyle(el, 'visibility');
            if (display === 'none' || visibility === 'hidden') return;

            const curBlendMode: ReflectionBlendMode =
              detectElementBlendMode(el) ?? inherited.blendMode;

            const ownOpStr = getSvgAttrOrStyle(el, 'opacity');
            const ownOp = ownOpStr !== undefined ? parseFloat(ownOpStr) : 1;
            const curOpacity =
              inherited.opacity * (Number.isFinite(ownOp) ? Math.max(0, Math.min(1, ownOp)) : 1);

            const curStyle = {
              fill: getSvgAttrOrStyle(el, 'fill') ?? inherited.fill,
              stroke: getSvgAttrOrStyle(el, 'stroke') ?? inherited.stroke,
              strokeWidth: getSvgAttrOrStyle(el, 'stroke-width') ?? inherited.strokeWidth,
              strokeLinecap: getSvgAttrOrStyle(el, 'stroke-linecap') ?? inherited.strokeLinecap,
              strokeLinejoin: getSvgAttrOrStyle(el, 'stroke-linejoin') ?? inherited.strokeLinejoin,
              fillRule: getSvgAttrOrStyle(el, 'fill-rule') ?? inherited.fillRule,
              fillOpacity: getSvgAttrOrStyle(el, 'fill-opacity') ?? inherited.fillOpacity,
              strokeOpacity: getSvgAttrOrStyle(el, 'stroke-opacity') ?? inherited.strokeOpacity,
              opacity: curOpacity,
              blendMode: curBlendMode,
            };

            if (REFLECTION_PRIMITIVE_TAGS.has(tag)) {
              const tagId = `__vmw_${seq++}`;
              el.setAttribute('id', tagId);
              const defaultFill = tag === 'line' || tag === 'polyline' ? 'none' : '#000000';
              styleByTagId.set(tagId, {
                fill: curStyle.fill ?? defaultFill,
                stroke: curStyle.stroke,
                strokeWidth: curStyle.strokeWidth,
                strokeLinecap: curStyle.strokeLinecap,
                strokeLinejoin: curStyle.strokeLinejoin,
                fillRule: curStyle.fillRule,
                opacity: curStyle.opacity,
                fillOpacity: curStyle.fillOpacity,
                strokeOpacity: curStyle.strokeOpacity,
                blendMode: curStyle.blendMode,
              });
              return;
            }

            // Strip original container IDs so Paper.js never retains duplicate IDs
            if (el.hasAttribute('id')) {
              el.removeAttribute('id');
            }

            const children = Array.from(el.children);
            for (const child of children) {
              walkAndTag(child, curStyle);
            }
          };

          walkAndTag(svgRoot, { opacity: 1, blendMode: 'normal' });
          const serializer = new XmlSerializerCtor();
          taggedSvgForPaper = serializer.serializeToString(svgRoot);
        }
      }

      const imported = scope.project.importSVG(taggedSvgForPaper, {
        insert: true,
        expandShapes: true,
        applyMatrix: true,
      });

      if (imported) {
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

        for (const item of collected) {
          const itemName = typeof item.name === 'string' ? item.name : '';
          const taggedPaint = itemName ? styleByTagId.get(itemName) : undefined;
          let paint: ReflectionPaintAttrs;
          if (taggedPaint) {
            paint = taggedPaint;
          } else {
            const fallback = extractPaperStyle(item);
            let effectiveOpacity = 1;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let curr: any = item;
            while (curr && curr.className !== 'Layer') {
              if (typeof curr.opacity === 'number' && Number.isFinite(curr.opacity)) {
                effectiveOpacity *= curr.opacity;
              }
              curr = curr.parent;
            }
            paint = {
              fill: fallback.fill ?? 'none',
              stroke: fallback.stroke,
              strokeWidth:
                fallback.strokeWidth !== undefined
                  ? String(roundCoord(fallback.strokeWidth))
                  : undefined,
              fillRule: fallback.fillRule,
              opacity: Math.max(0, Math.min(1, effectiveOpacity)),
            };
          }

          const localBounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
          let warpedD = '';
          let isClosed = false;
          if (item.className === 'CompoundPath') {
            const parts: string[] = [];
            for (const child of item.children ?? []) {
              const partD = warpSinglePaperPathToD(child, localBounds);
              if (partD) parts.push(partD);
              if (child.closed) isClosed = true;
            }
            warpedD = parts.join(' ');
          } else {
            warpedD = warpSinglePaperPathToD(item, localBounds);
            isClosed = Boolean(item.closed);
          }

          if (!warpedD) continue;
          // Skip completely invisible no-fill no-stroke primitives
          if (
            paint.fill.toLowerCase() === 'none' &&
            (!paint.stroke || paint.stroke.toLowerCase() === 'none')
          ) {
            continue;
          }

          const minX = Number.isFinite(localBounds.minX) ? localBounds.minX : srcMinX;
          const maxX = Number.isFinite(localBounds.maxX) ? localBounds.maxX : srcMaxX;
          const minY = Number.isFinite(localBounds.minY) ? localBounds.minY : waterlineY;
          const maxY = Number.isFinite(localBounds.maxY) ? localBounds.maxY : reflBottomY;
          const midY = (minY + maxY) / 2;

          warpedRecords.push({
            d: warpedD,
            paint,
            elementSvg: buildWarpedPathElement(warpedD, paint),
            isClosed,
            hasFill: paint.fill.toLowerCase() !== 'none',
            minX,
            maxX,
            minY,
            maxY,
            midY,
          });
        }

        imported.remove();
      }
    });
  }

  // 4. Strictly clamp clip/fade bounds inside [0, artboard.width] x [0, artboard.height]
  const hasArtboard =
    Boolean(params.artboard) &&
    Number.isFinite(params.artboard!.width) &&
    Number.isFinite(params.artboard!.height) &&
    params.artboard!.width > 0 &&
    params.artboard!.height > 0;
  const artW = hasArtboard ? params.artboard!.width : Infinity;
  const artH = hasArtboard ? params.artboard!.height : Infinity;

  // Exclude reflected paths that lie completely beyond the visible clipped water region [0, artW] x [waterlineY, artH]
  const visibleWarpedRecords = hasArtboard
    ? warpedRecords.filter(
        (rec) => rec.minY < artH && rec.maxY > waterlineY && rec.maxX > 0 && rec.minX < artW
      )
    : warpedRecords;

  const padX = Math.max(24, waveAmplitudePx + 16);
  const rawClipLeftX = Math.min(srcMinX, Number.isFinite(warpedMinX) ? warpedMinX : srcMinX) - padX;
  const rawClipRightX = Math.max(srcMaxX, Number.isFinite(warpedMaxX) ? warpedMaxX : srcMaxX) + padX;
  const rawClipTopY = waterlineY;
  const rawClipBottomY = reflBottomY;

  const clampedLeftX = Math.max(0, Math.min(artW, rawClipLeftX));
  const clampedRightX = Math.max(clampedLeftX, Math.min(artW, rawClipRightX));
  const clampedTopY = Math.max(0, Math.min(artH, rawClipTopY));
  const clampedBottomY = Math.max(clampedTopY, Math.min(artH, rawClipBottomY));

  const artboardClamped =
    Math.abs(clampedLeftX - rawClipLeftX) > 0.01 ||
    Math.abs(clampedRightX - rawClipRightX) > 0.01 ||
    Math.abs(clampedTopY - rawClipTopY) > 0.01 ||
    Math.abs(clampedBottomY - rawClipBottomY) > 0.01;

  const clipLeftX = roundCoord(clampedLeftX);
  const clipTopY = roundCoord(clampedTopY);
  const clipBottomY = roundCoord(clampedBottomY);
  const clipWidth = roundCoord(Math.max(1, clampedRightX - clampedLeftX));
  const clipHeight = roundCoord(Math.max(1, clampedBottomY - clampedTopY));

  const defsEntries: string[] = [];
  const outputGroups: string[] = [];
  let emittedSliceCount = 1;
  let skippedTranslucentOverlayCount = 0;
  let preservedScreenCount = 0;
  let preservedMultiplyCount = 0;
  let shadowZoneCountOut = 0;

  if (opaqueBake) {
    // EPS-10 Zero-Raster Opaque Bake Mode (DEFAULT):
    // - Normal opaque paths: mathematically pre-blended toward `bakeColor` by vertical distance below `waterlineY`.
    // - `*_Screen` glows: PRESERVED with `style="mix-blend-mode: screen"` + unique `*_Screen` ID + 100% opaque
    //   stops attenuated toward `#000000` (`C_reflected = k * C_s`), so `#000000` edges remain 100% invisible
    //   over reflected walls, windows, AND water while luminous centers glow naturally.
    // - `*_Multiply` shadows: PRESERVED with `style="mix-blend-mode: multiply"` + unique `*_Multiply` ID + 100%
    //   opaque stops attenuated toward `#FFFFFF` (`C_reflected = 1 - k * (1 - C_s)`).
    // - Non-blend translucent overlays (glass tints/glare with opacity < 0.6 or gradient max stop-opacity < 0.7)
    //   are skipped so warm lit interiors stay crisp.
    const parsedFade = params.fadeColor ? parseCssColorWithAlpha(params.fadeColor) : null;
    const bakeColor = parsedFade
      ? rgbToHex(parsedFade.r, parsedFade.g, parsedFade.b)
      : DEFAULT_REFLECTION_WATER_HEX;

    const evalKeepFactor = (yRefl: number): number => {
      const t = evalNormalizedT(yRefl);
      return Math.max(0, Math.min(1, peakOpacity * Math.pow(1 - t, fadeExponent)));
    };

    // Parse flipped source gradients so each referenced gradient can be baked into 100% opaque stops
    const rawGradientById = new Map<string, Element>();
    const nonGradientDefById = new Map<string, string>();
    const { DOMParser: DomParserCtor, XMLSerializer: XmlSerializerCtor } =
      getHeadlessDomConstructors();

    if (flippedSourceDefsChunks.length > 0 && DomParserCtor && XmlSerializerCtor) {
      const parser = new DomParserCtor();
      const serializer = new XmlSerializerCtor();
      const defsDoc = parser.parseFromString(
        `<svg xmlns="http://www.w3.org/2000/svg"><defs>${flippedSourceDefsChunks.join('\n')}</defs></svg>`,
        'image/svg+xml'
      );
      const defsEl = defsDoc?.querySelector('defs');
      if (defsEl) {
        for (const child of Array.from(defsEl.children)) {
          const id = child.getAttribute('id');
          if (!id) continue;
          const tag = child.tagName.toLowerCase();
          if (tag === 'lineargradient' || tag === 'radialgradient') {
            rawGradientById.set(id, child);
          } else {
            nonGradientDefById.set(
              id,
              serializer
                .serializeToString(child)
                .replace(/\s+xmlns(?::svg)?="http:\/\/www\.w3\.org\/2000\/svg"/gi, '')
            );
          }
        }
      }
    }

    const bakedGradCache = new Map<string, string>();
    const bakedDefsList: string[] = [];
    const usedNonGradIds = new Set<string>();
    let bakedGradSeq = 0;

    const bakeGradientForRecord = (
      rawGradId: string,
      pathMinY: number,
      pathMaxY: number,
      pathMidY: number,
      pathAlpha: number,
      blendMode: ReflectionBlendMode
    ): string | null => {
      const srcEl = rawGradientById.get(rawGradId);
      if (!srcEl) {
        if (nonGradientDefById.has(rawGradId)) usedNonGradIds.add(rawGradId);
        return null;
      }

      const qMin = Math.round(evalNormalizedT(pathMinY) * 40);
      const qMax = Math.round(evalNormalizedT(pathMaxY) * 40);
      const qAlpha = Math.round(Math.max(0, Math.min(1, pathAlpha)) * 50);
      const cacheKey = `${rawGradId}|${blendMode}|${qMin}|${qMax}|${qAlpha}`;
      const cached = bakedGradCache.get(cacheKey);
      if (cached) return cached;

      const bakedId = `${rawGradId}_bk${bakedGradSeq++}`;
      const tag = srcEl.tagName.toLowerCase();
      const isLinear = tag === 'lineargradient';
      const isUserSpace =
        (srcEl.getAttribute('gradientUnits') || '').toLowerCase() === 'userspaceonuse';

      const attrParts: string[] = [`id="${escapeXmlAttr(bakedId)}"`];
      for (const attr of Array.from(srcEl.attributes)) {
        if (attr.name === 'id' || attr.name === 'xmlns') continue;
        attrParts.push(`${attr.name}="${escapeXmlAttr(attr.value)}"`);
      }

      const rawY1 = srcEl.getAttribute('y1');
      const rawY2 = srcEl.getAttribute('y2');
      const stops = Array.from(srcEl.children).filter(
        (c) => c.tagName.toLowerCase() === 'stop'
      );

      const stopMarkupParts: string[] = [];
      for (const stop of stops) {
        const offsetAttr = stop.getAttribute('offset') ?? '0%';
        const offsetFrac = parseGradientOffsetFrac(offsetAttr);
        const stopColor = getSvgAttrOrStyle(stop, 'stop-color') ?? '#000000';
        const stopOpacity = parseOptionalOpacity(getSvgAttrOrStyle(stop, 'stop-opacity'));

        let stopY = pathMidY;
        if (isLinear) {
          if (isUserSpace && rawY1 !== null && rawY2 !== null) {
            const y1Num = parseFloat(rawY1);
            const y2Num = parseFloat(rawY2);
            if (Number.isFinite(y1Num) && Number.isFinite(y2Num)) {
              stopY = y1Num + offsetFrac * (y2Num - y1Num);
            }
          } else {
            const p1 = parseUnitOrPercent(rawY1, 0);
            const p2 = parseUnitOrPercent(rawY2, 0);
            const fracY = p1 + offsetFrac * (p2 - p1);
            stopY = pathMinY + fracY * (pathMaxY - pathMinY);
          }
        }

        const keep = evalKeepFactor(stopY) * pathAlpha * stopOpacity;
        const bakedStopHex = blendCssColorForReflectionMode(stopColor, keep, blendMode, bakeColor);
        stopMarkupParts.push(
          `<stop offset="${escapeXmlAttr(offsetAttr)}" stop-color="${bakedStopHex}" />`
        );
      }

      const tagOut = isLinear ? 'linearGradient' : 'radialGradient';
      bakedDefsList.push(
        `<${tagOut} ${attrParts.join(' ')}>${stopMarkupParts.join('')}</${tagOut}>`
      );
      bakedGradCache.set(cacheKey, bakedId);
      return bakedId;
    };

    const bakePaintValue = (
      rawPaint: string,
      pathMinY: number,
      pathMaxY: number,
      pathMidY: number,
      pathAlpha: number,
      blendMode: ReflectionBlendMode
    ): string => {
      const trimmed = rawPaint.trim();
      if (!trimmed || trimmed.toLowerCase() === 'none') return 'none';
      const urlMatch = trimmed.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
      if (urlMatch) {
        const bakedGradId = bakeGradientForRecord(
          urlMatch[1],
          pathMinY,
          pathMaxY,
          pathMidY,
          pathAlpha,
          blendMode
        );
        return bakedGradId ? `url(#${bakedGradId})` : trimmed;
      }
      const keep = evalKeepFactor(pathMidY) * pathAlpha;
      return blendCssColorForReflectionMode(trimmed, keep, blendMode, bakeColor);
    };

    // Inspect gradient max stop-opacity so translucent glass tints, glares, light cones,
    // and halo overlays (max stop-opacity < 0.7) are NOT baked into opaque water-colored slabs
    // that block warm interiors or architectural details underneath.
    const gradientMaxStopAlphaCache = new Map<string, number>();
    const getGradientMaxStopAlpha = (rawGradId: string): number => {
      const cached = gradientMaxStopAlphaCache.get(rawGradId);
      if (cached !== undefined) return cached;
      const srcEl = rawGradientById.get(rawGradId);
      if (!srcEl) {
        gradientMaxStopAlphaCache.set(rawGradId, 1);
        return 1;
      }
      const stops = Array.from(srcEl.children).filter(
        (c) => c.tagName.toLowerCase() === 'stop'
      );
      if (stops.length === 0) {
        gradientMaxStopAlphaCache.set(rawGradId, 1);
        return 1;
      }
      let maxAlpha = 0;
      for (const stop of stops) {
        const stopOpacity = parseOptionalOpacity(getSvgAttrOrStyle(stop, 'stop-opacity'));
        const parsedColor = parseCssColorWithAlpha(
          getSvgAttrOrStyle(stop, 'stop-color') ?? '#000000'
        );
        const eff = stopOpacity * (parsedColor ? parsedColor.a : 1);
        if (eff > maxAlpha) maxAlpha = eff;
      }
      gradientMaxStopAlphaCache.set(rawGradId, maxAlpha);
      return maxAlpha;
    };

    const isTranslucentOverlayPaint = (rawPaint: string, attrAlpha: number): boolean => {
      const trimmed = rawPaint.trim();
      if (!trimmed || trimmed.toLowerCase() === 'none') return false;
      const urlMatch = trimmed.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
      if (urlMatch) {
        const maxStopAlpha = getGradientMaxStopAlpha(urlMatch[1]);
        return maxStopAlpha < 0.7 || maxStopAlpha * attrAlpha < 0.6;
      }
      const parsed = parseCssColorWithAlpha(trimmed);
      const colorAlpha = parsed ? parsed.a : 1;
      return colorAlpha * attrAlpha < 0.6;
    };

    const waterlineClipId = `${prefix}_waterline_clip`;
    let pendingNormalPaths: string[] = [];
    const emittedOpaqueRecords: Array<{
      d: string;
      paint: ReflectionPaintAttrs;
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
    }> = [];
    const flushNormalChunk = () => {
      if (pendingNormalPaths.length === 0) return;
      outputGroups.push(
        `<g clip-path="url(#${escapeXmlAttr(waterlineClipId)})">\n${pendingNormalPaths.join('\n')}\n</g>`
      );
      pendingNormalPaths = [];
    };

    for (const rec of visibleWarpedRecords) {
      const recBlendMode: ReflectionBlendMode = 'normal';
      const baseOp = Number.isFinite(rec.paint.opacity) ? rec.paint.opacity : 1;

      if (baseOp <= 0.01) {
        skippedTranslucentOverlayCount++;
        continue;
      }

      // Skip low-opacity legacy translucent overlays (glass tints/glare) so they never turn into
      // solid water-colored slabs blocking warm interiors underneath.
      if (baseOp < 0.6) {
        skippedTranslucentOverlayCount++;
        continue;
      }

      const fillAlpha = baseOp * parseOptionalOpacity(rec.paint.fillOpacity);
      const strokeAlpha = baseOp * parseOptionalOpacity(rec.paint.strokeOpacity);

      const hasFill = rec.paint.fill.trim().toLowerCase() !== 'none';
      const hasStroke = Boolean(rec.paint.stroke && rec.paint.stroke.trim().toLowerCase() !== 'none');

      const skipFill = hasFill && isTranslucentOverlayPaint(rec.paint.fill, fillAlpha);
      const skipStroke = hasStroke && isTranslucentOverlayPaint(rec.paint.stroke!, strokeAlpha);

      const effectiveFill = skipFill ? 'none' : rec.paint.fill;
      const effectiveStroke = skipStroke ? undefined : rec.paint.stroke;

      if (
        effectiveFill.trim().toLowerCase() === 'none' &&
        (!effectiveStroke || effectiveStroke.trim().toLowerCase() === 'none')
      ) {
        skippedTranslucentOverlayCount++;
        continue;
      }
      if (skipFill || skipStroke) {
        skippedTranslucentOverlayCount++;
      }

      const bakedFill = bakePaintValue(
        effectiveFill,
        rec.minY,
        rec.maxY,
        rec.midY,
        fillAlpha,
        recBlendMode
      );
      const bakedStroke =
        effectiveStroke && effectiveStroke.toLowerCase() !== 'none'
          ? bakePaintValue(
              effectiveStroke,
              rec.minY,
              rec.maxY,
              rec.midY,
              strokeAlpha,
              recBlendMode
            )
          : undefined;

      const opaquePaint: ReflectionPaintAttrs = {
        fill: bakedFill,
        stroke: bakedStroke,
        strokeWidth: rec.paint.strokeWidth,
        strokeLinecap: rec.paint.strokeLinecap,
        strokeLinejoin: rec.paint.strokeLinejoin,
        fillRule: rec.paint.fillRule,
        opacity: 1,
      };
      pendingNormalPaths.push(buildWarpedPathElement(rec.d, opaquePaint, true));
      emittedOpaqueRecords.push({
        d: rec.d,
        paint: opaquePaint,
        minX: rec.minX,
        maxX: rec.maxX,
        minY: rec.minY,
        maxY: rec.maxY,
      });
    }

    flushNormalChunk();
    if (outputGroups.length === 0) {
      outputGroups.push(`<g clip-path="url(#${escapeXmlAttr(waterlineClipId)})"></g>`);
    }

    // Optional single-level clipped shadowZones (no nested <clipPath>):
    // Mathematically clips each zone polygon against y >= waterlineY and artboard bounds
    // using Sutherland-Hodgman before emitting a sibling <g clip-path="url(#...shadow_zone_i)">.
    let appliedShadowZoneCount = 0;
    if (params.shadowZones && params.shadowZones.length > 0 && emittedOpaqueRecords.length > 0) {
      const zoneClipMinX = clipLeftX;
      const zoneClipMaxX = roundCoord(clipLeftX + clipWidth);
      const zoneClipMinY = roundCoord(Math.max(waterlineY, clipTopY));
      const zoneClipMaxY = roundCoord(clipTopY + clipHeight);

      const parseZonePoints = (ptsStr: string): Array<{ x: number; y: number }> => {
        const nums = (ptsStr.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [])
          .map(Number)
          .filter(Number.isFinite);
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i + 1 < nums.length; i += 2) {
          pts.push({ x: nums[i], y: nums[i + 1] });
        }
        return pts;
      };

      const clipZonePolygonSH = (
        pts: Array<{ x: number; y: number }>
      ): Array<{ x: number; y: number }> => {
        if (pts.length < 3) return [];
        const edges: Array<{
          inside: (p: { x: number; y: number }) => boolean;
          intersect: (
            a: { x: number; y: number },
            b: { x: number; y: number }
          ) => { x: number; y: number };
        }> = [
          {
            inside: (p) => p.x >= zoneClipMinX,
            intersect: (a, b) => {
              const t = (zoneClipMinX - a.x) / (b.x - a.x || 1e-12);
              return { x: zoneClipMinX, y: a.y + t * (b.y - a.y) };
            },
          },
          {
            inside: (p) => p.x <= zoneClipMaxX,
            intersect: (a, b) => {
              const t = (zoneClipMaxX - a.x) / (b.x - a.x || 1e-12);
              return { x: zoneClipMaxX, y: a.y + t * (b.y - a.y) };
            },
          },
          {
            inside: (p) => p.y >= zoneClipMinY,
            intersect: (a, b) => {
              const t = (zoneClipMinY - a.y) / (b.y - a.y || 1e-12);
              return { x: a.x + t * (b.x - a.x), y: zoneClipMinY };
            },
          },
          {
            inside: (p) => p.y <= zoneClipMaxY,
            intersect: (a, b) => {
              const t = (zoneClipMaxY - a.y) / (b.y - a.y || 1e-12);
              return { x: a.x + t * (b.x - a.x), y: zoneClipMaxY };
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
      };

      const darkenOpaqueColor = (rawColor: string, factor: number): string => {
        const parsed = parseCssColorWithAlpha(rawColor);
        if (!parsed) return rawColor;
        const scale = 1 - factor;
        return rgbToHex(
          Math.round(parsed.r * scale),
          Math.round(parsed.g * scale),
          Math.round(parsed.b * scale)
        );
      };

      // Index baked gradient definitions by id so shadow zones can clone & darken gradient stops
      const bakedDefMarkupById = new Map<string, string>();
      for (const defMarkup of bakedDefsList) {
        const idMatch = defMarkup.match(/\bid\s*=\s*["']([^"']+)["']/i);
        if (idMatch) {
          bakedDefMarkupById.set(idMatch[1], defMarkup);
        }
      }
      const darkenedGradCache = new Map<string, string>();
      const usedZoneGradIds = new Set<string>(bakedDefMarkupById.keys());

      const cloneDarkenedZoneGradient = (baseGradId: string, factor: number, zoneIdx: number): string | null => {
        const cacheKey = `${baseGradId}|${zoneIdx}`;
        const cached = darkenedGradCache.get(cacheKey);
        if (cached) return cached;
        const baseMarkup = bakedDefMarkupById.get(baseGradId);
        if (!baseMarkup) return null;

        let newId = `${baseGradId}_sz${zoneIdx}`;
        let collisionCounter = 1;
        while (usedZoneGradIds.has(newId)) {
          newId = `${baseGradId}_sz${zoneIdx}_${collisionCounter++}`;
        }
        usedZoneGradIds.add(newId);

        let cloned = baseMarkup.replace(
          /\bid\s*=\s*["'][^"']+["']/i,
          `id="${escapeXmlAttr(newId)}"`
        );
        // Darken stop-color attributes AND inline style stop-color declarations, stripping stop-opacity
        cloned = cloned.replace(
          /stop-color\s*=\s*["']([^"']+)["']/gi,
          (_m, colorVal: string) => `stop-color="${escapeXmlAttr(darkenOpaqueColor(colorVal, factor))}"`
        );
        cloned = cloned.replace(
          /style\s*=\s*["']([^"']*)["']/gi,
          (_m, styleVal: string) => {
            const rewritten = styleVal
              .replace(/stop-color\s*:\s*([^;]+)/gi, (_sm, cv: string) => `stop-color: ${darkenOpaqueColor(cv.trim(), factor)}`)
              .replace(/stop-opacity\s*:\s*[^;]+;?/gi, '')
              .trim();
            return rewritten ? `style="${escapeXmlAttr(rewritten)}"` : '';
          }
        );
        cloned = cloned.replace(/\s+stop-opacity\s*=\s*["'][^"']*["']/gi, '');
        bakedDefsList.push(cloned);
        darkenedGradCache.set(cacheKey, newId);
        return newId;
      };

      const darkenZonePaint = (rawPaint: string, factor: number, zoneIdx: number): string => {
        const trimmed = rawPaint.trim();
        if (!trimmed || trimmed.toLowerCase() === 'none') return 'none';
        const urlMatch = trimmed.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
        if (urlMatch) {
          const darkGradId = cloneDarkenedZoneGradient(urlMatch[1], factor, zoneIdx);
          return darkGradId ? `url(#${darkGradId})` : trimmed;
        }
        if (/url\(\s*['"]?#[^)'"]+['"]?\s*\)/i.test(trimmed)) {
          return trimmed.replace(
            /url\(\s*['"]?#([^)'"]+)['"]?\s*\)/gi,
            (_m, gid: string) => {
              const darkGradId = cloneDarkenedZoneGradient(gid, factor, zoneIdx);
              return darkGradId ? `url(#${darkGradId})` : _m;
            }
          );
        }
        return darkenOpaqueColor(trimmed, factor);
      };

      for (let zIdx = 0; zIdx < params.shadowZones.length; zIdx++) {
        const zone = params.shadowZones[zIdx];
        if (!zone || typeof zone.points !== 'string') continue;
        const rawPts = parseZonePoints(zone.points);
        const clippedPts = clipZonePolygonSH(rawPts);
        if (clippedPts.length < 3) continue;

        let zMinX = Infinity;
        let zMaxX = -Infinity;
        let zMinY = Infinity;
        let zMaxY = -Infinity;
        for (const p of clippedPts) {
          if (p.x < zMinX) zMinX = p.x;
          if (p.x > zMaxX) zMaxX = p.x;
          if (p.y < zMinY) zMinY = p.y;
          if (p.y > zMaxY) zMaxY = p.y;
        }
        if (zMaxX - zMinX < 0.5 || zMaxY - zMinY < 0.5) continue;

        const factor = Math.max(0.05, Math.min(0.85, zone.darkenFactor ?? 0.3));
        const zonePaths: string[] = [];

        for (const rec of emittedOpaqueRecords) {
          if (
            rec.maxX < zMinX - 1 ||
            rec.minX > zMaxX + 1 ||
            rec.maxY < zMinY - 1 ||
            rec.minY > zMaxY + 1
          ) {
            continue;
          }
          const darkPaint: ReflectionPaintAttrs = {
            ...rec.paint,
            fill: darkenZonePaint(rec.paint.fill, factor, zIdx),
            stroke:
              rec.paint.stroke && rec.paint.stroke.toLowerCase() !== 'none'
                ? darkenZonePaint(rec.paint.stroke, factor, zIdx)
                : undefined,
            opacity: 1,
          };
          zonePaths.push(buildWarpedPathElement(rec.d, darkPaint, true));
        }

        if (zonePaths.length === 0) continue;

        const zoneClipId = `${prefix}_shadow_zone_${zIdx}`;
        const ptsAttr = clippedPts.map((p) => `${p.x},${p.y}`).join(' ');
        defsEntries.push(
          `<clipPath id="${escapeXmlAttr(zoneClipId)}"><polygon points="${escapeXmlAttr(ptsAttr)}" /></clipPath>`
        );
        // Sibling group at single-level clipPath (never nested inside waterlineClipId)
        outputGroups.push(
          `<g clip-path="url(#${escapeXmlAttr(zoneClipId)})" data-vm-role="reflection-shadow-zone">\n${zonePaths.join('\n')}\n</g>`
        );
        appliedShadowZoneCount++;
      }
    }

    for (const nonGradId of usedNonGradIds) {
      const raw = nonGradientDefById.get(nonGradId);
      if (raw) defsEntries.push(raw);
    }
    defsEntries.push(...bakedDefsList);

    defsEntries.push(
      `<clipPath id="${escapeXmlAttr(waterlineClipId)}">` +
        `<rect x="${clipLeftX}" y="${clipTopY}" width="${clipWidth}" height="${clipHeight}" />` +
        `</clipPath>`
    );

    emittedSliceCount = 1;
    if (appliedShadowZoneCount > 0) {
      // Track shadowZoneCount on return object via outer variable
      shadowZoneCountOut = appliedShadowZoneCount;
    }
  } else {
    // Legacy opt-in translucent alpha mode (strictly clamped to artboard bounds)
    defsEntries.push(...flippedSourceDefsChunks);
    const warpedMarkupBody = visibleWarpedRecords.map((r) => r.elementSvg).join('\n');
    const hasFadeColor = Boolean(params.fadeColor && params.fadeColor.trim());

    if (hasFadeColor) {
      const fadeColor = params.fadeColor!.trim();
      const waterlineClipId = `${prefix}_waterline_clip`;
      const fadeClipId = `${prefix}_fade_clip`;
      const fadeGradId = `${prefix}_water_fade`;

      defsEntries.push(
        `<clipPath id="${escapeXmlAttr(waterlineClipId)}">` +
          `<rect x="${clipLeftX}" y="${clipTopY}" width="${clipWidth}" height="${clipHeight}" />` +
          `</clipPath>`
      );

      const silhouetteClipPaths = visibleWarpedRecords
        .filter((r) => r.isClosed && r.hasFill)
        .map((r) => `<path d="${escapeXmlAttr(r.d)}" />`);

      const useSilhouetteClip = silhouetteClipPaths.length > 0;
      if (useSilhouetteClip) {
        defsEntries.push(
          `<clipPath id="${escapeXmlAttr(fadeClipId)}">\n${silhouetteClipPaths.join('\n')}\n</clipPath>`
        );
      }

      defsEntries.push(
        `<linearGradient id="${escapeXmlAttr(fadeGradId)}" x1="0%" y1="0%" x2="0%" y2="100%">` +
          `<stop offset="0%" stop-color="${escapeXmlAttr(fadeColor)}" stop-opacity="0.06" />` +
          `<stop offset="55%" stop-color="${escapeXmlAttr(fadeColor)}" stop-opacity="0.48" />` +
          `<stop offset="100%" stop-color="${escapeXmlAttr(fadeColor)}" stop-opacity="0.9" />` +
          `</linearGradient>`
      );

      const fadeWashRect = useSilhouetteClip
        ? `<rect x="${clipLeftX}" y="${clipTopY}" width="${clipWidth}" height="${clipHeight}" fill="url(#${escapeXmlAttr(fadeGradId)})" clip-path="url(#${escapeXmlAttr(fadeClipId)})" />`
        : `<rect x="${clipLeftX}" y="${clipTopY}" width="${clipWidth}" height="${clipHeight}" fill="url(#${escapeXmlAttr(fadeGradId)})" />`;

      outputGroups.push(
        `<g clip-path="url(#${escapeXmlAttr(waterlineClipId)})">` +
          `<g opacity="${roundCoord(peakOpacity)}">\n${warpedMarkupBody}\n</g>\n` +
          `${fadeWashRect}` +
          `</g>`
      );
      emittedSliceCount = 1;
    } else if (rippleSlices === 0) {
      const clipId = `${prefix}_clip_full`;
      defsEntries.push(
        `<clipPath id="${escapeXmlAttr(clipId)}">` +
          `<rect x="${clipLeftX}" y="${clipTopY}" width="${clipWidth}" height="${clipHeight}" />` +
          `</clipPath>`
      );
      outputGroups.push(
        `<g clip-path="url(#${escapeXmlAttr(clipId)})" opacity="${roundCoord(peakOpacity)}">\n${warpedMarkupBody}\n</g>`
      );
      emittedSliceCount = 1;
    } else {
      // Pure EPS-10 downward opacity fade across strictly flush ZERO-OVERLAP <clipPath> bands
      // (`slice[i+1].y === slice[i].y + slice[i].height`) with ZERO horizontal translate shift!
      const bandYs: number[] = [];
      for (let i = 0; i <= rippleSlices; i++) {
        if (i === 0) {
          bandYs.push(clipTopY);
        } else if (i === rippleSlices) {
          bandYs.push(clipBottomY);
        } else {
          const t = Math.pow(i / rippleSlices, 1.32);
          bandYs.push(roundCoord(clipTopY + t * clipHeight));
        }
      }

      let validBandCount = 0;
      for (let i = 0; i < rippleSlices; i++) {
        const y0 = bandYs[i];
        const y1 = bandYs[i + 1];
        const bandH = roundCoord(y1 - y0);
        if (bandH <= 0) continue;

        const tMid = ((y0 + y1) / 2 - clipTopY) / Math.max(1, clipHeight);
        const sliceOpacity = roundCoord(
          Math.max(0.05, peakOpacity * (1 - 0.84 * Math.pow(Math.max(0, Math.min(1, tMid)), 0.92)))
        );

        const clipId = `${prefix}_slice_${validBandCount}`;
        defsEntries.push(
          `<clipPath id="${escapeXmlAttr(clipId)}">` +
            `<rect x="${clipLeftX}" y="${y0}" width="${clipWidth}" height="${bandH}" />` +
            `</clipPath>`
        );

        outputGroups.push(
          `<g clip-path="url(#${escapeXmlAttr(clipId)})" opacity="${sliceOpacity}">\n${warpedMarkupBody}\n</g>`
        );
        validBandCount++;
      }
      emittedSliceCount = Math.max(1, validBandCount);
    }
  }

  const svg =
    outputGroups.length === 1 && /^<g(?:\s|>)/.test(outputGroups[0])
      ? outputGroups[0].replace(/^<g(\s|>)/, '<g data-vm-role="reflection"$1')
      : `<g data-vm-role="reflection">\n${outputGroups.join('\n')}\n</g>`;
  const rawFinalMinX = Number.isFinite(warpedMinX)
    ? Math.min(srcMinX - waveAmplitudePx, warpedMinX)
    : srcMinX - waveAmplitudePx;
  const rawFinalMaxX = Number.isFinite(warpedMaxX)
    ? Math.max(srcMaxX + waveAmplitudePx, warpedMaxX)
    : srcMaxX + waveAmplitudePx;
  const finalMinX = Math.max(0, Math.min(artW, rawFinalMinX));
  const finalMaxX = Math.max(finalMinX, Math.min(artW, rawFinalMaxX));
  const bbox: GeometryBBox = {
    x: roundCoord(finalMinX),
    y: clipTopY,
    width: roundCoord(Math.max(1, finalMaxX - finalMinX)),
    height: roundCoord(Math.max(1, clipBottomY - clipTopY)),
  };

  return {
    svg,
    defsSvg: defsEntries.join('\n'),
    bbox,
    waterlineY,
    verticalScale,
    sliceCount: emittedSliceCount,
    waveCycles,
    preservedDefCount: defIdMap.size,
    opaqueBake,
    artboardClamped,
    skippedTranslucentOverlayCount,
    preservedScreenCount,
    preservedMultiplyCount,
    ...(shadowZoneCountOut > 0 ? { shadowZoneCount: shadowZoneCountOut } : {}),
  };
}


