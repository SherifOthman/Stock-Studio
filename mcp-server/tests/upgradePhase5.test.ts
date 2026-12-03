import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { clipSvgLayerToArtboard } from '../src/geometryEngine.js';
import {
  getInspectionShotsDir,
  saveInspectionShotsToDisk,
} from '../src/inspectionManager.js';
import { registerStudioTools } from '../src/tools.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import {
  createBlankStudioSvg,
  extractLayers,
  reorderLayersSvgDetailed,
  upsertLayerSvg,
} from '../../src/core/document/svgEngine.js';
import type {
  CommandExecutionResult,
  DocumentTabSummary,
  StudioDocument,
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
      const r = (deg * Math.PI) / 180;
      const cos = Math.cos(r);
      const sin = Math.sin(r);
      return this.multiply(new SimpleDOMMatrix([cos, sin, -sin, cos, 0, 0]));
    }
  }
  (globalThis as unknown as { DOMMatrix: unknown }).DOMMatrix = SimpleDOMMatrix;
}

const TINY_JPEG_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

function makeDoc(
  id: string,
  name: string,
  width = 1000,
  height = 800,
  isPattern = false
): StudioDocument {
  const artboard = {
    preset: '16:9-4k' as const,
    width,
    height,
    backgroundColor: '#FFFFFF',
    backgroundMode: 'solid' as const,
  };
  return {
    id,
    name,
    artboard,
    svgString: createBlankStudioSvg(artboard, { isPattern }),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };
}

function createHeadlessWorkspace(initialDocs: StudioDocument[]) {
  const docs = new Map<string, StudioDocument>(initialDocs.map((d) => [d.id, d]));
  let activeId = initialDocs[0].id;
  let counter = initialDocs.length + 1;

  const toSummary = (d: StudioDocument): DocumentTabSummary => {
    const layers = extractLayers(d.svgString, d.motions, d.lockedLayers);
    const nonBackdropCount = layers.filter(
      (l) => l.id !== 'BG_Backdrop' && l.role !== 'backdrop'
    ).length;
    return {
      id: d.id,
      name: d.name,
      width: d.artboard.width,
      height: d.artboard.height,
      layerCount: nonBackdropCount,
      isEmpty: nonBackdropCount === 0,
      isActive: d.id === activeId,
      updatedAt: d.updatedAt,
    };
  };

  const bus = new StudioCommandBus({
    getDocument: (tabId?: string) => {
      const id = tabId && docs.has(tabId) ? tabId : activeId;
      const doc = docs.get(id);
      if (!doc) throw new Error(`Tab "${id}" not found`);
      return doc;
    },
    commitDocument: (next: StudioDocument, _recordHistory: boolean, tabId?: string) => {
      const id = tabId && docs.has(tabId) ? tabId : next.id;
      docs.set(id, next);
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
      captureSnapshotBase64: async () => TINY_JPEG_DATA_URL,
    },
    tabs: {
      createTab: (input) => {
        const id = `tab_${counter++}`;
        const doc = makeDoc(
          id,
          input?.name ?? `Untitled ${counter}`,
          input?.width ?? 1000,
          input?.height ?? 800,
          Boolean(input?.isPattern)
        );
        docs.set(id, doc);
        if (input?.activateInUi !== false) activeId = id;
        return toSummary(doc);
      },
      listTabs: () => Array.from(docs.values()).map(toSummary),
      switchTab: (tabId, opts) => {
        const doc = docs.get(tabId);
        if (!doc) throw new Error(`Tab "${tabId}" not found`);
        if (opts?.activateInUi !== false) activeId = tabId;
        return toSummary(doc);
      },
    },
  });

  return { bus, docs, getDoc: (id: string) => docs.get(id)! };
}

async function startMcpHarness(initialDocs: StudioDocument[]) {
  const workspace = createHeadlessWorkspace(initialDocs);
  const httpServer = http.createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const bridge = new StudioWebSocketBridge(addr.port);
  bridge.start(httpServer);

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as {
      kind?: string;
      requestId?: string;
      payload?: Record<string, unknown>;
    };
    if (msg.kind === 'ping') {
      ws.send(JSON.stringify({ kind: 'pong', requestId: msg.requestId }));
      return;
    }
    if (msg.kind === 'execute_command' && msg.requestId && msg.payload) {
      const result: CommandExecutionResult = await workspace.bus.execute(msg.payload, {
        source: 'bridge',
      });
      ws.send(
        JSON.stringify({
          kind: 'command_result',
          requestId: msg.requestId,
          result,
        })
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const mcpServer = new McpServer({ name: 'test-phase5', version: '1.0.0' });
  registerStudioTools(mcpServer, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const mcpClient = new Client({ name: 'phase5-client', version: '1.0.0' });
  await mcpClient.connect(clientTransport);

  const callTool = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; data?: T; error?: string }> => {
    const res = await mcpClient.callTool({ name, arguments: args });
    const textPart = (res.content as Array<{ type: string; text?: string }>).find(
      (c) => c.type === 'text'
    );
    assert.ok(textPart?.text, `Tool ${name} did not return text content`);
    const parsed = JSON.parse(textPart.text) as Record<string, unknown>;
    if (res.isError) {
      return { ok: false, error: String(parsed.error ?? textPart.text) };
    }
    return { ok: true, data: parsed as T };
  };

  const close = async () => {
    await mcpClient.close();
    await mcpServer.close();
    ws.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return { workspace, callTool, close };
}

// =========================================================================
// 1. reorder_layers backdrop-occlusion fix & slot preservation
// =========================================================================

test('Fix 1: reorderLayersSvgDetailed anchors omitted BG_Backdrop & role="backdrop" at index 0 and preserves non-backdrop slots', () => {
  const artboard = {
    preset: '16:9-4k' as const,
    width: 1000,
    height: 800,
    backgroundColor: '#FFFFFF',
    backgroundMode: 'solid' as const,
  };
  let svg = createBlankStudioSvg(artboard);
  svg = upsertLayerSvg(svg, { id: 'BG_Sky', innerSvg: '<rect x="0" y="0" width="1000" height="800" fill="#87CEEB" />' }).svgString;
  svg = upsertLayerSvg(svg, { id: 'Mid_Clouds', innerSvg: '<circle cx="300" cy="200" r="60" fill="#FFFFFF" />' }).svgString;
  svg = upsertLayerSvg(svg, { id: 'Hero_House', innerSvg: '<rect x="400" y="400" width="200" height="200" fill="#D97706" />' }).svgString;
  svg = upsertLayerSvg(svg, { id: 'FG_Frame', innerSvg: '<rect x="10" y="10" width="980" height="780" fill="none" stroke="#1E293B" stroke-width="4" />' }).svgString;

  // Omit BG_Backdrop, Mid_Clouds, and FG_Frame while swapping Hero_House and BG_Sky
  const res = reorderLayersSvgDetailed(svg, ['Hero_House', 'BG_Sky']);

  assert.deepEqual(res.omittedBackdropIds, ['BG_Backdrop']);
  assert.deepEqual(res.omittedLayerIds, ['BG_Backdrop', 'Mid_Clouds', 'FG_Frame']);
  assert.deepEqual(res.finalOrder, [
    'BG_Backdrop',
    'Hero_House',
    'Mid_Clouds',
    'BG_Sky',
    'FG_Frame',
  ]);

  const topLevelIds = extractLayers(res.svgString, {}, {})
    .filter((l) => !l.parentId)
    .map((l) => l.id);
  assert.equal(topLevelIds[0], 'BG_Backdrop', 'BG_Backdrop must stay strictly at bottom (index 0)');
  assert.deepEqual(topLevelIds, res.finalOrder);

  // Also verify custom data-vm-role="backdrop" layer stays anchored at index 0 even if previously moved
  let customSvg = upsertLayerSvg(svg, {
    id: 'Custom_Canvas_BG',
    role: 'backdrop',
    innerSvg: '<rect x="0" y="0" width="1000" height="800" fill="#0F172A" />',
  }).svgString;
  const res2 = reorderLayersSvgDetailed(customSvg, ['BG_Sky', 'Hero_House']);
  assert.deepEqual(res2.omittedBackdropIds, ['BG_Backdrop', 'Custom_Canvas_BG']);
  assert.equal(res2.finalOrder[0], 'BG_Backdrop');
  assert.equal(res2.finalOrder[1], 'Custom_Canvas_BG');
});

test('Fix 1 (bus): reorder_layers returns omittedLayerIds and actionable warning when BG_Backdrop is omitted', async () => {
  const doc = makeDoc('tab_reorder', 'Scene Reorder');
  const { bus, getDoc } = createHeadlessWorkspace([doc]);

  await bus.execute({
    type: 'batch_upsert_layers',
    layers: [
      { id: 'Sky', innerSvg: '<rect x="0" y="0" width="1000" height="800" fill="#38BDF8" />' },
      { id: 'Hero', innerSvg: '<circle cx="500" cy="400" r="120" fill="#F59E0B" />' },
    ],
  });

  const res = await bus.execute({
    type: 'reorder_layers',
    orderedLayerIds: ['Hero', 'Sky'],
  });
  assert.equal(res.ok, true);
  const data = res.data as {
    orderedLayerIds: string[];
    omittedLayerIds: string[];
    warning?: string;
  };
  assert.deepEqual(data.orderedLayerIds, ['BG_Backdrop', 'Hero', 'Sky']);
  assert.deepEqual(data.omittedLayerIds, ['BG_Backdrop']);
  assert.match(data.warning ?? '', /BG_Backdrop.*index 0/i);
  assert.match(data.warning ?? '', /delete_layer/i);

  const afterOrder = extractLayers(getDoc('tab_reorder').svgString, {}, {})
    .filter((l) => !l.parentId)
    .map((l) => l.id);
  assert.equal(afterOrder[0], 'BG_Backdrop');
});

// =========================================================================
// 2. outOfBoundsLayers guardrail & clip_layer_to_artboard tool
// =========================================================================

test('Fix 2 (engine): clipSvgLayerToArtboard trims closed shapes geometrically in boolean mode, removes off-canvas shapes, and clips open strokes cleanly', () => {
  const outerSvg = [
    '<g id="Hero_Bleed">',
    // Overflowing closed rect extending left (-120) and top (-80)
    '<rect id="r_bleed" x="-120" y="-80" width="320" height="280" fill="#2563EB" />',
    // Strictly inside bounds (must be preserved untouched)
    '<circle id="c_inside" cx="500" cy="400" r="90" fill="#10B981" />',
    // 100% off-artboard (must be deleted)
    '<rect id="r_outside" x="1200" y="900" width="100" height="100" fill="#EF4444" />',
    // Overflowing open stroke-only path (falls back to direct leaf clip-path without <g> wrapper)
    '<path id="p_stroke" d="M -50 400 L 1080 400" fill="none" stroke="#F59E0B" stroke-width="6" />',
    '</g>',
  ].join('');

  const boolRes = clipSvgLayerToArtboard({
    layerOuterSvg: outerSvg,
    artboard: { width: 1000, height: 800 },
    mode: 'boolean',
    clipIdPrefix: 'Hero_Bleed',
  });

  assert.equal(boolRes.changed, true);
  assert.equal(boolRes.modeUsed, 'boolean');
  assert.equal(boolRes.clippedShapeCount, 2); // r_bleed (boolean) + p_stroke (fallback clipPath)
  assert.equal(boolRes.removedShapeCount, 1); // r_outside deleted
  assert.equal(boolRes.preservedShapeCount, 1); // c_inside untouched
  assert.equal(boolRes.fallbackClipPathCount, 1); // p_stroke only
  assert.ok(!boolRes.innerSvg.includes('r_outside'), 'Fully off-canvas shape must be removed');
  assert.ok(boolRes.innerSvg.includes('<circle id="c_inside"'), 'In-bounds circle must stay untouched');
  assert.ok(boolRes.innerSvg.includes('id="r_bleed"'), 'Clipped rect preserves id and fill');
  assert.ok(!boolRes.innerSvg.includes('id="r_bleed" clip-path='), 'Closed filled rect must be boolean-trimmed, not clipPath-wrapped');
  assert.ok(boolRes.innerSvg.includes('id="p_stroke"') && boolRes.innerSvg.includes('clip-path="url(#Hero_Bleed_artboard_clip)"'));
  assert.ok((boolRes.defsSvg ?? '').includes('id="Hero_Bleed_artboard_clip"'));

  // Test clipPath mode directly on leaf elements without wrapper <g>
  const clipModeRes = clipSvgLayerToArtboard({
    layerOuterSvg: '<g id="Glow_Layer"><circle id="glow" cx="980" cy="400" r="150" fill="url(#g)" style="mix-blend-mode: screen" /></g>',
    artboard: { width: 1000, height: 800 },
    mode: 'clipPath',
    clipIdPrefix: 'Glow_Layer',
  });
  assert.equal(clipModeRes.changed, true);
  assert.equal(clipModeRes.clippedShapeCount, 1);
  assert.ok(!clipModeRes.innerSvg.includes('<g '), 'Must not create isolated wrapper <g> around blended glow');
  assert.ok(clipModeRes.innerSvg.includes('clip-path="url(#Glow_Layer_artboard_clip)"'));
});

test('Fix 2 (MCP E2E): upsert_layer & chunked batch_upsert_layers emit outOfBoundsLayers, clip_layer_to_artboard trims cleanly, and patterns skip non-destructively', async () => {
  const normalDoc = makeDoc('tab_scene', 'Mountain Scene', 1000, 800, false);
  const patternDoc = makeDoc('tab_pattern', 'Floral Seamless Pattern', 1000, 800, true);
  const { workspace, callTool, close } = await startMcpHarness([normalDoc, patternDoc]);

  try {
    // 1) upsert_layer overflowing artboard -> emits outOfBoundsLayers
    const upRes = await callTool<{
      layerId: string;
      outOfBoundsLayers?: Array<{
        layerId: string;
        overflow: { left: number; top: number; right: number; bottom: number };
      }>;
    }>('upsert_layer', {
      tabId: 'tab_scene',
      id: 'Hero_Mountain',
      innerSvg: '<rect x="-80" y="200" width="500" height="700" fill="#334155" />',
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.data?.outOfBoundsLayers?.length, 1);
    assert.equal(upRes.data?.outOfBoundsLayers?.[0].layerId, 'Hero_Mountain');
    assert.equal(upRes.data?.outOfBoundsLayers?.[0].overflow.left, 80);
    assert.equal(upRes.data?.outOfBoundsLayers?.[0].overflow.bottom, 100);

    // 2) Chunked batch_upsert_layers (>3 layers forces 2 chunks) aggregates outOfBoundsLayers across chunks
    const batchRes = await callTool<{
      chunksExecuted?: number;
      outOfBoundsLayers?: Array<{ layerId: string }>;
    }>('batch_upsert_layers', {
      tabId: 'tab_scene',
      layers: [
        { id: 'Safe_A', innerSvg: '<rect x="100" y="100" width="100" height="100" fill="#10B981" />' },
        { id: 'Safe_B', innerSvg: '<rect x="250" y="100" width="100" height="100" fill="#06B6D4" />' },
        { id: 'Safe_C', innerSvg: '<rect x="400" y="100" width="100" height="100" fill="#6366F1" />' },
        { id: 'Bleed_Right', innerSvg: '<rect x="920" y="100" width="220" height="200" fill="#F97316" />' },
      ],
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.data?.chunksExecuted, 2);
    assert.deepEqual(
      batchRes.data?.outOfBoundsLayers?.map((e) => e.layerId),
      ['Bleed_Right']
    );

    // 3) clip_layer_to_artboard without layerId trims ALL overflowing top-level non-backdrop layers
    const clipAllRes = await callTool<{
      clippedLayerCount: number;
      totalShapesClipped: number;
      processedLayers: Array<{ layerId: string; changed: boolean }>;
    }>('clip_layer_to_artboard', {
      tabId: 'tab_scene',
      mode: 'boolean',
    });
    assert.equal(clipAllRes.ok, true);
    assert.equal(clipAllRes.data?.clippedLayerCount, 2);
    assert.equal(clipAllRes.data?.totalShapesClipped, 2);

    // Verify Hero_Mountain is now strictly within [0, 1000] x [0, 800] (no outOfBoundsLayers on re-upsert)
    const afterMountain = await callTool<{ innerSvg: string }>('get_layer_svg', {
      tabId: 'tab_scene',
      layerId: 'Hero_Mountain',
    });
    assert.equal(afterMountain.ok, true);
    const recheck = await callTool<{ outOfBoundsLayers?: unknown[] }>('upsert_layer', {
      tabId: 'tab_scene',
      id: 'Hero_Mountain',
      innerSvg: afterMountain.data!.innerSvg,
    });
    assert.equal(recheck.ok, true);
    assert.equal(recheck.data?.outOfBoundsLayers, undefined, 'Trimmed Hero_Mountain must have zero outOfBoundsLayers');

    // 4) Pattern document: upsert_layer does NOT warn outOfBoundsLayers, and clip_layer_to_artboard skips cleanly
    const patUp = await callTool<{ outOfBoundsLayers?: unknown[] }>('upsert_layer', {
      tabId: 'tab_pattern',
      id: 'Motif_Edge',
      innerSvg: '<circle cx="0" cy="400" r="120" fill="#EC4899" />',
    });
    assert.equal(patUp.ok, true);
    assert.equal(patUp.data?.outOfBoundsLayers, undefined, 'Seamless pattern must not trigger outOfBoundsLayers');

    const patClip = await callTool<{ skipped?: boolean; isPattern?: boolean }>(
      'clip_layer_to_artboard',
      { tabId: 'tab_pattern' }
    );
    assert.equal(patClip.ok, true);
    assert.equal(patClip.data?.skipped, true);
    assert.equal(patClip.data?.isPattern, true);
    assert.ok(
      workspace.getDoc('tab_pattern').svgString.includes('cx="0"'),
      'Pattern geometry must remain untouched'
    );
  } finally {
    await close();
  }
});

// =========================================================================
// 3. request_visual_inspection multi-tab preservation (clearFolder & subfolder)
// =========================================================================

test('Fix 3 (unit): saveInspectionShotsToDisk preserves shots with clearFolder: false + filenamePrefix and isolates subfolder safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-phase5-shots-'));
  try {
    // 1) Save Tab A with default clearFolder (true)
    const first = saveInspectionShotsToDisk(
      [{ label: 'full_scene', dataUrl: TINY_JPEG_DATA_URL }],
      { overrideDir: tmpDir }
    );
    assert.deepEqual(first.files, ['01_full_scene.jpg']);

    // 2) Save Tab B with clearFolder: false + filenamePrefix -> preserves 01_full_scene.jpg
    const second = saveInspectionShotsToDisk(
      [{ label: 'full_scene', dataUrl: TINY_JPEG_DATA_URL }],
      { overrideDir: tmpDir, clearFolder: false, filenamePrefix: 'Hero Tab B' }
    );
    assert.deepEqual(second.files, ['Hero_Tab_B_01_full_scene.jpg']);
    const rootFiles = fs.readdirSync(tmpDir).sort();
    assert.deepEqual(rootFiles, ['01_full_scene.jpg', 'Hero_Tab_B_01_full_scene.jpg']);

    // 3) Save into isolated subfolder (even with traversal chars sanitized safely inside tmpDir)
    const sub = saveInspectionShotsToDisk(
      [{ label: 'rim_detail', dataUrl: TINY_JPEG_DATA_URL }],
      { overrideDir: tmpDir, subfolder: '../Tab 02 Vase' }
    );
    assert.ok(sub.folderPath.startsWith(path.resolve(tmpDir) + path.sep));
    assert.equal(sub.subfolder, 'Tab_02_Vase');
    assert.deepEqual(sub.files, ['01_rim_detail.jpg']);
    assert.equal(fs.existsSync(path.join(sub.folderPath, '01_rim_detail.jpg')), true);
    // Root files remain untouched when writing into subfolder
    assert.equal(fs.existsSync(path.join(tmpDir, '01_full_scene.jpg')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'Hero_Tab_B_01_full_scene.jpg')), true);

    // 4) Default clearFolder: true clears root files while preserving subdirectories
    const third = saveInspectionShotsToDisk(
      [{ label: 'fresh', dataUrl: TINY_JPEG_DATA_URL }],
      { overrideDir: tmpDir }
    );
    assert.deepEqual(third.files, ['01_fresh.jpg']);
    assert.equal(fs.existsSync(path.join(tmpDir, '01_full_scene.jpg')), false);
    assert.equal(fs.existsSync(path.join(sub.folderPath, '01_rim_detail.jpg')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 3 (MCP E2E): request_visual_inspection preserves multi-tab shots with clearFolder: false and supports subfolder', async () => {
  const tabA = makeDoc('tab_alpha', 'Desert Oasis', 1000, 800, false);
  const tabB = makeDoc('tab_beta', 'Nordic Cabin', 1000, 800, false);
  const { callTool, close } = await startMcpHarness([tabA, tabB]);
  const shotsRoot = getInspectionShotsDir();
  const createdFiles: string[] = [];
  const createdSubfolders: string[] = [];

  try {
    // Capture Tab A with clearFolder: false -> auto-prefixed with "Desert_Oasis_"
    const resA = await callTool<{
      files: string[];
      clearFolder: boolean;
      folderPath: string;
    }>('request_visual_inspection', {
      tabId: 'tab_alpha',
      clearFolder: false,
      shots: [{ label: 'full_scene', mode: 'full' }],
    });
    assert.equal(resA.ok, true);
    assert.equal(resA.data?.clearFolder, false);
    assert.deepEqual(resA.data?.files, ['Desert_Oasis_01_full_scene.jpg']);
    createdFiles.push(path.join(shotsRoot, 'Desert_Oasis_01_full_scene.jpg'));

    // Capture Tab B with clearFolder: false -> auto-prefixed with "Nordic_Cabin_", Tab A file stays intact!
    const resB = await callTool<{
      files: string[];
      clearFolder: boolean;
    }>('request_visual_inspection', {
      tabId: 'tab_beta',
      clearFolder: false,
      shots: [{ label: 'full_scene', mode: 'full' }],
    });
    assert.equal(resB.ok, true);
    assert.deepEqual(resB.data?.files, ['Nordic_Cabin_01_full_scene.jpg']);
    createdFiles.push(path.join(shotsRoot, 'Nordic_Cabin_01_full_scene.jpg'));

    assert.equal(
      fs.existsSync(path.join(shotsRoot, 'Desert_Oasis_01_full_scene.jpg')),
      true,
      'Tab A shot must remain on disk when Tab B uses clearFolder: false'
    );
    assert.equal(
      fs.existsSync(path.join(shotsRoot, 'Nordic_Cabin_01_full_scene.jpg')),
      true
    );

    // Capture into a dedicated subfolder
    const resSub = await callTool<{
      subfolder?: string;
      folder: string;
      folderPath: string;
      files: string[];
    }>('request_visual_inspection', {
      tabId: 'tab_beta',
      subfolder: 'Phase5_Test_Subfolder',
      shots: [{ label: 'cabin_roof', mode: 'full' }],
    });
    assert.equal(resSub.ok, true);
    assert.equal(resSub.data?.subfolder, 'Phase5_Test_Subfolder');
    assert.equal(resSub.data?.folder, 'inspection-shots/Phase5_Test_Subfolder/');
    assert.deepEqual(resSub.data?.files, ['01_cabin_roof.jpg']);
    createdSubfolders.push(resSub.data!.folderPath);
    assert.equal(fs.existsSync(path.join(resSub.data!.folderPath, '01_cabin_roof.jpg')), true);
  } finally {
    await close();
    for (const f of createdFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        // Ignore cleanup errors
      }
    }
    for (const dir of createdSubfolders) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
});
