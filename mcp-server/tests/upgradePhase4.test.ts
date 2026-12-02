import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { runProjectToQuad, runRevolveProfile, runSplinePath } from '../src/formEngine.js';
import {
  importInputToPathItems,
  runProjectShadow,
  runRoundAndOffset,
  withPaperScope,
} from '../src/geometryEngine.js';
import { getInspectionShotsDir } from '../src/inspectionManager.js';
import {
  computeLayerAnchors,
  computePlaneMount,
  createPerspectiveBox,
} from '../src/perspectiveMath.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import {
  runBlendPaths,
  runCreate2PtPerspectiveBox,
  runCreateWaterReflection,
  runGenerateOrganicAsset,
  runWrapToCylinder,
} from '../src/vectorToolsEngine.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import {
  computeSpatialDiagnostics,
  flattenSvgForIllustrator,
  runStockAudit,
  scanRemainingEps10RasterTriggers,
} from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import {
  createBlankStudioSvg,
  extractLayers,
  filterSvgToIsolatedLayers,
  prepareIsolatedSnapshotSvg,
} from '../../src/core/document/svgEngine.js';
import { exportCleanSvg, sanitizeExportBaseName } from '../../src/core/export/exportCleanSvg.js';
import type {
  ArtboardPresetId,
  DocumentTabSummary,
  LayerBoundingBox,
  SnapshotRenderOptions,
  StudioDocument,
  VectorLayerMeta,
} from '../../src/core/types.js';

const require = createRequire(import.meta.url);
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
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    constructor(init?: number[] | string) {
      if (Array.isArray(init) && init.length === 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      }
    }
    multiply(m: SimpleDOMMatrix): SimpleDOMMatrix {
      return new SimpleDOMMatrix([
        this.a * m.a + this.c * m.b,
        this.b * m.a + this.d * m.b,
        this.a * m.c + this.c * m.d,
        this.b * m.c + this.d * m.d,
        this.a * m.e + this.c * m.f + this.e,
        this.b * m.e + this.d * m.f + this.f,
      ]);
    }
    translate(tx: number, ty = 0): SimpleDOMMatrix {
      return this.multiply(new SimpleDOMMatrix([1, 0, 0, 1, tx, ty]));
    }
    scale(sx: number, sy = sx): SimpleDOMMatrix {
      return this.multiply(new SimpleDOMMatrix([sx, 0, 0, sy, 0, 0]));
    }
    rotate(deg: number): SimpleDOMMatrix {
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return this.multiply(new SimpleDOMMatrix([cos, sin, -sin, cos, 0, 0]));
    }
    inverse(): SimpleDOMMatrix {
      const det = this.a * this.d - this.b * this.c;
      if (Math.abs(det) < 1e-12) return new SimpleDOMMatrix([1, 0, 0, 1, 0, 0]);
      return new SimpleDOMMatrix([
        this.d / det,
        -this.b / det,
        -this.c / det,
        this.a / det,
        (this.c * this.f - this.d * this.e) / det,
        (this.b * this.e - this.a * this.f) / det,
      ]);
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

function wrapArtboard(innerSvg: string, width = 2000, height = 1500, defsSvg = ''): string {
  const defsBlock = defsSvg.trim() ? `<defs>${defsSvg}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${defsBlock}<g id="Layer_Test">${innerSvg}</g></svg>`;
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

async function callToolJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ ok: boolean; data?: T; error?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const textChunk = content.find((c) => c.type === 'text' && c.text);
  assert.ok(textChunk?.text, `Tool "${name}" returned no text payload`);
  if (res.isError) return { ok: false, error: textChunk.text };
  return { ok: true, data: JSON.parse(textChunk.text) as T };
}

// =========================================================================
// SUITE 1: Tab Isolation, Offscreen Inspection Rendering & Concurrency Mutex
// =========================================================================

test('PHASE 1 TAB ISOLATION & MUTEX: UI tab switch never hijacks MCP edits or visual inspection, and 10 concurrent mutations serialize cleanly', async () => {
  const makeDoc = (id: string, name: string, w = 2400, h = 1600): StudioDocument => ({
    id,
    name,
    artboard: {
      preset: '3:2-stock',
      width: w,
      height: h,
      backgroundMode: 'solid',
      backgroundColor: '#0F172A',
    },
    svgString: createBlankStudioSvg(w, h, '#0F172A'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  });

  const tabs: StudioDocument[] = [makeDoc('tab_a', 'Scene A'), makeDoc('tab_b', 'Scene B')];
  let uiActiveTabId = 'tab_a';
  const capturedDocIds: string[] = [];
  let tabSeq = 2;

  const getTabDoc = (tabId?: string): StudioDocument => {
    const resolvedId = tabId ?? uiActiveTabId;
    const found = tabs.find((t) => t.id === resolvedId);
    if (!found) {
      throw new Error(`Document tab "${resolvedId}" not found.`);
    }
    return found;
  };

  const toSummary = (doc: StudioDocument): DocumentTabSummary => ({
    id: doc.id,
    name: doc.name,
    width: doc.artboard.width,
    height: doc.artboard.height,
    preset: doc.artboard.preset,
    layerCount: extractLayers(doc.svgString, doc.motions, doc.lockedLayers).length,
    isActive: doc.id === uiActiveTabId,
  });

  const bus = new StudioCommandBus({
    getDocument: (tabId) => getTabDoc(tabId),
    getMode: () => 'vector',
    commitDocument: (nextDoc, _recordHistory, tabId) => {
      const resolvedId = tabId ?? uiActiveTabId;
      const idx = tabs.findIndex((t) => t.id === resolvedId);
      if (idx < 0) throw new Error(`Document tab "${resolvedId}" not found.`);
      tabs[idx] = nextDoc;
    },
    setSelectedLayerIds: () => {},
    undo: (tabId) => {
      const d = getTabDoc(tabId);
      return {
        undone: false,
        historyRemaining: 0,
        documentName: d.name,
        layerCount: extractLayers(d.svgString, d.motions, d.lockedLayers).length,
      };
    },
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    tabs: {
      listTabs: () => tabs.map(toSummary),
      createTab: (opts) => {
        const id = `tab_${++tabSeq}`;
        const preset: ArtboardPresetId = opts?.preset ?? '16:9-4k';
        const w = opts?.width ?? 5334;
        const h = opts?.height ?? 3000;
        const doc = makeDoc(id, opts?.name ?? `Tab ${tabSeq}`, w, h);
        doc.artboard.preset = preset;
        tabs.push(doc);
        uiActiveTabId = id;
        return toSummary(doc);
      },
      switchTab: (tabId) => {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) throw new Error(`Tab "${tabId}" not found`);
        uiActiveTabId = found.id;
        return toSummary(found);
      },
    },
    storage: {
      listProjects: async () => tabs,
      getProject: async (id) => tabs.find((t) => t.id === id) ?? null,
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
        const target = doc ?? getTabDoc();
        return extractLayers(target.svgString, target.motions, target.lockedLayers).map((l) => ({
          layerId: l.id,
          name: l.name,
          x: 100,
          y: 100,
          width: 300,
          height: 200,
          outOfBounds: false,
        }));
      },
      captureSnapshotBase64: async (doc) => {
        const targetDoc = doc ?? getTabDoc();
        capturedDocIds.push(targetDoc.id);
        return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
      },
    },
  });

  // Start real WebSocket server + real StudioWebSocketBridge to test real mutex & mcpActiveTabId
  const httpServer = http.createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const bridge = new StudioWebSocketBridge(addr.port);
  bridge.start(httpServer);

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      kind?: string;
      requestId?: string;
      payload?: Record<string, unknown>;
    };
    if (msg.kind === 'execute_command' && msg.requestId && msg.payload) {
      // Slight jitter to provoke races if serialization were missing
      await new Promise((r) => setTimeout(r, 4));
      const result = await bus.execute(msg.payload);
      ws.send(JSON.stringify({ kind: 'command_result', requestId: msg.requestId, result }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const server = new McpServer(
    { name: 'phase4-tab-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'phase4-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const inspectionDir = getInspectionShotsDir();
  let createdFiles: string[] = [];

  try {
    // 1. MCP explicitly targets tab_a via switch_document_tab -> sets mcpActiveTabId = 'tab_a'
    const sw = await callToolJson(client, 'switch_document_tab', { tabId: 'tab_a' });
    assert.equal(sw.ok, true);
    assert.equal(bridge.getMcpActiveTabId(), 'tab_a');

    // 2. Human user clicks Tab B in the Studio UI! (mcpActiveTabId MUST remain 'tab_a')
    uiActiveTabId = 'tab_b';

    const tabList = await callToolJson<{
      mcpActiveTabId: string;
      tabs: Array<{ id: string; isActive: boolean; isMcpTarget: boolean }>;
    }>(client, 'list_document_tabs');
    assert.equal(tabList.ok, true);
    assert.equal(tabList.data?.mcpActiveTabId, 'tab_a');
    assert.equal(tabList.data?.tabs.find((t) => t.id === 'tab_a')?.isMcpTarget, true);
    assert.equal(tabList.data?.tabs.find((t) => t.id === 'tab_a')?.isActive, false);
    assert.equal(tabList.data?.tabs.find((t) => t.id === 'tab_b')?.isActive, true);
    assert.equal(tabList.data?.tabs.find((t) => t.id === 'tab_b')?.isMcpTarget, false);

    // 3. AI upserts a layer WITHOUT passing tabId -> MUST land on tab_a, leaving UI-active tab_b untouched!
    const upsertA = await callToolJson(client, 'upsert_layer', {
      id: 'Hero_On_TabA',
      innerSvg: '<rect x="120" y="120" width="260" height="180" fill="#3B82F6" />',
    });
    assert.equal(upsertA.ok, true);
    assert.ok(getTabDoc('tab_a').svgString.includes('id="Hero_On_TabA"'));
    assert.equal(getTabDoc('tab_b').svgString.includes('id="Hero_On_TabA"'), false);

    // 4. AI calls inspect_scene and request_visual_inspection while UI is STILL viewing tab_b ->
    //    BOTH MUST capture/render from tab_a's offscreen document state, NEVER tab_b!
    capturedDocIds.length = 0;
    const inspectA = await callToolJson<{ documentId?: string }>(client, 'inspect_scene', {
      includeImage: true,
    });
    assert.equal(inspectA.ok, true);
    assert.equal(inspectA.data?.documentId, 'tab_a');

    const visualA = await callToolJson<{ files: string[]; count: number }>(
      client,
      'request_visual_inspection',
      {
        shots: [
          { label: 'tab_a_full', mode: 'full' },
          { label: 'tab_a_hero', mode: 'layer', layerId: 'Hero_On_TabA' },
        ],
      }
    );
    assert.equal(visualA.ok, true);
    assert.equal(visualA.data?.count, 2);
    createdFiles = visualA.data?.files ?? [];
    assert.ok(capturedDocIds.length >= 3, 'Expected snapshots captured for inspect_scene + 2 inspection shots');
    assert.ok(
      capturedDocIds.every((id) => id === 'tab_a'),
      `Every background inspection snapshot must render target tab_a, got: ${JSON.stringify(capturedDocIds)}`
    );

    // 5. Explicit tabId override edits tab_b directly without changing mcpActiveTabId
    const overrideB = await callToolJson(client, 'upsert_layer', {
      tabId: 'tab_b',
      id: 'Direct_On_TabB',
      innerSvg: '<circle cx="400" cy="300" r="80" fill="#10B981" />',
    });
    assert.equal(overrideB.ok, true);
    assert.ok(getTabDoc('tab_b').svgString.includes('id="Direct_On_TabB"'));
    assert.equal(getTabDoc('tab_a').svgString.includes('id="Direct_On_TabB"'), false);
    assert.equal(bridge.getMcpActiveTabId(), 'tab_a');

    // Invalid tabId fails cleanly without corrupting any tab
    const badTab = await callToolJson(client, 'upsert_layer', {
      tabId: 'nonexistent_tab_999',
      id: 'Should_Fail',
      innerSvg: '<rect x="0" y="0" width="10" height="10" />',
    });
    assert.equal(badTab.ok, false);

    // 6. Concurrency stress test: 10 concurrent mutations fired via Promise.all on tab_a
    //    including compound read-compute-write tools (round_and_offset) -> zero lost writes, zero deadlocks!
    const concurrentCalls = Array.from({ length: 10 }, (_, idx) => {
      if (idx === 9) {
        return callToolJson(client, 'round_and_offset', {
          input: { layerId: 'Hero_On_TabA' },
          cornerRadius: 16,
          offsetDistance: -12,
          targetLayerId: 'Concurrent_Compound_9',
        });
      }
      return callToolJson(client, 'upsert_layer', {
        id: `Concurrent_Layer_${idx}`,
        innerSvg: `<rect x="${100 + idx * 40}" y="400" width="30" height="30" fill="#F59E0B" />`,
      });
    });

    const results = await Promise.all(concurrentCalls);
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i].ok, true, `Concurrent call ${i} failed: ${results[i].error}`);
    }
    const finalTabALayers = new Set(
      extractLayers(getTabDoc('tab_a').svgString, {}, {}).map((l) => l.id)
    );
    for (let i = 0; i < 9; i++) {
      assert.ok(finalTabALayers.has(`Concurrent_Layer_${i}`), `Lost concurrent layer Concurrent_Layer_${i}`);
    }
    assert.ok(finalTabALayers.has('Concurrent_Compound_9'), 'Lost concurrent compound tool layer');
    assert.equal(getTabDoc('tab_b').svgString.includes('Concurrent_Layer_'), false);
  } finally {
    for (const file of createdFiles) {
      const p = path.join(inspectionDir, file);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    await client.close();
    await server.close();
    ws.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

// =========================================================================
// SUITE 2: Phase 1 Geometry & Auditor Bug Fixes
// =========================================================================

test('PHASE 1 GEOMETRY: create_perspective_box primaryMountPlane, topCenterLine, computeLayerAnchors metadata, mount_on_plane tuckPx & shadow suppression', () => {
  const vp = { x: 2667, y: 1500 };

  // 1. Above-eye shelf -> primaryMountPlane MUST be horizontal frontTopEdge (skewDeg === 0), NEVER sloped side edge
  const shelf = createPerspectiveBox({
    vp,
    frontFace: { x: 300, y: 500, width: 900, height: 60 },
    depthRatio: 0.3,
  });
  assert.equal(shelf.aboveEye, true);
  assert.deepEqual(shelf.surfaces.primaryMountPlane, shelf.surfaces.frontTopEdge);
  assert.equal(shelf.surfaces.primaryMountPlane.skewDeg, 0);
  assert.equal(shelf.surfaces.topCenterLine, undefined);
  assert.ok(shelf.svg.includes('data-vm-above-eye="true"'));
  assert.ok(shelf.svg.includes('data-vm-vp="2667,1500"'));

  // 2. Below-eye tabletop -> emits topCenterLine mid-depth horizontal plane + data-vm-above-eye="false"
  const table = createPerspectiveBox({
    vp,
    frontFace: { x: 800, y: 1900, width: 1200, height: 120 },
    depthRatio: 0.35,
  });
  assert.equal(table.aboveEye, false);
  assert.ok(table.surfaces.topCenterLine, 'Below-eye box must emit topCenterLine');
  assert.equal(table.surfaces.topCenterLine!.skewDeg, 0);
  assert.ok(
    table.surfaces.topCenterLine!.y1 < table.surfaces.frontTopEdge.y1,
    'topCenterLine must sit recessed behind frontTopEdge on the visible top face'
  );
  assert.ok(table.svg.includes('data-vm-above-eye="false"'));
  assert.ok(table.svg.includes('data-vm-top-center='));

  // 3. computeLayerAnchors parses data-vm-above-eye / data-vm-vp / data-vm-top-center accurately
  const shelfAnchors = computeLayerAnchors(shelf.bbox, shelf.svg);
  assert.ok(shelfAnchors.planes.length >= 1);
  assert.equal(shelfAnchors.planes[0].aboveEye, true);
  assert.equal(shelfAnchors.planes[0].skewDeg, 0);

  const tableAnchors = computeLayerAnchors(table.bbox, table.svg);
  assert.ok(tableAnchors.topCenterLine, 'computeLayerAnchors must parse topCenterLine from box SVG');
  assert.equal(tableAnchors.planes[0].aboveEye, false);

  // Without metadata, aboveEye defaults safely to false (never guesses from cy < 900!)
  const noMetaAnchors = computeLayerAnchors(
    { x: 100, y: 100, width: 400, height: 80 },
    '<polygon points="100,100 500,100 500,180 100,180" data-vm-plane="100,100,500,100" />'
  );
  assert.equal(noMetaAnchors.planes[0].aboveEye, false);

  // 4. computePlaneMount: aboveEye auto-suppresses contactShadow & applies default tuckPx=4; explicit tuckPx honored
  const mAboveDefault = computePlaneMount({
    layerId: 'Bottle_Top',
    objectBBox: { x: 0, y: 0, width: 80, height: 180 },
    plane: shelf.surfaces.primaryMountPlane,
    positionT: 0.5,
    aboveEye: true,
    contactShadow: { enabled: true },
  });
  assert.equal(mAboveDefault.contactShadowSuppressed, true);
  assert.equal(mAboveDefault.contactShadowSvg, undefined);
  assert.equal(mAboveDefault.tuckPxApplied, 4);
  assert.equal(mAboveDefault.placedCoords.y, shelf.surfaces.primaryMountPlane.y1);
  assert.equal(
    mAboveDefault.mountedBBox.y + mAboveDefault.mountedBBox.height,
    shelf.surfaces.primaryMountPlane.y1 + 4
  );

  const mAboveExplicitZero = computePlaneMount({
    layerId: 'Bottle_Flush',
    objectBBox: { x: 0, y: 0, width: 80, height: 180 },
    plane: shelf.surfaces.primaryMountPlane,
    positionT: 0.5,
    aboveEye: true,
    tuckPx: 0,
  });
  assert.equal(mAboveExplicitZero.tuckPxApplied, undefined);
  assert.equal(
    mAboveExplicitZero.mountedBBox.y + mAboveExplicitZero.mountedBBox.height,
    shelf.surfaces.primaryMountPlane.y1
  );

  const mBelow = computePlaneMount({
    layerId: 'Mug_MidTable',
    objectBBox: { x: 0, y: 0, width: 90, height: 120 },
    plane: table.surfaces.topCenterLine!,
    positionT: 0.5,
    aboveEye: false,
    contactShadow: { enabled: true },
  });
  assert.equal(mBelow.contactShadowSuppressed, undefined);
  assert.ok(mBelow.contactShadowSvg?.includes('<ellipse'));
  assert.equal(mBelow.tuckPxApplied, undefined);
});

test('PHASE 1 GEOMETRY: project_shadow clipPolygon/clipInput, round_and_offset 0.00px inset overshoot, spline_path simplifyTolerancePx', () => {
  // 1. project_shadow clipping strictly inside a tabletop polygon
  const mug = { svg: '<rect x="360" y="200" width="80" height="200" />' };
  const clipPoly = [
    { x: 200, y: 400 },
    { x: 500, y: 400 },
    { x: 500, y: 460 },
    { x: 200, y: 460 },
  ];
  const clipped = runProjectShadow({
    source: mug,
    baselineY: 400,
    lightAngleDeg: 55,
    stretch: 0.9,
    clipPolygon: clipPoly,
  });
  assert.equal(clipped.clipped, true);
  assert.equal(Boolean(clipped.clippedOut), false);
  assert.ok(clipped.bbox.x >= 199.5 && clipped.bbox.x + clipped.bbox.width <= 500.5);
  assert.ok(clipped.bbox.y >= 399.5 && clipped.bbox.y + clipped.bbox.height <= 460.5);

  // Completely outside clip polygon -> clippedOut: true, d: ''
  const clippedOut = runProjectShadow({
    source: mug,
    baselineY: 400,
    lightAngleDeg: 25,
    stretch: 0.5,
    clipPolygon: [
      { x: 900, y: 900 },
      { x: 1100, y: 900 },
      { x: 1100, y: 1000 },
      { x: 900, y: 1000 },
    ],
  });
  assert.equal(clippedOut.clipped, true);
  assert.equal(clippedOut.clippedOut, true);
  assert.equal(clippedOut.d, '');

  // 2. round_and_offset: cornerRadius > 0 + negative offsetDistance has 0.00px outward overshoot!
  const sharpBox = { svg: '<rect x="100" y="200" width="300" height="200" />' };
  const insetRounded = runRoundAndOffset({
    input: sharpBox,
    cornerRadius: 24,
    offsetDistance: -15,
  });
  assert.ok(insetRounded.d.includes('c') || insetRounded.d.includes('C'), 'Expected rounded fillet curves');
  assert.ok(Math.abs(insetRounded.bbox.x - 115) <= 0.5, `Expected x=115, got ${insetRounded.bbox.x}`);
  assert.ok(Math.abs(insetRounded.bbox.y - 215) <= 0.5, `Expected y=215, got ${insetRounded.bbox.y}`);
  assert.ok(Math.abs(insetRounded.bbox.width - 270) <= 0.5, `Expected width=270, got ${insetRounded.bbox.width}`);
  assert.ok(Math.abs(insetRounded.bbox.height - 170) <= 0.5, `Expected height=170, got ${insetRounded.bbox.height}`);

  // 3. spline_path: tapered ribbon rail simplification reduces anchor bloat significantly
  const pts = [
    { x: 100, y: 500 },
    { x: 260, y: 310 },
    { x: 480, y: 280 },
    { x: 700, y: 390 },
    { x: 900, y: 240 },
  ];
  const rawTaper = runSplinePath({
    points: pts,
    expandToFilledShape: true,
    startWidth: 32,
    endWidth: 6,
    simplifyTolerancePx: 0,
  });
  const cleanTaper = runSplinePath({
    points: pts,
    expandToFilledShape: true,
    startWidth: 32,
    endWidth: 6,
    simplifyTolerancePx: 0.75,
  });
  assert.ok(
    cleanTaper.anchorCount < rawTaper.anchorCount * 0.45,
    `Expected simplified tapered ribbon (${cleanTaper.anchorCount} anchors) to be much lighter than raw (${rawTaper.anchorCount} anchors)`
  );
  assert.equal(runStockAudit(wrapArtboard(cleanTaper.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

test('PHASE 1 AUDITORS: stockAudit aggregates INFO into infoSummary & seamAudit eliminates reflection/scatter false positives', () => {
  // 1. stockAudit INFO aggregation
  const manyInfoSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <defs>
        <clipPath id="cp1"><rect x="0" y="0" width="400" height="400" /></clipPath>
      </defs>
      <g id="Soft_Layer" clip-path="url(#cp1)">
        <rect x="20" y="20" width="100" height="100" fill="#3B82F6" opacity="0.4" />
        <rect x="140" y="20" width="100" height="100" fill="#10B981" opacity="0.5" />
        <rect x="260" y="20" width="100" height="100" fill="#F59E0B" opacity="0.6" />
        <rect x="380" y="20" width="100" height="100" fill="#EF4444" opacity="0.7" />
      </g>
    </svg>`;
  const stockReport = runStockAudit(manyInfoSvg, { width: 1200, height: 800 });
  assert.equal(stockReport.status, 'PASS');
  assert.equal(stockReport.hazardCount.fail, 0);
  assert.equal(stockReport.hazardCount.info, 6, 'hazardCount.info must keep exact count (4 opacity + 2 clip notes)');
  assert.equal(stockReport.infoSummary?.SEMI_TRANSPARENT_OPACITY, 4);
  assert.equal(stockReport.infoSummary?.CLIP_OR_MASK_COMPLEXITY, 2);
  assert.equal(
    stockReport.issues.filter((i) => i.severity === 'INFO').length,
    0,
    'INFO items must be summarized in infoSummary instead of flooding issues[]'
  );

  // 2. seamAudit: MITER_STEP_MISMATCH ignores reflection/lighting/shadow ancestors
  const reflectionSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1000">
      <g id="Beam_Main"><rect x="100" y="200" width="400" height="40" fill="#475569" /></g>
      <g id="Glass_Reflection" data-vm-role="lighting"><rect x="500" y="212" width="400" height="40" fill="#FFFFFF" opacity="0.2" /></g>
    </svg>`;
  const reflReport = runSeamAudit(
    reflectionSvg,
    { width: 1200, height: 1000 },
    [makeLayerMeta({ id: 'Beam_Main' }), makeLayerMeta({ id: 'Glass_Reflection', role: 'lighting' })],
    [
      { layerId: 'Beam_Main', name: 'Beam_Main', x: 100, y: 200, width: 400, height: 40, outOfBounds: false },
      { layerId: 'Glass_Reflection', name: 'Glass_Reflection', x: 500, y: 212, width: 400, height: 40, outOfBounds: false },
    ]
  );
  assert.equal(
    reflReport.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH').length,
    0,
    'Reflection/lighting layer must not trigger MITER_STEP_MISMATCH'
  );

  // 3. seamAudit: INTRA_GROUP_OCCLUSION checks individual child shape bboxes (sparse scatter must NOT false-positive!)
  const scatterSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1000">
      <g id="Props_Group">
        <g id="Center_Logo"><rect x="450" y="450" width="120" height="120" fill="#3B82F6" /></g>
        <g id="Corner_Sparkles">
          <circle cx="120" cy="120" r="20" fill="#FDE68A" />
          <circle cx="920" cy="880" r="20" fill="#FDE68A" />
        </g>
      </g>
    </svg>`;
  const scatterLayers = [
    makeLayerMeta({ id: 'Props_Group', isGroup: true, childIds: ['Center_Logo', 'Corner_Sparkles'] }),
    makeLayerMeta({ id: 'Center_Logo', parentId: 'Props_Group', depth: 1 }),
    makeLayerMeta({ id: 'Corner_Sparkles', parentId: 'Props_Group', depth: 1, elementCount: 2 }),
  ];
  const scatterBoxes: LayerBoundingBox[] = [
    { layerId: 'Props_Group', name: 'Props_Group', x: 100, y: 100, width: 840, height: 800, outOfBounds: false },
    { layerId: 'Center_Logo', name: 'Center_Logo', x: 450, y: 450, width: 120, height: 120, outOfBounds: false },
    // Combined group bbox completely covers Center_Logo, even though individual circles are far in the corners!
    { layerId: 'Corner_Sparkles', name: 'Corner_Sparkles', x: 100, y: 100, width: 840, height: 800, outOfBounds: false },
  ];
  const scatterReport = runSeamAudit(scatterSvg, { width: 1200, height: 1000 }, scatterLayers, scatterBoxes);
  assert.equal(
    scatterReport.defects.filter((d) => d.type === 'INTRA_GROUP_OCCLUSION').length,
    0,
    'Sparse scatter layer whose individual child shapes do not overlap Center_Logo must not trigger INTRA_GROUP_OCCLUSION'
  );
});

// =========================================================================
// SUITE 3: Phase 3 Pure-Vector EPS-10 Tools (Unit + MCP Integration)
// =========================================================================

test('PHASE 3 UNIT: create_2pt_perspective_box horizon culling, VP ray collinearity & project_to_quad interop', () => {
  const vpLeft = { x: 200, y: 700 };
  const vpRight = { x: 1800, y: 700 };

  // Below horizon -> topQuad visible, bottomQuad hidden
  const below = runCreate2PtPerspectiveBox({
    vpLeft,
    vpRight,
    frontEdge: { x: 960, topY: 900, bottomY: 1300 },
    leftWidthRatio: 0.35,
    rightWidthRatio: 0.4,
  });
  assert.ok(below.quads.topQuad, 'Below-horizon 2pt box must expose topQuad');
  assert.equal(below.quads.bottomQuad, undefined);
  assert.ok(below.visibleFaces.includes('top'));
  assert.ok(below.hiddenFaces.includes('bottom'));

  // Collinearity check: leftQuad.tl must lie exactly on the ray from frontEdge top to vpLeft
  const dx1 = below.quads.leftQuad.tl.x - 960;
  const dy1 = below.quads.leftQuad.tl.y - 900;
  const dx2 = vpLeft.x - 960;
  const dy2 = vpLeft.y - 900;
  const cross = Math.abs(dx1 * dy2 - dy1 * dx2);
  assert.ok(cross < 1.0, `Expected leftQuad.tl collinear with vpLeft ray, cross=${cross}`);

  // Above horizon -> bottomQuad visible, topQuad hidden
  const above = runCreate2PtPerspectiveBox({
    vpLeft,
    vpRight,
    frontEdge: { x: 1000, topY: 200, bottomY: 500 },
  });
  assert.ok(above.quads.bottomQuad, 'Above-horizon 2pt box must expose bottomQuad');
  assert.equal(above.quads.topQuad, undefined);

  // Straddling horizon -> neither topQuad nor bottomQuad visible
  const straddle = runCreate2PtPerspectiveBox({
    vpLeft,
    vpRight,
    frontEdge: { x: 1000, topY: 400, bottomY: 1000 },
  });
  assert.equal(straddle.quads.topQuad, undefined);
  assert.equal(straddle.quads.bottomQuad, undefined);

  // Seamless interop: pipe leftQuad directly into project_to_quad!
  const projectedPoster = runProjectToQuad({
    input: { svg: '<rect x="0" y="0" width="200" height="300" fill="#F59E0B" />' },
    sourceRect: { x: 0, y: 0, width: 200, height: 300 },
    targetQuad: below.quads.leftQuad,
  });
  assert.equal(projectedPoster.pathCount, 1);
  assert.equal(
    runStockAudit(wrapArtboard(below.svg + projectedPoster.svg), { width: 2000, height: 1500 }).hazardCount.fail,
    0
  );
});

test('PHASE 3 UNIT: wrap_to_cylinder analytical UV mapping, adaptive curve subdivision & EPS-10 compliance', () => {
  const cx = 800;
  const radius = 160;
  const pitchDeg = 18;
  const wrapped = runWrapToCylinder({
    input: { svg: '<rect x="0" y="0" width="300" height="120" fill="#2563EB" />' },
    sourceRect: { x: 0, y: 0, width: 300, height: 120 },
    cylinder: {
      cx,
      topY: 400,
      bottomY: 640,
      radius,
      pitchDeg,
      spanAngleDeg: 130,
    },
    subdivideTolerancePx: 0.8,
  });

  assert.equal(wrapped.pathCount, 1);
  assert.ok(wrapped.subdivisionCount > 0, 'Straight horizontal edges must adaptively subdivide along cylinder curvature');
  assert.equal(/\b(NaN|Infinity)\b/.test(wrapped.svg), false);
  // Analytical X half-width = R * sin(65 deg) = 160 * 0.9063 ≈ 145.0 -> total width ≈ 290.0
  const expectedWidth = 2 * radius * Math.sin((65 * Math.PI) / 180);
  assert.ok(
    Math.abs(wrapped.bbox.width - expectedWidth) <= 2.5,
    `Expected wrapped width ~${expectedWidth.toFixed(1)}, got ${wrapped.bbox.width}`
  );
  // Centerline bows downward by R * sin(pitch) * (1 - cos(65 deg)) > 0
  const expectedBow = radius * Math.sin((pitchDeg * Math.PI) / 180) * (1 - Math.cos((65 * Math.PI) / 180));
  assert.ok(wrapped.bbox.height > 240 + expectedBow * 0.7);
  assert.equal(runStockAudit(wrapArtboard(wrapped.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

test('PHASE 3 UNIT: blend_paths morph steps, easing, hex color & opacity interpolation, open & closed EPS-10 output', () => {
  const closedBlend = runBlendPaths({
    pathA: { svg: '<rect x="100" y="200" width="140" height="140" />' },
    pathB: { svg: '<circle cx="800" cy="270" r="90" />' },
    steps: 6,
    easing: 'easeInOut',
    colorA: '#1D4ED8',
    colorB: '#F59E0B',
    opacityA: 1,
    opacityB: 0.4,
  });
  assert.equal(closedBlend.stepCount, 6);
  assert.equal(closedBlend.paths.length, 6);
  assert.equal(closedBlend.colors[0], '#1D4ED8');
  assert.equal(closedBlend.colors[5], '#F59E0B');
  assert.notEqual(closedBlend.colors[2], closedBlend.colors[0]);
  assert.notEqual(closedBlend.colors[2], closedBlend.colors[5]);
  assert.equal(runStockAudit(wrapArtboard(closedBlend.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Open stroke morph enforces fill="none"
  const openBlend = runBlendPaths({
    pathA: { d: 'M 100 100 Q 300 20 500 100' },
    pathB: { d: 'M 100 400 Q 300 480 500 400' },
    steps: 5,
    easing: 'easeOut',
    colorA: '#38BDF8',
    colorB: '#818CF8',
    strokeWidth: 4,
  });
  assert.equal(openBlend.stepCount, 5);
  assert.ok(openBlend.svg.includes('fill="none"'));
  assert.equal(runStockAudit(wrapArtboard(openBlend.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

test('PHASE 3 UNIT: generate_organic_asset determinism, all 3 kinds, 3 semantic tone groups, strict bbox containment & EPS-10 pass', () => {
  const bbox = { x: 200, y: 150, width: 640, height: 320 };
  const kinds = ['cloud_bank', 'foliage_cluster', 'water_ripples'] as const;

  for (const kind of kinds) {
    const run1 = runGenerateOrganicAsset({ kind, bbox, seed: 1337, density: 6 });
    const run2 = runGenerateOrganicAsset({ kind, bbox, seed: 1337, density: 6 });
    const diffSeed = runGenerateOrganicAsset({ kind, bbox, seed: 4242, density: 6 });

    // Strict determinism
    assert.equal(run1.svg, run2.svg, `${kind}: identical seed must produce byte-for-byte identical SVG`);
    assert.notEqual(run1.svg, diffSeed.svg, `${kind}: different seed must produce a distinct variation`);
    assert.deepEqual(run1.groups, ['shadow_mass', 'midtone_body', 'sunlit_rim']);
    assert.ok(run1.svg.includes('data-vm-organic-group="shadow_mass"'));
    assert.ok(run1.svg.includes('data-vm-organic-group="midtone_body"'));
    assert.ok(run1.svg.includes('data-vm-organic-group="sunlit_rim"'));
    assert.equal(/\b(NaN|Infinity)\b/.test(run1.svg), false);

    // Strict bbox containment
    assert.ok(run1.bbox.x >= bbox.x - 1.5, `${kind}: bbox.x=${run1.bbox.x} escaped minX=${bbox.x}`);
    assert.ok(run1.bbox.y >= bbox.y - 1.5, `${kind}: bbox.y=${run1.bbox.y} escaped minY=${bbox.y}`);
    assert.ok(
      run1.bbox.x + run1.bbox.width <= bbox.x + bbox.width + 1.5,
      `${kind}: bbox.maxX escaped maxX=${bbox.x + bbox.width}`
    );
    assert.ok(
      run1.bbox.y + run1.bbox.height <= bbox.y + bbox.height + 1.5,
      `${kind}: bbox.maxY escaped maxY=${bbox.y + bbox.height}`
    );

    const audit = runStockAudit(wrapArtboard(run1.svg, 2000, 1500, run1.defsSvg), { width: 2000, height: 1500 });
    assert.equal(
      audit.hazardCount.fail,
      0,
      `${kind}: failed stock audit: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
  }
});

test('PHASE 3 MCP INTEGRATION & 10-SHOT WORKFLOW CONTRACT: all 4 new tools + clipToLayerId + instructions enforce Pass 1 (10-shot) & Pass 2 verification', async () => {
  let doc: StudioDocument = {
    id: 'p3_doc',
    name: 'Phase 3 Scene',
    artboard: {
      preset: '16:9-4k',
      width: 5334,
      height: 3000,
      backgroundMode: 'solid',
      backgroundColor: '#0F172A',
    },
    svgString: createBlankStudioSvg(5334, 3000, '#0F172A'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };

  const bus = new StudioCommandBus({
    getDocument: () => doc,
    getMode: () => 'vector',
    commitDocument: (next) => {
      doc = next;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({ undone: false, historyRemaining: 0, documentName: doc.name, layerCount: 1 }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listProjects: async () => [doc],
      getProject: async () => doc,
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
      captureSnapshotBase64: async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    },
  });

  const bridge = {
    isConnected: () => true,
    broadcast: () => {},
    getMcpActiveTabId: () => 'p3_doc',
    setMcpActiveTabId: () => {},
    runSerializedForTab: <T>(_tabId: string | undefined, fn: () => Promise<T>) => fn(),
    executeCommand: (cmd: unknown) => bus.execute(cmd),
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'phase3-integration', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'phase3-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Contract check on MCP server instructions & request_visual_inspection tool description
    assert.match(STUDIO_MCP_INSTRUCTIONS, /10-shot/i);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /Pass 1/i);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /Pass 2/i);
    const listed = await client.listTools();
    const inspectTool = listed.tools.find((t) => t.name === 'request_visual_inspection');
    assert.ok(inspectTool);
    assert.match(inspectTool.description || '', /10-shot|1 full/i);
    assert.match(inspectTool.description || '', /Pass 2|second/i);
    assert.ok(listed.tools.some((t) => t.name === 'insert_from_kit'), 'insert_from_kit name must be preserved');

    // 2. Invoke all 4 new Phase 3 tools via MCP with targetLayerId auto-upsert
    const box2pt = await callToolJson<{ upsertedLayerId?: string; quads: { leftQuad: unknown } }>(
      client,
      'create_2pt_perspective_box',
      {
        vpLeft: { x: 400, y: 1200 },
        vpRight: { x: 4900, y: 1200 },
        frontEdge: { x: 2500, topY: 1400, bottomY: 2200 },
        targetLayerId: 'Corner_Building_2Pt',
      }
    );
    assert.equal(box2pt.ok, true, box2pt.error);
    assert.equal(box2pt.data?.upsertedLayerId, 'Corner_Building_2Pt');

    const wrapRes = await callToolJson<{ upsertedLayerId?: string; silhouetteD?: string; svg: string }>(
      client,
      'wrap_to_cylinder',
      {
        input: {
          svg: '<g opacity="0.4"><rect x="0" y="0" width="240" height="100" fill="#F59E0B" /></g>',
        },
        sourceRect: { x: 0, y: 0, width: 240, height: 100 },
        cylinder: { cx: 1200, topY: 1500, bottomY: 1750, radius: 140, pitchDeg: 14, angleStartDeg: -90, angleEndDeg: 90 },
        targetLayerId: 'Wrapped_Can_Label',
      }
    );
    assert.equal(wrapRes.ok, true, wrapRes.error);
    assert.equal(wrapRes.data?.upsertedLayerId, 'Wrapped_Can_Label');
    assert.ok(wrapRes.data?.silhouetteD && wrapRes.data.silhouetteD.includes('Z'), 'wrap_to_cylinder MCP result must return silhouetteD');
    assert.match(wrapRes.data?.svg || '', /opacity="0\.4"/, 'wrap_to_cylinder MCP tool must preserve parent <g opacity>');

    const quadOpacityRes = await callToolJson<{ svg: string }>(client, 'project_to_quad', {
      input: {
        svg: '<g opacity="0.5"><g opacity="0.8"><line x1="0" y1="50" x2="200" y2="50" stroke="#FFFFFF" stroke-width="3" /></g></g>',
      },
      sourceRect: { x: 0, y: 0, width: 200, height: 100 },
      targetQuad: {
        tl: { x: 100, y: 100 },
        tr: { x: 420, y: 140 },
        br: { x: 400, y: 360 },
        bl: { x: 120, y: 320 },
      },
    });
    assert.equal(quadOpacityRes.ok, true, quadOpacityRes.error);
    assert.match(quadOpacityRes.data?.svg || '', /opacity="0\.4"/, 'project_to_quad MCP tool must preserve multiplied parent <g opacity>');

    const blendRes = await callToolJson<{ upsertedLayerId?: string; stepCount: number }>(
      client,
      'blend_paths',
      {
        pathA: { svg: '<circle cx="3200" cy="700" r="60" />' },
        pathB: { svg: '<circle cx="3900" cy="700" r="120" />' },
        steps: 5,
        colorA: '#38BDF8',
        colorB: '#6366F1',
        targetLayerId: 'Orb_Blend_Ribbon',
      }
    );
    assert.equal(blendRes.ok, true, blendRes.error);
    assert.equal(blendRes.data?.stepCount, 5);

    assert.equal(listed.tools.some((t) => t.name === 'generate_organic_asset'), false, 'generate_organic_asset must not be registered in v1.0');

    // 3. Test project_shadow clipToLayerId via MCP
    await callToolJson(client, 'batch_upsert_layers', {
      layers: [
        { id: 'Desk_Surface', innerSvg: '<rect x="200" y="2300" width="700" height="220" fill="#78350F" />' },
        { id: 'Desk_Lamp', innerSvg: '<rect x="420" y="1900" width="120" height="400" fill="#1E293B" />' },
      ],
    });
    const clippedShadow = await callToolJson<{ clipped?: boolean; upsertedLayerId?: string }>(
      client,
      'project_shadow',
      {
        source: { layerId: 'Desk_Lamp' },
        baselineY: 2300,
        lightAngleDeg: 40,
        stretch: 0.7,
        clipToLayerId: 'Desk_Surface',
        targetLayerId: 'Desk_Lamp_Shadow',
      }
    );
    assert.equal(clippedShadow.ok, true, clippedShadow.error);
    assert.equal(clippedShadow.data?.clipped, true);
    assert.equal(clippedShadow.data?.upsertedLayerId, 'Desk_Lamp_Shadow');

    // 4. Full stock audit passes with 0 FAILs on the complete Phase 3 canvas
    const audit = runStockAudit(doc.svgString, doc.artboard);
    assert.equal(
      audit.hazardCount.fail,
      0,
      `Phase 3 canvas failed stock audit: ${audit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
  } finally {
    await client.close();
    await server.close();
  }
});

// =========================================================================
// SUITE 4: Post-Inspection Visual Bug Fixes (Opacity, Cylinder ±90° & Organic Quality)
// =========================================================================

function extractPathAttrs(svg: string): Array<{
  d: string;
  opacity?: number;
  fill?: string;
  stroke?: string;
}> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${svg}</svg>`, 'image/svg+xml');
  const paths = Array.from(doc.querySelectorAll('path'));
  return paths.map((el) => ({
    d: el.getAttribute('d') || '',
    opacity: el.hasAttribute('opacity') ? Number(el.getAttribute('opacity')) : undefined,
    fill: el.getAttribute('fill') || undefined,
    stroke: el.getAttribute('stroke') || undefined,
  }));
}

const paperMod = require('paper') as {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  PaperScope: new () => any;
};

function measurePathDCoords(d: string): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  subpathCount: number;
} {
  const subpathCount = (d.match(/[Mm]/g) || []).length;
  const scope = new paperMod.PaperScope();
  scope.setup(new scope.Size(10000, 10000));
  try {
    const item = scope.CompoundPath ? new scope.CompoundPath(d) : new scope.Path(d);
    const b = item.bounds;
    const res = {
      minX: b.x,
      maxX: b.x + b.width,
      minY: b.y,
      maxY: b.y + b.height,
      subpathCount,
    };
    item.remove();
    return res;
  } finally {
    if (scope.project) scope.project.remove();
  }
}

test('FIX 1: project_to_quad & wrap_to_cylinder inherit and multiply nested parent <g opacity>', () => {
  const nestedSvg = `
    <g opacity="0.5">
      <g opacity="0.8">
        <line x1="0" y1="40" x2="200" y2="40" stroke="#FFFFFF" stroke-width="3" />
        <rect x="20" y="60" width="160" height="40" fill="#38BDF8" opacity="0.5" />
      </g>
    </g>
  `;

  const quad = runProjectToQuad({
    input: { svg: nestedSvg },
    sourceRect: { x: 0, y: 0, width: 200, height: 120 },
    targetQuad: {
      tl: { x: 100, y: 100 },
      tr: { x: 420, y: 130 },
      br: { x: 400, y: 360 },
      bl: { x: 110, y: 320 },
    },
  });
  const quadPaths = extractPathAttrs(quad.svg);
  assert.equal(quadPaths.length, 2);
  assert.ok(
    Math.abs((quadPaths[0].opacity ?? 1) - 0.4) < 1e-3,
    `project_to_quad line should inherit opacity=0.4 (0.5*0.8), got ${quadPaths[0].opacity}`
  );
  assert.ok(
    Math.abs((quadPaths[1].opacity ?? 1) - 0.2) < 1e-3,
    `project_to_quad rect should multiply opacity=0.2 (0.5*0.8*0.5), got ${quadPaths[1].opacity}`
  );

  const cyl = runWrapToCylinder({
    input: { svg: nestedSvg },
    sourceRect: { x: 0, y: 0, width: 200, height: 120 },
    cylinder: { cx: 600, topY: 200, bottomY: 500, radius: 140, pitchDeg: 14, angleStartDeg: -80, angleEndDeg: 80 },
  });
  const cylPaths = extractPathAttrs(cyl.svg);
  assert.equal(cylPaths.length, 2);
  assert.ok(
    Math.abs((cylPaths[0].opacity ?? 1) - 0.4) < 1e-3,
    `wrap_to_cylinder line should inherit opacity=0.4 (0.5*0.8), got ${cylPaths[0].opacity}`
  );
  assert.ok(
    Math.abs((cylPaths[1].opacity ?? 1) - 0.2) < 1e-3,
    `wrap_to_cylinder rect should multiply opacity=0.2 (0.5*0.8*0.5), got ${cylPaths[1].opacity}`
  );
});

test('FIX 2: wrap_to_cylinder emits exact matching silhouetteD & supports ±90° with zero edge gap or top overshoot', () => {
  const cx = 800;
  const radius = 180;
  const topY = 300;
  const bottomY = 720;

  for (const pitchDeg of [18, -16]) {
    const sinPitch = Math.sin((pitchDeg * Math.PI) / 180);
    const facadeSvg = `
      <g>
        <line x1="0" y1="0" x2="300" y2="0" stroke="#E2E8F0" stroke-width="2" />
        <line x1="0" y1="60" x2="300" y2="60" stroke="#E2E8F0" stroke-width="2" />
        <line x1="0" y1="120" x2="300" y2="120" stroke="#E2E8F0" stroke-width="2" />
        <line x1="75" y1="0" x2="75" y2="120" stroke="#94A3B8" stroke-width="2" />
        <line x1="150" y1="0" x2="150" y2="120" stroke="#94A3B8" stroke-width="2" />
        <line x1="225" y1="0" x2="225" y2="120" stroke="#94A3B8" stroke-width="2" />
      </g>
    `;
    const wrapped = runWrapToCylinder({
      input: { svg: facadeSvg },
      sourceRect: { x: 0, y: 0, width: 300, height: 120 },
      cylinder: {
        cx,
        topY,
        bottomY,
        radius,
        pitchDeg,
        angleStartDeg: -90,
        angleEndDeg: 90,
      },
      subdivideTolerancePx: 0.75,
    });

    assert.ok(wrapped.silhouetteD && wrapped.silhouetteD.endsWith('Z'), `pitch=${pitchDeg}: silhouetteD must be a closed path`);
    assert.equal(/\b(NaN|Infinity)\b/.test(wrapped.silhouetteD), false);
    assert.equal(/\b(NaN|Infinity)\b/.test(wrapped.svg), false);

    // Check silhouetteD spans exact [cx - R, cx + R] and exact top/bottom elliptical bow
    const silBox = measurePathDCoords(wrapped.silhouetteD);
    assert.ok(Math.abs(silBox.minX - (cx - radius)) < 0.5, `pitch=${pitchDeg}: silhouette minX=${silBox.minX}`);
    assert.ok(Math.abs(silBox.maxX - (cx + radius)) < 0.5, `pitch=${pitchDeg}: silhouette maxX=${silBox.maxX}`);
    const expectedMinY = Math.min(topY, topY + radius * sinPitch);
    const expectedMaxY = Math.max(bottomY, bottomY + radius * sinPitch);
    assert.ok(Math.abs(silBox.minY - expectedMinY) < 0.5, `pitch=${pitchDeg}: silhouette minY=${silBox.minY}, expected=${expectedMinY}`);
    assert.ok(Math.abs(silBox.maxY - expectedMaxY) < 0.5, `pitch=${pitchDeg}: silhouette maxY=${silBox.maxY}, expected=${expectedMaxY}`);

    const paths = extractPathAttrs(wrapped.svg);
    assert.equal(paths.length, 6);

    // Floor lines (indices 0, 1, 2) must reach exact cx - R and cx + R with zero 3px gap
    for (let i = 0; i < 3; i++) {
      const box = measurePathDCoords(paths[i].d);
      assert.ok(
        Math.abs(box.minX - (cx - radius)) < 0.5,
        `pitch=${pitchDeg}: floor line ${i} left endpoint gap: minX=${box.minX}, expected=${cx - radius}`
      );
      assert.ok(
        Math.abs(box.maxX - (cx + radius)) < 0.5,
        `pitch=${pitchDeg}: floor line ${i} right endpoint gap: maxX=${box.maxX}, expected=${cx + radius}`
      );
    }

    // Vertical mullions (indices 3, 4, 5) must stay strictly within exact top/bottom silhouette curves
    const mullionUs = [0.25, 0.5, 0.75];
    for (let i = 0; i < 3; i++) {
      const theta = ((mullionUs[i] - 0.5) * Math.PI); // [-pi/2, +pi/2]
      const expectedTopY = topY + radius * sinPitch * Math.cos(theta);
      const expectedBottomY = bottomY + radius * sinPitch * Math.cos(theta);
      const box = measurePathDCoords(paths[3 + i].d);
      assert.ok(
        box.minY >= expectedTopY - 0.5,
        `pitch=${pitchDeg}: mullion ${i} poked above top curve: minY=${box.minY}, expectedTopY=${expectedTopY}`
      );
      assert.ok(
        box.maxY <= expectedBottomY + 0.5,
        `pitch=${pitchDeg}: mullion ${i} poked below bottom curve: maxY=${box.maxY}, expectedBottomY=${expectedBottomY}`
      );
    }

    // Combined silhouette + wrapped lines must pass EPS-10 stock audit with 0 FAILs
    const combined = `<path d="${wrapped.silhouetteD}" fill="#1E3A8A" />${wrapped.svg}`;
    assert.equal(runStockAudit(wrapArtboard(combined), { width: 2000, height: 1500 }).hazardCount.fail, 0);
  }
});

test('FIX 3: generate_organic_asset produces inset soft clouds, cohesive foliage crowns & delicate semi-transparent water ripples', () => {
  const parser = new DOMParser();

  // 1. cloud_bank: strictly inset inside bbox (no flat guillotine edge clip), single connected silhouette, soft sunlit_rim opacity < 1
  const cloudBbox = { x: 200, y: 120, width: 720, height: 260 };
  const cloud = runGenerateOrganicAsset({ kind: 'cloud_bank', bbox: cloudBbox, seed: 101, density: 6 });
  assert.ok(cloud.bbox.x >= cloudBbox.x + 8, `cloud_bank should be inset from left edge, got x=${cloud.bbox.x}`);
  assert.ok(
    cloud.bbox.x + cloud.bbox.width <= cloudBbox.x + cloudBbox.width - 8,
    `cloud_bank should be inset from right edge`
  );
  assert.ok(cloud.bbox.y >= cloudBbox.y + 6, `cloud_bank should be inset from top edge, got y=${cloud.bbox.y}`);
  assert.ok(
    cloud.bbox.y + cloud.bbox.height <= cloudBbox.y + cloudBbox.height - 6,
    `cloud_bank should be inset from bottom edge (no flat guillotine bottom cut)`
  );
  const cloudDoc = parser.parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${cloud.svg}</svg>`, 'image/svg+xml');
  const cloudShadowPaths = Array.from(cloudDoc.querySelectorAll('[data-vm-organic-group="shadow_mass"] path'));
  assert.equal(cloudShadowPaths.length, 1);
  assert.equal(
    measurePathDCoords(cloudShadowPaths[0].getAttribute('d') || '').subpathCount,
    1,
    'cloud_bank shadow_mass must be a single cohesive silhouette (no detached islands)'
  );
  const cloudRimPaths = Array.from(cloudDoc.querySelectorAll('[data-vm-organic-group="sunlit_rim"] path'));
  assert.ok(cloudRimPaths.length >= 1);
  for (const rim of cloudRimPaths) {
    const op = Number(rim.getAttribute('opacity') ?? '1');
    assert.ok(op > 0 && op < 1, `cloud_bank sunlit_rim should be softly semi-transparent, got opacity=${op}`);
  }
  assert.equal(runStockAudit(wrapArtboard(cloud.svg, 2000, 1500, cloud.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // 2. foliage_cluster: single connected canopy (zero detached floating blobs), inset inside bbox, directional sunlit_rim
  const foliageBbox = { x: 300, y: 200, width: 520, height: 340 };
  const foliage = runGenerateOrganicAsset({
    kind: 'foliage_cluster',
    bbox: foliageBbox,
    seed: 202,
    density: 7,
    lightAngleDeg: -50,
  });
  assert.ok(foliage.bbox.x >= foliageBbox.x + 6, 'foliage_cluster should be inset from left edge');
  assert.ok(foliage.bbox.x + foliage.bbox.width <= foliageBbox.x + foliageBbox.width - 6, 'foliage_cluster should be inset from right edge');
  assert.ok(foliage.bbox.y >= foliageBbox.y + 6, 'foliage_cluster should be inset from top edge');
  assert.ok(foliage.bbox.y + foliage.bbox.height <= foliageBbox.y + foliageBbox.height - 6, 'foliage_cluster should be inset from bottom edge');

  const foliageDoc = parser.parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${foliage.svg}</svg>`, 'image/svg+xml');
  const foliageShadow = Array.from(foliageDoc.querySelectorAll('[data-vm-organic-group="shadow_mass"] path'));
  const foliageMid = Array.from(foliageDoc.querySelectorAll('[data-vm-organic-group="midtone_body"] path'));
  const foliageRim = Array.from(foliageDoc.querySelectorAll('[data-vm-organic-group="sunlit_rim"] path'));
  assert.equal(foliageShadow.length, 1);
  assert.ok(foliageMid.length >= 1, 'foliage_cluster midtone_body must emit main crown plus optional interior depth pockets');
  assert.equal(
    measurePathDCoords(foliageShadow[0].getAttribute('d') || '').subpathCount,
    1,
    'foliage_cluster shadow_mass must be a single connected crown (zero floating blobs)'
  );
  assert.equal(
    measurePathDCoords(foliageMid[0].getAttribute('d') || '').subpathCount,
    1,
    'foliage_cluster primary midtone_body must be a single connected crown (zero floating blobs)'
  );
  assert.ok(foliageRim.length >= 1);
  for (const rim of foliageRim) {
    const op = Number(rim.getAttribute('opacity') ?? '1');
    assert.ok(op > 0 && op < 1, `foliage_cluster sunlit_rim should have soft opacity < 1, got ${op}`);
  }
  const midBox = measurePathDCoords(foliageMid[0].getAttribute('d') || '');
  const rimBox = measurePathDCoords(foliageRim[0].getAttribute('d') || '');
  const midCenterY = (midBox.minY + midBox.maxY) / 2;
  const rimCenterY = (rimBox.minY + rimBox.maxY) / 2;
  assert.ok(
    rimCenterY < midCenterY,
    `foliage_cluster sunlit_rim (centerY=${rimCenterY.toFixed(1)}) should sit higher on the sunlit upper crown than midtone_body (${midCenterY.toFixed(1)})`
  );
  assert.equal(runStockAudit(wrapArtboard(foliage.svg, 2000, 1500, foliage.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // 3. water_ripples: thin needle-tapered semi-transparent shimmer strokes, denser/brighter near horizon, sparser/softer in foreground
  const waterBbox = { x: 100, y: 600, width: 1200, height: 450 };
  const water = runGenerateOrganicAsset({ kind: 'water_ripples', bbox: waterBbox, seed: 303, density: 6 });
  const ripplePaths = extractPathAttrs(water.svg);
  assert.ok(ripplePaths.length >= 24, `Expected abundant delicate shimmer strokes, got ${ripplePaths.length}`);

  const midY = waterBbox.y + waterBbox.height * 0.5;
  const horizonBandMaxY = waterBbox.y + waterBbox.height * 0.25;
  const topHalfOpacities: number[] = [];
  const bottomHalfOpacities: number[] = [];

  for (const r of ripplePaths) {
    assert.ok(
      r.opacity !== undefined && r.opacity >= 0.179 && r.opacity <= 0.751,
      `Every water ripple must have semi-transparent opacity in [0.18, 0.75], got ${r.opacity}`
    );
    const box = measurePathDCoords(r.d);
    const w = box.maxX - box.minX;
    const h = box.maxY - box.minY;
    const cy = (box.minY + box.maxY) / 2;

    assert.ok(h <= 12.2, `Water ripple too thick/canoe-like: height=${h.toFixed(2)}px (max 12px)`);
    assert.ok(w / Math.max(0.5, h) >= 6, `Water ripple should be a sleek horizontal shimmer (aspect >= 6), got ${(w / h).toFixed(1)}`);
    if (cy <= horizonBandMaxY) {
      assert.ok(h <= 4.2, `Near-horizon water ripple too thick: height=${h.toFixed(2)}px (max 4px)`);
    }

    if (cy < midY) topHalfOpacities.push(r.opacity);
    else bottomHalfOpacities.push(r.opacity);
  }

  assert.ok(
    topHalfOpacities.length > bottomHalfOpacities.length,
    `Water ripples should be denser near horizon (top=${topHalfOpacities.length}) than foreground (bottom=${bottomHalfOpacities.length})`
  );
  const avgTopOp = topHalfOpacities.reduce((a, b) => a + b, 0) / topHalfOpacities.length;
  const avgBotOp = bottomHalfOpacities.reduce((a, b) => a + b, 0) / bottomHalfOpacities.length;
  assert.ok(
    avgTopOp > avgBotOp,
    `Water ripples should be brighter near horizon (avgTop=${avgTopOp.toFixed(3)}) than foreground (avgBot=${avgBotOp.toFixed(3)})`
  );
  assert.equal(runStockAudit(wrapArtboard(water.svg, 2000, 1500, water.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

// =========================================================================
// SUITE 5: Realism, Reflection & Solo-Inspection Upgrade (Workstreams 1-5)
// =========================================================================

test('WORKSTREAM 1: wrap_to_cylinder bottomPitchDeg=0 flat ground base, get_layer_anchors plane dedupe & exportCleanSvg nested xmlns cleanup', () => {
  // 1. wrap_to_cylinder: tall tower with pitchDeg=-8 and bottomPitchDeg=0 -> curved roof + flat flush ground base
  const cx = 1000;
  const radius = 200;
  const topY = 300;
  const bottomY = 1200;
  const facadeSvg = `
    <g>
      <line x1="0" y1="0" x2="400" y2="0" stroke="#CBD5E1" stroke-width="2" />
      <line x1="0" y1="100" x2="400" y2="100" stroke="#CBD5E1" stroke-width="2" />
      <line x1="0" y1="200" x2="400" y2="200" stroke="#CBD5E1" stroke-width="2" />
    </g>
  `;
  const tower = runWrapToCylinder({
    input: { svg: facadeSvg },
    sourceRect: { x: 0, y: 0, width: 400, height: 200 },
    cylinder: {
      cx,
      radius,
      topY,
      bottomY,
      pitchDeg: -8,
      bottomPitchDeg: 0,
      angleStartDeg: -90,
      angleEndDeg: 90,
    },
  });
  const silBox = measurePathDCoords(tower.silhouetteD);
  const expectedTopArchY = topY + radius * Math.sin((-8 * Math.PI) / 180);
  assert.ok(
    Math.abs(silBox.minY - expectedTopArchY) < 0.8,
    `Tower roof must arch upward to ~${expectedTopArchY.toFixed(1)}, got ${silBox.minY}`
  );
  assert.ok(
    Math.abs(silBox.maxY - bottomY) < 0.5,
    `Tower bottom base must stay flush at y=${bottomY}, got maxY=${silBox.maxY}`
  );
  const towerPaths = extractPathAttrs(tower.svg);
  const baseLineBox = measurePathDCoords(towerPaths[2].d);
  assert.ok(
    Math.abs(baseLineBox.minY - bottomY) < 0.5 && Math.abs(baseLineBox.maxY - bottomY) < 0.5,
    `Bottom wrapped floor line must lie completely flat at y=${bottomY}, got [${baseLineBox.minY}, ${baseLineBox.maxY}]`
  );
  assert.equal(runStockAudit(wrapArtboard(`<path d="${tower.silhouetteD}" fill="#1E293B" />${tower.svg}`), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Legacy behavior preserved when bottomPitchDeg is omitted
  const legacyCup = runWrapToCylinder({
    input: { svg: facadeSvg },
    sourceRect: { x: 0, y: 0, width: 400, height: 200 },
    cylinder: { cx, radius, topY, bottomY, pitchDeg: -8, angleStartDeg: -90, angleEndDeg: 90 },
  });
  const legacyBaseBox = measurePathDCoords(extractPathAttrs(legacyCup.svg)[2].d);
  assert.ok(
    legacyBaseBox.minY < bottomY - 20,
    `Omitting bottomPitchDeg must preserve legacy curved bottom arch, got minY=${legacyBaseBox.minY}`
  );

  // 2. computeLayerAnchors deduplicates repeated identical data-vm-plane segments
  const dupPlaneMarkup = `
    <polygon points="100,200 500,200 500,260 100,260" data-vm-plane="100,200,500,200" />
    <polygon points="100,200 500,200 460,180 140,180" data-vm-plane="100,200,500,200" />
    <polygon points="100,260 500,260 460,240 140,240" data-vm-plane="100,260,500,260" />
  `;
  const anchors = computeLayerAnchors({ x: 100, y: 180, width: 400, height: 80 }, dupPlaneMarkup);
  assert.equal(anchors.planes.length, 2, `Expected duplicate plane deduplicated to 2 unique planes, got ${anchors.planes.length}`);

  // 3. exportCleanSvg strips redundant nested xmlns on descendants while keeping root xmlns
  const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800">
      <g id="BG_Backdrop" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="1200" height="800" fill="#0F172A" xmlns="http://www.w3.org/2000/svg" /></g>
      <g id="Hero_Box" xmlns="http://www.w3.org/2000/svg"><path d="M 100 100 L 300 100 L 300 300 L 100 300 Z" fill="#3B82F6" xmlns="http://www.w3.org/2000/svg" /></g>
    </svg>`;
  const exported = exportCleanSvg(dirtySvg, {
    backgroundMode: 'solid',
    backgroundColor: '#0F172A',
    flattenOpacity: false,
    clipToArtboard: false,
  });
  const xmlnsMatches = exported.match(/\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/g) || [];
  assert.equal(xmlnsMatches.length, 1, `exportCleanSvg must emit exactly 1 root xmlns attribute, found ${xmlnsMatches.length}`);
});

test('WORKSTREAM 2: v3 feathered organic <defs>, directional softFalloff project_shadow & autoGradient perspective boxes (0 FAIL EPS-10)', () => {
  // 1. generate_organic_asset emits feathered <defs> gradients with distinct IDs per prefix and zero <filter>/<mask>
  const cloudA = runGenerateOrganicAsset({
    kind: 'cloud_bank',
    bbox: { x: 100, y: 100, width: 500, height: 220 },
    seed: 12,
    gradientIdPrefix: 'Cloud_A',
  });
  const cloudB = runGenerateOrganicAsset({
    kind: 'cloud_bank',
    bbox: { x: 100, y: 100, width: 500, height: 220 },
    seed: 12,
    gradientIdPrefix: 'Cloud_B',
  });
  assert.ok(cloudA.defsSvg.includes('<linearGradient'), 'cloud_bank v3 must emit feathered <linearGradient> defs');
  assert.notEqual(cloudA.defsSvg, cloudB.defsSvg, 'Distinct gradientIdPrefix values must produce non-colliding <defs> IDs');
  assert.equal(/<(filter|mask|image)\b/i.test(cloudA.svg + cloudA.defsSvg), false);

  const foliage = runGenerateOrganicAsset({
    kind: 'foliage_cluster',
    bbox: { x: 200, y: 200, width: 460, height: 300 },
    seed: 99,
    gradientIdPrefix: 'Bush_1',
  });
  assert.ok(foliage.defsSvg.includes('<linearGradient') && foliage.defsSvg.includes('<radialGradient'));
  assert.equal(/<(filter|mask|image)\b/i.test(foliage.svg + foliage.defsSvg), false);

  // 2. project_shadow: softFalloff=true (default for cast) emits ONE single directional userSpaceOnUse gradient path by default (contactBoost=false)
  const softShadow = runProjectShadow({
    source: { svg: '<rect x="400" y="300" width="120" height="300" />' },
    baselineY: 600,
    lightAngleDeg: 38,
    stretch: 0.65,
    gradientIdPrefix: 'shd_tower',
  });
  assert.equal(softShadow.softFalloff, true);
  assert.ok(softShadow.defsSvg && softShadow.defsSvg.includes('gradientUnits="userSpaceOnUse"'));
  assert.ok(softShadow.svg.includes('fill="url(#'));
  // Directional vector check: x1 !== x2 when lightAngleDeg = 38
  const x1m = softShadow.defsSvg!.match(/x1="([^"]+)"/);
  const x2m = softShadow.defsSvg!.match(/x2="([^"]+)"/);
  assert.ok(x1m && x2m && Math.abs(Number(x2m[1]) - Number(x1m[1])) > 20, 'Directional shadow gradient must align along angled cast vector');
  // Default contactBoost=false emits strictly ONE clean shadow path (zero double-shadow artifact)
  assert.equal(extractPathAttrs(softShadow.svg).length, 1, 'project_shadow must default contactBoost=false and emit ONE single shadow path');
  assert.equal(/<(filter|mask|image)\b/i.test(softShadow.svg + softShadow.defsSvg!), false);
  assert.equal(runStockAudit(wrapArtboard(softShadow.svg, 2000, 1500, softShadow.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Explicit contactBoost=true still emits both cast body and base contact-occlusion core
  const boostedShadow = runProjectShadow({
    source: { svg: '<rect x="400" y="300" width="120" height="300" />' },
    baselineY: 600,
    lightAngleDeg: 38,
    stretch: 0.65,
    contactBoost: true,
    gradientIdPrefix: 'shd_tower_boost',
  });
  assert.ok(extractPathAttrs(boostedShadow.svg).length >= 2, 'Explicit contactBoost: true must emit both cast body and contact core paths');

  // softFalloff: false falls back cleanly to solid graphic shadow with no defsSvg
  const flatShadow = runProjectShadow({
    source: { svg: '<rect x="400" y="300" width="120" height="300" />' },
    baselineY: 600,
    lightAngleDeg: 38,
    softFalloff: false,
  });
  assert.equal(flatShadow.softFalloff, false);
  assert.equal(flatShadow.defsSvg, undefined);
  assert.equal(extractPathAttrs(flatShadow.svg).length, 1);

  // 3. create_perspective_box & create_2pt_perspective_box with autoGradient: true
  const pBox1 = createPerspectiveBox({
    vp: { x: 1000, y: 500 },
    frontFace: { x: 300, y: 700, width: 420, height: 220 },
    depthRatio: 0.3,
    autoGradient: true,
    gradientIdPrefix: 'pbox_desk',
  });
  assert.ok(pBox1.defsSvg && pBox1.defsSvg.includes('<linearGradient'));
  assert.ok(pBox1.svg.includes('fill="url(#pbox_desk_'));
  assert.equal(runStockAudit(wrapArtboard(pBox1.svg, 2000, 1500, pBox1.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  const pBox2 = runCreate2PtPerspectiveBox({
    vpLeft: { x: 100, y: 600 },
    vpRight: { x: 1900, y: 600 },
    frontEdge: { x: 960, topY: 750, bottomY: 1150 },
    autoGradient: true,
    gradientIdPrefix: 'pbox2_bldg',
  });
  assert.ok(pBox2.defsSvg && pBox2.defsSvg.includes('<linearGradient'));
  assert.ok(pBox2.svg.includes('fill="url(#pbox2_bldg_'));
  assert.equal(runStockAudit(wrapArtboard(pBox2.svg, 2000, 1500, pBox2.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

test('WORKSTREAMS 3, 4 & 5: create_water_reflection (preserved defs, 0 dup IDs, backdrop role), Solo/Isolated Inspection (BG_* + ancestor preservation, non-destructive) & MCP docs audit', async () => {
  let doc: StudioDocument = {
    id: 'ws345_doc',
    name: 'Waterfront Scene',
    artboard: {
      preset: '16:9-4k',
      width: 2400,
      height: 1600,
      backgroundMode: 'solid',
      backgroundColor: '#0F172A',
    },
    svgString: createBlankStudioSvg(2400, 1600, '#0F172A'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };

  const snapshotCalls: Array<{ docId: string; options?: SnapshotRenderOptions }> = [];

  const bus = new StudioCommandBus({
    getDocument: () => doc,
    getMode: () => 'vector',
    commitDocument: (next) => {
      doc = next;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({ undone: false, historyRemaining: 0, documentName: doc.name, layerCount: 1 }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listProjects: async () => [doc],
      getProject: async () => doc,
      saveProject: async () => {},
      deleteProject: async () => {},
      listAssets: async () => [],
      saveAsset: async () => {},
      deleteAsset: async () => {},
      exportBackupJson: async () => '{}',
      importBackupJson: async () => ({ projectsImported: 0, assetsImported: 0 }),
    },
    scene: {
      measureBoundingBoxes: (targetDoc) => {
        const d = targetDoc ?? doc;
        return extractLayers(d.svgString, d.motions, d.lockedLayers).map((l) => {
          if (l.id === 'Waterfront_Tower') {
            return { layerId: l.id, name: l.name, x: 700, y: 300, width: 280, height: 600, outOfBounds: false };
          }
          if (l.id === 'BG_Backdrop') {
            return { layerId: l.id, name: l.name, x: 0, y: 0, width: 2400, height: 1600, outOfBounds: false };
          }
          return { layerId: l.id, name: l.name, x: 200, y: 200, width: 300, height: 250, outOfBounds: false };
        });
      },
      captureSnapshotBase64: async (targetDoc, _crop, options) => {
        snapshotCalls.push({ docId: (targetDoc ?? doc).id, options });
        return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
      },
    },
  });

  const bridge = {
    isConnected: () => true,
    broadcast: () => {},
    getMcpActiveTabId: () => 'ws345_doc',
    setMcpActiveTabId: () => {},
    runSerializedForTab: <T>(_tabId: string | undefined, fn: () => Promise<T>) => fn(),
    executeCommand: (cmd: unknown) => bus.execute(cmd),
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'ws345-test-server', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ws345-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const inspectionDir = getInspectionShotsDir();
  let createdFiles: string[] = [];

  try {
    // 1. Upsert a nested multi-colored waterfront tower referencing a <linearGradient> in <defs>
    const towerUpsert = await callToolJson(client, 'upsert_layer', {
      id: 'Waterfront_Tower',
      name: 'Waterfront Tower',
      defsSvg: `<linearGradient id="tower_glass_grad" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#38BDF8" /><stop offset="100%" stop-color="#1E3A8A" /></linearGradient>`,
      innerSvg: `
        <g id="Tower_Facade_Sub" transform="translate(0, 0)">
          <rect id="Tower_Body_Rect" x="700" y="300" width="280" height="600" fill="url(#tower_glass_grad)" />
          <rect id="Tower_Crown_Band" x="720" y="320" width="240" height="40" fill="#F59E0B" />
        </g>
      `,
    });
    assert.equal(towerUpsert.ok, true, towerUpsert.error);

    // 2. Call create_water_reflection via MCP with opt-in legacy alpha mode (`opaqueBake: false`, no fadeColor -> continuous cubic Bézier wave warp + strictly flush zero-overlap opacity bands)
    const reflRes = await callToolJson<{
      svg: string;
      defsSvg: string;
      sliceCount: number;
      waveCycles: number;
      preservedDefCount: number;
      opaqueBake: boolean;
      upsertedLayerId?: string;
    }>(client, 'create_water_reflection', {
      sourceLayerId: 'Waterfront_Tower',
      waterlineY: 900,
      verticalScale: 0.6,
      opacity: 0.56,
      rippleSlices: 10,
      waveAmplitudePx: 9,
      opaqueBake: false,
      targetLayerId: 'Tower_Water_Reflection',
    });
    assert.equal(reflRes.ok, true, reflRes.error);
    assert.equal(reflRes.data?.opaqueBake, false);
    assert.equal(reflRes.data?.upsertedLayerId, 'Tower_Water_Reflection');
    assert.equal(reflRes.data?.sliceCount, 10);
    assert.ok((reflRes.data?.waveCycles ?? 0) >= 3, 'Continuous sinusoidal wave should emit >= 3 wave cycles');
    assert.ok(
      (reflRes.data?.preservedDefCount ?? 0) >= 1,
      `create_water_reflection must extract and preserve source <defs> gradients, got preservedDefCount=${reflRes.data?.preservedDefCount}`
    );
    assert.ok(reflRes.data?.svg.includes('data-vm-role="reflection"'));
    assert.ok(reflRes.data?.svg.includes('#F59E0B'), 'Reflection must preserve multi-color fills');
    assert.ok(reflRes.data?.svg.includes('url(#Tower_Water_Reflection_def_tower_glass_grad)'), 'Reflection must rewrite source gradient url(#...) cleanly');

    // Verify continuous cubic Bézier S-wave warping (zero horizontal stair-step translate(dx 0)!)
    assert.equal(
      /\btranslate\(\s*-?\d+(?:\.\d+)?\s+0\s*\)/.test(reflRes.data?.svg || ''),
      false,
      'Continuous wave reflection must NOT use rigid horizontal translate(dx 0) stair-stepping'
    );
    const warpedPathDs = [...(reflRes.data?.svg || '').matchAll(/\bd="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(warpedPathDs.length > 0, 'Expected warped <path d="..."> geometry');
    assert.ok(
      warpedPathDs.some((d) => /\bC\s/.test(d)),
      'Warped vertical tower walls must contain smooth cubic Bézier (C) S-wave segments'
    );
    // Verify strictly flush ZERO-OVERLAP <clipPath> fade bands (`slice[i+1].y === slice[i].y + slice[i].height`)
    const sliceRects = [
      ...(reflRes.data?.defsSvg || '').matchAll(
        /<clipPath id="Tower_Water_Reflection_slice_\d+"><rect [^>]*y="([\d.-]+)"[^>]*height="([\d.-]+)"/g
      ),
    ].map((m) => ({ y: parseFloat(m[1]), height: parseFloat(m[2]) }));
    assert.equal(sliceRects.length, 10, 'Expected 10 flush opacity-fade clipPath bands');
    for (let i = 0; i < sliceRects.length - 1; i++) {
      const endY = Math.round((sliceRects[i].y + sliceRects[i].height) * 100) / 100;
      const nextY = Math.round(sliceRects[i + 1].y * 100) / 100;
      assert.equal(
        endY,
        nextY,
        `Fade slice ${i} bottom (${endY}) must equal slice ${i + 1} top (${nextY}) with ZERO overlap`
      );
    }

    // Verify default role="backdrop" on upserted reflection layer
    const reflLayerMeta = extractLayers(doc.svgString, {}, {}).find((l) => l.id === 'Tower_Water_Reflection');
    assert.equal(reflLayerMeta?.role, 'backdrop', 'create_water_reflection must default upserted layer role to "backdrop"');

    // Verify ZERO duplicate XML id="..." attributes across the entire document SVG (including across all 10 flush fade bands!)
    const allIds = [...doc.svgString.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    const uniqueIds = new Set(allIds);
    assert.equal(
      allIds.length,
      uniqueIds.size,
      `Exported SVG must have ZERO duplicate IDs, duplicates: ${allIds.filter((id, i) => allIds.indexOf(id) !== i).join(', ')}`
    );

    // Verify ZERO <filter>/<mask>/<image> and 0 FAIL in stockAudit + 0 MITER_STEP_MISMATCH in seamAudit
    assert.equal(/<(filter|mask|image)\b/i.test(doc.svgString), false);
    const stockReport = runStockAudit(doc.svgString, doc.artboard);
    assert.equal(
      stockReport.hazardCount.fail,
      0,
      `Reflection canvas failed stockAudit: ${stockReport.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );
    const seamReport = runSeamAudit(
      doc.svgString,
      doc.artboard,
      extractLayers(doc.svgString, {}, {}),
      [
        { layerId: 'Waterfront_Tower', name: 'Waterfront Tower', x: 700, y: 300, width: 280, height: 600, outOfBounds: false },
        { layerId: 'Tower_Water_Reflection', name: 'Tower_Water_Reflection', x: 691, y: 900, width: 298, height: 360, outOfBounds: false },
      ]
    );
    assert.equal(seamReport.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH').length, 0);

    // Verify legacy opt-in fadeColor alpha mode (`opaqueBake: false`) emits ONE single continuously warped reflection group (ZERO slice duplication!)
    // plus a vertical fadeColor linearGradient wash clipped strictly to the warped reflection silhouette
    const tinted = runCreateWaterReflection({
      sources: [
        {
          layerId: 'Waterfront_Tower',
          outerSvg: '<g id="Waterfront_Tower"><rect id="Inner_R" x="700" y="300" width="280" height="600" fill="#38BDF8" /></g>',
          bbox: { x: 700, y: 300, width: 280, height: 600 },
        },
      ],
      waterlineY: 900,
      rippleSlices: 12,
      waveAmplitudePx: 10,
      fadeColor: '#0C4A6E',
      opaqueBake: false,
      artboard: { width: 2400, height: 1600 },
      idPrefix: 'tinted_refl',
    });
    assert.equal(tinted.sliceCount, 1, 'fadeColor mode must render ONE single warped reflection group with zero slice duplication');
    assert.equal(tinted.defsSvg.includes('tinted_refl_slice_'), false, 'fadeColor mode must not emit repeated slice clipPaths');
    assert.ok(tinted.defsSvg.includes('id="tinted_refl_fade_clip"'), 'fadeColor wash must be clipped strictly to warped reflection silhouette');
    assert.ok(tinted.defsSvg.includes('id="tinted_refl_water_fade"'));
    assert.ok(tinted.svg.includes('fill="url(#tinted_refl_water_fade)"'));
    assert.ok(tinted.svg.includes('clip-path="url(#tinted_refl_fade_clip)"'));
    assert.equal(tinted.svg.includes('id="Inner_R"'), false, 'Cloned child IDs must be stripped');
    assert.equal(
      runStockAudit(wrapArtboard(tinted.svg, 2400, 1600, tinted.defsSvg), { width: 2400, height: 1600 }).hazardCount.fail,
      0
    );

    // Verify cloud_bank puff alignment: midtone_body spans >= 80% of shadow_mass width and sunlit_rim spans >= 65%
    const cloudAligned = runGenerateOrganicAsset({
      kind: 'cloud_bank',
      bbox: { x: 100, y: 100, width: 1200, height: 420 },
      seed: 101,
      density: 6,
      gradientIdPrefix: 'cloud_align_test',
    });
    const extractGroupWidth = (svgMarkup: string, groupRole: string): number => {
      const m = svgMarkup.match(new RegExp(`<g data-vm-organic-group="${groupRole}">([\\s\\S]*?)<\\/g>`));
      assert.ok(m, `Expected organic group ${groupRole}`);
      const dMatches = [...m[1].matchAll(/\bd="([^"]+)"/g)].map((x) => x[1]);
      assert.ok(dMatches.length > 0, `Expected path d in ${groupRole}`);
      let minX = Infinity;
      let maxX = -Infinity;
      for (const d of dMatches) {
        const nums = [...d.matchAll(/[MLC]\s*([^MLCZ]+)/gi)];
        for (const seg of nums) {
          const coords = (seg[1].match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
          for (let k = 0; k < coords.length; k += 2) {
            if (Number.isFinite(coords[k])) {
              minX = Math.min(minX, coords[k]);
              maxX = Math.max(maxX, coords[k]);
            }
          }
        }
      }
      return maxX - minX;
    };
    const shadowW = extractGroupWidth(cloudAligned.svg, 'shadow_mass');
    const midtoneW = extractGroupWidth(cloudAligned.svg, 'midtone_body');
    const sunlitW = extractGroupWidth(cloudAligned.svg, 'sunlit_rim');
    assert.ok(
      midtoneW >= shadowW * 0.8,
      `cloud_bank midtone_body width (${midtoneW.toFixed(1)}) must span >= 80% of shadow_mass width (${shadowW.toFixed(1)})`
    );
    assert.ok(
      sunlitW >= shadowW * 0.65,
      `cloud_bank sunlit_rim width (${sunlitW.toFixed(1)}) must span >= 65% of shadow_mass width (${shadowW.toFixed(1)})`
    );
    assert.equal(
      runStockAudit(wrapArtboard(cloudAligned.svg, 2000, 1000, cloudAligned.defsSvg), { width: 2000, height: 1000 }).hazardCount.fail,
      0
    );

    // 3. Workstream 4: filterSvgToIsolatedLayers unit assertions (nested ancestor preservation + explicit BG_* isolation)
    const nestedIsoDoc = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2400 1600">
      <defs><linearGradient id="g1"><stop offset="0%" stop-color="#fff" /></linearGradient></defs>
      <g id="BG_Backdrop"><rect x="0" y="0" width="2400" height="1600" fill="#0F172A" /></g>
      <g id="Parent_Wrapper" transform="translate(100, 50)">
        <g id="Target_Child"><rect x="10" y="10" width="80" height="80" fill="url(#g1)" /></g>
        <g id="Sibling_Child"><circle cx="200" cy="200" r="40" fill="#EF4444" /></g>
      </g>
      <g id="Other_Top"><rect x="500" y="500" width="100" height="100" fill="#10B981" /></g>
    </svg>`;

    const isoChildSvg = filterSvgToIsolatedLayers(nestedIsoDoc, ['Target_Child']);
    const parser = new DOMParser();
    const isoChildDom = parser.parseFromString(isoChildSvg, 'image/svg+xml');
    assert.ok(isoChildDom.getElementById('Parent_Wrapper'), 'Ancestor <g> wrapper must remain in isolated SVG');
    assert.equal(isoChildDom.getElementById('Parent_Wrapper')?.getAttribute('transform'), 'translate(100, 50)', 'Ancestor transform must be preserved');
    assert.ok(isoChildDom.getElementById('Target_Child'), 'Isolated target child must remain in isolated SVG');
    assert.equal(isoChildDom.getElementById('Sibling_Child'), null, 'Non-isolated sibling must be pruned from isolated SVG');
    assert.equal(isoChildDom.getElementById('BG_Backdrop'), null, 'Non-isolated BG_Backdrop must be pruned from isolated SVG');
    assert.equal(isoChildDom.getElementById('Other_Top'), null, 'Non-isolated top layer must be pruned from isolated SVG');
    assert.ok(isoChildSvg.includes('id="g1"'), '<defs> must be preserved intact');

    // Explicitly isolating a BG_* layer MUST keep it visible!
    const isoBgSvg = filterSvgToIsolatedLayers(nestedIsoDoc, ['BG_Backdrop']);
    const isoBgDom = parser.parseFromString(isoBgSvg, 'image/svg+xml');
    assert.ok(isoBgDom.getElementById('BG_Backdrop'), 'Explicitly isolated BG_Backdrop must remain in isolated SVG');
    assert.equal(isoBgDom.getElementById('Parent_Wrapper'), null, 'Non-isolated layers must be pruned when BG_Backdrop is soloed');

    // 4. Workstream 4: End-to-end MCP inspect_scene & request_visual_inspection with isolate, isolateLayerIds & isolateBackground (100% non-destructive)
    const svgBeforeIsolation = doc.svgString;
    snapshotCalls.length = 0;

    // Default isolateBackground -> solid light neutral #F1F5F9
    const isoInspect = await callToolJson<{ isolatedLayerIds?: string[] }>(client, 'inspect_scene', {
      includeImage: true,
      isolate: true,
      region: { layerId: 'Waterfront_Tower', padding: 40 },
    });
    assert.equal(isoInspect.ok, true, isoInspect.error);
    assert.deepEqual(isoInspect.data?.isolatedLayerIds, ['Waterfront_Tower']);
    assert.equal(snapshotCalls.length, 1);
    assert.deepEqual(snapshotCalls[0].options?.isolateLayerIds, ['Waterfront_Tower']);
    assert.equal(snapshotCalls[0].options?.backdropMode, 'solid');
    assert.equal(snapshotCalls[0].options?.backdropColor, '#F1F5F9');

    // Explicit dark solid backdrop (#0F172A) for bright/translucent layers
    const bgInspect = await callToolJson<{ isolatedLayerIds?: string[] }>(client, 'inspect_scene', {
      includeImage: true,
      isolateLayerIds: ['BG_Backdrop'],
      isolateBackground: '#0F172A',
    });
    assert.equal(bgInspect.ok, true, bgInspect.error);
    assert.deepEqual(bgInspect.data?.isolatedLayerIds, ['BG_Backdrop']);
    assert.deepEqual(snapshotCalls[1].options?.isolateLayerIds, ['BG_Backdrop']);
    assert.equal(snapshotCalls[1].options?.backdropMode, 'solid');
    assert.equal(snapshotCalls[1].options?.backdropColor, '#0F172A');

    // request_visual_inspection with default (#F1F5F9), dark (#0F172A), and checkerboard isolateBackground options
    const isoShots = await callToolJson<{
      files: string[];
      shots: Array<{ label: string; bannerText: string; isolateLayerIds?: string[] }>;
    }>(client, 'request_visual_inspection', {
      shots: [
        { label: 'tower_solo', mode: 'layer', layerId: 'Waterfront_Tower', isolate: true },
        { label: 'bg_solo_dark', mode: 'full', isolateLayerIds: ['BG_Backdrop'], isolateBackground: '#0F172A' },
        { label: 'tower_solo_checker', mode: 'layer', layerId: 'Waterfront_Tower', isolate: true, isolateBackground: 'checkerboard' },
      ],
    });
    assert.equal(isoShots.ok, true, isoShots.error);
    createdFiles = isoShots.data?.files ?? [];
    assert.match(isoShots.data?.shots[0].bannerText || '', /\[ISOLATED\]/);
    assert.deepEqual(isoShots.data?.shots[0].isolateLayerIds, ['Waterfront_Tower']);
    assert.equal(snapshotCalls[2].options?.backdropMode, 'solid');
    assert.equal(snapshotCalls[2].options?.backdropColor, '#F1F5F9');
    assert.match(isoShots.data?.shots[1].bannerText || '', /\[ISOLATED\]/);
    assert.deepEqual(isoShots.data?.shots[1].isolateLayerIds, ['BG_Backdrop']);
    assert.equal(snapshotCalls[3].options?.backdropMode, 'solid');
    assert.equal(snapshotCalls[3].options?.backdropColor, '#0F172A');
    assert.equal(snapshotCalls[4].options?.backdropMode, 'checkerboard');

    // Document SVG MUST be completely untouched (non-destructive isolation)
    assert.equal(doc.svgString, svgBeforeIsolation, 'Isolated inspection must never mutate document SVG or visibility flags');

    // 5. Workstream 5 + v1.0 Cleanup: MCP instructions & tool documentation contract check
    assert.match(STUDIO_MCP_INSTRUCTIONS, /Full Creative Freedom/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /gradientUnits="userSpaceOnUse"/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /bottomPitchDeg/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /autoGradient/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /softFalloff/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /contactBoost: false/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /create_water_reflection/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /isolateBackground/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /Unified Perspective System/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /Ground Everything First/);

    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((t) => [t.name, t]));
    assert.equal(byName.has('generate_organic_asset'), false, 'generate_organic_asset must be unregistered in v1.0');
    assert.ok(byName.has('create_water_reflection'));
    assert.match(byName.get('wrap_to_cylinder')?.description || '', /bottomPitchDeg/);
    assert.match(byName.get('project_shadow')?.description || '', /softFalloff/);
    assert.match(byName.get('project_shadow')?.description || '', /multi-legged/i);
    assert.match(byName.get('project_shadow')?.description || '', /flat-base/i);
    assert.match(byName.get('create_perspective_box')?.description || '', /OPTIONAL structural helper/);
    assert.match(byName.get('create_perspective_box')?.description || '', /autoGradient/);
    assert.match(byName.get('create_2pt_perspective_box')?.description || '', /OPTIONAL structural helper/);
    assert.match(byName.get('create_2pt_perspective_box')?.description || '', /autoGradient/);
    assert.match(byName.get('mount_on_plane')?.description || '', /OPTIONAL structural helper/);
    assert.match(byName.get('extrude_path')?.description || '', /OPTIONAL structural helper/);
    assert.match(byName.get('request_visual_inspection')?.description || '', /isolateBackground/);
    assert.match(byName.get('inspect_scene')?.description || '', /isolateBackground/);
    assert.match(byName.get('group_layers')?.description || '', /bottom-to-top.*layerIds/i);

    // 6. Verify group_layers via MCP strictly preserves bottom-to-top `layerIds` child Z-order (never reverts to old DOM creation order)
    for (const [id, x] of [
      ['Wall_A', 100],
      ['Cylinder_B', 200],
      ['Facade_C', 300],
      ['Roof_D', 400],
    ] as const) {
      const up = await callToolJson(client, 'upsert_layer', {
        id,
        name: id,
        innerSvg: `<rect x="${x}" y="100" width="80" height="80" fill="#64748B" />`,
      });
      assert.equal(up.ok, true, up.error);
    }

    const grpRes = await callToolJson<{ groupId: string }>(client, 'group_layers', {
      layerIds: ['Roof_D', 'Wall_A', 'Facade_C'],
      groupId: 'Ordered_Architecture',
      groupName: 'Ordered Architecture',
    });
    assert.equal(grpRes.ok, true, grpRes.error);
    assert.equal(grpRes.data?.groupId, 'Ordered_Architecture');

    const grpMeta = extractLayers(doc.svgString, {}, {}).find((l) => l.id === 'Ordered_Architecture');
    assert.ok(grpMeta, 'Expected Ordered_Architecture group in document');
    assert.deepEqual(
      grpMeta.childIds,
      ['Roof_D', 'Wall_A', 'Facade_C'],
      'group_layers must order direct children strictly in the exact bottom-to-top layerIds sequence'
    );
  } finally {
    for (const file of createdFiles) {
      const p = path.join(inspectionDir, file);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    await client.close();
    await server.close();
  }
});

test('REGRESSION: cloud_bank covers rightmost/leftmost puffs cleanly (no dark corner notch) & tucks flank base tails smoothly', () => {
  for (const seed of [17, 42, 101, 202]) {
    for (const lightAngleDeg of [-55, -125]) {
      const cloud = runGenerateOrganicAsset({
        kind: 'cloud_bank',
        bbox: { x: 100, y: 100, width: 1200, height: 420 },
        seed,
        lightAngleDeg,
        density: 6,
        gradientIdPrefix: `cloud_notch_${seed}_${Math.abs(lightAngleDeg)}`,
      });

      withPaperScope((scope) => {
        const loadGroupItem = (groupRole: string) => {
          const m = cloud.svg.match(
            new RegExp(`<g data-vm-organic-group="${groupRole}">([\\s\\S]*?)<\\/g>`)
          );
          assert.ok(m, `Expected organic group ${groupRole}`);
          const items = importInputToPathItems(scope, { svg: m[1] });
          assert.ok(items.length > 0, `Expected geometry in ${groupRole}`);
          return items[0];
        };

        const shadowItem = loadGroupItem('shadow_mass');
        const midItem = loadGroupItem('midtone_body');
        const rimItem = loadGroupItem('sunlit_rim');

        const sb = shadowItem.bounds;
        const mb = midItem.bounds;
        const rb = rimItem.bounds;

        // midtone_body must cover both the far-left and far-right puff extents cleanly (zero dark corner triangle notch!)
        assert.ok(
          mb.left <= sb.left + sb.width * 0.02,
          `seed=${seed} light=${lightAngleDeg}: midtone left (${mb.left.toFixed(1)}) missed far-left puff (${sb.left.toFixed(1)})`
        );
        assert.ok(
          mb.right >= sb.right - sb.width * 0.02,
          `seed=${seed} light=${lightAngleDeg}: midtone right (${mb.right.toFixed(1)}) left dark wedge on far-right puff (${sb.right.toFixed(1)})`
        );
        assert.ok(
          mb.bottom < sb.bottom - 10,
          `seed=${seed}: shadow_mass belly (${sb.bottom.toFixed(1)}) must cradle cleanly beneath midtone_body (${mb.bottom.toFixed(1)})`
        );

        // sunlit_rim must span smoothly across upper puffs including both flank shoulders
        assert.ok(
          rb.left <= sb.left + sb.width * 0.06,
          `seed=${seed} light=${lightAngleDeg}: sunlit_rim left (${rb.left.toFixed(1)}) missed left shoulder (${sb.left.toFixed(1)})`
        );
        assert.ok(
          rb.right >= sb.right - sb.width * 0.06,
          `seed=${seed} light=${lightAngleDeg}: sunlit_rim right (${rb.right.toFixed(1)}) missed right shoulder (${sb.right.toFixed(1)})`
        );

        // Sample actual perimeter of shadow_mass: extreme left/right flank tips must tuck upward above the central belly
        const samplePts: Array<{ x: number; y: number }> = [];
        const paths = shadowItem.className === 'CompoundPath' ? shadowItem.children : [shadowItem];
        for (const p of paths) {
          const len = p.length || 0;
          const steps = 160;
          for (let s = 0; s < steps; s++) {
            const pt = p.getPointAt((s / steps) * len);
            if (pt) samplePts.push({ x: pt.x, y: pt.y });
          }
        }
        const rightFlankPts = samplePts.filter((p) => p.x >= sb.right - sb.width * 0.04);
        const leftFlankPts = samplePts.filter((p) => p.x <= sb.left + sb.width * 0.04);
        assert.ok(rightFlankPts.length > 0 && leftFlankPts.length > 0);
        const rightFlankMaxY = Math.max(...rightFlankPts.map((p) => p.y));
        const leftFlankMaxY = Math.max(...leftFlankPts.map((p) => p.y));
        assert.ok(
          rightFlankMaxY < sb.bottom - 12,
          `seed=${seed}: right base flank (${rightFlankMaxY.toFixed(1)}) must tuck smoothly above central belly (${sb.bottom.toFixed(1)})`
        );
        assert.ok(
          leftFlankMaxY < sb.bottom - 12,
          `seed=${seed}: left base flank (${leftFlankMaxY.toFixed(1)}) must tuck smoothly above central belly (${sb.bottom.toFixed(1)})`
        );
      });

      assert.equal(
        runStockAudit(wrapArtboard(cloud.svg, 2000, 1000, cloud.defsSvg), { width: 2000, height: 1000 }).hazardCount.fail,
        0
      );
    }
  }
});

test('v1.0 CLEANUP: audit_seams skips MITER_STEP_MISMATCH on natural/organic layers while still catching architectural joins', () => {
  const organicLayerNames = [
    'Pine_Canopy',
    'Spruce_Stand',
    'Oak_Tree',
    'Forest_Edge',
    'Foliage_Mid',
    'Bush_Left',
    'Grass_Bank',
    'Reed_Cluster',
    'Rock_Outcrop',
    'Boulder_01',
    'Shore_Bank',
    'Mountain_Ridge',
    'Hill_Slope',
    'Cloud_Layer',
    'Water_Edge',
    'Wave_Crest',
    'Chimney_Smoke',
    'Bird_Flock',
  ];

  // Every organic pattern paired with an architectural wall must skip MITER_STEP_MISMATCH
  for (const organicId of organicLayerNames) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">
      <g id="${organicId}" data-layer-name="${organicId}">
        <rect x="100" y="300" width="200" height="40" fill="#166534" />
      </g>
      <g id="Cabin_Wall" data-layer-name="Cabin Wall">
        <rect x="300" y="310" width="200" height="40" fill="#78350F" />
      </g>
    </svg>`;
    const layers = extractLayers(svg, {}, {});
    const boxes = [
      { id: organicId, name: organicId, x: 100, y: 300, width: 200, height: 40 },
      { id: 'Cabin_Wall', name: 'Cabin Wall', x: 300, y: 310, width: 200, height: 40 },
    ];
    const report = runSeamAudit(svg, { width: 1200, height: 800 }, layers, boxes);
    assert.equal(
      report.defects.filter((d) => d.type === 'MITER_STEP_MISMATCH').length,
      0,
      `Natural/organic layer "${organicId}" must not trigger MITER_STEP_MISMATCH`
    );
  }

  // Architectural walls (including "Street_*" which must NOT falsely match "tree") must still trigger MITER_STEP_MISMATCH
  const archSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">
    <g id="Street_Wall_Left" data-layer-name="Street Wall Left">
      <rect x="100" y="300" width="200" height="40" fill="#64748B" />
    </g>
    <g id="Street_Wall_Right" data-layer-name="Street Wall Right">
      <rect x="300" y="312" width="200" height="40" fill="#475569" />
    </g>
  </svg>`;
  const archLayers = extractLayers(archSvg, {}, {});
  const archBoxes = [
    { id: 'Street_Wall_Left', name: 'Street Wall Left', x: 100, y: 300, width: 200, height: 40 },
    { id: 'Street_Wall_Right', name: 'Street Wall Right', x: 300, y: 312, width: 200, height: 40 },
  ];
  const archReport = runSeamAudit(archSvg, { width: 1200, height: 800 }, archLayers, archBoxes);
  assert.ok(
    archReport.defects.some((d) => d.type === 'MITER_STEP_MISMATCH'),
    'Architectural Street_Wall join must still flag MITER_STEP_MISMATCH (must not falsely match "tree")'
  );
});

test('EPS-10 ZERO-RASTER COMMERCIAL MICROSTOCK FIX: opaqueBake reflections, artboard clamping, opaque project_shadow, upgraded stockAudit & flattener, microstockEps10Safe export, and Illustrator JSX contract', async () => {
  // -------------------------------------------------------------------------
  // 1. create_water_reflection default opaqueBake: true + strict 5334x3000 artboard clamping
  // -------------------------------------------------------------------------
  const edgeBuildingSvg = `
    <g id="Edge_Tower">
      <rect x="4980" y="1000" width="354" height="1000" fill="url(#edge_facade_grad)" />
      <rect x="5020" y="1100" width="280" height="120" fill="#F59E0B" opacity="0.85" />
    </g>
  `;
  const edgeDefs = `
    <linearGradient id="edge_facade_grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#38BDF8" />
      <stop offset="100%" stop-color="#1E3A8A" stop-opacity="0.7" />
    </linearGradient>
  `;

  const opaqueRefl = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Edge_Tower',
        outerSvg: edgeBuildingSvg,
        referencedDefsSvg: edgeDefs,
        bbox: { x: 4980, y: 1000, width: 354, height: 1000 },
      },
    ],
    waterlineY: 2000,
    verticalScale: 0.6,
    opacity: 0.56,
    rippleSlices: 14,
    waveAmplitudePx: 14,
    fadeColor: '#0C2D48',
    artboard: { width: 5334, height: 3000 },
    idPrefix: 'edge_refl',
  });

  assert.equal(opaqueRefl.opaqueBake, true, 'create_water_reflection must default opaqueBake to true');
  assert.equal(opaqueRefl.artboardClamped, true, 'Wave padding past x=5334 must be clamped to artboard');
  assert.equal(opaqueRefl.sliceCount, 1);
  // Zero <g opacity>, zero stop-opacity < 1, zero fade_clip overlay
  assert.equal(/\bstop-opacity\s*=/i.test(opaqueRefl.defsSvg), false, 'opaqueBake reflection must emit ZERO stop-opacity attributes');
  assert.equal(/\bopacity\s*=/i.test(opaqueRefl.svg), false, 'opaqueBake reflection must emit ZERO opacity attributes');
  assert.equal(opaqueRefl.defsSvg.includes('_fade_clip'), false, 'opaqueBake reflection must NOT emit fade_clip wash overlay');
  // Verify waterline_clip rect stays strictly inside [0, 5334] x [0, 3000] (fixes 5363.56px vs 5334px right bleed!)
  const clipRectMatch = opaqueRefl.defsSvg.match(
    /<clipPath id="edge_refl_waterline_clip"><rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/
  );
  assert.ok(clipRectMatch, 'Expected clamped edge_refl_waterline_clip rect');
  const clipX = parseFloat(clipRectMatch[1]);
  const clipY = parseFloat(clipRectMatch[2]);
  const clipW = parseFloat(clipRectMatch[3]);
  const clipH = parseFloat(clipRectMatch[4]);
  assert.ok(clipX >= 0 && clipX + clipW <= 5334.01, `clip rect X [${clipX}, ${clipX + clipW}] must stay inside [0, 5334]`);
  assert.ok(clipY >= 0 && clipY + clipH <= 3000.01, `clip rect Y [${clipY}, ${clipY + clipH}] must stay inside [0, 3000]`);

  const reflDocSvg = wrapArtboard(opaqueRefl.svg, 5334, 3000, opaqueRefl.defsSvg);
  const reflAudit = runStockAudit(reflDocSvg, { width: 5334, height: 3000 });
  assert.equal(reflAudit.hazardCount.fail, 0);
  assert.equal(
    reflAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length,
    0,
    'Default opaqueBake reflection must produce 0 EPS10_RASTER_RISK hazards'
  );
  assert.equal(
    reflAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length,
    0,
    'Clamped reflection must produce 0 ARTBOARD_BLEED_CLIP_OR_RECT hazards'
  );

  // Even opt-in opaqueBake: false must still clamp clip & fade rects inside [0, 5334]
  const legacyClamped = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Edge_Tower',
        outerSvg: '<g id="Edge_Tower"><rect x="4980" y="1000" width="354" height="1000" fill="#38BDF8" /></g>',
        bbox: { x: 4980, y: 1000, width: 354, height: 1000 },
      },
    ],
    waterlineY: 2000,
    waveAmplitudePx: 14,
    fadeColor: '#0C2D48',
    opaqueBake: false,
    artboard: { width: 5334, height: 3000 },
    idPrefix: 'legacy_edge',
  });
  assert.equal(legacyClamped.artboardClamped, true);
  const legacyAudit = runStockAudit(
    wrapArtboard(legacyClamped.svg, 5334, 3000, legacyClamped.defsSvg),
    { width: 5334, height: 3000 }
  );
  assert.equal(
    legacyAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length,
    0,
    'Even opaqueBake: false must clamp clip/fade rects strictly inside artboard'
  );

  // -------------------------------------------------------------------------
  // 2. project_shadow opaque baking (explicit surfaceColor + MCP clipToLayerId auto-sample)
  // -------------------------------------------------------------------------
  const opaqueShadow = runProjectShadow({
    source: { svg: '<rect x="500" y="400" width="120" height="260" />' },
    baselineY: 660,
    lightAngleDeg: 35,
    stretch: 0.6,
    fill: '#0B1220',
    opacity: 0.35,
    surfaceColor: '#D6C5B3',
    gradientIdPrefix: 'shd_opaque_test',
  });
  assert.equal(opaqueShadow.opaqueBaked, true);
  assert.equal(opaqueShadow.surfaceColor, '#D6C5B3');
  assert.ok(opaqueShadow.defsSvg && opaqueShadow.defsSvg.includes('stop-color="#D6C5B3"'));
  assert.equal(/\bstop-opacity\s*=/i.test(opaqueShadow.defsSvg || ''), false, 'Opaque shadow gradient must have ZERO stop-opacity attributes');
  const shadowAudit = runStockAudit(
    wrapArtboard(opaqueShadow.svg, 2000, 1500, opaqueShadow.defsSvg),
    { width: 2000, height: 1500 }
  );
  assert.equal(shadowAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);

  // Test MCP project_shadow auto-sampling surfaceColor from clipToLayerId
  let mcpDoc: StudioDocument = {
    id: 'eps10_mcp_doc',
    name: 'EPS10 Test',
    artboard: {
      preset: '16:9-4k',
      width: 5334,
      height: 3000,
      backgroundMode: 'solid',
      backgroundColor: '#F8FAFC',
    },
    svgString: createBlankStudioSvg(5334, 3000, '#F8FAFC'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };
  const mcpBus = new StudioCommandBus({
    getDocument: () => mcpDoc,
    getMode: () => 'vector',
    commitDocument: (next) => {
      mcpDoc = next;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({ undone: false, historyRemaining: 0, documentName: mcpDoc.name, layerCount: 1 }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listProjects: async () => [mcpDoc],
      getProject: async () => mcpDoc,
      saveProject: async () => {},
      deleteProject: async () => {},
      listAssets: async () => [],
      saveAsset: async () => {},
      deleteAsset: async () => {},
      exportBackupJson: async () => '{}',
      importBackupJson: async () => ({ projectsImported: 0, assetsImported: 0 }),
    },
    scene: {
      measureBoundingBoxes: (targetDoc) => {
        const d = targetDoc ?? mcpDoc;
        return extractLayers(d.svgString, d.motions, d.lockedLayers).map((l) => ({
          layerId: l.id,
          name: l.name,
          x: 400,
          y: 400,
          width: 400,
          height: 300,
          outOfBounds: false,
        }));
      },
      captureSnapshotBase64: async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==',
    },
  });
  const mcpBridge = {
    isConnected: () => true,
    broadcast: () => {},
    getMcpActiveTabId: () => 'eps10_mcp_doc',
    setMcpActiveTabId: () => {},
    runSerializedForTab: <T>(_tabId: string | undefined, fn: () => Promise<T>) => fn(),
    executeCommand: (cmd: unknown) => {
      const c = cmd as { type?: string };
      if (c.type === 'list_document_tabs') {
        return Promise.resolve({
          ok: true,
          data: {
            count: 1,
            tabs: [{ id: 'eps10_mcp_doc', name: 'EPS10 Test', width: 5334, height: 3000, isActive: true }],
          },
        });
      }
      return mcpBus.execute(cmd);
    },
  } as unknown as StudioWebSocketBridge;

  const mcpServer = new McpServer(
    { name: 'eps10-test-server', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(mcpServer, mcpBridge);
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'eps10-client', version: '1.0.0' });
  await Promise.all([mcpServer.connect(sT), mcpClient.connect(cT)]);

  try {
    await callToolJson(mcpClient, 'upsert_layer', {
      id: 'Terrace_Floor',
      name: 'Terrace Floor',
      innerSvg: '<rect x="300" y="650" width="900" height="400" fill="#E6D5C3" />',
    });
    await callToolJson(mcpClient, 'upsert_layer', {
      id: 'Planter_Prop',
      name: 'Planter Prop',
      innerSvg: '<rect x="520" y="450" width="140" height="200" fill="#B45309" />',
    });
    const autoSampledShadow = await callToolJson<{
      opaqueBaked: boolean;
      surfaceColor?: string;
      defsSvg?: string;
    }>(mcpClient, 'project_shadow', {
      source: { layerId: 'Planter_Prop' },
      baselineY: 650,
      lightAngleDeg: 32,
      stretch: 0.55,
      clipToLayerId: 'Terrace_Floor',
      targetLayerId: 'Planter_Shadow',
    });
    assert.equal(autoSampledShadow.ok, true, autoSampledShadow.error);
    assert.equal(autoSampledShadow.data?.opaqueBaked, true);
    assert.equal(autoSampledShadow.data?.surfaceColor, '#E6D5C3', 'project_shadow must auto-sample surfaceColor from clipToLayerId');
    assert.equal(/\bstop-opacity\s*=/i.test(autoSampledShadow.data?.defsSvg || ''), false);

    // Check MCP instructions & tool descriptions enforce zero-raster EPS-10 & semantic grouping
    assert.match(STUDIO_MCP_INSTRUCTIONS, /stop-opacity < 1/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /MANDATORY SEMANTIC TOP-LEVEL GROUPING/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /EPS10_RASTER_RISK/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /surfaceColor/);
    assert.match(STUDIO_MCP_INSTRUCTIONS, /opaqueBake: true/);
  } finally {
    await mcpClient.close();
    await mcpServer.close();
  }

  // -------------------------------------------------------------------------
  // 3. runStockAudit flags EPS10_RASTER_RISK, LOOSE_ROOT_FRAGMENT & ARTBOARD_BLEED_CLIP_OR_RECT
  // -------------------------------------------------------------------------
  const riskySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <defs>
      <linearGradient id="alpha_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0B1220" stop-opacity="0.4" />
        <stop offset="100%" stop-color="#0B1220" stop-opacity="0.02" />
      </linearGradient>
      <linearGradient id="opaque_grad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#38BDF8" />
        <stop offset="100%" stop-color="#1E3A8A" />
      </linearGradient>
      <clipPath id="bleeding_clip">
        <rect x="4800" y="2000" width="563.56" height="900" />
      </clipPath>
    </defs>
    <g id="BG_Backdrop"><rect x="0" y="0" width="5334" height="3000" fill="#F8FAFC" /></g>
    <g id="Shadow_Lantern"><rect x="400" y="800" width="220" height="80" fill="url(#alpha_grad)" /></g>
    <g id="Translucent_Reflection" opacity="0.56" clip-path="url(#bleeding_clip)">
      <path d="M 4900 2000 L 5355 2000 L 5355 2600 L 4900 2600 Z" fill="url(#opaque_grad)" />
    </g>
    <g id="Lantern_Body"><rect x="420" y="600" width="180" height="200" fill="#D97706" /></g>
    <g id="Lantern_Cap"><rect x="425" y="610" width="170" height="180" fill="#92400E" /></g>
  </svg>`;

  const riskyLayers = extractLayers(riskySvg, {}, {});
  const riskyBoxes: LayerBoundingBox[] = [
    { layerId: 'BG_Backdrop', x: 0, y: 0, width: 5334, height: 3000 },
    { layerId: 'Shadow_Lantern', x: 400, y: 800, width: 220, height: 80 },
    { layerId: 'Translucent_Reflection', x: 4900, y: 2000, width: 400, height: 600 },
    { layerId: 'Lantern_Body', x: 420, y: 600, width: 180, height: 200 },
    { layerId: 'Lantern_Cap', x: 425, y: 610, width: 170, height: 180 },
  ];
  const riskySpatial = computeSpatialDiagnostics(riskyLayers, riskyBoxes, {
    width: 5334,
    height: 3000,
  });

  const riskyAudit = runStockAudit(riskySvg, { width: 5334, height: 3000 }, riskyBoxes, riskySpatial);
  const rasterIssues = riskyAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK');
  const bleedIssues = riskyAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT');
  const looseIssues = riskyAudit.issues.filter((i) => i.code === 'LOOSE_ROOT_FRAGMENT');
  const shadowWrapperIssues = riskyAudit.issues.filter(
    (i) => i.code === 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW'
  );

  assert.ok(rasterIssues.length >= 2, `Expected >= 2 EPS10_RASTER_RISK warnings (alpha_grad + Translucent_Reflection), got ${rasterIssues.length}`);
  assert.ok(rasterIssues.some((i) => i.message.includes('alpha_grad') && i.message.includes('Shadow_Lantern')));
  assert.ok(rasterIssues.some((i) => i.message.includes('Translucent_Reflection')));
  assert.ok(bleedIssues.length >= 1, 'Expected ARTBOARD_BLEED_CLIP_OR_RECT warning for 5363.56px clipPath');
  assert.ok(bleedIssues.some((i) => i.message.includes('bleeding_clip') && i.message.includes('29.56')));
  assert.ok(shadowWrapperIssues.some((i) => i.layerId === 'Shadow_Lantern'), 'Expected REDUNDANT_WRAPPER_OR_LOOSE_SHADOW for loose root Shadow_Lantern');
  assert.ok(
    looseIssues.some(
      (i) => i.message.includes('Lantern_Body') && i.message.includes('Lantern_Cap')
    ),
    'Expected LOOSE_ROOT_FRAGMENT warning for overlapping Lantern_Body and Lantern_Cap'
  );

  // -------------------------------------------------------------------------
  // 4. flattenSvgForIllustrator bakes stop-opacity < 1 AND <g opacity < 1> gradient groups
  // -------------------------------------------------------------------------
  const preTriggers = scanRemainingEps10RasterTriggers(riskySvg);
  assert.ok(preTriggers.transparentGradientStops >= 2);
  assert.ok(preTriggers.translucentGradientGroups >= 1);

  const flattened = flattenSvgForIllustrator(riskySvg, '#F8FAFC', { removeFilters: true });
  assert.equal(
    flattened.remainingRasterTriggers.total,
    0,
    `flattenSvgForIllustrator must leave 0 remaining EPS-10 raster triggers, got ${JSON.stringify(flattened.remainingRasterTriggers)}`
  );
  const postFlatAudit = runStockAudit(flattened.svgString, { width: 5334, height: 3000 });
  assert.equal(
    postFlatAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length,
    0,
    'Flattened SVG must have 0 EPS10_RASTER_RISK warnings'
  );

  // -------------------------------------------------------------------------
  // 5. exportCleanSvg({ microstockEps10Safe: true }) bakes opacity + clips to artboard
  // -------------------------------------------------------------------------
  const safeExported = exportCleanSvg(riskySvg, {
    backgroundMode: 'solid',
    backgroundColor: '#F8FAFC',
    microstockEps10Safe: true,
  });
  assert.ok(safeExported.includes('id="Artboard_Clip"'), 'microstockEps10Safe export must add exact artboard clipPath');
  assert.equal(
    scanRemainingEps10RasterTriggers(safeExported).total,
    0,
    'microstockEps10Safe export must leave 0 EPS-10 raster triggers'
  );
  const postSafeExportAudit = runStockAudit(safeExported, { width: 5334, height: 3000 });
  assert.equal(
    postSafeExportAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length,
    0,
    'microstockEps10Safe export must clamp bleeding <clipPath> rects so 0 ARTBOARD_BLEED_CLIP_OR_RECT issues remain'
  );

  // -------------------------------------------------------------------------
  // 6. Static contract check on scripts/illustrator-svg-to-eps10.jsx
  // -------------------------------------------------------------------------
  const jsxPath = path.resolve(process.cwd(), '..', 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');
  const outlineIdx = jsxSource.indexOf("app.executeMenuCommand('Live Outline Stroke')");
  const expandIdx = jsxSource.indexOf("app.executeMenuCommand('expandStyle')");
  assert.ok(outlineIdx > 0 && expandIdx > outlineIdx, 'JSX must run Live Outline Stroke BEFORE expandStyle');
  const jpgBeforeEpsIdx = jsxSource.indexOf('exportSharpJpgPreview(doc, outJpgFile)');
  const saveAsEpsIdx = jsxSource.indexOf('doc.saveAs(outEpsFile, getEps10Options())');
  assert.ok(jpgBeforeEpsIdx > 0 && saveAsEpsIdx > jpgBeforeEpsIdx, 'JSX must export high-res JPG BEFORE doc.saveAs EPS-10');
  assert.ok(jsxSource.includes('OutputFlattening.PRESERVEPATHS'), 'JSX must enforce OutputFlattening.PRESERVEPATHS');
  assert.ok(jsxSource.includes('AntiAliasingMethod.ARTOPTIMIZED'), 'JSX must use Art-Optimized anti-aliasing for sharp JPGs');
  assert.ok(jsxSource.includes('%!PS-Adobe') && jsxSource.includes('Adobe_AGM_Image'), 'JSX must scan PostScript body after %!PS-Adobe for Adobe_AGM_Image / img rasters');
  assert.ok(jsxSource.includes('PASS — 100% Pure Vector'), 'JSX summary must report 0-raster Pure Vector PASS');
});

test('NORDIC VILLA POLISH: runStockAudit ignores unused/hidden <defs> & opaqueBake reflection skips translucent glass/cone/glare overlays', () => {
  // -------------------------------------------------------------------------
  // 1. runStockAudit & scanRemainingEps10RasterTriggers ignore orphan & hidden-only <defs>
  // -------------------------------------------------------------------------
  const svgWithOrphanDefs = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <defs>
      <linearGradient id="hc_refl_pine_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#1E3A5F" stop-opacity="0.45" />
        <stop offset="100%" stop-color="#0B192C" stop-opacity="0.05" />
      </linearGradient>
      <linearGradient id="shd_Shadow_Old" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#000000" stop-opacity="0.35" />
        <stop offset="100%" stop-color="#000000" stop-opacity="0" />
      </linearGradient>
      <linearGradient id="Lake_VillaReflection_water_fade" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0C2D48" stop-opacity="0.06" />
        <stop offset="100%" stop-color="#0C2D48" stop-opacity="0.9" />
      </linearGradient>
      <linearGradient id="hidden_only_alpha_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#F59E0B" stop-opacity="0.3" />
        <stop offset="100%" stop-color="#F59E0B" stop-opacity="0" />
      </linearGradient>
      <clipPath id="orphan_bleed_clip">
        <rect x="-120" y="0" width="5600" height="3100" />
      </clipPath>
      <linearGradient id="active_opaque_sky" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0F172A" />
        <stop offset="100%" stop-color="#1E3A5F" />
      </linearGradient>
    </defs>
    <g id="BG_Sky"><rect x="0" y="0" width="5334" height="3000" fill="url(#active_opaque_sky)" /></g>
    <g id="Hidden_Draft_Glow" display="none">
      <rect x="400" y="400" width="300" height="200" fill="url(#hidden_only_alpha_grad)" />
    </g>
    <g id="Villa_Main"><rect x="1200" y="900" width="900" height="600" fill="#D97706" /></g>
  </svg>`;

  const cleanOrphanAudit = runStockAudit(svgWithOrphanDefs, { width: 5334, height: 3000 });
  assert.equal(
    cleanOrphanAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length,
    0,
    'Unreferenced orphan gradients and hidden-only gradients must NOT emit EPS10_RASTER_RISK warnings'
  );
  assert.equal(
    cleanOrphanAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length,
    0,
    'Unreferenced orphan <clipPath> must NOT emit ARTBOARD_BLEED_CLIP_OR_RECT warnings'
  );
  assert.equal(
    scanRemainingEps10RasterTriggers(svgWithOrphanDefs).total,
    0,
    'scanRemainingEps10RasterTriggers must ignore orphan and hidden-only gradients'
  );

  // Confirm that a VISIBLE element referencing an alpha gradient STILL triggers EPS10_RASTER_RISK
  const withActiveAlpha = svgWithOrphanDefs.replace(
    '</svg>',
    '<g id="Visible_Alpha_Layer"><rect x="100" y="100" width="200" height="100" fill="url(#hc_refl_pine_grad)" /></g></svg>'
  );
  const activeAlphaAudit = runStockAudit(withActiveAlpha, { width: 5334, height: 3000 });
  const activeRasterIssues = activeAlphaAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK');
  assert.equal(activeRasterIssues.length, 1, 'Exactly the 1 visible referenced alpha gradient must be flagged');
  assert.ok(activeRasterIssues[0].message.includes('hc_refl_pine_grad'));

  // -------------------------------------------------------------------------
  // 2. create_water_reflection (opaqueBake: true) skips translucent glass/cone/glare overlays
  // -------------------------------------------------------------------------
  const villaWindowSvg = `
    <g id="Villa_Facade">
      <rect x="1200" y="1000" width="800" height="600" fill="#2B3648" />
      <rect x="1320" y="1120" width="320" height="260" fill="#F59E0B" />
      <rect x="1320" y="1120" width="320" height="260" fill="url(#villa_glass_tint)" />
      <polygon points="1400,1040 1560,1040 1620,1380 1340,1380" fill="url(#villa_downlight_cone)" />
      <rect x="1340" y="1140" width="120" height="220" fill="#FFFFFF" opacity="0.35" />
      <rect x="1700" y="1120" width="180" height="260" fill="url(#villa_glass_tint)" stroke="#1E293B" stroke-width="6" />
    </g>
  `;
  const villaWindowDefs = `
    <linearGradient id="villa_glass_tint" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#93C5FD" stop-opacity="0.34" />
      <stop offset="100%" stop-color="#1E3A5F" stop-opacity="0.56" />
    </linearGradient>
    <linearGradient id="villa_downlight_cone" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FDE68A" stop-opacity="0.28" />
      <stop offset="100%" stop-color="#FDE68A" stop-opacity="0.02" />
    </linearGradient>
  `;

  const villaRefl = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Villa_Facade',
        outerSvg: villaWindowSvg,
        referencedDefsSvg: villaWindowDefs,
        bbox: { x: 1200, y: 1000, width: 800, height: 600 },
      },
    ],
    waterlineY: 1600,
    verticalScale: 0.6,
    opacity: 0.65,
    rippleSlices: 12,
    waveAmplitudePx: 10,
    fadeColor: '#0C2D48',
    artboard: { width: 5334, height: 3000 },
    idPrefix: 'villa_refl',
  });

  assert.equal(villaRefl.opaqueBake, true);
  assert.ok(
    villaRefl.skippedTranslucentOverlayCount >= 4,
    `Expected >= 4 translucent overlays skipped (glass tint, downlight cone, glare rect, framed glass fill), got ${villaRefl.skippedTranslucentOverlayCount}`
  );
  // Warm interior room + dark facade wall + framed window mullion stroke must remain (3 paths total, NOT 6 with blockers)
  const emittedPathCount = (villaRefl.svg.match(/<path\b/g) || []).length;
  assert.equal(
    emittedPathCount,
    3,
    `Expected exactly 3 crisp paths (facade wall + warm lit interior + framed window stroke), got ${emittedPathCount}`
  );
  assert.equal(
    villaRefl.defsSvg.includes('villa_glass_tint'),
    false,
    'Skipped translucent glass tint gradient must NOT be baked into defsSvg'
  );
  assert.equal(
    villaRefl.defsSvg.includes('villa_downlight_cone'),
    false,
    'Skipped translucent downlight cone gradient must NOT be baked into defsSvg'
  );
  // Framed pane retains its crisp opaque mullion stroke with fill="none"
  assert.match(villaRefl.svg, /fill="none"[^>]*stroke="#[0-9A-Fa-f]{6}"/);
  // Resulting reflection is 100% EPS-10 pure vector
  const villaReflDoc = wrapArtboard(villaRefl.svg, 5334, 3000, villaRefl.defsSvg);
  const villaReflAudit = runStockAudit(villaReflDoc, { width: 5334, height: 3000 });
  assert.equal(villaReflAudit.hazardCount.fail, 0);
  assert.equal(villaReflAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
});

test('PRO MICROSTOCK WORKFLOW: project_shadow multiply default, Screen/Multiply/solid-opacity audit exemptions, MCP docs & Illustrator ScriptUI JSX contract', async () => {
  // -------------------------------------------------------------------------
  // 1. project_shadow defaults to blendMode: "multiply" when softFalloff: true and surfaceColor is omitted
  // -------------------------------------------------------------------------
  const multiplyShadow = runProjectShadow({
    source: { svg: '<rect x="500" y="400" width="120" height="260" />' },
    baselineY: 660,
    lightAngleDeg: 35,
    stretch: 0.6,
    fill: '#1E293B',
    opacity: 0.35,
    gradientIdPrefix: 'Planter_Shadow',
  });
  assert.equal(multiplyShadow.blendMode, 'multiply');
  assert.equal(multiplyShadow.softFalloff, true);
  assert.equal(multiplyShadow.opaqueBaked, true);
  assert.ok(multiplyShadow.defsSvg && multiplyShadow.defsSvg.includes('stop-color="#FFFFFF"'));
  assert.equal(/\bstop-opacity\s*=/i.test(multiplyShadow.defsSvg || ''), false, 'Multiply shadow gradient must have ZERO stop-opacity attributes');
  assert.match(multiplyShadow.svg, /style="mix-blend-mode:\s*multiply"/i);
  assert.match(multiplyShadow.svg, /id="Planter_Shadow_Multiply"/);

  // Audit on the multiply shadow must produce 0 FAIL, 0 EPS10_RASTER_RISK, 0 BLEND_MODE_EFFECT
  const mulShadowDoc = wrapArtboard(multiplyShadow.svg, 2000, 1500, multiplyShadow.defsSvg);
  const mulShadowAudit = runStockAudit(mulShadowDoc, { width: 2000, height: 1500 });
  assert.equal(mulShadowAudit.hazardCount.fail, 0);
  assert.equal(mulShadowAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
  assert.equal(mulShadowAudit.issues.filter((i) => i.code === 'BLEND_MODE_EFFECT').length, 0);
  assert.equal(scanRemainingEps10RasterTriggers(mulShadowDoc).total, 0);

  // Explicit blendMode: "alpha" still available if requested
  const alphaShadow = runProjectShadow({
    source: { svg: '<rect x="500" y="400" width="120" height="260" />' },
    baselineY: 660,
    blendMode: 'alpha',
    gradientIdPrefix: 'Legacy_Shadow',
  });
  assert.equal(alphaShadow.blendMode, 'alpha');
  assert.ok(alphaShadow.defsSvg && alphaShadow.defsSvg.includes('stop-opacity='));

  // -------------------------------------------------------------------------
  // 2. runStockAudit & scanRemainingEps10RasterTriggers allow Screen, Multiply, and solid-color opacity
  // -------------------------------------------------------------------------
  const proBlendSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <defs>
      <radialGradient id="lamp_glow_grad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FDE68A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
      <linearGradient id="table_shadow_grad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#94A3B8" />
        <stop offset="100%" stop-color="#FFFFFF" />
      </linearGradient>
    </defs>
    <g id="BG_WoodDeck"><rect x="0" y="0" width="5334" height="3000" fill="#8B5E3C" /></g>
    <g id="Lantern_Group">
      <rect id="Table_Shadow_Multiply" x="1200" y="1800" width="420" height="140" fill="url(#table_shadow_grad)" style="mix-blend-mode: multiply" />
      <circle id="Lantern_Glow_Screen" cx="1400" cy="1600" r="240" fill="url(#lamp_glow_grad)" style="mix-blend-mode: screen" />
      <rect id="Glass_Glare" x="1320" y="1520" width="60" height="160" fill="#FFFFFF" opacity="0.22" />
    </g>
  </svg>`;

  const proAudit = runStockAudit(proBlendSvg, { width: 5334, height: 3000 });
  assert.equal(proAudit.hazardCount.fail, 0);
  assert.equal(proAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
  assert.equal(proAudit.issues.filter((i) => i.code === 'BLEND_MODE_EFFECT').length, 0);
  assert.equal(scanRemainingEps10RasterTriggers(proBlendSvg).total, 0);

  // Unsupported CSS blend mode (e.g. color-dodge) is STILL flagged
  const unsupportedBlendSvg = proBlendSvg.replace(
    '</svg>',
    '<g id="Bad_Blend"><rect x="200" y="200" width="200" height="200" fill="#FF0000" style="mix-blend-mode: color-dodge" /></g></svg>'
  );
  const badBlendAudit = runStockAudit(unsupportedBlendSvg, { width: 5334, height: 3000 });
  assert.equal(badBlendAudit.issues.filter((i) => i.code === 'BLEND_MODE_EFFECT').length, 1);

  // -------------------------------------------------------------------------
  // 3. MCP instructions & tool descriptions reflect Pro Microstock Screen/Multiply workflow
  // -------------------------------------------------------------------------
  assert.match(STUDIO_MCP_INSTRUCTIONS, /_Screen/);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /_Multiply/);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /#000000/);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /#FFFFFF/);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /ZERO Opacity Masks/i);

  // -------------------------------------------------------------------------
  // 4. Static contract check on upgraded ScriptUI scripts/illustrator-svg-to-eps10.jsx
  // -------------------------------------------------------------------------
  const jsxPath = path.resolve(process.cwd(), '..', 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');
  assert.ok(jsxSource.includes("new Window('dialog', 'VectorMotion — Stock Export (.AI & EPS-10)')"));
  assert.ok(jsxSource.includes('exportAiChk.value = true;'));
  assert.ok(jsxSource.includes('exportEpsChk.value = true;'));
  assert.ok(jsxSource.includes('exportJpgChk.value = false;'));
  assert.ok(jsxSource.includes('includeSubfoldersChk.value = false;'));
  assert.ok(jsxSource.includes('BlendModes.SCREEN') && jsxSource.includes('BlendModes.MULTIPLY'));
  assert.ok(jsxSource.includes('/_Screen($|_| )/i') && jsxSource.includes('/_Multiply($|_| )/i'));
  assert.ok(jsxSource.includes('Compatibility.ILLUSTRATOR17') && jsxSource.includes('opts.pdfCompatible = true'));
  assert.ok(jsxSource.includes('opts.compressed = true'));
  assert.ok(jsxSource.includes('EPSPreview.None') && jsxSource.includes('opts.cmykPostScript = false'));
  assert.ok(jsxSource.includes('Open Output Folder') && jsxSource.includes('cfg.outFolder.execute()'));

  // Verify exact pipeline & export order inside processSvgFile
  const expandCallIdx = jsxSource.indexOf('expandAppearanceAndStrokes(doc)');
  const restoreCallIdx = jsxSource.indexOf('restoreBlendModes(doc)');
  assert.ok(expandCallIdx > 0 && restoreCallIdx > expandCallIdx, 'restoreBlendModes MUST run AFTER expandAppearanceAndStrokes');
  const saveAiIdx = jsxSource.indexOf('doc.saveAs(outAiFile, getAiSaveOptions())');
  const saveEpsIdx = jsxSource.indexOf('doc.saveAs(outEpsFile, getEps10Options())');
  assert.ok(saveAiIdx > 0 && saveEpsIdx > saveAiIdx, '.AI MUST be saved BEFORE .EPS so .AI stays 100% live and unflattened');
});

test('ROOT-CAUSE FIXES (ISSUES 1–4): Water Reflection Screen/Multiply attenuation, Cropped Isolated Backdrop, Zero-Opacity-Mask Revolve & Full E2E Export + Illustrator JSX Verification', () => {
  // -------------------------------------------------------------------------
  // ISSUE 1: create_water_reflection (opaqueBake: true) preserves & attenuates *_Screen and *_Multiply
  // -------------------------------------------------------------------------
  const villaWithGlowsSvg = `
    <g id="Villa_Complex">
      <rect x="1200" y="960" width="820" height="640" fill="#D6C7B2" />
      <rect x="1320" y="1140" width="240" height="240" fill="#F59E0B" />
      <rect x="1320" y="1140" width="240" height="240" fill="url(#glass_tint_blocker)" />
      <rect x="1340" y="1160" width="90" height="200" fill="#FFFFFF" opacity="0.32" />
      <circle id="Porch_Lamp_Screen" cx="1440" cy="1380" r="140" fill="url(#lamp_screen_grad)" style="mix-blend-mode: screen" />
      <g id="Downlight_Group_Screen">
        <polygon points="1680,1080 1820,1080 1870,1460 1630,1460" fill="url(#cone_screen_grad)" />
      </g>
      <rect id="Terrace_Shadow_Multiply" x="1240" y="1500" width="700" height="90" fill="url(#terrace_mul_grad)" style="mix-blend-mode: multiply" />
    </g>
  `;
  const villaWithGlowsDefs = `
    <linearGradient id="glass_tint_blocker" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#93C5FD" stop-opacity="0.35" />
      <stop offset="100%" stop-color="#1E3A5F" stop-opacity="0.52" />
    </linearGradient>
    <radialGradient id="lamp_screen_grad" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#FDE68A" />
      <stop offset="100%" stop-color="#000000" />
    </radialGradient>
    <linearGradient id="cone_screen_grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FCD34D" />
      <stop offset="100%" stop-color="#000000" />
    </linearGradient>
    <linearGradient id="terrace_mul_grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#1E293B" />
      <stop offset="100%" stop-color="#FFFFFF" />
    </linearGradient>
  `;

  const refl = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Villa_Complex',
        outerSvg: villaWithGlowsSvg,
        referencedDefsSvg: villaWithGlowsDefs,
        bbox: { x: 1200, y: 960, width: 820, height: 640 },
      },
    ],
    waterlineY: 1600,
    verticalScale: 0.58,
    opacity: 0.62,
    rippleSlices: 12,
    waveAmplitudePx: 9,
    fadeColor: '#1D567A',
    artboard: { width: 5334, height: 3000 },
    idPrefix: 'lake_villa',
  });

  assert.equal(refl.opaqueBake, true);
  assert.equal(refl.preservedScreenCount, 2, 'Both lamp glow and downlight cone *_Screen elements must be preserved');
  assert.equal(refl.preservedMultiplyCount, 1, 'The *_Multiply shadow element must be preserved');
  assert.ok(refl.skippedTranslucentOverlayCount >= 2, 'Non-blend translucent glass tint and glare must still be skipped');

  const parser = new DOMParser();
  const reflFullSvg = wrapArtboard(refl.svg, 5334, 3000, refl.defsSvg);
  const reflDoc = parser.parseFromString(reflFullSvg, 'image/svg+xml');

  // Verify zero duplicate IDs across entire reflection SVG
  const allIds = Array.from(reflDoc.querySelectorAll('[id]')).map((el) => el.getAttribute('id')!);
  assert.equal(new Set(allIds).size, allIds.length, 'Reflection must emit ZERO duplicate element IDs');

  // Verify *_Screen paths keep mix-blend-mode: screen, unique _Screen ID, direct clip-path (NOT inside <g clip-path>),
  // and their gradient outer stops remain pure #000000 (NEVER baked to #1D567A water color!)
  const screenPaths = Array.from(reflDoc.querySelectorAll('path[id$="_Screen"]'));
  assert.equal(screenPaths.length, 2, 'Expected 2 reflected *_Screen paths');
  for (const sp of screenPaths) {
    assert.match(sp.getAttribute('style') || '', /mix-blend-mode:\s*screen/i);
    assert.ok(sp.getAttribute('clip-path')?.includes('lake_villa_waterline_clip'), 'Blended path must clip directly without an isolating ancestor <g clip-path>');
    assert.equal(sp.parentElement?.getAttribute('clip-path'), null, 'Blended path parent must NOT have clip-path (prevents Blink stacking-context isolation)');
    const fillMatch = (sp.getAttribute('fill') || '').match(/url\(#([^)]+)\)/);
    assert.ok(fillMatch, 'Reflected *_Screen path must reference a baked gradient');
    const grad = reflDoc.getElementById(fillMatch[1]);
    assert.ok(grad, 'Baked Screen gradient must exist in defs');
    const stops = Array.from(grad.querySelectorAll('stop'));
    assert.ok(stops.some((s) => (s.getAttribute('stop-color') || '').toUpperCase() === '#000000'), 'Screen gradient outer stop must stay pure #000000 so edges are 100% invisible over walls & windows');
    assert.ok(
      stops.every((s) => (s.getAttribute('stop-color') || '').toUpperCase() !== '#1D567A'),
      'Screen gradient must NOT bake outer edges to water fadeColor #1D567A'
    );
    assert.ok(stops.every((s) => !s.hasAttribute('stop-opacity')), 'Screen gradient stops must be 100% opaque (no stop-opacity)');
    // Verify inner luminous stop is attenuated (< original #FDE68A / #FCD34D luminance) yet > #000000
    const nonBlackStop = stops.find((s) => (s.getAttribute('stop-color') || '').toUpperCase() !== '#000000');
    assert.ok(nonBlackStop, 'Screen gradient must retain an attenuated luminous core stop');
    const coreHex = (nonBlackStop.getAttribute('stop-color') || '').toUpperCase();
    const coreR = parseInt(coreHex.slice(1, 3), 16);
    assert.ok(coreR >= 8 && coreR < 220, `Expected vertically attenuated warm glow red channel in [8..220), got ${coreHex} (R=${coreR})`);
  }

  // Verify *_Multiply path keeps mix-blend-mode: multiply, unique _Multiply ID, and #FFFFFF outer stop
  const mulPaths = Array.from(reflDoc.querySelectorAll('path[id$="_Multiply"]'));
  assert.equal(mulPaths.length, 1, 'Expected 1 reflected *_Multiply path');
  assert.match(mulPaths[0].getAttribute('style') || '', /mix-blend-mode:\s*multiply/i);
  const mulFillMatch = (mulPaths[0].getAttribute('fill') || '').match(/url\(#([^)]+)\)/);
  assert.ok(mulFillMatch);
  const mulGrad = reflDoc.getElementById(mulFillMatch[1]);
  assert.ok(mulGrad);
  const mulStops = Array.from(mulGrad.querySelectorAll('stop'));
  assert.ok(mulStops.some((s) => (s.getAttribute('stop-color') || '').toUpperCase() === '#FFFFFF'), 'Multiply gradient outer stop must stay pure #FFFFFF');
  assert.ok(mulStops.every((s) => !s.hasAttribute('stop-opacity')), 'Multiply gradient stops must be 100% opaque');

  // Stock audit on reflection must be 100% clean
  const reflAudit = runStockAudit(reflFullSvg, { width: 5334, height: 3000 });
  assert.equal(reflAudit.hazardCount.fail, 0);
  assert.equal(reflAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0);
  assert.equal(reflAudit.issues.filter((i) => i.code === 'BLEND_MODE_EFFECT').length, 0);
  assert.equal(reflAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length, 0);

  // -------------------------------------------------------------------------
  // ISSUE 2: Isolated inspection shot backdrop aligns strictly to cropped viewBox & strips stacking blockers
  // -------------------------------------------------------------------------
  const sceneWithIsolateBlockers = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000" style="isolation: isolate; transition: opacity 150ms ease">
    <defs>
      <radialGradient id="iso_lantern_grad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FDE68A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
    </defs>
    <g id="BG_NightSky"><rect x="0" y="0" width="5334" height="3000" fill="#0B1220" /></g>
    <g id="Villa_Outer" style="isolation: isolate; transition: transform 200ms">
      <g id="Lantern_Prop" style="transition: opacity 0.2s ease">
        <rect x="2400" y="1420" width="80" height="140" fill="#334155" />
        <circle id="Lantern_Glow_Screen" cx="2440" cy="1480" r="120" fill="url(#iso_lantern_grad)" style="mix-blend-mode: screen" />
      </g>
    </g>
  </svg>`;

  const isolatedRaw = filterSvgToIsolatedLayers(sceneWithIsolateBlockers, ['Lantern_Prop']);
  const croppedSolidSvg = prepareIsolatedSnapshotSvg(isolatedRaw, {
    viewBox: { x: 2240, y: 1280, width: 400, height: 400 },
    outputWidth: 800,
    outputHeight: 800,
    backdropMode: 'solid',
    backdropColor: '#0F172A',
  });

  const isoSolidDoc = parser.parseFromString(croppedSolidSvg, 'image/svg+xml');
  const isoRoot = isoSolidDoc.documentElement;
  assert.equal(isoRoot.getAttribute('viewBox'), '2240 1280 400 400');
  assert.equal(isoRoot.getAttribute('width'), '800');
  assert.equal(isoRoot.getAttribute('height'), '800');
  assert.equal(/isolation|transition/i.test(isoRoot.getAttribute('style') || ''), false, 'Root <svg> must strip isolation & transition styles');
  for (const g of Array.from(isoSolidDoc.querySelectorAll('g'))) {
    assert.equal(/isolation|transition/i.test(g.getAttribute('style') || ''), false, `Ancestor <g id="${g.getAttribute('id')}"> must strip isolation & transition styles`);
  }
  const solidBackdrop = isoSolidDoc.querySelector('rect[data-vm-snapshot-backdrop="true"]');
  assert.ok(solidBackdrop, 'Solid isolated snapshot must inject a viewBox-aligned backdrop <rect>');
  assert.equal(solidBackdrop.getAttribute('x'), '2240', 'Backdrop rect x must match crop.x (NOT default 0!)');
  assert.equal(solidBackdrop.getAttribute('y'), '1280', 'Backdrop rect y must match crop.y (NOT default 0!)');
  assert.equal(solidBackdrop.getAttribute('width'), '400', 'Backdrop rect width must match crop.width');
  assert.equal(solidBackdrop.getAttribute('height'), '400', 'Backdrop rect height must match crop.height');
  assert.equal(solidBackdrop.getAttribute('fill'), '#0F172A');
  // Backdrop rect must appear BEFORE the artwork <g> and AFTER <defs>
  const rootChildren = Array.from(isoRoot.children).map((el) => el.tagName.toLowerCase());
  assert.ok(rootChildren.indexOf('defs') < rootChildren.indexOf('rect') && rootChildren.indexOf('rect') < rootChildren.indexOf('g'));
  // Child mix-blend-mode: screen must remain intact!
  const isoGlow = isoSolidDoc.getElementById('Lantern_Glow_Screen');
  assert.ok(isoGlow && /mix-blend-mode:\s*screen/i.test(isoGlow.getAttribute('style') || ''));

  // Checkerboard mode + self-closing <defs/> edge case
  const selfClosingDefsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000"><defs/><g id="Shadow_Layer"><rect id="Planter_Shadow_Multiply" x="1500" y="1900" width="200" height="80" fill="#94A3B8" style="mix-blend-mode: multiply" /></g></svg>`;
  const croppedCheckerSvg = prepareIsolatedSnapshotSvg(selfClosingDefsSvg, {
    viewBox: { x: 1420, y: 1820, width: 360, height: 240 },
    outputWidth: 720,
    outputHeight: 480,
    backdropMode: 'checkerboard',
  });
  const isoCheckerDoc = parser.parseFromString(croppedCheckerSvg, 'image/svg+xml');
  const checkerPat = isoCheckerDoc.getElementById('__vm_iso_checker__');
  assert.ok(checkerPat && checkerPat.tagName.toLowerCase() === 'pattern', 'Checkerboard isolated mode must inject inline SVG <pattern>');
  const checkerRect = isoCheckerDoc.querySelector('rect[data-vm-snapshot-backdrop="true"]');
  assert.ok(checkerRect);
  assert.equal(checkerRect.getAttribute('x'), '1420');
  assert.equal(checkerRect.getAttribute('y'), '1820');
  assert.equal(checkerRect.getAttribute('width'), '360');
  assert.equal(checkerRect.getAttribute('height'), '240');
  assert.equal(checkerRect.getAttribute('fill'), 'url(#__vm_iso_checker__)');

  // -------------------------------------------------------------------------
  // ISSUE 3 + ISSUE 4 E2E: Full Multi-Layer Lakeside Scene -> Audit -> exportCleanSvg Hygiene
  // -------------------------------------------------------------------------
  const glassLantern = runRevolveProfile({
    cx: 2440,
    baseY: 1560,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 42 },
      { y: 70, r: 52 },
      { y: 150, r: 48 },
      { y: 175, r: 36 },
    ],
    material: 'glass',
    baseColor: '#BAE6FD',
    gradientIdPrefix: 'e2e_lantern',
  });
  const ceramicPlanter = runRevolveProfile({
    cx: 2100,
    baseY: 1580,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 55 },
      { y: 110, r: 72 },
      { y: 140, r: 68 },
    ],
    material: 'ceramic',
    baseColor: '#E2E8F0',
    gradientIdPrefix: 'e2e_planter',
  });
  const planterShadow = runProjectShadow({
    source: { svg: '<rect x="2045" y="1440" width="110" height="140" />' },
    baselineY: 1580,
    lightAngleDeg: 32,
    stretch: 0.55,
    fill: '#1E293B',
    opacity: 0.34,
    gradientIdPrefix: 'E2E_Planter_Shadow',
  });

  const fullE2eScene = `<!-- internal generator comment --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000">
    <title>Draft Scene Title</title>
    <defs>
      <linearGradient id="unused_orphan_alpha_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#FF0000" stop-opacity="0.4" />
        <stop offset="100%" stop-color="#FF0000" stop-opacity="0" />
      </linearGradient>
      <linearGradient id="hidden_layer_only_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#F59E0B" stop-opacity="0.3" />
        <stop offset="100%" stop-color="#F59E0B" stop-opacity="0" />
      </linearGradient>
      ${glassLantern.defsSvg}
      ${ceramicPlanter.defsSvg}
      ${planterShadow.defsSvg || ''}
      ${refl.defsSvg}
    </defs>
    <g id="BG_Sky_Lake" data-vm-role="backdrop">
      <rect x="0" y="0" width="5334" height="1600" fill="#0F172A" />
      <rect x="0" y="1600" width="5334" height="1400" fill="#1D567A" />
    </g>
    <g id="Hidden_Draft_Layer" display="none">
      <rect x="100" y="100" width="300" height="200" fill="url(#hidden_layer_only_grad)" />
    </g>
    <g id="Lake_Reflection" data-vm-role="backdrop">
      ${refl.svg}
    </g>
    <g id="Terrace_Props" data-vm-x="0" data-vm-y="0">
      ${planterShadow.svg}
      ${ceramicPlanter.svg}
      ${glassLantern.svg}
    </g>
  </svg>`;

  const e2eAudit = runStockAudit(fullE2eScene, { width: 5334, height: 3000 });
  assert.equal(e2eAudit.hazardCount.fail, 0, 'Full E2E scene must have 0 FAILs');
  assert.equal(e2eAudit.issues.filter((i) => i.code === 'EPS10_RASTER_RISK').length, 0, 'Full E2E scene must have 0 EPS10_RASTER_RISK warnings');
  assert.equal(e2eAudit.issues.filter((i) => i.code === 'BLEND_MODE_EFFECT').length, 0, 'Full E2E scene must have 0 BLEND_MODE_EFFECT warnings');
  assert.equal(e2eAudit.issues.filter((i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT').length, 0, 'Full E2E scene must have 0 ARTBOARD_BLEED_CLIP_OR_RECT warnings');

  const exportedClean = exportCleanSvg(fullE2eScene, {
    backgroundMode: 'solid',
    backgroundColor: '#0F172A',
    includeHiddenLayers: false,
    clipToArtboard: false,
  });
  assert.equal(exportedClean.includes('unused_orphan_alpha_grad'), false, 'exportCleanSvg must prune orphaned <defs>');
  assert.equal(exportedClean.includes('hidden_layer_only_grad'), false, 'exportCleanSvg must prune gradients referenced only by hidden layers');
  assert.equal(exportedClean.includes('Hidden_Draft_Layer'), false, 'exportCleanSvg must strip hidden layers when includeHiddenLayers is false');
  assert.equal(exportedClean.includes('data-vm-'), false, 'exportCleanSvg must strip all data-vm-* internal attributes');
  assert.equal(exportedClean.includes('<!--'), false, 'exportCleanSvg must strip all XML comments');
  assert.equal(exportedClean.includes('<title>'), false, 'exportCleanSvg must strip <title>/<desc>/<metadata>');
  assert.ok(exportedClean.includes('_Highlight_Screen'), 'exportCleanSvg must preserve active *_Screen IDs for Illustrator JSX');
  assert.ok(exportedClean.includes('_Multiply'), 'exportCleanSvg must preserve active *_Multiply IDs for Illustrator JSX');
  assert.equal(/\bstop-opacity\s*=/i.test(exportedClean), false, 'Exported commercial SVG must contain ZERO stop-opacity attributes');

  // -------------------------------------------------------------------------
  // ISSUE 4: Illustrator JSX syntax compilation + hardened behavior contracts
  // -------------------------------------------------------------------------
  const jsxPath = path.resolve(process.cwd(), '..', 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');

  // Strip ExtendScript `#target illustrator` directive and parse with JS Function compiler to guarantee 0 syntax errors
  const compilableJs = jsxSource.replace(/^\s*#target\b.*$/gm, '');
  assert.doesNotThrow(() => new Function(compilableJs), 'scripts/illustrator-svg-to-eps10.jsx must have 100% valid JS/ExtendScript syntax');

  assert.ok(jsxSource.includes('isItemEditable'), 'JSX must guard stroke expansion with ancestor hidden/locked isItemEditable check');
  assert.ok(jsxSource.includes("pItem.parent.typename === 'CompoundPathItem'"), 'JSX must expand CompoundPathItems as units without double-selecting child PathItems');
  assert.ok(jsxSource.includes('applyBlendToLayerTree'), 'JSX must apply BlendModes to child pageItems of promoted top-level *_Screen/*_Multiply Layers');
  assert.ok(jsxSource.includes('findClippingMaskItem') && jsxSource.includes('item.clipped === true'), 'JSX measureStats must use clipping mask bounds on clipped GroupItems to avoid false bleed warnings');
  assert.ok(jsxSource.includes('PASS — 100% Pure Vector (Live Rasters: 0, Placed: 0'), 'JSX summary must report Pure Vector PASS with live raster & placed counts');
});

test('PERMANENT HARDENING PASS: 1-Click Clean Export, 5 Illustrator Audit Guardrails, MCP Rules & High-Res Illustrator JSX', () => {
  // -------------------------------------------------------------------------
  // 1. Clean Filenames & 1-Click Clean SVG Exporter Auto-Sanitization
  // -------------------------------------------------------------------------
  assert.equal(sanitizeExportBaseName('Nordic Lakeside Villa SVG'), 'nordic-lakeside-villa');
  assert.equal(sanitizeExportBaseName('nordic-lakeside-villa-svg.svg'), 'nordic-lakeside-villa');
  assert.equal(sanitizeExportBaseName('nordic-lakeside-villa-svg-svg'), 'nordic-lakeside-villa');
  assert.equal(sanitizeExportBaseName('Alpine Cabin.svg'), 'alpine-cabin');
  assert.equal(sanitizeExportBaseName('   '), 'vectormotion-asset');

  const dirtyExportSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600" width="1000" height="600">
    <defs>
      <linearGradient id="sky_grad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0F172A" />
        <stop offset="100%" stop-color="#1E3A5F" />
      </linearGradient>
      <radialGradient id="lamp_glow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FFE08A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
    </defs>
    <g id="BG_Sky">
      <rect x="-20" y="0" width="1040" height="600" fill="url(#sky_grad)" />
    </g>
    <g id="Hero_Cabin">
      <g id="Redundant_Wrapper">
        <rect x="200" y="200" width="200" height="180" fill="#8B5A2B" />
      </g>
      <g id="Empty_Wrapper"></g>
      <rect id="Glass_Glare" x="230" y="230" width="60" height="80" fill="#FFFFFF" opacity="0.22" />
      <g id="Lamp_Glow_Screen" style="mix-blend-mode: screen">
        <circle cx="300" cy="260" r="55" fill="url(#lamp_glow)" style="mix-blend-mode: screen" />
      </g>
    </g>
  </svg>`;

  const cleaned = exportCleanSvg(dirtyExportSvg, {
    backgroundColor: '#0F172A',
  });
  assert.ok(cleaned.includes('id="Artboard_Clip"'), 'exportCleanSvg must default clipToArtboard to true');
  assert.ok(cleaned.includes('opacity="0.22"'), 'exportCleanSvg must NOT flatten solid-color glass opacity by default');
  assert.equal(cleaned.includes('Empty_Wrapper'), false, 'exportCleanSvg must prune empty <g> groups');
  assert.equal(
    cleaned.includes('<g id="Redundant_Wrapper">'),
    false,
    'exportCleanSvg must unwrap redundant single-child inner wrapper <g> nodes'
  );
  assert.ok(cleaned.includes('id="Hero_Cabin"'), 'exportCleanSvg must preserve top-level semantic layers');
  assert.ok(cleaned.includes('id="Lamp_Glow_Screen"'), 'exportCleanSvg must preserve *_Screen IDs');
  const screenBlendCount = (cleaned.match(/mix-blend-mode\s*:\s*screen/gi) ?? []).length;
  assert.equal(
    screenBlendCount,
    1,
    `exportCleanSvg must strip duplicate nested mix-blend-mode on child (expected 1, found ${screenBlendCount})`
  );

  // Verify ExportDialog.tsx removed destructive/clutter SVG controls
  const exportDialogPath = path.resolve(process.cwd(), '..', 'src', 'features', 'export', 'ExportDialog.tsx');
  const exportDialogSource = fs.readFileSync(exportDialogPath, 'utf8');
  assert.equal(exportDialogSource.includes('Flatten Opacity'), false, 'ExportDialog must not expose destructive Flatten Opacity toggle');
  assert.equal(exportDialogSource.includes('Microstock EPS-10 Safe'), false, 'ExportDialog must not expose flattening Microstock EPS-10 Safe toggle');
  assert.equal(exportDialogSource.includes('aria-label="SVG Backdrop"'), false, 'ExportDialog must not expose Solid/Transparent SVG backdrop selector');
  assert.equal(exportDialogSource.includes('aria-label="Clip to Artboard"'), false, 'ExportDialog must not expose Clip to Artboard toggle (always ON)');
  assert.ok(exportDialogSource.includes('sanitizeExportBaseName'), 'ExportDialog must sanitize filenames with sanitizeExportBaseName');

  // -------------------------------------------------------------------------
  // 2. All 5 Automatic Guardrails in runStockAudit (Triggers + Clean Pass)
  // -------------------------------------------------------------------------
  const trappedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600" width="1000" height="600">
    <defs>
      <radialGradient id="bad_focal_glow" cx="50%" cy="50%" fx="35%" fy="20%" r="50%">
        <stop offset="0%" stop-color="#FFF2B2" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
      <radialGradient id="unused_orphan_focal" cx="50%" cy="50%" fx="10%" fy="10%" r="50%">
        <stop offset="0%" stop-color="#FFFFFF" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
      <linearGradient id="stroke_grad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#FFD166" />
        <stop offset="100%" stop-color="#EF476F" />
      </linearGradient>
      <radialGradient id="giant_sky_glow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FFCA7A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
    </defs>
    <g id="BG_Sky">
      <rect x="0" y="0" width="1000" height="600" fill="#0F172A" />
    </g>
    <g id="Sky_Giant_Haze_Screen" style="mix-blend-mode: screen">
      <rect x="0" y="0" width="900" height="400" fill="url(#giant_sky_glow)" style="mix-blend-mode: screen" />
    </g>
    <g id="Prop_Lamp">
      <g id="Single_Child_Wrapper">
        <circle cx="200" cy="200" r="40" fill="url(#bad_focal_glow)" />
      </g>
      <path d="M 180 240 Q 200 300 220 360" fill="none" stroke="url(#stroke_grad)" stroke-width="6" />
    </g>
    <g id="Shadow_Lamp">
      <ellipse cx="200" cy="400" rx="50" ry="12" fill="#1E293B" />
    </g>
  </svg>`;

  const trappedAudit = runStockAudit(trappedSvg, { width: 1000, height: 600 });
  const focalIssues = trappedAudit.issues.filter((i) => i.code === 'RADIAL_GRADIENT_FOCAL_OFFSET');
  const gradStrokeIssues = trappedAudit.issues.filter((i) => i.code === 'GRADIENT_STROKE_ON_PATH');
  const giantBlendIssues = trappedAudit.issues.filter((i) => i.code === 'GIANT_BLEND_OVERLAY');
  const dupBlendIssues = trappedAudit.issues.filter((i) => i.code === 'DUPLICATE_NESTED_BLEND_MODE');
  const wrapperShadowIssues = trappedAudit.issues.filter((i) => i.code === 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW');

  assert.equal(focalIssues.length, 1, 'RADIAL_GRADIENT_FOCAL_OFFSET must flag only visible-referenced bad_focal_glow (ignoring unused orphan)');
  assert.ok(focalIssues[0].message.includes('bad_focal_glow'));
  assert.equal(gradStrokeIssues.length, 1, 'GRADIENT_STROKE_ON_PATH must flag stroke="url(#stroke_grad)"');
  assert.equal(giantBlendIssues.length, 1, 'GIANT_BLEND_OVERLAY must flag 900x400 (60% > 25%) Screen overlay');
  assert.equal(dupBlendIssues.length, 1, 'DUPLICATE_NESTED_BLEND_MODE must flag duplicate mix-blend-mode on child rect');
  assert.ok(
    wrapperShadowIssues.some((i) => i.layerId === 'Shadow_Lamp') &&
      wrapperShadowIssues.some((i) => i.message.includes('Single_Child_Wrapper')),
    'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW must flag both loose root Shadow_Lamp and redundant Single_Child_Wrapper'
  );

  // Clean artwork using localized Screen/Multiply + centered radialGradient + solid stroke + clean flat hierarchy -> 0 warnings!
  const cleanMicrostockSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600" width="1000" height="600">
    <defs>
      <radialGradient id="centered_lamp_glow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FFE08A" />
        <stop offset="100%" stop-color="#000000" />
      </radialGradient>
      <linearGradient id="soft_shadow_grad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#334155" />
        <stop offset="100%" stop-color="#FFFFFF" />
      </linearGradient>
    </defs>
    <g id="BG_Sky">
      <rect x="0" y="0" width="1000" height="600" fill="#0F172A" />
    </g>
    <g id="Prop_Lamp">
      <circle cx="200" cy="200" r="45" fill="#FDE68A" />
      <circle id="Lamp_Halo_Screen" cx="200" cy="200" r="90" fill="url(#centered_lamp_glow)" style="mix-blend-mode: screen" />
      <path d="M 180 245 Q 200 300 220 355" fill="none" stroke="#94A3B8" stroke-width="5" />
      <ellipse id="Lamp_Shadow_Multiply" cx="200" cy="365" rx="60" ry="14" fill="url(#soft_shadow_grad)" style="mix-blend-mode: multiply" />
    </g>
  </svg>`;
  const cleanAudit = runStockAudit(cleanMicrostockSvg, { width: 1000, height: 600 });
  assert.equal(cleanAudit.status, 'PASS', `Clean microstock scene must PASS with 0 warnings, got: ${JSON.stringify(cleanAudit.issues)}`);

  // -------------------------------------------------------------------------
  // 3. Permanent AI-Model-Agnostic Rules in MCP Server Instructions & Tools
  // -------------------------------------------------------------------------
  const toolsTsPath = path.resolve(process.cwd(), 'src', 'tools.ts');
  const toolsSource = fs.readFileSync(toolsTsPath, 'utf8');
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('RADIAL GRADIENTS'), 'STUDIO_MCP_INSTRUCTIONS must state radial gradient fx/fy rule');
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('GRADIENT STROKES'), 'STUDIO_MCP_INSTRUCTIONS must forbid stroke="url(#...)"');
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('NO GIANT BLEND OVERLAYS'), 'STUDIO_MCP_INSTRUCTIONS must forbid giant >25% blend overlays');
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('HiResBoundingBox'), 'STUDIO_MCP_INSTRUCTIONS must warn against ending strokes on artboard edges');
  for (const toolName of [
    'create_document_tab',
    'upsert_layer',
    'batch_upsert_layers',
    'run_stock_audit',
    'export_clean_svg',
  ]) {
    const idx = toolsSource.indexOf(`'${toolName}'`);
    assert.ok(idx > -1, `Tool ${toolName} must exist in mcp-server/src/tools.ts`);
    const snippet = toolsSource.slice(idx, idx + 1500);
    assert.ok(
      snippet.includes('fx') && snippet.includes('stroke="url(#...)"'),
      `Tool ${toolName} description must embed mandatory fx/fy & gradient-stroke rules`
    );
  }

  // -------------------------------------------------------------------------
  // 4. Adobe Illustrator JSX Zero-Quality-Compromise Hardening Contracts
  // -------------------------------------------------------------------------
  const jsxPath = path.resolve(process.cwd(), '..', 'scripts', 'illustrator-svg-to-eps10.jsx');
  const jsxSource = fs.readFileSync(jsxPath, 'utf8');
  const compilableJs = jsxSource.replace(/^\s*#target\b.*$/gm, '');
  assert.doesNotThrow(() => new Function(compilableJs), 'Hardened illustrator-svg-to-eps10.jsx must compile cleanly');
  assert.ok(jsxSource.includes(".replace(/(?:-svg)+$/i, '')"), 'JSX must strip trailing -svg suffix from base filenames');
  assert.ok(
    jsxSource.includes("typeof EPSPreview !== 'undefined' && typeof EPSPreview.None !== 'undefined'") &&
      jsxSource.includes('opts.preview = EPSPreview.None;'),
    'JSX must guard and set PascalCase EPSPreview.None'
  );
  assert.equal(
    jsxSource.includes('EPSPreview.NONE'),
    false,
    'JSX must NEVER reference invalid all-caps EPSPreview.NONE'
  );
  assert.ok(
    jsxSource.includes('removeFolderRecursive(tmpFolder)') &&
      jsxSource.includes('sweepLeftoverTempFolders(cfg.outFolder)'),
    'JSX must always remove _vm_tmp_jpg_* in try/finally and sweep leftover empty _vm_tmp_* folders at batch end'
  );
  assert.ok(jsxSource.includes('opts.includeDocumentThumbnails = false;'), 'JSX must disable EPS document thumbnails');
  assert.ok(
    jsxSource.includes('rasterBalance = 100') &&
      jsxSource.includes('lineArtAndTextResolution = 300') &&
      jsxSource.includes('gradientAndMeshResolution = 150'),
    'JSX must enforce High-Res Flattener: Vector/Raster Balance = 100, RasterRes = 300, GradRes = 150'
  );
  assert.ok(
    jsxSource.includes('nativeScreen') &&
      jsxSource.includes('restoredScreen') &&
      jsxSource.includes('recordNativeBlendIfPresent'),
    'JSX restoreBlendModes must count both natively imported AND newly restored Screen/Multiply blend modes'
  );
});

test('PRECISION UPGRADE: revolve_profile rimSandwich zero-offset geometry & MCP structural geometry guardrails', () => {
  // 1. Open pitched ceramic crock emits exact zero-offset rimSandwich matching revolve-top-cap & revolve-cavity
  const cx = 800;
  const baseY = 1200;
  const pitchDeg = 18;
  const topH = 260;
  const topR = 90;
  const sinPitch = Math.sin((pitchDeg * Math.PI) / 180);
  const topY = baseY - topH;
  const topRy = topR * sinPitch;
  const innerLipRx = topR * 0.88;
  const innerLipRy = topRy * 0.84;
  const innerLipCy = topY + topRy * 0.04;
  const r2 = (n: number) => Math.round(n * 100) / 100;

  const ceramic = runRevolveProfile({
    cx,
    baseY,
    pitchDeg,
    material: 'ceramic',
    baseColor: '#C87D55',
    gradientIdPrefix: 'crock_test',
    profile: [
      { y: 0, r: 78 },
      { y: 120, r: 96 },
      { y: topH, r: topR },
    ],
  });

  assert.ok(ceramic.rimSandwich, 'Open pitched vessel (r > 0, pitchDeg > 0) must return rimSandwich');
  const { openingClipPathD, frontRimLipD, frontRimLipSvg } = ceramic.rimSandwich!;

  // Strictly closed paths ending in Z
  assert.match(openingClipPathD.trim(), /^M\s+.*Z$/, 'openingClipPathD must be a valid closed path ending in Z');
  assert.match(frontRimLipD.trim(), /^M\s+.*Z$/, 'frontRimLipD must be a valid closed path ending in Z');

  // Extract revolve-top-cap and revolve-cavity path d strings from the generated SVG
  const topCapMatch = ceramic.svg.match(/<path\s+d="([^"]+)"[^>]*data-vm-part="revolve-top-cap"/);
  const cavityMatch = ceramic.svg.match(/<path\s+d="([^"]+)"[^>]*data-vm-part="revolve-cavity"/);
  assert.ok(topCapMatch?.[1], 'revolve-top-cap path must exist unchanged');
  assert.ok(cavityMatch?.[1], 'revolve-cavity path must exist unchanged');

  // Exact zero-pixel-offset check against revolve-cavity front half-ellipse arc
  // In buildClosedEllipseD(cx, innerLipCy, innerLipRx, innerLipRy), the first two C commands are the exact right->bottom->left front arc!
  const cavityArcCmds = cavityMatch![1].match(/C\s+[^CZ]+/g);
  assert.ok(cavityArcCmds && cavityArcCmds.length === 4, 'revolve-cavity must have 4 cubic ellipse arcs');
  const exactInnerFrontArc = `${cavityArcCmds![0].trim()} ${cavityArcCmds![1].trim()}`;
  assert.ok(
    frontRimLipD.includes(exactInnerFrontArc),
    'frontRimLipD must contain the exact inner-front cavity cubic Bézier arc with 0.00px offset'
  );
  assert.ok(
    openingClipPathD.includes(exactInnerFrontArc),
    'openingClipPathD must contain the exact inner-front cavity cubic Bézier arc with 0.00px offset'
  );

  // Exact zero-pixel-offset check against revolve-top-cap outer-front rim arc endpoints & bottom apex
  assert.ok(
    frontRimLipD.startsWith(`M ${r2(cx - topR)} ${r2(topY)} `),
    'frontRimLipD must start at exact left outer rim edge (cx - topR, topY)'
  );
  assert.ok(
    frontRimLipD.includes(`${r2(cx)} ${r2(topY + topRy)}`) &&
      frontRimLipD.includes(`${r2(cx + topR)} ${r2(topY)} L ${r2(cx + innerLipRx)} ${r2(innerLipCy)}`),
    'frontRimLipD must trace exact outer-front apex (cx, topY + topRy) to right rim edge and step cleanly to inner cavity edge'
  );

  // Ready-to-paste frontRimLipSvg matches rim gradient ID & part attribute
  assert.equal(
    frontRimLipSvg,
    `<path d="${frontRimLipD}" fill="url(#${ceramic.gradientIds.rim})" data-vm-part="revolve-front-rim-lip" />`
  );

  // Complete 3-layer rim-sandwich SVG passes runStockAudit with 0 FAIL and 0 WARN
  const sandwichSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1600" width="1600" height="1600">
    <defs>
      ${ceramic.defsSvg}
      <clipPath id="crock_opening_clip">
        <path d="${openingClipPathD}" />
      </clipPath>
    </defs>
    <g id="BG_Backdrop">
      <rect x="0" y="0" width="1600" height="1600" fill="#F8FAFC" />
    </g>
    <g id="Prop_Ceramic_Crock">
      ${ceramic.svg}
      <g id="Crock_Brushes" clip-path="url(#crock_opening_clip)">
        <path d="M 790 650 L 806 650 L 802 980 L 794 980 Z" fill="#8B5A2B" />
      </g>
      ${frontRimLipSvg}
    </g>
  </svg>`;
  const sandwichAudit = runStockAudit(sandwichSvg, { width: 1600, height: 1600 });
  assert.equal(
    sandwichAudit.status,
    'PASS',
    `Assembled rim-sandwich vessel must PASS stockAudit cleanly, got: ${JSON.stringify(sandwichAudit.issues)}`
  );

  // 2. Glass material frontRimLipSvg uses solid translucent fill (never broken url(#...))
  const glass = runRevolveProfile({
    cx: 500,
    baseY: 900,
    pitchDeg: 14,
    material: 'glass',
    baseColor: '#93C5FD',
    profile: [
      { y: 0, r: 50 },
      { y: 180, r: 60 },
    ],
  });
  assert.ok(glass.rimSandwich, 'Open pitched glass vessel must emit rimSandwich');
  assert.equal(
    glass.rimSandwich!.frontRimLipSvg.includes('url(#'),
    false,
    'Glass frontRimLipSvg must use solid fill + opacity (matching revolve-top-cap) rather than an undefined url(#...)'
  );
  assert.ok(glass.rimSandwich!.frontRimLipSvg.includes('data-vm-part="revolve-front-rim-lip"'));

  // 3. Closed dome (top r = 0) or flat orthographic (pitchDeg = 0) omits rimSandwich cleanly
  const dome = runRevolveProfile({
    cx: 500,
    baseY: 900,
    pitchDeg: 14,
    profile: [
      { y: 0, r: 80 },
      { y: 60, r: 65 },
      { y: 110, r: 0 },
    ],
  });
  assert.equal(dome.rimSandwich, undefined, 'Closed dome (top r = 0) must omit rimSandwich');

  const flatPitch = runRevolveProfile({
    cx: 500,
    baseY: 900,
    pitchDeg: 0,
    profile: [
      { y: 0, r: 60 },
      { y: 140, r: 60 },
    ],
  });
  assert.equal(flatPitch.rimSandwich, undefined, 'Flat orthographic vessel (pitchDeg = 0) must omit rimSandwich');

  // 4. Permanent structural geometry guardrails present in all 4 MCP tool descriptions
  const toolsTsPath = path.resolve(process.cwd(), 'src', 'tools.ts');
  const toolsSource = fs.readFileSync(toolsTsPath, 'utf8');
  for (const toolName of [
    'create_document_tab',
    'upsert_layer',
    'batch_upsert_layers',
    'revolve_profile',
  ]) {
    const idx = toolsSource.indexOf(`'${toolName}'`);
    assert.ok(idx > -1, `Tool ${toolName} must exist in mcp-server/src/tools.ts`);
    const snippet = toolsSource.slice(idx, idx + 2800);
    assert.ok(
      snippet.includes('rimSandwich.openingClipPathD') && snippet.includes('rimSandwich.frontRimLipSvg'),
      `Tool ${toolName} must document Hollow Vessel Rim-Sandwich using rimSandwich helpers`
    );
    assert.ok(
      snippet.includes('planar') && snippet.includes('cylindrical'),
      `Tool ${toolName} must document planar face shading vs cylindrical gradient rule for furniture legs`
    );
    assert.ok(
      snippet.includes('taper') && snippet.includes('ferrules'),
      `Tool ${toolName} must document tapered organic botanicals & sculpted tools/ferrules`
    );
  }
});

test('MATERIAL BANDS: revolve_profile supports multi-material clipped bands with curved 3D perspective seams, unified specular highlight on top, and 100% EPS-10 purity', () => {
  const espressoProfile = [
    { y: 0, r: 58 },
    { y: 40, r: 64 },
    { y: 90, r: 52 },
    { y: 145, r: 60 },
    { y: 190, r: 46 },
  ];

  // 1. Strict backward compatibility: omitting materialBands emits zero _body_clip or band elements
  const plainRes = runRevolveProfile({
    cx: 600,
    baseY: 720,
    pitchDeg: 16,
    material: 'ceramic',
    baseColor: '#D8CFC4',
    gradientIdPrefix: 'plain_vessel',
    profile: espressoProfile,
  });
  assert.ok(!plainRes.defsSvg.includes('_body_clip'), 'Omitting materialBands must not emit _body_clip');
  assert.ok(!plainRes.svg.includes('revolve-material-bands'), 'Omitting materialBands must not emit band group');

  // 2. Multi-material lathe object (ceramic base + brass collar + walnut neck)
  const bandedRes = runRevolveProfile({
    cx: 600,
    baseY: 720,
    pitchDeg: 16,
    material: 'ceramic',
    baseColor: '#D8CFC4',
    lightSide: 'left',
    gradientIdPrefix: 'espresso_group',
    profile: espressoProfile,
    materialBands: [
      { yStart: 0, yEnd: 55, material: 'ceramic', baseColor: '#C8B9A6' },
      { yStart: 55, yEnd: 115, material: 'brass', baseColor: '#C99A49' },
      { yStart: 115, yEnd: 165, material: 'wood', baseColor: '#7A4D30', seamShadow: false },
    ],
  });

  // Body silhouette path must remain identical to plain revolve-body and be reused verbatim in _body_clip
  const plainBodyMatch = plainRes.svg.match(
    new RegExp(`<path d="([^"]+)" fill="url\\(#${plainRes.gradientIds.body}\\)" data-vm-part="revolve-body"`)
  );
  const bandedBodyMatch = bandedRes.svg.match(
    new RegExp(`<path d="([^"]+)" fill="url\\(#${bandedRes.gradientIds.body}\\)" data-vm-part="revolve-body"`)
  );
  assert.ok(plainBodyMatch && bandedBodyMatch, 'Both plain and banded revolve_profile must emit revolve-body');
  assert.equal(bandedBodyMatch[1], plainBodyMatch[1], 'materialBands must keep continuous outer revolve-body silhouette identical');

  const expectedClipPath = `<clipPath id="espresso_group_body_clip"><path d="${bandedBodyMatch[1]}" /></clipPath>`;
  assert.ok(
    bandedRes.defsSvg.includes(expectedClipPath),
    'defsSvg must emit <clipPath id="${prefix}_body_clip"> containing the exact revolve-body silhouette path'
  );

  // Per-band opaque cylindrical gradients (no stop-opacity < 1)
  for (let i = 0; i < 3; i++) {
    const gradRegex = new RegExp(`<linearGradient id="espresso_group_band_${i}_grad"[^>]*>([\\s\\S]*?)<\\/linearGradient>`);
    const gradMatch = bandedRes.defsSvg.match(gradRegex);
    assert.ok(gradMatch, `defsSvg must emit linearGradient espresso_group_band_${i}_grad`);
    assert.ok(!gradMatch[1].includes('stop-opacity'), `Band gradient ${i} must be 100% opaque (no stop-opacity < 1)`);
  }

  // Strict Z-order: revolve-body < clip-path band group < *_Highlight_Screen < revolve-top-cap
  const idxBody = bandedRes.svg.indexOf('data-vm-part="revolve-body"');
  const idxBandGroup = bandedRes.svg.indexOf('<g clip-path="url(#espresso_group_body_clip)" data-vm-part="revolve-material-bands">');
  const idxHighlight = bandedRes.svg.indexOf('id="espresso_group_Highlight_Screen"');
  const idxTopCap = bandedRes.svg.indexOf('data-vm-part="revolve-top-cap"');
  assert.ok(idxBody > -1 && idxBandGroup > idxBody, 'Band clip group must be placed directly above revolve-body');
  assert.ok(idxHighlight > idxBandGroup, 'Continuous *_Highlight_Screen must remain ON TOP of all materialBands');
  assert.ok(idxTopCap > idxHighlight, 'revolve-top-cap must remain on top of highlight');

  // Verify 3 curved closed band paths and exact seam counts:
  // Band 0 [0..55] touches bottom -> 1 interior seam (at y=55)
  // Band 1 [55..115] interior -> 2 interior seams (at y=55 and y=115)
  // Band 2 [115..165] has seamShadow: false -> 0 seams
  const bandPaths = [...bandedRes.svg.matchAll(/<path d="([^"]+)" fill="url\(#espresso_group_band_\d+_grad\)" data-vm-part="revolve-material-band" \/>/g)];
  assert.equal(bandPaths.length, 3, 'Must emit exactly 3 clipped material band paths');
  for (const [, d] of bandPaths) {
    assert.ok(d.trim().endsWith('Z'), 'Every material band path must be strictly closed');
    assert.ok(d.includes('C '), 'Material band edges must curve elliptically with cubic Bezier arcs');
  }

  // Verify band 1 top/bottom edges curve downward by exact ry = r(y) * sin(pitchDeg)
  const sinPitch = Math.sin((16 * Math.PI) / 180);
  // At yStart=55 (between y=40 r=64 and y=90 r=52): r(55) = 64 + (52 - 64) * (15/50) = 60.4
  // At yEnd=115 (between y=90 r=52 and y=145 r=60): r(115) = 52 + (60 - 52) * (25/55) = 55.636...
  const expectedTopY1 = 720 - 115; // 605
  const expectedBotY1 = 720 - 55; // 665
  const expectedRyTop1 = (52 + (8 * 25) / 55) * sinPitch;
  const expectedRyBot1 = 60.4 * sinPitch;
  const band1D = bandPaths[1][1];
  const expectedTopArcBottomY = Math.round((expectedTopY1 + expectedRyTop1) * 100) / 100;
  const expectedBotArcBottomY = Math.round((expectedBotY1 + expectedRyBot1) * 100) / 100;
  assert.ok(
    band1D.includes(`600 ${expectedTopArcBottomY}`),
    `Band 1 top edge must curve downward to y=${expectedTopArcBottomY} (ry = r(yEnd)*sin(pitch))`
  );
  assert.ok(
    band1D.includes(`600 ${expectedBotArcBottomY}`),
    `Band 1 bottom edge must curve downward to y=${expectedBotArcBottomY} (ry = r(yStart)*sin(pitch))`
  );

  // Seam shadow verification
  const seamPaths = [...bandedRes.svg.matchAll(/<path d="([^"]+)" fill="(#[0-9A-Fa-f]{6})" fill-opacity="0\.35" data-vm-part="revolve-band-seam" \/>/g)];
  assert.equal(seamPaths.length, 3, 'Expected 3 curved interior seam creases (1 from band 0, 2 from band 1, 0 from seamShadow:false band 2)');

  // 3. lightSide: 'right' reverses band gradient stops cleanly
  const rightLitRes = runRevolveProfile({
    cx: 600,
    baseY: 720,
    pitchDeg: 16,
    material: 'ceramic',
    baseColor: '#D8CFC4',
    lightSide: 'right',
    gradientIdPrefix: 'right_lit',
    profile: espressoProfile,
    materialBands: [{ yStart: 55, yEnd: 115, material: 'brass', baseColor: '#C99A49' }],
  });
  const leftBand0 = bandedRes.defsSvg.match(/<linearGradient id="espresso_group_band_1_grad"[^>]*>([\s\S]*?)<\/linearGradient>/)![1];
  const rightBand0 = rightLitRes.defsSvg.match(/<linearGradient id="right_lit_band_0_grad"[^>]*>([\s\S]*?)<\/linearGradient>/)![1];
  assert.notEqual(rightBand0, leftBand0, 'lightSide: right must reverse band gradient stop offsets');

  // 4. Full assembled SVG passes runStockAudit with 0 FAIL / 0 WARN and 0 EPS-10 raster triggers
  const fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<defs>
${bandedRes.defsSvg}
</defs>
<g id="Layer_Background"><path d="M 0 0 L 1200 0 L 1200 900 L 0 900 Z" fill="#F4EFE6" /></g>
<g id="Layer_EspressoGroup">
${bandedRes.svg}
</g>
</svg>`;
  const audit = runStockAudit(fullSvg, { width: 1200, height: 900 });
  assert.equal(audit.status, 'PASS', `Banded revolve_profile SVG must pass runStockAudit cleanly, got: ${JSON.stringify(audit.issues)}`);
  assert.equal(scanRemainingEps10RasterTriggers(fullSvg).total, 0, 'Banded revolve_profile SVG must have zero EPS-10 raster triggers');

  // 5. MCP tool schema exposes optional materialBands
  const toolsTsPath = path.resolve(process.cwd(), 'src', 'tools.ts');
  const toolsSource = fs.readFileSync(toolsTsPath, 'utf8');
  const revolveIdx = toolsSource.indexOf("'revolve_profile'");
  assert.ok(revolveIdx > -1, 'revolve_profile must exist in mcp-server/src/tools.ts');
  const revolveSnippet = toolsSource.slice(revolveIdx, revolveIdx + 4200);
  assert.ok(
    revolveSnippet.includes('materialBands:') && revolveSnippet.includes('seamShadow'),
    'revolve_profile MCP tool schema must expose optional materialBands with yStart, yEnd, material, baseColor, seamShadow'
  );
});

test('MICROSTOCK WORKFLOW GUARDRAILS & REFLECTION SINGLE-GROUP CLIP: MCP instructions/tools embed layering, restraint, reflection-rewrite, and inspection rules; create_water_reflection emits zero redundant wrapper warnings', () => {
  // 1. STUDIO_MCP_INSTRUCTIONS enforces all 4 rules
  assert.match(STUDIO_MCP_INSTRUCTIONS, /LOGICAL BUYER-READY LAYER HIERARCHY/i);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /BG_Sky.*BG_Environment.*Hero_\*.*Prop_\*/);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /NEVER randomly merge unrelated objects/i);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /PROPORTIONAL SHADING & EFFECT RESTRAINT/i);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /NO MANUAL REWRITES OF GENERATED REFLECTIONS/i);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /Mandatory Post-Edit Visual Verification/i);
  assert.match(STUDIO_MCP_INSTRUCTIONS, /pause for the user to paste the screenshots/i);

  // 2. Descriptions of create_document_tab, upsert_layer, batch_upsert_layers, and group_layers enforce all 4 rules
  const toolsTsPath = path.resolve(process.cwd(), 'src', 'tools.ts');
  const toolsSource = fs.readFileSync(toolsTsPath, 'utf8');
  for (const toolName of [
    'create_document_tab',
    'upsert_layer',
    'batch_upsert_layers',
    'group_layers',
  ]) {
    const idx = toolsSource.indexOf(`'${toolName}'`);
    assert.ok(idx > -1, `Tool ${toolName} must exist in mcp-server/src/tools.ts`);
    const snippet = toolsSource.slice(idx, idx + 3200);
    assert.ok(
      snippet.includes('BG_Sky') && snippet.includes('BG_Environment') && snippet.includes('unrelated objects'),
      `Tool ${toolName} must embed buyer-ready layer hierarchy rule`
    );
    assert.ok(
      /proportional/i.test(snippet),
      `Tool ${toolName} must embed proportional shading & effect restraint rule`
    );
    assert.ok(
      snippet.includes('create_water_reflection') && /rewrite/i.test(snippet),
      `Tool ${toolName} must forbid manual rewrites of create_water_reflection markup`
    );
    assert.ok(
      snippet.includes('run_stock_audit') &&
        snippet.includes('audit_seams') &&
        snippet.includes('request_visual_inspection') &&
        /pause/i.test(snippet),
      `Tool ${toolName} must embed mandatory post-edit visual verification + user pause rule`
    );
  }

  // 3. create_water_reflection merges data-vm-role="reflection" directly onto the single clipped <g> (zero nested wrapper)
  const refl = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Hero_Cabin',
        outerSvg: `<g id="Hero_Cabin">
          <path d="M 400 320 L 640 320 L 640 500 L 400 500 Z" fill="#8C5A3C" />
          <path d="M 380 320 L 520 220 L 660 320 Z" fill="#3B4252" />
        </g>`,
        bbox: { x: 380, y: 220, width: 280, height: 280 },
      },
    ],
    waterlineY: 500,
    verticalScale: 0.6,
    opacity: 0.55,
    rippleSlices: 10,
    waveAmplitudePx: 6,
    fadeColor: '#1E4668',
    artboard: { width: 1200, height: 900 },
    idPrefix: 'Lake_CabinReflection',
  });

  assert.match(
    refl.svg,
    /^<g data-vm-role="reflection" clip-path="url\(#Lake_CabinReflection_waterline_clip\)">/,
    'create_water_reflection must merge data-vm-role="reflection" onto the single clipped <g>'
  );
  assert.ok(
    !refl.svg.includes('<g data-vm-role="reflection">\n<g clip-path='),
    'create_water_reflection must NOT emit nested <g data-vm-role="reflection"><g clip-path="..."> double wrappers'
  );

  // 4. Both top-level AND nested-under-parentId reflection layers produce 0 REDUNDANT_WRAPPER_OR_LOOSE_SHADOW warnings
  const fullSceneSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<defs>
${refl.defsSvg}
</defs>
<g id="BG_Sky"><path d="M 0 0 L 1200 0 L 1200 500 L 0 500 Z" fill="#D8E6F2" /></g>
<g id="BG_Lake">
  <path d="M 0 500 L 1200 500 L 1200 900 L 0 900 Z" fill="#1E4668" />
  <g id="Lake_CabinReflection" data-layer-role="backdrop">
${refl.svg}
  </g>
</g>
<g id="Hero_Cabin">
  <path d="M 400 320 L 640 320 L 640 500 L 400 500 Z" fill="#8C5A3C" />
  <path d="M 380 320 L 520 220 L 660 320 Z" fill="#3B4252" />
</g>
</svg>`;

  const audit = runStockAudit(fullSceneSvg, { width: 1200, height: 900 });
  const wrapperWarnings = audit.issues.filter((i) => i.code === 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW');
  assert.equal(
    wrapperWarnings.length,
    0,
    `Expected 0 REDUNDANT_WRAPPER_OR_LOOSE_SHADOW warnings on reflection layer, got: ${JSON.stringify(wrapperWarnings)}`
  );
  assert.equal(audit.status, 'PASS', `Expected PASS on clean scene with water reflection, got: ${JSON.stringify(audit.issues)}`);

  // 5. Generic non-reflection redundant single-child wrapper <g> STILL gets flagged
  const badWrapperSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<g id="BG_Sky"><path d="M 0 0 L 1200 0 L 1200 900 L 0 900 Z" fill="#D8E6F2" /></g>
<g id="Prop_Box">
  <g id="Useless_Wrapper">
    <path d="M 400 320 L 640 320 L 640 500 L 400 500 Z" fill="#8C5A3C" />
  </g>
</g>
</svg>`;
  const badAudit = runStockAudit(badWrapperSvg, { width: 1200, height: 900 });
  assert.ok(
    badAudit.issues.some((i) => i.code === 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW'),
    'Generic non-reflection single-child wrapper <g> must still trigger REDUNDANT_WRAPPER_OR_LOOSE_SHADOW'
  );
});

test('LIVE BUGFIXES: BLEND_MODE_ISOLATED_CONTEXT guardrail, clipPath-aware OUT_OF_BOUNDS in runStockAudit & runSeamAudit, and steeper quadratic water reflection fade curve (default opacity 0.38)', () => {
  // 1. BLEND_MODE_ISOLATED_CONTEXT: detects screen/multiply trapped inside ancestor <g> with clip-path, opacity < 1, mask, or isolation: isolate
  const isolatedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<defs>
  <clipPath id="wall_clip"><rect x="100" y="100" width="400" height="400" /></clipPath>
  <radialGradient id="lamp_glow_grad" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#FFE08A" />
    <stop offset="100%" stop-color="#000000" />
  </radialGradient>
  <linearGradient id="shadow_mul_grad" x1="0%" y1="0%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="#223344" />
    <stop offset="100%" stop-color="#FFFFFF" />
  </linearGradient>
</defs>
<g id="BG_Backdrop"><path d="M 0 0 L 1200 0 L 1200 900 L 0 900 Z" fill="#1E293B" /></g>
<g id="Hero_Lamp">
  <g id="Clipped_Wrapper" clip-path="url(#wall_clip)">
    <path id="Lamp_Glow_Screen" d="M 200 200 L 360 200 L 360 360 L 200 360 Z" fill="url(#lamp_glow_grad)" style="mix-blend-mode: screen" />
  </g>
</g>
<g id="Prop_Chair" style="isolation: isolate">
  <path id="Chair_Shadow_Multiply" d="M 600 500 L 760 500 L 760 600 L 600 600 Z" fill="url(#shadow_mul_grad)" style="mix-blend-mode: multiply" />
</g>
<g id="Prop_Table" opacity="0.85">
  <path id="Table_Glow_Screen" d="M 800 200 L 920 200 L 920 320 L 800 320 Z" fill="url(#lamp_glow_grad)" style="mix-blend-mode: screen" />
</g>
</svg>`;
  const isoAudit = runStockAudit(isolatedSvg, { width: 1200, height: 900 });
  const isoIssues = isoAudit.issues.filter((i) => i.code === 'BLEND_MODE_ISOLATED_CONTEXT');
  assert.equal(isoIssues.length, 3, `Expected 3 BLEND_MODE_ISOLATED_CONTEXT warnings (clip-path, isolation:isolate, opacity<1), got: ${JSON.stringify(isoIssues)}`);
  assert.ok(
    isoIssues[0].message.includes('clip-path') && /directly onto the blended element/i.test(isoIssues[0].message),
    'BLEND_MODE_ISOLATED_CONTEXT message must clearly explain the trap and remediation'
  );

  // Moving clip-path directly onto the blended element (NO ancestor isolation) passes cleanly with 0 BLEND_MODE_ISOLATED_CONTEXT warnings
  const safeDirectClipSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<defs>
  <clipPath id="wall_clip"><rect x="100" y="100" width="400" height="400" /></clipPath>
  <radialGradient id="lamp_glow_grad" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#FFE08A" />
    <stop offset="100%" stop-color="#000000" />
  </radialGradient>
</defs>
<g id="BG_Backdrop"><path d="M 0 0 L 1200 0 L 1200 900 L 0 900 Z" fill="#1E293B" /></g>
<g id="Hero_Lamp">
  <path id="Lamp_Glow_Screen" d="M 200 200 L 360 200 L 360 360 L 200 360 Z" fill="url(#lamp_glow_grad)" clip-path="url(#wall_clip)" style="mix-blend-mode: screen" />
</g>
</svg>`;
  const safeIsoAudit = runStockAudit(safeDirectClipSvg, { width: 1200, height: 900 });
  assert.equal(
    safeIsoAudit.issues.filter((i) => i.code === 'BLEND_MODE_ISOLATED_CONTEXT').length,
    0,
    'Blended element with clip-path directly on itself (no isolating ancestor <g>) must not trigger BLEND_MODE_ISOLATED_CONTEXT'
  );

  // 2. ClipPath-aware OUT_OF_BOUNDS in BOTH runStockAudit and runSeamAudit + exclusion of completely off-artboard reflected paths
  // Tall skyscraper reaching y=100..650 reflected below waterlineY=650 with verticalScale=0.8 on 1200x900 artboard -> raw reflection extends to y=1090 (> 900!),
  // while waterline_clip rect is clamped strictly to [0..1200, 650..900]. Also includes an upper spire sub-path whose reflected coords are completely > 900.
  const tallRefl = runCreateWaterReflection({
    sources: [
      {
        layerId: 'Hero_Tower',
        outerSvg: `<g id="Hero_Tower">
          <path d="M 480 400 L 620 400 L 620 650 L 480 650 Z" fill="#E8DCC8" />
          <path d="M 520 50 L 580 50 L 580 200 L 520 200 Z" fill="#D4C2A8" />
        </g>`,
        bbox: { x: 480, y: 50, width: 140, height: 600 },
      },
    ],
    waterlineY: 650,
    verticalScale: 0.8,
    rippleSlices: 10,
    waveAmplitudePx: 6,
    fadeColor: '#1B3E5E',
    artboard: { width: 1200, height: 900 },
    idPrefix: 'Water_TowerReflection',
  });

  assert.equal(tallRefl.artboardClamped, true, 'Tall tower reflection exceeding artboard.height must clamp clipPath and set artboardClamped=true');
  // The upper spire (src y=50..200 -> refl y=1010..1130) lies 100% below artH=900 and must be excluded cleanly
  const emittedReflPaths = tallRefl.svg.match(/<path\b/g) ?? [];
  assert.equal(emittedReflPaths.length, 1, 'Reflected path lying 100% below artboard bottom (y > 900) must be excluded');

  // Even when a non-backdrop clipped layer's raw unclipped bbox extends past artboard height (e.g. y=650..1090),
  // both runStockAudit AND runSeamAudit must intersect with the valid artboard-clamped <clipPath> and report ZERO OUT_OF_BOUNDS!
  const tallSceneSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<defs>
${tallRefl.defsSvg}
</defs>
<g id="BG_Sky"><path d="M 0 0 L 1200 0 L 1200 650 L 0 650 Z" fill="#DCE8F2" /></g>
<g id="BG_Water"><path d="M 0 650 L 1200 650 L 1200 900 L 0 900 Z" fill="#1B3E5E" /></g>
<g id="Water_TowerReflection">
${tallRefl.svg}
</g>
<g id="Hero_Tower">
  <path d="M 480 50 L 620 50 L 620 650 L 480 650 Z" fill="#E8DCC8" />
</g>
</svg>`;

  // Pass intentionally unclipped raw bbox (y=650, height=440 -> bottom=1090 > 900) simulating SVGElement.getBBox()!
  const rawBoxes: LayerBoundingBox[] = [
    { layerId: 'BG_Sky', name: 'BG_Sky', x: 0, y: 0, width: 1200, height: 650, outOfBounds: false },
    { layerId: 'BG_Water', name: 'BG_Water', x: 0, y: 650, width: 1200, height: 250, outOfBounds: false },
    { layerId: 'Water_TowerReflection', name: 'Water_TowerReflection', x: 474, y: 650, width: 152, height: 440, outOfBounds: true },
    { layerId: 'Hero_Tower', name: 'Hero_Tower', x: 480, y: 50, width: 140, height: 600, outOfBounds: false },
  ];
  const sceneLayers: VectorLayerMeta[] = [
    { id: 'BG_Sky', name: 'BG_Sky', parentId: null, isGroup: false, childIds: [], visible: true, locked: false, role: 'backdrop', elementCount: 1, colors: ['#DCE8F2'], transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 600, originY: 325 }, motion: { preset: 'none', enabled: false, intensity: 1, speed: 1, phaseOffset: 0, easing: 'sine' } },
    { id: 'BG_Water', name: 'BG_Water', parentId: null, isGroup: false, childIds: [], visible: true, locked: false, role: 'backdrop', elementCount: 1, colors: ['#1B3E5E'], transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 600, originY: 775 }, motion: { preset: 'none', enabled: false, intensity: 1, speed: 1, phaseOffset: 0, easing: 'sine' } },
    { id: 'Water_TowerReflection', name: 'Water_TowerReflection', parentId: null, isGroup: false, childIds: [], visible: true, locked: false, role: 'foreground', elementCount: 1, colors: ['#1B3E5E'], transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 550, originY: 775 }, motion: { preset: 'none', enabled: false, intensity: 1, speed: 1, phaseOffset: 0, easing: 'sine' } },
    { id: 'Hero_Tower', name: 'Hero_Tower', parentId: null, isGroup: false, childIds: [], visible: true, locked: false, role: 'foreground', elementCount: 1, colors: ['#E8DCC8'], transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 550, originY: 350 }, motion: { preset: 'none', enabled: false, intensity: 1, speed: 1, phaseOffset: 0, easing: 'sine' } },
  ];

  const spatial = computeSpatialDiagnostics(sceneLayers, rawBoxes, { width: 1200, height: 900 });
  const stockAuditClipped = runStockAudit(tallSceneSvg, { width: 1200, height: 900 }, rawBoxes, spatial);
  assert.equal(
    stockAuditClipped.issues.filter((i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY').length,
    0,
    `runStockAudit must intersect clipped reflection layer with waterline_clip and emit 0 OUT_OF_BOUNDS_GEOMETRY, got: ${JSON.stringify(stockAuditClipped.issues)}`
  );

  const seamAuditClipped = runSeamAudit(tallSceneSvg, { width: 1200, height: 900 }, sceneLayers, rawBoxes);
  assert.equal(
    seamAuditClipped.defects.filter((d) => d.type === 'OUT_OF_BOUNDS').length,
    0,
    `runSeamAudit must intersect clipped reflection layer with waterline_clip and emit 0 OUT_OF_BOUNDS, got: ${JSON.stringify(seamAuditClipped.defects)}`
  );

  // 3. Natural steeper quadratic vertical fade curve in opaqueBake: true mode (default opacity 0.38, fadeExponent 1.65)
  // Reflect pure white (#FFFFFF) bars near top (t ≈ 0.05) and lower-half (t ≈ 0.75) over pure black fadeColor (#000000)
  // so baked red channel / 255 equals exact effectiveOpacity!
  const fadeSrc = [
    {
      layerId: 'Hero_Bars',
      outerSvg: `<g id="Hero_Bars">
        <path d="M 100 470 L 200 470 L 200 490 L 100 490 Z" fill="#FFFFFF" />
        <path d="M 100 190 L 200 190 L 200 210 L 100 210 Z" fill="#FFFFFF" />
        <path d="M 100 100 L 200 100 L 200 110 L 100 110 Z" fill="#FFFFFF" />
      </g>`,
      bbox: { x: 100, y: 100, width: 100, height: 400 },
    },
  ];
  const defaultFadeRefl = runCreateWaterReflection({
    sources: fadeSrc,
    waterlineY: 500,
    verticalScale: 1.0,
    rippleSlices: 0,
    waveAmplitudePx: 0,
    fadeColor: '#000000',
    artboard: { width: 1200, height: 1000 },
    idPrefix: 'fade_default',
  });
  const fillsDefault = [...defaultFadeRefl.svg.matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)].map((m) =>
    parseInt(m[1].slice(1, 3), 16) / 255
  );
  assert.equal(fillsDefault.length, 3, 'Expected 3 reflected bar fills');
  // Bar 0 midY = 500 + (500 - 480) = 520 -> t = 20/400 = 0.05 -> 0.38 * (0.95)^1.65 ≈ 0.349
  // Bar 1 midY = 500 + (500 - 200) = 800 -> t = 300/400 = 0.75 -> 0.38 * (0.25)^1.65 ≈ 0.0386
  // Bar 2 midY = 500 + (500 - 105) = 895 -> t = 395/400 = 0.9875 -> 0.38 * (0.0125)^1.65 ≈ 0.0003
  assert.ok(
    Math.abs(fillsDefault[0] - 0.38 * Math.pow(0.95, 1.65)) < 0.02,
    `Top bar effective opacity should match default 0.38 * (1 - 0.05)^1.65 (~0.35), got ${fillsDefault[0]}`
  );
  assert.ok(
    Math.abs(fillsDefault[1] - 0.38 * Math.pow(0.25, 1.65)) < 0.02,
    `Lower-half bar effective opacity should dissolve steeply to ~0.04, got ${fillsDefault[1]}`
  );
  assert.ok(
    fillsDefault[2] < 0.015,
    `Bottom bar near t=1 must dissolve almost completely into fadeColor, got ${fillsDefault[2]}`
  );

  // Verify explicit opacity & fadeExponent overrides are honored
  const customFadeRefl = runCreateWaterReflection({
    sources: fadeSrc,
    waterlineY: 500,
    verticalScale: 1.0,
    opacity: 0.7,
    fadeExponent: 2.5,
    rippleSlices: 0,
    waveAmplitudePx: 0,
    fadeColor: '#000000',
    artboard: { width: 1200, height: 1000 },
    idPrefix: 'fade_custom',
  });
  const fillsCustom = [...customFadeRefl.svg.matchAll(/fill="(#[0-9A-Fa-f]{6})"/g)].map((m) =>
    parseInt(m[1].slice(1, 3), 16) / 255
  );
  assert.ok(
    Math.abs(fillsCustom[0] - 0.7 * Math.pow(0.95, 2.5)) < 0.02,
    `Explicit opacity=0.7 & fadeExponent=2.5 must be honored, got ${fillsCustom[0]}`
  );
});







