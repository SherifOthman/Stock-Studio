import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import type { StudioRigPreset } from './types';
import type { ThreeResourceTracker } from './threeHelpers';

interface StudioPanelSpec {
  color: number;
  intensity: number;
  pos: [number, number, number];
  scale: [number, number, number];
  rot: [number, number, number];
}

interface StudioSoftboxSpec {
  color: number;
  intensity: number;
  width: number;
  height: number;
  pos: [number, number, number];
  lookAt?: [number, number, number];
}

interface StudioRigSpec {
  bg: number;
  panels: StudioPanelSpec[];
  lights: Array<{ color: number; intensity: number; pos: [number, number, number] }>;
  softboxes: StudioSoftboxSpec[];
}

const STUDIO_RIG_SPECS: Record<Exclude<StudioRigPreset, 'neutral-studio'>, StudioRigSpec> = {
  'luxury-dark': {
    bg: 0x050914,
    panels: [
      { color: 0xffe7c2, intensity: 3.4, pos: [-8, 6.5, 6], scale: [9, 6, 1], rot: [0.45, 0.65, 0] },
      { color: 0xdbe6f5, intensity: 1.4, pos: [8.5, 4.5, -5.5], scale: [10, 4.5, 1], rot: [0.35, -0.85, 0] },
      { color: 0xf5f9ff, intensity: 2.8, pos: [0, 9.5, 2], scale: [12, 2.5, 1], rot: [Math.PI * 0.45, 0, 0] },
      { color: 0x1b3460, intensity: 1.1, pos: [0, -8, 3], scale: [14, 10, 1], rot: [-Math.PI * 0.42, 0, 0] },
      { color: 0xffc880, intensity: 1.9, pos: [-6, -2.5, -8], scale: [7, 5, 1], rot: [0, 0.55, 0] },
    ],
    lights: [
      { color: 0xffe8c6, intensity: 2.1, pos: [-5.5, 6.0, 5.5] },
      { color: 0xc8d8ee, intensity: 0.85, pos: [6.0, 3.5, -5.0] },
      { color: 0x223e75, intensity: 0.7, pos: [1.5, -5.0, 4.0] },
    ],
    softboxes: [
      { color: 0xffe7c2, intensity: 2.8, width: 6.5, height: 3.8, pos: [-4.8, 5.0, 4.6] },
      { color: 0xdbeafe, intensity: 1.9, width: 5.5, height: 3.0, pos: [5.4, 3.6, -4.4] },
    ],
  },
  'clean-white': {
    bg: 0xeaf0f8,
    panels: [
      { color: 0xffffff, intensity: 3.0, pos: [0, 9, 4], scale: [14, 8, 1], rot: [Math.PI * 0.42, 0, 0] },
      { color: 0xe2ecfb, intensity: 2.2, pos: [-9, 4, 2], scale: [8, 8, 1], rot: [0, Math.PI * 0.45, 0] },
      { color: 0xfef5dc, intensity: 2.0, pos: [9, 3, -2], scale: [8, 8, 1], rot: [0, -Math.PI * 0.45, 0] },
    ],
    lights: [
      { color: 0xffffff, intensity: 1.85, pos: [-4, 8, 6] },
      { color: 0xdbeafe, intensity: 1.1, pos: [6, 3, -4] },
      { color: 0xfef3c7, intensity: 0.75, pos: [0, -4, 4] },
    ],
    softboxes: [
      { color: 0xffffff, intensity: 2.6, width: 7.5, height: 4.5, pos: [-3.5, 6.2, 4.5] },
      { color: 0xe0f2fe, intensity: 1.6, width: 6.0, height: 3.5, pos: [5.2, 3.2, 2.5] },
    ],
  },
  'golden-hour': {
    bg: 0x120904,
    panels: [
      { color: 0xffbe6b, intensity: 3.4, pos: [-8, 5, 6], scale: [10, 6, 1], rot: [0.3, 0.7, 0] },
      { color: 0xffe9c7, intensity: 2.6, pos: [0, 9, 2], scale: [12, 3, 1], rot: [Math.PI * 0.45, 0, 0] },
      { color: 0x7a8ca8, intensity: 1.4, pos: [8, 4, -6], scale: [10, 5, 1], rot: [0.25, -0.8, 0] },
    ],
    lights: [
      { color: 0xffc67d, intensity: 2.1, pos: [-6, 5, 5] },
      { color: 0xffa65e, intensity: 1.15, pos: [5, 2, -5] },
      { color: 0x5c7299, intensity: 0.7, pos: [0, -5, 4] },
    ],
    softboxes: [
      { color: 0xffc375, intensity: 3.0, width: 6.5, height: 3.6, pos: [-5.2, 4.4, 4.5] },
      { color: 0x93b4e0, intensity: 1.5, width: 5.5, height: 3.2, pos: [5.5, 3.2, -4.2] },
    ],
  },
  'cyber-cyan': {
    bg: 0x020814,
    panels: [
      { color: 0x38bdf8, intensity: 3.4, pos: [7, 6, 5], scale: [10, 5, 1], rot: [0.3, -0.6, 0] },
      { color: 0x60a5fa, intensity: 2.4, pos: [-8, 4, -4], scale: [10, 4, 1], rot: [0.2, 0.7, 0] },
      { color: 0xf5b041, intensity: 1.8, pos: [-6, -3, 6], scale: [8, 4, 1], rot: [-0.3, 0.6, 0] },
    ],
    lights: [
      { color: 0x38bdf8, intensity: 1.9, pos: [6, 6, 5] },
      { color: 0xfbbf24, intensity: 1.25, pos: [-6, 2, 4] },
      { color: 0x2563eb, intensity: 0.9, pos: [0, -5, -4] },
    ],
    softboxes: [
      { color: 0x38bdf8, intensity: 2.9, width: 6.0, height: 3.2, pos: [5.0, 4.6, 4.2] },
      { color: 0xfbbf24, intensity: 1.8, width: 4.8, height: 2.8, pos: [-5.2, 2.2, 3.6] },
    ],
  },
  'editorial-neutral': {
    bg: 0x14171f,
    panels: [
      { color: 0xf8fafc, intensity: 3.1, pos: [-7, 7, 5], scale: [9, 7, 1], rot: [0.4, 0.6, 0] },
      { color: 0xcbd5e1, intensity: 2.1, pos: [8, 4, -4], scale: [9, 6, 1], rot: [0.3, -0.8, 0] },
      { color: 0x64748b, intensity: 1.1, pos: [0, -7, 3], scale: [12, 8, 1], rot: [-Math.PI * 0.42, 0, 0] },
    ],
    lights: [
      { color: 0xf8fafc, intensity: 1.85, pos: [-5, 7, 6] },
      { color: 0x94a3b8, intensity: 1.1, pos: [6, 3, -5] },
    ],
    softboxes: [
      { color: 0xf8fafc, intensity: 2.7, width: 6.5, height: 4.0, pos: [-4.5, 5.4, 4.5] },
      { color: 0xcbd5e1, intensity: 1.7, width: 5.5, height: 3.4, pos: [5.5, 3.5, -3.5] },
    ],
  },
  'architectural-softbox': {
    bg: 0x1b1d22,
    panels: [
      { color: 0xfffbf5, intensity: 3.3, pos: [-6, 8.5, 4], scale: [14, 5, 1], rot: [Math.PI * 0.36, 0.4, 0] },
      { color: 0xdce6f2, intensity: 1.9, pos: [9, 3.5, 2], scale: [10, 7, 1], rot: [0.1, -Math.PI * 0.46, 0] },
      { color: 0x4b5563, intensity: 0.9, pos: [0, -7, 0], scale: [18, 18, 1], rot: [-Math.PI * 0.5, 0, 0] },
    ],
    lights: [
      { color: 0xfff8ee, intensity: 2.0, pos: [-5, 9, 5] },
      { color: 0xdbeafe, intensity: 0.9, pos: [7, 4, -3] },
    ],
    softboxes: [
      { color: 0xfffaf2, intensity: 3.1, width: 7.2, height: 3.6, pos: [-4.2, 5.6, 4.2] },
      { color: 0xdbeafe, intensity: 2.0, width: 5.6, height: 3.2, pos: [5.4, 3.4, -3.8] },
    ],
  },
  'warm-daylight': {
    bg: 0xdbe7f4,
    panels: [
      { color: 0xfff0d4, intensity: 3.2, pos: [-7, 8, 6], scale: [10, 8, 1], rot: [0.45, 0.55, 0] },
      { color: 0xbcd8f8, intensity: 2.3, pos: [7, 6, -4], scale: [14, 9, 1], rot: [0.3, -0.7, 0] },
      { color: 0xe6dccb, intensity: 1.3, pos: [0, -7, 2], scale: [16, 12, 1], rot: [-Math.PI * 0.45, 0, 0] },
    ],
    lights: [
      { color: 0xffe6bd, intensity: 2.15, pos: [-6, 9, 6] },
      { color: 0xbfdbfe, intensity: 0.95, pos: [6, 5, -5] },
    ],
    softboxes: [
      { color: 0xffefd6, intensity: 2.8, width: 7.0, height: 4.5, pos: [-4.8, 6.0, 4.8] },
      { color: 0xbfdbfe, intensity: 1.8, width: 6.5, height: 4.0, pos: [5.4, 4.6, -3.6] },
    ],
  },
  'editorial-rim': {
    bg: 0x090b10,
    panels: [
      { color: 0xfff4e0, intensity: 3.8, pos: [-7.5, 5, -7], scale: [6, 10, 1], rot: [0.1, 2.3, 0] },
      { color: 0xbce3ff, intensity: 3.2, pos: [7.5, 4, -7], scale: [6, 10, 1], rot: [0.1, -2.3, 0] },
      { color: 0x94a3b8, intensity: 1.2, pos: [0, 8, 5], scale: [10, 3, 1], rot: [Math.PI * 0.35, 0, 0] },
    ],
    lights: [
      { color: 0xfff3de, intensity: 1.65, pos: [-6, 6, -6] },
      { color: 0x93c5fd, intensity: 1.45, pos: [6, 4, -6] },
      { color: 0xe2e8f0, intensity: 0.85, pos: [0, 4, 7] },
    ],
    softboxes: [
      { color: 0xfff3de, intensity: 3.2, width: 4.0, height: 6.5, pos: [-5.2, 4.0, -4.8] },
      { color: 0xbce3ff, intensity: 2.8, width: 4.0, height: 6.5, pos: [5.2, 3.6, -4.8] },
    ],
  },
  'satin-darkroom': {
    bg: 0x05060a,
    panels: [
      { color: 0xe2e8f0, intensity: 2.6, pos: [0, 9.5, 1], scale: [16, 2.2, 1], rot: [Math.PI * 0.48, 0, 0] },
      { color: 0xfde68a, intensity: 1.6, pos: [-9, 2.5, 3], scale: [5, 8, 1], rot: [0, Math.PI * 0.4, 0] },
      { color: 0x334155, intensity: 0.8, pos: [9, 2, -2], scale: [6, 8, 1], rot: [0, -Math.PI * 0.45, 0] },
    ],
    lights: [
      { color: 0xf8fafc, intensity: 1.65, pos: [-3, 8, 4] },
      { color: 0xfef3c7, intensity: 0.85, pos: [-6, 2, 5] },
    ],
    softboxes: [
      { color: 0xe2e8f0, intensity: 2.6, width: 9.0, height: 1.8, pos: [0, 6.5, 1.2] },
      { color: 0xfde68a, intensity: 1.7, width: 3.5, height: 5.2, pos: [-5.6, 2.2, 2.8] },
    ],
  },
  'white-cyclorama': {
    bg: 0xf2f4f7,
    panels: [
      { color: 0xffffff, intensity: 2.9, pos: [0, 9.5, 3], scale: [18, 10, 1], rot: [Math.PI * 0.44, 0, 0] },
      { color: 0xf8fafc, intensity: 2.1, pos: [-9.5, 4, 2], scale: [10, 9, 1], rot: [0, Math.PI * 0.46, 0] },
      { color: 0xf1f5f9, intensity: 2.1, pos: [9.5, 4, 2], scale: [10, 9, 1], rot: [0, -Math.PI * 0.46, 0] },
    ],
    lights: [
      { color: 0xffffff, intensity: 1.75, pos: [-4, 9, 6] },
      { color: 0xf1f5f9, intensity: 0.95, pos: [6, 5, 4] },
    ],
    softboxes: [
      { color: 0xffffff, intensity: 2.5, width: 8.5, height: 5.0, pos: [0, 6.8, 3.0] },
      { color: 0xf1f5f9, intensity: 1.6, width: 5.5, height: 4.5, pos: [-5.8, 3.5, 2.0] },
    ],
  },
};

let rectAreaLibReady = false;
function ensureRectAreaLightsInit(): void {
  if (!rectAreaLibReady) {
    RectAreaLightUniformsLib.init();
    rectAreaLibReady = true;
  }
}

export interface StudioEnvironmentOptions {
  /** Add real RectAreaLight softboxes for physically accurate rectangular speculars (default true in createStudioEnvironment). */
  addSoftboxLights?: boolean;
  /** Enable PCFSoftShadowMap on the primary key light (default false for maximum frame speed). */
  castShadows?: boolean;
  /** Shadow map resolution when castShadows is enabled (default 1024). */
  shadowMapSize?: number;
}

/**
 * Enhanced studio environment builder: calibrated PMREM softbox reflections +
 * real `THREE.RectAreaLight` softboxes (default ON) + optional soft key shadows.
 */
export function createStudioEnvironment(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  preset: StudioRigPreset = 'architectural-softbox',
  tracker?: ThreeResourceTracker,
  opts: StudioEnvironmentOptions = {}
): { envRT: THREE.WebGLRenderTarget; lights: THREE.Light[] } {
  const rig = buildStudioLightingRig(renderer, scene, preset, tracker, {
    castShadows: opts.castShadows,
    shadowMapSize: opts.shadowMapSize,
  });
  const lights: THREE.Light[] = [...rig.lights];

  if (opts.addSoftboxLights !== false) {
    ensureRectAreaLightsInit();
    const spec =
      preset === 'neutral-studio'
        ? STUDIO_RIG_SPECS['architectural-softbox']
        : STUDIO_RIG_SPECS[preset] ?? STUDIO_RIG_SPECS['architectural-softbox'];

    for (const sb of spec.softboxes) {
      const rectLight = new THREE.RectAreaLight(sb.color, sb.intensity, sb.width, sb.height);
      rectLight.position.set(sb.pos[0], sb.pos[1], sb.pos[2]);
      const target = sb.lookAt ?? [0, 0, 0];
      rectLight.lookAt(target[0], target[1], target[2]);
      scene.add(rectLight);
      lights.push(rectLight);
      tracker?.addDisposer(() => {
        try {
          rectLight.dispose?.();
        } catch {
          // ignore
        }
      });
    }
  }
  return { envRT: rig.envRT, lights };
}

/** Build a calibrated procedural PMREM studio environment + matching 3-point lighting rig. */
export function buildStudioLightingRig(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  preset: StudioRigPreset = 'luxury-dark',
  tracker?: ThreeResourceTracker,
  opts: Pick<StudioEnvironmentOptions, 'castShadows' | 'shadowMapSize'> = {}
): { envRT: THREE.WebGLRenderTarget; lights: THREE.DirectionalLight[] } {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const configureKeyShadow = (key: THREE.DirectionalLight) => {
    if (!opts.castShadows) return;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const mapSize = Math.max(512, Math.min(2048, Math.round(opts.shadowMapSize ?? 1024)));
    key.castShadow = true;
    key.shadow.mapSize.set(mapSize, mapSize);
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 28;
    key.shadow.camera.left = -8;
    key.shadow.camera.right = 8;
    key.shadow.camera.top = 8;
    key.shadow.camera.bottom = -8;
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.025;
  };

  if (preset === 'neutral-studio') {
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.04);
    roomEnv.dispose();
    pmrem.dispose();
    scene.environment = envRT.texture;
    tracker?.track(envRT);

    const key = new THREE.DirectionalLight(0xfffaf0, 1.8);
    key.position.set(-5, 7, 6);
    configureKeyShadow(key);
    const fill = new THREE.DirectionalLight(0xe2e8f0, 0.95);
    fill.position.set(6, 3, -5);
    scene.add(key, fill);
    return { envRT, lights: [key, fill] };
  }

  const spec = STUDIO_RIG_SPECS[preset] ?? STUDIO_RIG_SPECS['luxury-dark'];
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(spec.bg);

  const tempDisposables: Array<{ geometry: THREE.BufferGeometry; material: THREE.Material }> = [];
  for (const p of spec.panels) {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(p.color).multiplyScalar(p.intensity),
      side: THREE.DoubleSide,
    });
    const geo = new THREE.PlaneGeometry(1, 1);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(...p.pos);
    mesh.scale.set(...p.scale);
    mesh.rotation.set(...p.rot);
    envScene.add(mesh);
    tempDisposables.push({ geometry: geo, material: mat });
  }

  const envRT = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();

  for (const item of tempDisposables) {
    item.geometry.dispose();
    item.material.dispose();
  }

  scene.environment = envRT.texture;
  tracker?.track(envRT);

  const lights: THREE.DirectionalLight[] = [];
  spec.lights.forEach((l, idx) => {
    const dir = new THREE.DirectionalLight(l.color, l.intensity);
    dir.position.set(...l.pos);
    if (idx === 0) configureKeyShadow(dir);
    scene.add(dir);
    lights.push(dir);
  });

  return { envRT, lights };
}
