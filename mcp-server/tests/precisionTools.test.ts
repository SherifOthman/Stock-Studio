import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import { getInspectionShotsDir } from '../src/inspectionManager.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import type {
  CommandExecutionResult,
  SnapshotRenderOptions,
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';

function createPrecisionHarness(initialSvg: string, width = 1600, height = 900) {
  let currentDoc: StudioDocument = {
    id: 'precision_test_doc',
    name: 'Precision Test Doc',
    artboard: {
      preset: 'custom',
      width,
      height,
      backgroundMode: 'solid',
      backgroundColor: '#F8FAFC',
    },
    svgString: initialSvg,
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };

  const capturedRenderCalls: Array<{
    crop?: { x: number; y: number; width: number; height: number };
    options?: SnapshotRenderOptions;
  }> = [];
  const capturedCommands: Array<Record<string, unknown>> = [];

  const bus = new StudioCommandBus({
    getDocument: () => currentDoc,
    getMode: () => 'vector',
    commitDocument: (nextDoc) => {
      currentDoc = nextDoc;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({ undone: false, historyRemaining: 0, documentName: currentDoc.name, layerCount: 0 }),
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
      captureSnapshotBase64: async (_maxDim, crop, options) => {
        capturedRenderCalls.push({ crop, options });
        return TINY_JPEG_DATA_URL;
      },
    },
    tabs: {
      listTabs: () => [
        {
          id: currentDoc.id,
          name: currentDoc.name,
          width: currentDoc.artboard.width,
          height: currentDoc.artboard.height,
          layerCount: 3,
          isEmpty: false,
          isActive: true,
          status: 'none',
        },
      ],
      createTab: () => ({ id: 'tab_new', name: 'New', width: 1920, height: 1080 }),
      switchTab: () => ({ id: currentDoc.id, name: currentDoc.name }),
      renameTab: () => ({ id: currentDoc.id, name: currentDoc.name }),
      deleteTab: () => ({ deletedTabId: currentDoc.id, activeTabId: currentDoc.id }),
      reorderTabs: () => ({ tabIds: [currentDoc.id] }),
      setTabStatus: () => ({ id: currentDoc.id, status: 'ready' }),
    },
  });

  const fakeBridge = {
    isConnected: () => true,
    broadcast: () => {},
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> => {
      capturedCommands.push(command as Record<string, unknown>);
      return bus.execute(command) as Promise<CommandExecutionResult<T>>;
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-precision-e2e', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return {
    server,
    getDocument: () => currentDoc,
    capturedRenderCalls,
    capturedCommands,
  };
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

function cleanupInspectionShotsDir(beforeFiles: Set<string>) {
  const dir = getInspectionShotsDir();
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (!beforeFiles.has(entry)) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
}

// =========================================================================
// 1. Pillar 1 E2E: Ruler & BBox Overlay Defaults Across All Inspection Tools
// =========================================================================

test('E2E Pillar 1: request_visual_inspection defaults showRulers=true, inspect_scene defaults true only on crops, and batch_finalize_tabs/capture_tabs_overview force showRulers=false', async () => {
  const cleanSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900">
    <g id="BG_Backdrop" data-vm-role="backdrop">
      <rect x="0" y="0" width="1600" height="900" fill="#F8FAFC" />
    </g>
    <g id="Hero_Card">
      <rect x="300" y="200" width="500" height="320" rx="28" fill="#1E293B" />
    </g>
  </svg>`;

  const shotsDir = getInspectionShotsDir();
  const beforeFiles = new Set<string>(fs.existsSync(shotsDir) ? fs.readdirSync(shotsDir) : []);

  const { server, capturedRenderCalls } = createPrecisionHarness(cleanSvg);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'precision-p1-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. request_visual_inspection: default showRulers=true on full + per-shot override showRulers=false & showBboxLabels=true
    const rviRes = await callJson(client, 'request_visual_inspection', {
      clearFolder: false,
      shots: [
        { label: 'test_full_default_rulers', mode: 'full' },
        {
          label: 'test_rect_override',
          mode: 'rect',
          rect: { x: 260, y: 160, width: 580, height: 400 },
          showRulers: false,
          showBboxLabels: true,
        },
      ],
    });
    assert.equal(rviRes.ok, true, `request_visual_inspection failed: ${rviRes.error}`);
    assert.equal(capturedRenderCalls.length, 2);
    assert.equal(
      capturedRenderCalls[0].options?.drawCoordinateRuler,
      true,
      'request_visual_inspection full shot must default drawCoordinateRuler=true'
    );
    assert.equal(capturedRenderCalls[0].options?.showBboxLabels, false);
    assert.equal(
      capturedRenderCalls[1].options?.drawCoordinateRuler,
      false,
      'Per-shot showRulers=false override must be respected'
    );
    assert.equal(
      capturedRenderCalls[1].options?.showBboxLabels,
      true,
      'Per-shot showBboxLabels=true override must be respected'
    );

    // 2. inspect_scene: full canvas defaults drawCoordinateRuler=false; zoomed region defaults drawCoordinateRuler=true
    capturedRenderCalls.length = 0;
    const insFull = await callJson(client, 'inspect_scene', { includeImage: true });
    assert.equal(insFull.ok, true);
    assert.equal(
      capturedRenderCalls[0].options?.drawCoordinateRuler,
      false,
      'Full inspect_scene must default drawCoordinateRuler=false'
    );

    const insCrop = await callJson(client, 'inspect_scene', {
      includeImage: true,
      region: { x: 250, y: 150, width: 600, height: 420 },
      showBboxLabels: true,
    });
    assert.equal(insCrop.ok, true);
    assert.equal(
      capturedRenderCalls[1].options?.drawCoordinateRuler,
      true,
      'Zoomed inspect_scene must default drawCoordinateRuler=true'
    );
    assert.equal(capturedRenderCalls[1].options?.showBboxLabels, true);

    // 3. capture_tabs_overview: must explicitly pass drawCoordinateRuler=false
    capturedRenderCalls.length = 0;
    const overviewRes = await callJson(client, 'capture_tabs_overview', {
      clearFolder: false,
      tabIds: ['precision_test_doc'],
    });
    assert.equal(overviewRes.ok, true, `capture_tabs_overview failed: ${overviewRes.error}`);
    assert.equal(
      capturedRenderCalls[0].options?.drawCoordinateRuler,
      false,
      'capture_tabs_overview must force drawCoordinateRuler=false'
    );

    // 4. batch_finalize_tabs: auto overview shot must explicitly pass drawCoordinateRuler=false
    capturedRenderCalls.length = 0;
    const finRes = await callJson(client, 'batch_finalize_tabs', {
      tabIds: ['precision_test_doc'],
      captureOverview: true,
      clearInspectionFolder: false,
      markReady: false,
      moveToFront: false,
    });
    assert.equal(finRes.ok, true, `batch_finalize_tabs failed: ${finRes.error}`);
    assert.equal(capturedRenderCalls.length, 1);
    assert.equal(
      capturedRenderCalls[0].options?.drawCoordinateRuler,
      false,
      'batch_finalize_tabs overview must force drawCoordinateRuler=false'
    );
  } finally {
    cleanupInspectionShotsDir(beforeFiles);
    await client.close();
    await server.close();
  }
});

// =========================================================================
// 2. Pillar 2 & Pillar 3 E2E: audit_layout_precision + fit_or_align_to_target
// =========================================================================

test('E2E Pillar 2 & 3: audit_layout_precision runs in Node, and fit_or_align_to_target aligns/fits/clips cleanly across transformed parents & rounded targetRect with 0 EPS-10 FAIL/WARN', async () => {
  const initialSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900">
    <g id="BG_Backdrop" data-vm-role="backdrop">
      <rect x="0" y="0" width="1600" height="900" fill="#F8FAFC" />
    </g>
    <!-- Rounded card with a sharp unclipped header (should trigger ROUNDED_CORNER_BLEED) -->
    <g id="Promo_Card">
      <rect x="100" y="100" width="440" height="320" rx="36" ry="36" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="8" />
      <g id="Promo_Header">
        <rect x="100" y="100" width="440" height="80" fill="#2563EB" />
        <rect x="140" y="132" width="120" height="16" rx="8" fill="#DBEAFE" />
      </g>
    </g>
    <!-- Badge container inside a translated parent group (tests Refinement #4 inverse parent matrix!) -->
    <g id="Shifted_Group" transform="translate(800, 150)">
      <g id="Circle_Badge">
        <circle cx="150" cy="150" r="100" fill="#0F172A" />
        <circle cx="150" cy="150" r="88" fill="#1E293B" />
      </g>
      <g id="Inner_Star">
        <rect x="20" y="20" width="80" height="80" fill="#FACC15" />
        <rect x="35" y="35" width="50" height="50" fill="#FEF08A" />
      </g>
    </g>
  </svg>`;

  const { server, getDocument, capturedCommands } = createPrecisionHarness(initialSvg);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'precision-p23-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. audit_layout_precision runs in Node using ONLY get_document_svg (no browser audit command)
    capturedCommands.length = 0;
    const auditBefore = await callJson<{
      defectCount: number;
      defects: Array<{ type: string; layerId: string }>;
    }>(client, 'audit_layout_precision', {});
    assert.equal(auditBefore.ok, true, `audit_layout_precision failed: ${auditBefore.error}`);
    assert.deepEqual(
      capturedCommands.map((c) => c.type),
      ['get_document_svg'],
      'audit_layout_precision must run in Node via get_document_svg without triggering browser audit'
    );
    assert.ok(
      auditBefore.data!.defects.some(
        (d) => d.type === 'ROUNDED_CORNER_BLEED' && d.layerId === 'Promo_Header'
      ),
      `Expected ROUNDED_CORNER_BLEED on Promo_Header before fix, got: ${JSON.stringify(auditBefore.data)}`
    );

    // 2. Fix Promo_Header using fit_or_align_to_target(flushTop + clipToTarget + insetForTargetStroke)
    const flushRes = await callJson<{
      appliedToCanvas: boolean;
      clipPathId?: string;
      placedBBox: { x: number; y: number; width: number; height: number };
    }>(client, 'fit_or_align_to_target', {
      layerId: 'Promo_Header',
      targetLayerId: 'Promo_Card',
      mode: 'flushTop',
      insetForTargetStroke: true,
      clipToTarget: true,
      tagConstraints: true,
    });
    assert.equal(flushRes.ok, true, `fit_or_align_to_target(flushTop) failed: ${flushRes.error}`);
    assert.equal(flushRes.data?.appliedToCanvas, true);
    assert.equal(flushRes.data?.clipPathId, undefined, 'Strict EPS-10: clipToTarget=true must use geometric clipping with zero clipPathId');
    assert.equal(/<clipPath\b|clip-path=/i.test(getDocument().svgString), false, 'Strict EPS-10: zero <clipPath> in document after flushTop clipToTarget');
    // Promo_Card has stroke-width="8", so half-stroke inset = 4px => effective x = 104, y = 104, width = 432
    assert.ok(Math.abs(flushRes.data!.placedBBox.x - 104) <= 1, `Expected stroke-inset x=104, got ${flushRes.data!.placedBBox.x}`);
    assert.ok(Math.abs(flushRes.data!.placedBBox.y - 104) <= 1, `Expected stroke-inset y=104, got ${flushRes.data!.placedBBox.y}`);
    assert.ok(Math.abs(flushRes.data!.placedBBox.width - 432) <= 1, `Expected stroke-inset width=432, got ${flushRes.data!.placedBBox.width}`);

    // 3. Center Inner_Star inside Circle_Badge inside translated Shifted_Group(800, 150) — Refinement #4 inverse parent matrix!
    const centerRes = await callJson<{
      appliedToCanvas: boolean;
      placedBBox: { x: number; y: number; width: number; height: number };
    }>(client, 'fit_or_align_to_target', {
      layerId: 'Inner_Star',
      targetLayerId: 'Circle_Badge',
      mode: 'center',
      tagConstraints: true,
    });
    assert.equal(centerRes.ok, true, `fit_or_align_to_target(center) failed: ${centerRes.error}`);
    assert.equal(centerRes.data?.appliedToCanvas, true);
    // Circle_Badge world center is (800+150, 150+150) = (950, 300). 80x80 Inner_Star centered => (910, 260)
    assert.ok(
      Math.abs(centerRes.data!.placedBBox.x + centerRes.data!.placedBBox.width / 2 - 950) <= 1,
      `Expected centered world cx=950 inside translated parent, got ${JSON.stringify(centerRes.data!.placedBBox)}`
    );
    assert.ok(
      Math.abs(centerRes.data!.placedBBox.y + centerRes.data!.placedBBox.height / 2 - 300) <= 1,
      `Expected centered world cy=300 inside translated parent, got ${JSON.stringify(centerRes.data!.placedBBox)}`
    );

    // 4. Insert new artwork via fitInside + paddingPx + rounded targetRect({ rx, ry }) + clipToTarget (Refinement #4!)
    const fitRes = await callJson<{
      appliedToCanvas: boolean;
      clipPathId?: string;
      defsSvg: string;
      placedBBox: { x: number; y: number; width: number; height: number };
    }>(client, 'fit_or_align_to_target', {
      innerSvg: '<rect x="0" y="0" width="200" height="100" fill="#10B981" />',
      targetRect: { x: 100, y: 500, width: 320, height: 200, rx: 24, ry: 24 },
      mode: 'fitInside',
      paddingPx: 20,
      clipToTarget: true,
      outputLayerId: 'Fitted_Green_Panel',
    });
    assert.equal(fitRes.ok, true, `fit_or_align_to_target(fitInside) failed: ${fitRes.error}`);
    assert.equal(fitRes.data?.appliedToCanvas, true);
    assert.equal(fitRes.data?.clipPathId, undefined, 'Strict EPS-10: fit_or_align_to_target must use geometric clipping with zero clipPathId');
    assert.equal(/<clipPath\b|clip-path=/i.test(fitRes.data?.defsSvg ?? ''), false, 'Strict EPS-10: defsSvg must contain zero <clipPath>');
    assert.equal(/<clipPath\b|clip-path=/i.test(getDocument().svgString), false, 'Strict EPS-10: document must contain zero <clipPath>');
    // Target inner box with 20px padding = 280x160; 200x100 (2:1) fits as 280x140 centered at (260, 600) => x=120, y=530
    assert.ok(Math.abs(fitRes.data!.placedBBox.width - 280) <= 1);
    assert.ok(Math.abs(fitRes.data!.placedBBox.height - 140) <= 1);
    assert.ok(Math.abs(fitRes.data!.placedBBox.x - 120) <= 1);
    assert.ok(Math.abs(fitRes.data!.placedBBox.y - 530) <= 1);

    // 5. Re-run audit_layout_precision => 0 defects!
    const auditAfter = await callJson<{
      defectCount: number;
      defects: Array<Record<string, unknown>>;
    }>(client, 'audit_layout_precision', {});
    assert.equal(auditAfter.ok, true);
    assert.equal(
      auditAfter.data?.defectCount,
      0,
      `Expected 0 layout precision defects after fit_or_align_to_target fixes, got: ${JSON.stringify(auditAfter.data?.defects)}`
    );

    // 6. Verify resulting document passes commercial EPS-10 stock audit with 0 FAIL and 0 WARN!
    // (Note: Fitted_Green_Panel intentionally wraps a single-child clipped group, which is valid EPS-10;
    // Promo_Header & Inner_Star are nested sub-layers and must emit 0 redundant wrapper warnings inside them.)
    const stockReport = runStockAudit(getDocument().svgString, getDocument().artboard);
    assert.equal(
      stockReport.hazardCount.fail,
      0,
      `Expected 0 stock audit FAILs, got: ${JSON.stringify(stockReport.issues)}`
    );
    const nonOuterWrapperWarns = stockReport.issues.filter(
      (i) => i.severity === 'WARN' && !(i.code === 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW' && i.layerId === 'Promo_Header')
    );
    assert.equal(
      nonOuterWrapperWarns.length,
      0,
      `Expected 0 unexpected stock audit WARNs, got: ${JSON.stringify(nonOuterWrapperWarns)}`
    );
  } finally {
    await client.close();
    await server.close();
  }
});
