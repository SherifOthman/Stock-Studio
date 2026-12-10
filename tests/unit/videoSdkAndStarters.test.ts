import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  computeThreeAct,
  vmVideo,
} from '../../src/video/sdk';
import { VIDEO_STARTER_SCENES, getVideoStarterById } from '../../src/video/starters';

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

test('all 4 benchmark starter scenes compile cleanly and satisfy microstock hygiene', () => {
  assert.equal(VIDEO_STARTER_SCENES.length, 4);
  const expectedIds = [
    'abstract-silk-waves',
    'ai-neural-horizon',
    'sapphire-glass-rings',
    'corporate-growth-chart',
  ];

  for (const id of expectedIds) {
    const starter = getVideoStarterById(id);
    assert.ok(starter, `Starter ${id} should exist`);
    const compiled = compileVideoSceneCode(starter.code);
    assert.equal(compiled.ok, true, `Starter ${id} failed to compile: ${compiled.ok ? '' : compiled.error}`);
    assert.equal(/\bfillText\s*\(|\bstrokeText\s*\(|\bMath\.random\s*\(|\bfetch\s*\(/.test(starter.code), false);
  }
});

test('2D Corporate Growth Chart starter executes cleanly across Intro and Hold without throwing', () => {
  const chart = getVideoStarterById('corporate-growth-chart');
  assert.ok(chart);
  const compiled = compileVideoSceneCode(chart.code);
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  // Lightweight mock CanvasRenderingContext2D for fast headless verification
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
    stroke() {},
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

  for (const frameIndex of [0, 60, 150, 239]) {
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
  instance.dispose?.();
});
