import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { loadMcpServerEnv } from '../src/envLoader.js';
import { getInspectionShotsDir } from '../src/inspectionManager.js';
import {
  configureHttpServerTimeouts,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  isValidOAuthRedirectUri,
  PayloadTooLargeError,
  readRawBody,
} from '../src/httpServer.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import { createBlankStudioSvg, extractLayers } from '../../src/core/document/svgEngine.js';
import { exportCleanSvg } from '../../src/core/export/exportCleanSvg.js';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSPECTION_DIR = getInspectionShotsDir();
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// =========================================================================
// 1. HTTP Server Utilities: readRawBody, PayloadTooLargeError, Timeouts & envLoader
// =========================================================================

test('httpServer helpers & envLoader: readRawBody parses stream, enforces maxBytes 413, configures timeouts, and loadMcpServerEnv is idempotent', async () => {
  // Normal stream read
  const okStream = Readable.from([Buffer.from('{"hello":'), Buffer.from('"world"}')]) as unknown as http.IncomingMessage;
  const raw = await readRawBody(okStream, 1024);
  assert.equal(raw, '{"hello":"world"}');

  // Oversized stream rejects with PayloadTooLargeError (413)
  const bigStream = Readable.from([Buffer.alloc(600, 65), Buffer.alloc(600, 66)]) as unknown as http.IncomingMessage;
  await assert.rejects(
    () => readRawBody(bigStream, 1000),
    (err: unknown) => err instanceof PayloadTooLargeError && err.statusCode === 413
  );

  // Server timeout configuration
  const dummyServer = http.createServer();
  configureHttpServerTimeouts(dummyServer);
  assert.equal(dummyServer.keepAliveTimeout, HTTP_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(dummyServer.headersTimeout, HTTP_HEADERS_TIMEOUT_MS);
  assert.equal(dummyServer.requestTimeout, HTTP_REQUEST_TIMEOUT_MS);
  assert.equal(dummyServer.timeout, 0);

  // envLoader is safe & idempotent even when mcp-server/.env does not exist
  loadMcpServerEnv();
  loadMcpServerEnv();

  // OAuth redirect_uri validation rejects javascript:/data:/malformed URIs and accepts http(s)
  assert.equal(isValidOAuthRedirectUri('https://example.com/oauth/callback'), true);
  assert.equal(isValidOAuthRedirectUri('http://127.0.0.1:8787/cb'), true);
  assert.equal(isValidOAuthRedirectUri('javascript:alert(1)'), false);
  assert.equal(isValidOAuthRedirectUri('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isValidOAuthRedirectUri('not a url'), false);
  assert.equal(isValidOAuthRedirectUri(''), false);
});

// =========================================================================
// 2. Real StreamableHTTP MCP Server Integration Test (JSON-RPC over HTTP)
// =========================================================================

test('StreamableHTTP MCP server: handles stateless JSON-RPC initialize + tools/list (all tools) over real HTTP', async () => {
  const bridge = new StudioWebSocketBridge(0);
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/mcp') {
      const raw = await readRawBody(req);
      const body = raw ? JSON.parse(raw) : undefined;
      const mcp = new McpServer(
        { name: 'VectorMotion Studio Test', version: '1.0.0' },
        { instructions: STUDIO_MCP_INSTRUCTIONS }
      );
      registerStudioTools(mcp, bridge);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close().catch(() => {});
        void mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    // 1) JSON-RPC initialize
    const initRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-test', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const initText = await initRes.text();
    assert.ok(initText.includes('VectorMotion Studio Test'));

    // 2) JSON-RPC tools/list
    const listRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(listText.includes('revolve_profile'));
    assert.ok(listText.includes('clip_layer_to_artboard'));
    assert.ok(listText.includes('create_water_reflection'));
    assert.ok(listText.includes('capture_tabs_overview'));
  } finally {
    bridge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// =========================================================================
// 3. Full App End-to-End Multi-Tab AI + Human Workflow over Live WS Bridge
// =========================================================================

test('Full App E2E: multi-tab AI build (revolve_profile + materialBands + rimSandwich + spline + water reflection + reorder_layers backdrop safety + outOfBounds -> clip_layer_to_artboard + 0 FAIL/WARN audit + Follow AI isolation + inspection batch + clean SVG export)', async () => {
  // Multi-tab simulated Studio host wired to REAL StudioCommandBus + REAL svgEngine + REAL stockAudit
  interface TabState {
    id: string;
    doc: StudioDocument;
    mode: 'illustration' | 'motion';
  }
  const makeDoc = (
    id: string,
    name: string,
    w: number,
    h: number,
    bg: string,
    isPattern?: boolean
  ): StudioDocument => ({
    id,
    name,
    artboard: {
      preset: 'stock_landscape_hd',
      width: w,
      height: h,
      backgroundColor: bg,
      backgroundMode: 'solid',
    },
    svgString: createBlankStudioSvg(w, h, bg, { isPattern }),
    layerMotions: {},
    lockedLayerIds: { BG_Backdrop: true },
    durationSec: 4,
    fps: 60,
    updatedAt: Date.now(),
  });

  const tabs = new Map<string, TabState>();
  const initialId = 'tab_user_home';
  tabs.set(initialId, {
    id: initialId,
    doc: makeDoc(initialId, 'User Home Canvas', 2000, 1200, '#0F172A'),
    mode: 'illustration',
  });

  // Decoupled state: uiSelectedTabId vs aiActiveTabId
  let uiSelectedTabId = initialId;
  let aiActiveTabId = initialId;
  let followAiLive = false;
  let tabCounter = 1;

  const commandBus = new StudioCommandBus({
    getDocument: (tabId?: string) => {
      const target = tabId && tabs.has(tabId) ? tabs.get(tabId)! : tabs.get(aiActiveTabId)!;
      return target.doc;
    },
    commitDocument: (nextDoc: StudioDocument, _recordHistory: boolean, tabId?: string) => {
      const targetId = tabId && tabs.has(tabId) ? tabId : nextDoc.id;
      const existing = tabs.get(targetId);
      if (existing) {
        existing.doc = nextDoc;
      }
    },
    getMode: () => 'illustration',
    setSelectedLayerIds: () => {},
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    shouldFollowAi: () => followAiLive,
    storage: {
      listAssets: async () => [],
      saveAsset: async () => {},
    },
    scene: {
      measureBoundingBoxes: (doc?: StudioDocument) => {
        const targetDoc = doc ?? tabs.get(aiActiveTabId)!.doc;
        const layers = extractLayers(targetDoc.svgString, {}, {});
        return layers.map((l) => {
          if (l.id === 'Overflow_Beam') {
            return {
              layerId: l.id,
              x: -240,
              y: 120,
              width: 2480,
              height: 140,
              outOfBounds: true,
            };
          }
          return {
            layerId: l.id,
            x: 100,
            y: 100,
            width: 600,
            height: 400,
            outOfBounds: false,
          };
        });
      },
      captureSnapshotBase64: async () => TINY_PNG_DATA_URL,
    },
    tabs: {
      listTabs: () =>
        Array.from(tabs.values()).map((t) => ({
          id: t.id,
          name: t.doc.name,
          width: t.doc.artboard.width,
          height: t.doc.artboard.height,
          active: t.id === uiSelectedTabId,
          aiActive: t.id === aiActiveTabId,
          layerCount: extractLayers(t.doc.svgString, {}, {}).length,
        })),
      createTab: (input) => {
        const id = `tab_ai_${tabCounter++}`;
        const w = input?.width ?? 2000;
        const h = input?.height ?? 1200;
        const bg = input?.backgroundColor ?? '#F8FAFC';
        const name = input?.name ?? `Untitled ${tabCounter}`;
        tabs.set(id, { id, doc: makeDoc(id, name, w, h, bg, input?.isPattern), mode: 'illustration' });
        aiActiveTabId = id;
        if (followAiLive || input?.activateInUi) {
          uiSelectedTabId = id;
        }
        return {
          id,
          name,
          width: w,
          height: h,
          active: id === uiSelectedTabId,
          aiActive: id === aiActiveTabId,
          layerCount: 1,
        };
      },
      switchTab: (tabId, options) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error(`Tab not found: ${tabId}`);
        aiActiveTabId = tabId;
        if (followAiLive || options?.activateInUi) {
          uiSelectedTabId = tabId;
        }
        return {
          id: t.id,
          name: t.doc.name,
          width: t.doc.artboard.width,
          height: t.doc.artboard.height,
          active: t.id === uiSelectedTabId,
          aiActive: t.id === aiActiveTabId,
          layerCount: extractLayers(t.doc.svgString, {}, {}).length,
        };
      },
      renameTab: (tabId, name) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error(`Tab not found: ${tabId}`);
        t.doc = { ...t.doc, name };
        return {
          id: t.id,
          name: t.doc.name,
          width: t.doc.artboard.width,
          height: t.doc.artboard.height,
          active: t.id === uiSelectedTabId,
          aiActive: t.id === aiActiveTabId,
          layerCount: extractLayers(t.doc.svgString, {}, {}).length,
        };
      },
      deleteTab: (tabId) => {
        tabs.delete(tabId);
        const remaining = Array.from(tabs.values());
        return {
          deletedTabId: tabId,
          activeTabId: uiSelectedTabId,
          remainingCount: remaining.length,
          tabs: remaining.map((t) => ({
            id: t.id,
            name: t.doc.name,
            width: t.doc.artboard.width,
            height: t.doc.artboard.height,
            active: t.id === uiSelectedTabId,
            aiActive: t.id === aiActiveTabId,
            layerCount: extractLayers(t.doc.svgString, {}, {}).length,
          })),
        };
      },
    },
  });

  // Start real HTTP + WS Bridge on ephemeral port
  const httpServer = http.createServer();
  const bridge = new StudioWebSocketBridge(0);
  bridge.start(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const wsUrl = `ws://127.0.0.1:${addr.port}`;

  // Connect real WS client acting as Studio Frontend
  const receivedActivityEvents: Array<{ tabId?: string; action?: string }> = [];
  const wsClient = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    wsClient.once('open', () => {
      wsClient.send(JSON.stringify({ kind: 'hello', client: 'E2E Test Frontend' }));
      resolve();
    });
    wsClient.once('error', reject);
  });
  wsClient.on('message', async (raw) => {
    const msg = JSON.parse(String(raw)) as {
      kind: string;
      requestId?: string;
      payload?: unknown;
      tabId?: string;
      action?: string;
    };
    if (msg.kind === 'ai:tab_activity') {
      receivedActivityEvents.push({ tabId: msg.tabId, action: msg.action });
      return;
    }
    if (msg.kind === 'execute_command') {
      const result: CommandExecutionResult = await commandBus.execute(msg.payload, { source: 'bridge' });
      wsClient.send(
        JSON.stringify({
          requestId: msg.requestId,
          kind: 'command_result',
          result,
        })
      );
    }
  });

  // Connect MCP Client <-> Server in-memory
  const mcpServer = new McpServer(
    { name: 'VectorMotion E2E', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(mcpServer, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'e2e-agent', version: '1.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await mcpClient.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text?: string }>)
      .map((c) => c.text ?? '')
      .join('\n');
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { isError: Boolean(res.isError), parsed };
  };

  const inspectionSubfolder = 'e2e_batch_tmp';
  const inspectionSubDir = path.join(INSPECTION_DIR, inspectionSubfolder);

  try {
    // STEP 1: AI creates Tab A (Hero Brass Kettle Scene) while Follow AI is OFF -> User stays on User Home Canvas!
    const tabARes = await call('create_document_tab', {
      name: 'Brass Kettle Editorial',
      width: 2000,
      height: 1200,
      backgroundColor: '#F6F1E9',
    });
    assert.equal(tabARes.isError, false);
    const tabAId = String((tabARes.parsed.tab as { id: string }).id);
    assert.equal(uiSelectedTabId, initialId, 'Follow AI OFF must keep user on their original tab');
    assert.equal(aiActiveTabId, tabAId);

    // STEP 2: AI builds a 3D multi-material kettle via revolve_profile (materialBands + automatic rimSandwich)
    const revRes = await call('revolve_profile', {
      tabId: tabAId,
      targetLayerId: 'Hero_Kettle',
      targetLayerName: 'Hero Brass Kettle',
      cx: 1000,
      baseY: 920,
      pitchDeg: 14,
      material: 'ceramic',
      baseColor: '#E7E5E4',
      materialBands: [
        { yStart: 0, yEnd: 60, material: 'brass', baseColor: '#C89B3C', seamShadow: true },
        { yStart: 240, yEnd: 295, material: 'brass', baseColor: '#B8862D', seamShadow: true },
      ],
      profile: [
        { y: 0, r: 150 },
        { y: 70, r: 175 },
        { y: 200, r: 160 },
        { y: 260, r: 110 },
        { y: 310, r: 118 },
      ],
    });
    assert.equal(revRes.isError, false, `revolve_profile failed: ${JSON.stringify(revRes.parsed)}`);
    assert.ok(revRes.parsed.rimSandwich, 'Open-top revolve_profile must emit rimSandwich geometry');

    // STEP 3: Add curved filled handle ribbon via spline_path + overflowing beam
    const splineRes = await call('spline_path', {
      tabId: tabAId,
      targetLayerId: 'Kettle_Handle',
      points: [
        { x: 1155, y: 680 },
        { x: 1265, y: 720 },
        { x: 1270, y: 825 },
        { x: 1160, y: 860 },
      ],
      closed: false,
      expandToFilledShape: true,
      strokeWidth: 18,
      fill: '#5C3A21',
    });
    assert.equal(splineRes.isError, false, `spline_path failed: ${JSON.stringify(splineRes.parsed)}`);

    const overflowRes = await call('upsert_layer', {
      tabId: tabAId,
      id: 'Overflow_Beam',
      name: 'Overflow Beam',
      innerSvg: '<rect x="-240" y="120" width="2480" height="140" fill="#E2E8F0" />',
    });
    assert.equal(overflowRes.isError, false);

    // STEP 4: AI calls reorder_layers omitting BG_Backdrop -> BG_Backdrop stays anchored at index 0 (NO occlusion!)
    const reorderRes = await call('reorder_layers', {
      tabId: tabAId,
      orderedLayerIds: ['Overflow_Beam', 'Hero_Kettle'],
    });
    assert.equal(reorderRes.isError, false);
    const topOrder = reorderRes.parsed.orderedLayerIds as string[];
    assert.equal(topOrder[0], 'BG_Backdrop', 'BG_Backdrop must stay pinned at index 0');
    assert.ok(Array.isArray(reorderRes.parsed.omittedLayerIds));
    assert.ok((reorderRes.parsed.omittedLayerIds as string[]).includes('BG_Backdrop'));

    // STEP 5: upsert_layer flags outOfBoundsLayers AND inspect_scene reports spatialDiagnostics.outOfBounds -> AI clips Overflow_Beam via clip_layer_to_artboard
    assert.ok(
      Array.isArray(overflowRes.parsed.outOfBoundsLayers) &&
        (overflowRes.parsed.outOfBoundsLayers as Array<{ layerId: string }>).some(
          (o) => o.layerId === 'Overflow_Beam'
        ),
      'upsert_layer must flag Overflow_Beam in outOfBoundsLayers'
    );
    const inspect1 = await call('inspect_scene', { tabId: tabAId });
    assert.equal(inspect1.isError, false);
    const spatialOutOfBounds = (
      inspect1.parsed.spatialDiagnostics as { outOfBounds?: string[] } | undefined
    )?.outOfBounds;
    assert.ok(
      Array.isArray(spatialOutOfBounds) && spatialOutOfBounds.includes('Overflow_Beam'),
      'inspect_scene must report Overflow_Beam in spatialDiagnostics.outOfBounds'
    );

    const clipRes = await call('clip_layer_to_artboard', {
      tabId: tabAId,
      layerId: 'Overflow_Beam',
    });
    assert.equal(clipRes.isError, false);

    // STEP 6: Run Stock Audit on Tab A -> MUST pass with 0 FAIL and 0 WARN!
    const tabADoc = tabs.get(tabAId)!.doc;
    const auditA = runStockAudit(tabADoc.svgString, tabADoc.artboard, []);
    const actionableA = auditA.issues.filter((i) => i.severity === 'FAIL' || i.severity === 'WARN');
    assert.equal(
      actionableA.length,
      0,
      `E2E Hero Kettle scene must pass stock audit with 0 FAIL/WARN, got: ${actionableA.map((i) => `${i.code}: ${i.message}`).join(' | ')}`
    );

    // STEP 7: AI creates Tab B (Seamless Pattern) and runs multi-tab visual inspection with subfolder + clearFolder:false
    const tabBRes = await call('create_document_tab', {
      name: 'Tile Pattern',
      width: 1000,
      height: 1000,
      backgroundColor: '#1E293B',
      isPattern: true,
    });
    assert.equal(tabBRes.isError, false);
    const tabBId = String((tabBRes.parsed.tab as { id: string }).id);
    await call('upsert_layer', {
      tabId: tabBId,
      id: 'Tile_Motif',
      innerSvg: '<circle cx="500" cy="500" r="180" fill="#F59E0B" />',
    });

    const shotA = await call('request_visual_inspection', {
      tabId: tabAId,
      clearFolder: false,
      shots: [{ label: 'kettle_full', mode: 'full' }],
    });
    assert.equal(shotA.isError, false);

    const shotB = await call('request_visual_inspection', {
      tabId: tabBId,
      clearFolder: false,
      shots: [{ label: 'pattern_full', mode: 'full' }],
    });
    assert.equal(shotB.isError, false);

    // Both multi-tab shots must coexist flat in inspection-shots/
    assert.ok(fs.existsSync(INSPECTION_DIR));
    const shotAFiles = (shotA.parsed.files as string[]) ?? [];
    const shotBFiles = (shotB.parsed.files as string[]) ?? [];
    assert.equal(shotAFiles.length, 1);
    assert.equal(shotBFiles.length, 1);
    assert.ok(fs.existsSync(path.join(INSPECTION_DIR, shotAFiles[0])));
    assert.ok(fs.existsSync(path.join(INSPECTION_DIR, shotBFiles[0])));

    // STEP 8: Export clean EPS-10 SVG for Tab A and verify zero Studio metadata / valid viewBox
    const exportedSvg = exportCleanSvg(tabADoc.svgString, {
      clipToArtboard: true,
      backgroundColor: tabADoc.artboard.backgroundColor,
    });
    assert.ok(!exportedSvg.includes('data-vm-'));
    assert.ok(exportedSvg.includes('viewBox="0 0 2000 1200"'));

    // Verify ai:tab_activity events streamed to frontend over live WebSocket
    assert.ok(receivedActivityEvents.length >= 2);
  } finally {
    // Clean up temporary inspection subfolder
    try {
      fs.rmSync(inspectionSubDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    await mcpClient.close().catch(() => {});
    await mcpServer.close().catch(() => {});
    wsClient.close();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
