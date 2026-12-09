import { createRequire } from 'node:module';
import {
  runLayoutPrecisionAudit,
  type LayoutPrecisionAuditOptions,
} from '../../src/core/audit/layoutPrecisionAudit.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import {
  computeClipAwareElementWorldBBox,
  computeSpatialDiagnostics,
  isPatternSvgDocument,
  parseColorToRgba,
  rgbToHex,
  runStockAudit,
  type RgbColor,
} from '../../src/core/audit/stockAudit.js';
import type {
  ArtboardConfig,
  AuditIssue,
  AuditReport,
  LayerBoundingBox,
  LayerSemanticRole,
  LayoutPrecisionReport,
  SeamAuditReport,
  SeamDefect,
  VectorLayerMeta,
} from '../../src/core/types.js';

const require = createRequire(import.meta.url);

let domInitialized = false;

/**
 * Lazily installs JSDOM's DOMParser / XMLSerializer / Node / Element globals once in Node.js
 * using the `jsdom` package already bundled via `paper-jsdom` (zero extra dependencies).
 */
export function ensureNodeSvgDom(): void {
  if (domInitialized && typeof globalThis.DOMParser === 'function') return;
  const { JSDOM } = require('jsdom') as {
    JSDOM: new (html?: string) => {
      window: {
        DOMParser: typeof DOMParser;
        XMLSerializer: typeof XMLSerializer;
        Node: typeof Node;
        Element: typeof Element;
      };
    };
  };
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  if (typeof globalThis.DOMParser !== 'function') {
    globalThis.DOMParser = dom.window.DOMParser;
  }
  if (typeof globalThis.XMLSerializer !== 'function') {
    globalThis.XMLSerializer = dom.window.XMLSerializer;
  }
  if (typeof globalThis.Node === 'undefined') {
    globalThis.Node = dom.window.Node;
  }
  if (typeof globalThis.Element === 'undefined') {
    globalThis.Element = dom.window.Element;
  }
  domInitialized = true;
}

export interface CompactBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DirtyLayerSummary {
  layerId: string;
  parentId: string | null;
  name: string;
  bbox: CompactBBox | null;
  innerSvg: string;
  issues: Array<{
    source: 'stock' | 'seam';
    severity: string;
    code: string;
    message: string;
  }>;
}

export interface NodeProjectAnalysis {
  width: number;
  height: number;
  backgroundColor: string;
  isPattern: boolean;
  defsSvg: string;
  backdropColors: string[];
  auditStatus: AuditReport['status'];
  failCount: number;
  warnCount: number;
  seamDefectCount: number;
  highSeamDefectCount: number;
  outOfBoundsCount: number;
  stockReport: AuditReport;
  seamReport: SeamAuditReport;
  dirtyLayers: DirtyLayerSummary[];
  rootOrDefsIssues: Array<{
    source: 'stock' | 'seam';
    severity: string;
    code: string;
    message: string;
  }>;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function normalizeHex6(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = parseColorToRgba(raw.trim());
  if (!parsed) return null;
  return rgbToHex(parsed.r, parsed.g, parsed.b).toUpperCase();
}

function humanizeLayerId(id: string): string {
  return id.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || id;
}

function getViewBoxDims(svg: Element, fallbackWidth = 1920, fallbackHeight = 1080): {
  width: number;
  height: number;
} {
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const w = parseFloat(svg.getAttribute('width') ?? '');
  const h = parseFloat(svg.getAttribute('height') ?? '');
  return {
    width: Number.isFinite(w) && w > 0 ? w : fallbackWidth,
    height: Number.isFinite(h) && h > 0 ? h : fallbackHeight,
  };
}

function parseStyleMap(styleRaw: string | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!styleRaw) return map;
  for (const decl of styleRaw.split(';')) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const key = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (key && val) map.set(key, val);
  }
  return map;
}

function serializeStyleMap(map: Map<string, string>): string {
  return Array.from(map.entries())
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
}

function isHiddenElement(el: Element): boolean {
  const display = (el.getAttribute('display') ?? '').trim().toLowerCase();
  const visibility = (el.getAttribute('visibility') ?? '').trim().toLowerCase();
  if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
  const style = parseStyleMap(el.getAttribute('style'));
  const sDisplay = (style.get('display') ?? '').toLowerCase();
  const sVis = (style.get('visibility') ?? '').toLowerCase();
  return sDisplay === 'none' || sVis === 'hidden' || sVis === 'collapse';
}

function isManagedLayerGroupEl(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'g') return false;
  if (el.closest('defs')) return false;
  const id = (el.getAttribute('id') ?? '').trim();
  if (!id) return false;
  if (el.parentElement && el.parentElement.tagName.toLowerCase() === 'svg') return true;
  if (el.getAttribute('data-vm-group') === 'true' || el.hasAttribute('data-name') || el.hasAttribute('data-vm-role')) {
    return true;
  }
  return true;
}

const VALID_ROLES = new Set<LayerSemanticRole>([
  'backdrop',
  'lighting',
  'foreground',
  'subject',
]);

/**
 * Extracts managed layer hierarchy + pure-SVG-geometry bounding boxes without browser `getBBox()`.
 */
export function extractNodeLayersAndBBoxes(
  svg: Element,
  artboardWidth = 1920,
  artboardHeight = 1080
): {
  layers: VectorLayerMeta[];
  boundingBoxes: LayerBoundingBox[];
  elementById: Map<string, Element>;
} {
  const layers: VectorLayerMeta[] = [];
  const boundingBoxes: LayerBoundingBox[] = [];
  const elementById = new Map<string, Element>();
  const seenIds = new Set<string>();

  const defaultTransform = {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    originX: 0,
    originY: 0,
  };
  const defaultMotion = {
    preset: 'none' as const,
    enabled: false,
    intensity: 0,
    speed: 1,
    phaseOffset: 0,
    easing: 'ease-in-out' as const,
  };

  const walk = (parentEl: Element, parentLayerId: string | null, depth: number): string[] => {
    const childLayerIds: string[] = [];
    for (const child of Array.from(parentEl.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'defs' || tag === 'style' || tag === 'title' || tag === 'desc' || tag === 'metadata') {
        continue;
      }
      if (isManagedLayerGroupEl(child)) {
        const rawId = (child.getAttribute('id') ?? '').trim();
        if (!rawId || seenIds.has(rawId)) continue;
        seenIds.add(rawId);
        elementById.set(rawId, child);
        childLayerIds.push(rawId);

        const rawRole = (child.getAttribute('data-vm-role') ?? '').trim() as LayerSemanticRole;
        const role = VALID_ROLES.has(rawRole) ? rawRole : undefined;
        const visible = !isHiddenElement(child);
        const childIds = walk(child, rawId, depth + 1);
        const isGroup =
          childIds.length > 0 || child.getAttribute('data-vm-group') === 'true';
        const displayName = (child.getAttribute('data-name') ?? '').trim() || humanizeLayerId(rawId);

        const meta: VectorLayerMeta = {
          id: rawId,
          name: displayName,
          visible,
          locked: false,
          transform: { ...defaultTransform },
          colors: [],
          motion: { ...defaultMotion },
          thumbnailMarkup: '',
          elementCount: child.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line,text').length,
          parentId: parentLayerId,
          childIds,
          depth,
          isGroup,
          ...(role ? { role } : {}),
        };
        layers.push(meta);

        // Pure SVG geometry bounding box (zero browser getBBox() calls)
        const geomBox = computeClipAwareElementWorldBBox(svg, child);
        if (geomBox && geomBox.width > 0 && geomBox.height > 0) {
          const rx = round1(geomBox.x);
          const ry = round1(geomBox.y);
          const rw = round1(geomBox.width);
          const rh = round1(geomBox.height);
          const outOfBounds =
            rx < -1 ||
            ry < -1 ||
            rx + rw > artboardWidth + 1 ||
            ry + rh > artboardHeight + 1;
          boundingBoxes.push({
            layerId: rawId,
            name: displayName,
            x: rx,
            y: ry,
            width: rw,
            height: rh,
            outOfBounds,
          });
        }
      }
    }
    return childLayerIds;
  };

  walk(svg, null, 0);
  return { layers, boundingBoxes, elementById };
}

function serializeInnerChildren(el: Element): string {
  const serializer = new XMLSerializer();
  const parts: string[] = [];
  for (const node of Array.from(el.childNodes)) {
    parts.push(serializer.serializeToString(node));
  }
  return parts.join('').trim();
}

function extractFullDefsSvg(svg: Element): string {
  const serializer = new XMLSerializer();
  const defsEls = Array.from(svg.querySelectorAll('defs'));
  if (defsEls.length === 0) return '';
  const chunks: string[] = [];
  for (const defs of defsEls) {
    for (const child of Array.from(defs.children)) {
      chunks.push(serializer.serializeToString(child));
    }
  }
  return chunks.join('\n').trim();
}

function extractBackdropColorsFromSvg(
  svg: Element,
  layers: VectorLayerMeta[],
  elementById: Map<string, Element>,
  backgroundColor: string
): string[] {
  const colors = new Set<string>();
  const bgNorm = normalizeHex6(backgroundColor);
  if (bgNorm) colors.add(bgNorm);

  const backdropLayers = layers.filter(
    (l) =>
      l.depth === 0 &&
      (l.role === 'backdrop' ||
        /^(bg|background|sky|backdrop|wall|canvas|scene_bg)/i.test(l.id) ||
        /^(bg|background|sky|backdrop)/i.test(l.name))
  );
  const targets = backdropLayers.length > 0 ? backdropLayers : layers.filter((l) => l.depth === 0).slice(0, 1);

  const gradIds = new Set<string>();
  const urlRx = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/i;

  for (const layer of targets) {
    const el = elementById.get(layer.id);
    if (!el) continue;
    const nodes = [el, ...Array.from(el.querySelectorAll('*'))];
    for (const node of nodes) {
      const style = parseStyleMap(node.getAttribute('style'));
      const fill = (node.getAttribute('fill') ?? style.get('fill') ?? '').trim();
      if (!fill || fill === 'none') continue;
      const m = fill.match(urlRx);
      if (m && m[1]) {
        gradIds.add(m[1]);
      } else {
        const hex = normalizeHex6(fill);
        if (hex) colors.add(hex);
      }
      if (colors.size >= 16) break;
    }
  }

  if (gradIds.size > 0 && colors.size < 16) {
    for (const defs of Array.from(svg.querySelectorAll('defs'))) {
      for (const grad of Array.from(defs.querySelectorAll('linearGradient, radialGradient'))) {
        const gid = grad.getAttribute('id');
        if (!gid || !gradIds.has(gid)) continue;
        for (const stop of Array.from(grad.querySelectorAll('stop'))) {
          const style = parseStyleMap(stop.getAttribute('style'));
          const sc = stop.getAttribute('stop-color') ?? style.get('stop-color') ?? '';
          const hex = normalizeHex6(sc);
          if (hex) colors.add(hex);
          if (colors.size >= 16) break;
        }
      }
    }
  }

  return Array.from(colors).slice(0, 16);
}

/**
 * Runs BOTH the Single-Source-of-Truth core `runStockAudit` and `runSeamAudit` in Node.js,
 * returning compact dirty-layer-only payloads (`innerSvg` omitted for clean layers) plus
 * full `defsSvg`, `backdropColors`, and pure-SVG-geometry `bbox` bounds.
 */
export function analyzeProjectSvgInNode(params: {
  svgString: string;
  documentName?: string;
  width?: number;
  height?: number;
  backgroundColor?: string;
  seamLayerId?: string;
}): NodeProjectAnalysis {
  ensureNodeSvgDom();

  const parsed = new DOMParser().parseFromString(params.svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    throw new Error('Failed to parse SVG document in Node audit engine.');
  }

  const dims = getViewBoxDims(svg, params.width ?? 1920, params.height ?? 1080);
  const width = params.width ?? dims.width;
  const height = params.height ?? dims.height;
  const backgroundColor = normalizeHex6(params.backgroundColor) ?? '#FFFFFF';
  const isPattern = isPatternSvgDocument(svg, params.documentName);

  const { layers, boundingBoxes, elementById } = extractNodeLayersAndBBoxes(svg, width, height);
  const boxById = new Map<string, CompactBBox>(
    boundingBoxes.map((b) => [b.layerId, { x: b.x, y: b.y, width: b.width, height: b.height }])
  );
  const layerMetaById = new Map<string, VectorLayerMeta>(layers.map((l) => [l.id, l]));

  const artboard: ArtboardConfig = {
    width,
    height,
    backgroundColor,
    backgroundMode: 'solid',
    preset: '16:9-4k',
  };
  const spatialDiagnostics = computeSpatialDiagnostics(layers, boundingBoxes, artboard);

  const stockReport = runStockAudit(
    params.svgString,
    artboard,
    boundingBoxes,
    spatialDiagnostics,
    {
      documentName: params.documentName,
      isPattern,
    }
  );

  const seamReport = runSeamAudit(
    params.svgString,
    artboard,
    layers,
    boundingBoxes,
    params.seamLayerId,
    {
      documentName: params.documentName,
      isPattern,
    }
  );

  const failCount = stockReport.issues.filter((i) => i.severity === 'FAIL').length;
  const warnCount = stockReport.issues.filter((i) => i.severity === 'WARN').length;
  const seamDefectCount = seamReport.defects.length;
  const highSeamDefectCount = seamReport.defects.filter((d) => d.severity === 'high').length;
  const outOfBoundsCount =
    stockReport.issues.filter((i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY').length +
    seamReport.defects.filter((d) => d.type === 'OUT_OF_BOUNDS').length;

  // Map every defId -> referencing managed layer IDs so <defs> issues surface their consumer layers too
  const defIdToLayerIds = new Map<string, Set<string>>();
  const urlRx = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi;
  for (const [lid, layerEl] of elementById.entries()) {
    const markup = serializeInnerChildren(layerEl);
    urlRx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = urlRx.exec(markup)) !== null) {
      const refId = m[1];
      if (!refId) continue;
      let set = defIdToLayerIds.get(refId);
      if (!set) {
        set = new Set<string>();
        defIdToLayerIds.set(refId, set);
      }
      set.add(lid);
    }
  }

  const dirtyIssuesByLayer = new Map<
    string,
    Array<{ source: 'stock' | 'seam'; severity: string; code: string; message: string }>
  >();
  const rootOrDefsIssues: Array<{
    source: 'stock' | 'seam';
    severity: string;
    code: string;
    message: string;
  }> = [];

  const attachIssue = (
    layerId: string | undefined,
    entry: { source: 'stock' | 'seam'; severity: string; code: string; message: string }
  ) => {
    if (layerId && elementById.has(layerId)) {
      const list = dirtyIssuesByLayer.get(layerId) ?? [];
      list.push(entry);
      dirtyIssuesByLayer.set(layerId, list);
      return true;
    }
    return false;
  };

  for (const issue of stockReport.issues as AuditIssue[]) {
    const entry = {
      source: 'stock' as const,
      severity: issue.severity,
      code: issue.code,
      message: issue.message,
    };
    const attached = attachIssue(issue.layerId, entry);
    if (!attached) {
      // If a <defs> gradient/filter/mask caused the issue, also attach to layers referencing that def ID
      let matchedAnyConsumer = false;
      const quotedIds = Array.from(issue.message.matchAll(/["'#]([A-Za-z_][A-Za-z0-9_.:-]*)["']?/g))
        .map((m) => m[1])
        .filter(Boolean);
      for (const candidateId of quotedIds) {
        const consumers = defIdToLayerIds.get(candidateId);
        if (consumers && consumers.size > 0) {
          for (const cid of consumers) {
            attachIssue(cid, entry);
            matchedAnyConsumer = true;
          }
        }
      }
      if (!matchedAnyConsumer) {
        rootOrDefsIssues.push(entry);
      }
    }
  }

  for (const defect of seamReport.defects as SeamDefect[]) {
    const entry = {
      source: 'seam' as const,
      severity: defect.severity,
      code: defect.type,
      message: defect.detail,
    };
    if (!attachIssue(defect.layerId, entry)) {
      rootOrDefsIssues.push(entry);
    }
  }

  const dirtyLayers: DirtyLayerSummary[] = [];
  for (const [lid, issues] of dirtyIssuesByLayer.entries()) {
    const el = elementById.get(lid);
    const meta = layerMetaById.get(lid);
    if (!el || !meta) continue;
    dirtyLayers.push({
      layerId: lid,
      parentId: meta.parentId,
      name: meta.name,
      bbox: boxById.get(lid) ?? null,
      innerSvg: serializeInnerChildren(el),
      issues,
    });
  }

  return {
    width,
    height,
    backgroundColor,
    isPattern,
    defsSvg: extractFullDefsSvg(svg),
    backdropColors: extractBackdropColorsFromSvg(svg, layers, elementById, backgroundColor),
    auditStatus: stockReport.status,
    failCount,
    warnCount,
    seamDefectCount,
    highSeamDefectCount,
    outOfBoundsCount,
    stockReport,
    seamReport,
    dirtyLayers,
    rootOrDefsIssues,
  };
}

type ActiveBlendMode = 'normal' | 'multiply' | 'screen';

function parseBlendModeFromValue(raw: string | null | undefined): ActiveBlendMode | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'multiply') return 'multiply';
  if (v === 'screen') return 'screen';
  if (v === 'normal') return 'normal';
  return null;
}

function detectElementBlendMode(el: Element): ActiveBlendMode | null {
  const attrVal = parseBlendModeFromValue(el.getAttribute('mix-blend-mode'));
  if (attrVal) return attrVal;
  const style = parseStyleMap(el.getAttribute('style'));
  const styleVal = parseBlendModeFromValue(style.get('mix-blend-mode'));
  if (styleVal) return styleVal;
  const id = (el.getAttribute('id') ?? '').trim();
  if (/_Multiply(?:$|_)/i.test(id)) return 'multiply';
  if (/_Screen(?:$|_)/i.test(id)) return 'screen';
  return null;
}

function parseOpacityNumber(raw: string | null | undefined): number | null {
  if (raw == null || raw.trim() === '') return null;
  const trimmed = raw.trim();
  const isPct = trimmed.endsWith('%');
  const num = parseFloat(isPct ? trimmed.slice(0, -1) : trimmed);
  if (!Number.isFinite(num)) return null;
  const val = isPct ? num / 100 : num;
  return Math.max(0, Math.min(1, val));
}

function getElementOwnOpacity(el: Element): number {
  const attr = parseOpacityNumber(el.getAttribute('opacity'));
  const style = parseStyleMap(el.getAttribute('style'));
  const styleOp = parseOpacityNumber(style.get('opacity'));
  return (attr ?? 1) * (styleOp ?? 1);
}

/**
 * Standard RGB multiply / screen pre-blending followed by alpha compositing against `targetBgHex`.
 */
export function preblendColorWithMode(
  fg: RgbColor,
  effectiveAlpha: number,
  blendMode: ActiveBlendMode,
  bgHex: string
): string {
  const bg = parseColorToRgba(bgHex) ?? { r: 255, g: 255, b: 255, a: 1 };
  const a = Math.max(0, Math.min(1, effectiveAlpha));

  let br = fg.r;
  let bgC = fg.g;
  let bb = fg.b;

  if (blendMode === 'multiply') {
    br = (fg.r * bg.r) / 255;
    bgC = (fg.g * bg.g) / 255;
    bb = (fg.b * bg.b) / 255;
  } else if (blendMode === 'screen') {
    br = 255 - ((255 - fg.r) * (255 - bg.r)) / 255;
    bgC = 255 - ((255 - fg.g) * (255 - bg.g)) / 255;
    bb = 255 - ((255 - fg.b) * (255 - bg.b)) / 255;
  }

  const outR = Math.round(br * a + bg.r * (1 - a));
  const outG = Math.round(bgC * a + bg.g * (1 - a));
  const outB = Math.round(bb * a + bg.b * (1 - a));
  return rgbToHex(outR, outG, outB);
}

export interface BakeLayerTarget {
  layerId: string;
  targetBgHex: string;
}

export interface BakeLayersResult {
  upserts: Array<{ id: string; innerSvg: string }>;
  defsSvg: string;
  bakedLayers: Array<{
    layerId: string;
    targetBgHex: string;
    bakedSolidPaints: number;
    clonedGradients: number;
    strippedBlendModes: number;
    strippedOpacities: number;
  }>;
  missingLayerIds: string[];
}

/**
 * Bakes `opacity < 1`, `fill-opacity`, `stroke-opacity`, `rgba()`, gradient `stop-opacity < 1`,
 * and `mix-blend-mode` (`multiply` and `screen`) strictly inside each targeted layer against its
 * own local `targetBgHex`. Clones referenced gradients under fresh unique opaque IDs so sibling
 * layers sharing an original gradient ID remain untouched.
 */
export function bakeLayersOpaqueInSvg(
  svgString: string,
  targets: BakeLayerTarget[]
): BakeLayersResult {
  ensureNodeSvgDom();

  const parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    throw new Error('Failed to parse SVG document for opaque layer baking.');
  }

  const serializer = new XMLSerializer();

  // Index existing <defs> gradients & all existing IDs so cloned IDs never collide
  const existingIds = new Set<string>();
  for (const el of Array.from(svg.querySelectorAll('[id]'))) {
    const id = el.getAttribute('id');
    if (id) existingIds.add(id);
  }

  const defsGradientsById = new Map<string, Element>();
  for (const defs of Array.from(svg.querySelectorAll('defs'))) {
    for (const grad of Array.from(defs.querySelectorAll('linearGradient, radialGradient'))) {
      const id = grad.getAttribute('id');
      if (id) defsGradientsById.set(id, grad);
    }
  }

  const resolveGradientStops = (gradEl: Element, visited = new Set<string>()): Element[] => {
    const directStops = Array.from(gradEl.children).filter(
      (c) => c.tagName.toLowerCase() === 'stop'
    );
    if (directStops.length > 0) return directStops;
    const href = (gradEl.getAttribute('href') ?? gradEl.getAttribute('xlink:href') ?? '').trim();
    if (href.startsWith('#')) {
      const refId = href.slice(1);
      if (!visited.has(refId)) {
        visited.add(refId);
        const target = defsGradientsById.get(refId);
        if (target) return resolveGradientStops(target, visited);
      }
    }
    return [];
  };

  const newDefsMarkup: string[] = [];
  let cloneSeq = 1;

  const allocOpaqueGradId = (origId: string): string => {
    const cleaned = origId
      .replace(/_(Screen|Multiply)(?=$|_)/gi, '')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'grad';
    let candidate = `${cleaned}_opaque_${cloneSeq++}`;
    while (existingIds.has(candidate)) {
      candidate = `${cleaned}_opaque_${cloneSeq++}`;
    }
    existingIds.add(candidate);
    return candidate;
  };

  const findManagedGroupById = (id: string): Element | null => {
    for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
      if (g.closest('defs')) continue;
      if (g.getAttribute('id') === id) return g;
    }
    return null;
  };

  const upserts: Array<{ id: string; innerSvg: string }> = [];
  const bakedLayers: BakeLayersResult['bakedLayers'] = [];
  const missingLayerIds: string[] = [];
  const urlRefRx = /^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)$/i;

  for (const target of targets) {
    const targetBgHex = normalizeHex6(target.targetBgHex);
    if (!targetBgHex) {
      throw new Error(`Invalid targetBgHex "${target.targetBgHex}" for layer "${target.layerId}".`);
    }

    const layerEl = findManagedGroupById(target.layerId);
    if (!layerEl) {
      missingLayerIds.push(target.layerId);
      continue;
    }

    // Collect inherited opacity & blend mode from ancestors ABOVE the target layer
    let ancestorOpacity = 1;
    let ancestorBlend: ActiveBlendMode = 'normal';
    const ancestors: Element[] = [];
    let p = layerEl.parentElement;
    while (p && p.tagName.toLowerCase() !== 'svg') {
      ancestors.push(p);
      p = p.parentElement;
    }
    ancestors.reverse();
    for (const anc of ancestors) {
      ancestorOpacity *= getElementOwnOpacity(anc);
      const b = detectElementBlendMode(anc);
      if (b && b !== 'normal') ancestorBlend = b;
    }

    let bakedSolidPaints = 0;
    let clonedGradients = 0;
    let strippedBlendModes = 0;
    let strippedOpacities = 0;

    // Cache cloned gradients per (origId | blendMode | alphaBucket | targetBgHex) within this layer
    const clonedGradCache = new Map<string, string>();

    const cloneAndBakeGradient = (
      origGradId: string,
      effectiveOpacity: number,
      blendMode: ActiveBlendMode
    ): string | null => {
      const origGrad = defsGradientsById.get(origGradId);
      if (!origGrad) return null;

      const effectiveGradBlend: ActiveBlendMode =
        blendMode !== 'normal'
          ? blendMode
          : /_Multiply(?:$|_)/i.test(origGradId)
            ? 'multiply'
            : /_Screen(?:$|_)/i.test(origGradId)
              ? 'screen'
              : 'normal';

      const alphaKey = Math.round(effectiveOpacity * 1000);
      const cacheKey = `${origGradId}|${effectiveGradBlend}|${alphaKey}|${targetBgHex}`;
      const cached = clonedGradCache.get(cacheKey);
      if (cached) return cached;

      const clone = origGrad.cloneNode(true) as Element;
      const newId = allocOpaqueGradId(origGradId);
      clone.setAttribute('id', newId);

      // Materialize inherited href stops onto clone if needed, then drop href/xlink:href
      const existingCloneStops = Array.from(clone.children).filter(
        (c) => c.tagName.toLowerCase() === 'stop'
      );
      if (existingCloneStops.length === 0) {
        const inheritedStops = resolveGradientStops(origGrad);
        for (const st of inheritedStops) {
          clone.appendChild(st.cloneNode(true));
        }
      }
      clone.removeAttribute('href');
      clone.removeAttribute('xlink:href');

      for (const stop of Array.from(clone.querySelectorAll('stop'))) {
        const stStyle = parseStyleMap(stop.getAttribute('style'));
        const rawColor =
          stop.getAttribute('stop-color') ?? stStyle.get('stop-color') ?? '#000000';
        const rawStopOp =
          parseOpacityNumber(stop.getAttribute('stop-opacity')) ??
          parseOpacityNumber(stStyle.get('stop-opacity')) ??
          1;
        const parsedStop = parseColorToRgba(rawColor) ?? { r: 0, g: 0, b: 0, a: 1 };
        const combinedStopAlpha = Math.max(
          0,
          Math.min(1, parsedStop.a * rawStopOp * effectiveOpacity)
        );
        const bakedHex = preblendColorWithMode(
          parsedStop,
          combinedStopAlpha,
          effectiveGradBlend,
          targetBgHex
        );
        stop.setAttribute('stop-color', bakedHex);
        stop.removeAttribute('stop-opacity');
        if (stStyle.size > 0) {
          stStyle.delete('stop-color');
          stStyle.delete('stop-opacity');
          if (stStyle.size > 0) {
            stop.setAttribute('style', serializeStyleMap(stStyle));
          } else {
            stop.removeAttribute('style');
          }
        }
      }

      clonedGradCache.set(cacheKey, newId);
      newDefsMarkup.push(serializer.serializeToString(clone));
      clonedGradients++;
      return newId;
    };

    const bakePaintProp = (
      el: Element,
      prop: 'fill' | 'stroke',
      style: Map<string, string>,
      combinedOpacity: number,
      activeBlend: ActiveBlendMode,
      paintOpacity: number
    ) => {
      const hasAttr = el.hasAttribute(prop);
      const hasStyle = style.has(prop);
      const rawVal = (el.getAttribute(prop) ?? style.get(prop) ?? '').trim();
      if (!rawVal || rawVal.toLowerCase() === 'none') return;

      const totalAlpha = Math.max(0, Math.min(1, combinedOpacity * paintOpacity));

      const setPaintValue = (nextVal: string) => {
        if (hasStyle) {
          style.set(prop, nextVal);
        }
        if (hasAttr || !hasStyle) {
          el.setAttribute(prop, nextVal);
        }
      };

      const urlMatch = rawVal.match(urlRefRx);
      if (urlMatch && urlMatch[1]) {
        const newGradId = cloneAndBakeGradient(urlMatch[1], totalAlpha, activeBlend);
        if (newGradId) {
          setPaintValue(`url(#${newGradId})`);
        }
        return;
      }

      if (rawVal.toLowerCase() === 'transparent') {
        setPaintValue('none');
        bakedSolidPaints++;
        return;
      }

      const rgba = parseColorToRgba(rawVal);
      if (!rgba) return;

      const finalAlpha = Math.max(0, Math.min(1, totalAlpha * rgba.a));
      const needsBake = finalAlpha < 0.999 || activeBlend !== 'normal' || /rgba?\(/i.test(rawVal);
      if (!needsBake) return;

      if (finalAlpha <= 0.001) {
        setPaintValue('none');
      } else {
        const bakedHex = preblendColorWithMode(rgba, finalAlpha, activeBlend, targetBgHex);
        setPaintValue(bakedHex);
      }
      bakedSolidPaints++;
    };

    const walkAndBake = (
      el: Element,
      inheritedOpacity: number,
      inheritedBlend: ActiveBlendMode,
      isRootLayerGroup: boolean
    ) => {
      const style = parseStyleMap(el.getAttribute('style'));

      const ownAttrOp = parseOpacityNumber(el.getAttribute('opacity'));
      const ownStyleOp = parseOpacityNumber(style.get('opacity'));
      const ownOp = (ownAttrOp ?? 1) * (ownStyleOp ?? 1);
      const combinedOpacity = Math.max(0, Math.min(1, inheritedOpacity * ownOp));

      const ownBlend = detectElementBlendMode(el);
      const activeBlend: ActiveBlendMode =
        ownBlend && ownBlend !== 'normal' ? ownBlend : inheritedBlend;

      const fillOp =
        (parseOpacityNumber(el.getAttribute('fill-opacity')) ?? 1) *
        (parseOpacityNumber(style.get('fill-opacity')) ?? 1);
      const strokeOp =
        (parseOpacityNumber(el.getAttribute('stroke-opacity')) ?? 1) *
        (parseOpacityNumber(style.get('stroke-opacity')) ?? 1);

      // Strip opacity / fill-opacity / stroke-opacity / mix-blend-mode from element
      if (
        el.hasAttribute('opacity') ||
        style.has('opacity') ||
        el.hasAttribute('fill-opacity') ||
        style.has('fill-opacity') ||
        el.hasAttribute('stroke-opacity') ||
        style.has('stroke-opacity')
      ) {
        strippedOpacities++;
      }
      el.removeAttribute('opacity');
      el.removeAttribute('fill-opacity');
      el.removeAttribute('stroke-opacity');
      style.delete('opacity');
      style.delete('fill-opacity');
      style.delete('stroke-opacity');

      if (el.hasAttribute('mix-blend-mode') || style.has('mix-blend-mode')) {
        strippedBlendModes++;
      }
      el.removeAttribute('mix-blend-mode');
      style.delete('mix-blend-mode');

      // Sanitize legacy _Screen / _Multiply ID suffixes on internal descendants (never rename the target layer ID itself)
      if (!isRootLayerGroup) {
        const elId = el.getAttribute('id');
        if (elId && /_(Screen|Multiply)(?=$|_)/i.test(elId)) {
          const cleanId = elId.replace(/_(Screen|Multiply)(?=$|_)/gi, '_Opaque');
          el.setAttribute('id', cleanId);
        }
      }

      const tag = el.tagName.toLowerCase();
      const isShape =
        tag === 'path' ||
        tag === 'rect' ||
        tag === 'circle' ||
        tag === 'ellipse' ||
        tag === 'polygon' ||
        tag === 'polyline' ||
        tag === 'line';

      if (isShape || el.hasAttribute('fill') || style.has('fill')) {
        // Default SVG fill on shapes without explicit fill is #000000 if baking opacity/blend
        const hasExplicitFill = el.hasAttribute('fill') || style.has('fill');
        if (!hasExplicitFill && isShape && (combinedOpacity < 0.999 || activeBlend !== 'normal')) {
          el.setAttribute('fill', '#000000');
        }
        bakePaintProp(el, 'fill', style, combinedOpacity, activeBlend, fillOp);
      }

      if (el.hasAttribute('stroke') || style.has('stroke')) {
        bakePaintProp(el, 'stroke', style, combinedOpacity, activeBlend, strokeOp);
      }

      if (style.size > 0) {
        el.setAttribute('style', serializeStyleMap(style));
      } else {
        el.removeAttribute('style');
      }

      for (const child of Array.from(el.children)) {
        if (child.tagName.toLowerCase() === 'defs') continue;
        walkAndBake(child, combinedOpacity, activeBlend, false);
      }
    };

    walkAndBake(layerEl, ancestorOpacity, ancestorBlend, true);

    upserts.push({
      id: target.layerId,
      innerSvg: serializeInnerChildren(layerEl),
    });

    bakedLayers.push({
      layerId: target.layerId,
      targetBgHex,
      bakedSolidPaints,
      clonedGradients,
      strippedBlendModes,
      strippedOpacities,
    });
  }

  return {
    upserts,
    defsSvg: newDefsMarkup.join('\n'),
    bakedLayers,
    missingLayerIds,
  };
}

/**
 * Runs the Single-Source-of-Truth `runLayoutPrecisionAudit` purely in Node.js (0ms, zero browser timeouts)
 * using pure-SVG-geometry clip-aware bounding boxes.
 */
export function analyzeLayoutPrecisionInNode(params: {
  svgString: string;
  width?: number;
  height?: number;
  options?: LayoutPrecisionAuditOptions;
}): LayoutPrecisionReport {
  ensureNodeSvgDom();
  const parsed = new DOMParser().parseFromString(params.svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    throw new Error('Failed to parse SVG document for layout precision audit.');
  }
  const dims = getViewBoxDims(svg, params.width ?? 1920, params.height ?? 1080);
  const width = params.width ?? dims.width;
  const height = params.height ?? dims.height;
  const { layers, boundingBoxes } = extractNodeLayersAndBBoxes(svg, width, height);
  return runLayoutPrecisionAudit(
    params.svgString,
    { width, height },
    layers,
    boundingBoxes,
    params.options
  );
}

