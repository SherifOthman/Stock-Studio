import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  auditFramePurityAndFraming,
  auditLoopContinuity,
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
import { loadVideoStartersCatalog } from '../src/startersCatalog.js';
import {
  appendVideoCatalogEntry,
  deleteVideoCatalogEntry,
  filterVideoCatalog,
  getVideoCatalogPath,
  loadVideoCatalog,
} from '../src/videoCatalog.js';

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

test('FFmpeg encoder args enforce unified stdin, -vf vflip for 3D only, ultrafast Draft, BT.709 H.264, and ProRes 4444 alpha', () => {
  const draft3d = buildFfmpegEncodeArgs({
    tier: 'draft',
    engine: '3d-webgl',
    width: 640,
    height: 360,
    fps: 15,
    backgroundMode: 'studio',
    format: 'mp4-h264',
    outPath: 'draft.mp4',
  });
  assert.ok(draft3d.includes('pipe:0'));
  assert.ok(draft3d.includes('vflip'), '3D WebGL must offload vertical flip to FFmpeg -vf vflip');
  assert.ok(draft3d.includes('ultrafast'), 'Draft must use -preset ultrafast');

  const draft2d = buildFfmpegEncodeArgs({
    tier: 'draft',
    engine: '2d-canvas',
    width: 640,
    height: 360,
    fps: 15,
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

  // 5. Combined audit report rolls up failure accurately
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

test('Full Video MCP toolset (starters, set_video_scene, audit_video_scene, cancel_video_render) & localhost artifact confinement', async () => {
  const starters = await loadVideoStartersCatalog();
  assert.equal(starters.length, 4);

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

    // 1. Verify full M2-M4 Video toolset registered (and ZERO SVG tools)
    const listRpc = await callMcp(token, 1, 'tools/list', {});
    const names = (listRpc.result?.tools ?? []).map((t) => t.name);
    for (const expectedTool of [
      'get_video_status',
      'list_video_catalog',
      'record_video_catalog_entry',
      'delete_video_catalog_entry',
      'list_video_starters',
      'load_video_starter',
      'create_or_update_scene',
      'set_video_scene',
      'set_video_scene_draft',
      'update_video_settings',
      'audit_video_scene',
      'request_video_inspection',
      'render_video_draft',
      'render_final_video',
      'render_video_final',
      'cancel_video_render',
      'open_video_output_folder',
    ]) {
      assert.ok(names.includes(expectedTool), `Expected tool ${expectedTool} to be registered`);
    }
    assert.ok(!names.includes('upsert_layer'));

    // 2. list_video_starters & load_video_starter
    const startersRpc = await callMcp(token, 2, 'tools/call', {
      name: 'list_video_starters',
      arguments: {},
    });
    const startersPayload = JSON.parse(startersRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      count: number;
    };
    assert.equal(startersPayload.ok, true);
    assert.equal(startersPayload.count, 4);

    const loadRpc = await callMcp(token, 3, 'tools/call', {
      name: 'load_video_starter',
      arguments: { starterId: 'sapphire-glass-rings' },
    });
    const loadPayload = JSON.parse(loadRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      scene: { sceneId: string; engine: string };
    };
    assert.equal(loadPayload.ok, true);
    assert.equal(loadPayload.scene.sceneId, 'sapphire-glass-rings');
    assert.equal(loadPayload.scene.engine, '3d-webgl');

    // 3. audit_video_scene (deterministic source hygiene check without requiring browser in CI)
    const auditRpc = await callMcp(token, 4, 'tools/call', {
      name: 'audit_video_scene',
      arguments: { includePixelProbe: false },
    });
    const auditPayload = JSON.parse(auditRpc.result?.content?.[0]?.text || '{}') as {
      ok: boolean;
      audit: { status: string };
    };
    assert.equal(auditPayload.ok, true);
    assert.equal(auditPayload.audit.status, 'pass');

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

  // 4. Seam compare FFmpeg filter builds hstack cleanly
  const seamArgs = buildSeamCompareArgs({
    leftImagePath: 'left.jpg',
    rightImagePath: 'right.jpg',
    outPath: '03_seam_F0_vs_Fend.jpg',
    withLabels: true,
  });
  const fc = seamArgs[seamArgs.indexOf('-filter_complex') + 1];
  assert.match(fc, /hstack=inputs=2/);
  assert.match(fc, /F0 START/);

  // 5. Windows D:\VectorMotion-Videos default path & Windows FFmpeg candidate paths
  const winDirs = resolveVideoOutputDirs({
    overrideRoot: '',
    platform: 'win32',
    hasDDrive: true,
  });
  assert.equal(winDirs.rootDir, 'D:\\VectorMotion-Videos');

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
        fps: 30,
        durationSec: 10,
        loopMode: 'seamless',
        exportFilename: 'sapphire.mp4',
      },
      tmpCatalogDir
    );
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
