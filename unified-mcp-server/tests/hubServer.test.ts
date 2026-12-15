import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HubBackendRouter } from '../src/hubClient.js';
import { startHubHttpServer } from '../src/httpServer.js';
import { startImageHttpServer } from '../../image-mcp-server/src/httpServer.js';
import { ImageSessionStore } from '../../image-mcp-server/src/sessionState.js';

test('Unified Hub routes select_studio("image") & studio_call through single port cleanly without OAuth token duplication', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-hub-test-'));
  const hubKey = crypto.randomBytes(16).toString('hex');
  process.env.VM_HUB_INTERNAL_KEY = hubKey;

  const imgStore = new ImageSessionStore({ outputRoot: tmpRoot, persist: false });
  const imgServer = await startImageHttpServer({
    port: 0,
    host: '127.0.0.1',
    sessionStore: imgStore,
    tokensPath: null,
    enableTunnelMonitor: false,
    envConfig: {
      IMAGE_OAUTH_CLIENT_ID: 'vmi_hub_t',
      IMAGE_OAUTH_CLIENT_SECRET: 'sec',
      IMAGE_OAUTH_PASSCODE: 'pass',
      IMAGE_MCP_HTTP_PORT: 0,
    },
  });
  const imgPort = (imgServer.httpServer.address() as AddressInfo).port;

  const hubServer = await startHubHttpServer({
    port: 0,
    host: '127.0.0.1',
    tokensPath: null,
    backendPorts: { svg: 49991, video: 49992, image: imgPort },
    envConfig: {
      HUB_OAUTH_CLIENT_ID: 'vmh_test',
      HUB_OAUTH_CLIENT_SECRET: 'sec',
      HUB_OAUTH_PASSCODE: 'hubpass',
      HUB_INTERNAL_KEY: hubKey,
      HUB_MCP_HTTP_PORT: 0,
    },
  });
  const hubPort = (hubServer.httpServer.address() as AddressInfo).port;

  try {
    const h = await fetch(`http://127.0.0.1:${hubPort}/health`);
    assert.equal(h.status, 200);
    const hJson = (await h.json()) as { ok: boolean; studios: { image: { online: boolean } } };
    assert.equal(hJson.ok, true);
    assert.equal(hJson.studios.image.online, true);

    const corridor = await hubServer.router.enterStudioCorridor('image');
    assert.equal(corridor.studio, 'image');
    assert.ok(corridor.instructions.includes('VectorMotion Image Studio MCP Server'));
    assert.ok(corridor.tools.some((t) => t.name === 'request_image_inspection'));
    assert.equal(corridor.tools.some((t) => t.name === 'upsert_layer'), false, 'SVG tools must never leak into Image corridor');

    const schemas = await hubServer.router.getToolSchemas('image', ['create_or_update_image_scene']);
    assert.equal(schemas.length, 1);
    assert.ok(schemas[0].inputSchema.required?.includes('code'));
    assert.ok(schemas[0].inputSchema.properties?.engine);

    const callRes = await hubServer.router.callStudioTool('image', 'create_image_tab', { title: 'Hub Test Tab' });
    assert.equal(callRes.isError, false);
    assert.equal(imgStore.listTabs().length, 2);

    const { renderHealth } = await import('../src/studioGuidance.js');
    const healthInfo = await renderHealth();
    assert.equal((healthInfo as { fastLaneAvailable?: boolean }).fastLaneAvailable, true);

    const router2 = new HubBackendRouter({ hubKey: 'wrong-key', ports: { image: imgPort } });
    await assert.rejects(() => router2.enterStudioCorridor('image'));
  } finally {
    delete process.env.VM_HUB_INTERNAL_KEY;
    await hubServer.close();
    await imgServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
