import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { seededRandom } from './mathAndMotion';
import type {
  MaterialPresetName,
  StudioRigPreset,
  VideoBloomConfig,
  VideoGradeConfig,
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
  StudioRigPreset,
  {
    bg: number;
    panels: StudioPanelSpec[];
    lights: Array<{ color: number; intensity: number; pos: [number, number, number] }>;
  }
> = {
  'luxury-dark': {
    bg: 0x030815,
    panels: [
      { color: 0xffe0ad, intensity: 4.0, pos: [-8, 6.5, 6], scale: [9, 6, 1], rot: [0.45, 0.65, 0] },
      { color: 0x52dcff, intensity: 4.5, pos: [8.5, 4.5, -5.5], scale: [10, 4.5, 1], rot: [0.35, -0.85, 0] },
      { color: 0xf5f9ff, intensity: 3.4, pos: [0, 9.5, 2], scale: [12, 2.2, 1], rot: [Math.PI * 0.45, 0, 0] },
      { color: 0x1648b8, intensity: 1.8, pos: [0, -8, 3], scale: [14, 10, 1], rot: [-Math.PI * 0.42, 0, 0] },
      { color: 0xffbe66, intensity: 2.3, pos: [-6, -2.5, -8], scale: [7, 5, 1], rot: [0, 0.55, 0] },
    ],
    lights: [
      { color: 0xffe4b8, intensity: 2.3, pos: [-5.5, 6.0, 5.5] },
      { color: 0x5ae0ff, intensity: 2.5, pos: [6.0, 3.5, -5.0] },
      { color: 0x1e56cc, intensity: 1.15, pos: [1.5, -5.0, 4.0] },
    ],
  },
  'clean-white': {
    bg: 0xeaf0f8,
    panels: [
      { color: 0xffffff, intensity: 3.6, pos: [0, 9, 4], scale: [14, 8, 1], rot: [Math.PI * 0.42, 0, 0] },
      { color: 0xdbeafe, intensity: 2.8, pos: [-9, 4, 2], scale: [8, 8, 1], rot: [0, Math.PI * 0.45, 0] },
      { color: 0xfef3c7, intensity: 2.5, pos: [9, 3, -2], scale: [8, 8, 1], rot: [0, -Math.PI * 0.45, 0] },
    ],
    lights: [
      { color: 0xffffff, intensity: 2.2, pos: [-4, 8, 6] },
      { color: 0xdbeafe, intensity: 1.4, pos: [6, 3, -4] },
      { color: 0xfef3c7, intensity: 0.9, pos: [0, -4, 4] },
    ],
  },
  'golden-hour': {
    bg: 0x120904,
    panels: [
      { color: 0xffb347, intensity: 4.6, pos: [-8, 5, 6], scale: [10, 6, 1], rot: [0.3, 0.7, 0] },
      { color: 0xffe7b8, intensity: 3.2, pos: [0, 9, 2], scale: [12, 3, 1], rot: [Math.PI * 0.45, 0, 0] },
      { color: 0x4f6d9a, intensity: 2.0, pos: [8, 4, -6], scale: [10, 5, 1], rot: [0.25, -0.8, 0] },
    ],
    lights: [
      { color: 0xffbe6b, intensity: 2.6, pos: [-6, 5, 5] },
      { color: 0xff8c42, intensity: 1.6, pos: [5, 2, -5] },
      { color: 0x3b5998, intensity: 0.9, pos: [0, -5, 4] },
    ],
  },
  'cyber-cyan': {
    bg: 0x020814,
    panels: [
      { color: 0x22d3ee, intensity: 4.8, pos: [7, 6, 5], scale: [10, 5, 1], rot: [0.3, -0.6, 0] },
      { color: 0x38bdf8, intensity: 3.5, pos: [-8, 4, -4], scale: [10, 4, 1], rot: [0.2, 0.7, 0] },
      { color: 0xf59e0b, intensity: 2.6, pos: [-6, -3, 6], scale: [8, 4, 1], rot: [-0.3, 0.6, 0] },
    ],
    lights: [
      { color: 0x38bdf8, intensity: 2.5, pos: [6, 6, 5] },
      { color: 0xfbbf24, intensity: 1.8, pos: [-6, 2, 4] },
      { color: 0x1d4ed8, intensity: 1.2, pos: [0, -5, -4] },
    ],
  },
  'editorial-neutral': {
    bg: 0x14171f,
    panels: [
      { color: 0xf8fafc, intensity: 3.8, pos: [-7, 7, 5], scale: [9, 7, 1], rot: [0.4, 0.6, 0] },
      { color: 0xcbd5e1, intensity: 2.8, pos: [8, 4, -4], scale: [9, 6, 1], rot: [0.3, -0.8, 0] },
      { color: 0x64748b, intensity: 1.4, pos: [0, -7, 3], scale: [12, 8, 1], rot: [-Math.PI * 0.42, 0, 0] },
    ],
    lights: [
      { color: 0xf8fafc, intensity: 2.1, pos: [-5, 7, 6] },
      { color: 0x94a3b8, intensity: 1.4, pos: [6, 3, -5] },
    ],
  },
};

/** Build a procedural PMREM studio environment + matching 3-point lighting rig. */
export function buildStudioLightingRig(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  preset: StudioRigPreset = 'luxury-dark',
  tracker?: ThreeResourceTracker
): { envRT: THREE.WebGLRenderTarget; lights: THREE.DirectionalLight[] } {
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

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRT = pmrem.fromScene(envScene, 0.035);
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
};

const CINEMATIC_GRADE_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1920, 1080) },
    uChromaticAberration: { value: 0.0008 },
    uVignetteStrength: { value: 0.28 },
    uExposure: { value: 1.0 },
    uContrast: { value: 1.06 },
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
      col = acesFilm(col);
      col = pow(col, vec3(1.0 / 2.2));
      col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);

      float vig = 1.0 - smoothstep(0.34, 1.05, dist) * uVignetteStrength;
      col *= vig;

      // Subtle Interleaved Gradient Noise dithering prevents 8-bit sky banding
      float ign = (interleavedGradientNoise(vUv * uResolution) - 0.5) / 255.0;
      col = clamp(col + ign, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export interface StudioPostPipeline {
  render: () => void;
  setSize: (width: number, height: number) => void;
  dispose: () => void;
}

/**
 * Alpha-safe & Greenscreen-safe 3D Post-Processing Pipeline:
 * - studio / black: HDR RenderTarget -> RenderPass -> UnrealBloomPass -> ACES + IGN GradePass.
 * - greenscreen: Direct ACES tone-mapped render onto exact #00FF00 background (ZERO bloom bleed!).
 * - transparent: Direct ACES tone-mapped render with clearAlpha = 0 (strictly preserves alpha === 0 background!).
 */
export function createStudioPostPipeline(params: {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  width: number;
  height: number;
  backgroundMode: VideoSdkBackgroundMode;
  bloom?: VideoBloomConfig;
  grade?: VideoGradeConfig;
  backdrop?: THREE.Object3D | null;
}): StudioPostPipeline {
  const { renderer, scene, camera, width, height, backgroundMode, bloom, grade, backdrop } = params;

  if (backdrop) {
    backdrop.visible = backgroundMode === 'studio';
  }

  // Strict Alpha-Safe (transparent) & Chroma-Safe (greenscreen) direct path
  if (backgroundMode === 'transparent' || backgroundMode === 'greenscreen') {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = grade?.exposure ?? 1.0;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    if (backgroundMode === 'transparent') {
      scene.background = null;
      renderer.setClearColor(0x000000, 0);
    } else {
      // Exact sRGB #00FF00 chroma key background rendered cleanly without tone-mapping distortion
      scene.background = null;
      renderer.setClearColor(0x00ff00, 1);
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

  // Full HDR Bloom + ACES + IGN Dithering pipeline for 'studio' and 'black'
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  if (backgroundMode === 'black') {
    scene.background = new THREE.Color(0x000000);
    renderer.setClearColor(0x000000, 1);
  } else {
    renderer.setClearColor(0x020612, 1);
  }

  const rt = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    samples: 4,
  });

  const composer = new EffectComposer(renderer, rt);
  composer.setSize(width, height);
  composer.addPass(new RenderPass(scene, camera));

  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(width, height),
    bloom?.strength ?? 0.34,
    bloom?.radius ?? 0.58,
    bloom?.threshold ?? 0.78
  );
  composer.addPass(bloomPass);

  const gradePass = new ShaderPass(CINEMATIC_GRADE_SHADER);
  gradePass.uniforms.uResolution.value.set(width, height);
  gradePass.uniforms.uChromaticAberration.value =
    backgroundMode === 'black' ? 0 : (grade?.chromaticAberration ?? 0.0007);
  gradePass.uniforms.uVignetteStrength.value =
    backgroundMode === 'black' ? 0 : (grade?.vignetteStrength ?? 0.28);
  gradePass.uniforms.uExposure.value = grade?.exposure ?? 1.0;
  gradePass.uniforms.uContrast.value = grade?.contrast ?? 1.06;
  composer.addPass(gradePass);

  return {
    render() {
      composer.render();
    },
    setSize(w: number, h: number) {
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      bloomPass.setSize(w, h);
      gradePass.uniforms.uResolution.value.set(w, h);
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    },
    dispose() {
      try {
        bloomPass.dispose();
        composer.dispose();
        rt.dispose();
      } catch {
        // ignore
      }
    },
  };
}

export const threeHelpers = {
  THREE,
  ThreeResourceTracker,
  buildStudioLightingRig,
  createBrushedMetalTexture,
  createMaterialPreset,
  cameraRig,
  createStudioPostPipeline,
};
