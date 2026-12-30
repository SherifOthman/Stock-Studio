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
import { runProjectShadow } from '../src/geometryEngine.js';
import { preblendColorWithMode } from '../src/nodeAuditEngine.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import type { CommandExecutionResult, StudioDocument, TabStatus } from '../../src/core/types.js';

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const TINY_JPEG_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

interface MultiTabHarness {
  client: Client;
  bridge: StudioWebSocketBridge;
  docs: Map<string, StudioDocument>;
  tabStatuses: Map<string, TabStatus>;
  tabOrder: string[];
  executedCommands: Array<Record<string, unknown>>;
  createdBackupPaths: string[];
  close: () => Promise<void>;
}

async function createMultiTabHarness(
  initialProjects: Record<string, StudioDocument>,
  options?: { commandDelayMs?: number }
): Promise<MultiTabHarness> {
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as { port: number }).port;

  const bridge = new StudioWebSocketBridge(port);
  bridge.start(httpServer);

  const docs = new Map<string, StudioDocument>();
  const gallery = new Map<string, StudioDocument>();
  const tabStatuses = new Map<string, TabStatus>();
  const tabOrder: string[] = [];
  const executedCommands: Array<Record<string, unknown>> = [];
  const createdBackupPaths: string[] = [];

  for (const [id, doc] of Object.entries(initialProjects)) {
    gallery.set(id, { ...doc });
  }

  let activeTabId = '';
  const openTabFromGallery = (proj: StudioDocument) => {
    const tabId = `tab_${proj.id}`;
    if (!docs.has(tabId)) {
      docs.set(tabId, { ...proj, id: tabId });
      tabOrder.push(tabId);
      tabStatuses.set(tabId, 'none');
    }
    activeTabId = tabId;
    return {
      tab: { id: tabId, name: proj.name, status: tabStatuses.get(tabId) ?? 'none' },
      wasAlreadyOpen: false,
    };
  };

  const getTabDoc = (tabId?: string): StudioDocument => {
    const id = tabId || activeTabId;
    const found = docs.get(id);
    if (!found) throw new Error(`Tab "${id}" not found`);
    return found;
  };

  const bus = new StudioCommandBus({
    getDocument: (tabId) => getTabDoc(tabId),
    commitDocument: (next, _rec, tabId) => {
      const id = tabId || activeTabId;
      docs.set(id, next);
    },
    setSelectedLayerIds: () => {},
    setAuditReport: () => {},
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => TINY_JPEG_DATA_URL,
    },
    gallery: {
      listProjects: async () => Array.from(gallery.values()),
      getProject: async (id) => gallery.get(id) ?? null,
      openProjectInTab: async (id) => {
        const proj = gallery.get(id);
        if (!proj) throw new Error(`Gallery project "${id}" not found`);
        return openTabFromGallery(proj);
      },
    },
    tabs: {
      listTabs: () =>
        tabOrder.map((id) => {
          const d = docs.get(id)!;
          return {
            id,
            name: d.name,
            active: id === activeTabId,
            layerCount: 1,
            width: d.artboard.width,
            height: d.artboard.height,
            status: tabStatuses.get(id) ?? 'none',
          };
        }),
      createTab: (doc) => {
        docs.set(doc.id, doc);
        tabOrder.push(doc.id);
        tabStatuses.set(doc.id, 'none');
        activeTabId = doc.id;
        return {
          id: doc.id,
          name: doc.name,
          active: true,
          layerCount: 1,
          width: doc.artboard.width,
          height: doc.artboard.height,
          status: 'none',
        };
      },
      switchTab: (id) => {
        if (!docs.has(id)) throw new Error(`Tab "${id}" not found`);
        activeTabId = id;
        return {
          id,
          name: docs.get(id)!.name,
          active: true,
          layerCount: 1,
          width: docs.get(id)!.artboard.width,
          height: docs.get(id)!.artboard.height,
          status: tabStatuses.get(id) ?? 'none',
        };
      },
      renameTab: (id, newName) => {
        const d = docs.get(id);
        if (!d) throw new Error(`Tab "${id}" not found`);
        d.name = newName;
        return {
          id,
          name: newName,
          active: id === activeTabId,
          layerCount: 1,
          width: d.artboard.width,
          height: d.artboard.height,
          status: tabStatuses.get(id) ?? 'none',
        };
      },
      deleteTab: (id) => {
        if (!docs.has(id)) throw new Error(`Tab "${id}" not found`);
        docs.delete(id);
        const idx = tabOrder.indexOf(id);
        if (idx >= 0) tabOrder.splice(idx, 1);
        return { deletedTabId: id, activeTabId: tabOrder[0] ?? '' };
      },
      reorderTabs: (opts) => {
        if (opts.moveToFront) {
          for (const id of [...opts.moveToFront].reverse()) {
            const i = tabOrder.indexOf(id);
            if (i >= 0) {
              tabOrder.splice(i, 1);
              tabOrder.unshift(id);
            }
          }
        }
        if (opts.moveToBack) {
          for (const id of opts.moveToBack) {
            const i = tabOrder.indexOf(id);
            if (i >= 0) {
              tabOrder.splice(i, 1);
              tabOrder.push(id);
            }
          }
        }
        if (opts.tabId && typeof opts.toIndex === 'number') {
          const i = tabOrder.indexOf(opts.tabId);
          if (i >= 0) {
            tabOrder.splice(i, 1);
            tabOrder.splice(Math.min(opts.toIndex, tabOrder.length), 0, opts.tabId);
          }
        }
        return tabOrder.map((id) => ({
          id,
          name: docs.get(id)!.name,
          active: id === activeTabId,
          layerCount: 1,
          width: docs.get(id)!.artboard.width,
          height: docs.get(id)!.artboard.height,
          status: tabStatuses.get(id) ?? 'none',
        }));
      },
      setTabStatus: (opts) => {
        const ids = opts.tabIds && opts.tabIds.length > 0 ? opts.tabIds : opts.tabId ? [opts.tabId] : [];
        for (const id of ids) {
          if (!docs.has(id)) throw new Error(`Tab "${id}" not found`);
          tabStatuses.set(id, opts.status);
        }
        return tabOrder.map((id) => ({
          id,
          name: docs.get(id)!.name,
          active: id === activeTabId,
          layerCount: 1,
          width: docs.get(id)!.artboard.width,
          height: docs.get(id)!.artboard.height,
          status: tabStatuses.get(id) ?? 'none',
        }));
      },
    },
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      requestId?: string;
      kind?: string;
      payload?: Record<string, unknown>;
    };
    if (msg.kind !== 'execute_command' || !msg.requestId || !msg.payload) return;
    executedCommands.push(msg.payload);
    if (options?.commandDelayMs) {
      await new Promise((r) => setTimeout(r, options.commandDelayMs));
    }

    let result: CommandExecutionResult;
    try {
      if (msg.payload.type === 'capture_inspection_shots') {
        result = {
          ok: true,
          commandType: 'capture_inspection_shots',
          data: {
            shots: [{ label: 'overview', dataUrl: TINY_JPEG_DATA_URL }],
          },
        };
      } else {
        result = await bus.execute(msg.payload);
      }
    } catch (err) {
      result = {
        ok: false,
        commandType: String(msg.payload.type),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    ws.send(JSON.stringify({ kind: 'command_result', requestId: msg.requestId, result }));
  });

  const server = new McpServer(
    { name: 'vectormotion-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'batch-test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    bridge,
    docs,
    tabStatuses,
    tabOrder,
    executedCommands,
    createdBackupPaths,
    close: async () => {
      for (const p of createdBackupPaths) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
      await client.close();
      await server.close();
      ws.close();
      bridge.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function callToolJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; data: T; rawText: string }> {
  const res = await client.callTool({ name, arguments: args });
  const textBlock = (res.content as Array<{ type: string; text?: string }>).find(
    (c) => c.type === 'text'
  );
  const rawText = textBlock?.text ?? '';
  let data = {} as T;
  try {
    data = JSON.parse(rawText) as T;
  } catch {
    data = { error: rawText } as unknown as T;
  }
  return { isError: Boolean(res.isError), data, rawText };
}

test('Batch Workflow E2E: batch_gallery_prep returns compact dirtyLayers-only payload with pure-SVG bbox, defsSvg, backdropColors, backup, and error isolation', async () => {
  const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
    <defs>
      <linearGradient id="Sky_Grad"><stop offset="0%" stop-color="#0F172A"/><stop offset="100%" stop-color="#1E3A8A"/></linearGradient>
      <radialGradient id="Glint_Screen"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.6"/><stop offset="100%" stop-color="#000000" stop-opacity="0"/></radialGradient>
    </defs>
    <g id="BG_Sky" data-vm-role="backdrop"><rect x="0" y="0" width="1000" height="600" fill="url(#Sky_Grad)"/></g>
    <g id="Clean_Mountains"><path d="M0,450 L300,250 L600,450 Z" fill="#334155"/></g>
    <g id="Dirty_Glow" opacity="0.5" style="mix-blend-mode: screen"><circle cx="400" cy="200" r="80" fill="url(#Glint_Screen)"/></g>
  </svg>`;

  const cleanSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">
    <g id="BG_Backdrop" data-vm-role="backdrop"><rect x="0" y="0" width="800" height="600" fill="#F8FAFC"/></g>
    <g id="Hero_Badge"><circle cx="400" cy="300" r="120" fill="#2563EB"/></g>
  </svg>`;

  const harness = await createMultiTabHarness({
    proj_dirty: {
      id: 'proj_dirty',
      name: 'Villa Night Scene',
      artboard: { width: 1000, height: 600, backgroundColor: '#0F172A', backgroundMode: 'solid', preset: 'custom' },
      svgString: dirtySvg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
    proj_clean: {
      id: 'proj_clean',
      name: 'Clean Badge',
      artboard: { width: 800, height: 600, backgroundColor: '#F8FAFC', backgroundMode: 'solid', preset: 'custom' },
      svgString: cleanSvg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
  });

  try {
    const res = await callToolJson<{
      count: number;
      cleanCount: number;
      needsFixCount: number;
      errorCount: number;
      projects: Array<{
        projectId: string;
        tabId?: string;
        status: string;
        backupPath?: string;
        failCount?: number;
        defsSvg?: string;
        backdropColors?: string[];
        dirtyLayers?: Array<{ layerId: string; bbox: { x: number; y: number; width: number; height: number } | null; innerSvg: string }>;
        error?: string;
      }>;
    }>(harness.client, 'batch_gallery_prep', {
      projectIds: ['proj_dirty', 'proj_missing', 'proj_clean'],
      createBackup: true,
      openTabs: true,
    });

    assert.equal(res.isError, false, res.rawText);
    assert.equal(res.data.count, 3);
    assert.equal(res.data.needsFixCount, 1);
    assert.equal(res.data.errorCount, 1);
    assert.equal(res.data.cleanCount, 1);

    const dirtyProj = res.data.projects[0];
    assert.equal(dirtyProj.status, 'needs_fix');
    assert.equal(dirtyProj.tabId, 'tab_proj_dirty');
    assert.ok((dirtyProj.failCount ?? 0) > 0);
    assert.ok(dirtyProj.defsSvg?.includes('Glint_Screen'));
    assert.ok(dirtyProj.backdropColors?.includes('#0F172A'));
    assert.ok(dirtyProj.backdropColors?.includes('#1E3A8A'));
    assert.ok(dirtyProj.backupPath && fs.existsSync(dirtyProj.backupPath), 'Backup JSON must be written to workspace/backups/');
    harness.createdBackupPaths.push(dirtyProj.backupPath!);

    // Verify ONLY dirty layers include innerSvg (Clean_Mountains must be omitted!)
    const dirtyIds = (dirtyProj.dirtyLayers ?? []).map((l) => l.layerId);
    assert.ok(dirtyIds.includes('Dirty_Glow'), 'Dirty_Glow must be in dirtyLayers');
    assert.equal(dirtyIds.includes('Clean_Mountains'), false, 'Clean_Mountains must NOT be dumped in dirtyLayers');
    const glowEntry = dirtyProj.dirtyLayers!.find((l) => l.layerId === 'Dirty_Glow')!;
    assert.ok(glowEntry.bbox && glowEntry.bbox.width > 100 && glowEntry.bbox.height > 100, 'Pure SVG math bbox must be computed in Node');

    // Error isolation: proj_missing errored, proj_clean still succeeded
    assert.equal(res.data.projects[1].status, 'error');
    const cleanProj = res.data.projects[2];
    assert.equal(cleanProj.status, 'clean');
    assert.equal(cleanProj.dirtyLayers?.length, 0);
    if (cleanProj.backupPath) harness.createdBackupPaths.push(cleanProj.backupPath);

    // Zero browser run_stock_audit or audit_seams round-trips were sent!
    assert.equal(
      harness.executedCommands.some((c) => c.type === 'run_stock_audit' || c.type === 'audit_seams'),
      false,
      'Audits must run server-side in Node during batch_gallery_prep'
    );
  } finally {
    await harness.close();
  }
});

test('bake_layer_opaque: pre-blends opacity, stop-opacity, AND multiply/screen mix-blend-mode against local targetBgHex and clones shared gradients', async () => {
  // Verify exact RGB multiply/screen math directly
  // Multiply #808080 (128) over #808080 (128) at alpha=1 => 128*128/255 = 64 => #404040
  assert.equal(preblendColorWithMode({ r: 128, g: 128, b: 128, a: 1 }, 1, 'multiply', '#808080').toLowerCase(), '#404040');
  // Screen #808080 (128) over #808080 (128) at alpha=1 => 255 - (127*127)/255 = 192 => #c0c0c0
  assert.equal(preblendColorWithMode({ r: 128, g: 128, b: 128, a: 1 }, 1, 'screen', '#808080').toLowerCase(), '#c0c0c0');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">
    <defs>
      <linearGradient id="Shared_Grad_Screen">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.5"/>
        <stop offset="100%" stop-color="#808080" stop-opacity="0.5"/>
      </linearGradient>
    </defs>
    <g id="BG_Base"><rect x="0" y="0" width="800" height="600" fill="#808080"/></g>
    <g id="Shadow_Multiply" style="mix-blend-mode: multiply" opacity="1">
      <rect x="100" y="100" width="200" height="100" fill="#808080"/>
    </g>
    <g id="Glint_Layer" mix-blend-mode="screen">
      <rect x="350" y="100" width="200" height="100" fill="url(#Shared_Grad_Screen)"/>
    </g>
    <g id="Sibling_Still_Uses_Orig">
      <rect x="600" y="100" width="100" height="100" fill="url(#Shared_Grad_Screen)"/>
    </g>
  </svg>`;

  const harness = await createMultiTabHarness({
    proj_bake: {
      id: 'proj_bake',
      name: 'Bake Test',
      artboard: { width: 800, height: 600, backgroundColor: '#808080', backgroundMode: 'solid', preset: 'custom' },
      svgString: svg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
  });

  try {
    await callToolJson(harness.client, 'open_gallery_project', { projectId: 'proj_bake' });

    const bakeRes = await callToolJson<{
      bakedLayers: Array<{ layerId: string; bakedSolidPaints: number; clonedGradients: number; strippedBlendModes: number }>;
    }>(harness.client, 'bake_layer_opaque', {
      tabId: 'tab_proj_bake',
      layers: [
        { layerId: 'Shadow_Multiply', targetBgHex: '#808080' },
        { layerId: 'Glint_Layer', targetBgHex: '#204060' },
      ],
    });

    assert.equal(bakeRes.isError, false, bakeRes.rawText);
    assert.equal(bakeRes.data.bakedLayers.length, 2);

    const updatedSvg = harness.docs.get('tab_proj_bake')!.svgString;
    assert.ok(updatedSvg.includes('#404040'), 'Multiply #808080 on #808080 must bake to #404040');
    assert.ok(!updatedSvg.includes('mix-blend-mode'), 'mix-blend-mode must be stripped from baked layers');
    assert.ok(updatedSvg.includes('Shared_Grad_opaque_'), 'Referenced gradient must be cloned under a unique opaque ID');
    assert.ok(updatedSvg.includes('id="Shared_Grad_Screen"'), 'Original gradient must remain intact while Sibling_Still_Uses_Orig still references it');
  } finally {
    await harness.close();
  }
});

test('batch_patch_documents + batch_finalize_tabs + batch_update_tabs: surgical defs pruning, strict FAIL/WARN gating, validation-only export, highSeamDefectCount overview trigger, and per-tab isolation', async () => {
  const dirtyTabSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
    <defs>
      <linearGradient id="Old_Screen"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.4"/><stop offset="100%" stop-color="#000000" stop-opacity="0"/></linearGradient>
    </defs>
    <g id="BG_Backdrop" data-vm-role="backdrop"><rect x="0" y="0" width="1000" height="600" fill="#1E293B"/></g>
    <g id="Hero_Glow"><rect x="100" y="100" width="200" height="200" fill="url(#Old_Screen)"/></g>
  </svg>`;

  // Clean of FAILs, has a MEDIUM miter step defect (Wall_Left vs Wall_Right) — must STILL capture overview!
  const mediumSeamSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
    <g id="BG_Backdrop" data-vm-role="backdrop"><rect x="0" y="0" width="1000" height="600" fill="#F8FAFC"/></g>
    <g id="Wall_Left"><rect x="100" y="200" width="200" height="80" fill="#CBD5E1"/></g>
    <g id="Wall_Right"><rect x="300" y="212" width="200" height="80" fill="#94A3B8"/></g>
  </svg>`;

  // Clean of FAILs, has a HIGH containment defect — must SKIP automatic captureOverview!
  const highSeamSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
    <g id="BG_Backdrop" data-vm-role="backdrop"><rect x="0" y="0" width="1000" height="600" fill="#F8FAFC"/></g>
    <g id="Prop_Box">
      <g id="Box_Frame"><rect x="200" y="200" width="120" height="120" fill="#334155"/></g>
      <g id="Box_Spill" data-vm-inside="Box_Frame"><rect x="160" y="200" width="220" height="120" fill="#60A5FA"/></g>
    </g>
  </svg>`;

  const harness = await createMultiTabHarness({
    p1: {
      id: 'p1',
      name: 'Patched Scene',
      artboard: { width: 1000, height: 600, backgroundColor: '#1E293B', backgroundMode: 'solid', preset: 'custom' },
      svgString: dirtyTabSvg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
    p2: {
      id: 'p2',
      name: 'Villa Medium Seam',
      artboard: { width: 1000, height: 600, backgroundColor: '#F8FAFC', backgroundMode: 'solid', preset: 'custom' },
      svgString: mediumSeamSvg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
    p3: {
      id: 'p3',
      name: 'High Seam Scene',
      artboard: { width: 1000, height: 600, backgroundColor: '#F8FAFC', backgroundMode: 'solid', preset: 'custom' },
      svgString: highSeamSvg,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    },
  });

  try {
    await callToolJson(harness.client, 'open_gallery_project', { projectId: 'p1' });
    await callToolJson(harness.client, 'open_gallery_project', { projectId: 'p2' });
    await callToolJson(harness.client, 'open_gallery_project', { projectId: 'p3' });

    // 1) Finalize BEFORE patching p1 -> p1 must be blocked as needs_fix without calling export_clean_svg
    const preFinalize = await callToolJson<{
      finalizedCount: number;
      needsFixCount: number;
      tabs: Array<{ tabId: string; status: string; failCount?: number; exportValidated?: boolean }>;
    }>(harness.client, 'batch_finalize_tabs', {
      tabIds: ['tab_p1'],
      markReady: true,
    });
    assert.equal(preFinalize.isError, false);
    assert.equal(preFinalize.data.needsFixCount, 1);
    assert.equal(preFinalize.data.tabs[0].status, 'needs_fix');
    assert.equal(preFinalize.data.tabs[0].exportValidated, false);
    assert.equal(harness.tabStatuses.get('tab_p1'), 'none', 'Blocked tab must NOT be marked ready');

    // 2) Patch p1 surgically via batch_patch_documents (+ isolate a missing tab in same call)
    const patchRes = await callToolJson<{
      patchedCount: number;
      errorCount: number;
      results: Array<{ tabId: string; status: string; prunedDefsCount?: number }>;
    }>(harness.client, 'batch_patch_documents', {
      patches: [
        {
          tabId: 'tab_p1',
          upsertLayers: [
            {
              id: 'Hero_Glow',
              innerSvg: '<rect x="100" y="100" width="200" height="200" fill="#64748B"/>',
            },
          ],
          // pruneUnusedDefs defaults to true -> Old_Screen must be auto-pruned!
        },
        {
          tabId: 'tab_nonexistent',
          upsertLayers: [{ id: 'X', innerSvg: '<rect x="0" y="0" width="10" height="10" fill="#000000"/>' }],
        },
      ],
    });
    assert.equal(patchRes.isError, false, patchRes.rawText);
    assert.equal(patchRes.data.patchedCount, 1);
    assert.equal(patchRes.data.errorCount, 1);
    assert.ok(!harness.docs.get('tab_p1')!.svgString.includes('Old_Screen'), 'Orphaned Old_Screen def must be auto-pruned');

    // 3) Finalize all 3 tabs: p1 (clean), p2 (medium seam only -> STILL gets overview shot!), p3 (high seam -> skips auto overview)
    const exportsDir = path.join(REPO_ROOT, 'workspace', 'exports');
    const exportsBefore = fs.existsSync(exportsDir) ? fs.readdirSync(exportsDir) : [];

    const finRes = await callToolJson<{
      finalizedCount: number;
      tabs: Array<{
        tabId: string;
        status: string;
        exportValidated?: boolean;
        seamDefectCount?: number;
        highSeamDefectCount?: number;
        overviewShot?: string;
        markedReady?: boolean;
      }>;
    }>(harness.client, 'batch_finalize_tabs', {
      tabIds: ['tab_p1', 'tab_p2', 'tab_p3'],
      markReady: true,
      moveToFront: true,
    });

    assert.equal(finRes.isError, false, finRes.rawText);
    assert.equal(finRes.data.finalizedCount, 3);

    const t1 = finRes.data.tabs.find((t) => t.tabId === 'tab_p1')!;
    const t2 = finRes.data.tabs.find((t) => t.tabId === 'tab_p2')!;
    const t3 = finRes.data.tabs.find((t) => t.tabId === 'tab_p3')!;

    assert.equal(t1.exportValidated, true);
    assert.ok(t1.overviewShot, 'Clean passing tab must capture overview shot by default');

    assert.ok((t2.seamDefectCount ?? 0) >= 1 && t2.highSeamDefectCount === 0, 'p2 should have medium seam defect only');
    assert.ok(t2.overviewShot, 'Tab with medium-only seam defects (highSeamDefectCount === 0) must still capture overview shot');

    assert.ok((t3.highSeamDefectCount ?? 0) >= 1, 'p3 should have high seam defect');
    assert.equal(t3.overviewShot, undefined, 'Tab with highSeamDefectCount > 0 must skip automatic overview shot');

    // Confirm validation-only export wrote ZERO .svg files to workspace/exports
    const exportsAfter = fs.existsSync(exportsDir) ? fs.readdirSync(exportsDir) : [];
    assert.deepEqual(exportsAfter, exportsBefore, 'batch_finalize_tabs must NOT write .svg files to workspace/exports');

    // 4) batch_update_tabs: status, rename, reorder + error isolation
    const updRes = await callToolJson<{
      updatedCount: number;
      errorCount: number;
      results: Array<{ tabId: string; status: string; applied?: string[] }>;
    }>(harness.client, 'batch_update_tabs', {
      updates: [
        { tabId: 'tab_p1', status: 'in_progress', newName: 'Patched Scene Final', moveToFront: true },
        { tabId: 'tab_p2', status: 'needs_attention', moveToBack: true },
        { tabId: 'tab_missing', status: 'ready' },
      ],
    });
    assert.equal(updRes.isError, false, updRes.rawText);
    assert.equal(updRes.data.updatedCount, 2);
    assert.equal(updRes.data.errorCount, 1);
    assert.equal(harness.tabStatuses.get('tab_p1'), 'in_progress');
    assert.equal(harness.docs.get('tab_p1')!.name, 'Patched Scene Final');
    assert.equal(harness.tabOrder[0], 'tab_p1');
    assert.equal(harness.tabOrder[harness.tabOrder.length - 1], 'tab_p2');
  } finally {
    const shotsDir = path.join(REPO_ROOT, 'inspection-shots');
    if (fs.existsSync(shotsDir)) {
      for (const f of fs.readdirSync(shotsDir)) {
        if (/Patched_Scene|Medium_Seam_Scene|High_Seam_Scene/i.test(f)) {
          try {
            fs.unlinkSync(path.join(shotsDir, f));
          } catch {
            // ignore
          }
        }
      }
    }
    await harness.close();
  }
});

test('Global FIFO Bridge Dispatch Queue + project_shadow explicit known-background contract', async () => {
  // 1a) project_shadow without surfaceColor MUST fail explicitly with UNSUPPORTED_UNKNOWN_BACKGROUND
  assert.throws(
    () =>
      runProjectShadow({
        source: { d: 'M 100 100 L 200 100 L 200 200 L 100 200 Z' },
        mode: 'cast',
      }),
    { code: "UNSUPPORTED_UNKNOWN_BACKGROUND" }
  );
  // 1b) With explicit surfaceColor, project_shadow bakes opaque (zero mix-blend-mode)
  const shadow = runProjectShadow({
    source: { d: 'M 100 100 L 200 100 L 200 200 L 100 200 Z' },
    mode: 'cast',
    surfaceColor: '#E2E8F0',
  });
  assert.equal(shadow.blendMode, 'opaque', 'project_shadow must emit opaque blendMode');
  assert.equal(shadow.opaqueBaked, true);
  assert.equal(/mix-blend-mode/i.test(shadow.svg), false, 'project_shadow output must never contain mix-blend-mode');

  // 2) Global browser dispatch queue strictly serializes concurrent commands across DIFFERENT tabs (max in-flight === 1)
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as { port: number }).port;
  const bridge = new StudioWebSocketBridge(port);
  bridge.start(httpServer);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  let inFlight = 0;
  let maxInFlight = 0;
  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString()) as { requestId?: string; kind?: string; payload?: { type?: string } };
    if (msg.kind !== 'execute_command' || !msg.requestId) return;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 25));
    inFlight--;
    ws.send(
      JSON.stringify({
        kind: 'command_result',
        requestId: msg.requestId,
        result: { ok: true, commandType: msg.payload?.type ?? 'ping', data: { ok: true } },
      })
    );
  });

  try {
    await Promise.all([
      bridge.executeCommand({ type: 'get_document_svg', tabId: 'tab_A' }),
      bridge.executeCommand({ type: 'get_document_svg', tabId: 'tab_B' }),
      bridge.executeCommand({ type: 'get_document_svg', tabId: 'tab_C' }),
    ]);
    assert.equal(maxInFlight, 1, `Global browser dispatch queue must keep max in-flight WS commands at 1 (saw ${maxInFlight})`);
  } finally {
    ws.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('Documentation Consistency Audit: zero contradictory translucency advice in tools.ts descriptions', () => {
  const toolsSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools.ts'), 'utf8');
  assert.equal(/translucent clouds/i.test(toolsSrc), false, 'tools.ts must not normalize translucent clouds');
  assert.equal(/translucent\/overlapping/i.test(toolsSrc), false, 'tools.ts must not normalize translucent/overlapping assets');
  assert.equal(/ancestor `<g opacity>`/i.test(toolsSrc), false, 'wrap_to_cylinder must not advertise preserving <g opacity>');
  assert.equal(/RGB hex color \+ opacity interpolation/i.test(toolsSrc), false, 'blend_paths must not advertise opacity interpolation');
});
