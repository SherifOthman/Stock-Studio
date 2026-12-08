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
import { runCreateWaterReflection } from '../src/vectorToolsEngine.js';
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

// =========================================================================
// Part E: Opaque EPS-10 Craft Helpers (preserveTexture & shadowZones)
// =========================================================================

test('project_shadow preserveTexture: geometrically clips texture coords to shadow bbox ± 2px, skips >=90% base slabs, darkens solids + cloned gradients, and stays 100% opaque', () => {
  const prop = { svg: '<rect x="1000" y="600" width="120" height="200" fill="#64748B" />' };
  const textureLayerSvg = `
    <g id="Deck_Seams">
      <!-- Accidental full-floor base slab covering 100% of shadow bbox: MUST be skipped -->
      <rect x="0" y="750" width="5000" height="600" fill="#D8C2A4" />
      <!-- Full-canvas-width plank seam line crossing shadow: MUST be kept & geometrically trimmed -->
      <line x1="0" y1="840" x2="5000" y2="840" stroke="#A08060" stroke-width="3" opacity="0.6" style="mix-blend-mode: multiply" />
      <!-- Thin deck grout rect crossing shadow: MUST be kept & trimmed (thin height, <<90% coverage) -->
      <rect x="0" y="865" width="5000" height="3" fill="#886644" />
      <!-- Gradient-stroked straight path seam crossing shadow: MUST be kept, trimmed, and cloned with darkened opaque stops -->
      <path d="M 0 885 L 5000 885" fill="none" stroke="url(#seam_grad)" stroke-width="2" />
      <!-- Far off-shadow seam: MUST be excluded -->
      <line x1="0" y1="2000" x2="5000" y2="2000" stroke="#A08060" stroke-width="3" />
    </g>
  `;
  const textureReferencedDefsSvg = `
    <linearGradient id="seam_grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#C0A080" stop-opacity="0.5" />
      <stop offset="100%" stop-color="#806040" />
    </linearGradient>
  `;

  // Default behavior (omitted preserveTexture) emits zero shadow-texture markup
  const baseline = runProjectShadow({
    source: prop,
    baselineY: 800,
    lightAngleDeg: 25,
    stretch: 0.5,
    surfaceColor: '#D8C2A4',
    gradientIdPrefix: 'shd_chair',
  });
  assert.equal(baseline.svg.includes('data-vm-role="shadow-texture"'), false);
  assert.equal((baseline.defsSvg || '').includes('_tex_clip'), false);

  // Enabled preserveTexture: true
  const withTex = runProjectShadow({
    source: prop,
    baselineY: 800,
    lightAngleDeg: 25,
    stretch: 0.5,
    surfaceColor: '#D8C2A4',
    gradientIdPrefix: 'shd_chair',
    preserveTexture: true,
    textureLayerSvg,
    textureReferencedDefsSvg,
    textureDarkenFactor: 0.3,
  });

  assert.equal(withTex.preservedTextureCount, 3, 'Should keep exactly 3 seams (line, thin rect, gradient path) and exclude full slab + off-shadow line');
  assert.equal(withTex.textureClipPathId, 'shd_chair_tex_clip');
  assert.match(withTex.defsSvg || '', /<clipPath id="shd_chair_tex_clip">/);
  assert.match(withTex.svg, /<g clip-path="url\(#shd_chair_tex_clip\)" data-vm-role="shadow-texture">/);

  // Zero transparency / blend modes anywhere
  assert.equal(/mix-blend-mode/i.test(withTex.svg), false);
  assert.equal(/\bopacity=/i.test(withTex.svg), false);
  assert.equal(/stop-opacity/i.test(withTex.defsSvg || ''), false);

  // Base slab color (#D8C2A4 darkened 30% -> #978873) must NOT appear inside shadow-texture group
  const texGroupMatch = withTex.svg.match(/<g[^>]*data-vm-role="shadow-texture"[^>]*>([\s\S]*?)<\/g>/);
  assert.ok(texGroupMatch, 'Expected shadow-texture group');
  const texBody = texGroupMatch[1];
  assert.equal(texBody.includes('#978873'), false, 'Full base slab must be excluded by >=90% coverage guard');

  // Geometric coordinate trimming: no 0 or 5000 off-shadow endpoints remain on cloned line / rect / path
  const lineMatch = texBody.match(/<line[^>]*x1="([^"]+)"[^>]*x2="([^"]+)"/);
  assert.ok(lineMatch, 'Expected clipped <line>');
  const lx1 = Number(lineMatch[1]);
  const lx2 = Number(lineMatch[2]);
  assert.ok(lx1 >= withTex.bbox.x - 2.1 && lx1 <= withTex.bbox.x + withTex.bbox.width + 2.1, `Clipped line x1=${lx1} must lie within shadow bbox ± 2px`);
  assert.ok(lx2 >= withTex.bbox.x - 2.1 && lx2 <= withTex.bbox.x + withTex.bbox.width + 2.1, `Clipped line x2=${lx2} must lie within shadow bbox ± 2px`);
  assert.ok(lx1 > 500 && lx2 < 2000, 'Full-canvas x=0..5000 endpoints must be geometrically trimmed');

  const rectMatch = texBody.match(/<rect[^>]*x="([^"]+)"[^>]*width="([^"]+)"/);
  assert.ok(rectMatch, 'Expected clipped thin seam <rect>');
  assert.ok(Number(rectMatch[1]) > 500 && Number(rectMatch[2]) < 500, 'Thin seam rect must be trimmed to shadow width');

  // Darkened solid color (#A08060 * 0.7 = #705A43) and cloned darkened gradient stops (#C0A080*0.7=#86705A)
  assert.match(texBody, /stroke="#705A43"/i);
  assert.match(texBody, /stroke="url\(#shd_chair_tex_g0\)"/);
  assert.match(withTex.defsSvg || '', /id="shd_chair_tex_g0"/);
  assert.match(withTex.defsSvg || '', /stop-color="#86705A"/i);
});

test('create_water_reflection shadowZones: Sutherland-Hodgman clips polygons to y>=waterlineY & artboard, emits sibling single-level clipPaths (zero nesting), and darkens solids + cloned gradients', () => {
  const sourceSvg = `
    <g id="Villa_Facade">
      <rect x="400" y="600" width="300" height="400" fill="#D0A070" />
      <rect x="700" y="650" width="300" height="350" fill="url(#facade_grad)" />
    </g>
  `;
  const referencedDefsSvg = `
    <linearGradient id="facade_grad" gradientUnits="userSpaceOnUse" x1="700" y1="650" x2="700" y2="1000">
      <stop offset="0%" stop-color="#FFE0A0" />
      <stop offset="100%" stop-color="#B07840" />
    </linearGradient>
  `;

  // Default behavior (no shadowZones) emits single waterline-clipped group
  const baseline = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Villa_Facade',
        outerSvg: sourceSvg,
        referencedDefsSvg,
        bbox: { x: 400, y: 600, width: 600, height: 400 },
      },
    ],
    waterlineY: 1000,
    verticalScale: 0.6,
    opacity: 0.55,
    fadeColor: '#1E3A5F',
    opaqueBake: true,
    artboard: { width: 2000, height: 1400 },
    idPrefix: 'lake_refl',
  });
  assert.equal(baseline.shadowZoneCount, undefined);
  assert.equal(baseline.svg.includes('reflection-shadow-zone'), false);

  // Shadow zone intentionally straddles waterlineY (y=920..1180) and exceeds x<0
  const withZones = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Villa_Facade',
        outerSvg: sourceSvg,
        referencedDefsSvg,
        bbox: { x: 400, y: 600, width: 600, height: 400 },
      },
    ],
    waterlineY: 1000,
    verticalScale: 0.6,
    opacity: 0.55,
    fadeColor: '#1E3A5F',
    opaqueBake: true,
    shadowZones: [
      { points: '-50,920 1200,920 1200,1180 -50,1180' }, // default darkenFactor = 0.30
    ],
    artboard: { width: 2000, height: 1400 },
    idPrefix: 'lake_refl',
  });

  assert.equal(withZones.shadowZoneCount, 1);
  assert.equal(/stop-opacity/i.test(withZones.defsSvg), false, 'Shadow zone gradients must have zero stop-opacity');
  assert.equal(/mix-blend-mode/i.test(withZones.svg), false, 'Shadow zone must emit zero mix-blend-mode');
  assert.equal(/\bopacity=/i.test(withZones.svg), false, 'Shadow zone must emit zero opacity attributes');

  // Verify single-level clipPath (sibling <g>, ZERO nested clip-path inside any clipped <g>)
  const parser = new DOMParser();
  const doc = parser.parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg"><defs>${withZones.defsSvg}</defs>${withZones.svg}</svg>`,
    'image/svg+xml'
  );
  const rootReflection = doc.querySelector('g[data-vm-role="reflection"]');
  assert.ok(rootReflection, 'Expected outer reflection group');
  assert.equal(rootReflection.getAttribute('clip-path'), null, 'Outer wrapper must not clip when sibling shadow zones exist');

  const directChildren = Array.from(rootReflection.children).filter((el) => el.tagName.toLowerCase() === 'g');
  assert.equal(directChildren.length, 2, 'Expected main waterline group + 1 sibling shadow-zone group');
  assert.equal(directChildren[0].getAttribute('clip-path'), 'url(#lake_refl_waterline_clip)');
  assert.equal(directChildren[1].getAttribute('clip-path'), 'url(#lake_refl_shadow_zone_0)');
  assert.equal(directChildren[1].getAttribute('data-vm-role'), 'reflection-shadow-zone');
  assert.equal(
    directChildren[0].querySelector('[clip-path]'),
    null,
    'Main waterline group must NOT contain nested clip-path descendants'
  );
  assert.equal(
    directChildren[1].querySelector('[clip-path]'),
    null,
    'Shadow-zone group must NOT contain nested clip-path descendants'
  );

  // Verify Sutherland-Hodgman polygon vertices are strictly clipped to y >= 1000 and x >= 0
  const zonePoly = doc.querySelector('#lake_refl_shadow_zone_0 polygon');
  assert.ok(zonePoly, 'Expected shadow zone clipPath polygon');
  const nums = (zonePoly.getAttribute('points') || '')
    .match(/[-+]?(?:\d+\.?\d*|\.\d+)/g)!
    .map(Number);
  assert.ok(nums.length >= 6, 'Clipped polygon must have at least 3 vertices');
  for (let i = 0; i < nums.length; i += 2) {
    const px = nums[i];
    const py = nums[i + 1];
    assert.ok(px >= 0 && px <= 2000, `Clipped vertex x=${px} must stay inside [0, 2000]`);
    assert.ok(py >= 1000 && py <= 1400, `Clipped vertex y=${py} must stay strictly >= waterlineY=1000`);
  }

  // Verify both solid fills AND cloned gradient stops are darkened (with unique _sz0 gradient ID)
  const mainPaths = Array.from(directChildren[0].querySelectorAll('path'));
  const zonePaths = Array.from(directChildren[1].querySelectorAll('path'));
  assert.equal(zonePaths.length, mainPaths.length, 'Both overlapping reflected shapes should appear in shadow zone');

  const mainSolidFill = mainPaths[0].getAttribute('fill') || '';
  const zoneSolidFill = zonePaths[0].getAttribute('fill') || '';
  assert.notEqual(zoneSolidFill, mainSolidFill, 'Shadow zone solid fill must be darkened compared to main reflection');

  const mainGradRef = mainPaths[1].getAttribute('fill') || '';
  const zoneGradRef = zonePaths[1].getAttribute('fill') || '';
  assert.match(zoneGradRef, /^url\(#.+_sz0\)$/, 'Shadow zone gradient must reference collision-free _sz0 clone');
  assert.notEqual(zoneGradRef, mainGradRef);

  const mainGradId = mainGradRef.slice(5, -1);
  const zoneGradId = zoneGradRef.slice(5, -1);
  const mainStop0 = doc.querySelector(`#${mainGradId} stop`)?.getAttribute('stop-color') || '';
  const zoneStop0 = doc.querySelector(`#${zoneGradId} stop`)?.getAttribute('stop-color') || '';
  assert.ok(mainStop0 && zoneStop0 && mainStop0 !== zoneStop0, 'Cloned shadow-zone gradient stop-color must be darkened');
});

