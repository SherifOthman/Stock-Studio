import assert from 'node:assert/strict';
import http from 'node:http';
import test, { describe } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { createMcpHttpApp } from '../src/httpServer.js';
import {
  parseHexColorStrict,
  runCarveShadedRegion,
  sampleOklabRamp,
} from '../src/shadingAndLightingEngine.js';
import {
  runGenerateSurfaceDetail,
  SurfaceDetailPattern,
} from '../src/detailGeneratorsEngine.js';
import { runProjectToQuad, runRevolveProfile } from '../src/formEngine.js';
import {
  runBlendPaths,
  runCreate2PtPerspectiveBox,
  runCreateWaterReflection,
  runWrapToCylinder,
} from '../src/vectorToolsEngine.js';
import { analyzeProjectSvgInNode } from '../src/nodeAuditEngine.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { batchUpsertLayersSvg, upsertLayerSvg } from '../../src/core/document/svgEngine.js';
import { parseSvgPathCommands } from '../../src/core/document/svgPathTokens.js';

function assertStrictEps10(svg: string, defsSvg = ''): void {
  const combined = `${defsSvg}\n${svg}`;
  assert.doesNotMatch(combined, /<clipPath\b/i, 'Must contain zero <clipPath>');
  assert.doesNotMatch(combined, /\bclip-path\s*=/i, 'Must contain zero clip-path attributes');
  assert.doesNotMatch(
    combined,
    /\b(?:opacity|fill-opacity|stroke-opacity|stop-opacity)\s*=\s*["']0(?:\.\d+)?["']/i,
    'Must contain zero opacity < 1'
  );
  assert.doesNotMatch(combined, /mix-blend-mode/i, 'Must contain zero mix-blend-mode');
  assert.doesNotMatch(combined, /<filter\b|<mask\b|<pattern\b|<use\b|<symbol\b/i, 'Must contain zero disallowed SVG elements');
  assert.doesNotMatch(combined, /rgba\(/i, 'Must contain zero rgba()');

  // Strict radialGradient EPS-10 safety: zero fx/fy focal offsets and zero gradientTransform
  const radialTags = combined.match(/<radialGradient\b[^>]*>/gi) ?? [];
  for (const tag of radialTags) {
    assert.doesNotMatch(tag, /\bfx\s*=/i, 'radialGradient must have zero fx offset');
    assert.doesNotMatch(tag, /\bfy\s*=/i, 'radialGradient must have zero fy offset');
    assert.doesNotMatch(tag, /\bgradientTransform\s*=/i, 'radialGradient must have zero gradientTransform');
  }
}

function hexWarmthScore(hex: string): number {
  const rgb = parseHexColorStrict(hex);
  if (!rgb) return 0;
  return rgb.r - rgb.b;
}

describe('Phase 2A — Shading, Temperature Lighting & OKLab Blends', () => {
  test('carve_shaded_region intersects multiple overlays (solid + gradient) flush inside host with ZERO <clipPath>', () => {
    const hostD = 'M 200 100 C 340 100 380 200 360 320 C 340 420 200 420 180 320 C 160 200 180 100 200 100 Z';
    const result = runCarveShadedRegion({
      host: { d: hostD },
      overlays: [
        {
          d: 'M 260 50 L 500 50 L 500 500 L 260 500 Z',
          fill: '#3B4A73',
          dataRole: 'form-shadow',
        },
        {
          d: 'M 100 60 L 260 60 L 260 480 L 100 480 Z',
          fill: 'url(#warm_lit_grad)',
          defsSvg:
            '<linearGradient id="warm_lit_grad" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#FFE6B8"/><stop offset="100%" stop-color="#E5A96F"/></linearGradient>',
          dataRole: 'sunlit-side',
        },
      ],
      artboard: { width: 1000, height: 600 },
    });

    assert.equal(result.carvedCount, 2);
    assert.equal(result.droppedCount, 0);
    assert.ok(result.svg.includes('fill="#3B4A73"'));
    assert.ok(result.svg.includes('fill="url(#warm_lit_grad)"'));
    assert.ok(result.defsSvg.includes('id="warm_lit_grad"'));
    // Strictly inside host bounds (never leaking out to x=500 or x=100)
    assert.ok(result.bbox.x >= 155, `Expected bbox.x >= 155, got ${result.bbox.x}`);
    assert.ok(result.bbox.x + result.bbox.width <= 385, `Expected bbox right <= 385, got ${result.bbox.x + result.bbox.width}`);
    assertStrictEps10(result.svg, result.defsSvg);
  });

  test('carve_shaded_region supports subtract operation and artboard clamping', () => {
    const result = runCarveShadedRegion({
      host: { d: 'M 100 100 L 220 100 L 220 220 L 100 220 Z' },
      overlays: [
        {
          d: 'M -50 50 L 300 50 L 300 280 L -50 280 Z',
          fill: '#475569',
        },
      ],
      operation: 'subtract',
      artboard: { width: 260, height: 250 },
    });

    assert.equal(result.carvedCount, 1);
    assert.ok(result.bbox.x >= -0.5);
    assert.ok(result.bbox.x + result.bbox.width <= 260.5);
    assert.ok(result.bbox.y + result.bbox.height <= 250.5);
    assertStrictEps10(result.svg, result.defsSvg);
  });

  test('revolve_profile with lightingMood produces temperature-shifted warm key & cool shadow stops', () => {
    const res = runRevolveProfile({
      cx: 400,
      baseY: 500,
      pitchDeg: 14,
      profile: [
        { y: 0, r: 70 },
        { y: 120, r: 105 },
        { y: 240, r: 58 },
      ],
      material: 'ceramic',
      baseColor: '#C8B8A6',
      lightSide: 'left',
      lightingMood: 'golden-hour',
      materialBands: [{ yStart: 60, yEnd: 130, baseColor: '#B5634A' }],
      gradientIdPrefix: 'vase_gh',
    });

    assert.ok(res.defsSvg.includes('vase_gh_body_grad'));
    assert.ok(res.defsSvg.includes('vase_gh_band_0_grad'));

    const bodyGradMatch = res.defsSvg.match(/<linearGradient[^>]*id="vase_gh_body_grad"[^>]*>([\s\S]*?)<\/linearGradient>/);
    assert.ok(bodyGradMatch, 'Expected vase_gh_body_grad');
    const stopHexes = Array.from(bodyGradMatch[1].matchAll(/stop-color="(#[0-9A-Fa-f]{6})"/g)).map((m) => m[1]);
    assert.ok(stopHexes.length >= 5);
    // Lit stop (index 1, ~22%) should be warmer than shadow stop (index 3, ~78%)
    assert.ok(
      hexWarmthScore(stopHexes[1]) > hexWarmthScore(stopHexes[3]),
      `Expected lit stop ${stopHexes[1]} warmer than shadow stop ${stopHexes[3]}`
    );
    assertStrictEps10(res.svg, res.defsSvg);
  });

  test('create_2pt_perspective_box with lightingMood emits 3-stop temperature-shifted gradients per face', () => {
    const res = runCreate2PtPerspectiveBox({
      vpLeft: { x: 100, y: 400 },
      vpRight: { x: 1500, y: 400 },
      frontEdge: { x: 800, topY: 220, bottomY: 620 },
      leftWidthRatio: 0.32,
      rightWidthRatio: 0.32,
      colors: { left: '#E5D3BA', right: '#E5D3BA' },
      lightingMood: 'golden-hour',
      lightSide: 'left',
      gradientIdPrefix: 'villa_gh',
    });

    assert.ok(res.defsSvg);
    assert.ok(res.defsSvg.includes('villa_gh_left_grad'));
    assert.ok(res.defsSvg.includes('villa_gh_right_grad'));

    const leftMatch = res.defsSvg.match(/<linearGradient[^>]*id="villa_gh_left_grad"[^>]*>([\s\S]*?)<\/linearGradient>/);
    const rightMatch = res.defsSvg.match(/<linearGradient[^>]*id="villa_gh_right_grad"[^>]*>([\s\S]*?)<\/linearGradient>/);
    assert.ok(leftMatch && rightMatch);
    const leftHexes = Array.from(leftMatch[1].matchAll(/stop-color="(#[0-9A-Fa-f]{6})"/g)).map((m) => m[1]);
    const rightHexes = Array.from(rightMatch[1].matchAll(/stop-color="(#[0-9A-Fa-f]{6})"/g)).map((m) => m[1]);

    assert.equal(leftHexes.length, 3);
    assert.equal(rightHexes.length, 3);
    assert.ok(
      hexWarmthScore(leftHexes[0]) > hexWarmthScore(rightHexes[0]),
      `Expected lit left wall ${leftHexes[0]} warmer than shadowed right wall ${rightHexes[0]}`
    );
    assertStrictEps10(res.svg, res.defsSvg);
  });

  test('blend_paths supports multi-stop OKLab colorStops and BtoA stacking order', () => {
    const quadA = 'M 100 100 L 200 100 L 200 200 L 100 200 Z';
    const quadB = 'M 300 120 L 420 120 L 420 260 L 300 260 Z';
    const stops = ['#2563EB', '#F97316', '#FDE047'];

    const resAtoB = runBlendPaths({
      pathA: { d: quadA },
      pathB: { d: quadB },
      steps: 5,
      colorStops: stops,
      order: 'AtoB',
    });
    const resBtoA = runBlendPaths({
      pathA: { d: quadA },
      pathB: { d: quadB },
      steps: 5,
      colorStops: stops,
      order: 'BtoA',
    });

    assert.equal(resAtoB.stepCount, 5);
    assert.equal(resAtoB.colors[0], '#2563EB');
    assert.equal(resAtoB.colors[2], sampleOklabRamp(stops, 0.5));
    assert.equal(resAtoB.colors[4], '#FDE047');
    assert.deepEqual(resBtoA.colors, [...resAtoB.colors].reverse());
    assert.deepEqual(resBtoA.paths, [...resAtoB.paths].reverse());
    assertStrictEps10(resAtoB.svg);
    assertStrictEps10(resBtoA.svg);
  });
});

describe('Phase 2B — Tapered Wrapping, Warped Gradients & Water Reflections v2', () => {
  test('wrap_to_cylinder supports tapered profile with zero silhouette overhang and cylindrical shading', () => {
    const labelSvg = '<rect x="0" y="0" width="200" height="120" fill="#D97706" />';
    const res = runWrapToCylinder({
      input: { svg: labelSvg },
      sourceRect: { x: 0, y: 0, width: 200, height: 120 },
      cylinder: {
        cx: 500,
        radius: 100,
        profile: [
          { y: 0, r: 80 },
          { y: 120, r: 130 },
          { y: 240, r: 55 },
        ],
        topY: 160,
        bottomY: 400,
        pitchDeg: 14,
        angleStartDeg: -85,
        angleEndDeg: 85,
      },
      applyCylindricalShading: true,
      lightSide: 'left',
      lightingMood: 'golden-hour',
      gradientIdPrefix: 'taper_lbl',
    });

    assert.equal(res.pathCount, 1);
    assert.ok(res.defsSvg);
    assert.ok(res.defsSvg.includes('gradientUnits="userSpaceOnUse"'));
    assert.ok(res.svg.includes('fill="url(#taper_lbl_sh_0)"'));
    assert.ok(res.bbox.x >= 500 - 130.5);
    assert.ok(res.bbox.x + res.bbox.width <= 500 + 130.5);
    assert.ok(res.silhouetteD.includes('M 445 160'));
    assertStrictEps10(res.svg, res.defsSvg);
  });

  test('project_to_quad preserves linearGradient and isotropic EPS-10 radialGradient (zero fx/fy, zero gradientTransform)', () => {
    const inputSvg = [
      '<rect x="0" y="0" width="200" height="100" fill="url(#src_lin)" />',
      '<circle cx="100" cy="50" r="30" fill="url(#src_rad)" />',
    ].join('');
    const srcDefs = [
      '<linearGradient id="src_lin" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#FDE68A" stop-opacity="0.8"/><stop offset="100%" stop-color="#B45309"/></linearGradient>',
      '<radialGradient id="src_rad" cx="50%" cy="50%" fx="35%" fy="30%" r="50%"><stop offset="0%" stop-color="#FFFBEB"/><stop offset="100%" stop-color="#D97706" stop-opacity="0.4"/></radialGradient>',
    ].join('\n');

    const res = runProjectToQuad({
      input: { svg: inputSvg },
      defsSvg: srcDefs,
      sourceRect: { x: 0, y: 0, width: 200, height: 100 },
      targetQuad: {
        tl: { x: 320, y: 140 },
        tr: { x: 560, y: 180 },
        br: { x: 540, y: 310 },
        bl: { x: 300, y: 290 },
      },
      gradientIdPrefix: 'quad_test',
    });

    assert.equal(res.pathCount, 2);
    assert.ok(res.defsSvg);
    assert.ok(res.defsSvg.includes('<linearGradient'));
    assert.ok(res.defsSvg.includes('<radialGradient'));
    assert.match(res.svg, /fill="url\(#quad_test_src_lin_/);
    assert.match(res.svg, /fill="url\(#quad_test_src_rad_/);
    assertStrictEps10(res.svg, res.defsSvg);
  });

  test('create_water_reflection v2 fadeGradient bakes warmer tones along sunPathX than away from it with ZERO <clipPath>', () => {
    const srcLayer = {
      layerId: 'Columns',
      outerSvg:
        '<g id="Columns"><rect x="180" y="200" width="60" height="200" fill="#CBD5E1" /><rect x="770" y="200" width="60" height="200" fill="#CBD5E1" /></g>',
      bbox: { x: 180, y: 200, width: 650, height: 200 },
    };

    const res = runCreateWaterReflection({
      sources: [srcLayer],
      waterlineY: 400,
      verticalScale: 0.6,
      opacity: 0.45,
      rippleSlices: 8,
      waveAmplitudePx: 5,
      fadeGradient: {
        topColor: '#2E5B88',
        bottomColor: '#132743',
        sunPathX: 800,
        sunPathColor: '#F5B971',
        sunPathWidthPx: 140,
      },
      artboard: { width: 1200, height: 700 },
      idPrefix: 'refl_v2',
    });

    const fills = Array.from(res.svg.matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)).map((m) => m[1]);
    assert.ok(fills.length >= 2);
    assert.ok(
      hexWarmthScore(fills[1]) > hexWarmthScore(fills[0]) + 15,
      `Expected sun-path reflection ${fills[1]} warmer than off-axis ${fills[0]}`
    );
    assertStrictEps10(res.svg, res.defsSvg);
  });
});

describe('Phase 2C — Deterministic Anchor-Capped Architectural Surface Detail Generator', () => {
  test('generate_surface_detail supports all 5 patterns in targetQuad & host modes with caps and artboard clamping', () => {
    const patterns: SurfaceDetailPattern[] = [
      'terracotta_tiles',
      'ashlar_stone',
      'cobble_stone',
      'wood_planks',
      'shutter_louvers',
    ];
    const quad = {
      tl: { x: 100, y: 120 },
      tr: { x: 520, y: 150 },
      br: { x: 500, y: 380 },
      bl: { x: 80, y: 340 },
    };

    for (const pattern of patterns) {
      const res = runGenerateSurfaceDetail({
        pattern,
        targetQuad: quad,
        rows: 6,
        columns: 7,
        baseColor: '#C46849',
        seed: 101,
        artboard: { width: 510, height: 370 },
      });
      assert.ok(res.pathCount > 4, `Expected >4 paths for ${pattern}`);
      assert.ok(res.pathCount <= 120, `Expected <=120 paths for ${pattern}`);
      assert.ok(res.anchorCount <= 1600, `Expected <=1600 anchors for ${pattern}`);
      assert.ok(res.bbox.x + res.bbox.width <= 510.5, `Expected right <= 510.5 for ${pattern}`);
      assert.ok(res.bbox.y + res.bbox.height <= 370.5, `Expected bottom <= 370.5 for ${pattern}`);
      assert.doesNotMatch(res.svg, /\.\d{4,}/, `Expected compact coords for ${pattern}`);
      assert.ok(res.svg.includes('data-vm-role="surface-base"'), `Expected full-coverage base underlay for ${pattern}`);
      assertStrictEps10(res.svg);
    }

    const hostRes = runGenerateSurfaceDetail({
      pattern: 'ashlar_stone',
      host: { d: 'M 200 100 C 340 80 420 180 380 300 L 180 310 Z' },
      rows: 5,
      columns: 5,
      baseColor: '#B8A898',
      seed: 55,
      artboard: { width: 800, height: 500 },
    });
    assert.ok(hostRes.pathCount > 4);
    assert.ok(hostRes.bbox.x >= 175);
    assert.ok(hostRes.bbox.x + hostRes.bbox.width <= 425);
    assertStrictEps10(hostRes.svg);
  });

  test('generate_surface_detail scaled grid covers 100% of targetQuad height without Row-0 truncation', () => {
    const quad = {
      tl: { x: 200, y: 100 },
      tr: { x: 800, y: 120 },
      br: { x: 820, y: 420 },
      bl: { x: 180, y: 400 },
    };
    const res = runGenerateSurfaceDetail({
      pattern: 'terracotta_tiles',
      targetQuad: quad,
      rows: 6,
      columns: 12,
      maxPaths: 80,
      baseColor: '#C46849',
      seed: 901,
      artboard: { width: 1000, height: 600 },
    });
    const quadHeight = Math.max(quad.bl.y, quad.br.y) - Math.min(quad.tl.y, quad.tr.y);
    assert.equal(res.budgetCapped, true, 'Grid scaling must report budgetCapped: true');
    assert.ok(res.pathCount >= 40, `Expected full grid of >=40 paths inside 80 maxPaths cap, got ${res.pathCount}`);
    assert.ok(res.pathCount <= 80, `Expected pathCount <= 80, got ${res.pathCount}`);
    assert.ok(
      res.bbox.height >= quadHeight * 0.9,
      `Expected full vertical quad coverage >= 90% (${quadHeight * 0.9}px), got ${res.bbox.height}px`
    );
    assertStrictEps10(res.svg);
  });
});

describe('Phase 2 MCP Tool Round-Trip, Scene Audit, Auto-Parent & Dual-Mode Port 4110', () => {
  test('Phase 2 MCP tools execute cleanly over InMemoryTransport (with botanical/terrain removed)', async () => {
    const bridge = new StudioWebSocketBridge();
    const mcpServer = new McpServer({ name: 'phase2-test', version: '1.0.0' });
    registerStudioTools(mcpServer, bridge);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'phase2-client', version: '1.0.0' });

    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const listedTools = await mcpClient.listTools();
      const descByName = new Map(listedTools.tools.map((t) => [t.name, t.description ?? '']));
      for (const toolName of ['create_document_tab', 'upsert_layer', 'batch_upsert_layers']) {
        const d = descByName.get(toolName) ?? '';
        assert.ok(d.includes('check_path_contact'), `${toolName} should reference check_path_contact`);
        assert.ok(d.includes('boolean_path'), `${toolName} should reference boolean_path(unite)`);
        assert.ok(d.includes('carve_shaded_region'), `${toolName} should reference carve_shaded_region`);
        assert.equal(d.includes('inside a shadow <clipPath>'), false, `${toolName} must not contain stale <clipPath> wording`);
      }
      assert.ok((descByName.get('boolean_path') ?? '').includes('carve_shaded_region'));
      assert.ok((descByName.get('carve_shaded_region') ?? '').includes('boolean_path'));

      const carvedRes = await mcpClient.callTool({
        name: 'carve_shaded_region',
        arguments: {
          host: { d: 'M 100 100 L 300 100 L 300 300 L 100 300 Z' },
          overlays: [{ d: 'M 200 50 L 360 50 L 360 350 L 200 350 Z', fill: '#334155' }],
          clampToArtboard: false,
        },
      });
      const carvedPayload = JSON.parse((carvedRes.content as Array<{ text: string }>)[0].text);
      assert.equal(carvedRes.isError, undefined);
      assert.equal(carvedPayload.carvedCount, 1);
      assertStrictEps10(carvedPayload.svg, carvedPayload.defsSvg);

      const surfRes = await mcpClient.callTool({
        name: 'generate_surface_detail',
        arguments: {
          pattern: 'terracotta_tiles',
          targetQuad: {
            tl: { x: 100, y: 100 },
            tr: { x: 300, y: 120 },
            br: { x: 290, y: 240 },
            bl: { x: 90, y: 220 },
          },
          rows: 4,
          columns: 5,
          baseColor: '#C46849',
          clampToArtboard: false,
        },
      });
      const surfPayload = JSON.parse((surfRes.content as Array<{ text: string }>)[0].text);
      assert.equal(surfRes.isError, undefined);
      assert.ok(surfPayload.pathCount > 4);
      assertStrictEps10(surfPayload.svg);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
      bridge.close();
    }
  });

  test('full multi-tool Phase 2 scene passes shared stockAudit + seamAudit with 0 FAIL and 0 OUT_OF_BOUNDS', () => {
    const W = 1600;
    const H = 900;
    const artboard = { width: W, height: H };

    const villa = runCreate2PtPerspectiveBox({
      vpLeft: { x: 80, y: 520 },
      vpRight: { x: 1520, y: 520 },
      frontEdge: { x: 760, topY: 320, bottomY: 600 },
      leftWidthRatio: 0.25,
      rightWidthRatio: 0.25,
      colors: { left: '#EED9BC', right: '#EED9BC' },
      lightingMood: 'golden-hour',
      lightSide: 'left',
      gradientIdPrefix: 'villa',
    });

    const roofTiles = runGenerateSurfaceDetail({
      pattern: 'terracotta_tiles',
      targetQuad: {
        tl: { x: 575, y: 345 },
        tr: { x: 760, y: 280 },
        br: { x: 760, y: 335 },
        bl: { x: 575, y: 390 },
      },
      rows: 4,
      columns: 5,
      baseColor: '#C46849',
      artboard,
    });

    const vase = runRevolveProfile({
      cx: 980,
      baseY: 600,
      pitchDeg: 14,
      profile: [
        { y: 0, r: 34 },
        { y: 70, r: 48 },
        { y: 130, r: 26 },
      ],
      baseColor: '#C96F4B',
      lightingMood: 'golden-hour',
      gradientIdPrefix: 'amphora',
    });

    const wrappedBand = runWrapToCylinder({
      input: { svg: '<rect x="0" y="0" width="100" height="30" fill="#F2D7B6" />' },
      sourceRect: { x: 0, y: 0, width: 100, height: 30 },
      cylinder: {
        cx: 980,
        radius: 46,
        topRadius: 34,
        bottomRadius: 48,
        topY: 500,
        bottomY: 545,
        pitchDeg: 14,
      },
      applyCylindricalShading: true,
      lightingMood: 'golden-hour',
      gradientIdPrefix: 'amphora_band',
    });

    const carvedShadow = runCarveShadedRegion({
      host: { d: 'M 760 320 L 950 370 L 950 580 L 760 600 Z' },
      overlays: [{ d: 'M 720 300 L 980 340 L 980 410 L 720 390 Z', fill: '#6E5F7B' }],
      artboard,
    });

    const ribbon = runBlendPaths({
      pathA: { d: 'M 1180 460 L 1360 440 L 1360 480 L 1180 500 Z' },
      pathB: { d: 'M 1220 520 L 1420 510 L 1420 555 L 1220 565 Z' },
      steps: 4,
      colorStops: ['#2E5B88', '#89A6C4', '#F3D299'],
    });

    const refl = runCreateWaterReflection({
      sources: [
        {
          layerId: 'Hero_Villa',
          outerSvg: `<g id="Hero_Villa">${villa.svg}</g>`,
          referencedDefsSvg: villa.defsSvg,
          bbox: villa.bbox,
        },
      ],
      waterlineY: 640,
      fadeGradient: {
        topColor: '#2E5B88',
        bottomColor: '#132743',
        sunPathX: 760,
        sunPathColor: '#F5B971',
      },
      artboard,
      idPrefix: 'harbor_refl',
    });

    const allDefs = [
      '<linearGradient id="sky_grad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#2B4C7E"/><stop offset="100%" stop-color="#F2B880"/></linearGradient>',
      '<linearGradient id="sea_grad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#2E5B88"/><stop offset="100%" stop-color="#132743"/></linearGradient>',
      villa.defsSvg ?? '',
      vase.defsSvg ?? '',
      wrappedBand.defsSvg ?? '',
      carvedShadow.defsSvg ?? '',
      refl.defsSvg ?? '',
    ]
      .filter(Boolean)
      .join('\n');

    const fullSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`,
      `<defs>${allDefs}</defs>`,
      `<g id="BG_Sky"><rect x="0" y="0" width="${W}" height="640" fill="url(#sky_grad)" /></g>`,
      `<g id="BG_Water"><rect x="0" y="640" width="${W}" height="260" fill="url(#sea_grad)" /></g>`,
      `<g id="Water_Reflection">${refl.svg}</g>`,
      `<g id="Hero_Villa">${villa.svg}${carvedShadow.svg}${roofTiles.svg}</g>`,
      `<g id="Prop_Amphora">${vase.svg}${wrappedBand.svg}</g>`,
      `<g id="Accent_TerraceRibbon">${ribbon.svg}</g>`,
      `</svg>`,
    ].join('\n');

    assertStrictEps10(fullSvg);
    const analysis = analyzeProjectSvgInNode({ svgString: fullSvg, width: W, height: H });
    assert.equal(
      analysis.failCount,
      0,
      `Unexpected stock FAILs: ${JSON.stringify(analysis.stockReport.issues)}`
    );
    assert.equal(analysis.auditStatus, 'PASS');
    assert.equal(
      analysis.outOfBoundsCount,
      0,
      `Unexpected OUT_OF_BOUNDS defects: ${JSON.stringify(
        analysis.seamReport.defects.filter((d) => d.kind === 'OUT_OF_BOUNDS')
      )}`
    );
  });

  test('upsertLayerSvg & batchUpsertLayersSvg auto-create missing parentId groups cleanly', () => {
    const base = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 800" width="1000" height="800"><defs></defs><g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="800" fill="#FFFFFF" /></g></svg>`;
    const res = upsertLayerSvg(base, {
      id: 'Amphora_Body',
      parentId: 'FG_Terrace_Amphora',
      innerSvg: '<rect x="100" y="100" width="120" height="200" fill="#C45B3B" />',
    });
    assert.equal(res.parentId, 'FG_Terrace_Amphora');
    assert.ok(res.svgString.includes('id="FG_Terrace_Amphora"'));
    assert.ok(res.svgString.includes('data-vm-group="true"'));
    assert.ok(res.svgString.includes('id="Amphora_Body"'));

    const batchRes = batchUpsertLayersSvg(base, {
      layers: [
        { id: 'Tower_Body', parentId: 'Hero_Lighthouse', innerSvg: '<rect x="200" y="100" width="80" height="300" fill="#E2E8F0" />' },
        { id: 'Tower_Dome', parentId: 'Hero_Lighthouse', innerSvg: '<circle cx="240" cy="100" r="40" fill="#2E726B" />' },
      ],
    });
    assert.equal(batchRes.upserted.length, 2);
    assert.equal(batchRes.upserted[0].parentId, 'Hero_Lighthouse');
    assert.equal(batchRes.upserted[1].parentId, 'Hero_Lighthouse');
    assert.ok(batchRes.svgString.includes('id="Hero_Lighthouse"'));
  });

  test('dual-mode HTTP+WS app serves /health (200 OK) & /.well-known/oauth-protected-resource (200 OK) alongside shared bridge', async () => {
    const bridge = new StudioWebSocketBridge(0);
    const { httpServer, stopCleanup } = createMcpHttpApp({ bridge, tokensPath: null });
    bridge.start(httpServer);

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address() as { port: number };
    const fetchText = (urlPath: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${addr.port}${urlPath}`, (resp) => {
            let body = '';
            resp.on('data', (c) => {
              body += c;
            });
            resp.on('end', () => resolve({ status: resp.statusCode ?? 0, body }));
          })
          .on('error', reject);
      });

    try {
      const health = await fetchText('/health');
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).ok, true);

      const oauthMeta = await fetchText('/.well-known/oauth-protected-resource');
      assert.equal(oauthMeta.status, 200);
      assert.ok(oauthMeta.body.includes('/mcp'));
    } finally {
      stopCleanup();
      bridge.close();
      httpServer.close();
    }
  });

  test('STUDIO_MCP_INSTRUCTIONS documents active Phase 2 tools and contains zero stale clipPath or removed generator guidance', () => {
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('carve_shaded_region'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('generate_surface_detail'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('lightingMood'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('fadeGradient'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('check_path_contact'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('boolean_path(operation: "unite")'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('round_and_offset'));
    assert.equal(STUDIO_MCP_INSTRUCTIONS.includes('generate_botanical_cluster'), false);
    assert.equal(STUDIO_MCP_INSTRUCTIONS.includes('generate_terrain_strata'), false);
    assert.equal(STUDIO_MCP_INSTRUCTIONS.includes('single-level sibling clipPaths'), false);
  });

  test('generateSurfaceDetail wood_planks covers full left-to-right edges on all staggered rows for both host and targetQuad', () => {
    const artboard = { width: 5334, height: 3000 };
    const extractHorizontalSpanPerRow = (
      svg: string,
      rows: number,
      topY: number,
      heightY: number
    ): Array<{ minX: number; maxX: number }> => {
      const rowHeight = heightY / rows;
      const spans = Array.from({ length: rows }, () => ({
        minX: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
      }));
      const pathRegex = /<path\b([^>]*)\/>/g;
      let match: RegExpExecArray | null;
      while ((match = pathRegex.exec(svg)) !== null) {
        const attrs = match[1];
        if (attrs.includes('data-vm-role="surface-base"')) continue;
        const dMatch = /\bd="([^"]+)"/.exec(attrs);
        if (!dMatch) continue;
        const cmds = parseSvgPathCommands(dMatch[1]);
        if (cmds.length === 0) continue;
        let cx = 0;
        let cy = 0;
        let sx = 0;
        let sy = 0;
        let pMinX = Infinity;
        let pMaxX = -Infinity;
        let pMinY = Infinity;
        let pMaxY = -Infinity;
        const push = (px: number, py: number) => {
          pMinX = Math.min(pMinX, px);
          pMaxX = Math.max(pMaxX, px);
          pMinY = Math.min(pMinY, py);
          pMaxY = Math.max(pMaxY, py);
        };
        for (const { upper, rel, args } of cmds) {
          if (upper === 'Z') {
            cx = sx;
            cy = sy;
          } else if (upper === 'M' || upper === 'L' || upper === 'T') {
            cx = rel ? cx + args[0] : args[0];
            cy = rel ? cy + args[1] : args[1];
            if (upper === 'M') {
              sx = cx;
              sy = cy;
            }
            push(cx, cy);
          } else if (upper === 'H') {
            cx = rel ? cx + args[0] : args[0];
            push(cx, cy);
          } else if (upper === 'V') {
            cy = rel ? cy + args[0] : args[0];
            push(cx, cy);
          } else if (upper === 'C') {
            cx = rel ? cx + args[4] : args[4];
            cy = rel ? cy + args[5] : args[5];
            push(cx, cy);
          } else if (upper === 'S' || upper === 'Q') {
            cx = rel ? cx + args[2] : args[2];
            cy = rel ? cy + args[3] : args[3];
            push(cx, cy);
          }
        }
        if (!Number.isFinite(pMinX) || !Number.isFinite(pMinY)) continue;
        const midY = (pMinY + pMaxY) * 0.5;
        const r = Math.min(rows - 1, Math.max(0, Math.floor((midY - topY) / rowHeight)));
        spans[r].minX = Math.min(spans[r].minX, pMinX);
        spans[r].maxX = Math.max(spans[r].maxX, pMaxX);
      }
      return spans;
    };

    // Host silhouette mode (1200x400 deck, 6 staggered rows; r=3 previously dropped a 34px edge plank)
    const hostRes = runGenerateSurfaceDetail({
      pattern: 'wood_planks',
      host: { d: 'M 200 600 L 1400 600 L 1400 1000 L 200 1000 Z' },
      baseColor: '#9C6B43',
      rows: 6,
      columns: 3,
      artboard,
    });
    assertStrictEps10(hostRes.svg);
    const hostSpans = extractHorizontalSpanPerRow(hostRes.svg, 6, 600, 400);
    for (let r = 0; r < 6; r++) {
      assert.ok(
        hostSpans[r].minX <= 201,
        `Host wood_planks row ${r} left edge gap detected: minX=${hostSpans[r].minX}`
      );
      assert.ok(
        hostSpans[r].maxX >= 1399,
        `Host wood_planks row ${r} right edge gap detected: maxX=${hostSpans[r].maxX}`
      );
    }

    // Rectangular targetQuad mode
    const quadRes = runGenerateSurfaceDetail({
      pattern: 'wood_planks',
      targetQuad: {
        tl: { x: 200, y: 600 },
        tr: { x: 1400, y: 600 },
        br: { x: 1400, y: 1000 },
        bl: { x: 200, y: 1000 },
      },
      baseColor: '#9C6B43',
      rows: 9,
      columns: 3,
      artboard,
    });
    assertStrictEps10(quadRes.svg);
    const quadSpans = extractHorizontalSpanPerRow(quadRes.svg, 9, 600, 400);
    for (let r = 0; r < 9; r++) {
      assert.ok(
        quadSpans[r].minX <= 201,
        `targetQuad wood_planks row ${r} left edge gap detected: minX=${quadSpans[r].minX}`
      );
      assert.ok(
        quadSpans[r].maxX >= 1399,
        `targetQuad wood_planks row ${r} right edge gap detected: maxX=${quadSpans[r].maxX}`
      );
    }
  });
});
