import {
  LayerBoundingBox,
  LayoutPrecisionCheckKind,
  LayoutPrecisionDefect,
  LayoutPrecisionReport,
  VectorLayerMeta,
} from '../types.js';
import {
  distanceOutsidePolygons,
  getWorldMatrix,
  hasExcludedDomRoleAncestor,
  hasExcludedNonStructuralAncestor,
  hasRotateTransformOnSelfOrAncestor,
  isBackdropLayer,
  isElementClippedWithinPolygons,
  isLightingOrShadowLayer,
  isNaturalOrganicLayerOrAncestor,
  Matrix2D,
  Point2D,
  sampleShapePolygons,
} from './seamAudit.js';
import { computeClipAwareElementWorldBBox } from './stockAudit.js';

export interface LayoutPrecisionAuditOptions {
  layerId?: string;
  checks?: LayoutPrecisionCheckKind[];
  symmetryLayerIds?: string[];
  symmetryAxis?: 'x' | 'y';
  /** Optional explicit mirror axis coordinate (X when symmetryAxis === 'x', Y when 'y'); defaults to layer bbox center. */
  axisCoord?: number;
  tolerancePx?: number;
  maxDefects?: number;
}

const SHAPE_SELECTOR = 'path, rect, polygon, polyline, circle, ellipse';

interface SimpleBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function roundBox(b: SimpleBox): SimpleBox {
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height),
  };
}

function fmtCoords(x: number, y: number): string {
  return `(${Math.round(x)}, ${Math.round(y)})`;
}

function isHiddenNode(el: Element): boolean {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const disp = (curr.getAttribute('display') ?? '').trim().toLowerCase();
    const vis = (curr.getAttribute('visibility') ?? '').trim().toLowerCase();
    const style = (curr.getAttribute('style') ?? '').toLowerCase();
    if (
      disp === 'none' ||
      vis === 'hidden' ||
      vis === 'collapse' ||
      /display\s*:\s*none/i.test(style) ||
      /visibility\s*:\s*(?:hidden|collapse)/i.test(style)
    ) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function getStrokeHalfWidthWorld(el: Element): number {
  const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
  const style = el.getAttribute('style') ?? '';
  const styleStroke = style.match(/(?:^|;)\s*stroke\s*:\s*([^;]+)/i)?.[1]?.trim().toLowerCase() ?? '';
  const effectiveStroke = stroke || styleStroke;
  if (!effectiveStroke || effectiveStroke === 'none' || effectiveStroke === 'transparent') {
    return 0;
  }
  const swAttr = el.getAttribute('stroke-width');
  const swStyle = style.match(/(?:^|;)\s*stroke-width\s*:\s*([^;]+)/i)?.[1]?.trim();
  const sw = parseFloat(swAttr ?? swStyle ?? '1');
  if (!Number.isFinite(sw) || sw <= 0) return 0;
  const mat: Matrix2D = getWorldMatrix(el);
  const scale = (Math.hypot(mat[0], mat[1]) + Math.hypot(mat[2], mat[3])) / 2;
  return (sw * (Number.isFinite(scale) && scale > 0 ? scale : 1)) / 2;
}

function polygonsToBox(polys: Point2D[][]): SimpleBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ring of polys) {
    for (const pt of ring) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function boxOverlapRatioOfSmaller(a: SimpleBox, b: SimpleBox): number {
  const ix = Math.max(a.x, b.x);
  const iy = Math.max(a.y, b.y);
  const ir = Math.min(a.x + a.width, b.x + b.width);
  const ib = Math.min(a.y + a.height, b.y + b.height);
  if (ir <= ix || ib <= iy) return 0;
  const inter = (ir - ix) * (ib - iy);
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  return minArea > 0 ? inter / minArea : 0;
}

function isRoundedOrCurvedContainer(el: Element): { rounded: boolean; isCircleOrBadge: boolean; rx: number; ry: number } {
  const tag = el.tagName.toLowerCase();
  if (tag === 'circle' || tag === 'ellipse') {
    const rx = tag === 'circle' ? parseFloat(el.getAttribute('r') ?? '0') : parseFloat(el.getAttribute('rx') ?? '0');
    const ry = tag === 'circle' ? rx : parseFloat(el.getAttribute('ry') ?? '0');
    return { rounded: true, isCircleOrBadge: true, rx: Math.max(0, rx), ry: Math.max(0, ry) };
  }
  if (tag === 'rect') {
    const w = parseFloat(el.getAttribute('width') ?? '0');
    const h = parseFloat(el.getAttribute('height') ?? '0');
    const rxRaw = el.getAttribute('rx');
    const ryRaw = el.getAttribute('ry');
    let rx = rxRaw !== null ? parseFloat(rxRaw) : ryRaw !== null ? parseFloat(ryRaw) : 0;
    let ry = ryRaw !== null ? parseFloat(ryRaw) : rxRaw !== null ? parseFloat(rxRaw) : 0;
    if (!Number.isFinite(rx) || rx < 0) rx = 0;
    if (!Number.isFinite(ry) || ry < 0) ry = 0;
    rx = Math.min(rx, w / 2);
    ry = Math.min(ry, h / 2);
    return {
      rounded: rx >= 4 || ry >= 4,
      isCircleOrBadge: w > 0 && h > 0 && Math.abs(w - h) <= Math.max(w, h) * 0.2 && rx >= Math.min(w, h) * 0.25,
      rx,
      ry,
    };
  }
  if (tag === 'path') {
    const d = (el.getAttribute('d') ?? '').trim();
    const hasCurve = /[ACQSacqs]/.test(d);
    const isClosed = /[Zz]\s*$/.test(d);
    return { rounded: hasCurve && isClosed, isCircleOrBadge: false, rx: 0, ry: 0 };
  }
  return { rounded: false, isCircleOrBadge: false, rx: 0, ry: 0 };
}

function isSharpRectOrPolygon(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'rect') {
    const rx = parseFloat(el.getAttribute('rx') ?? '0') || 0;
    const ry = parseFloat(el.getAttribute('ry') ?? '0') || 0;
    return rx <= 1.5 && ry <= 1.5;
  }
  if (tag === 'polygon') return true;
  if (tag === 'path') {
    const d = (el.getAttribute('d') ?? '').trim();
    return /[LlHhVv]/.test(d);
  }
  return false;
}

function pointNearBoxCorner(pt: Point2D, box: SimpleBox, cornerRadius: number): boolean {
  const r = Math.max(12, Math.min(Math.min(box.width, box.height) * 0.45, cornerRadius * 1.35 + 4));
  const corners = [
    { x: box.x, y: box.y },
    { x: box.x + box.width, y: box.y },
    { x: box.x + box.width, y: box.y + box.height },
    { x: box.x, y: box.y + box.height },
  ];
  return corners.some((c) => Math.abs(pt.x - c.x) <= r && Math.abs(pt.y - c.y) <= r);
}

function getNearestManagedLayerId(el: Element): string | undefined {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    if (curr.tagName.toLowerCase() === 'g') {
      const id = curr.getAttribute('id')?.trim();
      if (id && !id.startsWith('__VM_')) return id;
    }
    curr = curr.parentElement;
  }
  return undefined;
}

function describeChildElement(el: Element, containerId: string, siblingIdx: number): string {
  const ownId = el.getAttribute('id')?.trim();
  if (ownId && !ownId.startsWith('__VM_')) return ownId;
  return `${containerId}#${el.tagName.toLowerCase()}[${siblingIdx}]`;
}

function collectDensePointsForSymmetry(el: Element): Point2D[] {
  const shapes = el.matches(SHAPE_SELECTOR)
    ? [el]
    : Array.from(el.querySelectorAll(SHAPE_SELECTOR)).filter(
        (s) => !s.closest('defs') && !isHiddenNode(s)
      );

  const pts: Point2D[] = [];
  for (const s of shapes) {
    const rings = sampleShapePolygons(s);
    for (const ring of rings) {
      if (ring.length < 2) continue;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        pts.push(a);
        // Subdivide long straight edges so mirrored point matching is exact even with different segment splits
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (segLen > 12) {
          const steps = Math.min(20, Math.ceil(segLen / 10));
          for (let k = 1; k < steps; k++) {
            const t = k / steps;
            pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
          }
        }
      }
    }
  }
  return pts;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Deterministic 0ms hybrid layout precision auditor shared between Browser & MCP Node Server.
 * Checks 6 objective defect types across BOTH managed sub-layers AND direct child primitives inside
 * container `<g>` elements:
 *  - CONTAINMENT_OVERFLOW & ROUNDED_CORNER_BLEED (clip-path aware!)
 *  - FLUSH_EDGE_UNDERFLOW (tagged `data-vm-flush` + conservative 2-flush-edges auto-heuristic)
 *  - CENTER_ALIGNMENT_DRIFT & GRID_ALIGNMENT_DRIFT
 *  - BILATERAL_ASYMMETRY (strictly opt-in via `data-vm-symmetric`, `symmetryLayerIds`, or single-layer symmetry check)
 */
export function runLayoutPrecisionAudit(
  svgString: string,
  artboard: { width: number; height: number },
  layers: VectorLayerMeta[],
  boundingBoxes: LayerBoundingBox[],
  options?: LayoutPrecisionAuditOptions
): LayoutPrecisionReport {
  const tol = Math.max(0.5, Math.min(20, options?.tolerancePx ?? 2.0));
  const maxDefects = Math.max(1, Math.min(100, options?.maxDefects ?? 40));
  const enabledChecks = new Set<LayoutPrecisionCheckKind>(
    options?.checks && options.checks.length > 0
      ? options.checks
      : ['containment', 'flush', 'alignment', 'symmetry']
  );

  const layerById = new Map<string, VectorLayerMeta>(layers.map((l) => [l.id, l]));
  const boxById = new Map<string, LayerBoundingBox>(boundingBoxes.map((b) => [b.layerId, b]));
  const artboardArea = Math.max(1, artboard.width * artboard.height);

  // Scope filter
  let scopedIds: Set<string> | null = null;
  if (options?.layerId) {
    scopedIds = new Set<string>();
    const visit = (id: string) => {
      if (scopedIds!.has(id)) return;
      scopedIds!.add(id);
      const m = layerById.get(id);
      if (m) {
        for (const cid of m.childIds) visit(cid);
      }
    };
    visit(options.layerId);
  }

  const parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    return {
      scope: options?.layerId ? 'layer' : 'scene',
      ...(options?.layerId ? { targetLayerId: options.layerId } : {}),
      artboard: { width: artboard.width, height: artboard.height },
      defectCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      defects: [],
      summary: 'Layout precision audit skipped: SVG markup could not be parsed.',
    };
  }

  const elementById = new Map<string, Element>();
  for (const el of Array.from(svg.querySelectorAll('[id]'))) {
    const id = el.getAttribute('id')?.trim();
    if (id && !id.startsWith('__VM_') && !el.closest('defs')) {
      elementById.set(id, el);
    }
  }

  const defects: LayoutPrecisionDefect[] = [];
  const seenKeys = new Set<string>();
  const pushDefect = (key: string, defect: LayoutPrecisionDefect) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    defects.push(defect);
  };

  const isExcludedLayer = (layerId: string, el?: Element): boolean => {
    const meta = layerById.get(layerId);
    if (meta && !meta.visible) return true;
    if (el && (isHiddenNode(el) || hasExcludedDomRoleAncestor(el))) return true;
    if (hasExcludedNonStructuralAncestor(meta, layerById, boxById, artboardArea)) return true;
    if (isNaturalOrganicLayerOrAncestor(layerId, layerById)) return true;
    return false;
  };

  const measureClipAwareBox = (el: Element, fallbackId?: string): SimpleBox | null => {
    if (fallbackId) {
      const existing = boxById.get(fallbackId);
      if (existing && existing.width > 0 && existing.height > 0) {
        return { x: existing.x, y: existing.y, width: existing.width, height: existing.height };
      }
    }
    const b = computeClipAwareElementWorldBBox(svg, el);
    if (b && b.width > 0 && b.height > 0) return b;
    const polys = sampleShapePolygons(el);
    return polygonsToBox(polys);
  };

  // Helper to find the primary container shape inside a container element (either the element itself if primitive,
  // or its first/largest direct base primitive covering >= 65% of the group's bbox).
  const resolveContainerGeometry = (
    containerEl: Element,
    containerId: string
  ): {
    baseShapeEl: Element;
    polygons: Point2D[][];
    box: SimpleBox;
    innerBox: SimpleBox;
    strokeHalf: number;
    roundedInfo: { rounded: boolean; isCircleOrBadge: boolean; rx: number; ry: number };
    directPrimitives: Element[];
  } | null => {
    if (containerEl.matches(SHAPE_SELECTOR)) {
      const polys = sampleShapePolygons(containerEl);
      const box = polygonsToBox(polys);
      if (!box) return null;
      const strokeHalf = getStrokeHalfWidthWorld(containerEl);
      const innerBox: SimpleBox = {
        x: box.x + strokeHalf,
        y: box.y + strokeHalf,
        width: Math.max(1, box.width - strokeHalf * 2),
        height: Math.max(1, box.height - strokeHalf * 2),
      };
      return {
        baseShapeEl: containerEl,
        polygons: polys,
        box,
        innerBox,
        strokeHalf,
        roundedInfo: isRoundedOrCurvedContainer(containerEl),
        directPrimitives: [],
      };
    }

    const directPrimitives = Array.from(containerEl.children).filter(
      (c) =>
        !c.closest('defs') &&
        c.matches(SHAPE_SELECTOR) &&
        !isHiddenNode(c) &&
        !hasExcludedDomRoleAncestor(c)
    );
    if (directPrimitives.length === 0) return null;

    const groupBox = measureClipAwareBox(containerEl, containerId);
    if (!groupBox) return null;
    const groupArea = groupBox.width * groupBox.height;

    // Prefer the first direct primitive (typically base card/badge fill) if it covers >= 60% of group area;
    // otherwise pick the largest direct closed primitive covering >= 65% of group area.
    let bestEl: Element | null = null;
    let bestPolys: Point2D[][] = [];
    let bestBox: SimpleBox | null = null;
    let bestArea = 0;

    for (let i = 0; i < directPrimitives.length; i++) {
      const prim = directPrimitives[i];
      if (prim.hasAttribute('data-vm-inside')) continue;
      const polys = sampleShapePolygons(prim);
      const b = polygonsToBox(polys);
      if (!b) continue;
      const area = b.width * b.height;
      const ratio = area / Math.max(1, groupArea);
      if (i === 0 && ratio >= 0.6) {
        bestEl = prim;
        bestPolys = polys;
        bestBox = b;
        bestArea = area;
        break;
      }
      if (ratio >= 0.65 && area > bestArea) {
        bestEl = prim;
        bestPolys = polys;
        bestBox = b;
        bestArea = area;
      }
    }

    if (!bestEl || !bestBox || bestPolys.length === 0) return null;
    const strokeHalf = getStrokeHalfWidthWorld(bestEl);
    const innerBox: SimpleBox = {
      x: bestBox.x + strokeHalf,
      y: bestBox.y + strokeHalf,
      width: Math.max(1, bestBox.width - strokeHalf * 2),
      height: Math.max(1, bestBox.height - strokeHalf * 2),
    };
    return {
      baseShapeEl: bestEl,
      polygons: bestPolys,
      box: bestBox,
      innerBox,
      strokeHalf,
      roundedInfo: isRoundedOrCurvedContainer(bestEl),
      directPrimitives,
    };
  };

  // =========================================================================
  // CHECK 1: CONTAINMENT OVERFLOW & ROUNDED-CORNER BLEED
  // =========================================================================
  if (enabledChecks.has('containment')) {
    const checkChildContainment = (
      childEl: Element,
      childLabel: string,
      parentId: string,
      parentPolys: Point2D[][],
      parentBox: SimpleBox,
      roundedInfo: { rounded: boolean; isCircleOrBadge: boolean; rx: number; ry: number },
      source: 'tagged' | 'auto',
      dedupeSuffix: string
    ) => {
      if (isHiddenNode(childEl) || hasExcludedDomRoleAncestor(childEl)) return;
      const childStrokeHalf = getStrokeHalfWidthWorld(childEl);
      const effTol = tol + childStrokeHalf;

      // Clip-path safety: if child (or an ancestor) is already clipped inside parent silhouette, skip!
      if (isElementClippedWithinPolygons(svg, childEl, parentPolys, effTol + 0.5)) {
        return;
      }

      const childShapes = childEl.matches(SHAPE_SELECTOR)
        ? [childEl]
        : Array.from(childEl.querySelectorAll(SHAPE_SELECTOR)).filter(
            (s) => !s.closest('defs') && !isHiddenNode(s) && !hasExcludedDomRoleAncestor(s)
          );

      const childPoints: Point2D[] = [];
      for (const cs of childShapes) {
        if (cs !== childEl && isElementClippedWithinPolygons(svg, cs, parentPolys, effTol + 0.5)) {
          continue;
        }
        const rings = sampleShapePolygons(cs);
        for (const r of rings) childPoints.push(...r);
      }
      if (childPoints.length === 0) return;

      // For auto-detection, require strong overlap with container (child is clearly meant to live inside parent)
      // AND rounded parent + sharp child protrusion (or small overhang 2..45px) so deliberate protruding handles/icons aren't flagged
      const childBox = polygonsToBox([childPoints]);
      if (!childBox) return;

      if (source === 'auto') {
        if (!roundedInfo.rounded) return;
        const overlapRatio = boxOverlapRatioOfSmaller(childBox, parentBox);
        if (overlapRatio < 0.7) return;
        const hasSharpChild = childShapes.some((s) => isSharpRectOrPolygon(s));
        if (!hasSharpChild) return;
      }

      let maxOverflow = 0;
      let outsideCount = 0;
      let worstPt: Point2D = childPoints[0];

      for (const pt of childPoints) {
        const dist = distanceOutsidePolygons(pt, parentPolys, effTol);
        if (dist > effTol) {
          outsideCount++;
          if (dist > maxOverflow) {
            maxOverflow = dist;
            worstPt = pt;
          }
        }
      }

      if (outsideCount === 0) return;
      if (source === 'auto' && maxOverflow > 45) return;

      const isCornerBleed =
        roundedInfo.rounded &&
        (roundedInfo.isCircleOrBadge ||
          pointNearBoxCorner(worstPt, parentBox, Math.max(roundedInfo.rx, roundedInfo.ry, 16)));

      const defectType = isCornerBleed ? 'ROUNDED_CORNER_BLEED' : 'CONTAINMENT_OVERFLOW';
      pushDefect(`contain:${childLabel}:${parentId}:${dedupeSuffix}`, {
        type: defectType,
        severity: 'high',
        source,
        layerId: childLabel,
        relatedLayerId: parentId,
        approxCoords: fmtCoords(worstPt.x, worstPt.y),
        bbox: roundBox(childBox),
        deltas: {
          overflowPx: round1(maxOverflow),
        },
        detail: isCornerBleed
          ? `Rounded-corner bleed: "${childLabel}" protrudes ${round1(maxOverflow)}px past the curved boundary of "${parentId}" near ${fmtCoords(worstPt.x, worstPt.y)}.`
          : `Containment overflow: "${childLabel}" spills ${round1(maxOverflow)}px outside "${parentId}" (${outsideCount}/${childPoints.length} points outside).`,
        suggestedFix: `Use fit_or_align_to_target({ layerId: "${childLabel.split('#')[0]}", targetLayerId: "${parentId}", mode: "fitInside", clipToTarget: true }) or apply a matching single-level <clipPath> matching "${parentId}".`,
      });
    };

    // 1A. Tagged `data-vm-inside="parentId"`
    const insideTagged = Array.from(svg.querySelectorAll('[data-vm-inside]'));
    for (let idx = 0; idx < insideTagged.length; idx++) {
      const childEl = insideTagged[idx];
      if (childEl.closest('defs') || isHiddenNode(childEl)) continue;
      const parentId = (childEl.getAttribute('data-vm-inside') ?? '').trim();
      if (!parentId) continue;
      const ownerId = getNearestManagedLayerId(childEl) ?? `element_${idx}`;
      if (scopedIds && !scopedIds.has(ownerId) && !scopedIds.has(parentId)) continue;
      const parentEl = elementById.get(parentId);
      if (!parentEl) continue;

      const parentGeom = resolveContainerGeometry(parentEl, parentId);
      let parentPolys: Point2D[][] = parentGeom?.polygons ?? [];
      let parentBox: SimpleBox | null = parentGeom?.box ?? null;
      const roundedInfo = parentGeom?.roundedInfo ?? { rounded: false, isCircleOrBadge: false, rx: 0, ry: 0 };

      if (parentPolys.length === 0) {
        const shapes = parentEl.matches(SHAPE_SELECTOR)
          ? [parentEl]
          : Array.from(parentEl.querySelectorAll(SHAPE_SELECTOR)).filter(
              (s) => !s.closest('defs') && s !== childEl && !childEl.contains(s) && !s.hasAttribute('data-vm-inside')
            );
        for (const s of shapes) parentPolys.push(...sampleShapePolygons(s));
        parentBox = polygonsToBox(parentPolys);
      }
      if (parentPolys.length === 0 || !parentBox) continue;

      const label = childEl.tagName.toLowerCase() === 'g' && childEl.getAttribute('id')
        ? childEl.getAttribute('id')!.trim()
        : describeChildElement(childEl, ownerId, idx);

      checkChildContainment(childEl, label, parentId, parentPolys, parentBox, roundedInfo, 'tagged', `t${idx}`);
    }

    // 1B. Conservative auto-detection on rounded/curved container `<g>` groups
    // Inspects BOTH direct child primitives inside a single `<g>` (Refinement #2) AND managed child sub-layers!
    for (const layer of layers) {
      if (scopedIds && !scopedIds.has(layer.id)) continue;
      const groupEl = elementById.get(layer.id);
      if (!groupEl || isExcludedLayer(layer.id, groupEl)) continue;

      const container = resolveContainerGeometry(groupEl, layer.id);
      if (!container || !container.roundedInfo.rounded) continue;

      // Direct sibling primitives after baseShapeEl inside the same <g>
      for (let i = 0; i < container.directPrimitives.length; i++) {
        const prim = container.directPrimitives[i];
        if (prim === container.baseShapeEl || prim.hasAttribute('data-vm-inside')) continue;
        const label = describeChildElement(prim, layer.id, i);
        checkChildContainment(
          prim,
          label,
          layer.id,
          container.polygons,
          container.box,
          container.roundedInfo,
          'auto',
          `p${i}`
        );
      }

      // Managed direct child sub-layers inside the same container <g>
      for (const childId of layer.childIds) {
        const childEl = elementById.get(childId);
        if (!childEl || childEl.hasAttribute('data-vm-inside') || isExcludedLayer(childId, childEl)) continue;
        checkChildContainment(
          childEl,
          childId,
          layer.id,
          container.polygons,
          container.box,
          container.roundedInfo,
          'auto',
          `c_${childId}`
        );
      }
    }
  }

  // =========================================================================
  // CHECK 2: FLUSH-EDGE UNDERFLOW / UNINTENDED SLIVER GAP
  // =========================================================================
  if (enabledChecks.has('flush')) {
    const parseFlushSides = (raw: string): Set<'top' | 'bottom' | 'left' | 'right'> => {
      const out = new Set<'top' | 'bottom' | 'left' | 'right'>();
      for (const tok of raw.toLowerCase().split(/[\s,|]+/).filter(Boolean)) {
        if (tok === 'all') {
          out.add('top');
          out.add('bottom');
          out.add('left');
          out.add('right');
        } else if (tok === 'top' || tok === 'bottom' || tok === 'left' || tok === 'right') {
          out.add(tok);
        }
      }
      return out;
    };

    const inspectFlushAgainstParent = (
      childEl: Element,
      childLabel: string,
      childBox: SimpleBox,
      parentId: string,
      parentInnerBox: SimpleBox,
      explicitSides: Set<'top' | 'bottom' | 'left' | 'right'> | null
    ) => {
      const childStrokeHalf = getStrokeHalfWidthWorld(childEl);
      const cLeft = childBox.x - childStrokeHalf;
      const cRight = childBox.x + childBox.width + childStrokeHalf;
      const cTop = childBox.y - childStrokeHalf;
      const cBottom = childBox.y + childBox.height + childStrokeHalf;

      const gaps = {
        left: cLeft - parentInnerBox.x,
        right: parentInnerBox.x + parentInnerBox.width - cRight,
        top: cTop - parentInnerBox.y,
        bottom: parentInnerBox.y + parentInnerBox.height - cBottom,
      };

      if (explicitSides && explicitSides.size > 0) {
        const minGap = Math.max(1.5, tol);
        const maxGap = 60;
        for (const side of explicitSides) {
          const gap = gaps[side];
          if (gap >= minGap && gap <= maxGap) {
            const dx = side === 'left' ? -gap : side === 'right' ? gap : 0;
            const dy = side === 'top' ? -gap : side === 'bottom' ? gap : 0;
            const coord =
              side === 'left'
                ? fmtCoords(cLeft, cTop + childBox.height / 2)
                : side === 'right'
                  ? fmtCoords(cRight, cTop + childBox.height / 2)
                  : side === 'top'
                    ? fmtCoords(cLeft + childBox.width / 2, cTop)
                    : fmtCoords(cLeft + childBox.width / 2, cBottom);
            const flushMode =
              side === 'left'
                ? 'flushLeft'
                : side === 'right'
                  ? 'flushRight'
                  : side === 'top'
                    ? 'flushTop'
                    : 'flushBottom';
            pushDefect(`flush:${childLabel}:${parentId}:${side}`, {
              type: 'FLUSH_EDGE_UNDERFLOW',
              severity: 'high',
              source: 'tagged',
              layerId: childLabel,
              relatedLayerId: parentId,
              approxCoords: coord,
              bbox: roundBox(childBox),
              deltas: {
                ...(dx !== 0 ? { dx: round1(dx) } : {}),
                ...(dy !== 0 ? { dy: round1(dy) } : {}),
                gapPx: round1(gap),
              },
              detail: `Flush-edge underflow (${side}): "${childLabel}" stops ${round1(gap)}px short of "${parentId}"'s ${side} wall.`,
              suggestedFix: `Use fit_or_align_to_target({ layerId: "${childLabel.split('#')[0]}", targetLayerId: "${parentId}", mode: "${flushMode}" }) to snap flush with 0px gap.`,
            });
          }
        }
        return;
      }

      // Conservative auto-heuristic (untagged):
      // Skip rotated elements (their AABB doesn't align with straight walls)
      if (hasRotateTransformOnSelfOrAncestor(childEl)) return;
      // Require element to be strictly inside or flush with parent (not way outside)
      if (gaps.left < -tol - 2 || gaps.right < -tol - 2 || gaps.top < -tol - 2 || gaps.bottom < -tol - 2) {
        return;
      }
      // Require child to span a meaningful width or height (skip tiny dots/icons)
      if (childBox.width < 20 || childBox.height < 12) return;

      const flushThreshold = Math.max(1.5, tol);
      const sides: Array<'left' | 'right' | 'top' | 'bottom'> = ['left', 'right', 'top', 'bottom'];
      const flushSides = sides.filter((s) => Math.abs(gaps[s]) <= flushThreshold);
      if (flushSides.length < 2) return;

      // Check opposite-edge symmetry guard: only flag a narrow sliver gap [2..25px] when opposite edge is flush (not symmetric padding!)
      for (const side of sides) {
        const gap = gaps[side];
        if (gap < Math.max(2.0, tol) || gap > 25) continue;
        const opposite: 'left' | 'right' | 'top' | 'bottom' =
          side === 'left' ? 'right' : side === 'right' ? 'left' : side === 'top' ? 'bottom' : 'top';
        // Only flag if the opposite wall IS flush (so a centered card or header bar spanning left..right-6px is caught,
        // while a half-width left panel stopping in the middle is ignored because gap > 25px, and symmetric padding has flushSides < 2).
        if (Math.abs(gaps[opposite]) > flushThreshold) continue;

        const dx = side === 'left' ? -gap : side === 'right' ? gap : 0;
        const dy = side === 'top' ? -gap : side === 'bottom' ? gap : 0;
        const coord =
          side === 'left'
            ? fmtCoords(cLeft, cTop + childBox.height / 2)
            : side === 'right'
              ? fmtCoords(cRight, cTop + childBox.height / 2)
              : side === 'top'
                ? fmtCoords(cLeft + childBox.width / 2, cTop)
                : fmtCoords(cLeft + childBox.width / 2, cBottom);
        const flushMode =
          side === 'left'
            ? 'flushLeft'
            : side === 'right'
              ? 'flushRight'
              : side === 'top'
                ? 'flushTop'
                : 'flushBottom';

        pushDefect(`flush-auto:${childLabel}:${parentId}:${side}`, {
          type: 'FLUSH_EDGE_UNDERFLOW',
          severity: 'medium',
          source: 'auto',
          layerId: childLabel,
          relatedLayerId: parentId,
          approxCoords: coord,
          bbox: roundBox(childBox),
          deltas: {
            ...(dx !== 0 ? { dx: round1(dx) } : {}),
            ...(dy !== 0 ? { dy: round1(dy) } : {}),
            gapPx: round1(gap),
          },
          detail: `Unintended flush-edge sliver gap (${side}): "${childLabel}" is flush on ${flushSides.join(', ')} but stops ${round1(gap)}px short of "${parentId}"'s ${side} wall.`,
          suggestedFix: `Extend "${childLabel}" by ${round1(gap)}px to the ${side} wall or call fit_or_align_to_target({ layerId: "${childLabel.split('#')[0]}", targetLayerId: "${parentId}", mode: "${flushMode}" }).`,
        });
      }
    };

    // 2A. Tagged `data-vm-flush="..."`
    const flushTagged = Array.from(svg.querySelectorAll('[data-vm-flush]'));
    for (let idx = 0; idx < flushTagged.length; idx++) {
      const childEl = flushTagged[idx];
      if (childEl.closest('defs') || isHiddenNode(childEl)) continue;
      const sides = parseFlushSides(childEl.getAttribute('data-vm-flush') ?? '');
      if (sides.size === 0) continue;

      const explicitParentId = (childEl.getAttribute('data-vm-inside') ?? '').trim();
      const ownerId = getNearestManagedLayerId(childEl) ?? `element_${idx}`;
      const ownerMeta = layerById.get(ownerId);
      const parentId =
        explicitParentId ||
        (childEl.tagName.toLowerCase() === 'g' ? ownerMeta?.parentId ?? undefined : ownerId);
      if (!parentId) continue;
      if (scopedIds && !scopedIds.has(ownerId) && !scopedIds.has(parentId)) continue;

      const parentEl = elementById.get(parentId);
      if (!parentEl) continue;
      const container = resolveContainerGeometry(parentEl, parentId);
      const parentInnerBox = container?.innerBox ?? measureClipAwareBox(parentEl, parentId);
      if (!parentInnerBox) continue;

      const childBox = measureClipAwareBox(childEl, childEl.getAttribute('id') ?? undefined);
      if (!childBox) continue;
      const label =
        childEl.tagName.toLowerCase() === 'g' && childEl.getAttribute('id')
          ? childEl.getAttribute('id')!.trim()
          : describeChildElement(childEl, ownerId, idx);

      inspectFlushAgainstParent(childEl, label, childBox, parentId, parentInnerBox, sides);
    }

    // 2B. Auto-heuristic across BOTH direct child primitives & managed child sub-layers inside container `<g>`
    for (const layer of layers) {
      if (scopedIds && !scopedIds.has(layer.id)) continue;
      const groupEl = elementById.get(layer.id);
      if (!groupEl || isExcludedLayer(layer.id, groupEl)) continue;
      const container = resolveContainerGeometry(groupEl, layer.id);
      if (!container) continue;

      // Direct child primitives inside single `<g>` (Refinement #2)
      for (let i = 0; i < container.directPrimitives.length; i++) {
        const prim = container.directPrimitives[i];
        if (prim === container.baseShapeEl || prim.hasAttribute('data-vm-flush')) continue;
        const pBox = measureClipAwareBox(prim);
        if (!pBox) continue;
        inspectFlushAgainstParent(
          prim,
          describeChildElement(prim, layer.id, i),
          pBox,
          layer.id,
          container.innerBox,
          null
        );
      }

      // Managed direct child sub-layers
      for (const childId of layer.childIds) {
        const childEl = elementById.get(childId);
        if (!childEl || childEl.hasAttribute('data-vm-flush') || isExcludedLayer(childId, childEl)) continue;
        const cBox = measureClipAwareBox(childEl, childId);
        if (!cBox) continue;
        inspectFlushAgainstParent(childEl, childId, cBox, layer.id, container.innerBox, null);
      }
    }
  }

  // =========================================================================
  // CHECK 3: CENTER & GRID ALIGNMENT DRIFT
  // =========================================================================
  if (enabledChecks.has('alignment')) {
    const minDrift = Math.max(2.5, tol);
    const maxDrift = 35;

    // 3A. Center alignment drift inside clear single-shape containers (direct primitives + managed sub-layers)
    for (const layer of layers) {
      if (scopedIds && !scopedIds.has(layer.id)) continue;
      const groupEl = elementById.get(layer.id);
      if (!groupEl || isExcludedLayer(layer.id, groupEl)) continue;

      const container = resolveContainerGeometry(groupEl, layer.id);
      if (!container) continue;
      const baseTag = container.baseShapeEl.tagName.toLowerCase();
      if (baseTag !== 'rect' && baseTag !== 'circle' && baseTag !== 'ellipse' && baseTag !== 'polygon') {
        continue;
      }

      const pBox = container.box;
      const pCx = pBox.x + pBox.width / 2;
      const pCy = pBox.y + pBox.height / 2;

      const checkCenterCandidate = (childEl: Element, childLabel: string, cBox: SimpleBox) => {
        if (isHiddenNode(childEl) || hasExcludedDomRoleAncestor(childEl)) return;
        // Must fit cleanly inside the container (not full-bleed background overlay and not giant overlapping sibling)
        if (cBox.width > pBox.width * 0.88 || cBox.height > pBox.height * 0.88) return;
        if (cBox.width < 8 || cBox.height < 8) return;
        if (
          cBox.x < pBox.x - tol ||
          cBox.y < pBox.y - tol ||
          cBox.x + cBox.width > pBox.x + pBox.width + tol ||
          cBox.y + cBox.height > pBox.y + pBox.height + tol
        ) {
          return;
        }

        const cCx = cBox.x + cBox.width / 2;
        const cCy = cBox.y + cBox.height / 2;
        const dx = pCx - cCx; // signed shift needed to center child
        const dy = pCy - cCy;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        const dist = Math.hypot(dx, dy);

        // Must be in the high-confidence "meant to be centered, slightly off" band:
        // total distance <= maxDrift AND <= 14% of smaller container span (avoids corner badges / left-aligned icons)
        const spanCap = Math.min(maxDrift, Math.max(12, Math.min(pBox.width, pBox.height) * 0.14));
        if (dist < minDrift || dist > spanCap) return;

        // Avoid flagging deliberate left/right split pairs inside a container if multiple same-size siblings exist
        const severity = container.roundedInfo.isCircleOrBadge && dist >= 8 ? 'high' : 'medium';
        const mode = absDx >= minDrift && absDy >= minDrift ? 'center' : absDx >= minDrift ? 'centerX' : 'centerY';

        pushDefect(`center:${childLabel}:${layer.id}`, {
          type: 'CENTER_ALIGNMENT_DRIFT',
          severity,
          source: 'auto',
          layerId: childLabel,
          relatedLayerId: layer.id,
          approxCoords: fmtCoords(cCx, cCy),
          bbox: roundBox(cBox),
          deltas: {
            ...(absDx >= 0.5 ? { dx: round1(dx) } : {}),
            ...(absDy >= 0.5 ? { dy: round1(dy) } : {}),
          },
          detail: `Center alignment drift: "${childLabel}" is off-center inside "${layer.id}" by (${round1(-dx)}px, ${round1(-dy)}px) — shift by dx=${round1(dx)}, dy=${round1(dy)} to center.`,
          suggestedFix: `Use fit_or_align_to_target({ layerId: "${childLabel.split('#')[0]}", targetLayerId: "${layer.id}", mode: "${mode}" }).`,
        });
      };

      // Inspect direct child primitives inside single `<g>` (Refinement #2) ONLY if there's 1–2 inner primitives
      // (a single centered emblem/icon inside a circle/badge; skip complex multi-part illustrations with 4+ inner primitives
      // unless explicitly tagged, to prevent false positives on detailed faces/scenery inside a circle!)
      const innerPrims = container.directPrimitives.filter((p) => p !== container.baseShapeEl);
      if (innerPrims.length >= 1 && innerPrims.length <= 2) {
        // If there are 2 inner primitives, only check if they are NOT a symmetric left/right pair
        const primBoxes = innerPrims
          .map((p, idx) => ({ el: p, idx: container.directPrimitives.indexOf(p), box: measureClipAwareBox(p) }))
          .filter((x): x is { el: Element; idx: number; box: SimpleBox } => Boolean(x.box));

        const isLeftRightPair =
          primBoxes.length === 2 &&
          Math.abs(primBoxes[0].box.x + primBoxes[0].box.width / 2 - (primBoxes[1].box.x + primBoxes[1].box.width / 2)) >
            pBox.width * 0.15;

        if (!isLeftRightPair) {
          for (const item of primBoxes) {
            checkCenterCandidate(item.el, describeChildElement(item.el, layer.id, item.idx), item.box);
          }
        }
      }

      // Inspect managed child sub-layers when container holds 1–2 child sub-layers (e.g., Badge_Container -> Icon_Star)
      const visibleChildren = layer.childIds
        .map((cid) => ({ id: cid, el: elementById.get(cid), box: boxById.get(cid) }))
        .filter(
          (c): c is { id: string; el: Element; box: LayerBoundingBox } =>
            Boolean(c.el && c.box && !isExcludedLayer(c.id, c.el))
        );

      if (visibleChildren.length >= 1 && visibleChildren.length <= 2) {
        const isSplitPair =
          visibleChildren.length === 2 &&
          Math.abs(
            visibleChildren[0].box.x +
              visibleChildren[0].box.width / 2 -
              (visibleChildren[1].box.x + visibleChildren[1].box.width / 2)
          ) >
            pBox.width * 0.15;
        if (!isSplitPair) {
          for (const c of visibleChildren) {
            checkCenterCandidate(c.el, c.id, c.box);
          }
        }
      }
    }

    // 3B. Grid alignment drift across sibling layers (>= 3 uniform-sized siblings inside a parent group or root)
    const siblingBuckets: Array<{ parentKey: string; explicitAxis?: 'row' | 'col'; childIds: string[] }> = [];
    const rootChildren = layers.filter((l) => l.parentId === null).map((l) => l.id);
    if (rootChildren.length >= 3) {
      siblingBuckets.push({ parentKey: 'root', childIds: rootChildren });
    }
    for (const layer of layers) {
      if (layer.childIds.length < 3) continue;
      if (scopedIds && !scopedIds.has(layer.id)) continue;
      const gEl = elementById.get(layer.id);
      if (gEl && isExcludedLayer(layer.id, gEl)) continue;
      const gridAttr = (gEl?.getAttribute('data-vm-grid') ?? '').trim().toLowerCase();
      const explicitAxis = gridAttr === 'row' || gridAttr === 'col' ? gridAttr : undefined;
      siblingBuckets.push({ parentKey: layer.id, explicitAxis, childIds: layer.childIds });
    }

    for (const bucket of siblingBuckets) {
      const items = bucket.childIds
        .map((id) => ({ id, el: elementById.get(id), box: boxById.get(id) }))
        .filter(
          (x): x is { id: string; el: Element; box: LayerBoundingBox } =>
            Boolean(x.el && x.box && x.box.width >= 16 && x.box.height >= 16 && !isExcludedLayer(x.id, x.el))
        );
      if (items.length < 3) continue;

      const medW = median(items.map((x) => x.box.width));
      const medH = median(items.map((x) => x.box.height));
      const uniform = items.filter(
        (x) =>
          Math.abs(x.box.width - medW) <= medW * 0.15 &&
          Math.abs(x.box.height - medH) <= medH * 0.15
      );
      if (uniform.length < 3) continue;

      const source: 'tagged' | 'auto' = bucket.explicitAxis ? 'tagged' : 'auto';

      // Cluster into horizontal rows (shared Y band within 40% of medH)
      if (!bucket.explicitAxis || bucket.explicitAxis === 'row') {
        const byY = [...uniform].sort((a, b) => a.box.y - b.box.y);
        const rows: Array<typeof uniform> = [];
        for (const item of byY) {
          const itemCy = item.box.y + item.box.height / 2;
          const targetRow = rows.find((r) => {
            const rCy = median(r.map((x) => x.box.y + x.box.height / 2));
            return Math.abs(itemCy - rCy) <= Math.max(30, medH * 0.4);
          });
          if (targetRow) targetRow.push(item);
          else rows.push([item]);
        }

        for (const row of rows) {
          if (row.length < 3) continue;
          row.sort((a, b) => a.box.x - b.box.x);
          const medTop = median(row.map((x) => x.box.y));
          for (const item of row) {
            const dy = medTop - item.box.y;
            if (Math.abs(dy) >= minDrift && Math.abs(dy) <= 30) {
              pushDefect(`grid-row-y:${item.id}`, {
                type: 'GRID_ALIGNMENT_DRIFT',
                severity: 'medium',
                source,
                layerId: item.id,
                relatedLayerId: bucket.parentKey !== 'root' ? bucket.parentKey : row[0].id,
                approxCoords: fmtCoords(item.box.x + item.box.width / 2, item.box.y),
                bbox: roundBox(item.box),
                deltas: { dy: round1(dy) },
                detail: `Row grid alignment drift: "${item.id}" top edge is ${round1(Math.abs(dy))}px off the row baseline (y=${Math.round(medTop)}) across ${row.length} sibling cards.`,
                suggestedFix: `Shift "${item.id}" by dy=${round1(dy)} (or call fit_or_align_to_target with mode: "alignTop" against "${row[0].id}").`,
              });
            }
          }

          // Check inter-item horizontal gaps across 3+ items
          const gaps: number[] = [];
          for (let k = 0; k < row.length - 1; k++) {
            gaps.push(row[k + 1].box.x - (row[k].box.x + row[k].box.width));
          }
          if (gaps.every((g) => g >= -2)) {
            const medGap = median(gaps);
            for (let k = 0; k < gaps.length; k++) {
              const deltaGap = medGap - gaps[k];
              if (Math.abs(deltaGap) >= Math.max(3.0, tol) && Math.abs(deltaGap) <= 35) {
                const drifted = row[k + 1];
                pushDefect(`grid-row-gap:${drifted.id}`, {
                  type: 'GRID_ALIGNMENT_DRIFT',
                  severity: 'medium',
                  source,
                  layerId: drifted.id,
                  relatedLayerId: row[k].id,
                  approxCoords: fmtCoords(drifted.box.x, drifted.box.y + drifted.box.height / 2),
                  bbox: roundBox(drifted.box),
                  deltas: { dx: round1(deltaGap), gapPx: round1(gaps[k]) },
                  detail: `Uneven row spacing: gap before "${drifted.id}" is ${round1(gaps[k])}px vs median ${round1(medGap)}px (off by ${round1(Math.abs(deltaGap))}px).`,
                  suggestedFix: `Shift "${drifted.id}" horizontally by dx=${round1(deltaGap)} to match uniform ${round1(medGap)}px spacing.`,
                });
              }
            }
          }
        }
      }

      // Cluster into vertical columns (shared X band within 40% of medW)
      if (!bucket.explicitAxis || bucket.explicitAxis === 'col') {
        const byX = [...uniform].sort((a, b) => a.box.x - b.box.x);
        const cols: Array<typeof uniform> = [];
        for (const item of byX) {
          const itemCx = item.box.x + item.box.width / 2;
          const targetCol = cols.find((c) => {
            const cCx = median(c.map((x) => x.box.x + x.box.width / 2));
            return Math.abs(itemCx - cCx) <= Math.max(30, medW * 0.4);
          });
          if (targetCol) targetCol.push(item);
          else cols.push([item]);
        }

        for (const col of cols) {
          if (col.length < 3) continue;
          col.sort((a, b) => a.box.y - b.box.y);
          const medLeft = median(col.map((x) => x.box.x));
          for (const item of col) {
            const dx = medLeft - item.box.x;
            if (Math.abs(dx) >= minDrift && Math.abs(dx) <= 30) {
              pushDefect(`grid-col-x:${item.id}`, {
                type: 'GRID_ALIGNMENT_DRIFT',
                severity: 'medium',
                source,
                layerId: item.id,
                relatedLayerId: bucket.parentKey !== 'root' ? bucket.parentKey : col[0].id,
                approxCoords: fmtCoords(item.box.x, item.box.y + item.box.height / 2),
                bbox: roundBox(item.box),
                deltas: { dx: round1(dx) },
                detail: `Column grid alignment drift: "${item.id}" left edge is ${round1(Math.abs(dx))}px off the column axis (x=${Math.round(medLeft)}) across ${col.length} sibling cards.`,
                suggestedFix: `Shift "${item.id}" by dx=${round1(dx)} (or call fit_or_align_to_target with mode: "alignLeft" against "${col[0].id}").`,
              });
            }
          }
        }
      }
    }
  }

  // =========================================================================
  // CHECK 4: BILATERAL SYMMETRY (STRICTLY OPT-IN + OPTIONAL `axisCoord`)
  // =========================================================================
  if (enabledChecks.has('symmetry')) {
    const symmetryTargets = new Map<string, { el: Element; axis: 'x' | 'y'; source: 'tagged' | 'auto' }>();

    // 4A. Explicit `data-vm-symmetric="x|y"` attributes
    for (const el of Array.from(svg.querySelectorAll('[data-vm-symmetric]'))) {
      if (el.closest('defs') || isHiddenNode(el)) continue;
      const rawAxis = (el.getAttribute('data-vm-symmetric') ?? 'x').trim().toLowerCase();
      const axis: 'x' | 'y' = rawAxis === 'y' ? 'y' : 'x';
      const id = el.getAttribute('id')?.trim() || getNearestManagedLayerId(el) || 'symmetric_group';
      if (scopedIds && !scopedIds.has(id)) continue;
      symmetryTargets.set(id, { el, axis, source: 'tagged' });
    }

    // 4B. Explicit `symmetryLayerIds` or single-layer symmetry check
    const explicitSymIds = new Set<string>(options?.symmetryLayerIds ?? []);
    if (options?.layerId && options?.checks && options.checks.includes('symmetry')) {
      explicitSymIds.add(options.layerId);
    }
    for (const symId of explicitSymIds) {
      const el = elementById.get(symId);
      if (!el || isHiddenNode(el)) continue;
      symmetryTargets.set(symId, {
        el,
        axis: options?.symmetryAxis ?? 'x',
        source: 'tagged',
      });
    }

    const symTol = Math.max(2.5, tol);
    for (const [targetId, info] of symmetryTargets.entries()) {
      const pts = collectDensePointsForSymmetry(info.el);
      if (pts.length < 4) continue;
      const b = polygonsToBox([pts]);
      if (!b) continue;

      const axisVal =
        typeof options?.axisCoord === 'number' && Number.isFinite(options.axisCoord)
          ? options.axisCoord
          : info.axis === 'x'
            ? b.x + b.width / 2
            : b.y + b.height / 2;

      let maxAsym = 0;
      let worstPt = pts[0];
      let sumSignedOffset = 0;

      // Cap comparison density cleanly for huge paths while keeping O(N^2) fast (<2ms)
      const step = pts.length > 350 ? Math.ceil(pts.length / 350) : 1;
      const sampled: Point2D[] = [];
      for (let i = 0; i < pts.length; i += step) sampled.push(pts[i]);

      for (const pt of sampled) {
        const mirrored: Point2D =
          info.axis === 'x'
            ? { x: 2 * axisVal - pt.x, y: pt.y }
            : { x: pt.x, y: 2 * axisVal - pt.y };
        sumSignedOffset += info.axis === 'x' ? pt.x - axisVal : pt.y - axisVal;

        let minDist = Infinity;
        for (const other of sampled) {
          const d = Math.hypot(mirrored.x - other.x, mirrored.y - other.y);
          if (d < minDist) {
            minDist = d;
            if (minDist <= 0.5) break;
          }
        }
        if (minDist > maxAsym) {
          maxAsym = minDist;
          worstPt = pt;
        }
      }

      if (maxAsym > symTol) {
        const avgDrift = sumSignedOffset / sampled.length;
        pushDefect(`sym:${targetId}:${info.axis}`, {
          type: 'BILATERAL_ASYMMETRY',
          severity: maxAsym >= 10 ? 'high' : 'medium',
          source: info.source,
          layerId: targetId,
          approxCoords: fmtCoords(worstPt.x, worstPt.y),
          bbox: roundBox(b),
          deltas: {
            asymmetryPx: round1(maxAsym),
            ...(info.axis === 'x' && Math.abs(avgDrift) >= 0.5 ? { dx: round1(-avgDrift) } : {}),
            ...(info.axis === 'y' && Math.abs(avgDrift) >= 0.5 ? { dy: round1(-avgDrift) } : {}),
          },
          detail: `Bilateral ${info.axis === 'x' ? 'left/right' : 'top/bottom'} asymmetry on "${targetId}" across ${info.axis}=${round1(axisVal)}: max mirrored deviation is ${round1(maxAsym)}px near ${fmtCoords(worstPt.x, worstPt.y)}.`,
          suggestedFix: `Mirror one clean half across ${info.axis}=${round1(axisVal)} using mirror_and_array({ mode: "mirror", axis: "${info.axis === 'x' ? 'vertical' : 'horizontal'}", axisCoord: ${round1(axisVal)} }) or adjust anchors near ${fmtCoords(worstPt.x, worstPt.y)}.`,
        });
      }
    }
  }

  // Sort defects by severity (high -> medium -> low), then largest delta magnitude
  const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  const defectMagnitude = (d: LayoutPrecisionDefect): number =>
    Math.max(
      Math.abs(d.deltas.overflowPx ?? 0),
      Math.abs(d.deltas.gapPx ?? 0),
      Math.abs(d.deltas.asymmetryPx ?? 0),
      Math.hypot(d.deltas.dx ?? 0, d.deltas.dy ?? 0)
    );

  defects.sort((a, b) => {
    const sr = (sevRank[a.severity] ?? 2) - (sevRank[b.severity] ?? 2);
    if (sr !== 0) return sr;
    return defectMagnitude(b) - defectMagnitude(a);
  });

  const capped = defects.slice(0, maxDefects);
  const highCount = capped.filter((d) => d.severity === 'high').length;
  const mediumCount = capped.filter((d) => d.severity === 'medium').length;
  const lowCount = capped.filter((d) => d.severity === 'low').length;

  const summary =
    capped.length === 0
      ? 'Layout precision audit PASS: 0 geometric alignment, containment, flush-edge, or symmetry defects detected.'
      : `Layout precision audit found ${capped.length} defect(s) (${highCount} high, ${mediumCount} medium, ${lowCount} low): ${capped
          .slice(0, 3)
          .map((d) => `${d.type}[${d.layerId}]`)
          .join(', ')}.`;

  return {
    scope: options?.layerId ? 'layer' : 'scene',
    ...(options?.layerId ? { targetLayerId: options.layerId } : {}),
    artboard: { width: artboard.width, height: artboard.height },
    defectCount: capped.length,
    highCount,
    mediumCount,
    lowCount,
    defects: capped,
    summary,
  };
}
