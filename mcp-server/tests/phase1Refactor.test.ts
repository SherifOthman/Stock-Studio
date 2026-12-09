import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { checkDistFreshness } from '../src/distFreshness.js';
import { runRevolveProfile } from '../src/formEngine.js';
import { runProjectShadow, withPaperScope } from '../src/geometryEngine.js';
import { runBlendPaths } from '../src/vectorToolsEngine.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { batchUpsertLayersSvg } from '../../src/core/document/svgEngine.js';
import type { LayerBoundingBox, VectorLayerMeta } from '../../src/core/types.js';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new () => { window: { DOMParser: typeof DOMParser; XMLSerializer: typeof XMLSerializer } };
};
const jsdomWindow = new JSDOM().window;
if (typeof globalThis.DOMParser === 'undefined') {
  globalThis.DOMParser = jsdomWindow.DOMParser;
}
if (typeof globalThis.XMLSerializer === 'undefined') {
  globalThis.XMLSerializer = jsdomWindow.XMLSerializer;
}

test('Phase 1A: checkDistFreshness detects fresh vs stale compiled dist/', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-dist-check-'));
  try {
    const mcpDir = path.join(tmpRoot, 'mcp-server');
    const srcDir = path.join(mcpDir, 'src');
    const distDir = path.join(mcpDir, 'dist');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(distDir, { recursive: true });

    const srcFile = path.join(srcDir, 'index.ts');
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"name":"root"}\n', 'utf8');
    fs.writeFileSync(path.join(mcpDir, 'package.json'), '{"name":"mcp"}\n', 'utf8');
    fs.writeFileSync(srcFile, 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(distDir, 'index.js'), 'export * from "./mcp-server/src/index.js";\n', 'utf8');
    const builtAtMs = Date.now() + 5000;
    fs.writeFileSync(
      path.join(distDir, '.build-meta.json'),
      JSON.stringify({ builtAtIso: new Date(builtAtMs).toISOString(), builtAtMs, maxSourceMtimeMs: builtAtMs, sourceFileCount: 1 }),
      'utf8'
    );

    const fresh = checkDistFreshness(mcpDir);
    assert.equal(fresh.isFresh, true, `Expected fresh dist, got: ${JSON.stringify(fresh)}`);

    // Touch source file into the future -> must be flagged stale
    const futureDate = new Date(builtAtMs + 10_000);
    fs.utimesSync(srcFile, futureDate, futureDate);
    const stale = checkDistFreshness(mcpDir);
    assert.equal(stale.isFresh, false, 'Expected stale dist after editing src/index.ts');
    assert.ok((stale.newestSourceFile ?? '').includes('index.ts'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 1A: stockAudit enforces <clipPath> as FAIL and removes false-positive terrain & semantic child warnings', () => {
  const clippedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <defs><clipPath id="bad_clip"><rect x="0" y="0" width="5334" height="3000" /></clipPath></defs>
    <g id="BG_Sky"><rect x="0" y="0" width="5334" height="3000" fill="#1E3A8A" /></g>
    <g id="Clipped_Box" clip-path="url(#bad_clip)"><rect x="100" y="100" width="400" height="400" fill="#F59E0B" /></g>
  </svg>`;
  const clipReport = runStockAudit(clippedSvg, { width: 5334, height: 3000 });
  assert.ok(
    clipReport.issues.some((i) => i.code === 'CLIP_OR_MASK_COMPLEXITY' && i.severity === 'FAIL'),
    `Expected CLIP_OR_MASK_COMPLEXITY FAIL, got: ${JSON.stringify(clipReport.issues)}`
  );

  // Clean wide terrain layer + parent prop group with semantic single-shape sub-layers -> 0 FAIL, 0 WARN
  const cleanScene = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <g id="BG_Sky"><rect x="0" y="0" width="5334" height="3000" fill="#38BDF8" /></g>
    <g id="Terrain_Cliff_Ridge"><path d="M 0 1800 L 2800 1700 L 2800 3000 L 0 3000 Z" fill="#B45309" /></g>
    <g id="Hero_Amphora">
      <g id="Amphora_Body"><rect x="1200" y="1200" width="320" height="480" fill="#C2410C" /></g>
      <g id="Amphora_Rim"><rect x="1240" y="1160" width="240" height="40" fill="#9A3412" /></g>
    </g>
  </svg>`;
  const cleanReport = runStockAudit(cleanScene, { width: 5334, height: 3000 });
  assert.equal(cleanReport.hazardCount.fail, 0, `Unexpected FAILs: ${JSON.stringify(cleanReport.issues)}`);
  assert.equal(cleanReport.hazardCount.warn, 0, `Unexpected WARNs: ${JSON.stringify(cleanReport.issues)}`);
});

test('Phase 1B: revolve_profile materialBands clips geometrically with ZERO <clipPath>', () => {
  const res = runRevolveProfile({
    cx: 1200,
    baseY: 840,
    profile: [
      { y: 0, r: 85 },
      { y: 120, r: 120 },
      { y: 320, r: 160 },
      { y: 440, r: 90 },
    ],
    baseColor: '#C25934',
    materialBands: [
      { yStart: 100, yEnd: 180, baseColor: '#1D4ED8' },
      { yStart: 250, yEnd: 330, baseColor: '#F59E0B' },
    ],
    gradientIdPrefix: 'amphora_rev',
  });
  assert.equal(/<clipPath\b|clip-path=/i.test(res.svg), false, 'revolve_profile svg must contain zero clip-path');
  assert.equal(/<clipPath\b|clip-path=/i.test(res.defsSvg), false, 'revolve_profile defsSvg must contain zero <clipPath>');
  assert.ok(res.svg.includes('amphora_rev_band'), 'Expected band gradient reference');
  assert.ok(res.defsSvg.includes('amphora_rev_band'), 'Expected band gradient definition');
});

test('Phase 1B: blend_paths preserves sharp corners on matched 4-vertex quads and stays 100% opaque', () => {
  const quadA = 'M 100 100 L 300 100 L 280 260 L 120 260 Z';
  const quadB = 'M 100 400 L 300 400 L 280 560 L 120 560 Z';
  const blended = runBlendPaths({
    pathA: { d: quadA },
    pathB: { d: quadB },
    steps: 4,
    colorA: '#FDE68A',
    colorB: '#B45309',
    opacityA: 0.4,
    opacityB: 0.9,
  });

  assert.equal(blended.stepCount, 4);
  assert.equal(/\bopacity=/i.test(blended.svg), false, 'Strict EPS-10: blend_paths must never emit opacity < 1');
  for (const d of blended.paths) {
    assert.equal(/[CcSsQqTt]/.test(d), false, `Matched sharp quad blend must preserve straight edges without cubic melting: ${d}`);
  }
});

test('Phase 1B: project_shadow auto-clamps to artboard and clips open/degenerate strokes defensively with ZERO <clipPath>', () => {
  const res = runProjectShadow({
    source: { svg: '<rect x="4900" y="2100" width="380" height="700" fill="#1E293B" />' },
    baselineY: 2800,
    lightAngleDeg: 55,
    stretch: 1.4,
    surfaceColor: '#CBD5E1',
    artboard: { width: 5334, height: 3000 },
    preserveTexture: true,
    textureLayerSvg: [
      '<g id="Ground_Lines">',
      '<line x1="4500" y1="2850" x2="5600" y2="2850" stroke="#64748B" stroke-width="4" />',
      '<path d="M 4800 2900 C 5000 2860 5200 2940 5500 2900" fill="none" stroke="#475569" stroke-width="5" />',
      '<path d="M 5050 2850 L 5050 2850" fill="none" stroke="#334155" stroke-width="3" />', // degenerate zero-length stroke
      '</g>',
    ].join(''),
  });

  assert.equal(/<clipPath\b|clip-path=/i.test(res.svg), false, 'Zero clip-path in clamped shadow svg');
  assert.equal(/<clipPath\b|clip-path=/i.test(res.defsSvg ?? ''), false, 'Zero <clipPath> in clamped shadow defs');
  assert.ok(res.bbox.x >= -0.5 && res.bbox.x + res.bbox.width <= 5334.5, `Shadow X must clamp to artboard: ${JSON.stringify(res.bbox)}`);
  assert.ok(res.bbox.y >= -0.5 && res.bbox.y + res.bbox.height <= 3000.5, `Shadow Y must clamp to artboard: ${JSON.stringify(res.bbox)}`);
  assert.ok((res.preservedTextureCount ?? 0) >= 2, `Expected open straight + curved strokes preserved, got ${res.preservedTextureCount}`);

  withPaperScope((scope) => {
    const item = scope.project.importSVG(`<svg xmlns="http://www.w3.org/2000/svg"><path d="${res.d}" fill="#000" /></svg>`, { insert: true });
    assert.ok(item.bounds.right <= 5334.5 && item.bounds.bottom <= 3000.5);
    item.remove();
  });
});

test('Phase 1B: seamAudit suppresses false-positive MITER_STEP_MISMATCH on flush projected cornice/trim meeting a 2pt wall box', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1200">
    <g id="Harbor_Cafe_Structure">
      <polygon data-vm-role="left-wall" points="400,400 800,320 800,820 400,880" fill="#E2E8F0" />
      <polygon data-vm-role="right-wall" points="800,320 1260,410 1260,890 800,820" fill="#CBD5E1" />
      <polygon id="Left_Cornice_Trim" points="400,360 800,320 800,350 400,390" fill="#94A3B8" />
    </g>
  </svg>`;
  const layers: VectorLayerMeta[] = [
    {
      id: 'Harbor_Cafe_Structure',
      name: 'Harbor Cafe Structure',
      visible: true,
      locked: false,
      depth: 0,
      parentId: null,
      childIds: [],
      elementCount: 3,
      tag: 'g',
    },
  ];
  const bboxes: LayerBoundingBox[] = [
    { layerId: 'Harbor_Cafe_Structure', name: 'Harbor Cafe Structure', x: 400, y: 320, width: 860, height: 570 },
  ];
  const report = runSeamAudit(svg, { width: 2000, height: 1200 }, layers, bboxes);
  const miterDefects = report.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH');
  assert.equal(
    miterDefects.length,
    0,
    `Flush projected cornice meeting wall corner must emit 0 MITER_STEP_MISMATCH, got: ${JSON.stringify(miterDefects)}`
  );
});

test('Phase 1C: batchUpsertLayersSvg executes single-pass upsert, defs merge, deletion, and orphan defs pruning', () => {
  const base = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 800" width="1000" height="800"><defs></defs><g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="800" fill="#FFFFFF" /></g></svg>`;

  const batch = batchUpsertLayersSvg(base, {
    defsSvg: [
      '<linearGradient id="g_keep"><stop offset="0%" stop-color="#FF0000"/><stop offset="100%" stop-color="#0000FF"/></linearGradient>',
      '<linearGradient id="g_orphan"><stop offset="0%" stop-color="#00FF00"/><stop offset="100%" stop-color="#000000"/></linearGradient>',
    ].join(''),
    layers: [
      { id: 'Hero_Vase', name: 'Hero Vase', innerSvg: '<rect x="50" y="50" width="200" height="200" fill="url(#g_keep)" />' },
      { id: 'Prop_Lamp', name: 'Prop Lamp', innerSvg: '<circle cx="500" cy="400" r="80" fill="#10B981" />' },
      { id: 'Temp_Helper', name: 'Temp Helper', innerSvg: '<rect x="700" y="50" width="100" height="100" fill="#F59E0B" />' },
    ],
    deleteLayerIds: ['Temp_Helper'],
    pruneUnusedDefs: true,
  });

  assert.equal(batch.upserted.length, 3);
  assert.ok(batch.svgString.includes('id="Hero_Vase"'));
  assert.ok(batch.svgString.includes('id="Prop_Lamp"'));
  assert.equal(batch.svgString.includes('id="Temp_Helper"'), false);
  assert.ok(batch.svgString.includes('id="g_keep"'));
  assert.equal(batch.svgString.includes('id="g_orphan"'), false, 'Unused orphan def must be pruned');
  assert.equal(batch.prunedDefsCount, 1);
});
