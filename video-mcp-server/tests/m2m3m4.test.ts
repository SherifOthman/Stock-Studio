import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  auditFramePurityAndFraming,
  auditLoopContinuity,
  auditMotionActivity,
  auditSceneSource,
  combineVideoAuditReport,
  type PixelFrameSample,
} from '../src/auditEngine.js';
import {
  auditDeliverableStats,
  buildContactSheetArgs,
  buildFfmpegEncodeArgs,
  buildSeamCompareArgs,
  computeInspectionPlan,
  getCandidateBinaryPaths,
  MAX_GEMINI_VISUAL_ITEMS,
  selectContactSheetFrames,
} from '../src/ffmpegBuilder.js';
import { createVideoMcpHttpApp } from '../src/httpServer.js';
import { resolveVideoOutputDirs } from '../src/outputPaths.js';
import { VideoSessionStore } from '../src/sessionState.js';
import {
  appendVideoCatalogEntry,
  deleteVideoCatalogEntry,
  exportCatalogBackupBundle,
  filterVideoCatalog,
  getVideoCatalogPath,
  importCatalogBackupBundle,
  loadCatalogSceneCode,
  loadVideoCatalog,
  saveCatalogThumbnailBuffer,
} from '../src/videoCatalog.js';
import { WindowsWakeLockController } from '../src/wakeLock.js';

function makeSolidFrame(
  width: number,
  height: number,
  bgRgba: [number, number, number, number],
  centerSubject?: [number, number, number, number]
): PixelFrameSample {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inCenter =
        centerSubject &&
        x >= Math.floor(width * 0.35) &&
        x <= Math.floor(width * 0.65) &&
        y >= Math.floor(height * 0.35) &&
        y <= Math.floor(height * 0.65);
      const px = inCenter ? centerSubject : bgRgba;
      rgba[idx] = px[0];
      rgba[idx + 1] = px[1];
      rgba[idx + 2] = px[2];
      rgba[idx + 3] = px[3];
    }
  }
  return { frameIndex: 0, width, height, rgba };
}

test('FFmpeg encoder args enforce unified stdin, -vf vflip for 3D only, bandwidth-optimized Draft (-crf 26 -maxrate 650k), BT.709 H.264, and ProRes 4444 alpha', () => {
  const draft3d = buildFfmpegEncodeArgs({
    tier: 'draft',
    engine: '3d-webgl',
    width: 854,
    height: 480,
    fps: 24,
    backgroundMode: 'studio',
    format: 'mp4-h264',
    outPath: 'draft.mp4',
  });
  assert.ok(draft3d.includes('pipe:0'));
  assert.ok(draft3d.includes('vflip'), '3D WebGL must offload vertical flip to FFmpeg -vf vflip');
  assert.ok(draft3d.includes('medium'), 'Draft must use -preset medium');
  assert.ok(draft3d.includes('26'), 'Draft must use -crf 26');
  assert.ok(draft3d.includes('650k'), 'Draft must enforce -maxrate 650k');
  assert.ok(draft3d.includes('high'), 'Draft must use -profile:v high');

  const draft2d = buildFfmpegEncodeArgs({
    tier: 'draft',
    engine: '2d-canvas',
    width: 854,
    height: 480,
    fps: 24,
    backgroundMode: 'studio',
    format: 'mp4-h264',
    outPath: 'draft2d.mp4',
  });
  assert.ok(!draft2d.includes('vflip'), '2D Canvas is already top-down and must not apply vflip');

  const final4k = buildFfmpegEncodeArgs({
    tier: 'final',
    engine: '3d-webgl',
    width: 3840,
    height: 2160,
    fps: 60,
    backgroundMode: 'studio',
    format: 'mp4-h264',
    outPath: 'final_4k.mp4',
  });
  assert.ok(final4k.includes('bt709'));
  assert.ok(final4k.includes('5.1'), '4K H.264 must use level 5.1');
  assert.ok(final4k.includes('vflip'));

  const finalProRes = buildFfmpegEncodeArgs({
    tier: 'final',
    engine: '3d-webgl',
    width: 1920,
    height: 1080,
    fps: 30,
    backgroundMode: 'transparent',
    format: 'mov-prores4444',
    outPath: 'overlay.mov',
  });
  assert.ok(finalProRes.includes('prores_ks'));
  assert.ok(finalProRes.includes('yuva444p10le'));
  assert.ok(finalProRes.includes('vflip'));
});

test('3x3 Contact Sheet selects 9 frames anchored on F0 and F-end and builds tile=3x3 args', () => {
  const frames = selectContactSheetFrames(150);
  assert.equal(frames.length, 9);
  assert.equal(frames[0], 0);
  assert.equal(frames[8], 149);

  const args = buildContactSheetArgs({
    inputVideoPath: 'draft.mp4',
    outputJpgPath: 'sheet.jpg',
    totalFrames: 150,
    fps: 15,
    loopMode: 'seamless',
    withTimestamps: true,
  });
  const vf = args[args.indexOf('-vf') + 1];
  assert.match(vf, /tile=3x3/);
  assert.match(vf, /drawtext=/);
});

test('Pillar 4 auditDeliverableStats validates exact frame count, H.264 BT.709, and ProRes 4444 alpha', () => {
  const passH264 = auditDeliverableStats(
    {
      width: 1920,
      height: 1080,
      codec: 'h264',
      pixFmt: 'yuv420p',
      frames: 300,
      fps: 30,
      durationSec: 10,
      bitrateMbps: 14.5,
      sizeMB: 18.1,
      sizeBytes: 18_979_225,
      colorSpace: 'bt709',
      colorPrimaries: 'bt709',
      colorTransfer: 'bt709',
      hasAlpha: false,
    },
    {
      width: 1920,
      height: 1080,
      fps: 30,
      totalFrames: 300,
      backgroundMode: 'studio',
      format: 'mp4-h264',
    }
  );
  assert.equal(passH264.every((c) => c.status === 'pass'), true);

  const failFrameMismatch = auditDeliverableStats(
    {
      width: 1920,
      height: 1080,
      codec: 'prores',
      pixFmt: 'yuva444p10le',
      frames: 298,
      fps: 30,
      durationSec: 9.93,
      bitrateMbps: 180,
      sizeMB: 220,
      sizeBytes: 230_000_000,
      colorSpace: 'bt709',
      colorPrimaries: 'bt709',
      colorTransfer: 'bt709',
      hasAlpha: true,
    },
    {
      width: 1920,
      height: 1080,
      fps: 30,
      totalFrames: 300,
      backgroundMode: 'transparent',
      format: 'mov-prores4444',
    }
  );
  const frameCheck = failFrameMismatch.find((c) => c.id === 'deliverable_frames');
  assert.equal(frameCheck?.status, 'fail');
  const codecCheck = failFrameMismatch.find((c) => c.id === 'deliverable_codec');
  assert.equal(codecCheck?.status, 'pass');
});

test('Pillar 1 auditSceneSource catches text APIs, external URLs, and Math.random nondeterminism', () => {
  const dirty = auditSceneSource(
    `export function createScene() {
      const r = Math.random();
      fetch('https://cdn.example.com/a.png');
      return { engine: '2d-canvas', renderFrame(c) { c.fillText('Watermark', 10, 10); } };
    }`,
    '2d-canvas'
  );
  assert.equal(dirty.find((c) => c.id === 'zero_text')?.status, 'fail');
  assert.equal(dirty.find((c) => c.id === 'zero_network')?.status, 'fail');
  assert.equal(dirty.find((c) => c.id === 'determinism')?.status, 'warn');

  const clean = auditSceneSource(
    `export function createScene(ctx, vmVideo, tracker) {
      return { engine: '3d-webgl', scene: {}, camera: {}, update() {}, dispose() {} };
    }`,
    '3d-webgl'
  );
  assert.equal(clean.every((c) => c.status === 'pass'), true);
});

test('Pillar 2 auditLoopContinuity detects broken loop seam MAE and passes exact loop continuity', () => {
  const f0 = makeSolidFrame(64, 36, [10, 20, 40, 255], [220, 180, 90, 255]);
  const fEndGood = makeSolidFrame(64, 36, [10, 20, 40, 255], [220, 180, 90, 255]);
  const fEndBroken = makeSolidFrame(64, 36, [10, 20, 40, 255], [10, 20, 40, 255]);

  const goodRes = auditLoopContinuity({
    loopMode: 'seamless',
    frameStart: f0,
    frameLoopEnd: fEndGood,
  });
  assert.equal(goodRes.check.status, 'pass');
  assert.equal(goodRes.loopDeltaMae, 0);

  const brokenRes = auditLoopContinuity({
    loopMode: 'seamless',
    frameStart: f0,
    frameLoopEnd: fEndBroken,
  });
  assert.equal(brokenRes.check.status, 'fail');
  assert.ok((brokenRes.loopDeltaMae ?? 0) > 6);

  const skipped = auditLoopContinuity({
    loopMode: 'oneshot-3act',
    frameStart: f0,
    frameLoopEnd: fEndBroken,
  });
  assert.equal(skipped.check.status, 'skip');
});

test('Pillar 3 auditFramePurityAndFraming asserts transparent alpha===0, catches opaque alpha!==0, and catches greenscreen bloom bleed', () => {
  // 1. Transparent mode PASS (border alpha === 0 + visible subject)
  const goodTransparent = makeSolidFrame(64, 36, [0, 0, 0, 0], [80, 160, 255, 255]);
  const tPass = auditFramePurityAndFraming({
    frames: [goodTransparent],
    backgroundMode: 'transparent',
  });
  assert.equal(tPass.backgroundPurityOk, true);
  assert.equal(tPass.checks.find((c) => c.id === 'transparent_alpha')?.status, 'pass');

  // 2. Transparent mode FAIL (opaque post-pass sets background alpha === 255!)
  const badOpaqueTransparent = makeSolidFrame(64, 36, [0, 0, 0, 255], [80, 160, 255, 255]);
  const tFail = auditFramePurityAndFraming({
    frames: [badOpaqueTransparent],
    backgroundMode: 'transparent',
  });
  assert.equal(tFail.backgroundPurityOk, false);
  assert.equal(tFail.checks.find((c) => c.id === 'transparent_alpha')?.status, 'fail');

  // 3. Greenscreen mode PASS (pure #00FF00 border)
  const goodGreen = makeSolidFrame(64, 36, [0, 255, 0, 255], [220, 180, 60, 255]);
  const gPass = auditFramePurityAndFraming({
    frames: [goodGreen],
    backgroundMode: 'greenscreen',
  });
  assert.equal(gPass.backgroundPurityOk, true);
  assert.equal(gPass.checks.find((c) => c.id === 'greenscreen_purity')?.status, 'pass');

  // 4. Greenscreen mode FAIL (bloom bleed contaminates green border with glow)
  const bleedGreen = makeSolidFrame(64, 36, [48, 225, 42, 255], [220, 180, 60, 255]);
  const gFail = auditFramePurityAndFraming({
    frames: [bleedGreen],
    backgroundMode: 'greenscreen',
  });
  assert.equal(gFail.backgroundPurityOk, false);
  assert.equal(gFail.checks.find((c) => c.id === 'greenscreen_purity')?.status, 'fail');

  // 5. Saturated highlight blowout check catches yellow washout (R=255, G=255, B=50)
  const yellowWashout = makeSolidFrame(64, 36, [12, 16, 28, 255], [255, 255, 50, 255]);
  const blowoutAudit = auditFramePurityAndFraming({
    frames: [yellowWashout],
    backgroundMode: 'studio',
  });
  const studioCheck = blowoutAudit.checks.find((c) => c.id === 'studio_background');
  assert.ok(
    studioCheck && (studioCheck.status === 'warn' || studioCheck.status === 'fail'),
    `Expected yellow blowout to warn/fail, got ${studioCheck?.status}: ${studioCheck?.detail}`
  );
  assert.ok(blowoutAudit.framingIssues.some((msg) => msg.includes('blowout')));

  // 5b. Localized corner glare check catches bottom-right hotspot even when whole-frame blowout < 8%
  const glareFrame = makeSolidFrame(64, 36, [12, 16, 28, 255]);
  for (let y = Math.floor(36 * 0.75); y < 36; y++) {
    for (let x = Math.floor(64 * 0.75); x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      glareFrame.rgba[idx] = 255;
      glareFrame.rgba[idx + 1] = 250;
      glareFrame.rgba[idx + 2] = 160;
      glareFrame.rgba[idx + 3] = 255;
    }
  }
  const regionalAudit = auditFramePurityAndFraming({
    frames: [glareFrame],
    backgroundMode: 'studio',
  });
  const regionalCheck = regionalAudit.checks.find((c) => c.id === 'regional_glare');
  assert.ok(regionalCheck && (regionalCheck.status === 'warn' || regionalCheck.status === 'fail'));
  assert.match(regionalCheck.detail, /bottom-right/);

  // 6. Motion activity check catches static/frozen scenes and passes active motion
  const staticA = makeSolidFrame(32, 18, [10, 20, 40, 255], [200, 180, 90, 255]);
  const staticB = { ...staticA, frameIndex: 150, rgba: new Uint8Array(staticA.rgba) };
  assert.equal(auditMotionActivity([staticA, staticB]).status, 'fail');

  const movedB = makeSolidFrame(32, 18, [10, 20, 40, 255], [40, 220, 180, 255]);
  movedB.frameIndex = 150;
  assert.equal(auditMotionActivity([staticA, movedB]).status, 'pass');

  // 7. Combined audit report rolls up failure accurately
  const combined = combineVideoAuditReport({
    sourceChecks: auditSceneSource(
      'export function createScene() { return { engine: "3d-webgl", update() {}, dispose() {} }; }',
      '3d-webgl'
    ),
    purityResult: tFail,
  });
  assert.equal(combined.status, 'fail');
  assert.equal(combined.backgroundPurityOk, false);
});

test('Full Video MCP toolset (multi-tab, status, saved catalog, audit_video_scene, cancel_video_render) & localhost artifact confinement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-m4-test-'));
  const prevOutputDir = process.env.VIDEO_OUTPUT_DIR;
  process.env.VIDEO_OUTPUT_DIR = tmpDir;

  const cfg = {
    VIDEO_OAUTH_CLIENT_ID: 'vmv_m4_client',
    VIDEO_OAUTH_CLIENT_SECRET: 'vmv_m4_secret',
    VIDEO_OAUTH_PASSCODE: 'vmv-m4-pass',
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

  const callMcp = async (token: string, id: number, method: string, params: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const jsonLine =
      raw
        .split(/\r?\n/)
        .find((l) => l.startsWith('data: '))
        ?.slice(6) ?? raw;
    return JSON.parse(jsonLine) as {
      result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean };
    };
  };

  try {
    // Acquire OAuth token
    const verifier = crypto.randomBytes(24).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'https://client.example.com/cb';
    const authRes = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.VIDEO_OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        state: 's1',
        scope: 'mcp:tools',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        passcode: cfg.VIDEO_OAUTH_PASSCODE,
      }),
    });
    const code = new URL(authRes.headers.get('location') || '').searchParams.get('code')!;
    const tokRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: cfg.VIDEO_OAUTH_CLIENT_ID,
        client_secret: cfg.VIDEO_OAUTH_CLIENT_SECRET,
        code_verifier: verifier,
      }),
    });
    const { access_token: token } = (await tokRes.json()) as { access_token: string };

    // 1. Verify canonical multi-tab Video toolset registered (and ZERO starters or SVG tools)
    const listRpc = await callMcp(token, 1, 'tools/list', {});
    const names = (listRpc.result?.tools ?? []).map((t) => t.name);
    for (const expectedTool of [
      'get_video_status',
      'list_video_tabs',
      'create_video_tab',
      'switch_video_tab',
      'close_video_tab',
      'set_video_tab_status',
      'get_video_scene',
      'get_video_sdk_docs',
      'list_video_catalog',
      'record_video_catalog_entry',
      'delete_video_catalog_entry',
      'load_catalog_scene',
      'create_or_update_scene',
      'update_video_settings',
      'audit_video_scene',
      'request_video_inspection',
      'render_video_draft',
      'render_final_video',
      'cancel_video_render',
      'open_video_output_folder',
    ]) {
      assert.ok(names.includes(expectedTool), `Expected tool ${expectedTool} to be registered`);
    }
    assert.ok(!names.includes('list_video_starters'), 'Starters should be removed');
    assert.ok(!names.includes('load_video_starter'), 'Starters should be removed');
    assert.ok(!names.includes('set_video_scene'));
    assert.ok(!names.includes('set_video_scene_draft'));
    assert.ok(!names.includes('render_video_final'));
    assert.ok(!names.includes('upsert_layer'));

    // Verify get_video_sdk_docs returns compact 1-call cheatsheet covering all offline SDK engines
    const docsRpc = await callMcp(token, 99, 'tools/call', {
      name: 'get_video_sdk_docs',
      arguments: {},
    });
    const docsPayload = JSON.parse(docsRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      postProcessing?: string;
      perfLimits?: string;
      modules?: {
        math?: string;
        three?: string[];
        canvas2d?: string;
        csg?: string;
        voronoi?: string;
        physics?: string;
        textures?: string;
        bio?: string;
        transitions?: string;
        kits?: string;
      };
    };
    assert.equal(docsPayload.ok, true);
    assert.ok(docsPayload.postProcessing?.includes('dof'));
    assert.ok(docsPayload.perfLimits?.includes('MAX_REFLECTOR_RES'));
    assert.ok(docsPayload.modules?.math?.includes('stagger'));
    assert.ok(docsPayload.modules?.three?.some((s) => s.includes('RoundedBoxGeometry')));
    assert.ok(docsPayload.modules?.three?.some((s) => s.includes('MarchingCubes')));
    assert.ok(docsPayload.modules?.canvas2d?.includes('drawSvgPath'));
    assert.ok(docsPayload.modules?.csg?.includes('normalizeForCsg'));
    assert.ok(docsPayload.modules?.physics?.includes('bakeRigidBodySim'));
    assert.ok(docsPayload.modules?.textures?.includes('createPbrMaterial'));
    assert.ok(docsPayload.modules?.bio?.includes('bakeReactionDiffusion'));
    assert.ok(docsPayload.modules?.transitions?.includes('drawLumaWipe2D'));
    assert.ok(docsPayload.modules?.kits?.includes('createProductPedestal'));

    // 2. Multi-tab alternating workflow: create tab_2, author scene, mark ready, switch tabs, close tab_2
    const createTabRpc = await callMcp(token, 2, 'tools/call', {
      name: 'create_video_tab',
      arguments: { title: 'Gold Helix Tab', switchTo: true },
    });
    const createTabPayload = JSON.parse(createTabRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      tabId: string;
      tabs: Array<{ tabId: string; status: string }>;
    };
    assert.equal(createTabPayload.ok, true);
    assert.equal(createTabPayload.tabs.length, 2);

    await callMcp(token, 3, 'tools/call', {
      name: 'create_or_update_scene',
      arguments: {
        tabId: createTabPayload.tabId,
        sceneId: 'gold_helix',
        title: 'Gold Helix Rings',
        engine: '3d-webgl',
        code: 'export function createScene() { return { engine: "3d-webgl", scene: {}, camera: {}, update() {}, dispose() {} }; }',
      },
    });

    const readyRpc = await callMcp(token, 301, 'tools/call', {
      name: 'set_video_tab_status',
      arguments: { tabId: createTabPayload.tabId, status: 'ready' },
    });
    const readyPayload = JSON.parse(readyRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      status: string;
    };
    assert.equal(readyPayload.ok, true);
    assert.equal(readyPayload.status, 'ready');

    // 3. audit_video_scene (deterministic source hygiene check without requiring browser in CI)
    const auditRpc = await callMcp(token, 4, 'tools/call', {
      name: 'audit_video_scene',
      arguments: { tabId: createTabPayload.tabId, includePixelProbe: false },
    });
    const auditPayload = JSON.parse(auditRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      audit: { status: string };
    };
    assert.equal(auditPayload.ok, true);
    assert.equal(auditPayload.audit.status, 'pass');

    await callMcp(token, 302, 'tools/call', {
      name: 'switch_video_tab',
      arguments: { tabId: 'tab_1' },
    });

    // 4. cancel_video_render when idle responds cleanly
    const cancelRpc = await callMcp(token, 5, 'tools/call', {
      name: 'cancel_video_render',
      arguments: {},
    });
    const cancelPayload = JSON.parse(cancelRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      cancelled: boolean;
    };
    assert.equal(cancelPayload.ok, true);
    assert.equal(cancelPayload.cancelled, false);

    // 5. Localhost artifact streaming & path traversal protection
    const draftsDir = path.join(tmpDir, 'drafts');
    fs.mkdirSync(draftsDir, { recursive: true });
    fs.writeFileSync(path.join(draftsDir, 'sample.jpg'), Buffer.from('jpegbytes'));

    const artOk = await fetch(`${baseUrl}/artifacts/drafts/sample.jpg`);
    assert.equal(artOk.status, 200);
    assert.equal(artOk.headers.get('content-type'), 'image/jpeg');
    assert.equal(await artOk.text(), 'jpegbytes');

    const artEscape = await fetch(`${baseUrl}/artifacts/drafts/..%2Fsecret.txt`);
    assert.equal(artEscape.status, 400);

    const artForeignOrigin = await fetch(`${baseUrl}/artifacts/drafts/sample.jpg`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(artForeignOrigin.status, 403);

    // 6. Compound create_or_update_scene (settings + scene + niche/tags + runAudit in ONE call)
    const compoundRpc = await callMcp(token, 6, 'tools/call', {
      name: 'create_or_update_scene',
      arguments: {
        sceneId: 'gold_ribbon_flow',
        title: 'Golden Ribbon Flow',
        engine: '2d-canvas',
        niche: 'luxury-abstract',
        tags: ['gold', 'ribbon', 'seamless'],
        description: 'Procedural luxury silk waves',
        settings: {
          resolution: '4k',
          fps: 60,
          durationSec: 12,
          loopMode: 'seamless',
          backgroundMode: 'black',
        },
        runAudit: true,
        includePixelProbe: false,
        code: `export function createScene(ctx, vmVideo) {
          return {
            engine: '2d-canvas',
            renderFrame(c, frame) {
              vmVideo.canvas2d.paintBackground2D(c, ctx.width, ctx.height, ctx.backgroundMode);
            },
            dispose() {},
          };
        }`,
      },
    });
    const compoundPayload = JSON.parse(compoundRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      scene: { sceneId: string; niche?: string; tags?: string[] };
      settings: { resolution: string; fps: number; durationSec: number; backgroundMode: string };
      audit?: { ok: boolean; audit: { status: string } };
    };
    assert.equal(compoundPayload.ok, true);
    assert.equal(compoundPayload.scene.sceneId, 'gold_ribbon_flow');
    assert.equal(compoundPayload.scene.niche, 'luxury-abstract');
    assert.deepEqual(compoundPayload.scene.tags, ['gold', 'ribbon', 'seamless']);
    assert.equal(compoundPayload.settings.resolution, '4k');
    assert.equal(compoundPayload.settings.fps, 60);
    assert.equal(compoundPayload.settings.backgroundMode, 'black');
    assert.equal(compoundPayload.audit?.ok, true);
    assert.equal(compoundPayload.audit?.audit.status, 'pass');

    // 7. Video Catalog MCP tools (record, list, delete) + localhost HTTP /catalog endpoints
    const recRpc = await callMcp(token, 7, 'tools/call', {
      name: 'record_video_catalog_entry',
      arguments: {
        id: 'vid_test_001',
        title: 'Golden Ribbon Flow',
        engine: '2d-canvas',
        niche: 'luxury-abstract',
        summary: 'Procedural luxury silk waves',
        tags: ['gold', 'seamless'],
        backgroundMode: 'black',
        resolution: '4k',
        fps: 60,
        durationSec: 12,
        loopMode: 'seamless',
        exportFilename: 'gold_ribbon_flow_4k_60fps_black.mp4',
      },
    });
    const recPayload = JSON.parse(recRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      count: number;
      entry: { id: string };
    };
    assert.equal(recPayload.ok, true);
    assert.equal(recPayload.count, 1);
    assert.equal(recPayload.entry.id, 'vid_test_001');

    const listCatRpc = await callMcp(token, 8, 'tools/call', {
      name: 'list_video_catalog',
      arguments: { query: 'ribbon' },
    });
    const listCatPayload = JSON.parse(listCatRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      totalCount: number;
      returnedCount: number;
      entries: Array<{ id: string }>;
    };
    assert.equal(listCatPayload.ok, true);
    assert.equal(listCatPayload.totalCount, 1);
    assert.equal(listCatPayload.returnedCount, 1);
    assert.equal(listCatPayload.entries[0].id, 'vid_test_001');

    // HTTP GET /catalog localhost ok + foreign origin 403
    const httpCat = await fetch(`${baseUrl}/catalog`);
    assert.equal(httpCat.status, 200);
    const httpCatJson = (await httpCat.json()) as { ok: boolean; count: number };
    assert.equal(httpCatJson.ok, true);
    assert.equal(httpCatJson.count, 1);

    const httpCatForbidden = await fetch(`${baseUrl}/catalog`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(httpCatForbidden.status, 403);

    // HTTP DELETE /catalog/vid_test_001
    const httpDel = await fetch(`${baseUrl}/catalog/vid_test_001`, { method: 'DELETE' });
    assert.equal(httpDel.status, 200);
    const httpDelJson = (await httpDel.json()) as { ok: boolean; deleted: boolean; count: number };
    assert.equal(httpDelJson.ok, true);
    assert.equal(httpDelJson.deleted, true);
    assert.equal(httpDelJson.count, 0);
  } finally {
    if (prevOutputDir === undefined) delete process.env.VIDEO_OUTPUT_DIR;
    else process.env.VIDEO_OUTPUT_DIR = prevOutputDir;
    stopCleanup();
    bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini Web Chat <=10 inspection budget, seam compare args, video catalog persistence, and Windows binary/output path detection', () => {
  // 1. Default 2-item pack (draft + 3x3 contact sheet)
  const defaultPlan = computeInspectionPlan({
    totalFrames: 300,
    loopMode: 'seamless',
  });
  assert.equal(defaultPlan.includeDraftVideo, true);
  assert.equal(defaultPlan.includeContactSheet, true);
  assert.equal(defaultPlan.includeSeamCompare, false);
  assert.equal(defaultPlan.totalItems, 2);

  // 2. Hard-cap <= 10 items even when AI asks for 12 keyframes + seam compare
  const cappedPlan = computeInspectionPlan({
    totalFrames: 300,
    loopMode: 'seamless',
    includeDraftVideo: true,
    includeContactSheet: true,
    includeSeamCompare: true,
    keyframePercents: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 99],
  });
  assert.equal(cappedPlan.maxItems, MAX_GEMINI_VISUAL_ITEMS);
  assert.equal(cappedPlan.totalItems, 10);
  assert.equal(cappedPlan.keyframes.length, 7);
  assert.equal(cappedPlan.truncatedKeyframes, 5);

  // 3. Seam compare skipped automatically for oneshot-3act
  const oneShotPlan = computeInspectionPlan({
    totalFrames: 180,
    loopMode: 'oneshot-3act',
    includeSeamCompare: true,
    keyframePercents: [0, 50, 100],
  });
  assert.equal(oneShotPlan.includeSeamCompare, false);
  assert.equal(oneShotPlan.totalItems, 5);

  // 4. Seam compare FFmpeg filter builds hstack cleanly with 2px center divider
  const seamArgs = buildSeamCompareArgs({
    leftImagePath: 'left.jpg',
    rightImagePath: 'right.jpg',
    outPath: '03_seam_F0_vs_Fend.jpg',
    withLabels: true,
  });
  const fc = seamArgs[seamArgs.indexOf('-filter_complex') + 1];
  assert.match(fc, /hstack=inputs=2/);
  assert.match(fc, /F0 START/);
  assert.match(fc, /F-END/);
  assert.match(fc, /pad=iw\+2:ih:0:0:color=0x38BDF8/);

  // 5. Windows AppData + unified D:\Stock Content\_INBOX\VectorMotion\Video default path & Windows FFmpeg candidate paths
  const winDirs = resolveVideoOutputDirs({
    overrideRoot: '',
    platform: 'win32',
    hasDDrive: true,
  });
  assert.ok(winDirs.rootDir.endsWith(path.win32.join('VectorMotion', 'video')));
  assert.equal(winDirs.exportsDir, path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'Video'));

  const winBins = getCandidateBinaryPaths('ffmpeg', {
    platform: 'win32',
    env: {
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\Demo',
      ProgramFiles: 'C:\\Program Files',
    },
  });
  assert.ok(winBins.some((p) => p.includes('WinGet') && p.endsWith('ffmpeg.exe')));
  assert.ok(winBins.some((p) => p.includes('C:\\ffmpeg\\bin\\ffmpeg.exe')));

  // 6. Video catalog disk CRUD & filtering
  const tmpCatalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-cat-'));
  try {
    assert.equal(getVideoCatalogPath(tmpCatalogDir), path.join(tmpCatalogDir, 'video-catalog.json'));
    appendVideoCatalogEntry(
      {
        id: 'cat_1',
        title: 'Sapphire Rings',
        engine: '3d-webgl',
        niche: 'luxury',
        summary: 'Orbital crystal rings',
        tags: ['glass', '3d'],
        backgroundMode: 'studio',
        resolution: '1080p',
        aspectRatio: '9:16',
        fps: 30,
        durationSec: 10,
        loopMode: 'seamless',
        exportFilename: 'sapphire.mp4',
        code: 'export function createScene() { return { engine: "3d-webgl", update() {} }; }',
      },
      tmpCatalogDir
    );
    assert.ok(loadCatalogSceneCode('cat_1', tmpCatalogDir)?.includes('createScene'));
    appendVideoCatalogEntry(
      {
        id: 'cat_2',
        title: 'Growth Bar Overlay',
        engine: '2d-canvas',
        niche: 'finance',
        summary: 'Clean 3-act bar chart',
        tags: ['finance', 'alpha'],
        backgroundMode: 'transparent',
        resolution: '4k',
        fps: 60,
        durationSec: 8,
        loopMode: 'oneshot-3act',
        exportFilename: 'growth.mov',
      },
      tmpCatalogDir
    );

    const all = loadVideoCatalog(tmpCatalogDir);
    assert.equal(all.length, 2);
    assert.equal(filterVideoCatalog(all, { engine: '2d-canvas' }).length, 1);
    assert.equal(filterVideoCatalog(all, { backgroundMode: 'transparent' })[0].id, 'cat_2');

    const del = deleteVideoCatalogEntry('cat_1', tmpCatalogDir);
    assert.equal(del.deleted, true);
    assert.equal(del.count, 1);
  } finally {
    fs.rmSync(tmpCatalogDir, { recursive: true, force: true });
  }
});

test('VideoSessionStore disk persistence survives restart and WindowsWakeLockController ref-counts cleanly', () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-persist-'));
  try {
    const storeA = new VideoSessionStore({ persist: true, overrideRoot: tmpStateDir });
    const tab2 = storeA.createTab({ title: 'Aurora Backdrop', switchTo: true });
    storeA.setScene(
      {
        sceneId: 'aurora_shader_01',
        title: 'Aurora Shader Flow',
        engine: '3d-webgl',
        code: 'export function createScene() { return { engine: "3d-webgl", scene: {}, camera: {}, update() {}, dispose() {} }; }',
      },
      tab2.tabId
    );
    storeA.setTabStatus('ready', tab2.tabId);
    storeA.setCustomExportsDir(path.join(tmpStateDir, 'custom-exports'));

    // Simulate full process restart -> new VideoSessionStore reads persisted workspace + saved catalog draft
    const storeB = new VideoSessionStore({ persist: true, overrideRoot: tmpStateDir });
    const snap = storeB.getSnapshot();
    assert.equal(snap.tabs.length, 2);
    assert.equal(snap.activeTabId, tab2.tabId);
    assert.equal(snap.scene?.sceneId, 'aurora_shader_01');
    assert.equal(snap.tabs.find((t) => t.tabId === tab2.tabId)?.status, 'ready');
    assert.equal(snap.customExportsDir, path.join(tmpStateDir, 'custom-exports'));
    const catalog = loadVideoCatalog(tmpStateDir);
    assert.equal(catalog.some((e) => e.id === 'aurora_shader_01' && e.status === 'draft'), true);
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }

  let acquires = 0;
  let releases = 0;
  const wl = new WindowsWakeLockController({
    registerExitHooks: false,
    backend: {
      acquireProcess: () => {
        acquires++;
        return { killed: false } as unknown as ChildProcess;
      },
      releaseProcess: () => {
        releases++;
      },
    },
  });
  wl.acquire('job_1');
  wl.acquire('job_2');
  assert.equal(wl.isActive(), true);
  assert.equal(acquires, 1);
  wl.release('job_1');
  assert.equal(wl.isActive(), true, 'Must stay active while second queued job holds lock');
  wl.release('job_2');
  assert.equal(wl.isActive(), false);
  assert.equal(releases, 1);

  // Backup JSON export/import + thumbnail persistence round-trip
  const backupSrcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-bak-src-'));
  const backupDstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-video-bak-dst-'));
  try {
    appendVideoCatalogEntry(
      {
        id: 'bak_scene_1',
        title: 'Bak Scene 1',
        engine: '3d-webgl',
        backgroundMode: 'studio',
        resolution: '4k',
        fps: 60,
        durationSec: 10,
        loopMode: 'seamless',
        exportFilename: '',
        status: 'draft',
        code: 'export function createScene() { return { engine: "3d-webgl", scene: {}, camera: {}, update() {} }; }',
      },
      backupSrcDir
    );
    saveCatalogThumbnailBuffer('bak_scene_1', Buffer.from([0xff, 0xd8, 0xff, 0xd9]), backupSrcDir);
    const bundle = exportCatalogBackupBundle(backupSrcDir);
    assert.equal(bundle.entries.length, 1);
    assert.ok(bundle.entries[0].thumbnailBase64?.startsWith('data:image/jpeg;base64,'));

    const imported = importCatalogBackupBundle(bundle, backupDstDir);
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.totalCount, 1);
    assert.ok(loadCatalogSceneCode('bak_scene_1', backupDstDir)?.includes('createScene'));
  } finally {
    fs.rmSync(backupSrcDir, { recursive: true, force: true });
    fs.rmSync(backupDstDir, { recursive: true, force: true });
  }
});

test('Multi-client WebSocket bridge broadcasts live state to all open browser tabs without dropping earlier clients', async () => {
  const sessionStore = new VideoSessionStore();
  const app = createVideoMcpHttpApp({
    sessionStore,
    persistWorkspace: false,
    tokensPath: null,
  });
  app.bridge.start(app.httpServer);
  await new Promise<void>((resolve) => app.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = app.httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const wsUrl = `ws://127.0.0.1:${addr.port}`;

  const received1: string[] = [];
  const received2: string[] = [];

  const ws1 = new WebSocket(wsUrl);
  const ws2 = new WebSocket(wsUrl);

  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        ws1.once('open', () => resolve());
        ws1.once('error', reject);
      }),
      new Promise<void>((resolve, reject) => {
        ws2.once('open', () => resolve());
        ws2.once('error', reject);
      }),
    ]);

    ws1.on('message', (data) => received1.push(String(data)));
    ws2.on('message', (data) => received2.push(String(data)));

    sessionStore.createTab({ title: 'Parallel_Tab_B', switchTo: true });
    app.bridge.broadcastStateSync();

    await new Promise((r) => setTimeout(r, 80));

    assert.equal(app.bridge.isConnected(), true);
    assert.ok(
      received1.some((msg) => msg.includes('Parallel_Tab_B')),
      'First browser tab must still receive live broadcasts after a second tab connects'
    );
    assert.ok(
      received2.some((msg) => msg.includes('Parallel_Tab_B')),
      'Second browser tab must also receive live broadcasts'
    );
  } finally {
    ws1.terminate();
    ws2.terminate();
    app.stopCleanup();
    app.bridge.close();
    await new Promise<void>((resolve) => app.httpServer.close(() => resolve()));
  }
});
