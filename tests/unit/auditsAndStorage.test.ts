import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/domEnv';
import {
  computeClipAwareElementWorldBBox,
  computeSpatialDiagnostics,
  flattenSvgForIllustrator,
  isPatternSvgDocument,
  runStockAudit,
} from '../../src/core/audit/stockAudit';
import { runSeamAudit } from '../../src/core/audit/seamAudit';
import { createBlankStudioSvg, extractLayers, upsertLayerSvg } from '../../src/core/document/svgEngine';
import { projectGallery } from '../../src/core/storage/projectGallery';
import { IndexedDBStorageAdapter } from '../../src/adapters/storageAdapter';
import { triggerBlobDownload } from '../../src/adapters/renderAdapter';
import { isDocumentEmpty } from '../../src/lib/utils';
import type { LayerBoundingBox, StudioDocument } from '../../src/core/types';

const ARTBOARD = {
  preset: '16:9-4k' as const,
  width: 2000,
  height: 1200,
  backgroundColor: '#FFFFFF',
  backgroundMode: 'solid' as const,
};

function makeDoc(id: string, name: string, svgString?: string): StudioDocument {
  return {
    id,
    name,
    artboard: ARTBOARD,
    svgString: svgString ?? createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };
}

// =========================================================================
// 1. Commercial Stock Audit Rules (All Hard FAIL & Engineering WARN Rules)
// =========================================================================

test('stockAudit: catches hard FAILs (<image>, <text>, <filter>, open filled path) and auto-flattens filters', () => {
  let svg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  svg = upsertLayerSvg(svg, {
    id: 'Bad_Elements',
    defsSvg: '<filter id="blur1"><feGaussianBlur stdDeviation="8" /></filter>',
    innerSvg: [
      '<image href="data:image/png;base64,AA==" x="10" y="10" width="100" height="100" />',
      '<text x="50" y="50" fill="#000000">Live Font</text>',
      '<rect x="200" y="200" width="100" height="100" fill="#3B82F6" filter="url(#blur1)" />',
      '<path d="M 100 100 L 200 100 L 200 200" fill="#EF4444" />',
    ].join(''),
  }).svgString;

  const report = runStockAudit(svg, ARTBOARD, []);
  assert.equal(report.status, 'FAIL');
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has('EMBEDDED_RASTER_IMAGE'));
  assert.ok(codes.has('LIVE_TEXT_ELEMENT'));
  assert.ok(codes.has('SVG_FILTER_EFFECT'));
  assert.ok(codes.has('OPEN_FILLED_PATH'));

  // Flatten removes filter cleanly
  const flattened = flattenSvgForIllustrator(svg, '#FFFFFF', { removeFilters: true });
  assert.ok(!flattened.svgString.includes('<filter'));
  assert.ok(!flattened.svgString.includes('filter="url(#blur1)"'));
});

test('stockAudit: detects BLEND_MODE_ISOLATED_CONTEXT, RADIAL_GRADIENT_FOCAL_OFFSET, GRADIENT_STROKE_ON_PATH, GIANT_BLEND_OVERLAY, DUPLICATE_NESTED_BLEND_MODE, and EPS10_RASTER_RISK', () => {
  let svg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  svg = upsertLayerSvg(svg, {
    id: 'Engineering_Violations',
    defsSvg: [
      '<clipPath id="c_iso"><rect x="0" y="0" width="500" height="500" /></clipPath>',
      '<radialGradient id="bad_radial" cx="50%" cy="50%" r="50%" fx="30%" fy="20%"><stop offset="0%" stop-color="#FFF"/><stop offset="100%" stop-color="#000"/></radialGradient>',
      '<linearGradient id="g_alpha"><stop offset="0%" stop-color="#F59E0B" stop-opacity="0.4"/><stop offset="100%" stop-color="#000000"/></linearGradient>',
      '<linearGradient id="g_solid"><stop offset="0%" stop-color="#F59E0B"/><stop offset="100%" stop-color="#000000"/></linearGradient>',
    ].join(''),
    innerSvg: [
      // 1) BLEND_MODE_ISOLATED_CONTEXT: screen inside <g clip-path>
      '<g clip-path="url(#c_iso)"><circle id="Lantern_Glow_Screen" cx="250" cy="250" r="100" fill="url(#g_solid)" style="mix-blend-mode: screen" /></g>',
      // 2) GRADIENT_STROKE_ON_PATH
      '<path d="M 100 600 L 400 600" fill="none" stroke="url(#g_solid)" stroke-width="8" />',
      // 3) GIANT_BLEND_OVERLAY (>25% artboard area)
      '<rect id="Sky_Haze_Screen" x="0" y="0" width="2000" height="1200" fill="url(#g_solid)" style="mix-blend-mode: screen" />',
      // 4) DUPLICATE_NESTED_BLEND_MODE
      '<g id="Dup_Multiply" style="mix-blend-mode: multiply"><rect x="600" y="600" width="100" height="100" fill="#CCCCCC" style="mix-blend-mode: multiply" /></g>',
      // 5) EPS10_RASTER_RISK (stop-opacity < 1 + radial focal offset)
      '<circle cx="900" cy="300" r="80" fill="url(#g_alpha)" />',
      '<circle cx="1100" cy="300" r="80" fill="url(#bad_radial)" />',
    ].join(''),
  }).svgString;

  const report = runStockAudit(svg, ARTBOARD, []);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has('BLEND_MODE_ISOLATED_CONTEXT'), 'Must flag screen inside <g clip-path>');
  assert.ok(codes.has('RADIAL_GRADIENT_FOCAL_OFFSET'), 'Must flag fx/fy offset on radialGradient');
  assert.ok(codes.has('GRADIENT_STROKE_ON_PATH'), 'Must flag stroke="url(#...)"');
  assert.ok(codes.has('GIANT_BLEND_OVERLAY'), 'Must flag >25% artboard blend overlay');
  assert.ok(codes.has('DUPLICATE_NESTED_BLEND_MODE'), 'Must flag nested duplicate mix-blend-mode');
  assert.ok(codes.has('EPS10_RASTER_RISK'), 'Must flag stop-opacity < 1');
});

test('stockAudit: 100% opaque Pro Microstock artwork passes with 0 FAIL & 0 WARN, while opacity/blend-mode/rgba/mask/stop-opacity trigger FAIL blockers', () => {
  // 1) Clean 100% opaque zero-clipPath artwork with pre-blended radial glow + pre-blended shadow
  let cleanSvg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  cleanSvg = upsertLayerSvg(cleanSvg, {
    id: 'Hero_Lamp',
    defsSvg: [
      '<radialGradient id="lamp_glow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#FDE047"/><stop offset="100%" stop-color="#0F172A"/></radialGradient>',
      '<linearGradient id="lamp_shadow"><stop offset="0%" stop-color="#64748B"/><stop offset="100%" stop-color="#CBD5E1"/></linearGradient>',
    ].join(''),
    innerSvg: [
      '<path d="M 850 700 L 1150 700 L 1120 760 L 880 760 Z" fill="#1E293B" />',
      '<ellipse id="Lamp_Shadow" cx="1000" cy="765" rx="180" ry="30" fill="url(#lamp_shadow)" />',
      '<circle id="Lamp_Halo" cx="1000" cy="520" r="140" fill="url(#lamp_glow)" />',
      '<rect x="960" y="480" width="80" height="80" fill="#E2E8F0" />',
    ].join(''),
  }).svgString;

  const cleanReport = runStockAudit(cleanSvg, ARTBOARD, []);
  const actionable = cleanReport.issues.filter((i) => i.severity === 'FAIL' || i.severity === 'WARN');
  assert.equal(
    actionable.length,
    0,
    `Clean 100% opaque SVG should have 0 FAIL/WARN, got: ${actionable.map((i) => `${i.code}: ${i.message}`).join(' | ')}`
  );
  assert.equal(cleanReport.status, 'PASS');

  // 2) Legacy transparency / blend modes / rgba / stop-opacity / mask / <clipPath> MUST all return blocking FAIL
  let unsafeSvg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  unsafeSvg = upsertLayerSvg(unsafeSvg, {
    id: 'Legacy_Unsafe',
    defsSvg: [
      '<clipPath id="cp_banned"><rect x="0" y="0" width="200" height="200" /></clipPath>',
      '<mask id="m_fade"><rect x="0" y="0" width="200" height="200" fill="#FFFFFF" /></mask>',
      '<linearGradient id="g_transp"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.5"/><stop offset="100%" stop-color="#000000" stop-opacity="0"/></linearGradient>',
    ].join(''),
    innerSvg: [
      '<ellipse id="Shadow_Multiply" cx="500" cy="500" rx="120" ry="25" fill="#1E293B" style="mix-blend-mode: multiply" />',
      '<circle id="Halo_Screen" cx="800" cy="500" r="100" fill="#FDE047" style="mix-blend-mode: screen" />',
      '<rect x="100" y="100" width="80" height="80" fill="#FFFFFF" opacity="0.22" />',
      '<rect x="200" y="100" width="80" height="80" fill="rgba(255,255,255,0.4)" />',
      '<rect x="300" y="100" width="80" height="80" fill="url(#g_transp)" mask="url(#m_fade)" />',
      '<rect x="400" y="100" width="80" height="80" fill="#2563EB" clip-path="url(#cp_banned)" />',
    ].join(''),
  }).svgString;

  const unsafeReport = runStockAudit(unsafeSvg, ARTBOARD, []);
  assert.equal(unsafeReport.status, 'FAIL');
  const failCodes = new Set(unsafeReport.issues.filter((i) => i.severity === 'FAIL').map((i) => i.code));
  assert.ok(failCodes.has('BLEND_MODE_EFFECT'), 'screen/multiply blend modes must be blocking FAIL');
  assert.ok(failCodes.has('SEMI_TRANSPARENT_OPACITY'), 'opacity < 1 and rgba() must be blocking FAIL');
  assert.ok(failCodes.has('EPS10_RASTER_RISK'), 'stop-opacity < 1 and <mask> must be blocking FAIL');
  assert.ok(failCodes.has('CLIP_OR_MASK_COMPLEXITY'), '<clipPath> and clip-path must be blocking FAIL under strict EPS-10');
});

test('stockAudit & seamAudit: spatial diagnostics, pattern document detection, and seam containment check', () => {
  const patSvg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height, '#FFFFFF', { isPattern: true });
  assert.equal(isPatternSvgDocument(patSvg, 'Random Name'), true);
  assert.equal(isPatternSvgDocument(createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height), 'Floral Seamless Pattern'), true);
  assert.equal(isPatternSvgDocument(createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height), 'Sunset Villa'), false);

  let svg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  svg = upsertLayerSvg(svg, { id: 'Shelf', innerSvg: '<rect x="200" y="400" width="400" height="40" fill="#78350F" />' }).svgString;
  svg = upsertLayerSvg(svg, { id: 'Offscreen_Box', innerSvg: '<rect x="-150" y="100" width="200" height="200" fill="#2563EB" />' }).svgString;

  const layers = extractLayers(svg, {}, {});
  const boxes: LayerBoundingBox[] = [
    { layerId: 'Shelf', name: 'Shelf', x: 200, y: 400, width: 400, height: 40, outOfBounds: false },
    { layerId: 'Offscreen_Box', name: 'Offscreen Box', x: -150, y: 100, width: 200, height: 200, outOfBounds: true },
  ];
  const spatial = computeSpatialDiagnostics(layers, boxes, ARTBOARD);
  assert.ok(spatial.outOfBounds.includes('Offscreen_Box'));

  const seamReport = runSeamAudit(svg, ARTBOARD, layers, boxes);
  assert.ok(seamReport && typeof seamReport.summary === 'string');
});

// =========================================================================
// 2. Storage Adapter, Project Gallery, isDocumentEmpty & triggerBlobDownload
// =========================================================================

test('storageAdapter & projectGallery: CRUD, duplicate naming, backup JSON round-trip, corrupted localStorage recovery, and isDocumentEmpty', async () => {
  // isDocumentEmpty
  const blankDoc = makeDoc('doc_blank', 'Blank');
  assert.equal(isDocumentEmpty(blankDoc), true);

  const drawnSvg = upsertLayerSvg(blankDoc.svgString, {
    id: 'Art_1',
    innerSvg: '<circle cx="400" cy="400" r="60" fill="#10B981" />',
  }).svgString;
  const drawnDoc = makeDoc('doc_drawn', 'Sunset Villa', drawnSvg);
  assert.equal(isDocumentEmpty(drawnDoc), false);

  // IndexedDBStorageAdapter (in-memory fallback in Node)
  const storage = new IndexedDBStorageAdapter();
  await storage.saveProject(drawnDoc);
  await storage.saveAsset({
    id: 'asset_1',
    name: 'Star',
    svg: '<polygon points="50,0 60,40 100,50 60,60 50,100 40,60 0,50 40,40" fill="#F59E0B" />',
    width: 100,
    height: 100,
    tags: ['star', 'icon'],
    source: 'user',
    createdAt: Date.now(),
  });

  const backupJson = await storage.exportBackupJson();
  const storage2 = new IndexedDBStorageAdapter();
  const imported = await storage2.importBackupJson(backupJson);
  assert.equal(imported.projectsImported, 1);
  assert.equal(imported.assetsImported, 1);
  assert.equal((await storage2.loadProject('doc_drawn'))?.name, 'Sunset Villa');

  // Malformed backup entries skipped; invalid JSON throws cleanly
  const partial = await storage2.importBackupJson(
    JSON.stringify({ projects: [{ bad: true }, drawnDoc], assets: [null] })
  );
  assert.equal(partial.projectsImported, 1);
  assert.equal(partial.assetsImported, 0);
  await assert.rejects(() => storage2.importBackupJson('{invalid json'));

  // projectGallery duplicate & corrupted localStorage recovery
  await projectGallery.saveProject(drawnDoc);
  const copy1 = await projectGallery.duplicateProject(drawnDoc.id);
  assert.ok(copy1 && copy1.name === 'Sunset Villa (Copy)');
  const copy2 = await projectGallery.duplicateProject(copy1.id);
  assert.ok(copy2 && copy2.name === 'Sunset Villa (Copy) 2');

  window.localStorage.setItem('vm_studio_open_tab_ids_v1', '{not valid json');
  const recovered = projectGallery.loadOpenTabSession();
  assert.equal(recovered.tabIds, null);

  projectGallery.saveOpenTabSession([drawnDoc.id, copy1.id], copy1.id);
  const loaded = projectGallery.loadOpenTabSession();
  assert.deepEqual(loaded.tabIds, [drawnDoc.id, copy1.id]);
  assert.equal(loaded.activeTabId, copy1.id);

  // Cleanup memory cache entries
  await projectGallery.deleteProject(drawnDoc.id);
  await projectGallery.deleteProject(copy1.id);
  await projectGallery.deleteProject(copy2.id);
});

test('renderAdapter.triggerBlobDownload: File System Access API success, AbortError cancel, stale handle retry (NotFoundError/TypeError), and anchor fallback', async () => {
  const win = window as unknown as Record<string, unknown>;
  const origPicker = win.showSaveFilePicker;
  const origCreateElement = document.createElement.bind(document);

  try {
    // 1) Happy path with showSaveFilePicker
    let writtenBlob: Blob | null = null;
    let closed = false;
    win.showSaveFilePicker = async (opts: { suggestedName?: string }) => ({
      name: opts.suggestedName || 'out.svg',
      createWritable: async () => ({
        write: async (b: Blob) => {
          writtenBlob = b;
        },
        close: async () => {
          closed = true;
        },
      }),
    });

    const blob = new Blob(['<svg/>'], { type: 'image/svg+xml' });
    const res1 = await triggerBlobDownload(blob, 'hero.svg');
    assert.deepEqual(res1, { saved: true, filename: 'hero.svg' });
    assert.ok(writtenBlob !== null);
    assert.equal(Boolean(closed), true);

    // 2) User cancels save dialog (AbortError) -> must NOT fall back to <a download>!
    let anchorClicked = false;
    document.createElement = ((tag: string) => {
      const el = origCreateElement(tag);
      if (tag.toLowerCase() === 'a') {
        el.click = () => {
          anchorClicked = true;
        };
      }
      return el;
    }) as typeof document.createElement;

    win.showSaveFilePicker = async () => {
      const err = new Error('User cancelled');
      err.name = 'AbortError';
      throw err;
    };
    const resCancel = await triggerBlobDownload(blob, 'cancel.svg');
    assert.deepEqual(resCancel, { saved: false, cancelled: true, filename: 'cancel.svg' });
    assert.equal(anchorClicked, false, 'Cancelled save dialog must NOT trigger fallback <a download>');

    // 3) Stale cached handle throws NotFoundError on first call with startIn -> retries without startIn and succeeds!
    let pickCalls = 0;
    win.showSaveFilePicker = async (opts: { startIn?: unknown }) => {
      pickCalls += 1;
      if (opts.startIn) {
        const err = new Error('Saved folder no longer exists');
        err.name = 'NotFoundError';
        throw err;
      }
      return {
        name: 'recovered.svg',
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
        }),
      };
    };
    const resRetry = await triggerBlobDownload(blob, 'recovered.svg');
    assert.equal(resRetry.saved, true);
    assert.equal(anchorClicked, false, 'Stale startIn NotFoundError should retry picker without startIn instead of bypassing dialog');
    assert.equal(pickCalls, 2, 'Expected 2 picker attempts (initial with stale startIn + retry without startIn)');

    // 4) Cross-origin iframe SecurityError -> cleanly falls back to <a download>
    win.showSaveFilePicker = async () => {
      const err = new Error('Cross-origin subframe');
      err.name = 'SecurityError';
      throw err;
    };
    const resFallback = await triggerBlobDownload(blob, 'fallback.svg');
    assert.deepEqual(resFallback, { saved: true, filename: 'fallback.svg' });
    assert.equal(anchorClicked, true);
  } finally {
    win.showSaveFilePicker = origPicker;
    document.createElement = origCreateElement;
  }
});

test('stockAudit & seamAudit: exact F.6.5 elliptical arc bounds avoid false OOB on interior flavor wheel wedges while catching genuine arc bulges', () => {
  const artboard4k = {
    preset: '16:9-4k' as const,
    width: 5334,
    height: 3000,
    backgroundColor: '#FFFFFF',
    backgroundMode: 'solid' as const,
  };

  const buildBoxes = (svgStr: string): LayerBoundingBox[] => {
    const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
    const svgEl = doc.documentElement;
    return extractLayers(svgStr, {}, {}).map((l) => {
      const targetEl = svgEl.querySelector(`#${l.id}`);
      const box = targetEl ? computeClipAwareElementWorldBBox(svgEl, targetEl) : null;
      const x = box?.x ?? 0;
      const y = box?.y ?? 0;
      const width = box?.width ?? 0;
      const height = box?.height ?? 0;
      return {
        layerId: l.id,
        name: l.name,
        x,
        y,
        width,
        height,
        outOfBounds:
          x < -1 || y < -1 || x + width > artboard4k.width + 1 || y + height > artboard4k.height + 1,
      };
    });
  };

  // True bounds [540..1760, 280..1500]: naive mid ± rx/ry previously pushed bounds to (-70, -330)
  let interiorSvg = createBlankStudioSvg(artboard4k.width, artboard4k.height);
  interiorSvg = upsertLayerSvg(interiorSvg, {
    id: 'Flavor_Wheel_Wedge',
    innerSvg:
      '<path d="M 1760 1500 L 1760 280 A 1220 1220 0 0 0 540 1500 Z" fill="#E07A5F" />',
  }).svgString;

  const interiorBoxes = buildBoxes(interiorSvg);
  const wedgeBox = interiorBoxes.find((b) => b.layerId === 'Flavor_Wheel_Wedge');
  assert.ok(wedgeBox && Math.abs(wedgeBox.x - 540) < 1 && Math.abs(wedgeBox.y - 280) < 1);
  assert.equal(wedgeBox?.outOfBounds, false);

  const interiorStock = runStockAudit(interiorSvg, artboard4k, interiorBoxes);
  const interiorOobIssues = interiorStock.issues.filter(
    (i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY'
  );
  assert.equal(
    interiorOobIssues.length,
    0,
    `Interior r=1220 arc wedge must have 0 OUT_OF_BOUNDS_GEOMETRY issues, got: ${JSON.stringify(interiorOobIssues)}`
  );
  const interiorSeam = runSeamAudit(
    interiorSvg,
    artboard4k,
    extractLayers(interiorSvg, {}, {}),
    interiorBoxes
  );
  assert.equal(
    interiorSeam.defects.filter((d) => d.type === 'OUT_OF_BOUNDS').length,
    0,
    'Interior r=1220 arc wedge must have 0 seam OUT_OF_BOUNDS defects'
  );

  // Endpoints inside artboard [(960, 200) -> (2560, 200)], but upward arc with r=1000 bulges to y=-200
  let oobArcSvg = createBlankStudioSvg(artboard4k.width, artboard4k.height);
  oobArcSvg = upsertLayerSvg(oobArcSvg, {
    id: 'Overflowing_Arc_Arch',
    innerSvg:
      '<path d="M 960 200 A 1000 1000 0 0 1 2560 200 L 2560 600 L 960 600 Z" fill="#3D5A80" />',
  }).svgString;

  const oobBoxes = buildBoxes(oobArcSvg);
  const oobStock = runStockAudit(oobArcSvg, artboard4k, oobBoxes);
  const genuineOob = oobStock.issues.filter((i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY');
  assert.ok(
    genuineOob.length >= 1,
    'Arc whose curve genuinely bulges above y=0 must still trigger OUT_OF_BOUNDS_GEOMETRY'
  );
});
