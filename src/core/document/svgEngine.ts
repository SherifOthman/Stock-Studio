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
  ClipboardLayerItem,
  GradientStop,
  LayerFillStyle,
  LayerMotionConfig,
  LayerPaintStyle,
  LayerSemanticRole,
  LayerStrokeStyle,
  LayerSvgDetails,
  LayerTransform,
  ParametricShapeKind,
  ShapeMeta,
  StudioDocument,
  VectorLayerMeta,
} from '../types';
import {
  decomposeMatrixToLayerTransform,
  layerTransformToMatrix,
  parseSvgTransformAttrToMatrix,
} from './transformMatrix';
import {
  applyMatrix2D,
  getElementWorldMatrix2D,
  invertMatrix2D,
  isIdentityMatrix2D,
  parseSvgPathCommands,
  roundSvgPathDataNumbers,
  transformLocalBoundsByMatrix2D,
} from './svgPathTokens';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function sanitizeLayerId(raw: string): string {
  let stripped = raw.trim();
  // Strip repeated Layer_/Asset_ and leading numeric prefixes (e.g. "00_Background", "01_Layer_Hero")
  let prev = '';
  while (stripped !== prev) {
    prev = stripped;
    stripped = stripped
      .replace(/^(?:Layer|Asset)(?:_\d+)?[_\s-]+/i, '')
      .replace(/^\d+[_\s-]+/, '');
  }
  const cleaned = stripped
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'Artwork';
  return /^[0-9-]/.test(cleaned) ? `Item_${cleaned}` : cleaned;
}

export function displayNameFromId(id: string): string {
  return (
    id
      .replace(/^(?:Layer|Asset)(?:_\d+)?_+/i, '')
      .replace(/^\d+_+/, '')
      .replace(/_/g, ' ')
      .trim() || id
  );
}

let svgEngineMeasureHost: HTMLDivElement | null = null;

function getSvgEngineMeasureHost(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (svgEngineMeasureHost && document.body.contains(svgEngineMeasureHost)) {
    return svgEngineMeasureHost;
  }
  const host = document.createElement('div');
  host.setAttribute('data-vm-svg-measure', 'true');
  host.style.cssText =
    'position:fixed;left:-99999px;top:-99999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;';
  document.body.appendChild(host);
  svgEngineMeasureHost = host;
  return host;
}

function measureGroupLocalBBoxCenter(
  svg: Element,
  g: Element,
  artboardWidth: number,
  artboardHeight: number
): { x: number; y: number } | null {
  const host = getSvgEngineMeasureHost();
  if (!host) return null;

  try {
    const tempSvg = document.createElementNS(SVG_NS, 'svg');
    tempSvg.setAttribute('viewBox', `0 0 ${artboardWidth} ${artboardHeight}`);
    tempSvg.setAttribute('width', String(artboardWidth));
    tempSvg.setAttribute('height', String(artboardHeight));
    tempSvg.style.width = `${artboardWidth}px`;
    tempSvg.style.height = `${artboardHeight}px`;

    const defs = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
    if (defs) {
      tempSvg.appendChild(document.importNode(defs, true));
    }

    const clonedG = document.importNode(g, true) as unknown as SVGGElement;
    clonedG.removeAttribute('transform');
    clonedG.removeAttribute('display');
    clonedG.removeAttribute('visibility');
    tempSvg.appendChild(clonedG);

    host.textContent = '';
    host.appendChild(tempSvg);

    const raw = clonedG.getBBox();
    if (
      !Number.isFinite(raw.x) ||
      !Number.isFinite(raw.y) ||
      !Number.isFinite(raw.width) ||
      !Number.isFinite(raw.height) ||
      (raw.width === 0 && raw.height === 0)
    ) {
      return null;
    }

    return {
      x: Math.round((raw.x + raw.width / 2) * 100) / 100,
      y: Math.round((raw.y + raw.height / 2) * 100) / 100,
    };
  } catch {
    return null;
  } finally {
    host.textContent = '';
  }
}

function getStyleOrAttrValue(el: Element, prop: string): string | null {
  const style = el.getAttribute('style');
  if (style) {
    const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = style.match(new RegExp(`(?:^|;)\\s*${escaped}\\s*:\\s*([^;]+)`, 'i'));
    if (match && match[1]) {
      const val = match[1].trim();
      if (val) return val;
    }
  }
  const attr = el.getAttribute(prop);
  return attr && attr.trim() ? attr.trim() : null;
}

function getInheritedSvgProp(leaf: Element, prop: string): string | null {
  let curr: Element | null = leaf;
  while (curr) {
    const val = getStyleOrAttrValue(curr, prop);
    if (val !== null && val.toLowerCase() !== 'inherit') {
      return val;
    }
    if (curr.tagName.toLowerCase() === 'svg') break;
    curr = curr.parentElement;
  }
  return null;
}

/**
 * Returns world-space padding to add around a leaf's raw geometry bounds to account for
 * visible stroke expansion (half stroke-width + cap/miter margin for stroked paths/shapes).
 */
function getLeafWorldStrokePadding(
  leaf: Element,
  worldMat:
    | { a: number; b: number; c: number; d: number }
    | readonly [number, number, number, number, ...number[]]
): number {
  const stroke = getInheritedSvgProp(leaf, 'stroke');
  if (!stroke) return 0;
  const strokeNorm = stroke.toLowerCase();
  if (strokeNorm === 'none' || strokeNorm === 'transparent') return 0;

  const strokeOpacityRaw = getInheritedSvgProp(leaf, 'stroke-opacity');
  if (strokeOpacityRaw !== null) {
    const strokeOpacity = Number.parseFloat(strokeOpacityRaw);
    if (Number.isFinite(strokeOpacity) && strokeOpacity <= 0) return 0;
  }

  const strokeWidthRaw = getInheritedSvgProp(leaf, 'stroke-width');
  const strokeWidth = strokeWidthRaw !== null ? Number.parseFloat(strokeWidthRaw) : 1;
  if (!Number.isFinite(strokeWidth) || strokeWidth <= 0) return 0;

  const vectorEffect = getStyleOrAttrValue(leaf, 'vector-effect');
  const isNonScaling = vectorEffect?.toLowerCase() === 'non-scaling-stroke';
  let scale = 1;
  if (!isNonScaling) {
    const ma = 'a' in worldMat ? worldMat.a : worldMat[0];
    const mb = 'a' in worldMat ? worldMat.b : worldMat[1];
    const mc = 'a' in worldMat ? worldMat.c : worldMat[2];
    const md = 'a' in worldMat ? worldMat.d : worldMat[3];
    const sx = Math.hypot(ma, mb);
    const sy = Math.hypot(mc, md);
    const maxScale = Math.max(sx, sy);
    if (Number.isFinite(maxScale) && maxScale > 0) {
      scale = maxScale;
    }
  }

  const tag = leaf.tagName.toLowerCase();
  // Circles/ellipses have no caps or miter corners, so exact stroke expansion is 0.5 * strokeWidth.
  // Paths, polygons, polylines, rects, and lines include cap/miter expansion margin (full strokeWidth).
  const factor = tag === 'circle' || tag === 'ellipse' ? 0.5 : 1.0;
  return strokeWidth * factor * scale;
}

function measureTopLevelOverflowingGroupIndices(
  svg: Element,
  width: number,
  height: number
): Set<number> {
  const overflowing = new Set<number>();
  const host = getSvgEngineMeasureHost();
  const topGroups = Array.from(svg.children).filter((c) => c.tagName.toLowerCase() === 'g');
  if (topGroups.length === 0) return overflowing;
  const checkAnalyticalOverflow = (gEl: Element): boolean => {
    const tolerance = 0.5;
    const isPointOutside = (px: number, py: number, pad = 0): boolean =>
      px - pad < -tolerance ||
      py - pad < -tolerance ||
      px + pad > width + tolerance ||
      py + pad > height + tolerance;

    const getCumulativeMatrix = (leaf: Element): { a: number; b: number; c: number; d: number; e: number; f: number } => {
      const chain: Element[] = [];
      let curr: Element | null = leaf;
      while (curr && curr.tagName.toLowerCase() !== 'svg') {
        chain.push(curr);
        if (curr === gEl) break;
        curr = curr.parentElement;
      }
      chain.reverse();
      let a = 1;
      let b = 0;
      let c = 0;
      let d = 1;
      let e = 0;
      let f = 0;
      for (const node of chain) {
        const tf = node.getAttribute('transform');
        if (!tf || !tf.trim()) continue;
        try {
          const m = parseSvgTransformAttrToMatrix(tf);
          const na = a * m.a + c * m.b;
          const nb = b * m.a + d * m.b;
          const nc = a * m.c + c * m.d;
          const nd = b * m.c + d * m.d;
          const ne = a * m.e + c * m.f + e;
          const nf = b * m.e + d * m.f + f;
          a = na;
          b = nb;
          c = nc;
          d = nd;
          e = ne;
          f = nf;
        } catch {
          // Ignore malformed transform
        }
      }
      return { a, b, c, d, e, f };
    };

    const checkPt = (
      m: { a: number; b: number; c: number; d: number; e: number; f: number },
      x: number,
      y: number,
      pad = 0
    ): boolean => {
      const wx = m.a * x + m.c * y + m.e;
      const wy = m.b * x + m.d * y + m.f;
      return isPointOutside(wx, wy, pad);
    };

    const leaves = Array.from(
      gEl.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line')
    );
    for (const leaf of leaves) {
      if (leaf.closest('defs')) continue;
      const tag = leaf.tagName.toLowerCase();
      const m = getCumulativeMatrix(leaf);
      const pad = getLeafWorldStrokePadding(leaf, m);
      const checkLeafPt = (x: number, y: number): boolean => checkPt(m, x, y, pad);
      if (tag === 'rect') {
        const x = Number.parseFloat(leaf.getAttribute('x') || '0');
        const y = Number.parseFloat(leaf.getAttribute('y') || '0');
        const w = Number.parseFloat(leaf.getAttribute('width') || '0');
        const h = Number.parseFloat(leaf.getAttribute('height') || '0');
        if (
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(w) &&
          Number.isFinite(h) &&
          w > 0 &&
          h > 0 &&
          (checkLeafPt(x, y) ||
            checkLeafPt(x + w, y) ||
            checkLeafPt(x, y + h) ||
            checkLeafPt(x + w, y + h))
        ) {
          return true;
        }
      } else if (tag === 'circle') {
        const cx = Number.parseFloat(leaf.getAttribute('cx') || '0');
        const cy = Number.parseFloat(leaf.getAttribute('cy') || '0');
        const r = Number.parseFloat(leaf.getAttribute('r') || '0');
        if (
          Number.isFinite(cx) &&
          Number.isFinite(cy) &&
          Number.isFinite(r) &&
          r > 0 &&
          (checkLeafPt(cx - r, cy) ||
            checkLeafPt(cx + r, cy) ||
            checkLeafPt(cx, cy - r) ||
            checkLeafPt(cx, cy + r))
        ) {
          return true;
        }
      } else if (tag === 'ellipse') {
        const cx = Number.parseFloat(leaf.getAttribute('cx') || '0');
        const cy = Number.parseFloat(leaf.getAttribute('cy') || '0');
        const rx = Number.parseFloat(leaf.getAttribute('rx') || '0');
        const ry = Number.parseFloat(leaf.getAttribute('ry') || '0');
        if (
          Number.isFinite(cx) &&
          Number.isFinite(cy) &&
          Number.isFinite(rx) &&
          Number.isFinite(ry) &&
          (checkLeafPt(cx - rx, cy) ||
            checkLeafPt(cx + rx, cy) ||
            checkLeafPt(cx, cy - ry) ||
            checkLeafPt(cx, cy + ry))
        ) {
          return true;
        }
      } else if (tag === 'line') {
        const x1 = Number.parseFloat(leaf.getAttribute('x1') || '0');
        const y1 = Number.parseFloat(leaf.getAttribute('y1') || '0');
        const x2 = Number.parseFloat(leaf.getAttribute('x2') || '0');
        const y2 = Number.parseFloat(leaf.getAttribute('y2') || '0');
        if (checkLeafPt(x1, y1) || checkLeafPt(x2, y2)) {
          return true;
        }
      } else if (tag === 'polygon' || tag === 'polyline') {
        const nums = (leaf.getAttribute('points') || '').match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi);
        if (nums) {
          for (let i = 0; i + 1 < nums.length; i += 2) {
            const px = Number.parseFloat(nums[i]);
            const py = Number.parseFloat(nums[i + 1]);
            if (checkLeafPt(px, py)) {
              return true;
            }
          }
        }
      } else if (tag === 'path') {
        const d = leaf.getAttribute('d') || '';
        const commands = parseSvgPathCommands(d);
        let curX = 0;
        let curY = 0;
        let startX = 0;
        let startY = 0;
        for (const { upper, rel, args } of commands) {
          if (upper === 'Z') {
            curX = startX;
            curY = startY;
          } else if (upper === 'M' || upper === 'L' || upper === 'T') {
            const [x, y] = args;
            curX = rel ? curX + x : x;
            curY = rel ? curY + y : y;
            if (upper === 'M') {
              startX = curX;
              startY = curY;
            }
            if (checkLeafPt(curX, curY)) return true;
          } else if (upper === 'H') {
            curX = rel ? curX + args[0] : args[0];
            if (checkLeafPt(curX, curY)) return true;
          } else if (upper === 'V') {
            curY = rel ? curY + args[0] : args[0];
            if (checkLeafPt(curX, curY)) return true;
          } else if (upper === 'C') {
            const [x1, y1, x2, y2, x, y] = args;
            const wx1 = rel ? curX + x1 : x1;
            const wy1 = rel ? curY + y1 : y1;
            const wx2 = rel ? curX + x2 : x2;
            const wy2 = rel ? curY + y2 : y2;
            curX = rel ? curX + x : x;
            curY = rel ? curY + y : y;
            if (checkLeafPt(wx1, wy1) || checkLeafPt(wx2, wy2) || checkLeafPt(curX, curY)) return true;
          } else if (upper === 'S' || upper === 'Q') {
            const [x1, y1, x, y] = args;
            const wx1 = rel ? curX + x1 : x1;
            const wy1 = rel ? curY + y1 : y1;
            curX = rel ? curX + x : x;
            curY = rel ? curY + y : y;
            if (checkLeafPt(wx1, wy1) || checkLeafPt(curX, curY)) return true;
          } else if (upper === 'A') {
            const [, , , , , x, y] = args;
            curX = rel ? curX + x : x;
            curY = rel ? curY + y : y;
            if (checkLeafPt(curX, curY)) return true;
          }
        }
      }
    }
    return false;
  };

  if (!host) {
    topGroups.forEach((gEl, idx) => {
      if (checkAnalyticalOverflow(gEl)) overflowing.add(idx);
    });
    return overflowing;
  }

  let measuredAnyViaDom = false;
  try {
    const imported = document.importNode(svg, true) as unknown as SVGSVGElement;
    imported.setAttribute('viewBox', `0 0 ${width} ${height}`);
    imported.setAttribute('width', String(width));
    imported.setAttribute('height', String(height));
    imported.style.width = `${width}px`;
    imported.style.height = `${height}px`;

    host.textContent = '';
    host.appendChild(imported);

    const rootCtm = typeof imported.getCTM === 'function' ? imported.getCTM() : null;
    let invRootCtm: DOMMatrix | null = null;
    if (rootCtm) {
      const det = rootCtm.a * rootCtm.d - rootCtm.b * rootCtm.c;
      if (Math.abs(det) > 1e-8) {
        invRootCtm = rootCtm.inverse();
      }
    }

    const importedTopGroups = Array.from(imported.children).filter(
      (c) => c.tagName.toLowerCase() === 'g'
    );

    const tolerance = 0.5;
    importedTopGroups.forEach((gEl, idx) => {
      const leaves = Array.from(
        gEl.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line,text,image,use')
      );
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      for (const leaf of leaves) {
        if (leaf.closest('defs')) continue;
        try {
          const gfx = leaf as SVGGraphicsElement;
          if (typeof gfx.getBBox !== 'function') continue;
          const raw = gfx.getBBox();
          if (
            !Number.isFinite(raw.x) ||
            !Number.isFinite(raw.y) ||
            !Number.isFinite(raw.width) ||
            !Number.isFinite(raw.height) ||
            (raw.width === 0 && raw.height === 0)
          ) {
            continue;
          }
          measuredAnyViaDom = true;
          const leafCtm = typeof gfx.getCTM === 'function' ? gfx.getCTM() : null;
          const rel = invRootCtm && leafCtm ? invRootCtm.multiply(leafCtm) : new DOMMatrix();
          const strokePad = getLeafWorldStrokePadding(leaf, rel);
          const pts = [
            new DOMPoint(raw.x, raw.y).matrixTransform(rel),
            new DOMPoint(raw.x + raw.width, raw.y).matrixTransform(rel),
            new DOMPoint(raw.x, raw.y + raw.height).matrixTransform(rel),
            new DOMPoint(raw.x + raw.width, raw.y + raw.height).matrixTransform(rel),
          ];
          for (const pt of pts) {
            if (pt.x - strokePad < minX) minX = pt.x - strokePad;
            if (pt.x + strokePad > maxX) maxX = pt.x + strokePad;
            if (pt.y - strokePad < minY) minY = pt.y - strokePad;
            if (pt.y + strokePad > maxY) maxY = pt.y + strokePad;
          }
        } catch {
          // Skip non-measurable leaf
        }
      }

      if (
        Number.isFinite(minX) &&
        Number.isFinite(minY) &&
        (minX < -tolerance ||
          minY < -tolerance ||
          maxX > width + tolerance ||
          maxY > height + tolerance)
      ) {
        overflowing.add(idx);
      }
    });
  } catch {
    // Fallback to analytical overflow detection below
  } finally {
    host.textContent = '';
  }

  if (!measuredAnyViaDom) {
    topGroups.forEach((gEl, idx) => {
      if (checkAnalyticalOverflow(gEl)) overflowing.add(idx);
    });
  }

  return overflowing;
}

export function sanitizeSvgMarkup(rawSvg: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() === 'parsererror') {
    return rawSvg;
  }

  const forbiddenTags = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed']);
  // Note: XML/SVG querySelectorAll is case-sensitive, so camelCase <foreignObject> or <SCRIPT>
  // bypasses querySelectorAll('foreignobject'). Walk all elements and compare lowercased localName.
  const allNodes = Array.from(root.querySelectorAll('*'));
  for (const node of allNodes) {
    const tag = (node.localName || node.tagName).toLowerCase();
    if (forbiddenTags.has(tag)) {
      node.remove();
    }
  }

  const remaining = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const el of remaining) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const normalizedVal = attr.value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if (
        (name === 'href' || name === 'xlink:href') &&
        (normalizedVal.startsWith('javascript:') || normalizedVal.startsWith('data:text/html'))
      ) {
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
      `<svg xmlns="${SVG_NS}" viewBox="0 0 5334 3000" width="5334" height="3000"></svg>`,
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

/**
 * Collects all `#id` references (via `url(#id)`, `href="#id"`, `xlink:href="#id"`) on `el` and its descendants.
 */
function collectIdReferences(root: Element): Set<string> {
  const refs = new Set<string>();
  const urlRegex = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi;
  const nodes = [root, ...Array.from(root.querySelectorAll('*'))];

  for (const el of nodes) {
    for (const attr of Array.from(el.attributes)) {
      const val = attr.value;
      if (val.includes('url(')) {
        urlRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = urlRegex.exec(val)) !== null) {
          if (m[1]) refs.add(m[1]);
        }
      }
      const lowerName = attr.name.toLowerCase();
      if ((lowerName === 'href' || lowerName === 'xlink:href') && val.startsWith('#')) {
        refs.add(val.slice(1));
      }
    }
  }
  return refs;
}

/**
 * Transitively collects all `<defs>` entries referenced by `targetEl` (and its descendants)
 * via `url(#id)`, `href="#id"`, or `xlink:href="#id"` and serializes them cleanly without `<defs>` wrapper.
 */
export function extractReferencedDefsMarkup(svg: Element, targetEl: Element): string {
  const defsList = Array.from(svg.querySelectorAll('defs'));
  if (defsList.length === 0) return '';

  const defEntriesById = new Map<string, Element>();
  const orderedEntries: Element[] = [];
  for (const defs of defsList) {
    for (const child of Array.from(defs.children)) {
      orderedEntries.push(child);
      const id = child.getAttribute('id');
      if (id) defEntriesById.set(id, child);
      for (const nested of Array.from(child.querySelectorAll('[id]'))) {
        const nid = nested.getAttribute('id');
        if (nid) defEntriesById.set(nid, child);
      }
    }
  }
  if (orderedEntries.length === 0) return '';

  const reachableEntries = new Set<Element>();
  const visitedIds = new Set<string>();
  const queue = Array.from(collectIdReferences(targetEl));

  while (queue.length > 0) {
    const refId = queue.pop()!;
    if (visitedIds.has(refId)) continue;
    visitedIds.add(refId);
    const entry = defEntriesById.get(refId);
    if (!entry) continue;
    if (!reachableEntries.has(entry)) {
      reachableEntries.add(entry);
      for (const nestedRef of collectIdReferences(entry)) {
        if (!visitedIds.has(nestedRef)) {
          queue.push(nestedRef);
        }
      }
    }
  }

  if (reachableEntries.size === 0) return '';
  const serializer = new XMLSerializer();
  return orderedEntries
    .filter((entry) => reachableEntries.has(entry))
    .map((entry) =>
      serializer
        .serializeToString(entry)
        .replace(/\s+xmlns(?:(?::svg))?="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    )
    .join('\n');
}

/**
 * Non-destructively filters an SVG document string so only the specified `isolatedLayerIds`
 * (along with their ancestor `<g>` transform/clip wrappers, their full descendant subtrees,
 * and `<defs>`) remain visible. `BG_*` backdrops are excluded unless explicitly listed in
 * `isolatedLayerIds` (or an ancestor/descendant of a listed layer).
 */
export function filterSvgToIsolatedLayers(
  svgString: string,
  isolatedLayerIds: string[]
): string {
  const targetIds = new Set(isolatedLayerIds.map((id) => id.trim()).filter(Boolean));
  if (targetIds.size === 0) return svgString;

  const { svg } = parseSvgRoot(svgString);
  svg.setAttribute('xmlns', SVG_NS);

  const matchedGroups = Array.from(svg.querySelectorAll('g[id]')).filter((g) => {
    if (g.closest('defs')) return false;
    const id = g.getAttribute('id');
    return Boolean(id && targetIds.has(id));
  });

  const keepNodes = new Set<Element>();
  const forceVisibleNodes = new Set<Element>();

  for (const g of matchedGroups) {
    keepNodes.add(g);
    forceVisibleNodes.add(g);
    for (const desc of Array.from(g.querySelectorAll('*'))) {
      keepNodes.add(desc);
    }
    let parent = g.parentElement;
    while (parent && parent !== svg) {
      keepNodes.add(parent);
      forceVisibleNodes.add(parent);
      parent = parent.parentElement;
    }
  }

  const NON_VISUAL_ROOT_TAGS = new Set(['defs', 'title', 'desc', 'metadata', 'style']);

  const pruneChildren = (container: Element) => {
    for (const child of Array.from(container.children)) {
      const tag = child.tagName.toLowerCase();
      if (container === svg && NON_VISUAL_ROOT_TAGS.has(tag)) {
        continue;
      }
      if (!keepNodes.has(child)) {
        child.remove();
        continue;
      }
      if (forceVisibleNodes.has(child)) {
        if (child.getAttribute('display') === 'none') {
          child.removeAttribute('display');
        }
        if (child.getAttribute('visibility') === 'hidden') {
          child.removeAttribute('visibility');
        }
      }
      // Recurse into ancestor wrappers so non-isolated siblings are pruned,
      // while matched target groups retain their full descendant subtrees intact.
      if (!matchedGroups.includes(child)) {
        pruneChildren(child);
      }
    }
  };

  pruneChildren(svg);
  return serializeSvgRoot(svg);
}

/**
 * Prepares an offscreen isolated SVG snapshot for rasterization onto a 2D canvas:
 * 1. Sets exact cropped `viewBox` + output `width`/`height`.
 * 2. Strips CSS `isolation` / `transition` inline styles from the root `<svg>` and ancestor
 *    `<g>` wrappers so `mix-blend-mode: screen` / `multiply` cannot be trapped inside an
 *    isolated child stacking context.
 * 3. Injects a `viewBox`-aligned backdrop `<rect x="viewX" y="viewY" width="viewW" height="viewH">`
 *    directly inside the `<svg>` right after `<defs>` (solid hex OR inline SVG checkerboard
 *    `<pattern>`) so `mix-blend-mode: screen` / `multiply` always composite against real
 *    backdrop pixels rather than transparent alpha.
 */
export function prepareIsolatedSnapshotSvg(
  svgString: string,
  options: {
    viewBox: { x: number; y: number; width: number; height: number };
    outputWidth: number;
    outputHeight: number;
    backdropMode: 'document' | 'solid' | 'checkerboard';
    backdropColor?: string;
  }
): string {
  const { doc, svg } = parseSvgRoot(svgString);
  const vx = Number.isFinite(options.viewBox.x) ? options.viewBox.x : 0;
  const vy = Number.isFinite(options.viewBox.y) ? options.viewBox.y : 0;
  const vw = Math.max(1, Number.isFinite(options.viewBox.width) ? options.viewBox.width : 1);
  const vh = Math.max(1, Number.isFinite(options.viewBox.height) ? options.viewBox.height : 1);
  const outW = Math.max(2, Math.round(options.outputWidth));
  const outH = Math.max(2, Math.round(options.outputHeight));

  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `${vx} ${vy} ${vw} ${vh}`);
  svg.setAttribute('width', String(outW));
  svg.setAttribute('height', String(outH));

  // Strip `isolation` / `transition` CSS declarations from root `<svg>` and `<g>` wrappers
  // so blend modes (`mix-blend-mode: screen` / `multiply`) composite cleanly onto the backdrop.
  const stripStackingBlockers = (el: Element) => {
    const rawStyle = el.getAttribute('style');
    if (rawStyle) {
      const cleaned = rawStyle
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part && !/^(?:isolation|transition(?:-[a-z-]+)?)\s*:/i.test(part))
        .join('; ');
      if (cleaned) el.setAttribute('style', cleaned);
      else el.removeAttribute('style');
    }
    if (el.hasAttribute('isolation')) {
      el.removeAttribute('isolation');
    }
  };

  stripStackingBlockers(svg);
  for (const g of Array.from(svg.querySelectorAll('g'))) {
    if (g.closest('defs')) continue;
    stripStackingBlockers(g);
  }

  // Remove any previous synthetic snapshot backdrop nodes if re-invoked
  for (const prev of Array.from(svg.querySelectorAll('[data-vm-snapshot-backdrop="true"]'))) {
    prev.remove();
  }

  if (options.backdropMode === 'solid' || options.backdropMode === 'checkerboard') {
    const backdropRect = doc.createElementNS(SVG_NS, 'rect');
    backdropRect.setAttribute('data-vm-snapshot-backdrop', 'true');
    backdropRect.setAttribute('x', String(vx));
    backdropRect.setAttribute('y', String(vy));
    backdropRect.setAttribute('width', String(vw));
    backdropRect.setAttribute('height', String(vh));

    if (options.backdropMode === 'solid') {
      const solidHex =
        options.backdropColor && /^#[0-9a-fA-F]{6}$/.test(options.backdropColor.trim())
          ? options.backdropColor.trim().toUpperCase()
          : '#F1F5F9';
      backdropRect.setAttribute('fill', solidHex);
    } else {
      const defs = getOrCreateDefs(doc, svg);
      const patternId = '__vm_iso_checker__';
      const existingPat = defs.querySelector(`#${patternId}`);
      if (existingPat) existingPat.remove();

      const tileUnits = Math.max(1, Math.round(((16 * vw) / outW) * 100) / 100);
      const pattern = doc.createElementNS(SVG_NS, 'pattern');
      pattern.setAttribute('id', patternId);
      pattern.setAttribute('data-vm-snapshot-backdrop', 'true');
      pattern.setAttribute('patternUnits', 'userSpaceOnUse');
      pattern.setAttribute('x', String(vx));
      pattern.setAttribute('y', String(vy));
      pattern.setAttribute('width', String(tileUnits * 2));
      pattern.setAttribute('height', String(tileUnits * 2));

      const baseTile = doc.createElementNS(SVG_NS, 'rect');
      baseTile.setAttribute('x', '0');
      baseTile.setAttribute('y', '0');
      baseTile.setAttribute('width', String(tileUnits * 2));
      baseTile.setAttribute('height', String(tileUnits * 2));
      baseTile.setAttribute('fill', '#64748B');

      const altTile1 = doc.createElementNS(SVG_NS, 'rect');
      altTile1.setAttribute('x', '0');
      altTile1.setAttribute('y', '0');
      altTile1.setAttribute('width', String(tileUnits));
      altTile1.setAttribute('height', String(tileUnits));
      altTile1.setAttribute('fill', '#78869B');

      const altTile2 = doc.createElementNS(SVG_NS, 'rect');
      altTile2.setAttribute('x', String(tileUnits));
      altTile2.setAttribute('y', String(tileUnits));
      altTile2.setAttribute('width', String(tileUnits));
      altTile2.setAttribute('height', String(tileUnits));
      altTile2.setAttribute('fill', '#78869B');

      pattern.appendChild(baseTile);
      pattern.appendChild(altTile1);
      pattern.appendChild(altTile2);
      defs.appendChild(pattern);

      backdropRect.setAttribute('fill', `url(#${patternId})`);
    }

    // Insert backdrop right after the last root <defs> (or as first child of <svg>)
    const rootDefs = Array.from(svg.children).filter((c) => c.tagName.toLowerCase() === 'defs');
    const lastDefs = rootDefs.length > 0 ? rootDefs[rootDefs.length - 1] : null;
    if (lastDefs && lastDefs.nextSibling) {
      svg.insertBefore(backdropRect, lastDefs.nextSibling);
    } else if (lastDefs) {
      svg.appendChild(backdropRect);
    } else {
      svg.insertBefore(backdropRect, svg.firstChild);
    }
  }

  return serializeSvgRoot(svg);
}

/**
 * Transitively removes unreferenced `<defs>` definitions (gradients, clipPaths, masks,
 * patterns, filters, symbols, markers) that are not reachable from any non-`<defs>` element.
 */
export function pruneOrphanedDefs(svg: Element): number {
  const defsList = Array.from(svg.querySelectorAll('defs'));
  if (defsList.length === 0) return 0;

  // Map every direct child of <defs> (and nested IDs) to its top-level <defs> entry
  const defEntriesById = new Map<string, Element>();
  const allDefsChildren: Element[] = [];
  for (const defs of defsList) {
    for (const child of Array.from(defs.children)) {
      allDefsChildren.push(child);
      const id = child.getAttribute('id');
      if (id) defEntriesById.set(id, child);
      for (const nested of Array.from(child.querySelectorAll('[id]'))) {
        const nid = nested.getAttribute('id');
        if (nid) defEntriesById.set(nid, child);
      }
    }
  }

  // Seed reachability strictly from elements outside <defs>
  const seedRefs = new Set<string>();
  const urlRegex = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gi;
  for (const el of Array.from(svg.querySelectorAll('*'))) {
    if (el.closest('defs')) continue;
    for (const attr of Array.from(el.attributes)) {
      const val = attr.value;
      if (val.includes('url(')) {
        urlRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = urlRegex.exec(val)) !== null) {
          if (m[1]) seedRefs.add(m[1]);
        }
      }
      const lowerName = attr.name.toLowerCase();
      if ((lowerName === 'href' || lowerName === 'xlink:href') && val.startsWith('#')) {
        seedRefs.add(val.slice(1));
      }
    }
  }

  // Transitive BFS through <defs> entries (e.g., gradient referencing another gradient via href)
  const reachableEntries = new Set<Element>();
  const visitedIds = new Set<string>();
  const queue = Array.from(seedRefs);
  while (queue.length > 0) {
    const refId = queue.pop()!;
    if (visitedIds.has(refId)) continue;
    visitedIds.add(refId);
    const entry = defEntriesById.get(refId);
    if (!entry) continue;
    if (!reachableEntries.has(entry)) {
      reachableEntries.add(entry);
      for (const nestedRef of collectIdReferences(entry)) {
        if (!visitedIds.has(nestedRef)) {
          queue.push(nestedRef);
        }
      }
    }
  }

  let removed = 0;
  for (const child of allDefsChildren) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'style') continue;
    const hasAnyId = Boolean(child.getAttribute('id')) || Boolean(child.querySelector('[id]'));
    if (hasAnyId && !reachableEntries.has(child)) {
      child.remove();
      removed++;
    }
  }
  return removed;
}

/**
 * Surgically merges new `<defs>` children (replacing matching IDs), deletes explicit
 * `removeDefIds`, and optionally prunes all transitively unreferenced `<defs>` entries.
 */
export function patchSvgDefs(
  svgString: string,
  options: {
    defsSvg?: string;
    removeDefIds?: string[];
    pruneUnusedDefs?: boolean;
  }
): { svgString: string; removedDefIds: string[]; prunedDefsCount: number } {
  const hasDefsSvg = Boolean(options.defsSvg && options.defsSvg.trim().length > 0);
  const removeIds = Array.from(
    new Set((options.removeDefIds ?? []).map((id) => id.trim()).filter(Boolean))
  );
  const shouldPrune = options.pruneUnusedDefs === true;

  if (!hasDefsSvg && removeIds.length === 0 && !shouldPrune) {
    return { svgString, removedDefIds: [], prunedDefsCount: 0 };
  }

  const { doc, svg } = parseSvgRoot(svgString);

  if (hasDefsSvg && options.defsSvg) {
    const defs = getOrCreateDefs(doc, svg);
    const rawDefsWrap = `<svg xmlns="${SVG_NS}">${options.defsSvg}</svg>`;
    const probeDefs = new DOMParser().parseFromString(rawDefsWrap, 'image/svg+xml');
    const defsErr = probeDefs.querySelector('parsererror');
    if (
      defsErr ||
      !probeDefs.documentElement ||
      probeDefs.documentElement.tagName.toLowerCase() !== 'svg'
    ) {
      const detail = defsErr?.textContent?.trim().slice(0, 140) || 'Malformed XML';
      throw new Error(`Invalid defsSvg XML markup: ${detail}`);
    }
    const tempWrap = sanitizeSvgMarkup(rawDefsWrap);
    const tempDoc = new DOMParser().parseFromString(tempWrap, 'image/svg+xml');
    // Unwrap if caller passed `<defs>...</defs>` inside defsSvg
    const childrenToMerge: Element[] = [];
    for (const child of Array.from(tempDoc.documentElement.children)) {
      if (child.tagName.toLowerCase() === 'defs') {
        childrenToMerge.push(...Array.from(child.children));
      } else {
        childrenToMerge.push(child);
      }
    }
    for (const defChild of childrenToMerge) {
      const defId = defChild.getAttribute('id');
      if (defId) {
        for (const existing of Array.from(defs.querySelectorAll('[id]'))) {
          if (existing.getAttribute('id') === defId) {
            existing.remove();
          }
        }
      }
      defs.appendChild(doc.importNode(defChild, true));
    }
  }

  const removedDefIds: string[] = [];
  if (removeIds.length > 0) {
    const removeSet = new Set(removeIds);
    const defsList = Array.from(svg.querySelectorAll('defs'));
    for (const defs of defsList) {
      for (const el of Array.from(defs.querySelectorAll('[id]'))) {
        const id = el.getAttribute('id');
        if (id && removeSet.has(id)) {
          el.remove();
          if (!removedDefIds.includes(id)) {
            removedDefIds.push(id);
          }
        }
      }
    }
  }

  const prunedDefsCount = shouldPrune ? pruneOrphanedDefs(svg) : 0;

  return {
    svgString: serializeSvgRoot(svg),
    removedDefIds,
    prunedDefsCount,
  };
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
    const x = parseFloat(el.getAttribute('x') || '0') || 0;
    const y = parseFloat(el.getAttribute('y') || '0') || 0;
    const w = parseFloat(el.getAttribute('width') || '0') || 0;
    const h = parseFloat(el.getAttribute('height') || '0') || 0;
    const rx = parseFloat(el.getAttribute('rx') || '0') || 0;
    const maxRx = Math.max(0, Math.round(Math.min(w, h) / 2));
    return {
      kind: 'rect',
      rx: Math.round(rx),
      maxRx,
      rectX: x,
      rectY: y,
      rectWidth: w,
      rectHeight: h,
    };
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const directShapes = Array.from(g.children).filter(
    (c) => !isManagedLayerGroup(c) && c.tagName.toLowerCase() !== 'defs'
  );
  if (directShapes.length !== 1) {
    throw new Error(`Layer "${layerId}" is not a single parametric shape`);
  }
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

  if (params.strokeWidth !== undefined) {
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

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
  if (!g || !g.parentElement) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const parent = g.parentElement;
  const siblings = Array.from(parent.children).filter(isManagedLayerGroup);
  const idx = siblings.indexOf(g);
  if (idx === -1) {
    throw new Error(`Layer "${layerId}" is not a managed layer group`);
  }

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
  const trimmed = rawSvg.trim();
  if (!trimmed) {
    throw new Error('SVG markup cannot be empty');
  }
  const parser = new DOMParser();
  const probeDoc = parser.parseFromString(trimmed, 'image/svg+xml');
  const parseErr = probeDoc.querySelector('parsererror');
  if (parseErr || !probeDoc.documentElement || probeDoc.documentElement.tagName.toLowerCase() !== 'svg') {
    const detail = parseErr?.textContent?.trim().slice(0, 140) || 'Root element must be <svg>';
    throw new Error(`Invalid SVG markup: ${detail}`);
  }

  const sanitized = sanitizeSvgMarkup(trimmed);
  const { doc, svg } = parseSvgRoot(sanitized);

  // Detect non-zero viewBox origin before normalizing to "0 0 width height"
  const rawViewBox = svg.getAttribute('viewBox');
  let offsetX = 0;
  let offsetY = 0;
  if (rawViewBox) {
    const parts = rawViewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      offsetX = parts[0];
      offsetY = parts[1];
    }
  }

  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  const NON_DRAWABLE_ROOT_TAGS = new Set([
    'defs',
    'title',
    'desc',
    'metadata',
    'style',
    'namedview',
  ]);

  const usedIds = new Set<string>();
  const allocatedWrappers = new WeakSet<Element>();
  const allocateUniqueId = (rawName: string): string => {
    const base = sanitizeLayerId(rawName || 'Layer');
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${base}_${suffix++}`;
    }
    usedIds.add(id);
    return id;
  };

  // Preserve exact DOM Z-order by grouping contiguous runs of root-level primitives in-place
  // instead of moving them to the end of the SVG.
  const rootChildren = Array.from(svg.children);
  let i = 0;
  while (i < rootChildren.length) {
    const child = rootChildren[i];
    const tag = child.tagName.toLowerCase();
    if (NON_DRAWABLE_ROOT_TAGS.has(tag) || tag === 'g') {
      i++;
      continue;
    }

    // Collect contiguous run of non-<g> drawable elements
    const run: Element[] = [];
    while (i < rootChildren.length) {
      const cur = rootChildren[i];
      const curTag = cur.tagName.toLowerCase();
      if (NON_DRAWABLE_ROOT_TAGS.has(curTag) || curTag === 'g') break;
      run.push(cur);
      i++;
    }

    if (run.length > 0) {
      // If the very first drawable element is a full-canvas background rect, give it a semantic layer name
      const first = run[0];
      const firstTag = first.tagName.toLowerCase();
      let suggestedName = first.getAttribute('id') || 'Artwork';
      if (run.length === 1 && firstTag === 'rect') {
        const rw = parseFloat(first.getAttribute('width') || '0');
        const rh = parseFloat(first.getAttribute('height') || '0');
        if (rw >= width * 0.95 && rh >= height * 0.95 && !first.getAttribute('id')) {
          suggestedName = 'Background';
        }
      } else if (run.length === 1 && !first.getAttribute('id')) {
        suggestedName = firstTag.charAt(0).toUpperCase() + firstTag.slice(1);
      }

      const wrapper = doc.createElementNS(SVG_NS, 'g');
      wrapper.setAttribute('id', allocateUniqueId(suggestedName));
      allocatedWrappers.add(wrapper);
      svg.insertBefore(wrapper, first);
      for (const el of run) {
        if (el.getAttribute('id') === wrapper.getAttribute('id')) {
          el.removeAttribute('id');
        }
        wrapper.appendChild(el);
      }
    }
  }

  const normalizeGroupTree = (g: Element, fallbackName: string, depth: number) => {
    const existingId = g.getAttribute('id');
    const id =
      existingId && allocatedWrappers.has(g)
        ? existingId
        : allocateUniqueId(existingId || fallbackName);
    g.setAttribute('id', id);
    if (!g.getAttribute('data-name')) {
      g.setAttribute('data-name', displayNameFromId(id));
    }

    const nestedGroups = Array.from(g.children).filter(
      (c) => c.tagName.toLowerCase() === 'g' && c.getAttribute('data-vm-internal') !== 'true'
    );
    if (nestedGroups.length > 0) {
      g.setAttribute('data-vm-group', 'true');
      let subIdx = 1;
      for (const childG of nestedGroups) {
        const childHasId = Boolean(childG.getAttribute('id'));
        const childHasNestedGroups = Array.from(childG.children).some(
          (c) => c.tagName.toLowerCase() === 'g' && c.getAttribute('data-vm-internal') !== 'true'
        );
        // Normalize named nested groups and structural sub-groups (up to 4 levels deep)
        if (childHasId || (depth < 3 && (childHasNestedGroups || nestedGroups.length > 1))) {
          normalizeGroupTree(childG, `${id}_Part_${subIdx++}`, depth + 1);
        }
      }
    }
  };

  let topIdx = 1;
  for (const child of Array.from(svg.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag !== 'g') continue;
    if (offsetX !== 0 || offsetY !== 0) {
      const prevTransform = (child.getAttribute('transform') || '').trim();
      const shift = `translate(${Math.round(-offsetX * 100) / 100} ${Math.round(-offsetY * 100) / 100})`;
      child.setAttribute('transform', prevTransform ? `${shift} ${prevTransform}` : shift);
    }
    normalizeGroupTree(child, topIdx === 1 ? 'Artwork' : `Layer_${topIdx}`, 0);
    topIdx++;
  }

  // Keep all <defs> intact during live editing; unused <defs> are pruned only at final export.
  return serializeSvgRoot(svg);
}

function getDefaultTransform(artboardWidth = 5334, artboardHeight = 3000): LayerTransform {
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
  const w = parseFloat(svg.getAttribute('width') || '5334') || 5334;
  const h = parseFloat(svg.getAttribute('height') || '3000') || 3000;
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

    const rawRole = g.getAttribute('data-vm-role');
    const role: LayerSemanticRole | undefined =
      rawRole === 'backdrop' ||
      rawRole === 'lighting' ||
      rawRole === 'foreground' ||
      rawRole === 'subject'
        ? rawRole
        : undefined;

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
      ...(role ? { role } : {}),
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
  if (!innerMarkup.trim()) return;
  const rawWrap = `<svg xmlns="${SVG_NS}">${innerMarkup}</svg>`;
  const probeDoc = new DOMParser().parseFromString(rawWrap, 'image/svg+xml');
  const parseErr = probeDoc.querySelector('parsererror');
  if (parseErr || !probeDoc.documentElement || probeDoc.documentElement.tagName.toLowerCase() !== 'svg') {
    const detail = parseErr?.textContent?.trim().slice(0, 140) || 'Malformed XML';
    throw new Error(`Invalid innerSvg XML markup: ${detail}`);
  }

  const wrapped = sanitizeSvgMarkup(rawWrap);
  const fragDoc = new DOMParser().parseFromString(wrapped, 'image/svg+xml');
  const fragRoot = fragDoc.documentElement;
  if (!fragRoot || fragRoot.tagName.toLowerCase() === 'parsererror') {
    throw new Error('Invalid innerSvg XML markup after sanitization');
  }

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
  const referencedDefsSvg = extractReferencedDefsMarkup(svg, g);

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
    ...(referencedDefsSvg ? { referencedDefsSvg } : {}),
  };
}

export function createBlankStudioSvg(
  width: number,
  height: number,
  backgroundColor = '#0D1220',
  options?: { isPattern?: boolean }
): string {
  const ox = Math.round(width / 2);
  const oy = Math.round(height / 2);
  const patternAttr = options?.isPattern ? ' data-vm-pattern="true"' : '';
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"${patternAttr}>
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
    role?: LayerSemanticRole;
    stripWrapperOpacityAndBlend?: boolean;
  }
): { svgString: string; layerId: string; parentId: string | null } {
  const { doc, svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);
  const layerId = sanitizeLayerId(input.id);

  if (input.defsSvg && input.defsSvg.trim()) {
    const defs = getOrCreateDefs(doc, svg);
    const rawDefsWrap = `<svg xmlns="${SVG_NS}">${input.defsSvg}</svg>`;
    const probeDefs = new DOMParser().parseFromString(rawDefsWrap, 'image/svg+xml');
    const defsErr = probeDefs.querySelector('parsererror');
    if (defsErr || !probeDefs.documentElement || probeDefs.documentElement.tagName.toLowerCase() !== 'svg') {
      const detail = defsErr?.textContent?.trim().slice(0, 140) || 'Malformed XML';
      throw new Error(`Invalid defsSvg XML markup: ${detail}`);
    }
    const tempWrap = sanitizeSvgMarkup(rawDefsWrap);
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
  if (input.role) {
    g.setAttribute('data-vm-role', input.role);
  }
  if (input.stripWrapperOpacityAndBlend) {
    g.removeAttribute('opacity');
    g.removeAttribute('fill-opacity');
    g.removeAttribute('stroke-opacity');
    g.removeAttribute('mix-blend-mode');
    const rawStyle = g.getAttribute('style');
    if (rawStyle) {
      const cleanedDecls = rawStyle
        .split(';')
        .map((d) => d.trim())
        .filter((d) => {
          if (!d) return false;
          const prop = d.split(':')[0]?.trim().toLowerCase() ?? '';
          return (
            prop !== 'opacity' &&
            prop !== 'fill-opacity' &&
            prop !== 'stroke-opacity' &&
            prop !== 'mix-blend-mode'
          );
        });
      if (cleanedDecls.length > 0) {
        g.setAttribute('style', cleanedDecls.join('; '));
      } else {
        g.removeAttribute('style');
      }
    }
  }

  while (g.firstChild) g.removeChild(g.firstChild);
  appendMarkupInto(doc, g, input.innerSvg);

  // Normalize any nested managed <g id="..."> children inside upserted innerSvg
  const nestedManagedChildren = Array.from(g.querySelectorAll('g[id]')).filter(isManagedLayerGroup);
  if (nestedManagedChildren.length > 0) {
    g.setAttribute('data-vm-group', 'true');
    for (const childG of nestedManagedChildren) {
      const cid = childG.getAttribute('id') || 'Subgroup';
      if (!childG.getAttribute('data-name')) {
        childG.setAttribute('data-name', displayNameFromId(cid));
      }
    }
  }

  // Default originX/originY of newly authored layers to their own bounding-box center (fallback: artboard center)
  const needsAutoOrigin =
    input.transform?.originX === undefined && input.transform?.originY === undefined;
  const existingTransform = existing ? parseLayerTransform(g, width, height) : null;
  const isIdentityTransform =
    existingTransform !== null &&
    Math.abs(existingTransform.x) < 1e-4 &&
    Math.abs(existingTransform.y) < 1e-4 &&
    Math.abs(existingTransform.scaleX - 1) < 1e-4 &&
    Math.abs(existingTransform.scaleY - 1) < 1e-4 &&
    Math.abs(existingTransform.rotation) < 1e-4;

  if (!existing) {
    const localCenter = needsAutoOrigin
      ? measureGroupLocalBBoxCenter(svg, g, width, height)
      : null;
    const base = {
      ...getDefaultTransform(width, height),
      ...(localCenter ? { originX: localCenter.x, originY: localCenter.y } : {}),
    };
    writeLayerTransform(g, { ...base, ...(input.transform ?? {}) });
  } else if (input.transform) {
    const localCenter =
      needsAutoOrigin && isIdentityTransform
        ? measureGroupLocalBBoxCenter(svg, g, width, height)
        : null;
    const base = {
      ...existingTransform!,
      ...(localCenter ? { originX: localCenter.x, originY: localCenter.y } : {}),
    };
    writeLayerTransform(g, { ...base, ...input.transform });
  } else if (isIdentityTransform) {
    const localCenter = measureGroupLocalBBoxCenter(svg, g, width, height);
    if (localCenter) {
      writeLayerTransform(g, {
        ...existingTransform!,
        originX: localCenter.x,
        originY: localCenter.y,
      });
    }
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

  // Whenever child geometry is inserted/updated inside parent groups, refresh any identity-transformed
  // ancestor group's originX/originY to its children's combined bounding-box center so previously empty
  // groups do not remain pinned to the artboard center.
  let ancestor: Element | null = actualParent;
  while (ancestor && ancestor !== svg && isManagedLayerGroup(ancestor)) {
    const ancestorTransform = parseLayerTransform(ancestor, width, height);
    const ancestorIsIdentity =
      Math.abs(ancestorTransform.x) < 1e-4 &&
      Math.abs(ancestorTransform.y) < 1e-4 &&
      Math.abs(ancestorTransform.scaleX - 1) < 1e-4 &&
      Math.abs(ancestorTransform.scaleY - 1) < 1e-4 &&
      Math.abs(ancestorTransform.rotation) < 1e-4;
    if (ancestorIsIdentity) {
      const ancestorCenter = measureGroupLocalBBoxCenter(svg, ancestor, width, height);
      if (ancestorCenter) {
        writeLayerTransform(ancestor, {
          ...ancestorTransform,
          originX: ancestorCenter.x,
          originY: ancestorCenter.y,
        });
      }
    }
    ancestor = ancestor.parentElement;
  }

  // Keep all <defs> intact during live editing (shared gradients/clipPaths may be referenced by subsequent layers).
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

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

  const missing: string[] = [];
  const targets: Array<{ g: Element; transform: Partial<LayerTransform> }> = [];
  for (const item of updates) {
    const g = findLayerGroup(svg, item.layerId);
    if (!g) {
      missing.push(item.layerId);
    } else {
      targets.push({ g, transform: item.transform });
    }
  }
  if (missing.length > 0) {
    throw new Error(`Layer(s) not found: ${missing.join(', ')}`);
  }

  for (const { g, transform } of targets) {
    const current = parseLayerTransform(g, width, height);
    writeLayerTransform(g, { ...current, ...transform });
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const fromParsed = parseColorToRgba(fromColor);
  const toParsed = parseColorToRgba(toColor);
  if (!fromParsed) {
    throw new Error(`Invalid fromColor "${fromColor}"`);
  }
  if (!toParsed) {
    throw new Error(`Invalid toColor "${toColor}"`);
  }

  const fromHex = rgbToHex(fromParsed.r, fromParsed.g, fromParsed.b);
  const toHex = rgbToHex(toParsed.r, toParsed.g, toParsed.b);

  const elements = [g, ...Array.from(g.querySelectorAll('*'))];
  for (const el of elements) {
    replaceColorInElement(el, fromHex, toHex);
  }

  const isGradientReferencedOutsideLayer = (gradId: string): boolean => {
    const urlToken = `#${gradId}`;
    for (const el of Array.from(svg.querySelectorAll('*'))) {
      if (el === g || g.contains(el)) continue;
      if (el.closest('defs')) {
        // Check if another <defs> element references this gradient via href/xlink:href
        const href = (el.getAttribute('href') || el.getAttribute('xlink:href') || '').trim();
        if (href === urlToken) return true;
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const val = attr.value;
        if (!val.includes(urlToken)) continue;
        const urlRe = /url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)/gi;
        let m: RegExpExecArray | null;
        while ((m = urlRe.exec(val)) !== null) {
          if (m[1] === gradId) return true;
        }
      }
    }
    return false;
  };

  const rewriteUrlRefInSubtree = (root: Element, oldId: string, newId: string): void => {
    const nodes = [root, ...Array.from(root.querySelectorAll('*'))];
    for (const node of nodes) {
      for (const attr of Array.from(node.attributes)) {
        if (!attr.value.includes(`#${oldId}`)) continue;
        const updated = attr.value.replace(
          /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi,
          (full, q: string, refId: string) => (refId === oldId ? `url(${q}#${newId}${q})` : full)
        );
        if (updated !== attr.value) {
          node.setAttribute(attr.name, updated);
        }
      }
    }
  };

  const gradIds = extractGradientIds(g);
  for (const gid of gradIds) {
    const grad = svg.querySelector(`[id="${CSS.escape(gid)}"]`);
    if (!grad) continue;

    // Check if any stop actually matches fromHex before mutating or cloning
    const stops = Array.from(grad.querySelectorAll('stop'));
    const hasMatchingStop = stops.some((stop) => {
      const stopColor = stop.getAttribute('stop-color');
      if (stopColor) {
        const rgba = parseColorToRgba(stopColor);
        if (rgba && rgbToHex(rgba.r, rgba.g, rgba.b) === fromHex) return true;
      }
      const style = stop.getAttribute('style') || '';
      const m = style.match(/stop-color\s*:\s*([^;]+)/i);
      if (m) {
        const rgba = parseColorToRgba(m[1].trim());
        if (rgba && rgbToHex(rgba.r, rgba.g, rgba.b) === fromHex) return true;
      }
      return false;
    });
    if (!hasMatchingStop) continue;

    if (isGradientReferencedOutsideLayer(gid)) {
      // Clone shared gradient so sibling layers are never unintentionally recolored
      let nextGradId = `${gid}_${sanitizeLayerId(layerId)}_rc`;
      let suffix = 2;
      while (svg.querySelector(`[id="${CSS.escape(nextGradId)}"]`)) {
        nextGradId = `${gid}_${sanitizeLayerId(layerId)}_rc_${suffix++}`;
      }
      const cloned = grad.cloneNode(true) as Element;
      cloned.setAttribute('id', nextGradId);
      for (const stop of Array.from(cloned.querySelectorAll('stop'))) {
        replaceColorInElement(stop, fromHex, toHex);
      }
      if (grad.parentElement) {
        grad.parentElement.appendChild(cloned);
      }
      rewriteUrlRefInSubtree(g, gid, nextGradId);
    } else {
      for (const stop of stops) {
        replaceColorInElement(stop, fromHex, toHex);
      }
    }
  }

  return serializeSvgRoot(svg);
}

const PAINTABLE_SHAPE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

const EDITABLE_PATH_TAGS = new Set(['path', 'polygon', 'polyline']);

function collectLayerShapeElements(g: Element, allowedTags: Set<string>): Element[] {
  const direct: Element[] = [];
  const walk = (node: Element, skipNestedManagedGroups: boolean) => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'defs') continue;
      if (skipNestedManagedGroups && isManagedLayerGroup(child)) continue;
      if (allowedTags.has(tag)) {
        direct.push(child);
      } else {
        walk(child, skipNestedManagedGroups);
      }
    }
  };
  walk(g, true);
  if (direct.length > 0) return direct;
  walk(g, false);
  return direct;
}

/**
 * Updates the `d` attribute of the `pathIndex`-th editable path/polygon/polyline inside a layer.
 * If the target element is a `<polygon>` or `<polyline>`, upgrades it seamlessly in-place to `<path>`
 * while preserving all paint/stroke attributes.
 */
export function updateLayerPathSvg(
  svgString: string,
  layerId: string,
  pathIndex: number,
  d: string
): string {
  const trimmedD = d.trim();
  if (!trimmedD) {
    throw new Error('Path data "d" cannot be empty');
  }

  const { doc, svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const candidates = collectLayerShapeElements(g, EDITABLE_PATH_TAGS);
  if (candidates.length === 0) {
    throw new Error(`Layer "${layerId}" contains no editable <path>, <polygon>, or <polyline>`);
  }
  const idx = Math.floor(pathIndex);
  if (idx < 0 || idx >= candidates.length) {
    throw new Error(
      `pathIndex ${idx} out of range for layer "${layerId}" (found ${candidates.length} editable path element(s))`
    );
  }
  const target = candidates[idx];

  const tag = target.tagName.toLowerCase();
  if (tag === 'path') {
    target.setAttribute('d', trimmedD);
  } else {
    const pathEl = doc.createElementNS(SVG_NS, 'path');
    for (const attr of Array.from(target.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'points' || name.startsWith('data-vm-')) continue;
      pathEl.setAttribute(attr.name, attr.value);
    }
    pathEl.setAttribute('d', trimmedD);
    target.replaceWith(pathEl);
  }

  return serializeSvgRoot(svg);
}

function normalizeSolidHex(color: string, fallback = '#3B82F6'): string {
  const parsed = parseColorToRgba(color);
  if (!parsed) return fallback;
  return rgbToHex(parsed.r, parsed.g, parsed.b);
}

function parsePercentNum(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const v = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(v) ? v : fallback;
  }
  const v = parseFloat(trimmed);
  if (!Number.isFinite(v)) return fallback;
  return v <= 1 ? v * 100 : v;
}

function computeLinearGradientAngle(grad: Element): number {
  const x1 = parsePercentNum(grad.getAttribute('x1'), 0);
  const y1 = parsePercentNum(grad.getAttribute('y1'), 0);
  const x2 = parsePercentNum(grad.getAttribute('x2'), 100);
  const y2 = parsePercentNum(grad.getAttribute('y2'), 0);
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return 90;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  return ((Math.round(deg) % 360) + 360) % 360;
}

function extractGradientStopsFromEl(grad: Element): GradientStop[] {
  const stops = Array.from(grad.querySelectorAll('stop'));
  if (stops.length < 2) {
    return [
      { offset: 0, color: '#3B82F6' },
      { offset: 100, color: '#1D4ED8' },
    ];
  }
  return stops
    .map((s, idx) => {
      const rawOffset = s.getAttribute('offset');
      const fallbackOffset = Math.round((idx / Math.max(1, stops.length - 1)) * 100);
      const offset = Math.max(0, Math.min(100, Math.round(parsePercentNum(rawOffset, fallbackOffset))));
      let stopColor = s.getAttribute('stop-color') || '';
      if (!stopColor) {
        const style = s.getAttribute('style') || '';
        const match = style.match(/stop-color\s*:\s*([^;]+)/i);
        if (match) stopColor = match[1].trim();
      }
      return {
        offset,
        color: normalizeSolidHex(stopColor, idx === 0 ? '#3B82F6' : '#1D4ED8'),
      };
    })
    .sort((a, b) => a.offset - b.offset);
}

function getInlineStyleProp(el: Element, propName: string): string | null {
  const style = el.getAttribute('style');
  if (!style) return null;
  const target = propName.toLowerCase();
  for (const part of style.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim().toLowerCase() === target) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function stripInlineStyleProps(el: Element, propsToStrip: string[]): void {
  const style = el.getAttribute('style');
  if (!style) return;
  const stripSet = new Set(propsToStrip.map((p) => p.toLowerCase()));
  const kept = style
    .split(';')
    .map((s) => s.trim())
    .filter((part) => {
      if (!part) return false;
      const idx = part.indexOf(':');
      if (idx <= 0) return false;
      return !stripSet.has(part.slice(0, idx).trim().toLowerCase());
    });
  if (kept.length === 0) {
    el.removeAttribute('style');
  } else {
    el.setAttribute('style', kept.join(';'));
  }
}

export function extractLayerPaintStyle(svgString: string, layerId: string): LayerPaintStyle {
  const defaultStyle: LayerPaintStyle = {
    fill: {
      mode: 'solid',
      color: '#3B82F6',
      angle: 45,
      stops: [
        { offset: 0, color: '#3B82F6' },
        { offset: 100, color: '#1D4ED8' },
      ],
    },
    stroke: {
      enabled: false,
      color: '#F8FAFC',
      width: 6,
      linecap: 'round',
      linejoin: 'round',
    },
    hasEditableShapes: false,
  };

  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) return defaultStyle;

  const shapes = collectLayerShapeElements(g, PAINTABLE_SHAPE_TAGS);
  if (shapes.length === 0) return defaultStyle;

  const primary = shapes[0];
  const rawFill = (
    primary.getAttribute('fill') ??
    getInlineStyleProp(primary, 'fill') ??
    g.getAttribute('fill') ??
    (primary.tagName.toLowerCase() === 'line' ? 'none' : '#000000')
  ).trim();

  const fill: LayerFillStyle = { ...defaultStyle.fill, stops: [...defaultStyle.fill.stops] };

  if (!rawFill || rawFill.toLowerCase() === 'none' || rawFill.toLowerCase() === 'transparent') {
    fill.mode = 'none';
  } else {
    const urlMatch = rawFill.match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)$/i);
    if (urlMatch?.[1]) {
      const grad = svg.querySelector(`[id="${CSS.escape(urlMatch[1])}"]`);
      if (grad && grad.tagName.toLowerCase() === 'lineargradient') {
        fill.mode = 'linear';
        fill.gradientId = urlMatch[1];
        fill.angle = computeLinearGradientAngle(grad);
        fill.stops = extractGradientStopsFromEl(grad);
        fill.color = fill.stops[0]?.color ?? '#3B82F6';
      } else if (grad && grad.tagName.toLowerCase() === 'radialgradient') {
        fill.mode = 'radial';
        fill.gradientId = urlMatch[1];
        fill.stops = extractGradientStopsFromEl(grad);
        fill.color = fill.stops[0]?.color ?? '#3B82F6';
      } else {
        fill.mode = 'solid';
        fill.color = '#3B82F6';
      }
    } else {
      fill.mode = 'solid';
      fill.color = normalizeSolidHex(rawFill, '#3B82F6');
      fill.stops = [
        { offset: 0, color: fill.color },
        { offset: 100, color: '#1D4ED8' },
      ];
    }
  }

  const rawStroke = (
    primary.getAttribute('stroke') ??
    getInlineStyleProp(primary, 'stroke') ??
    g.getAttribute('stroke') ??
    'none'
  ).trim();
  const rawStrokeWidth =
    primary.getAttribute('stroke-width') ??
    getInlineStyleProp(primary, 'stroke-width') ??
    g.getAttribute('stroke-width');
  const parsedSw = parseFloat(rawStrokeWidth || '6');
  const rawCap = (
    primary.getAttribute('stroke-linecap') ??
    getInlineStyleProp(primary, 'stroke-linecap') ??
    'round'
  )
    .trim()
    .toLowerCase();
  const rawJoin = (
    primary.getAttribute('stroke-linejoin') ??
    getInlineStyleProp(primary, 'stroke-linejoin') ??
    'round'
  )
    .trim()
    .toLowerCase();

  const strokeEnabled =
    Boolean(rawStroke) &&
    rawStroke.toLowerCase() !== 'none' &&
    rawStroke.toLowerCase() !== 'transparent';

  const stroke: LayerStrokeStyle = {
    enabled: strokeEnabled,
    color: strokeEnabled ? normalizeSolidHex(rawStroke, '#F8FAFC') : '#F8FAFC',
    width: Number.isFinite(parsedSw) && parsedSw > 0 ? Math.round(parsedSw * 10) / 10 : 6,
    linecap: rawCap === 'butt' ? 'butt' : 'round',
    linejoin: rawJoin === 'miter' ? 'miter' : 'round',
  };

  return {
    fill,
    stroke,
    hasEditableShapes: true,
  };
}

function ensureSvgDefs(doc: Document, svg: Element): Element {
  const existing = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
  if (existing) return existing;
  const defs = doc.createElementNS(SVG_NS, 'defs');
  svg.insertBefore(defs, svg.firstChild);
  return defs;
}

export function updateLayerPaintSvg(
  svgString: string,
  layerId: string,
  patch: {
    fill?: Partial<LayerFillStyle>;
    stroke?: Partial<LayerStrokeStyle>;
  }
): string {
  const current = extractLayerPaintStyle(svgString, layerId);
  const { doc, svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const shapes = collectLayerShapeElements(g, PAINTABLE_SHAPE_TAGS);
  if (shapes.length === 0) {
    throw new Error(`Layer "${layerId}" has no paintable vector shapes`);
  }

  if (patch.fill) {
    const nextFill: LayerFillStyle = {
      ...current.fill,
      ...patch.fill,
      stops:
        patch.fill.stops && patch.fill.stops.length >= 2
          ? patch.fill.stops.map((s) => ({
              offset: Math.max(0, Math.min(100, Math.round(s.offset))),
              color: normalizeSolidHex(s.color, '#3B82F6'),
            }))
          : current.fill.stops,
    };

    if (nextFill.mode === 'none') {
      for (const el of shapes) {
        stripInlineStyleProps(el, ['fill']);
        el.setAttribute('fill', 'none');
      }
    } else if (nextFill.mode === 'solid') {
      const hex = normalizeSolidHex(nextFill.color, '#3B82F6');
      for (const el of shapes) {
        if (el.tagName.toLowerCase() === 'line') continue;
        stripInlineStyleProps(el, ['fill']);
        el.setAttribute('fill', hex);
      }
    } else if (nextFill.mode === 'linear' || nextFill.mode === 'radial') {
      const defs = ensureSvgDefs(doc, svg);
      const gradId = `grad_${sanitizeLayerId(layerId)}`;
      const existingGrad = svg.querySelector(`[id="${CSS.escape(gradId)}"]`);
      if (existingGrad) existingGrad.remove();

      const gradEl = doc.createElementNS(
        SVG_NS,
        nextFill.mode === 'linear' ? 'linearGradient' : 'radialGradient'
      );
      gradEl.setAttribute('id', gradId);

      if (nextFill.mode === 'linear') {
        const angle = Number.isFinite(nextFill.angle) ? nextFill.angle : 45;
        const rad = (angle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const x1 = Math.round((50 - cos * 50) * 10) / 10;
        const y1 = Math.round((50 - sin * 50) * 10) / 10;
        const x2 = Math.round((50 + cos * 50) * 10) / 10;
        const y2 = Math.round((50 + sin * 50) * 10) / 10;
        gradEl.setAttribute('x1', `${x1}%`);
        gradEl.setAttribute('y1', `${y1}%`);
        gradEl.setAttribute('x2', `${x2}%`);
        gradEl.setAttribute('y2', `${y2}%`);
      } else {
        gradEl.setAttribute('cx', '50%');
        gradEl.setAttribute('cy', '50%');
        gradEl.setAttribute('r', '50%');
      }

      const sortedStops = [...nextFill.stops].sort((a, b) => a.offset - b.offset);
      for (const stop of sortedStops) {
        const stopEl = doc.createElementNS(SVG_NS, 'stop');
        stopEl.setAttribute('offset', `${Math.max(0, Math.min(100, Math.round(stop.offset)))}%`);
        stopEl.setAttribute('stop-color', normalizeSolidHex(stop.color, '#3B82F6'));
        stopEl.setAttribute('stop-opacity', '1');
        gradEl.appendChild(stopEl);
      }

      defs.appendChild(gradEl);

      for (const el of shapes) {
        if (el.tagName.toLowerCase() === 'line') continue;
        stripInlineStyleProps(el, ['fill']);
        el.setAttribute('fill', `url(#${gradId})`);
      }
    }
  }

  if (patch.stroke) {
    const nextStroke: LayerStrokeStyle = {
      ...current.stroke,
      ...patch.stroke,
    };

    for (const el of shapes) {
      stripInlineStyleProps(el, ['stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin']);
      if (!nextStroke.enabled) {
        el.setAttribute('stroke', 'none');
        el.removeAttribute('stroke-width');
      } else {
        const hex = normalizeSolidHex(nextStroke.color, '#F8FAFC');
        const sw = Math.max(0.5, Math.min(200, Math.round(nextStroke.width * 10) / 10));
        el.setAttribute('stroke', hex);
        el.setAttribute('stroke-width', String(sw));
        el.setAttribute('stroke-linecap', nextStroke.linecap === 'butt' ? 'butt' : 'round');
        el.setAttribute('stroke-linejoin', nextStroke.linejoin === 'miter' ? 'miter' : 'round');
      }
    }
  }

  // Keep all <defs> intact during live editing; unused <defs> are pruned only at final export.
  return serializeSvgRoot(svg);
}

export interface ReorderLayersDetailedResult {
  svgString: string;
  finalOrder: string[];
  omittedLayerIds: string[];
  omittedBackdropIds: string[];
}

function isBackdropLayerGroup(el: Element, id: string): boolean {
  if (id === 'BG_Backdrop') return true;
  return (el.getAttribute('data-vm-role') || '').trim().toLowerCase() === 'backdrop';
}

export function reorderLayersSvgDetailed(
  svgString: string,
  orderedLayerIds: string[]
): ReorderLayersDetailedResult {
  const { svg } = parseSvgRoot(svgString);
  const layerMap = new Map<string, Element>();
  const existingGroups = Array.from(svg.children).filter(isManagedLayerGroup);
  const existingIds: string[] = [];

  for (const g of existingGroups) {
    const id = g.getAttribute('id');
    if (id) {
      layerMap.set(id, g);
      existingIds.push(id);
    }
  }

  const missing = orderedLayerIds.filter((id) => !layerMap.has(id));
  if (missing.length > 0) {
    throw new Error(`Top-level layer(s) not found for reorder: ${missing.join(', ')}`);
  }

  const requestedIds: string[] = [];
  const requestedSet = new Set<string>();
  for (const id of orderedLayerIds) {
    if (!requestedSet.has(id)) {
      requestedSet.add(id);
      requestedIds.push(id);
    }
  }

  const omittedLayerIds: string[] = [];
  const omittedBackdropIds: string[] = [];
  const omittedBackdropSet = new Set<string>();

  for (const id of existingIds) {
    if (!requestedSet.has(id)) {
      omittedLayerIds.push(id);
      const g = layerMap.get(id)!;
      if (isBackdropLayerGroup(g, id)) {
        omittedBackdropIds.push(id);
        omittedBackdropSet.add(id);
      }
    }
  }

  // Anchor omitted backdrops strictly at index 0 (bottom of stack), never on top.
  // Preserve non-backdrop omitted layers at their prior relative slots while filling
  // the remaining slots in exact `orderedLayerIds` order.
  const remainingExisting = existingIds.filter((id) => !omittedBackdropSet.has(id));
  const finalOrder: string[] = [...omittedBackdropIds];
  let reqIdx = 0;

  for (const id of remainingExisting) {
    if (!requestedSet.has(id)) {
      finalOrder.push(id);
    } else if (reqIdx < requestedIds.length) {
      finalOrder.push(requestedIds[reqIdx++]);
    }
  }
  while (reqIdx < requestedIds.length) {
    finalOrder.push(requestedIds[reqIdx++]);
  }

  for (const id of finalOrder) {
    const g = layerMap.get(id);
    if (g) {
      svg.appendChild(g);
    }
  }

  return {
    svgString: serializeSvgRoot(svg),
    finalOrder,
    omittedLayerIds,
    omittedBackdropIds,
  };
}

export function reorderLayersSvg(svgString: string, orderedLayerIds: string[]): string {
  return reorderLayersSvgDetailed(svgString, orderedLayerIds).svgString;
}

export function moveLayerInTreeSvg(
  svgString: string,
  sourceLayerId: string,
  targetLayerId: string,
  position: 'before' | 'after' | 'inside'
): string {
  if (sourceLayerId === targetLayerId) {
    throw new Error(`Cannot move layer "${sourceLayerId}" relative to itself`);
  }
  const { svg } = parseSvgRoot(svgString);
  const sourceEl = findLayerGroup(svg, sourceLayerId);
  if (!sourceEl) {
    throw new Error(`Source layer "${sourceLayerId}" not found`);
  }
  const targetEl = findLayerGroup(svg, targetLayerId);
  if (!targetEl) {
    throw new Error(`Target layer "${targetLayerId}" not found`);
  }

  if (sourceEl.contains(targetEl)) {
    throw new Error(`Cannot move layer "${sourceLayerId}" into its own descendant "${targetLayerId}"`);
  }

  if (position === 'inside') {
    targetEl.setAttribute('data-vm-group', 'true');
    targetEl.appendChild(sourceEl);
  } else {
    const parent = targetEl.parentNode;
    if (!parent) {
      throw new Error(`Target layer "${targetLayerId}" has no parent container`);
    }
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

  const orderedAll = Array.from(svg.querySelectorAll('g[id]'));
  // Anchor the new group at the topmost (highest Z-order) member in the parent container so it never sinks behind unrelated siblings
  const anchorEl = topSelected.reduce((best, el) =>
    orderedAll.indexOf(el) > orderedAll.indexOf(best) ? el : best
  );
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

  // Strictly respect the exact bottom-to-top `layerIds` sequence passed by the caller (consistent with `reorder_layers`)
  for (const el of topSelected) {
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
  const parentMat = layerTransformToMatrix(parentTransform);
  const hoistedIds: string[] = [];

  for (const child of childGroups) {
    const ct = parseLayerTransform(child, width, height);
    const childMat = layerTransformToMatrix(ct);
    const combinedMat = parentMat.multiply(childMat);
    const preferredSignX = Math.sign(parentTransform.scaleX * ct.scaleX) || 1;
    const composed = decomposeMatrixToLayerTransform(
      combinedMat,
      ct.originX,
      ct.originY,
      preferredSignX
    );
    writeLayerTransform(child, composed);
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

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
  const trimmedName = newName.trim();
  if (!trimmedName) {
    throw new Error('New layer name cannot be empty');
  }
  const { svg } = parseSvgRoot(svgString);
  const g = findLayerGroup(svg, layerId);
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }

  const existingIds = getAllManagedLayerIds(svg);
  existingIds.delete(layerId);

  let nextId = sanitizeLayerId(trimmedName);
  let suffix = 2;
  while (existingIds.has(nextId)) {
    nextId = `${sanitizeLayerId(trimmedName)}_${suffix++}`;
  }

  g.setAttribute('id', nextId);
  g.setAttribute('data-name', trimmedName);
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
  if (!g) {
    throw new Error(`Layer "${layerId}" not found`);
  }
  g.remove();
  // Keep all <defs> intact during live editing; unused <defs> are pruned only at final export.
  return serializeSvgRoot(svg);
}

/**
 * Pastes a serialized layer item (potentially copied from another document tab) into `svgString`,
 * hoisting any referenced <defs> gradients and guaranteeing collision-free IDs.
 */
export function pasteLayerMarkupSvg(
  svgString: string,
  item: ClipboardLayerItem,
  options?: {
    offsetX?: number;
    offsetY?: number;
    parentId?: string | null;
  }
): { svgString: string; pastedLayerId: string | null } {
  const { doc, svg } = parseSvgRoot(svgString);
  const { width, height } = getViewBoxDimensions(svg);

  const sanitizedOuter = sanitizeSvgMarkup(`<svg xmlns="${SVG_NS}">${item.outerSvg}</svg>`);
  const tempDoc = new DOMParser().parseFromString(sanitizedOuter, 'image/svg+xml');
  const sourceGroup = tempDoc.documentElement.firstElementChild;
  if (!sourceGroup || sourceGroup.tagName.toLowerCase() !== 'g') {
    return { svgString, pastedLayerId: null };
  }

  // Hoist all transitively referenced <defs> (gradients, clipPaths, masks, patterns, href chains)
  // and safely rename colliding IDs when destination <defs> defines the same ID with different markup.
  const defIdRewrites = new Map<string, string>();
  const importedDefNodes: Element[] = [];
  if (item.defsSvg && item.defsSvg.trim()) {
    const collectRefIds = (root: Element): string[] => {
      const ids = new Set<string>();
      const nodes = [root, ...Array.from(root.querySelectorAll('*'))];
      for (const node of nodes) {
        for (const attr of Array.from(node.attributes)) {
          const val = attr.value;
          if (!val || !val.includes('#')) continue;
          const urlRe = /url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)/gi;
          let m: RegExpExecArray | null;
          while ((m = urlRe.exec(val)) !== null) {
            if (m[1]) ids.add(m[1].trim());
          }
          const attrLower = attr.name.toLowerCase();
          if (attrLower === 'href' || attrLower === 'xlink:href') {
            const trimmed = val.trim();
            if (trimmed.startsWith('#') && trimmed.length > 1) {
              ids.add(trimmed.slice(1));
            }
          }
        }
      }
      return Array.from(ids);
    };

    const defsDoc = new DOMParser().parseFromString(
      `<svg xmlns="${SVG_NS}">${sanitizeSvgMarkup(item.defsSvg)}</svg>`,
      'image/svg+xml'
    );
    const sourceDefsById = new Map<string, Element>();
    for (const defNode of Array.from(defsDoc.documentElement.querySelectorAll('[id]'))) {
      const defId = (defNode.getAttribute('id') || '').trim();
      if (defId && !sourceDefsById.has(defId)) {
        sourceDefsById.set(defId, defNode);
      }
    }

    // BFS transitive closure of all referenced def IDs starting from sourceGroup
    const neededDefIds = new Set<string>();
    const queue = collectRefIds(sourceGroup);
    while (queue.length > 0) {
      const nextDefId = queue.shift()!;
      if (neededDefIds.has(nextDefId)) continue;
      neededDefIds.add(nextDefId);
      const defNode = sourceDefsById.get(nextDefId);
      if (defNode) {
        for (const transitiveId of collectRefIds(defNode)) {
          if (!neededDefIds.has(transitiveId)) {
            queue.push(transitiveId);
          }
        }
      }
    }

    if (neededDefIds.size > 0) {
      const studioDefs = getOrCreateDefs(doc, svg);
      const serializer = new XMLSerializer();
      const usedDefIds = new Set<string>();
      for (const el of Array.from(svg.querySelectorAll('[id]'))) {
        const eid = (el.getAttribute('id') || '').trim();
        if (eid) usedDefIds.add(eid);
      }

      for (const defId of neededDefIds) {
        const defNode = sourceDefsById.get(defId);
        if (!defNode) continue;
        const existingDef = studioDefs.querySelector(`[id="${CSS.escape(defId)}"]`);
        if (!existingDef) {
          const clonedDef = doc.importNode(defNode, true) as Element;
          studioDefs.appendChild(clonedDef);
          importedDefNodes.push(clonedDef);
          usedDefIds.add(defId);
        } else {
          const existingNorm = serializer
            .serializeToString(existingDef)
            .replace(/\s+xmlns(?:[:\w-]+)?="[^"]*"/g, '')
            .trim();
          const incomingNorm = serializer
            .serializeToString(defNode)
            .replace(/\s+xmlns(?:[:\w-]+)?="[^"]*"/g, '')
            .trim();
          if (existingNorm !== incomingNorm) {
            let renamedId = `${defId}_copy`;
            let suffix = 2;
            while (usedDefIds.has(renamedId)) {
              renamedId = `${defId}_copy_${suffix++}`;
            }
            usedDefIds.add(renamedId);
            defIdRewrites.set(defId, renamedId);
            const clonedDef = doc.importNode(defNode, true) as Element;
            clonedDef.setAttribute('id', renamedId);
            studioDefs.appendChild(clonedDef);
            importedDefNodes.push(clonedDef);
          }
        }
      }
    }
  }

  const applyDefIdRewrites = (root: Element) => {
    if (defIdRewrites.size === 0) return;
    const nodes = [root, ...Array.from(root.querySelectorAll('*'))];
    for (const node of nodes) {
      for (const attr of Array.from(node.attributes)) {
        if (!attr.value || !attr.value.includes('#')) continue;
        let updated = attr.value.replace(
          /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi,
          (full, q: string, refId: string) => {
            const mapped = defIdRewrites.get(refId);
            return mapped ? `url(${q}#${mapped}${q})` : full;
          }
        );
        const attrLower = attr.name.toLowerCase();
        if (attrLower === 'href' || attrLower === 'xlink:href') {
          const trimmed = updated.trim();
          if (trimmed.startsWith('#')) {
            const mapped = defIdRewrites.get(trimmed.slice(1));
            if (mapped) updated = `#${mapped}`;
          }
        }
        if (updated !== attr.value) {
          node.setAttribute(attr.name, updated);
        }
      }
    }
  };

  for (const defNode of importedDefNodes) {
    applyDefIdRewrites(defNode);
  }
  applyDefIdRewrites(sourceGroup);

  const existingIds = getAllManagedLayerIds(svg);
  const baseId = sanitizeLayerId(item.name || item.id);
  let nextId = baseId;
  let suffix = 2;
  while (existingIds.has(nextId)) {
    nextId = `${baseId}_${suffix++}`;
  }
  existingIds.add(nextId);

  const imported = doc.importNode(sourceGroup, true) as Element;
  imported.setAttribute('id', nextId);
  imported.setAttribute('data-name', item.name || displayNameFromId(nextId));

  // Deduplicate nested managed group IDs inside the pasted group
  for (const nested of Array.from(imported.querySelectorAll('g[id]'))) {
    if (!isManagedLayerGroup(nested)) continue;
    const oldChildId = sanitizeLayerId(nested.getAttribute('id') || 'Item');
    let nextChildId = oldChildId;
    let cSuffix = 2;
    while (existingIds.has(nextChildId)) {
      nextChildId = `${oldChildId}_${cSuffix++}`;
    }
    existingIds.add(nextChildId);
    nested.setAttribute('id', nextChildId);
  }

  const dx = options?.offsetX ?? 0;
  const dy = options?.offsetY ?? 0;
  if (dx !== 0 || dy !== 0) {
    const t = parseLayerTransform(imported, width, height);
    writeLayerTransform(imported, { ...t, x: t.x + dx, y: t.y + dy });
  }

  if (options?.parentId) {
    const targetParent = findLayerGroup(svg, options.parentId);
    if (targetParent) {
      targetParent.setAttribute('data-vm-group', 'true');
      targetParent.appendChild(imported);
    } else {
      svg.appendChild(imported);
    }
  } else {
    svg.appendChild(imported);
  }

  return { svgString: serializeSvgRoot(svg), pastedLayerId: nextId };
}

export function resizeArtboardSvg(
  svgString: string,
  newWidth: number,
  newHeight: number,
  options?: { recenterLayers?: boolean }
): string {
  const { svg } = parseSvgRoot(svgString);
  const { width: oldW, height: oldH } = getViewBoxDimensions(svg);

  svg.setAttribute('viewBox', `0 0 ${newWidth} ${newHeight}`);
  svg.setAttribute('width', String(newWidth));
  svg.setAttribute('height', String(newHeight));

  if (oldW === newWidth && oldH === newHeight) {
    return serializeSvgRoot(svg);
  }

  const recenterLayers = options?.recenterLayers ?? false;
  const dxCenter = Math.round(((newWidth - oldW) / 2) * 10) / 10;
  const dyCenter = Math.round(((newHeight - oldH) / 2) * 10) / 10;

  for (const child of Array.from(svg.children)) {
    if (!isManagedLayerGroup(child)) continue;
    const id = child.getAttribute('id') || '';
    const isBackdrop =
      id.startsWith('BG_') ||
      /^Background(?:_|$)/i.test(id) ||
      child.getAttribute('data-vm-role') === 'backdrop';

    if (isBackdrop) {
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

    // Only shift foreground layers when recenterLayers is explicitly requested
    if (recenterLayers) {
      const t = parseLayerTransform(child, oldW, oldH);
      writeLayerTransform(child, {
        ...t,
        x: Math.round((t.x + dxCenter) * 10) / 10,
        y: Math.round((t.y + dyCenter) * 10) / 10,
      });
    }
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
  const baseId = sanitizeLayerId(asset.name);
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

function cleanFloat(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) return '0';
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(n * factor) / factor;
  const safe = Math.abs(rounded) < 1e-9 ? 0 : rounded;
  return String(safe);
}

function formatMatrixAttr(m: DOMMatrix): string {
  const isIdentity =
    Math.abs(m.a - 1) < 1e-4 &&
    Math.abs(m.b) < 1e-4 &&
    Math.abs(m.c) < 1e-4 &&
    Math.abs(m.d - 1) < 1e-4 &&
    Math.abs(m.e) < 1e-2 &&
    Math.abs(m.f) < 1e-2;
  if (isIdentity) return '';
  if (
    Math.abs(m.a - 1) < 1e-4 &&
    Math.abs(m.b) < 1e-4 &&
    Math.abs(m.c) < 1e-4 &&
    Math.abs(m.d - 1) < 1e-4
  ) {
    return `translate(${cleanFloat(m.e, 2)} ${cleanFloat(m.f, 2)})`;
  }
  return `matrix(${cleanFloat(m.a, 4)} ${cleanFloat(m.b, 4)} ${cleanFloat(m.c, 4)} ${cleanFloat(m.d, 4)} ${cleanFloat(m.e, 2)} ${cleanFloat(m.f, 2)})`;
}

const EXPORT_DRAWABLE_SELECTOR = 'path,rect,circle,ellipse,polygon,polyline,line,text,image,use';

const SINGLE_NUMERIC_ATTRS = new Set([
  'x',
  'y',
  'width',
  'height',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'stroke-width',
  'stroke-dashoffset',
  'stroke-miterlimit',
]);

const LIST_NUMERIC_ATTRS = new Set(['points', 'stroke-dasharray']);

function roundNoisyNumberToken(raw: string, decimals = 2): string {
  if (!/(?:\.\d{3,}|[eE][+-]?\d+)/.test(raw)) return raw;
  const num = parseFloat(raw);
  if (!Number.isFinite(num)) return raw;
  return cleanFloat(num, decimals);
}

/**
 * Rounds noisy floating-point numbers (3+ decimal places or scientific notation) in SVG path `d`
 * data to 2 decimal places while strictly preserving arc `large-arc-flag` and `sweep-flag` bits.
 */
function roundPathDataNumbers(d: string): string {
  return roundSvgPathDataNumbers(d, 2);
}

function roundTransformAttrNumbers(transform: string): string {
  if (!/(?:\.\d{3,}|[eE][+-]?\d+)/.test(transform)) return transform;
  return transform.replace(/([a-zA-Z]+)\(([^)]+)\)/g, (_full, fnName: string, args: string) => {
    const lower = fnName.toLowerCase();
    const tokens = args.trim().split(/[\s,]+/).filter(Boolean);
    const rounded = tokens.map((tok, idx) => {
      const decimals =
        lower === 'scale' || (lower === 'matrix' && idx < 4) ? 4 : 2;
      return roundNoisyNumberToken(tok, decimals);
    });
    return `${fnName}(${rounded.join(' ')})`;
  });
}

function roundExportNumericAttributes(svg: Element): void {
  const all = [svg, ...Array.from(svg.querySelectorAll('*'))];
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value;
      if (SINGLE_NUMERIC_ATTRS.has(name)) {
        const trimmed = val.trim();
        if (/^[+-]?(?:\d+\.\d+|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
          const next = roundNoisyNumberToken(trimmed, 2);
          if (next !== val) el.setAttribute(attr.name, next);
        }
      } else if (LIST_NUMERIC_ATTRS.has(name)) {
        const next = val.replace(/[+-]?(?:\d+\.\d+|\.\d+|\d+)(?:[eE][+-]?\d+)?/g, (tok) =>
          roundNoisyNumberToken(tok, 2)
        );
        if (next !== val) el.setAttribute(attr.name, next);
      } else if (name === 'd') {
        const next = roundPathDataNumbers(val);
        if (next !== val) el.setAttribute(attr.name, next);
      } else if (name === 'transform') {
        const next = roundTransformAttrNumbers(val);
        if (next !== val) el.setAttribute(attr.name, next);
      }
    }
  }
}

/**
 * Unwraps unnamed internal helper `<g data-vm-internal="true">` and `<g id="__VM_*">` wrappers
 * cleanly before export so Illustrator never receives anonymous intermediate sub-groups.
 */
function unwrapInternalWrappers(svg: Element): void {
  const INHERITED_PAINT_ATTRS = [
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-dasharray',
    'fill-rule',
  ];

  // Process deepest wrappers first
  const wrappers = Array.from(
    svg.querySelectorAll('g[data-vm-internal="true"], g[id^="__VM_"]')
  ).reverse();
  for (const wrap of wrappers) {
    const parent = wrap.parentElement;
    if (!parent) continue;

    // Push inherited paint attrs down to direct children that don't explicitly set them
    for (const attr of INHERITED_PAINT_ATTRS) {
      const val = wrap.getAttribute(attr);
      if (!val) continue;
      for (const child of Array.from(wrap.children)) {
        if (!child.hasAttribute(attr)) {
          child.setAttribute(attr, val);
        }
      }
    }

    const wrapTransform = wrap.getAttribute('transform');
    if (wrapTransform) {
      const wrapMat = parseSvgTransformAttrToMatrix(wrapTransform);
      const siblingElements = Array.from(parent.children).filter(
        (c) => c.tagName.toLowerCase() !== 'defs'
      );
      if (parent.tagName.toLowerCase() === 'g' && siblingElements.length === 1) {
        const parentMat = parseSvgTransformAttrToMatrix(parent.getAttribute('transform'));
        const combined = parentMat.multiply(wrapMat);
        const formatted = formatMatrixAttr(combined);
        if (formatted) parent.setAttribute('transform', formatted);
        else parent.removeAttribute('transform');
      } else {
        for (const child of Array.from(wrap.children)) {
          const childMat = parseSvgTransformAttrToMatrix(child.getAttribute('transform'));
          const combined = wrapMat.multiply(childMat);
          const formatted = formatMatrixAttr(combined);
          if (formatted) child.setAttribute('transform', formatted);
          else child.removeAttribute('transform');
        }
      }
    }

    while (wrap.firstChild) {
      parent.insertBefore(wrap.firstChild, wrap);
    }
    wrap.remove();
  }
}

function isExportBackgroundGroup(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'g') return false;
  const id = el.getAttribute('id') || '';
  const dataName = el.getAttribute('data-name') || '';
  return (
    /^(?:00_)?(?:BG|Background)(?:_|$)/i.test(id) ||
    /^background$/i.test(dataName.trim())
  );
}

function insertBackgroundGroup(
  doc: Document,
  svg: Element,
  width: number,
  height: number,
  fillHex: string
): void {
  const bgGroup = doc.createElementNS(SVG_NS, 'g');
  bgGroup.setAttribute('id', 'Background');

  const bgRect = doc.createElementNS(SVG_NS, 'rect');
  bgRect.setAttribute('x', '0');
  bgRect.setAttribute('y', '0');
  bgRect.setAttribute('width', String(width));
  bgRect.setAttribute('height', String(height));
  bgRect.setAttribute('fill', fillHex);
  bgGroup.appendChild(bgRect);

  const defs = Array.from(svg.children).find((c) => c.tagName.toLowerCase() === 'defs');
  if (defs && defs.nextSibling) {
    svg.insertBefore(bgGroup, defs.nextSibling);
  } else {
    svg.insertBefore(bgGroup, svg.firstChild);
  }
}

function applyBackgroundOverride(
  doc: Document,
  svg: Element,
  width: number,
  height: number,
  backgroundMode: ArtboardBackgroundMode,
  backgroundColor: string
): void {
  const bgGroups = Array.from(svg.children).filter(isExportBackgroundGroup);

  if (backgroundMode === 'solid') {
    const hasVisibleBg = bgGroups.some(
      (g) =>
        g.getAttribute('display') !== 'none' &&
        g.getAttribute('visibility') !== 'hidden' &&
        Boolean(g.querySelector(EXPORT_DRAWABLE_SELECTOR))
    );
    if (!hasVisibleBg) {
      insertBackgroundGroup(doc, svg, width, height, backgroundColor || '#0D1220');
    }
    return;
  }

  for (const child of bgGroups) {
    child.setAttribute('display', 'none');
  }

  if (backgroundMode === 'black' || backgroundMode === 'chroma-green') {
    const fillHex = backgroundMode === 'black' ? '#000000' : '#00FF00';
    insertBackgroundGroup(doc, svg, width, height, fillHex);
  }
}

/**
 * Removes empty `<g>` groups bottom-up until fixpoint (zero drawable descendants and zero child `<g>`).
 */
function pruneEmptyGroups(svg: Element): number {
  let removed = 0;
  let changed = true;
  while (changed) {
    changed = false;
    const groups = Array.from(svg.querySelectorAll('g')).reverse();
    for (const g of groups) {
      if (g.closest('defs')) continue;
      const hasChildGroup = Array.from(g.children).some((c) => c.tagName.toLowerCase() === 'g');
      const hasDrawable = Boolean(g.querySelector(EXPORT_DRAWABLE_SELECTOR));
      if (!hasChildGroup && !hasDrawable) {
        g.remove();
        removed++;
        changed = true;
      }
    }
  }
  return removed;
}

function extractOwnBlendMode(el: Element): string {
  const styleAttr = el.getAttribute('style') || '';
  if (styleAttr) {
    for (const part of styleAttr.split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      if (key === 'mix-blend-mode') {
        const val = part.slice(idx + 1).trim().toLowerCase();
        if (val) return val;
      }
    }
  }
  return (el.getAttribute('mix-blend-mode') || '').trim().toLowerCase();
}

function removeOwnBlendMode(el: Element): void {
  el.removeAttribute('mix-blend-mode');
  const styleAttr = el.getAttribute('style') || '';
  if (!styleAttr) return;
  const remaining = styleAttr
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !/^mix-blend-mode\s*:/i.test(s))
    .join('; ');
  if (remaining) el.setAttribute('style', remaining);
  else el.removeAttribute('style');
}

/**
 * Strips redundant duplicate `mix-blend-mode` declarations on descendants when an ancestor `<g>`
 * already applies the exact same blend mode (prevents double-blending & EPS flattener bloat).
 */
function stripDuplicateNestedBlendModes(svg: Element): number {
  let stripped = 0;
  const walk = (el: Element, inheritedBlend: string | null) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'defs') return;

    const ownBlend = extractOwnBlendMode(el);
    let nextInherited = inheritedBlend;

    if (ownBlend && ownBlend !== 'normal') {
      if (inheritedBlend && ownBlend === inheritedBlend) {
        removeOwnBlendMode(el);
        stripped++;
      } else {
        nextInherited = ownBlend;
      }
    }

    for (const child of Array.from(el.children)) {
      walk(child, nextInherited);
    }
  };

  for (const child of Array.from(svg.children)) {
    walk(child, null);
  }
  return stripped;
}

const WRAPPER_EFFECT_ATTRS = new Set([
  'transform',
  'clip-path',
  'mask',
  'filter',
  'mix-blend-mode',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'fill-rule',
  'color',
  'display',
  'visibility',
  'class',
]);

const BLEND_SUFFIX_ID_RE = /(?:_Screen|_Multiply)(?:$|_)/i;

function isRedundantWrapperGroup(g: Element): boolean {
  if (g.tagName.toLowerCase() !== 'g') return false;
  if (g.closest('defs')) return false;
  if (g.children.length !== 1) return false;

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
    if (lower === 'style') {
      if (val.length > 0) return false;
      continue;
    }
    if (WRAPPER_EFFECT_ATTRS.has(lower) && val.length > 0) {
      return false;
    }
    // Preserve any unknown functional attribute
    if (val.length > 0) return false;
  }

  return true;
}

/**
 * Unwraps redundant single-child `<g>` wrappers that carry no transform, clip-path, mask, filter,
 * opacity, blend mode, or paint attributes. Strictly preserves semantic top-level layers under `<svg>`
 * (unless an unnamed root `<g>` wraps a single child `<g>`) and preserves `*_Screen` / `*_Multiply` IDs.
 */
function pruneRedundantSingleChildGroups(svg: Element): number {
  let unwrapped = 0;
  let changed = true;
  while (changed) {
    changed = false;
    const groups = Array.from(svg.querySelectorAll('g')).reverse();
    for (const g of groups) {
      const parent = g.parentElement;
      if (!parent || !isRedundantWrapperGroup(g)) continue;

      const onlyChild = g.children[0];
      if (!onlyChild) continue;
      const isTopLevel = parent === svg;
      const gId = (g.getAttribute('id') || '').trim();
      const childId = (onlyChild.getAttribute('id') || '').trim();

      // Always keep named top-level semantic layers directly under <svg>
      if (isTopLevel) {
        const isUnnamedWrappingGroup =
          !gId && onlyChild.tagName.toLowerCase() === 'g';
        if (!isUnnamedWrappingGroup) continue;
      }

      // Preserve Illustrator blend-mode ID conventions (*_Screen / *_Multiply)
      if (BLEND_SUFFIX_ID_RE.test(gId)) {
        if (!childId) {
          onlyChild.setAttribute('id', gId);
        } else if (!BLEND_SUFFIX_ID_RE.test(childId)) {
          continue;
        }
      } else if (gId && !childId) {
        onlyChild.setAttribute('id', gId);
        const gDataName = g.getAttribute('data-name');
        if (gDataName && !onlyChild.getAttribute('data-name')) {
          onlyChild.setAttribute('data-name', gDataName);
        }
      }

      parent.insertBefore(onlyChild, g);
      g.remove();
      unwrapped++;
      changed = true;
    }
  }
  return unwrapped;
}

export function prepareExportSvg(
  svgString: string,
  options: {
    backgroundMode: ArtboardBackgroundMode;
    backgroundColor: string;
    flattenOpacity?: boolean;
    includeHiddenLayers?: boolean;
    clipToArtboard?: boolean;
  }
): string {
  let working = svgString;

  if (options.flattenOpacity === true) {
    working = flattenSvgForIllustrator(working, options.backgroundColor, {
      removeFilters: true,
      stripInternalAttrs: false,
    }).svgString;
  }

  const { doc, svg } = parseSvgRoot(working);
  const { width, height } = getViewBoxDimensions(svg);
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  // Unwrap any internal helper wrappers cleanly before cleaning attributes
  unwrapInternalWrappers(svg);

  // Wrap any stray root-level drawable shapes under <svg> into a named <g> (never stray primitives)
  const strayRootDrawables = Array.from(svg.children).filter((child) => {
    const tag = child.tagName.toLowerCase();
    return tag !== 'g' && tag !== 'defs' && tag !== 'title' && tag !== 'desc' && tag !== 'metadata';
  });
  if (strayRootDrawables.length > 0) {
    const wrapG = doc.createElementNS(SVG_NS, 'g');
    wrapG.setAttribute('id', 'Artwork');
    wrapG.setAttribute('data-name', 'Artwork');
    svg.insertBefore(wrapG, strayRootDrawables[0]);
    for (const stray of strayRootDrawables) {
      wrapG.appendChild(stray);
    }
  }

  applyBackgroundOverride(
    doc,
    svg,
    width,
    height,
    options.backgroundMode,
    options.backgroundColor
  );

  // Remove all hidden layers & hidden leaf elements (including inline style) if excluded
  // so hidden junk never survives into Illustrator .AI/.EPS or claims clean IDs/<defs>
  if (!options.includeHiddenLayers) {
    const isHiddenStyleOrAttr = (el: Element): boolean => {
      const dispAttr = (el.getAttribute('display') || '').trim().toLowerCase();
      const visAttr = (el.getAttribute('visibility') || '').trim().toLowerCase();
      if (dispAttr === 'none' || visAttr === 'hidden' || visAttr === 'collapse') return true;
      const styleAttr = el.getAttribute('style') || '';
      if (styleAttr) {
        for (const part of styleAttr.split(';')) {
          const colonIdx = part.indexOf(':');
          if (colonIdx === -1) continue;
          const k = part.slice(0, colonIdx).trim().toLowerCase();
          const v = part.slice(colonIdx + 1).trim().toLowerCase();
          if (k === 'display' && v === 'none') return true;
          if (k === 'visibility' && (v === 'hidden' || v === 'collapse')) return true;
        }
      }
      return false;
    };
    for (const el of Array.from(svg.querySelectorAll('*')).reverse()) {
      if (el.closest('defs')) continue;
      if (isHiddenStyleOrAttr(el)) {
        el.remove();
      }
    }
  }

  // Auto-sanitize duplicate nested mix-blend-mode declarations (parent <g> + child sharing same blend mode)
  stripDuplicateNestedBlendModes(svg);

  // Prune empty <g> groups and redundant single-child wrapper <g> nodes bottom-up
  pruneEmptyGroups(svg);
  pruneRedundantSingleChildGroups(svg);
  pruneEmptyGroups(svg);

  // Normalize exported <g> IDs into 100% clean, XML-valid human Illustrator names
  // (no numeric prefixes like 00_, no Layer_/Asset_ prefixes, and no generic Group_2..9 on unnamed sub-groups)
  const usedExportIds = new Set<string>();
  for (const defEl of Array.from(svg.querySelectorAll('defs [id]'))) {
    const did = defEl.getAttribute('id');
    if (did) usedExportIds.add(did);
  }
  for (const g of Array.from(svg.querySelectorAll('g'))) {
    if (g.closest('defs')) continue;
    const rawId = (g.getAttribute('id') || '').trim();
    const rawDataName = (g.getAttribute('data-name') || '').trim();
    const isTopLevel = g.parentElement === svg;

    // Only normalize explicit legacy/synthesized "00_Background" / "Background" IDs;
    // preserve semantic BG_* top-level group names (e.g., BG_Sky, BG_Environment, BG_Backdrop).
    if (rawId === '00_Background' || rawId === 'Background') {
      let bgId = 'Background';
      let suffix = 2;
      while (usedExportIds.has(bgId)) {
        bgId = `Background_${suffix++}`;
      }
      usedExportIds.add(bgId);
      g.setAttribute('id', bgId);
      continue;
    }

    // Do not stamp generic Group_2..Group_9 IDs onto unnamed internal <g> wrapper nodes
    if (!isTopLevel && !rawId && !rawDataName) {
      g.removeAttribute('id');
      continue;
    }

    // Preserve Illustrator blend-mode suffix conventions (*_Screen / *_Multiply) from rawId or CSS blend mode
    const ownBlend = extractOwnBlendMode(g);
    let requiredBlendSuffix = '';
    if (/_Screen(?:$|_)/i.test(rawId) || ownBlend === 'screen') {
      requiredBlendSuffix = '_Screen';
    } else if (/_Multiply(?:$|_)/i.test(rawId) || ownBlend === 'multiply') {
      requiredBlendSuffix = '_Multiply';
    }

    const friendlyName = rawDataName || rawId;
    let cleanBase = sanitizeLayerId(friendlyName || 'Artwork');
    if (requiredBlendSuffix && !BLEND_SUFFIX_ID_RE.test(cleanBase)) {
      cleanBase = `${cleanBase}${requiredBlendSuffix}`;
    }

    let finalId = cleanBase;
    let suffix = 2;
    while (usedExportIds.has(finalId)) {
      if (requiredBlendSuffix && finalId.endsWith(requiredBlendSuffix)) {
        const stem = cleanBase.slice(0, cleanBase.length - requiredBlendSuffix.length);
        finalId = `${stem}_${suffix++}${requiredBlendSuffix}`;
      } else {
        finalId = `${cleanBase}_${suffix++}`;
      }
    }
    usedExportIds.add(finalId);
    g.setAttribute('id', finalId);
  }

  // Selective Illustrator artboard clipping mask + strict <clipPath> rect clamping to [0, width] x [0, height]
  if (options.clipToArtboard === true) {
    // 1. Clamp every <clipPath> <rect> inside <defs> strictly inside [0, width] x [0, height]
    // so padded clipPaths (e.g. wave reflections) never push Illustrator's EPS BoundingBox outside the artboard.
    for (const clipRect of Array.from(svg.querySelectorAll('defs clipPath rect'))) {
      const rx = Number.parseFloat(clipRect.getAttribute('x') || '0');
      const ry = Number.parseFloat(clipRect.getAttribute('y') || '0');
      const rw = Number.parseFloat(clipRect.getAttribute('width') || '0');
      const rh = Number.parseFloat(clipRect.getAttribute('height') || '0');
      if (Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rw) && Number.isFinite(rh)) {
        const clampedX = Math.max(0, Math.min(width, rx));
        const clampedY = Math.max(0, Math.min(height, ry));
        const clampedRight = Math.max(clampedX, Math.min(width, rx + rw));
        const clampedBottom = Math.max(clampedY, Math.min(height, ry + rh));
        const clampedW = Math.round((clampedRight - clampedX) * 100) / 100;
        const clampedH = Math.round((clampedBottom - clampedY) * 100) / 100;
        if (
          Math.abs(clampedX - rx) > 0.001 ||
          Math.abs(clampedY - ry) > 0.001 ||
          Math.abs(clampedW - rw) > 0.001 ||
          Math.abs(clampedH - rh) > 0.001
        ) {
          clipRect.setAttribute('x', String(Math.round(clampedX * 100) / 100));
          clipRect.setAttribute('y', String(Math.round(clampedY * 100) / 100));
          clipRect.setAttribute('width', String(clampedW));
          clipRect.setAttribute('height', String(clampedH));
        }
      }
    }

    // Helper: detect if an element already carries a clip-path whose <clipPath> shapes
    // (<rect>, <polygon>, or <path>) are strictly within [0, width] x [0, height]
    const isAlreadyClippedWithinArtboard = (el: Element): boolean => {
      const rawClip = (el.getAttribute('clip-path') || '').trim();
      const match = rawClip.match(/url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)/i);
      if (!match) return false;
      const cp = svg.querySelector(`defs clipPath[id="${CSS.escape(match[1])}"]`);
      if (!cp || cp.children.length === 0) return false;
      const elMat = getElementWorldMatrix2D(el);
      const ptOutside = (x: number, y: number): boolean => {
        const pt = applyMatrix2D(elMat, x, y);
        return pt.x < -0.5 || pt.y < -0.5 || pt.x > width + 0.5 || pt.y > height + 0.5;
      };
      for (const shape of Array.from(cp.children)) {
        const sTag = shape.tagName.toLowerCase();
        if (sTag === 'rect') {
          const rx = Number.parseFloat(shape.getAttribute('x') || '0');
          const ry = Number.parseFloat(shape.getAttribute('y') || '0');
          const rw = Number.parseFloat(shape.getAttribute('width') || '0');
          const rh = Number.parseFloat(shape.getAttribute('height') || '0');
          if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) {
            return false;
          }
          const tb = transformLocalBoundsByMatrix2D(
            { minX: rx, minY: ry, maxX: rx + rw, maxY: ry + rh },
            elMat
          );
          if (tb.minX < -0.5 || tb.minY < -0.5 || tb.maxX > width + 0.5 || tb.maxY > height + 0.5) {
            return false;
          }
        } else if (sTag === 'polygon') {
          const nums = (shape.getAttribute('points') || '').match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi);
          if (!nums || nums.length < 6) return false;
          for (let i = 0; i + 1 < nums.length; i += 2) {
            const px = Number.parseFloat(nums[i]);
            const py = Number.parseFloat(nums[i + 1]);
            if (!Number.isFinite(px) || !Number.isFinite(py) || ptOutside(px, py)) {
              return false;
            }
          }
        } else if (sTag === 'path') {
          const cmds = parseSvgPathCommands(shape.getAttribute('d') || '');
          if (cmds.length === 0) return false;
          let cx = 0;
          let cy = 0;
          let sx = 0;
          let sy = 0;
          let checkedAny = false;
          for (const { upper, rel, args } of cmds) {
            if (upper === 'Z') {
              cx = sx;
              cy = sy;
            } else if (upper === 'M' || upper === 'L' || upper === 'T') {
              cx = rel ? cx + args[0] : args[0];
              cy = rel ? cy + args[1] : args[1];
              if (upper === 'M') {
                sx = cx;
                sy = cy;
              }
              checkedAny = true;
              if (ptOutside(cx, cy)) return false;
            } else if (upper === 'H') {
              cx = rel ? cx + args[0] : args[0];
              checkedAny = true;
              if (ptOutside(cx, cy)) return false;
            } else if (upper === 'V') {
              cy = rel ? cy + args[0] : args[0];
              checkedAny = true;
              if (ptOutside(cx, cy)) return false;
            } else if (upper === 'C') {
              const [x1, y1, x2, y2, x, y] = args;
              checkedAny = true;
              if (
                ptOutside(rel ? cx + x1 : x1, rel ? cy + y1 : y1) ||
                ptOutside(rel ? cx + x2 : x2, rel ? cy + y2 : y2)
              ) {
                return false;
              }
              cx = rel ? cx + x : x;
              cy = rel ? cy + y : y;
              if (ptOutside(cx, cy)) return false;
            } else if (upper === 'S' || upper === 'Q') {
              const [x1, y1, x, y] = args;
              checkedAny = true;
              if (ptOutside(rel ? cx + x1 : x1, rel ? cy + y1 : y1)) return false;
              cx = rel ? cx + x : x;
              cy = rel ? cy + y : y;
              if (ptOutside(cx, cy)) return false;
            } else if (upper === 'A') {
              cx = rel ? cx + args[5] : args[5];
              cy = rel ? cy + args[6] : args[6];
              checkedAny = true;
              if (ptOutside(cx, cy)) return false;
            }
          }
          if (!checkedAny) return false;
        } else {
          return false;
        }
      }
      return true;
    };

    const hasBlendModeInSubtree = (el: Element): boolean => {
      const own = extractOwnBlendMode(el);
      if (own && own !== 'normal') return true;
      for (const desc of Array.from(el.querySelectorAll('*'))) {
        if (desc.closest('defs')) continue;
        const b = extractOwnBlendMode(desc);
        if (b && b !== 'normal') return true;
      }
      return false;
    };

    const isLeafOverflowingArtboard = (leaf: Element): boolean => {
      const tol = 0.5;
      const mat = getElementWorldMatrix2D(leaf);
      const pad = getLeafWorldStrokePadding(leaf, mat);
      const outside = (x: number, y: number): boolean => {
        const pt = applyMatrix2D(mat, x, y);
        return (
          pt.x - pad < -tol ||
          pt.y - pad < -tol ||
          pt.x + pad > width + tol ||
          pt.y + pad > height + tol
        );
      };
      const tag = leaf.tagName.toLowerCase();
      if (tag === 'rect') {
        const x = Number.parseFloat(leaf.getAttribute('x') || '0');
        const y = Number.parseFloat(leaf.getAttribute('y') || '0');
        const w = Number.parseFloat(leaf.getAttribute('width') || '0');
        const h = Number.parseFloat(leaf.getAttribute('height') || '0');
        return outside(x, y) || outside(x + w, y) || outside(x, y + h) || outside(x + w, y + h);
      }
      if (tag === 'circle') {
        const cx = Number.parseFloat(leaf.getAttribute('cx') || '0');
        const cy = Number.parseFloat(leaf.getAttribute('cy') || '0');
        const r = Number.parseFloat(leaf.getAttribute('r') || '0');
        return outside(cx - r, cy) || outside(cx + r, cy) || outside(cx, cy - r) || outside(cx, cy + r);
      }
      if (tag === 'ellipse') {
        const cx = Number.parseFloat(leaf.getAttribute('cx') || '0');
        const cy = Number.parseFloat(leaf.getAttribute('cy') || '0');
        const rx = Number.parseFloat(leaf.getAttribute('rx') || '0');
        const ry = Number.parseFloat(leaf.getAttribute('ry') || '0');
        return outside(cx - rx, cy) || outside(cx + rx, cy) || outside(cx, cy - ry) || outside(cx, cy + ry);
      }
      if (tag === 'line') {
        const x1 = Number.parseFloat(leaf.getAttribute('x1') || '0');
        const y1 = Number.parseFloat(leaf.getAttribute('y1') || '0');
        const x2 = Number.parseFloat(leaf.getAttribute('x2') || '0');
        const y2 = Number.parseFloat(leaf.getAttribute('y2') || '0');
        return outside(x1, y1) || outside(x2, y2);
      }
      if (tag === 'polygon' || tag === 'polyline') {
        const nums = (leaf.getAttribute('points') || '').match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi);
        if (!nums) return false;
        for (let i = 0; i + 1 < nums.length; i += 2) {
          if (outside(Number.parseFloat(nums[i]), Number.parseFloat(nums[i + 1]))) return true;
        }
        return false;
      }
      if (tag === 'path') {
        const commands = parseSvgPathCommands(leaf.getAttribute('d') || '');
        let cx = 0;
        let cy = 0;
        let sx = 0;
        let sy = 0;
        for (const { upper, rel, args } of commands) {
          if (upper === 'Z') {
            cx = sx;
            cy = sy;
          } else if (upper === 'M' || upper === 'L' || upper === 'T') {
            cx = rel ? cx + args[0] : args[0];
            cy = rel ? cy + args[1] : args[1];
            if (upper === 'M') {
              sx = cx;
              sy = cy;
            }
            if (outside(cx, cy)) return true;
          } else if (upper === 'H') {
            cx = rel ? cx + args[0] : args[0];
            if (outside(cx, cy)) return true;
          } else if (upper === 'V') {
            cy = rel ? cy + args[0] : args[0];
            if (outside(cx, cy)) return true;
          } else if (upper === 'C') {
            const [x1, y1, x2, y2, x, y] = args;
            if (
              outside(rel ? cx + x1 : x1, rel ? cy + y1 : y1) ||
              outside(rel ? cx + x2 : x2, rel ? cy + y2 : y2)
            ) {
              return true;
            }
            cx = rel ? cx + x : x;
            cy = rel ? cy + y : y;
            if (outside(cx, cy)) return true;
          } else if (upper === 'S' || upper === 'Q') {
            const [x1, y1, x, y] = args;
            if (outside(rel ? cx + x1 : x1, rel ? cy + y1 : y1)) return true;
            cx = rel ? cx + x : x;
            cy = rel ? cy + y : y;
            if (outside(cx, cy)) return true;
          } else if (upper === 'A') {
            cx = rel ? cx + args[5] : args[5];
            cy = rel ? cy + args[6] : args[6];
            if (outside(cx, cy)) return true;
          }
        }
      }
      return false;
    };

    // 2. Clip top-level groups that overflow [0, width] x [0, height]
    const topLevelGroups = Array.from(svg.children).filter(
      (child) => child.tagName.toLowerCase() === 'g'
    );
    const overflowingIndices = measureTopLevelOverflowingGroupIndices(svg, width, height);
    if (overflowingIndices.size > 0) {
      const defs = getOrCreateDefs(doc, svg);
      const existingClip = defs.querySelector('#Artboard_Clip');
      if (existingClip) existingClip.remove();
      const clipPath = doc.createElementNS(SVG_NS, 'clipPath');
      clipPath.setAttribute('id', 'Artboard_Clip');
      const clipRect = doc.createElementNS(SVG_NS, 'rect');
      clipRect.setAttribute('x', '0');
      clipRect.setAttribute('y', '0');
      clipRect.setAttribute('width', String(width));
      clipRect.setAttribute('height', String(height));
      clipPath.appendChild(clipRect);
      defs.appendChild(clipPath);

      let localClipCounter = 0;
      const getArtboardClipIdForElement = (el: Element): string => {
        const mat = getElementWorldMatrix2D(el);
        if (isIdentityMatrix2D(mat)) {
          return 'Artboard_Clip';
        }
        const inv = invertMatrix2D(mat);
        if (!inv) {
          return 'Artboard_Clip';
        }
        localClipCounter += 1;
        let clipId = `Artboard_Clip_${localClipCounter}`;
        while (defs.querySelector(`[id="${CSS.escape(clipId)}"]`)) {
          localClipCounter += 1;
          clipId = `Artboard_Clip_${localClipCounter}`;
        }
        const c1 = applyMatrix2D(inv, 0, 0);
        const c2 = applyMatrix2D(inv, width, 0);
        const c3 = applyMatrix2D(inv, width, height);
        const c4 = applyMatrix2D(inv, 0, height);
        const localCp = doc.createElementNS(SVG_NS, 'clipPath');
        localCp.setAttribute('id', clipId);
        const poly = doc.createElementNS(SVG_NS, 'polygon');
        poly.setAttribute(
          'points',
          `${cleanFloat(c1.x, 2)},${cleanFloat(c1.y, 2)} ${cleanFloat(c2.x, 2)},${cleanFloat(c2.y, 2)} ${cleanFloat(c3.x, 2)},${cleanFloat(c3.y, 2)} ${cleanFloat(c4.x, 2)},${cleanFloat(c4.y, 2)}`
        );
        localCp.appendChild(poly);
        defs.appendChild(localCp);
        return clipId;
      };

      const clipOverflowingLeavesSafely = (groupEl: Element) => {
        const leaves = Array.from(
          groupEl.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line')
        );
        for (const leaf of leaves) {
          if (leaf.closest('defs')) continue;
          // Never overwrite an existing clip-path on a leaf or re-clip leaves already inside a safe artboard clip
          if (leaf.hasAttribute('clip-path')) continue;
          let ancestorSafeClip = false;
          let cur: Element | null = leaf.parentElement;
          while (cur && cur !== svg) {
            if (cur.hasAttribute('clip-path') && isAlreadyClippedWithinArtboard(cur)) {
              ancestorSafeClip = true;
              break;
            }
            cur = cur.parentElement;
          }
          if (ancestorSafeClip) continue;
          if (!isLeafOverflowingArtboard(leaf)) continue;
          const clipId = getArtboardClipIdForElement(leaf);
          leaf.setAttribute('clip-path', `url(#${clipId})`);
        }
      };

      topLevelGroups.forEach((child, idx) => {
        if (!overflowingIndices.has(idx)) return;

        // If the top-level group is ALREADY clipped strictly inside [0, width] x [0, height]
        // (e.g. create_water_reflection's clamped waterline_clip), leave it intact with zero extra wrappers.
        if (child.hasAttribute('clip-path') && isAlreadyClippedWithinArtboard(child)) {
          return;
        }

        // If the overflowing group uses or contains mix-blend-mode, NEVER place clip-path on the
        // ancestor <g> (which would create an isolated compositing context and break Screen/Multiply);
        // apply artboard clipping safely on overflowing unclipped leaves only.
        if (hasBlendModeInSubtree(child) || child.hasAttribute('clip-path')) {
          clipOverflowingLeavesSafely(child);
        } else {
          const clipId = getArtboardClipIdForElement(child);
          child.setAttribute('clip-path', `url(#${clipId})`);
        }
      });
    }
  }

  // Strip all internal editor attributes and redundant defaults
  for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase();
      if (
        lower.startsWith('data-vm-') ||
        lower.startsWith('data-layer-') ||
        lower === 'data-name' ||
        lower === 'data-locked' ||
        lower === 'data-selected'
      ) {
        el.removeAttribute(attr.name);
      } else if (
        (lower === 'opacity' ||
          lower === 'fill-opacity' ||
          lower === 'stroke-opacity' ||
          lower === 'stop-opacity') &&
        attr.value.trim() === '1'
      ) {
        el.removeAttribute(attr.name);
      } else if ((lower === 'transform' || lower === 'class' || lower === 'style') && !attr.value.trim()) {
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

  // Round noisy floating-point numbers to 2 decimal places across geometry, paths & transforms
  roundExportNumericAttributes(svg);

  // Transitively prune orphaned <defs> entries and drop empty <defs>
  pruneOrphanedDefs(svg);
  for (const defs of Array.from(svg.querySelectorAll('defs'))) {
    if (defs.children.length === 0) {
      defs.remove();
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeSvgRoot(svg)}`;
}

export function createDefaultStudioDocument(): StudioDocument {
  const width = 5334;
  const height = 3000;

  const svgString = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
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

  <g id="BG_Studio_Backdrop" data-name="Studio Backdrop" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2667" data-vm-oy="1500">
    <rect x="0" y="0" width="5334" height="3000" fill="url(#bg_slate_grad)" />
    <line x1="293" y1="240" x2="5041" y2="240" stroke="#1E2942" stroke-width="4" />
    <line x1="293" y1="2760" x2="5041" y2="2760" stroke="#1E2942" stroke-width="4" />
    <line x1="293" y1="240" x2="293" y2="2760" stroke="#1E2942" stroke-width="4" />
    <line x1="5041" y1="240" x2="5041" y2="2760" stroke="#1E2942" stroke-width="4" />
    <line x1="2667" y1="240" x2="2667" y2="2760" stroke="#192338" stroke-width="3" stroke-dasharray="18 18" />
    <line x1="293" y1="1500" x2="5041" y2="1500" stroke="#192338" stroke-width="3" stroke-dasharray="18 18" />
  </g>

  <g id="Orbital_Tracks" data-name="Orbital Tracks" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2667" data-vm-oy="1500">
    <circle cx="2667" cy="1500" r="1080" fill="none" stroke="#22304F" stroke-width="5" />
    <circle cx="2667" cy="1500" r="853" fill="none" stroke="#2B3D66" stroke-width="5" stroke-dasharray="36 24" />
    <circle cx="2667" cy="1500" r="613" fill="none" stroke="#365085" stroke-width="6" />
    <path d="M 1587 1500 A 1080 1080 0 0 1 2667 420" fill="none" stroke="#4F7CFF" stroke-width="14" stroke-linecap="round" />
    <path d="M 3747 1500 A 1080 1080 0 0 1 2667 2580" fill="none" stroke="#FF6B4A" stroke-width="14" stroke-linecap="round" />
  </g>

  <g id="Architectural_Planes" data-name="Architectural Planes" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2600" data-vm-oy="1533">
    <polygon points="1253,1973 2160,880 2907,880 2000,1973" fill="#18243E" stroke="#2F4678" stroke-width="5" />
    <polygon points="2053,2187 3013,1040 3947,1040 2987,2187" fill="url(#cobalt_slab_grad)" />
    <polygon points="3013,1040 3947,1040 3947,1120 3013,1120" fill="#60A5FA" />
  </g>

  <g id="Focal_Core" data-name="Focal Core" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2667" data-vm-oy="1500">
    <circle cx="2667" cy="1500" r="387" fill="url(#ivory_prism_grad)" />
    <path d="M 2667 1113 A 387 387 0 0 1 3054 1500 L 2667 1500 Z" fill="#0F172A" />
    <circle cx="2667" cy="1500" r="187" fill="url(#coral_arc_grad)" />
    <circle cx="2667" cy="1500" r="75" fill="#0D1220" />
  </g>

  <g id="Satellite_Nodes" data-name="Satellite Nodes" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2667" data-vm-oy="1500">
    <circle cx="3429" cy="737" r="77" fill="#F59E0B" />
    <circle cx="3429" cy="737" r="32" fill="#0D1220" />
    <circle cx="1813" cy="2107" r="59" fill="#38BDF8" />
    <rect x="3667" y="1853" width="165" height="165" rx="26" fill="#F8FAFC" />
    <rect x="3712" y="1899" width="75" height="75" rx="14" fill="#3B82F6" />
    <polygon points="1547,853 1660,1048 1433,1048" fill="#FF6B4A" />
  </g>

  <g id="Precision_Accents" data-name="Precision Accents" data-vm-x="0" data-vm-y="0" data-vm-sx="1" data-vm-sy="1" data-vm-rot="0" data-vm-ox="2667" data-vm-oy="1500">
    <rect x="4053" y="453" width="640" height="24" rx="12" fill="#3B82F6" />
    <rect x="4053" y="512" width="427" height="24" rx="12" fill="#2A3B61" />
    <rect x="4053" y="571" width="280" height="24" rx="12" fill="#FF6B4A" />
    <circle cx="640" cy="2427" r="19" fill="#F8FAFC" />
    <circle cx="715" cy="2427" r="19" fill="#4F7CFF" />
    <circle cx="790" cy="2427" r="19" fill="#F59E0B" />
    <circle cx="865" cy="2427" r="19" fill="#FF6B4A" />
    <rect x="621" y="2499" width="453" height="16" rx="8" fill="#253454" />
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
      Orbital_Tracks: {
        preset: 'rotate',
        enabled: true,
        intensity: 1,
        speed: 1,
        phaseOffset: 0,
        easing: 'linear',
      },
      Focal_Core: {
        preset: 'pulse',
        enabled: true,
        intensity: 0.9,
        speed: 1,
        phaseOffset: 0,
        easing: 'sine',
      },
      Satellite_Nodes: {
        preset: 'float',
        enabled: true,
        intensity: 1.1,
        speed: 1,
        phaseOffset: 0.25,
        easing: 'sine',
      },
      Architectural_Planes: {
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
