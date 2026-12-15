import * as THREE from 'three';
import { bio } from './bio';
import { canvas2d } from './canvas2dHelpers';
import { csg } from './csg';
import { kits } from './kits';
import {
  buildFrameInfo,
  clamp,
  clamp01,
  color,
  computeThreeAct,
  easing,
  fbm2D,
  hash2D,
  lerp,
  loopMath,
  noise2D,
  periodicNoise2D,
  seededRandom,
  smoothstep,
  spring,
  stagger,
  tileableNoise2D,
  TWO_PI,
} from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';
import { physics } from './physics';
import { textures } from './textures';
import { threeHelpers, ThreeResourceTracker } from './threeHelpers';
import { transitions } from './transitions';
import type { VideoSceneInstance, VideoSceneSetupContext } from './types';
import { voronoi } from './voronoi';

export * from './types';
export * from './perfLimits';
export * from './mathAndMotion';
export * from './canvas2dHelpers';
export * from './postProcessing';
export * from './threeHelpers';
export * from './csg';
export * from './voronoi';
export * from './physics';
export * from './textures';
export * from './bio';
export * from './transitions';
export * from './kits';

/**
 * Unified `vmVideo` AI Helper SDK passed into every programmatic 2D & 3D video/image scene
 * (identical API in browser Live Preview and headless Playwright render runners).
 */
export const vmVideo = {
  THREE,
  TWO_PI,
  perfLimits: PERF_LIMITS,
  math: {
    clamp,
    clamp01,
    lerp,
    smoothstep,
    seededRandom,
    hash2D,
    noise2D,
    tileableNoise2D,
    fbm2D,
    periodicNoise2D,
    stagger,
    spring,
    loop: loopMath,
  },
  loop: loopMath,
  easing,
  timeline: {
    threeAct: computeThreeAct,
    buildFrameInfo,
  },
  color,
  canvas2d,
  three: threeHelpers,
  csg,
  voronoi,
  physics,
  textures,
  bio,
  transitions,
  kits,
};

export type VmVideoSdk = typeof vmVideo;

export interface CompiledVideoSceneFactory {
  createScene: (
    ctx: VideoSceneSetupContext,
    sdk: VmVideoSdk,
    tracker: ThreeResourceTracker
  ) => VideoSceneInstance;
}

const DISALLOWED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bfetch\s*\(/, reason: 'External network calls (fetch) are forbidden in procedural video scenes.' },
  { pattern: /\bXMLHttpRequest\b/, reason: 'XMLHttpRequest is forbidden in procedural video scenes.' },
  { pattern: /\bWebSocket\b/, reason: 'Direct WebSocket connections are forbidden in procedural video scenes.' },
  { pattern: /\bwindow\.open\s*\(/, reason: 'window.open is forbidden in procedural video scenes.' },
  { pattern: /\blocalStorage\b|\bsessionStorage\b|\bdocument\.cookie\b/, reason: 'Browser storage/cookie access is forbidden inside scene code.' },
];

/**
 * Safely compile a dynamic AI-authored video scene module into a callable factory.
 * Supports either:
 *   - `export function createScene(ctx, vmVideo, tracker) { ... }`
 *   - `function createScene(ctx, vmVideo, tracker) { ... } return createScene;`
 * Automatically strips static `import` statements for `three` / `vmVideo` so clean ESM syntax works seamlessly.
 */
export function compileVideoSceneCode(sourceCode: string): {
  ok: true;
  factory: CompiledVideoSceneFactory;
} | {
  ok: false;
  error: string;
} {
  const code = sourceCode.trim();
  if (!code) {
    return { ok: false, error: 'Scene code is empty.' };
  }

  for (const rule of DISALLOWED_PATTERNS) {
    if (rule.pattern.test(code)) {
      return { ok: false, error: rule.reason };
    }
  }

  // Normalize optional `import * as THREE from 'three'` and `export function createScene`
  let normalized = code
    .replace(/^\s*import\s+\*\s+as\s+THREE\s+from\s+['"]three['"]\s*;?\s*$/gm, '')
    .replace(/^\s*import\s+[^;]*from\s+['"]vmVideo['"]\s*;?\s*$/gm, '')
    .replace(/\bexport\s+default\s+function\s+createScene\b/, 'function createScene')
    .replace(/\bexport\s+function\s+createScene\b/, 'function createScene')
    .replace(/\bexport\s+const\s+createScene\s*=/, 'const createScene =')
    .replace(/\bexport\s+default\s+/, 'const createScene = ');

  if (!/\bcreateScene\b/.test(normalized)) {
    return {
      ok: false,
      error:
        'Scene module must define `export function createScene(ctx, vmVideo, tracker)` returning a 2D or 3D scene instance.',
    };
  }

  normalized += `\n;if (typeof createScene !== 'function') { throw new Error('createScene must be a function'); }\nreturn createScene;`;

  try {
    const builder = new Function('THREE', 'vmVideo', `'use strict';\n${normalized}`) as (
      threeMod: typeof THREE,
      sdk: VmVideoSdk
    ) => CompiledVideoSceneFactory['createScene'];

    const createSceneFn = builder(THREE, vmVideo);
    return {
      ok: true,
      factory: {
        createScene: (ctx, sdk, tracker) => createSceneFn(ctx, sdk, tracker),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `Scene compile error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
