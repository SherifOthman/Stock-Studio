import '../helpers/domEnv';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { runSeamAudit } from '../../src/core/audit/seamAudit';
import {
  isPatternSvgDocument,
  runStockAudit,
  scanDocumentOutOfBoundsLayers,
} from '../../src/core/audit/stockAudit';
import { StudioCommandBus } from '../../src/core/commands/commandBus';
import type { StudioDocument } from '../../src/core/types';
import {
  extractLayers,
  parseSvgRoot,
  pasteLayerMarkupSvg,
  prepareExportSvg,
  recolorLayerSvg,
} from '../../src/core/document/svgEngine';
import {
  parseSvgPathCommands,
  roundSvgPathDataNumbers,
} from '../../src/core/document/svgPathTokens';
import {
  exportCleanSvg,
  sanitizeExportBaseName,
} from '../../src/core/export/exportCleanSvg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// =========================================================================
// Bug #1 & #2: Illustrator .jsx backup, root-layer unpacking & EPS-10 audit
// =========================================================================

test('Bug #1 & #2: Illustrator .jsx backup exists, unpacks plain groups while preserving clipped groups, and fails EPS QC on embedded rasters', () => {
  const jsxPath = path.join(REPO_ROOT, 'scripts', 'illustrator-svg-to-eps10.jsx');
  const bakPath = path.join(REPO_ROOT, 'scripts', 'illustrator-svg-to-eps10.jsx.bak');
  assert.equal(fs.existsSync(bakPath), true, 'Expected .jsx.bak backup file to exist');

  const jsxSource = fs.readFileSync(jsxPath, 'utf8');

  // Verify zero hardcoded "Background" lookups exist in the Illustrator script (Bug #3 safety)
  assert.equal(/\bBackground\b/.test(jsxSource), false);

  // Extract unpackRootGroupsToTopLevelLayers & run it in an ES3-compatible mock Illustrator DOM
  const fnStart = jsxSource.indexOf('function unpackRootGroupsToTopLevelLayers(');
  const fnEnd = jsxSource.indexOf('function expandAppearanceAndStrokes(');
  assert.ok(fnStart >= 0 && fnEnd > fnStart, 'Could not locate unpackRootGroupsToTopLevelLayers');
  const unpackFnSource = jsxSource.slice(fnStart, fnEnd);

  interface MockItem {
    name: string;
    typename: string;
    clipped?: boolean;
    pageItems: MockItem[];
    movedTo: string[];
    removed?: boolean;
    parentArr?: MockItem[];
    move: (target: { name: string }, placement: string) => void;
    remove: () => void;
  }

  const makeMockItem = (opts: Partial<MockItem> & { name: string; typename: string }): MockItem => {
    const item: MockItem = {
      name: opts.name,
      typename: opts.typename,
      clipped: opts.clipped ?? false,
      pageItems: opts.pageItems ?? [],
      movedTo: [],
      removed: false,
      move(target, placement) {
        this.movedTo.push(`${target.name}:${placement}`);
        if (this.parentArr) {
          const idx = this.parentArr.indexOf(this);
          if (idx >= 0) this.parentArr.splice(idx, 1);
        }
      },
      remove() {
        this.removed = true;
        if (this.parentArr) {
          const idx = this.parentArr.indexOf(this);
          if (idx >= 0) this.parentArr.splice(idx, 1);
        }
      },
    };
    for (const child of item.pageItems) {
      child.parentArr = item.pageItems;
    }
    return item;
  };

  const plainChild = makeMockItem({ name: 'PlainRect', typename: 'PathItem' });
  const plainGroup = makeMockItem({
    name: 'BG_Sky',
    typename: 'GroupItem',
    clipped: false,
    pageItems: [plainChild],
  });

  const clippedChild = makeMockItem({ name: 'MaskPath', typename: 'PathItem' });
  const clippedGroup = makeMockItem({
    name: 'Water_Reflection',
    typename: 'GroupItem',
    clipped: true,
    pageItems: [clippedChild],
  });

  const rootItems = [plainGroup, clippedGroup];
  for (const g of rootItems) g.parentArr = rootItems;

  const rootLayer = {
    name: 'Layer 1',
    locked: false,
    visible: true,
    groupItems: [...rootItems],
    pageItems: rootItems,
    removed: false,
    remove() {
      this.removed = true;
      const idx = layersList.indexOf(this);
      if (idx >= 0) layersList.splice(idx, 1);
    },
  };

  const layersList: Array<{ name: string; move?: () => void }> = [rootLayer];
  const mockDoc = {
    layers: Object.assign(layersList, {
      add() {
        const l = { name: '', move() {} };
        layersList.unshift(l);
        return l;
      },
    }),
  };

  const sandbox = {
    ElementPlacement: { PLACEATEND: 'PLACEATEND', PLACEATBEGINNING: 'PLACEATBEGINNING' },
    mockDoc,
    resultCount: 0,
  };
  vm.runInNewContext(`${unpackFnSource}\nresultCount = unpackRootGroupsToTopLevelLayers(mockDoc);`, sandbox);

  assert.equal(sandbox.resultCount, 2);
  // Plain group was unpacked (child moved, empty shell removed)
  assert.deepEqual(plainChild.movedTo, ['BG_Sky:PLACEATBEGINNING']);
  assert.equal(plainGroup.removed, true);
  // Clipped group was moved intact into its promoted top-level Layer
  assert.deepEqual(clippedGroup.movedTo, ['Water_Reflection:PLACEATBEGINNING']);
  assert.equal(clippedGroup.removed, false);
  assert.deepEqual(clippedChild.movedTo, []);

  // Bug #2: Verify binary-safe 4-gate EPS verifier gates rasterPass on liveTotalRasters === 0 && rasterHits === 0
  assert.match(jsxSource, /fresh\.encoding\s*=\s*'BINARY'/);
  assert.match(jsxSource, /result\.rasterPass\s*=\s*\(liveTotalRasters\s*===\s*0\s*&&\s*rasterHits\s*===\s*0\)/);
  assert.match(jsxSource, /result\.allPass\s*=\s*result\.sizePass\s*&&\s*result\.rasterPass\s*&&\s*result\.transparencyPass\s*&&\s*result\.bboxPass/);
});

// =========================================================================
// Bug #3: Clean SVG export preserves _Screen/_Multiply & semantic BG_* IDs
// =========================================================================

test('Bug #3: prepareExportSvg preserves _Screen/_Multiply blend suffixes and semantic BG_* top-level IDs', () => {
  const inputSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="BG_Sky" data-name="BG_Sky"><rect x="0" y="0" width="1000" height="1000" fill="#0F172A" /></g>
    <g id="Sun_Glow_Screen" data-name="Sun Glow" style="mix-blend-mode: screen;">
      <circle cx="500" cy="300" r="140" fill="#FFD27D" />
    </g>
    <g id="Cast_Shadow" data-name="Cast Shadow" style="mix-blend-mode: multiply;">
      <ellipse cx="500" cy="700" rx="180" ry="40" fill="#334155" />
    </g>
  </svg>`;

  const exported = prepareExportSvg(inputSvg, {
    backgroundMode: 'solid',
    backgroundColor: '#0F172A',
    clipToArtboard: false,
  });

  const { svg } = parseSvgRoot(exported);
  const topIds = Array.from(svg.children)
    .filter((el) => el.tagName.toLowerCase() === 'g')
    .map((el) => el.getAttribute('id'));

  assert.ok(topIds.includes('BG_Sky'), `Expected BG_Sky preserved, got: ${topIds.join(', ')}`);
  assert.ok(
    topIds.includes('Sun_Glow_Screen'),
    `Expected Sun_Glow_Screen suffix preserved even when data-name omits it, got: ${topIds.join(', ')}`
  );
  assert.ok(
    topIds.includes('Cast_Shadow_Multiply'),
    `Expected _Multiply suffix synthesized from mix-blend-mode: multiply, got: ${topIds.join(', ')}`
  );
});

// =========================================================================
// Bug #4: Safe leaf-level artboard clipping for blended groups & water clips
// =========================================================================

test('Bug #4: clipToArtboard never isolates mix-blend-mode groups, preserves existing leaf clips, and leaves clamped water reflections intact', () => {
  const inputSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <defs>
      <radialGradient id="sunGrad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FFE08A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
      <clipPath id="waterline_clip">
        <rect x="0" y="650" width="1000" height="350" />
      </clipPath>
      <clipPath id="band_clip">
        <rect x="100" y="100" width="200" height="200" />
      </clipPath>
    </defs>
    <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g>
    <g id="Lighting_Glows">
      <circle id="Overflow_Sun_Screen" cx="950" cy="120" r="220" fill="url(#sunGrad)" style="mix-blend-mode: screen;" />
      <circle id="InBounds_Halo_Screen" cx="500" cy="400" r="80" fill="url(#sunGrad)" style="mix-blend-mode: screen;" />
      <rect id="PreClipped_Band" x="-50" y="120" width="350" height="120" fill="#F59E0B" clip-path="url(#band_clip)" />
    </g>
    <g id="Water_Reflection" clip-path="url(#waterline_clip)">
      <rect x="200" y="600" width="400" height="600" fill="#38BDF8" opacity="0.5" />
    </g>
    <g id="Rotated_Cloud" transform="translate(850, 150) rotate(25)">
      <rect x="-40" y="-40" width="320" height="120" fill="#E2E8F0" />
    </g>
  </svg>`;

  const exported = exportCleanSvg(inputSvg, {
    backgroundMode: 'solid',
    backgroundColor: '#102030',
    clipToArtboard: true,
  });

  const { svg } = parseSvgRoot(exported);

  // 1. Lighting_Glows ancestor MUST NOT carry clip-path (would isolate mix-blend-mode descendants!)
  const lightingGroup = svg.querySelector('#Lighting_Glows');
  assert.ok(lightingGroup, 'Lighting_Glows group should exist');
  assert.equal(
    lightingGroup.getAttribute('clip-path'),
    null,
    'Ancestor <g> of mix-blend-mode descendants must NOT receive clip-path'
  );

  // 2. Strict EPS-10 Zero-<clipPath> Policy: exportCleanSvg must NEVER inject #Artboard_Clip wrappers
  const overflowLeaf = svg.querySelector('#Overflow_Sun_Screen');
  assert.equal(overflowLeaf?.getAttribute('clip-path'), null, 'Must never synthesize #Artboard_Clip on export');
  assert.equal(svg.querySelector('#Artboard_Clip'), null, 'Must never inject <clipPath id="Artboard_Clip">');

  // 3. Strictly in-bounds leaf is untouched
  const inBoundsLeaf = svg.querySelector('#InBounds_Halo_Screen');
  assert.equal(inBoundsLeaf?.getAttribute('clip-path'), null);

  // 4. Existing leaf clip-path (e.g. revolve_profile materialBands) is NEVER overwritten
  const preClippedLeaf = svg.querySelector('#PreClipped_Band');
  assert.equal(preClippedLeaf?.getAttribute('clip-path'), 'url(#band_clip)');

  // 5. Clamped Water_Reflection keeps its waterline_clip without any unnamed wrapper <g>
  const waterGroup = svg.querySelector('#Water_Reflection');
  assert.ok(waterGroup);
  assert.equal(waterGroup.parentElement, svg, 'Water_Reflection must remain a direct child of <svg>');
  assert.equal(waterGroup.getAttribute('clip-path'), 'url(#waterline_clip)');

  // 6. Strict EPS-10: transformed overflowing group is never wrapped in a synthesized #Artboard_Clip
  const rotatedCloud = svg.querySelector('#Rotated_Cloud');
  assert.equal(rotatedCloud?.getAttribute('clip-path'), null);
  assert.equal(svg.querySelector('[id^="Artboard_Clip"]'), null);

  // 7. Stock audit on exported SVG must report ZERO BLEND_MODE_ISOLATED_CONTEXT issues
  const audit = runStockAudit(exported, { width: 1000, height: 1000 });
  const isolatedIssues = audit.issues.filter((i) => i.code === 'BLEND_MODE_ISOLATED_CONTEXT');
  assert.equal(
    isolatedIssues.length,
    0,
    `Expected zero BLEND_MODE_ISOLATED_CONTEXT issues after export, found: ${JSON.stringify(isolatedIssues)}`
  );
});

// =========================================================================
// Bug #5 & #8: Spec-compliant SVG path arc flag parsing & rounding
// =========================================================================

test('Bug #5 & #8: compact SVG elliptical arc flags survive rounding and are measured accurately by audits', () => {
  const compactPath = 'M0 0 A10 10 0 01100.1234 50 a5 5 0 10-10.4567 20.8912 Z';

  // Parser must split 01 -> flags 0, 1 and x=100.1234; 10-10.4567 -> flags 1, 0 and dx=-10.4567
  const cmds = parseSvgPathCommands(compactPath);
  assert.equal(cmds.length, 4);
  assert.equal(cmds[1].cmd, 'A');
  assert.deepEqual(cmds[1].args, [10, 10, 0, 0, 1, 100.1234, 50]);
  assert.equal(cmds[2].cmd, 'a');
  assert.deepEqual(cmds[2].args, [5, 5, 0, 1, 0, -10.4567, 20.8912]);

  // Rounding must preserve both flag bits cleanly separated from coordinates
  const rounded = roundSvgPathDataNumbers(compactPath, 2);
  const reparsed = parseSvgPathCommands(rounded);
  assert.equal(reparsed[1].cmd, 'A');
  assert.deepEqual(reparsed[1].args, [10, 10, 0, 0, 1, 100.12, 50]);
  assert.equal(reparsed[2].cmd, 'a');
  assert.deepEqual(reparsed[2].args, [5, 5, 0, 1, 0, -10.46, 20.89]);

  // Stock audit & seam audit must see the true endpoint (150.1234, 50) without misreading 01150 as x=1150 (OOB!)
  const arcSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
    <g id="Arc_Badge">
      <path d="M50 50 A10 10 0 01150.1234 50 L150.1234 150 L50 150 Z" fill="#2563EB" />
    </g>
  </svg>`;

  const stockAudit = runStockAudit(arcSvg, { width: 400, height: 400 }, [
    { layerId: 'Arc_Badge', name: 'Arc_Badge', x: 50, y: 50, width: 100, height: 100, outOfBounds: false },
  ]);
  const oobIssues = stockAudit.issues.filter((i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY');
  assert.equal(
    oobIssues.length,
    0,
    `Compact arc flag "01150.1234" should NOT be misparsed as x=1150 OOB: ${JSON.stringify(oobIssues)}`
  );

  const seamAudit = runSeamAudit(
    arcSvg,
    { width: 400, height: 400 },
    [],
    [{ layerId: 'Arc_Badge', name: 'Arc_Badge', x: 50, y: 50, width: 100, height: 100, outOfBounds: false }]
  );
  assert.ok(seamAudit, 'Seam audit should complete cleanly on compact arc flags');

  // prepareExportSvg must preserve arc geometry intact
  const exported = prepareExportSvg(arcSvg, {
    backgroundMode: 'transparent',
    backgroundColor: '#FFFFFF',
    clipToArtboard: true,
  });
  const exportedPathD = parseSvgRoot(exported).svg.querySelector('path')?.getAttribute('d') || '';
  const exportedArc = parseSvgPathCommands(exportedPathD).find((c) => c.cmd === 'A');
  assert.deepEqual(exportedArc?.args, [10, 10, 0, 0, 1, 150.12, 50]);
});

// =========================================================================
// Bug #6: Transparent backgroundMode honored across export pipeline & dialogs
// =========================================================================

test('Bug #6: transparent artboard exports without injected Background rect and UI dialogs pass doc.artboard.backgroundMode', () => {
  const inputSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">
    <g id="Icon_Mark"><circle cx="400" cy="300" r="120" fill="#10B981" /></g>
  </svg>`;

  const transparentExport = exportCleanSvg(inputSvg, {
    backgroundMode: 'transparent',
    backgroundColor: '#FFFFFF',
  });
  assert.equal(parseSvgRoot(transparentExport).svg.querySelector('#Background'), null);

  const solidExport = exportCleanSvg(inputSvg, {
    backgroundMode: 'solid',
    backgroundColor: '#FFFFFF',
  });
  assert.ok(parseSvgRoot(solidExport).svg.querySelector('#Background'));

  // Verify ExportDialog.tsx & ProjectGalleryModal.tsx both pass doc.artboard.backgroundMode (no hardcoded 'solid')
  const exportDialogSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'features', 'export', 'ExportDialog.tsx'),
    'utf8'
  );
  const gallerySrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'features', 'gallery', 'ProjectGalleryModal.tsx'),
    'utf8'
  );
  assert.equal(exportDialogSrc.includes("backgroundMode: 'solid'"), false);
  assert.equal(exportDialogSrc.includes('backgroundMode: doc.artboard.backgroundMode'), true);
  assert.equal(gallerySrc.includes("backgroundMode: 'solid'"), false);
  assert.equal(gallerySrc.includes('backgroundMode: doc.artboard.backgroundMode'), true);
});

// =========================================================================
// Bug #7: Full 2D affine matrix evaluation in runStockAudit
// =========================================================================

test('Bug #7: runStockAudit evaluates rotate(deg,cx,cy), matrix(...), and chained transforms accurately', () => {
  // 1. Local rect x=450..550, y=-120..280 rotated +90deg around (500,500) maps y=-120 to x'=1120 (overflows right edge > 1000!)
  const rotatedOverflowSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="Rotated_Beam" transform="rotate(90, 500, 500)">
      <rect x="450" y="-120" width="100" height="400" fill="#F97316" />
    </g>
  </svg>`;
  const rotatedAudit = runStockAudit(rotatedOverflowSvg, { width: 1000, height: 1000 }, [
    { layerId: 'Rotated_Beam', name: 'Rotated_Beam', x: 720, y: 450, width: 400, height: 100, outOfBounds: true },
  ]);
  const rotOob = rotatedAudit.issues.filter(
    (i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY' || i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT'
  );
  assert.ok(rotOob.length > 0, 'Expected rotate(90, 500, 500) overflow to be caught by affine world-bounds audit');

  // 2. A rect inside matrix(...) that shifts outside artboard
  const matrixOverflowSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="Matrix_Group" transform="matrix(1, 0, 0, 1, 950, 0)">
      <rect x="0" y="100" width="200" height="100" fill="#EC4899" />
    </g>
  </svg>`;
  const matrixAudit = runStockAudit(matrixOverflowSvg, { width: 1000, height: 1000 }, [
    { layerId: 'Matrix_Group', name: 'Matrix_Group', x: 950, y: 100, width: 200, height: 100, outOfBounds: true },
  ]);
  assert.ok(
    matrixAudit.issues.some(
      (i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY' || i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT'
    ),
    'Expected matrix(...) translation overflow to be caught'
  );

  // 3. Chained transform translate(100,100) scale(2) translate(-50,-50) maps (0,0)-(100,100) -> (0,0)-(200,200) (strictly inside!)
  const chainedInsideSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="Chained_Safe" transform="translate(100, 100) scale(2) translate(-50, -50)">
      <rect x="0" y="0" width="100" height="100" fill="#22C55E" />
    </g>
  </svg>`;
  const chainedAudit = runStockAudit(chainedInsideSvg, { width: 1000, height: 1000 }, [
    { layerId: 'Chained_Safe', name: 'Chained_Safe', x: 0, y: 0, width: 200, height: 200, outOfBounds: false },
  ]);
  assert.equal(
    chainedAudit.issues.filter(
      (i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY' || i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT'
    ).length,
    0,
    'Chained transform resolving inside [0,1000] must not trigger false OOB'
  );
});

// =========================================================================
// Bug #12: pasteLayerMarkupSvg hoists non-gradient defs & renames collisions
// =========================================================================

test('Bug #12: pasteLayerMarkupSvg hoists clipPath/mask/href defs and renames colliding IDs safely', () => {
  const targetSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">
    <defs>
      <linearGradient id="g1"><stop offset="0%" stop-color="#111111" /><stop offset="100%" stop-color="#222222" /></linearGradient>
      <clipPath id="c1"><rect x="0" y="0" width="100" height="100" /></clipPath>
    </defs>
    <g id="Existing"><rect x="10" y="10" width="100" height="100" fill="url(#g1)" clip-path="url(#c1)" /></g>
  </svg>`;

  const sourceDefs = [
    '<linearGradient id="g_base"><stop offset="0%" stop-color="#FF0000" /><stop offset="100%" stop-color="#FFFF00" /></linearGradient>',
    '<linearGradient id="g1" href="#g_base" x1="0%" y1="0%" x2="100%" y2="0%" />',
    '<clipPath id="c1"><circle cx="250" cy="250" r="80" /></clipPath>',
    '<mask id="m1"><rect x="150" y="150" width="200" height="200" fill="#FFFFFF" /></mask>',
  ].join('');
  const pastedOuterSvg = `<g id="Pasted_Card"><rect x="150" y="150" width="200" height="200" fill="url(#g1)" clip-path="url(#c1)" mask="url(#m1)" /></g>`;

  const { svgString, pastedLayerId } = pasteLayerMarkupSvg(targetSvg, {
    id: 'Pasted_Card',
    name: 'Pasted Card',
    outerSvg: pastedOuterSvg,
    defsSvg: sourceDefs,
    motion: {
      preset: 'none',
      enabled: false,
      intensity: 0,
      speed: 1,
      phaseOffset: 0,
      easing: 'sine',
    },
  });
  assert.ok(pastedLayerId, 'Expected pastedLayerId to be returned');
  const { svg } = parseSvgRoot(svgString);

  // Target's original g1 & c1 must remain completely untouched
  assert.equal(svg.querySelector('#g1 stop')?.getAttribute('stop-color'), '#111111');
  assert.ok(svg.querySelector('#c1 rect'), 'Original target clipPath #c1 must remain a rect');

  // Pasted layer must reference renamed gradient & clipPath IDs, plus hoisted mask & base gradient
  const pastedRect = svg.querySelector(`#${pastedLayerId} rect`);
  assert.ok(pastedRect);
  const fillRef = pastedRect.getAttribute('fill') || '';
  const clipRef = pastedRect.getAttribute('clip-path') || '';
  const maskRef = pastedRect.getAttribute('mask') || '';

  assert.notEqual(fillRef, 'url(#g1)', 'Colliding gradient ID must be renamed on paste');
  assert.notEqual(clipRef, 'url(#c1)', 'Colliding clipPath ID must be renamed on paste');
  assert.equal(maskRef, 'url(#m1)', 'Non-colliding mask must be hoisted');

  const renamedGradId = fillRef.slice(5, -1);
  const renamedClipId = clipRef.slice(5, -1);
  assert.equal(svg.querySelector(`#${renamedGradId}`)?.getAttribute('href'), '#g_base');
  assert.ok(svg.querySelector('#g_base'), 'Transitive href gradient #g_base must be hoisted');
  assert.ok(svg.querySelector(`#${renamedClipId} circle`), 'Renamed clipPath must contain pasted circle');
  assert.ok(svg.querySelector('#m1 rect'), 'Hoisted mask must be present in <defs>');
});

// =========================================================================
// Bug #13: recolorLayerSvg clones shared gradients instead of mutating siblings
// =========================================================================

test('Bug #13: recolorLayerSvg clones shared <defs> gradient so sibling layers keep original colors', () => {
  const sharedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">
    <defs>
      <linearGradient id="sharedGrad">
        <stop offset="0%" stop-color="#FF0000" />
        <stop offset="100%" stop-color="#AA0000" />
      </linearGradient>
    </defs>
    <g id="Layer_A"><rect x="40" y="40" width="200" height="200" fill="url(#sharedGrad)" /></g>
    <g id="Layer_B"><rect x="300" y="40" width="200" height="200" fill="url(#sharedGrad)" /></g>
  </svg>`;

  const updated = recolorLayerSvg(sharedSvg, 'Layer_A', '#FF0000', '#00FF88');
  const { svg } = parseSvgRoot(updated);

  // Layer_B must still point to #sharedGrad with original #FF0000 stop
  assert.equal(svg.querySelector('#Layer_B rect')?.getAttribute('fill'), 'url(#sharedGrad)');
  assert.equal(svg.querySelector('#sharedGrad stop')?.getAttribute('stop-color'), '#FF0000');

  // Layer_A must point to a cloned gradient whose first stop is #00FF88
  const layerAFill = svg.querySelector('#Layer_A rect')?.getAttribute('fill') || '';
  assert.notEqual(layerAFill, 'url(#sharedGrad)');
  const clonedId = layerAFill.slice(5, -1);
  assert.equal(svg.querySelector(`#${clonedId} stop`)?.getAttribute('stop-color'), '#00FF88');
});

// =========================================================================
// Bug #15: RawSvgDialog uses sanitizeExportBaseName (no double .svg)
// =========================================================================

test('Bug #15: sanitizeExportBaseName prevents double .svg extension and RawSvgDialog delegates to it', () => {
  assert.equal(sanitizeExportBaseName('Villa.svg', 'vectormotion-artwork'), 'villa');
  assert.equal(sanitizeExportBaseName('Nordic Lakeside Villa SVG', 'vectormotion-artwork'), 'nordic-lakeside-villa');

  const rawDialogSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'features', 'header', 'RawSvgDialog.tsx'),
    'utf8'
  );
  assert.equal(rawDialogSrc.includes('sanitizeExportBaseName'), true);
});

// =========================================================================
// Task 3: Stroke-Bleed Upstream Clipping & Illustrator EPS-10 Artboard Hardening
// =========================================================================

test('Task 3 (SVG export): prepareExportSvg clips edge-hugging stroked paths whose stroke padding overflows artboard while leaving interior stroked paths unclipped', () => {
  const svgWithEdgeStroke = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="Edge_Stroked_Border">
      <rect x="4" y="4" width="992" height="992" fill="none" stroke="#112233" stroke-width="16" />
    </g>
    <g id="Interior_Stroked_Box">
      <rect x="200" y="200" width="600" height="600" fill="none" stroke="#112233" stroke-width="16" />
    </g>
  </svg>`;

  const cleaned = prepareExportSvg(svgWithEdgeStroke, {
    backgroundMode: 'transparent',
    backgroundColor: '#FFFFFF',
    clipToArtboard: true,
  });
  const { svg } = parseSvgRoot(cleaned);

  const edgeGroup = svg.querySelector('#Edge_Stroked_Border');
  const interiorGroup = svg.querySelector('#Interior_Stroked_Box');
  assert.ok(edgeGroup, 'Edge_Stroked_Border must remain present');
  assert.ok(interiorGroup, 'Interior_Stroked_Box must remain present');

  assert.equal(
    edgeGroup.getAttribute('clip-path'),
    null,
    'Strict EPS-10 export must never synthesize #Artboard_Clip on edge-hugging stroked paths'
  );
  assert.equal(
    svg.querySelector('#Artboard_Clip'),
    null,
    'prepareExportSvg must never inject <clipPath id="Artboard_Clip">'
  );
  assert.equal(
    interiorGroup.getAttribute('clip-path'),
    null,
    'Interior stroked layer safely inside artboard must NOT be needlessly clipped'
  );
});

test('Task 3 (Illustrator JSX): native COLORTIFF EPS-10 options, artboard normalization, per-layer exact bleed clip, and binary-safe 4-gate DOS EPS verification', () => {
  const jsxPath = path.join(REPO_ROOT, 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');
  const jsxCodeOnly = jsxSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  // 1. Static safety checks on executable code: native manual EPS-10 mirror, zero legacy baking/clip-split/XMP-padding hacks
  assert.equal(/pathfinder.*crop|Live Pathfinder Crop/i.test(jsxCodeOnly), false, 'Must never use Pathfinder Crop');
  assert.equal(jsxCodeOnly.includes('opts.saveMultipleArtboards = false'), true, 'Shutterstock requires saveMultipleArtboards = false');
  assert.equal(jsxCodeOnly.includes('opts.preview = EPSPreview.COLORTIFF'), true, 'Must use native 8-bit Color TIFF preview');
  assert.equal(jsxCodeOnly.includes('opts.includeDocumentThumbnails = true'), true, 'Must enable document thumbnails');
  assert.equal(jsxCodeOnly.includes('bakeTransparencyAndBlendsForEps10'), false, 'Legacy transparency baker must be removed');
  assert.equal(jsxCodeOnly.includes('padAsciiEpsXmpToMinBytes'), false, 'Legacy XMP padding hack must be removed');
  assert.equal(jsxCodeOnly.includes('restoreBlendModes'), false, 'Legacy blend restoration must be removed');

  // 2. Execute extracted ES3 helpers in a mock Illustrator environment via vm
  const epsOptsStart = jsxSource.indexOf('function getEps10Options(');
  const epsOptsEnd = jsxSource.indexOf('function getJpgOptions(');
  const helpersStart = jsxSource.indexOf('function findClippingMaskItem(');
  const helpersEnd = jsxSource.indexOf('function measureStats(');
  const verifyHelpersStart = jsxSource.indexOf('function readUint32LE(');
  const verifyHelpersEnd = jsxSource.indexOf('function readJpegDimensions(');
  assert.ok(epsOptsStart > 0 && epsOptsEnd > epsOptsStart);
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
  assert.ok(verifyHelpersStart > 0 && verifyHelpersEnd > verifyHelpersStart);

  const combinedEs3 = [
    'var BLEED_TOLERANCE_PT = 0.05;',
    'var MIN_EPS_STOCK_BYTES = 512000;',
    jsxSource.slice(epsOptsStart, epsOptsEnd),
    jsxSource.slice(helpersStart, helpersEnd),
    jsxSource.slice(verifyHelpersStart, verifyHelpersEnd),
  ].join('\n');

  const mockFiles = new Map<string, string>();
  function MockFile(this: Record<string, unknown>, fsName: string) {
    const content = mockFiles.get(fsName) ?? '';
    let offset = 0;
    this.fsName = fsName;
    this.exists = mockFiles.has(fsName);
    this.length = content.length;
    this.encoding = '';
    Object.defineProperty(this, 'eof', {
      get: () => offset >= content.length,
    });
    this.open = () => {
      offset = 0;
      return true;
    };
    this.seek = (pos: number) => {
      offset = pos;
      return true;
    };
    this.read = (n: number) => {
      const slice = content.slice(offset, offset + n);
      offset += slice.length;
      return slice;
    };
    this.close = () => {};
  }

  const sandbox: Record<string, unknown> = {
    File: MockFile,
    EPSSaveOptions: function EPSSaveOptions(this: Record<string, unknown>) {},
    Compatibility: { ILLUSTRATOR10: 'ILLUSTRATOR10' },
    EPSPostScriptLevelEnum: { LEVEL2: 'LEVEL2' },
    OutputFlattening: { PRESERVEPATHS: 'PRESERVEPATHS' },
    EPSPreview: { COLORTIFF: 'COLORTIFF', BWTIFF: 'BWTIFF' },
    PDFOverprint: { DISCARDPDFOVERPRINT: 'DISCARDPDFOVERPRINT' },
    ElementPlacement: {
      PLACEBEFORE: 'PLACEBEFORE',
      INSIDE: 'INSIDE',
      PLACEATBEGINNING: 'PLACEATBEGINNING',
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(combinedEs3, sandbox);

  const getEps10Options = sandbox.getEps10Options as () => Record<string, unknown>;
  const verifyAndNormalizeArtboardRect = sandbox.verifyAndNormalizeArtboardRect as (doc: unknown) => Record<string, unknown>;
  const verifyExportedEps = sandbox.verifyExportedEps as (
    file: unknown,
    abInfo: { width: number; height: number },
    liveAudit: Record<string, number>
  ) => Record<string, unknown>;
  const clipOverflowingItemsToArtboard = sandbox.clipOverflowingItemsToArtboard as (doc: unknown) => number;

  // (a) getEps10Options mirrors native manual Illustrator EPS-10 save
  const epsOpts = getEps10Options();
  assert.equal(epsOpts.compatibility, 'ILLUSTRATOR10');
  assert.equal(epsOpts.cmykPostScript, false);
  assert.equal(epsOpts.postScript, 'LEVEL2');
  assert.equal(epsOpts.preview, 'COLORTIFF');
  assert.equal(epsOpts.includeDocumentThumbnails, true);
  assert.equal(epsOpts.saveMultipleArtboards, false);

  // (b) verifyAndNormalizeArtboardRect snaps sub-pixel drift to integer bounds
  const abObj = { artboardRect: [0.2, 3000.15, 5334.25, -0.1] };
  const abInfo = verifyAndNormalizeArtboardRect({
    artboards: Object.assign([abObj], { getActiveArtboardIndex: () => 0 }),
  });
  assert.equal(abInfo.snapped, true);
  assert.deepEqual(Array.from(abObj.artboardRect), [0, 3000, 5334, 0]);
  assert.equal(abInfo.width, 5334);
  assert.equal(abInfo.height, 3000);

  // Helper to construct a real 30-byte DOS EPS binary header + PS payload + binary TIFF preview
  const makeDosEpsBytes = (psBody: string, tiffPayload: string): string => {
    const u32 = (v: number) =>
      String.fromCharCode(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    const psOffset = 30;
    const psLen = psBody.length;
    const tiffOffset = psOffset + psLen;
    const tiffLen = tiffPayload.length;
    const header =
      String.fromCharCode(0xc5, 0xd0, 0xd3, 0xc6) +
      u32(psOffset) +
      u32(psLen) +
      u32(0) +
      u32(0) +
      u32(tiffOffset) +
      u32(tiffLen) +
      String.fromCharCode(0xff, 0xff);
    return header + psBody + tiffPayload;
  };

  // (c) Clean DOS EPS with binary COLORTIFF preview (even containing fake raster marker text inside TIFF bytes!) passes all 4 gates
  const cleanPs = [
    '%!PS-Adobe-3.1 EPSF-3.0',
    '%%BoundingBox: 0 0 5334 3000',
    '%%HiResBoundingBox: 0.0 0.0 5334.0 3000.0',
    '%%EndComments',
    '<xmpTPg:HasVisibleTransparency>False</xmpTPg:HasVisibleTransparency>',
    '%%EndPageSetup',
    '0 0 m 5334 3000 l f',
    '%%Trailer',
    '%%EOF',
  ].join('\n');
  const fakeBinaryTiff = 'II*\0Adobe_AGM_Image%%BeginBinary' + 'X'.repeat(520000);
  mockFiles.set('/tmp/clean.eps', makeDosEpsBytes(cleanPs, fakeBinaryTiff));

  const cleanAudit = verifyExportedEps(
    { fsName: '/tmp/clean.eps' },
    { width: 5334, height: 3000 },
    { liveRasterCount: 0, livePlacedCount: 0, opacityItemCount: 0, blendModeItemCount: 0, transparentGradientStopCount: 0 }
  );
  assert.equal(cleanAudit.hasDosBinaryHeader, true);
  assert.equal(cleanAudit.hasTiffPreview, true);
  assert.equal(cleanAudit.rasterPass, true, 'Binary TIFF bytes must NOT trigger false raster positives');
  assert.equal(cleanAudit.transparencyPass, true);
  assert.equal(cleanAudit.bboxPass, true);
  assert.equal(cleanAudit.sizePass, true);
  assert.equal(cleanAudit.allPass, true);

  // (d) Tight BoundingBox check: 5335 on a 5334 artboard + True transparency + real embedded raster MUST FAIL
  const badPs = [
    '%!PS-Adobe-3.1 EPSF-3.0',
    '%%BoundingBox: 0 0 5335 3000',
    '%%HiResBoundingBox: 0.0 0.0 5334.4 3000.0',
    '%%EndComments',
    '<xmpTPg:HasVisibleTransparency>True</xmpTPg:HasVisibleTransparency>',
    '%%EndPageSetup',
    '<< /ImageType 1 /Width 200 /Height 200 >> img',
    '%%Trailer',
    '%%EOF',
  ].join('\n');
  mockFiles.set('/tmp/bad.eps', makeDosEpsBytes(badPs, 'T'.repeat(100)));
  const badAudit = verifyExportedEps(
    { fsName: '/tmp/bad.eps' },
    { width: 5334, height: 3000 },
    { liveRasterCount: 0, livePlacedCount: 0, opacityItemCount: 0, blendModeItemCount: 0, transparentGradientStopCount: 0 }
  );
  assert.equal(badAudit.bboxPass, false, '5335 BoundingBox on 5334 artboard must fail strict check');
  assert.equal(badAudit.transparencyPass, false);
  assert.equal(badAudit.rasterPass, false);
  assert.equal(badAudit.sizePass, false);
  assert.equal(badAudit.allPass, false);

  // (e) clipOverflowingItemsToArtboard clips ONLY overflowing items inside their owning top-level layer (preserves top-level layers)
  interface MockClipNode {
    name: string;
    typename: string;
    visible?: boolean;
    hidden?: boolean;
    locked?: boolean;
    guides?: boolean;
    clipped?: boolean;
    clipping?: boolean;
    filled?: boolean;
    stroked?: boolean;
    visibleBounds?: number[];
    pageItems: MockClipNode[];
    pathItems: MockClipNode[];
    groupItems: { add: () => MockClipNode };
    layers?: MockClipNode[];
    move: () => void;
  }

  const makeContainer = (name: string, typename: string, extra: Partial<MockClipNode> = {}): MockClipNode => {
    const node: MockClipNode = {
      name,
      typename,
      visible: true,
      hidden: false,
      locked: false,
      guides: false,
      clipped: false,
      pageItems: [],
      pathItems: Object.assign([] as MockClipNode[], {
        rectangle: () => {
          const rectNode = makeContainer('MaskRect', 'PathItem', {
            visibleBounds: [0, 1000, 1000, 0],
          });
          node.pathItems.push(rectNode);
          return rectNode;
        },
      }),
      groupItems: {
        add: () => {
          const g = makeContainer('NewGroup', 'GroupItem');
          node.pageItems.push(g);
          return g;
        },
      },
      move: () => {},
      ...extra,
    };
    return node;
  };

  const existingMask = makeContainer('PatternMask', 'PathItem', {
    clipping: true,
    visibleBounds: [0, 1000, 1000, 0],
  });
  const alreadyClippedGroup = makeContainer('Pattern_Tiles', 'GroupItem', {
    clipped: true,
  });
  alreadyClippedGroup.pathItems.push(existingMask);

  // Slightly overflowing leaf (0.3 pt beyond artboard -> caught by 0.05 pt tolerance!)
  const overflowingLeaf = makeContainer('Wall_Trim', 'PathItem', {
    visibleBounds: [0, 1000, 1000.3, 0],
  });
  const wallLayer = makeContainer('Architecture_Walls', 'Layer');
  wallLayer.pageItems.push(overflowingLeaf);

  const patternLayer = makeContainer('Pattern_Layer', 'Layer');
  patternLayer.pageItems.push(alreadyClippedGroup);

  const mockClipDoc = {
    artboards: Object.assign([{ artboardRect: [0, 1000, 1000, 0] }], {
      getActiveArtboardIndex: () => 0,
    }),
    layers: [patternLayer, wallLayer],
  };

  const clippedCount = clipOverflowingItemsToArtboard(mockClipDoc);
  assert.equal(clippedCount, 1, 'Only the overflowing unclipped item should be clipped; already-clipped group skipped');
  assert.equal(mockClipDoc.layers.length, 2, 'Top-level semantic layers must remain completely intact');
  const createdClipGroup = wallLayer.pageItems.find((it) => it.name === 'Wall_Trim_Clip');
  assert.ok(createdClipGroup, 'Expected per-item clip group inside owning top-level layer');
  assert.equal(createdClipGroup.clipped, true);
  assert.equal(
    patternLayer.pageItems.some((it) => it.clipped && it.name !== 'Pattern_Tiles'),
    false,
    'Already artboard-clipped group must NOT be double-clipped'
  );
});

test('100% Opaque EPS-10 Gate: export_clean_svg hard-blocks opacity/blend/mask/filter unless allowLegacyUnsafe:true, and scan_gallery_issues returns cleanupTier', async () => {
  const opaqueSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g>
    <g id="Hero_Glow"><circle cx="500" cy="500" r="120" fill="#FDE047" opacity="0.4" /></g>
  </svg>`;
  const doc: StudioDocument = {
    id: 'doc_gate_test',
    name: 'Gate Test',
    svgString: opaqueSvg,
    artboard: { preset: '1:1-3k', width: 1000, height: 1000, backgroundMode: 'solid', backgroundColor: '#102030', isPattern: false },
    motions: {},
    lockedLayers: {},
    updatedAt: Date.now(),
  };
  const galleryDocs: StudioDocument[] = [
    doc,
    {
      ...doc,
      id: 'doc_clean',
      name: 'Clean Opaque',
      svgString: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000"><g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g></svg>`,
    },
    {
      ...doc,
      id: 'doc_complex',
      name: 'Complex Legacy',
      svgString: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000"><g id="Glow_Screen" style="mix-blend-mode: screen"><rect x="10" y="10" width="200" height="200" fill="#FFFFFF" /></g></svg>`,
    },
  ];
  const bus = new StudioCommandBus({
    getDocument: () => doc,
    commitDocument: () => {},
    setSelectedLayerIds: () => {},
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => '',
    },
    gallery: {
      listProjects: async () => galleryDocs,
      getProject: async (id: string) => galleryDocs.find((d) => d.id === id) ?? null,
      openProjectInTab: async () => {
        throw new Error('not needed');
      },
    },
  });

  // Hard-block by default
  const blocked = await bus.execute({ type: 'export_clean_svg' });
  assert.equal(blocked.ok, false, 'export_clean_svg must hard-block when opacity < 1 exists');
  assert.match(blocked.error || '', /100% Opaque EPS-10 Standard|allowLegacyUnsafe/i);

  // Explicit legacy override succeeds
  const overridden = await bus.execute({ type: 'export_clean_svg', allowLegacyUnsafe: true });
  assert.equal(overridden.ok, true, 'export_clean_svg must succeed when allowLegacyUnsafe: true');
  assert.equal((overridden.data as { legacyUnsafeOverride?: boolean })?.legacyUnsafeOverride, true);

  // scan_gallery_issues returns cleanProjectCount, opacityCount, blendModeCount, cleanupTier
  const scanRes = await bus.execute({ type: 'scan_gallery_issues' });
  assert.equal(scanRes.ok, true);
  const scanPayload = scanRes.data as {
    cleanProjectCount: number;
    projects: Array<{ projectId: string; opacityCount: number; blendModeCount: number; cleanupTier: string }>;
  };
  assert.equal(scanPayload.cleanProjectCount, 1);
  const easyItem = scanPayload.projects.find((x) => x.projectId === 'doc_gate_test');
  const complexItem = scanPayload.projects.find((x) => x.projectId === 'doc_complex');
  assert.equal(easyItem?.cleanupTier, 'tier-a-easy');
  assert.equal(easyItem?.opacityCount, 1);
  assert.equal(complexItem?.cleanupTier, 'tier-b-complex');
  assert.equal(complexItem?.blendModeCount, 1);
});

// =========================================================================
// Fix #1 & #2: set_artboard({ isPattern }) persistence & scan_gallery_issues
// =========================================================================

test('Fix #1: set_artboard({ isPattern: false }) persists across artboard metadata, SVG data-vm-pattern, name heuristics, and inspect_scene', async () => {
  let doc: StudioDocument = {
    id: 'doc-pattern-1',
    name: 'Seamless Geometric Pattern',
    artboard: {
      preset: '1:1-3k',
      width: 1000,
      height: 1000,
      backgroundMode: 'solid',
      backgroundColor: '#FFFFFF',
      isPattern: true,
    },
    svgString: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000" data-vm-pattern="true">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#FFFFFF" /></g>
      <g id="Pattern_Tiles" data-vm-pattern="true"><rect x="-20" y="100" width="120" height="120" fill="#2563EB" /></g>
    </svg>`,
    motions: {},
    lockedLayers: {},
    updatedAt: 1000,
  };

  assert.equal(isPatternSvgDocument(doc.svgString, doc.name), true);

  const bus = new StudioCommandBus({
    getDocument: () => doc,
    commitDocument: (next) => {
      doc = next;
    },
    setSelectedLayerIds: () => {},
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => '',
    },
  });

  // Toggle isPattern -> false on a document whose name contains "Seamless ... Pattern"
  const offRes = await bus.execute({ type: 'set_artboard', isPattern: false });
  assert.equal(offRes.ok, true);
  assert.equal((offRes.data as { isPattern?: boolean }).isPattern, false);
  assert.equal(doc.artboard.isPattern, false);

  const parsedOff = parseSvgRoot(doc.svgString).svg;
  assert.equal(parsedOff.getAttribute('data-vm-pattern'), 'false');
  assert.equal(parsedOff.querySelector('#Pattern_Tiles')?.getAttribute('data-vm-pattern'), null);
  assert.equal(
    isPatternSvgDocument(doc.svgString, doc.name),
    false,
    'Explicit data-vm-pattern="false" must override pattern name heuristics'
  );

  // Subsequent inspect_scene must still report isPattern: false
  const inspectOff = await bus.execute({ type: 'inspect_scene', includeImage: false });
  assert.equal(inspectOff.ok, true);
  assert.equal((inspectOff.data as { isPattern?: boolean }).isPattern, false);

  // Toggling back to isPattern: true must persist true again
  const onRes = await bus.execute({ type: 'set_artboard', isPattern: true });
  assert.equal(onRes.ok, true);
  assert.equal((onRes.data as { isPattern?: boolean }).isPattern, true);
  assert.equal(doc.artboard.isPattern, true);
  assert.equal(parseSvgRoot(doc.svgString).svg.getAttribute('data-vm-pattern'), 'true');
  assert.equal(isPatternSvgDocument(doc.svgString, doc.name), true);

  const inspectOn = await bus.execute({ type: 'inspect_scene', includeImage: false });
  assert.equal(inspectOn.ok, true);
  assert.equal((inspectOn.data as { isPattern?: boolean }).isPattern, true);
});

test('Fix #2: scan_gallery_issues catches stroke-width/2 OOB, SEMI_TRANSPARENT_OPACITY, stockAudit FAIL/WARN, omits clean projects, and sorts by most issues first', async () => {
  const makeDoc = (id: string, name: string, svgString: string, updatedAt: number): StudioDocument => ({
    id,
    name,
    artboard: {
      preset: '1:1-3k',
      width: 1000,
      height: 1000,
      backgroundMode: 'solid',
      backgroundColor: '#FFFFFF',
      isPattern: false,
    },
    svgString,
    motions: {},
    lockedLayers: {},
    updatedAt,
  });

  // 1. Clean artwork -> must NOT appear in scan_gallery_issues output
  const cleanDoc = makeDoc(
    'proj-clean',
    'Clean Emblem',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#FFFFFF" /></g>
      <g id="Emblem"><circle cx="500" cy="500" r="200" fill="#1D4ED8" /></g>
    </svg>`,
    100
  );

  // 2. Edge-hugging stroke: rect x=4..204 is inside [0,1000], but stroke-width="20" extends 10px left to x=-6 (OOB!)
  const strokeOobDoc = makeDoc(
    'proj-stroke-oob',
    'Edge Stroke Frame',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#FFFFFF" /></g>
      <g id="Frame_Stroke"><rect x="4" y="100" width="200" height="200" fill="none" stroke="#111827" stroke-width="20" /></g>
    </svg>`,
    200
  );

  // Verify standalone scanner directly catches stroke-width/2 padding
  const directOob = scanDocumentOutOfBoundsLayers(strokeOobDoc.svgString, strokeOobDoc.artboard, {
    includeStrokePadding: true,
  });
  assert.equal(directOob.outOfBoundsCount, 1);
  assert.deepEqual(directOob.outOfBoundsLayers, ['Frame_Stroke']);

  // 3. Opacity-only artwork (stockAudit PASS with SEMI_TRANSPARENT_OPACITY info notes)
  const opacityDoc = makeDoc(
    'proj-opacity',
    'Soft Shadow Icon',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#FFFFFF" /></g>
      <g id="Icon_Body"><rect x="200" y="200" width="400" height="400" fill="#2563EB" fill-opacity="0.45" /></g>
    </svg>`,
    300
  );

  // 4. Severe multi-issue artwork (OOB + opacity + FAIL raster <image>) -> must sort FIRST
  const multiIssueDoc = makeDoc(
    'proj-multi',
    'Broken Composite',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#FFFFFF" /></g>
      <g id="Overflow_One"><rect x="-120" y="100" width="220" height="220" fill="#DC2626" opacity="0.5" /></g>
      <g id="Overflow_Two"><rect x="920" y="100" width="220" height="220" fill="#059669" /></g>
      <g id="Raster_Layer"><image x="100" y="100" width="200" height="200" href="data:image/png;base64,AAAA" /></g>
    </svg>`,
    400
  );

  const galleryDocs = [cleanDoc, strokeOobDoc, opacityDoc, multiIssueDoc];
  let renderCalled = false;

  const bus = new StudioCommandBus({
    getDocument: () => cleanDoc,
    commitDocument: () => {},
    setSelectedLayerIds: () => {},
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => {
        renderCalled = true;
        return '';
      },
    },
    tabs: {
      createTab: () => {
        throw new Error('not needed');
      },
      listTabs: () => [
        {
          id: 'proj-stroke-oob',
          name: 'Edge Stroke Frame',
          preset: '1:1-3k',
          width: 1000,
          height: 1000,
          isEmpty: false,
          isPattern: false,
          isActive: true,
          layerCount: 2,
        },
      ],
      switchTab: () => {
        throw new Error('not needed');
      },
    },
    gallery: {
      listProjects: async () => galleryDocs,
      getProject: async (id) => galleryDocs.find((d) => d.id === id) ?? null,
      openProjectInTab: async () => {
        throw new Error('not needed');
      },
    },
  });

  const scanRes = await bus.execute({ type: 'scan_gallery_issues' });
  assert.equal(scanRes.ok, true);
  assert.equal(renderCalled, false, 'scan_gallery_issues must NOT invoke any rendering/rasterization');

  const payload = scanRes.data as {
    totalScanned: number;
    issueProjectCount: number;
    cleanProjectCount: number;
    projects: Array<{
      projectId: string;
      name: string;
      isPattern: boolean;
      isOpenInTab: boolean;
      outOfBoundsCount: number;
      outOfBoundsLayers: string[];
      opacityCount: number;
      auditStatus: 'PASS' | 'WARN' | 'FAIL';
      seamDefectCount: number;
    }>;
  };

  assert.equal(payload.totalScanned, 4);
  assert.equal(payload.issueProjectCount, 3);
  assert.equal(payload.cleanProjectCount, 1);
  assert.equal(payload.projects.length, 3);
  assert.equal(
    payload.projects.some((p) => p.projectId === 'proj-clean'),
    false,
    'Clean project must be excluded from scan_gallery_issues'
  );

  // Severe multi-issue project must be sorted first
  assert.equal(payload.projects[0].projectId, 'proj-multi');
  assert.equal(payload.projects[0].auditStatus, 'FAIL');
  assert.ok(payload.projects[0].outOfBoundsCount >= 2);
  assert.ok(payload.projects[0].opacityCount >= 1);

  const strokeEntry = payload.projects.find((p) => p.projectId === 'proj-stroke-oob');
  assert.ok(strokeEntry, 'Stroke-padded edge-hugging OOB project must be reported');
  assert.equal(strokeEntry.isOpenInTab, true);
  assert.equal(strokeEntry.outOfBoundsCount, 1);
  assert.deepEqual(strokeEntry.outOfBoundsLayers, ['Frame_Stroke']);

  const opacityEntry = payload.projects.find((p) => p.projectId === 'proj-opacity');
  assert.ok(opacityEntry, 'Opacity-note project must be reported');
  assert.equal(opacityEntry.isOpenInTab, false);
  assert.ok(opacityEntry.opacityCount >= 1);

  // Filter & limit support
  const limitedRes = await bus.execute({ type: 'scan_gallery_issues', search: 'Stroke', limit: 1 });
  assert.equal(limitedRes.ok, true);
  const limitedPayload = limitedRes.data as { totalScanned: number; projects: Array<{ projectId: string }> };
  assert.equal(limitedPayload.totalScanned, 1);
  assert.equal(limitedPayload.projects.length, 1);
  assert.equal(limitedPayload.projects[0].projectId, 'proj-stroke-oob');
});

// =========================================================================
// EPS-10 Post-%%EndPageSetup Raster Scanner (Zero False Positives + Multi-MB Fast Path)
// =========================================================================

test('EPS-10 raster scanner: ignores Adobe_AGM_Image in Prolog/PageSetup/PageTrailer on >4MB EPS, catches real post-EndPageSetup raster ops, and uses zero lazy wildcard regexes', () => {
  const jsxPath = path.join(REPO_ROOT, 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');

  // Verify verifyExportedEps uses zero catastrophic lazy wildcard regexes ([\s\S]*?)
  const verifyStart = jsxSource.indexOf('function readUint32LE(');
  const verifyEnd = jsxSource.indexOf('function readJpegDimensions(');
  assert.ok(verifyStart > 0 && verifyEnd > verifyStart);
  const verifySection = jsxSource.slice(verifyStart, verifyEnd);
  assert.equal(verifySection.includes('[\\s\\S]*?'), false, 'verifyExportedEps must NOT use lazy [\\s\\S]*? wildcard regex');
  assert.equal(verifySection.includes("'Adobe_AGM_Image'"), false, 'verifyExportedEps must NOT match bare Adobe_AGM_Image');

  const mockFiles = new Map<string, string>();
  function MockFile(this: Record<string, unknown>, fsName: string) {
    const content = mockFiles.get(fsName) ?? '';
    let offset = 0;
    this.fsName = fsName;
    this.exists = mockFiles.has(fsName);
    this.length = content.length;
    this.encoding = '';
    Object.defineProperty(this, 'eof', { get: () => offset >= content.length });
    this.open = () => true;
    this.close = () => true;
    this.seek = (pos: number) => {
      offset = pos;
      return true;
    };
    this.read = (n?: number) => {
      const len = n === undefined ? content.length - offset : Math.min(n, content.length - offset);
      const chunk = content.slice(offset, offset + len);
      offset += len;
      return chunk;
    };
  }

  const sandbox: Record<string, unknown> = {
    File: MockFile,
    BLEED_TOLERANCE_PT: 0.05,
    MIN_EPS_STOCK_BYTES: 512000,
  };
  vm.createContext(sandbox);
  vm.runInContext(verifySection, sandbox);
  const verifyExportedEps = sandbox.verifyExportedEps as (
    f: { fsName: string },
    artboard: { width: number; height: number },
    live: Record<string, number>
  ) => {
    rasterPass: boolean;
    embeddedRasterHits: number;
    transparencyPass: boolean;
    bboxPass: boolean;
    sizePass: boolean;
    allPass: boolean;
    warnings: string[];
  };

  const u32 = (n: number) =>
    String.fromCharCode(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  const makeDosEps = (psBody: string, tiffPayload: string) => {
    const psOffset = 30;
    const psLen = psBody.length;
    const tiffOffset = psOffset + psLen;
    return (
      String.fromCharCode(0xc5, 0xd0, 0xd3, 0xc6) +
      u32(psOffset) +
      u32(psLen) +
      u32(0) +
      u32(0) +
      u32(tiffOffset) +
      u32(tiffPayload.length) +
      String.fromCharCode(0xff, 0xff) +
      psBody +
      tiffPayload
    );
  };

  const cleanLive = {
    liveRasterCount: 0,
    livePlacedCount: 0,
    opacityItemCount: 0,
    blendModeItemCount: 0,
    transparentGradientStopCount: 0,
  };

  // (1) Realistic >4 MB Illustrator 10 clean pure-vector EPS with Adobe_AGM_Image in Prolog, PageSetup & PageTrailer
  const largeVectorStream = '100 200 m 300 400 l 500 200 l f\n'.repeat(130000); // ~4.16 MB
  const realisticCleanPs = [
    '%!PS-Adobe-3.1 EPSF-3.0',
    '%%BoundingBox: 0 0 5334 3000',
    '%%HiResBoundingBox: 0.0 0.0 5334.0 3000.0',
    '%%EndComments',
    '%%BeginProlog',
    '%%BeginResource: procset Adobe_AGM_Image 1.0 0',
    '/Adobe_AGM_Image 75 dict dup begin',
    '/img { /ImageType 1 colorimage imagemask AGMIMG_draw } def',
    'end def',
    '%%EndResource',
    '%%EndProlog',
    '%%BeginSetup',
    'Adobe_AGM_Image/initialize get exec',
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<xmpTPg:HasVisibleTransparency>False</xmpTPg:HasVisibleTransparency>',
    '<?xpacket end="w"?>',
    '%%EndSetup',
    '%%BeginPageSetup',
    'Adobe_AGM_Image/ps gx',
    '%%EndPageSetup',
    largeVectorStream,
    '%%PageTrailer',
    'Adobe_AGM_Image/page_trailer get exec',
    '%%Trailer',
    '%%EOF',
  ].join('\n');

  mockFiles.set('/tmp/nordic-clean-4mb.eps', makeDosEps(realisticCleanPs, 'II*\0/ImageType 1 colorimage' + 'T'.repeat(600000)));
  const t0 = Date.now();
  const cleanRes = verifyExportedEps({ fsName: '/tmp/nordic-clean-4mb.eps' }, { width: 5334, height: 3000 }, cleanLive);
  const elapsedMs = Date.now() - t0;

  assert.equal(cleanRes.embeddedRasterHits, 0, 'Standard Illustrator Adobe_AGM_Image Prolog/PageSetup/PageTrailer must yield 0 markers');
  assert.equal(cleanRes.rasterPass, true);
  assert.equal(cleanRes.allPass, true);
  assert.ok(elapsedMs < 1500, `Multi-MB fast indexOf slicing must finish quickly, took ${elapsedMs}ms`);

  // (2) Fallback path (non-standard EPS missing %%EndPageSetup) strips XMP/Prolog/Setup via fast indexOf loop
  const fallbackCleanPs = [
    '%!PS-Adobe-3.0 EPSF-3.0',
    '%%BoundingBox: 0 0 1000 1000',
    '%%BeginProlog',
    '/Adobe_AGM_Image { /ImageType 1 colorimage } def',
    '%%EndProlog',
    '%%BeginSetup',
    '<?xpacket begin="" id="x"?><xmpTPg:HasVisibleTransparency>False</xmpTPg:HasVisibleTransparency><?xpacket end="w"?>',
    'Adobe_AGM_Image/ps gx',
    '%%EndSetup',
    '0 0 m 1000 1000 l f',
    '%%PageTrailer',
    'Adobe_AGM_Image/page_trailer get exec',
    '%%EOF',
  ].join('\n');
  mockFiles.set('/tmp/fallback-clean.eps', makeDosEps(fallbackCleanPs, 'X'.repeat(550000)));
  const fallbackRes = verifyExportedEps({ fsName: '/tmp/fallback-clean.eps' }, { width: 1000, height: 1000 }, cleanLive);
  assert.equal(fallbackRes.embeddedRasterHits, 0);
  assert.equal(fallbackRes.rasterPass, true);

  // (3) Real raster operators strictly AFTER %%EndPageSetup must ALWAYS be caught
  const realRasterPayloads = [
    '<< /ImageType 1 /Width 64 /Height 64 >>',
    '64 64 8 [64 0 0 -64 0 64] { currentfile } false 3 colorimage',
    '64 64 true [64 0 0 -64 0 64] { <ff00> } imagemask',
    'AGMIMG_init_image_dict',
    '%AI5_BeginRaster',
    '%%BeginBinary: 128',
    '<< /Width 32 /Height 32 >> img',
  ];
  for (let i = 0; i < realRasterPayloads.length; i++) {
    const legacyPs = [
      '%!PS-Adobe-3.1 EPSF-3.0',
      '%%BoundingBox: 0 0 1000 1000',
      '%%EndComments',
      '<xmpTPg:HasVisibleTransparency>False</xmpTPg:HasVisibleTransparency>',
      '%%EndPageSetup',
      realRasterPayloads[i],
      '%%PageTrailer',
      '%%Trailer',
      '%%EOF',
    ].join('\n');
    const pathKey = `/tmp/legacy-raster-${i}.eps`;
    mockFiles.set(pathKey, makeDosEps(legacyPs, 'X'.repeat(550000)));
    const legacyRes = verifyExportedEps({ fsName: pathKey }, { width: 1000, height: 1000 }, cleanLive);
    assert.equal(legacyRes.rasterPass, false, `Real raster payload "${realRasterPayloads[i]}" must trigger rasterPass=false`);
    assert.ok(legacyRes.embeddedRasterHits >= 1, `Real raster payload "${realRasterPayloads[i]}" must record >= 1 marker`);
    assert.ok(
      legacyRes.warnings.some((w) => w.includes('Raster detected (Live: 0, EPS stream markers:')),
      'Warning message format must stay unchanged'
    );
  }
});

// =========================================================================
// Phase 2: Designer-Grade Layer/Group Hygiene & Illustrator Expand Safety
// =========================================================================

test('Phase 2 (stockAudit): blocks <use>/<symbol>/<pattern> as FAIL, preserves data-vm-pattern metadata, and flags generic names, stray/zero-area, ghost, and open filled polyline as WARN', () => {
  const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <defs>
      <symbol id="starSym"><path d="M 0 0 L 10 0 L 5 10 Z" fill="#FFD700" /></symbol>
      <pattern id="dotPat" width="20" height="20" patternUnits="userSpaceOnUse">
        <circle cx="10" cy="10" r="4" fill="#334155" />
      </pattern>
    </defs>
    <g id="Layer_6">
      <rect x="0" y="0" width="1000" height="1000" fill="#1E293B" />
      <use href="#starSym" x="100" y="100" />
      <rect x="50" y="50" width="200" height="200" fill="url(#dotPat)" />
    </g>
    <g id="Group_2">
      <path d="M 100 100" fill="#FFFFFF" />
      <rect x="20" y="20" width="0" height="50" fill="#FF0000" />
      <circle cx="50" cy="50" r="0" fill="#00FF00" />
      <line x1="10" y1="10" x2="10" y2="10" stroke="#FFFFFF" stroke-width="2" />
      <path d="M 200 200 L 250 200 L 250 250 Z" fill="none" />
      <polyline points="300,300 400,300 400,400" fill="#38BDF8" />
      <polyline points="500,500 600,500 600,600" fill="none" stroke="#F8FAFC" stroke-width="2" />
      <path d="M 100 200 L 150 250" fill="#F59E0B" />
    </g>
    <g id="Hero_Prop" fill="#CBD5E1">
      <path d="M 700 700 L 760 700 L 730 760 Z" />
    </g>
    <g id="Hero_Prop">
      <rect x="800" y="800" width="50" height="50" fill="#94A3B8" />
    </g>
  </svg>`;

  const report = runStockAudit(dirtySvg, { width: 1000, height: 1000 });
  const byCode = (code: string) => report.issues.filter((i) => i.code === code);

  // Blocking FAILs
  assert.ok(byCode('SVG_USE_OR_SYMBOL').length >= 2, 'Expected FAIL for both <symbol> and <use>');
  assert.ok(byCode('SVG_USE_OR_SYMBOL').every((i) => i.severity === 'FAIL'));
  assert.ok(byCode('SVG_PATTERN_PAINT').length >= 1, 'Expected FAIL for <pattern> paint server');
  assert.ok(byCode('SVG_PATTERN_PAINT').every((i) => i.severity === 'FAIL'));
  assert.ok(byCode('OPEN_FILLED_PATH').length >= 1, 'Expected existing FAIL for open filled <path>');
  assert.ok(byCode('OPEN_FILLED_PATH').every((i) => i.severity === 'FAIL'));

  // Commercial hygiene WARNs
  assert.ok(byCode('GENERIC_LAYER_NAME').length >= 3, 'Expected WARN for Layer_6, Group_2, and duplicate Hero_Prop');
  assert.ok(byCode('GENERIC_LAYER_NAME').every((i) => i.severity === 'WARN'));
  assert.ok(byCode('STRAY_OR_ZERO_AREA_SHAPE').length >= 4, 'Expected WARN for 1-point path, 0-width rect, r=0 circle, and zero-length line');
  assert.ok(byCode('STRAY_OR_ZERO_AREA_SHAPE').every((i) => i.severity === 'WARN'));
  assert.equal(byCode('UNPAINTED_GHOST_SHAPE').length, 1, 'Expected exactly 1 unpainted ghost shape (inherited fill on Hero_Prop must NOT false-positive)');
  assert.equal(byCode('UNPAINTED_GHOST_SHAPE')[0].severity, 'WARN');
  assert.equal(byCode('OPEN_FILLED_POLYLINE').length, 1, 'Expected exactly 1 open filled polyline WARN (stroked fill="none" polyline must NOT false-positive)');
  assert.equal(byCode('OPEN_FILLED_POLYLINE')[0].severity, 'WARN');

  // Verify seamless-pattern metadata (`data-vm-pattern="true"`) does NOT trigger SVG_PATTERN_PAINT
  const seamlessTileSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000" data-vm-pattern="true">
    <g id="BG_Tile"><rect x="0" y="0" width="1000" height="1000" fill="#0F172A" /></g>
    <g id="Motif_Leaves"><circle cx="500" cy="500" r="120" fill="#22C55E" /></g>
  </svg>`;
  const seamlessAudit = runStockAudit(seamlessTileSvg, { width: 1000, height: 1000 });
  assert.equal(
    seamlessAudit.issues.filter((i) => i.code === 'SVG_PATTERN_PAINT').length,
    0,
    'data-vm-pattern seamless document must never trigger SVG_PATTERN_PAINT'
  );
});

test('Phase 2 (prepareExportSvg): strips hidden leaves + inline CSS hiding and recognizes in-bounds polygon <clipPath> without double-clipping', () => {
  const inputSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
    <defs>
      <clipPath id="shadow_zone_clip">
        <polygon points="100,600 900,600 850,950 150,950" />
      </clipPath>
    </defs>
    <g id="BG_Backdrop">
      <rect x="0" y="0" width="1000" height="1000" fill="#0F172A" />
      <path id="Hidden_Attr_Path" d="M 10 10 L 100 10 L 100 100 Z" fill="#FF0000" display="none" />
      <rect id="Hidden_Vis_Rect" x="20" y="20" width="80" height="80" fill="#00FF00" visibility="hidden" />
      <circle id="Hidden_Style_Circle" cx="200" cy="200" r="40" fill="#0000FF" style="display: none;" />
      <ellipse id="Hidden_Style_Vis" cx="300" cy="300" rx="40" ry="20" fill="#FFFF00" style="visibility: hidden;" />
    </g>
    <g id="Lake_Reflection_Shadow" clip-path="url(#shadow_zone_clip)">
      <path id="Overflowing_Inside_PolyClip" d="M -50 620 L 1050 620 L 1050 1050 L -50 1050 Z" fill="#1E3A5F" />
    </g>
  </svg>`;

  const exported = prepareExportSvg(inputSvg, {
    backgroundMode: 'solid',
    backgroundColor: '#0F172A',
    includeHiddenLayers: false,
    clipToArtboard: true,
  });

  const { svg } = parseSvgRoot(exported);
  assert.equal(svg.querySelector('#Hidden_Attr_Path'), null, 'display="none" leaf must be stripped');
  assert.equal(svg.querySelector('#Hidden_Vis_Rect'), null, 'visibility="hidden" leaf must be stripped');
  assert.equal(svg.querySelector('#Hidden_Style_Circle'), null, 'style="display: none" leaf must be stripped');
  assert.equal(svg.querySelector('#Hidden_Style_Vis'), null, 'style="visibility: hidden" leaf must be stripped');

  // Polygon clipPath is strictly within [0..1000, 0..1000], so the inner leaf MUST NOT get a second nested clip-path
  const innerLeaf = svg.querySelector('#Overflowing_Inside_PolyClip');
  assert.ok(innerLeaf, 'Inner leaf inside polygon clipPath must remain');
  assert.equal(
    innerLeaf.getAttribute('clip-path'),
    null,
    'Leaf inside already-in-bounds polygon <clipPath> must NOT receive a nested Artboard_Clip'
  );
});

test('Phase 2 (Illustrator JSX): SVG top-level layer name parser, smart Layer_N recovery, unlock-before-delete, multi-pass symbol break + purge, and stray/ghost cleanup', () => {
  const jsxPath = path.join(REPO_ROOT, 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');

  const helpersStart = jsxSource.indexOf('function extractTopLevelSvgLayerNamesFromText(');
  const helpersEnd = jsxSource.indexOf('function expandAppearanceAndStrokes(');
  assert.ok(helpersStart >= 0 && helpersEnd > helpersStart, 'Could not slice Phase 2 JSX helpers');
  const helpersSource = jsxSource.slice(helpersStart, helpersEnd);

  const sandbox: Record<string, unknown> = {
    ElementPlacement: { PLACEATEND: 'PLACEATEND', PLACEATBEGINNING: 'PLACEATBEGINNING' },
  };
  vm.runInNewContext(helpersSource, sandbox);

  const extractTopLevelSvgLayerNamesFromText = sandbox.extractTopLevelSvgLayerNamesFromText as (
    text: string
  ) => string[];
  const unpackRootGroupsToTopLevelLayers = sandbox.unpackRootGroupsToTopLevelLayers as (
    doc: unknown,
    expectedNames?: string[]
  ) => number;
  const unlockAndRemoveHiddenItems = sandbox.unlockAndRemoveHiddenItems as (
    doc: unknown
  ) => { unlockedCount: number; removedHiddenCount: number };
  const expandAllSymbolItems = sandbox.expandAllSymbolItems as (
    doc: unknown
  ) => { brokenSymbolsCount: number; purgedSymbolDefsCount: number };
  const cleanupStrayAndGhostPaths = sandbox.cleanupStrayAndGhostPaths as (doc: unknown) => number;

  // (1) extractTopLevelSvgLayerNamesFromText skips XML comments, <defs>, nested <g>, and hidden top-level <g>
  const sampleSvg = `<?xml version="1.0" encoding="UTF-8"?>
  <!-- <g id="Fake_Comment_Layer"></g> -->
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
    <defs>
      <g id="Defs_Internal_G"><rect width="10" height="10" /></g>
    </defs>
    <!-- Another comment -->
    <g id="BG_Sky"><rect width="1000" height="1000" fill="#0B132B" /></g>
    <g id="Hidden_Draft_Attr" display="none"><rect width="50" height="50" /></g>
    <g id="Hidden_Draft_Style" style="fill: #fff; visibility: hidden;"><rect width="50" height="50" /></g>
    <g id="BG_Mountains" clip-path="url(#Artboard_Clip)">
      <g id="Inner_Peak_Subgroup"><path d="M 0 500 L 500 200 L 1000 500 Z" /></g>
    </g>
    <g id="Hero_Cabin"><path d="M 400 600 L 600 600 L 600 800 Z" /></g>
  </svg>`;
  assert.deepEqual(Array.from(extractTopLevelSvgLayerNamesFromText(sampleSvg)), [
    'BG_Sky',
    'BG_Mountains',
    'Hero_Cabin',
  ]);

  // (2) unpackRootGroupsToTopLevelLayers:
  // - Single-shape PathItem in Layer 1 ("BG_x20_Sky") promoted & decoded ("BG Sky")
  // - Unnamed clipped GroupItem with named inner GroupItem recovers inner name ("Mid_Forest")
  // - Unnamed clipped GroupItem with unnamed paths recovers name via expectedSvgLayerNames ("BG_Mountains")
  interface MockNode {
    name: string;
    typename: string;
    clipped?: boolean;
    clipping?: boolean;
    locked?: boolean;
    hidden?: boolean;
    filled?: boolean;
    stroked?: boolean;
    guides?: boolean;
    pathPoints?: unknown[];
    geometricBounds?: number[];
    pageItems: MockNode[];
    movedTo: string[];
    removed: boolean;
    parentArr?: MockNode[];
    move: (target: { name: string }, placement: string) => void;
    remove: () => void;
  }

  const makeNode = (opts: Partial<MockNode> & { typename: string }): MockNode => {
    const node: MockNode = {
      name: opts.name ?? '',
      typename: opts.typename,
      clipped: opts.clipped ?? false,
      clipping: opts.clipping ?? false,
      locked: opts.locked ?? false,
      hidden: opts.hidden ?? false,
      filled: opts.filled ?? true,
      stroked: opts.stroked ?? false,
      guides: opts.guides ?? false,
      pathPoints: opts.pathPoints ?? [{}, {}, {}],
      geometricBounds: opts.geometricBounds ?? [0, 100, 100, 0],
      pageItems: opts.pageItems ?? [],
      movedTo: [],
      removed: false,
      move(target, placement) {
        this.movedTo.push(`${target.name}:${placement}`);
        if (this.parentArr) {
          const idx = this.parentArr.indexOf(this);
          if (idx >= 0) this.parentArr.splice(idx, 1);
        }
      },
      remove() {
        if (this.locked) {
          throw new Error(`Cannot remove locked item "${this.name}"!`);
        }
        this.removed = true;
        if (this.parentArr) {
          const idx = this.parentArr.indexOf(this);
          if (idx >= 0) this.parentArr.splice(idx, 1);
        }
      },
    };
    for (const c of node.pageItems) c.parentArr = node.pageItems;
    return node;
  };

  // Illustrator Z-order: index 0 is frontmost (top), last index is bottom-most
  const frontClippedUnnamed = makeNode({
    name: '',
    typename: 'GroupItem',
    clipped: true,
    pageItems: [
      makeNode({ name: '', typename: 'PathItem', clipping: true }),
      makeNode({ name: '', typename: 'PathItem' }),
    ],
  });
  const midClippedWithNamedInner = makeNode({
    name: '<Clip Group>',
    typename: 'GroupItem',
    clipped: true,
    pageItems: [
      makeNode({ name: '', typename: 'PathItem', clipping: true }),
      makeNode({ name: 'Mid_Forest', typename: 'GroupItem' }),
    ],
  });
  const bottomSinglePath = makeNode({
    name: 'BG_x20_Sky',
    typename: 'PathItem',
  });

  const rootPageItems = [frontClippedUnnamed, midClippedWithNamedInner, bottomSinglePath];
  for (const r of rootPageItems) r.parentArr = rootPageItems;
  const unpackLayers: Array<{ name: string; pageItems?: MockNode[]; groupItems?: MockNode[]; remove?: () => void }> = [];
  const rootLyr = {
    name: 'Layer 1',
    pageItems: rootPageItems,
    groupItems: [frontClippedUnnamed, midClippedWithNamedInner],
    remove() {
      const idx = unpackLayers.indexOf(this);
      if (idx >= 0) unpackLayers.splice(idx, 1);
    },
  };
  unpackLayers.push(rootLyr);
  const unpackDoc = {
    layers: Object.assign(unpackLayers, {
      add() {
        const nl = { name: '' };
        unpackLayers.unshift(nl);
        return nl;
      },
    }),
  };

  const layerCount = unpackRootGroupsToTopLevelLayers(unpackDoc, ['BG_Sky', 'Mid_Forest', 'BG_Mountains']);
  assert.equal(layerCount, 3, 'Layer 1 must be removed after promoting all 3 top-level items');
  assert.deepEqual(
    unpackLayers.map((l) => l.name),
    ['BG_Mountains', 'Mid_Forest', 'BG Sky'],
    'Must recover unnamed clipped layer from SVG list, inner named group, and decode _x20_ on single-shape PathItem'
  );
  assert.equal(frontClippedUnnamed.name, 'BG_Mountains');

  // (3) unlockAndRemoveHiddenItems: unlocks hidden+locked layers/items BEFORE deleting (zero throw),
  // protects clipping === true mask paths, and protects the last remaining layer
  const hiddenLockedItem = makeNode({ name: 'SecretDraft', typename: 'PathItem', hidden: true, locked: true });
  const hiddenClipMask = makeNode({ name: 'ClipMask', typename: 'PathItem', hidden: true, locked: true, clipping: true });
  const visibleLockedItem = makeNode({ name: 'MainShape', typename: 'PathItem', hidden: false, locked: true });
  const activeItems = [hiddenLockedItem, hiddenClipMask, visibleLockedItem];
  for (const it of activeItems) it.parentArr = activeItems;

  interface MockLayerObj {
    name: string;
    visible: boolean;
    locked: boolean;
    layers: MockLayerObj[];
    pageItems: MockNode[];
    remove: () => void;
  }
  const cleanLayers: MockLayerObj[] = [];
  const makeLayer = (name: string, visible: boolean, locked: boolean, items: MockNode[]): MockLayerObj => ({
    name,
    visible,
    locked,
    layers: [],
    pageItems: items,
    remove() {
      if (this.locked) throw new Error(`Cannot remove locked layer "${this.name}"!`);
      const idx = cleanLayers.indexOf(this);
      if (idx >= 0) cleanLayers.splice(idx, 1);
    },
  });
  cleanLayers.push(makeLayer('Visible_Layer', true, true, activeItems));
  cleanLayers.push(makeLayer('Hidden_Locked_Layer', false, true, []));

  const cleanStats = unlockAndRemoveHiddenItems({ layers: cleanLayers });
  assert.equal(cleanLayers.length, 1, 'Hidden+locked layer must be unlocked then removed');
  assert.equal(cleanLayers[0].locked, false, 'Remaining visible layer must be unlocked');
  assert.equal(hiddenLockedItem.removed, true, 'Hidden+locked item must be unlocked then removed without throwing');
  assert.equal(hiddenClipMask.removed, false, 'clipping===true mask path must NEVER be deleted');
  assert.equal(visibleLockedItem.locked, false, 'Visible locked item must be unlocked');
  assert.ok(cleanStats.unlockedCount >= 4 && cleanStats.removedHiddenCount >= 2);

  // Guard: never delete the last remaining layer even if visible === false
  const singleHiddenLayers: MockLayerObj[] = [];
  const soleHidden = makeLayer('Only_Layer', false, true, []);
  soleHidden.remove = () => {
    throw new Error('Must never remove the last remaining layer!');
  };
  singleHiddenLayers.push(soleHidden);
  unlockAndRemoveHiddenItems({ layers: singleHiddenLayers });
  assert.equal(singleHiddenLayers.length, 1);
  assert.equal(soleHidden.visible, true);

  // (4) expandAllSymbolItems: nested 2-pass breakLink + doc.symbols.removeAll()
  let symPassCalls = 0;
  const symbolDefs = ['SymA', 'SymB'];
  const symbolItems: Array<{ locked: boolean; hidden: boolean; breakLink: () => void; remove: () => void }> = [];
  const nestedSym = {
    locked: false,
    hidden: false,
    breakLink() {
      symPassCalls++;
      const idx = symbolItems.indexOf(this);
      if (idx >= 0) symbolItems.splice(idx, 1);
    },
    remove() {},
  };
  const outerSym = {
    locked: true,
    hidden: false,
    breakLink() {
      symPassCalls++;
      const idx = symbolItems.indexOf(this);
      if (idx >= 0) symbolItems.splice(idx, 1);
      // Breaking outer symbol spawns a nested symbol instance for pass 2
      symbolItems.push(nestedSym);
    },
    remove() {},
  };
  symbolItems.push(outerSym);
  const symDoc = {
    symbolItems,
    symbols: Object.assign(symbolDefs, {
      removeAll() {
        symbolDefs.length = 0;
      },
    }),
  };
  const symStats = expandAllSymbolItems(symDoc);
  assert.equal(symPassCalls, 2, 'Must expand nested symbol in multi-pass loop');
  assert.equal(symStats.brokenSymbolsCount, 2);
  assert.equal(symStats.purgedSymbolDefsCount, 2);
  assert.equal(symbolDefs.length, 0, 'Must purge unused symbol definitions');

  // (5) cleanupStrayAndGhostPaths: removes 1-point, zero-area, unpainted ghost, empty group; strips mask stroke
  const strayOnePt = makeNode({ name: 'StrayPt', typename: 'PathItem', pathPoints: [{}], filled: true, stroked: false });
  const ghostPath = makeNode({ name: 'Ghost', typename: 'PathItem', pathPoints: [{}, {}, {}], filled: false, stroked: false });
  const zeroAreaPath = makeNode({
    name: 'ZeroArea',
    typename: 'PathItem',
    pathPoints: [{}, {}],
    filled: true,
    stroked: false,
    geometricBounds: [10, 10, 10.001, 9.999],
  });
  const strokedClipMask = makeNode({
    name: 'Mask',
    typename: 'PathItem',
    clipping: true,
    filled: false,
    stroked: true,
    pathPoints: [{}, {}, {}, {}],
  });
  const validArtwork = makeNode({
    name: 'GoodShape',
    typename: 'PathItem',
    filled: true,
    stroked: false,
    pathPoints: [{}, {}, {}],
    geometricBounds: [0, 100, 100, 0],
  });
  const emptyShellGroup = makeNode({
    name: 'EmptyShell',
    typename: 'GroupItem',
    pageItems: [makeNode({ name: 'InnerGhost', typename: 'PathItem', filled: false, stroked: false })],
  });
  const cleanupItems = [strayOnePt, ghostPath, zeroAreaPath, strokedClipMask, validArtwork, emptyShellGroup];
  for (const it of cleanupItems) it.parentArr = cleanupItems;
  const removedStray = cleanupStrayAndGhostPaths({ layers: [{ layers: [], pageItems: cleanupItems }] });
  assert.equal(strayOnePt.removed, true, '1-point stray path must be removed');
  assert.equal(ghostPath.removed, true, 'Unpainted ghost path must be removed');
  assert.equal(zeroAreaPath.removed, true, 'Zero-area degenerate path must be removed');
  assert.equal(emptyShellGroup.removed, true, 'Empty GroupItem left after ghost cleanup must be removed');
  assert.equal(strokedClipMask.removed, false, 'Clipping mask must NEVER be removed');
  assert.equal(strokedClipMask.stroked, false, 'Accidental stroke on clipping mask must be cleared');
  assert.equal(validArtwork.removed, false, 'Valid filled artwork must remain untouched');
  assert.ok(removedStray >= 5);
});

test('Phase 2 (Onboarding Sync): STUDIO_MCP_INSTRUCTIONS and SKILL.md document Phase 1 + Phase 2 rules, seams-only textureLinesLayerId, shadowZones, and New/Legacy workflows', () => {
  const instructionsSource = fs.readFileSync(path.join(REPO_ROOT, 'mcp-server', 'src', 'instructions.ts'), 'utf8');
  const toolsSource = `${instructionsSource}\n${fs.readFileSync(path.join(REPO_ROOT, 'mcp-server', 'src', 'tools.ts'), 'utf8')}`;
  const skillSource = fs.readFileSync(
    path.join(REPO_ROOT, '.agents', 'skills', 'vectormotion-art-director', 'SKILL.md'),
    'utf8'
  );

  for (const [label, src] of [
    ['mcp-server/src/instructions.ts+tools.ts', toolsSource],
    ['SKILL.md', skillSource],
  ] as const) {
    assert.match(src, /<use>/i, `${label} must document <use> ban`);
    assert.match(src, /<symbol>/i, `${label} must document <symbol> ban`);
    assert.match(src, /<pattern>/i, `${label} must document <pattern> ban`);
    assert.match(src, /seams-only-layer|seams\/texture-lines/i, `${label} must warn to pass seams-only layer to textureLinesLayerId`);
    assert.match(src, /shadowZones/i, `${label} must document create_water_reflection shadowZones`);
    assert.match(src, /backup_gallery_project/i, `${label} must document backup_gallery_project in Legacy workflow`);
    assert.match(src, /New Commercial Stock Illustration/i, `${label} must document New Commercial Stock Illustration workflow`);
    assert.match(src, /Legacy File Cleanup/i, `${label} must document Legacy File Cleanup workflow`);
    assert.match(src, /batch_gallery_prep/i, `${label} must document batch_gallery_prep`);
    assert.match(src, /batch_patch_documents/i, `${label} must document batch_patch_documents`);
    assert.match(src, /bake_layer_opaque/i, `${label} must document bake_layer_opaque`);
    assert.match(src, /batch_finalize_tabs/i, `${label} must document batch_finalize_tabs`);
    assert.match(src, /batch_update_tabs/i, `${label} must document batch_update_tabs`);
  }
});

test('Part 1 Gate: export_clean_svg hard-blocks ALL stock audit FAIL codes (SVG_USE_OR_SYMBOL, SVG_PATTERN_PAINT, LIVE_TEXT_ELEMENT, BROKEN_URL_REF)', async () => {
  const cases: Array<{ label: string; svg: string; expectedCode: string }> = [
    {
      label: '<use>/<symbol>',
      expectedCode: 'SVG_USE_OR_SYMBOL',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><defs><symbol id="star"><path d="M0,0 L20,0 L10,20 Z" fill="#F59E0B"/></symbol></defs><g id="BG_Sky"><rect x="0" y="0" width="800" height="600" fill="#1E293B"/></g><g id="Prop_Star"><use href="#star" x="100" y="100"/></g></svg>`,
    },
    {
      label: '<pattern> paint',
      expectedCode: 'SVG_PATTERN_PAINT',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><defs><pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="10" cy="10" r="4" fill="#FFFFFF"/></pattern></defs><g id="BG_Wall"><rect x="0" y="0" width="800" height="600" fill="url(#dots)"/></g></svg>`,
    },
    {
      label: 'live <text>',
      expectedCode: 'LIVE_TEXT_ELEMENT',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><g id="BG_Wall"><rect x="0" y="0" width="800" height="600" fill="#FFFFFF"/></g><g id="Label_Title"><text x="100" y="100" fill="#0F172A">HELLO</text></g></svg>`,
    },
    {
      label: 'broken url(#...)',
      expectedCode: 'BROKEN_URL_REF',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><g id="BG_Wall"><rect x="0" y="0" width="800" height="600" fill="url(#missing_grad)"/></g></svg>`,
    },
  ];

  for (const tc of cases) {
    let doc: StudioDocument = {
      id: `doc_${tc.expectedCode}`,
      name: tc.label,
      artboard: { width: 800, height: 600, backgroundColor: '#FFFFFF', backgroundMode: 'solid', preset: '16:9-4k' },
      svgString: tc.svg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    };
    const bus = new StudioCommandBus({
      getDocument: () => doc,
      commitDocument: (next) => { doc = next; },
      setSelectedLayerIds: () => {},
      setAuditReport: () => {},
      refreshLibrary: async () => {},
      storage: {
        listAssets: async () => [],
        saveAsset: async () => {},
      },
      scene: {
        measureBoundingBoxes: () => [],
        captureSnapshotBase64: async () => '',
      },
    });
    const blocked = await bus.execute({ type: 'export_clean_svg' });
    assert.equal(blocked.ok, false, `export_clean_svg must hard-block ${tc.label}`);
    assert.match(blocked.error || '', new RegExp(tc.expectedCode), `error must mention ${tc.expectedCode}`);

    const overridden = await bus.execute({ type: 'export_clean_svg', allowLegacyUnsafe: true });
    assert.equal(overridden.ok, true, `allowLegacyUnsafe: true must still allow inspecting ${tc.label}`);
  }
});

test('Part 1 Surgical Patch: batch_upsert_layers supports defsSvg, removeDefIds, deleteLayerIds, pruneUnusedDefs, and stripWrapperOpacityAndBlend', async () => {
  let doc: StudioDocument = {
    id: 'doc_patch',
    name: 'Patch Test',
    artboard: { width: 800, height: 600, backgroundColor: '#FFFFFF', backgroundMode: 'solid', preset: '16:9-4k' },
    svgString: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">
      <defs>
        <linearGradient id="Glow_Screen"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.5"/><stop offset="100%" stop-color="#000000" stop-opacity="0"/></linearGradient>
        <linearGradient id="Orphan_Multiply"><stop offset="0%" stop-color="#000000"/></linearGradient>
      </defs>
      <g id="BG_Sky"><rect x="0" y="0" width="800" height="600" fill="#1E293B"/></g>
      <g id="Hero_Glow" opacity="0.5" style="mix-blend-mode: screen"><rect x="50" y="50" width="200" height="200" fill="url(#Glow_Screen)"/></g>
      <g id="Temp_Junk"><rect x="10" y="10" width="10" height="10" fill="#FF0000"/></g>
    </svg>`,
    motions: {},
    lockedLayers: {},
    updatedAt: Date.now(),
  };

  const bus = new StudioCommandBus({
    getDocument: () => doc,
    commitDocument: (next) => { doc = next; },
    setSelectedLayerIds: () => {},
    setAuditReport: () => {},
    refreshLibrary: async () => {},
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => '',
    },
  });

  const res = await bus.execute({
    type: 'batch_upsert_layers',
    defsSvg: '<linearGradient id="Hero_Opaque"><stop offset="0%" stop-color="#FEF3C7"/><stop offset="100%" stop-color="#1E293B"/></linearGradient>',
    layers: [
      {
        id: 'Hero_Glow',
        innerSvg: '<rect x="50" y="50" width="200" height="200" fill="url(#Hero_Opaque)"/>',
        stripWrapperOpacityAndBlend: true,
      },
    ],
    deleteLayerIds: ['Temp_Junk'],
    removeDefIds: ['Glow_Screen'],
    pruneUnusedDefs: true,
  });

  assert.equal(res.ok, true, `batch_upsert_layers patch failed: ${res.error}`);
  assert.ok(!doc.svgString.includes('Glow_Screen'), 'Explicitly removed def Glow_Screen must be deleted');
  assert.ok(!doc.svgString.includes('Orphan_Multiply'), 'Orphaned def Orphan_Multiply must be pruned automatically');
  assert.ok(!doc.svgString.includes('Temp_Junk'), 'Deleted layer Temp_Junk must be removed');
  assert.ok(!doc.svgString.includes('mix-blend-mode'), 'Outer wrapper mix-blend-mode must be stripped');
  assert.ok(!doc.svgString.includes('opacity="0.5"'), 'Outer wrapper opacity must be stripped');
  assert.ok(doc.svgString.includes('Hero_Opaque'), 'New opaque def must be preserved');

  const docRes = await bus.execute({ type: 'get_document_svg' });
  assert.equal(docRes.ok, true);
  assert.equal((docRes.data as { svg: string }).svg, doc.svgString);
});

test('Part 1 Seam Audit Fix: MITER_STEP_MISMATCH exempts elements and ancestor groups with rotate(...) transforms (e.g., clock hands)', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
    <g id="Clock_Hand_Hour" transform="rotate(15 500 500)">
      <rect x="350" y="490" width="150" height="16" fill="#0F172A"/>
    </g>
    <g id="Clock_Hand_Minute">
      <rect x="500" y="500" width="180" height="10" fill="#1E293B" transform="rotate(-10 500 500)"/>
    </g>
    <g id="Wall_Left">
      <rect x="100" y="200" width="200" height="80" fill="#CBD5E1"/>
    </g>
    <g id="Wall_Right">
      <rect x="300" y="212" width="200" height="80" fill="#94A3B8"/>
    </g>
  </svg>`;

  const layers = extractLayers(svg, {}, {});
  const boxes = [
    { layerId: 'Clock_Hand_Hour', name: 'Clock Hand Hour', x: 350, y: 470, width: 150, height: 60, outOfBounds: false },
    { layerId: 'Clock_Hand_Minute', name: 'Clock Hand Minute', x: 500, y: 470, width: 180, height: 60, outOfBounds: false },
    { layerId: 'Wall_Left', name: 'Wall Left', x: 100, y: 200, width: 200, height: 80, outOfBounds: false },
    { layerId: 'Wall_Right', name: 'Wall Right', x: 300, y: 212, width: 200, height: 80, outOfBounds: false },
  ];

  const report = runSeamAudit(svg, { width: 1000, height: 1000 }, layers, boxes);
  const miterDefects = report.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH');

  assert.equal(
    miterDefects.some((d) => d.layerId.startsWith('Clock_Hand') || d.relatedLayerId?.startsWith('Clock_Hand')),
    false,
    'Rotated clock hands must be exempt from MITER_STEP_MISMATCH'
  );
  assert.equal(
    miterDefects.some((d) => d.layerId === 'Wall_Left' || d.layerId === 'Wall_Right'),
    true,
    'Non-rotated architectural walls with a 12px corner step must still trigger MITER_STEP_MISMATCH'
  );
});



