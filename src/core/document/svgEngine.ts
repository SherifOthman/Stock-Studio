import { flattenSvgForIllustrator, parseColorToRgba, rgbToHex } from '../audit/stockAudit';
import {
  combineTransformWithMotion,
  evaluateLayerMotion,
  formatSvgTransform,
  normalizeLayerMotion,
} from '../motion/motionEngine';
import {
  ArtboardBackgroundMode,
  ArtboardConfig,
  LayerMotionConfig,
  LayerSvgDetails,
  LayerTransform,
  ParametricShapeKind,
  ShapeMeta,
  StudioDocument,
  VectorLayerMeta,
} from '../types';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function sanitizeLayerId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'Layer_Untitled';
  return /^[0-9-]/.test(cleaned) ? `Layer_${cleaned}` : cleaned;
}

export function displayNameFromId(id: string): string {
  return id.replace(/_/g, ' ').trim() || id;
}

export function sanitizeSvgMarkup(rawSvg: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() === 'parsererror') {
    return rawSvg;
  }

  const forbiddenTags = ['script', 'foreignobject', 'iframe', 'object', 'embed'];
  for (const tag of forbiddenTags) {
    const nodes = Array.from(root.querySelectorAll(tag));
    for (const n of nodes) n.remove();
  }

  const all = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if ((name === 'href' || name === 'xlink:href') && val.startsWith('javascript:')) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return new XMLSerializer().serializeToString(root);
}

export function parseSvgRoot(svgString: string): { doc: Document; svg: Element } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg') {
    const fallbackDoc = parser.parseFromString(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 4000 2250" width="4000" height="2250"></svg>`,
      'image/svg+xml'
    );
    return { doc: fallbackDoc, svg: fallbackDoc.documentElement };
  }
  return { doc, svg };
}

export function serializeSvgRoot(svg: Element): string {
  return new XMLSerializer().serializeToString(svg);
}

function findLayerGroup(svg: Element, layerId: string): Element | null {
  const groups = Array.from(svg.querySelectorAll('g[id]'));
  return groups.find((g) => g.getAttribute('id') === layerId) ?? null;
}

function isManagedLayerGroup(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'g') return false;
  const id = el.getAttribute('id');
  if (!id || id.startsWith('__VM_')) return false;
  if (el.getAttribute('data-vm-internal') === 'true') return false;
  return true;
}

function getAllManagedLayerIds(svg: Element): Set<string> {
  const ids = new Set<string>();
  for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
    if (isManagedLayerGroup(g)) {
      ids.add(g.getAttribute('id') || '');
    }
  }
  return ids;
}

export function extractDefsMarkup(svgString: string): string {
  const { svg } = parseSvgRoot(svgString);
  const defs = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
  if (!defs) return '';
  return new XMLSerializer().serializeToString(defs);
}

/* ============================================================================
 * PARAMETRIC SHAPE GEOMETRY BUILDERS (100% Solid EPS-10 Compliant)
 * ========================================================================== */

export function buildPolygonPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides: number
): string {
  const count = Math.max(3, Math.min(12, Math.round(sides)));
  const pts: string[] = [];
  for (let i = 0; i < count; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI * 2) / count;
    const px = Math.round((cx + Math.cos(angle) * rx) * 10) / 10;
    const py = Math.round((cy + Math.sin(angle) * ry) * 10) / 10;
    pts.push(`${px},${py}`);
  }
  return pts.join(' ');
}

export function buildStarPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  points: number,
  innerRatio: number
): string {
  const count = Math.max(3, Math.min(16, Math.round(points)));
  const ratio = Math.max(0.15, Math.min(0.85, innerRatio));
  const pts: string[] = [];
  for (let i = 0; i < count * 2; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI) / count;
    const mult = i % 2 === 0 ? 1 : ratio;
    const px = Math.round((cx + Math.cos(angle) * rx * mult) * 10) / 10;
    const py = Math.round((cy + Math.sin(angle) * ry * mult) * 10) / 10;
    pts.push(`${px},${py}`);
  }
  return pts.join(' ');
}

export function buildDrawnShapeMarkup(params: {
  kind: ParametricShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  rx?: number;
  sides?: number;
  points?: number;
  innerRatio?: number;
}): { innerSvg: string; defaultName: string; originX: number; originY: number } {
  const left = Math.round(Math.min(params.x1, params.x2) * 10) / 10;
  const top = Math.round(Math.min(params.y1, params.y2) * 10) / 10;
  const width = Math.max(12, Math.round(Math.abs(params.x2 - params.x1) * 10) / 10);
  const height = Math.max(12, Math.round(Math.abs(params.y2 - params.y1) * 10) / 10);
  const cx = Math.round((left + width / 2) * 10) / 10;
  const cy = Math.round((top + height / 2) * 10) / 10;
  const fill = params.fill ?? '#4F7CFF';
  const stroke = params.stroke ?? '#F8FAFC';

  switch (params.kind) {
    case 'rect': {
      const rx = Math.max(0, Math.min(Math.min(width, height) / 2, params.rx ?? 0));
      return {
        defaultName: 'Rectangle',
        originX: cx,
        originY: cy,
        innerSvg: `<rect data-vm-shape="rect" x="${left}" y="${top}" width="${width}" height="${height}" rx="${rx}" ry="${rx}" fill="${fill}" />`,
      };
    }

    case 'ellipse': {
      const rx = Math.round((width / 2) * 10) / 10;
      const ry = Math.round((height / 2) * 10) / 10;
      return {
        defaultName: 'Ellipse',
        originX: cx,
        originY: cy,
        innerSvg: `<ellipse data-vm-shape="ellipse" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" />`,
      };
    }

    case 'polygon': {
      const sides = params.sides ?? 6;
      const rx = Math.round((width / 2) * 10) / 10;
      const ry = Math.round((height / 2) * 10) / 10;
      const pts = buildPolygonPoints(cx, cy, rx, ry, sides);
      return {
        defaultName: sides === 3 ? 'Triangle' : 'Polygon',
        originX: cx,
        originY: cy,
        innerSvg: `<polygon data-vm-shape="polygon" data-vm-cx="${cx}" data-vm-cy="${cy}" data-vm-rx="${rx}" data-vm-ry="${ry}" data-vm-sides="${sides}" points="${pts}" fill="${fill}" />`,
      };
    }

    case 'star': {
      const points = params.points ?? 5;
      const innerRatio = params.innerRatio ?? 0.45;
      const rx = Math.round((width / 2) * 10) / 10;
      const ry = Math.round((height / 2) * 10) / 10;
      const pts = buildStarPoints(cx, cy, rx, ry, points, innerRatio);
      return {
        defaultName: 'Star',
        originX: cx,
        originY: cy,
        innerSvg: `<polygon data-vm-shape="star" data-vm-cx="${cx}" data-vm-cy="${cy}" data-vm-rx="${rx}" data-vm-ry="${ry}" data-vm-points="${points}" data-vm-inner-ratio="${innerRatio}" points="${pts}" fill="${fill}" />`,
      };
    }

    case 'line': {
      const sw = params.strokeWidth ?? 14;
      const x1 = Math.round(params.x1 * 10) / 10;
      const y1 = Math.round(params.y1 * 10) / 10;
      const x2 = Math.round(params.x2 * 10) / 10;
      const y2 = Math.round(params.y2 * 10) / 10;
      return {
        defaultName: 'Line',
        originX: Math.round(((x1 + x2) / 2) * 10) / 10,
        originY: Math.round(((y1 + y2) / 2) * 10) / 10,
        innerSvg: `<line data-vm-shape="line" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" />`,
      };
    }
  }
}

function extractShapeMeta(g: Element): ShapeMeta | undefined {
  const directShapes = Array.from(g.children).filter(
    (c) => !isManagedLayerGroup(c) && c.tagName.toLowerCase() !== 'defs'
  );
  if (directShapes.length !== 1) return undefined;
  const el = directShapes[0];
  const tag = el.tagName.toLowerCase();
  const explicitKind = el.getAttribute('data-vm-shape') as ParametricShapeKind | null;

  if (explicitKind === 'rect' || tag === 'rect') {
    const w = parseFloat(el.getAttribute('width') || '0') || 0;
    const h = parseFloat(el.getAttribute('height') || '0') || 0;
    const rx = parseFloat(el.getAttribute('rx') || '0') || 0;
    const maxRx = Math.max(0, Math.round(Math.min(w, h) / 2));
    return { kind: 'rect', rx: Math.round(rx), maxRx };
  }

  if (explicitKind === 'polygon') {
    const sides = parseInt(el.getAttribute('data-vm-sides') || '6', 10) || 6;
    return { kind: 'polygon', sides };
  }

  if (explicitKind === 'star') {
    const points = parseInt(el.getAttribute('data-vm-points') || '5', 10) || 5;
    const innerRatio = parseFloat(el.getAttribute('data-vm-inner-ratio') || '0.45') || 0.45;
    return { kind: 'star', points, innerRatio };
  }

  if (explicitKind === 'line' || tag === 'line') {
    const sw = parseFloat(el.getAttribute('stroke-width') || '12') || 12;
    return { kind: 'line', strokeWidth: Math.round(sw) };
  }

  if (explicitKind === 'ellipse' || tag === 'ellipse') {
    return { kind: 'ellipse' };
  }

  return undefined;
}

export function updateShapeParamsSvg(
  svgString: string,
  layerId: string,
  params: { rx?: number; sides?: number; points?: number; innerRatio?: number; strokeWidth?: number }
): string {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;

  const directShapes = Array.from(g.children).filter(
    (c) => !isManagedLayerGroup(c) && c.tagName.toLowerCase() !== 'defs'
  );
  if (directShapes.length !== 1) return svgString;
  const el = directShapes[0];
  const tag = el.tagName.toLowerCase();
  const explicitKind = el.getAttribute('data-vm-shape') as ParametricShapeKind | null;

  if ((explicitKind === 'rect' || tag === 'rect') && params.rx !== undefined) {
    const w = parseFloat(el.getAttribute('width') || '0') || 0;
    const h = parseFloat(el.getAttribute('height') || '0') || 0;
    const maxRx = Math.max(0, Math.min(w, h) / 2);
    const clamped = Math.max(0, Math.min(maxRx, Math.round(params.rx)));
    el.setAttribute('rx', String(clamped));
    el.setAttribute('ry', String(clamped));
  }

  if (explicitKind === 'polygon' && params.sides !== undefined) {
    const cx = parseFloat(el.getAttribute('data-vm-cx') || '0') || 0;
    const cy = parseFloat(el.getAttribute('data-vm-cy') || '0') || 0;
    const rx = parseFloat(el.getAttribute('data-vm-rx') || '100') || 100;
    const ry = parseFloat(el.getAttribute('data-vm-ry') || '100') || 100;
    const sides = Math.max(3, Math.min(12, Math.round(params.sides)));
    el.setAttribute('data-vm-sides', String(sides));
    el.setAttribute('points', buildPolygonPoints(cx, cy, rx, ry, sides));
  }

  if (
    explicitKind === 'star' &&
    (params.points !== undefined || params.innerRatio !== undefined)
  ) {
    const cx = parseFloat(el.getAttribute('data-vm-cx') || '0') || 0;
    const cy = parseFloat(el.getAttribute('data-vm-cy') || '0') || 0;
    const rx = parseFloat(el.getAttribute('data-vm-rx') || '100') || 100;
    const ry = parseFloat(el.getAttribute('data-vm-ry') || '100') || 100;
    const points = Math.max(
      3,
      Math.min(16, Math.round(params.points ?? (parseInt(el.getAttribute('data-vm-points') || '5', 10) || 5)))
    );
    const innerRatio = Math.max(
      0.15,
      Math.min(
        0.85,
        params.innerRatio ?? (parseFloat(el.getAttribute('data-vm-inner-ratio') || '0.45') || 0.45)
      )
    );
    el.setAttribute('data-vm-points', String(points));
    el.setAttribute('data-vm-inner-ratio', String(Math.round(innerRatio * 100) / 100));
    el.setAttribute('points', buildStarPoints(cx, cy, rx, ry, points, innerRatio));
  }

  if ((explicitKind === 'line' || tag === 'line') && params.strokeWidth !== undefined) {
    const sw = Math.max(1, Math.min(120, Math.round(params.strokeWidth)));
    el.setAttribute('stroke-width', String(sw));
  }

  return serializeSvgRoot(svg);
}

/**
 * Mirrors a layer horizontally or vertically around its exact visual center without shifting position.
 */
export function flipLayerSvg(
  svgString: string,
  layerId: string,
  axis: 'horizontal' | 'vertical',
  visualCenter?: { x: number; y: number; localCenterX: number; localCenterY: number }
): string {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;

  const t = parseLayerTransform(g, width, height);
  const nextScaleX = axis === 'horizontal' ? -t.scaleX : t.scaleX;
  const nextScaleY = axis === 'vertical' ? -t.scaleY : t.scaleY;

  let nextX = t.x;
  let nextY = t.y;

  // Preserve exact visual center using closed-form center equation
  if (visualCenter) {
    const rad = (t.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const lx = (visualCenter.localCenterX - t.originX) * nextScaleX;
    const ly = (visualCenter.localCenterY - t.originY) * nextScaleY;
    const rotX = lx * cos - ly * sin;
    const rotY = lx * sin + ly * cos;
    nextX = Math.round((visualCenter.x - t.originX - rotX) * 10) / 10;
    nextY = Math.round((visualCenter.y - t.originY - rotY) * 10) / 10;
  }

  writeLayerTransform(g, {
    ...t,
    x: nextX,
    y: nextY,
    scaleX: nextScaleX,
    scaleY: nextScaleY,
  });

  return serializeSvgRoot(svg);
}

/**
 * Arranges a layer within its parent container (front, forward, backward, back).
 */
export function arrangeLayerSvg(
  svgString: string,
  layerId: string,
  action: 'front' | 'forward' | 'backward' | 'back'
): string {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g || !g.parentElement) return svgString;

  const parent = g.parentElement;
  const siblings = Array.from(parent.children).filter(isManagedLayerGroup);
  const idx = siblings.indexOf(g);
  if (idx === -1) return svgString;

  // Remember SVG paint order: last sibling = front-most, first sibling = back-most
  if (action === 'front') {
    parent.appendChild(g);
  } else if (action === 'forward') {
    if (idx < siblings.length - 1) {
      const next = siblings[idx + 1];
      parent.insertBefore(g, next.nextSibling);
    }
  } else if (action === 'backward') {
    if (idx > 0) {
      const prev = siblings[idx - 1];
      parent.insertBefore(g, prev);
    }
  } else if (action === 'back') {
    // Keep BG_* backdrop behind non-BG layers if arranging at root
    const firstNonBg = siblings.find((s) => !(s.getAttribute('id') || '').startsWith('BG_'));
    const anchor =
      parent === svg && !(g.getAttribute('id') || '').startsWith('BG_') && firstNonBg
        ? firstNonBg
        : siblings[0];
    if (anchor && anchor !== g) {
      parent.insertBefore(g, anchor);
    }
  }

  return serializeSvgRoot(svg);
}

export function ensureValidStudioSvg(
  rawSvg: string,
  width: number,
  height: number
): string {
  const sanitized = sanitizeSvgMarkup(rawSvg);
  const { doc, svg } = parseSvgRoot(sanitized);

  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  const usedIds = new Set<string>();
  const strayChildren: Element[] = [];

  for (const child of Array.from(svg.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'defs' || tag === 'title' || tag === 'desc' || tag === 'metadata') {
      continue;
    }
    if (tag === 'g') {
      let id = sanitizeLayerId(child.getAttribute('id') || 'Layer');
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${sanitizeLayerId(child.getAttribute('id') || 'Layer')}_${suffix++}`;
      }
      usedIds.add(id);
      child.setAttribute('id', id);
      if (!child.getAttribute('data-name')) {
        child.setAttribute('data-name', displayNameFromId(id));
      }
    } else {
      strayChildren.push(child);
    }
  }

  if (strayChildren.length > 0) {
    let mainId = 'Layer_Main';
    let suffix = 2;
    while (usedIds.has(mainId)) {
      mainId = `Layer_Main_${suffix++}`;
    }
    const g = doc.createElementNS(SVG_NS, 'g');
    g.setAttribute('id', mainId);
    g.setAttribute('data-name', displayNameFromId(mainId));
    for (const stray of strayChildren) {
      g.appendChild(stray);
    }
    svg.appendChild(g);
  }

  return serializeSvgRoot(svg);
}

function getDefaultTransform(artboardWidth = 4000, artboardHeight = 2250): LayerTransform {
  return {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    originX: artboardWidth / 2,
    originY: artboardHeight / 2,
  };
}

function parseLayerTransform(
  g: Element,
  artboardWidth: number,
  artboardHeight: number
): LayerTransform {
  const def = getDefaultTransform(artboardWidth, artboardHeight);
  const hasVmAttrs =
    g.hasAttribute('data-vm-x') ||
    g.hasAttribute('data-vm-y') ||
    g.hasAttribute('data-vm-sx') ||
    g.hasAttribute('data-vm-rot');

  if (hasVmAttrs) {
    const sx = parseFloat(g.getAttribute('data-vm-sx') || '1');
    const sy = parseFloat(g.getAttribute('data-vm-sy') || '1');
    return {
      x: parseFloat(g.getAttribute('data-vm-x') || '0') || 0,
      y: parseFloat(g.getAttribute('data-vm-y') || '0') || 0,
      scaleX: Number.isFinite(sx) && sx !== 0 ? sx : 1,
      scaleY: Number.isFinite(sy) && sy !== 0 ? sy : 1,
      rotation: parseFloat(g.getAttribute('data-vm-rot') || '0') || 0,
      originX: g.hasAttribute('data-vm-ox')
        ? parseFloat(g.getAttribute('data-vm-ox') || String(def.originX))
        : def.originX,
      originY: g.hasAttribute('data-vm-oy')
        ? parseFloat(g.getAttribute('data-vm-oy') || String(def.originY))
        : def.originY,
    };
  }

  const transformAttr = g.getAttribute('transform') || '';
  const translateMatch = transformAttr.match(/translate\(\s*([-\d.]+)(?:[\s,]+([-\d.]+))?\s*\)/);
  const rotateMatch = transformAttr.match(/rotate\(\s*([-\d.]+)/);
  const scaleMatch = transformAttr.match(/scale\(\s*([-\d.]+)(?:[\s,]+([-\d.]+))?\s*\)/);

  return {
    x: translateMatch ? parseFloat(translateMatch[1]) || 0 : 0,
    y: translateMatch && translateMatch[2] ? parseFloat(translateMatch[2]) || 0 : 0,
    scaleX: scaleMatch ? parseFloat(scaleMatch[1]) || 1 : 1,
    scaleY: scaleMatch ? parseFloat(scaleMatch[2] ?? scaleMatch[1]) || 1 : 1,
    rotation: rotateMatch ? parseFloat(rotateMatch[1]) || 0 : 0,
    originX: def.originX,
    originY: def.originY,
  };
}

function writeLayerTransform(g: Element, t: LayerTransform): void {
  g.setAttribute('data-vm-x', String(Math.round(t.x * 100) / 100));
  g.setAttribute('data-vm-y', String(Math.round(t.y * 100) / 100));
  g.setAttribute('data-vm-sx', String(Math.round(t.scaleX * 10000) / 10000));
  g.setAttribute('data-vm-sy', String(Math.round(t.scaleY * 10000) / 10000));
  g.setAttribute('data-vm-rot', String(Math.round(t.rotation * 100) / 100));
  g.setAttribute('data-vm-ox', String(Math.round(t.originX * 100) / 100));
  g.setAttribute('data-vm-oy', String(Math.round(t.originY * 100) / 100));

  const str = formatSvgTransform(t);
  if (str) {
    g.setAttribute('transform', str);
  } else {
    g.removeAttribute('transform');
  }
}

function parseStyleColors(styleStr: string | null): string[] {
  if (!styleStr) return [];
  const colors: string[] = [];
  for (const part of styleStr.split(';')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const prop = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (prop === 'fill' || prop === 'stroke' || prop === 'stop-color') {
        const rgba = parseColorToRgba(val);
        if (rgba) colors.push(rgbToHex(rgba.r, rgba.g, rgba.b));
      }
    }
  }
  return colors;
}

function extractGradientIds(g: Element): string[] {
  const ids = new Set<string>();
  const all = [g, ...Array.from(g.querySelectorAll('*'))];
  for (const el of all) {
    for (const attr of ['fill', 'stroke', 'style']) {
      const val = el.getAttribute(attr);
      if (!val) continue;
      const matches = val.matchAll(/url\(#([^)]+)\)/g);
      for (const m of matches) {
        if (m[1]) ids.add(m[1]);
      }
    }
  }
  return Array.from(ids);
}

export function extractColorsFromLayer(svg: Element, g: Element): string[] {
  const unique = new Set<string>();
  const elements = [g, ...Array.from(g.querySelectorAll('*'))];

  for (const el of elements) {
    for (const attr of ['fill', 'stroke', 'stop-color']) {
      const val = el.getAttribute(attr);
      const rgba = parseColorToRgba(val);
      if (rgba) {
        unique.add(rgbToHex(rgba.r, rgba.g, rgba.b));
      }
    }
    for (const c of parseStyleColors(el.getAttribute('style'))) {
      unique.add(c);
    }
  }

  const gradIds = extractGradientIds(g);
  for (const gid of gradIds) {
    const gradEl = svg.querySelector(`[id="${CSS.escape(gid)}"]`);
    if (gradEl) {
      for (const stop of Array.from(gradEl.querySelectorAll('stop'))) {
        const rgba = parseColorToRgba(stop.getAttribute('stop-color'));
        if (rgba) unique.add(rgbToHex(rgba.r, rgba.g, rgba.b));
        for (const c of parseStyleColors(stop.getAttribute('style'))) {
          unique.add(c);
        }
      }
    }
  }

  return Array.from(unique);
}

export function getViewBoxDimensions(svg: Element): { width: number; height: number } {
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const w = parseFloat(svg.getAttribute('width') || '4000') || 4000;
  const h = parseFloat(svg.getAttribute('height') || '2250') || 2250;
  return { width: w, height: h };
}

export function extractLayers(
  svgString: string,
  motions: Record<string, LayerMotionConfig> = {},
  lockedLayers: Record<string, boolean> = {}
): VectorLayerMeta[] {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const serializer = new XMLSerializer();
  const layers: VectorLayerMeta[] = [];

  function walkGroup(g: Element, parentId: string | null, depth: number): void {
    const id = g.getAttribute('id') || 'Layer';
    const name = g.getAttribute('data-name') || displayNameFromId(id);
    const visible = g.getAttribute('display') !== 'none';
    const transform = parseLayerTransform(g, width, height);
    const colors = extractColorsFromLayer(svg, g);
    const elementCount = g.querySelectorAll(
      'path,rect,circle,ellipse,polygon,polyline,line,text,image'
    ).length;

    const childGroups = Array.from(g.children).filter(isManagedLayerGroup);
    const childIds = childGroups.map((c) => c.getAttribute('id') || '');
    const isGroup = g.getAttribute('data-vm-group') === 'true' || childGroups.length > 0;
    const shapeMeta = isGroup ? undefined : extractShapeMeta(g);

    const previewClone = g.cloneNode(true) as Element;
    previewClone.removeAttribute('display');
    const thumbnailMarkup = serializer.serializeToString(previewClone);

    layers.push({
      id,
      name,
      parentId,
      depth,
      isGroup,
      childIds,
      visible,
      locked: Boolean(lockedLayers[id]),
      transform,
      colors,
      elementCount,
      motion: normalizeLayerMotion(motions[id]),
      shapeMeta,
      thumbnailMarkup,
    });

    for (const child of childGroups) {
      walkGroup(child, id, depth + 1);
    }
  }

  for (const child of Array.from(svg.children)) {
    if (isManagedLayerGroup(child)) {
      walkGroup(child, null, 0);
    }
  }

  return layers;
}

function getOrCreateDefs(doc: Document, svg: Element): Element {
  let defs = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
  if (!defs) {
    defs = doc.createElementNS(SVG_NS, 'defs');
    svg.insertBefore(defs, svg.firstChild);
  }
  return defs;
}

function appendMarkupInto(doc: Document, target: Element, innerMarkup: string): void {
  const wrapped = sanitizeSvgMarkup(`<svg xmlns="${SVG_NS}">${innerMarkup}</svg>`);
  const fragDoc = new DOMParser().parseFromString(wrapped, 'image/svg+xml');
  const fragRoot = fragDoc.documentElement;
  if (!fragRoot || fragRoot.tagName.toLowerCase() === 'parsererror') return;

  for (const node of Array.from(fragRoot.children)) {
    target.appendChild(doc.importNode(node, true));
  }
}

export function getLayerSvgDetails(
  svgString: string,
  layerId: string
): LayerSvgDetails | null {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const g = findLayerGroup(svg, layerId);
  if (!g) return null;

  const serializer = new XMLSerializer();
  const id = g.getAttribute('id') || layerId;
  const name = g.getAttribute('data-name') || displayNameFromId(id);
  const parentEl = g.parentElement;
  const parentId =
    parentEl && parentEl !== svg && isManagedLayerGroup(parentEl)
      ? parentEl.getAttribute('id') || null
      : null;
  const childGroups = Array.from(g.children).filter(isManagedLayerGroup);
  const childIds = childGroups.map((c) => c.getAttribute('id') || '');
  const isGroup = g.getAttribute('data-vm-group') === 'true' || childGroups.length > 0;
  const visible = g.getAttribute('display') !== 'none';
  const colors = extractColorsFromLayer(svg, g);
  const elementCount = g.querySelectorAll(
    'path,rect,circle,ellipse,polygon,polyline,line,text,image'
  ).length;
  const transform = parseLayerTransform(g, width, height);
  const innerSvg = Array.from(g.childNodes)
    .map((node) => serializer.serializeToString(node))
    .join('');
  const outerSvg = serializer.serializeToString(g);

  return {
    id,
    name,
    parentId,
    isGroup,
    childIds,
    visible,
    colors,
    elementCount,
    transform,
    innerSvg,
    outerSvg,
  };
}

export function createBlankStudioSvg(
  width: number,
  height: number,
  backgroundColor = '#0D1220'
): string {
  const ox = Math.round(width / 2);
  const oy = Math.round(height / 2);
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <defs></defs>
  <g id="BG_Backdrop" data-name="Background" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="${ox}" data-vm-oy="${oy}">
    <rect x="0" y="0" width="${width}" height="${height}" fill="${backgroundColor}" />
  </g>
</svg>`;
}

export function upsertLayerSvg(
  svgString: string,
  input: {
    id: string;
    name?: string;
    parentId?: string;
    innerSvg: string;
    defsSvg?: string;
    transform?: Partial<LayerTransform>;
    insertIndex?: number;
  }
): { svgString: string; layerId: string; parentId: string | null } {
  const { doc, svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const layerId = sanitizeLayerId(input.id);

  if (input.defsSvg && input.defsSvg.trim()) {
    const defs = getOrCreateDefs(doc, svg);
    const tempWrap = `<svg xmlns="${SVG_NS}">${sanitizeSvgMarkup(input.defsSvg)}</svg>`;
    const tempDoc = new DOMParser().parseFromString(tempWrap, 'image/svg+xml');
    for (const defChild of Array.from(tempDoc.documentElement.children)) {
      const defId = defChild.getAttribute('id');
      if (defId) {
        const existingDef = defs.querySelector(`[id="${CSS.escape(defId)}"]`);
        if (existingDef) existingDef.remove();
      }
      defs.appendChild(doc.importNode(defChild, true));
    }
  }

  let targetParent: Element = svg;
  let resolvedParentId: string | null = null;
  if (input.parentId) {
    const foundParent = findLayerGroup(svg, input.parentId);
    if (!foundParent) {
      throw new Error(`Parent group "${input.parentId}" not found`);
    }
    targetParent = foundParent;
    resolvedParentId = foundParent.getAttribute('id') || input.parentId;
  }

  const existing = findLayerGroup(svg, layerId);
  if (existing && targetParent !== svg && existing.contains(targetParent)) {
    throw new Error(`Cannot nest layer "${layerId}" inside its own descendant "${resolvedParentId}"`);
  }

  const g = existing ?? doc.createElementNS(SVG_NS, 'g');
  g.setAttribute('id', layerId);
  g.setAttribute(
    'data-name',
    input.name?.trim() || g.getAttribute('data-name') || displayNameFromId(layerId)
  );

  while (g.firstChild) g.removeChild(g.firstChild);
  appendMarkupInto(doc, g, input.innerSvg);

  // If the upserted innerSvg contains child managed <g id="..."> layers, mark this container as a group
  const nestedManagedChildren = Array.from(g.children).filter(isManagedLayerGroup);
  if (nestedManagedChildren.length > 0) {
    g.setAttribute('data-vm-group', 'true');
  }

  if (input.transform) {
    const current = parseLayerTransform(g, width, height);
    writeLayerTransform(g, { ...current, ...input.transform });
  } else if (!existing) {
    writeLayerTransform(g, getDefaultTransform(width, height));
  }

  const shouldReparent =
    !existing ||
    (input.parentId !== undefined && existing.parentElement !== targetParent) ||
    input.insertIndex !== undefined;

  if (shouldReparent) {
    const container =
      input.parentId !== undefined ? targetParent : existing?.parentElement ?? targetParent;
    if (container !== svg) {
      container.setAttribute('data-vm-group', 'true');
    }
    const gChildren = Array.from(container.children).filter(
      (c) => isManagedLayerGroup(c) && c !== g
    );
    if (
      input.insertIndex !== undefined &&
      input.insertIndex >= 0 &&
      input.insertIndex < gChildren.length
    ) {
      container.insertBefore(g, gChildren[input.insertIndex]);
    } else {
      container.appendChild(g);
    }
  }

  const actualParent = g.parentElement;
  const finalParentId =
    actualParent && actualParent !== svg && isManagedLayerGroup(actualParent)
      ? actualParent.getAttribute('id') || null
      : null;

  return { svgString: serializeSvgRoot(svg), layerId, parentId: finalParentId };
}

export function updateLayerTransformSvg(
  svgString: string,
  layerId: string,
  partial: Partial<LayerTransform>
): string {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;

  const current = parseLayerTransform(g, width, height);
  writeLayerTransform(g, { ...current, ...partial });
  return serializeSvgRoot(svg);
}

export function batchUpdateTransformsSvg(
  svgString: string,
  updates: Array<{ layerId: string; transform: Partial<LayerTransform> }>
): string {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);

  for (const item of updates) {
    const g = findLayerGroup(svg, item.layerId);
    if (!g) continue;
    const current = parseLayerTransform(g, width, height);
    writeLayerTransform(g, { ...current, ...item.transform });
  }
  return serializeSvgRoot(svg);
}

function replaceColorInElement(el: Element, targetHex: string, newHex: string): boolean {
  let changed = false;
  const normalizedTarget = targetHex.toUpperCase();

  for (const attr of ['fill', 'stroke', 'stop-color']) {
    const val = el.getAttribute(attr);
    const rgba = parseColorToRgba(val);
    if (rgba && rgbToHex(rgba.r, rgba.g, rgba.b) === normalizedTarget) {
      el.setAttribute(attr, newHex);
      changed = true;
    }
  }

  const style = el.getAttribute('style');
  if (style) {
    const parts = style.split(';').map((p) => {
      const idx = p.indexOf(':');
      if (idx <= 0) return p;
      const prop = p.slice(0, idx).trim().toLowerCase();
      const val = p.slice(idx + 1).trim();
      if (prop === 'fill' || prop === 'stroke' || prop === 'stop-color') {
        const rgba = parseColorToRgba(val);
        if (rgba && rgbToHex(rgba.r, rgba.g, rgba.b) === normalizedTarget) {
          changed = true;
          return `${prop}:${newHex}`;
        }
      }
      return p;
    });
    if (changed) el.setAttribute('style', parts.join(';'));
  }

  return changed;
}

export function recolorLayerSvg(
  svgString: string,
  layerId: string,
  fromColor: string,
  toColor: string
): string {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;

  const fromParsed = parseColorToRgba(fromColor);
  const toParsed = parseColorToRgba(toColor);
  if (!fromParsed || !toParsed) return svgString;

  const fromHex = rgbToHex(fromParsed.r, fromParsed.g, fromParsed.b);
  const toHex = rgbToHex(toParsed.r, toParsed.g, toParsed.b);

  const elements = [g, ...Array.from(g.querySelectorAll('*'))];
  for (const el of elements) {
    replaceColorInElement(el, fromHex, toHex);
  }

  const gradIds = extractGradientIds(g);
  for (const gid of gradIds) {
    const grad = svg.querySelector(`[id="${CSS.escape(gid)}"]`);
    if (grad) {
      for (const stop of Array.from(grad.querySelectorAll('stop'))) {
        replaceColorInElement(stop, fromHex, toHex);
      }
    }
  }

  return serializeSvgRoot(svg);
}

export function reorderLayersSvg(svgString: string, orderedLayerIds: string[]): string {
  const { svg } = parseSvgRoot(svgString);
  const layerMap = new Map<string, Element>();
  const existingGroups = Array.from(svg.children).filter(isManagedLayerGroup);

  for (const g of existingGroups) {
    const id = g.getAttribute('id');
    if (id) layerMap.set(id, g);
  }

  const seen = new Set<string>();
  for (const id of orderedLayerIds) {
    const g = layerMap.get(id);
    if (g) {
      svg.appendChild(g);
      seen.add(id);
    }
  }
  for (const g of existingGroups) {
    const id = g.getAttribute('id') || '';
    if (!seen.has(id)) {
      svg.appendChild(g);
    }
  }

  return serializeSvgRoot(svg);
}

export function moveLayerInTreeSvg(
  svgString: string,
  sourceLayerId: string,
  targetLayerId: string,
  position: 'before' | 'after' | 'inside'
): string {
  if (sourceLayerId === targetLayerId) return svgString;
  const { svg } = parseSvgRoot(svgString);
  const sourceEl = findLayerGroup(svg, sourceLayerId);
  const targetEl = findLayerGroup(svg, targetLayerId);
  if (!sourceEl || !targetEl) return svgString;

  if (sourceEl.contains(targetEl)) return svgString;

  if (position === 'inside') {
    targetEl.setAttribute('data-vm-group', 'true');
    targetEl.appendChild(sourceEl);
  } else {
    const parent = targetEl.parentNode;
    if (!parent) return svgString;
    if (position === 'before') {
      parent.insertBefore(sourceEl, targetEl);
    } else {
      parent.insertBefore(sourceEl, targetEl.nextSibling);
    }
  }

  return serializeSvgRoot(svg);
}

export function groupLayersSvg(
  svgString: string,
  layerIds: string[],
  groupName?: string,
  options?: { groupId?: string; parentId?: string }
): { svgString: string; groupId: string | null } {
  const { doc, svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);

  const uniqueIds = Array.from(new Set(layerIds));
  const elements = uniqueIds
    .map((id) => findLayerGroup(svg, id))
    .filter((el): el is Element => el !== null);

  const topSelected = elements.filter(
    (el) => !elements.some((other) => other !== el && other.contains(el))
  );

  if (topSelected.length === 0) {
    return { svgString, groupId: null };
  }

  const anchorEl = topSelected[topSelected.length - 1];
  let targetParent: Element = anchorEl.parentElement ?? svg;
  if (options?.parentId) {
    const explicitParent = findLayerGroup(svg, options.parentId);
    if (!explicitParent) {
      throw new Error(`Parent group "${options.parentId}" not found`);
    }
    if (topSelected.some((el) => el.contains(explicitParent))) {
      throw new Error(`Cannot place group inside one of its own members ("${options.parentId}")`);
    }
    targetParent = explicitParent;
    targetParent.setAttribute('data-vm-group', 'true');
  }

  const existingIds = getAllManagedLayerIds(svg);
  const desiredBase = options?.groupId?.trim() || groupName?.trim() || 'Group';
  let groupId = sanitizeLayerId(desiredBase);
  let suffix = 1;
  while (existingIds.has(groupId)) {
    groupId = `${sanitizeLayerId(desiredBase)}_${suffix++}`;
  }

  const groupEl = doc.createElementNS(SVG_NS, 'g');
  groupEl.setAttribute('id', groupId);
  groupEl.setAttribute('data-name', groupName?.trim() || displayNameFromId(groupId));
  groupEl.setAttribute('data-vm-group', 'true');
  writeLayerTransform(groupEl, getDefaultTransform(width, height));

  if (options?.parentId) {
    targetParent.appendChild(groupEl);
  } else {
    targetParent.insertBefore(groupEl, anchorEl.nextSibling);
  }

  const orderedAll = Array.from(svg.querySelectorAll('g[id]'));
  const sortedSelected = topSelected.sort(
    (a, b) => orderedAll.indexOf(a) - orderedAll.indexOf(b)
  );
  for (const el of sortedSelected) {
    groupEl.appendChild(el);
  }

  return { svgString: serializeSvgRoot(svg), groupId };
}

export function ungroupLayerSvg(
  svgString: string,
  groupId: string
): { svgString: string; childIds: string[] } {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const groupEl = findLayerGroup(svg, groupId);
  if (!groupEl || !groupEl.parentNode) {
    return { svgString, childIds: [] };
  }

  const childGroups = Array.from(groupEl.children).filter(isManagedLayerGroup);
  if (childGroups.length === 0) {
    return { svgString, childIds: [] };
  }

  const parentTransform = parseLayerTransform(groupEl, width, height);
  const hoistedIds: string[] = [];

  for (const child of childGroups) {
    const ct = parseLayerTransform(child, width, height);
    writeLayerTransform(child, {
      ...ct,
      x: ct.x + parentTransform.x,
      y: ct.y + parentTransform.y,
      scaleX: ct.scaleX * parentTransform.scaleX,
      scaleY: ct.scaleY * parentTransform.scaleY,
      rotation: ct.rotation + parentTransform.rotation,
    });
    groupEl.parentNode.insertBefore(child, groupEl);
    hoistedIds.push(child.getAttribute('id') || '');
  }

  if (groupEl.children.length === 0) {
    groupEl.remove();
  } else {
    groupEl.removeAttribute('data-vm-group');
  }

  return { svgString: serializeSvgRoot(svg), childIds: hoistedIds };
}

export function setLayerVisibilitySvg(
  svgString: string,
  layerId: string,
  visible: boolean
): string {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;

  if (visible) {
    g.removeAttribute('display');
  } else {
    g.setAttribute('display', 'none');
  }

  return serializeSvgRoot(svg);
}

export function renameLayerSvg(
  svgString: string,
  layerId: string,
  newName: string
): { svgString: string; newLayerId: string } {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return { svgString, newLayerId: layerId };

  const existingIds = getAllManagedLayerIds(svg);
  existingIds.delete(layerId);

  let nextId = sanitizeLayerId(newName);
  let suffix = 2;
  while (existingIds.has(nextId)) {
    nextId = `${sanitizeLayerId(newName)}_${suffix++}`;
  }

  g.setAttribute('id', nextId);
  g.setAttribute('data-name', newName.trim() || displayNameFromId(nextId));
  return { svgString: serializeSvgRoot(svg), newLayerId: nextId };
}

export function duplicateLayerSvg(
  svgString: string,
  layerId: string,
  options?: {
    newId?: string;
    newName?: string;
    offsetX?: number;
    offsetY?: number;
    parentId?: string;
  }
): { svgString: string; duplicatedLayerId: string | null } {
  const { svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const g = findLayerGroup(svg, layerId);
  if (!g || !g.parentNode) return { svgString, duplicatedLayerId: null };

  const existingIds = getAllManagedLayerIds(svg);

  const desiredId = options?.newId?.trim()
    ? sanitizeLayerId(options.newId)
    : `${layerId}_Copy`;
  let copyId = desiredId;
  let suffix = 2;
  while (existingIds.has(copyId)) {
    copyId = `${desiredId}_${suffix++}`;
  }
  existingIds.add(copyId);

  const clone = g.cloneNode(true) as Element;
  clone.setAttribute('id', copyId);
  const baseName = g.getAttribute('data-name') || displayNameFromId(layerId);
  clone.setAttribute('data-name', options?.newName?.trim() || `${baseName} Copy`);

  for (const nested of Array.from(clone.querySelectorAll('g[id]'))) {
    const oldChildId = nested.getAttribute('id') || 'Layer';
    let nextChildId = `${oldChildId}_Copy`;
    let cSuffix = 2;
    while (existingIds.has(nextChildId)) {
      nextChildId = `${oldChildId}_Copy_${cSuffix++}`;
    }
    existingIds.add(nextChildId);
    nested.setAttribute('id', nextChildId);
  }

  const t = parseLayerTransform(clone, width, height);
  const hasCustomOffset = options?.offsetX !== undefined || options?.offsetY !== undefined;
  const defaultOffset = Math.round(Math.min(width, height) * 0.03);
  const dx = hasCustomOffset ? options?.offsetX ?? 0 : defaultOffset;
  const dy = hasCustomOffset ? options?.offsetY ?? 0 : defaultOffset;
  writeLayerTransform(clone, { ...t, x: t.x + dx, y: t.y + dy });

  if (options?.parentId) {
    const targetParent = findLayerGroup(svg, options.parentId);
    if (!targetParent) {
      throw new Error(`Parent group "${options.parentId}" not found`);
    }
    targetParent.setAttribute('data-vm-group', 'true');
    targetParent.appendChild(clone);
  } else if (g.nextSibling) {
    g.parentNode.insertBefore(clone, g.nextSibling);
  } else {
    g.parentNode.appendChild(clone);
  }

  return { svgString: serializeSvgRoot(svg), duplicatedLayerId: copyId };
}

export function deleteLayerSvg(svgString: string, layerId: string): string {
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return svgString;
  g.remove();
  return serializeSvgRoot(svg);
}

export function resizeArtboardSvg(
  svgString: string,
  newWidth: number,
  newHeight: number
): string {
  const { svg } = parseSvgRoot(svgString);
  const { width: oldW, height: oldH } = getViewBoxDimensions(svg);

  svg.setAttribute('viewBox', `0 0 ${newWidth} ${newHeight}`);
  svg.setAttribute('width', String(newWidth));
  svg.setAttribute('height', String(newHeight));

  if (oldW === newWidth && oldH === newHeight) {
    return serializeSvgRoot(svg);
  }

  const dxCenter = Math.round(((newWidth - oldW) / 2) * 10) / 10;
  const dyCenter = Math.round(((newHeight - oldH) / 2) * 10) / 10;

  for (const child of Array.from(svg.children)) {
    if (!isManagedLayerGroup(child)) continue;
    const id = child.getAttribute('id') || '';

    if (id.startsWith('BG_')) {
      // Re-fit dedicated background layer to cover the new artboard cleanly
      const rects = Array.from(child.querySelectorAll('rect'));
      for (const r of rects) {
        const rx = parseFloat(r.getAttribute('x') || '0') || 0;
        const ry = parseFloat(r.getAttribute('y') || '0') || 0;
        const rw = parseFloat(r.getAttribute('width') || '0') || 0;
        const rh = parseFloat(r.getAttribute('height') || '0') || 0;
        if (rx <= 1 && ry <= 1 && rw >= oldW * 0.95 && rh >= oldH * 0.95) {
          r.setAttribute('x', '0');
          r.setAttribute('y', '0');
          r.setAttribute('width', String(newWidth));
          r.setAttribute('height', String(newHeight));
        }
      }

      // Re-fit default studio guide lines if present on BG_Studio_Backdrop
      if (id === 'BG_Studio_Backdrop') {
        const lines = Array.from(child.querySelectorAll('line'));
        if (lines.length === 6) {
          const padX = Math.round(newWidth * 0.055);
          const padY = Math.round(newHeight * 0.08);
          const cx = Math.round(newWidth / 2);
          const cy = Math.round(newHeight / 2);
          lines[0].setAttribute('x1', String(padX));
          lines[0].setAttribute('y1', String(padY));
          lines[0].setAttribute('x2', String(newWidth - padX));
          lines[0].setAttribute('y2', String(padY));
          lines[1].setAttribute('x1', String(padX));
          lines[1].setAttribute('y1', String(newHeight - padY));
          lines[1].setAttribute('x2', String(newWidth - padX));
          lines[1].setAttribute('y2', String(newHeight - padY));
          lines[2].setAttribute('x1', String(padX));
          lines[2].setAttribute('y1', String(padY));
          lines[2].setAttribute('x2', String(padX));
          lines[2].setAttribute('y2', String(newHeight - padY));
          lines[3].setAttribute('x1', String(newWidth - padX));
          lines[3].setAttribute('y1', String(padY));
          lines[3].setAttribute('x2', String(newWidth - padX));
          lines[3].setAttribute('y2', String(newHeight - padY));
          lines[4].setAttribute('x1', String(cx));
          lines[4].setAttribute('y1', String(padY));
          lines[4].setAttribute('x2', String(cx));
          lines[4].setAttribute('y2', String(newHeight - padY));
          lines[5].setAttribute('x1', String(padX));
          lines[5].setAttribute('y1', String(cy));
          lines[5].setAttribute('x2', String(newWidth - padX));
          lines[5].setAttribute('y2', String(cy));
        }
      }

      writeLayerTransform(child, {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        originX: newWidth / 2,
        originY: newHeight / 2,
      });
      continue;
    }

    // NEVER shrink or rescale user/foreground layers — only preserve relative center!
    const t = parseLayerTransform(child, oldW, oldH);
    writeLayerTransform(child, {
      ...t,
      x: Math.round((t.x + dxCenter) * 10) / 10,
      y: Math.round((t.y + dyCenter) * 10) / 10,
    });
  }

  return serializeSvgRoot(svg);
}

export function getContrastingVectorColor(bgHex: string): string {
  const parsed = parseColorToRgba(bgHex);
  if (!parsed) return '#E2E8F0';
  const lum = (0.299 * parsed.r + 0.587 * parsed.g + 0.114 * parsed.b) / 255;
  return lum > 0.55 ? '#0F172A' : '#E2E8F0';
}

export function insertAssetAsLayer(
  svgString: string,
  asset: { name: string; svg: string; defaultColor?: string },
  artboard: { width: number; height: number; backgroundColor?: string },
  options?: { x?: number; y?: number; scale?: number; targetSize?: number }
): { svgString: string; layerId: string } {
  const { doc, svg } = parseSvgRoot(svgString);
  const sanitizedAsset = sanitizeSvgMarkup(asset.svg);
  const assetDoc = new DOMParser().parseFromString(sanitizedAsset, 'image/svg+xml');
  const assetRoot = assetDoc.documentElement;

  if (!assetRoot || assetRoot.tagName.toLowerCase() !== 'svg') {
    throw new Error('Asset is not a valid SVG document');
  }

  const vbAttr = assetRoot.getAttribute('viewBox');
  let vx = 0;
  let vy = 0;
  let vw = 24;
  let vh = 24;

  if (vbAttr) {
    const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      [vx, vy, vw, vh] = parts;
    }
  } else {
    vw = parseFloat(assetRoot.getAttribute('width') || '24') || 24;
    vh = parseFloat(assetRoot.getAttribute('height') || '24') || 24;
  }

  const prefix = `ast_${Date.now().toString(36)}_`;
  const idMap = new Map<string, string>();
  for (const el of Array.from(assetRoot.querySelectorAll('[id]'))) {
    const oldId = el.getAttribute('id');
    if (oldId) {
      const nextId = `${prefix}${oldId}`;
      idMap.set(oldId, nextId);
      el.setAttribute('id', nextId);
    }
  }
  if (idMap.size > 0) {
    for (const el of Array.from(assetRoot.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        let val = attr.value;
        let updated = false;
        for (const [oldId, nextId] of idMap.entries()) {
          if (val.includes(`#${oldId}`)) {
            val = val.replaceAll(`#${oldId}`, `#${nextId}`);
            updated = true;
          }
        }
        if (updated) el.setAttribute(attr.name, val);
      }
    }
  }

  const studioDefs = getOrCreateDefs(doc, svg);
  for (const defsEl of Array.from(assetRoot.querySelectorAll('defs'))) {
    for (const defChild of Array.from(defsEl.children)) {
      studioDefs.appendChild(doc.importNode(defChild, true));
    }
    defsEl.remove();
  }

  const fallbackColor =
    asset.defaultColor || getContrastingVectorColor(artboard.backgroundColor || '#0D1220');
  const rootStroke = assetRoot.getAttribute('stroke');
  const rootFill = assetRoot.getAttribute('fill');
  const rootStrokeWidth = assetRoot.getAttribute('stroke-width');
  const rootStrokeLinecap = assetRoot.getAttribute('stroke-linecap');
  const rootStrokeLinejoin = assetRoot.getAttribute('stroke-linejoin');

  const allAssetEls = Array.from(assetRoot.querySelectorAll('*'));
  for (const el of allAssetEls) {
    if (el.tagName.toLowerCase() === 'g' && el.hasAttribute('id')) {
      el.setAttribute('data-vm-internal', 'true');
    }
    const fill = el.getAttribute('fill');
    const stroke = el.getAttribute('stroke');
    if (fill === 'currentColor') el.setAttribute('fill', fallbackColor);
    if (stroke === 'currentColor') el.setAttribute('stroke', fallbackColor);

    const style = el.getAttribute('style');
    if (style && style.includes('currentColor')) {
      el.setAttribute('style', style.replaceAll('currentColor', fallbackColor));
    }
  }

  const existingIds = getAllManagedLayerIds(svg);
  const baseId = sanitizeLayerId(`Asset_${asset.name}`);
  let layerId = baseId;
  let suffix = 2;
  while (existingIds.has(layerId)) {
    layerId = `${baseId}_${suffix++}`;
  }

  const targetSize =
    options?.targetSize ?? Math.min(artboard.width, artboard.height) * 0.28 * (options?.scale ?? 1);
  const fitScale = targetSize / Math.max(vw, vh);
  const centerX = options?.x ?? artboard.width / 2;
  const centerY = options?.y ?? artboard.height / 2;

  const layerGroup = doc.createElementNS(SVG_NS, 'g');
  layerGroup.setAttribute('id', layerId);
  layerGroup.setAttribute('data-name', asset.name);

  const innerWrap = doc.createElementNS(SVG_NS, 'g');
  innerWrap.setAttribute('data-vm-internal', 'true');
  const tx = Math.round((centerX - (vw * fitScale) / 2 - vx * fitScale) * 100) / 100;
  const ty = Math.round((centerY - (vh * fitScale) / 2 - vy * fitScale) * 100) / 100;
  innerWrap.setAttribute(
    'transform',
    `translate(${tx} ${ty}) scale(${Math.round(fitScale * 10000) / 10000})`
  );

  if (rootFill) {
    innerWrap.setAttribute('fill', rootFill === 'currentColor' ? fallbackColor : rootFill);
  }
  if (rootStroke) {
    innerWrap.setAttribute('stroke', rootStroke === 'currentColor' ? fallbackColor : rootStroke);
  }
  if (rootStrokeWidth) innerWrap.setAttribute('stroke-width', rootStrokeWidth);
  if (rootStrokeLinecap) innerWrap.setAttribute('stroke-linecap', rootStrokeLinecap);
  if (rootStrokeLinejoin) innerWrap.setAttribute('stroke-linejoin', rootStrokeLinejoin);

  const hasExplicitPaint =
    Boolean(rootFill || rootStroke) ||
    allAssetEls.some((el) => el.hasAttribute('fill') || el.hasAttribute('stroke'));
  if (!hasExplicitPaint) {
    innerWrap.setAttribute('fill', fallbackColor);
  }

  for (const child of Array.from(assetRoot.children)) {
    innerWrap.appendChild(doc.importNode(child, true));
  }

  layerGroup.appendChild(innerWrap);

  writeLayerTransform(layerGroup, {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    originX: centerX,
    originY: centerY,
  });

  svg.appendChild(layerGroup);
  return { svgString: serializeSvgRoot(svg), layerId };
}

export function buildAnimatedSvgFrame(
  svgString: string,
  motions: Record<string, LayerMotionConfig>,
  t: number,
  seamlessLoop: boolean,
  backgroundMode: ArtboardBackgroundMode,
  backgroundColor: string
): string {
  const { doc, svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const refSize = Math.min(width, height);

  applyBackgroundOverride(doc, svg, width, height, backgroundMode, backgroundColor);

  for (const child of Array.from(svg.querySelectorAll('g[id]'))) {
    if (!isManagedLayerGroup(child)) continue;
    const id = child.getAttribute('id') || '';
    const motion = motions[id];
    if (!motion || !motion.enabled || (motion.preset === 'none' && !motion.customKeyframes?.length)) {
      continue;
    }

    const base = parseLayerTransform(child, width, height);
    const delta = evaluateLayerMotion(motion, t, seamlessLoop, refSize);
    const combined = combineTransformWithMotion(base, delta);
    const transformStr = formatSvgTransform(combined);
    if (transformStr) {
      child.setAttribute('transform', transformStr);
    } else {
      child.removeAttribute('transform');
    }
    if (delta.opacityMult < 0.999) {
      child.setAttribute('opacity', String(Math.round(delta.opacityMult * 1000) / 1000));
    }
  }

  return serializeSvgRoot(svg);
}

function applyBackgroundOverride(
  doc: Document,
  svg: Element,
  width: number,
  height: number,
  backgroundMode: ArtboardBackgroundMode,
  backgroundColor: string
): void {
  if (backgroundMode === 'solid') return;

  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() === 'g') {
      const id = child.getAttribute('id') || '';
      if (id.startsWith('BG_')) {
        child.setAttribute('display', 'none');
      }
    }
  }

  if (backgroundMode === 'black' || backgroundMode === 'chroma-green') {
    const fillHex = backgroundMode === 'black' ? '#000000' : '#00FF00';
    const bgRect = doc.createElementNS(SVG_NS, 'rect');
    bgRect.setAttribute('id', '__VM_EXPORT_BG__');
    bgRect.setAttribute('x', '0');
    bgRect.setAttribute('y', '0');
    bgRect.setAttribute('width', String(width));
    bgRect.setAttribute('height', String(height));
    bgRect.setAttribute('fill', fillHex);

    const defs = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
    if (defs && defs.nextSibling) {
      svg.insertBefore(bgRect, defs.nextSibling);
    } else {
      svg.insertBefore(bgRect, svg.firstChild);
    }
  }
  void backgroundColor;
}

export function prepareExportSvg(
  svgString: string,
  options: {
    backgroundMode: ArtboardBackgroundMode;
    backgroundColor: string;
    flattenOpacity: boolean;
    includeHiddenLayers?: boolean;
  }
): string {
  let working = svgString;

  if (options.flattenOpacity) {
    working = flattenSvgForIllustrator(working, options.backgroundColor, {
      removeFilters: true,
      stripInternalAttrs: true,
    }).svgString;
  }

  const { doc, svg } = parseSvgRoot(working);
  const { width, height } = getViewBoxDimensions(svg);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  applyBackgroundOverride(
    doc,
    svg,
    width,
    height,
    options.backgroundMode,
    options.backgroundColor
  );

  for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.startsWith('data-vm-') || attr.name === 'data-name') {
        el.removeAttribute(attr.name);
      }
    }
    const styleAttr = el.getAttribute('style');
    if (styleAttr && (styleAttr.includes('transform') || styleAttr.includes('currentColor'))) {
      const cleaned = styleAttr
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s && !/^transform(-origin)?\s*:/i.test(s))
        .map((s) => s.replaceAll('currentColor', '#F8FAFC'))
        .join(';');
      if (cleaned) el.setAttribute('style', cleaned);
      else el.removeAttribute('style');
    }
  }

  if (!options.includeHiddenLayers) {
    for (const child of Array.from(svg.querySelectorAll('g[display="none"]'))) {
      child.remove();
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeSvgRoot(svg)}`;
}

export function createDefaultStudioDocument(): StudioDocument {
  const width = 4000;
  const height = 2250;

  const svgString = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4000 2250" width="4000" height="2250">
  <defs>
    <linearGradient id="bg_slate_grad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0D1220" />
      <stop offset="55%" stop-color="#131B2E" />
      <stop offset="100%" stop-color="#0E1525" />
    </linearGradient>
    <linearGradient id="cobalt_slab_grad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#3B82F6" />
      <stop offset="100%" stop-color="#1D4ED8" />
    </linearGradient>
    <linearGradient id="coral_arc_grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#FF6B4A" />
      <stop offset="100%" stop-color="#F59E0B" />
    </linearGradient>
    <linearGradient id="ivory_prism_grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#F8FAFC" />
      <stop offset="100%" stop-color="#CBD5E1" />
    </linearGradient>
  </defs>

  <g id="BG_Studio_Backdrop" data-name="Studio Backdrop" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2000" data-vm-oy="1125">
    <rect x="0" y="0" width="4000" height="2250" fill="url(#bg_slate_grad)" />
    <line x1="220" y1="180" x2="3780" y2="180" stroke="#1E2942" stroke-width="3" />
    <line x1="220" y1="2070" x2="3780" y2="2070" stroke="#1E2942" stroke-width="3" />
    <line x1="220" y1="180" x2="220" y2="2070" stroke="#1E2942" stroke-width="3" />
    <line x1="3780" y1="180" x2="3780" y2="2070" stroke="#1E2942" stroke-width="3" />
    <line x1="2000" y1="180" x2="2000" y2="2070" stroke="#192338" stroke-width="2" stroke-dasharray="14 14" />
    <line x1="220" y1="1125" x2="3780" y2="1125" stroke="#192338" stroke-width="2" stroke-dasharray="14 14" />
  </g>

  <g id="Layer_Orbital_Tracks" data-name="Orbital Tracks" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2000" data-vm-oy="1125">
    <circle cx="2000" cy="1125" r="810" fill="none" stroke="#22304F" stroke-width="4" />
    <circle cx="2000" cy="1125" r="640" fill="none" stroke="#2B3D66" stroke-width="4" stroke-dasharray="28 18" />
    <circle cx="2000" cy="1125" r="460" fill="none" stroke="#365085" stroke-width="5" />
    <path d="M 1190 1125 A 810 810 0 0 1 2000 315" fill="none" stroke="#4F7CFF" stroke-width="10" stroke-linecap="round" />
    <path d="M 2810 1125 A 810 810 0 0 1 2000 1935" fill="none" stroke="#FF6B4A" stroke-width="10" stroke-linecap="round" />
  </g>

  <g id="Layer_Architectural_Planes" data-name="Architectural Planes" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="1950" data-vm-oy="1150">
    <polygon points="940,1480 1620,660 2180,660 1500,1480" fill="#18243E" stroke="#2F4678" stroke-width="4" />
    <polygon points="1540,1640 2260,780 2960,780 2240,1640" fill="url(#cobalt_slab_grad)" />
    <polygon points="2260,780 2960,780 2960,840 2260,840" fill="#60A5FA" />
  </g>

  <g id="Layer_Focal_Core" data-name="Focal Core" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2000" data-vm-oy="1125">
    <circle cx="2000" cy="1125" r="290" fill="url(#ivory_prism_grad)" />
    <path d="M 2000 835 A 290 290 0 0 1 2290 1125 L 2000 1125 Z" fill="#0F172A" />
    <circle cx="2000" cy="1125" r="140" fill="url(#coral_arc_grad)" />
    <circle cx="2000" cy="1125" r="56" fill="#0D1220" />
  </g>

  <g id="Layer_Satellite_Nodes" data-name="Satellite Nodes" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2000" data-vm-oy="1125">
    <circle cx="2572" cy="553" r="58" fill="#F59E0B" />
    <circle cx="2572" cy="553" r="24" fill="#0D1220" />
    <circle cx="1360" cy="1580" r="44" fill="#38BDF8" />
    <rect x="2750" y="1390" width="124" height="124" rx="20" fill="#F8FAFC" />
    <rect x="2784" y="1424" width="56" height="56" rx="10" fill="#3B82F6" />
    <polygon points="1160,640 1245,786 1075,786" fill="#FF6B4A" />
  </g>

  <g id="Layer_Precision_Accents" data-name="Precision Accents" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2000" data-vm-oy="1125">
    <rect x="3040" y="340" width="480" height="18" rx="9" fill="#3B82F6" />
    <rect x="3040" y="384" width="320" height="18" rx="9" fill="#2A3B61" />
    <rect x="3040" y="428" width="210" height="18" rx="9" fill="#FF6B4A" />
    <circle cx="480" cy="1820" r="14" fill="#F8FAFC" />
    <circle cx="536" cy="1820" r="14" fill="#4F7CFF" />
    <circle cx="592" cy="1820" r="14" fill="#F59E0B" />
    <circle cx="648" cy="1820" r="14" fill="#FF6B4A" />
    <rect x="466" y="1874" width="340" height="12" rx="6" fill="#253454" />
  </g>
</svg>`;

  const artboard: ArtboardConfig = {
    preset: '16:9-4k',
    width,
    height,
    backgroundMode: 'solid',
    backgroundColor: '#0D1220',
  };

  return {
    id: 'doc_orbital_01',
    name: 'Orbital Geometry 01',
    artboard,
    svgString,
    motions: {
      Layer_Orbital_Tracks: {
        preset: 'rotate',
        enabled: true,
        intensity: 1,
        speed: 1,
        phaseOffset: 0,
        easing: 'linear',
      },
      Layer_Focal_Core: {
        preset: 'pulse',
        enabled: true,
        intensity: 0.9,
        speed: 1,
        phaseOffset: 0,
        easing: 'sine',
      },
      Layer_Satellite_Nodes: {
        preset: 'float',
        enabled: true,
        intensity: 1.1,
        speed: 1,
        phaseOffset: 0.25,
        easing: 'sine',
      },
      Layer_Architectural_Planes: {
        preset: 'drift',
        enabled: true,
        intensity: 0.45,
        speed: 1,
        phaseOffset: 0.1,
        easing: 'ease-in-out',
      },
    },
    lockedLayers: {
      BG_Studio_Backdrop: true,
    },
    updatedAt: Date.now(),
  };
}
