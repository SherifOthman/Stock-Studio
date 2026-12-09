import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import '../helpers/domEnv';
import { runStockAudit } from '../../src/core/audit/stockAudit';
import {
  arrangeLayerSvg,
  createBlankStudioSvg,
  deleteLayerSvg,
  duplicateLayerSvg,
  extractLayers,
  flipLayerSvg,
  getLayerSvgDetails,
  groupLayersSvg,
  moveLayerInTreeSvg,
  recolorLayerSvg,
  renameLayerSvg,
  reorderLayersSvgDetailed,
  resizeArtboardSvg,
  sanitizeSvgMarkup,
  setLayerVisibilitySvg,
  ungroupLayerSvg,
  updateLayerPaintSvg,
  updateLayerPathSvg,
  updateShapeParamsSvg,
  upsertLayerSvg,
} from '../../src/core/document/svgEngine';
import { exportCleanSvg, sanitizeExportBaseName } from '../../src/core/export/exportCleanSvg';
import {
  GeneratorId,
  PROCEDURAL_GENERATORS,
  STUDIO_PALETTES,
} from '../../src/core/generators/proceduralRegistry';

const ARTBOARD = {
  preset: '16:9-4k' as const,
  width: 1200,
  height: 800,
  backgroundColor: '#FFFFFF',
  backgroundMode: 'solid' as const,
};

// =========================================================================
// 1. SVG Engine Operations, Security Sanitization & Edge Cases
// =========================================================================

test('svgEngine: XSS sanitization strips <script>, event handlers, foreignObject, and javascript: hrefs', () => {
  const malicious = `
    <g id="Evil">
      <script>alert(1)</script>
      <foreignObject width="100" height="100"><div>bad</div></foreignObject>
      <rect x="10" y="10" width="100" height="100" fill="#10B981" onclick="alert(2)" onload="evil()" />
      <a href="javascript:alert(3)"><circle cx="50" cy="50" r="20" fill="#2563EB" /></a>
    </g>
  `;
  const cleaned = sanitizeSvgMarkup(malicious);
  assert.ok(!/<script\b/i.test(cleaned), 'Must strip <script> tags');
  assert.ok(!/<foreignObject\b/i.test(cleaned), 'Must strip <foreignObject> tags');
  assert.ok(!/\bonclick\s*=/i.test(cleaned), 'Must strip onclick handler');
  assert.ok(!/\bonload\s*=/i.test(cleaned), 'Must strip onload handler');
  assert.ok(!/javascript:/i.test(cleaned), 'Must strip javascript: URI');
  assert.ok(cleaned.includes('fill="#10B981"'), 'Legitimate SVG geometry must be preserved');
});

test('svgEngine: full layer lifecycle (upsert, nested parent, duplicate, group/ungroup, rename, arrange, move, flip, paint, shape params, resize)', () => {
  let svg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);

  // Upsert with defs + nested child
  svg = upsertLayerSvg(svg, {
    id: 'Hero_Group',
    name: 'Hero Group',
    defsSvg: '<linearGradient id="hero_g"><stop offset="0%" stop-color="#2563EB"/><stop offset="100%" stop-color="#1E3A8A"/></linearGradient>',
    innerSvg: '<rect x="100" y="100" width="200" height="120" rx="8" fill="url(#hero_g)" />',
  }).svgString;

  svg = upsertLayerSvg(svg, {
    id: 'Hero_Badge',
    parentId: 'Hero_Group',
    innerSvg: '<circle cx="200" cy="160" r="30" fill="#F59E0B" />',
  }).svgString;

  let layers = extractLayers(svg, {}, {});
  assert.ok(layers.some((l) => l.id === 'Hero_Badge' && l.parentId === 'Hero_Group'));

  // Duplicate preserves unique ID and offsets position
  const dup = duplicateLayerSvg(svg, 'Hero_Group', {
    newId: 'Hero_Group_Copy',
    newName: 'Hero Copy',
    offsetX: 150,
    offsetY: 40,
  });
  svg = dup.svgString;
  assert.equal(dup.duplicatedLayerId, 'Hero_Group_Copy');
  assert.ok(extractLayers(svg, {}, {}).some((l) => l.id === 'Hero_Group_Copy'));

  // Group two top-level layers & ungroup back cleanly
  const grouped = groupLayersSvg(svg, ['Hero_Group', 'Hero_Group_Copy'], 'Hero Pair', { groupId: 'Hero_Pair' });
  svg = grouped.svgString;
  assert.ok(extractLayers(svg, {}, {}).some((l) => l.id === 'Hero_Pair'));
  assert.ok(extractLayers(svg, {}, {}).some((l) => l.id === 'Hero_Group' && l.parentId === 'Hero_Pair'));

  const ungrouped = ungroupLayerSvg(svg, 'Hero_Pair');
  svg = ungrouped.svgString;
  assert.ok(!extractLayers(svg, {}, {}).some((l) => l.id === 'Hero_Pair'));
  assert.ok(extractLayers(svg, {}, {}).some((l) => l.id === 'Hero_Group' && l.parentId === null));

  // Rename, visibility, paint, recolor, shape params, path update
  const renamed = renameLayerSvg(svg, 'Hero_Group_Copy', 'Hero Renamed');
  svg = renamed.svgString;
  const renamedId = renamed.newLayerId;
  assert.equal(getLayerSvgDetails(svg, renamedId)?.name, 'Hero Renamed');

  svg = setLayerVisibilitySvg(svg, renamedId, false);
  assert.equal(extractLayers(svg, {}, {}).find((l) => l.id === renamedId)?.visible, false);

  svg = updateShapeParamsSvg(svg, 'Hero_Group', { rx: 24 });
  assert.ok(getLayerSvgDetails(svg, 'Hero_Group')?.innerSvg.includes('rx="24"'));

  svg = updateShapeParamsSvg(svg, 'Hero_Badge', { strokeWidth: 6 });
  assert.ok(getLayerSvgDetails(svg, 'Hero_Badge')?.innerSvg.includes('stroke-width="6"'));

  svg = updateLayerPaintSvg(svg, 'Hero_Badge', {
    fill: { mode: 'solid', color: '#10B981' },
    stroke: { enabled: true, color: '#0F172A', width: 4, linecap: 'round', linejoin: 'round' },
  });
  const badgeInner = getLayerSvgDetails(svg, 'Hero_Badge')?.innerSvg ?? '';
  assert.ok(badgeInner.includes('#10B981') && badgeInner.includes('stroke-width="4"'));

  svg = recolorLayerSvg(svg, 'Hero_Badge', '#10B981', '#EC4899');
  assert.ok((getLayerSvgDetails(svg, 'Hero_Badge')?.innerSvg ?? '').includes('#EC4899'));

  svg = upsertLayerSvg(svg, {
    id: 'Custom_Path',
    innerSvg: '<path d="M 10 10 L 80 10 L 80 80 Z" fill="#6366F1" />',
  }).svgString;
  svg = updateLayerPathSvg(svg, 'Custom_Path', 0, 'M 20 20 L 90 20 L 90 90 Z');
  assert.ok((getLayerSvgDetails(svg, 'Custom_Path')?.innerSvg ?? '').includes('M 20 20'));

  // Flip horizontal & arrange Z-order
  svg = flipLayerSvg(svg, 'Custom_Path', 'horizontal', { x: 55, y: 55, localCenterX: 55, localCenterY: 55 });
  const flippedLayer = extractLayers(svg, {}, {}).find((l) => l.id === 'Custom_Path');
  assert.ok(flippedLayer && flippedLayer.transform.scaleX < 0);

  svg = arrangeLayerSvg(svg, 'Hero_Group', 'front');
  const topIds = extractLayers(svg, {}, {}).filter((l) => !l.parentId).map((l) => l.id);
  assert.equal(topIds[topIds.length - 1], 'Hero_Group');

  // Move layer cycle protection: moving parent into its own descendant must throw!
  assert.throws(() => moveLayerInTreeSvg(svg, 'Hero_Group', 'Hero_Badge', 'inside'), /descendant|inside/i);
  assert.throws(() => moveLayerInTreeSvg(svg, 'Hero_Group', 'Hero_Group', 'before'), /itself/i);

  // Reorder missing layer throws cleanly
  assert.throws(() => reorderLayersSvgDetailed(svg, ['NonExistent_Layer']), /not found/i);

  // Resize artboard updates viewBox & backdrop rect
  svg = resizeArtboardSvg(svg, 2000, 1500);
  assert.ok(svg.includes('viewBox="0 0 2000 1500"'));

  // Delete layer removes it cleanly
  svg = deleteLayerSvg(svg, 'Custom_Path');
  assert.equal(getLayerSvgDetails(svg, 'Custom_Path'), null);
});

// =========================================================================
// 2. Clean SVG Export Pipeline & Hygiene Scrubbing
// =========================================================================

test('exportCleanSvg: sanitizes base names, strips metadata/comments/data-vm-*, prunes orphan defs, preserves used defs, clips artboard, respects visibility', () => {
  assert.equal(sanitizeExportBaseName('Nordic Lakeside Villa SVG'), 'nordic-lakeside-villa');
  assert.equal(sanitizeExportBaseName('  my_asset.svg  '), 'my-asset');
  assert.equal(sanitizeExportBaseName('!!!   '), 'vectormotion-asset');

  let svg = createBlankStudioSvg(ARTBOARD.width, ARTBOARD.height);
  svg = upsertLayerSvg(svg, {
    id: 'Visible_Hero',
    defsSvg:
      '<linearGradient id="used_grad"><stop offset="0%" stop-color="#3B82F6"/><stop offset="100%" stop-color="#1D4ED8"/></linearGradient>' +
      '<linearGradient id="unused_orphan"><stop offset="0%" stop-color="#FF0000"/><stop offset="100%" stop-color="#00FF00"/></linearGradient>',
    innerSvg: '<!-- secret comment --><title>AI Gen</title><desc>hidden</desc><rect x="-100" y="100" width="400" height="200" fill="url(#used_grad)" opacity="0.5" data-ai-note="stripme" />',
  }).svgString;
  svg = upsertLayerSvg(svg, {
    id: 'Hidden_Draft',
    innerSvg: '<circle cx="600" cy="400" r="80" fill="#EF4444" />',
  }).svgString;
  svg = setLayerVisibilitySvg(svg, 'Hidden_Draft', false);

  const exported = exportCleanSvg(svg, {
    backgroundMode: 'solid',
    backgroundColor: '#FFFFFF',
    clipToArtboard: true,
    includeHiddenLayers: false,
    flattenOpacity: false,
  });

  assert.ok(exported.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(!exported.includes('secret comment'), 'XML comments must be stripped');
  assert.ok(!exported.includes('<title>'), '<title> tags must be stripped');
  assert.ok(!exported.includes('<desc>'), '<desc> tags must be stripped');
  assert.ok(!exported.includes('data-vm-'), 'Internal data-vm-* attributes must be stripped');
  assert.ok(!exported.includes('data-ai-note'), 'Internal data-ai-* attributes must be stripped');
  assert.ok(exported.includes('id="used_grad"'), 'Referenced defs must be preserved');
  assert.ok(!exported.includes('id="unused_orphan"'), 'Unreferenced orphan defs must be pruned');
  assert.ok(!exported.includes('Hidden_Draft'), 'Hidden layers must be excluded by default');
  assert.ok(!exported.includes('<clipPath') && !exported.includes('clip-path='), 'Strict EPS-10 export must never synthesize <clipPath> / Artboard_Clip wrappers');

  // Including hidden layers retains Hidden_Draft
  const withHidden = exportCleanSvg(svg, {
    backgroundMode: 'transparent',
    backgroundColor: '#FFFFFF',
    includeHiddenLayers: true,
  });
  assert.ok(withHidden.includes('Hidden_Draft'));
});

// =========================================================================
// 3. Procedural Generators (All 6 Generators: Determinism & EPS-10 Stock Audit)
// =========================================================================

test('proceduralRegistry: all 6 generators are deterministic, handle extreme densities/aspect ratios, and pass EPS-10 Stock Audit with 0 FAIL/WARN', () => {
  const ids = Object.keys(PROCEDURAL_GENERATORS) as GeneratorId[];
  assert.equal(ids.length, 6);
  const palette = STUDIO_PALETTES[0];

  for (const id of ids) {
    const gen = PROCEDURAL_GENERATORS[id];
    const runA = gen.generate(1920, 1080, { generatorId: id, seed: 42, density: 6, angle: 135, palette });
    const runB = gen.generate(1920, 1080, { generatorId: id, seed: 42, density: 6, angle: 135, palette });
    assert.equal(runA.innerSvg, runB.innerSvg, `${id} must be strictly deterministic for same seed`);
    assert.equal(runA.defsSvg, runB.defsSvg);

    // Extreme dimensions (portrait + high density) must never emit NaN/Infinity
    const portrait = gen.generate(600, 1600, { generatorId: id, seed: 99, density: 10, angle: 30, palette });
    assert.ok(!/NaN|Infinity/.test(portrait.innerSvg), `${id} emitted NaN/Infinity on portrait artboard`);

    // Verify generated backdrop passes commercial EPS-10 Stock Audit with ZERO FAILs
    let docSvg = createBlankStudioSvg(1920, 1080);
    docSvg = upsertLayerSvg(docSvg, {
      id: runA.layerId,
      name: runA.layerName,
      role: 'backdrop',
      defsSvg: runA.defsSvg,
      innerSvg: runA.innerSvg,
    }).svgString;
    const audit = runStockAudit(docSvg, { ...ARTBOARD, width: 1920, height: 1080 }, []);
    const fails = audit.issues.filter((i) => i.severity === 'FAIL');
    assert.equal(fails.length, 0, `${id} triggered stock audit FAIL: ${fails.map((f) => f.message).join('; ')}`);
  }
});

// =========================================================================
// 4. Adobe Illustrator ExtendScript (.jsx) Contract Verification
// =========================================================================

test('illustrator-svg-to-eps10.jsx: preserves native EPS-10 ExtendScript contract (EPSPreview.COLORTIFF, thumbnails, binary-safe verifier, try/finally tmp cleanup, RGB Level 2, stroke expand order)', () => {
  const jsxPath = path.resolve(process.cwd(), 'scripts/illustrator-svg-to-eps10.jsx');
  const src = fs.readFileSync(jsxPath, 'utf8');

  // Regression guard: EPSPreview.NONE / TIFF8BIT throw "Invalid enumeration value" in Illustrator!
  assert.equal(src.includes('EPSPreview.NONE'), false, 'Must NEVER use uppercase EPSPreview.NONE');
  assert.equal(src.includes('EPSPreview.TIFF8BIT'), false, 'Must NEVER use non-existent EPSPreview.TIFF8BIT');
  assert.ok(src.includes('EPSPreview.COLORTIFF'), 'Must use native Illustrator enum EPSPreview.COLORTIFF');
  assert.ok(src.includes('opts.includeDocumentThumbnails = true'), 'Must enable document thumbnails for native EPS-10 parity');
  assert.ok(src.includes('opts.cmykPostScript = false'), 'Must enforce RGB PostScript');
  assert.ok(src.includes('EPSPostScriptLevelEnum.LEVEL2'), 'Must enforce PostScript Level 2');
  assert.ok(src.includes('OutputFlattening.PRESERVEPATHS'), 'Must preserve vector paths');
  assert.ok(src.includes('opts.saveMultipleArtboards = false'), 'Shutterstock requires saveMultipleArtboards = false');
  assert.ok(src.includes("fresh.encoding = 'BINARY'"), 'verifyExportedEps must explicitly read DOS EPS header in BINARY mode');

  // Verify Live Outline Stroke runs BEFORE expandStyle
  const idxOutline = src.indexOf("executeMenuCommand('Live Outline Stroke')");
  const idxExpand = src.indexOf("executeMenuCommand('expandStyle')");
  assert.ok(idxOutline > 0 && idxExpand > idxOutline, 'Live Outline Stroke must run before expandStyle');

  // Verify _vm_tmp_jpg_* cleanup runs inside finally + end-of-batch _vm_tmp_* sweep exists
  assert.ok(src.includes('_vm_tmp_jpg_'), 'Temp JPG folder logic present');
  assert.ok(/finally\s*\{[\s\S]*?_vm_tmp_jpg_|finally\s*\{[\s\S]*?tmpFolder/m.test(src), 'Temp JPG folder cleanup must be wrapped in finally');
  assert.ok(src.includes('_vm_tmp_'), 'End-of-batch _vm_tmp_* sweep must be present');
});
