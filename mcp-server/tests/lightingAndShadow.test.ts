import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { STUDIO_MCP_INSTRUCTIONS } from '../src/instructions.js';
import { registerStudioTools } from '../src/tools.js';
import {
  bakeReceiversAtomically,
  bakeReceiverWithEffects,
  extractPreservedEffectState,
} from '../src/lightingEngine.js';
import { ColorCompositingError } from '../src/colorCompositingEngine.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const g = globalThis as unknown as Record<string, unknown>;
if (!g.DOMParser) g.DOMParser = dom.window.DOMParser;
if (!g.XMLSerializer) g.XMLSerializer = dom.window.XMLSerializer;

function createMockBridge(initialLayers: Record<string, { innerSvg: string; defsSvg?: string; bbox?: { x: number; y: number; width: number; height: number } }>) {
  const layers = new Map(Object.entries(initialLayers));
  let defsSvg = Object.values(initialLayers)
    .map((l) => l.defsSvg ?? '')
    .filter(Boolean)
    .join('\n');
  let upsertCallCount = 0;

  return {
    get layers() {
      return layers;
    },
    get defsSvg() {
      return defsSvg;
    },
    get upsertCallCount() {
      return upsertCallCount;
    },
    getActiveTabId: () => 'tab_qa',
    broadcast: () => {},
    runSerializedForTab: <T>(_tabId: string | undefined, fn: () => Promise<T>) => fn(),
    executeCommand: async (cmd: Record<string, unknown>) => {
      const type = String(cmd.type);
      if (type === 'list_document_tabs') {
        return { ok: true, data: { tabs: [{ id: 'tab_qa', name: 'QA', width: 1200, height: 720, active: true }] } };
      }
      if (type === 'get_layer_svg') {
        const id = String(cmd.layerId);
        const found = layers.get(id);
        if (!found) return { ok: false, error: `Layer "${id}" not found` };
        return {
          ok: true,
          data: {
            id,
            innerSvg: found.innerSvg,
            outerSvg: `<g id="${id}">${found.innerSvg}</g>`,
            referencedDefsSvg: found.defsSvg ?? defsSvg,
            boundingBox: found.bbox ?? { x: 0, y: 0, width: 1200, height: 720 },
          },
        };
      }
      if (type === 'upsert_layer') {
        upsertCallCount++;
        layers.set(String(cmd.id), { innerSvg: String(cmd.innerSvg), defsSvg: String(cmd.defsSvg ?? '') });
        return { ok: true, data: {} };
      }
      if (type === 'move_layer_in_tree') return { ok: true, data: {} };
      if (type === 'batch_upsert_layers') {
        upsertCallCount++;
        const incomingDefs = typeof cmd.defsSvg === 'string' ? cmd.defsSvg : '';
        if (incomingDefs) defsSvg = incomingDefs;
        for (const item of (cmd.layers as Array<{ id: string; innerSvg: string }>) ?? []) {
          const prev = layers.get(item.id);
          layers.set(item.id, {
            innerSvg: item.innerSvg,
            defsSvg: defsSvg,
            bbox: prev?.bbox,
          });
        }
        return { ok: true, data: { prunedDefsCount: 0, auditStatus: 'PASS' } };
      }
      if (type === 'inspect_scene') {
        return {
          ok: true,
          data: {
            artboard: { width: 1200, height: 720 },
            layers: Array.from(layers.keys()).map((id) => ({ id })),
          },
        };
      }
      return { ok: false, error: `Unhandled mock cmd: ${type}` };
    },
  };
}

test('bakeReceiverWithEffects recomputes idempotently from original geometry and composes light + shadow cleanly', () => {
  const origInner = '<rect x="0" y="0" width="1200" height="720" fill="#1E3658" />';

  // 1. Single isotropic light uses native radialGradient (1 path, 1 grad)
  const light1 = bakeReceiverWithEffects({
    receiverLayerId: 'Sky',
    currentInnerSvg: origInner,
    updateLights: [{ id: 'key', kind: 'radial', cx: 600, cy: 360, rx: 125, ry: 125, color: '#FFDDA0', strength: 0.98 }],
    artboard: { width: 1200, height: 720 },
  });
  assert.equal(light1.mode, 'native-radial');
  assert.equal(light1.pathCount, 1);
  assert.equal(light1.gradientCount, 1);
  assert.equal(light1.errorMetrics.global.sampleCount > 0, true);
  assert.equal(/<clipPath|opacity\s*=|mix-blend-mode|\bfx=|\bfy=/i.test(light1.innerSvg + light1.defsSvg), false);

  // 2. Repeated identical call is visually & structurally byte-identical
  const light1Repeat = bakeReceiverWithEffects({
    receiverLayerId: 'Sky',
    currentInnerSvg: light1.innerSvg,
    currentReferencedDefsSvg: light1.defsSvg,
    updateLights: [{ id: 'key', kind: 'radial', cx: 600, cy: 360, rx: 125, ry: 125, color: '#FFDDA0', strength: 0.98 }],
    artboard: { width: 1200, height: 720 },
  });
  assert.equal(light1Repeat.innerSvg, light1.innerSvg);
  assert.equal(light1Repeat.defsSvg, light1.defsSvg);

  // 3. Previously supported baked shadows must now fail without fragmenting the surface.
  assert.throws(() => bakeReceiverWithEffects({
    receiverLayerId: 'Sky', currentInnerSvg: light1.innerSvg,
    currentReferencedDefsSvg: light1.defsSvg,
    updateShadows: [{ id: 'sh1', kind: 'contact', cx: 600, cy: 360, rx: 90, ry: 24, color: '#1A263C', strength: 0.58 }],
  }), /Clear previous baked shadows/);
  const state = extractPreservedEffectState(light1.innerSvg);
  assert.equal(state?.origInnerSvg, origInner);
  const changedLight = bakeReceiverWithEffects({
    receiverLayerId: 'Sky', currentInnerSvg: light1.innerSvg, currentReferencedDefsSvg: light1.defsSvg,
    updateLights: [{ id: 'key', kind: 'radial', cx: 480, cy: 320, rx: 100, ry: 40, color: '#FFE6AF', strength: 0.85 }],
  });
  assert.equal(changedLight.pathCount, 1);
  assert.match(changedLight.defsSvg, /gradientTransform="matrix/);
  assert.match(changedLight.innerSvg, /<rect/);

  // 5. clearEffects restores exact unbaked original receiver SVG
  const cleared = bakeReceiverWithEffects({
    receiverLayerId: 'Sky',
    currentInnerSvg: changedLight.innerSvg,
    currentReferencedDefsSvg: changedLight.defsSvg,
    clearEffects: true,
    artboard: { width: 1200, height: 720 },
  });
  assert.equal(cleared.mode, 'unchanged');
  assert.equal(cleared.innerSvg, origInner);
});

test('MCP apply_lighting + project_shadow: preview is non-mutating, apply is atomic, unknown bg rejected, compact response', async () => {
  const bridge = createMockBridge({
    Floor: {
      innerSvg: '<rect x="0" y="240" width="1200" height="480" fill="#CFDDD5" />',
      bbox: { x: 0, y: 240, width: 1200, height: 480 },
    },
    Column: {
      innerSvg: '<rect x="355" y="160" width="200" height="350" fill="#E7D5B9" />',
      bbox: { x: 355, y: 160, width: 200, height: 350 },
    },
    SolidFloor: { innerSvg: '<rect x="0" y="240" width="1200" height="480" fill="#CFDDD5" />' },
    Bad_Layer: {
      innerSvg: '<rect x="0" y="0" width="100" height="100" fill="#FFFFFF" opacity="0.4" />',
      bbox: { x: 0, y: 0, width: 100, height: 100 },
    },
  });

  const server = new McpServer({ name: 'test-svg', version: '1.0.0' }, { instructions: STUDIO_MCP_INSTRUCTIONS });
  registerStudioTools(server, bridge as never);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);

  try {
    // 1. Unknown background rejected explicitly on BOTH tools
    const badLight = await client.callTool({ name: 'apply_lighting', arguments: { lights: [{ cx: 100, cy: 100, rx: 50, ry: 50, color: '#FFF0C0', strength: 0.8 }] } });
    assert.equal(badLight.isError, true);
    assert.match((badLight.content as Array<{ text: string }>)[0].text, /UNSUPPORTED_UNKNOWN_BACKGROUND/);

    const badShadow = await client.callTool({ name: 'project_shadow', arguments: { source: { layerId: 'Column' } } });
    assert.equal(badShadow.isError, true);
    assert.match((badShadow.content as Array<{ text: string }>)[0].text, /UNSUPPORTED_UNKNOWN_BACKGROUND/);

    // 2. Atomic validation: one bad receiver in a multi-receiver batch aborts with ZERO mutations
    const atomicFail = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerIds: ['Floor', 'Bad_Layer'],
        lights: [{ id: 'l1', cx: 260, cy: 340, rx: 180, ry: 170, color: '#FFF0C0', strength: 0.26 }],
        apply: true,
      },
    });
    assert.equal(atomicFail.isError, true);
    assert.equal(bridge.upsertCallCount, 0, 'Atomic failure must not mutate any receiver');

    // 3. Preview (apply: false default) does not mutate canvas and response stays compact (no raw <path> dump)
    const beforeFloor = bridge.layers.get('Floor')!.innerSvg;
    const prevRes = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'Floor',
        lights: [{ id: 'l1', cx: 260, cy: 340, rx: 180, ry: 170, color: '#FFF0C0', strength: 0.26 }],
      },
    });
    assert.equal(prevRes.isError, undefined);
    const prevText = (prevRes.content as Array<{ text: string }>)[0].text;
    assert.equal(prevText.includes('<path '), false, 'MCP response must be compact stats, not raw SVG paths');
    const prevJson = JSON.parse(prevText);
    assert.equal(prevJson.applied, false);
    assert.equal(bridge.layers.get('Floor')!.innerSvg, beforeFloor);
    assert.equal(bridge.upsertCallCount, 0);

    // 4. Explicit apply: true commits lighting, then project_shadow(apply: true) composes cleanly on same receiver
    const applyLight = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'Floor',
        lights: [{ id: 'l1', cx: 260, cy: 340, rx: 180, ry: 170, color: '#FFF0C0', strength: 0.26 }],
        apply: true,
      },
    });
    assert.equal(applyLight.isError, undefined);
    assert.equal(bridge.upsertCallCount, 1);

    const litFloor = bridge.layers.get('Floor')!.innerSvg;
    const rejected = await client.callTool({
      name: 'project_shadow', arguments: { source: { layerId: 'Column' }, receiverLayerId: 'Floor', apply: true },
    });
    assert.equal(rejected.isError, true);
    assert.equal(bridge.layers.get('Floor')!.innerSvg, litFloor);
    assert.equal(bridge.upsertCallCount, 1);

    const applyShadow = await client.callTool({
      name: 'project_shadow', arguments: {
        source: { layerId: 'Column' }, receiverLayerId: 'SolidFloor', surfaceColor: '#CFDDD5', targetLayerId: 'Shadow',
        shadowType: 'contact', baselineY: 510, apply: true,
      },
    });
    assert.equal(applyShadow.isError, undefined, JSON.stringify(applyShadow.content));
    assert.equal(bridge.layers.get('Floor')!.innerSvg, litFloor);
    assert.equal((bridge.layers.get('Shadow')!.innerSvg.match(/<path\b/g) ?? []).length, 1);
    assert.match(bridge.layers.get('Shadow')!.defsSvg!, /gradientTransform="matrix/);
    assert.equal(bridge.upsertCallCount, 2);

    const wrongReceiver = await client.callTool({
      name: 'project_shadow', arguments: {
        source: { layerId: 'Column' }, receiverLayerId: 'Floor', targetLayerId: 'WrongShadow',
        shadowType: 'contact', apply: true,
      },
    });
    assert.equal(wrongReceiver.isError, true);
    assert.equal(bridge.layers.has('WrongShadow'), false);
    const wrongColor = await client.callTool({
      name: 'project_shadow', arguments: {
        source: { layerId: 'Column' }, receiverLayerId: 'SolidFloor', surfaceColor: '#FF0000',
        targetLayerId: 'WrongShadow', shadowType: 'contact', apply: true,
      },
    });
    assert.equal(wrongColor.isError, true);
    assert.equal(bridge.layers.has('WrongShadow'), false);
    assert.equal(bridge.upsertCallCount, 2);

    const overBudget = await client.callTool({
      name: 'apply_lighting', arguments: {
        receiverLayerId: 'Floor', lights: [{ id: 'narrow', cx: 400, cy: 400, rx: 6, ry: 7, color: '#FFF3D0', strength: 0.97 }],
        replaceLights: true, budget: { maxSampleEvaluations: 16 }, apply: true,
      },
    });
    assert.equal(overBudget.isError, true);
    assert.match((overBudget.content as Array<{ text: string }>)[0].text, /BUDGET_EXCEEDED/);
    assert.equal(bridge.upsertCallCount, 2);

    // Verify canonical instructions clearly separate apply_lighting, project_shadow, and carve_shaded_region
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('apply_lighting'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('project_shadow'));
    assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('carve_shaded_region'));
  } finally {
    await client.close();
    await server.close();
  }
});

test('bakeReceiverWithEffects rejects budget exceeded strictly and preserves holes in compound rings', () => {
  const ringInner = '<path d="M 365 360 A 235 230 0 1 0 835 360 A 235 230 0 1 0 365 360 Z M 487 360 A 113 110 0 1 1 713 360 A 113 110 0 1 1 487 360 Z" fill="#C9A87D" fill-rule="evenodd" />';
  const warm = { id: 'warm', kind: 'radial' as const, cx: 410, cy: 290, rx: 170, ry: 165, color: '#FFC477', strength: 0.85 };
  const cool = { id: 'cool', kind: 'radial' as const, cx: 810, cy: 330, rx: 190, ry: 180, color: '#64C9F4', strength: 0.78 };
  assert.throws(() => bakeReceiverWithEffects({ receiverLayerId: 'Ring', currentInnerSvg: ringInner, updateLights: [warm, cool] }), /Overlapping lights/);
  const baked = bakeReceiverWithEffects({ receiverLayerId: 'Ring', currentInnerSvg: ringInner, updateLights: [warm] });
  assert.equal(baked.pathCount, 1);
  assert.match(baked.innerSvg, /fill-rule="evenodd"/);
  assert.equal(/<clipPath|opacity\s*=|mix-blend-mode/i.test(baked.innerSvg + baked.defsSvg), false);
  assert.throws(() => bakeReceiverWithEffects({ receiverLayerId: 'Ring', currentInnerSvg: ringInner, updateLights: [warm], budget: { maxSampleEvaluations: 16 } }), /BUDGET_EXCEEDED|exceeded maxSampleEvaluations/);
});

test('bakeReceiversAtomically enforces call-wide server-owned hard ceiling across multiple receivers', () => {
  // Actual original shape count, not artificially generated strips, drives the cap.
  const inner = Array.from({ length: 260 }, (_, i) => `<rect x="${i % 26 * 20}" y="${Math.floor(i / 26) * 20}" width="18" height="18" fill="#172B4B"/>`).join('');
  const receivers = Array.from({ length: 8 }, (_, i) => ({
    receiverLayerId: `Panel_${i}`, currentInnerSvg: inner,
  }));
  assert.throws(() => bakeReceiversAtomically(receivers, {
    updateLights: [{ id: 'key', kind: 'radial', cx: 250, cy: 100, rx: 300, ry: 200, color: '#FFF3D0', strength: 0.5 }],
    budget: { maxPaths: 999_999, maxGradientDefs: 999_999, maxAnchors: 999_999 },
  }), (err: unknown) => err instanceof ColorCompositingError && err.code === 'BUDGET_EXCEEDED');
});

test('lighting keeps original element hierarchy, stroke and ID; no extra paths', () => {
  const original = '<g id="Group" fill="#445566"><rect id="A" x="0" y="0" width="100" height="100" style="fill:#778899;stroke:#FFFFFF;stroke-width:2"/><circle id="B" cx="150" cy="50" r="40"/></g>';
  const result = bakeReceiverWithEffects({ receiverLayerId: 'Group', currentInnerSvg: original,
    updateLights: [{ id: 'l', kind: 'radial', cx: 75, cy: 50, rx: 50, ry: 30, color: '#FFF0C0', strength: 0.8 }],
  });
  assert.equal(result.pathCount, 2);
  assert.match(result.innerSvg, /<g[^>]+id="Group"/);
  assert.match(result.innerSvg, /<rect[^>]+id="A"[^>]+stroke:#FFFFFF/);
  assert.match(result.innerSvg, /<circle[^>]+id="B"/);
  assert.equal((result.innerSvg.match(/<path\b/g) ?? []).length, 0);
});
