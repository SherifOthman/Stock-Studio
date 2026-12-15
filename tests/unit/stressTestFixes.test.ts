import assert from 'node:assert/strict';
import test from 'node:test';
import { vmVideo } from '../../src/video/sdk';
import { useImageStudioStore } from '../../src/image/useImageStudioStore';
import { useVideoStudioStore } from '../../src/video/useVideoStudioStore';
import { defaultVideoBridgeAdapter } from '../../src/video/videoBridgeAdapter';
import { useWorkspaceStore } from '../../src/video/useWorkspaceStore';
import { detectLockedBackgroundMode } from '../../src/utils/stageCaptureAndBgLock';

test('bakeRigidBodySim handles scalar gravity, scalar containerBoundsXZ, shape.type/size/string, and optional fields safely', () => {
  const baked = vmVideo.physics.bakeRigidBodySim({
    durationSec: 1.5,
    stepRate: 30,
    gravity: -9.81,
    groundY: 0,
    containerBoundsXZ: 4,
    bodies: [
      { shape: 'sphere', position: [0, 3, 0] },
      { shape: { type: 'box', size: [0.8, 0.6, 0.8] }, mass: 2, position: [0.5, 4, 0] },
      { shape: { type: 'cylinder', radius: 0.3, height: 1.0 }, position: [-0.5, 3.5, 0.2] },
      // Missing shape & position entirely
      {} as never,
    ],
  });

  assert.equal(baked.bodyCount, 4);
  for (let i = 0; i < 4; i++) {
    const sample = baked.sampleBody(i, 0.75);
    assert.ok(Number.isFinite(sample.position.x) && Number.isFinite(sample.position.y) && Number.isFinite(sample.position.z));
    assert.ok(Number.isFinite(sample.quaternion.w));
  }
  // Falling sphere should drop below its initial y=3
  assert.ok(baked.sampleBody(0, 0.75).position.y < 2.5);
});

function createRecordingCtx2D(width: number, height: number) {
  const ops: Array<{ op: string; fillStyle?: string; args: unknown[] }> = [];
  let fillStyle = '#000000';
  const ctx = {
    save: () => ops.push({ op: 'save', args: [] }),
    restore: () => ops.push({ op: 'restore', args: [] }),
    clearRect: (...args: unknown[]) => ops.push({ op: 'clearRect', args }),
    fillRect: (...args: unknown[]) => ops.push({ op: 'fillRect', fillStyle, args }),
    beginPath: () => ops.push({ op: 'beginPath', args: [] }),
    closePath: () => ops.push({ op: 'closePath', args: [] }),
    moveTo: (...args: unknown[]) => ops.push({ op: 'moveTo', args }),
    lineTo: (...args: unknown[]) => ops.push({ op: 'lineTo', args }),
    arc: (...args: unknown[]) => ops.push({ op: 'arc', args }),
    ellipse: (...args: unknown[]) => ops.push({ op: 'ellipse', args }),
    quadraticCurveTo: (...args: unknown[]) => ops.push({ op: 'quadraticCurveTo', args }),
    rect: (...args: unknown[]) => ops.push({ op: 'rect', args }),
    clip: () => ops.push({ op: 'clip', args: [] }),
    fill: () => ops.push({ op: 'fill', fillStyle, args: [] }),
    stroke: () => ops.push({ op: 'stroke', fillStyle, args: [] }),
    translate: (...args: unknown[]) => ops.push({ op: 'translate', args }),
    rotate: (...args: unknown[]) => ops.push({ op: 'rotate', args }),
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(val: string) {
      fillStyle = val;
    },
    strokeStyle: '#000000',
    lineWidth: 1,
    globalAlpha: 1,
    canvas: { width, height },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

test('drawLumaWipe2D ink-brush enforces strict 100% pure black/white locks at progress=0 and progress=1 for both inOut modes', () => {
  const W = 640;
  const H = 360;

  // 1) progress = 0 -> strictly pure black fillRect only, ZERO white fill/arc/ellipse calls
  {
    const { ctx, ops } = createRecordingCtx2D(W, H);
    vmVideo.transitions.drawLumaWipe2D(ctx, W, H, 0, {
      style: 'ink-brush',
      backgroundMode: 'black',
      fillColor: '#ffffff',
      inOut: false,
    });
    const whiteDraws = ops.filter((o) => (o.op === 'fill' || o.op === 'fillRect') && o.fillStyle?.toLowerCase() === '#ffffff');
    assert.equal(whiteDraws.length, 0, 'progress=0 must draw zero white pixels');
  }

  // 2) progress = 1 with inOut: false -> full-frame solid white fillRect covering entire canvas
  {
    const { ctx, ops } = createRecordingCtx2D(W, H);
    vmVideo.transitions.drawLumaWipe2D(ctx, W, H, 1, {
      style: 'ink-brush',
      backgroundMode: 'black',
      fillColor: '#ffffff',
      inOut: false,
    });
    const fullWhiteFill = ops.find(
      (o) =>
        o.op === 'fillRect' &&
        o.fillStyle?.toLowerCase() === '#ffffff' &&
        o.args[0] === 0 &&
        o.args[1] === 0 &&
        o.args[2] === W &&
        o.args[3] === H
    );
    assert.ok(fullWhiteFill, 'progress=1 with inOut=false must lock to 100% solid white fillRect');
  }

  // 3) progress = 1 with inOut: true -> strictly pure black (zero white pixels left over at end of loop)
  {
    const { ctx, ops } = createRecordingCtx2D(W, H);
    vmVideo.transitions.drawLumaWipe2D(ctx, W, H, 1, {
      style: 'ink-brush',
      backgroundMode: 'black',
      fillColor: '#ffffff',
      inOut: true,
    });
    const whiteDraws = ops.filter((o) => (o.op === 'fill' || o.op === 'fillRect') && o.fillStyle?.toLowerCase() === '#ffffff');
    assert.equal(whiteDraws.length, 0, 'progress=1 with inOut=true must lock back to 100% pure black');
  }
});

test('4D torus-mapped PBR textures wrap seamlessly across U and V borders and generate quickly', () => {
  const tracker = new vmVideo.three.ThreeResourceTracker();
  const presets = ['brushed-brass', 'brushed-steel', 'terrazzo', 'veined-marble', 'architectural-concrete'] as const;

  for (const preset of presets) {
    const t0 = performance.now();
    const set = vmVideo.textures.createPbrTextureSet(preset, { size: 128, seed: 42 }, tracker);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 600, `${preset} 128px generation took ${elapsedMs.toFixed(1)}ms (expected < 600ms)`);

    const data = set.map.image.data as Uint8Array;
    const size = set.size;

    const colDiff = (x1: number, x2: number) => {
      let sum = 0;
      for (let y = 0; y < size; y++) {
        const a = (y * size + x1) * 4;
        const b = (y * size + x2) * 4;
        sum += Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) + Math.abs(data[a + 2] - data[b + 2]);
      }
      return sum / (size * 3);
    };
    const rowDiff = (y1: number, y2: number) => {
      let sum = 0;
      for (let x = 0; x < size; x++) {
        const a = (y1 * size + x) * 4;
        const b = (y2 * size + x) * 4;
        sum += Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) + Math.abs(data[a + 2] - data[b + 2]);
      }
      return sum / (size * 3);
    };

    const avgSeamX = colDiff(0, size - 1);
    const avgSeamY = rowDiff(0, size - 1);
    let maxIntX = 0;
    let maxIntY = 0;
    for (let i = 0; i < size - 1; i++) {
      maxIntX = Math.max(maxIntX, colDiff(i, i + 1));
      maxIntY = Math.max(maxIntY, rowDiff(i, i + 1));
    }
    assert.ok(
      avgSeamX <= Math.max(12, maxIntX * 1.15),
      `${preset} horizontal seam diff (${avgSeamX.toFixed(2)}) exceeds interior max gradient (${maxIntX.toFixed(2)})`
    );
    assert.ok(
      avgSeamY <= Math.max(12, maxIntY * 1.15),
      `${preset} vertical seam diff (${avgSeamY.toFixed(2)}) exceeds interior max gradient (${maxIntY.toFixed(2)})`
    );
  }

  tracker.disposeAll();
});

test('Image Studio MCP drawer defaults closed and Video Studio cancelRender preserves active backgroundMode', async () => {
  assert.equal(useImageStudioStore.getState().mcpDrawerOpen, false);

  const prevState = useVideoStudioStore.getState();
  const originalCancel = defaultVideoBridgeAdapter.cancelRender.bind(defaultVideoBridgeAdapter);

  try {
    useVideoStudioStore.setState({
      activeTabId: 'tab_gs',
      settings: { ...prevState.settings, backgroundMode: 'greenscreen' },
    });

    // Mock server returning a snapshot with a different backgroundMode ('studio')
    defaultVideoBridgeAdapter.cancelRender = async () => ({
      activeTabId: 'tab_gs',
      settings: { ...prevState.settings, backgroundMode: 'studio' },
      exportQueue: [],
      renderJob: { status: 'cancelled' },
      wakeLockActive: false,
      tabs: prevState.tabs,
    }) as never;

    await useVideoStudioStore.getState().cancelRender();
    assert.equal(
      useVideoStudioStore.getState().settings.backgroundMode,
      'greenscreen',
      'Cancelling a video render must never overwrite the active tab backgroundMode'
    );
  } finally {
    defaultVideoBridgeAdapter.cancelRender = originalCancel;
    useVideoStudioStore.setState({
      activeTabId: prevState.activeTabId,
      settings: prevState.settings,
    });
  }
});

test('detectLockedBackgroundMode, cross-studio export summaries, and clearCompletedExports work cleanly', () => {
  // 1. Explicit lock declaration & additive pure-black auto-lock vs flexible multi-mode scenes
  const blackLocked = detectLockedBackgroundMode('return { engine: "3d-webgl", lockedBackgroundMode: "black" };');
  assert.equal(blackLocked.lockedMode, 'black');
  assert.ok(blackLocked.reason?.includes('Screen/Add'));

  const greenLocked = detectLockedBackgroundMode('const cfg = { supportedBackgroundModes: ["greenscreen"] };');
  assert.equal(greenLocked.lockedMode, 'greenscreen');

  const additiveBlackOnly = detectLockedBackgroundMode(`
    const mat = new THREE.PointsMaterial({ blending: THREE.AdditiveBlending });
    renderer.setClearColor(0x000000, 1);
  `);
  assert.equal(additiveBlackOnly.lockedMode, 'black');

  const flexibleScene = detectLockedBackgroundMode(`
    if (ctx.isTransparent) renderer.setClearColor(0x000000, 0);
    const mat = new THREE.PointsMaterial({ blending: THREE.AdditiveBlending });
  `);
  assert.equal(flexibleScene.lockedMode, null);

  // 2. Cross-studio export summaries & clearCompletedExports dismiss finished items without inflating batch counts
  const prevVideo = useVideoStudioStore.getState();
  const prevImage = useImageStudioStore.getState();
  const prevWs = useWorkspaceStore.getState();
  try {
    useVideoStudioStore.setState({
      dismissedCompletedJobIds: [],
      exportQueue: [
        { jobId: 'v1', tabId: 't1', title: 'Done One', resolution: '4k', aspectRatio: '16:9', fps: 60, backgroundMode: 'studio', format: 'mp4-h264', outputDir: 'D:\\Exports', createdAt: '2026-01-01T00:00:00Z', status: 'complete', paused: false, frame: 300, totalFrames: 300, elapsedSec: 12, etaSec: null },
        { jobId: 'v2', tabId: 't2', title: 'Rendering Two', resolution: '4k', aspectRatio: '16:9', fps: 60, backgroundMode: 'studio', format: 'mp4-h264', outputDir: 'D:\\Exports', createdAt: '2026-01-01T00:00:01Z', status: 'rendering', paused: false, frame: 150, totalFrames: 300, elapsedSec: 6, etaSec: 6 },
        { jobId: 'v3', tabId: 't3', title: 'Queued Three', resolution: '4k', aspectRatio: '16:9', fps: 60, backgroundMode: 'studio', format: 'mp4-h264', outputDir: 'D:\\Exports', createdAt: '2026-01-01T00:00:02Z', status: 'queued', paused: false, frame: 0, totalFrames: 300, elapsedSec: 0, etaSec: null },
      ],
    });
    useVideoStudioStore.getState().clearCompletedExports();
    assert.deepEqual(useVideoStudioStore.getState().dismissedCompletedJobIds, ['v1']);

    useImageStudioStore.setState({
      dismissedCompletedJobIds: [],
      exportQueue: [
        { jobId: 'i1', tabId: 'it1', title: 'Img Done', status: 'complete', width: 6720, height: 3780, format: 'jpg', backgroundMode: 'studio', elapsedSec: 4 },
        { jobId: 'i2', tabId: 'it2', title: 'Img Active', status: 'rendering', width: 6720, height: 3780, format: 'png', backgroundMode: 'transparent', elapsedSec: 2 },
      ],
    });
    useImageStudioStore.getState().clearCompletedExports();
    assert.deepEqual(useImageStudioStore.getState().dismissedCompletedJobIds, ['i1']);

    // Verify image summary reports 0 (no fake 50% progress) and video queue refuses backward frame regressions
    useImageStudioStore.getState().applyServerSnapshot({
      tabId: 'it2',
      tabs: prevImage.tabs,
      scene: null,
      settings: prevImage.settings,
      renderJob: { status: 'rendering', tier: 'final', message: 'Exporting' },
      artifacts: prevImage.artifacts,
      audit: prevImage.audit,
      exportQueue: [
        { jobId: 'i2', tabId: 'it2', title: 'Img Active', status: 'rendering', width: 6720, height: 3780, format: 'png', backgroundMode: 'transparent', elapsedSec: 2 },
      ],
      wakeLockActive: true,
      catalogCount: 0,
      outputDirs: prevImage.outputDirs,
    } as never);
    assert.equal(useWorkspaceStore.getState().imageExportSummary?.pct, 0);

    useVideoStudioStore.setState({
      exportQueue: [
        { jobId: 'v-mono', tabId: 't2', title: 'Monotonic Test', resolution: '4k', aspectRatio: '16:9', fps: 60, backgroundMode: 'black', format: 'mp4-h264', outputDir: 'D:\\Exports', createdAt: '2026-01-01T00:00:01Z', status: 'rendering', paused: false, frame: 240, totalFrames: 600, elapsedSec: 12, etaSec: 18 },
      ],
    });
    useVideoStudioStore.getState().applyServerSnapshot({
      activeTabId: 't2',
      tabs: prevVideo.tabs,
      scene: null,
      settings: prevVideo.settings,
      renderJob: prevVideo.renderJob,
      artifacts: prevVideo.artifacts,
      audit: prevVideo.audit,
      outputDirs: prevVideo.outputDirs,
      exportQueue: [
        { jobId: 'v-mono', tabId: 't2', title: 'Monotonic Test', resolution: '4k', aspectRatio: '16:9', fps: 60, backgroundMode: 'black', format: 'mp4-h264', outputDir: 'D:\\Exports', createdAt: '2026-01-01T00:00:01Z', status: 'rendering', paused: false, frame: 60, totalFrames: 600, elapsedSec: 3, etaSec: 27 },
      ],
    } as never);
    assert.equal(useVideoStudioStore.getState().exportQueue[0]?.frame, 240);
    assert.equal(useWorkspaceStore.getState().videoExportSummary?.pct, 40);
  } finally {
    useVideoStudioStore.setState({
      exportQueue: prevVideo.exportQueue,
      dismissedCompletedJobIds: prevVideo.dismissedCompletedJobIds,
    });
    useImageStudioStore.setState({
      exportQueue: prevImage.exportQueue,
      dismissedCompletedJobIds: prevImage.dismissedCompletedJobIds,
    });
    useWorkspaceStore.setState({
      videoExportSummary: prevWs.videoExportSummary,
      imageExportSummary: prevWs.imageExportSummary,
    });
  }
});
