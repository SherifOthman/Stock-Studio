import '../helpers/domEnv';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseAdaptiveRulerStep,
  computeRulerLayout,
} from '../../src/adapters/renderAdapter';
import { runLayoutPrecisionAudit } from '../../src/core/audit/layoutPrecisionAudit';
import { runSeamAudit } from '../../src/core/audit/seamAudit';
import { computeClipAwareElementWorldBBox } from '../../src/core/audit/stockAudit';
import { StudioCommandBus } from '../../src/core/commands/commandBus';
import { extractLayers } from '../../src/core/document/svgEngine';
import { exportCleanSvg } from '../../src/core/export/exportCleanSvg';
import type { LayerBoundingBox, StudioDocument } from '../../src/core/types';

function measureBBoxesFromSvg(svgString: string): LayerBoundingBox[] {
  const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  const layers = extractLayers(svgString, {}, {});
  const out: LayerBoundingBox[] = [];
  for (const l of layers) {
    const el = svg.querySelector(`[id="${l.id}"]`);
    if (!el) continue;
    const box = computeClipAwareElementWorldBBox(svg, el);
    if (!box) continue;
    out.push({
      layerId: l.id,
      name: l.name,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      outOfBounds: false,
    });
  }
  return out;
}

// =========================================================================
// Pillar 1: Coordinate Rulers & BBox Overlay Layout Math
// =========================================================================

test('Pillar 1: computeRulerLayout expands outward with zero artwork occlusion and chat-legible typography (14-16px)', () => {
  // Full 4K artboard preview (artwork >= 1500px)
  const full4k = computeRulerLayout({
    artworkWidth: 1600,
    artworkHeight: 900,
    viewX: 0,
    viewY: 0,
    viewWidth: 5334,
    viewHeight: 3000,
    bannerH: 40,
    showRulers: true,
  });
  assert.equal(full4k.topRulerH, 34);
  assert.equal(full4k.leftRulerW, 76, 'Coordinates >= 1000 must use roomier 76px left gutter');
  assert.equal(full4k.totalWidth, 1600 + 76);
  assert.equal(full4k.totalHeight, 900 + 40 + 34);
  assert.equal(full4k.artworkOffsetX, 76);
  assert.equal(full4k.artworkOffsetY, 74);
  assert.equal(full4k.rulerFontPx, 16);
  assert.equal(full4k.bboxFontPx, 13);
  assert.ok([500, 1000, 2000].includes(full4k.majorStepX), `Expected clean 1-2-5 step, got ${full4k.majorStepX}`);

  // Mid-size crop (1200px wide, coords < 1000)
  const midCrop = computeRulerLayout({
    artworkWidth: 1200,
    artworkHeight: 800,
    viewX: 120,
    viewY: 80,
    viewWidth: 400,
    viewHeight: 266,
    bannerH: 36,
    showRulers: true,
  });
  assert.equal(midCrop.topRulerH, 34);
  assert.equal(midCrop.leftRulerW, 68, 'Coordinates < 1000 must use 68px left gutter');
  assert.equal(midCrop.rulerFontPx, 15);
  assert.equal(midCrop.bboxFontPx, 13);

  // Compact snapshot (< 1200px wide)
  const smallCrop = computeRulerLayout({
    artworkWidth: 800,
    artworkHeight: 600,
    viewX: 100,
    viewY: 100,
    viewWidth: 200,
    viewHeight: 150,
    bannerH: 0,
    showRulers: true,
  });
  assert.equal(smallCrop.rulerFontPx, 14);
  assert.equal(smallCrop.totalWidth, 800 + 68);
  assert.equal(smallCrop.totalHeight, 600 + 34);

  // Disabled rulers add 0 gutter
  const noRulers = computeRulerLayout({
    artworkWidth: 1200,
    artworkHeight: 675,
    viewX: 0,
    viewY: 0,
    viewWidth: 1920,
    viewHeight: 1080,
    bannerH: 0,
    showRulers: false,
  });
  assert.equal(noRulers.topRulerH, 0);
  assert.equal(noRulers.leftRulerW, 0);
  assert.equal(noRulers.totalWidth, 1200);
  assert.equal(noRulers.totalHeight, 675);

  // Adaptive tick step picks clean 1-2-5 intervals
  assert.equal(chooseAdaptiveRulerStep(100, 800, 84), 20);
  assert.equal(chooseAdaptiveRulerStep(5334, 1600, 84), 1000);
});

// =========================================================================
// Pillar 2: Rounded Corner Bleed, Direct Primitives, Clip-Awareness & Zero Miter Regression
// =========================================================================

test('Pillar 2 (Refinements #2 & #3): ROUNDED_CORNER_BLEED catches sharp children in BOTH single-<g> primitives and sub-layers, respects clip-path, and causes 0 false MITER_STEP_MISMATCH', () => {
  // Case A: Single <g> container with direct sibling primitives (rounded card rect + sharp top banner rect)
  const singleGroupCardSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1200" height="800" fill="#F8FAFC" />
      </g>
      <g id="Promo_Card">
        <rect x="200" y="120" width="500" height="360" rx="40" ry="40" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2" />
        <rect x="200" y="120" width="500" height="90" fill="#2563EB" />
      </g>
    </svg>
  `;
  const layersA = extractLayers(singleGroupCardSvg, {}, {});
  const bboxesA = measureBBoxesFromSvg(singleGroupCardSvg);
  const precA = runLayoutPrecisionAudit(singleGroupCardSvg, { width: 1200, height: 800 }, layersA, bboxesA);
  const cornerBleedsA = precA.defects.filter((d) => d.type === 'ROUNDED_CORNER_BLEED');
  assert.ok(
    cornerBleedsA.length >= 1,
    `Expected ROUNDED_CORNER_BLEED on direct child primitive inside single <g>, got: ${JSON.stringify(precA.defects)}`
  );

  // Refinement #3 regression check: rounded card must emit 0 false MITER_STEP_MISMATCH defects in seamAudit!
  const seamA = runSeamAudit(singleGroupCardSvg, { width: 1200, height: 800 }, layersA, bboxesA);
  const falseMitersA = seamA.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH');
  assert.equal(
    falseMitersA.length,
    0,
    `Rounded card must produce 0 false MITER_STEP_MISMATCH defects, got: ${JSON.stringify(falseMitersA)}`
  );

  // Case B: Managed child sub-layer inside SVG `A` arc rounded card
  const arcCardSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1200" height="800" fill="#F8FAFC" />
      </g>
      <g id="Arc_Card">
        <path d="M 240 120 L 660 120 A 40 40 0 0 1 700 160 L 700 440 A 40 40 0 0 1 660 480 L 240 480 A 40 40 0 0 1 200 440 L 200 160 A 40 40 0 0 1 240 120 Z" fill="#FFFFFF" />
        <g id="Arc_Card_Header">
          <rect x="200" y="120" width="500" height="80" fill="#0EA5E9" />
        </g>
      </g>
    </svg>
  `;
  const layersB = extractLayers(arcCardSvg, {}, {});
  const bboxesB = measureBBoxesFromSvg(arcCardSvg);
  const precB = runLayoutPrecisionAudit(arcCardSvg, { width: 1200, height: 800 }, layersB, bboxesB);
  assert.ok(
    precB.defects.some((d) => d.type === 'ROUNDED_CORNER_BLEED' && d.layerId === 'Arc_Card_Header'),
    `Expected ROUNDED_CORNER_BLEED on managed sub-layer inside SVG A-arc card, got: ${JSON.stringify(precB.defects)}`
  );

  // Case C: Properly clipped sharp header inside rounded card must yield 0 bleed/overflow AND 0 CONTAINMENT_VIOLATION
  const clippedCardSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <defs>
        <clipPath id="promo_clip">
          <rect x="200" y="120" width="500" height="360" rx="40" ry="40" />
        </clipPath>
      </defs>
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1200" height="800" fill="#F8FAFC" />
      </g>
      <g id="Promo_Card">
        <rect x="200" y="120" width="500" height="360" rx="40" ry="40" fill="#FFFFFF" />
        <g id="Promo_Card_Header" data-vm-inside="Promo_Card" clip-path="url(#promo_clip)">
          <rect x="200" y="120" width="500" height="90" fill="#2563EB" />
        </g>
      </g>
    </svg>
  `;
  const layersC = extractLayers(clippedCardSvg, {}, {});
  const bboxesC = measureBBoxesFromSvg(clippedCardSvg);
  const precC = runLayoutPrecisionAudit(clippedCardSvg, { width: 1200, height: 800 }, layersC, bboxesC);
  const seamC = runSeamAudit(clippedCardSvg, { width: 1200, height: 800 }, layersC, bboxesC);
  assert.equal(
    precC.defects.filter((d) => d.type === 'ROUNDED_CORNER_BLEED' || d.type === 'CONTAINMENT_OVERFLOW').length,
    0,
    `Clipped header must produce 0 corner-bleed/overflow defects, got: ${JSON.stringify(precC.defects)}`
  );
  assert.equal(
    seamC.defects.filter((d) => d.type === 'CONTAINMENT_VIOLATION').length,
    0,
    `Clipped header must produce 0 seam CONTAINMENT_VIOLATION defects, got: ${JSON.stringify(seamC.defects)}`
  );
});

// =========================================================================
// Pillar 2: Flush Edge Underflow (Tagged & Untagged) + False-Positive Guards
// =========================================================================

test('Pillar 2: FLUSH_EDGE_UNDERFLOW detects tagged & untagged 2-flush-edge sliver gaps while ignoring symmetric padding & rotated shapes', () => {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900">
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1600" height="900" fill="#0F172A" />
      </g>
      <!-- Untagged sliver gap: flush on top & left, 8px short on right -->
      <g id="Banner_Card">
        <rect x="100" y="100" width="400" height="240" fill="#FFFFFF" />
        <rect x="100" y="100" width="392" height="70" fill="#3B82F6" />
      </g>
      <!-- Explicitly tagged data-vm-flush="right" stopping 12px short -->
      <g id="Tagged_Card">
        <rect x="600" y="100" width="400" height="240" fill="#FFFFFF" />
        <g id="Tagged_Ribbon" data-vm-flush="right">
          <rect x="650" y="140" width="338" height="40" fill="#10B981" />
        </g>
      </g>
      <!-- Intentional symmetric 20px inset padding: MUST NOT trigger underflow -->
      <g id="Padded_Card">
        <rect x="100" y="420" width="400" height="240" fill="#FFFFFF" />
        <rect x="120" y="440" width="360" height="200" fill="#E2E8F0" />
      </g>
      <!-- Rotated badge inside card: MUST NOT trigger flush underflow -->
      <g id="Rotated_Card">
        <rect x="600" y="420" width="400" height="240" fill="#FFFFFF" />
        <g id="Rotated_Stripe" transform="rotate(20 800 540)">
          <rect x="610" y="430" width="380" height="60" fill="#F59E0B" />
        </g>
      </g>
    </svg>
  `;
  const layers = extractLayers(svg, {}, {});
  const bboxes = measureBBoxesFromSvg(svg);
  const report = runLayoutPrecisionAudit(svg, { width: 1600, height: 900 }, layers, bboxes, {
    checks: ['flush'],
  });

  const underflows = report.defects.filter((d) => d.type === 'FLUSH_EDGE_UNDERFLOW');
  assert.ok(
    underflows.some((d) => (d.layerId === 'Banner_Card' || d.relatedLayerId === 'Banner_Card') && /right/i.test(d.detail)),
    `Expected untagged right-edge underflow on Banner_Card, got: ${JSON.stringify(underflows)}`
  );
  assert.ok(
    underflows.some((d) => d.layerId === 'Tagged_Ribbon' && /right/i.test(d.detail)),
    `Expected tagged right-edge underflow on Tagged_Ribbon, got: ${JSON.stringify(underflows)}`
  );
  assert.equal(
    underflows.some((d) => d.layerId === 'Padded_Card' || d.relatedLayerId === 'Padded_Card'),
    false,
    `Symmetric 20px inset padding must NOT trigger underflow, got: ${JSON.stringify(underflows)}`
  );
  assert.equal(
    underflows.some((d) => d.layerId === 'Rotated_Card' || d.relatedLayerId === 'Rotated_Card' || d.layerId === 'Rotated_Stripe'),
    false,
    `Rotated child must NOT trigger flush underflow, got: ${JSON.stringify(underflows)}`
  );
});

// =========================================================================
// Pillar 2: Center Alignment Drift & Grid Alignment Drift
// =========================================================================

test('Pillar 2: CENTER_ALIGNMENT_DRIFT and GRID_ALIGNMENT_DRIFT detect subtle drift while exempting organic/lighting layers', () => {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900">
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1600" height="900" fill="#F8FAFC" />
      </g>
      <!-- Circle badge (center 300, 220) with inner direct rect drifted +10px X, -6px Y -->
      <g id="Icon_Badge">
        <circle cx="300" cy="220" r="100" fill="#1D4ED8" />
        <rect x="260" y="164" width="100" height="100" fill="#FFFFFF" />
      </g>
      <!-- Organic tree layer: MUST be skipped by auto center drift -->
      <g id="Organic_Tree">
        <circle cx="700" cy="220" r="100" fill="#15803D" />
        <circle cx="712" cy="212" r="55" fill="#22C55E" />
      </g>
      <!-- 3-card horizontal row: Card_2 drifted +10px Y and uneven horizontal gap -->
      <g id="Card_1" data-vm-grid="pricing_row">
        <rect x="100" y="480" width="260" height="220" rx="16" fill="#FFFFFF" />
      </g>
      <g id="Card_2" data-vm-grid="pricing_row">
        <rect x="420" y="490" width="260" height="220" rx="16" fill="#FFFFFF" />
      </g>
      <g id="Card_3" data-vm-grid="pricing_row">
        <rect x="760" y="480" width="260" height="220" rx="16" fill="#FFFFFF" />
      </g>
    </svg>
  `;
  const layers = extractLayers(svg, {}, {});
  const bboxes = measureBBoxesFromSvg(svg);
  const report = runLayoutPrecisionAudit(svg, { width: 1600, height: 900 }, layers, bboxes, {
    checks: ['alignment'],
  });

  const centerDrift = report.defects.find(
    (d) => d.type === 'CENTER_ALIGNMENT_DRIFT' && (d.layerId === 'Icon_Badge' || d.relatedLayerId === 'Icon_Badge')
  );
  assert.ok(centerDrift, `Expected CENTER_ALIGNMENT_DRIFT on Icon_Badge, got: ${JSON.stringify(report.defects)}`);
  assert.equal(
    report.defects.some((d) => d.relatedLayerId === 'Organic_Tree' || d.layerId === 'Organic_Tree'),
    false,
    'Organic layer must not produce false center-drift defect'
  );

  const gridDefects = report.defects.filter((d) => d.type === 'GRID_ALIGNMENT_DRIFT');
  assert.ok(
    gridDefects.length >= 1,
    `Expected GRID_ALIGNMENT_DRIFT on pricing_row cards, got: ${JSON.stringify(report.defects)}`
  );
});

// =========================================================================
// Pillar 2: Opt-in Bilateral Asymmetry + Refinement #5 explicit axisCoord
// =========================================================================

test('Pillar 2 (Refinement #5): BILATERAL_ASYMMETRY is strictly opt-in and supports explicit axisCoord for one-sided protrusions', () => {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <g id="BG_Backdrop" data-vm-role="backdrop">
        <rect x="0" y="0" width="1200" height="800" fill="#FFFFFF" />
      </g>
      <!-- Untagged asymmetric object: MUST NOT trigger BILATERAL_ASYMMETRY -->
      <g id="Asymmetric_Flag">
        <rect x="100" y="100" width="20" height="240" fill="#334155" />
        <polygon points="120,100 280,140 120,180" fill="#EF4444" />
      </g>
      <!-- Tagged symmetric emblem with right wing shifted +14px outward -->
      <g id="Emblem_Wings" data-vm-symmetric="x">
        <polygon points="600,200 480,260 510,360 600,320" fill="#2563EB" />
        <polygon points="600,200 734,260 704,360 600,320" fill="#2563EB" />
      </g>
      <!-- Icon centered on X=900 with a one-sided protrusion on the right -->
      <g id="Badge_Protrusion">
        <circle cx="900" cy="300" r="80" fill="#0F172A" />
        <rect x="975" y="280" width="25" height="40" fill="#0F172A" />
      </g>
    </svg>
  `;
  const layers = extractLayers(svg, {}, {});
  const bboxes = measureBBoxesFromSvg(svg);

  // Default run: catches tagged Emblem_Wings, ignores untagged Asymmetric_Flag & Badge_Protrusion
  const report1 = runLayoutPrecisionAudit(svg, { width: 1200, height: 800 }, layers, bboxes, {
    checks: ['symmetry'],
  });
  assert.ok(
    report1.defects.some((d) => d.type === 'BILATERAL_ASYMMETRY' && d.layerId === 'Emblem_Wings'),
    `Expected BILATERAL_ASYMMETRY on tagged Emblem_Wings, got: ${JSON.stringify(report1.defects)}`
  );
  assert.equal(
    report1.defects.some((d) => d.layerId === 'Asymmetric_Flag' || d.layerId === 'Badge_Protrusion'),
    false,
    'Untagged layers must never fire BILATERAL_ASYMMETRY automatically'
  );

  // Explicit symmetryLayerIds + explicit axisCoord=900 catches the one-sided protrusion cleanly
  const report2 = runLayoutPrecisionAudit(svg, { width: 1200, height: 800 }, layers, bboxes, {
    checks: ['symmetry'],
    symmetryLayerIds: ['Badge_Protrusion'],
    symmetryAxis: 'x',
    axisCoord: 900,
  });
  const protrusionDefect = report2.defects.find(
    (d) => d.type === 'BILATERAL_ASYMMETRY' && d.layerId === 'Badge_Protrusion'
  );
  assert.ok(
    protrusionDefect,
    `Expected BILATERAL_ASYMMETRY on Badge_Protrusion with axisCoord=900, got: ${JSON.stringify(report2.defects)}`
  );
  assert.ok(
    protrusionDefect?.detail.includes('900') || (protrusionDefect?.deltas.asymmetryPx ?? 0) > 10,
    `Expected asymmetry details referencing axis 900, got: ${JSON.stringify(protrusionDefect)}`
  );
});

// =========================================================================
// Export Hygiene & audit_seams Hook Integration
// =========================================================================

test('exportCleanSvg strips all data-vm-* layout constraint attributes and audit_seams respects includeLayoutPrecision flag', async () => {
  const taggedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
    <g id="BG_Backdrop" data-vm-role="backdrop">
      <rect x="0" y="0" width="1000" height="600" fill="#F8FAFC" />
    </g>
    <g id="Hero_Card" data-vm-symmetric="x" data-vm-grid="cards">
      <rect x="200" y="100" width="400" height="300" rx="30" fill="#FFFFFF" />
      <g id="Hero_Header" data-vm-inside="Hero_Card" data-vm-flush="top">
        <rect x="200" y="100" width="400" height="70" fill="#2563EB" />
      </g>
    </g>
  </svg>`;

  const clean = exportCleanSvg(taggedSvg, {
    backgroundMode: 'solid',
    backgroundColor: '#F8FAFC',
  });
  assert.equal(clean.includes('data-vm-inside'), false, 'exportCleanSvg must strip data-vm-inside');
  assert.equal(clean.includes('data-vm-flush'), false, 'exportCleanSvg must strip data-vm-flush');
  assert.equal(clean.includes('data-vm-symmetric'), false, 'exportCleanSvg must strip data-vm-symmetric');
  assert.equal(clean.includes('data-vm-grid'), false, 'exportCleanSvg must strip data-vm-grid');

  // Verify StudioCommandBus audit_seams hook: omitted by default, attached when includeLayoutPrecision=true
  let doc: StudioDocument = {
    id: 'test_hook_doc',
    name: 'Hook Test',
    artboard: {
      preset: '1080p',
      width: 1000,
      height: 600,
      backgroundMode: 'solid',
      backgroundColor: '#F8FAFC',
    },
    svgString: taggedSvg,
    motions: {},
    lockedLayers: {},
    updatedAt: Date.now(),
  };

  const bus = new StudioCommandBus({
    getDocument: () => doc,
    getMode: () => 'vector',
    commitDocument: (next) => {
      doc = next;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({ undone: false, historyRemaining: 0, documentName: doc.name, layerCount: 0 }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: () => measureBBoxesFromSvg(doc.svgString),
      captureSnapshotBase64: async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    },
  });

  const resDefault = await bus.execute({ type: 'audit_seams' });
  const defaultData = resDefault.data as { layoutPrecision?: unknown } | undefined;
  assert.equal(resDefault.ok, true);
  assert.equal(defaultData?.layoutPrecision, undefined, 'layoutPrecision must be omitted by default');

  const resWithPrecision = await bus.execute({ type: 'audit_seams', includeLayoutPrecision: true });
  const precisionData = resWithPrecision.data as
    | { layoutPrecision?: { defectCount: number; defects: Array<{ type: string }> } }
    | undefined;
  assert.equal(resWithPrecision.ok, true);
  assert.ok(precisionData?.layoutPrecision, 'layoutPrecision must be attached when includeLayoutPrecision=true');
  assert.ok(
    precisionData!.layoutPrecision!.defects.some((d) => d.type === 'ROUNDED_CORNER_BLEED'),
    'Attached layoutPrecision must detect ROUNDED_CORNER_BLEED'
  );
});
