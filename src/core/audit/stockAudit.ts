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
} from '../types.js';
import {
  computeEllipticalArcBounds,
  getElementWorldMatrix2D,
  type Matrix2D,
  mulMatrix2D,
  parseSvgPathCommands,
  parseSvgTransformToMatrix2D,
  transformLocalBoundsByMatrix2D,
} from '../document/svgPathTokens.js';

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

function resolveEffectiveStroke(el: Element): string {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const styleMap = parseInlineStyle(curr.getAttribute('style'));
    const raw = styleMap.get('stroke') ?? curr.getAttribute('stroke');
    if (raw !== null && raw !== undefined && raw.trim() !== '' && raw.trim().toLowerCase() !== 'inherit') {
      return raw.trim();
    }
    curr = curr.parentElement;
  }
  const svgRoot = el.ownerDocument?.documentElement;
  if (svgRoot) {
    const styleMap = parseInlineStyle(svgRoot.getAttribute('style'));
    const raw = styleMap.get('stroke') ?? svgRoot.getAttribute('stroke');
    if (raw !== null && raw !== undefined && raw.trim() !== '') {
      return raw.trim();
    }
  }
  return 'none';
}

function resolveEffectiveStrokeWidth(el: Element): number {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const styleMap = parseInlineStyle(curr.getAttribute('style'));
    const raw = styleMap.get('stroke-width') ?? curr.getAttribute('stroke-width');
    if (raw !== null && raw !== undefined && raw.trim() !== '' && raw.trim().toLowerCase() !== 'inherit') {
      const n = Number.parseFloat(raw.trim());
      if (Number.isFinite(n)) return n;
    }
    curr = curr.parentElement;
  }
  return 1;
}

function isStraySinglePointPathData(d: string): boolean {
  const cmds = parseSvgPathCommands(d);
  if (cmds.length === 0) return true;
  let hasDrawSegment = false;
  for (const cmd of cmds) {
    const upper = cmd.upper;
    if (upper === 'Z') continue;
    if (upper === 'M') {
      // Subsequent coordinate pairs after the initial M/m pair are implicit L/l segments
      if (cmd.args.length > 2) {
        hasDrawSegment = true;
        break;
      }
      continue;
    }
    if (cmd.args.length > 0) {
      hasDrawSegment = true;
      break;
    }
  }
  return !hasDrawSegment;
}

function isOpenPolylinePoints(rawPoints: string | null): boolean {
  if (!rawPoints) return false;
  const nums = rawPoints.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!nums || nums.length < 4) return false;
  const x0 = Number.parseFloat(nums[0]);
  const y0 = Number.parseFloat(nums[1]);
  const lastPairIdx = nums.length - (nums.length % 2 === 0 ? 2 : 3);
  if (lastPairIdx < 2) return false;
  const xEnd = Number.parseFloat(nums[lastPairIdx]);
  const yEnd = Number.parseFloat(nums[lastPairIdx + 1]);
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(xEnd) || !Number.isFinite(yEnd)) {
    return false;
  }
  return Math.hypot(xEnd - x0, yEnd - y0) > 0.5;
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

interface SimpleRectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const CLIP_DRAWABLE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

function parseInlineStyleMapSimple(styleAttr: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!styleAttr) return map;
  for (const part of styleAttr.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) map.set(key, val);
  }
  return map;
}

function isNodeVisibleSimple(el: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (curr.tagName.toLowerCase() === 'svg') break;
    const style = parseInlineStyleMapSimple(curr.getAttribute('style'));
    const display = (style.get('display') ?? curr.getAttribute('display') ?? '').trim().toLowerCase();
    const visibility = (style.get('visibility') ?? curr.getAttribute('visibility') ?? '').trim().toLowerCase();
    if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') {
      return false;
    }
    curr = curr.parentElement;
  }
  return true;
}

function extractClipPathIdFromElement(el: Element): string | null {
  const styleMap = parseInlineStyleMapSimple(el.getAttribute('style'));
  const raw = (styleMap.get('clip-path') ?? el.getAttribute('clip-path') ?? '').trim();
  if (!raw || raw.toLowerCase() === 'none') return null;
  const match = raw.match(/url\(\s*['"]?#([^)'"]+)['"]?\s*\)/i);
  return match ? match[1].trim() : null;
}

function estimateSvgPathLocalBounds(
  d: string
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const commands = parseSvgPathCommands(d);
  if (commands.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const addPt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;

  for (const { upper, rel, args } of commands) {
    if (upper === 'Z') {
      cx = startX;
      cy = startY;
      continue;
    }
    if (upper === 'M' || upper === 'L' || upper === 'T') {
      const [x, y] = args;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      if (upper === 'M') {
        startX = cx;
        startY = cy;
      }
      addPt(cx, cy);
    } else if (upper === 'H') {
      cx = rel ? cx + args[0] : args[0];
      addPt(cx, cy);
    } else if (upper === 'V') {
      cy = rel ? cy + args[0] : args[0];
      addPt(cx, cy);
    } else if (upper === 'C') {
      const [x1, y1, x2, y2, x, y] = args;
      addPt(rel ? cx + x1 : x1, rel ? cy + y1 : y1);
      addPt(rel ? cx + x2 : x2, rel ? cy + y2 : y2);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      addPt(cx, cy);
    } else if (upper === 'S' || upper === 'Q') {
      const [x1, y1, x, y] = args;
      addPt(rel ? cx + x1 : x1, rel ? cy + y1 : y1);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      addPt(cx, cy);
    } else if (upper === 'A') {
      const [rx, ry, rot, largeArcFlag, sweepFlag, x, y] = args;
      const nx = rel ? cx + x : x;
      const ny = rel ? cy + y : y;
      const arcBounds = computeEllipticalArcBounds(
        cx,
        cy,
        rx,
        ry,
        rot,
        largeArcFlag,
        sweepFlag,
        nx,
        ny
      );
      addPt(arcBounds.minX, arcBounds.minY);
      addPt(arcBounds.maxX, arcBounds.maxY);
      cx = nx;
      cy = ny;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { minX, minY, maxX, maxY };
}

function estimatePrimitiveLocalBounds(
  node: Element
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const t = node.tagName.toLowerCase();
  if (t === 'rect') {
    const x = Number.parseFloat(node.getAttribute('x') ?? '0') || 0;
    const y = Number.parseFloat(node.getAttribute('y') ?? '0') || 0;
    const w = Number.parseFloat(node.getAttribute('width') ?? '0') || 0;
    const h = Number.parseFloat(node.getAttribute('height') ?? '0') || 0;
    if (w > 0 && h > 0) return { minX: x, minY: y, maxX: x + w, maxY: y + h };
  } else if (t === 'circle') {
    const cx = Number.parseFloat(node.getAttribute('cx') ?? '0') || 0;
    const cy = Number.parseFloat(node.getAttribute('cy') ?? '0') || 0;
    const r = Number.parseFloat(node.getAttribute('r') ?? '0') || 0;
    if (r > 0) return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
  } else if (t === 'ellipse') {
    const cx = Number.parseFloat(node.getAttribute('cx') ?? '0') || 0;
    const cy = Number.parseFloat(node.getAttribute('cy') ?? '0') || 0;
    const rx = Number.parseFloat(node.getAttribute('rx') ?? '0') || 0;
    const ry = Number.parseFloat(node.getAttribute('ry') ?? '0') || 0;
    if (rx > 0 && ry > 0) return { minX: cx - rx, minY: cy - ry, maxX: cx + rx, maxY: cy + ry };
  } else if (t === 'polygon' || t === 'polyline') {
    const pts = (node.getAttribute('points') || '').match(/[-+]?(?:\d+\.?\d*|\.\d+)/g);
    if (pts && pts.length >= 4) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < pts.length; i += 2) {
        const px = Number.parseFloat(pts[i]);
        const py = Number.parseFloat(pts[i + 1]);
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      if (Number.isFinite(minX)) return { minX, minY, maxX, maxY };
    }
  } else if (t === 'line') {
    const x1 = Number.parseFloat(node.getAttribute('x1') ?? '0') || 0;
    const y1 = Number.parseFloat(node.getAttribute('y1') ?? '0') || 0;
    const x2 = Number.parseFloat(node.getAttribute('x2') ?? '0') || 0;
    const y2 = Number.parseFloat(node.getAttribute('y2') ?? '0') || 0;
    return { minX: Math.min(x1, x2), minY: Math.min(y1, y2), maxX: Math.max(x1, x2), maxY: Math.max(y1, y2) };
  } else if (t === 'path') {
    const d = node.getAttribute('d') || '';
    return estimateSvgPathLocalBounds(d);
  }
  return null;
}

function intersectRectBounds(a: SimpleRectBounds, b: SimpleRectBounds): SimpleRectBounds | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function computeClipPathLocalRect(
  clipPathEl: Element
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const units = (clipPathEl.getAttribute('clipPathUnits') || '').trim();
  if (units === 'objectBoundingBox') return null;

  const clipMat = parseSvgTransformToMatrix2D(clipPathEl.getAttribute('transform'));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const child of Array.from(clipPathEl.querySelectorAll('*'))) {
    if (!CLIP_DRAWABLE_TAGS.has(child.tagName.toLowerCase())) continue;
    const lb = estimatePrimitiveLocalBounds(child);
    if (!lb) continue;
    const childMat = mulMatrix2D(clipMat, parseSvgTransformToMatrix2D(child.getAttribute('transform')));
    const tb = transformLocalBoundsByMatrix2D(lb, childMat);
    if (tb.minX < minX) minX = tb.minX;
    if (tb.maxX > maxX) maxX = tb.maxX;
    if (tb.minY < minY) minY = tb.minY;
    if (tb.maxY > maxY) maxY = tb.maxY;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { minX, minY, maxX, maxY };
}

function buildClipPathBoundsLookup(
  svg: Element
): Map<string, { minX: number; minY: number; maxX: number; maxY: number }> {
  const map = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
  for (const cp of Array.from(svg.querySelectorAll('clipPath'))) {
    const id = (cp.getAttribute('id') || '').trim();
    if (!id) continue;
    const b = computeClipPathLocalRect(cp);
    if (b) map.set(id, b);
  }
  return map;
}

function applyActiveClipPathsToLeafBox(
  leaf: Element,
  leafBox: SimpleRectBounds,
  clipLookup: Map<string, { minX: number; minY: number; maxX: number; maxY: number }>
): SimpleRectBounds | null {
  let clipped: SimpleRectBounds | null = leafBox;
  let curr: Element | null = leaf;
  while (curr && curr.tagName.toLowerCase() !== 'svg' && clipped) {
    const cid = extractClipPathIdFromElement(curr);
    if (cid) {
      const cpLocal = clipLookup.get(cid);
      if (cpLocal) {
        const mat = getElementWorldMatrix2D(curr);
        const tb = transformLocalBoundsByMatrix2D(cpLocal, mat);
        const cpWorld: SimpleRectBounds = {
          x: tb.minX,
          y: tb.minY,
          width: Math.max(0, tb.maxX - tb.minX),
          height: Math.max(0, tb.maxY - tb.minY),
        };
        clipped = intersectRectBounds(clipped, cpWorld);
      }
    }
    curr = curr.parentElement;
  }
  return clipped;
}

/**
 * Computes the world-space bounding box of an SVG element or `<g>` layer while intersecting
 * every visible drawable leaf with all active `<clipPath>` regions on that leaf and its ancestors.
 */
export function computeClipAwareElementWorldBBox(
  svg: Element,
  targetEl: Element,
  precomputedClipLookup?: Map<string, { minX: number; minY: number; maxX: number; maxY: number }>
): SimpleRectBounds | null {
  if (!isNodeVisibleSimple(targetEl)) return null;
  const clipLookup = precomputedClipLookup ?? buildClipPathBoundsLookup(svg);

  const leaves: Element[] = [];
  if (CLIP_DRAWABLE_TAGS.has(targetEl.tagName.toLowerCase())) {
    leaves.push(targetEl);
  } else {
    for (const desc of Array.from(targetEl.querySelectorAll('*'))) {
      if (desc.closest('defs')) continue;
      if (!CLIP_DRAWABLE_TAGS.has(desc.tagName.toLowerCase())) continue;
      if (!isNodeVisibleSimple(desc)) continue;
      leaves.push(desc);
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const leaf of leaves) {
    const local = estimatePrimitiveLocalBounds(leaf);
    if (!local) continue;
    const mat = getElementWorldMatrix2D(leaf);
    const tb = transformLocalBoundsByMatrix2D(local, mat);
    const rawLeafBox: SimpleRectBounds = {
      x: tb.minX,
      y: tb.minY,
      width: Math.max(0, tb.maxX - tb.minX),
      height: Math.max(0, tb.maxY - tb.minY),
    };
    const clipped = applyActiveClipPathsToLeafBox(leaf, rawLeafBox, clipLookup);
    if (!clipped) continue;
    if (clipped.x < minX) minX = clipped.x;
    if (clipped.y < minY) minY = clipped.y;
    if (clipped.x + clipped.width > maxX) maxX = clipped.x + clipped.width;
    if (clipped.y + clipped.height > maxY) maxY = clipped.y + clipped.height;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function getInheritedSvgStyleProp(el: Element, prop: string): string {
  let curr: Element | null = el;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    const style = curr.getAttribute('style');
    if (style) {
      const m = style.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'));
      if (m && m[1].trim()) return m[1].trim();
    }
    const attr = curr.getAttribute(prop);
    if (attr !== null && attr.trim() !== '') return attr.trim();
    curr = curr.parentElement;
  }
  return '';
}

function computeLeafWorldStrokeHalfPadding(leaf: Element, mat: Matrix2D): number {
  const stroke = getInheritedSvgStyleProp(leaf, 'stroke').toLowerCase();
  if (!stroke || stroke === 'none' || stroke === 'transparent') return 0;
  const strokeOpacityRaw = getInheritedSvgStyleProp(leaf, 'stroke-opacity');
  if (strokeOpacityRaw) {
    const op = Number.parseFloat(strokeOpacityRaw);
    if (Number.isFinite(op) && op <= 0) return 0;
  }
  const swRaw = getInheritedSvgStyleProp(leaf, 'stroke-width');
  const sw = swRaw ? Number.parseFloat(swRaw) : 1;
  if (!Number.isFinite(sw) || sw <= 0) return 0;
  const scaleX = Math.hypot(mat[0], mat[1]);
  const scaleY = Math.hypot(mat[2], mat[3]);
  const maxScale = Math.max(scaleX, scaleY, 0.0001);
  return (sw / 2) * maxScale;
}

/**
 * Fast 0ms analytical scanner returning every top-level layer (and orphan root drawable) whose
 * visible geometry — factoring in `stroke-width / 2` world padding and active `<clipPath>` masks —
 * extends past `[0, 0, artboard.width, artboard.height]`.
 */
export function scanDocumentOutOfBoundsLayers(
  svgOrMarkup: Element | string,
  artboard: { width: number; height: number },
  options?: { tolerancePx?: number; includeStrokePadding?: boolean }
): { outOfBoundsCount: number; outOfBoundsLayers: string[] } {
  let svg: Element | null = null;
  if (typeof svgOrMarkup === 'string') {
    try {
      const parsed = new DOMParser().parseFromString(svgOrMarkup, 'image/svg+xml');
      svg = parsed.querySelector('svg');
    } catch {
      return { outOfBoundsCount: 0, outOfBoundsLayers: [] };
    }
  } else {
    svg = svgOrMarkup;
  }
  if (!svg) return { outOfBoundsCount: 0, outOfBoundsLayers: [] };

  const tol = options?.tolerancePx ?? 0.5;
  const includeStroke = options?.includeStrokePadding !== false;
  const clipLookup = buildClipPathBoundsLookup(svg);
  const overflowing: string[] = [];
  const seen = new Set<string>();

  const leafOverflows = (leaf: Element): boolean => {
    const local = estimatePrimitiveLocalBounds(leaf);
    if (!local) return false;
    const mat = getElementWorldMatrix2D(leaf);
    const tb = transformLocalBoundsByMatrix2D(local, mat);
    const pad = includeStroke ? computeLeafWorldStrokeHalfPadding(leaf, mat) : 0;
    const rawLeafBox: SimpleRectBounds = {
      x: tb.minX - pad,
      y: tb.minY - pad,
      width: Math.max(0, tb.maxX - tb.minX + pad * 2),
      height: Math.max(0, tb.maxY - tb.minY + pad * 2),
    };
    const clipped = applyActiveClipPathsToLeafBox(leaf, rawLeafBox, clipLookup);
    if (!clipped) return false;
    return (
      clipped.x < -tol ||
      clipped.y < -tol ||
      clipped.x + clipped.width > artboard.width + tol ||
      clipped.y + clipped.height > artboard.height + tol
    );
  };

  for (const child of Array.from(svg.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'defs' || tag === 'title' || tag === 'desc' || tag === 'metadata' || tag === 'style') {
      continue;
    }
    if (!isNodeVisibleSimple(child)) continue;

    if (tag === 'g') {
      const layerId = (child.getAttribute('id') || child.getAttribute('data-name') || 'unnamed_group').trim();
      const leaves = Array.from(child.querySelectorAll('*')).filter(
        (el) => !el.closest('defs') && CLIP_DRAWABLE_TAGS.has(el.tagName.toLowerCase()) && isNodeVisibleSimple(el)
      );
      if (leaves.some(leafOverflows) && !seen.has(layerId)) {
        seen.add(layerId);
        overflowing.push(layerId);
      }
    } else if (CLIP_DRAWABLE_TAGS.has(tag)) {
      const leafId = (child.getAttribute('id') || `root_${tag}`).trim();
      if (leafOverflows(child) && !seen.has(leafId)) {
        seen.add(leafId);
        overflowing.push(leafId);
      }
    }
  }

  return {
    outOfBoundsCount: overflowing.length,
    outOfBoundsLayers: overflowing,
  };
}

/**
 * Reconciles a measured LayerBoundingBox against any active `<clipPath>` on the target layer,
 * its ancestors, or its descendants. Returns `fallbackBox` unchanged if no clip-path applies.
 */
export function resolveClipAwareLayerBox(
  svg: Element,
  layerId: string,
  fallbackBox: LayerBoundingBox,
  precomputedClipLookup?: Map<string, { minX: number; minY: number; maxX: number; maxY: number }>
): LayerBoundingBox {
  let targetEl: Element | null = null;
  for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
    if (g.closest('defs')) continue;
    if ((g.getAttribute('id') || '').trim() === layerId) {
      targetEl = g;
      break;
    }
  }
  if (!targetEl) return fallbackBox;

  const clipLookup = precomputedClipLookup ?? buildClipPathBoundsLookup(svg);
  if (clipLookup.size === 0) return fallbackBox;

  // Quick check: does targetEl, any ancestor, or any descendant carry a clip-path?
  let hasAnyClip = false;
  let anc: Element | null = targetEl;
  while (anc && anc.tagName.toLowerCase() !== 'svg') {
    if (extractClipPathIdFromElement(anc)) {
      hasAnyClip = true;
      break;
    }
    anc = anc.parentElement;
  }
  if (!hasAnyClip) {
    for (const desc of Array.from(targetEl.querySelectorAll('*'))) {
      if (desc.closest('defs')) continue;
      if (extractClipPathIdFromElement(desc)) {
        hasAnyClip = true;
        break;
      }
    }
  }
  if (!hasAnyClip) return fallbackBox;

  const clipped = computeClipAwareElementWorldBBox(svg, targetEl, clipLookup);
  if (!clipped) {
    return {
      ...fallbackBox,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      outOfBounds: false,
    };
  }

  return {
    ...fallbackBox,
    x: Math.round(clipped.x),
    y: Math.round(clipped.y),
    width: Math.round(clipped.width),
    height: Math.round(clipped.height),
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
const PATTERN_TOKEN_RE = /\b(?:seamless|pattern|tileable|repeat[\s_-]?tile)\b/i;

function matchesPatternName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const normalized = raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
  return normalized.length > 0 && PATTERN_TOKEN_RE.test(normalized);
}

/**
 * Deterministic detector for seamless/edge-bleeding pattern documents.
 * Returns true when `<svg>` or a root `<g>` is explicitly tagged with `data-vm-pattern="true"` /
 * `data-pattern="true"` / `data-vm-role="pattern"`, OR when the document/tab name or a top-level
 * `<g>` id/name identifies the artwork as a seamless/tileable pattern.
 */
export function isPatternSvgDocument(svgOrMarkup: Element | string, documentName?: string): boolean {
  let svg: Element | null = null;
  if (typeof svgOrMarkup === 'string') {
    try {
      const parsed = new DOMParser().parseFromString(svgOrMarkup, 'image/svg+xml');
      svg = parsed.querySelector('svg');
    } catch {
      svg = null;
    }
  } else {
    svg = svgOrMarkup;
  }
  if (!svg) {
    return matchesPatternName(documentName);
  }
  const rootFlag = (
    svg.getAttribute('data-vm-pattern') ??
    svg.getAttribute('data-pattern') ??
    ''
  )
    .trim()
    .toLowerCase();
  if (rootFlag === 'false' || rootFlag === '0' || rootFlag === 'no') {
    return false;
  }
  if (rootFlag === 'true' || rootFlag === '1' || rootFlag === 'yes') {
    return true;
  }
  if (matchesPatternName(documentName)) {
    return true;
  }
  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() !== 'g') continue;
    const gFlag = (
      child.getAttribute('data-vm-pattern') ??
      child.getAttribute('data-pattern') ??
      ''
    )
      .trim()
      .toLowerCase();
    const gRole = (child.getAttribute('data-vm-role') ?? '').trim().toLowerCase();
    if (gFlag === 'true' || gFlag === '1' || gFlag === 'yes' || gRole === 'pattern') {
      return true;
    }
    if (matchesPatternName(child.getAttribute('id')) || matchesPatternName(child.getAttribute('data-name'))) {
      return true;
    }
  }
  return false;
}

export interface StockAuditOptions {
  documentName?: string;
  isPattern?: boolean;
}

export function runStockAudit(
  svgString: string,
  artboard: { width: number; height: number },
  boundingBoxes?: LayerBoundingBox[],
  spatialDiagnostics?: SpatialDiagnostics,
  options?: StockAuditOptions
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

  const isPatternDoc = options?.isPattern === true || isPatternSvgDocument(svg, options?.documentName);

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

  // Full 2D affine world transforms are evaluated via getElementWorldMatrix2D.

  const parseGradientCoordVal = (
    raw: string | null,
    fallbackPct = 50
  ): { value: number; isPercent: boolean } => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return { value: fallbackPct, isPercent: true };
    if (trimmed.endsWith('%')) {
      const n = Number.parseFloat(trimmed.slice(0, -1));
      return { value: Number.isFinite(n) ? n : fallbackPct, isPercent: true };
    }
    const n = Number.parseFloat(trimmed);
    return { value: Number.isFinite(n) ? n : fallbackPct, isPercent: false };
  };

  const bboxByLayerId = new Map<string, LayerBoundingBox>();
  if (boundingBoxes) {
    for (const b of boundingBoxes) {
      bboxByLayerId.set(b.layerId, b);
    }
  }

  const clipPathBoundsLookup = buildClipPathBoundsLookup(svg);

  const estimateElementWorldBBox = (
    node: Element
  ): { x: number; y: number; width: number; height: number } | null => {
    const clipped = computeClipAwareElementWorldBBox(svg, node, clipPathBoundsLookup);
    if (clipped) return clipped;
    const t = node.tagName.toLowerCase();
    if (t === 'g') {
      const nid = node.getAttribute('id')?.trim();
      if (nid && bboxByLayerId.has(nid)) {
        const b = resolveClipAwareLayerBox(svg, nid, bboxByLayerId.get(nid)!, clipPathBoundsLookup);
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    }
    return null;
  };

  const artboardArea = Math.max(1, artboard.width * artboard.height);
  const flaggedGiantBlendElements = new Set<Element>();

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

    // 2b. <use> / <symbol> references & <pattern> paint servers (STRICTLY BANNED for EPS-10 & stock buyers)
    if (tag === 'use' || tag === 'symbol') {
      issues.push({
        id: nextId(),
        code: 'SVG_USE_OR_SYMBOL',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Banned <${tag}> element found${layerId ? ` in ${layerId}` : ''}. Expand all symbols/<use> instances into plain inline vector paths before commercial EPS-10 export.`,
        autoFixable: false,
      });
    }

    if (tag === 'pattern') {
      const patId = (el.getAttribute('id') || '').trim();
      issues.push({
        id: nextId(),
        code: 'SVG_PATTERN_PAINT',
        severity: 'FAIL',
        layerId,
        elementTag: 'pattern',
        ...indexProp,
        message: `Banned SVG <pattern${patId ? ` id="${patId}"` : ''}> paint server found. Pattern swatches can rasterize or break in Illustrator EPS-10 — expand repeated motifs into plain vector paths.`,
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

    // 3b. CSS mix-blend-mode & legacy *_Screen/*_Multiply blend markers (STRICTLY BANNED for 100% Opaque EPS-10)
    const blendMode = (styleMap.get('mix-blend-mode') ?? el.getAttribute('mix-blend-mode') ?? '')
      .trim()
      .toLowerCase();
    const rawElId = (el.getAttribute('id') || '').trim();
    const hasLegacyBlendSuffix =
      !el.closest('defs') &&
      Boolean(rawElId) &&
      (/(?:^|_)Screen(?:$|_)/i.test(rawElId) || /(?:^|_)Multiply(?:$|_)/i.test(rawElId));

    if (!el.closest('defs') && isElementVisible(el) && blendMode && blendMode !== 'normal') {
      issues.push({
        id: nextId(),
        code: 'BLEND_MODE_EFFECT',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Banned mix-blend-mode="${blendMode}" on <${tag}>${layerId ? ` in ${layerId}` : ''}. Live blend modes trigger EPS-10 transparency flattening and layer corruption — replace with 100% opaque pre-blended colors or opaque gradients matched to the local backdrop.`,
        autoFixable: true,
      });
    } else if (hasLegacyBlendSuffix && isElementVisible(el)) {
      issues.push({
        id: nextId(),
        code: 'BLEND_MODE_EFFECT',
        severity: 'FAIL',
        layerId: layerId ?? rawElId,
        elementTag: tag,
        ...indexProp,
        message: `Legacy blend marker ID "${rawElId}" on <${tag}>. Remove *_Screen/*_Multiply blend naming and convert lighting/shadows to 100% opaque EPS-10 colors or gradients.`,
        autoFixable: false,
      });
    }

    // 3c. Duplicate Nested Blend Mode (`DUPLICATE_NESTED_BLEND_MODE`), Isolated Stacking Context (`BLEND_MODE_ISOLATED_CONTEXT`) & Giant Blend Overlay (`GIANT_BLEND_OVERLAY`)
    if (!el.closest('defs') && blendMode && blendMode !== 'normal' && isElementVisible(el)) {
      let duplicateParentId: string | null = null;
      let ancestorHasScreenOrMultiply = false;
      let isolatingAncestor: { tag: string; id: string; reasons: string[] } | null = null;
      let anc: Element | null = el.parentElement;
      while (anc && anc.tagName.toLowerCase() !== 'svg') {
        const aStyle = parseInlineStyle(anc.getAttribute('style'));
        const aBlend = (aStyle.get('mix-blend-mode') ?? anc.getAttribute('mix-blend-mode') ?? '')
          .trim()
          .toLowerCase();
        if (aBlend === blendMode && !duplicateParentId) {
          duplicateParentId = anc.getAttribute('id')?.trim() || anc.tagName.toLowerCase();
        }
        if (aBlend === 'screen' || aBlend === 'multiply') {
          ancestorHasScreenOrMultiply = true;
        }

        if ((blendMode === 'screen' || blendMode === 'multiply') && !isolatingAncestor) {
          const reasons: string[] = [];
          const aClip = (aStyle.get('clip-path') ?? anc.getAttribute('clip-path') ?? '').trim();
          if (aClip && aClip.toLowerCase() !== 'none') reasons.push(`clip-path="${aClip}"`);
          const aMask = (aStyle.get('mask') ?? anc.getAttribute('mask') ?? '').trim();
          if (aMask && aMask.toLowerCase() !== 'none') reasons.push(`mask="${aMask}"`);
          const aFilter = (aStyle.get('filter') ?? anc.getAttribute('filter') ?? '').trim();
          if (aFilter && aFilter.toLowerCase() !== 'none') reasons.push(`filter="${aFilter}"`);
          const aOp = getNumericAttr(anc, 'opacity', aStyle);
          if (aOp !== null && aOp < 0.999) reasons.push(`opacity="${aOp}"`);
          const aIso = (aStyle.get('isolation') ?? anc.getAttribute('isolation') ?? '').trim().toLowerCase();
          if (aIso === 'isolate') reasons.push('isolation: isolate');
          if (reasons.length > 0) {
            isolatingAncestor = {
              tag: anc.tagName.toLowerCase(),
              id: anc.getAttribute('id')?.trim() || '',
              reasons,
            };
          }
        }
        anc = anc.parentElement;
      }

      if (duplicateParentId) {
        issues.push({
          id: nextId(),
          code: 'DUPLICATE_NESTED_BLEND_MODE',
          severity: 'WARN',
          layerId,
          elementTag: tag,
          ...indexProp,
          message: `Duplicate nested mix-blend-mode="${blendMode}" on <${tag}>${layerId ? ` in ${layerId}` : ''} inside ancestor "${duplicateParentId}" which already applies "${blendMode}". Remove all mix-blend-mode attributes and bake opaque colors.`,
          autoFixable: true,
        });
      }

      if (isolatingAncestor) {
        const elId = el.getAttribute('id')?.trim() || '';
        const outerStopLabel = blendMode === 'screen' ? '#000000 black' : '#FFFFFF white';
        issues.push({
          id: nextId(),
          code: 'BLEND_MODE_ISOLATED_CONTEXT',
          severity: 'WARN',
          layerId: layerId ?? (elId || undefined),
          elementTag: tag,
          ...indexProp,
          message: `Isolated stacking context blocks mix-blend-mode="${blendMode}" on <${tag}>${elId ? ` "${elId}"` : ''}${layerId && layerId !== elId ? ` in "${layerId}"` : ''}: ancestor <${isolatingAncestor.tag}>${isolatingAncestor.id ? ` "${isolatingAncestor.id}"` : ''} has ${isolatingAncestor.reasons.join(', ')}, trapping ${outerStopLabel} outer gradient stops as opaque shapes. Replace with 100% opaque pre-blended fills/gradients.`,
          autoFixable: false,
        });
      }

      if (
        (blendMode === 'screen' || blendMode === 'multiply') &&
        !ancestorHasScreenOrMultiply &&
        !flaggedGiantBlendElements.has(el)
      ) {
        const bbox = estimateElementWorldBBox(el);
        if (bbox && bbox.width > 0 && bbox.height > 0) {
          const coverageRatio = (bbox.width * bbox.height) / artboardArea;
          if (coverageRatio > 0.25) {
            flaggedGiantBlendElements.add(el);
            const coveragePct = Math.round(coverageRatio * 100);
            const elLabel = el.getAttribute('id')?.trim() || layerId || tag;
            issues.push({
              id: nextId(),
              code: 'GIANT_BLEND_OVERLAY',
              severity: 'WARN',
              layerId: layerId ?? el.getAttribute('id')?.trim(),
              elementTag: tag,
              ...indexProp,
              message: `Giant mix-blend-mode="${blendMode}" overlay on <${tag}> "${elLabel}" covers ${coveragePct}% of the artboard (> 25% limit). Bake large sky/sun glows directly into opaque gradients instead.`,
              autoFixable: false,
            });
          }
        }
      }
    }

    // 4. Live Transparency (STRICTLY BANNED — Blocking FAIL for 100% Opaque EPS-10)
    // Gradient <stop> alpha inside <defs> is reported per referenced gradient in step 6d as FAIL.
    const op = getNumericAttr(el, 'opacity', styleMap);
    const fillOp = getNumericAttr(el, 'fill-opacity', styleMap);
    const strokeOp = getNumericAttr(el, 'stroke-opacity', styleMap);

    const fillColor = parseColorToRgba(styleMap.get('fill') ?? el.getAttribute('fill'));
    const strokeColor = parseColorToRgba(styleMap.get('stroke') ?? el.getAttribute('stroke'));

    if (!el.closest('defs') && isElementVisible(el)) {
      const opacityReasons: string[] = [];
      if (op !== null && op < 0.999) opacityReasons.push(`opacity="${op}"`);
      if (fillOp !== null && fillOp < 0.999) opacityReasons.push(`fill-opacity="${fillOp}"`);
      if (strokeOp !== null && strokeOp < 0.999) opacityReasons.push(`stroke-opacity="${strokeOp}"`);
      if (fillColor !== null && fillColor.a < 0.999) opacityReasons.push(`translucent fill alpha=${Math.round(fillColor.a * 100) / 100}`);
      if (strokeColor !== null && strokeColor.a < 0.999) opacityReasons.push(`translucent stroke alpha=${Math.round(strokeColor.a * 100) / 100}`);

      if (opacityReasons.length > 0) {
        issues.push({
          id: nextId(),
          code: 'SEMI_TRANSPARENT_OPACITY',
          severity: 'FAIL',
          layerId,
          elementTag: tag,
          ...indexProp,
          message: `Banned live transparency (${opacityReasons.join(', ')}) on <${tag}>${layerId ? ` in ${layerId}` : ''}. Replace with 100% opaque pre-blended #RRGGBB colors or opaque gradients matched to the local backdrop.`,
          autoFixable: true,
        });
      }
    }

    // 5. SVG <mask> AND <clipPath> / clip-path (STRICTLY BANNED — Blocking FAIL for 100% EPS-10 Compliance)
    const clipPathVal = (styleMap.get('clip-path') ?? el.getAttribute('clip-path') ?? '').trim();
    const maskVal = (styleMap.get('mask') ?? el.getAttribute('mask') ?? '').trim();

    if (tag === 'mask' || (!el.closest('defs') && isElementVisible(el) && maskVal !== '' && maskVal.toLowerCase() !== 'none')) {
      issues.push({
        id: nextId(),
        code: 'EPS10_RASTER_RISK',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Banned SVG <mask> / mask="${maskVal || 'mask'}" on <${tag}>${layerId ? ` in ${layerId}` : ''}. Opacity masks rasterize in Illustrator EPS-10 — use Paper.js geometric intersection (boolean_path) and pre-blended 100% opaque geometry instead.`,
        autoFixable: false,
      });
    } else if (
      tag === 'clippath' ||
      (!el.closest('defs') && isElementVisible(el) && clipPathVal !== '' && clipPathVal.toLowerCase() !== 'none')
    ) {
      const clipIdLabel = tag === 'clippath' ? (el.getAttribute('id')?.trim() || 'unnamed') : clipPathVal;
      issues.push({
        id: nextId(),
        code: 'CLIP_OR_MASK_COMPLEXITY',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        ...indexProp,
        message: `Banned SVG <clipPath> / clip-path="${clipIdLabel}" on <${tag}>${layerId ? ` in ${layerId}` : ''}. Strict EPS-10 compliance forbids all clipping masks — trim or intersect geometry mathematically into pure closed paths (boolean_path / clip_layer_to_artboard) instead.`,
        autoFixable: false,
      });
    }

    // 6. Broken Empty, Stray Single-Point, Zero-Area, Unpainted Ghost & Open Filled Path Checks
    const inDefsOrClip = Boolean(el.closest('defs, clipPath, clippath, mask'));
    if (tag === 'path' && !inDefsOrClip) {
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
        if (isStraySinglePointPathData(d)) {
          issues.push({
            id: nextId(),
            code: 'STRAY_OR_ZERO_AREA_SHAPE',
            severity: 'WARN',
            layerId,
            elementTag: 'path',
            ...indexProp,
            message: `Stray single-point <path> with no drawing commands${layerId ? ` in ${layerId}` : ''}${elementIndex !== undefined ? ` (pathIndex ${elementIndex})` : ''}. Remove stray anchor points before stock submission.`,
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
    }

    if (tag === 'polyline' && !inDefsOrClip && isElementVisible(el)) {
      const effectiveFill = resolveEffectiveFill(el).toLowerCase();
      if (effectiveFill !== 'none' && effectiveFill !== 'transparent' && isOpenPolylinePoints(el.getAttribute('points'))) {
        issues.push({
          id: nextId(),
          code: 'OPEN_FILLED_POLYLINE',
          severity: 'WARN',
          layerId,
          elementTag: 'polyline',
          ...indexProp,
          message: `Filled <polyline> is open${layerId ? ` in ${layerId}` : ''}. Shutterstock flags open filled paths — convert to a closed <polygon> or set fill="none".`,
          autoFixable: false,
        });
      }
    }

    // 6a. Zero-area primitive & unpainted ghost shape hygiene checks (Adobe Stock / Freepik / Shutterstock)
    if (!inDefsOrClip && DRAWABLE_TAGS.has(tag) && isElementVisible(el)) {
      let zeroAreaDetail: string | null = null;
      if (tag === 'rect') {
        const w = Number.parseFloat(el.getAttribute('width') || '0');
        const h = Number.parseFloat(el.getAttribute('height') || '0');
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
          zeroAreaDetail = `<rect width="${el.getAttribute('width') ?? '0'}" height="${el.getAttribute('height') ?? '0'}">`;
        }
      } else if (tag === 'circle') {
        const r = Number.parseFloat(el.getAttribute('r') || '0');
        if (!Number.isFinite(r) || r <= 0) {
          zeroAreaDetail = `<circle r="${el.getAttribute('r') ?? '0'}">`;
        }
      } else if (tag === 'ellipse') {
        const rx = Number.parseFloat(el.getAttribute('rx') || '0');
        const ry = Number.parseFloat(el.getAttribute('ry') || '0');
        if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0) {
          zeroAreaDetail = `<ellipse rx="${el.getAttribute('rx') ?? '0'}" ry="${el.getAttribute('ry') ?? '0'}">`;
        }
      } else if (tag === 'line') {
        const x1 = Number.parseFloat(el.getAttribute('x1') || '0');
        const y1 = Number.parseFloat(el.getAttribute('y1') || '0');
        const x2 = Number.parseFloat(el.getAttribute('x2') || '0');
        const y2 = Number.parseFloat(el.getAttribute('y2') || '0');
        if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2) && Math.hypot(x2 - x1, y2 - y1) < 1e-3) {
          zeroAreaDetail = `zero-length <line>`;
        }
      }
      if (zeroAreaDetail) {
        issues.push({
          id: nextId(),
          code: 'STRAY_OR_ZERO_AREA_SHAPE',
          severity: 'WARN',
          layerId,
          elementTag: tag,
          ...indexProp,
          message: `Zero-area ${zeroAreaDetail}${layerId ? ` in ${layerId}` : ''}. Remove degenerate zero-area primitives before export.`,
          autoFixable: true,
        });
      }

      const effFill = tag === 'line' ? 'none' : resolveEffectiveFill(el).toLowerCase();
      const effStroke = resolveEffectiveStroke(el).toLowerCase();
      const effStrokeWidth = resolveEffectiveStrokeWidth(el);
      const hasVisibleFill = effFill !== 'none' && effFill !== 'transparent';
      const hasVisibleStroke = effStroke !== '' && effStroke !== 'none' && effStroke !== 'transparent' && effStrokeWidth > 0;
      if (!hasVisibleFill && !hasVisibleStroke) {
        issues.push({
          id: nextId(),
          code: 'UNPAINTED_GHOST_SHAPE',
          severity: 'WARN',
          layerId,
          elementTag: tag,
          ...indexProp,
          message: `Unpainted ghost <${tag}> (no visible fill or stroke)${layerId ? ` in ${layerId}` : ''}. Remove invisible ghost objects before stock submission.`,
          autoFixable: true,
        });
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

            // 6b1. Gradient Stroke on Open/Stroked Path (`GRADIENT_STROKE_ON_PATH`)
            // Illustrator's Expand Stroke breaks gradient matrices on stroked paths.
            if (attrName === 'stroke' && DRAWABLE_TAGS.has(tag)) {
              const swRaw = (styleMap.get('stroke-width') ?? el.getAttribute('stroke-width') ?? '').trim();
              const swNum = swRaw ? Number.parseFloat(swRaw) : 1;
              if (!Number.isFinite(swNum) || swNum > 0) {
                issues.push({
                  id: nextId(),
                  code: 'GRADIENT_STROKE_ON_PATH',
                  severity: 'WARN',
                  layerId,
                  elementTag: tag,
                  ...indexProp,
                  message: `Gradient stroke stroke="url(#${refId})" on <${tag}>${layerId ? ` in ${layerId}` : ''}. Adobe Illustrator's Expand Stroke breaks gradient matrices on stroked paths — convert to a closed tapered filled <path> (e.g. spline_path with expandToFilledShape: true) or use a solid stroke color.`,
                  autoFixable: false,
                });
              }
            }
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
        const worldMat = inClipPath
          ? mulMatrix2D(
              parseSvgTransformToMatrix2D(inClipPath.getAttribute('transform')),
              parseSvgTransformToMatrix2D(el.getAttribute('transform'))
            )
          : getElementWorldMatrix2D(el);
        const tb = transformLocalBoundsByMatrix2D(
          { minX: rx, minY: ry, maxX: rx + rw, maxY: ry + rh },
          worldMat
        );
        const x1 = tb.minX;
        const x2 = tb.maxX;
        const y1 = tb.minY;
        const y2 = tb.maxY;
        const bleedTol = 0.5;
        const leftBleed = x1 < -bleedTol ? Math.round(-x1 * 100) / 100 : 0;
        const topBleed = y1 < -bleedTol ? Math.round(-y1 * 100) / 100 : 0;
        const rightBleed = x2 > artboard.width + bleedTol ? Math.round((x2 - artboard.width) * 100) / 100 : 0;
        const bottomBleed = y2 > artboard.height + bleedTol ? Math.round((y2 - artboard.height) * 100) / 100 : 0;
        if ((leftBleed > 0 || topBleed > 0 || rightBleed > 0 || bottomBleed > 0) && (!isPatternDoc || Boolean(inClipPath))) {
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
        severity: 'FAIL',
        layerId: primaryLayerId,
        elementTag: gradEl.tagName.toLowerCase(),
        message: `EPS-10 rasterization blocker: <${gradEl.tagName} id="${gradId}"> has ${alphaStopCount} semi-transparent stop(s) (stop-opacity < 1)${layerList.length > 0 ? ` used by ${elCount} element(s) in layer(s): ${layerList.join(', ')}` : ''}. Illustrator EPS-10 rasterizes alpha gradients — bake 100% opaque stops matched to the backdrop instead.`,
        autoFixable: true,
      });
    }

    // 6e. Radial Gradient Focal Offset Guardrail (`RADIAL_GRADIENT_FOCAL_OFFSET`)
    // Illustrator inverts (fy - cy) on SVG import and displaces off-center radial glows off-canvas.
    if (gradEl.tagName.toLowerCase() === 'radialgradient') {
      const fxAttr = gradEl.getAttribute('fx');
      const fyAttr = gradEl.getAttribute('fy');
      if (fxAttr !== null || fyAttr !== null) {
        const cxVal = parseGradientCoordVal(gradEl.getAttribute('cx'), 50);
        const cyVal = parseGradientCoordVal(gradEl.getAttribute('cy'), 50);
        const fxVal = fxAttr !== null ? parseGradientCoordVal(fxAttr, cxVal.value) : cxVal;
        const fyVal = fyAttr !== null ? parseGradientCoordVal(fyAttr, cyVal.value) : cyVal;
        const fxDiffers =
          fxAttr !== null &&
          (fxVal.isPercent !== cxVal.isPercent || Math.abs(fxVal.value - cxVal.value) > 0.01);
        const fyDiffers =
          fyAttr !== null &&
          (fyVal.isPercent !== cyVal.isPercent || Math.abs(fyVal.value - cyVal.value) > 0.01);
        if (fxDiffers || fyDiffers) {
          const layerList = usage ? Array.from(usage.layers) : [];
          const primaryLayerId = layerList[0];
          issues.push({
            id: nextId(),
            code: 'RADIAL_GRADIENT_FOCAL_OFFSET',
            severity: 'WARN',
            layerId: primaryLayerId,
            elementTag: 'radialGradient',
            message: `<radialGradient id="${gradId}"> sets focal offset (fx=${fxAttr ?? 'cx'}, fy=${fyAttr ?? 'cy'} vs cx=${gradEl.getAttribute('cx') ?? '50%'}, cy=${gradEl.getAttribute('cy') ?? '50%'})${layerList.length > 0 ? ` used by ${layerList.join(', ')}` : ''}. Adobe Illustrator inverts (fy - cy) on SVG import and displaces glows off-canvas — remove fx/fy and center cx/cy/r directly on the light source.`,
            autoFixable: false,
          });
        }
      }
    }
  }

  for (const [, stat] of translucentGradGroupStats.entries()) {
    issues.push({
      id: nextId(),
      code: 'EPS10_RASTER_RISK',
      severity: 'FAIL',
      layerId: stat.layerId,
      elementTag: 'g',
      message: `EPS-10 rasterization blocker: layer "${stat.layerId}" applies opacity=${stat.opacity} over ${stat.elementCount} gradient-filled element(s). Illustrator EPS-10 rasterizes translucent gradient groups — bake colors into 100% opaque gradients instead.`,
      autoFixable: true,
    });
  }

  // 7. Out-of-Bounds Geometry Check (Technical EPS-10 artboard check — clipPath-aware)
  const reportedOob = new Set<string>();
  const backdropIds = new Set<string>();
  for (const g of Array.from(svg.querySelectorAll('g[data-vm-role="backdrop"]'))) {
    const gid = g.getAttribute('id');
    if (gid) backdropIds.add(gid);
  }
  const oobMargin = Math.max(artboard.width, artboard.height) * 0.02;
  const isBoxExceedingArtboard = (b: { x: number; y: number; width: number; height: number }): boolean =>
    (b.width > 0 || b.height > 0) &&
    (b.x < -oobMargin ||
      b.y < -oobMargin ||
      b.x + b.width > artboard.width + oobMargin ||
      b.y + b.height > artboard.height + oobMargin);

  if (!isPatternDoc && boundingBoxes && boundingBoxes.length > 0) {
    for (const rawBox of boundingBoxes) {
      if (rawBox.width === 0 && rawBox.height === 0) continue;
      if (
        backdropIds.has(rawBox.layerId) ||
        /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(rawBox.layerId)
      ) {
        continue;
      }
      const box = resolveClipAwareLayerBox(svg, rawBox.layerId, rawBox, clipPathBoundsLookup);
      if (isBoxExceedingArtboard(box)) {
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
    if (!isPatternDoc) {
      for (const id of spatialDiagnostics.outOfBounds) {
        if (reportedOob.has(id)) continue;
        const rawBBox = bboxByLayerId.get(id);
        if (rawBBox) {
          const clippedBox = resolveClipAwareLayerBox(svg, id, rawBBox, clipPathBoundsLookup);
          if (!isBoxExceedingArtboard(clippedBox)) continue;
        }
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

  // 8. Generic/Duplicate Top-Level Layer Names, Loose Root Shadow_* & Redundant Single-Child <g> Wrappers
  const topLevelLeafIds = new Set<string>();
  const looseShadowRe = /^(?:Shadow|CastShadow|ContactShadow)(?:_|$)|(?:_Shadow|_CastShadow|_ContactShadow)$/i;
  const genericLayerNameRe = /^(?:Layer|Group|Asset|Item)[_\s-]?\d+$/i;

  const seenGroupIds = new Set<string>();
  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() !== 'g') continue;
    const rawGid = (child.getAttribute('id') || '').trim();
    if (rawGid.startsWith('__VM_') || child.getAttribute('data-vm-internal') === 'true') continue;
    if (!isElementVisible(child)) continue;
    if (!rawGid || genericLayerNameRe.test(rawGid)) {
      issues.push({
        id: nextId(),
        code: 'GENERIC_LAYER_NAME',
        severity: 'WARN',
        layerId: rawGid || undefined,
        elementTag: 'g',
        message: rawGid
          ? `Generic top-level layer name "${rawGid}". Use a descriptive semantic English layer ID (e.g. BG_Sky, Hero_Cabin, Prop_Lantern) for Adobe Stock / Freepik buyer usability.`
          : `Unnamed top-level <g> layer directly under <svg>. Assign a descriptive semantic id="..." so Illustrator does not fall back to generic Layer_N names.`,
        autoFixable: false,
      });
    }
  }
  for (const gEl of Array.from(svg.querySelectorAll('g[id]'))) {
    if (gEl.closest('defs') || !isElementVisible(gEl)) continue;
    const gid = (gEl.getAttribute('id') || '').trim();
    if (!gid || gid.startsWith('__VM_') || gEl.getAttribute('data-vm-internal') === 'true') continue;
    if (seenGroupIds.has(gid)) {
      issues.push({
        id: nextId(),
        code: 'GENERIC_LAYER_NAME',
        severity: 'WARN',
        layerId: gid,
        elementTag: 'g',
        message: `Duplicate <g id="${gid}"> detected. Unique group IDs prevent Illustrator SVG import collisions and fallback Layer_N naming.`,
        autoFixable: false,
      });
    } else {
      seenGroupIds.add(gid);
    }
  }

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
        code: 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW',
        severity: 'WARN',
        layerId: gid,
        elementTag: 'g',
        message: `Loose root-level shadow layer "${gid}". Nest every prop shadow inside its parent semantic object <g> group (via parentId or group_layers).`,
        autoFixable: false,
      });
    }
  }

  // Flag redundant single-child nested <g> wrappers carrying no transform/clip/mask/filter/opacity/blend/paint attrs
  const isRedundantSingleChildWrapper = (g: Element): boolean => {
    if (g.closest('defs') || !isElementVisible(g)) return false;
    const gid = (g.getAttribute('id') || '').trim();
    if (gid.startsWith('__VM_') || g.getAttribute('data-vm-internal') === 'true') return false;
    if (g.getAttribute('data-vm-role') === 'reflection') return false;
    if (g.children.length !== 1) return false;
    if (
      gid &&
      g.children[0].tagName.toLowerCase() === 'g' &&
      g.children[0].getAttribute('data-vm-role') === 'reflection'
    ) {
      return false;
    }
    const parent = g.parentElement;
    if (!parent) return false;
    if (parent === svg) {
      // Top-level named semantic groups are valid Illustrator layers; only flag unnamed root <g> wrapping a single <g>
      if (gid || g.children[0].tagName.toLowerCase() !== 'g') return false;
    } else if (gid && !genericLayerNameRe.test(gid)) {
      // Named semantic sub-layers created inside a parent prop <g> (e.g. Terracotta_Amphora_Shadow, Olive_Tree_Trunk_Spline)
      // holding a single drawable primitive are intentional editable sub-layers; only flag redundant <g><g> nesting or unnamed/generic wrappers.
      const onlyChildTag = g.children[0].tagName.toLowerCase();
      if (onlyChildTag !== 'g') return false;
    }
    for (const attr of Array.from(g.attributes)) {
      const lower = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (
        lower === 'id' ||
        lower === 'data-name' ||
        lower.startsWith('data-vm-') ||
        lower.startsWith('data-layer-') ||
        lower === 'data-locked' ||
        lower === 'data-selected'
      ) {
        continue;
      }
      if (lower === 'opacity' || lower === 'fill-opacity' || lower === 'stroke-opacity') {
        const n = Number.parseFloat(val);
        if (Number.isFinite(n) && n < 0.999) return false;
        continue;
      }
      if (val.length > 0) return false;
    }
    return true;
  };

  for (const g of Array.from(svg.querySelectorAll('g'))) {
    if (!isRedundantSingleChildWrapper(g)) continue;
    const gid = (g.getAttribute('id') || '').trim();
    const ownerLayer = getOwningLayerId(g) ?? (gid || undefined);
    issues.push({
      id: nextId(),
      code: 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW',
      severity: 'WARN',
      layerId: ownerLayer,
      elementTag: 'g',
      message: `Redundant single-child wrapper <g${gid ? ` id="${gid}"` : ''}>${ownerLayer && ownerLayer !== gid ? ` inside "${ownerLayer}"` : ''} carries no transform, clip-path, opacity, or blend mode. Keep flat single-shape layers flat (auto-pruned on export).`,
      autoFixable: true,
    });
  }

  if (spatialDiagnostics) {
    const flaggedOverlapPairs = new Set<string>();
    const TERRAIN_OR_ENV_RE =
      /^(?:BG|Midground|Terrain|Ground|Landscape|Cliff|Hill|Horizon|Shore|Beach|Water|Sea|Lake|Sky|Floor|Stage|Backdrop|Environment)_/i;
    const boxByIdForOverlap = new Map((boundingBoxes ?? []).map((b) => [b.layerId, b]));
    const isTerrainOrWideEnvironment = (id: string): boolean => {
      if (TERRAIN_OR_ENV_RE.test(id)) return true;
      const b = boxByIdForOverlap.get(id);
      if (b && artboard.width > 0 && b.width >= artboard.width * 0.42) return true;
      return false;
    };
    const extractPropStem = (id: string): string => {
      const cleaned = id.replace(/^(?:Prop|Obj|Item|FG|Hero)_/i, '');
      const firstPart = cleaned.split('_')[0] || '';
      return firstPart.length >= 3 ? firstPart.toLowerCase() : '';
    };
    for (const ov of spatialDiagnostics.overlaps) {
      if (!topLevelLeafIds.has(ov.layerA) || !topLevelLeafIds.has(ov.layerB)) continue;
      if (isTerrainOrWideEnvironment(ov.layerA) || isTerrainOrWideEnvironment(ov.layerB)) continue;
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
  liveOpacityElements: number;
  filters: number;
  blendModes: number;
  masks: number;
  total: number;
}

/**
 * Counts any remaining EPS-10 rasterization / transparency triggers in an SVG DOM element or SVG markup string.
 */
export function scanRemainingEps10RasterTriggers(
  svgInput: Element | string
): RemainingEps10RasterTriggers {
  const empty: RemainingEps10RasterTriggers = {
    transparentGradientStops: 0,
    translucentGradientGroups: 0,
    liveOpacityElements: 0,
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
  let liveOpacityElements = 0;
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
    if (!inDefs && bm && bm !== 'normal') {
      blendModes++;
    }
    if (!inDefs && (tag === 'mask' || (el.hasAttribute('mask') && el.getAttribute('mask') !== 'none'))) {
      masks++;
    }
    if (!inDefs) {
      const ownOp = getNumericAttr(el, 'opacity', sm);
      const ownFillOp = getNumericAttr(el, 'fill-opacity', sm);
      const ownStrokeOp = getNumericAttr(el, 'stroke-opacity', sm);
      const fCol = parseColorToRgba(sm.get('fill') ?? el.getAttribute('fill'));
      const sCol = parseColorToRgba(sm.get('stroke') ?? el.getAttribute('stroke'));
      if (
        (ownOp !== null && ownOp < 0.999) ||
        (ownFillOp !== null && ownFillOp < 0.999) ||
        (ownStrokeOp !== null && ownStrokeOp < 0.999) ||
        (fCol !== null && fCol.a < 0.999) ||
        (sCol !== null && sCol.a < 0.999)
      ) {
        liveOpacityElements++;
      }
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
    liveOpacityElements,
    filters,
    blendModes,
    masks,
    total:
      transparentGradientStops +
      translucentGradientGroups +
      liveOpacityElements +
      filters +
      blendModes +
      masks,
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
        liveOpacityElements: 0,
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
    if (existingBlend && existingBlend !== 'normal') {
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
