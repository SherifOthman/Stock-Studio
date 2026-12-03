import '../helpers/domEnv';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { runSeamAudit } from '../../src/core/audit/seamAudit';
import { runStockAudit } from '../../src/core/audit/stockAudit';
import {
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

test('Bug #1 & #2: Illustrator .jsx backup exists, unpacks plain groups while preserving clipped/translucent/blended groups, and fails EPS verdict on embedded rasters', () => {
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
    opacity?: number;
    blendingMode?: string;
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
      opacity: opts.opacity ?? 100,
      blendingMode: opts.blendingMode ?? 'NORMAL',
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
    opacity: 100,
    blendingMode: 'NORMAL',
    pageItems: [plainChild],
  });

  const clippedChild = makeMockItem({ name: 'MaskPath', typename: 'PathItem' });
  const clippedGroup = makeMockItem({
    name: 'Water_Reflection',
    typename: 'GroupItem',
    clipped: true,
    opacity: 100,
    blendingMode: 'NORMAL',
    pageItems: [clippedChild],
  });

  const translucentChild = makeMockItem({ name: 'GlassPane', typename: 'PathItem' });
  const translucentGroup = makeMockItem({
    name: 'Glass_Tint',
    typename: 'GroupItem',
    clipped: false,
    opacity: 45,
    blendingMode: 'NORMAL',
    pageItems: [translucentChild],
  });

  const screenChild = makeMockItem({ name: 'GlowCircle', typename: 'PathItem' });
  const screenGroup = makeMockItem({
    name: 'Sun_Glow_Screen',
    typename: 'GroupItem',
    clipped: false,
    opacity: 100,
    blendingMode: 'SCREEN',
    pageItems: [screenChild],
  });

  const rootItems = [plainGroup, clippedGroup, translucentGroup, screenGroup];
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
    BlendModes: { NORMAL: 'NORMAL', SCREEN: 'SCREEN', MULTIPLY: 'MULTIPLY' },
    ElementPlacement: { PLACEATEND: 'PLACEATEND', PLACEATBEGINNING: 'PLACEATBEGINNING' },
    mockDoc,
    resultCount: 0,
  };
  vm.runInNewContext(`${unpackFnSource}\nresultCount = unpackRootGroupsToTopLevelLayers(mockDoc);`, sandbox);

  assert.equal(sandbox.resultCount, 4);
  // Plain group was unpacked (child moved, empty shell removed)
  assert.deepEqual(plainChild.movedTo, ['BG_Sky:PLACEATBEGINNING']);
  assert.equal(plainGroup.removed, true);
  // Clipped, translucent, and blended groups were moved intact into their promoted Layer
  assert.deepEqual(clippedGroup.movedTo, ['Water_Reflection:PLACEATBEGINNING']);
  assert.equal(clippedGroup.removed, false);
  assert.deepEqual(clippedChild.movedTo, []);

  assert.deepEqual(translucentGroup.movedTo, ['Glass_Tint:PLACEATBEGINNING']);
  assert.equal(translucentGroup.removed, false);

  assert.deepEqual(screenGroup.movedTo, ['Sun_Glow_Screen:PLACEATBEGINNING']);
  assert.equal(screenGroup.removed, false);

  // Bug #2: Verify EPS-10 completion verdict gates pass count on embeddedRasterCount === 0
  assert.match(jsxSource, /var\s+embeddedRasters\s*=\s*r\.epsAudit\.embeddedRasterCount/);
  assert.match(
    jsxSource,
    /r\.epsAudit\.exists\s*&&\s*liveTotalRasters\s*===\s*0\s*&&\s*embeddedRasters\s*===\s*0/
  );
  assert.match(jsxSource, /FAIL\s*—\s*Rasterization Detected/);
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

  // 2. Overflowing unclipped blended leaf receives leaf-level clip-path directly
  const overflowLeaf = svg.querySelector('#Overflow_Sun_Screen');
  assert.ok(overflowLeaf?.getAttribute('clip-path')?.startsWith('url(#Artboard_Clip'));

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

  // 6. Transformed overflowing group receives an inverse-transformed polygon clipPath
  const rotatedCloud = svg.querySelector('#Rotated_Cloud');
  const rotatedClipRef = rotatedCloud?.getAttribute('clip-path') || '';
  assert.match(rotatedClipRef, /^url\(#Artboard_Clip_\d+\)$/);
  const clipId = rotatedClipRef.slice(5, -1);
  const clipEl = svg.querySelector(`#${clipId}`);
  assert.ok(clipEl?.querySelector('polygon'), 'Transformed group clipPath should use inverse-transformed <polygon>');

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
