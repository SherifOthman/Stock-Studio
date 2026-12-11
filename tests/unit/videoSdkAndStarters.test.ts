import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  computeThreeAct,
  vmVideo,
} from '../../src/video/sdk';
import { useVideoStudioStore } from '../../src/video/useVideoStudioStore';

test('vmVideo.math determinism & easing curve boundaries', () => {
  const r1 = vmVideo.math.seededRandom(42);
  const r2 = vmVideo.math.seededRandom(42);
  for (let i = 0; i < 10; i++) {
    assert.equal(r1(), r2());
  }
  assert.equal(vmVideo.math.hash2D(7, 13), vmVideo.math.hash2D(7, 13));

  for (const [name, fn] of Object.entries(vmVideo.easing)) {
    assert.ok(Math.abs(fn(0) - 0) < 1e-6, `${name}(0) should equal 0`);
    assert.ok(Math.abs(fn(1) - 1) < 1e-6, `${name}(1) should equal 1`);
  }
});

test('vmVideo.loop helpers guarantee exact periodic continuity f(0) === f(1)', () => {
  assert.ok(Math.abs(vmVideo.loop.sin(0, 2, 1.5, 0.3) - vmVideo.loop.sin(1, 2, 1.5, 0.3)) < 1e-12);
  assert.ok(Math.abs(vmVideo.loop.cos(0, 3, 2.0, 0.7) - vmVideo.loop.cos(1, 3, 2.0, 0.7)) < 1e-12);
  assert.ok(Math.abs(vmVideo.loop.wave(0, -2, 5, 1) - vmVideo.loop.wave(1, -2, 5, 1)) < 1e-12);
  assert.ok(Math.abs(vmVideo.loop.pingPong(0, 2) - vmVideo.loop.pingPong(1, 2)) < 1e-12);

  const p0 = vmVideo.loop.lissajous3D(0, [2, 1, 3], [1, 2, 1]);
  const p1 = vmVideo.loop.lissajous3D(1, [2, 1, 3], [1, 2, 1]);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(p0[i] - p1[i]) < 1e-12);
  }
});

test('3-Act timeline expands Hold duration without slowing Intro when total duration increases', () => {
  const short8s = computeThreeAct(2.2, 8, 4.4, 0);
  const long16s = computeThreeAct(2.2, 16, 4.4, 0);

  // Intro progress at 2.2s must remain identical (50%) regardless of total duration!
  assert.ok(Math.abs(short8s.intro - 0.5) < 1e-9);
  assert.ok(Math.abs(long16s.intro - 0.5) < 1e-9);
  assert.equal(short8s.act, 'intro');
  assert.equal(long16s.act, 'intro');

  // Hold duration increases by +8s when total duration increases from 8s to 16s
  assert.ok(Math.abs(short8s.holdDurationSec - 3.6) < 1e-9);
  assert.ok(Math.abs(long16s.holdDurationSec - 11.6) < 1e-9);

  // Seamless frameInfo at frameIndex === totalFrames produces exact t = 1.0 & phase = 2π
  const loopEnd = buildFrameInfo({
    frameIndex: 300,
    totalFrames: 300,
    fps: 30,
    durationSec: 10,
    loopMode: 'seamless',
    introSec: 0,
    outroSec: 0,
  });
  assert.equal(loopEnd.t, 1);
  assert.ok(Math.abs(loopEnd.phase - Math.PI * 2) < 1e-12);
});

test('OKLab color lerp and ramp generate valid hex colors', () => {
  const mid = vmVideo.color.oklabLerp('#0022aa', '#ffaa22', 0.5);
  assert.match(mid, /^#[0-9a-f]{6}$/);
  const ramp = vmVideo.color.oklabRamp(['#050b17', '#10b99e', '#ffd166'], 5);
  assert.equal(ramp.length, 5);
  assert.equal(ramp[0], '#050b17');
  assert.equal(ramp[4], '#ffd166');
});

test('compileVideoSceneCode sandbox compiles valid code and blocks forbidden network APIs', () => {
  const good = compileVideoSceneCode(`
    export function createScene() {
      return { engine: '2d-canvas', renderFrame() {}, dispose() {} };
    }
  `);
  assert.equal(good.ok, true);

  const badNetwork = compileVideoSceneCode(`
    export function createScene() {
      fetch('https://example.com');
      return { engine: '2d-canvas', renderFrame() {} };
    }
  `);
  assert.equal(badNetwork.ok, false);
  assert.match(badNetwork.error || '', /fetch/i);

  const badNoExport = compileVideoSceneCode(`const x = 42;`);
  assert.equal(badNoExport.ok, false);
});

test('Phase 2 SDK helpers: stagger, spring, tileableNoise2D, sampleCatmullRom, drawTrimmedCurve, and Three.js addons', () => {
  // 1. After Effects stagger & harmonic spring
  assert.equal(vmVideo.math.stagger(0, 2, 0.25, 0.5), 0);
  assert.equal(vmVideo.math.stagger(1.0, 2, 0.25, 0.5), 1);
  assert.equal(vmVideo.math.spring(0), 0);
  assert.equal(vmVideo.math.spring(1), 1);
  assert.ok(vmVideo.math.spring(0.35, { stiffness: 220, damping: 12 }) > 0.5);

  // 2. Tileable torus noise guarantees exact periodic wrap
  assert.ok(
    Math.abs(
      vmVideo.math.tileableNoise2D(0, 3.2, 16, 16, 99) -
        vmVideo.math.tileableNoise2D(16, 3.2, 16, 16, 99)
    ) < 1e-12
  );

  // 3. Three.js bundled addons & shader backdrop / tube ribbon creators
  assert.ok(vmVideo.three.RoundedBoxGeometry);
  assert.ok(vmVideo.three.RoomEnvironment);
  assert.ok(vmVideo.three.BufferGeometryUtils);
  assert.ok(vmVideo.three.Line2);
  assert.ok(vmVideo.three.LineMaterial);
  assert.ok(vmVideo.three.LineGeometry);

  const tracker = new vmVideo.three.ThreeResourceTracker();
  const ribbon = vmVideo.three.createTubeRibbon(
    [
      [-3, 0, 0],
      [-1, 1.2, 0.5],
      [1, -1.0, -0.5],
      [3, 0.4, 0],
    ],
    { colorStart: '#0f172a', colorEnd: '#eab308', radius: 0.2 },
    tracker
  );
  assert.ok(ribbon.geometry);

  const backdrop = vmVideo.three.createShaderBackdrop(
    { preset: 'aurora', colorA: '#040814', colorB: '#10b981', colorC: '#38bdf8' },
    tracker
  );
  backdrop.update(Math.PI, 5.0);
  assert.equal(backdrop.uniforms.uPhase.value, Math.PI);
  tracker.disposeAll();
});

test('2D procedural scene using withVirtualSpace, stagger, and drawTrimmedCurve executes cleanly over Intro and Hold', () => {
  const sampleCode = `
    export function createScene(ctx, vmVideo) {
      const pts = [{ x: 200, y: 800 }, { x: 700, y: 600 }, { x: 1200, y: 420 }, { x: 1700, y: 260 }];
      return {
        engine: '2d-canvas',
        renderFrame(c, frame) {
          vmVideo.canvas2d.paintBackground2D(c, ctx.width, ctx.height, ctx.backgroundMode);
          vmVideo.canvas2d.withVirtualSpace(c, ctx.width, ctx.height, (g) => {
            const prog = vmVideo.math.stagger(frame.timeSec, 0, 0.2, 2.0);
            vmVideo.canvas2d.drawTrimmedCurve(g, pts, 0, prog, { lineWidth: 6 });
          });
        },
        dispose() {},
      };
    }
  `;
  const compiled = compileVideoSceneCode(sampleCode);
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  const noopGrad = { addColorStop() {} };
  const calls: string[] = [];
  const mockCtx2d = {
    save() {},
    restore() {},
    scale() {},
    clearRect() {
      calls.push('clearRect');
    },
    fillRect() {
      calls.push('fillRect');
    },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc() {},
    roundRect() {},
    fill() {},
    stroke() {
      calls.push('stroke');
    },
    clip() {},
    translate() {},
    rotate() {},
    createLinearGradient() {
      return noopGrad;
    },
    createRadialGradient() {
      return noopGrad;
    },
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
  } as unknown as CanvasRenderingContext2D;

  const instance = compiled.factory.createScene(
    {
      width: 1920,
      height: 1080,
      fps: 30,
      durationSec: 8,
      loopMode: 'oneshot-3act',
      introSec: 4.4,
      outroSec: 0,
      backgroundMode: 'transparent',
      isTransparent: true,
      isGreenscreen: false,
      isPureBlack: false,
      ctx2d: mockCtx2d,
    },
    vmVideo,
    new vmVideo.three.ThreeResourceTracker()
  );

  assert.equal(instance.engine, '2d-canvas');
  if (instance.engine !== '2d-canvas') return;

  for (const frameIndex of [0, 30, 120, 239]) {
    const frame = buildFrameInfo({
      frameIndex,
      totalFrames: 240,
      fps: 30,
      durationSec: 8,
      loopMode: 'oneshot-3act',
      introSec: 4.4,
      outroSec: 0,
    });
    instance.renderFrame(mockCtx2d, frame);
  }
  assert.ok(calls.includes('clearRect'), 'Transparent mode must clear canvas alpha to 0');
  assert.ok(calls.includes('stroke'), 'drawTrimmedCurve must stroke when progress > 0');
  instance.dispose?.();
});

test('vmVideo.math noise2D, fbm2D, and periodicNoise2D guarantee deterministic seamless loop continuity', () => {
  const n0 = vmVideo.math.periodicNoise2D(0, 1.25, 1.6, 42);
  const nEnd = vmVideo.math.periodicNoise2D(Math.PI * 2, 1.25, 1.6, 42);
  assert.ok(Math.abs(n0 - nEnd) < 1e-9, `Expected periodic noise seam === 0, got ${Math.abs(n0 - nEnd)}`);
  assert.equal(vmVideo.math.fbm2D(3.2, -1.7, 4, 99), vmVideo.math.fbm2D(3.2, -1.7, 4, 99));
});

test('applyServerSnapshot respects followAiLive=false on unsolicited broadcasts but switches immediately when forceFocus=true', () => {
  const store = useVideoStudioStore.getState();
  useVideoStudioStore.setState({
    activeTabId: 'tab_1',
    followAiLive: false,
    tabs: [
      {
        tabId: 'tab_1',
        title: 'Tab One',
        status: 'ready',
        engine: '3d-webgl',
        hasScene: true,
        resolution: '1080p',
        aspectRatio: '16:9',
        fps: 30,
        durationSec: 10,
        backgroundMode: 'studio',
        auditStatus: 'pass',
        hasDraft: false,
        hasFinal: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  const baseSnapshot = {
    service: 'vectormotion-video' as const,
    version: '0.3.0',
    activeTabId: 'tab_2',
    tabs: [
      {
        tabId: 'tab_1',
        title: 'Tab One',
        status: 'ready' as const,
        engine: '3d-webgl' as const,
        hasScene: true,
        resolution: '1080p' as const,
        aspectRatio: '16:9' as const,
        fps: 30 as const,
        durationSec: 10,
        backgroundMode: 'studio' as const,
        auditStatus: 'pass' as const,
        hasDraft: false,
        hasFinal: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        tabId: 'tab_2',
        title: 'Tab Two',
        status: 'in_progress' as const,
        engine: '2d-canvas' as const,
        hasScene: true,
        resolution: '1080p' as const,
        aspectRatio: '16:9' as const,
        fps: 30 as const,
        durationSec: 10,
        backgroundMode: 'studio' as const,
        auditStatus: 'unrun' as const,
        hasDraft: false,
        hasFinal: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    scene: null,
    settings: store.settings,
    outputDirs: store.outputDirs,
    renderJob: store.renderJob,
    artifacts: store.artifacts,
    audit: store.audit,
    exportQueue: [],
    catalogCount: 0,
  };

  useVideoStudioStore.getState().applyServerSnapshot(baseSnapshot);
  assert.equal(useVideoStudioStore.getState().activeTabId, 'tab_1');
  assert.equal(useVideoStudioStore.getState().tabs.length, 2);

  useVideoStudioStore.getState().applyServerSnapshot(baseSnapshot, { forceFocus: true });
  assert.equal(useVideoStudioStore.getState().activeTabId, 'tab_2');
});
