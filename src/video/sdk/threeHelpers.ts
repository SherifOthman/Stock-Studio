import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { SVGLoader } from 'three/examples/jsm/loaders/SVGLoader.js';
import { MarchingCubes } from 'three/examples/jsm/objects/MarchingCubes.js';
import { Reflector } from 'three/examples/jsm/objects/Reflector.js';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clamp, color as colorHelper, easing, lerp, seededRandom, tileableNoise2D } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';
import type {
  MaterialPresetName,
  ProceduralTextureKind,
  ShaderBackdropPreset,
  StudioRigPreset,
  VideoBloomConfig,
  VideoDofConfig,
  VideoGradeConfig,
  VideoPostProcessingConfig,
  VideoSdkBackgroundMode,
} from './types';

/**
 * Automatic GPU resource tracker so dynamic AI scenes never leak Three.js
 * geometries, materials, textures, or renderTargets on hot-reload or tab switch.
 */
export class ThreeResourceTracker {
  private geometries = new Set<THREE.BufferGeometry>();
  private materials = new Set<THREE.Material>();
  private textures = new Set<THREE.Texture>();
  private renderTargets = new Set<THREE.WebGLRenderTarget>();
  private extraDisposers = new Set<() => void>();

  track<T>(resource: T): T {
    if (!resource || typeof resource !== 'object') return resource;
    if (resource instanceof THREE.BufferGeometry) {
      this.geometries.add(resource);
    } else if (resource instanceof THREE.Material) {
      this.materials.add(resource);
    } else if (resource instanceof THREE.Texture) {
      this.textures.add(resource);
    } else if (resource instanceof THREE.WebGLRenderTarget) {
      this.renderTargets.add(resource);
    } else if (resource instanceof THREE.Object3D) {
      resource.traverse((obj) => {
        const meshLike = obj as THREE.Mesh;
        if (meshLike.geometry instanceof THREE.BufferGeometry) {
          this.geometries.add(meshLike.geometry);
        }
        const mat = meshLike.material;
        if (Array.isArray(mat)) {
          for (const m of mat) this.trackMaterialTextures(m);
        } else if (mat instanceof THREE.Material) {
          this.trackMaterialTextures(mat);
        }
      });
    }
    return resource;
  }

  private trackMaterialTextures(mat: THREE.Material): void {
    this.materials.add(mat);
    for (const val of Object.values(mat)) {
      if (val instanceof THREE.Texture) {
        this.textures.add(val);
      }
    }
  }

  addDisposer(fn: () => void): void {
    this.extraDisposers.add(fn);
  }

  disposeAll(): void {
    for (const fn of this.extraDisposers) {
      try {
        fn();
      } catch {
        // ignore individual disposal errors
      }
    }
    this.extraDisposers.clear();

    for (const geo of this.geometries) {
      try {
        geo.dispose();
      } catch {
        // ignore
      }
    }
    this.geometries.clear();

    for (const mat of this.materials) {
      try {
        mat.dispose();
      } catch {
        // ignore
      }
    }
    this.materials.clear();

    for (const tex of this.textures) {
      try {
        tex.dispose();
      } catch {
        // ignore
      }
    }
    this.textures.clear();

    for (const rt of this.renderTargets) {
      try {
        rt.dispose();
      } catch {
        // ignore
      }
    }
    this.renderTargets.clear();
  }
}

interface StudioPanelSpec {
  color: number;
  intensity: number;
  pos: [number, number, number];
  scale: [number, number, number];
  rot: [number, number, number];
}

const STUDIO_RIG_SPECS: Record<
  Exclude<StudioRigPreset, 'neutral-studio'>,
  {
    bg: number;
    panels: StudioPanelSpec[];
    lights: Array<{ color: number; intensity: number; pos: [number, number, number] }>;
  }
> = {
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
  },
};

let rectAreaLibReady = false;
function ensureRectAreaLightsInit(): void {
  if (!rectAreaLibReady) {
    RectAreaLightUniformsLib.init();
    rectAreaLibReady = true;
  }
}

/** Alias + enhanced studio environment builder supporting architectural RectAreaLight softboxes. */
export function createStudioEnvironment(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  preset: StudioRigPreset = 'architectural-softbox',
  tracker?: ThreeResourceTracker,
  opts: { addSoftboxLights?: boolean } = {}
): { envRT: THREE.WebGLRenderTarget; lights: THREE.Light[] } {
  const rig = buildStudioLightingRig(renderer, scene, preset, tracker);
  const lights: THREE.Light[] = [...rig.lights];
  if (opts.addSoftboxLights) {
    ensureRectAreaLightsInit();
    const keySoft = new THREE.RectAreaLight(0xfffaf2, 3.2, 6, 3.5);
    keySoft.position.set(-4.5, 5.2, 4.5);
    keySoft.lookAt(0, 0, 0);
    const rimSoft = new THREE.RectAreaLight(0xdbeafe, 2.2, 5, 3);
    rimSoft.position.set(5.0, 3.5, -4.5);
    rimSoft.lookAt(0, 0, 0);
    scene.add(keySoft, rimSoft);
    lights.push(keySoft, rimSoft);
  }
  return { envRT: rig.envRT, lights };
}

/** Build a calibrated procedural PMREM studio environment + matching 3-point lighting rig. */
export function buildStudioLightingRig(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  preset: StudioRigPreset = 'luxury-dark',
  tracker?: ThreeResourceTracker
): { envRT: THREE.WebGLRenderTarget; lights: THREE.DirectionalLight[] } {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  if (preset === 'neutral-studio') {
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.04);
    roomEnv.dispose();
    pmrem.dispose();
    scene.environment = envRT.texture;
    tracker?.track(envRT);

    const key = new THREE.DirectionalLight(0xfffaf0, 1.8);
    key.position.set(-5, 7, 6);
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
  for (const l of spec.lights) {
    const dir = new THREE.DirectionalLight(l.color, l.intensity);
    dir.position.set(...l.pos);
    scene.add(dir);
    lights.push(dir);
  }

  return { envRT, lights };
}

/** Deterministic procedural brushed-metal CanvasTexture (zero external image files). */
export function createBrushedMetalTexture(
  seed = 42019,
  tracker?: ThreeResourceTracker
): THREE.CanvasTexture {
  const w = 512;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, w, h);
    const rand = seededRandom(seed);
    for (let y = 0; y < h; y++) {
      const v = Math.floor(114 + rand() * 28);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect(0, y, w, 1);
    }
    for (let i = 0; i < 320; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const len = 30 + rand() * 140;
      const v = rand() > 0.5 ? 158 : 98;
      ctx.fillStyle = `rgba(${v},${v},${v},0.35)`;
      ctx.fillRect(x, y, len, 1);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.repeat.set(6, 1);
  tracker?.track(tex);
  return tex;
}

/** Reusable luxury PBR material presets calibrated for studio PMREM reflections. */
export function createMaterialPreset(
  preset: MaterialPresetName,
  tracker?: ThreeResourceTracker
): THREE.Material {
  let mat: THREE.Material;
  switch (preset) {
    case 'sapphire-glass':
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x0b2d72),
        roughness: 0.03,
        metalness: 0.05,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        ior: 1.52,
        reflectivity: 1.0,
        iridescence: 0.45,
        iridescenceIOR: 1.36,
        envMapIntensity: 2.3,
        transparent: true,
        opacity: 0.58,
        depthWrite: false,
      });
      break;
    case 'obsidian-glass':
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x070d1c),
        roughness: 0.06,
        metalness: 0.12,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        ior: 1.5,
        envMapIntensity: 2.1,
      });
      break;
    case 'brushed-gold': {
      const tex = createBrushedMetalTexture(42019, tracker);
      mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(0xe6b85c),
        metalness: 0.96,
        roughness: 0.22,
        roughnessMap: tex,
        bumpMap: tex,
        bumpScale: 0.004,
        envMapIntensity: 1.9,
      });
      break;
    }
    case 'brushed-platinum': {
      const tex = createBrushedMetalTexture(77101, tracker);
      mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(0xdce6f5),
        metalness: 0.98,
        roughness: 0.15,
        roughnessMap: tex,
        bumpMap: tex,
        bumpScale: 0.003,
        envMapIntensity: 2.0,
      });
      break;
    }
    case 'matte-ceramic':
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0xeef2f7),
        roughness: 0.36,
        metalness: 0.02,
        clearcoat: 0.35,
        clearcoatRoughness: 0.22,
        envMapIntensity: 1.15,
      });
      break;
    case 'liquid-silk':
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x164e9c),
        roughness: 0.18,
        metalness: 0.35,
        sheen: 0.9,
        sheenRoughness: 0.28,
        sheenColor: new THREE.Color(0x67e8f9),
        iridescence: 0.6,
        clearcoat: 0.65,
        envMapIntensity: 1.7,
      });
      break;
    case 'glowing-plasma':
      mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(0x38bdf8),
        emissive: new THREE.Color(0x0ea5e9),
        emissiveIntensity: 1.6,
        roughness: 0.2,
        metalness: 0.1,
      });
      break;
  }
  tracker?.track(mat);
  return mat;
}

/** Smooth periodic 3D camera choreography helpers (zero abrupt stops or jumps). */
export const cameraRig = {
  /** Slow cinematic periodic orbital arc around a target point. */
  orbit(
    camera: THREE.PerspectiveCamera,
    phase: number,
    opts: {
      radius?: number;
      baseAzimuth?: number;
      azimuthSwingRad?: number;
      baseY?: number;
      bobY?: number;
      lookAt?: [number, number, number];
    } = {}
  ): void {
    const r = opts.radius ?? 11.8;
    const az = (opts.baseAzimuth ?? 0) + Math.sin(phase) * (opts.azimuthSwingRad ?? 0.32);
    const y = (opts.baseY ?? 0.35) + Math.cos(phase) * (opts.bobY ?? 0.38);
    camera.position.set(Math.sin(az) * r, y, Math.cos(az) * r);
    const target = opts.lookAt ?? [0, 0, 0];
    camera.lookAt(target[0], target[1], target[2]);
  },

  /** Gentle elliptical crane drift for luxury macro compositions. */
  crane(
    camera: THREE.PerspectiveCamera,
    phase: number,
    opts: {
      basePos?: [number, number, number];
      drift?: [number, number, number];
      lookAt?: [number, number, number];
      rollAmp?: number;
    } = {}
  ): void {
    const base = opts.basePos ?? [0, 0.2, 8.2];
    const drift = opts.drift ?? [0.45, 0.22, 0.3];
    const target = opts.lookAt ?? [0, 0, 0];
    camera.position.set(
      base[0] + Math.sin(phase) * drift[0],
      base[1] + Math.cos(phase) * drift[1],
      base[2] + Math.sin(phase + 0.7) * drift[2]
    );
    camera.lookAt(target[0], target[1], target[2]);
    if (opts.rollAmp) {
      camera.rotation.z += Math.sin(phase) * opts.rollAmp;
    }
  },

  /** Deterministic periodic handheld micro-shake for organic live-camera feel (seamless loop safe). */
  handheld(
    camera: THREE.PerspectiveCamera,
    phase: number,
    opts: {
      basePos?: [number, number, number];
      lookAt?: [number, number, number];
      amplitude?: number;
      rollAmp?: number;
    } = {}
  ): void {
    const base = opts.basePos ?? [0, 0.4, 8.5];
    const target = opts.lookAt ?? [0, 0, 0];
    const amp = opts.amplitude ?? 0.14;
    const dx = Math.sin(phase) * amp + Math.sin(phase * 3 + 0.8) * amp * 0.28;
    const dy = Math.cos(phase * 2 + 0.4) * amp * 0.7 + Math.sin(phase * 4) * amp * 0.18;
    const dz = Math.sin(phase + 1.4) * amp * 0.45;
    camera.position.set(base[0] + dx, base[1] + dy, base[2] + dz);
    camera.lookAt(target[0], target[1], target[2]);
    camera.rotation.z += Math.sin(phase * 2 + 0.6) * (opts.rollAmp ?? 0.012);
  },

  /** Smooth editorial macro dolly push-in/pull-out along a sightline (`t ∈ [0, 1]`). */
  macroDolly(
    camera: THREE.PerspectiveCamera,
    t: number,
    opts: {
      from?: [number, number, number];
      to?: [number, number, number];
      lookAt?: [number, number, number];
      ease?: (u: number) => number;
    } = {}
  ): void {
    const from = opts.from ?? [0.6, 0.4, 7.6];
    const to = opts.to ?? [-0.4, 0.15, 5.2];
    const target = opts.lookAt ?? [0, 0, 0];
    const u = (opts.ease ?? easing.easeInOutSine)(t);
    camera.position.set(
      lerp(from[0], to[0], u),
      lerp(from[1], to[1], u),
      lerp(from[2], to[2], u)
    );
    camera.lookAt(target[0], target[1], target[2]);
  },

  /** Computes exact world-space focus distance from camera to target for `BokehPass` rack focus. */
  rackFocus(camera: THREE.PerspectiveCamera, target: [number, number, number] | THREE.Vector3): number {
    const tx = Array.isArray(target) ? target[0] : target.x;
    const ty = Array.isArray(target) ? target[1] : target.y;
    const tz = Array.isArray(target) ? target[2] : target.z;
    return Math.hypot(camera.position.x - tx, camera.position.y - ty, camera.position.z - tz);
  },
};

const CINEMATIC_GRADE_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1920, 1080) },
    uChromaticAberration: { value: 0.0008 },
    uVignetteStrength: { value: 0.28 },
    uExposure: { value: 1.0 },
    uContrast: { value: 1.06 },
    uHalation: { value: 0.0 },
    uFilmGrain: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uChromaticAberration;
    uniform float uVignetteStrength;
    uniform float uExposure;
    uniform float uContrast;
    uniform float uHalation;
    uniform float uFilmGrain;
    varying vec2 vUv;

    vec3 acesFilm(vec3 x) {
      float a = 2.51;
      float b = 0.03;
      float c = 2.43;
      float d = 0.59;
      float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    float interleavedGradientNoise(vec2 fragCoord) {
      vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
      return fract(magic.z * fract(dot(fragCoord, magic.xy)));
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);
      vec2 offset = centered * dist * uChromaticAberration;

      float r = texture2D(tDiffuse, clamp(vUv + offset, 0.0, 1.0)).r;
      vec4 centerSample = texture2D(tDiffuse, vUv);
      float g = centerSample.g;
      float b = texture2D(tDiffuse, clamp(vUv - offset, 0.0, 1.0)).b;

      vec3 col = vec3(r, g, b) * uExposure;

      // Subtle analog film halation around bright speculars
      if (uHalation > 0.001) {
        vec2 texel = (1.0 / max(uResolution, vec2(1.0))) * 3.5;
        vec3 haloSample =
          texture2D(tDiffuse, clamp(vUv + vec2(texel.x, 0.0), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv - vec2(texel.x, 0.0), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv + vec2(0.0, texel.y), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv - vec2(0.0, texel.y), 0.0, 1.0)).rgb;
        haloSample *= 0.25 * uExposure;
        float haloLuma = dot(haloSample, vec3(0.2126, 0.7152, 0.0722));
        float haloMask = smoothstep(0.78, 1.45, haloLuma);
        col += vec3(1.0, 0.34, 0.14) * haloMask * uHalation;
      }

      col = acesFilm(col);
      col = pow(col, vec3(1.0 / 2.2));
      col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);

      float vig = 1.0 - smoothstep(0.34, 1.05, dist) * uVignetteStrength;
      col *= vig;

      // Deterministic fine film grain + Interleaved Gradient Noise dithering
      float ignSample = interleavedGradientNoise(vUv * uResolution) - 0.5;
      float grain = uFilmGrain > 0.0001 ? ignSample * uFilmGrain : 0.0;
      float ign = ignSample / 255.0;
      col = clamp(col + ign + grain, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export interface StudioPostPipeline {
  render: () => void;
  setSize: (width: number, height: number) => void;
  setFocus?: (focusDistance: number) => void;
  dispose: () => void;
}

/**
 * Alpha-safe & Greenscreen-safe 3D Post-Processing Pipeline:
 * - studio / black: HDR RenderTarget -> RenderPass -> UnrealBloomPass -> optional BokehPass (BEFORE Color Grading) -> ACES + Halation/Grain/IGN GradePass.
 * - greenscreen: Direct ACES tone-mapped render onto exact #00FF00 background (ZERO bloom/DOF bleed!).
 * - transparent: Direct ACES tone-mapped render with clearAlpha = 0 (strictly preserves alpha === 0 background!).
 */
export function createStudioPostPipeline(params: {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  width: number;
  height: number;
  backgroundMode: VideoSdkBackgroundMode;
  ao?: boolean | import('./types').VideoAoConfig;
  bloom?: VideoBloomConfig;
  dof?: VideoDofConfig;
  grade?: VideoGradeConfig;
  postProcessing?: VideoPostProcessingConfig;
  backdrop?: THREE.Object3D | null;
}): StudioPostPipeline {
  const { renderer, scene, camera, width, height, backgroundMode, bloom, dof, grade, postProcessing, backdrop } = params;

  if (backdrop) {
    backdrop.visible = backgroundMode === 'studio';
  }

  const ppDisabled =
    postProcessing === false ||
    (postProcessing !== undefined && postProcessing.enabled === false);

  const effectiveGrade: VideoGradeConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.grade !== undefined
      ? postProcessing.grade === false
        ? false
        : { ...grade, ...postProcessing.grade }
      : grade;

  const effectiveBloom: VideoBloomConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.bloom !== undefined
      ? postProcessing.bloom === false
        ? false
        : { ...bloom, ...postProcessing.bloom }
      : bloom;

  const effectiveDof: VideoDofConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.dof !== undefined
      ? postProcessing.dof === false
        ? false
        : { ...dof, ...postProcessing.dof }
      : dof;

  // Strict Alpha-Safe (transparent), Chroma-Safe (greenscreen), OR explicit postProcessing: false direct path
  // BokehPass & Bloom are automatically bypassed in transparent & greenscreen modes to preserve exact alpha/chroma edges.
  if (backgroundMode === 'transparent' || backgroundMode === 'greenscreen' || ppDisabled) {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure =
      effectiveGrade && typeof effectiveGrade === 'object' ? (effectiveGrade.exposure ?? 1.0) : 1.0;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    if (backgroundMode === 'transparent') {
      scene.background = null;
      renderer.setClearColor(0x000000, 0);
    } else if (backgroundMode === 'greenscreen') {
      scene.background = null;
      renderer.setClearColor(0x00ff00, 1);
    } else if (backgroundMode === 'black') {
      scene.background = new THREE.Color(0x000000);
      renderer.setClearColor(0x000000, 1);
    } else {
      renderer.setClearColor(0x020612, 1);
    }

    return {
      render() {
        renderer.clear(true, true, true);
        renderer.render(scene, camera);
      },
      setSize(w: number, h: number) {
        renderer.setSize(w, h, false);
        camera.aspect = w / Math.max(1, h);
        camera.updateProjectionMatrix();
      },
      dispose() {
        // Direct renderer path allocates no extra render targets
      },
    };
  }

  // Full HDR Bloom + optional BokehPass (before grading) + ACES/Halation/Grain GradePass for 'studio' and 'black'
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  if (backgroundMode === 'black') {
    scene.background = new THREE.Color(0x000000);
    renderer.setClearColor(0x000000, 1);
  } else {
    renderer.setClearColor(0x020612, 1);
  }

  // Avoid allocating a massive 4x MSAA HalfFloat target (~400 MB) at 4K so integrated GPUs never hit Windows TDR
  const msaaSamples = width > 1920 ? 0 : 4;
  const rt = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    samples: msaaSamples,
  });

  const composer = new EffectComposer(renderer, rt);
  composer.setSize(width, height);
  composer.addPass(new RenderPass(scene, camera));

  const bloomEnabled =
    effectiveBloom !== false && (effectiveBloom?.enabled ?? true);
  let bloomPass: UnrealBloomPass | null = null;
  const resolveBloomSize = (w: number, h: number) => {
    const scale = w > 1920 ? 1920 / w : 1;
    return {
      bw: Math.max(2, Math.round(w * scale)),
      bh: Math.max(2, Math.round(h * scale)),
    };
  };
  if (bloomEnabled) {
    const cfgBloom = typeof effectiveBloom === 'object' ? effectiveBloom : {};
    const { bw, bh } = resolveBloomSize(width, height);
    bloomPass = new UnrealBloomPass(
      new THREE.Vector2(bw, bh),
      cfgBloom.strength ?? 0.24,
      cfgBloom.radius ?? 0.38,
      cfgBloom.threshold ?? 0.92
    );
    composer.addPass(bloomPass);
  }

  // BokehPass (Optical Macro DOF) runs strictly BEFORE Color Grading / ACES output pass
  let bokehPass: BokehPass | null = null;
  if (effectiveDof && typeof effectiveDof === 'object' && effectiveDof.enabled !== false) {
    bokehPass = new BokehPass(scene, camera, {
      focus: effectiveDof.focus ?? 10.0,
      aperture: effectiveDof.aperture ?? 0.00025,
      maxblur: effectiveDof.maxblur ?? 0.008,
    });
    composer.addPass(bokehPass);
  }

  let gradePass: ShaderPass | null = null;
  if (effectiveGrade !== false) {
    const cfgGrade = typeof effectiveGrade === 'object' ? effectiveGrade : {};
    gradePass = new ShaderPass(CINEMATIC_GRADE_SHADER);
    gradePass.uniforms.uResolution.value.set(width, height);
    gradePass.uniforms.uChromaticAberration.value =
      backgroundMode === 'black' ? 0 : (cfgGrade.chromaticAberration ?? 0.0007);
    gradePass.uniforms.uVignetteStrength.value =
      backgroundMode === 'black' ? 0 : (cfgGrade.vignetteStrength ?? 0.28);
    gradePass.uniforms.uExposure.value = cfgGrade.exposure ?? 1.0;
    gradePass.uniforms.uContrast.value = cfgGrade.contrast ?? 1.06;
    gradePass.uniforms.uHalation.value =
      backgroundMode === 'black' ? 0 : clamp(cfgGrade.halation ?? 0, 0, 0.35);
    gradePass.uniforms.uFilmGrain.value =
      backgroundMode === 'black' ? 0 : clamp(cfgGrade.filmGrain ?? 0, 0, 0.12);
    composer.addPass(gradePass);
  }

  let fxaaPass: ShaderPass | null = null;
  if (width > 1920) {
    fxaaPass = new ShaderPass(FXAAShader);
    const pr = renderer.getPixelRatio() || 1;
    fxaaPass.uniforms.resolution.value.set(1 / Math.max(1, width * pr), 1 / Math.max(1, height * pr));
    composer.addPass(fxaaPass);
  }

  return {
    render() {
      composer.render();
    },
    setFocus(focusDistance: number) {
      const uniforms = bokehPass?.uniforms as Record<string, THREE.IUniform<number>> | undefined;
      if (uniforms?.focus) {
        uniforms.focus.value = Math.max(0.1, focusDistance);
      }
    },
    setSize(w: number, h: number) {
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      if (bloomPass) {
        const { bw, bh } = resolveBloomSize(w, h);
        bloomPass.setSize(bw, bh);
      }
      bokehPass?.setSize(w, h);
      if (gradePass) {
        gradePass.uniforms.uResolution.value.set(w, h);
      }
      if (fxaaPass) {
        const pr = renderer.getPixelRatio() || 1;
        fxaaPass.uniforms.resolution.value.set(1 / Math.max(1, w * pr), 1 / Math.max(1, h * pr));
      }
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    },
    dispose() {
      try {
        bloomPass?.dispose();
        bokehPass?.dispose();
        composer.dispose();
        rt.dispose();
      } catch {
        // ignore
      }
    },
  };
}

/** Deterministic soft radial glow particle field (`THREE.Points`) with periodic loop animation helper. */
export function createParticleField(
  opts: {
    count?: number;
    radius?: [number, number, number];
    size?: number;
    color?: number;
    opacity?: number;
    seed?: number;
  } = {},
  tracker?: ThreeResourceTracker
): { points: THREE.Points; update: (phase: number, driftAmp?: number) => void } {
  const count = opts.count ?? 140;
  const rx = opts.radius?.[0] ?? 9;
  const ry = opts.radius?.[1] ?? 5;
  const rz = opts.radius?.[2] ?? 8;
  const rand = seededRandom(opts.seed ?? 8821);

  const positions = new Float32Array(count * 3);
  const basePositions = new Float32Array(count * 3);
  const phases = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const x = (rand() * 2 - 1) * rx;
    const y = (rand() * 2 - 1) * ry;
    const z = (rand() * 2 - 1) * rz;
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    basePositions[i * 3] = x;
    basePositions[i * 3 + 1] = y;
    basePositions[i * 3 + 2] = z;
    phases[i] = rand() * Math.PI * 2;
  }

  const spriteCanvas = document.createElement('canvas');
  spriteCanvas.width = 64;
  spriteCanvas.height = 64;
  const sctx = spriteCanvas.getContext('2d');
  if (sctx) {
    const grad = sctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.35, 'rgba(255,255,255,0.65)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    sctx.fillStyle = grad;
    sctx.fillRect(0, 0, 64, 64);
  }
  const spriteTex = new THREE.CanvasTexture(spriteCanvas);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({
    color: opts.color ?? 0xfde68a,
    size: opts.size ?? 0.14,
    map: spriteTex,
    transparent: true,
    opacity: opts.opacity ?? 0.72,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });

  const points = new THREE.Points(geo, mat);
  tracker?.track(points);
  tracker?.track(spriteTex);

  return {
    points,
    update(phase: number, driftAmp = 0.25) {
      const attr = geo.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      for (let i = 0; i < count; i++) {
        const p = phase + phases[i];
        arr[i * 3] = basePositions[i * 3] + Math.sin(p) * driftAmp;
        arr[i * 3 + 1] = basePositions[i * 3 + 1] + Math.cos(p * 1.0) * driftAmp * 0.7;
        arr[i * 3 + 2] = basePositions[i * 3 + 2] + Math.sin(p + 1.1) * driftAmp * 0.5;
      }
      attr.needsUpdate = true;
    },
  };
}

function heightFieldToNormalDataUrlCanvas(
  size: number,
  sampleHeight: (x: number, y: number) => number,
  strength = 1.6
): HTMLCanvasElement {
  const heights = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      heights[y * size + x] = sampleHeight(x, y);
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const at = (x: number, y: number) =>
      heights[((y + size) % size) * size + ((x + size) % size)];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // Smooth 3x3 Sobel normal derivation (eliminates harsh 1px aliasing)
        const tl = at(x - 1, y - 1);
        const t = at(x, y - 1);
        const tr = at(x + 1, y - 1);
        const l = at(x - 1, y);
        const r = at(x + 1, y);
        const bl = at(x - 1, y + 1);
        const b = at(x, y + 1);
        const br = at(x + 1, y + 1);

        const dX = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
        const dY = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
        const len = Math.hypot(dX, dY, 1.0);
        const nx = -dX / len;
        const ny = -dY / len;
        const nz = 1.0 / len;
        const idx = (y * size + x) * 4;
        data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  return canvas;
}

/**
 * Deterministic, mipmapped, anisotropic procedural normal/surface texture.
 * Uses smooth band-limited periodic noise + Sobel normal derivation (zero sand-like pixel aliasing!).
 */
export function createProceduralNormalTexture(
  kind: ProceduralTextureKind = 'micro-grain',
  seed = 5051,
  tracker?: ThreeResourceTracker,
  anisotropy = 8
): THREE.CanvasTexture {
  const size = 256;
  let canvas: HTMLCanvasElement;

  if (kind === 'micro-grain') {
    canvas = heightFieldToNormalDataUrlCanvas(
      size,
      (x, y) => {
        const u = (x / size) * 24;
        const v = (y / size) * 24;
        return (
          tileableNoise2D(u, v, 24, 24, seed) * 0.65 +
          tileableNoise2D(u * 2, v * 2, 48, 48, seed + 41) * 0.35
        );
      },
      0.85
    );
  } else if (kind === 'satin-metal') {
    canvas = heightFieldToNormalDataUrlCanvas(
      size,
      (x, y) => {
        const u = (x / size) * 8;
        const v = (y / size) * 48;
        return (
          tileableNoise2D(u, v, 8, 48, seed) * 0.7 +
          Math.sin((y / size) * Math.PI * 2 * 24) * 0.15
        );
      },
      0.6
    );
  } else if (kind === 'brushed-radial') {
    const cx = size * 0.5;
    const cy = size * 0.5;
    canvas = heightFieldToNormalDataUrlCanvas(
      size,
      (x, y) => {
        const ang = Math.atan2(y - cy, x - cx);
        const rad = Math.hypot(x - cx, y - cy);
        return Math.sin(rad * 0.55) * 0.45 + tileableNoise2D(Math.cos(ang) * 4 + 8, Math.sin(ang) * 4 + 8, 16, 16, seed) * 0.35;
      },
      0.8
    );
  } else {
    canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const rand = seededRandom(seed);
      ctx.fillStyle = '#808080';
      ctx.fillRect(0, 0, size, size);
      if (kind === 'carbon-weave') {
        const step = 16;
        for (let y = 0; y < size; y += step) {
          for (let x = 0; x < size; x += step) {
            const alt = ((x / step + y / step) % 2) === 0;
            ctx.fillStyle = alt ? '#949494' : '#6c6c6c';
            ctx.fillRect(x + 1, y + 1, step - 2, step - 2);
          }
        }
      } else if (kind === 'hex-grid') {
        ctx.strokeStyle = '#626262';
        ctx.lineWidth = 2;
        const r = 20;
        const dx = r * 1.5;
        const dy = r * Math.sqrt(3);
        for (let row = -1; row < size / dy + 2; row++) {
          for (let col = -1; col < size / dx + 2; col++) {
            const cx = col * dx;
            const cy = row * dy + (col % 2 === 0 ? 0 : dy * 0.5);
            ctx.beginPath();
            for (let k = 0; k < 6; k++) {
              const ang = (Math.PI / 3) * k;
              const px = cx + Math.cos(ang) * r;
              const py = cy + Math.sin(ang) * r;
              if (k === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.stroke();
          }
        }
      } else {
        for (let y = 0; y < size; y += 2) {
          const v = Math.floor(128 + Math.sin((y / size) * Math.PI * 12) * 24 + (rand() - 0.5) * 6);
          ctx.fillStyle = `rgb(${v},${v},${v})`;
          ctx.fillRect(0, y, size, 2);
        }
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.max(1, Math.min(16, anisotropy));
  tracker?.track(tex);
  return tex;
}

/** Smooth Catmull-Rom 3D spline tube / ribbon mesh with optional perceptual OKLab vertex color gradient. */
export function createTubeRibbon(
  points: Array<[number, number, number] | THREE.Vector3>,
  opts: {
    radius?: number;
    tubularSegments?: number;
    radialSegments?: number;
    closed?: boolean;
    colorStart?: string;
    colorEnd?: string;
    roughness?: number;
    metalness?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const vectors = points.map((p) =>
    p instanceof THREE.Vector3 ? p.clone() : new THREE.Vector3(p[0], p[1], p[2])
  );
  const curve = new THREE.CatmullRomCurve3(vectors, Boolean(opts.closed));
  const tubularSegs = opts.tubularSegments ?? 96;
  const radialSegs = opts.radialSegments ?? 16;
  const geo = new THREE.TubeGeometry(curve, tubularSegs, opts.radius ?? 0.14, radialSegs, Boolean(opts.closed));

  let mat = opts.material;
  if (!mat) {
    const useVertexGrad = Boolean(opts.colorStart && opts.colorEnd);
    if (useVertexGrad && opts.colorStart && opts.colorEnd) {
      const posAttr = geo.getAttribute('position');
      const colors = new Float32Array(posAttr.count * 3);
      const ringVerts = radialSegs + 1;
      const tmpColor = new THREE.Color();
      for (let i = 0; i < posAttr.count; i++) {
        const ringIdx = Math.floor(i / ringVerts);
        const t = tubularSegs > 0 ? ringIdx / tubularSegs : 0;
        const hex = colorHelper.oklabLerp(opts.colorStart, opts.colorEnd, t);
        tmpColor.set(hex);
        colors[i * 3] = tmpColor.r;
        colors[i * 3 + 1] = tmpColor.g;
        colors[i * 3 + 2] = tmpColor.b;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
    mat = new THREE.MeshStandardMaterial({
      color: opts.colorStart ? 0xffffff : 0x38bdf8,
      vertexColors: useVertexGrad,
      roughness: opts.roughness ?? 0.28,
      metalness: opts.metalness ?? 0.65,
      envMapIntensity: 1.5,
    });
  }

  const mesh = new THREE.Mesh(geo, mat);
  tracker?.track(mesh);
  return mesh;
}

const GLSL_NOISE_LIB = /* glsl */ `
  vec4 permute4(vec4 x){return mod(((x*34.0)+1.0)*x, 289.0);}
  vec4 taylorInvSqrt4(vec4 r){return 1.79284291400159 - 0.85373472095314 * r;}
  float snoise(vec3 v){
    const vec2 C = vec2(1.0/6.0, 1.0/3.0);
    const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
    vec3 i  = floor(v + dot(v, C.yyy));
    vec3 x0 = v - i + dot(i, C.xxx);
    vec3 g = step(x0.yzx, x0.xyz);
    vec3 l = 1.0 - g;
    vec3 i1 = min(g.xyz, l.zxy);
    vec3 i2 = max(g.xyz, l.zxy);
    vec3 x1 = x0 - i1 + C.xxx;
    vec3 x2 = x0 - i2 + C.yyy;
    vec3 x3 = x0 - D.yyy;
    i = mod(i, 289.0);
    vec4 p = permute4(permute4(permute4(
              i.z + vec4(0.0, i1.z, i2.z, 1.0))
            + i.y + vec4(0.0, i1.y, i2.y, 1.0))
            + i.x + vec4(0.0, i1.x, i2.x, 1.0));
    float n_ = 1.0/7.0;
    vec3 ns = n_ * D.wyz - D.xzx;
    vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
    vec4 x_ = floor(j * ns.z);
    vec4 y_ = floor(j - 7.0 * x_);
    vec4 x = x_ *ns.x + ns.yyyy;
    vec4 y = y_ *ns.x + ns.yyyy;
    vec4 h = 1.0 - abs(x) - abs(y);
    vec4 b0 = vec4(x.xy, y.xy);
    vec4 b1 = vec4(x.zw, y.zw);
    vec4 s0 = floor(b0)*2.0 + 1.0;
    vec4 s1 = floor(b1)*2.0 + 1.0;
    vec4 sh = -step(h, vec4(0.0));
    vec4 a0 = b0.xzyw + s0.xzyw*sh.xxyy;
    vec4 a1 = b1.xzyw + s1.xzyw*sh.zzww;
    vec3 p0 = vec3(a0.xy,h.x);
    vec3 p1 = vec3(a0.zw,h.y);
    vec3 p2 = vec3(a1.xy,h.z);
    vec3 p3 = vec3(a1.zw,h.w);
    vec4 norm = taylorInvSqrt4(vec4(dot(p0,p0), dot(p1,p1), dot(p2,p2), dot(p3,p3)));
    p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
    vec4 m = max(0.6 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
    m = m * m;
    return 42.0 * dot(m*m, vec4(dot(p0,x0), dot(p1,x1), dot(p2,x2), dot(p3,x3)));
  }
  float fbmPeriodic(vec2 p, float phase, float rad) {
    vec3 loopPt = vec3(cos(phase) * rad, sin(phase) * rad, 0.0);
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * snoise(vec3(p, 0.0) + loopPt * (1.0 + float(i) * 0.25));
      p *= 2.05;
      a *= 0.5;
    }
    return v * 0.5 + 0.5;
  }
`;

function getShaderPresetBody(preset: ShaderBackdropPreset): string {
  switch (preset) {
    case 'aurora':
      return /* glsl */ `
        float band1 = smoothstep(0.32, 0.78, fbmPeriodic(vUv * vec2(2.8, 1.4), uPhase * uSpeedCycles, 0.9));
        float curtain = sin(vUv.x * 6.2831 + band1 * 4.5 + uPhase * uSpeedCycles) * 0.5 + 0.5;
        float glowMask = smoothstep(0.15, 0.85, vUv.y) * (1.0 - smoothstep(0.62, 0.98, vUv.y));
        vec3 col = mix(uColorA, uColorB, band1 * glowMask);
        col = mix(col, uColorC, pow(curtain * band1, 1.8) * glowMask * 0.85);
      `;
    case 'caustics':
      return /* glsl */ `
        float n1 = fbmPeriodic(vUv * 4.2, uPhase * uSpeedCycles, 0.85);
        float n2 = fbmPeriodic(vUv * 4.2 + vec2(3.1, -2.4), -uPhase * uSpeedCycles, 0.85);
        float web = pow(1.0 - abs(n1 - n2), 5.0);
        vec3 col = mix(uColorA, uColorB, smoothstep(0.2, 0.85, n1));
        col += uColorC * web * 0.75;
      `;
    case 'quantum-waves':
      return /* glsl */ `
        float w = sin(vUv.x * 12.566 + fbmPeriodic(vUv * 2.5, uPhase * uSpeedCycles, 0.7) * 5.0) * 0.5 + 0.5;
        float ridge = pow(w, 3.0) * smoothstep(0.05, 0.5, 1.0 - abs(vUv.y - 0.5) * 1.8);
        vec3 col = mix(uColorA, uColorB, smoothstep(0.15, 0.9, vUv.y));
        col += uColorC * ridge * 0.9;
      `;
    case 'frosted-glass':
      return /* glsl */ `
        float frost = fbmPeriodic(vUv * 3.0, uPhase * uSpeedCycles, 0.65);
        vec3 col = mix(uColorA, uColorB, smoothstep(0.1, 0.9, vUv.x * 0.4 + frost * 0.6));
        col = mix(col, uColorC, pow(frost, 2.2) * 0.45);
      `;
    case 'bokeh':
      return /* glsl */ `
        vec3 col = mix(uColorA, uColorB, smoothstep(0.0, 1.0, vUv.y));
        for (int i = 0; i < 6; i++) {
          float fi = float(i);
          vec2 center = vec2(
            0.16 + mod(fi * 0.27, 0.72) + 0.04 * sin(uPhase * uSpeedCycles + fi * 1.7),
            0.2 + mod(fi * 0.31, 0.6) + 0.05 * cos(uPhase * uSpeedCycles + fi * 2.1)
          );
          float d = length((vUv - center) * vec2(1.777, 1.0));
          float disc = smoothstep(0.22, 0.02, d);
          col += mix(uColorB, uColorC, mod(fi, 2.0)) * disc * 0.22;
        }
      `;
    case 'ribbed-glass':
      return /* glsl */ `
        float ribs = 54.0;
        float cell = fract(vUv.x * ribs);
        float flute = sin(cell * 3.14159265);
        float refractOffset = (cell - 0.5) * 0.065;
        vec2 rUv = vec2(clamp(vUv.x + refractOffset, 0.0, 1.0), vUv.y);
        float flow = fbmPeriodic(rUv * vec2(2.2, 1.8), uPhase * uSpeedCycles, 0.75);
        vec3 baseGrad = mix(uColorA, uColorB, smoothstep(0.12, 0.88, rUv.y * 0.55 + flow * 0.55));
        baseGrad = mix(baseGrad, uColorC, pow(flow, 1.8) * 0.72);
        float bevelSpec = pow(flute, 0.55) * 0.14 - pow(1.0 - flute, 3.0) * 0.18;
        float microGrain = (fract(sin(dot(floor(vUv * uResolution * 0.5), vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.045;
        vec3 col = clamp(baseGrad + bevelSpec + microGrain, 0.0, 1.0);
      `;
    case 'smoke-curl':
      return /* glsl */ `
        float swirl = fbmPeriodic(vUv * vec2(2.6, 1.8), uPhase * uSpeedCycles, 1.05);
        vec2 warpUv = vUv * vec2(3.2, 2.1) + vec2(swirl * 0.75, -0.35 * swirl);
        float wispA = fbmPeriodic(warpUv, uPhase * uSpeedCycles, 1.15);
        float wispB = fbmPeriodic(warpUv * 1.8 + vec2(1.9, -2.3), -uPhase * uSpeedCycles, 0.95);
        float density = smoothstep(0.28, 0.86, wispA * 0.65 + wispB * 0.45);
        float vertMask = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.72, 1.0, vUv.y));
        vec3 smokeCol = mix(uColorB, uColorC, pow(density, 1.6));
        vec3 col = mix(uColorA, smokeCol, density * vertMask);
      `;
    case 'flame-ethereal':
      return /* glsl */ `
        float baseWarp = fbmPeriodic(vec2(vUv.x * 3.4, vUv.y * 2.0), uPhase * uSpeedCycles, 1.1);
        float tongue = fbmPeriodic(vec2(vUv.x * 5.2 + baseWarp * 0.65, vUv.y * 3.0), uPhase * uSpeedCycles * 2.0, 0.9);
        float heightFalloff = 1.0 - smoothstep(0.1, 0.92, vUv.y + (0.5 - tongue) * 0.25);
        float core = smoothstep(0.25, 0.9, tongue * heightFalloff * 1.45);
        vec3 col = mix(uColorA, uColorB, smoothstep(0.05, 0.65, core));
        col = mix(col, uColorC, pow(core, 2.2) * 0.88);
      `;
    case 'holographic-ribbon':
      return /* glsl */ `
        float wave = sin(vUv.x * 7.85 + fbmPeriodic(vUv * vec2(2.1, 1.6), uPhase * uSpeedCycles, 0.75) * 4.2 + uPhase * uSpeedCycles);
        float ridge = smoothstep(-0.2, 0.95, wave) * (1.0 - smoothstep(0.75, 1.0, abs(wave)));
        float foldPos = vUv.y * 0.7 + wave * 0.22 + 0.15;
        vec3 irid = mix(uColorA, uColorB, smoothstep(0.1, 0.9, foldPos));
        irid = mix(irid, uColorC, pow(clamp(ridge, 0.0, 1.0), 1.4) * 0.85);
        float satin = pow(0.5 + 0.5 * cos(vUv.y * 22.0 + wave * 2.4), 6.0) * 0.16;
        vec3 col = clamp(irid + satin, 0.0, 1.0);
      `;
    case 'liquid-silk':
    default:
      return /* glsl */ `
        float f = fbmPeriodic(vUv * vec2(2.6, 2.0), uPhase * uSpeedCycles, 0.85);
        float fold = sin((vUv.x + f * 0.65) * 9.4247 + uPhase * uSpeedCycles) * 0.5 + 0.5;
        vec3 col = mix(uColorA, uColorB, smoothstep(0.18, 0.82, f));
        col = mix(col, uColorC, pow(fold * f, 1.7) * 0.65);
      `;
  }
}

/**
 * Fullscreen seamless periodic GLSL shader backdrop mesh (`liquid-silk`, `aurora`, `caustics`,
 * `quantum-waves`, `frosted-glass`, `bokeh`, `ribbed-glass`, `smoke-curl`, `flame-ethereal`,
 * `holographic-ribbon`, or custom `fragmentShader`).
 */
export function createShaderBackdrop(
  opts: {
    preset?: ShaderBackdropPreset;
    fragmentShader?: string;
    colorA?: string | number;
    colorB?: string | number;
    colorC?: string | number;
    speedCycles?: number;
    intensity?: number;
    size?: [number, number];
    z?: number;
  } = {},
  tracker?: ThreeResourceTracker
): {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  uniforms: Record<string, THREE.IUniform>;
  update: (phase: number, timeSec?: number) => void;
} {
  const preset = opts.preset ?? 'liquid-silk';
  const uniforms: Record<string, THREE.IUniform> = {
    uPhase: { value: 0 },
    uTime: { value: 0 },
    uResolution: { value: new THREE.Vector2(1920, 1080) },
    uSpeedCycles: { value: Math.max(1, Math.round(opts.speedCycles ?? 1)) },
    uIntensity: { value: opts.intensity ?? 1.0 },
    uColorA: { value: new THREE.Color(opts.colorA ?? 0x050b18) },
    uColorB: { value: new THREE.Color(opts.colorB ?? 0x102a5c) },
    uColorC: { value: new THREE.Color(opts.colorC ?? 0x38bdf8) },
  };

  const frag =
    opts.fragmentShader ??
    /* glsl */ `
      uniform float uPhase;
      uniform float uTime;
      uniform vec2 uResolution;
      uniform float uSpeedCycles;
      uniform float uIntensity;
      uniform vec3 uColorA;
      uniform vec3 uColorB;
      uniform vec3 uColorC;
      varying vec2 vUv;
      ${GLSL_NOISE_LIB}
      void main() {
        ${getShaderPresetBody(preset)}
        gl_FragColor = vec4(col * uIntensity, 1.0);
      }
    `;

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: frag,
    depthWrite: false,
  });

  const size = opts.size ?? [84, 50];
  const geo = new THREE.PlaneGeometry(size[0], size[1]);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.set(0, 0, opts.z ?? -28);
  tracker?.track(mesh);

  return {
    mesh,
    material,
    uniforms,
    update(phase: number, timeSec = 0) {
      uniforms.uPhase.value = phase;
      uniforms.uTime.value = timeSec;
    },
  };
}

/** Studio gradient backdrop mesh ready to assign to `backdrop` on a 3D scene return object. */
export function createGradientBackdrop(
  topHex = '#0b1630',
  midHex = '#070f22',
  bottomHex = '#02050d',
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, 512);
    grad.addColorStop(0, topHex);
    grad.addColorStop(0.55, midHex);
    grad.addColorStop(1, bottomHex);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 16, 512);
  }
  const tex = new THREE.CanvasTexture(canvas);
  const geo = new THREE.PlaneGeometry(80, 48);
  const mat = new THREE.MeshBasicMaterial({ map: tex, depthWrite: false });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(0, 0, -28);
  tracker?.track(mesh);
  tracker?.track(tex);
  return mesh;
}

/**
 * Sculptural metaball & fluid-organic MarchingCubes field wrapper with resolution clamped
 * safely via `PERF_LIMITS` (`DEFAULT_MC_RES = 48`, `MAX_MC_RES = 64`).
 */
export function createMarchingCubesField(
  opts: {
    resolution?: number;
    material?: THREE.Material;
    scale?: number;
    isolation?: number;
    enableUvs?: boolean;
    enableColors?: boolean;
  } = {},
  tracker?: ThreeResourceTracker
): {
  field: MarchingCubes;
  updateBlobs: (blobs: Array<{ x: number; y: number; z: number; strength: number; subtract?: number }>) => void;
} {
  const res = clamp(Math.round(opts.resolution ?? PERF_LIMITS.DEFAULT_MC_RES), 20, PERF_LIMITS.MAX_MC_RES);
  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({
      color: 0xdbeafe,
      roughness: 0.14,
      metalness: 0.22,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
    });
  if (!opts.material && tracker) tracker.track(mat);

  const field = new MarchingCubes(res, mat, opts.enableUvs ?? false, opts.enableColors ?? false, 60_000);
  field.isolation = opts.isolation ?? 80;
  field.scale.setScalar(opts.scale ?? 2.8);
  if (tracker) {
    tracker.track(field);
    tracker.addDisposer(() => field.geometry?.dispose());
  }

  return {
    field,
    updateBlobs(blobs) {
      field.reset();
      for (const b of blobs) {
        field.addBall(b.x, b.y, b.z, b.strength, b.subtract ?? 12);
      }
      field.update();
    },
  };
}

/**
 * Converts inline procedural SVG markup (paths/polygons — zero `<text>`) into beveled 3D extruded meshes.
 */
export function extrudeSvgPaths(
  svgMarkup: string,
  opts: {
    depth?: number;
    bevelEnabled?: boolean;
    bevelThickness?: number;
    bevelSize?: number;
    scale?: number;
    center?: boolean;
    curveSegments?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Group {
  const loader = new SVGLoader();
  const parsed = loader.parse(svgMarkup);
  const group = new THREE.Group();
  const depth = opts.depth ?? 8;
  const bevelEnabled = opts.bevelEnabled ?? true;
  const bevelThickness = opts.bevelThickness ?? 1.2;
  const bevelSize = opts.bevelSize ?? 0.9;
  const curveSegments = opts.curveSegments ?? 12;

  for (const path of parsed.paths) {
    const shapes = SVGLoader.createShapes(path);
    const fillCol = path.color ?? new THREE.Color(0xe2e8f0);
    const mat =
      opts.material ??
      new THREE.MeshPhysicalMaterial({
        color: fillCol,
        roughness: 0.28,
        metalness: 0.22,
        clearcoat: 0.35,
        side: THREE.DoubleSide,
      });
    if (!opts.material && tracker) tracker.track(mat);

    for (const shape of shapes) {
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth,
        bevelEnabled,
        bevelThickness,
        bevelSize,
        bevelSegments: 2,
        curveSegments,
      });
      if (tracker) tracker.track(geo);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
  }

  // Flip Y from SVG screen coordinates to Three.js Y-up
  group.scale.set(opts.scale ?? 0.02, -(opts.scale ?? 0.02), opts.scale ?? 0.02);
  if (opts.center !== false && group.children.length > 0) {
    group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(group);
    const center = new THREE.Vector3();
    box.getCenter(center);
    group.position.sub(center);
  }

  return tracker ? tracker.track(group) : group;
}

/**
 * Creates a planar mirror `Reflector` floor/panel with resolution strictly clamped to
 * `PERF_LIMITS.MAX_REFLECTOR_RES` (1024) and its internal WebGLRenderTarget tracked in `tracker`
 * to prevent WebGL OOM during 6K–10K exports.
 */
export function createReflectiveFloor(
  opts: {
    width?: number;
    height?: number;
    resolution?: number;
    color?: THREE.ColorRepresentation;
    clipBias?: number;
    y?: number;
  } = {},
  tracker?: ThreeResourceTracker
): Reflector {
  const res = clamp(Math.round(opts.resolution ?? 512), 128, PERF_LIMITS.MAX_REFLECTOR_RES);
  const geo = new THREE.PlaneGeometry(opts.width ?? 16, opts.height ?? 16);
  const reflector = new Reflector(geo, {
    clipBias: opts.clipBias ?? 0.003,
    textureWidth: res,
    textureHeight: res,
    color: opts.color ?? 0x4b5563,
  });
  reflector.rotation.x = -Math.PI / 2;
  reflector.position.y = opts.y ?? 0;

  if (tracker) {
    tracker.track(geo);
    tracker.track(reflector);
    const rt = reflector.getRenderTarget?.();
    if (rt) tracker.track(rt);
    tracker.addDisposer(() => {
      try {
        reflector.dispose?.();
      } catch {
        // ignore
      }
    });
  }
  return reflector;
}

export const threeHelpers = {
  THREE,
  RoundedBoxGeometry,
  RoomEnvironment,
  BufferGeometryUtils,
  Line2,
  LineMaterial,
  LineGeometry,
  MarchingCubes,
  SVGLoader,
  Reflector,
  BokehPass,
  RectAreaLightUniformsLib,
  ThreeResourceTracker,
  buildStudioLightingRig,
  createStudioEnvironment,
  createBrushedMetalTexture,
  createMaterialPreset,
  createParticleField,
  createProceduralNormalTexture,
  createGradientBackdrop,
  createTubeRibbon,
  createShaderBackdrop,
  createMarchingCubesField,
  extrudeSvgPaths,
  createReflectiveFloor,
  cameraRig,
  createStudioPostPipeline,
};
