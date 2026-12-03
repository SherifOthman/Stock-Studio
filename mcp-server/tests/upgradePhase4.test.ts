import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { MAX_WS_PAYLOAD_BYTES, StudioWebSocketBridge } from '../src/bridge.js';
import {
  configureHttpServerTimeouts,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  MAX_HTTP_BODY_BYTES,
  PayloadTooLargeError,
  readRawBody,
} from '../src/httpServer.js';
import {
  getInspectionShotsDir,
  sanitizeTabOverviewFilename,
  saveTabOverviewShotsToDisk,
} from '../src/inspectionManager.js';
import { registerStudioTools } from '../src/tools.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import { isPatternSvgDocument, runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import {
  createBlankStudioSvg,
  extractLayers,
  prepareExportSvg,
} from '../../src/core/document/svgEngine.js';
import type {
  AiTabActivityEvent,
  CommandExecutionResult,
  DocumentTabSummary,
  StudioDocument,
} from '../../src/core/types.js';
import { isDocumentEmpty } from '../../src/lib/utils.js';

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
if (typeof globalThis.localStorage === 'undefined') {
  const mem = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return mem.size;
    },
    clear: () => mem.clear(),
    getItem: (key: string) => mem.get(key) ?? null,
    key: (idx: number) => Array.from(mem.keys())[idx] ?? null,
    removeItem: (key: string) => {
      mem.delete(key);
    },
    setItem: (key: string, value: string) => {
      mem.set(key, String(value));
    },
  };
}

const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64')}`;

async function callToolJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ ok: boolean; data?: T; error?: string; summary?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const textBlock = content.find((c) => c.type === 'text' && c.text);
  assert.ok(textBlock?.text, `Tool ${name} returned no text block`);
  if (res.isError) {
    return { ok: false, error: textBlock.text };
  }
  try {
    const parsed = JSON.parse(textBlock.text) as Record<string, unknown>;
    if ('ok' in parsed && typeof parsed.ok === 'boolean') {
      return parsed as { ok: boolean; data?: T; error?: string; summary?: string };
    }
    return { ok: true, data: parsed as unknown as T };
  } catch {
    return { ok: false, error: textBlock.text };
  }
}

/**
 * Creates a multi-tab StudioCommandBus harness with decoupled uiSelectedTabId and followAi flag.
 */
function createMultiTabHarness(initialFollowAi = true) {
  let followAi = initialFollowAi;
  let tabSeq = 1;

  const makeTabDoc = (
    id: string,
    name: string,
    width = 1200,
    height = 800,
    isPattern = false
  ): StudioDocument => ({
    id,
    name,
    artboard: {
      preset: 'custom',
      width,
      height,
      backgroundMode: 'solid',
      backgroundColor: '#FFFFFF',
    },
    svgString: createBlankStudioSvg(width, height, '#FFFFFF', { isPattern }),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  });

  const tabs: StudioDocument[] = [makeTabDoc('tab_1', 'User Design Tab')];
  let uiSelectedTabId = 'tab_1';

  const summarize = (doc: StudioDocument): DocumentTabSummary => ({
    id: doc.id,
    name: doc.name,
    width: doc.artboard.width,
    height: doc.artboard.height,
    layerCount: extractLayers(doc.svgString, doc.motions, doc.lockedLayers).length,
    isEmpty: isDocumentEmpty(doc),
    isPattern: isPatternSvgDocument(doc.svgString, doc.name),
    isActive: doc.id === uiSelectedTabId,
    updatedAt: doc.updatedAt,
  });

  const getTabDoc = (tabId?: string) => {
    const id = tabId || uiSelectedTabId;
    const found = tabs.find((t) => t.id === id);
    return found || tabs[0];
  };

  const bus = new StudioCommandBus({
    getDocument: (tabId) => getTabDoc(tabId),
    getMode: () => 'vector',
    commitDocument: (doc, _desc, tabId) => {
      const targetId = tabId || doc.id || uiSelectedTabId;
      const idx = tabs.findIndex((t) => t.id === targetId);
      if (idx >= 0) {
        tabs[idx] = { ...doc, id: targetId };
      }
    },
    setSelectedLayerIds: () => {},
    undo: () => ({
      undone: false,
      historyRemaining: 0,
      documentName: getTabDoc().name,
      layerCount: extractLayers(getTabDoc().svgString).length,
    }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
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
    shouldFollowAi: () => followAi,
    tabs: {
      listTabs: () => tabs.map(summarize),
      createTab: (options) => {
        tabSeq += 1;
        const id = `tab_${tabSeq}`;
        const width = options?.width ?? 1200;
        const height = options?.height ?? 800;
        const doc = makeTabDoc(
          id,
          options?.name?.trim() || `Untitled ${tabSeq}`,
          width,
          height,
          options?.isPattern === true
        );
        tabs.push(doc);
        if (options?.activateInUi !== false) {
          uiSelectedTabId = id;
        }
        return summarize(doc);
      },
      switchTab: (tabId, options) => {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) throw new Error(`Tab "${tabId}" not found.`);
        if (options?.activateInUi !== false) {
          uiSelectedTabId = found.id;
        }
        return summarize(found);
      },
      renameTab: (tabId, newName) => {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) throw new Error(`Tab "${tabId}" not found.`);
        found.name = newName.trim();
        found.updatedAt = Date.now();
        return summarize(found);
      },
      deleteTab: (tabId) => {
        const idx = tabs.findIndex((t) => t.id === tabId);
        if (idx < 0) throw new Error(`Tab "${tabId}" not found.`);
        tabs.splice(idx, 1);
        if (tabs.length === 0) {
          tabSeq += 1;
          const fallback = makeTabDoc(`tab_${tabSeq}`, 'Untitled 1');
          tabs.push(fallback);
          uiSelectedTabId = fallback.id;
        } else if (uiSelectedTabId === tabId) {
          uiSelectedTabId = tabs[Math.max(0, idx - 1)].id;
        }
        return {
          deletedTabId: tabId,
          activeTabId: uiSelectedTabId,
          remainingCount: tabs.length,
          tabs: tabs.map(summarize),
        };
      },
    },
    scene: {
      measureBoundingBoxes: () => [],
      captureSnapshotBase64: async () => TINY_JPEG_DATA_URL,
      renderInspectionShots: async (_doc, shots) =>
        shots.map((s) => ({
          label: s.label,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 600,
          height: 400,
          viewBox: '0 0 1200 800',
        })),
    },
  });

  return {
    bus,
    tabs,
    getUiSelectedTabId: () => uiSelectedTabId,
    setUiSelectedTabId: (id: string) => {
      uiSelectedTabId = id;
    },
    setFollowAi: (v: boolean) => {
      followAi = v;
    },
  };
}

async function createLiveBridgeMcpRig(initialFollowAi = true) {
  const harness = createMultiTabHarness(initialFollowAi);
  const httpServer = http.createServer();
  configureHttpServerTimeouts(httpServer);

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');

  const bridge = new StudioWebSocketBridge(address.port);
  bridge.start(httpServer);

  const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const receivedAiActivities: AiTabActivityEvent[] = [];
  const executedCommands: Array<{ type: string; tabId?: string; layerCount?: number }> = [];

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as {
      kind?: string;
      requestId?: string;
      payload?: Record<string, unknown>;
      tabId?: string;
      tabName?: string;
      action?: AiTabActivityEvent['action'];
      timestamp?: number;
    };
    if (msg.kind === 'ping') {
      ws.send(JSON.stringify({ kind: 'pong', requestId: msg.requestId }));
      return;
    }
    if (msg.kind === 'ai:tab_activity' && msg.tabId && msg.action) {
      receivedAiActivities.push({
        tabId: msg.tabId,
        tabName: msg.tabName,
        action: msg.action,
        timestamp: msg.timestamp ?? Date.now(),
      });
      return;
    }
    if (msg.kind === 'execute_command' && msg.requestId && msg.payload) {
      executedCommands.push({
        type: String(msg.payload.type),
        tabId: typeof msg.payload.tabId === 'string' ? msg.payload.tabId : undefined,
        layerCount: Array.isArray(msg.payload.layers) ? msg.payload.layers.length : undefined,
      });
      const result: CommandExecutionResult = await harness.bus.execute(msg.payload, {
        source: 'bridge',
      });
      ws.send(JSON.stringify({ kind: 'command_result', requestId: msg.requestId, result }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const mcpServer = new McpServer({ name: 'phase4-test', version: '1.0.0' });
  registerStudioTools(mcpServer, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'phase4-client', version: '1.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  const cleanup = async () => {
    await mcpClient.close();
    await mcpServer.close();
    ws.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return {
    harness,
    bridge,
    httpServer,
    mcpClient,
    receivedAiActivities,
    executedCommands,
    cleanup,
  };
}

// =========================================================================
// (a) Follow AI ON/OFF & Decoupled Tab Isolation + ai:tab_activity events
// =========================================================================

test('(a) Follow AI OFF keeps user viewport fixed while AI edits background tab; Follow AI ON follows live', async () => {
  const rig = await createLiveBridgeMcpRig(false);
  try {
    assert.equal(rig.harness.getUiSelectedTabId(), 'tab_1');

    // Follow AI is OFF: AI creates a new tab -> UI stays on tab_1, MCP targets tab_2
    const createRes = await callToolJson<{ tab?: { id: string; name: string } }>(
      rig.mcpClient,
      'create_document_tab',
      { name: 'AI Background Scene', width: 1400, height: 900 }
    );
    assert.equal(createRes.ok, true);
    assert.equal(createRes.data?.tab?.id, 'tab_2');
    assert.equal(rig.harness.getUiSelectedTabId(), 'tab_1', 'Follow AI OFF must NOT hijack user tab');

    // AI draws on its active tab (tab_2) without passing tabId — must NOT pollute tab_1
    const drawRes = await callToolJson(rig.mcpClient, 'upsert_layer', {
      id: 'AI_Bg_Star',
      name: 'AI Bg Star',
      innerSvg: '<circle cx="200" cy="200" r="60" fill="#3B82F6"/>',
    });
    assert.equal(drawRes.ok, true);

    const tab1 = rig.harness.tabs.find((t) => t.id === 'tab_1')!;
    const tab2 = rig.harness.tabs.find((t) => t.id === 'tab_2')!;
    assert.equal(tab1.svgString.includes('AI_Bg_Star'), false, 'User tab_1 must stay untouched');
    assert.equal(tab2.svgString.includes('AI_Bg_Star'), true, 'AI tab_2 must receive the layer');

    // Wait briefly for WebSocket activity broadcast frames
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      rig.receivedAiActivities.some(
        (e) =>
          e.tabId === 'tab_2' &&
          e.action === 'create_document_tab' &&
          e.tabName === 'AI Background Scene'
      ),
      'ai:tab_activity create_document_tab event must be emitted'
    );
    assert.ok(
      rig.receivedAiActivities.some((e) => e.tabId === 'tab_2' && e.action === 'upsert_layer'),
      'ai:tab_activity upsert_layer event must be emitted'
    );

    // Toggle Follow AI ON: AI creates tab_3 -> UI automatically switches to tab_3
    rig.harness.setFollowAi(true);
    const createRes3 = await callToolJson<{ tab?: { id: string } }>(
      rig.mcpClient,
      'create_document_tab',
      {
        name: 'AI Live Follow Tab',
        width: 1200,
        height: 800,
      }
    );
    assert.equal(createRes3.ok, true);
    assert.equal(createRes3.data?.tab?.id, 'tab_3');
    assert.equal(
      rig.harness.getUiSelectedTabId(),
      'tab_3',
      'Follow AI ON must auto-switch UI viewport to AI active tab'
    );
  } finally {
    await rig.cleanup();
  }
});

// =========================================================================
// (b) rename_tab, delete_tab, & list_document_tabs layerCount / isEmpty
// =========================================================================

test('(b) rename_tab, delete_tab, and list_document_tabs return accurate layerCount & isEmpty', async () => {
  const rig = await createLiveBridgeMcpRig(false);
  try {
    // Create a second blank tab
    const created = await callToolJson<{ tab?: { id: string } }>(
      rig.mcpClient,
      'create_document_tab',
      {
        name: 'Scratch Draft',
      }
    );
    assert.equal(created.ok, true);
    const tab2Id = created.data!.tab!.id;

    // list_document_tabs before drawing -> both tabs empty
    const listBefore = await callToolJson<{ tabs: DocumentTabSummary[]; mcpActiveTabId: string }>(
      rig.mcpClient,
      'list_document_tabs'
    );
    assert.equal(listBefore.ok, true);
    assert.equal(listBefore.data?.mcpActiveTabId, tab2Id);
    const tab2Before = listBefore.data?.tabs.find((t) => t.id === tab2Id);
    assert.ok(tab2Before);
    assert.equal(tab2Before.isEmpty, true);
    assert.equal(tab2Before.layerCount, 1); // BG_Backdrop only

    // Rename tab_2 cleanly
    const renamed = await callToolJson<{ tab?: { id: string; name: string } }>(
      rig.mcpClient,
      'rename_tab',
      {
        tabId: tab2Id,
        newName: 'Ramadan Lanterns Seamless Pattern',
      }
    );
    assert.equal(renamed.ok, true);
    assert.equal(renamed.data?.tab?.name, 'Ramadan Lanterns Seamless Pattern');

    // Draw on tab_2 -> isEmpty becomes false, layerCount becomes 2
    const upserted = await callToolJson(rig.mcpClient, 'upsert_layer', {
      tabId: tab2Id,
      id: 'Hero_Lantern',
      name: 'Hero Lantern',
      innerSvg: '<rect x="100" y="100" width="120" height="220" fill="#F59E0B"/>',
    });
    assert.equal(upserted.ok, true);

    const listAfterDraw = await callToolJson<{ tabs: DocumentTabSummary[] }>(
      rig.mcpClient,
      'list_document_tabs'
    );
    const tab2After = listAfterDraw.data?.tabs.find((t) => t.id === tab2Id);
    assert.ok(tab2After);
    assert.equal(tab2After.name, 'Ramadan Lanterns Seamless Pattern');
    assert.equal(tab2After.isEmpty, false);
    assert.equal(tab2After.layerCount, 2);

    // Create a 3rd blank tab and delete it via delete_tab
    const tempTab = await callToolJson<{ tab?: { id: string } }>(
      rig.mcpClient,
      'create_document_tab',
      {
        name: 'Temp Empty Tab',
      }
    );
    assert.equal(tempTab.ok, true);
    const tempId = tempTab.data!.tab!.id;

    const deleted = await callToolJson<{
      deletedTabId: string;
      remainingCount: number;
      tabs: DocumentTabSummary[];
    }>(rig.mcpClient, 'delete_tab', { tabId: tempId });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.data?.deletedTabId, tempId);
    assert.equal(deleted.data?.remainingCount, 2);
    assert.equal(deleted.data?.tabs.some((t) => t.id === tempId), false);
  } finally {
    await rig.cleanup();
  }
});

// =========================================================================
// (c) Heavy 8-layer batch_upsert_layers chunking + 50MB HTTP/WS limits
// =========================================================================

test('(c) Heavy 8-layer batch_upsert_layers executes in sequential chunks without 502/timeout + 50MB limits', async () => {
  // Verify 50MB limits and generous HTTP server timeout configuration
  assert.equal(MAX_WS_PAYLOAD_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_HTTP_BODY_BYTES, 50 * 1024 * 1024);
  assert.equal(HTTP_KEEP_ALIVE_TIMEOUT_MS, 120_000);
  assert.equal(HTTP_HEADERS_TIMEOUT_MS, 125_000);
  assert.equal(HTTP_REQUEST_TIMEOUT_MS, 300_000);

  const testServer = http.createServer();
  configureHttpServerTimeouts(testServer);
  assert.equal(testServer.keepAliveTimeout, 120_000);
  assert.equal(testServer.headersTimeout, 125_000);
  assert.equal(testServer.requestTimeout, 300_000);

  // Verify readRawBody accepts multi-megabyte payload and rejects overflow with 413 PayloadTooLargeError
  const bigPayload = 'A'.repeat(2 * 1024 * 1024); // 2 MB
  const accepted = await readRawBody(
    Readable.from([Buffer.from(bigPayload)]) as unknown as http.IncomingMessage,
    MAX_HTTP_BODY_BYTES
  );
  assert.equal(accepted.length, bigPayload.length);

  await assert.rejects(
    () =>
      readRawBody(
        Readable.from([Buffer.from('X'.repeat(2048))]) as unknown as http.IncomingMessage,
        1024
      ),
    (err: unknown) => err instanceof PayloadTooLargeError && err.statusCode === 413
  );

  // Run an 8-layer heavy batch_upsert_layers through live WebSocket bridge
  const rig = await createLiveBridgeMcpRig(true);
  try {
    const heavyLayers = Array.from({ length: 8 }, (_, idx) => {
      // Build realistic multi-path SVG layer (~45KB each -> ~360KB total)
      const paths = Array.from(
        { length: 240 },
        (__, p) =>
          `<path d="M ${10 + p * 4} ${20 + idx * 70} L ${14 + p * 4} ${60 + idx * 70} L ${18 + p * 4} ${20 + idx * 70} Z" fill="#2563EB"/>`
      ).join('');
      return {
        id: `Batch_Heavy_Layer_${idx + 1}`,
        name: `Batch Heavy Layer ${idx + 1}`,
        innerSvg: paths,
      };
    });

    const batchRes = await callToolJson<{
      results?: Array<Record<string, unknown>>;
      chunksExecuted?: number;
    }>(rig.mcpClient, 'batch_upsert_layers', {
      layers: heavyLayers,
    });
    assert.equal(batchRes.ok, true, `batch_upsert_layers failed: ${batchRes.error}`);
    assert.equal(batchRes.data?.results?.length, 8);
    assert.ok(
      (batchRes.data?.chunksExecuted ?? 0) >= 3,
      `Expected >= 3 sequential chunks for 8 layers, got ${batchRes.data?.chunksExecuted}`
    );

    const batchWsCalls = rig.executedCommands.filter((c) => c.type === 'batch_upsert_layers');
    assert.ok(batchWsCalls.length >= 3, 'WebSocket bridge must receive chunked batch calls');
    assert.ok(
      batchWsCalls.every((c) => (c.layerCount ?? 0) <= 3),
      'Each sequential WebSocket chunk must contain at most 3 layers'
    );

    const doc = rig.harness.tabs[0];
    for (let i = 1; i <= 8; i++) {
      assert.ok(
        doc.svgString.includes(`id="Batch_Heavy_Layer_${i}"`),
        `Missing committed layer Batch_Heavy_Layer_${i}`
      );
    }
  } finally {
    await rig.cleanup();
  }
});

// =========================================================================
// (d) capture_tabs_overview — Clean Filenames & Non-Destructive Default
// =========================================================================

test('(d) capture_tabs_overview saves cleanly named JPEGs and preserves unrelated files unless clearFolder: true', async () => {
  // 1. Unit test sanitizeTabOverviewFilename + saveTabOverviewShotsToDisk in isolated tmpdir
  assert.equal(
    sanitizeTabOverviewFilename('Ramadan Lanterns Seamless Pattern'),
    'Ramadan_Lanterns_Seamless_Pattern'
  );
  assert.equal(sanitizeTabOverviewFilename('../evil/path.svg'), 'evil_path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-tab-overview-'));
  try {
    const existingUnrelated = path.join(tmpDir, 'keep_me_unrelated.jpg');
    fs.writeFileSync(existingUnrelated, 'keep');

    const saved = saveTabOverviewShotsToDisk(
      [
        { tabName: 'Ramadan Lanterns Seamless Pattern', dataUrl: TINY_JPEG_DATA_URL },
        { tabName: 'Ramadan Lanterns Seamless Pattern', dataUrl: TINY_JPEG_DATA_URL },
        { tabName: 'Nordic Lakeside Villa', dataUrl: TINY_JPEG_DATA_URL },
      ],
      { clearFolder: false, overrideDir: tmpDir }
    );
    assert.deepEqual(saved.files, [
      'Ramadan_Lanterns_Seamless_Pattern.jpg',
      'Ramadan_Lanterns_Seamless_Pattern_2.jpg',
      'Nordic_Lakeside_Villa.jpg',
    ]);
    assert.equal(
      fs.existsSync(existingUnrelated),
      true,
      'Unrelated file must NOT be deleted when clearFolder is false'
    );

    // Default (clearFolder omitted -> true) clears both files and leftover subdirectories
    const leftoverSub = path.join(tmpDir, 'stale_subdir');
    fs.mkdirSync(leftoverSub, { recursive: true });
    fs.writeFileSync(path.join(leftoverSub, 'nested.jpg'), 'stale');

    const cleared = saveTabOverviewShotsToDisk(
      [{ tabName: 'Clean Slate Art', dataUrl: TINY_JPEG_DATA_URL }],
      { overrideDir: tmpDir }
    );
    assert.deepEqual(cleared.files, ['Clean_Slate_Art.jpg']);
    assert.equal(
      fs.existsSync(existingUnrelated),
      false,
      'Unrelated file MUST be removed when clearFolder defaults to true'
    );
    assert.equal(
      fs.existsSync(leftoverSub),
      false,
      'Leftover subdirectory MUST be removed when clearFolder defaults to true'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. End-to-end MCP tool call for capture_tabs_overview (skips untouched empty tabs when tabIds omitted)
  const rig = await createLiveBridgeMcpRig(false);
  const createdOverviewFiles: string[] = [];
  const inspectionDir = getInspectionShotsDir();
  try {
    // tab_1 stays empty; create tab_2 and tab_3 with real artwork
    const t2 = await callToolJson<{ tab?: { id: string } }>(rig.mcpClient, 'create_document_tab', {
      name: 'Phase4 Test Lantern Pattern',
      isPattern: true,
    });
    assert.equal(t2.ok, true);
    await callToolJson(rig.mcpClient, 'upsert_layer', {
      tabId: t2.data!.tab!.id,
      id: 'Pattern_Motif',
      name: 'Pattern Motif',
      innerSvg: '<circle cx="100" cy="100" r="80" fill="#F59E0B"/>',
    });

    const t3 = await callToolJson<{ tab?: { id: string } }>(rig.mcpClient, 'create_document_tab', {
      name: 'Phase4 Test Coffee Mug',
    });
    assert.equal(t3.ok, true);
    await callToolJson(rig.mcpClient, 'upsert_layer', {
      tabId: t3.data!.tab!.id,
      id: 'Hero_Mug',
      name: 'Hero Mug',
      innerSvg: '<rect x="300" y="300" width="200" height="220" fill="#0EA5E9"/>',
    });

    fs.mkdirSync(inspectionDir, { recursive: true });
    const sentinelFile = path.join(inspectionDir, '_phase4_stale_sentinel.jpg');
    fs.writeFileSync(sentinelFile, 'stale');
    createdOverviewFiles.push(sentinelFile);

    // Explicit clearFolder: false preserves existing files
    const overviewKeepRes = await callToolJson<{
      files: string[];
      capturedTabs: Array<{ tabId: string; tabName: string; file: string }>;
      skippedEmptyTabs: Array<{ tabId: string; tabName: string }>;
    }>(rig.mcpClient, 'capture_tabs_overview', { clearFolder: false });

    assert.equal(overviewKeepRes.ok, true, `capture_tabs_overview failed: ${overviewKeepRes.error}`);
    assert.equal(
      fs.existsSync(sentinelFile),
      true,
      'clearFolder: false must preserve pre-existing files in inspection-shots/'
    );

    // Omitting clearFolder defaults to true and wipes old files before saving
    const overviewRes = await callToolJson<{
      files: string[];
      capturedTabs: Array<{ tabId: string; tabName: string; file: string }>;
      skippedEmptyTabs: Array<{ tabId: string; tabName: string }>;
    }>(rig.mcpClient, 'capture_tabs_overview', {});

    assert.equal(overviewRes.ok, true, `capture_tabs_overview failed: ${overviewRes.error}`);
    assert.equal(
      fs.existsSync(sentinelFile),
      false,
      'Default clearFolder: true must clear old files in inspection-shots/ before saving'
    );
    assert.equal(
      overviewRes.data?.skippedEmptyTabs.length,
      1,
      'Empty tab_1 should be skipped when tabIds omitted'
    );
    assert.equal(overviewRes.data?.skippedEmptyTabs[0].tabId, 'tab_1');
    assert.deepEqual(overviewRes.data?.files, [
      'Phase4_Test_Lantern_Pattern.jpg',
      'Phase4_Test_Coffee_Mug.jpg',
    ]);

    for (const f of overviewRes.data?.files ?? []) {
      const fullPath = path.join(inspectionDir, f);
      createdOverviewFiles.push(fullPath);
      assert.equal(fs.existsSync(fullPath), true, `Expected overview file on disk: ${fullPath}`);
    }
  } finally {
    for (const fullPath of createdOverviewFiles) {
      try {
        if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
      } catch {
        // ignore cleanup errors
      }
    }
    await rig.cleanup();
  }
});

// =========================================================================
// (e) Pattern Edge-Bleed Audit Exemption & Clean Artboard Clipping on Export
// =========================================================================

test('(e) Pattern documents exempt edge-bleed false positives in audits while cleanly clipping on SVG export', () => {
  const patternSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000" width="5334" height="3000" data-vm-pattern="true">
  <defs/>
  <g id="BG_Backdrop"><rect x="0" y="0" width="5334" height="3000" fill="#0F172A"/></g>
  <g id="Pattern_Tile_Edge_Left"><circle cx="-40" cy="1500" r="120" fill="#F59E0B"/></g>
  <g id="Pattern_Tile_Edge_Right" transform="translate(5300, 1500)"><circle cx="0" cy="0" r="120" fill="#F59E0B"/></g>
  <g id="Pattern_Tile_Edge_Top"><rect x="2600" y="-60" width="160" height="140" fill="#38BDF8"/></g>
</svg>`;

  assert.equal(isPatternSvgDocument(patternSvg), true);

  // Stock audit must emit ZERO OUT_OF_BOUNDS_GEOMETRY and ZERO ARTBOARD_BLEED_CLIP_OR_RECT
  const stockReport = runStockAudit(
    patternSvg,
    { width: 5334, height: 3000 },
    undefined,
    undefined,
    { documentName: 'Ramadan Lanterns Seamless Pattern' }
  );
  const oobIssues = stockReport.issues.filter(
    (i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY' || i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT'
  );
  assert.deepEqual(oobIssues, [], `Pattern must not trigger OOB/bleed warnings: ${JSON.stringify(oobIssues)}`);
  assert.equal(stockReport.hazardCount.fail, 0);

  // Seam audit must emit ZERO OUT_OF_BOUNDS defects
  const seamReport = runSeamAudit(
    patternSvg,
    { width: 5334, height: 3000 },
    extractLayers(patternSvg),
    [
      { layerId: 'Pattern_Tile_Edge_Left', x: -160, y: 1380, width: 240, height: 240 },
      { layerId: 'Pattern_Tile_Edge_Right', x: 5180, y: 1380, width: 240, height: 240 },
    ],
    undefined,
    { documentName: 'Ramadan Lanterns Seamless Pattern' }
  );
  const seamOob = seamReport.defects.filter((d) => d.type === 'OUT_OF_BOUNDS');
  assert.deepEqual(seamOob, [], `Seam audit must exempt pattern edge bleed: ${JSON.stringify(seamOob)}`);

  // Real stock hazards (<filter>) MUST still fail even on pattern documents
  const badPatternSvg = patternSvg.replace('<defs/>', '<defs><filter id="blur1"/></defs>');
  const badReport = runStockAudit(
    badPatternSvg,
    { width: 5334, height: 3000 },
    undefined,
    undefined,
    { documentName: 'Ramadan Lanterns Seamless Pattern' }
  );
  assert.ok(badReport.hazardCount.fail > 0);
  assert.ok(badReport.issues.some((i) => i.code === 'SVG_FILTER_EFFECT'));

  // Name-only detection (without data-vm-pattern attribute) must also work
  const namedOnlyPatternSvg = patternSvg.replace(' data-vm-pattern="true"', '');
  assert.equal(isPatternSvgDocument(namedOnlyPatternSvg, 'Botanical Seamless Pattern'), true);
  const namedReport = runStockAudit(
    namedOnlyPatternSvg,
    { width: 5334, height: 3000 },
    undefined,
    undefined,
    { documentName: 'Botanical Seamless Pattern' }
  );
  assert.equal(
    namedReport.issues.some((i) => i.code === 'OUT_OF_BOUNDS_GEOMETRY'),
    false,
    'Pattern document detected by title must be exempt from OUT_OF_BOUNDS_GEOMETRY'
  );

  // Clean export with clipToArtboard: true MUST clip overflowing pattern groups (including transformed right tile) to [0,0,5334,3000]
  const exported = prepareExportSvg(patternSvg, {
    backgroundMode: 'preserve',
    backgroundColor: '#0F172A',
    clipToArtboard: true,
  });
  assert.ok(
    exported.includes('id="Artboard_Clip"'),
    'Exported pattern SVG must define #Artboard_Clip'
  );
  assert.ok(
    exported.includes('width="5334"') && exported.includes('height="3000"'),
    'Exported #Artboard_Clip rect must match [0, 0, 5334, 3000]'
  );
  assert.equal(
    exported.includes('data-vm-pattern'),
    false,
    'Internal data-vm-pattern studio attribute must be stripped from commercial export'
  );
  // Transformed edge tile must also be wrapped by the artboard clip
  const clipIdx = exported.indexOf('clip-path="url(#Artboard_Clip)"');
  const rightTileIdx = exported.indexOf('id="Pattern_Tile_Edge_Right"');
  assert.ok(clipIdx !== -1 && rightTileIdx > clipIdx, 'Transformed edge-bleeding pattern tile must be inside #Artboard_Clip');
});

// =========================================================================
// (f) Untouched Empty Tabs Never Saved to Gallery on Open or Close + Follow AI Store Actions
// =========================================================================

test('(f) Closing an untouched empty tab never saves it to Gallery; drawn tabs are archived safely', async () => {
  const { useStudioStore } = await import('../../src/store/useStudioStore.js');
  const { projectGallery } = await import('../../src/core/storage/projectGallery.js');

  const store = useStudioStore.getState();

  // 1. Create a brand-new untouched empty tab
  const emptyTab = store.createDocumentTab({ name: 'Blank Never Save Tab' });
  assert.equal(emptyTab.isEmpty, true);
  assert.equal(
    useStudioStore.getState().galleryProjects.some((p) => p.id === emptyTab.id),
    false,
    'Newly opened untouched empty tab must NOT be added to galleryProjects'
  );
  assert.equal(
    await projectGallery.getProject(emptyTab.id),
    null,
    'Newly opened untouched empty tab must NOT be persisted in projectGallery'
  );

  // Close the untouched empty tab -> still must NOT appear in Gallery
  useStudioStore.getState().closeDocumentTab(emptyTab.id);
  assert.equal(
    useStudioStore.getState().galleryProjects.some((p) => p.id === emptyTab.id),
    false,
    'Closing untouched empty tab must NOT save it to galleryProjects'
  );
  assert.equal(
    await projectGallery.getProject(emptyTab.id),
    null,
    'Closing untouched empty tab must NOT persist it to projectGallery'
  );

  // 2. Create a second tab, draw a layer on it -> MUST be saved to Gallery and remain after closing
  const drawnTab = useStudioStore.getState().createDocumentTab({ name: 'Saved Artwork Tab' });
  const drawRes = await useStudioStore.getState().dispatchCommand({
    type: 'upsert_layer',
    tabId: drawnTab.id,
    id: 'Hero_Circle',
    name: 'Hero Circle',
    innerSvg: '<circle cx="400" cy="300" r="120" fill="#10B981"/>',
  });
  assert.equal(drawRes.ok, true);
  assert.equal(
    useStudioStore.getState().galleryProjects.some((p) => p.id === drawnTab.id),
    true,
    'Tab with user/AI artwork MUST be archived in galleryProjects'
  );

  useStudioStore.getState().closeDocumentTab(drawnTab.id);
  assert.equal(
    useStudioStore.getState().galleryProjects.some((p) => p.id === drawnTab.id),
    true,
    'Closing a non-empty tab MUST keep it archived in galleryProjects'
  );

  // 3. Verify Follow AI toggle + recordAiTabActivity + jumpToAiActiveTab store behavior
  const tabA = useStudioStore.getState().createDocumentTab({ name: 'User View Tab' });
  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'AI Work Tab',
    activateInUi: false,
  });
  assert.equal(useStudioStore.getState().activeTabId, tabA.id);

  useStudioStore.getState().setFollowAiLive(false);
  assert.equal(useStudioStore.getState().followAiLive, false);
  useStudioStore.getState().recordAiTabActivity({
    tabId: tabB.id,
    tabName: 'AI Work Tab',
    action: 'update_layer',
    timestamp: Date.now(),
  });
  assert.equal(useStudioStore.getState().activeTabId, tabA.id, 'Follow AI OFF must keep user on tabA');
  assert.equal(useStudioStore.getState().aiActiveTabId, tabB.id);

  // Clicking the AI activity badge jumps once without enabling Follow AI
  useStudioStore.getState().jumpToAiActiveTab();
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);
  assert.equal(useStudioStore.getState().followAiLive, false);

  // Turning Follow AI ON follows subsequent AI activity automatically
  useStudioStore.getState().setFollowAiLive(true);
  useStudioStore.getState().recordAiTabActivity({
    tabId: tabA.id,
    tabName: 'User View Tab',
    action: 'switch_tab',
    timestamp: Date.now(),
  });
  assert.equal(useStudioStore.getState().activeTabId, tabA.id);
  assert.equal(useStudioStore.getState().followAiLive, true);

  // Manually clicking another tab while Follow AI is ON auto-pauses Follow AI without snapping back
  useStudioStore.getState().switchDocumentTab(tabB.id, { userInitiated: true });
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);
  assert.equal(
    useStudioStore.getState().followAiLive,
    false,
    'Manual tab click must auto-pause followAiLive'
  );
  assert.equal(
    useStudioStore.getState().aiActiveTabId,
    tabA.id,
    'Manual tab click must leave aiActiveTabId untouched'
  );

  // Subsequent AI edits on tabA must NOT snap the user back from tabB
  useStudioStore.getState().recordAiTabActivity({
    tabId: tabA.id,
    tabName: 'User View Tab',
    action: 'upsert_layer',
    timestamp: Date.now(),
  });
  assert.equal(
    useStudioStore.getState().activeTabId,
    tabB.id,
    'User must remain on manually clicked tabB after Follow AI auto-paused'
  );
});
