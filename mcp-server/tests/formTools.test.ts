import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import {
  applyHomographyPoint,
  buildCentripetalCatmullRomD,
  runExtrudePath,
  runProjectToQuad,
  runRevolveProfile,
  runSplinePath,
  solveHomography,
} from '../src/formEngine.js';
import {
  buildWindowsExplorerFocusSpawnSpec,
  getInspectionShotsDir,
  openInspectionFolderInOS,
  sanitizeShotSlug,
  saveInspectionShotsToDisk,
  WINDOWS_FOCUS_EXPLORER_PS_SCRIPT,
} from '../src/inspectionManager.js';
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

test('spline_path: supports smooth variable-width taper (startWidth -> endWidth) for spouts, handles, and stems', () => {
  const tapered = runSplinePath({
    points: [
      { x: 100, y: 400 },
      { x: 260, y: 260 },
      { x: 460, y: 240 },
      { x: 640, y: 180 },
    ],
    closed: false,
    expandToFilledShape: true,
    startWidth: 44,
    endWidth: 6,
    cap: 'round',
    fill: '#15803D',
  });

  assert.equal(tapered.expanded, true);
  assert.equal(tapered.tapered, true);
  assert.equal(tapered.closed, true);
  assert.ok(/[Zz]\s*$/.test(tapered.d), 'Tapered ribbon must be closed with Z');
  assert.ok(tapered.svg.includes('fill="#15803D"'));
  assert.equal(tapered.svg.includes('stroke-width='), false, 'Tapered ribbon must be a pure filled shape');
  assertAllCoordsFinite(tapered.svg, 'spline_path tapered');

  // Verify silhouette is genuinely wider near start (x ~ 100) than near tip (x ~ 640)
  // Sample points directly along the closed Paper.js ribbon (handles compact relative SVG pathData accurately)
  const paper = require('paper') as {
    PaperScope: new () => {
      setup: (size: [number, number]) => void;
      Path: new (d: string) => {
        length: number;
        getPointAt: (offset: number) => { x: number; y: number };
      };
    };
  };
  const scope = new paper.PaperScope();
  scope.setup([2000, 1500]);
  const ribbonPath = new scope.Path(tapered.d);
  const sampledPts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= 200; i++) {
    const pt = ribbonPath.getPointAt((ribbonPath.length * i) / 200);
    sampledPts.push({ x: pt.x, y: pt.y });
  }
  const startBand = sampledPts.filter((p) => p.x >= 90 && p.x <= 160);
  const tipBand = sampledPts.filter((p) => p.x >= 570 && p.x <= 645);
  assert.ok(startBand.length >= 4 && tipBand.length >= 4);
  const startSpread = Math.max(...startBand.map((p) => p.y)) - Math.min(...startBand.map((p) => p.y));
  const tipSpread = Math.max(...tipBand.map((p) => p.y)) - Math.min(...tipBand.map((p) => p.y));
  assert.ok(
    startSpread > tipSpread * 2,
    `Expected start spread (${startSpread.toFixed(1)}) to be much wider than tip spread (${tipSpread.toFixed(1)})`
  );

  const audit = runStockAudit(wrapInArtboardSvg(tapered.svg), { width: 2000, height: 1500 });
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
    assert.equal(
      res.rimRingCount,
      0,
      `${material}: smooth profiles must NOT emit automatic horizontal rim-ring stripes by default`
    );
    assert.equal(res.svg.includes('revolve-rim-ring'), false);
    assert.equal(res.gradientIds.body, `test_${material}_body_grad`);
    assert.equal(
      /\bstop-opacity\s*=/i.test(res.defsSvg),
      false,
      `${material}: revolve_profile must emit ZERO stop-opacity attributes for EPS-10 safety`
    );
    assert.equal(
      /\bopacity\s*=/i.test(res.svg),
      false,
      `${material}: revolve_profile must emit ZERO live opacity attributes for EPS-10 safety`
    );
    assert.equal(
      /mix-blend-mode|_Screen"/i.test(res.svg),
      false,
      `${material}: revolve_profile must emit ZERO mix-blend-mode or *_Screen suffixes`
    );
    assert.match(res.svg, /_Highlight"/);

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
    assert.ok(paths.length >= 3);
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

    // Full EPS-10 & <defs> integrity check (0 BROKEN_URL_REF, 0 FAILs, 0 EPS10_RASTER_RISK)
    const audit = runStockAudit(wrapInArtboardSvg(res.svg, res.defsSvg), { width: 2000, height: 1500 });
    assert.equal(
      audit.hazardCount.fail,
      0,
      `${material} stock audit failed: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
    assert.equal(
      audit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length,
      0,
      `${material} must produce 0 EPS10_RASTER_RISK warnings`
    );
  }
});

test('revolve_profile: opt-in creases, zero-opacity-mask glass with *_Screen Fresnel rims, baseColor-derived rim/cavity, and ear-free inward top step', () => {
  // 1. Opt-in crease:true emits rim ring ONLY where explicitly requested; emitRimRings:true also works
  const withCrease = runRevolveProfile({
    cx: 500,
    baseY: 800,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 80 },
      { y: 120, r: 115 },
      { y: 200, r: 70, crease: true },
      { y: 260, r: 76 },
    ],
    material: 'ceramic',
    baseColor: '#10B981',
  });
  assert.equal(withCrease.rimRingCount, 1, 'Expected exactly 1 rim ring for single crease:true station');
  assert.ok(withCrease.svg.includes('data-vm-part="revolve-rim-ring"'));

  // 2. baseColor must derive ALL rim/cavity/crease colors (never leaking hardcoded #0369A1, #D97706, #64748B, #78350F)
  for (const forbidden of ['#0369A1', '#D97706', '#64748B', '#78350F', '#0369a1', '#d97706', '#64748b']) {
    assert.equal(
      withCrease.defsSvg.includes(forbidden) || withCrease.svg.includes(forbidden),
      false,
      `Hardcoded legacy color ${forbidden} leaked when baseColor="#10B981" was specified`
    );
  }

  // 3. 100% Opaque pre-blended glass: zero opacity < 1, zero mix-blend-mode, pre-blended body/Fresnel/specular against backdropColor
  const glassRes = runRevolveProfile({
    cx: 500,
    baseY: 800,
    pitchDeg: 15,
    profile: [
      { y: 0, r: 75 },
      { y: 140, r: 105 },
      { y: 240, r: 62 },
    ],
    material: 'glass',
    baseColor: '#10B981',
    backdropColor: '#E2E8F0',
    emitRimRings: true,
  });
  assert.ok(glassRes.rimRingCount >= 1, 'emitRimRings: true should opt in to inflection rim rings');
  assert.equal(/\bstop-opacity\s*=/i.test(glassRes.defsSvg), false, 'Glass defs must emit ZERO stop-opacity attributes');
  assert.equal(/\bopacity\s*=/i.test(glassRes.svg), false, 'Glass SVG must emit ZERO live opacity attributes');
  assert.equal(/mix-blend-mode|_Screen/i.test(glassRes.svg), false, 'Glass SVG must emit ZERO mix-blend-mode or *_Screen IDs');
  const parser = new DOMParser();
  const glassDoc = parser.parseFromString(wrapInArtboardSvg(glassRes.svg, glassRes.defsSvg), 'image/svg+xml');
  const glassBody = glassDoc.querySelector('path[data-vm-part="revolve-body"]');
  assert.ok(glassBody, 'glass body path must exist');
  assert.match(glassBody.getAttribute('fill') || '', /^url\(#.+_body_grad\)$/, 'glass body must use 100% opaque pre-blended body gradient');
  assert.equal(glassBody.getAttribute('opacity'), null, 'glass body must have NO opacity attribute');
  const specGrad = glassDoc.getElementById(glassRes.gradientIds.specular);
  assert.ok(specGrad, 'glass opaque specular gradient must exist in <defs>');
  assert.ok(glassRes.svg.includes('_FresnelLit') && glassRes.svg.includes('_FresnelRim'), 'Glass must include opaque Fresnel rim sheen strips');
  const glassAudit = runStockAudit(wrapInArtboardSvg(glassRes.svg, glassRes.defsSvg), { width: 2000, height: 1500 });
  assert.equal(glassAudit.hazardCount.fail, 0);
  assert.equal(glassAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
  for (const forbidden of ['#0369A1', '#0369a1', '#0C4A6E', '#0c4a6e']) {
    assert.equal(glassRes.defsSvg.includes(forbidden) || glassRes.svg.includes(forbidden), false, `Hardcoded blue ${forbidden} leaked into tinted glass`);
  }

  // 4. Inward top step (r_last < r_prev) must NOT produce protruding corner "ears" outside maxR or above topY
  const inwardTopRes = runRevolveProfile({
    cx: 600,
    baseY: 900,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 85 },
      { y: 90, r: 120 },
      { y: 180, r: 120 },
      { y: 240, r: 62 }, // sharp inward step at the top rim!
    ],
    material: 'ceramic',
  });
  const inwardDoc = parser.parseFromString(
    wrapInArtboardSvg(inwardTopRes.svg, inwardTopRes.defsSvg),
    'image/svg+xml'
  );
  const bodyPath = inwardDoc.querySelector('path[data-vm-part="revolve-body"]');
  assert.ok(bodyPath);
  const bodyPts = extractNumericCoordsFromD(bodyPath.getAttribute('d') || '');
  const sinP = Math.sin((14 * Math.PI) / 180);
  const topY = 900 - 240;
  const ryTop = 62 * sinP;
  for (const pt of bodyPts) {
    assert.ok(
      Math.abs(pt.x - 600) <= 120.5,
      `Protruding lateral ear detected at x=${pt.x} (maxR=120 around cx=600)`
    );
    assert.ok(
      pt.y >= topY - ryTop - 1.0,
      `Protruding upward corner ear detected at y=${pt.y} (top rim minY=${(topY - ryTop).toFixed(1)})`
    );
  }
  assert.equal(runStockAudit(wrapInArtboardSvg(inwardTopRes.svg, inwardTopRes.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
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

  // Verify inner bevel edges are shaded directionally (distinct lit vs dark bevel facets, NOT a single flat color!)
  assert.ok(res.bevelFacetCount >= 4, `Expected >= 4 directional bevel facets for rect, got ${res.bevelFacetCount}`);
  const bevelFacets = Array.from(doc.querySelectorAll('path[data-vm-part="extrude-bevel"]'));
  assert.equal(bevelFacets.length, res.bevelFacetCount);
  const uniqueBevelFills = new Set(bevelFacets.map((el) => el.getAttribute('fill') || ''));
  assert.ok(
    uniqueBevelFills.size >= 3,
    `Expected directionally shaded bevel facets with distinct lit/dark fills, got only ${uniqueBevelFills.size} unique fill(s)`
  );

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
// 5. inspectionManager Unit Tests (Sanitization, Cleanup & Path Confinement)
// =========================================================================

test('inspectionManager: sanitizes labels, clears stale files, writes numbered JPEGs, and enforces 10-shot cap', () => {
  assert.equal(sanitizeShotSlug('../../etc/passwd'), 'etc_passwd');
  assert.equal(sanitizeShotSlug('Vase Rim Detail! (Top)'), 'vase_rim_detail_top');
  assert.equal(sanitizeShotSlug('   '), 'shot');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-inspection-test-'));
  try {
    // Seed a stale file to confirm cleanup before writing new shots
    const staleFile = path.join(tmpDir, '99_stale_old.jpg');
    fs.writeFileSync(staleFile, Buffer.from([1, 2, 3]));
    assert.equal(fs.existsSync(staleFile), true);

    const sampleJpegDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
    const saved = saveInspectionShotsToDisk(
      [
        { label: 'Full Scene', dataUrl: sampleJpegDataUrl },
        { label: '../Sneaky/Rim Zoom', dataUrl: sampleJpegDataUrl },
      ],
      tmpDir
    );

    assert.equal(fs.existsSync(staleFile), false, 'Old files inside inspection-shots/ must be cleared');
    assert.deepEqual(saved.files, ['01_full_scene.jpg', '02_sneaky_rim_zoom.jpg']);
    for (const f of saved.files) {
      const fullPath = path.join(tmpDir, f);
      assert.equal(fs.existsSync(fullPath), true);
      assert.ok(fs.statSync(fullPath).size > 0);
    }

    // Enforce max 10 shots
    assert.throws(
      () =>
        saveInspectionShotsToDisk(
          Array.from({ length: 11 }, (_, idx) => ({ label: `shot_${idx}`, dataUrl: sampleJpegDataUrl })),
          tmpDir
        ),
      /At most 10/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspectionManager: Windows Explorer reuses existing window via hidden PowerShell + env var and avoids duplicate explorer.exe windows', async () => {
  const spacedPath = 'D:\\Projects\\Stock Stuido\\inspection-shots';
  const spec = buildWindowsExplorerFocusSpawnSpec(spacedPath);

  assert.equal(spec.command, 'powershell.exe');
  assert.deepEqual(spec.args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
  ]);
  assert.equal(spec.options.shell, false);
  assert.equal(spec.options.windowsHide, true);
  assert.equal(spec.env.VM_TARGET_FOLDER, spacedPath);

  // Decode Base64 UTF-16LE -EncodedCommand and verify zero path interpolation + Win32 focus safeguards
  const decodedScript = Buffer.from(spec.args[5], 'base64').toString('utf16le');
  assert.equal(decodedScript, WINDOWS_FOCUS_EXPLORER_PS_SCRIPT);
  assert.equal(decodedScript.includes(spacedPath), false, 'Target path must never be interpolated into PowerShell script');
  assert.match(decodedScript, /\$env:VM_TARGET_FOLDER/);
  assert.match(decodedScript, /New-Object -ComObject Shell\.Application/);
  assert.match(decodedScript, /\$shell\.Windows\(\)/);
  assert.match(decodedScript, /LocationURL/);
  assert.match(decodedScript, /OrdinalIgnoreCase/);
  assert.match(decodedScript, /TrimEnd\('\\', '\/'\)/);
  assert.match(decodedScript, /IsIconic/);
  assert.match(decodedScript, /ShowWindowAsync\(hwnd,\s*SW_RESTORE\)/);
  assert.match(decodedScript, /ShowWindowAsync\(hwnd,\s*SW_SHOW\)/);
  assert.match(decodedScript, /AllowSetForegroundWindow/);
  assert.match(decodedScript, /AttachThreadInput/);
  assert.match(decodedScript, /SetForegroundWindow/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-open-folder-'));
  const spacedDir = path.join(tmpDir, 'Stock Stuido', 'inspection-shots');
  try {
    // 1. Windows: matching Explorer window exists -> focuses it and NEVER spawns explorer.exe
    const spawnedWhenFound: Array<{ cmd: string; args: string[] }> = [];
    const focusedPaths: string[] = [];
    const resFound = await openInspectionFolderInOS(spacedDir, {
      platform: 'win32',
      focusWindowsExplorer: async (folderPath) => {
        focusedPaths.push(folderPath);
        return true;
      },
      spawnDetached: (cmd, args) => spawnedWhenFound.push({ cmd, args }),
    });
    assert.equal(resFound.opened, true);
    assert.equal(resFound.reusedExistingWindow, true);
    assert.deepEqual(focusedPaths, [path.resolve(spacedDir)]);
    assert.equal(spawnedWhenFound.length, 0, 'Must NOT spawn explorer.exe when matching Explorer window already exists');

    // 2. Windows: no matching Explorer window -> spawns explorer.exe once
    const spawnedWhenMissing: Array<{ cmd: string; args: string[] }> = [];
    const resMissing = await openInspectionFolderInOS(spacedDir, {
      platform: 'win32',
      focusWindowsExplorer: async () => false,
      spawnDetached: (cmd, args) => spawnedWhenMissing.push({ cmd, args }),
    });
    assert.equal(resMissing.opened, true);
    assert.equal(resMissing.reusedExistingWindow, false);
    assert.deepEqual(spawnedWhenMissing, [{ cmd: 'explorer.exe', args: [path.resolve(spacedDir)] }]);

    // 3. Windows: PowerShell error falls back gracefully to explorer.exe
    const spawnedOnError: Array<{ cmd: string; args: string[] }> = [];
    const resFallback = await openInspectionFolderInOS(spacedDir, {
      platform: 'win32',
      focusWindowsExplorer: async () => {
        throw new Error('PowerShell unavailable');
      },
      spawnDetached: (cmd, args) => spawnedOnError.push({ cmd, args }),
    });
    assert.equal(resFallback.opened, true);
    assert.equal(resFallback.reusedExistingWindow, false);
    assert.deepEqual(spawnedOnError, [{ cmd: 'explorer.exe', args: [path.resolve(spacedDir)] }]);

    // 4. Rapid double-click coalesces concurrent requests into a single check/spawn
    let focusCalls = 0;
    const spawnedConcurrent: Array<{ cmd: string; args: string[] }> = [];
    const [c1, c2] = await Promise.all([
      openInspectionFolderInOS(spacedDir, {
        platform: 'win32',
        focusWindowsExplorer: async () => {
          focusCalls++;
          await new Promise((r) => setTimeout(r, 30));
          return false;
        },
        spawnDetached: (cmd, args) => spawnedConcurrent.push({ cmd, args }),
      }),
      openInspectionFolderInOS(spacedDir, {
        platform: 'win32',
        focusWindowsExplorer: async () => {
          focusCalls++;
          return false;
        },
        spawnDetached: (cmd, args) => spawnedConcurrent.push({ cmd, args }),
      }),
    ]);
    assert.equal(c1.opened, true);
    assert.equal(c2.opened, true);
    assert.equal(focusCalls, 1, 'Concurrent clicks on same folder must coalesce');
    assert.equal(spawnedConcurrent.length, 1, 'Concurrent clicks must not open duplicate Explorer windows');

    // 5. Non-Windows platforms remain unchanged (macOS -> open, Linux -> xdg-open) without invoking PowerShell
    for (const [plat, expectedCmd] of [
      ['darwin', 'open'],
      ['linux', 'xdg-open'],
    ] as const) {
      let psCalled = false;
      const spawned: Array<{ cmd: string; args: string[] }> = [];
      const res = await openInspectionFolderInOS(spacedDir, {
        platform: plat,
        focusWindowsExplorer: async () => {
          psCalled = true;
          return true;
        },
        spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
      });
      assert.equal(res.opened, true);
      assert.equal(psCalled, false, `PowerShell focus check must not run on ${plat}`);
      assert.deepEqual(spawned, [{ cmd: expectedCmd, args: [path.resolve(spacedDir)] }]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
      measureBoundingBoxes: (doc) => {
        const target = doc ?? currentDoc;
        const layers = extractLayers(target.svgString, target.motions, target.lockedLayers);
        return layers.map((l) => ({
          layerId: l.id,
          name: l.name,
          x: 1180,
          y: 880,
          width: 420,
          height: 280,
          outOfBounds: false,
        }));
      },
      captureSnapshotBase64: async () =>
        'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==',
    },
  });

  const broadcasts: Array<Record<string, unknown>> = [];
  const fakeBridge = {
    isConnected: () => true,
    broadcast: (payload: Record<string, unknown>) => {
      broadcasts.push(payload);
    },
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> => {
      return bus.execute(command) as Promise<CommandExecutionResult<T>>;
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-form-tools-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return { server, getDocument: () => currentDoc, broadcasts };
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

test('MCP Integration: 4 pure-math form tools + request_visual_inspection execute cleanly, blend_shapes is removed, and SVG exports cleanly', async () => {
  const { server, getDocument, broadcasts } = createInProcessSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'form-tools-client', version: '1.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const inspectionDir = getInspectionShotsDir();
  let createdInspectionFiles: string[] = [];

  try {
    // Confirm blend_shapes is completely removed and request_visual_inspection is registered
    const listed = await client.listTools();
    const toolNames = new Set(listed.tools.map((t) => t.name));
    assert.equal(toolNames.has('blend_shapes'), false, 'blend_shapes must be completely removed');
    assert.equal(toolNames.has('request_visual_inspection'), true, 'request_visual_inspection must be registered');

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

    // 2. spline_path with smooth taper (startWidth -> endWidth)
    const splineRes = await callToolJson<{ upsertedLayerId?: string; expanded: boolean; tapered: boolean }>(
      client,
      'spline_path',
      {
        points: [
          { x: 2000, y: 600 },
          { x: 2250, y: 420 },
          { x: 2500, y: 650, corner: true },
          { x: 2780, y: 480 },
        ],
        startWidth: 36,
        endWidth: 6,
        expandToFilledShape: true,
        fill: '#22C55E',
        targetLayerId: 'Botanical_Stem',
        targetName: 'Botanical Stem',
      }
    );
    assert.equal(splineRes.ok, true, `spline_path failed: ${splineRes.error}`);
    assert.equal(splineRes.data?.upsertedLayerId, 'Botanical_Stem');
    assert.equal(splineRes.data?.expanded, true);
    assert.equal(splineRes.data?.tapered, true);

    // 3. revolve_profile auto-upserting translucent glass vessel with opt-in crease + baseColor
    const revolveRes = await callToolJson<{
      upsertedLayerId?: string;
      rimRingCount: number;
      gradientIds: { body: string; rim: string; specular: string };
    }>(client, 'revolve_profile', {
      cx: 3400,
      baseY: 2100,
      pitchDeg: 14,
      profile: [
        { y: 0, r: 120 },
        { y: 180, r: 175 },
        { y: 360, r: 90, crease: true },
        { y: 460, r: 72 },
      ],
      material: 'glass',
      baseColor: '#10B981',
      lightSide: 'left',
      targetLayerId: 'Emerald_Glass_Carafe',
      targetName: 'Emerald Glass Carafe',
    });
    assert.equal(revolveRes.ok, true, `revolve_profile failed: ${revolveRes.error}`);
    assert.equal(revolveRes.data?.upsertedLayerId, 'Emerald_Glass_Carafe');
    assert.equal(revolveRes.data?.rimRingCount, 1);

    // 4. extrude_path reading from Flat_Badge_Src non-destructively with directional bevel facets
    const extrudeRes = await callToolJson<{
      upsertedLayerId?: string;
      sideWallCount: number;
      hasBevel: boolean;
      bevelFacetCount: number;
    }>(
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
    assert.ok((extrudeRes.data?.bevelFacetCount ?? 0) >= 4);

    // 5. request_visual_inspection capturing 3 auto-cropped labeled shots to disk without mutating SVG
    const svgBeforeInspection = getDocument().svgString;
    const inspectRes = await callToolJson<{
      count: number;
      folder: string;
      files: string[];
      shots: Array<{ file: string; bannerText: string; mode: string; layerId?: string }>;
      note: string;
    }>(client, 'request_visual_inspection', {
      shots: [
        { label: 'full_overview', mode: 'full' },
        { label: 'badge_closeup', mode: 'layer', layerId: 'Extruded_Badge_3D', paddingPx: 60 },
        { label: 'top_left_crop', mode: 'rect', rect: { x: 200, y: 200, width: 1000, height: 800 } },
      ],
    });
    assert.equal(inspectRes.ok, true, `request_visual_inspection failed: ${inspectRes.error}`);
    assert.equal(inspectRes.data?.count, 3);
    assert.deepEqual(inspectRes.data?.files, [
      '01_full_overview.jpg',
      '02_badge_closeup.jpg',
      '03_top_left_crop.jpg',
    ]);
    createdInspectionFiles = inspectRes.data?.files ?? [];
    assert.equal(inspectRes.data?.shots[0].bannerText, '01 — full_overview (full)');
    assert.equal(inspectRes.data?.shots[1].bannerText, '02 — badge_closeup (Extruded_Badge_3D)');
    assert.match(inspectRes.data?.note || '', /pause/i);
    assert.equal(getDocument().svgString, svgBeforeInspection, 'request_visual_inspection must NOT modify the SVG');

    for (const file of createdInspectionFiles) {
      assert.equal(fs.existsSync(path.join(inspectionDir, file)), true, `Expected ${file} on disk`);
    }
    assert.ok(
      broadcasts.some((b) => b.kind === 'inspection_shots_ready' && b.count === 3),
      'request_visual_inspection must broadcast inspection_shots_ready to Studio UI'
    );

    // Verify non-destructive behavior: source layers still exist intact!
    const doc = getDocument();
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    const layerIds = new Set(layers.map((l) => l.id));
    assert.ok(layerIds.has('Flat_Poster_Src'), 'project_to_quad must be non-destructive by default');
    assert.ok(layerIds.has('Flat_Badge_Src'), 'extrude_path must be non-destructive by default');
    assert.ok(layerIds.has('Wall_Poster_Projected'));
    assert.ok(layerIds.has('Botanical_Stem'));
    assert.ok(layerIds.has('Emerald_Glass_Carafe'));
    assert.ok(layerIds.has('Extruded_Badge_3D'));

    // Verify revolve_profile <defs> were merged cleanly into document <defs> (zero-opacity-mask glass uses specular + fresnel Screen gradients)
    assert.ok(doc.svgString.includes(`id="${revolveRes.data!.gradientIds.specular}"`));
    assert.ok(doc.svgString.includes('_fresnel_grad"'));
    assert.equal(/\bstop-opacity\s*=/i.test(doc.svgString), false, 'Glass carafe must emit ZERO stop-opacity attributes');

    // Verify zero FAILs and zero EPS10_RASTER_RISK warnings in stock audit
    const audit = runStockAudit(doc.svgString, doc.artboard);
    assert.equal(
      audit.hazardCount.fail,
      0,
      `Live document failed stock audit: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
    assert.equal(
      audit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length,
      0,
      'Live document with glass carafe must produce 0 EPS10_RASTER_RISK warnings'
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
    assert.ok(exported.includes(`id="${revolveRes.data!.gradientIds.specular}"`));
    assert.ok(exported.includes('_fresnel_grad"'));
    const exportAudit = runStockAudit(exported, doc.artboard);
    assert.equal(exportAudit.hazardCount.fail, 0, 'Exported SVG must pass stock audit with 0 FAILs');
    assert.equal(exportAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
  } finally {
    // Clean up temporary inspection shots written during integration test
    for (const file of createdInspectionFiles) {
      const p = path.join(inspectionDir, file);
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    await client.close();
    await server.close();
  }
});
