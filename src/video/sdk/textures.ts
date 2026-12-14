import * as THREE from 'three';
import { clamp, clamp01, lerp, seededRandom, tileableNoise2D } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';
import type { ThreeResourceTracker } from './threeHelpers';

export type PbrSurfacePreset =
  | 'veined-marble'
  | 'brushed-brass'
  | 'brushed-steel'
  | 'terrazzo'
  | 'architectural-concrete'
  | 'fluted-ceramic'
  | 'woven-linen'
  | 'fine-paper';

export interface PbrTextureSetOptions {
  size?: number;
  seed?: number;
  repeat?: [number, number];
  /** Optional primary albedo tint override (hex string or number). */
  baseColor?: THREE.ColorRepresentation;
  /** Optional secondary vein / aggregate / grain accent tint. */
  accentColor?: THREE.ColorRepresentation;
  /** Normal strength multiplier (default 1.0). */
  normalStrength?: number;
  anisotropy?: number;
}

export interface PbrTextureSet {
  preset: PbrSurfacePreset;
  size: number;
  map: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
  /** Suggested default PBR scalars matching the surface physics. */
  defaults: {
    metalness: number;
    roughness: number;
    clearcoat?: number;
    clearcoatRoughness?: number;
    normalScale: number;
  };
  dispose: () => void;
}

function tileableFbm(x: number, y: number, period: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += tileableNoise2D(x * freq, y * freq, period * freq, seed + o * 137) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0;
}

function buildNormalFromHeight(
  heights: Float32Array,
  size: number,
  strength: number
): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const hL = heights[y * size + xm];
      const hR = heights[y * size + xp];
      const hD = heights[ym * size + x];
      const hU = heights[yp * size + x];
      const dx = (hL - hR) * strength;
      const dy = (hD - hU) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.hypot(dx, dy, dz);
      const idx = (y * size + x) * 4;
      out[idx] = Math.round(clamp01((dx * invLen) * 0.5 + 0.5) * 255);
      out[idx + 1] = Math.round(clamp01((dy * invLen) * 0.5 + 0.5) * 255);
      out[idx + 2] = Math.round(clamp01((dz * invLen) * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function configureDataTex(
  data: Uint8Array,
  size: number,
  isSrgb: boolean,
  repeat: [number, number],
  anisotropy: number,
  tracker?: ThreeResourceTracker
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat[0], repeat[1]);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, anisotropy);
  tex.colorSpace = isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tracker ? tracker.track(tex) : tex;
}

/**
 * Generates seamless tileable procedural PBR texture maps (`map`, `normalMap`, `roughnessMap`)
 * strictly offline using seeded deterministic math. Works in both WebGL and headless Node tests.
 */
export function createPbrTextureSet(
  preset: PbrSurfacePreset,
  opts: PbrTextureSetOptions = {},
  tracker?: ThreeResourceTracker
): PbrTextureSet {
  const rawSize = opts.size ?? PERF_LIMITS.DEFAULT_PBR_TEX_RES;
  const size = clamp(Math.pow(2, Math.round(Math.log2(Math.max(64, rawSize)))), 64, PERF_LIMITS.MAX_PBR_TEX_RES);
  const seed = Math.round(opts.seed ?? 1024);
  const repeat: [number, number] = opts.repeat ?? [1, 1];
  const anisotropy = opts.anisotropy ?? 4;
  const normalStrength = opts.normalStrength ?? 1.0;

  const albedoData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);
  const heightField = new Float32Array(size * size);

  const defaultPalettes: Record<PbrSurfacePreset, { base: number; accent: number; metalness: number; roughness: number; clearcoat?: number; clearcoatRoughness?: number; normalScale: number; bumpGain: number }> = {
    'veined-marble': { base: 0xf1eee9, accent: 0x6f6a63, metalness: 0.0, roughness: 0.16, clearcoat: 0.72, clearcoatRoughness: 0.14, normalScale: 0.28, bumpGain: 1.4 },
    'brushed-brass': { base: 0xd9b36a, accent: 0xa47b35, metalness: 0.94, roughness: 0.26, normalScale: 0.35, bumpGain: 1.8 },
    'brushed-steel': { base: 0xc9d0d8, accent: 0x8d97a4, metalness: 0.96, roughness: 0.24, normalScale: 0.32, bumpGain: 1.8 },
    'terrazzo': { base: 0xe9e3d8, accent: 0xb67a5b, metalness: 0.02, roughness: 0.34, clearcoat: 0.3, clearcoatRoughness: 0.28, normalScale: 0.38, bumpGain: 2.0 },
    'architectural-concrete': { base: 0x9ea3a8, accent: 0x6b7076, metalness: 0.0, roughness: 0.84, normalScale: 0.65, bumpGain: 2.8 },
    'fluted-ceramic': { base: 0xedeae4, accent: 0xd4cfc7, metalness: 0.0, roughness: 0.22, clearcoat: 0.55, clearcoatRoughness: 0.18, normalScale: 0.85, bumpGain: 4.5 },
    'woven-linen': { base: 0xdad2c3, accent: 0xb2a58e, metalness: 0.0, roughness: 0.92, normalScale: 0.72, bumpGain: 3.2 },
    'fine-paper': { base: 0xf4f0e8, accent: 0xded7ca, metalness: 0.0, roughness: 0.95, normalScale: 0.45, bumpGain: 2.2 },
  };

  const spec = defaultPalettes[preset];
  const baseCol = new THREE.Color(opts.baseColor ?? spec.base);
  const accentCol = new THREE.Color(opts.accentColor ?? spec.accent);
  const thirdCol = accentCol.clone().offsetHSL(0.08, -0.1, -0.15);

  // Pre-generate deterministic terrazzo chips if needed
  const terrazzoChips: Array<{ x: number; y: number; r: number; col: THREE.Color; rough: number }> = [];
  if (preset === 'terrazzo') {
    const rand = seededRandom(seed + 77);
    const chipPalette = [
      accentCol,
      thirdCol,
      new THREE.Color(0x475569),
      new THREE.Color(0xd6c7b2),
      new THREE.Color(0x8a6d52),
    ];
    for (let i = 0; i < 140; i++) {
      terrazzoChips.push({
        x: rand(),
        y: rand(),
        r: 0.012 + rand() * 0.032,
        col: chipPalette[Math.floor(rand() * chipPalette.length)],
        rough: 0.18 + rand() * 0.25,
      });
    }
  }

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      let r = baseCol.r;
      let g = baseCol.g;
      let b = baseCol.b;
      let h = 0.5;
      let rough = spec.roughness;

      if (preset === 'veined-marble') {
        const warp = tileableFbm(u * 4, v * 4, 4, 4, seed) * 1.45;
        const nFine = tileableFbm(u * 12, v * 12, 12, 3, seed + 29);
        const veinWave = Math.abs(Math.sin((u * 2 + v * 1.0 + warp) * Math.PI * 2));
        const vein = Math.pow(clamp01(1 - veinWave), 6.5);
        const subVein = Math.pow(clamp01(1 - Math.abs(Math.sin((u * 4 - v * 2 + warp * 0.8) * Math.PI * 2))), 10) * 0.55;
        const mixV = clamp01(vein * 0.85 + subVein);
        const cloud = (nFine * 0.5 + 0.5) * 0.08;
        r = lerp(baseCol.r - cloud, accentCol.r, mixV);
        g = lerp(baseCol.g - cloud, accentCol.g, mixV);
        b = lerp(baseCol.b - cloud, accentCol.b, mixV);
        h = 0.5 - mixV * 0.16 + nFine * 0.03;
        rough = clamp01(0.14 + mixV * 0.18 + Math.abs(nFine) * 0.05);
      } else if (preset === 'brushed-brass' || preset === 'brushed-steel') {
        const streak = tileableFbm(u * 3, v * 64, 64, 3, seed);
        const micro = tileableNoise2D(u * 16, v * 128, 128, seed + 53);
        const grain = clamp01(0.5 + streak * 0.4 + micro * 0.25);
        r = lerp(accentCol.r, baseCol.r, 0.55 + grain * 0.45);
        g = lerp(accentCol.g, baseCol.g, 0.55 + grain * 0.45);
        b = lerp(accentCol.b, baseCol.b, 0.55 + grain * 0.45);
        h = grain;
        rough = clamp01(spec.roughness + (grain - 0.5) * 0.16);
      } else if (preset === 'terrazzo') {
        const speckle = tileableFbm(u * 16, v * 16, 16, 3, seed);
        r = baseCol.r + speckle * 0.03;
        g = baseCol.g + speckle * 0.03;
        b = baseCol.b + speckle * 0.03;
        h = 0.5 + speckle * 0.06;
        rough = 0.42 + speckle * 0.06;
        for (let c = 0; c < terrazzoChips.length; c++) {
          const chip = terrazzoChips[c];
          let dx = Math.abs(u - chip.x);
          let dy = Math.abs(v - chip.y);
          if (dx > 0.5) dx = 1 - dx;
          if (dy > 0.5) dy = 1 - dy;
          const dist = Math.hypot(dx, dy);
          if (dist < chip.r) {
            const angularPerturb = 1 + 0.22 * Math.sin(Math.atan2(dy, dx) * 3 + c);
            if (dist < chip.r * angularPerturb) {
              r = chip.col.r;
              g = chip.col.g;
              b = chip.col.b;
              h = 0.58;
              rough = chip.rough;
              break;
            }
          }
        }
      } else if (preset === 'architectural-concrete') {
        const macro = tileableFbm(u * 6, v * 6, 6, 4, seed);
        const pores = tileableNoise2D(u * 48, v * 48, 48, seed + 91);
        const pit = pores < -0.58 ? 0.35 : 0;
        const seam = Math.abs(v - 0.5) < 0.004 || Math.abs(u - 0.5) < 0.004 ? 0.14 : 0;
        const shade = clamp01(0.5 + macro * 0.35 - pit - seam);
        r = lerp(accentCol.r, baseCol.r, shade);
        g = lerp(accentCol.g, baseCol.g, shade);
        b = lerp(accentCol.b, baseCol.b, shade);
        h = clamp01(0.5 + macro * 0.28 - pit * 0.65 - seam * 0.8);
        rough = clamp01(0.76 + (1 - shade) * 0.22);
      } else if (preset === 'fluted-ceramic') {
        const flutes = 12;
        const phase = u * flutes * Math.PI * 2;
        const ridge = Math.sin(phase) * 0.5 + 0.5;
        const shaped = Math.pow(ridge, 0.72);
        const glazeNoise = tileableFbm(u * 8, v * 8, 8, 2, seed) * 0.03;
        r = lerp(accentCol.r, baseCol.r, 0.35 + shaped * 0.65) + glazeNoise;
        g = lerp(accentCol.g, baseCol.g, 0.35 + shaped * 0.65) + glazeNoise;
        b = lerp(accentCol.b, baseCol.b, 0.35 + shaped * 0.65) + glazeNoise;
        h = shaped + glazeNoise;
        rough = clamp01(0.18 + (1 - shaped) * 0.12);
      } else if (preset === 'woven-linen') {
        const threads = 32;
        const wx = Math.sin(u * threads * Math.PI * 2);
        const wy = Math.sin(v * threads * Math.PI * 2);
        const checker = ((Math.floor(u * threads) + Math.floor(v * threads)) & 1) === 0;
        const weave = checker ? wx * 0.5 + 0.5 : wy * 0.5 + 0.5;
        const slub = tileableFbm(u * 12, v * 12, 12, 3, seed) * 0.12;
        const shade = clamp01(0.35 + weave * 0.55 + slub);
        r = lerp(accentCol.r, baseCol.r, shade);
        g = lerp(accentCol.g, baseCol.g, shade);
        b = lerp(accentCol.b, baseCol.b, shade);
        h = shade;
        rough = clamp01(0.84 + (1 - weave) * 0.14);
      } else {
        // fine-paper
        const fiberA = tileableFbm(u * 18, v * 18, 18, 4, seed);
        const fiberB = tileableNoise2D(u * 64, v * 64, 64, seed + 41);
        const grain = clamp01(0.5 + fiberA * 0.32 + fiberB * 0.18);
        r = lerp(accentCol.r, baseCol.r, 0.4 + grain * 0.6);
        g = lerp(accentCol.g, baseCol.g, 0.4 + grain * 0.6);
        b = lerp(accentCol.b, baseCol.b, 0.4 + grain * 0.6);
        h = grain;
        rough = clamp01(0.88 + (1 - grain) * 0.1);
      }

      heightField[idx] = h;
      const p4 = idx * 4;
      albedoData[p4] = Math.round(clamp01(r) * 255);
      albedoData[p4 + 1] = Math.round(clamp01(g) * 255);
      albedoData[p4 + 2] = Math.round(clamp01(b) * 255);
      albedoData[p4 + 3] = 255;

      const rByte = Math.round(clamp01(rough) * 255);
      roughData[p4] = rByte;
      roughData[p4 + 1] = rByte;
      roughData[p4 + 2] = rByte;
      roughData[p4 + 3] = 255;
    }
  }

  const normalData = buildNormalFromHeight(heightField, size, spec.bumpGain * normalStrength);
  const map = configureDataTex(albedoData, size, true, repeat, anisotropy, tracker);
  const normalMap = configureDataTex(normalData, size, false, repeat, anisotropy, tracker);
  const roughnessMap = configureDataTex(roughData, size, false, repeat, anisotropy, tracker);

  return {
    preset,
    size,
    map,
    normalMap,
    roughnessMap,
    defaults: {
      metalness: spec.metalness,
      roughness: spec.roughness,
      clearcoat: spec.clearcoat,
      clearcoatRoughness: spec.clearcoatRoughness,
      normalScale: spec.normalScale,
    },
    dispose: () => {
      map.dispose();
      normalMap.dispose();
      roughnessMap.dispose();
    },
  };
}

/**
 * One-call PBR material factory combining tileable procedural albedo, normal, and roughness maps.
 * Every texture and material is automatically registered in `tracker` when provided.
 */
export function createPbrMaterial(
  preset: PbrSurfacePreset,
  opts: PbrTextureSetOptions & {
    metalness?: number;
    roughness?: number;
    clearcoat?: number;
    clearcoatRoughness?: number;
    envMapIntensity?: number;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.MeshPhysicalMaterial {
  const texSet = createPbrTextureSet(preset, opts, tracker);
  const nScale = texSet.defaults.normalScale * (opts.normalStrength ?? 1);
  const mat = new THREE.MeshPhysicalMaterial({
    map: texSet.map,
    normalMap: texSet.normalMap,
    normalScale: new THREE.Vector2(nScale, nScale),
    roughnessMap: texSet.roughnessMap,
    roughness: opts.roughness ?? 1.0,
    metalness: opts.metalness ?? texSet.defaults.metalness,
    clearcoat: opts.clearcoat ?? texSet.defaults.clearcoat ?? 0,
    clearcoatRoughness: opts.clearcoatRoughness ?? texSet.defaults.clearcoatRoughness ?? 0.2,
    envMapIntensity: opts.envMapIntensity ?? 1.15,
  });
  return tracker ? tracker.track(mat) : mat;
}

export const textures = {
  createPbrTextureSet,
  createPbrMaterial,
};
