/**
 * Pure SVG-in / SVG-out lighting & receiver-baked shadow engine.
 *
 * Safeguards:
 *   - ALWAYS recomputes from preserved original receiver geometry & paint
 *     (`data-vm-effect-state` stored on the first emitted child <path> — zero extra <g>
 *     wrapper, zero hidden nodes, survives save/reopen, stripped on export_clean_svg).
 *   - Defined compositing order: base -> lights[] -> shadows[].
 *   - Native-first userSpaceOnUse <radialGradient> (zero fx/fy) for single isotropic light
 *     on a uniform solid receiver.
 *   - Source-aware locally adaptive horizontal <linearGradient> strips clipped via Paper.js
 *     inside each receiver shape individually (NEVER unary_union merging disconnected shapes!).
 *   - Hard-fails explicitly on unsupported features, unknown backgrounds, or budget breaches.
 */

import {
  ApproximationErrorSummary,
  BasePaintFieldSpec,
  ColorCompositingError,
  compileEffectField,
  buildNativeRadialGradientDef,
  LightEffectSpec,
  LightingBudgetConfig,
  measureStripPlanError,
  parseStrictOpaqueHex,
  planAdaptiveHorizontalStrips,
  resolveLightingBudget,
  SERVER_HARD_LIGHTING_BUDGET,
  ShadowEffectSpec,
  validateLightSpec,
  validateReceiverSvg,
  validateShadowSpec,
} from './colorCompositingEngine.js';
import {
  buildPathElement,
  clipPaperItemToBoundary,
  escapeXmlAttr,
  getHeadlessDomConstructors,
  roundCoord,
  withPaperScope,
} from './geometryEngine.js';

export const EFFECT_STATE_ATTR = 'data-vm-effect-state';

export interface PreservedEffectState {
  v: 1;
  origInnerSvg: string;
  origDefsSvg: string;
  lights: LightEffectSpec[];
  shadows: ShadowEffectSpec[];
  generatedDefIds: string[];
}

export interface BakeReceiverResult {
  receiverLayerId: string;
  innerSvg: string;
  defsSvg: string;
  removeDefIds: string[];
  mode: 'unchanged' | 'native-radial' | 'adaptive-strips';
  pathCount: number;
  gradientCount: number;
  anchorCount: number;
  estimatedSvgBytes: number;
  sampleEvaluations: number;
  lightCount: number;
  shadowCount: number;
  errorMetrics: {
    global: ApproximationErrorSummary;
    targeted: ApproximationErrorSummary;
  };
  warnings: string[];
}

const SHAPE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

function countPathAnchors(d: string): number {
  const m = d.match(/[MLCQSTHVAmlcqsthva]/g);
  return m ? m.length : 0;
}

function sanitizeToken(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'receiver'
  );
}

function getAttrOrInlineStyle(el: Element, prop: string): string | undefined {
  const styleAttr = el.getAttribute('style');
  if (styleAttr) {
    const rx = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
    const m = styleAttr.match(rx);
    if (m && m[1]?.trim()) return m[1].trim();
  }
  const attr = el.getAttribute(prop);
  if (attr !== null && attr.trim() !== '') return attr.trim();
  return undefined;
}

function parseLengthOrPercent(raw: string | null, fallbackFrac: number, origin: number, span: number, isUserSpace: boolean): number {
  if (!raw || !raw.trim()) return origin + fallbackFrac * span;
  const s = raw.trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? origin + (n / 100) * span : origin + fallbackFrac * span;
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return origin + fallbackFrac * span;
  return isUserSpace ? n : origin + n * span;
}

function parseStopOffset(raw: string | null): number {
  if (!raw || !raw.trim()) return 0;
  const s = raw.trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n / 100)) : 0;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

function parseBasePaintField(
  rawFill: string | undefined,
  defsById: Map<string, Element>,
  shapeBounds: { x: number; y: number; width: number; height: number }
): BasePaintFieldSpec | null {
  const fill = (rawFill ?? '#000000').trim();
  if (!fill || fill.toLowerCase() === 'none') return null;
  const urlMatch = fill.match(/^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/i);
  if (!urlMatch?.[1]) {
    parseStrictOpaqueHex(fill, 'receiver shape fill');
    return { kind: 'solid', color: fill.toUpperCase() };
  }
  const gradEl = defsById.get(urlMatch[1]);
  if (!gradEl) {
    throw new ColorCompositingError(
      'BROKEN_GRADIENT_REF',
      `Missing gradient definition "#${urlMatch[1]}".`
    );
  }
  const tag = gradEl.tagName.toLowerCase();
  const isUserSpace =
    (gradEl.getAttribute('gradientUnits') || '').trim().toLowerCase() === 'userspaceonuse';
  const bx = shapeBounds.x;
  const by = shapeBounds.y;
  const bw = Math.max(1e-6, shapeBounds.width);
  const bh = Math.max(1e-6, shapeBounds.height);
  const stops = Array.from(gradEl.children)
    .filter((c) => c.tagName.toLowerCase() === 'stop')
    .map((st) => ({
      offset: parseStopOffset(st.getAttribute('offset')),
      color: (getAttrOrInlineStyle(st, 'stop-color') ?? '#000000').trim(),
    }));

  if (tag === 'lineargradient') {
    return {
      kind: 'linearGradient',
      x1: parseLengthOrPercent(gradEl.getAttribute('x1'), 0, bx, bw, isUserSpace),
      y1: parseLengthOrPercent(gradEl.getAttribute('y1'), 0, by, bh, isUserSpace),
      x2: parseLengthOrPercent(gradEl.getAttribute('x2'), 1, bx, bw, isUserSpace),
      y2: parseLengthOrPercent(gradEl.getAttribute('y2'), 0, by, bh, isUserSpace),
      stops,
    };
  }

  const refSpan = Math.sqrt((bw * bw + bh * bh) / 2);
  const rRaw = gradEl.getAttribute('r');
  let r = refSpan * 0.5;
  if (rRaw && rRaw.trim()) {
    if (rRaw.trim().endsWith('%')) {
      const pct = parseFloat(rRaw.trim().slice(0, -1));
      if (Number.isFinite(pct) && pct > 0) r = (pct / 100) * refSpan;
    } else {
      const n = parseFloat(rRaw.trim());
      if (Number.isFinite(n) && n > 0) r = isUserSpace ? n : n * refSpan;
    }
  }
  return {
    kind: 'radialGradient',
    cx: parseLengthOrPercent(gradEl.getAttribute('cx'), 0.5, bx, bw, isUserSpace),
    cy: parseLengthOrPercent(gradEl.getAttribute('cy'), 0.5, by, bh, isUserSpace),
    r: Math.max(1, r),
    stops,
  };
}

function encodeEffectState(state: PreservedEffectState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

export function extractPreservedEffectState(layerInnerSvg: string): PreservedEffectState | null {
  const rx = new RegExp(`${EFFECT_STATE_ATTR}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'i');
  const m = layerInnerSvg.match(rx);
  const raw = m?.[1] ?? m?.[2];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as PreservedEffectState;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.origInnerSvg === 'string' &&
      Array.isArray(parsed.lights) &&
      Array.isArray(parsed.shadows)
    ) {
      return {
        v: 1,
        origInnerSvg: parsed.origInnerSvg,
        origDefsSvg: typeof parsed.origDefsSvg === 'string' ? parsed.origDefsSvg : '',
        lights: parsed.lights,
        shadows: parsed.shadows,
        generatedDefIds: Array.isArray(parsed.generatedDefIds) ? parsed.generatedDefIds : [],
      };
    }
  } catch {
    return null;
  }
  return null;
}

function stripEffectStateAttr(markup: string): string {
  return markup.replace(
    new RegExp(`\\s+${EFFECT_STATE_ATTR}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gi'),
    ''
  );
}

function attachStateAttrToFirstElement(svgFragment: string, encodedState: string): string {
  const trimmed = svgFragment.trim();
  const m = trimmed.match(/^<([a-zA-Z][\w:-]*)\b/);
  if (!m) return trimmed;
  return trimmed.replace(
    /^<([a-zA-Z][\w:-]*)\b/,
    `<$1 ${EFFECT_STATE_ATTR}="${escapeXmlAttr(encodedState)}"`
  );
}

/**
 * Samples a closed SVG path `d` into a clean vertex polygon `Point2D[]` for
 * exact analytical cast-shadow umbra/penumbra evaluation.
 */
export function samplePathDToPolygon(d: string, maxSamplesPerCurve = 6): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  if (!d || !d.trim()) return pts;
  withPaperScope((scope) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let item: any = null;
    try {
      const mCount = (d.match(/[Mm]/g) || []).length;
      item =
        mCount > 1 && scope.CompoundPath
          ? new scope.CompoundPath({ pathData: d, insert: false })
          : new scope.Path({ pathData: d, insert: false });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const targetPath: any =
        item.className === 'CompoundPath' && item.children?.length > 0
          ? item.children.reduce(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (best: any, cur: any) => (Math.abs(cur.area ?? 0) > Math.abs(best.area ?? 0) ? cur : best),
              item.children[0]
            )
          : item;
      const curves = targetPath?.curves ?? [];
      for (const c of curves) {
        const isStraight =
          Math.hypot(c.handle1?.x ?? 0, c.handle1?.y ?? 0) < 0.05 &&
          Math.hypot(c.handle2?.x ?? 0, c.handle2?.y ?? 0) < 0.05;
        const steps = isStraight ? 1 : maxSamplesPerCurve;
        for (let s = 0; s < steps; s++) {
          const p = c.getPointAtTime(s / steps);
          if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
            pts.push({ x: p.x, y: p.y });
          }
        }
      }
    } finally {
      item?.remove?.();
    }
  });
  return pts;
}

function boundsOverlap(
  a: { minX: number; minY: number; maxX: number; maxY: number },
  b: { minX: number; minY: number; maxX: number; maxY: number }
): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

function mergeErrorSummaries(
  entries: Array<{
    global: ApproximationErrorSummary;
    targeted: ApproximationErrorSummary;
  }>
): {
  global: ApproximationErrorSummary;
  targeted: ApproximationErrorSummary;
} {
  const combine = (list: ApproximationErrorSummary[]): ApproximationErrorSummary => {
    const valid = list.filter((e) => e.sampleCount > 0);
    if (valid.length === 0) return { meanAbsRgb: 0, p95AbsRgb: 0, maxAbsRgb: 0, sampleCount: 0 };
    const totalCount = valid.reduce((s, e) => s + e.sampleCount, 0);
    const weightedMean = valid.reduce((s, e) => s + e.meanAbsRgb * e.sampleCount, 0) / totalCount;
    const maxP95 = Math.max(...valid.map((e) => e.p95AbsRgb));
    const maxErr = Math.max(...valid.map((e) => e.maxAbsRgb));
    return {
      meanAbsRgb: Math.round(weightedMean * 100) / 100,
      p95AbsRgb: Math.round(maxP95 * 100) / 100,
      maxAbsRgb: Math.round(maxErr * 100) / 100,
      sampleCount: totalCount,
    };
  };
  return {
    global: combine(entries.map((e) => e.global)),
    targeted: combine(entries.map((e) => e.targeted)),
  };
}

/**
 * Merges incoming light or shadow specs into a receiver's preserved effect list.
 * Effects sharing the same `id` replace in place; otherwise appended (or fully replaced if `replaceAll: true`).
 */
export function mergeEffectsById<T extends { id: string }>(
  existing: T[],
  incoming: T[],
  options?: { replaceAll?: boolean; removeIds?: string[] }
): T[] {
  const removeSet = new Set((options?.removeIds ?? []).map((id) => id.trim()).filter(Boolean));
  if (options?.replaceAll) {
    return incoming.filter((e) => !removeSet.has(e.id));
  }
  const out = existing.filter((e) => !removeSet.has(e.id));
  for (const item of incoming) {
    if (removeSet.has(item.id)) continue;
    const idx = out.findIndex((e) => e.id === item.id);
    if (idx >= 0) out[idx] = item;
    else out.push(item);
  }
  return out;
}

/**
 * Bakes a receiver layer from its preserved ORIGINAL geometry & paint with the active
 * `lights[]` and `shadows[]` stack (`base -> lights[] -> shadows[]`).
 *
 * Strictly preserves:
 *   - Every individual shape separately (zero `unary_union` merging!)
 *   - Compound holes (`fill-rule="evenodd"`)
 *   - Zero `<clipPath>`, zero `opacity < 1`, zero `mix-blend-mode`, zero `fx`/`fy`
 *   - Exact budget enforcement (throws `ColorCompositingError('BUDGET_EXCEEDED', ...)` on overflow)
 */
export function bakeReceiverWithEffects(params: {
  receiverLayerId: string;
  currentInnerSvg: string;
  currentReferencedDefsSvg?: string;
  updateLights?: LightEffectSpec[];
  updateShadows?: ShadowEffectSpec[];
  replaceLights?: boolean;
  replaceShadows?: boolean;
  removeEffectIds?: string[];
  clearEffects?: boolean;
  artboard?: { width: number; height: number };
  budget?: Partial<LightingBudgetConfig>;
}): BakeReceiverResult {
  const existingState = extractPreservedEffectState(params.currentInnerSvg);
  const origInnerSvg = existingState
    ? existingState.origInnerSvg
    : stripEffectStateAttr(params.currentInnerSvg);
  const origDefsSvg = existingState
    ? existingState.origDefsSvg
    : (params.currentReferencedDefsSvg ?? '');
  const previousDefIds = existingState?.generatedDefIds ?? [];

  // Validate receiver strictly BEFORE computing or mutating anything
  const validated = validateReceiverSvg(origInnerSvg, origDefsSvg);

  // Compute merged lights & shadows stacks
  const validatedIncomingLights = (params.updateLights ?? []).map(validateLightSpec);
  const validatedIncomingShadows = (params.updateShadows ?? []).map(validateShadowSpec);

  const nextLights = params.clearEffects
    ? []
    : params.updateLights !== undefined || params.replaceLights || params.removeEffectIds?.length
      ? mergeEffectsById(existingState?.lights ?? [], validatedIncomingLights, {
          replaceAll: params.replaceLights,
          removeIds: params.removeEffectIds,
        })
      : (existingState?.lights ?? []);

  const nextShadows = params.clearEffects
    ? []
    : params.updateShadows !== undefined || params.replaceShadows || params.removeEffectIds?.length
      ? mergeEffectsById(existingState?.shadows ?? [], validatedIncomingShadows, {
          replaceAll: params.replaceShadows,
          removeIds: params.removeEffectIds,
        })
      : (existingState?.shadows ?? []);

  // Short-circuit: clearing all effects restores exact original unbaked markup verbatim!
  if (nextLights.length === 0 && nextShadows.length === 0) {
    return {
      receiverLayerId: params.receiverLayerId,
      innerSvg: origInnerSvg,
      defsSvg: origDefsSvg,
      removeDefIds: previousDefIds,
      mode: 'unchanged',
      pathCount: validated.shapeCount,
      gradientCount: 0,
      anchorCount: 0,
      estimatedSvgBytes: Buffer.byteLength(origInnerSvg, 'utf8'),
      sampleEvaluations: 0,
      lightCount: 0,
      shadowCount: 0,
      errorMetrics: {
        global: { meanAbsRgb: 0, p95AbsRgb: 0, maxAbsRgb: 0, sampleCount: 0 },
        targeted: { meanAbsRgb: 0, p95AbsRgb: 0, maxAbsRgb: 0, sampleCount: 0 },
      },
      warnings: [],
    };
  }

  const budget = resolveLightingBudget(params.budget);
  const { XMLSerializer: HeadlessXMLSerializer } = getHeadlessDomConstructors();
  const serializer = HeadlessXMLSerializer ? new HeadlessXMLSerializer() : null;
  const layerToken = sanitizeToken(params.receiverLayerId);

  let emittedPathCount = 0;
  let emittedAnchorCount = 0;
  let totalSampleEvaluations = 0;
  const defsOut: string[] = [];
  const generatedDefIds: string[] = [];
  const shapeSvgParts: string[] = [];
  const errSummaries: Array<{
    global: ApproximationErrorSummary;
    targeted: ApproximationErrorSummary;
  }> = [];
  const warnings: string[] = [];
  let usedNativeRadial = false;
  let usedAdaptiveStrips = false;

  const ensureBudgetSoFar = (extraPaths = 0, extraAnchors = 0) => {
    const nextP = emittedPathCount + extraPaths;
    const nextA = emittedAnchorCount + extraAnchors;
    if (nextP > budget.maxPaths) {
      throw new ColorCompositingError(
        'BUDGET_EXCEEDED',
        `Path count ${nextP} exceeds lighting budget maxPaths=${budget.maxPaths}.`,
        { pathCount: nextP, maxPaths: budget.maxPaths }
      );
    }
    if (nextA > budget.maxAnchors) {
      throw new ColorCompositingError(
        'BUDGET_EXCEEDED',
        `Anchor count ${nextA} exceeds lighting budget maxAnchors=${budget.maxAnchors}.`,
        { anchorCount: nextA, maxAnchors: budget.maxAnchors }
      );
    }
    if (generatedDefIds.length > budget.maxGradientDefs) {
      throw new ColorCompositingError(
        'BUDGET_EXCEEDED',
        `Gradient count ${generatedDefIds.length} exceeds lighting budget maxGradientDefs=${budget.maxGradientDefs}.`,
        { gradientCount: generatedDefIds.length, maxGradientDefs: budget.maxGradientDefs }
      );
    }
  };

  // Extract shapes in exact document order while preserving inherited fill/stroke/transform
  interface ExtractedShape {
    tag: string;
    markup: string;
    fill?: string;
    stroke?: string;
    strokeWidth?: string;
    fillRule?: string;
    transform?: string;
    id?: string;
  }
  const shapes: ExtractedShape[] = [];
  const collectShapes = (
    el: Element,
    inherited: { fill?: string; stroke?: string; strokeWidth?: string; fillRule?: string }
  ) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'defs' || tag === 'title' || tag === 'desc' || tag === 'metadata') return;
    const ownFill = getAttrOrInlineStyle(el, 'fill');
    const ownStroke = getAttrOrInlineStyle(el, 'stroke');
    const ownSw = getAttrOrInlineStyle(el, 'stroke-width');
    const ownFr = getAttrOrInlineStyle(el, 'fill-rule');
    const cur = {
      fill: ownFill ?? inherited.fill,
      stroke: ownStroke ?? inherited.stroke,
      strokeWidth: ownSw ?? inherited.strokeWidth,
      fillRule: ownFr ?? inherited.fillRule,
    };
    if (SHAPE_TAGS.has(tag)) {
      const rawXml = serializer ? serializer.serializeToString(el) : '';
      shapes.push({
        tag,
        markup: rawXml.replace(/\s+xmlns(?::svg)?="http:\/\/www\.w3\.org\/2000\/svg"/gi, ''),
        fill: cur.fill,
        stroke: cur.stroke,
        strokeWidth: cur.strokeWidth,
        fillRule: cur.fillRule,
        transform: el.getAttribute('transform') ?? undefined,
        id: el.getAttribute('id') ?? undefined,
      });
      return;
    }
    for (const child of Array.from(el.children)) {
      collectShapes(child, cur);
    }
  };
  collectShapes(validated.root, {});

  let gradSeq = 0;
  const nextGradId = () => {
    const id = `vml_${layerToken}_g${++gradSeq}`;
    generatedDefIds.push(id);
    return id;
  };

  withPaperScope((scope) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let artboardRect: any = null;
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      artboardRect = new scope.Path.Rectangle(
        new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
      );
      artboardRect.remove();
    }

    try {
      for (const sh of shapes) {
        // Import this shape via Paper.js to expand rect/circle/ellipse/polygon & apply its transform
        const wrappedShape = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${params.artboard?.width ?? 5334} ${params.artboard?.height ?? 3000}">${sh.markup}</svg>`;
        const imported = scope.project.importSVG(wrappedShape, {
          insert: true,
          expandShapes: true,
          applyMatrix: true,
        });
        if (!imported) continue;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const items: any[] = imported.getItems({
          recursive: true,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          match: (node: any) =>
            node.className === 'CompoundPath' ||
            (node.className === 'Path' && node.parent?.className !== 'CompoundPath'),
        });

        try {
          for (const item of items) {
            if (!item || !item.bounds || !Number.isFinite(item.bounds.x)) continue;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let workItem: any = item.clone({ insert: false });
            try {
              if (artboardRect && (item.bounds.left < -0.1 || item.bounds.top < -0.1 || item.bounds.right > (params.artboard?.width ?? 1e9) + 0.1 || item.bounds.bottom > (params.artboard?.height ?? 1e9) + 0.1)) {
                const clamped = clipPaperItemToBoundary(scope, workItem, artboardRect, {
                  isClosedFilled: Boolean(item.closed || item.className === 'CompoundPath'),
                });
                if (!clamped || !clamped.d) continue;
                workItem.remove();
                workItem =
                  clamped.isCompound && scope.CompoundPath
                    ? new scope.CompoundPath({ pathData: clamped.d, insert: false })
                    : new scope.Path({ pathData: clamped.d, insert: false });
              }
              if (typeof workItem.reorient === 'function') workItem.reorient();
              const wb = workItem.bounds;
              const shapeBounds = {
                x: wb.left,
                y: wb.top,
                width: wb.width,
                height: wb.height,
              };
              const isCompound =
                workItem.className === 'CompoundPath' && (workItem.children?.length ?? 0) > 1;
              const shapeD = (workItem.pathData || '').trim();
              if (!shapeD || shapeBounds.width < 0.05 || shapeBounds.height < 0.05) continue;

              const baseField = parseBasePaintField(sh.fill, validated.defsById, shapeBounds);
              if (!baseField) {
                // Non-filled stroke-only shape: preserve untouched
                shapeSvgParts.push(sh.markup);
                emittedPathCount++;
                emittedAnchorCount += countPathAnchors(shapeD);
                ensureBudgetSoFar();
                continue;
              }

              const compiled = compileEffectField(baseField, nextLights, nextShadows);
              const shapeBox = {
                minX: shapeBounds.x,
                minY: shapeBounds.y,
                maxX: shapeBounds.x + shapeBounds.width,
                maxY: shapeBounds.y + shapeBounds.height,
              };

              const anyEffectOverlaps = compiled.effectBounds.some((eb) =>
                boundsOverlap(shapeBox, eb)
              );

              if (!anyEffectOverlaps) {
                // Preserve untouched shape & original paint
                shapeSvgParts.push(sh.markup);
                emittedPathCount++;
                emittedAnchorCount += countPathAnchors(shapeD);
                ensureBudgetSoFar();
                continue;
              }

              // Tier 2 (Native-First): uniform solid receiver + single isotropic radial light + zero shadows
              const isSingleIsotropicNative =
                baseField.kind === 'solid' &&
                nextShadows.length === 0 &&
                nextLights.length === 1 &&
                Math.abs(nextLights[0].rx - nextLights[0].ry) <= 1e-3;

              if (isSingleIsotropicNative) {
                const gradId = nextGradId();
                defsOut.push(
                  buildNativeRadialGradientDef({
                    id: gradId,
                    baseColor: baseField.color,
                    light: nextLights[0],
                  })
                );
                shapeSvgParts.push(
                  buildPathElement(
                    shapeD,
                    {
                      fill: `url(#${gradId})`,
                      ...(isCompound || sh.fillRule === 'evenodd' ? { fillRule: 'evenodd' } : {}),
                    },
                    sh.id ? { id: sh.id } : undefined
                  )
                );
                emittedPathCount++;
                emittedAnchorCount += countPathAnchors(shapeD);
                usedNativeRadial = true;
                // Measure exact native-radial stop interpolation error vs analytical Gaussian
                const nrLight = nextLights[0];
                const nrBaseRgb = parseStrictOpaqueHex(baseField.color, 'baseColor');
                const nrLightRgb = parseStrictOpaqueHex(nrLight.color, 'light color');
                const nrCutoff = nrLight.cutoffSigma ?? 3;
                const nrRadius = Math.max(1e-6, nrCutoff * nrLight.rx);
                const nrStopTs = [0, 0.12, 0.24, 0.36, 0.48, 0.6, 0.72, 0.84, 0.95, 1];
                const nrStops = nrStopTs.map((t) => {
                  const a = t < 1 ? nrLight.strength * Math.exp(-0.5 * (t * nrCutoff) * (t * nrCutoff)) : 0;
                  return {
                    t,
                    c: [
                      (1 - a) * nrBaseRgb[0] + a * nrLightRgb[0],
                      (1 - a) * nrBaseRgb[1] + a * nrLightRgb[1],
                      (1 - a) * nrBaseRgb[2] + a * nrLightRgb[2],
                    ] as [number, number, number],
                  };
                });
                const evalNr = (sx: number, sy: number): [number, number, number] => {
                  const t = Math.max(0, Math.min(1, Math.hypot(sx - nrLight.cx, sy - nrLight.cy) / nrRadius));
                  for (let si = 0; si < nrStops.length - 1; si++) {
                    const sa = nrStops[si];
                    const sb = nrStops[si + 1];
                    if (t >= sa.t && t <= sb.t) {
                      const lt = (t - sa.t) / Math.max(1e-9, sb.t - sa.t);
                      return [
                        (1 - lt) * sa.c[0] + lt * sb.c[0],
                        (1 - lt) * sa.c[1] + lt * sb.c[1],
                        (1 - lt) * sa.c[2] + lt * sb.c[2],
                      ];
                    }
                  }
                  return nrStops[nrStops.length - 1].c;
                };
                const nrDiffs: number[] = [];
                for (let gi = 0; gi < 6; gi++) {
                  const sy = shapeBox.minY + ((gi + 0.5) / 6) * shapeBounds.height;
                  for (let gj = 0; gj < 6; gj++) {
                    const sx = shapeBox.minX + ((gj + 0.5) / 6) * shapeBounds.width;
                    const ap = evalNr(sx, sy);
                    const ex = compiled.eval(sx, sy);
                    nrDiffs.push(Math.abs(ap[0] - ex[0]), Math.abs(ap[1] - ex[1]), Math.abs(ap[2] - ex[2]));
                  }
                }
                const nrTgtDiffs: number[] = [];
                for (const pt of compiled.targetedSamplePoints) {
                  if (pt.x < shapeBox.minX || pt.x > shapeBox.maxX || pt.y < shapeBox.minY || pt.y > shapeBox.maxY) continue;
                  const ap = evalNr(pt.x, pt.y);
                  const ex = compiled.eval(pt.x, pt.y);
                  nrTgtDiffs.push(Math.abs(ap[0] - ex[0]), Math.abs(ap[1] - ex[1]), Math.abs(ap[2] - ex[2]));
                }
                const makeSum = (arr: number[]): ApproximationErrorSummary => {
                  if (arr.length === 0) return { meanAbsRgb: 0, p95AbsRgb: 0, maxAbsRgb: 0, sampleCount: 0 };
                  const sorted = [...arr].sort((a, b) => a - b);
                  const sum = sorted.reduce((acc, v) => acc + v, 0);
                  return {
                    meanAbsRgb: Math.round((sum / sorted.length) * 100) / 100,
                    p95AbsRgb: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))] * 100) / 100,
                    maxAbsRgb: Math.round(sorted[sorted.length - 1] * 100) / 100,
                    sampleCount: sorted.length,
                  };
                };
                errSummaries.push({ global: makeSum(nrDiffs), targeted: makeSum(nrTgtDiffs) });
                ensureBudgetSoFar();
                continue;
              }

              // Tier 3 (Source-Aware Locally Adaptive Horizontal Linear-Gradient Strips)
              const remainingPaths = Math.max(0, budget.maxPaths - emittedPathCount - 1);
              const remainingGrads = Math.max(0, budget.maxGradientDefs - generatedDefIds.length);
              const remainingSamples = Math.max(0, budget.maxSampleEvaluations - totalSampleEvaluations);
              const stripStats = { sampleEvaluations: 0 };
              const stripPlan = planAdaptiveHorizontalStrips({
                bounds: {
                  x0: shapeBounds.x,
                  y0: shapeBounds.y,
                  x1: shapeBounds.x + shapeBounds.width,
                  y1: shapeBounds.y + shapeBounds.height,
                },
                field: compiled,
                budget,
                remainingPaths,
                remainingGradientDefs: remainingGrads,
                remainingSampleEvaluations: remainingSamples,
                statsOut: stripStats,
              });
              totalSampleEvaluations += stripStats.sampleEvaluations;

              // Shared solid center-sample underlay path eliminates hairline seams without transparency
              const underlayHex = (() => {
                const c = compiled.eval(
                  (shapeBox.minX + shapeBox.maxX) * 0.5,
                  (shapeBox.minY + shapeBox.maxY) * 0.5
                );
                const ch = (v: number) =>
                  Math.max(0, Math.min(255, Math.round(v)))
                    .toString(16)
                    .padStart(2, '0')
                    .toUpperCase();
                return `#${ch(c[0])}${ch(c[1])}${ch(c[2])}`;
              })();
              shapeSvgParts.push(
                buildPathElement(shapeD, {
                  fill: underlayHex,
                  ...(isCompound || sh.fillRule === 'evenodd' ? { fillRule: 'evenodd' } : {}),
                })
              );
              emittedPathCount++;
              emittedAnchorCount += countPathAnchors(shapeD);

              for (const row of stripPlan) {
                const rowRect = new scope.Path.Rectangle(
                  new scope.Rectangle(
                    shapeBox.minX - 1,
                    row.y0,
                    shapeBounds.width + 2,
                    Math.max(0.05, row.y1 - row.y0)
                  )
                );
                rowRect.remove();
                try {
                  const clipped = clipPaperItemToBoundary(scope, rowRect, workItem, {
                    isClosedFilled: true,
                  });
                  if (!clipped || !clipped.d) continue;
                  const gradId = nextGradId();
                  const stopMarkup = row.stops
                    .map((s) => `<stop offset="${s.offset}" stop-color="${s.color}" />`)
                    .join('');
                  defsOut.push(
                    `<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${roundCoord(shapeBox.minX)}" y1="0" x2="${roundCoord(shapeBox.maxX)}" y2="0">${stopMarkup}</linearGradient>`
                  );
                  shapeSvgParts.push(
                    buildPathElement(clipped.d, {
                      fill: `url(#${gradId})`,
                      ...(clipped.isCompound || isCompound ? { fillRule: 'evenodd' } : {}),
                    })
                  );
                  emittedPathCount++;
                  emittedAnchorCount += countPathAnchors(clipped.d);
                  ensureBudgetSoFar();
                } finally {
                  rowRect.remove?.();
                }
              }

              usedAdaptiveStrips = true;
              errSummaries.push(
                measureStripPlanError({
                  rows: stripPlan,
                  bounds: {
                    x0: shapeBox.minX,
                    y0: shapeBox.minY,
                    x1: shapeBox.maxX,
                    y1: shapeBox.maxY,
                  },
                  field: compiled,
                })
              );
            } finally {
              workItem.remove?.();
            }
          }
        } finally {
          imported.remove?.();
        }
      }
    } finally {
      artboardRect?.remove?.();
    }
  });

  // Always preserve original referenced defs alongside newly generated defs
  const combinedDefs = [origDefsSvg.trim(), ...defsOut].filter(Boolean).join('\n');
  const nextState: PreservedEffectState = {
    v: 1,
    origInnerSvg,
    origDefsSvg,
    lights: nextLights,
    shadows: nextShadows,
    generatedDefIds,
  };
  const encodedState = encodeEffectState(nextState);
  const rawJoined = shapeSvgParts.join('\n');
  const innerSvg = attachStateAttrToFirstElement(rawJoined, encodedState);

  const estimatedSvgBytes = Buffer.byteLength(rawJoined, 'utf8') + Buffer.byteLength(defsOut.join('\n'), 'utf8');
  if (estimatedSvgBytes > budget.maxEstimatedSvgBytes) {
    throw new ColorCompositingError(
      'BUDGET_EXCEEDED',
      `Estimated emitted SVG size (${estimatedSvgBytes} bytes) exceeds maxEstimatedSvgBytes=${budget.maxEstimatedSvgBytes}.`,
      { estimatedSvgBytes, maxEstimatedSvgBytes: budget.maxEstimatedSvgBytes }
    );
  }

  const removeDefIds = previousDefIds.filter((id) => !generatedDefIds.includes(id));

  const mode: BakeReceiverResult['mode'] = usedAdaptiveStrips
    ? 'adaptive-strips'
    : usedNativeRadial
      ? 'native-radial'
      : 'unchanged';

  return {
    receiverLayerId: params.receiverLayerId,
    innerSvg,
    defsSvg: combinedDefs,
    removeDefIds,
    mode,
    pathCount: emittedPathCount,
    gradientCount: generatedDefIds.length,
    anchorCount: emittedAnchorCount,
    estimatedSvgBytes,
    sampleEvaluations: totalSampleEvaluations,
    lightCount: nextLights.length,
    shadowCount: nextShadows.length,
    errorMetrics: mergeErrorSummaries(errSummaries),
    warnings,
  };
}

/**
 * Atomically bakes multiple receivers in memory while enforcing finite server-owned
 * call-wide hard ceilings (`SERVER_HARD_LIGHTING_BUDGET.maxTotal*`).
 * Caller-supplied `budget` values may only tighten caps — never raise them.
 */
export function bakeReceiversAtomically(
  receivers: Array<{
    receiverLayerId: string;
    currentInnerSvg: string;
    currentReferencedDefsSvg?: string;
  }>,
  options: {
    updateLights?: LightEffectSpec[];
    updateShadows?: ShadowEffectSpec[];
    replaceLights?: boolean;
    replaceShadows?: boolean;
    removeEffectIds?: string[];
    clearEffects?: boolean;
    artboard?: { width: number; height: number };
    budget?: Partial<LightingBudgetConfig>;
  }
): BakeReceiverResult[] {
  const perReceiverBase = resolveLightingBudget(options.budget);
  const results: BakeReceiverResult[] = [];
  let usedPaths = 0;
  let usedGrads = 0;
  let usedAnchors = 0;
  let usedBytes = 0;
  let usedSamples = 0;

  for (const r of receivers) {
    const remPaths = SERVER_HARD_LIGHTING_BUDGET.maxTotalPaths - usedPaths;
    const remGrads = SERVER_HARD_LIGHTING_BUDGET.maxTotalGradientDefs - usedGrads;
    const remAnchors = SERVER_HARD_LIGHTING_BUDGET.maxTotalAnchors - usedAnchors;
    const remBytes = SERVER_HARD_LIGHTING_BUDGET.maxTotalEstimatedSvgBytes - usedBytes;
    const remSamples = SERVER_HARD_LIGHTING_BUDGET.maxTotalSampleEvaluations - usedSamples;

    if (remPaths <= 0 || remGrads <= 0 || remAnchors <= 0 || remBytes <= 0 || remSamples <= 0) {
      throw new ColorCompositingError(
        'BUDGET_EXCEEDED',
        `Multi-receiver call exceeded server-owned hard ceiling before processing "${r.receiverLayerId}" (usedPaths=${usedPaths}/${SERVER_HARD_LIGHTING_BUDGET.maxTotalPaths}, usedGrads=${usedGrads}/${SERVER_HARD_LIGHTING_BUDGET.maxTotalGradientDefs}, usedAnchors=${usedAnchors}/${SERVER_HARD_LIGHTING_BUDGET.maxTotalAnchors}, usedBytes=${usedBytes}/${SERVER_HARD_LIGHTING_BUDGET.maxTotalEstimatedSvgBytes}, usedSamples=${usedSamples}/${SERVER_HARD_LIGHTING_BUDGET.maxTotalSampleEvaluations}).`,
        {
          receiverLayerId: r.receiverLayerId,
          usedPaths,
          usedGrads,
          usedAnchors,
          usedBytes,
          usedSamples,
        }
      );
    }

    const effectiveBudget: Partial<LightingBudgetConfig> = {
      ...perReceiverBase,
      maxPaths: Math.min(perReceiverBase.maxPaths, remPaths),
      maxGradientDefs: Math.min(perReceiverBase.maxGradientDefs, remGrads),
      maxAnchors: Math.min(perReceiverBase.maxAnchors, remAnchors),
      maxEstimatedSvgBytes: Math.min(perReceiverBase.maxEstimatedSvgBytes, remBytes),
      maxSampleEvaluations: Math.min(perReceiverBase.maxSampleEvaluations, remSamples),
    };

    const baked = bakeReceiverWithEffects({
      receiverLayerId: r.receiverLayerId,
      currentInnerSvg: r.currentInnerSvg,
      currentReferencedDefsSvg: r.currentReferencedDefsSvg,
      updateLights: options.updateLights,
      updateShadows: options.updateShadows,
      replaceLights: options.replaceLights,
      replaceShadows: options.replaceShadows,
      removeEffectIds: options.removeEffectIds,
      clearEffects: options.clearEffects,
      artboard: options.artboard,
      budget: effectiveBudget,
    });

    usedPaths += baked.pathCount;
    usedGrads += baked.gradientCount;
    usedAnchors += baked.anchorCount;
    usedBytes += baked.estimatedSvgBytes;
    usedSamples += baked.sampleEvaluations;
    results.push(baked);
  }

  return results;
}
