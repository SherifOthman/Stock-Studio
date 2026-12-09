import {
  applyMatrix,
  getWorldMatrix,
  IDENTITY_MATRIX,
  invertMatrix,
  mulMatrix,
  parseTransformAttr,
  type Matrix2D,
} from '../../src/core/audit/seamAudit.js';
import { computeClipAwareElementWorldBBox } from '../../src/core/audit/stockAudit.js';
import {
  clipSvgMarkupToBoundarySvg,
  escapeXmlAttr,
  importInputToPathItems,
  rectToBBox,
  roundCoord,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';
import { ensureNodeSvgDom } from './nodeAuditEngine.js';
import { sanitizeClipIdSegment } from './perspectiveMath.js';

export type FitOrAlignMode =
  | 'center'
  | 'centerX'
  | 'centerY'
  | 'alignTop'
  | 'alignBottom'
  | 'alignLeft'
  | 'alignRight'
  | 'flushTop'
  | 'flushBottom'
  | 'flushLeft'
  | 'flushRight'
  | 'fitInside';

export interface TargetRectInput {
  x: number;
  y: number;
  width: number;
  height: number;
  rx?: number;
  ry?: number;
}

export interface FitOrAlignInput {
  documentSvg: string;
  layerId?: string;
  innerSvg?: string;
  defsSvg?: string;
  sourceBBox?: { x: number; y: number; width: number; height: number };
  targetLayerId?: string;
  targetRect?: TargetRectInput;
  mode: FitOrAlignMode;
  paddingPx?: number;
  preserveAspectRatio?: boolean;
  insetForTargetStroke?: boolean;
  clipToTarget?: boolean;
  tagConstraints?: boolean;
  outputLayerId?: string;
  parentId?: string;
}

export interface FitOrAlignResult {
  mode: FitOrAlignMode;
  outputLayerId: string;
  parentId?: string;
  sourceBBox: { x: number; y: number; width: number; height: number };
  targetBBox: { x: number; y: number; width: number; height: number };
  effectiveTargetBBox: { x: number; y: number; width: number; height: number };
  placedBBox: { x: number; y: number; width: number; height: number };
  dx: number;
  dy: number;
  scaleX: number;
  scaleY: number;
  transformAttr: string;
  clipPathId?: string;
  defsSvg: string;
  innerSvg: string;
  warnings: string[];
}

const SHAPE_SELECTOR = 'path, rect, polygon, polyline, circle, ellipse';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isIdentityMatrix(m: Matrix2D, eps = 1e-4): boolean {
  return (
    Math.abs(m[0] - 1) <= eps &&
    Math.abs(m[1]) <= eps &&
    Math.abs(m[2]) <= eps &&
    Math.abs(m[3] - 1) <= eps &&
    Math.abs(m[4]) <= eps &&
    Math.abs(m[5]) <= eps
  );
}

function isPureTranslation(m: Matrix2D, eps = 1e-4): boolean {
  return (
    Math.abs(m[0] - 1) <= eps &&
    Math.abs(m[1]) <= eps &&
    Math.abs(m[2]) <= eps &&
    Math.abs(m[3] - 1) <= eps
  );
}

function formatMatrixAttr(m: Matrix2D): string {
  if (isIdentityMatrix(m)) return '';
  if (isPureTranslation(m)) {
    const tx = round2(m[4]);
    const ty = round2(m[5]);
    if (tx === 0 && ty === 0) return '';
    return `translate(${tx} ${ty})`;
  }
  return `matrix(${round2(m[0])} ${round2(m[1])} ${round2(m[2])} ${round2(m[3])} ${round2(m[4])} ${round2(m[5])})`;
}

function findElementById(svg: Element, id: string): Element | null {
  for (const el of Array.from(svg.querySelectorAll('[id]'))) {
    if (el.getAttribute('id') === id && !el.closest('defs')) {
      return el;
    }
  }
  return null;
}

function serializeInnerChildren(el: Element): string {
  const serializer = new XMLSerializer();
  const out: string[] = [];
  for (const child of Array.from(el.childNodes)) {
    out.push(serializer.serializeToString(child));
  }
  return out.join('').trim();
}

function getTargetPrimaryStrokeHalf(el: Element): number {
  const candidate = el.matches(SHAPE_SELECTOR)
    ? el
    : (Array.from(el.children).find((c) => c.matches(SHAPE_SELECTOR)) ??
      el.querySelector(SHAPE_SELECTOR));
  if (!candidate) return 0;
  const stroke = (candidate.getAttribute('stroke') ?? '').trim().toLowerCase();
  const style = candidate.getAttribute('style') ?? '';
  const styleStroke = style.match(/(?:^|;)\s*stroke\s*:\s*([^;]+)/i)?.[1]?.trim().toLowerCase() ?? '';
  const effStroke = stroke || styleStroke;
  if (!effStroke || effStroke === 'none' || effStroke === 'transparent') return 0;
  const swAttr = candidate.getAttribute('stroke-width');
  const swStyle = style.match(/(?:^|;)\s*stroke-width\s*:\s*([^;]+)/i)?.[1]?.trim();
  const sw = parseFloat(swAttr ?? swStyle ?? '1');
  if (!Number.isFinite(sw) || sw <= 0) return 0;
  const mat = getWorldMatrix(candidate);
  const scale = (Math.hypot(mat[0], mat[1]) + Math.hypot(mat[2], mat[3])) / 2;
  return (sw * (Number.isFinite(scale) && scale > 0 ? scale : 1)) / 2;
}

function measureMarkupBBoxViaPaper(innerSvg: string): { x: number; y: number; width: number; height: number } | null {
  try {
    return withPaperScope((scope) => {
      const items = importInputToPathItems(scope, { svg: innerSvg });
      if (items.length === 0) return null;
      let unionBounds = items[0].bounds;
      for (let i = 1; i < items.length; i++) {
        unionBounds = unionBounds.unite(items[i].bounds);
      }
      const b = rectToBBox(unionBounds);
      return b.width > 0 || b.height > 0 ? b : null;
    });
  } catch {
    return null;
  }
}

function buildTargetClipShapeMarkup(params: {
  targetEl: Element | null;
  targetRect?: TargetRectInput;
  invParentMat: Matrix2D;
}): string {
  const { targetEl, targetRect, invParentMat } = params;
  const serializer = new XMLSerializer();

  if (targetRect) {
    const x = round2(targetRect.x);
    const y = round2(targetRect.y);
    const w = round2(targetRect.width);
    const h = round2(targetRect.height);
    const rxAttr =
      typeof targetRect.rx === 'number' && targetRect.rx > 0
        ? ` rx="${round2(Math.min(targetRect.rx, targetRect.width / 2))}"`
        : '';
    const ryAttr =
      typeof targetRect.ry === 'number' && targetRect.ry > 0
        ? ` ry="${round2(Math.min(targetRect.ry, targetRect.height / 2))}"`
        : rxAttr && targetRect.ry === undefined
          ? ''
          : '';
    const tfAttr = formatMatrixAttr(invParentMat);
    const tf = tfAttr ? ` transform="${tfAttr}"` : '';
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}"${rxAttr}${ryAttr}${tf} />`;
  }

  if (!targetEl) {
    throw new Error('clipToTarget requires either targetLayerId or targetRect.');
  }

  // Pick the primary silhouette shape(s): prefer direct child base container primitive if targetEl is a <g>
  const directPrims = targetEl.matches(SHAPE_SELECTOR)
    ? [targetEl]
    : Array.from(targetEl.children).filter(
        (c) => !c.closest('defs') && c.matches(SHAPE_SELECTOR) && !c.hasAttribute('data-vm-inside')
      );

  const primaryShape =
    directPrims.length > 0
      ? directPrims[0]
      : targetEl.querySelector(SHAPE_SELECTOR);

  if (!primaryShape) {
    throw new Error('Could not find a vector shape inside targetLayerId to build a <clipPath>.');
  }

  // If the target has a single primary primitive (rect/circle/ellipse/polygon/path), clone it cleanly
  // with exact world-to-parent local matrix so rounded rects (`rx`/`ry`) and circles stay native crisp primitives!
  if (directPrims.length <= 1) {
    const shapeWorldMat = getWorldMatrix(primaryShape);
    const localMat = mulMatrix(invParentMat, shapeWorldMat);
    const clone = primaryShape.cloneNode(false) as Element;
    for (const attr of Array.from(clone.attributes)) {
      const lower = attr.name.toLowerCase();
      if (
        lower === 'id' ||
        lower === 'fill' ||
        lower === 'stroke' ||
        lower === 'stroke-width' ||
        lower === 'stroke-linecap' ||
        lower === 'stroke-linejoin' ||
        lower === 'opacity' ||
        lower === 'style' ||
        lower === 'class' ||
        lower === 'transform' ||
        lower.startsWith('data-')
      ) {
        clone.removeAttribute(attr.name);
      }
    }
    const tfAttr = formatMatrixAttr(localMat);
    if (tfAttr) {
      clone.setAttribute('transform', tfAttr);
    }
    return serializer.serializeToString(clone).replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/gi, '');
  }

  // Multiple direct primitives in targetEl -> unite via Paper.js into one single-level clip path
  const rawMarkup = directPrims.map((p) => {
    const m = mulMatrix(invParentMat, getWorldMatrix(p));
    const tf = formatMatrixAttr(m);
    const cloned = p.cloneNode(false) as Element;
    cloned.removeAttribute('transform');
    if (tf) cloned.setAttribute('transform', tf);
    return serializer.serializeToString(cloned);
  }).join('');

  const unitedD = withPaperScope((scope) => {
    const items = importInputToPathItems(scope, { svg: rawMarkup });
    if (items.length === 0) return '';
    const united = unitePathItems(scope, items, true);
    return united ? String(united.pathData ?? '').trim() : '';
  });

  if (!unitedD) {
    // Fallback to first primitive
    const fallbackMat = mulMatrix(invParentMat, getWorldMatrix(primaryShape));
    const tf = formatMatrixAttr(fallbackMat);
    const clone = primaryShape.cloneNode(false) as Element;
    clone.removeAttribute('transform');
    if (tf) clone.setAttribute('transform', tf);
    return serializer.serializeToString(clone).replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/gi, '');
  }

  return `<path d="${escapeXmlAttr(unitedD)}" />`;
}

/**
 * Pure-JS 0ms placement & alignment solver supporting all 12 modes, transformed parent spaces
 * (via exact inverse parent matrix), edge/center-anchored scaling, rounded targetRect,
 * and single-level EPS-10 `<clipPath>` hoisting (`clipToTarget: true`).
 */
export function computeFitOrAlignToTarget(input: FitOrAlignInput): FitOrAlignResult {
  ensureNodeSvgDom();
  const parsed = new DOMParser().parseFromString(input.documentSvg, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    throw new Error('Failed to parse Studio SVG document.');
  }

  if (!input.layerId && !input.innerSvg) {
    throw new Error('fit_or_align_to_target requires either `layerId` (existing layer) or `innerSvg`.');
  }
  if (!input.targetLayerId && !input.targetRect) {
    throw new Error('fit_or_align_to_target requires either `targetLayerId` or `targetRect`.');
  }

  const warnings: string[] = [];

  // 1. Resolve source element, inner markup, source world bbox, and parent transform context
  let sourceEl: Element | null = null;
  let baseInnerSvg = input.innerSvg ?? '';
  let sourceBBox = input.sourceBBox ? { ...input.sourceBBox } : null;
  let resolvedParentId = input.parentId;
  let layerLocalMat: Matrix2D = IDENTITY_MATRIX;
  let existingParentEl: Element | null = null;

  if (input.layerId) {
    sourceEl = findElementById(svg, input.layerId);
    if (!sourceEl) {
      throw new Error(`Source layer "${input.layerId}" not found in document.`);
    }
    if (!input.innerSvg) {
      baseInnerSvg = serializeInnerChildren(sourceEl);
    }
    if (!sourceBBox) {
      const measured = computeClipAwareElementWorldBBox(svg, sourceEl);
      if (measured && (measured.width > 0 || measured.height > 0)) {
        sourceBBox = measured;
      }
    }
    layerLocalMat = parseTransformAttr(sourceEl.getAttribute('transform'));
    const pEl = sourceEl.parentElement;
    if (pEl && pEl.tagName.toLowerCase() === 'g' && pEl.getAttribute('id')) {
      existingParentEl = pEl;
      if (!resolvedParentId) {
        resolvedParentId = pEl.getAttribute('id')!.trim();
      }
    }
  }

  if (!sourceBBox && baseInnerSvg) {
    const viaPaper = measureMarkupBBoxViaPaper(baseInnerSvg);
    if (viaPaper) {
      sourceBBox = viaPaper;
    }
  }

  if (!sourceBBox || (sourceBBox.width <= 0 && sourceBBox.height <= 0)) {
    throw new Error('Could not determine a valid non-empty bounding box for the source geometry.');
  }

  // 2. Resolve destination parent element & exact parentWorldMat / invParentMat
  const destParentEl = resolvedParentId ? findElementById(svg, resolvedParentId) : existingParentEl;
  const parentWorldMat: Matrix2D = destParentEl ? getWorldMatrix(destParentEl) : IDENTITY_MATRIX;
  const invParentMat: Matrix2D = invertMatrix(parentWorldMat);

  // 3. Resolve target world bbox & optional stroke inset
  let targetEl: Element | null = null;
  let targetBBox: { x: number; y: number; width: number; height: number } | null = null;
  let targetStrokeHalf = 0;

  if (input.targetLayerId) {
    targetEl = findElementById(svg, input.targetLayerId);
    if (!targetEl) {
      throw new Error(`Target layer "${input.targetLayerId}" not found in document.`);
    }
    const measured = computeClipAwareElementWorldBBox(svg, targetEl);
    if (!measured || (measured.width <= 0 && measured.height <= 0)) {
      throw new Error(`Target layer "${input.targetLayerId}" has no measurable geometry.`);
    }
    targetBBox = measured;
    if (input.insetForTargetStroke !== false) {
      targetStrokeHalf = getTargetPrimaryStrokeHalf(targetEl);
    }
  } else if (input.targetRect) {
    targetBBox = {
      x: input.targetRect.x,
      y: input.targetRect.y,
      width: input.targetRect.width,
      height: input.targetRect.height,
    };
  }

  if (!targetBBox) {
    throw new Error('Could not resolve target bounding box.');
  }

  const paddingPx = Math.max(0, input.paddingPx ?? 0);
  const preserveAspectRatio = input.preserveAspectRatio !== false;
  const isFlushOrFit =
    input.mode === 'fitInside' ||
    input.mode === 'flushTop' ||
    input.mode === 'flushBottom' ||
    input.mode === 'flushLeft' ||
    input.mode === 'flushRight';

  const inset = isFlushOrFit ? targetStrokeHalf : 0;
  const effTarget = {
    x: targetBBox.x + inset + paddingPx,
    y: targetBBox.y + inset + paddingPx,
    width: Math.max(1, targetBBox.width - (inset + paddingPx) * 2),
    height: Math.max(1, targetBBox.height - (inset + paddingPx) * 2),
  };

  // 4. Compute world-space transformation matrix `worldDeltaMat` anchored cleanly to target edge/center
  const sX = sourceBBox.x;
  const sY = sourceBBox.y;
  const sW = Math.max(0.01, sourceBBox.width);
  const sH = Math.max(0.01, sourceBBox.height);
  const sCx = sX + sW / 2;
  const sCy = sY + sH / 2;

  const tX = effTarget.x;
  const tY = effTarget.y;
  const tW = effTarget.width;
  const tH = effTarget.height;
  const tCx = tX + tW / 2;
  const tCy = tY + tH / 2;

  let dx = 0;
  let dy = 0;
  let scaleX = 1;
  let scaleY = 1;
  let worldDeltaMat: Matrix2D = IDENTITY_MATRIX;

  const makeAnchoredTransform = (
    srcAnchorX: number,
    srcAnchorY: number,
    dstAnchorX: number,
    dstAnchorY: number,
    sx: number,
    sy: number
  ): Matrix2D => {
    // T(dstAnchor) * S(sx, sy) * T(-srcAnchor)
    const tx = dstAnchorX - srcAnchorX * sx;
    const ty = dstAnchorY - srcAnchorY * sy;
    return [sx, 0, 0, sy, tx, ty];
  };

  switch (input.mode) {
    case 'center':
      dx = tCx - sCx;
      dy = tCy - sCy;
      worldDeltaMat = [1, 0, 0, 1, dx, dy];
      break;
    case 'centerX':
      dx = tCx - sCx;
      worldDeltaMat = [1, 0, 0, 1, dx, 0];
      break;
    case 'centerY':
      dy = tCy - sCy;
      worldDeltaMat = [1, 0, 0, 1, 0, dy];
      break;
    case 'alignTop':
      dy = tY - sY;
      worldDeltaMat = [1, 0, 0, 1, 0, dy];
      break;
    case 'alignBottom':
      dy = tY + tH - (sY + sH);
      worldDeltaMat = [1, 0, 0, 1, 0, dy];
      break;
    case 'alignLeft':
      dx = tX - sX;
      worldDeltaMat = [1, 0, 0, 1, dx, 0];
      break;
    case 'alignRight':
      dx = tX + tW - (sX + sW);
      worldDeltaMat = [1, 0, 0, 1, dx, 0];
      break;
    case 'flushTop': {
      // Snap top edge flush to tY; if spanning >=85% of width (or preserveAspectRatio=false), also span full width anchored at top-center
      if (!preserveAspectRatio || sW >= tW * 0.85) {
        scaleX = tW / sW;
        worldDeltaMat = makeAnchoredTransform(sCx, sY, tCx, tY, scaleX, 1);
        dx = tCx - sCx;
        dy = tY - sY;
      } else {
        dy = tY - sY;
        worldDeltaMat = [1, 0, 0, 1, 0, dy];
      }
      break;
    }
    case 'flushBottom': {
      if (!preserveAspectRatio || sW >= tW * 0.85) {
        scaleX = tW / sW;
        worldDeltaMat = makeAnchoredTransform(sCx, sY + sH, tCx, tY + tH, scaleX, 1);
        dx = tCx - sCx;
        dy = tY + tH - (sY + sH);
      } else {
        dy = tY + tH - (sY + sH);
        worldDeltaMat = [1, 0, 0, 1, 0, dy];
      }
      break;
    }
    case 'flushLeft': {
      if (!preserveAspectRatio || sH >= tH * 0.85) {
        scaleY = tH / sH;
        worldDeltaMat = makeAnchoredTransform(sX, sCy, tX, tCy, 1, scaleY);
        dx = tX - sX;
        dy = tCy - sCy;
      } else {
        dx = tX - sX;
        worldDeltaMat = [1, 0, 0, 1, dx, 0];
      }
      break;
    }
    case 'flushRight': {
      if (!preserveAspectRatio || sH >= tH * 0.85) {
        scaleY = tH / sH;
        worldDeltaMat = makeAnchoredTransform(sX + sW, sCy, tX + tW, tCy, 1, scaleY);
        dx = tX + tW - (sX + sW);
        dy = tCy - sCy;
      } else {
        dx = tX + tW - (sX + sW);
        worldDeltaMat = [1, 0, 0, 1, dx, 0];
      }
      break;
    }
    case 'fitInside': {
      const sxRaw = tW / sW;
      const syRaw = tH / sH;
      if (preserveAspectRatio) {
        const s = Math.min(sxRaw, syRaw);
        scaleX = s;
        scaleY = s;
      } else {
        scaleX = sxRaw;
        scaleY = syRaw;
      }
      worldDeltaMat = makeAnchoredTransform(sCx, sCy, tCx, tCy, scaleX, scaleY);
      dx = tCx - sCx;
      dy = tCy - sCy;
      break;
    }
  }

  // Compute resulting placed world bbox
  const corners = [
    applyMatrix(worldDeltaMat, sX, sY),
    applyMatrix(worldDeltaMat, sX + sW, sY),
    applyMatrix(worldDeltaMat, sX + sW, sY + sH),
    applyMatrix(worldDeltaMat, sX, sY + sH),
  ];
  const pMinX = Math.min(...corners.map((c) => c.x));
  const pMinY = Math.min(...corners.map((c) => c.y));
  const pMaxX = Math.max(...corners.map((c) => c.x));
  const pMaxY = Math.max(...corners.map((c) => c.y));
  const placedBBox = {
    x: roundCoord(pMinX),
    y: roundCoord(pMinY),
    width: roundCoord(pMaxX - pMinX),
    height: roundCoord(pMaxY - pMinY),
  };

  // 5. Convert worldDeltaMat cleanly into destination parent's local coordinate space (Refinement #4!)
  // - Existing layer moving within its parent (or re-parented):
  //   Inner coordinates currently map via `existingParentWorld * layerLocalMat`.
  //   After upsert into `destParentEl` (whose group's own transform is preserved unless we reset/replace),
  //   note `upsertLayerSvg` replaces inner children of `<g id="outputLayerId">` while keeping any existing `<g transform>`.
  //   Wait: if outputLayerId === input.layerId and sourceEl ALREADY has a `transform` attribute on `<g id="layerId">`,
  //   the layer's own transform `layerLocalMat` stays on the `<g>`! So inner children live in `sourceEl`'s own local space:
  //   `sourceWorldMat = parentWorldMat * layerLocalMat`, and inner wrapper needs:
  //   `innerWrapMat = invertMatrix(sourceWorldMat) * worldDeltaMat * sourceWorldMat`!
  // - Brand-new layer (`!input.layerId` or `outputLayerId !== input.layerId`) placed inside `destParentEl`:
  //   `innerSvg` is in artboard world coords, and `<g id="outputLayerId">` has identity local transform inside `destParentEl`,
  //   so inner wrapper needs `innerWrapMat = invParentMat * worldDeltaMat`!
  const outputLayerId = input.outputLayerId || input.layerId || `Aligned_${input.mode}`;
  const isInPlaceSameLayer = Boolean(sourceEl && outputLayerId === input.layerId && !input.innerSvg);

  let innerWrapMat: Matrix2D;
  if (isInPlaceSameLayer && sourceEl) {
    const sourceWorldMat = getWorldMatrix(sourceEl);
    innerWrapMat = mulMatrix(mulMatrix(invertMatrix(sourceWorldMat), worldDeltaMat), sourceWorldMat);
  } else {
    innerWrapMat = mulMatrix(invParentMat, worldDeltaMat);
  }

  const transformAttr = formatMatrixAttr(innerWrapMat);

  // 6. Optional strict EPS-10 geometric `clipToTarget: true` (ZERO <clipPath> — Paper.js boolean/split clipping!)
  let clipPathId: string | undefined;
  let generatedDefsSvg = input.defsSvg?.trim() ?? '';
  let clipBoundaryShapeMarkup: string | undefined;

  if (input.clipToTarget) {
    // Target clip applies in destination host space -> convert target silhouette into host local space
    const clipHostSpaceWorldMat =
      isInPlaceSameLayer && sourceEl ? getWorldMatrix(sourceEl) : parentWorldMat;
    const invClipHostMat = invertMatrix(clipHostSpaceWorldMat);
    clipBoundaryShapeMarkup = buildTargetClipShapeMarkup({
      targetEl,
      targetRect: input.targetRect,
      invParentMat: invClipHostMat,
    });
  }

  // 7. Optional constraint tags (stripped automatically on exportCleanSvg)
  const constraintPairs: Array<[string, string]> = [];
  if (input.tagConstraints) {
    if (input.targetLayerId && (input.mode === 'fitInside' || input.mode === 'center' || input.clipToTarget)) {
      constraintPairs.push(['data-vm-inside', input.targetLayerId]);
    }
    if (input.mode === 'flushTop') constraintPairs.push(['data-vm-flush', 'top']);
    else if (input.mode === 'flushBottom') constraintPairs.push(['data-vm-flush', 'bottom']);
    else if (input.mode === 'flushLeft') constraintPairs.push(['data-vm-flush', 'left']);
    else if (input.mode === 'flushRight') constraintPairs.push(['data-vm-flush', 'right']);
  }

  // 8. Assemble clean innerSvg:
  // Step 8a: Compose transform directly onto each top-level child element (no redundant wrapper <g>).
  let placedInnerSvg = baseInnerSvg;
  const serializer = new XMLSerializer();
  if (transformAttr) {
    const fragDoc = new DOMParser().parseFromString(
      `<svg xmlns="http://www.w3.org/2000/svg"><g id="__root__">${baseInnerSvg}</g></svg>`,
      'image/svg+xml'
    );
    const rootEl = fragDoc.querySelector('#__root__');
    const directEls = rootEl ? Array.from(rootEl.children) : [];
    if (rootEl && directEls.length > 0 && !fragDoc.querySelector('parsererror')) {
      for (const child of directEls) {
        const prev = (child.getAttribute('transform') ?? '').trim();
        child.setAttribute('transform', prev ? `${transformAttr} ${prev}` : transformAttr);
      }
      placedInnerSvg = directEls
        .map((c) => serializer.serializeToString(c).replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ''))
        .join('\n');
    } else {
      placedInnerSvg = `<g transform="${transformAttr}">${placedInnerSvg}</g>`;
    }
  }

  // Step 8b: Strict EPS-10 geometric clipToTarget (Paper.js boolean / open-stroke split — ZERO <clipPath>).
  if (clipBoundaryShapeMarkup) {
    const geoClip = clipSvgMarkupToBoundarySvg({
      contentSvg: placedInnerSvg,
      boundarySvg: clipBoundaryShapeMarkup,
    });
    placedInnerSvg = geoClip.innerSvg;
  }

  // Step 8c: Attach optional constraint tags cleanly:
  // - Single child, or containment-only (`data-vm-inside` without `data-vm-flush`): attach directly on children (zero wrapper <g>).
  // - Multi-child with `data-vm-flush`: wrap in one multi-child <g> so flush checks evaluate the group's combined bbox.
  if (constraintPairs.length > 0) {
    const hasFlushConstraint = constraintPairs.some(([k]) => k === 'data-vm-flush');
    const extraAttr = ` ${constraintPairs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')}`;
    const postDoc = new DOMParser().parseFromString(
      `<svg xmlns="http://www.w3.org/2000/svg"><g id="__root__">${placedInnerSvg}</g></svg>`,
      'image/svg+xml'
    );
    const rootEl = postDoc.querySelector('#__root__');
    const directEls = rootEl ? Array.from(rootEl.children) : [];
    if (rootEl && directEls.length > 0 && !postDoc.querySelector('parsererror') && (directEls.length === 1 || !hasFlushConstraint)) {
      for (const child of directEls) {
        for (const [k, v] of constraintPairs) {
          child.setAttribute(k, v);
        }
      }
      placedInnerSvg = directEls
        .map((c) => serializer.serializeToString(c).replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ''))
        .join('\n');
    } else {
      placedInnerSvg = `<g${extraAttr}>${placedInnerSvg}</g>`;
    }
  }

  return {
    mode: input.mode,
    outputLayerId,
    ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
    sourceBBox: {
      x: roundCoord(sourceBBox.x),
      y: roundCoord(sourceBBox.y),
      width: roundCoord(sourceBBox.width),
      height: roundCoord(sourceBBox.height),
    },
    targetBBox: {
      x: roundCoord(targetBBox.x),
      y: roundCoord(targetBBox.y),
      width: roundCoord(targetBBox.width),
      height: roundCoord(targetBBox.height),
    },
    effectiveTargetBBox: {
      x: roundCoord(effTarget.x),
      y: roundCoord(effTarget.y),
      width: roundCoord(effTarget.width),
      height: roundCoord(effTarget.height),
    },
    placedBBox,
    dx: round2(dx),
    dy: round2(dy),
    scaleX: round2(scaleX),
    scaleY: round2(scaleY),
    transformAttr,
    ...(clipPathId ? { clipPathId } : {}),
    defsSvg: generatedDefsSvg,
    innerSvg: placedInnerSvg,
    warnings,
  };
}
