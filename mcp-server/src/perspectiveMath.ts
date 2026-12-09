export interface Point2D {
  x: number;
  y: number;
}

export interface PlaneSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface SurfaceEquation extends PlaneSegment {
  slopeM: number;
  interceptB: number;
  skewDeg: number;
  aboveEye: boolean;
}

export interface PerspectiveFaceOutput {
  points: Point2D[];
  pointsAttr: string;
  svg: string;
  fill: string;
}

export interface PerspectiveBoxInput {
  vp: Point2D;
  frontFace: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  depthRatio?: number;
  depthPx?: number;
  thickness?: number;
  colors?: {
    front?: string;
    top?: string;
    bottom?: string;
    left?: string;
    right?: string;
    inner?: string;
  };
  /** When true, generates subtle 12–18% lightness-shifted <linearGradient> defs per visible face for atmospheric depth */
  autoGradient?: boolean;
  /** Optional deterministic prefix for generated <linearGradient> IDs (derived from targetLayerId when upserted) */
  gradientIdPrefix?: string;
}

export interface PerspectiveBoxResult {
  vp: Point2D;
  depthRatioUsed: number;
  aboveEye: boolean;
  visibleFaces: {
    front: PerspectiveFaceOutput;
    top?: PerspectiveFaceOutput;
    bottom?: PerspectiveFaceOutput;
    left?: PerspectiveFaceOutput;
    right?: PerspectiveFaceOutput;
  };
  hiddenFaces: string[];
  surfaces: {
    frontTopEdge: SurfaceEquation;
    frontBottomEdge: SurfaceEquation;
    recedingTopLeft: SurfaceEquation;
    recedingTopRight: SurfaceEquation;
    recedingBottomLeft: SurfaceEquation;
    recedingBottomRight: SurfaceEquation;
    topCenterLine?: SurfaceEquation;
    primaryMountPlane: SurfaceEquation;
  };
  bbox: { x: number; y: number; width: number; height: number };
  defsSvg?: string;
  svg: string;
}

function r2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const v = Math.round(n * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

function buildSurfaceEquation(a: Point2D, b: Point2D, vpY: number): SurfaceEquation {
  // Normalize left-to-right when not vertical so slopeM & skewDeg are intuitive
  const [p1, p2] = a.x <= b.x ? [a, b] : [b, a];
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const slopeM = Math.abs(dx) > 1e-6 ? dy / dx : 0;
  const interceptB = p1.y - slopeM * p1.x;
  const skewDeg = Math.abs(dx) > 1e-6 ? (Math.atan2(dy, dx) * 180) / Math.PI : 0;
  const midY = (p1.y + p2.y) / 2;
  return {
    x1: r2(p1.x),
    y1: r2(p1.y),
    x2: r2(p2.x),
    y2: r2(p2.y),
    slopeM: Math.round(slopeM * 100000) / 100000,
    interceptB: r2(interceptB),
    skewDeg: r2(skewDeg),
    aboveEye: midY < vpY,
  };
}

function formatPoints(pts: Point2D[]): string {
  return pts.map((p) => `${r2(p.x)},${r2(p.y)}`).join(' ');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeGradPrefix(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'pbox';
}

function shiftHexLightness(hex: string, deltaPct: number): string {
  const m = hex.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!m) return hex;
  const raw = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;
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
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${toByte(rr)}${toByte(gg)}${toByte(bb)}`.toUpperCase();
}

function makeFace(
  pts: Point2D[],
  fill: string,
  planeEdge?: SurfaceEquation,
  faceRole?: string,
  meta?: { aboveEye?: boolean; vp?: Point2D; topCenterLine?: SurfaceEquation }
): PerspectiveFaceOutput {
  const pointsAttr = formatPoints(pts);
  const planeAttr = planeEdge
    ? ` data-vm-plane="${planeEdge.x1},${planeEdge.y1},${planeEdge.x2},${planeEdge.y2}"`
    : '';
  const roleAttr = faceRole ? ` data-vm-face="${escapeXmlAttr(faceRole)}"` : '';
  const aboveEyeAttr =
    meta?.aboveEye !== undefined ? ` data-vm-above-eye="${meta.aboveEye ? 'true' : 'false'}"` : '';
  const vpAttr = meta?.vp ? ` data-vm-vp="${r2(meta.vp.x)},${r2(meta.vp.y)}"` : '';
  const topCenterAttr = meta?.topCenterLine
    ? ` data-vm-top-center="${meta.topCenterLine.x1},${meta.topCenterLine.y1},${meta.topCenterLine.x2},${meta.topCenterLine.y2}"`
    : '';
  return {
    points: pts.map((p) => ({ x: r2(p.x), y: r2(p.y) })),
    pointsAttr,
    fill,
    svg: `<polygon points="${pointsAttr}" fill="${escapeXmlAttr(fill)}"${planeAttr}${roleAttr}${aboveEyeAttr}${vpAttr}${topCenterAttr} />`,
  };
}

/**
 * 0ms 1-point perspective architectural box/shelf/beam generator.
 * Automatically computes exact vanishing-ray back vertices, culls unseen caps,
 * returns exact surface line equations y(x) = m*x + b + skewDeg, and tags faces
 * with `data-vm-plane` for downstream mounting & deterministic seam audits.
 */
export function createPerspectiveBox(input: PerspectiveBoxInput): PerspectiveBoxResult {
  const { vp, frontFace } = input;
  const fx = frontFace.x;
  const fy = frontFace.y;
  const fw = frontFace.width;
  const fh = frontFace.height;

  if (
    !Number.isFinite(vp.x) ||
    !Number.isFinite(vp.y) ||
    !Number.isFinite(fx) ||
    !Number.isFinite(fy) ||
    !Number.isFinite(fw) ||
    !Number.isFinite(fh)
  ) {
    throw new Error('vp and frontFace coordinates must be finite numbers.');
  }

  if (fw <= 0 || fh <= 0) {
    throw new Error('frontFace width and height must be positive.');
  }

  // Front corners (clockwise: TL, TR, BR, BL)
  const fTL: Point2D = { x: fx, y: fy };
  const fTR: Point2D = { x: fx + fw, y: fy };
  const fBR: Point2D = { x: fx + fw, y: fy + fh };
  const fBL: Point2D = { x: fx, y: fy + fh };

  let depthRatio: number;
  if (input.depthRatio !== undefined) {
    depthRatio = Math.max(0.02, Math.min(0.95, input.depthRatio));
  } else if (input.depthPx !== undefined && input.depthPx > 0) {
    // Measure average ray length from front face center to VP
    const cx = fx + fw / 2;
    const cy = fy + fh / 2;
    const rayDist = Math.max(1, Math.hypot(vp.x - cx, vp.y - cy));
    depthRatio = Math.max(0.02, Math.min(0.95, input.depthPx / rayDist));
  } else {
    depthRatio = 0.25;
  }

  const projectTowardVp = (p: Point2D, t: number): Point2D => ({
    x: p.x + (vp.x - p.x) * t,
    y: p.y + (vp.y - p.y) * t,
  });

  const bTL = projectTowardVp(fTL, depthRatio);
  const bTR = projectTowardVp(fTR, depthRatio);
  const bBR = projectTowardVp(fBR, depthRatio);
  const bBL = projectTowardVp(fBL, depthRatio);

  const colors = {
    front: input.colors?.front ?? '#64748B',
    top: input.colors?.top ?? '#94A3B8',
    bottom: input.colors?.bottom ?? '#334155',
    left: input.colors?.left ?? '#475569',
    right: input.colors?.right ?? '#475569',
    inner: input.colors?.inner ?? '#1E293B',
  };

  // Visibility rules in 1-point perspective (Y-down SVG coordinates):
  // - Top face visible iff eye/VP is ABOVE top edge (vp.y < fy)
  // - Bottom face visible iff eye/VP is BELOW bottom edge (vp.y > fy + fh)
  // - Left face visible iff eye/VP is LEFT of left edge (vp.x < fx)
  // - Right face visible iff eye/VP is RIGHT of right edge (vp.x > fx + fw)
  const showTop = vp.y < fy - 0.5;
  const showBottom = vp.y > fy + fh + 0.5;
  const showLeft = vp.x < fx - 0.5;
  const showRight = vp.x > fx + fw + 0.5;

  const aboveEye = fy + fh < vp.y;
  const frontTopEdge = buildSurfaceEquation(fTL, fTR, vp.y);
  const frontBottomEdge = buildSurfaceEquation(fBL, fBR, vp.y);
  const recedingTopLeft = buildSurfaceEquation(fTL, bTL, vp.y);
  const recedingTopRight = buildSurfaceEquation(fTR, bTR, vp.y);
  const recedingBottomLeft = buildSurfaceEquation(fBL, bBL, vp.y);
  const recedingBottomRight = buildSurfaceEquation(fBR, bBR, vp.y);
  const topCenterLine = !aboveEye
    ? buildSurfaceEquation(
        { x: (fTL.x + bTL.x) / 2, y: (fTL.y + bTL.y) / 2 },
        { x: (fTR.x + bTR.x) / 2, y: (fTR.y + bTR.y) / 2 },
        vp.y
      )
    : undefined;

  const useAutoGradient = Boolean(input.autoGradient);
  const gradPrefix = sanitizeGradPrefix(
    input.gradientIdPrefix || `pbox_${Math.round(fx)}_${Math.round(fy)}_${Math.round(fw)}_${Math.round(fh)}`
  );
  const defsEntries: string[] = [];

  const resolveFaceFill = (
    role: 'front' | 'top' | 'bottom' | 'left' | 'right' | 'inner',
    baseColor: string
  ): string => {
    if (!useAutoGradient || !baseColor.trim().startsWith('#')) return baseColor;
    const gradId = `${gradPrefix}_${role}_grad`;
    // Subtle editorial depth: 14–16% total lightness shift across each face
    const cfg: Record<
      typeof role,
      { x1: string; y1: string; x2: string; y2: string; topDelta: number; botDelta: number }
    > = {
      front: { x1: '0%', y1: '0%', x2: '0%', y2: '100%', topDelta: 0.075, botDelta: -0.075 },
      top: { x1: '0%', y1: '100%', x2: '0%', y2: '0%', topDelta: 0.08, botDelta: -0.07 },
      bottom: { x1: '0%', y1: '0%', x2: '0%', y2: '100%', topDelta: -0.03, botDelta: -0.15 },
      left: { x1: '100%', y1: '0%', x2: '0%', y2: '100%', topDelta: 0.07, botDelta: -0.085 },
      right: { x1: '0%', y1: '0%', x2: '100%', y2: '100%', topDelta: 0.07, botDelta: -0.085 },
      inner: { x1: '0%', y1: '0%', x2: '0%', y2: '100%', topDelta: -0.08, botDelta: 0.06 },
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

  const faceMeta = { aboveEye, vp };
  const visibleFaces: PerspectiveBoxResult['visibleFaces'] = {
    front: makeFace(
      [fTL, fTR, fBR, fBL],
      resolveFaceFill('front', colors.front),
      frontTopEdge,
      'front',
      faceMeta
    ),
  };
  const hiddenFaces: string[] = ['back'];

  const svgLayers: string[] = [];

  if (showTop) {
    const topPlane = Math.abs(recedingTopLeft.skewDeg) >= Math.abs(recedingTopRight.skewDeg)
      ? recedingTopLeft
      : recedingTopRight;
    visibleFaces.top = makeFace(
      [fTL, fTR, bTR, bTL],
      resolveFaceFill('top', colors.top),
      topPlane,
      'top',
      {
        ...faceMeta,
        topCenterLine,
      }
    );
    svgLayers.push(visibleFaces.top.svg);
  } else {
    hiddenFaces.push('top');
  }

  if (showBottom) {
    const bottomPlane = Math.abs(recedingBottomLeft.skewDeg) >= Math.abs(recedingBottomRight.skewDeg)
      ? recedingBottomLeft
      : recedingBottomRight;
    visibleFaces.bottom = makeFace(
      [fBL, fBR, bBR, bBL],
      resolveFaceFill('bottom', colors.bottom),
      bottomPlane,
      'bottom',
      faceMeta
    );
    svgLayers.push(visibleFaces.bottom.svg);
  } else {
    hiddenFaces.push('bottom');
  }

  if (showLeft) {
    visibleFaces.left = makeFace(
      [fTL, bTL, bBL, fBL],
      resolveFaceFill('left', colors.left),
      recedingTopLeft,
      'left',
      faceMeta
    );
    svgLayers.push(visibleFaces.left.svg);
  } else {
    hiddenFaces.push('left');
  }

  if (showRight) {
    visibleFaces.right = makeFace(
      [fTR, bTR, bBR, fBR],
      resolveFaceFill('right', colors.right),
      recedingTopRight,
      'right',
      faceMeta
    );
    svgLayers.push(visibleFaces.right.svg);
  } else {
    hiddenFaces.push('right');
  }

  // Front face drawn last (closest to camera)
  svgLayers.push(visibleFaces.front.svg);

  // Optional inner recess/frame thickness on the front face
  if (input.thickness && input.thickness > 0 && input.thickness * 2 < Math.min(fw, fh)) {
    const t = input.thickness;
    const innerPts: Point2D[] = [
      { x: fx + t, y: fy + t },
      { x: fx + fw - t, y: fy + t },
      { x: fx + fw - t, y: fy + fh - t },
      { x: fx + t, y: fy + fh - t },
    ];
    svgLayers.push(
      makeFace(innerPts, resolveFaceFill('inner', colors.inner), undefined, 'inner', faceMeta).svg
    );
  }

  // Compute exact overall bounding box across all visible vertices
  const allPts: Point2D[] = [
    ...visibleFaces.front.points,
    ...(visibleFaces.top?.points ?? []),
    ...(visibleFaces.bottom?.points ?? []),
    ...(visibleFaces.left?.points ?? []),
    ...(visibleFaces.right?.points ?? []),
  ];
  const minX = Math.min(...allPts.map((p) => p.x));
  const minY = Math.min(...allPts.map((p) => p.y));
  const maxX = Math.max(...allPts.map((p) => p.x));
  const maxY = Math.max(...allPts.map((p) => p.y));

  // Choose primary mounting plane:
  // For shelves/boxes above eye level (`aboveEye: true`), ALWAYS use the horizontal `frontTopEdge`
  // so items sit horizontally on top of the shelf rather than tipping onto a steep side edge.
  const primaryMountPlane = aboveEye
    ? frontTopEdge
    : showRight && !showLeft
      ? recedingTopRight
      : showLeft && !showRight
        ? recedingTopLeft
        : frontTopEdge;

  return {
    vp: { x: r2(vp.x), y: r2(vp.y) },
    depthRatioUsed: Math.round(depthRatio * 10000) / 10000,
    aboveEye,
    visibleFaces,
    hiddenFaces,
    surfaces: {
      frontTopEdge,
      frontBottomEdge,
      recedingTopLeft,
      recedingTopRight,
      recedingBottomLeft,
      recedingBottomRight,
      ...(topCenterLine ? { topCenterLine } : {}),
      primaryMountPlane,
    },
    bbox: {
      x: r2(minX),
      y: r2(minY),
      width: r2(maxX - minX),
      height: r2(maxY - minY),
    },
    ...(defsEntries.length > 0 ? { defsSvg: defsEntries.join('\n') } : {}),
    svg: svgLayers.join('\n'),
  };
}

export interface LayerAnchorsResult {
  bbox: { x: number; y: number; width: number; height: number };
  anchors: {
    topLeft: Point2D;
    topCenter: Point2D;
    topRight: Point2D;
    centerLeft: Point2D;
    center: Point2D;
    centerRight: Point2D;
    bottomLeft: Point2D;
    bottomCenter: Point2D;
    bottomRight: Point2D;
  };
  topCenterLine?: SurfaceEquation;
  planes: SurfaceEquation[];
}

export function computeLayerAnchors(
  bbox: { x: number; y: number; width: number; height: number },
  svgMarkup?: string
): LayerAnchorsResult {
  const x = r2(bbox.x);
  const y = r2(bbox.y);
  const w = r2(bbox.width);
  const h = r2(bbox.height);
  const cx = r2(x + w / 2);
  const cy = r2(y + h / 2);
  const right = r2(x + w);
  const bottom = r2(y + h);

  const planes: SurfaceEquation[] = [];
  let topCenterLine: SurfaceEquation | undefined;

  if (svgMarkup) {
    // Parse explicit horizon/aboveEye metadata stamped by create_perspective_box
    // (never fall back to layer center `cy`, which falsely reports below-eye tabletops as aboveEye: true)
    const vpMatch = svgMarkup.match(/data-vm-vp\s*=\s*["']([^"']+)["']/i);
    let globalVpY: number | undefined;
    if (vpMatch) {
      const vpNums = vpMatch[1].split(/[\s,]+/).map(Number);
      if (vpNums.length >= 2 && Number.isFinite(vpNums[1])) {
        globalVpY = vpNums[1];
      }
    }
    const aboveEyeMatch = svgMarkup.match(/data-vm-above-eye\s*=\s*["'](true|false)["']/i);
    const globalAboveEye =
      aboveEyeMatch ? aboveEyeMatch[1].toLowerCase() === 'true' : undefined;

    const buildTaggedPlane = (
      nums: number[],
      tagContext?: string
    ): SurfaceEquation => {
      let localVpY = globalVpY;
      let localAboveEye = globalAboveEye;
      if (tagContext) {
        const tagVp = tagContext.match(/data-vm-vp\s*=\s*["']([^"']+)["']/i);
        if (tagVp) {
          const parsed = tagVp[1].split(/[\s,]+/).map(Number);
          if (parsed.length >= 2 && Number.isFinite(parsed[1])) {
            localVpY = parsed[1];
          }
        }
        const tagAbove = tagContext.match(/data-vm-above-eye\s*=\s*["'](true|false)["']/i);
        if (tagAbove) {
          localAboveEye = tagAbove[1].toLowerCase() === 'true';
        }
      }
      // If we have an explicit vanishing point Y, compute exact midY < vpY;
      // otherwise use explicit data-vm-above-eye or safely default to false (below eye level).
      const eq = buildSurfaceEquation(
        { x: nums[0], y: nums[1] },
        { x: nums[2], y: nums[3] },
        localVpY !== undefined ? localVpY : -Infinity
      );
      if (localAboveEye !== undefined && localVpY === undefined) {
        eq.aboveEye = localAboveEye;
      }
      return eq;
    };

    const taggedPlanes: Array<{ eq: SurfaceEquation; isFrontHorizontal: boolean }> = [];
    const tagRegex = /<[^>]*data-vm-(?:plane|top-center)\s*=[^>]*>/gi;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRegex.exec(svgMarkup)) !== null) {
      const tag = tagMatch[0];
      const planeAttr = tag.match(/data-vm-plane\s*=\s*["']([^"']+)["']/i);
      if (planeAttr) {
        const nums = planeAttr[1].split(/[\s,]+/).map(Number);
        if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
          const eq = buildTaggedPlane(nums, tag);
          const isFrontFace = /data-vm-face\s*=\s*["']front["']/i.test(tag);
          taggedPlanes.push({
            eq,
            isFrontHorizontal: (isFrontFace || eq.aboveEye) && Math.abs(eq.skewDeg) < 0.05,
          });
        }
      }
      const tcAttr = tag.match(/data-vm-top-center\s*=\s*["']([^"']+)["']/i);
      if (tcAttr && !topCenterLine) {
        const nums = tcAttr[1].split(/[\s,]+/).map(Number);
        if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
          topCenterLine = buildTaggedPlane(nums, tag);
        }
      }
    }
    // Put horizontal front mount edges first so callers picking planes[0] on an above-eye shelf
    // never accidentally select a steeply sloped receding side edge, and deduplicate shared edges.
    taggedPlanes.sort((a, b) => Number(b.isFrontHorizontal) - Number(a.isFrontHorizontal));
    const seenPlaneKeys = new Set<string>();
    for (const entry of taggedPlanes) {
      const key = `${entry.eq.x1},${entry.eq.y1},${entry.eq.x2},${entry.eq.y2}`;
      if (seenPlaneKeys.has(key)) continue;
      seenPlaneKeys.add(key);
      planes.push(entry.eq);
    }
  }

  return {
    bbox: { x, y, width: w, height: h },
    anchors: {
      topLeft: { x, y },
      topCenter: { x: cx, y },
      topRight: { x: right, y },
      centerLeft: { x, y: cy },
      center: { x: cx, y: cy },
      centerRight: { x: right, y: cy },
      bottomLeft: { x, y: bottom },
      bottomCenter: { x: cx, y: bottom },
      bottomRight: { x: right, y: bottom },
    },
    ...(topCenterLine ? { topCenterLine } : {}),
    planes,
  };
}

export type MountAnchorPoint = 'bottomCenter' | 'bottomLeft' | 'bottomRight' | 'center';

export interface PlaneMountInput {
  layerId: string;
  objectBBox: { x: number; y: number; width: number; height: number };
  plane: PlaneSegment;
  positionT?: number;
  anchorX?: number;
  anchorPoint?: MountAnchorPoint;
  applySkewY?: boolean;
  aboveEye?: boolean;
  /** Downward pixel tuck behind an above-eye shelf lip (defaults to 4 when aboveEye is true, 0 otherwise) */
  tuckPx?: number;
  contactShadow?: {
    enabled: boolean;
    widthRatio?: number;
    heightPx?: number;
    fill?: string;
    opacity?: number;
  };
}

export interface PlaneMountComputation {
  placedCoords: Point2D;
  deltaX: number;
  deltaY: number;
  skewDeg: number;
  slopeM: number;
  interceptB: number;
  /** Wrapper SVG transform attribute when skewY is enabled */
  skewTransformAttr?: string;
  /** Deprecated for strict EPS-10 (always undefined; geometric clipBoundarySvg is used instead) */
  clipPathId?: string;
  /** Deprecated for strict EPS-10 (always undefined) */
  clipPathDefsSvg?: string;
  /** Pure geometric polygon markup for Paper.js half-plane clipping when aboveEye is true (ZERO <clipPath>) */
  clipBoundarySvg?: string;
  /** Slope-aligned contact shadow `<ellipse>` markup when contactShadow.enabled is true and aboveEye is false */
  contactShadowSvg?: string;
  /** True when contactShadow was automatically suppressed because aboveEye is true */
  contactShadowSuppressed?: boolean;
  /** Applied downward tuck in px behind shelf lip */
  tuckPxApplied?: number;
  /** Estimated mounted world-space bounding box */
  mountedBBox: { x: number; y: number; width: number; height: number };
}

export function sanitizeClipIdSegment(layerId: string): string {
  return layerId.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'layer';
}

/**
 * 0ms plane mounting solver:
 * - Snaps an object's anchor flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)`
 * - Computes optional wall-plane `skewY(skewDeg)` around the anchor point
 * - Emits a deterministic unique `<clipPath id="clip-mount-${safeLayerId}">` in `<defs>` when `aboveEye: true`
 * - Emits a slope-rotated contact shadow `<ellipse>` aligned to `atan2(dy, dx)`
 */
export function computePlaneMount(input: PlaneMountInput): PlaneMountComputation {
  const [p1, p2] =
    input.plane.x1 <= input.plane.x2
      ? [
          { x: input.plane.x1, y: input.plane.y1 },
          { x: input.plane.x2, y: input.plane.y2 },
        ]
      : [
          { x: input.plane.x2, y: input.plane.y2 },
          { x: input.plane.x1, y: input.plane.y1 },
        ];

  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const slopeM = Math.abs(dx) > 1e-6 ? dy / dx : 0;
  const interceptB = p1.y - slopeM * p1.x;
  const skewDeg = Math.abs(dx) > 1e-6 ? (Math.atan2(dy, dx) * 180) / Math.PI : 0;

  let targetX: number;
  let targetY: number;
  if (input.anchorX !== undefined && Number.isFinite(input.anchorX)) {
    targetX = input.anchorX;
    targetY = Math.abs(dx) > 1e-6 ? slopeM * targetX + interceptB : (p1.y + p2.y) / 2;
  } else {
    const t = Math.max(0, Math.min(1, input.positionT ?? 0.5));
    targetX = p1.x + dx * t;
    targetY = p1.y + dy * t;
  }

  const box = input.objectBBox;
  const anchorPoint: MountAnchorPoint = input.anchorPoint ?? 'bottomCenter';

  let srcAnchorX = box.x + box.width / 2;
  let srcAnchorY = box.y + box.height;
  if (anchorPoint === 'bottomLeft') {
    srcAnchorX = box.x;
    srcAnchorY = box.y + box.height;
  } else if (anchorPoint === 'bottomRight') {
    srcAnchorX = box.x + box.width;
    srcAnchorY = box.y + box.height;
  } else if (anchorPoint === 'center') {
    srcAnchorX = box.x + box.width / 2;
    srcAnchorY = box.y + box.height / 2;
  }

  const effectiveTuckPx =
    input.tuckPx !== undefined && Number.isFinite(input.tuckPx)
      ? Math.max(0, Math.min(100, input.tuckPx))
      : input.aboveEye
        ? 4
        : 0;

  const deltaX = targetX - srcAnchorX;
  const deltaY = targetY + effectiveTuckPx - srcAnchorY;

  const mountedBBox = {
    x: r2(box.x + deltaX),
    y: r2(box.y + deltaY),
    width: r2(box.width),
    height: r2(box.height),
  };

  let skewTransformAttr: string | undefined;
  if (input.applySkewY && Math.abs(skewDeg) > 0.05) {
    // Clamp extreme near-90deg shear angles so SVG tan(skewY) never approaches Infinity
    const clampedSkew = Math.max(-82, Math.min(82, skewDeg));
    skewTransformAttr = `translate(${r2(targetX)} ${r2(targetY)}) skewY(${r2(clampedSkew)}) translate(${r2(-targetX)} ${r2(-targetY)})`;
  }

  // Strict EPS-10 Zero-<clipPath> Policy: emit a pure geometric half-plane polygon for Paper.js intersection
  // instead of a <clipPath> mask when `aboveEye: true`.
  let clipPathId: string | undefined;
  let clipPathDefsSvg: string | undefined;
  let clipBoundarySvg: string | undefined;
  if (input.aboveEye) {
    // Half-plane polygon extending generously above the shelf front edge (x1,y1)->(x2,y2)
    const padX = Math.max(2000, box.width * 4);
    const padTop = Math.max(4000, box.height * 4);
    const leftX = Math.min(p1.x, mountedBBox.x) - padX;
    const rightX = Math.max(p2.x, mountedBBox.x + mountedBBox.width) + padX;
    const isHorizontalOrSloped = Math.abs(dx) > 1e-6;
    const flatY = Math.min(p1.y, p2.y);
    const leftY = isHorizontalOrSloped ? slopeM * leftX + interceptB : flatY;
    const rightY = isHorizontalOrSloped ? slopeM * rightX + interceptB : flatY;
    const topY = Math.min(leftY, rightY, mountedBBox.y) - padTop;
    const clipPts = formatPoints([
      { x: leftX, y: topY },
      { x: rightX, y: topY },
      { x: rightX, y: rightY },
      { x: leftX, y: leftY },
    ]);
    clipBoundarySvg = `<polygon points="${clipPts}" />`;
  }

  let contactShadowSvg: string | undefined;
  let contactShadowSuppressed = false;
  if (input.contactShadow?.enabled) {
    // On an above-eye shelf, the horizontal top face is hidden behind the front lip,
    // so a contact shadow ellipse would bleed onto the shelf's vertical front face. Suppress automatically.
    if (input.aboveEye) {
      contactShadowSuppressed = true;
    } else {
      const widthRatio = input.contactShadow.widthRatio ?? 0.92;
      const rx = r2(Math.max(4, (box.width * widthRatio) / 2));
      const ry = r2(Math.max(2, (input.contactShadow.heightPx ?? Math.max(8, box.width * 0.08)) / 2));
      const fill = input.contactShadow.fill ?? '#0B1220';
      const opacity = r2(Math.max(0.05, Math.min(1, input.contactShadow.opacity ?? 0.28)));
      const surfaceHex = (input.contactShadow as { surfaceColor?: string }).surfaceColor ?? '#CBD5E1';
      const parseHex = (h: string) => {
        const raw = h.trim().replace(/^#/, '');
        if (!/^[0-9a-fA-F]{6}$/.test(raw)) return null;
        return {
          r: parseInt(raw.slice(0, 2), 16),
          g: parseInt(raw.slice(2, 4), 16),
          b: parseInt(raw.slice(4, 6), 16),
        };
      };
      const fgRgb = parseHex(fill);
      const bgRgb = parseHex(surfaceHex);
      const opaqueFill =
        fgRgb && bgRgb
          ? '#' +
            [
              Math.round(fgRgb.r * opacity + bgRgb.r * (1 - opacity)),
              Math.round(fgRgb.g * opacity + bgRgb.g * (1 - opacity)),
              Math.round(fgRgb.b * opacity + bgRgb.b * (1 - opacity)),
            ]
              .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0'))
              .join('')
              .toUpperCase()
          : fill;
      const rotAttr =
        Math.abs(skewDeg) > 0.05
          ? ` transform="rotate(${r2(skewDeg)} ${r2(targetX)} ${r2(targetY)})"`
          : '';
      contactShadowSvg = `<ellipse cx="${r2(targetX)}" cy="${r2(targetY)}" rx="${rx}" ry="${ry}" fill="${opaqueFill}" data-vm-role="shadow"${rotAttr} />`;
    }
  }

  return {
    placedCoords: { x: r2(targetX), y: r2(targetY) },
    deltaX: r2(deltaX),
    deltaY: r2(deltaY),
    skewDeg: r2(skewDeg),
    slopeM: Math.round(slopeM * 100000) / 100000,
    interceptB: r2(interceptB),
    ...(skewTransformAttr ? { skewTransformAttr } : {}),
    ...(clipPathId ? { clipPathId, clipPathDefsSvg } : {}),
    ...(clipBoundarySvg ? { clipBoundarySvg } : {}),
    ...(contactShadowSvg ? { contactShadowSvg } : {}),
    ...(contactShadowSuppressed ? { contactShadowSuppressed: true } : {}),
    ...(effectiveTuckPx > 0 ? { tuckPxApplied: r2(effectiveTuckPx) } : {}),
    mountedBBox,
  };
}
