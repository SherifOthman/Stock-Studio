import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/domEnv';
import {
  applyEasing,
  combineTransformWithMotion,
  evaluateLayerMotion,
  formatSvgTransform,
  normalizeLayerMotion,
} from '../../src/core/motion/motionEngine';
import {
  decomposeMatrixToLayerTransform,
  getAncestorWorldMatrix,
  getLayerWorldMatrix,
  layerTransformToMatrix,
  parseSvgTransformAttrToMatrix,
  worldDeltaToLocalDelta,
  worldPointToLocalPoint,
} from '../../src/core/document/transformMatrix';
import type { LayerMotionConfig, LayerTransform } from '../../src/core/types';

// =========================================================================
// 1. Motion Engine: Easings, Seamless Loop Periodicity, Keyframes & Edge Cases
// =========================================================================

test('motionEngine: all 4 easings satisfy f(0)=0, f(1)=1, monotonicity, and out-of-range clamping', () => {
  const easings = ['linear', 'sine', 'ease-in-out', 'ease-out'] as const;
  for (const e of easings) {
    assert.ok(Math.abs(applyEasing(0, e) - 0) < 1e-9, `${e}(0) must be 0`);
    assert.ok(Math.abs(applyEasing(1, e) - 1) < 1e-9, `${e}(1) must be 1`);
    assert.equal(applyEasing(-5, e), 0);
    assert.equal(applyEasing(5, e), 1);
    let prev = -1;
    for (let i = 0; i <= 20; i++) {
      const val = applyEasing(i / 20, e);
      assert.ok(val >= prev - 1e-9, `${e} must be monotonically non-decreasing`);
      prev = val;
    }
  }
});

test('motionEngine: every preset guarantees exact seamless loop continuity f(0) === f(1) mod 360°', () => {
  const presets: LayerMotionConfig['preset'][] = [
    'none',
    'float',
    'pulse',
    'rotate',
    'orbit',
    'drift',
    'scale-in',
  ];

  for (const preset of presets) {
    const cfg = normalizeLayerMotion({
      enabled: true,
      preset,
      speed: 1.7, // non-integer speed must snap to integer cycles in seamlessLoop
      intensity: 1.25,
      phaseOffset: 0.3,
      easing: 'ease-in-out',
    });

    const d0 = evaluateLayerMotion(cfg, 0, true, 3000);
    const d1 = evaluateLayerMotion(cfg, 1, true, 3000);
    const dNeg = evaluateLayerMotion(cfg, -1, true, 3000);

    assert.ok(Math.abs(d0.dx - d1.dx) < 1e-6, `${preset}: dx must loop seamlessly`);
    assert.ok(Math.abs(d0.dy - d1.dy) < 1e-6, `${preset}: dy must loop seamlessly`);
    assert.ok(Math.abs(d0.scaleMult - d1.scaleMult) < 1e-6, `${preset}: scaleMult must loop seamlessly`);
    assert.ok(Math.abs(d0.opacityMult - d1.opacityMult) < 1e-6, `${preset}: opacityMult must loop seamlessly`);
    const rotDiff = (((d1.dRotation - d0.dRotation) % 360) + 360) % 360;
    assert.ok(
      Math.min(rotDiff, 360 - rotDiff) < 1e-5,
      `${preset}: dRotation must loop seamlessly mod 360 (diff=${rotDiff})`
    );
    assert.ok(Math.abs(d0.dx - dNeg.dx) < 1e-6, `${preset}: negative t wraps cleanly`);
  }
});

test('motionEngine: intensity === 0 produces zero motion (even for rotate in seamlessLoop!)', () => {
  const presets: LayerMotionConfig['preset'][] = ['float', 'pulse', 'rotate', 'orbit', 'drift', 'scale-in'];
  for (const preset of presets) {
    const cfg = normalizeLayerMotion({ enabled: true, preset, speed: 2, intensity: 0 });
    const d = evaluateLayerMotion(cfg, 0.37, true);
    assert.ok(Math.abs(d.dx) < 1e-9, `${preset}: intensity=0 dx should be 0`);
    assert.ok(Math.abs(d.dy) < 1e-9, `${preset}: intensity=0 dy should be 0`);
    assert.ok(Math.abs(d.scaleMult - 1) < 1e-9, `${preset}: intensity=0 scaleMult should be 1`);
    assert.ok(
      Math.abs(d.dRotation) < 1e-9,
      `${preset}: intensity=0 dRotation should be 0, got ${d.dRotation}`
    );
  }
});

test('motionEngine: disabled motion, non-looping scale-in, and customKeyframes (unsorted, single, wrapping)', () => {
  const disabled = normalizeLayerMotion({ enabled: false, preset: 'float', intensity: 2 });
  assert.deepEqual(evaluateLayerMotion(disabled, 0.5, true), {
    dx: 0,
    dy: 0,
    scaleMult: 1,
    dRotation: 0,
    opacityMult: 1,
  });

  // Non-looping scale-in ramps from minScale/0.3 opacity to 1/1
  const scaleIn = normalizeLayerMotion({ enabled: true, preset: 'scale-in', intensity: 1, easing: 'linear' });
  const s0 = evaluateLayerMotion(scaleIn, 0, false);
  const s1 = evaluateLayerMotion(scaleIn, 1, false);
  assert.ok(s0.scaleMult < 0.7 && s0.opacityMult < 0.4);
  assert.ok(Math.abs(s1.scaleMult - 1) < 1e-9 && Math.abs(s1.opacityMult - 1) < 1e-9);

  // Unsorted custom keyframes with seamless wrap between last (t=0.8) and first (t=0.2)
  const kfCfg = normalizeLayerMotion({
    enabled: true,
    preset: 'none',
    easing: 'linear',
    customKeyframes: [
      { t: 0.8, x: 100, y: 0, scale: 2, rotation: 90, opacity: 0.5 },
      { t: 0.2, x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    ],
  });
  // Midpoint between 0.2 and 0.8 is 0.5
  const mid = evaluateLayerMotion(kfCfg, 0.5, true);
  assert.ok(Math.abs(mid.dx - 50) < 1e-6);
  assert.ok(Math.abs(mid.scaleMult - 1.5) < 1e-6);
  // Wrap midpoint between 0.8 -> 1.0 -> 0.2 is t = 0.0 (exact halfway across 0.4 wrap span)
  const wrapMid = evaluateLayerMotion(kfCfg, 0.0, true);
  assert.ok(Math.abs(wrapMid.dx - 50) < 1e-6);

  // Single keyframe
  const singleKf = normalizeLayerMotion({
    enabled: true,
    preset: 'none',
    customKeyframes: [{ t: 0.5, x: 42, y: -12, scale: 1.3 }],
  });
  const sk = evaluateLayerMotion(singleKf, 0.9, false);
  assert.equal(sk.dx, 42);
  assert.equal(sk.dy, -12);
  assert.equal(sk.scaleMult, 1.3);
});

test('motionEngine: combineTransformWithMotion & formatSvgTransform identity vs origin sandwich', () => {
  const base: LayerTransform = {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    originX: 250,
    originY: 150,
  };
  assert.equal(formatSvgTransform(base), '');

  const combined = combineTransformWithMotion(base, {
    dx: 10,
    dy: -20,
    scaleMult: 1.5,
    dRotation: 30,
    opacityMult: 1,
  });
  const attr = formatSvgTransform(combined);
  assert.equal(attr, 'translate(10 -20) translate(250 150) rotate(30) scale(1.5) translate(-250 -150)');
});

// =========================================================================
// 2. Transform Matrix Engine: Decomposition, Cycles, Skew, Singular Matrices
// =========================================================================

test('transformMatrix: layerTransformToMatrix <-> decomposeMatrixToLayerTransform round-trip including flips & non-zero origin', () => {
  const cases: Array<{ t: LayerTransform; preferredSignX?: number }> = [
    { t: { x: 120, y: -45, scaleX: 1.5, scaleY: 0.75, rotation: 35, originX: 300, originY: 200 } },
    { t: { x: -50, y: 80, scaleX: -1.2, scaleY: 1.2, rotation: -60, originX: 100, originY: 100 }, preferredSignX: -1 },
    { t: { x: 0, y: 0, scaleX: 1, scaleY: -1, rotation: 0, originX: 500, originY: 400 }, preferredSignX: 1 },
    { t: { x: 15, y: 25, scaleX: -1, scaleY: -1, rotation: 20, originX: 50, originY: 50 }, preferredSignX: -1 },
  ];

  for (const { t, preferredSignX } of cases) {
    const mat = layerTransformToMatrix(t);
    const out = decomposeMatrixToLayerTransform(mat, t.originX, t.originY, preferredSignX);
    assert.ok(Math.abs(out.x - t.x) < 0.05, `x mismatch: ${out.x} vs ${t.x}`);
    assert.ok(Math.abs(out.y - t.y) < 0.05, `y mismatch: ${out.y} vs ${t.y}`);
    assert.ok(Math.abs(out.scaleX - t.scaleX) < 0.01, `scaleX mismatch: ${out.scaleX} vs ${t.scaleX}`);
    assert.ok(Math.abs(out.scaleY - t.scaleY) < 0.01, `scaleY mismatch: ${out.scaleY} vs ${t.scaleY}`);
    assert.ok(Math.abs(out.rotation - t.rotation) < 0.1, `rotation mismatch: ${out.rotation} vs ${t.rotation}`);
  }
});

test('transformMatrix: ancestor chains, cycle safety, worldDeltaToLocalDelta, singular matrix guard, and SVG transform parsing', () => {
  const identityT: LayerTransform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 0, originY: 0 };
  const layers = [
    { id: 'Parent', parentId: null, transform: { ...identityT, x: 100, y: 50, scaleX: 2, scaleY: 2, rotation: 90 } },
    { id: 'Child', parentId: 'Parent', transform: { ...identityT, x: 10, y: 20 } },
  ];

  const anc = getAncestorWorldMatrix('Child', layers);
  const localDelta = worldDeltaToLocalDelta(0, 200, anc); // Parent rotated 90° and scaled 2x -> world +200Y maps to local +100X
  assert.ok(Math.abs(localDelta.dx - 100) < 0.05);
  assert.ok(Math.abs(localDelta.dy - 0) < 0.05);

  const worldMat = getLayerWorldMatrix('Child', layers);
  const localPt = worldPointToLocalPoint(60, 70, worldMat);
  const backWorld = new DOMPoint(localPt.x, localPt.y).matrixTransform(worldMat);
  assert.ok(Math.abs(backWorld.x - 60) < 0.5 && Math.abs(backWorld.y - 70) < 0.5);

  // Singular matrix (det = 0) never produces NaN
  const singular = new DOMMatrix([0, 0, 0, 0, 10, 20]);
  assert.deepEqual(worldDeltaToLocalDelta(15, 25, singular), { dx: 15, dy: 25 });
  assert.deepEqual(worldPointToLocalPoint(15, 25, singular), { x: 15, y: 25 });

  // Cycle in parentId chain must NOT hang / infinite-loop
  const cyclicLayers = [
    { id: 'A', parentId: 'B', transform: { ...identityT, x: 10 } },
    { id: 'B', parentId: 'A', transform: { ...identityT, y: 20 } },
  ];
  const cycMat = getAncestorWorldMatrix('A', cyclicLayers);
  assert.ok(Number.isFinite(cycMat.e) && Number.isFinite(cycMat.f));

  // parseSvgTransformAttrToMatrix: translate, scale, rotate(a cx cy), matrix, skewX, skewY
  const m1 = parseSvgTransformAttrToMatrix('translate(100 50) rotate(90 10 20) scale(2 3)');
  const ref = new DOMMatrix()
    .translate(100, 50)
    .translate(10, 20)
    .rotate(90)
    .translate(-10, -20)
    .scale(2, 3);
  assert.ok(Math.abs(m1.a - ref.a) < 1e-5 && Math.abs(m1.e - ref.e) < 1e-4 && Math.abs(m1.f - ref.f) < 1e-4);

  const mSkew = parseSvgTransformAttrToMatrix('skewX(45)');
  assert.ok(
    Math.abs(mSkew.c - 1) < 1e-4,
    `skewX(45) must produce matrix c=tan(45°)=1, got c=${mSkew.c}`
  );
  const mSkewY = parseSvgTransformAttrToMatrix('skewY(45)');
  assert.ok(
    Math.abs(mSkewY.b - 1) < 1e-4,
    `skewY(45) must produce matrix b=tan(45°)=1, got b=${mSkewY.b}`
  );
});
