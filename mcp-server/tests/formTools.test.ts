import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import {
  applyHomographyPoint,
  buildCentripetalCatmullRomD,
  runBlendShapes,
  runExtrudePath,
  runProjectToQuad,
  runRevolveProfile,
  runSplinePath,
  solveHomography,
} from '../src/formEngine.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import { createBlankStudioSvg, extractLayers } from '../../src/core/document/svgEngine.js';
import { exportCleanSvg } from '../../src/core/export/exportCleanSvg.js';
import type { CommandExecutionResult, StudioDocument } from '../../src/core/types.js';

const require = createRequire(import.meta.url);
// Install JSDOM DOM globals so svgEngine, commandBus, stockAudit, and exportCleanSvg run natively in Node
const { JSDOM } = require('jsdom') as {
  JSDOM: new () => {
    window: {
      DOMParser: typeof DOMParser;
      XMLSerializer: typeof XMLSerializer;
      Node: typeof Node;
      Element: typeof Element;
    };
  };
};
const jsdomWin = new JSDOM().window;
if (typeof globalThis.DOMParser === 'undefined') globalThis.DOMParser = jsdomWin.DOMParser;
if (typeof globalThis.XMLSerializer === 'undefined') globalThis.XMLSerializer = jsdomWin.XMLSerializer;
if (typeof globalThis.Node === 'undefined') globalThis.Node = jsdomWin.Node;
if (typeof globalThis.Element === 'undefined') globalThis.Element = jsdomWin.Element;
if (typeof globalThis.CSS === 'undefined') {
  (globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS = {
    escape: (s: string) => s.replace(/([^\w-])/g, '\\$1'),
  };
}
if (typeof globalThis.DOMMatrix === 'undefined') {
  class SimpleDOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
    constructor(init?: number[] | string) {
      if (Array.isArray(init) && init.length === 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      }
    }
    translate(tx: number, ty = 0) {
      return new SimpleDOMMatrix([this.a, this.b, this.c, this.d, this.e + tx, this.f + ty]);
    }
    inverse() {
      return new SimpleDOMMatrix([1, 0, 0, 1, -this.e, -this.f]);
    }
  }
  (globalThis as unknown as { DOMMatrix: typeof SimpleDOMMatrix }).DOMMatrix = SimpleDOMMatrix;
}
if (typeof globalThis.DOMPoint === 'undefined') {
  class SimpleDOMPoint {
    constructor(public x = 0, public y = 0) {}
    matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
      return new SimpleDOMPoint(
        m.a * this.x + m.c * this.y + m.e,
        m.b * this.x + m.d * this.y + m.f
      );
    }
  }
  (globalThis as unknown as { DOMPoint: typeof SimpleDOMPoint }).DOMPoint = SimpleDOMPoint;
}

function wrapInArtboardSvg(innerSvg: string, defsSvg = '', width = 2000, height = 1500): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">
    ${defsSvg ? `<defs>${defsSvg}</defs>` : ''}
    <g id="Test_Layer">${innerSvg}</g>
  </svg>`;
}

function assertAllCoordsFinite(svg: string, context: string): void {
  assert.equal(/\b(NaN|Infinity|-Infinity)\b/.test(svg), false, `${context}: found NaN or Infinity in SVG`);
}

function extractNumericCoordsFromD(d: string): Array<{ x: number; y: number }> {
  const nums = d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    pts.push({ x: nums[i], y: nums[i + 1] });
  }
  return pts;
}

// =========================================================================
// 1. project_to_quad Unit Tests
// =========================================================================

test('project_to_quad: solveHomography maps all 4 corners accurately within <1e-4px', () => {
  const src = { x: 10, y: 20, width: 400, height: 300 };
  const dst = {
    tl: { x: 200, y: 120 },
    tr: { x: 780, y: 240 },
    br: { x: 710, y: 690 },
    bl: { x: 140, y: 610 },
  };
  const H = solveHomography(src, dst);
  assert.equal(H.length, 9);
  for (const v of H) assert.ok(Number.isFinite(v));

  const pairs = [
    [{ x: src.x, y: src.y }, dst.tl],
    [{ x: src.x + src.width, y: src.y }, dst.tr],
    [{ x: src.x + src.width, y: src.y + src.height }, dst.br],
    [{ x: src.x, y: src.y + src.height }, dst.bl],
  ] as const;

  for (const [s, expected] of pairs) {
    const mapped = applyHomographyPoint(H, s);
    assert.ok(Math.abs(mapped.x - expected.x) < 1e-4, `X mismatch: ${mapped.x} vs ${expected.x}`);
    assert.ok(Math.abs(mapped.y - expected.y) < 1e-4, `Y mismatch: ${mapped.y} vs ${expected.y}`);
  }
});

test('project_to_quad: converts primitives (rect, circle, ellipse, polygon, line), subdivides foreshortened curves, and stays EPS-10 compliant', () => {
  const sourceRect = { x: 0, y: 0, width: 400, height: 300 };
  // Strongly foreshortened receding wall (front height 760px -> far height 140px, ~5.4x foreshortening)
  const targetQuad = {
    tl: { x: 180, y: 120 },
    tr: { x: 1180, y: 420 },
    br: { x: 1160, y: 560 },
    bl: { x: 140, y: 880 },
  };

  const primitivesSvg = `
    <rect x="20" y="20" width="360" height="260" fill="#1E293B" />
    <circle cx="200" cy="150" r="110" fill="#38BDF8" />
    <ellipse cx="100" cy="80" rx="50" ry="25" fill="#F59E0B" />
    <polygon points="280,60 350,60 320,140" fill="#10B981" />
    <line x1="40" y1="250" x2="360" y2="250" stroke="#F8FAFC" stroke-width="6" />
  `;

  const result = runProjectToQuad({
    input: { svg: primitivesSvg },
    sourceRect,
    targetQuad,
    subdivideTolerancePx: 1.0,
  });

  assert.equal(result.pathCount, 5);
  assert.ok(result.subdivisionCount > 0, `Expected adaptive subdivisions > 0 on strongly foreshortened circle/ellipse, got ${result.subdivisionCount}`);
  assertAllCoordsFinite(result.svg, 'project_to_quad primitives');

  // Output must only emit pure <path> elements (zero <rect>, <circle>, <ellipse>, <polygon>, <line>)
  assert.equal(/<(rect|circle|ellipse|polygon|line)\b/i.test(result.svg), false, 'All primitives must be converted to <path>');

  // Projected bounds must sit inside the targetQuad's outer envelope
  const quadMinX = Math.min(targetQuad.tl.x, targetQuad.tr.x, targetQuad.br.x, targetQuad.bl.x);
  const quadMaxX = Math.max(targetQuad.tl.x, targetQuad.tr.x, targetQuad.br.x, targetQuad.bl.x);
  const quadMinY = Math.min(targetQuad.tl.y, targetQuad.tr.y, targetQuad.br.y, targetQuad.bl.y);
  const quadMaxY = Math.max(targetQuad.tl.y, targetQuad.tr.y, targetQuad.br.y, targetQuad.bl.y);
  assert.ok(result.bbox.x >= quadMinX - 2, `Projected bbox.x=${result.bbox.x} escaped quad minX=${quadMinX}`);
  assert.ok(result.bbox.x + result.bbox.width <= quadMaxX + 2, `Projected bbox maxX escaped quad maxX=${quadMaxX}`);
  assert.ok(result.bbox.y >= quadMinY - 2, `Projected bbox.y=${result.bbox.y} escaped quad minY=${quadMinY}`);
  assert.ok(result.bbox.y + result.bbox.height <= quadMaxY + 2, `Projected bbox maxY escaped quad maxY=${quadMaxY}`);

  // Verify strict EPS-10 compliance via runStockAudit (including the open <line> -> fill="none")
  const audit = runStockAudit(wrapInArtboardSvg(result.svg), { width: 2000, height: 1500 });
  assert.equal(
    audit.hazardCount.fail,
    0,
    `project_to_quad failed stock audit: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
  );
});

test('project_to_quad: rejects degenerate collinear targetQuad cleanly', () => {
  assert.throws(
    () =>
      solveHomography(
        { x: 0, y: 0, width: 100, height: 100 },
        {
          tl: { x: 0, y: 0 },
          tr: { x: 100, y: 0 },
          br: { x: 200, y: 0 },
          bl: { x: 300, y: 0 },
        }
      ),
    /Degenerate targetQuad/
  );
});

// =========================================================================
// 2. spline_path Unit Tests
// =========================================================================

test('spline_path: builds cusp-free centripetal Catmull-Rom curves, breaks tangency at corner:true, and enforces EPS-10 open path fill="none"', () => {
  const openRes = runSplinePath({
    points: [
      { x: 100, y: 300 },
      { x: 220, y: 180 },
      { x: 340, y: 300, corner: true },
      { x: 480, y: 200 },
      { x: 600, y: 310 },
    ],
    closed: false,
    tension: 0.5,
    stroke: '#38BDF8',
    strokeWidth: 8,
  });

  assert.equal(openRes.closed, false);
  assert.equal(openRes.expanded, false);
  assert.equal(openRes.segmentCount, 4);
  assertAllCoordsFinite(openRes.svg, 'spline_path open');
  assert.ok(openRes.svg.includes('fill="none"'), 'Open spline must use fill="none" for EPS-10 compliance');
  assert.ok(openRes.d.includes('340 300'), 'Spline must pass directly through the corner anchor');
  // Verify tangency break at (340, 300): incoming c2 and outgoing c1 equal (340, 300)
  assert.ok(openRes.d.includes('340 300 340 300'), 'Corner vertex must have collapsed zero-length handle at anchor');

  const auditOpen = runStockAudit(wrapInArtboardSvg(openRes.svg), { width: 2000, height: 1500 });
  assert.equal(auditOpen.hazardCount.fail, 0, 'Open spline must pass stock audit with 0 FAILs');

  // Tension = 0 produces pure straight L segments
  const linearRes = buildCentripetalCatmullRomD(
    [
      { x: 0, y: 0 },
      { x: 100, y: 50 },
      { x: 200, y: 0 },
    ],
    false,
    0
  );
  assert.equal(linearRes.d.includes('C '), false, 'tension=0 should emit straight L segments only');
  assert.ok(linearRes.d.includes('L 100 50 L 200 0'));

  // Closed spline ends with Z and accepts solid fill
  const closedRes = runSplinePath({
    points: [
      { x: 400, y: 200 },
      { x: 520, y: 260 },
      { x: 480, y: 400, corner: true },
      { x: 320, y: 360 },
    ],
    closed: true,
    fill: '#6366F1',
  });
  assert.equal(closedRes.closed, true);
  assert.ok(/[Zz]\s*$/.test(closedRes.d), 'Closed spline must terminate with Z');
  assert.ok(closedRes.svg.includes('fill="#6366F1"'));
  const auditClosed = runStockAudit(wrapInArtboardSvg(closedRes.svg), { width: 2000, height: 1500 });
  assert.equal(auditClosed.hazardCount.fail, 0);
});

test('spline_path: expandToFilledShape converts open spline into a closed filled silhouette via expand_stroke', () => {
  const expanded = runSplinePath({
    points: [
      { x: 120, y: 400 },
      { x: 280, y: 240 },
      { x: 440, y: 360 },
      { x: 600, y: 220 },
    ],
    closed: false,
    strokeWidth: 28,
    expandToFilledShape: true,
    cap: 'round',
    join: 'round',
    fill: '#F97316',
  });

  assert.equal(expanded.expanded, true);
  assert.equal(expanded.closed, true);
  assert.ok(/[Zz]\s*$/.test(expanded.d), 'Expanded stroke silhouette must be closed with Z');
  assert.ok(expanded.svg.includes('fill="#F97316"'));
  assert.equal(expanded.svg.includes('stroke-width='), false, 'Expanded silhouette must be a pure filled shape');
  assertAllCoordsFinite(expanded.svg, 'spline_path expanded');
  assert.ok(expanded.bbox.width > 480 && expanded.bbox.height > 180);

  const audit = runStockAudit(wrapInArtboardSvg(expanded.svg), { width: 2000, height: 1500 });
  assert.equal(audit.hazardCount.fail, 0);
});

// =========================================================================
// 3. revolve_profile Unit Tests
// =========================================================================

test('revolve_profile: generates valid 3D cylindrical vessels across all 4 materials with clamped highlights and zero broken <defs>', () => {
  const vaseProfile = [
    { y: 0, r: 72 },
    { y: 90, r: 125 },
    { y: 210, r: 102 },
    { y: 270, r: 54 },
    { y: 330, r: 64 },
  ];

  const materials = ['ceramic', 'glass', 'brass', 'wood'] as const;
  for (const material of materials) {
    const lightSide = material === 'brass' || material === 'wood' ? 'right' : 'left';
    const highlightInsetRatio = 0.16;
    const cx = 600;
    const baseY = 900;
    const pitchDeg = 16;

    const res = runRevolveProfile({
      cx,
      baseY,
      pitchDeg,
      profile: vaseProfile,
      material,
      lightSide,
      highlightInsetRatio,
      gradientIdPrefix: `test_${material}`,
    });

    assertAllCoordsFinite(res.svg, `revolve_profile (${material}) svg`);
    assertAllCoordsFinite(res.defsSvg, `revolve_profile (${material}) defs`);
    assert.equal(res.stationCount, 5);
    assert.ok(res.highlightCount >= 1, `${material}: expected at least 1 specular highlight`);
    assert.ok(res.rimRingCount >= 1, `${material}: expected transition rim ring at waist/neck inflection`);
    assert.equal(res.gradientIds.body, `test_${material}_body_grad`);

    // Check elliptical bottom/top pitch math: height = 330 + (rTop + rBot) * sin(16 deg)
    const sinP = Math.sin((pitchDeg * Math.PI) / 180);
    const expectedH = 330 + (64 + 72) * sinP;
    assert.ok(
      Math.abs(res.bbox.height - expectedH) < 1.0,
      `${material}: expected revolved height ~${expectedH.toFixed(2)}, got ${res.bbox.height}`
    );

    // Every emitted path must be closed with Z
    const parser = new DOMParser();
    const doc = parser.parseFromString(wrapInArtboardSvg(res.svg, res.defsSvg), 'image/svg+xml');
    const paths = Array.from(doc.querySelectorAll('path'));
    assert.ok(paths.length >= 4);
    for (const p of paths) {
      const d = (p.getAttribute('d') || '').trim();
      assert.ok(/[Zz]\s*$/.test(d), `${material}: every revolve path must be closed (got ${d.slice(-20)})`);
    }

    // Mathematical highlight clamping check: NO specular highlight coordinate may ever exceed maxR * (1 - highlightInsetRatio)
    const maxAllowedDx = 125 * (1 - highlightInsetRatio) + 2;
    const highlights = Array.from(doc.querySelectorAll('path[data-vm-part="revolve-highlight"], path[data-vm-part="revolve-rim-highlight"]'));
    assert.ok(highlights.length >= 1);
    for (const hl of highlights) {
      const pts = extractNumericCoordsFromD(hl.getAttribute('d') || '');
      for (const pt of pts) {
        const dx = Math.abs(pt.x - cx);
        assert.ok(
          dx <= maxAllowedDx,
          `${material}: specular highlight x=${pt.x} exceeded clamped half-width ${maxAllowedDx.toFixed(1)} around cx=${cx}`
        );
      }
    }

    // Full EPS-10 & <defs> integrity check (0 BROKEN_URL_REF, 0 FAILs)
    const audit = runStockAudit(wrapInArtboardSvg(res.svg, res.defsSvg), { width: 2000, height: 1500 });
    assert.equal(
      audit.hazardCount.fail,
      0,
      `${material} stock audit failed: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
  }
});

test('revolve_profile: supports negative SVG delta-Y profiles and closed dome apex (r=0) with baseColor tint', () => {
  const domeRes = runRevolveProfile({
    cx: 800,
    baseY: 700,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 120 },
      { y: -60, r: 112 },
      { y: -110, r: 78 },
      { y: -140, r: 0 },
    ],
    material: 'ceramic',
    baseColor: '#2563EB',
  });

  assertAllCoordsFinite(domeRes.svg, 'revolve_profile dome');
  assert.equal(domeRes.svg.includes('data-vm-part="revolve-top-cap"'), false, 'Closed dome apex r=0 should omit open top rim');
  assert.ok(domeRes.bbox.y >= 559 && domeRes.bbox.y <= 561, `Expected dome apex around y=560, got ${domeRes.bbox.y}`);
  const audit = runStockAudit(wrapInArtboardSvg(domeRes.svg, domeRes.defsSvg), { width: 2000, height: 1500 });
  assert.equal(audit.hazardCount.fail, 0);
});

// =========================================================================
// 4. extrude_path Unit Tests
// =========================================================================

test('extrude_path: builds 2.5D rigid box with exact visible side walls, directional lighting, and optional bevel rim', () => {
  const res = runExtrudePath({
    input: { svg: '<rect x="200" y="200" width="300" height="180" />' },
    vector: { dx: 48, dy: 36 },
    bevelPx: 12,
    lightAngleDeg: -35,
    palette: {
      front: '#3B82F6',
      sideLit: '#60A5FA',
      sideDark: '#1E3A8A',
      bevelHighlight: '#DBEAFE',
    },
  });

  // For an axis-aligned rectangle extruded down-right (+48, +36), exactly 2 faces are visible: right wall and bottom wall
  assert.equal(res.sideWallCount, 2, `Expected 2 visible side walls for axis-aligned rect, got ${res.sideWallCount}`);
  assert.equal(res.hasBevel, true, 'Expected bevel highlight ring to be generated for 300x180 rect with bevelPx=12');
  assertAllCoordsFinite(res.svg, 'extrude_path rect');

  // Verify total bbox covers front (200..500, 200..380) union back (248..548, 236..416)
  assert.equal(res.bbox.x, 200);
  assert.equal(res.bbox.y, 200);
  assert.equal(res.bbox.width, 348);
  assert.equal(res.bbox.height, 216);

  // Verify directional lighting: lightAngleDeg = -35 points up-right (+0.82, -0.57),
  // so right wall (normal +1,0) MUST be brighter than bottom wall (normal 0,+1)
  const parser = new DOMParser();
  const doc = parser.parseFromString(wrapInArtboardSvg(res.svg), 'image/svg+xml');
  const sides = Array.from(doc.querySelectorAll('path[data-vm-part="extrude-side"]'));
  assert.equal(sides.length, 2);
  const fills = sides.map((el) => el.getAttribute('fill') || '');
  assert.notEqual(fills[0], fills[1], 'Right wall and bottom wall should have distinct directional shading');

  // Every path must be closed & pass stock audit
  for (const el of Array.from(doc.querySelectorAll('path'))) {
    assert.ok(/[Zz]\s*$/.test((el.getAttribute('d') || '').trim()));
  }
  const audit = runStockAudit(wrapInArtboardSvg(res.svg), { width: 2000, height: 1500 });
  assert.equal(audit.hazardCount.fail, 0);
});

test('extrude_path: handles curved circle, compound path with hole, oversized bevel fallback, and rejects zero vector', () => {
  const circleRes = runExtrudePath({
    input: { svg: '<circle cx="400" cy="400" r="90" />' },
    vector: { dx: -30, dy: 40 },
    bevelPx: 10,
    palette: { front: '#F59E0B', sideLit: '#FCD34D', sideDark: '#92400E' },
  });
  assert.ok(circleRes.sideWallCount >= 4, 'Flattened circular cylinder should emit multiple visible side facets');
  assert.equal(circleRes.hasBevel, true);
  assertAllCoordsFinite(circleRes.svg, 'extrude_path circle');

  // Oversized bevel on a thin 20px strip should skip bevel gracefully without throwing
  const thinRes = runExtrudePath({
    input: { svg: '<rect x="100" y="100" width="20" height="120" />' },
    vector: { dx: 15, dy: 15 },
    bevelPx: 40,
    palette: { front: '#64748B', sideLit: '#94A3B8', sideDark: '#334155' },
  });
  assert.equal(thinRes.hasBevel, false, 'Oversized bevelPx on thin shape should skip bevel gracefully');
  assertAllCoordsFinite(thinRes.svg, 'extrude_path thin');

  // Compound frame with inner cutout hole
  const frameD =
    'M 100 100 L 400 100 L 400 400 L 100 400 Z M 180 180 L 180 320 L 320 320 L 320 180 Z';
  const frameRes = runExtrudePath({
    input: { d: frameD },
    vector: { dx: 30, dy: 25 },
    palette: { front: '#10B981', sideLit: '#34D399', sideDark: '#065F46' },
  });
  // 2 outer visible walls + 2 inner cavity visible walls = 4 walls
  assert.equal(frameRes.sideWallCount, 4, `Expected 4 visible walls (2 outer + 2 inner hole), got ${frameRes.sideWallCount}`);
  assertAllCoordsFinite(frameRes.svg, 'extrude_path frame');

  // Zero-magnitude vector throws cleanly
  assert.throws(
    () =>
      runExtrudePath({
        input: { svg: '<rect x="0" y="0" width="100" height="100" />' },
        vector: { dx: 0, dy: 0 },
        palette: { front: '#FFF', sideLit: '#DDD', sideDark: '#999' },
      }),
    /non-zero magnitude/
  );
});

// =========================================================================
// 5. blend_shapes Unit Tests
// =========================================================================

test('blend_shapes: resamples, aligns opposite-winding shapes without twisting, clamps steps [2..24], and emits pure EPS-10 <path>s', () => {
  // Outer rectangle (CW) blended into a smaller offset rectangle (CCW reversed winding!)
  const fromD = 'M 100 100 L 500 100 L 500 400 L 100 400 Z';
  const toD = 'M 200 180 L 200 320 L 420 320 L 420 180 Z';

  const res = runBlendShapes({
    from: { d: fromD, fill: '#000000', opacity: 0.1 },
    to: { d: toD, fill: '#FFFFFF', opacity: 0.9 },
    steps: 9,
  });

  assert.equal(res.stepsCount, 9);
  assert.equal(res.steps.length, 9);
  assertAllCoordsFinite(res.svg, 'blend_shapes');
  assert.equal(res.svg.includes('<filter'), false, 'blend_shapes must NEVER emit <filter>');

  // Verify exact endpoint + midpoint hex color and opacity interpolation
  assert.equal(res.steps[0].fill, '#000000');
  assert.equal(res.steps[4].fill, '#808080');
  assert.equal(res.steps[8].fill, '#FFFFFF');
  assert.equal(res.steps[0].opacity, 0.1);
  assert.equal(res.steps[4].opacity, 0.5);
  assert.equal(res.steps[8].opacity, 0.9);

  // Verify anti-twist alignment: midpoint step (t=0.5) must have a wide positive bounding box
  // (if opposite windings had twisted into a bowtie, its bounding box width/height would collapse near center)
  const midPts = extractNumericCoordsFromD(res.steps[4].d);
  const minX = Math.min(...midPts.map((p) => p.x));
  const maxX = Math.max(...midPts.map((p) => p.x));
  const minY = Math.min(...midPts.map((p) => p.y));
  const maxY = Math.max(...midPts.map((p) => p.y));
  assert.ok(maxX - minX > 280, `Expected non-twisted midpoint width > 280, got ${(maxX - minX).toFixed(1)}`);
  assert.ok(maxY - minY > 190, `Expected non-twisted midpoint height > 190, got ${(maxY - minY).toFixed(1)}`);

  // Clamping checks: steps=1 -> 2, steps=99 -> 24
  assert.equal(runBlendShapes({ from: { d: fromD, fill: '#111111' }, to: { d: toD, fill: '#EEEEEE' }, steps: 1 }).stepsCount, 2);
  assert.equal(runBlendShapes({ from: { d: fromD, fill: '#111111' }, to: { d: toD, fill: '#EEEEEE' }, steps: 99 }).stepsCount, 24);

  // EPS-10 audit check
  const audit = runStockAudit(wrapInArtboardSvg(res.svg), { width: 2000, height: 1500 });
  assert.equal(audit.hazardCount.fail, 0);
});

// =========================================================================
// 6. Full MCP Integration Test for All 5 New Form-Building Tools
// =========================================================================

function createInProcessSession() {
  const width = 5334;
  const height = 3000;
  let currentDoc: StudioDocument = {
    id: 'form_tools_doc',
    name: 'Form Tools Integration Scene',
    artboard: {
      preset: '16:9-4k',
      width,
      height,
      backgroundMode: 'solid',
      backgroundColor: '#0F172A',
    },
    svgString: createBlankStudioSvg(width, height, '#0F172A'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };

  const bus = new StudioCommandBus({
    getDocument: () => currentDoc,
    getMode: () => 'vector',
    commitDocument: (nextDoc) => {
      currentDoc = nextDoc;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({
      undone: false,
      historyRemaining: 0,
      documentName: currentDoc.name,
      layerCount: extractLayers(currentDoc.svgString, currentDoc.motions, currentDoc.lockedLayers).length,
    }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listProjects: async () => [currentDoc],
      getProject: async () => currentDoc,
      saveProject: async () => {},
      deleteProject: async () => {},
      listAssets: async () => [],
      saveAsset: async () => {},
      deleteAsset: async () => {},
      exportBackupJson: async () => '{}',
      importBackupJson: async () => ({ projectsImported: 0, assetsImported: 0 }),
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => 'data:image/png;base64,iVBORw0KGgo=',
    },
  });

  const fakeBridge = {
    isConnected: () => true,
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> => {
      return bus.execute(command) as Promise<CommandExecutionResult<T>>;
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-form-tools-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return { server, getDocument: () => currentDoc };
}

async function callToolJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<{ ok: boolean; data?: T; error?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const textChunk = content.find((c) => c.type === 'text' && c.text);
  assert.ok(textChunk?.text, `Tool "${name}" returned no text content`);
  if (res.isError) return { ok: false, error: textChunk.text };
  return { ok: true, data: JSON.parse(textChunk.text!) as T };
}

test('MCP Integration: all 5 pure-math form tools execute non-destructively, merge <defs>, pass stock audit, and export cleanly', async () => {
  const { server, getDocument } = createInProcessSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'form-tools-client', version: '1.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // Seed a flat poster layer and a flat badge layer to read via layerId (verify non-destructive preservation!)
    const seedRes = await callToolJson(client, 'batch_upsert_layers', {
      layers: [
        {
          id: 'Flat_Poster_Src',
          name: 'Flat Poster Source',
          innerSvg: '<rect x="0" y="0" width="400" height="300" fill="#1E293B" /><circle cx="200" cy="150" r="70" fill="#38BDF8" />',
        },
        {
          id: 'Flat_Badge_Src',
          name: 'Flat Badge Source',
          innerSvg: '<rect x="1200" y="900" width="360" height="220" fill="#F59E0B" />',
        },
      ],
    });
    assert.equal(seedRes.ok, true, `Seed failed: ${seedRes.error}`);

    // 1. project_to_quad reading from canvas layerId + auto-upserting to targetLayerId
    const quadRes = await callToolJson<{ upsertedLayerId?: string; pathCount: number }>(
      client,
      'project_to_quad',
      {
        input: { layerId: 'Flat_Poster_Src' },
        sourceRect: { x: 0, y: 0, width: 400, height: 300 },
        targetQuad: {
          tl: { x: 420, y: 460 },
          tr: { x: 1080, y: 540 },
          br: { x: 1040, y: 1080 },
          bl: { x: 380, y: 1140 },
        },
        targetLayerId: 'Wall_Poster_Projected',
        targetName: 'Wall Poster Projected',
      }
    );
    assert.equal(quadRes.ok, true, `project_to_quad failed: ${quadRes.error}`);
    assert.equal(quadRes.data?.upsertedLayerId, 'Wall_Poster_Projected');
    assert.equal(quadRes.data?.pathCount, 2);

    // 2. spline_path with expandToFilledShape: true
    const splineRes = await callToolJson<{ upsertedLayerId?: string; expanded: boolean }>(
      client,
      'spline_path',
      {
        points: [
          { x: 2000, y: 600 },
          { x: 2250, y: 420 },
          { x: 2500, y: 650, corner: true },
          { x: 2780, y: 480 },
        ],
        strokeWidth: 26,
        expandToFilledShape: true,
        fill: '#22C55E',
        targetLayerId: 'Botanical_Stem',
        targetName: 'Botanical Stem',
      }
    );
    assert.equal(splineRes.ok, true, `spline_path failed: ${splineRes.error}`);
    assert.equal(splineRes.data?.upsertedLayerId, 'Botanical_Stem');
    assert.equal(splineRes.data?.expanded, true);

    // 3. revolve_profile auto-upserting with self-contained <defs> cylindrical gradients
    const revolveRes = await callToolJson<{
      upsertedLayerId?: string;
      gradientIds: { body: string; rim: string; specular: string };
    }>(client, 'revolve_profile', {
      cx: 3400,
      baseY: 2100,
      pitchDeg: 14,
      profile: [
        { y: 0, r: 120 },
        { y: 180, r: 175 },
        { y: 360, r: 90 },
        { y: 460, r: 105 },
      ],
      material: 'brass',
      lightSide: 'left',
      targetLayerId: 'Brass_Carafe',
      targetName: 'Brass Carafe',
    });
    assert.equal(revolveRes.ok, true, `revolve_profile failed: ${revolveRes.error}`);
    assert.equal(revolveRes.data?.upsertedLayerId, 'Brass_Carafe');

    // 4. extrude_path reading from Flat_Badge_Src non-destructively
    const extrudeRes = await callToolJson<{ upsertedLayerId?: string; sideWallCount: number; hasBevel: boolean }>(
      client,
      'extrude_path',
      {
        input: { layerId: 'Flat_Badge_Src' },
        vector: { dx: 45, dy: 32 },
        bevelPx: 14,
        lightAngleDeg: -35,
        palette: {
          front: '#F59E0B',
          sideLit: '#FDE68A',
          sideDark: '#92400E',
          bevelHighlight: '#FEF3C7',
        },
        targetLayerId: 'Extruded_Badge_3D',
        targetName: 'Extruded Badge 3D',
      }
    );
    assert.equal(extrudeRes.ok, true, `extrude_path failed: ${extrudeRes.error}`);
    assert.equal(extrudeRes.data?.upsertedLayerId, 'Extruded_Badge_3D');
    assert.equal(extrudeRes.data?.sideWallCount, 2);
    assert.equal(extrudeRes.data?.hasBevel, true);

    // 5. blend_shapes creating a pure EPS-10 ambient floor shadow glow
    const blendRes = await callToolJson<{ upsertedLayerId?: string; stepsCount: number }>(
      client,
      'blend_shapes',
      {
        from: {
          d: 'M 3180 2120 L 3620 2120 L 3620 2200 L 3180 2200 Z',
          fill: '#0F172A',
          opacity: 0.08,
        },
        to: {
          d: 'M 3280 2145 L 3520 2145 L 3520 2175 L 3280 2175 Z',
          fill: '#020617',
          opacity: 0.45,
        },
        steps: 8,
        targetLayerId: 'Carafe_Soft_Shadow',
        targetName: 'Carafe Soft Shadow',
      }
    );
    assert.equal(blendRes.ok, true, `blend_shapes failed: ${blendRes.error}`);
    assert.equal(blendRes.data?.upsertedLayerId, 'Carafe_Soft_Shadow');
    assert.equal(blendRes.data?.stepsCount, 8);

    // Verify non-destructive behavior: source layers still exist intact!
    const doc = getDocument();
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    const layerIds = new Set(layers.map((l) => l.id));
    assert.ok(layerIds.has('Flat_Poster_Src'), 'project_to_quad must be non-destructive by default');
    assert.ok(layerIds.has('Flat_Badge_Src'), 'extrude_path must be non-destructive by default');
    assert.ok(layerIds.has('Wall_Poster_Projected'));
    assert.ok(layerIds.has('Botanical_Stem'));
    assert.ok(layerIds.has('Brass_Carafe'));
    assert.ok(layerIds.has('Extruded_Badge_3D'));
    assert.ok(layerIds.has('Carafe_Soft_Shadow'));

    // Verify revolve_profile <defs> were merged cleanly into document <defs>
    assert.ok(doc.svgString.includes(`id="${revolveRes.data!.gradientIds.body}"`));
    assert.ok(doc.svgString.includes(`id="${revolveRes.data!.gradientIds.rim}"`));
    assert.ok(doc.svgString.includes(`id="${revolveRes.data!.gradientIds.specular}"`));

    // Verify zero FAILs in stock audit (0 BROKEN_URL_REF, 0 OPEN_FILLED_PATH, 0 SVG_FILTER_EFFECT)
    const audit = runStockAudit(doc.svgString, doc.artboard);
    assert.equal(
      audit.hazardCount.fail,
      0,
      `Live document failed stock audit: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );

    // Verify clean export has zero NaN/Infinity, preserves active revolve gradients, and passes stock audit
    const exported = exportCleanSvg(doc.svgString, {
      backgroundMode: 'solid',
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: false,
      includeHiddenLayers: false,
      clipToArtboard: false,
    });
    assertAllCoordsFinite(exported, 'exported clean SVG');
    assert.ok(exported.includes(`id="${revolveRes.data!.gradientIds.body}"`));
    const exportAudit = runStockAudit(exported, doc.artboard);
    assert.equal(exportAudit.hazardCount.fail, 0, 'Exported SVG must pass stock audit with 0 FAILs');
  } finally {
    await client.close();
    await server.close();
  }
});
