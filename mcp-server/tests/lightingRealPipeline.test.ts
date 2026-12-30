import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { STUDIO_MCP_INSTRUCTIONS } from '../src/instructions.js';
import { registerStudioTools } from '../src/tools.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.DOMParser = dom.window.DOMParser;
g.XMLSerializer = dom.window.XMLSerializer;
g.Node = dom.window.Node;
g.Element = dom.window.Element;
if (!g.CSS) {
  g.CSS = {
    escape: (value: string) => String(value).replace(/([^\w-])/g, '\\$1'),
  };
}

const {
  batchUpsertLayersSvg,
  createBlankStudioSvg,
  getLayerSvgDetails,
  upsertLayerSvg,
  moveLayerInTreeSvg,
} = await import('../../src/core/document/svgEngine.ts');
const { exportCleanSvg } = await import('../../src/core/export/exportCleanSvg.ts');
const { runStockAudit } = await import('../../src/core/audit/stockAudit.ts');

test('Real Studio SVG engine + save/reopen + exportCleanSvg lifecycle: preview, apply, reapply, add shadow, clear, zero state leak', async () => {
  // Disposable in-memory document backed by the REAL Studio svgEngine
  let doc = {
    id: 'doc_disposable_qa',
    name: 'Disposable Lighting QA',
    width: 1200,
    height: 720,
    backgroundColor: '#1E293B',
    svgString: createBlankStudioSvg(1200, 720, '#1E293B'),
  };

  // Author initial clean opaque receiver + source prop through real batchUpsertLayersSvg
  const initial = batchUpsertLayersSvg(doc.svgString, {
    layers: [
      { id: 'BG_Wall', innerSvg: '<rect x="0" y="0" width="1200" height="240" fill="#C6DADC" />' },
      { id: 'Floor', innerSvg: '<rect x="0" y="240" width="1200" height="480" fill="#CFDDD5" />' },
      { id: 'Column', innerSvg: '<rect x="355" y="160" width="200" height="350" fill="#E7D5B9" />' },
    ],
  });
  doc.svgString = initial.svgString;
  const originalFloorInner = getLayerSvgDetails(doc.svgString, 'Floor')!.innerSvg;
  const originalWallInner = getLayerSvgDetails(doc.svgString, 'BG_Wall')!.innerSvg;

  const bridge = {
    getActiveTabId: () => 'tab_disp',
    broadcast: () => {},
    runSerializedForTab: <T>(_tabId: string | undefined, fn: () => Promise<T>) => fn(),
    executeCommand: async (cmd: Record<string, unknown>) => {
      const type = String(cmd.type);
      if (type === 'list_document_tabs') {
        return {
          ok: true,
          data: { tabs: [{ id: 'tab_disp', name: doc.name, width: doc.width, height: doc.height, active: true }] },
        };
      }
      if (type === 'inspect_scene') {
        return { ok: true, data: { artboard: { width: doc.width, height: doc.height }, layers: [] } };
      }
      if (type === 'get_layer_svg') {
        const details = getLayerSvgDetails(doc.svgString, String(cmd.layerId));
        if (!details) return { ok: false, error: `Layer "${String(cmd.layerId)}" not found` };
        return {
          ok: true,
          data: {
            id: details.id,
            innerSvg: details.innerSvg,
            outerSvg: details.outerSvg,
            referencedDefsSvg: details.referencedDefsSvg,
            boundingBox: { x: 0, y: 240, width: 1200, height: 480 },
          },
        };
      }
      if (type === 'upsert_layer') {
        doc.svgString = upsertLayerSvg(doc.svgString, { id: String(cmd.id), innerSvg: String(cmd.innerSvg), defsSvg: String(cmd.defsSvg ?? '') }).svgString;
        doc = JSON.parse(JSON.stringify(doc));
        return { ok: true, data: {} };
      }
      if (type === 'move_layer_in_tree') {
        doc.svgString = moveLayerInTreeSvg(doc.svgString, String(cmd.sourceLayerId), String(cmd.targetLayerId), cmd.position as 'before' | 'after' | 'inside');
        return { ok: true, data: {} };
      }
      if (type === 'batch_upsert_layers') {
        const res = batchUpsertLayersSvg(doc.svgString, {
          layers: (cmd.layers as Array<{ id: string; innerSvg: string }>) ?? [],
          defsSvg: typeof cmd.defsSvg === 'string' ? cmd.defsSvg : undefined,
          removeDefIds: Array.isArray(cmd.removeDefIds) ? (cmd.removeDefIds as string[]) : undefined,
          pruneUnusedDefs: Boolean(cmd.pruneUnusedDefs),
        });
        doc.svgString = res.svgString;
        // Simulate save/reopen JSON serialization round-trip after every write
        doc = JSON.parse(JSON.stringify(doc));
        return { ok: true, data: { prunedDefsCount: res.prunedDefsCount, auditStatus: 'PASS' } };
      }
      return { ok: false, error: `Unhandled cmd: ${type}` };
    },
  };

  const server = new McpServer({ name: 'real-pipeline-qa', version: '1.0.0' }, { instructions: STUDIO_MCP_INSTRUCTIONS });
  registerStudioTools(server, bridge as never);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'real-pipeline-client', version: '1.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);

  try {
    // 1. Preview (apply: false) leaves document byte-identical
    const beforePreview = doc.svgString;
    const prev = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'BG_Wall',
        lights: [{ id: 'warm_key', cx: 260, cy: 340, rx: 180, ry: 180, color: '#FFF0C0', strength: 0.45 }],
        apply: false,
      },
    });
    assert.equal(prev.isError, undefined);
    assert.equal(doc.svgString, beforePreview, 'Preview must not mutate document SVG');

    // 2. Apply light -> persists data-vm-effect-state across real save/reopen
    const applied1 = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'BG_Wall',
        lights: [{ id: 'warm_key', cx: 260, cy: 340, rx: 180, ry: 180, color: '#FFF0C0', strength: 0.45 }],
        apply: true,
      },
    });
    assert.equal(applied1.isError, undefined);
    const afterApply1 = getLayerSvgDetails(doc.svgString, 'BG_Wall')!;
    assert.match(afterApply1.innerSvg, /data-vm-effect-state=/, 'Effect state must persist on saved/reopened layer');

    // 3. Reapply identical light -> byte-identical layer output & zero duplicate defs
    const applied2 = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'BG_Wall',
        lights: [{ id: 'warm_key', cx: 260, cy: 340, rx: 180, ry: 180, color: '#FFF0C0', strength: 0.45 }],
        apply: true,
      },
    });
    assert.equal(applied2.isError, undefined);
    assert.equal(getLayerSvgDetails(doc.svgString, 'BG_Wall')!.innerSvg, afterApply1.innerSvg);

    // 4. Contact shadow is a separate editable object, with the floor and light untouched.
    const sh = await client.callTool({
      name: 'project_shadow', arguments: {
        source: { layerId: 'Column' }, receiverLayerId: 'Floor', targetLayerId: 'Shadow', surfaceColor: '#CFDDD5',
        shadowType: 'contact', baselineY: 510, apply: true,
      },
    });
    assert.equal(sh.isError, undefined, JSON.stringify(sh.content));
    const shadow = getLayerSvgDetails(doc.svgString, 'Shadow')!;
    assert.equal((shadow.innerSvg.match(/<path\b/g) ?? []).length, 1);
    assert.equal(getLayerSvgDetails(doc.svgString, 'Floor')!.innerSvg, originalFloorInner);
    assert.equal(getLayerSvgDetails(doc.svgString, 'BG_Wall')!.innerSvg, afterApply1.innerSvg);

    const liveAudit = runStockAudit(doc.svgString, { width: 1200, height: 720 });
    assert.equal(
      liveAudit.hazardCount.fail,
      0,
      `Expected 0 stock audit FAILs on lit+shadowed doc, got: ${JSON.stringify(liveAudit.issues.filter((i: { severity: string }) => i.severity === 'FAIL'))}`
    );

    // 5. Export clean SVG -> ZERO data-vm-effect-state or data-vm-* metadata leak!
    const cleanSvg = exportCleanSvg(doc.svgString, {
      backgroundMode: 'solid',
      backgroundColor: doc.backgroundColor,
    });
    assert.equal(/data-vm-effect-state/i.test(cleanSvg), false, 'Clean SVG export must never leak data-vm-effect-state');
    assert.equal(/data-vm-/i.test(cleanSvg), false, 'Clean SVG export must never leak any data-vm-* attribute');
    assert.equal(/<clipPath|opacity\s*=|stop-opacity|mix-blend-mode/i.test(cleanSvg), false);
    const exportAudit = runStockAudit(cleanSvg, { width: 1200, height: 720 });
    assert.equal(exportAudit.hazardCount.fail, 0, 'Exported clean SVG must have 0 stock audit FAILs');

    // 6. Clear effects -> restores exact original unbaked Floor geometry & paint!
    const cleared = await client.callTool({
      name: 'apply_lighting',
      arguments: {
        receiverLayerId: 'BG_Wall',
        clearEffects: true,
        apply: true,
      },
    });
    assert.equal(cleared.isError, undefined);
    const afterClear = getLayerSvgDetails(doc.svgString, 'BG_Wall')!;
    assert.equal(afterClear.innerSvg, originalWallInner, 'clearEffects must restore original unbaked geometry verbatim');
    assert.equal(/data-vm-effect-state/i.test(afterClear.innerSvg), false);
  } finally {
    await client.close();
    await server.close();
  }
});
