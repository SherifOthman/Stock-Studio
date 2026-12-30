import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNativeRadialGradientDef,
  ColorCompositingError,
  compileEffectField,
  DEFAULT_LIGHTING_BUDGET,
  measureStripPlanError,
  mixSrgb,
  parseStrictOpaqueHex,
  planAdaptiveHorizontalStrips,
  resolveLightingBudget,
  rgbToHexUpper,
  SERVER_HARD_LIGHTING_BUDGET,
  validateReceiverSvg,
} from '../src/colorCompositingEngine.js';

test('parseStrictOpaqueHex rejects alpha hex, rgba, transparent, and url paints', () => {
  assert.deepEqual(parseStrictOpaqueHex('#1e3658'), [30, 54, 88]);
  assert.deepEqual(parseStrictOpaqueHex('#fff'), [255, 255, 255]);
  for (const bad of ['#1234', '#12345680', 'rgba(10,20,30,0.5)', 'rgba(10,20,30,1)', 'transparent', 'none', 'url(#g1)']) {
    assert.throws(
      () => parseStrictOpaqueHex(bad),
      (err: unknown) => err instanceof ColorCompositingError && err.code === 'INVALID_OR_TRANSLUCENT_COLOR',
      `Expected strict rejection for "${bad}"`
    );
  }
});

test('reproduces exact srgb-prototype MIX and Gaussian radial glow math', () => {
  // Matches 01_native_point_glow in vector_light_shadow_qa.py (within 1 LSB of Python banker's rounding at 250.5)
  const base = parseStrictOpaqueHex('#1E3658');
  const warm = parseStrictOpaqueHex('#FFDDA0');
  const mixed0 = mixSrgb(base, warm, 0.98 * Math.exp(0));
  assert.equal(rgbToHexUpper(mixed0), '#FBDA9F');

  const def = buildNativeRadialGradientDef({
    id: 'g1',
    baseColor: '#1E3658',
    light: { id: 'l1', kind: 'radial', cx: 600, cy: 360, rx: 125, ry: 125, color: '#FFDDA0', strength: 0.98 },
  });
  assert.match(def, /gradientUnits="userSpaceOnUse"/);
  assert.match(def, /cx="600" cy="360" r="375"/);
  assert.equal(/\bfx=|\bfy=|\bstop-opacity=|\bgradientTransform=/i.test(def), false);
  assert.equal((def.match(/<stop\b/g) || []).length, 10);
});

test('source-aware local refinement captures narrow hotspot (463,287 rx=6 ry=7) within prototype error', () => {
  // Matches 11_narrow_light_local_refinement
  const field = compileEffectField(
    {
      kind: 'linearGradient',
      x1: 0,
      y1: 0,
      x2: 0,
      y2: 720,
      stops: [
        { offset: 0, color: '#172B4B' },
        { offset: 1, color: '#55415B' },
      ],
    },
    [
      { id: 'narrow', kind: 'radial', cx: 463, cy: 287, rx: 6, ry: 7, color: '#FFF3D0', strength: 0.97 },
      { id: 'broad', kind: 'radial', cx: 755, cy: 460, rx: 145, ry: 110, color: '#5AD7F7', strength: 0.55 },
    ],
    []
  );
  const bounds = { x0: 0, y0: 0, x1: 1200, y1: 720 };
  const rows = planAdaptiveHorizontalStrips({
    bounds,
    field,
    budget: DEFAULT_LIGHTING_BUDGET,
    remainingPaths: DEFAULT_LIGHTING_BUDGET.maxPaths,
    remainingGradientDefs: DEFAULT_LIGHTING_BUDGET.maxGradientDefs,
  });

  // Proven QA benchmark was 306 paths (~305 strips) — well below 645 global tol=0.9!
  assert.ok(rows.length < 480, `Expected localized refinement to stay well under global tol=0.9 count, got ${rows.length}`);
  const errs = measureStripPlanError({ rows, bounds, field });
  assert.ok(errs.global.meanAbsRgb <= 1.5, `Expected global meanAbsRgb <= 1.5, got ${errs.global.meanAbsRgb}`);
  assert.ok(errs.targeted.maxAbsRgb <= 14, `Expected narrow hotspot maxAbsRgb <= 14, got ${errs.targeted.maxAbsRgb}`);
});

test('planAdaptiveHorizontalStrips fails explicitly with BUDGET_EXCEEDED rather than degrading', () => {
  const field = compileEffectField(
    { kind: 'solid', color: '#172B4B' },
    [{ id: 'narrow', kind: 'radial', cx: 463, cy: 287, rx: 6, ry: 7, color: '#FFF3D0', strength: 0.97 }],
    []
  );
  assert.throws(
    () =>
      planAdaptiveHorizontalStrips({
        bounds: { x0: 0, y0: 0, x1: 1200, y1: 720 },
        field,
        budget: DEFAULT_LIGHTING_BUDGET,
        remainingPaths: 8,
        remainingGradientDefs: 8,
      }),
    (err: unknown) => err instanceof ColorCompositingError && err.code === 'BUDGET_EXCEEDED'
  );
});

test('resolveLightingBudget strictly clamps caller overrides to server-owned hard ceilings', () => {
  const attemptedRelax = resolveLightingBudget({
    maxPaths: 999_999,
    maxGradientDefs: 999_999,
    maxAnchors: 999_999,
    maxEstimatedSvgBytes: 999_999_999,
    maxSampleEvaluations: 999_999_999,
    minRowHeightPx: 0.001,
    maxRowHeightPx: 999,
    uniformXIntervals: 10_000,
  });
  assert.equal(attemptedRelax.maxPaths, SERVER_HARD_LIGHTING_BUDGET.maxPaths);
  assert.equal(attemptedRelax.maxGradientDefs, SERVER_HARD_LIGHTING_BUDGET.maxGradientDefs);
  assert.equal(attemptedRelax.maxAnchors, SERVER_HARD_LIGHTING_BUDGET.maxAnchors);
  assert.equal(attemptedRelax.maxEstimatedSvgBytes, SERVER_HARD_LIGHTING_BUDGET.maxEstimatedSvgBytes);
  assert.equal(attemptedRelax.maxSampleEvaluations, SERVER_HARD_LIGHTING_BUDGET.maxSampleEvaluations);
  assert.equal(attemptedRelax.minRowHeightPx, SERVER_HARD_LIGHTING_BUDGET.minRowHeightPx);
  assert.equal(attemptedRelax.maxRowHeightPx, SERVER_HARD_LIGHTING_BUDGET.maxRowHeightPx);
  assert.equal(attemptedRelax.uniformXIntervals, SERVER_HARD_LIGHTING_BUDGET.maxUniformXIntervals);

  // Caller tightening IS honored
  const tightened = resolveLightingBudget({
    maxPaths: 40,
    maxAnchors: 200,
    maxSampleEvaluations: 500,
    minRowHeightPx: 2,
  });
  assert.equal(tightened.maxPaths, 40);
  assert.equal(tightened.maxAnchors, 200);
  assert.equal(tightened.maxSampleEvaluations, 500);
  assert.equal(tightened.minRowHeightPx, 2);

  // Work cap rejects runaway sampling explicitly
  const field = compileEffectField(
    { kind: 'solid', color: '#172B4B' },
    [{ id: 'narrow', kind: 'radial', cx: 463, cy: 287, rx: 6, ry: 7, color: '#FFF3D0', strength: 0.97 }],
    []
  );
  assert.throws(
    () =>
      planAdaptiveHorizontalStrips({
        bounds: { x0: 0, y0: 0, x1: 1200, y1: 720 },
        field,
        budget: resolveLightingBudget({ maxSampleEvaluations: 200 }),
        remainingPaths: 800,
        remainingGradientDefs: 800,
      }),
    (err: unknown) => err instanceof ColorCompositingError && err.code === 'BUDGET_EXCEEDED'
  );
});

test('validateReceiverSvg hard-rejects unsupported EPS-10 constructs', () => {
  const cases: Array<{ label: string; svg: string; defs?: string; expected: string }> = [
    { label: '<image>', svg: '<image href="a.png" width="10" height="10"/>', expected: 'UNSUPPORTED_RASTER_IMAGE' },
    { label: '<pattern>', svg: '<rect width="10" height="10" fill="url(#p)"/>', defs: '<pattern id="p" width="4" height="4"/>', expected: 'UNSUPPORTED_PATTERN_PAINT' },
    { label: '<mask>', svg: '<rect width="10" height="10" mask="url(#m)"/>', defs: '<mask id="m"/>', expected: 'UNSUPPORTED_MASK' },
    { label: '<filter>', svg: '<rect width="10" height="10" filter="url(#f)"/>', defs: '<filter id="f"/>', expected: 'UNSUPPORTED_FILTER' },
    { label: '<use>', svg: '<use href="#s"/>', expected: 'UNSUPPORTED_USE_OR_SYMBOL' },
    { label: '<clipPath>', svg: '<rect width="10" height="10" clip-path="url(#c)"/>', defs: '<clipPath id="c"/>', expected: 'UNSUPPORTED_CLIP_PATH' },
    { label: 'live opacity', svg: '<rect width="10" height="10" fill="#FFFFFF" opacity="0.5"/>', expected: 'UNSUPPORTED_TRANSLUCENT_PAINT' },
    { label: 'stop-opacity', svg: '<rect width="10" height="10" fill="url(#g)"/>', defs: '<linearGradient id="g"><stop offset="0" stop-color="#FFF" stop-opacity="0.5"/><stop offset="1" stop-color="#000"/></linearGradient>', expected: 'UNSUPPORTED_TRANSLUCENT_PAINT' },
    { label: 'mix-blend-mode', svg: '<rect width="10" height="10" fill="#FFF" style="mix-blend-mode:screen"/>', expected: 'UNSUPPORTED_BLEND_MODE' },
    { label: 'radial fx offset', svg: '<rect width="10" height="10" fill="url(#r)"/>', defs: '<radialGradient id="r" cx="50%" cy="50%" fx="30%" fy="50%" r="50%"><stop offset="0" stop-color="#FFF"/></radialGradient>', expected: 'UNSUPPORTED_RADIAL_FOCAL_OFFSET' },
    { label: 'gradient stroke', svg: '<rect width="10" height="10" fill="none" stroke="url(#g)"/>', defs: '<linearGradient id="g"><stop offset="0" stop-color="#FFF"/></linearGradient>', expected: 'UNSUPPORTED_GRADIENT_STROKE' },
    { label: 'open filled path', svg: '<path d="M 0 0 L 10 0 L 10 10" fill="#FFFFFF"/>', expected: 'OPEN_FILLED_PATH' },
  ];

  for (const c of cases) {
    assert.throws(
      () => validateReceiverSvg(c.svg, c.defs ?? ''),
      (err: unknown) => err instanceof ColorCompositingError && err.code === c.expected,
      `${c.label}: expected ${c.expected}`
    );
  }
});
