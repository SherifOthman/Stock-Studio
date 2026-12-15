import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createVideoMcpHttpApp,
  DEFAULT_VIDEO_MCP_PORT,
  VIDEO_MCP_SERVER_NAME,
} from '../src/httpServer.js';
import {
  assertPathInsideDir,
  resolveVideoOutputDirs,
} from '../src/outputPaths.js';
import { VideoSessionStore } from '../src/sessionState.js';

test('outputPaths: defaults to AppData Video + D:\\Stock Content\\_INBOX\\VectorMotion\\Video on Windows with D: drive, respects override, and enforces path confinement', () => {
  const winWithD = resolveVideoOutputDirs({ platform: 'win32', hasDDrive: true, overrideRoot: '' });
  assert.ok(winWithD.rootDir.endsWith(path.win32.join('VectorMotion', 'video')));
  assert.ok(winWithD.draftsDir.endsWith('review-shots'), `Expected unified review-shots dir, got ${winWithD.draftsDir}`);
  assert.equal(winWithD.exportsDir, path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'Video'));

  const customDir = path.join(os.tmpdir(), 'vm-video-custom-test');
  const custom = resolveVideoOutputDirs({ overrideRoot: customDir });
  assert.equal(custom.rootDir, path.resolve(customDir));
  assert.doesNotThrow(() => assertPathInsideDir(custom.rootDir, path.join(custom.draftsDir, 'draft.mp4')));
  assert.throws(() => assertPathInsideDir(custom.rootDir, path.resolve(custom.rootDir, '..', 'escape.txt')));
});

test('VideoSessionStore: enforces transparent -> mov-prores4444 pairing and clamps duration', () => {
  const store = new VideoSessionStore();
  assert.equal(store.getSnapshot().settings.format, 'mp4-h264');

  const transparent = store.updateSettings({ backgroundMode: 'transparent' });
  assert.equal(transparent.format, 'mov-prores4444');

  const studio = store.updateSettings({ backgroundMode: 'studio', durationSec: 99 });
  assert.equal(studio.format, 'mp4-h264');
  assert.equal(studio.durationSec, 30);

  const tooShort = store.updateSettings({ durationSec: 2 });
  assert.equal(tooShort.durationSec, 5, 'Minimum duration must clamp to 5s for Adobe/Shutterstock/Vecteezy/Dreamstime');

  const scene = store.setScene({
    title: 'Luxury Glass Rings',
    engine: '3d-webgl',
    code: 'export function createScene() { return {}; }',
  });
  assert.equal(scene.sceneId, 'luxury_glass_rings');
  assert.equal(store.getSnapshot().scene?.engine, '3d-webgl');
});

test('Video MCP HTTP server: isolated port 4120 defaults, OAuth 2.1 + PKCE flow, /video sub-path routing, and video-only MCP tools', async () => {
  assert.equal(DEFAULT_VIDEO_MCP_PORT, 4120);
  assert.equal(VIDEO_MCP_SERVER_NAME, 'vectormotion-video');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-mcp-test-'));
  const cfg = {
    VIDEO_OAUTH_CLIENT_ID: 'vmv_test_client',
    VIDEO_OAUTH_CLIENT_SECRET: 'vmv_test_secret',
    VIDEO_OAUTH_PASSCODE: 'vmv-pass-123',
    VIDEO_MCP_HTTP_PORT: 0,
  };

  const { httpServer, bridge, stopCleanup } = createVideoMcpHttpApp({
    config: cfg,
    tokensPath: null,
  });
  bridge.start(httpServer);

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health endpoint at root and /video prefix identifies vectormotion-video
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; service: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'vectormotion-video');

    const subPathHealth = await fetch(`${baseUrl}/video/health`);
    assert.equal(subPathHealth.status, 200);

    // 2. Remote origin blocked on /open-output-folder
    const blockedRes = await fetch(`${baseUrl}/open-output-folder`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(blockedRes.status, 403);

    // 3. OAuth 2.1 + PKCE token acquisition
    const codeVerifier = crypto.randomBytes(24).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const redirectUri = 'https://client.example.com/cb';

    const authPost = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.VIDEO_OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        state: 'st1',
        scope: 'mcp:tools',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        passcode: cfg.VIDEO_OAUTH_PASSCODE,
      }),
    });
    assert.equal(authPost.status, 302);
    const loc = new URL(authPost.headers.get('location') || '');
    const code = loc.searchParams.get('code');
    assert.ok(code);

    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: redirectUri,
        client_id: cfg.VIDEO_OAUTH_CLIENT_ID,
        client_secret: cfg.VIDEO_OAUTH_CLIENT_SECRET,
        code_verifier: codeVerifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = (await tokenRes.json()) as { access_token: string };
    assert.ok(tokenJson.access_token);

    // 4. List MCP tools -> verify strictly video tools only (zero SVG tools)
    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(toolsRes.status, 200);
    const rawText = await toolsRes.text();
    const jsonLine = rawText
      .split(/\r?\n/)
      .find((line) => line.startsWith('data: '))
      ?.slice(6) ?? rawText;
    const rpc = JSON.parse(jsonLine) as { result?: { tools?: Array<{ name: string }> } };
    const toolNames = (rpc.result?.tools ?? []).map((t) => t.name);

    assert.ok(toolNames.includes('get_video_status'));
    assert.ok(toolNames.includes('get_video_scene'));
    assert.ok(toolNames.includes('get_video_sdk_docs'));
    assert.ok(toolNames.includes('update_video_settings'));
    assert.ok(toolNames.includes('create_or_update_scene'));
    assert.ok(toolNames.includes('load_catalog_scene'));
    assert.ok(toolNames.includes('open_video_output_folder'));
    assert.ok(!toolNames.includes('set_video_scene_draft'), 'Redundant alias tools should be removed');
    assert.ok(!toolNames.includes('upsert_layer'), 'SVG tools must never leak into Video MCP');
    assert.ok(!toolNames.includes('export_clean_svg'), 'SVG export tools must never leak into Video MCP');
  } finally {
    stopCleanup();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auto-Yield / Fast-Lane Preemption grants immediate inspection slot between export frames and resumes cleanly', async () => {
  const { acquireYieldableRenderSlot, acquireRenderSlot } = await import('../../shared/renderHost.mjs');
  const testPort = 44141;
  const controller = await acquireYieldableRenderSlot('video', '3d-webgl', () => false, testPort);
  let fastLaneRan = false;
  let resumeCompleted = false;

  try {
    const healthBefore = await fetch(`http://127.0.0.1:${testPort}/health`).then((r) => r.json()) as {
      yieldable?: boolean;
      fastLaneAvailable?: boolean;
      fastLaneActive?: boolean;
    };
    assert.equal(healthBefore.yieldable, true);
    assert.equal(healthBefore.fastLaneAvailable, true);
    assert.equal(healthBefore.fastLaneActive, false);

    // Simulate a Fast-Lane image inspection arriving while 4K export is active
    const fastLanePromise = (async () => {
      const releaseFastLane = await acquireRenderSlot('image', '3d-webgl', () => false, testPort, { priority: 'fast-lane' });
      try {
        fastLaneRan = true;
        const healthDuring = await fetch(`http://127.0.0.1:${testPort}/health`).then((r) => r.json()) as {
          fastLaneActive?: boolean;
        };
        assert.equal(healthDuring.fastLaneActive, true);
      } finally {
        releaseFastLane();
      }
    })();

    // Yield between frames once Fast-Lane request arrives
    for (let i = 0; i < 40 && !controller.hasFastLanePending(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(controller.hasFastLanePending(), true);
    await controller.yieldIfFastLanePending();
    await fastLanePromise;
    resumeCompleted = true;

    assert.equal(fastLaneRan, true);
    assert.equal(resumeCompleted, true);
    assert.equal(controller.hasFastLanePending(), false);
  } finally {
    controller.release();
  }
});
