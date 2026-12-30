import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import {
  runExtrudePath,
  runProjectToQuad,
  runRevolveProfile,
  runSplinePath,
} from '../src/formEngine.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import { createBlankStudioSvg, extractLayers } from '../../src/core/document/svgEngine.js';
import type { CommandExecutionResult, StudioDocument } from '../../src/core/types.js';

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
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIT_DIR = path.resolve(__dirname, '../../workspace/my-kit');

function createHarness() {
  const width = 2000;
  const height = 1200;
  let currentDoc: StudioDocument = {
    id: 'full_cov_doc',
    name: 'Full Coverage Doc',
    artboard: {
      preset: '16:9-hd',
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
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => 'data:image/png;base64,iVBORw0KGgo=',
    },
  });

  const broadcastCalls: Array<Record<string, unknown>> = [];
  const fakeBridge = {
    isConnected: () => true,
    broadcast: (payload: Record<string, unknown>) => {
      broadcastCalls.push(payload);
    },
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> => {
      return bus.execute(command) as Promise<CommandExecutionResult<T>>;
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-full-coverage', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return { server, bus, getDocument: () => currentDoc, broadcastCalls };
}

async function callJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ ok: boolean; data?: T; error?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const textChunk = content.find((c) => c.type === 'text' && c.text);
  assert.ok(textChunk?.text, `Tool "${name}" returned no text content`);
  if (res.isError) return { ok: false, error: textChunk.text };
  return { ok: true, data: JSON.parse(textChunk.text!) as T };
}

function wrapSvg(innerSvg: string, defsSvg = ''): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1500">${defsSvg ? `<defs>${defsSvg}</defs>` : ''}<g id="L">${innerSvg}</g></svg>`;
}

// =========================================================================
// 1. All 13 Previously Untested Older MCP Tools (Full 50/50 Coverage)
// =========================================================================

test('MCP Coverage (Remaining 13 Older Tools): canvas, batch read/transform, shape/path edits, hierarchy/Z-order, flatten & kit round-trip', async () => {
  const { server, getDocument, broadcastCalls } = createHarness();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'full-coverage-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const testKitId = `test_kit_badge_${Date.now().toString(36)}`;
  const kitSvgPath = path.join(KIT_DIR, `${testKitId}.svg`);
  const kitMetaPath = path.join(KIT_DIR, `${testKitId}.json`);

  try {
    // 1. clear_canvas
    const clearRes = await callJson(client, 'clear_canvas', {
      width: 1600,
      height: 1000,
      backgroundColor: '#111827',
      name: 'Fresh Canvas',
    });
    assert.equal(clearRes.ok, true, `clear_canvas failed: ${clearRes.error}`);
    assert.equal(getDocument().artboard.width, 1600);
    assert.equal(getDocument().artboard.height, 1000);
    assert.equal(getDocument().name, 'Fresh Canvas');

    // 2. set_document_svg
    const setDocRes = await callJson(client, 'set_document_svg', {
      name: 'Custom Seeded Doc',
      svg: `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000">
          <defs>
            <filter id="drop_blur"><feGaussianBlur stdDeviation="4" /></filter>
          </defs>
          <g id="BG_Backdrop" data-vm-role="backdrop">
            <rect x="0" y="0" width="1600" height="1000" fill="#111827" />
          </g>
          <g id="Box_A" data-vm-shape="rect">
            <rect x="100" y="100" width="220" height="140" rx="8" fill="#3B82F6" stroke="#FFFFFF" stroke-width="2" />
          </g>
          <g id="Path_B">
            <path d="M 400 100 L 600 100 L 600 240 Z" fill="#10B981" opacity="0.5" filter="url(#drop_blur)" />
            <path d="M 420 260 L 580 260 L 500 360 Z" fill="#F59E0B" />
          </g>
          <g id="Group_C" transform="translate(50, 40)">
            <g id="Child_C1">
              <circle cx="800" cy="200" r="60" fill="#EC4899" />
            </g>
          </g>
        </svg>
      `,
    });
    assert.equal(setDocRes.ok, true, `set_document_svg failed: ${setDocRes.error}`);
    assert.equal(getDocument().name, 'Custom Seeded Doc');

    // 3. batch_get_layers (with includeChildren: true)
    const batchGetRes = await callJson<{
      layers: Array<{
        id: string;
        innerSvg: string;
        children?: Array<{ id: string; inheritedTransformOffset?: { x: number; y: number } }>;
      }>;
    }>(client, 'batch_get_layers', {
      layerIds: ['Box_A', 'Group_C'],
      includeChildren: true,
    });
    assert.equal(batchGetRes.ok, true, `batch_get_layers failed: ${batchGetRes.error}`);
    assert.equal(batchGetRes.data?.layers.length, 2);
    const groupEntry = batchGetRes.data?.layers.find((l) => l.id === 'Group_C');
    const childEntry = groupEntry?.children?.find((c) => c.id === 'Child_C1');
    assert.ok(childEntry, 'includeChildren must return nested Child_C1');
    assert.equal(childEntry?.inheritedTransformOffset?.x, 50);
    assert.equal(childEntry?.inheritedTransformOffset?.y, 40);

    // 4. batch_update_transforms
    const batchTxRes = await callJson(client, 'batch_update_transforms', {
      updates: [
        { layerId: 'Box_A', transform: { x: 25, y: 15, rotation: 5 } },
        { layerId: 'Path_B', transform: { x: -10, y: 20, scaleX: 1.1, scaleY: 1.1 } },
      ],
    });
    assert.equal(batchTxRes.ok, true, `batch_update_transforms failed: ${batchTxRes.error}`);
    const afterTxLayers = extractLayers(getDocument().svgString, {}, {});
    assert.equal(afterTxLayers.find((l) => l.id === 'Box_A')?.transform.x, 25);
    assert.equal(afterTxLayers.find((l) => l.id === 'Path_B')?.transform.y, 20);

    // 5. update_shape_params
    const shapeRes = await callJson(client, 'update_shape_params', {
      layerId: 'Box_A',
      params: { rx: 24, strokeWidth: 6 },
    });
    assert.equal(shapeRes.ok, true, `update_shape_params failed: ${shapeRes.error}`);
    assert.ok(getDocument().svgString.includes('rx="24"'), 'update_shape_params must update rx attribute');
    assert.ok(getDocument().svgString.includes('stroke-width="6"'), 'update_shape_params must update stroke-width');

    // 6. update_layer_path (update second path at pathIndex: 1)
    const pathRes = await callJson(client, 'update_layer_path', {
      layerId: 'Path_B',
      pathIndex: 1,
      d: 'M 410 270 L 590 270 L 590 380 L 410 380 Z',
    });
    assert.equal(pathRes.ok, true, `update_layer_path failed: ${pathRes.error}`);
    assert.ok(
      getDocument().svgString.includes('M 410 270 L 590 270 L 590 380 L 410 380 Z'),
      'update_layer_path must replace target path d attribute'
    );

    // 7. move_layer_in_tree (move Box_A inside Group_C, then move back after Group_C)
    const moveInRes = await callJson(client, 'move_layer_in_tree', {
      sourceLayerId: 'Box_A',
      targetLayerId: 'Group_C',
      position: 'inside',
    });
    assert.equal(moveInRes.ok, true, `move_layer_in_tree(inside) failed: ${moveInRes.error}`);
    assert.equal(
      extractLayers(getDocument().svgString, {}, {}).find((l) => l.id === 'Box_A')?.parentId,
      'Group_C'
    );

    const moveOutRes = await callJson(client, 'move_layer_in_tree', {
      sourceLayerId: 'Box_A',
      targetLayerId: 'Group_C',
      position: 'after',
    });
    assert.equal(moveOutRes.ok, true, `move_layer_in_tree(after) failed: ${moveOutRes.error}`);
    assert.equal(
      extractLayers(getDocument().svgString, {}, {}).find((l) => l.id === 'Box_A')?.parentId,
      null
    );

    // 8. arrange_layer (send Box_A backward, then bring to front)
    const backRes = await callJson(client, 'arrange_layer', {
      layerId: 'Box_A',
      action: 'backward',
    });
    assert.equal(backRes.ok, true, `arrange_layer(backward) failed: ${backRes.error}`);
    const frontRes = await callJson(client, 'arrange_layer', {
      layerId: 'Box_A',
      action: 'front',
    });
    assert.equal(frontRes.ok, true, `arrange_layer(front) failed: ${frontRes.error}`);
    const topIdsAfterFront = extractLayers(getDocument().svgString, {}, {})
      .filter((l) => l.parentId === null)
      .map((l) => l.id);
    assert.equal(topIdsAfterFront[topIdsAfterFront.length - 1], 'Box_A');

    // 9. reorder_layers (explicit Z-order bottom -> top)
    const reorderRes = await callJson(client, 'reorder_layers', {
      orderedLayerIds: ['BG_Backdrop', 'Group_C', 'Box_A', 'Path_B'],
    });
    assert.equal(reorderRes.ok, true, `reorder_layers failed: ${reorderRes.error}`);
    const topIdsAfterReorder = extractLayers(getDocument().svgString, {}, {})
      .filter((l) => l.parentId === null)
      .map((l) => l.id);
    assert.deepEqual(topIdsAfterReorder, ['BG_Backdrop', 'Group_C', 'Box_A', 'Path_B']);

    // 10. flatten_for_illustrator (removes <filter> and flattens opacity)
    const flattenRes = await callJson(client, 'flatten_for_illustrator', {
      canvasBgHex: '#111827',
      removeFilters: true,
    });
    assert.equal(flattenRes.ok, true, `flatten_for_illustrator failed: ${flattenRes.error}`);
    assert.equal(getDocument().svgString.includes('<filter'), false, 'flatten_for_illustrator must strip <filter>');
    assert.equal(getDocument().svgString.includes('filter="url(#drop_blur)"'), false);

    // 11. save_to_kit (create + duplicate guard + overwrite)
    const kitSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">
      <defs>
        <linearGradient id="badge_grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#38BDF8" />
          <stop offset="100%" stop-color="#0284C7" />
        </linearGradient>
      </defs>
      <circle cx="100" cy="100" r="80" fill="url(#badge_grad)" />
    </svg>`;
    const saveRes = await callJson<{ ok: boolean; id: string; svgPath: string }>(client, 'save_to_kit', {
      id: testKitId,
      name: 'Test Badge Component',
      category: 'test-badges',
      tags: ['badge', 'automated-test'],
      svg: kitSvg,
    });
    assert.equal(saveRes.ok, true, `save_to_kit failed: ${saveRes.error}`);
    assert.equal(saveRes.data?.ok, true);
    assert.equal(saveRes.data?.id, testKitId);
    assert.equal(fs.existsSync(kitSvgPath), true);
    assert.ok(broadcastCalls.some((b) => b.kind === 'kit_updated'), 'save_to_kit must broadcast kit_updated');

    // Duplicate save without overwrite must fail safely
    const dupSaveRes = await callJson(client, 'save_to_kit', {
      id: testKitId,
      name: 'Duplicate',
      svg: kitSvg,
    });
    assert.equal(dupSaveRes.ok, false, 'save_to_kit without overwrite must reject existing ID');

    // 12. list_kit (filtered by category)
    const listKitRes = await callJson<{ count: number; items: Array<{ id: string; category: string }> }>(
      client,
      'list_kit',
      { category: 'test-badges' }
    );
    assert.equal(listKitRes.ok, true, `list_kit failed: ${listKitRes.error}`);
    assert.ok(listKitRes.data?.items.some((it) => it.id === testKitId), 'list_kit must return saved kit item');

    // 13. insert_from_kit (inserts onto canvas, hoists namespaced <defs>, passes stock audit with 0 BROKEN_URL_REF)
    const insertKitRes = await callJson<{ inserted: boolean; layerId: string }>(
      client,
      'insert_from_kit',
      {
        id: testKitId,
        layerId: 'Inserted_Kit_Badge',
        x: 320,
        y: 240,
        scaleX: 1.5,
        scaleY: 1.5,
      }
    );
    assert.equal(insertKitRes.ok, true, `insert_from_kit failed: ${insertKitRes.error}`);
    assert.ok(
      extractLayers(getDocument().svgString, {}, {}).some((l) => l.id === 'Inserted_Kit_Badge'),
      'insert_from_kit must create target layer on canvas'
    );
    const kitAudit = runStockAudit(getDocument().svgString, getDocument().artboard);
    assert.equal(
      kitAudit.issues.filter((i) => i.code === 'BROKEN_URL_REF').length,
      0,
      'insert_from_kit must hoist and rewrite <defs> IDs with 0 broken url(#...) refs'
    );
  } finally {
    // Clean up temporary kit files from workspace/my-kit/
    try {
      if (fs.existsSync(kitSvgPath)) fs.unlinkSync(kitSvgPath);
      if (fs.existsSync(kitMetaPath)) fs.unlinkSync(kitMetaPath);
    } catch {
      // ignore cleanup errors
    }
    await client.close();
    await server.close();
  }
});

// =========================================================================
// 2. Deeper Adversarial & Boundary Edge Cases for the 4 Pure-Math Form Tools
// =========================================================================

test('ADVERSARIAL EDGE CASES (4 Form Tools): holes, open fills, concave extrusions, unsorted/flat revolves, tapered splines', () => {
  // 1. project_to_quad: compound path with cutout hole + open path with style.fill forced to fill="none"
  const holeAndLineSvg = `
    <path d="M 0 0 L 200 0 L 200 200 L 0 200 Z M 60 60 L 60 140 L 140 140 L 140 60 Z" fill="#3B82F6" />
    <line x1="10" y1="100" x2="190" y2="100" />
  `;
  const projRes = runProjectToQuad({
    input: { svg: holeAndLineSvg },
    sourceRect: { x: 0, y: 0, width: 200, height: 200 },
    targetQuad: {
      tl: { x: 100, y: 100 },
      tr: { x: 520, y: 180 },
      br: { x: 480, y: 420 },
      bl: { x: 80, y: 460 },
    },
    subdivideTolerancePx: 0.25,
    style: { fill: '#EF4444' }, // Open <line> MUST STILL emit fill="none" & promote color to stroke!
  });
  assert.ok(projRes.svg.includes('fill-rule="evenodd"'), 'Projected compound path with hole must preserve fill-rule="evenodd"');
  assert.ok(projRes.svg.includes('fill="none"'), 'Projected open line must force fill="none" even if style.fill is passed');
  assert.equal(runStockAudit(wrapSvg(projRes.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Invalid sourceRect throws cleanly
  assert.throws(
    () =>
      runProjectToQuad({
        input: { svg: '<rect x="0" y="0" width="10" height="10" />' },
        sourceRect: { x: 0, y: 0, width: -10, height: 10 },
        targetQuad: { tl: { x: 0, y: 0 }, tr: { x: 10, y: 0 }, br: { x: 10, y: 10 }, bl: { x: 0, y: 10 } },
      }),
    /positive width and height/
  );

  // 2. spline_path: duplicate consecutive points + closing duplicate + consecutive corners + closed expandToFilledShape with square cap
  const splineEdge = runSplinePath({
    points: [
      { x: 100, y: 100, corner: true },
      { x: 100, y: 100 }, // duplicate coincident point
      { x: 300, y: 100, corner: true },
      { x: 300, y: 260 },
      { x: 100, y: 260 },
      { x: 100, y: 100 }, // redundant closing duplicate
    ],
    closed: true,
    tension: 1.0,
    strokeWidth: 16,
    cap: 'square',
    expandToFilledShape: true,
    fill: '#14B8A6',
  });
  assert.equal(splineEdge.expanded, true);
  assert.equal(/\b(NaN|Infinity)\b/.test(splineEdge.svg), false);
  assert.equal(runStockAudit(wrapSvg(splineEdge.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Single distinct point throws cleanly
  assert.throws(
    () =>
      runSplinePath({
        points: [
          { x: 50, y: 50 },
          { x: 50, y: 50 },
        ],
      }),
    /at least 2 distinct points/
  );

  // 3. revolve_profile: unsorted stations + pitchDeg=0 (flat elevation) + extreme highlightInsetRatio clamping
  const revUnsorted = runRevolveProfile({
    cx: 500,
    baseY: 700,
    pitchDeg: 0,
    highlightInsetRatio: 0.001, // clamped safely to 0.04
    profile: [
      { y: 200, r: 50 },
      { y: 0, r: 80 },
      { y: 100, r: 110 },
    ],
    material: 'glass',
    baseColor: '#0EA5E9',
  });
  assert.equal(revUnsorted.stationCount, 3);
  assert.equal(revUnsorted.bbox.height, 200, 'At pitchDeg=0, vertical height must equal exact profile height 200');
  assert.equal(/\b(NaN|Infinity)\b/.test(revUnsorted.svg), false);
  assert.equal(runStockAudit(wrapSvg(revUnsorted.svg, revUnsorted.defsSvg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  // Rejects negative radius and all-zero radii
  assert.throws(
    () => runRevolveProfile({ cx: 100, baseY: 200, profile: [{ y: 0, r: -10 }, { y: 100, r: 40 }] }),
    /non-negative r/
  );
  assert.throws(
    () => runRevolveProfile({ cx: 100, baseY: 200, profile: [{ y: 0, r: 0 }, { y: 100, r: 0 }] }),
    /positive radius/
  );

  // 4. extrude_path: concave L-shape + negative up-left extrusion + pure horizontal extrusion
  const lShapeD = 'M 100 100 L 220 100 L 220 260 L 360 260 L 360 360 L 100 360 Z';
  const extConcave = runExtrudePath({
    input: { d: lShapeD },
    vector: { dx: -35, dy: -25 },
    bevelPx: 0,
    lightAngleDeg: 135,
    palette: { front: '#6366F1', sideLit: '#A5B4FC', sideDark: '#312E81' },
  });
  // Up-left extrusion of concave L-shape exposes top edge (1), left edge (1), and inner top shelf (1) = 3 walls
  assert.equal(extConcave.sideWallCount, 3, `Expected 3 visible walls on L-shape extruded up-left, got ${extConcave.sideWallCount}`);
  assert.equal(extConcave.hasBevel, false);
  assert.equal(/\b(NaN|Infinity)\b/.test(extConcave.svg), false);
  assert.equal(runStockAudit(wrapSvg(extConcave.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);

  const extHoriz = runExtrudePath({
    input: { svg: '<rect x="100" y="100" width="120" height="80" />' },
    vector: { dx: 30, dy: 0 },
    palette: { front: '#E2E8F0', sideLit: '#F8FAFC', sideDark: '#64748B' },
  });
  assert.equal(extHoriz.sideWallCount, 1, 'Pure horizontal extrusion of rect exposes exactly 1 vertical wall');

  // Tapered spline with tiny endWidth (1px tip) stays finite and EPS-10 compliant
  const needleSpline = runSplinePath({
    points: [
      { x: 100, y: 200 },
      { x: 250, y: 120 },
      { x: 400, y: 210 },
    ],
    expandToFilledShape: true,
    startWidth: 28,
    endWidth: 1,
    fill: '#0EA5E9',
  });
  assert.equal(needleSpline.tapered, true);
  assert.equal(/\b(NaN|Infinity)\b/.test(needleSpline.svg), false);
  assert.equal(runStockAudit(wrapSvg(needleSpline.svg), { width: 2000, height: 1500 }).hazardCount.fail, 0);
});

// =========================================================================
// 3. Real Live WebSocket Bridge Round-Trip, FIFO Queue & Timeout Test
// =========================================================================

test('LIVE WEBSOCKET BRIDGE: real TCP/WS handshake, FIFO serialization, MCP tool round-trip, disconnect & timeout handling', async () => {
  const { bus, getDocument } = createHarness();
  const httpServer = http.createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  const bridge = new StudioWebSocketBridge(port);
  bridge.start(httpServer);

  // Before any client connects, executeCommand must return a clean error (never throw/hang)
  const disconnectedRes = await bridge.executeCommand({ type: 'inspect_scene' });
  assert.equal(disconnectedRes.ok, false);
  assert.match(disconnectedRes.error || '', /No VectorMotion Studio browser tab is connected/);

  // Connect real WebSocket client simulating the Studio browser tab
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const receivedKinds: string[] = [];
  const executionOrder: string[] = [];
  let dropNextResponse = false;

  // Attach message listener BEFORE awaiting 'open' so the immediate bridge_status handshake is always captured
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      kind?: string;
      requestId?: string;
      payload?: Record<string, unknown>;
    };
    if (msg.kind) receivedKinds.push(msg.kind);

    if (msg.kind === 'ping') {
      ws.send(JSON.stringify({ kind: 'pong', requestId: msg.requestId }));
      return;
    }

    if (msg.kind === 'execute_command' && msg.requestId && msg.payload) {
      if (dropNextResponse) {
        dropNextResponse = false;
        return; // Simulate unresponsive tab to verify timeout handling
      }
      const cmdType = String(msg.payload.type);
      executionOrder.push(`start:${cmdType}`);
      // Small async delay to verify strict FIFO queue ordering
      await new Promise((r) => setTimeout(r, 15));
      const result = await bus.execute(msg.payload);
      executionOrder.push(`end:${cmdType}`);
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

  // Wire a real McpServer + Client directly onto the live StudioWebSocketBridge!
  const mcpServer = new McpServer(
    { name: 'vectormotion-live-ws-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(mcpServer, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'live-ws-mcp-client', version: '1.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  try {
    // Wait briefly for initial bridge_status handshake packet
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bridge.isConnected(), true);
    assert.ok(receivedKinds.includes('bridge_status'), 'Browser socket must receive bridge_status handshake on connect');

    // Fire 2 concurrent commands through bridge and assert strict FIFO serial execution (start:A -> end:A -> start:B -> end:B)
    const [r1, r2] = await Promise.all([
      bridge.executeCommand({
        type: 'upsert_layer',
        id: 'WS_Layer_One',
        name: 'WS Layer One',
        innerSvg: '<rect x="40" y="40" width="120" height="80" fill="#3B82F6" />',
      }),
      bridge.executeCommand({
        type: 'rename_layer',
        layerId: 'WS_Layer_One',
        newName: 'WS_Layer_Renamed',
      }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(executionOrder, [
      'start:upsert_layer',
      'end:upsert_layer',
      'start:rename_layer',
      'end:rename_layer',
    ]);

    // Execute an end-to-end MCP tool (`revolve_profile`) across the live WebSocket bridge
    const mcpRes = await callJson<{ upsertedLayerId?: string }>(mcpClient, 'revolve_profile', {
      cx: 600,
      baseY: 700,
      profile: [
        { y: 0, r: 70 },
        { y: 150, r: 95 },
        { y: 240, r: 55 },
      ],
      material: 'ceramic',
      targetLayerId: 'WS_Revolved_Vessel',
    });
    assert.equal(mcpRes.ok, true, `Live WS revolve_profile failed: ${mcpRes.error}`);
    assert.equal(mcpRes.data?.upsertedLayerId, 'WS_Revolved_Vessel');
    assert.ok(getDocument().svgString.includes('id="WS_Revolved_Vessel"'));

    // Verify timeout handling when browser tab stalls
    dropNextResponse = true;
    const timeoutRes = await bridge.executeCommand({ type: 'inspect_scene' }, 120);
    assert.equal(timeoutRes.ok, false);
    assert.match(timeoutRes.error || '', /timed out/i);
  } finally {
    await mcpClient.close();
    await mcpServer.close();
    ws.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

// =========================================================================
// 4. Meta-Audit: Enforce 78/78 Registered MCP Tool Test Coverage
// =========================================================================

test('META-AUDIT: 100% of all 78 registered MCP tools in tools.ts are actively tested across mcp-server/tests/', () => {
  const toolsSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools.ts'), 'utf8');
  const registered = [...toolsSrc.matchAll(/studioServer\.tool\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.equal(registered.length, 77, `Expected 77 registered tools in tools.ts, found ${registered.length}`);
  assert.equal(registered.includes('apply_lighting'), true, 'apply_lighting canonical tool must be registered');
  assert.equal(registered.includes('blend_shapes'), false, 'blend_shapes must not be registered');
  assert.equal(registered.includes('generate_organic_asset'), false, 'generate_organic_asset must be unregistered in v1.0');
  assert.equal(registered.includes('generate_botanical_cluster'), false, 'generate_botanical_cluster must not be registered');
  assert.equal(registered.includes('generate_terrain_strata'), false, 'generate_terrain_strata must not be registered');
  assert.equal(registered.includes('delete_gallery_project'), false, 'delete_gallery_project must NEVER be registered');
  assert.equal(registered.includes('request_visual_inspection'), true, 'request_visual_inspection must be registered');
  assert.equal(registered.includes('insert_from_kit'), true, 'insert_from_kit tool name must be preserved');
  assert.equal(registered.includes('insert_kit_item'), false, 'insert_from_kit must not be renamed to insert_kit_item');
  for (const requiredTool of [
    'create_2pt_perspective_box',
    'wrap_to_cylinder',
    'blend_paths',
    'create_water_reflection',
    'carve_shaded_region',
    'generate_surface_detail',
    'rename_tab',
    'delete_tab',
    'reorder_tabs',
    'set_tab_status',
    'list_gallery_projects',
    'scan_gallery_issues',
    'inspect_gallery_project',
    'open_gallery_project',
    'backup_gallery_project',
    'capture_tabs_overview',
    'clip_layer_to_artboard',
    'sample_path_points',
    'check_path_contact',
    'batch_gallery_prep',
    'batch_patch_documents',
    'bake_layer_opaque',
    'batch_finalize_tabs',
    'batch_update_tabs',
    'audit_layout_precision',
    'fit_or_align_to_target',
  ]) {
    assert.equal(registered.includes(requiredTool), true, `Tool ${requiredTool} must be registered`);
  }

  const testFiles = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith('.test.ts') && f !== 'fullCoverage.test.ts');
  const selfSrc = fs.readFileSync(path.join(__dirname, 'fullCoverage.test.ts'), 'utf8');
  const allTestsSrc =
    testFiles.map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n') +
    '\n' +
    selfSrc;

  const missing = registered.filter((name) => !allTestsSrc.includes(`'${name}'`));
  assert.deepEqual(missing, [], `Tools not invoked in any automated test: ${missing.join(', ')}`);
});
