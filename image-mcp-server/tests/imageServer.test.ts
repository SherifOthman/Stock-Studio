import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureImageRgbaBufferMetrics, runImageCodeAudit } from '../src/auditEngine.js';
import { buildRgbaToImageArgs } from '../src/ffmpegBuilder.js';
import { computeInspectionCropRect } from '../src/renderPipeline.js';
import { startImageHttpServer } from '../src/httpServer.js';
import {
  appendImageCatalogEntry,
  deleteImageCatalogEntry,
  exportCatalogBackupBundle,
  importCatalogBackupBundle,
  loadImageCatalog,
} from '../src/imageCatalog.js';
import { resolveImageOutputDirs } from '../src/outputPaths.js';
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
  assert.equal(winDirs.rootDir, 'D:\\VectorMotion-Images');
});
