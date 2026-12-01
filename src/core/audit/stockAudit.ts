import {
  AuditHazardCode,
  AuditIssue,
  AuditReport,
  CompositionHint,
  LayerBoundingBox,
  SpatialDiagnostics,
  SpatialLayerBox,
  SpatialOcclusionWarning,
  SpatialOverlapWarning,
} from '../types';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000',
  white: '#FFFFFF',
  red: '#FF0000',
  green: '#008000',
  blue: '#0000FF',
  yellow: '#FFFF00',
  cyan: '#00FFFF',
  magenta: '#FF00FF',
  gray: '#808080',
  grey: '#808080',
  silver: '#C0C0C0',
  navy: '#000080',
  teal: '#008080',
  orange: '#FFA500',
  purple: '#800080',
  transparent: 'rgba(0,0,0,0)',
};

export function parseColorToRgba(raw: string | null | undefined): RgbColor | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'none' || trimmed.startsWith('url(') || trimmed === 'inherit' || trimmed === 'currentcolor') {
    return null;
  }

  const mapped = NAMED_COLORS[trimmed] ?? trimmed;

  // Hex #RGB, #RGBA, #RRGGBB, #RRGGBBAA
  if (mapped.startsWith('#')) {
    const hex = mapped.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: parseInt(hex[3] + hex[3], 16) / 255,
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
  }

  // rgb() / rgba()
  const rgbaMatch = mapped.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/
  );
  if (rgbaMatch) {
    let alpha = 1;
    if (rgbaMatch[4] !== undefined) {
      alpha = rgbaMatch[4].endsWith('%')
        ? parseFloat(rgbaMatch[4]) / 100
        : parseFloat(rgbaMatch[4]);
    }
    return {
      r: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[3])))),
      a: Math.max(0, Math.min(1, alpha)),
    };
  }

  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/**
 * Exact Porter-Duff Source-Over alpha compositing against an opaque background color.
 * Converts any semi-transparent color into a 100% solid #RRGGBB RGB fill for EPS-10 / Illustrator safety.
 */
export function blendOverSolidHex(fg: RgbColor, effectiveAlpha: number, bgHex: string): string {
  const bg = parseColorToRgba(bgHex) ?? { r: 11, g: 13, b: 18, a: 1 };
  const alpha = Math.max(0, Math.min(1, effectiveAlpha * fg.a));
  const r = alpha * fg.r + (1 - alpha) * bg.r;
  const g = alpha * fg.g + (1 - alpha) * bg.g;
  const b = alpha * fg.b + (1 - alpha) * bg.b;
  return rgbToHex(r, g, b);
}

function srgbChannelToLinear(channel: number): number {
  const v = Math.max(0, Math.min(1, channel / 255));
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** WCAG 2.1 relative luminance in [0, 1]. */
export function computeRelativeLuminance(color: RgbColor): number {
  return (
    0.2126 * srgbChannelToLinear(color.r) +
    0.7152 * srgbChannelToLinear(color.g) +
    0.0722 * srgbChannelToLinear(color.b)
  );
}

/** WCAG 2.1 contrast ratio in [1, 21]. */
export function computeWcagContrastRatio(c1: RgbColor, c2: RgbColor): number {
  const l1 = computeRelativeLuminance(c1);
  const l2 = computeRelativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function resolveFillToRepresentativeRgb(
  svg: Element,
  rawFill: string | null | undefined
): { rgb: RgbColor; hex: string } | null {
  if (!rawFill) return null;
  const trimmed = rawFill.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'transparent') {
    return null;
  }
  const direct = parseColorToRgba(trimmed);
  if (direct && direct.a > 0.05) {
    return { rgb: direct, hex: rgbToHex(direct.r, direct.g, direct.b) };
  }
  const urlMatch = trimmed.match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)$/i);
  if (urlMatch?.[1]) {
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(urlMatch[1])
        : urlMatch[1].replace(/["\\]/g, '\\$&');
    const grad = svg.querySelector(`[id="${escapedId}"]`);
    if (grad) {
      const stops = Array.from(grad.querySelectorAll('stop'));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      for (const stop of stops) {
        const stStyle = parseInlineStyle(stop.getAttribute('style'));
        const stopColor = parseColorToRgba(
          stStyle.get('stop-color') ?? stop.getAttribute('stop-color')
        );
        if (stopColor) {
          rSum += stopColor.r;
          gSum += stopColor.g;
          bSum += stopColor.b;
          count++;
        }
      }
      if (count > 0) {
        const avg: RgbColor = {
          r: Math.round(rSum / count),
          g: Math.round(gSum / count),
          b: Math.round(bSum / count),
          a: 1,
        };
        return { rgb: avg, hex: rgbToHex(avg.r, avg.g, avg.b) };
      }
    }
  }
  return null;
}

function estimatePrimitiveAreaWeight(el: Element): number {
  const tag = el.tagName.toLowerCase();
  if (tag === 'rect') {
    const w = parseFloat(el.getAttribute('width') || '0');
    const h = parseFloat(el.getAttribute('height') || '0');
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w * h;
  } else if (tag === 'circle') {
    const r = parseFloat(el.getAttribute('r') || '0');
    if (Number.isFinite(r) && r > 0) return Math.PI * r * r;
  } else if (tag === 'ellipse') {
    const rx = parseFloat(el.getAttribute('rx') || '0');
    const ry = parseFloat(el.getAttribute('ry') || '0');
    if (Number.isFinite(rx) && Number.isFinite(ry) && rx > 0 && ry > 0) return Math.PI * rx * ry;
  }
  return 10_000;
}

export function extractDominantLayerFill(
  svg: Element,
  groupEl: Element
): { rgb: RgbColor; hex: string } | null {
  const buckets = new Map<string, { rgb: RgbColor; weight: number }>();
  const shapes = Array.from(
    groupEl.querySelectorAll('path, rect, circle, ellipse, polygon')
  ).filter((el) => !el.closest('defs') && el.getAttribute('display') !== 'none');

  for (const shape of shapes) {
    const fillStr = resolveEffectiveFill(shape);
    const resolved = resolveFillToRepresentativeRgb(svg, fillStr);
    if (!resolved) continue;
    const weight = estimatePrimitiveAreaWeight(shape);
    const prev = buckets.get(resolved.hex);
    if (prev) {
      prev.weight += weight;
    } else {
      buckets.set(resolved.hex, { rgb: resolved.rgb, weight });
    }
  }

  let bestHex: string | null = null;
  let best: { rgb: RgbColor; weight: number } | null = null;
  for (const [hex, entry] of buckets.entries()) {
    if (!best || entry.weight > best.weight) {
      bestHex = hex;
      best = entry;
    }
  }
  return best && bestHex ? { rgb: best.rgb, hex: bestHex } : null;
}

function parseInlineStyle(styleStr: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!styleStr) return map;
  for (const part of styleStr.split(';')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (key && val) map.set(key, val);
    }
  }
  return map;
}

function serializeInlineStyle(map: Map<string, string>): string {
  return Array.from(map.entries())
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

const DRAWABLE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
  'text',
  'image',
]);

function getOwningLayerElement(el: Element): Element | null {
  let curr: Element | null = el.tagName.toLowerCase() === 'g' ? el : el.parentElement;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    if (curr.tagName.toLowerCase() === 'g') {
      const id = curr.getAttribute('id')?.trim();
      if (id && !id.startsWith('__VM_')) {
        return curr;
      }
    }
    curr = curr.parentElement;
  }
  return null;
}

function getOwningLayerId(el: Element): string | undefined {
  return getOwningLayerElement(el)?.getAttribute('id')?.trim() || undefined;
}

function getElementIndexInOwningLayer(el: Element): number | undefined {
  const owner = getOwningLayerElement(el);
  if (!owner || owner === el) return undefined;
  const tag = el.tagName.toLowerCase();
  // For <path>, return exact 0-based path index matching update_layer_path(pathIndex)
  if (tag === 'path') {
    const paths = Array.from<Element>(owner.querySelectorAll('path')).filter(
      (candidate) => !candidate.closest('defs') && getOwningLayerElement(candidate) === owner
    );
    const idx = paths.indexOf(el);
    return idx >= 0 ? idx : undefined;
  }
  if (!DRAWABLE_TAGS.has(tag)) return undefined;
  const drawables = Array.from(owner.querySelectorAll('*')).filter((candidate) => {
    if (candidate.closest('defs')) return false;
    return (
      DRAWABLE_TAGS.has(candidate.tagName.toLowerCase()) &&
      getOwningLayerElement(candidate) === owner
    );
  });
  const idx = drawables.indexOf(el);
  return idx >= 0 ? idx : undefined;
}

function getNumericAttr(el: Element, attr: string, styleMap: Map<string, string>): number | null {
  const raw = styleMap.get(attr) ?? el.getAttribute(attr);
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const num = parseFloat(raw);
  return Number.isFinite(num) ? num : null;
}

function resolveEffectiveFill(el: Element): string {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const styleMap = parseInlineStyle(curr.getAttribute('style'));
    const raw = styleMap.get('fill') ?? curr.getAttribute('fill');
    if (raw !== null && raw !== undefined && raw.trim() !== '' && raw.trim().toLowerCase() !== 'inherit') {
      return raw.trim();
    }
    curr = curr.parentElement;
  }
  const svgRoot = el.ownerDocument?.documentElement;
  if (svgRoot) {
    const styleMap = parseInlineStyle(svgRoot.getAttribute('style'));
    const raw = styleMap.get('fill') ?? svgRoot.getAttribute('fill');
    if (raw !== null && raw !== undefined && raw.trim() !== '') {
      return raw.trim();
    }
  }
  return '#000000';
}

function isOpenFilledPathData(d: string | null): boolean {
  if (!d) return false;
  const trimmed = d.trim();
  if (!trimmed) return false;
  // Split into subpaths starting at M or m; ignore trivial move-only segments
  const subpaths = trimmed.split(/(?=[Mm])/).map((s) => s.trim()).filter(Boolean);
  if (subpaths.length === 0) return false;
  for (const sp of subpaths) {
    // Only consider subpaths that contain at least one drawing command beyond M/m
    const withoutMove = sp.replace(/^[Mm]\s*[-+0-9.,eE\s]+/, '').trim();
    if (!withoutMove) continue;
    if (!/[Zz]\s*$/.test(sp)) {
      return true;
    }
  }
  return false;
}

function pruneOrphanedGradientsInSvg(svg: Element): number {
  const defsList = Array.from(svg.querySelectorAll('defs'));
  if (defsList.length === 0) return 0;

  // Collect all referenced IDs outside <defs> and inside <defs> (e.g. xlink:href/href)
  const referencedIds = new Set<string>();
  const urlRegex = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi;

  for (const el of Array.from(svg.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      const val = attr.value;
      if (val.includes('url(')) {
        urlRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = urlRegex.exec(val)) !== null) {
          if (m[1]) referencedIds.add(m[1]);
        }
      }
      if ((attr.name === 'href' || attr.name === 'xlink:href') && val.startsWith('#')) {
        referencedIds.add(val.slice(1));
      }
    }
  }

  let removed = 0;
  for (const defs of defsList) {
    for (const grad of Array.from(defs.querySelectorAll('linearGradient, radialGradient'))) {
      const id = grad.getAttribute('id');
      if (id && !referencedIds.has(id)) {
        grad.remove();
        removed++;
      }
    }
  }
  return removed;
}

/**
 * Shared spatial diagnostics calculator used by both inspect_scene and run_stock_audit.
 * Evaluates top-level foreground subjects for unexpected overlaps, occlusions, and out-of-bounds geometry
 * (ignoring parent-child nested sub-layers within the same semantic Illustrator group).
 */
export function computeSpatialDiagnostics(
  layers: Array<{
    id: string;
    name?: string;
    parentId?: string | null;
    isGroup?: boolean;
    childIds?: string[];
    role?: 'backdrop' | 'lighting' | 'foreground' | 'subject';
  }>,
  boundingBoxes: LayerBoundingBox[],
  artboard: { width: number; height: number }
): SpatialDiagnostics {
  const artboardArea = Math.max(1, artboard.width * artboard.height);
  const layerMetaById = new Map(layers.map((l) => [l.id, l]));

  const isBgLayer = (id: string, area: number) => {
    const meta = layerMetaById.get(id);
    if (meta?.role === 'backdrop') return true;
    const name = meta?.name ?? '';
    return (
      /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(id) ||
      /^(?:BG|Background)(?:_|\s|$)/i.test(name.trim()) ||
      area >= artboardArea * 0.88
    );
  };

  const isAmbientOrArchitecturalLayer = (id: string, area: number) => {
    if (isBgLayer(id, area)) return true;
    const meta = layerMetaById.get(id);
    if (meta?.role === 'lighting') return true;
    const name = meta?.name ?? '';
    const ambientRe =
      /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background|Room|Light|Shadow)(?:_|\s|$)/i;
    return ambientRe.test(id) || ambientRe.test(name.trim());
  };

  const spatialLayers: SpatialLayerBox[] = boundingBoxes.map((b) => ({
    id: b.layerId,
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height),
    right: Math.round(b.x + b.width),
    bottom: Math.round(b.y + b.height),
    cx: Math.round(b.x + b.width / 2),
    cy: Math.round(b.y + b.height / 2),
  }));

  const layerOrderIndex = new Map<string, number>();
  const parentMap = new Map<string, string | null>();
  layers.forEach((l, idx) => {
    layerOrderIndex.set(l.id, idx);
    parentMap.set(l.id, l.parentId ?? null);
  });

  const measuredBoxAreaById = new Map<string, number>();
  for (const b of spatialLayers) {
    const area = b.width * b.height;
    if (area > 0) {
      measuredBoxAreaById.set(b.id, area);
    }
  }

  // Strictly exclude ALL parent/container groups (including multi-level ancestors) so overlap and
  // occlusion checks compare actual leaf layers only — never hollow parent group bounding boxes.
  const containerGroupIds = new Set<string>();
  for (const l of layers) {
    if (l.isGroup || (Array.isArray(l.childIds) && l.childIds.length > 0)) {
      containerGroupIds.add(l.id);
    }
    let ancestor = l.parentId ?? null;
    const seen = new Set<string>([l.id]);
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      containerGroupIds.add(ancestor);
      ancestor = parentMap.get(ancestor) ?? null;
    }
  }

  const getRootGroupId = (id: string): string => {
    let curr = id;
    const seen = new Set<string>();
    while (true) {
      if (seen.has(curr)) return curr;
      seen.add(curr);
      const parent = parentMap.get(curr) ?? null;
      if (!parent) return curr;
      curr = parent;
    }
  };

  const hasAmbientOrArchitecturalAncestor = (id: string, leafArea: number): boolean => {
    if (isAmbientOrArchitecturalLayer(id, leafArea)) return true;
    let curr = parentMap.get(id) ?? null;
    const seen = new Set<string>([id]);
    while (curr && !seen.has(curr)) {
      seen.add(curr);
      const ancestorArea = measuredBoxAreaById.get(curr) ?? 0;
      if (isAmbientOrArchitecturalLayer(curr, ancestorArea)) return true;
      curr = parentMap.get(curr) ?? null;
    }
    return false;
  };

  // Compare actual foreground leaf layers across distinct top-level semantic groups
  // (excluding hollow parent containers, backdrop, room, lighting & shadow layers).
  const fgLeafBoxes = spatialLayers.filter((b) => {
    const area = b.width * b.height;
    if (area <= 0) return false;
    if (containerGroupIds.has(b.id)) return false;
    return !hasAmbientOrArchitecturalAncestor(b.id, area);
  });

  const overlaps: SpatialOverlapWarning[] = [];
  const occlusions: SpatialOcclusionWarning[] = [];

  for (let i = 0; i < fgLeafBoxes.length; i++) {
    for (let j = i + 1; j < fgLeafBoxes.length; j++) {
      const a = fgLeafBoxes[i];
      const b = fgLeafBoxes[j];
      // Ignore intra-group sub-layers belonging to the same semantic parent group
      if (getRootGroupId(a.id) === getRootGroupId(b.id)) continue;

      const ix = Math.max(a.x, b.x);
      const iy = Math.max(a.y, b.y);
      const ir = Math.min(a.right, b.right);
      const ib = Math.min(a.bottom, b.bottom);
      if (ir > ix && ib > iy) {
        const iw = ir - ix;
        const ih = ib - iy;
        const interArea = iw * ih;
        const areaA = Math.max(1, a.width * a.height);
        const areaB = Math.max(1, b.width * b.height);
        const overlapPct = Math.round((interArea / Math.min(areaA, areaB)) * 1000) / 10;
        if (overlapPct >= 5) {
          overlaps.push({
            layerA: a.id,
            layerB: b.id,
            overlapPct,
            intersectedBox: { x: ix, y: iy, width: iw, height: ih },
          });
        }

        const idxA = layerOrderIndex.get(a.id) ?? i;
        const idxB = layerOrderIndex.get(b.id) ?? j;
        const upper = idxA > idxB ? a : b;
        const lower = idxA > idxB ? b : a;
        const lowerArea = Math.max(1, lower.width * lower.height);
        const coveredPct = Math.round((interArea / lowerArea) * 1000) / 10;
        if (coveredPct > 50) {
          occlusions.push({
            upperLayer: upper.id,
            lowerLayer: lower.id,
            coveredPct,
          });
        }
      }
    }
  }

  const oobMargin = Math.max(2, Math.round(Math.max(artboard.width, artboard.height) * 0.02));
  const outOfBounds = spatialLayers
    .filter(
      (b) =>
        b.width > 0 &&
        b.height > 0 &&
        !isBgLayer(b.id, b.width * b.height) &&
        (b.x < -oobMargin ||
          b.y < -oobMargin ||
          b.right > artboard.width + oobMargin ||
          b.bottom > artboard.height + oobMargin)
    )
    .map((b) => b.id);

  return {
    layers: spatialLayers,
    overlaps,
    occlusions,
    outOfBounds,
  };
}

/**
 * Commercial Stock Readiness & EPS-10 Validator.
 * Strictly separates hard Illustrator / EPS-10 blocking errors (`FAIL`) from non-blocking
 * warnings (`WARN`), informational notes (`INFO`), and editorial composition hints (`compositionHints`):
 *
 * Strict Blocking Errors (`FAIL`):
 * - <image> embedded raster
 * - <text> / <tspan> live font glyphs
 * - <filter> / <fe*> blur / drop-shadow rasterized effects (auto-fixable)
 * - Broken empty <path d=""> or open filled <path> missing closing Z
 *
 * Non-Blocking Info Notes (`INFO`, never triggers WARN/FAIL, `canAutoFlatten: false`):
 * - SEMI_TRANSPARENT_OPACITY (native SVG opacity preserved for Adobe Illustrator EPS-10 flattener)
 * - CLIP_OR_MASK_COMPLEXITY (native SVG <clipPath> / <mask> preserved for Illustrator export)
 */
export function runStockAudit(
  svgString: string,
  artboard: { width: number; height: number },
  boundingBoxes?: LayerBoundingBox[],
  spatialDiagnostics?: SpatialDiagnostics
): AuditReport {
  const issues: AuditIssue[] = [];
  const infoCounts: Partial<Record<AuditHazardCode, number>> = {};
  const recordInfo = (code: AuditHazardCode) => {
    infoCounts[code] = (infoCounts[code] ?? 0) + 1;
  };
  const compositionHints: CompositionHint[] = [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;

  if (!svg || svg.tagName.toLowerCase() !== 'svg') {
    return {
      status: 'FAIL',
      issues: [
        {
          id: 'invalid-svg',
          code: 'SVG_FILTER_EFFECT',
          severity: 'FAIL',
          elementTag: 'svg',
          message: 'Document root is not a valid SVG element.',
          autoFixable: false,
        },
      ],
      compositionHints: [],
      summary: 'Invalid SVG document',
      checkedAt: Date.now(),
      canAutoFlatten: false,
      hazardCount: { fail: 1, warn: 0 },
    };
  }

  let issueSeq = 0;
  let hintSeq = 0;
  const nextId = () => `audit_${++issueSeq}`;
  const nextHintId = () => `hint_${++hintSeq}`;

  const allElements = Array.from(svg.querySelectorAll('*'));
  let drawableElementCount = 0;

  // Collect all IDs defined inside <defs> so we can flag any broken url(#id) references
  // and identify gradient definitions for EPS-10 alpha-gradient rasterization risk checks.
  const definedDefIds = new Set<string>();
  const defById = new Map<string, Element>();
  const gradientDefMap = new Map<string, Element>();
  for (const defsEl of Array.from(svg.querySelectorAll('defs'))) {
    for (const defChild of Array.from(defsEl.querySelectorAll('[id]'))) {
      const defId = defChild.getAttribute('id')?.trim();
      if (defId) {
        definedDefIds.add(defId);
        defById.set(defId, defChild);
        const defTag = defChild.tagName.toLowerCase();
        if (defTag === 'lineargradient' || defTag === 'radialgradient') {
          gradientDefMap.set(defId, defChild);
        }
      }
    }
  }
  const urlRefRegex = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi;

  const isElementVisible = (node: Element): boolean => {
    let curr: Element | null = node;
    while (curr && curr.tagName.toLowerCase() !== 'svg') {
      const cStyle = parseInlineStyle(curr.getAttribute('style'));
      const disp = (cStyle.get('display') ?? curr.getAttribute('display') ?? '').trim().toLowerCase();
      if (disp === 'none') return false;
      const vis = (cStyle.get('visibility') ?? curr.getAttribute('visibility') ?? '').trim().toLowerCase();
      if (vis === 'hidden' || vis === 'collapse') return false;
      const op = getNumericAttr(curr, 'opacity', cStyle);
      if (op !== null && op <= 0.0001) return false;
      curr = curr.parentElement;
    }
    return true;
  };

  // Pre-collect <defs> IDs referenced by at least one VISIBLE non-<defs> element (including transitive href links).
  const referencedDefIds = new Set<string>();
  const collectRefIdsFromElement = (node: Element) => {
    const sm = parseInlineStyle(node.getAttribute('style'));
    for (const attrName of ['fill', 'stroke', 'clip-path', 'mask', 'filter'] as const) {
      const raw = (sm.get(attrName) ?? node.getAttribute(attrName) ?? '').trim();
      if (!raw || !raw.includes('url(')) continue;
      urlRefRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = urlRefRegex.exec(raw)) !== null) {
        if (m[1]?.trim()) referencedDefIds.add(m[1].trim());
      }
    }
    const hrefRaw = (node.getAttribute('href') ?? node.getAttribute('xlink:href') ?? '').trim();
    if (hrefRaw.startsWith('#') && hrefRaw.length > 1) {
      referencedDefIds.add(hrefRaw.slice(1));
    }
  };
  for (const el of allElements) {
    if (el.closest('defs')) continue;
    if (!isElementVisible(el)) continue;
    collectRefIdsFromElement(el);
  }
  // Propagate references transitively inside <defs> (e.g. gradient href="#base_grad")
  const visitedDefs = new Set<string>();
  const defQueue = Array.from(referencedDefIds);
  while (defQueue.length > 0) {
    const id = defQueue.pop()!;
    if (visitedDefs.has(id)) continue;
    visitedDefs.add(id);
    const defNode = defById.get(id);
    if (!defNode) continue;
    const prevCount = referencedDefIds.size;
    collectRefIdsFromElement(defNode);
    for (const child of Array.from(defNode.querySelectorAll('*'))) {
      collectRefIdsFromElement(child);
    }
    if (referencedDefIds.size > prevCount) {
      for (const discoveredId of referencedDefIds) {
        if (!visitedDefs.has(discoveredId) && defById.has(discoveredId)) {
          defQueue.push(discoveredId);
        }
      }
    }
  }

  // Track gradient ID -> referencing VISIBLE layer IDs & element counts for EPS10_RASTER_RISK reporting
  const gradUsageById = new Map<string, { layers: Set<string>; elementCount: number }>();
  const translucentGradGroupStats = new Map<string, { layerId: string; elementCount: number; opacity: number }>();

  const parseSimpleTranslateScale = (transformAttr: string | null): { tx: number; ty: number; sx: number; sy: number } => {
    let tx = 0;
    let ty = 0;
    let sx = 1;
    let sy = 1;
    if (!transformAttr) return { tx, ty, sx, sy };
    const tMatch = transformAttr.match(/translate\(\s*([-+]?[\d.]+)(?:[\s,]+([-+]?[\d.]+))?\s*\)/i);
    if (tMatch) {
      tx = parseFloat(tMatch[1]) || 0;
      ty = tMatch[2] !== undefined ? parseFloat(tMatch[2]) || 0 : 0;
    }
    const sMatch = transformAttr.match(/scale\(\s*([-+]?[\d.]+)(?:[\s,]+([-+]?[\d.]+))?\s*\)/i);
    if (sMatch) {
      sx = parseFloat(sMatch[1]) || 1;
      sy = sMatch[2] !== undefined ? parseFloat(sMatch[2]) || sx : sx;
    }
    return { tx, ty, sx, sy };
  };

  const getCumulativeOffset = (el: Element): { tx: number; ty: number; sx: number; sy: number } => {
    let tx = 0;
    let ty = 0;
    let sx = 1;
    let sy = 1;
    let curr: Element | null = el;
    while (curr && curr.tagName.toLowerCase() !== 'svg') {
      const tr = parseSimpleTranslateScale(curr.getAttribute('transform'));
      tx = tx * tr.sx + tr.tx;
      ty = ty * tr.sy + tr.ty;
      sx *= tr.sx;
      sy *= tr.sy;
      curr = curr.parentElement;
    }
    return { tx, ty, sx, sy };
  };

  for (const el of allElements) {
    const tag = el.tagName.toLowerCase();
    const layerId = getOwningLayerId(el);
    const elementIndex = getElementIndexInOwningLayer(el);
    const indexProp = elementIndex !== undefined ? { elementIndex } : {};
    const styleMap = parseInlineStyle(el.getAttribute('style'));

    if (
      !el.closest('defs') &&
      (tag === 'path' ||
        tag === 'rect' ||
        tag === 'circle' ||
        tag === 'ellipse' ||
        tag === 'polygon' ||
        tag === 'polyline' ||
        tag === 'line')
    ) {
      drawableElementCount++;
    }

    // 1. Embedded Raster <image>
    if (tag === 'image') {
      issues.push({
        id: nextId(),
        code: 'EMBEDDED_RASTER_IMAGE',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Embedded raster <image> found${layerId ? ` in ${layerId}` : ''}. Commercial stock vectors must be 100% pure paths.`,
        autoFixable: false,
      });
    }

    // 2. Live Text <text> / <tspan>
    if (tag === 'text' || tag === 'tspan') {
      issues.push({
        id: nextId(),
        code: 'LIVE_TEXT_ELEMENT',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Live <${tag}> element found${layerId ? ` in ${layerId}` : ''}. Convert typography to outlined vector paths before submission.`,
        autoFixable: false,
      });
    }

    // 3. SVG Filters / Blurs
    if (
      tag === 'filter' ||
      tag.startsWith('fe') ||
      el.hasAttribute('filter') ||
      styleMap.has('filter')
    ) {
      issues.push({
        id: nextId(),
        code: 'SVG_FILTER_EFFECT',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Rasterized SVG filter effect on <${tag}>${layerId ? ` in ${layerId}` : ''}. Filters rasterize when saved to EPS 10.`,
        autoFixable: true,
      });
    }

    // 3b. CSS mix-blend-mode: Pro Microstock Workflow allows `screen` (opaque gradient to #000000, *_Screen)
    // and `multiply` (opaque gradient to #FFFFFF, *_Multiply), which Illustrator restores cleanly with ZERO Opacity Masks.
    // Only flag other unsupported CSS blend modes (overlay, color-dodge, difference, etc.).
    const blendMode = (styleMap.get('mix-blend-mode') ?? el.getAttribute('mix-blend-mode') ?? '')
      .trim()
      .toLowerCase();
    if (blendMode && blendMode !== 'normal' && blendMode !== 'screen' && blendMode !== 'multiply') {
      issues.push({
        id: nextId(),
        code: 'BLEND_MODE_EFFECT',
        severity: 'WARN',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Blend mode "${blendMode}" on <${tag}>${layerId ? ` in ${layerId}` : ''}. Use Pro Microstock "screen" (*_Screen to #000000), "multiply" (*_Multiply to #FFFFFF), or solid-color opacity instead.`,
        autoFixable: true,
      });
    }

    // 4. Semi-Transparent Opacity (Non-Blocking Info Note — preserved for Illustrator native EPS-10 flattener)
    const op = getNumericAttr(el, 'opacity', styleMap);
    const fillOp = getNumericAttr(el, 'fill-opacity', styleMap);
    const strokeOp = getNumericAttr(el, 'stroke-opacity', styleMap);
    const stopOp = getNumericAttr(el, 'stop-opacity', styleMap);

    const fillColor = parseColorToRgba(styleMap.get('fill') ?? el.getAttribute('fill'));
    const strokeColor = parseColorToRgba(styleMap.get('stroke') ?? el.getAttribute('stroke'));
    const stopColor = parseColorToRgba(styleMap.get('stop-color') ?? el.getAttribute('stop-color'));

    const hasOpacityNote =
      (op !== null && op < 0.999) ||
      (fillOp !== null && fillOp < 0.999) ||
      (strokeOp !== null && strokeOp < 0.999) ||
      (stopOp !== null && stopOp < 0.999) ||
      (fillColor !== null && fillColor.a < 0.999) ||
      (strokeColor !== null && strokeColor.a < 0.999) ||
      (stopColor !== null && stopColor.a < 0.999);

    if (hasOpacityNote) {
      recordInfo('SEMI_TRANSPARENT_OPACITY');
    }

    // 5. Mask / ClipPath (Non-Blocking Info Note — aggregated in infoSummary)
    const clipPathVal = (styleMap.get('clip-path') ?? el.getAttribute('clip-path') ?? '').trim();
    const maskVal = (styleMap.get('mask') ?? el.getAttribute('mask') ?? '').trim();
    const isArtboardClip =
      (tag === 'clippath' && el.getAttribute('id') === 'Artboard_Clip') ||
      clipPathVal === 'url(#Artboard_Clip)';

    if (
      tag === 'mask' ||
      (maskVal !== '' && maskVal.toLowerCase() !== 'none') ||
      (!isArtboardClip && (tag === 'clippath' || (clipPathVal !== '' && clipPathVal.toLowerCase() !== 'none')))
    ) {
      recordInfo('CLIP_OR_MASK_COMPLEXITY');
    }

    // 6. Broken Empty & Open Filled Path Checks (Strict Blocking Errors)
    if (tag === 'path' && !el.closest('defs')) {
      const d = el.getAttribute('d');
      if (!d || !d.trim()) {
        issues.push({
          id: nextId(),
          code: 'EMPTY_PATH_GEOMETRY',
          severity: 'FAIL',
          layerId,
          elementTag: 'path',
          ...indexProp,
          message: `Stray empty <path> with missing or empty "d" attribute${layerId ? ` in ${layerId}` : ''}${elementIndex !== undefined ? ` (pathIndex ${elementIndex})` : ''}. Remove empty paths before Illustrator export.`,
          autoFixable: true,
        });
      } else {
        const effectiveFill = resolveEffectiveFill(el).toLowerCase();
        if (effectiveFill !== 'none' && effectiveFill !== 'transparent') {
          if (isOpenFilledPathData(d)) {
            issues.push({
              id: nextId(),
              code: 'OPEN_FILLED_PATH',
              severity: 'FAIL',
              layerId,
              elementTag: 'path',
              ...indexProp,
              message: `Filled <path> is not closed with Z${layerId ? ` in ${layerId}` : ''}${elementIndex !== undefined ? ` (pathIndex ${elementIndex})` : ''}. Close filled paths or set fill="none" for EPS 10 safety.`,
              autoFixable: false,
            });
          }
        }
      }
    }

    // 6b. Broken url(#id) References + Visible Gradient Usage Tracking for EPS10_RASTER_RISK
    if (!el.closest('defs')) {
      const visible = isElementVisible(el);
      const refAttrs: Array<{ name: 'fill' | 'stroke' | 'clip-path' | 'mask'; raw: string }> = [];
      for (const attrName of ['fill', 'stroke', 'clip-path', 'mask'] as const) {
        const val = (styleMap.get(attrName) ?? el.getAttribute(attrName) ?? '').trim();
        if (val && val.includes('url(')) {
          refAttrs.push({ name: attrName, raw: val });
        }
      }
      let usesGradientPaint = false;
      for (const { name: attrName, raw } of refAttrs) {
        urlRefRegex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = urlRefRegex.exec(raw)) !== null) {
          const refId = match[1]?.trim();
          if (refId && !definedDefIds.has(refId)) {
            issues.push({
              id: nextId(),
              code: 'BROKEN_URL_REF',
              severity: 'FAIL',
              layerId,
              elementTag: tag,
              ...indexProp,
              message: `Broken ${attrName}="url(#${refId})" on <${tag}>${layerId ? ` in ${layerId}` : ''}: "#${refId}" is not defined inside <defs>.`,
              autoFixable: false,
            });
          } else if (visible && refId && (attrName === 'fill' || attrName === 'stroke') && gradientDefMap.has(refId)) {
            usesGradientPaint = true;
            let entry = gradUsageById.get(refId);
            if (!entry) {
              entry = { layers: new Set<string>(), elementCount: 0 };
              gradUsageById.set(refId, entry);
            }
            if (layerId) entry.layers.add(layerId);
            entry.elementCount++;
          }
        }
      }

      // Check if this visible gradient-filled element has own opacity < 1 or sits inside a <g opacity < 1>
      if (visible && usesGradientPaint) {
        let effectiveAlpha = 1;
        let translucentAncestor: Element | null = null;
        let curr: Element | null = el;
        while (curr && curr.tagName.toLowerCase() !== 'svg') {
          const cStyle = parseInlineStyle(curr.getAttribute('style'));
          const cOp = getNumericAttr(curr, 'opacity', cStyle);
          const cFillOp = getNumericAttr(curr, 'fill-opacity', cStyle);
          const cStrokeOp = getNumericAttr(curr, 'stroke-opacity', cStyle);
          const stepAlpha = Math.min(cOp ?? 1, cFillOp ?? 1, cStrokeOp ?? 1);
          if (stepAlpha < 0.999) {
            effectiveAlpha *= stepAlpha;
            if (!translucentAncestor) translucentAncestor = curr;
          }
          curr = curr.parentElement;
        }
        if (effectiveAlpha < 0.999 && translucentAncestor) {
          const ownerKey = layerId ?? translucentAncestor.getAttribute('id') ?? 'root';
          const prev = translucentGradGroupStats.get(ownerKey);
          if (prev) {
            prev.elementCount++;
            prev.opacity = Math.min(prev.opacity, effectiveAlpha);
          } else {
            translucentGradGroupStats.set(ownerKey, {
              layerId: ownerKey,
              elementCount: 1,
              opacity: Math.round(effectiveAlpha * 100) / 100,
            });
          }
        }
      }
    }

    // 6b2. Artboard Bleed Check on REFERENCED <clipPath> rects and VISIBLE drawable <rect> elements
    if (tag === 'rect') {
      const rx = parseFloat(el.getAttribute('x') ?? '0');
      const ry = parseFloat(el.getAttribute('y') ?? '0');
      const rw = parseFloat(el.getAttribute('width') ?? '0');
      const rh = parseFloat(el.getAttribute('height') ?? '0');
      const inClipPath = el.closest('clipPath, clippath');
      const inOtherDefs = el.closest('defs') && !inClipPath;
      const clipId = inClipPath?.getAttribute('id')?.trim();
      const isRelevantClip = inClipPath ? Boolean(clipId && referencedDefIds.has(clipId)) : isElementVisible(el);
      if (!inOtherDefs && isRelevantClip && Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rw) && Number.isFinite(rh) && rw > 0 && rh > 0) {
        const offset = inClipPath ? { tx: 0, ty: 0, sx: 1, sy: 1 } : getCumulativeOffset(el);
        const x1 = Math.min(rx * offset.sx + offset.tx, (rx + rw) * offset.sx + offset.tx);
        const x2 = Math.max(rx * offset.sx + offset.tx, (rx + rw) * offset.sx + offset.tx);
        const y1 = Math.min(ry * offset.sy + offset.ty, (ry + rh) * offset.sy + offset.ty);
        const y2 = Math.max(ry * offset.sy + offset.ty, (ry + rh) * offset.sy + offset.ty);
        const bleedTol = 0.5;
        const leftBleed = x1 < -bleedTol ? Math.round(-x1 * 100) / 100 : 0;
        const topBleed = y1 < -bleedTol ? Math.round(-y1 * 100) / 100 : 0;
        const rightBleed = x2 > artboard.width + bleedTol ? Math.round((x2 - artboard.width) * 100) / 100 : 0;
        const bottomBleed = y2 > artboard.height + bleedTol ? Math.round((y2 - artboard.height) * 100) / 100 : 0;
        if (leftBleed > 0 || topBleed > 0 || rightBleed > 0 || bottomBleed > 0) {
          const bleedParts = [
            leftBleed > 0 ? `left ${leftBleed}px` : '',
            rightBleed > 0 ? `right ${rightBleed}px` : '',
            topBleed > 0 ? `top ${topBleed}px` : '',
            bottomBleed > 0 ? `bottom ${bottomBleed}px` : '',
          ].filter(Boolean);
          issues.push({
            id: nextId(),
            code: 'ARTBOARD_BLEED_CLIP_OR_RECT',
            severity: 'WARN',
            layerId: clipId ?? layerId,
            elementTag: inClipPath ? 'clipPath' : 'rect',
            ...indexProp,
            message: `${inClipPath ? `<clipPath id="${clipId || 'unnamed'}">` : `<rect>`}${layerId && !inClipPath ? ` in ${layerId}` : ''} exceeds the ${artboard.width}×${artboard.height} artboard bounds (${bleedParts.join(', ')}), which pushes the EPS-10 BoundingBox outside the artboard.`,
            autoFixable: false,
          });
        }
      }
    }

    // 6c. XML-Invalid IDs Starting With Digits
    const elId = el.getAttribute('id');
    if (elId && /^[0-9]/.test(elId.trim())) {
      issues.push({
        id: nextId(),
        code: 'INVALID_XML_ID',
        severity: 'WARN',
        layerId: layerId ?? elId,
        elementTag: tag,
        ...indexProp,
        message: `Element <${tag} id="${elId}"> starts with a digit, which is invalid XML NCName syntax for Illustrator SVG import.`,
        autoFixable: false,
      });
    }
  }

  // 6d. EPS-10 Rasterization Risk Audit (`EPS10_RASTER_RISK`, severity: WARN)
  // Adobe Illustrator's EPS-10 exporter ALWAYS rasterizes gradients with stop-opacity < 1
  // and translucent <g opacity < 1> groups wrapping gradient fills into massive 300 DPI bitmaps.
  // Only flag gradients actually referenced by at least one visible element (ignore orphan <defs>
  // since export_clean_svg prunes unused definitions automatically).
  for (const [gradId, gradEl] of gradientDefMap.entries()) {
    const usage = gradUsageById.get(gradId);
    const isReferencedByVisible = Boolean(
      (usage && usage.elementCount > 0) || referencedDefIds.has(gradId)
    );
    if (!isReferencedByVisible) continue;

    const stops = Array.from(gradEl.querySelectorAll('stop'));
    let alphaStopCount = 0;
    for (const stop of stops) {
      const stStyle = parseInlineStyle(stop.getAttribute('style'));
      const stOp = getNumericAttr(stop, 'stop-opacity', stStyle);
      const stColor = parseColorToRgba(stStyle.get('stop-color') ?? stop.getAttribute('stop-color'));
      if ((stOp !== null && stOp < 0.999) || (stColor !== null && stColor.a < 0.999)) {
        alphaStopCount++;
      }
    }
    if (alphaStopCount > 0) {
      const layerList = usage ? Array.from(usage.layers) : [];
      const elCount = usage?.elementCount ?? 0;
      const primaryLayerId = layerList[0];
      issues.push({
        id: nextId(),
        code: 'EPS10_RASTER_RISK',
        severity: 'WARN',
        layerId: primaryLayerId,
        elementTag: gradEl.tagName.toLowerCase(),
        message: `EPS-10 rasterization risk: <${gradEl.tagName} id="${gradId}"> has ${alphaStopCount} semi-transparent stop(s) (stop-opacity < 1)${layerList.length > 0 ? ` used by ${elCount} element(s) in layer(s): ${layerList.join(', ')}` : ''}. Illustrator EPS-10 rasterizes alpha gradients into 300 DPI bitmaps; bake opaque solid stops instead.`,
        autoFixable: true,
      });
    }
  }

  for (const [, stat] of translucentGradGroupStats.entries()) {
    issues.push({
      id: nextId(),
      code: 'EPS10_RASTER_RISK',
      severity: 'WARN',
      layerId: stat.layerId,
      elementTag: 'g',
      message: `EPS-10 rasterization risk: layer "${stat.layerId}" applies opacity=${stat.opacity} over ${stat.elementCount} gradient-filled element(s). Illustrator EPS-10 rasterizes translucent gradient groups into 300 DPI bitmaps; bake colors into 100% opaque gradients instead.`,
      autoFixable: true,
    });
  }

  // 7. Out-of-Bounds Geometry Check (Technical EPS-10 artboard check)
  const reportedOob = new Set<string>();
  const backdropIds = new Set<string>();
  for (const g of Array.from(svg.querySelectorAll('g[data-vm-role="backdrop"]'))) {
    const gid = g.getAttribute('id');
    if (gid) backdropIds.add(gid);
  }
  if (boundingBoxes && boundingBoxes.length > 0) {
    const margin = Math.max(artboard.width, artboard.height) * 0.02;
    for (const box of boundingBoxes) {
      if (box.width === 0 && box.height === 0) continue;
      if (
        backdropIds.has(box.layerId) ||
        /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(box.layerId)
      ) {
        continue;
      }
      const exceeds =
        box.x < -margin ||
        box.y < -margin ||
        box.x + box.width > artboard.width + margin ||
        box.y + box.height > artboard.height + margin;
      if (exceeds) {
        reportedOob.add(box.layerId);
        issues.push({
          id: nextId(),
          code: 'OUT_OF_BOUNDS_GEOMETRY',
          severity: 'WARN',
          layerId: box.layerId,
          elementTag: 'g',
          message: `Layer "${box.name}" extends outside the ${artboard.width}×${artboard.height} artboard bounds.`,
          autoFixable: false,
        });
      }
    }
  }

  if (spatialDiagnostics) {
    for (const id of spatialDiagnostics.outOfBounds) {
      if (reportedOob.has(id)) continue;
      reportedOob.add(id);
      issues.push({
        id: nextId(),
        code: 'OUT_OF_BOUNDS_GEOMETRY',
        severity: 'WARN',
        layerId: id,
        elementTag: 'g',
        message: `Layer "${id}" clips outside the ${artboard.width}×${artboard.height} artboard bounds.`,
        autoFixable: false,
      });
    }

    // Non-blocking Composition Hints (NOT EPS-10 warnings)
    for (const ov of spatialDiagnostics.overlaps) {
      if (ov.overlapPct >= 10) {
        compositionHints.push({
          id: nextHintId(),
          code: 'FOREGROUND_OVERLAP',
          layerId: ov.layerA,
          message: `Foreground layers "${ov.layerA}" and "${ov.layerB}" overlap by ${ov.overlapPct}%. Verify intentional layering.`,
        });
      }
    }

    for (const occ of spatialDiagnostics.occlusions) {
      compositionHints.push({
        id: nextHintId(),
        code: 'FOREGROUND_OCCLUSION',
        layerId: occ.upperLayer,
        message: `Upper layer "${occ.upperLayer}" covers ${occ.coveredPct}% of "${occ.lowerLayer}". Check Z-order if unintended.`,
      });
    }
  }

  // Non-blocking Structural Composition Hints & Semantic Top-Level Grouping Audit
  const topLevelManagedGroups = Array.from(svg.children).filter((child) => {
    if (child.tagName.toLowerCase() !== 'g') return false;
    const id = child.getAttribute('id') || '';
    return Boolean(id && !id.startsWith('__VM_') && child.getAttribute('data-vm-internal') !== 'true');
  });

  // 8. Loose Root-Level Shadow_* or Ungrouped Overlapping Prop Fragments (`LOOSE_ROOT_FRAGMENT`)
  const topLevelLeafIds = new Set<string>();
  const looseShadowRe = /^(?:Shadow|CastShadow|ContactShadow)(?:_|$)|(?:_Shadow|_CastShadow|_ContactShadow)$/i;
  for (const grp of topLevelManagedGroups) {
    const gid = grp.getAttribute('id')?.trim() || '';
    const hasChildManagedGroup = Array.from(grp.children).some(
      (c) => c.tagName.toLowerCase() === 'g' && Boolean(c.getAttribute('id')?.trim())
    );
    if (!hasChildManagedGroup && gid) {
      topLevelLeafIds.add(gid);
    }
    if (gid && looseShadowRe.test(gid)) {
      issues.push({
        id: nextId(),
        code: 'LOOSE_ROOT_FRAGMENT',
        severity: 'WARN',
        layerId: gid,
        elementTag: 'g',
        message: `Loose root-level shadow layer "${gid}". Nest prop shadows inside their parent semantic object <g> group (via parentId or group_layers).`,
        autoFixable: false,
      });
    }
  }

  if (spatialDiagnostics) {
    const flaggedOverlapPairs = new Set<string>();
    const extractPropStem = (id: string): string => {
      const cleaned = id.replace(/^(?:Prop|Obj|Item|FG|Hero)_/i, '');
      const firstPart = cleaned.split('_')[0] || '';
      return firstPart.length >= 3 ? firstPart.toLowerCase() : '';
    };
    for (const ov of spatialDiagnostics.overlaps) {
      if (!topLevelLeafIds.has(ov.layerA) || !topLevelLeafIds.has(ov.layerB)) continue;
      const stemA = extractPropStem(ov.layerA);
      const stemB = extractPropStem(ov.layerB);
      const sharesStem = Boolean(stemA && stemA === stemB);
      if (ov.overlapPct >= 45 || (sharesStem && ov.overlapPct >= 10)) {
        const pairKey = [ov.layerA, ov.layerB].sort().join('::');
        if (flaggedOverlapPairs.has(pairKey)) continue;
        flaggedOverlapPairs.add(pairKey);
        issues.push({
          id: nextId(),
          code: 'LOOSE_ROOT_FRAGMENT',
          severity: 'WARN',
          layerId: ov.layerA,
          elementTag: 'g',
          message: `Ungrouped overlapping root-level prop fragments "${ov.layerA}" and "${ov.layerB}" (${ov.overlapPct}% overlap). Group related parts into one semantic top-level <g> via group_layers or parentId.`,
          autoFixable: false,
        });
      }
    }
  }

  if (drawableElementCount < 25) {
    compositionHints.push({
      id: nextHintId(),
      code: 'SPARSE_SCENE',
      message: `Scene contains ${drawableElementCount} vector elements (< 25). Consider adding shading planes, highlights, and fine details.`,
    });
  }

  if (topLevelManagedGroups.length < 3) {
    compositionHints.push({
      id: nextHintId(),
      code: 'FLAT_HIERARCHY',
      message: `Only ${topLevelManagedGroups.length} top-level semantic group(s) detected (< 3). Group independent subjects cleanly.`,
    });
  }

  const failCount = issues.filter((i) => i.severity === 'FAIL').length;
  const warnCount = issues.filter((i) => i.severity === 'WARN').length;
  const inlineInfoCount = issues.filter((i) => i.severity === 'INFO').length;
  const aggregatedInfoCount = Object.values(infoCounts).reduce<number>(
    (acc, n) => acc + (n ?? 0),
    0
  );
  const infoCount = inlineInfoCount + aggregatedInfoCount;
  const hasInfoSummary = Object.keys(infoCounts).length > 0;
  const canAutoFlatten = issues.some((i) => i.severity !== 'INFO' && i.autoFixable);

  const status: AuditReport['status'] =
    failCount > 0 ? 'FAIL' : warnCount > 0 ? 'WARN' : 'PASS';

  const summary =
    status === 'PASS'
      ? infoCount > 0
        ? `EPS-10 Ready — 0 technical blockers (${infoCount} info note${infoCount > 1 ? 's' : ''})`
        : 'EPS-10 Ready — 0 technical Illustrator hazards'
      : status === 'FAIL'
        ? `${failCount} critical blocker${failCount > 1 ? 's' : ''}${warnCount > 0 ? `, ${warnCount} warning${warnCount !== 1 ? 's' : ''}` : ''}`
        : canAutoFlatten
          ? `${warnCount} warning${warnCount !== 1 ? 's' : ''} — 1-click flatten available`
          : `${warnCount} technical warning${warnCount !== 1 ? 's' : ''} — review before export`;

  return {
    status,
    issues,
    ...(hasInfoSummary ? { infoSummary: infoCounts } : {}),
    compositionHints,
    summary,
    checkedAt: Date.now(),
    canAutoFlatten,
    hazardCount: {
      fail: failCount,
      warn: warnCount,
      info: infoCount,
    },
  };
}

export interface RemainingEps10RasterTriggers {
  transparentGradientStops: number;
  translucentGradientGroups: number;
  filters: number;
  blendModes: number;
  masks: number;
  total: number;
}

/**
 * Counts any remaining EPS-10 rasterization triggers in an SVG DOM element or SVG markup string.
 */
export function scanRemainingEps10RasterTriggers(
  svgInput: Element | string
): RemainingEps10RasterTriggers {
  const empty: RemainingEps10RasterTriggers = {
    transparentGradientStops: 0,
    translucentGradientGroups: 0,
    filters: 0,
    blendModes: 0,
    masks: 0,
    total: 0,
  };
  let svg: Element | null = null;
  if (typeof svgInput === 'string') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgInput, 'image/svg+xml');
    svg = doc.documentElement;
    if (!svg || svg.tagName.toLowerCase() !== 'svg') return empty;
  } else {
    svg = svgInput;
  }

  let transparentGradientStops = 0;
  let translucentGradientGroups = 0;
  let filters = 0;
  let blendModes = 0;
  let masks = 0;

  const isVisibleNode = (node: Element): boolean => {
    let curr: Element | null = node;
    while (curr && curr.tagName.toLowerCase() !== 'svg') {
      const csm = parseInlineStyle(curr.getAttribute('style'));
      const disp = (csm.get('display') ?? curr.getAttribute('display') ?? '').trim().toLowerCase();
      if (disp === 'none') return false;
      const vis = (csm.get('visibility') ?? curr.getAttribute('visibility') ?? '').trim().toLowerCase();
      if (vis === 'hidden' || vis === 'collapse') return false;
      const op = getNumericAttr(curr, 'opacity', csm);
      if (op !== null && op <= 0.0001) return false;
      curr = curr.parentElement;
    }
    return true;
  };

  const gradById = new Map<string, Element>();
  for (const grad of Array.from(svg.querySelectorAll('defs linearGradient, defs radialGradient'))) {
    const gid = grad.getAttribute('id')?.trim();
    if (gid) gradById.set(gid, grad);
  }

  const referencedGradIds = new Set<string>();
  const urlRx = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/i;
  for (const el of Array.from(svg.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    const sm = parseInlineStyle(el.getAttribute('style'));
    const inDefs = Boolean(el.closest('defs'));
    if (!inDefs && !isVisibleNode(el)) continue;

    if (tag === 'filter' || tag.startsWith('fe') || el.hasAttribute('filter') || sm.has('filter')) {
      if (!inDefs) filters++;
    }
    const bm = (sm.get('mix-blend-mode') ?? el.getAttribute('mix-blend-mode') ?? '').trim().toLowerCase();
    if (!inDefs && bm && bm !== 'normal' && bm !== 'screen' && bm !== 'multiply') {
      blendModes++;
    }
    if (!inDefs && el.hasAttribute('mask') && el.getAttribute('mask') !== 'none') {
      masks++;
    }
    if (!inDefs && DRAWABLE_TAGS.has(tag)) {
      const f = (sm.get('fill') ?? el.getAttribute('fill') ?? '').trim();
      const s = (sm.get('stroke') ?? el.getAttribute('stroke') ?? '').trim();
      const fMatch = f.match(urlRx);
      const sMatch = s.match(urlRx);
      const fId = fMatch?.[1]?.trim();
      const sId = sMatch?.[1]?.trim();
      if (fId && gradById.has(fId)) referencedGradIds.add(fId);
      if (sId && gradById.has(sId)) referencedGradIds.add(sId);

      const usesGrad =
        (fId ? gradById.has(fId) : false) ||
        (sId ? gradById.has(sId) : false);
      if (usesGrad) {
        let curr: Element | null = el;
        while (curr && curr.tagName.toLowerCase() !== 'svg') {
          const csm = parseInlineStyle(curr.getAttribute('style'));
          const op = getNumericAttr(curr, 'opacity', csm) ?? 1;
          const fop = getNumericAttr(curr, 'fill-opacity', csm) ?? 1;
          const sop = getNumericAttr(curr, 'stroke-opacity', csm) ?? 1;
          if (op < 0.999 || fop < 0.999 || sop < 0.999) {
            translucentGradientGroups++;
            break;
          }
          curr = curr.parentElement;
        }
      }
    }
  }

  // Follow gradient href/xlink:href chains so inherited stops are counted too
  const gradQueue = Array.from(referencedGradIds);
  while (gradQueue.length > 0) {
    const gid = gradQueue.pop()!;
    const grad = gradById.get(gid);
    if (!grad) continue;
    const hrefRaw = (grad.getAttribute('href') ?? grad.getAttribute('xlink:href') ?? '').trim();
    if (hrefRaw.startsWith('#') && hrefRaw.length > 1) {
      const targetId = hrefRaw.slice(1);
      if (gradById.has(targetId) && !referencedGradIds.has(targetId)) {
        referencedGradIds.add(targetId);
        gradQueue.push(targetId);
      }
    }
  }

  for (const gid of referencedGradIds) {
    const grad = gradById.get(gid);
    if (!grad) continue;
    for (const stop of Array.from(grad.querySelectorAll('stop'))) {
      const sm = parseInlineStyle(stop.getAttribute('style'));
      const stOp = getNumericAttr(stop, 'stop-opacity', sm);
      const stCol = parseColorToRgba(sm.get('stop-color') ?? stop.getAttribute('stop-color'));
      if ((stOp !== null && stOp < 0.999) || (stCol !== null && stCol.a < 0.999)) {
        transparentGradientStops++;
      }
    }
  }

  return {
    transparentGradientStops,
    translucentGradientGroups,
    filters,
    blendModes,
    masks,
    total: transparentGradientStops + translucentGradientGroups + filters + blendModes + masks,
  };
}

/**
 * Mathematical Opacity Flattener & Illustrator EPS-10 Cleaner.
 * Recursively computes effective inherited opacity, mathematically blends every semi-transparent
 * fill, stroke, gradient stop (including gradients inside translucent `<g opacity < 1>` groups)
 * against `canvasBgHex` into 100% solid `#RRGGBB`, removes opacity attributes and raster filters,
 * preserves clean `<g id="...">` layer hierarchy, and reports any remaining EPS-10 rasterization triggers.
 */
export function flattenSvgForIllustrator(
  svgString: string,
  canvasBgHex = '#0B0D12',
  options?: { removeFilters?: boolean; stripInternalAttrs?: boolean }
): {
  svgString: string;
  flattenedCount: number;
  removedFiltersCount: number;
  remainingRasterTriggers: RemainingEps10RasterTriggers;
} {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;

  if (!svg || svg.tagName.toLowerCase() !== 'svg') {
    return {
      svgString,
      flattenedCount: 0,
      removedFiltersCount: 0,
      remainingRasterTriggers: {
        transparentGradientStops: 0,
        translucentGradientGroups: 0,
        filters: 0,
        blendModes: 0,
        masks: 0,
        total: 0,
      },
    };
  }

  let flattenedCount = 0;
  let removedFiltersCount = 0;
  const removeFilters = options?.removeFilters ?? true;
  const stripInternal = options?.stripInternalAttrs ?? false;

  // Remove <filter> definitions if requested
  if (removeFilters) {
    const filterEls = Array.from(svg.querySelectorAll('filter'));
    for (const f of filterEls) {
      f.remove();
      removedFiltersCount++;
    }
  }

  // Index <defs> gradients so gradients used inside translucent <g opacity < 1> groups can be baked
  // with their exact inherited opacity into 100% opaque gradient clones before stripping <g opacity>.
  const gradientById = new Map<string, Element>();
  for (const grad of Array.from(svg.querySelectorAll('defs linearGradient, defs radialGradient'))) {
    const gid = grad.getAttribute('id')?.trim();
    if (gid) gradientById.set(gid, grad);
  }
  const bakedGradientCache = new Map<string, string>();
  const bakeGradientWithAlpha = (gradId: string, inheritedAlpha: number): string | null => {
    const alphaBucket = Math.round(Math.max(0, Math.min(1, inheritedAlpha)) * 100);
    const cacheKey = `${gradId}__op${alphaBucket}`;
    const cached = bakedGradientCache.get(cacheKey);
    if (cached) return cached;

    const srcGrad = gradientById.get(gradId);
    if (!srcGrad || !srcGrad.parentElement) return null;

    const bakedId = `${gradId}_epsop${alphaBucket}`;
    const clone = srcGrad.cloneNode(true) as Element;
    clone.setAttribute('id', bakedId);
    for (const stop of Array.from(clone.querySelectorAll('stop'))) {
      const stStyle = parseInlineStyle(stop.getAttribute('style'));
      const stOp = getNumericAttr(stop, 'stop-opacity', stStyle) ?? 1;
      const stRaw = stStyle.get('stop-color') ?? stop.getAttribute('stop-color') ?? '#000000';
      const parsed = parseColorToRgba(stRaw);
      if (parsed) {
        const blended = blendOverSolidHex(parsed, stOp * inheritedAlpha, canvasBgHex);
        if (stStyle.has('stop-color')) {
          stStyle.set('stop-color', blended);
        } else {
          stop.setAttribute('stop-color', blended);
        }
      }
      stop.removeAttribute('stop-opacity');
      stStyle.delete('stop-opacity');
      if (stStyle.size > 0) {
        stop.setAttribute('style', serializeInlineStyle(stStyle));
      } else {
        stop.removeAttribute('style');
      }
    }
    srcGrad.parentElement.appendChild(clone);
    gradientById.set(bakedId, clone);
    bakedGradientCache.set(cacheKey, bakedId);
    flattenedCount++;
    return bakedId;
  };

  // First flatten gradient <stop> opacity inside <defs>
  const stops = Array.from(svg.querySelectorAll('stop'));
  for (const stop of stops) {
    const styleMap = parseInlineStyle(stop.getAttribute('style'));
    const stopOp = getNumericAttr(stop, 'stop-opacity', styleMap);
    const stopColorRaw = styleMap.get('stop-color') ?? stop.getAttribute('stop-color');
    const parsed = parseColorToRgba(stopColorRaw);

    if ((stopOp !== null && stopOp < 0.999) || (parsed && parsed.a < 0.999)) {
      if (parsed) {
        const blended = blendOverSolidHex(parsed, stopOp ?? 1, canvasBgHex);
        if (styleMap.has('stop-color')) {
          styleMap.set('stop-color', blended);
        } else {
          stop.setAttribute('stop-color', blended);
        }
      }
      stop.removeAttribute('stop-opacity');
      styleMap.delete('stop-opacity');
      if (styleMap.size > 0) {
        stop.setAttribute('style', serializeInlineStyle(styleMap));
      } else {
        stop.removeAttribute('style');
      }
      flattenedCount++;
    }
  }

  interface InheritedPaintState {
    opacity: number;
    fillOp: number;
    strokeOp: number;
    /** Pre-blended solid hex (or 'none' / 'url(...)') inherited from an ancestor <g>, already flattened with ancestor opacity */
    inheritedFillHex: string | null;
    inheritedStrokeHex: string | null;
  }

  function applyPaintAttr(el: Element, styleMap: Map<string, string>, prop: 'fill' | 'stroke', value: string): void {
    if (styleMap.has(prop)) {
      styleMap.set(prop, value);
    } else {
      el.setAttribute(prop, value);
    }
  }

  function walk(el: Element, inherited: InheritedPaintState): void {
    const tag = el.tagName.toLowerCase();
    const styleMap = parseInlineStyle(el.getAttribute('style'));

    if (removeFilters && (el.hasAttribute('filter') || styleMap.has('filter'))) {
      el.removeAttribute('filter');
      styleMap.delete('filter');
      removedFiltersCount++;
    }

    const existingBlend = (styleMap.get('mix-blend-mode') ?? el.getAttribute('mix-blend-mode') ?? '')
      .trim()
      .toLowerCase();
    if (
      existingBlend &&
      existingBlend !== 'normal' &&
      existingBlend !== 'screen' &&
      existingBlend !== 'multiply'
    ) {
      el.removeAttribute('mix-blend-mode');
      styleMap.delete('mix-blend-mode');
      flattenedCount++;
    }

    if (tag === 'path' && !el.closest('defs')) {
      const d = el.getAttribute('d');
      if (!d || !d.trim()) {
        el.remove();
        flattenedCount++;
        return;
      }
    }

    if (stripInternal) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-vm-')) {
          el.removeAttribute(attr.name);
        }
      }
    }

    const ownOpacity = getNumericAttr(el, 'opacity', styleMap);
    const ownFillOp = getNumericAttr(el, 'fill-opacity', styleMap);
    const ownStrokeOp = getNumericAttr(el, 'stroke-opacity', styleMap);

    const effectiveOpacity = inherited.opacity * (ownOpacity ?? 1);
    const effectiveFillOp = inherited.fillOp * (ownFillOp ?? 1);
    const effectiveStrokeOp = inherited.strokeOp * (ownStrokeOp ?? 1);

    if (ownOpacity !== null && ownOpacity < 0.999) {
      el.removeAttribute('opacity');
      styleMap.delete('opacity');
      flattenedCount++;
    } else if (ownOpacity !== null) {
      el.removeAttribute('opacity');
      styleMap.delete('opacity');
    }

    const isDrawable = [
      'path',
      'rect',
      'circle',
      'ellipse',
      'polygon',
      'polyline',
      'line',
    ].includes(tag);

    const fillRaw = styleMap.get('fill') ?? el.getAttribute('fill');
    const strokeRaw = styleMap.get('stroke') ?? el.getAttribute('stroke');
    const fillRgba = parseColorToRgba(fillRaw);
    const strokeRgba = parseColorToRgba(strokeRaw);

    let nextInheritedFill = inherited.inheritedFillHex;
    let nextInheritedStroke = inherited.inheritedStrokeHex;
    let nextFillOp = effectiveFillOp;
    let nextStrokeOp = effectiveStrokeOp;

    if (!isDrawable) {
      // Container (<g>, etc.): flatten explicit rgba/fill-opacity/opacity on group paint attributes
      if (fillRgba) {
        const totalFillAlpha = effectiveOpacity * effectiveFillOp;
        const needsBlend = totalFillAlpha < 0.999 || fillRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(fillRgba, totalFillAlpha, canvasBgHex)
          : rgbToHex(fillRgba.r, fillRgba.g, fillRgba.b);
        if (needsBlend || (fillRaw && !/^#[0-9A-F]{6}$/.test(fillRaw.trim().toUpperCase()))) {
          applyPaintAttr(el, styleMap, 'fill', solidHex);
          if (needsBlend) flattenedCount++;
        }
        nextInheritedFill = solidHex;
        // Group fill has already absorbed effectiveFillOp; reset fillOp for children inheriting it
        nextFillOp = 1;
      } else if (fillRaw && fillRaw.trim().toLowerCase() === 'none') {
        nextInheritedFill = 'none';
      } else if (fillRaw && fillRaw.trim().toLowerCase() === 'currentcolor') {
        applyPaintAttr(el, styleMap, 'fill', '#F8FAFC');
        nextInheritedFill = '#F8FAFC';
        flattenedCount++;
      }

      if (strokeRgba) {
        const totalStrokeAlpha = effectiveOpacity * effectiveStrokeOp;
        const needsBlend = totalStrokeAlpha < 0.999 || strokeRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(strokeRgba, totalStrokeAlpha, canvasBgHex)
          : rgbToHex(strokeRgba.r, strokeRgba.g, strokeRgba.b);
        if (needsBlend || (strokeRaw && !/^#[0-9A-F]{6}$/.test(strokeRaw.trim().toUpperCase()))) {
          applyPaintAttr(el, styleMap, 'stroke', solidHex);
          if (needsBlend) flattenedCount++;
        }
        nextInheritedStroke = solidHex;
        nextStrokeOp = 1;
      } else if (strokeRaw && strokeRaw.trim().toLowerCase() === 'none') {
        nextInheritedStroke = 'none';
      } else if (strokeRaw && strokeRaw.trim().toLowerCase() === 'currentcolor') {
        applyPaintAttr(el, styleMap, 'stroke', '#F8FAFC');
        nextInheritedStroke = '#F8FAFC';
        flattenedCount++;
      }

      if (ownFillOp !== null) {
        el.removeAttribute('fill-opacity');
        styleMap.delete('fill-opacity');
        if (ownFillOp < 0.999) flattenedCount++;
      }
      if (ownStrokeOp !== null) {
        el.removeAttribute('stroke-opacity');
        styleMap.delete('stroke-opacity');
        if (ownStrokeOp < 0.999) flattenedCount++;
      }
    } else {
      // Drawable primitive (<path>, <rect>, <circle>, etc.)
      const totalFillAlpha = effectiveOpacity * effectiveFillOp;
      const fillUrlMatch = fillRaw?.trim().match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)$/i);
      if (fillUrlMatch?.[1] && totalFillAlpha < 0.999) {
        const bakedId = bakeGradientWithAlpha(fillUrlMatch[1], totalFillAlpha);
        if (bakedId) {
          applyPaintAttr(el, styleMap, 'fill', `url(#${bakedId})`);
        }
      } else if (fillRgba) {
        const needsBlend = totalFillAlpha < 0.999 || fillRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(fillRgba, totalFillAlpha, canvasBgHex)
          : rgbToHex(fillRgba.r, fillRgba.g, fillRgba.b);
        if (needsBlend || (fillRaw && !/^#[0-9A-F]{6}$/.test(fillRaw.trim().toUpperCase()))) {
          applyPaintAttr(el, styleMap, 'fill', solidHex);
          if (needsBlend) flattenedCount++;
        }
      } else if (fillRaw && fillRaw.trim().toLowerCase() === 'currentcolor') {
        el.setAttribute('fill', '#F8FAFC');
        styleMap.delete('fill');
        flattenedCount++;
      } else if (!fillRaw) {
        // Inheriting fill from ancestor <g> or SVG default black (#000000)
        if (inherited.inheritedFillHex && inherited.inheritedFillHex !== 'none') {
          // Ancestor fill was already blended with ancestor opacity; apply only own delta opacity/fill-opacity
          const ownDeltaAlpha = (ownOpacity ?? 1) * (ownFillOp ?? 1);
          if (ownDeltaAlpha < 0.999) {
            const parsedInh = parseColorToRgba(inherited.inheritedFillHex);
            if (parsedInh) {
              applyPaintAttr(el, styleMap, 'fill', blendOverSolidHex(parsedInh, ownDeltaAlpha, canvasBgHex));
              flattenedCount++;
            }
          }
        } else if (inherited.inheritedFillHex === null && totalFillAlpha < 0.999) {
          // SVG default fill is black #000000
          applyPaintAttr(
            el,
            styleMap,
            'fill',
            blendOverSolidHex({ r: 0, g: 0, b: 0, a: 1 }, totalFillAlpha, canvasBgHex)
          );
          flattenedCount++;
        }
      }

      const totalStrokeAlpha = effectiveOpacity * effectiveStrokeOp;
      const strokeUrlMatch = strokeRaw?.trim().match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)$/i);
      if (strokeUrlMatch?.[1] && totalStrokeAlpha < 0.999) {
        const bakedId = bakeGradientWithAlpha(strokeUrlMatch[1], totalStrokeAlpha);
        if (bakedId) {
          applyPaintAttr(el, styleMap, 'stroke', `url(#${bakedId})`);
        }
      } else if (strokeRgba) {
        const needsBlend = totalStrokeAlpha < 0.999 || strokeRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(strokeRgba, totalStrokeAlpha, canvasBgHex)
          : rgbToHex(strokeRgba.r, strokeRgba.g, strokeRgba.b);
        if (needsBlend || (strokeRaw && !/^#[0-9A-F]{6}$/.test(strokeRaw.trim().toUpperCase()))) {
          applyPaintAttr(el, styleMap, 'stroke', solidHex);
          if (needsBlend) flattenedCount++;
        }
      } else if (strokeRaw && strokeRaw.trim().toLowerCase() === 'currentcolor') {
        el.setAttribute('stroke', '#F8FAFC');
        styleMap.delete('stroke');
        flattenedCount++;
      } else if (!strokeRaw && inherited.inheritedStrokeHex && inherited.inheritedStrokeHex !== 'none') {
        const ownDeltaAlpha = (ownOpacity ?? 1) * (ownStrokeOp ?? 1);
        if (ownDeltaAlpha < 0.999) {
          const parsedInh = parseColorToRgba(inherited.inheritedStrokeHex);
          if (parsedInh) {
            applyPaintAttr(el, styleMap, 'stroke', blendOverSolidHex(parsedInh, ownDeltaAlpha, canvasBgHex));
            flattenedCount++;
          }
        }
      }

      if (ownFillOp !== null) {
        el.removeAttribute('fill-opacity');
        styleMap.delete('fill-opacity');
        if (ownFillOp < 0.999) flattenedCount++;
      }
      if (ownStrokeOp !== null) {
        el.removeAttribute('stroke-opacity');
        styleMap.delete('stroke-opacity');
        if (ownStrokeOp < 0.999) flattenedCount++;
      }
    }

    if (styleMap.size > 0) {
      el.setAttribute('style', serializeInlineStyle(styleMap));
    } else if (el.hasAttribute('style')) {
      el.removeAttribute('style');
    }

    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== 'defs') {
        walk(child, {
          opacity: effectiveOpacity,
          fillOp: nextFillOp,
          strokeOp: nextStrokeOp,
          inheritedFillHex: nextInheritedFill,
          inheritedStrokeHex: nextInheritedStroke,
        });
      }
    }
  }

  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() !== 'defs') {
      walk(child, {
        opacity: 1,
        fillOp: 1,
        strokeOp: 1,
        inheritedFillHex: null,
        inheritedStrokeHex: null,
      });
    }
  }

  // Prune any unused gradients left in <defs>
  pruneOrphanedGradientsInSvg(svg);

  const remainingRasterTriggers = scanRemainingEps10RasterTriggers(svg);

  const serializer = new XMLSerializer();
  return {
    svgString: serializer.serializeToString(svg),
    flattenedCount,
    removedFiltersCount,
    remainingRasterTriggers,
  };
}
