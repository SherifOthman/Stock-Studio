import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureImageRgbaBufferMetrics, runImageCodeAudit } from '../src/auditEngine.js';
import { ImageStudioWebSocketBridge } from '../src/bridge.js';
import {
  buildRgbaToImageArgs,
  checkImageBinaries,
  encodeFinalStockImageWithSafetyFloor,
  IMAGE_MIN_JPG_BYTES,
} from '../src/ffmpegBuilder.js';
import {
  computeInspectionCropRect,
  computePreviewOutputDimensions,
  ImageRenderPipeline,
  readJpegDimensions,
} from '../src/renderPipeline.js';
import { startImageHttpServer } from '../src/httpServer.js';
import {
  appendImageCatalogEntry,
  deleteImageCatalogEntry,
  exportCatalogBackupBundle,
  importCatalogBackupBundle,
  loadImageCatalog,
} from '../src/imageCatalog.js';
import {
  noteImageMcpToolEnd,
  noteImageMcpToolStart,
  resolveImageOutputDirs,
  scheduleWindowsShotsReady,
} from '../src/outputPaths.js';
import {
  createDefaultImageSettings,
  ImageSessionStore,
  resolveImageDimensions,
  sanitizeImageSettings,
} from '../src/sessionState.js';

test('Adobe Stock smart dimension presets and transparent PNG auto-lock behave deterministically', () => {
  const wallpaper = resolveImageDimensions({ preset: '16:9-wallpaper' });
  assert.equal(wallpaper.width, 6720);
  assert.equal(wallpaper.height, 3780);

  const banner = resolveImageDimensions({ preset: '3:1-banner' });
  assert.equal(banner.width, 10000);
  assert.equal(banner.height, 3333);

  const next = sanitizeImageSettings({ backgroundMode: 'transparent', format: 'jpg' }, createDefaultImageSettings());
  assert.equal(next.backgroundMode, 'transparent');
  assert.equal(next.format, 'png', 'Transparent mode must strictly enforce PNG format');
});

test('FFmpeg args preserve 4:4:4 chroma for commercial JPG and lossless RGBA for PNG', () => {
  const jpgArgs = buildRgbaToImageArgs({ width: 6720, height: 3780, format: 'jpg', outPath: 'out.jpg' });
  assert.ok(jpgArgs.includes('yuvj444p'));
  assert.ok(jpgArgs.includes('-q:v'));

  const pngArgs = buildRgbaToImageArgs({ width: 10000, height: 3333, format: 'png', outPath: 'out.png' });
  assert.ok(pngArgs.includes('png'));
  assert.ok(pngArgs.includes('rgba'));

  const cropArgs = buildRgbaToImageArgs({
    width: 3840,
    height: 2160,
    format: 'jpg-preview',
    outPath: 'zoom.jpg',
    cropRect: { x: 960, y: 540, width: 1280, height: 720 },
  });
  const vfIdx = cropArgs.indexOf('-vf');
  assert.ok(vfIdx >= 0 && cropArgs[vfIdx + 1].includes('crop=1280:720:960:540'));

  const zCrop = computeInspectionCropRect({
    shot: { mode: 'zoom', cx: 0.5, cy: 0.5, zoom: 4 },
    bufferWidth: 3840,
    bufferHeight: 2160,
    nativeWidth: 6720,
    nativeHeight: 3780,
  });
  assert.deepEqual(zCrop, { x: 1440, y: 810, width: 960, height: 540 });
});

test('Audit engine detects transparent edge alpha violations, 4x4 regional glare, and forbidden APIs', () => {
  const w = 160;
  const h = 160;
  const rgba = new Uint8Array(w * h * 4);
  // Paint solid center starburst while keeping borders alpha=0
  for (let y = 30; y < 130; y++) {
    for (let x = 30; x < 130; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 80;
      rgba[i + 1] = 160;
      rgba[i + 2] = 240;
      rgba[i + 3] = 255;
    }
  }
  const metrics = measureImageRgbaBufferMetrics(rgba, w, h);
  assert.equal(metrics.transparentCornerAlphaZeroRatio, 1);

  const cleanCode = `export function createScene(ctx, vmVideo) {
    const r = vmVideo.math.seededRandom(12);
    return { engine: '2d-canvas', renderFrame(c) { vmVideo.canvas2d.paintBackground2D(c, ctx.width, ctx.height, ctx.backgroundMode); } };
  }`;
  const settings = sanitizeImageSettings({ backgroundMode: 'transparent' });
  const auditPass = runImageCodeAudit(
    { sceneId: 'test-1', title: 'Star', engine: '2d-canvas', code: cleanCode, updatedAt: new Date().toISOString() },
    settings,
    metrics
  );
  assert.equal(auditPass.status, 'pass');

  const dirtyAudit = runImageCodeAudit(
    { sceneId: 'bad-1', title: 'Bad', engine: '2d-canvas', code: 'export function createScene() { Math.random(); ctx.fillText("x",0,0); }', updatedAt: new Date().toISOString() },
    settings
  );
  assert.equal(dirtyAudit.status, 'fail');
});

test('Image catalog append, backup export/import, and delete work cleanly in temp dir', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-cat-'));
  try {
    appendImageCatalogEntry({
      id: 'grain-1',
      title: 'Ribbed Frosted Glass Mesh',
      engine: '3d-webgl',
      preset: '16:9-wallpaper',
      width: 6720,
      height: 3780,
      backgroundMode: 'studio',
      format: 'jpg',
      exportFilename: 'ribbed.jpg',
      status: 'exported',
      code: 'export function createScene(){}',
    }, tmpDir);
    assert.equal(loadImageCatalog(tmpDir).length, 1);
    const bundle = exportCatalogBackupBundle(tmpDir);
    assert.equal(bundle.entries.length, 1);

    const del = deleteImageCatalogEntry('grain-1', tmpDir);
    assert.equal(del.removed, true);
    assert.equal(loadImageCatalog(tmpDir).length, 0);

    const imp = importCatalogBackupBundle(bundle, tmpDir);
    assert.equal(imp.importedCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Isolated image HTTP server handles /image prefix OAuth metadata & health on ephemeral port', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-srv-'));
  const sessionStore = new ImageSessionStore({ outputRoot: tmpRoot, persist: false });
  const envPath = path.join(tmpRoot, '.env.image-mcp');
  const port = 49310 + Math.floor(Math.random() * 500);
  const srv = await startImageHttpServer({
    port,
    host: '127.0.0.1',
    sessionStore,
    tokensPath: null,
    enableTunnelMonitor: false,
    envConfig: {
      IMAGE_OAUTH_CLIENT_ID: 'vmi_test',
      IMAGE_OAUTH_CLIENT_SECRET: crypto.randomBytes(8).toString('hex'),
      IMAGE_OAUTH_PASSCODE: 'test-pass',
      IMAGE_MCP_HTTP_PORT: port,
    },
  });
  try {
    const h = await fetch(`http://127.0.0.1:${port}/image/health`);
    assert.equal(h.status, 200);
    const hJson = (await h.json()) as { service: string; port: number };
    assert.equal(hJson.service, 'vectormotion-image');
    assert.equal(hJson.port, port);

    const wk = await fetch(`http://127.0.0.1:${port}/image/.well-known/oauth-authorization-server`);
    assert.equal(wk.status, 200);
    const wkJson = (await wk.json()) as { authorization_endpoint: string };
    assert.ok(wkJson.authorization_endpoint.endsWith('/image/authorize'));
  } finally {
    await srv.close();
    fs.rmSync(envPath, { force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveImageOutputDirs isolates image outputs away from SVG/Video folders', () => {
  const winDirs = resolveImageOutputDirs({ platform: 'win32', hasDDrive: true });
  assert.ok(winDirs.rootDir.endsWith(path.win32.join('VectorMotion', 'image')));
  assert.equal(winDirs.exportsDir, path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'Images'));
});

test('computePreviewOutputDimensions and readJpegDimensions report exact aspect-accurate sizes (16:9, 3:2, 2:3, 1:1)', () => {
  assert.deepEqual(computePreviewOutputDimensions(3840, 2160, 1280), { width: 1280, height: 720 });
  assert.deepEqual(computePreviewOutputDimensions(3840, 2560, 1280), { width: 1280, height: 854 });
  assert.deepEqual(computePreviewOutputDimensions(854, 1280, 1280), { width: 854, height: 1280 });
  assert.deepEqual(computePreviewOutputDimensions(3840, 3840, 1280), { width: 1280, height: 1280 });

  // Verify minimal valid JPEG SOF0 header parsing (1280x720)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-jpeg-'));
  try {
    const jpegPath = path.join(tmpDir, 'sample.jpg');
    const buf = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, // SOF0
      0x00, 0x11, // length = 17
      0x08,       // precision
      0x02, 0xd0, // height = 720
      0x05, 0x00, // width = 1280
      0x03,       // components
      0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
      0xff, 0xd9, // EOI
    ]);
    fs.writeFileSync(jpegPath, buf);
    assert.deepEqual(readJpegDimensions(jpegPath), { width: 1280, height: 720 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ImageRenderPipeline serializes concurrent renderPreviewAndAudit calls in FIFO order without dropping shots', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-fifo-'));
  try {
    const store = new ImageSessionStore({ outputRoot: tmpRoot, persist: false });
    const bridge = new ImageStudioWebSocketBridge(store, 0);
    const tab1 = store.getTab().tabId;
    store.setScene({
      title: 'Tab One',
      engine: '2d-canvas',
      code: 'export function createScene(){ return { engine: "2d-canvas", renderFrame(){} }; }',
    }, tab1);
    const tab2 = store.createTab({ title: 'Tab Two', activate: false }).tabId;
    store.setScene({
      title: 'Tab Two',
      engine: '2d-canvas',
      code: 'export function createScene(){ return { engine: "2d-canvas", renderFrame(){} }; }',
    }, tab2);

    const events: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    const pipeline = new ImageRenderPipeline(store, bridge, 4130, {
      draftExecutorOverride: async ({ tabId, shots }) => {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        events.push(`start:${tabId}:${shots?.length ?? 0}`);
        await new Promise((r) => setTimeout(r, tabId === tab1 ? 35 : 10));
        events.push(`end:${tabId}`);
        activeCount--;
        return {
          ok: true,
          tier: 'draft',
          tabId,
          jobId: `job_${tabId}`,
          files: (shots ?? [{ mode: 'full' }]).map((s, i) => ({
            name: `${tabId}_${i}.jpg`,
            path: `/tmp/${tabId}_${i}.jpg`,
            mode: s.mode ?? 'full',
            fileSizeKb: 42,
            width: 1280,
            height: 720,
          })),
        };
      },
    });

    const [r1, r2, r3] = await Promise.all([
      pipeline.renderPreviewAndAudit({ tabId: tab1, shots: [{ mode: 'full' }, { mode: 'zoom', cx: 0.5, cy: 0.5, zoom: 3 }] }),
      pipeline.renderPreviewAndAudit({ tabId: tab2, shots: [{ mode: 'full' }] }),
      pipeline.renderPreviewAndAudit({ tabId: tab1, clearFolder: false }),
    ]);

    assert.equal(maxConcurrent, 1, 'Concurrent inspections must execute strictly sequentially');
    assert.deepEqual(events, [
      `start:${tab1}:2`,
      `end:${tab1}`,
      `start:${tab2}:1`,
      `end:${tab2}`,
      `start:${tab1}:0`,
      `end:${tab1}`,
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r1.files?.length, 2, 'Zoom shot on first tab must not be dropped');
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(pipeline.hasPendingInspections(), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Quiet shots alert only fires after new shots and never after pure status/list tool calls', async () => {
  let alertCount = 0;
  let lastTotal = 0;

  // Pure status/list call with no shots scheduled must not fire anything
  noteImageMcpToolStart();
  noteImageMcpToolEnd();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(alertCount, 0);

  // Two shot batches back-to-back followed by another tool call -> consolidates into ONE single alert
  noteImageMcpToolStart();
  scheduleWindowsShotsReady('Test', 2, 'shot', 45, (total) => {
    alertCount++;
    lastTotal = total;
    return true;
  });
  noteImageMcpToolEnd();

  await new Promise((r) => setTimeout(r, 20));
  noteImageMcpToolStart();
  scheduleWindowsShotsReady('Test', 3, 'shot', 45, (total) => {
    alertCount++;
    lastTotal = total;
    return true;
  });
  noteImageMcpToolEnd();

  assert.equal(alertCount, 0, 'Must wait for quiet window before firing');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(alertCount, 1, 'Must fire exactly once for the whole burst');
  assert.equal(lastTotal, 5);
});

test('Commercial Image safety guardrails: custom dimensions clamp into [2000..10000] & [6MP..50MP], and smooth studio JPG clears >= 600 KB Magnific floor', async () => {
  const tooSmall = resolveImageDimensions({ preset: 'custom', width: 1280, height: 1280 });
  assert.ok(Math.min(tooSmall.width, tooSmall.height) >= 2000);
  assert.ok(tooSmall.width * tooSmall.height >= 6_000_000, 'Must reach 6 MP for 123RF + Magnific');

  const tooBig = resolveImageDimensions({ preset: 'custom', width: 12000, height: 12000 });
  assert.ok(Math.max(tooBig.width, tooBig.height) <= 10000);
  assert.ok(tooBig.width * tooBig.height <= 50_000_000, 'Must stay <= 50 MP for Vecteezy');

  const bins = await checkImageBinaries();
  if (!bins.ffmpegPath) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-floor-'));
  try {
    const w = 6720;
    const h = 3780;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = Math.round((x / w) * 180);
        rgba[i + 1] = Math.round((y / h) * 140);
        rgba[i + 2] = 220;
        rgba[i + 3] = 255;
      }
    }
    const outPath = path.join(tmpDir, 'smooth_6k_studio.jpg');
    const res = await encodeFinalStockImageWithSafetyFloor(bins.ffmpegPath, rgba, {
      width: w,
      height: h,
      format: 'jpg',
      backgroundMode: 'studio',
      outPath,
    });
    assert.ok(res.sizeBytes >= IMAGE_MIN_JPG_BYTES, `Expected >= ${IMAGE_MIN_JPG_BYTES} bytes, got ${res.sizeBytes}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Creating a new image tab or closing an exported tab resets exportStatus="idle" and finalOutputPath=null', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-img-tabreset-'));
  try {
    const store = new ImageSessionStore({ outputRoot: tmpRoot, persist: false });
    const tab2 = store.createTab({ title: 'Exported Second Tab' });
    store.setScene({
      title: 'Exported Second Tab',
      engine: '2d-canvas',
      code: 'export function createScene(){ return { engine: "2d-canvas", renderFrame(){} }; }',
    }, tab2.tabId);
    store.updateRenderJob({ status: 'complete', tier: 'final', message: 'Export complete' }, tab2.tabId);
    store.setArtifacts({ finalOutputPath: 'D:\\Exports\\done.jpg', finalOutputUrl: 'http://localhost/done.jpg' }, tab2.tabId);

    // Replacing the scene on the same tab must also clear prior export completion markers
    store.setScene({
      title: 'Updated Scene',
      engine: '2d-canvas',
      code: 'export function createScene(){ return { engine: "2d-canvas", renderFrame(){} }; }',
    }, tab2.tabId);
    let summary = store.listTabs().find((t) => t.tabId === tab2.tabId);
    assert.equal(summary?.exportStatus, 'idle');
    assert.equal(summary?.finalOutputPath, null);

    // Mark complete again, add to exportQueue history, close tab2, and create a fresh tab
    store.updateRenderJob({ status: 'complete', tier: 'final', message: 'Export complete' }, tab2.tabId);
    store.setArtifacts({ finalOutputPath: 'D:\\Exports\\done2.jpg' }, tab2.tabId);
    store.setExportQueue([{
      jobId: 'img_job_old',
      tabId: tab2.tabId,
      title: 'Old Completed',
      status: 'complete',
      width: 6720,
      height: 3780,
      format: 'jpg',
      backgroundMode: 'studio',
      elapsedSec: 2,
    }]);
    store.closeTab(tab2.tabId);

    const freshTab = store.createTab({ title: 'Fresh Replacement Tab' });
    assert.notEqual(freshTab.tabId, tab2.tabId, 'Closed exported tabId must not be reused');
    const freshSummary = store.listTabs().find((t) => t.tabId === freshTab.tabId);
    assert.equal(freshSummary?.exportStatus, 'idle');
    assert.equal(freshSummary?.finalOutputPath, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Audit engine warns when 2D scene stretches a small fixed offscreen canvas full-frame', () => {
  const settings: ImageSettings = {
    preset: '3:2-photo',
    width: 6000,
    height: 4000,
    backgroundMode: 'studio',
    format: 'jpg',
    seedPhase: 0,
  };
  const badScene: ImageSceneRecord = {
    sceneId: 'scn_upscale',
    title: 'Upscaled Tile',
    engine: '2d-canvas',
    code: `
      export function createScene(ctx, vmVideo, tracker) {
        const bgTile = document.createElement('canvas');
        bgTile.width = 512;
        bgTile.height = 512;
        return {
          engine: '2d-canvas',
          renderFrame(c) { c.drawImage(bgTile, 0, 0, ctx.width, ctx.height); }
        };
      }
    `,
    updatedAt: new Date().toISOString(),
  };
  const res = runImageCodeAudit(badScene, settings);
  const check = res.checks.find((c) => c.id === 'native_resolution_purity');
  assert.equal(check?.status, 'warn');
});

test('Audit engine flags fake DSLR photo-bait wording on opaque JPG exports', () => {
  const settings: ImageSettings = {
    preset: '3:2-photo',
    width: 6000,
    height: 4000,
    backgroundMode: 'studio',
    format: 'jpg',
    seedPhase: 0,
  };
  const scene: ImageSceneRecord = {
    sceneId: 'scn_photobait',
    title: 'Warm Italian Terrazzo Stone Surface Texture',
    engine: '3d-webgl',
    code: 'export function createScene(ctx, vmVideo, tracker){ tracker.addDisposer(()=>{}); return { engine: "3d-webgl", scene: {}, camera: {}, update(){} }; }',
    updatedAt: new Date().toISOString(),
  };
  const res = runImageCodeAudit(scene, settings);
  const check = res.checks.find((c) => c.id === 'photo_bait_check');
  assert.equal(check?.status, 'warn');
});
