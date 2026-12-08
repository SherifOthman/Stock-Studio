import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { registerStudioTools } from '../src/tools.js';

const TINY_JPEG_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function startTestMcpEnv(
  onBrowserCommand: (command: Record<string, unknown>) => { ok: boolean; data?: unknown; error?: string }
): Promise<{
  client: Client;
  bridge: StudioWebSocketBridge;
  receivedCommands: Array<Record<string, unknown>>;
  tabActivities: Array<Record<string, unknown>>;
  cleanup: () => Promise<void>;
}> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const bridge = new StudioWebSocketBridge(port);
  bridge.start(server);

  const receivedCommands: Array<Record<string, unknown>> = [];
  const tabActivities: Array<Record<string, unknown>> = [];

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      kind?: string;
      requestId?: string;
      payload?: Record<string, unknown>;
      tabId?: string;
      action?: string;
    };
    if (msg.kind === 'ai:tab_activity') {
      tabActivities.push(msg as Record<string, unknown>);
      return;
    }
    if (msg.kind === 'execute_command' && msg.requestId && msg.payload) {
      receivedCommands.push(msg.payload);
      const outcome = onBrowserCommand(msg.payload);
      ws.send(
        JSON.stringify({
          kind: 'command_result',
          requestId: msg.requestId,
          result: {
            ok: outcome.ok,
            commandType: String(msg.payload.type ?? 'unknown'),
            ...(outcome.ok ? { data: outcome.data } : { error: outcome.error }),
          },
        })
      );
    }
  });

  const mcpServer = new McpServer({ name: 'vectormotion-test', version: '1.0.0' });
  registerStudioTools(mcpServer, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'gallery-test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    bridge,
    receivedCommands,
    tabActivities,
    cleanup: async () => {
      await client.close();
      await mcpServer.close();
      ws.close();
      bridge.close();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('MCP Gallery tools: exposes list/inspect/open gallery tools and NEVER exposes any gallery deletion tool', async () => {
  const env = await startTestMcpEnv(() => ({ ok: true, data: {} }));
  try {
    const listed = await env.client.listTools();
    const names = listed.tools.map((t) => t.name);

    assert.ok(names.includes('list_gallery_projects'), 'list_gallery_projects must be registered');
    assert.ok(names.includes('inspect_gallery_project'), 'inspect_gallery_project must be registered');
    assert.ok(names.includes('open_gallery_project'), 'open_gallery_project must be registered');

    const forbiddenGalleryDeleteTools = names.filter((n) =>
      /(delete|remove|clear|purge|destroy|wipe).*gallery|gallery.*(delete|remove|clear|purge|destroy|wipe)/i.test(n)
    );
    assert.deepEqual(
      forbiddenGalleryDeleteTools,
      [],
      `MCP must NEVER expose gallery delete tools, found: ${forbiddenGalleryDeleteTools.join(', ')}`
    );
  } finally {
    await env.cleanup();
  }
});

test('MCP Gallery tools: list_gallery_projects returns inline thumbnail image blocks + structured catalog JSON', async () => {
  const env = await startTestMcpEnv((cmd) => {
    if (cmd.type === 'list_gallery_projects') {
      return {
        ok: true,
        data: {
          totalInGallery: 2,
          matchedCount: 2,
          returnedCount: 2,
          openCount: 1,
          closedCount: 1,
          projects: [
            {
              id: 'proj_lantern',
              name: 'Golden Lantern',
              width: 5334,
              height: 3000,
              isOpenInTab: false,
              isActiveUiTab: false,
              layerCount: 8,
              topLevelLayers: ['BG_Sky', 'Hero_Lantern'],
              dominantColors: ['#F59E0B', '#0F172A'],
            },
            {
              id: 'proj_oasis',
              name: 'Desert Oasis',
              width: 5334,
              height: 3000,
              isOpenInTab: true,
              isActiveUiTab: true,
              layerCount: 6,
              topLevelLayers: ['BG_Dunes', 'Hero_Palms'],
              dominantColors: ['#10B981', '#FDE68A'],
            },
          ],
          thumbnails: [
            {
              projectId: 'proj_lantern',
              name: 'Golden Lantern',
              dataUrl: TINY_JPEG_DATA_URL,
              width: 5334,
              height: 3000,
            },
          ],
        },
      };
    }
    return { ok: true, data: {} };
  });

  try {
    const res = await env.client.callTool({
      name: 'list_gallery_projects',
      arguments: { includeThumbnails: true, maxThumbnails: 4 },
    });

    assert.notEqual(res.isError, true);
    const content = res.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    const imageBlocks = content.filter((b) => b.type === 'image');
    const textBlocks = content.filter((b) => b.type === 'text');

    assert.equal(imageBlocks.length, 1, 'Expected inline JPEG thumbnail image block');
    assert.equal(imageBlocks[0].mimeType, 'image/jpeg');
    assert.ok((imageBlocks[0].data ?? '').length > 20);

    assert.equal(textBlocks.length, 1);
    const parsed = JSON.parse(textBlocks[0].text ?? '{}') as {
      totalInGallery: number;
      projects: Array<{ id: string; isOpenInTab: boolean }>;
      thumbnailOrder: Array<{ index: number; projectId: string }>;
      note: string;
    };
    assert.equal(parsed.totalInGallery, 2);
    assert.equal(parsed.projects.length, 2);
    assert.equal(parsed.thumbnailOrder[0].projectId, 'proj_lantern');
    assert.match(parsed.note, /deletion is permanently disabled/i);
  } finally {
    await env.cleanup();
  }
});

test('MCP Gallery tools: inspect_gallery_project returns BOTH preview image block AND full SVG code + metadata JSON', async () => {
  const sampleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000"><g id="Hero_Lantern"><rect x="2000" y="600" width="1200" height="1600" fill="#F59E0B" /></g></svg>';

  const env = await startTestMcpEnv((cmd) => {
    if (cmd.type === 'inspect_gallery_project') {
      return {
        ok: true,
        data: {
          project: {
            id: 'proj_lantern',
            name: 'Golden Lantern',
            isOpenInTab: false,
            isActiveUiTab: false,
          },
          artboard: { width: 5334, height: 3000 },
          layerCount: 1,
          layers: [{ id: 'Hero_Lantern', name: 'Hero Lantern', parentId: null }],
          svgCode: sampleSvg,
          totalSvgChars: sampleSvg.length,
          svgTruncated: false,
          audit: { passCount: 10, warnCount: 0, failCount: 0 },
          seamAudit: { issueCount: 0 },
          snapshotBase64: TINY_JPEG_DATA_URL,
        },
      };
    }
    return { ok: true, data: {} };
  });

  try {
    // Missing projectId & name -> clean validation error
    const badRes = await env.client.callTool({
      name: 'inspect_gallery_project',
      arguments: {},
    });
    assert.equal(badRes.isError, true);

    // Valid call -> returns BOTH image and text (SVG code + metadata)
    const okRes = await env.client.callTool({
      name: 'inspect_gallery_project',
      arguments: { projectId: 'proj_lantern', includeImage: true, includeSvgCode: true },
    });
    assert.notEqual(okRes.isError, true);

    const content = okRes.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    const imgBlock = content.find((b) => b.type === 'image');
    const txtBlock = content.find((b) => b.type === 'text');

    assert.ok(imgBlock, 'inspect_gallery_project must include rendered image block');
    assert.equal(imgBlock.mimeType, 'image/jpeg');
    assert.ok(txtBlock, 'inspect_gallery_project must include structured text JSON block');

    const meta = JSON.parse(txtBlock.text ?? '{}') as {
      svgCode: string;
      snapshotBase64?: string;
      layers: Array<{ id: string }>;
      audit: { failCount: number };
    };
    assert.equal(meta.snapshotBase64, undefined, 'Raw base64 must be stripped from JSON text block');
    assert.equal(meta.svgCode, sampleSvg, 'Full SVG code must be present for non-image MCP clients');
    assert.equal(meta.layers[0].id, 'Hero_Lantern');
    assert.equal(meta.audit.failCount, 0);
  } finally {
    await env.cleanup();
  }
});

test('MCP Gallery tools: open_gallery_project updates mcpActiveTabId, broadcasts ai:tab_activity, and routes subsequent edits seamlessly', async () => {
  const env = await startTestMcpEnv((cmd) => {
    if (cmd.type === 'open_gallery_project') {
      return {
        ok: true,
        data: {
          tab: { id: 'proj_lantern', name: 'Golden Lantern', isActive: false },
          wasAlreadyOpen: false,
          projectId: 'proj_lantern',
          name: 'Golden Lantern',
          artboard: { width: 5334, height: 3000 },
          layerCount: 4,
          topLevelLayerIds: ['BG_Sky', 'Hero_Lantern'],
        },
      };
    }
    if (cmd.type === 'upsert_layer') {
      return { ok: true, data: { layerId: cmd.id, targetTabId: cmd.tabId } };
    }
    return { ok: true, data: {} };
  });

  try {
    const openRes = await env.client.callTool({
      name: 'open_gallery_project',
      arguments: { name: 'Golden Lantern' },
    });
    assert.notEqual(openRes.isError, true);
    assert.equal(env.bridge.getMcpActiveTabId(), 'proj_lantern');

    // Give WS broadcast a tick to arrive at the browser mock
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      env.tabActivities.some((ev) => ev.tabId === 'proj_lantern' && ev.action === 'open_gallery_project'),
      'open_gallery_project must emit ai:tab_activity'
    );

    // Subsequent edit without explicit tabId must automatically target the reopened project
    const editRes = await env.client.callTool({
      name: 'upsert_layer',
      arguments: {
        id: 'Hero_Lantern_Glow_Screen',
        innerSvg: '<circle cx="2600" cy="1400" r="240" fill="#FDE68A" />',
      },
    });
    assert.notEqual(editRes.isError, true);

    const lastUpsert = env.receivedCommands.find((c) => c.type === 'upsert_layer');
    assert.ok(lastUpsert);
    assert.equal(lastUpsert.tabId, 'proj_lantern', 'Follow-up edits must target reopened gallery project automatically');
  } finally {
    await env.cleanup();
  }
});

test('MCP Gallery tools: backup_gallery_project writes a timestamped safety JSON snapshot to disk before legacy edits', async () => {
  const sampleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000"><g id="BG_Backdrop"><rect x="0" y="0" width="5334" height="3000" fill="#F8F4EE" /></g></svg>';

  const env = await startTestMcpEnv((cmd) => {
    if (cmd.type === 'inspect_gallery_project') {
      return {
        ok: true,
        data: {
          project: {
            id: 'proj_spa',
            name: 'Organic Botanical Wellness Spa Flat',
            isOpenInTab: false,
            isActiveUiTab: false,
          },
          artboard: { width: 5334, height: 3000 },
          layerCount: 1,
          layers: [{ id: 'BG_Backdrop', name: 'BG Backdrop', parentId: null }],
          svgCode: sampleSvg,
          totalSvgChars: sampleSvg.length,
          svgTruncated: false,
        },
      };
    }
    return { ok: true, data: {} };
  });

  let createdBackupPath: string | null = null;
  try {
    const res = await env.client.callTool({
      name: 'backup_gallery_project',
      arguments: { name: 'organic-botanical-wellness-spa-flat' },
    });
    assert.notEqual(res.isError, true, 'backup_gallery_project must succeed');
    const content = res.content as Array<{ type: string; text?: string }>;
    const parsed = JSON.parse(content[0]?.text ?? '{}') as {
      backupPath: string;
      backupFileName: string;
      bytes: number;
      project: { id: string; name: string };
    };
    assert.ok(parsed.backupPath && parsed.bytes > 50);
    assert.match(parsed.backupPath, /organic-botanical-wellness-spa-flat-\d{8}-\d{6}\.json$/);
    createdBackupPath = parsed.backupPath;

    assert.equal(fs.existsSync(createdBackupPath), true, 'Timestamped backup JSON file must exist on disk');
    const snapshot = JSON.parse(fs.readFileSync(createdBackupPath, 'utf8')) as {
      svgCode: string;
      project: { id: string };
    };
    assert.equal(snapshot.svgCode, sampleSvg);
    assert.equal(snapshot.project.id, 'proj_spa');
  } finally {
    if (createdBackupPath && fs.existsSync(createdBackupPath)) {
      fs.unlinkSync(createdBackupPath);
    }
    await env.cleanup();
  }
});
