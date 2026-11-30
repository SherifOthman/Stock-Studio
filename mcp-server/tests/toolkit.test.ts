import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  runBooleanPaths,
  runExpandStroke,
  runMirrorAndArray,
  runProjectShadow,
  runRoundAndOffset,
} from '../src/geometryEngine.js';
import {
  checkNgrokTunnelOnce,
  parseNgrokTunnelsResponse,
} from '../src/healthMonitor.js';
import {
  computeLayerAnchors,
  computePlaneMount,
  createPerspectiveBox,
} from '../src/perspectiveMath.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import type { LayerBoundingBox, VectorLayerMeta } from '../../src/core/types.js';

const require = createRequire(import.meta.url);
// Install JSDOM DOMParser on globalThis so src/core/audit/seamAudit.ts runs natively in Node tests
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { JSDOM } = require('jsdom') as { JSDOM: new () => { window: { DOMParser: typeof DOMParser } } };
const jsdomWindow = new JSDOM().window;
if (typeof globalThis.DOMParser === 'undefined') {
  globalThis.DOMParser = jsdomWindow.DOMParser;
}

function makeLayerMeta(overrides: Partial<VectorLayerMeta> & { id: string }): VectorLayerMeta {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    parentId: overrides.parentId ?? null,
    depth: overrides.depth ?? 0,
    isGroup: overrides.isGroup ?? false,
    childIds: overrides.childIds ?? [],
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    role: overrides.role,
    transform: overrides.transform ?? {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      originX: 0,
      originY: 0,
    },
    colors: overrides.colors ?? [],
    elementCount: overrides.elementCount ?? 1,
    motion: overrides.motion ?? {
      preset: 'none',
      enabled: false,
      intensity: 1,
      speed: 1,
      phaseOffset: 0,
      easing: 'sine',
    },
    thumbnailMarkup: overrides.thumbnailMarkup ?? '',
  };
}

// =========================================================================
// Part A: Headless Illustrator Vector Geometry Tests (paper-jsdom + offset)
// =========================================================================

test('boolean_path: unite, subtract (hole -> evenodd), intersect, exclude', () => {
  const rectA = { svg: '<rect x="0" y="0" width="200" height="100" fill="#1E293B" />' };
  const rectB = { svg: '<rect x="100" y="0" width="200" height="100" fill="#3B82F6" />' };

  const united = runBooleanPaths({ operation: 'unite', inputs: [rectA, rectB] });
  assert.equal(united.bbox.x, 0);
  assert.equal(united.bbox.width, 300);
  assert.equal(united.bbox.height, 100);
  assert.match(united.svg, /^<path\b/);

  const intersected = runBooleanPaths({ operation: 'intersect', inputs: [rectA, rectB] });
  assert.equal(intersected.bbox.x, 100);
  assert.equal(intersected.bbox.width, 100);

  const innerHole = { svg: '<rect x="50" y="25" width="100" height="50" />' };
  const subtracted = runBooleanPaths({ operation: 'subtract', inputs: [rectA, innerHole] });
  assert.equal(subtracted.isCompound, true);
  assert.equal(subtracted.pathCount, 2);
  assert.match(subtracted.svg, /fill-rule="evenodd"/);

  const excluded = runBooleanPaths({ operation: 'exclude', inputs: [rectA, rectB] });
  assert.equal(excluded.bbox.width, 300);
  assert.equal(excluded.isCompound, true);
});

test('round_and_offset: rounds corners safely (clamps acute corners) & offsets out/in', () => {
  const square = { svg: '<polygon points="0,0 100,0 100,100 0,100" />' };

  // Requesting huge radius (500px) on a 100x100 square clamps cleanly without self-intersection
  const rounded = runRoundAndOffset({ input: square, cornerRadius: 500 });
  assert.ok(rounded.d.includes('c') || rounded.d.includes('C'), 'Expected Bézier fillet curves');
  assert.ok(Math.abs(rounded.bbox.width - 100) <= 1);
  assert.ok(Math.abs(rounded.bbox.height - 100) <= 1);

  // Positive offset expands bbox by 2 * offsetDistance
  const expanded = runRoundAndOffset({ input: square, offsetDistance: 15, join: 'round' });
  assert.ok(Math.abs(expanded.bbox.width - 130) <= 1.5);
  assert.ok(Math.abs(expanded.bbox.height - 130) <= 1.5);

  // Negative inset shrinks bbox by 2 * |offsetDistance|
  const inset = runRoundAndOffset({ input: square, offsetDistance: -10, join: 'miter' });
  assert.ok(Math.abs(inset.bbox.width - 80) <= 1.5);
  assert.ok(Math.abs(inset.bbox.height - 80) <= 1.5);
});

test('project_shadow: flat cast shadow anchors flush at baselineY, reflection has zero shear, sloped baseline works', () => {
  const pillar = { svg: '<rect x="200" y="100" width="80" height="200" />' };

  const cast = runProjectShadow({
    source: pillar,
    mode: 'cast',
    baselineY: 300,
    lightAngleDeg: 35,
    stretch: 0.5,
  });
  assert.ok(Math.abs(cast.bbox.y - 300) <= 1, `Shadow top should anchor at baselineY=300, got ${cast.bbox.y}`);
  assert.ok(Math.abs(cast.bbox.height - 100) <= 1.5, `Expected 200*0.5=100px cast height, got ${cast.bbox.height}`);
  assert.ok(cast.bbox.width > 80, 'Cast shadow with 35deg light angle should shear wider than 80px');
  assert.match(cast.svg, /data-vm-role="shadow"/);

  const refl = runProjectShadow({
    source: pillar,
    mode: 'reflection',
    baselineY: 300,
    stretch: 0.6,
  });
  assert.ok(Math.abs(refl.bbox.x - 200) <= 1);
  assert.ok(Math.abs(refl.bbox.width - 80) <= 1);
  assert.ok(Math.abs(refl.bbox.height - 120) <= 1.5);

  const sloped = runProjectShadow({
    source: pillar,
    baseline: { x1: 100, y1: 300, x2: 500, y2: 360 },
    lightAngleDeg: 20,
    stretch: 0.4,
  });
  assert.ok(sloped.d.length > 10);
});

test('mirror_and_array: mirror_unite creates exact symmetric union & perspective_array foreshortens harmonically', () => {
  const halfVase = { d: 'M 200 100 L 140 160 L 160 280 L 200 280 Z' };
  const mirrored = runMirrorAndArray({
    input: halfVase,
    mode: 'mirror_unite',
    axis: 'vertical',
    axisCoord: 200,
  });
  assert.equal(mirrored.paths.length, 1);
  assert.ok(Math.abs(mirrored.bbox.x - 140) <= 1);
  assert.ok(Math.abs(mirrored.bbox.width - 120) <= 1);

  const beam = { svg: '<rect x="0" y="0" width="40" height="200" />' };
  const persp = runMirrorAndArray({
    input: beam,
    mode: 'perspective_array',
    count: 5,
    startAnchor: { x: 200, y: 500 },
    endAnchor: { x: 1000, y: 500 },
    vp: { x: 1400, y: 500 },
  });
  assert.equal(persp.instances.length, 5);
  // Scales must monotonically decrease toward VP
  for (let i = 1; i < persp.instances.length; i++) {
    assert.ok(
      persp.instances[i].scale < persp.instances[i - 1].scale,
      'Perspective array scale must shrink toward vanishing point'
    );
  }
  // Harmonic spacing: step between first pair must be larger than step between last pair
  const firstStep = persp.instances[1].x - persp.instances[0].x;
  const lastStep = persp.instances[4].x - persp.instances[3].x;
  assert.ok(firstStep > lastStep, `Expected harmonic foreshortening (${firstStep} > ${lastStep})`);
});

test('expand_stroke: produces closed filled path with exact strokeWidth thickness', () => {
  const line = { d: 'M 100 100 L 400 100' };
  const expanded = runExpandStroke({
    input: line,
    strokeWidth: 24,
    cap: 'butt',
    fill: '#F97316',
  });
  assert.ok(Math.abs(expanded.bbox.height - 24) <= 1.5, `Expected height 24, got ${expanded.bbox.height}`);
  assert.ok(Math.abs(expanded.bbox.width - 300) <= 1.5, `Expected width 300, got ${expanded.bbox.width}`);
  assert.match(expanded.svg, /fill="#F97316"/);
});

// =========================================================================
// Part B: 0ms Perspective & Mounting Math Tests
// =========================================================================

test('create_perspective_box: culls unseen faces across all 4 VP quadrants & returns exact surface equations', () => {
  const vp = { x: 2667, y: 1500 };

  // Upper-left shelf (above eye, left of VP) -> bottom & right visible; top & left hidden
  const upperLeft = createPerspectiveBox({
    vp,
    frontFace: { x: 400, y: 600, width: 600, height: 60 },
    depthRatio: 0.3,
  });
  assert.equal(upperLeft.aboveEye, true);
  assert.ok(upperLeft.visibleFaces.bottom);
  assert.ok(upperLeft.visibleFaces.right);
  assert.equal(upperLeft.visibleFaces.top, undefined);
  assert.equal(upperLeft.visibleFaces.left, undefined);
  assert.ok(upperLeft.hiddenFaces.includes('top'));
  assert.ok(upperLeft.hiddenFaces.includes('left'));
  assert.match(upperLeft.svg, /data-vm-plane=/);

  // Lower-right cabinet (below eye, right of VP) -> top & left visible; bottom & right hidden
  const lowerRight = createPerspectiveBox({
    vp,
    frontFace: { x: 3600, y: 1900, width: 800, height: 400 },
    depthRatio: 0.25,
  });
  assert.equal(lowerRight.aboveEye, false);
  assert.ok(lowerRight.visibleFaces.top);
  assert.ok(lowerRight.visibleFaces.left);
  assert.equal(lowerRight.visibleFaces.bottom, undefined);
  assert.equal(lowerRight.visibleFaces.right, undefined);

  // Verify receding edge equation satisfies y(x) = m*x + b at both endpoints
  const eq = lowerRight.surfaces.recedingTopLeft;
  assert.ok(Math.abs(eq.slopeM * eq.x1 + eq.interceptB - eq.y1) < 0.05);
  assert.ok(Math.abs(eq.slopeM * eq.x2 + eq.interceptB - eq.y2) < 0.05);
});

test('get_layer_anchors & mount_on_plane: zero-floating snap, skewY, unique clip-mount IDs, rotated shadow', () => {
  const box = createPerspectiveBox({
    vp: { x: 2667, y: 1500 },
    frontFace: { x: 400, y: 600, width: 600, height: 60 },
    depthRatio: 0.3,
  });
  const anchors = computeLayerAnchors(box.bbox, box.svg);
  assert.ok(anchors.planes.length >= 2);
  assert.equal(anchors.anchors.bottomCenter.y, box.bbox.y + box.bbox.height);

  const plane = { x1: 1000, y1: 600, x2: 1500, y2: 750 };
  const slopeM = (750 - 600) / (1500 - 1000);
  const interceptB = 600 - slopeM * 1000;

  const mount1 = computePlaneMount({
    layerId: 'Vase_Left',
    objectBBox: { x: 0, y: 0, width: 120, height: 220 },
    plane,
    anchorX: 1200,
    applySkewY: true,
    aboveEye: true,
    contactShadow: { enabled: true },
  });

  const mount2 = computePlaneMount({
    layerId: 'Book_Right',
    objectBBox: { x: 0, y: 0, width: 90, height: 180 },
    plane,
    anchorX: 1400,
    aboveEye: true,
  });

  const mountBelowEye = computePlaneMount({
    layerId: 'Mug_Table',
    objectBBox: { x: 0, y: 0, width: 100, height: 160 },
    plane,
    anchorX: 1200,
    applySkewY: true,
    aboveEye: false,
    contactShadow: { enabled: true },
  });

  // Above-eye mount applies default 4px tuck behind front lip and auto-suppresses contactShadow
  const expectedY1 = slopeM * 1200 + interceptB;
  assert.equal(mount1.tuckPxApplied, 4);
  assert.ok(Math.abs(mount1.placedCoords.y - expectedY1) < 0.05);
  assert.ok(Math.abs(mount1.mountedBBox.y + mount1.mountedBBox.height - (expectedY1 + 4)) < 0.05);
  assert.equal(mount1.contactShadowSuppressed, true);
  assert.equal(mount1.contactShadowSvg, undefined);

  // Below-eye mount snaps flush (no tuck) and emits rotated contactShadow matching surface slope
  assert.equal(mountBelowEye.tuckPxApplied, undefined);
  assert.ok(Math.abs(mountBelowEye.placedCoords.y - expectedY1) < 0.05);
  assert.ok(Math.abs(mountBelowEye.mountedBBox.y + mountBelowEye.mountedBBox.height - expectedY1) < 0.05);
  assert.equal(mountBelowEye.contactShadowSuppressed, undefined);
  assert.ok(mountBelowEye.contactShadowSvg?.includes('transform="rotate('));

  // Unique deterministic clipPath IDs for multiple aboveEye mounts on the same shelf
  assert.equal(mount1.clipPathId, 'clip-mount-Vase_Left');
  assert.equal(mount2.clipPathId, 'clip-mount-Book_Right');
  assert.notEqual(mount1.clipPathId, mount2.clipPathId);
  assert.ok(mount1.clipPathDefsSvg?.includes('id="clip-mount-Vase_Left"'));
  assert.ok(mount2.clipPathDefsSvg?.includes('id="clip-mount-Book_Right"'));

  // skewY matches surface slope
  assert.ok(mount1.skewTransformAttr?.includes('skewY('));
});

// =========================================================================
// Part C: Deterministic audit_seams Upgrades (3 New Checks + Anti-False-Positive)
// =========================================================================

test('audit_seams: CONTAINMENT_VIOLATION (high) catches overhang & passes contained highlights', () => {
  const svgSpill = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
      <g id="Mug_Group">
        <g id="Mug_Body"><rect x="200" y="200" width="200" height="300" fill="#334155" /></g>
        <g id="Mug_Highlight" data-vm-inside="Mug_Body">
          <rect x="360" y="220" width="90" height="200" fill="#F8FAFC" opacity="0.4" />
        </g>
      </g>
    </svg>`;

  const layers = [
    makeLayerMeta({ id: 'Mug_Group', isGroup: true, childIds: ['Mug_Body', 'Mug_Highlight'] }),
    makeLayerMeta({ id: 'Mug_Body', parentId: 'Mug_Group' }),
    makeLayerMeta({ id: 'Mug_Highlight', parentId: 'Mug_Group' }),
  ];
  const boxes: LayerBoundingBox[] = [
    { layerId: 'Mug_Group', name: 'Mug_Group', x: 200, y: 200, width: 250, height: 300, outOfBounds: false },
    { layerId: 'Mug_Body', name: 'Mug_Body', x: 200, y: 200, width: 200, height: 300, outOfBounds: false },
    { layerId: 'Mug_Highlight', name: 'Mug_Highlight', x: 360, y: 220, width: 90, height: 200, outOfBounds: false },
  ];

  const report = runSeamAudit(svgSpill, { width: 1000, height: 1000 }, layers, boxes);
  const violation = report.defects.find((d) => d.type === 'CONTAINMENT_VIOLATION');
  assert.ok(violation, 'Expected CONTAINMENT_VIOLATION defect');
  assert.equal(violation.severity, 'high');
  assert.equal(violation.relatedLayerId, 'Mug_Body');

  // Now trim highlight inside Mug_Body (x=320..395 inside 200..400) -> 0 violations
  const svgClean = svgSpill.replace('x="360" y="220" width="90"', 'x="320" y="220" width="75"');
  const cleanReport = runSeamAudit(svgClean, { width: 1000, height: 1000 }, layers, boxes);
  assert.equal(
    cleanReport.defects.filter((d) => d.type === 'CONTAINMENT_VIOLATION').length,
    0
  );
});

test('audit_seams: MITER_STEP_MISMATCH (medium) flags structural beam steps & ignores organic curves/short segments', () => {
  // Two structural ceiling beams meeting at x=500 with a 12px vertical step mismatch
  const svgStepped = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1000">
      <g id="Left_Beam"><rect x="100" y="200" width="400" height="40" fill="#475569" /></g>
      <g id="Right_Beam"><rect x="500" y="212" width="400" height="40" fill="#334155" /></g>
    </svg>`;
  const layers = [
    makeLayerMeta({ id: 'Left_Beam' }),
    makeLayerMeta({ id: 'Right_Beam' }),
  ];
  const boxes: LayerBoundingBox[] = [
    { layerId: 'Left_Beam', name: 'Left_Beam', x: 100, y: 200, width: 400, height: 40, outOfBounds: false },
    { layerId: 'Right_Beam', name: 'Right_Beam', x: 500, y: 212, width: 400, height: 40, outOfBounds: false },
  ];

  const report = runSeamAudit(svgStepped, { width: 1200, height: 1000 }, layers, boxes);
  const miter = report.defects.find((d) => d.type === 'MITER_STEP_MISMATCH');
  assert.ok(miter, 'Expected MITER_STEP_MISMATCH defect on stepped beams');
  assert.equal(miter.severity, 'medium');

  // Organic props: curved vase & leaf meeting at x=500 with short segments (< 60px) must NOT trigger
  const svgOrganic = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1000">
      <g id="Vase_Left"><path d="M 460 300 C 480 280 490 295 500 300 L 500 340 C 485 345 470 340 460 340 Z" fill="#94A3B8" /></g>
      <g id="Leaf_Right"><path d="M 500 310 C 520 295 535 305 545 315 L 540 345 C 525 350 510 340 500 345 Z" fill="#22C55E" /></g>
    </svg>`;
  const organicLayers = [
    makeLayerMeta({ id: 'Vase_Left' }),
    makeLayerMeta({ id: 'Leaf_Right' }),
  ];
  const organicBoxes: LayerBoundingBox[] = [
    { layerId: 'Vase_Left', name: 'Vase_Left', x: 460, y: 280, width: 40, height: 65, outOfBounds: false },
    { layerId: 'Leaf_Right', name: 'Leaf_Right', x: 500, y: 295, width: 45, height: 55, outOfBounds: false },
  ];
  const organicReport = runSeamAudit(svgOrganic, { width: 1200, height: 1000 }, organicLayers, organicBoxes);
  assert.equal(
    organicReport.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH').length,
    0,
    'Organic curved/short props must not trigger MITER_STEP_MISMATCH'
  );
});

test('audit_seams: SLOPED_SURFACE_FLAT_SHADOW (medium) flags flat shadow on sloped shelf & passes rotated shadow', () => {
  const svgFlatShadow = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1200">
      <g id="Sloped_Shelf">
        <polygon points="200,400 800,560 800,600 200,440" fill="#64748B" data-vm-plane="200,400,800,560" />
      </g>
      <g id="Shadow_Mug">
        <ellipse cx="500" cy="480" rx="60" ry="12" fill="#0B1220" opacity="0.3" data-vm-role="shadow" />
      </g>
    </svg>`;
  const layers = [
    makeLayerMeta({ id: 'Sloped_Shelf' }),
    makeLayerMeta({ id: 'Shadow_Mug', role: 'lighting' }),
  ];
  const boxes: LayerBoundingBox[] = [
    { layerId: 'Sloped_Shelf', name: 'Sloped_Shelf', x: 200, y: 400, width: 600, height: 200, outOfBounds: false },
    { layerId: 'Shadow_Mug', name: 'Shadow_Mug', x: 440, y: 468, width: 120, height: 24, outOfBounds: false },
  ];

  const report = runSeamAudit(svgFlatShadow, { width: 2000, height: 1200 }, layers, boxes);
  const flatShadow = report.defects.find((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW');
  assert.ok(flatShadow, 'Expected SLOPED_SURFACE_FLAT_SHADOW defect');
  assert.equal(flatShadow.severity, 'medium');

  // Rotating the shadow ellipse by 14.9deg to match the sloped shelf clears the defect
  const svgRotated = svgFlatShadow.replace(
    'data-vm-role="shadow" />',
    'data-vm-role="shadow" transform="rotate(14.9 500 480)" />'
  );
  const cleanReport = runSeamAudit(svgRotated, { width: 2000, height: 1200 }, layers, boxes);
  assert.equal(
    cleanReport.defects.filter((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW').length,
    0
  );
});

// =========================================================================
// Part D: Bridge Health / ngrok Tunnel Monitor Tests
// =========================================================================

test('healthMonitor: parses active HTTPS ngrok tunnel for port 4110 and handles unreachable API gracefully', async () => {
  const active = parseNgrokTunnelsResponse(
    {
      tunnels: [
        {
          public_url: 'http://studio.ngrok-free.app',
          proto: 'http',
          config: { addr: 'http://localhost:4110' },
        },
        {
          public_url: 'https://studio.ngrok-free.app',
          proto: 'https',
          config: { addr: 'http://127.0.0.1:4110' },
        },
      ],
    },
    4110
  );
  assert.deepEqual(active, {
    tunnelActive: true,
    tunnelUrl: 'https://studio.ngrok-free.app',
  });

  const wrongPort = parseNgrokTunnelsResponse(
    {
      tunnels: [
        {
          public_url: 'https://other.ngrok-free.app',
          proto: 'https',
          config: { addr: 'http://localhost:8080' },
        },
      ],
    },
    4110
  );
  assert.deepEqual(wrongPort, { tunnelActive: false, tunnelUrl: null });

  // Unreachable port returns clean false without throwing
  const offline = await checkNgrokTunnelOnce(4110, {
    apiUrl: 'http://127.0.0.1:1/api/tunnels',
    timeoutMs: 300,
  });
  assert.deepEqual(offline, { tunnelActive: false, tunnelUrl: null });
});
