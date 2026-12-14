import { createNoise4D } from 'simplex-noise';
import * as THREE from 'three';
import { clamp, seededRandom, smoothstep } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';
import type { ThreeResourceTracker } from './threeHelpers';

export type PbrMaterialPreset =
  | 'veined-marble'
  | 'brushed-brass'
  | 'brushed-steel'
  | 'terrazzo'
  | 'architectural-concrete'
  | 'fluted-ceramic'
  | 'woven-linen'
  | 'fine-paper';

export interface PbrTextureSetOptions {
  /** Texture resolution (square power-of-2; default 512, capped at PERF_LIMITS.MAX_PBR_TEX_RES). */
  size?: number;
  seed?: number;
  repeat?: [number, number];
  /** Primary base tint hex string (e.g. `#EAE6DF`). */
  baseColor?: string;
  /** Secondary vein/speck/accent hex string. */
  accentColor?: string;
  normalStrength?: number;
}

export interface PbrTextureSet {
  size: number;
  /** Alias for `albedoMap` (matches Three.js `MeshStandardMaterial.map`). */
  map: THREE.DataTexture;
  albedoMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  /** Recommended base material scalars to pair with the generated maps. */
  recommended: {
    metalness: number;
    roughness: number;
    clearcoat?: number;
    clearcoatRoughness?: number;
    normalScale: number;
  };
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixRgb(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): [number, number, number] {
  const k = clamp(t, 0, 1);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

/**
 * Precomputed 1D trigonometric lookup tables for 4D Torus Simplex Noise.
 * Eliminates all Math.cos/Math.sin calls from the inner pixel loop while guaranteeing
 * exact mathematical seamlessness across u=0 <-> u=1 and v=0 <-> v=1 for ANY frequency.
 */
interface Torus4DLut {
  size: number;
  cosU: Float32Array;
  sinU: Float32Array;
  cosV: Float32Array;
  sinV: Float32Array;
}

function buildTorus4DLut(size: number): Torus4DLut {
  const cosU = new Float32Array(size);
  const sinU = new Float32Array(size);
  const cosV = new Float32Array(size);
  const sinV = new Float32Array(size);
  const twoPiOverN = (Math.PI * 2) / size;
  for (let i = 0; i < size; i++) {
    const a = i * twoPiOverN;
    const c = Math.cos(a);
    const s = Math.sin(a);
    cosU[i] = c;
    sinU[i] = s;
    cosV[i] = c;
    sinV[i] = s;
  }
  return { size, cosU, sinU, cosV, sinV };
}

type Noise4DFn = (x: number, y: number, z: number, w: number) => number;

function makeTorusSampler(noise4D: Noise4DFn, lut: Torus4DLut) {
  const { cosU, sinU, cosV, sinV } = lut;

  const sample = (
    x: number,
    y: number,
    radU: number,
    radV: number,
    ox = 0,
    oy = 0
  ): number =>
    noise4D(
      cosU[x] * radU + ox,
      sinU[x] * radU + oy,
      cosV[y] * radV,
      sinV[y] * radV
    );

  const fbm = (
    x: number,
    y: number,
    baseRadU: number,
    baseRadV: number,
    octaves = 3,
    ox = 0,
    oy = 0
  ): number => {
    let sum = 0;
    let amp = 0.56;
    let norm = 0;
    let ru = baseRadU;
    let rv = baseRadV;
    const cu = cosU[x];
    const su = sinU[x];
    const cv = cosV[y];
    const sv = sinV[y];
    for (let o = 0; o < octaves; o++) {
      sum += noise4D(cu * ru + ox + o * 5.7, su * ru + oy + o * 3.1, cv * rv, sv * rv) * amp;
      norm += amp;
      ru *= 2.05;
      rv *= 2.05;
      amp *= 0.48;
    }
    return sum / norm;
  };

  return { sample, fbm };
}

/**
 * Generates seamless periodic angular stone chips for Terrazzo using a jittered
 * toroidal Voronoi grid (3x3 wrapped neighbor lookup -> O(1) per pixel, 100% tileable).
 */
interface TerrazzoGrid {
  cells: number;
  px: Float32Array;
  py: Float32Array;
  colorIdx: Uint8Array;
  chipScale: Float32Array;
  aspect: Float32Array;
  rotCos: Float32Array;
  rotSin: Float32Array;
}

function buildTerrazzoGrid(cells: number, seed: number): TerrazzoGrid {
  const rand = seededRandom(seed ^ 0x51a7);
  const count = cells * cells;
  const px = new Float32Array(count);
  const py = new Float32Array(count);
  const colorIdx = new Uint8Array(count);
  const chipScale = new Float32Array(count);
  const aspect = new Float32Array(count);
  const rotCos = new Float32Array(count);
  const rotSin = new Float32Array(count);

  for (let gy = 0; gy < cells; gy++) {
    for (let gx = 0; gx < cells; gx++) {
      const idx = gy * cells + gx;
      px[idx] = gx + 0.24 + rand() * 0.52;
      py[idx] = gy + 0.24 + rand() * 0.52;
      colorIdx[idx] = Math.floor(rand() * 5);
      // Mix of medium angular stone flakes and smaller mineral flecks; bounded strictly inside 3x3 toroidal window
      chipScale[idx] = rand() < 0.24 ? 0 : 0.20 + rand() * 0.22;
      aspect[idx] = 0.72 + rand() * 0.54;
      const a = rand() * Math.PI;
      rotCos[idx] = Math.cos(a);
      rotSin[idx] = Math.sin(a);
    }
  }
  return { cells, px, py, colorIdx, chipScale, aspect, rotCos, rotSin };
}

function buildNormalData(heights: Float32Array, size: number, strength: number): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const at = (x: number, y: number) => heights[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = at(x - 1, y - 1);
      const t = at(x, y - 1);
      const tr = at(x + 1, y - 1);
      const l = at(x - 1, y);
      const r = at(x + 1, y);
      const bl = at(x - 1, y + 1);
      const b = at(x, y + 1);
      const br = at(x + 1, y + 1);
      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const len = Math.hypot(dx, dy, dz) || 1;
      const idx = (y * size + x) * 4;
      data[idx] = clamp(Math.round(((-dx / len) * 0.5 + 0.5) * 255), 0, 255);
      data[idx + 1] = clamp(Math.round(((-dy / len) * 0.5 + 0.5) * 255), 0, 255);
      data[idx + 2] = clamp(Math.round(((dz / len) * 0.5 + 0.5) * 255), 0, 255);
      data[idx + 3] = 255;
    }
  }
  return data;
}

function configureDataTexture(
  data: Uint8Array,
  size: number,
  repeat: [number, number],
  isColor: boolean,
  tracker?: ThreeResourceTracker
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat[0], repeat[1]);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  tracker?.track(tex);
  return tex;
}

/**
 * Generates a 100% offline, mathematically seamless 4D torus-mapped PBR texture trio
 * (`map`/`albedoMap`, `roughnessMap`, `normalMap`) with precomputed trigonometric LUTs
 * (zero Math.cos/sin inside pixel loops) for photorealistic materials.
 */
export function createPbrTextureSet(
  preset: PbrMaterialPreset,
  opts: PbrTextureSetOptions = {},
  tracker?: ThreeResourceTracker
): PbrTextureSet {
  const size = clamp(Math.round(opts.size ?? 512), 64, PERF_LIMITS.MAX_PBR_TEX_RES);
  const seed = opts.seed ?? 4201;
  const repeat = opts.repeat ?? [1, 1];

  const heights = new Float32Array(size * size);
  const aData = new Uint8Array(size * size * 4);
  const rData = new Uint8Array(size * size * 4);

  const noise4D = createNoise4D(seededRandom(seed));
  const lut = buildTorus4DLut(size);
  const { sample, fbm } = makeTorusSampler(noise4D, lut);

  let normalStrength = opts.normalStrength ?? 1.4;
  let recommended: PbrTextureSet['recommended'] = {
    metalness: 0.05,
    roughness: 0.5,
    normalScale: 0.65,
  };

  if (preset === 'veined-marble') {
    const base = parseHexRgb(opts.baseColor ?? '#EFECE6');
    const warmMineral = mixRgb(base, [214, 205, 192], 0.55);
    const vein = parseHexRgb(opts.accentColor ?? '#6E6963');
    const hairline = mixRgb(base, vein, 0.45);
    normalStrength = opts.normalStrength ?? 0.75;
    recommended = {
      metalness: 0.02,
      roughness: 0.16,
      clearcoat: 0.72,
      clearcoatRoughness: 0.11,
      normalScale: 0.24,
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // Two-stage 4D domain-warped organic stone flow (zero synthetic sine stripes)
        const warpA = fbm(x, y, 0.85, 0.85, 3, 1.3, 2.7);
        const warpB = fbm(x, y, 1.6, 1.6, 2, 9.1, 4.4);
        const ridgeInput = fbm(x, y, 1.1, 1.1, 3, warpA * 1.45, warpB * 1.45);
        const absRidge = Math.abs(ridgeInput);
        const primaryVein = Math.pow(1 - smoothstep(0.0, 0.16, absRidge), 2.3);
        const capillary = Math.pow(
          1 - smoothstep(0.0, 0.09, Math.abs(sample(x, y, 2.8, 2.8, warpB * 1.1, warpA * 1.1))),
          3.0
        );
        const calciteCloud = clamp(warpA * 0.5 + 0.5, 0, 1);

        let col = mixRgb(base, warmMineral, calciteCloud * 0.34);
        col = mixRgb(col, hairline, capillary * 0.38);
        col = mixRgb(col, vein, primaryVein * 0.74);

        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;

        const rVal = clamp(Math.round((0.12 + primaryVein * 0.24 + capillary * 0.08) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = 0.55 - primaryVein * 0.26 - capillary * 0.1 + calciteCloud * 0.06;
      }
    }
  } else if (preset === 'brushed-brass' || preset === 'brushed-steel') {
    const isBrass = preset === 'brushed-brass';
    const base = parseHexRgb(opts.baseColor ?? (isBrass ? '#D9B166' : '#C5CFD9'));
    const dark = parseHexRgb(opts.accentColor ?? (isBrass ? '#A87D36' : '#8D9AA8'));
    const bright = mixRgb(base, [255, 252, 245], 0.28);
    normalStrength = opts.normalStrength ?? 0.95;
    recommended = {
      metalness: 0.95,
      roughness: isBrass ? 0.24 : 0.2,
      normalScale: 0.26,
    };
    // Precompute subtle 1D horizontal sheen profile (strictly periodic across y)
    const rowSheen = new Float32Array(size);
    for (let y = 0; y < size; y++) {
      rowSheen[y] = sample(0, y, 0.01, 18.0, 2.2, 4.8) * 0.5 + 0.5;
    }
    for (let y = 0; y < size; y++) {
      const rs = rowSheen[y];
      for (let x = 0; x < size; x++) {
        // True 4D torus anisotropic brush streaks — 100% seamless along u AND v (fixes old u*3 seam!)
        const streakCoarse = sample(x, y, 0.45, 16.0, 0.4, 1.9);
        const streakFine = sample(x, y, 1.15, 34.0, 7.3, 3.6);
        const microGrain = sample(x, y, 4.0, 4.0, 12.1, 6.2) * 0.06;
        const brush = clamp(0.5 + streakCoarse * 0.26 + streakFine * 0.16 + (rs - 0.5) * 0.18 + microGrain, 0, 1);

        const col =
          brush < 0.5
            ? mixRgb(dark, base, brush * 2)
            : mixRgb(base, bright, (brush - 0.5) * 2 * 0.65);

        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;

        const rVal = clamp(Math.round((0.18 + (1 - brush) * 0.28) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = brush;
      }
    }
  } else if (preset === 'terrazzo') {
    const base = parseHexRgb(opts.baseColor ?? '#EDE7DC');
    const accent = parseHexRgb(opts.accentColor ?? '#C77954');
    const chipColors: Array<[number, number, number]> = [
      accent,
      parseHexRgb('#343B46'),
      parseHexRgb('#8D99AE'),
      parseHexRgb('#D7BA89'),
      parseHexRgb('#5D7366'),
    ];
    normalStrength = opts.normalStrength ?? 0.65;
    recommended = {
      metalness: 0.02,
      roughness: 0.24,
      clearcoat: 0.48,
      clearcoatRoughness: 0.18,
      normalScale: 0.22,
    };
    const coarseGrid = buildTerrazzoGrid(9, seed);
    const fineGrid = buildTerrazzoGrid(19, seed + 311);
    const invSize = 1 / size;

    const evalGridChip = (
      grid: TerrazzoGrid,
      u: number,
      v: number,
      warp: number
    ): { mask: number; colorIdx: number; shade: number } => {
      const N = grid.cells;
      const gxF = u * N;
      const gyF = v * N;
      const baseCellX = Math.floor(gxF);
      const baseCellY = Math.floor(gyF);

      let bestMask = 0;
      let bestColor = 0;
      let bestShade = 0.5;

      for (let oy = -1; oy <= 1; oy++) {
        const cy = (baseCellY + oy + N) % N;
        for (let ox = -1; ox <= 1; ox++) {
          const cx = (baseCellX + ox + N) % N;
          const cIdx = cy * N + cx;
          const radius = grid.chipScale[cIdx];
          if (radius <= 0) continue;

          // Toroidal signed delta in grid cell units
          let dx = gxF - grid.px[cIdx];
          let dy = gyF - grid.py[cIdx];
          if (dx > N * 0.5) dx -= N;
          else if (dx < -N * 0.5) dx += N;
          if (dy > N * 0.5) dy -= N;
          else if (dy < -N * 0.5) dy += N;

          // Rotate & squash into angular polygonal shard (L_inf + L_2 blend -> crisp mineral facets)
          const rc = grid.rotCos[cIdx];
          const rs = grid.rotSin[cIdx];
          const lx = (dx * rc + dy * rs) * grid.aspect[cIdx];
          const ly = (-dx * rs + dy * rc) / grid.aspect[cIdx];
          const ax = Math.abs(lx);
          const ay = Math.abs(ly);
          const polyDist = Math.max(ax, ay) * 0.62 + Math.hypot(lx, ly) * 0.38 + warp * 0.045;
          // Smooth anti-aliased edge transition (zero blocky/polka-dot artifacts)
          const aa = 0.025;
          const m = 1 - smoothstep(radius - aa, radius + aa, polyDist);
          if (m > bestMask) {
            bestMask = m;
            bestColor = grid.colorIdx[cIdx];
            bestShade = clamp(0.45 + (lx - ly) * 0.4, 0.25, 0.85);
          }
        }
      }
      return { mask: bestMask, colorIdx: bestColor, shade: bestShade };
    };

    for (let y = 0; y < size; y++) {
      const v = y * invSize;
      for (let x = 0; x < size; x++) {
        const u = x * invSize;
        const cementGrain = fbm(x, y, 3.2, 3.2, 2, 1.7, 5.3);
        const facetWarp = sample(x, y, 4.5, 4.5, 8.2, 2.9);

        let col = mixRgb(base, [215, 208, 196], clamp(cementGrain * 0.5 + 0.5, 0, 1) * 0.24);
        let rough = 0.34 + cementGrain * 0.06;
        let h = 0.48 + cementGrain * 0.04;

        const fine = evalGridChip(fineGrid, u, v, facetWarp);
        if (fine.mask > 0.001) {
          const fc = mixRgb(chipColors[fine.colorIdx], [255, 255, 255], (fine.shade - 0.5) * 0.18);
          col = mixRgb(col, fc, fine.mask);
          rough = rough * (1 - fine.mask) + 0.16 * fine.mask;
          h = h * (1 - fine.mask) + 0.56 * fine.mask;
        }

        const coarse = evalGridChip(coarseGrid, u, v, facetWarp);
        if (coarse.mask > 0.001) {
          const cc = mixRgb(chipColors[coarse.colorIdx], [255, 255, 255], (coarse.shade - 0.5) * 0.22);
          col = mixRgb(col, cc, coarse.mask);
          rough = rough * (1 - coarse.mask) + 0.14 * coarse.mask;
          h = h * (1 - coarse.mask) + 0.6 * coarse.mask;
        }

        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;

        const rVal = clamp(Math.round(rough * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = h;
      }
    }
  } else if (preset === 'architectural-concrete') {
    const base = parseHexRgb(opts.baseColor ?? '#9CA2AA');
    const dark = parseHexRgb(opts.accentColor ?? '#6D737C');
    const light = mixRgb(base, [232, 235, 238], 0.32);
    normalStrength = opts.normalStrength ?? 1.55;
    recommended = { metalness: 0.02, roughness: 0.82, normalScale: 0.55 };

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // Multi-scale poured concrete: soft formwork mottling + aggregate mineral tooth + gentle air micro-pores
        const mottle = fbm(x, y, 0.9, 0.9, 3, 2.1, 6.4);
        const trowel = sample(x, y, 1.8, 0.7, 9.5, 1.2);
        const aggregate = fbm(x, y, 5.2, 5.2, 2, 4.7, 8.9);
        const poreNoise = sample(x, y, 11.5, 11.5, 3.3, 14.2);
        // Smooth realistic air-void micro-pitting (zero hard binary black spots or fake cross-hairs)
        const microPore = smoothstep(-0.62, -0.84, poreNoise) * 0.28;

        const tonal = clamp(0.5 + mottle * 0.3 + trowel * 0.14 + aggregate * 0.12 - microPore, 0, 1);
        const col =
          tonal < 0.5
            ? mixRgb(dark, base, tonal * 2)
            : mixRgb(base, light, (tonal - 0.5) * 2);

        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;

        const rVal = clamp(Math.round((0.74 + (1 - tonal) * 0.16 + microPore * 0.35) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = clamp(0.54 + aggregate * 0.18 + mottle * 0.1 - microPore * 0.85, 0, 1);
      }
    }
  } else if (preset === 'fluted-ceramic') {
    const base = parseHexRgb(opts.baseColor ?? '#EDEAE3');
    const valley = parseHexRgb(opts.accentColor ?? '#D2CCC1');
    normalStrength = opts.normalStrength ?? 2.3;
    recommended = {
      metalness: 0.02,
      roughness: 0.28,
      clearcoat: 0.85,
      clearcoatRoughness: 0.12,
      normalScale: 0.9,
    };
    // Precompute 1D sinusoidal flute profile (zero Math.sin inside pixel loop)
    const flutes = 16;
    const fluteProfile = new Float32Array(size);
    for (let x = 0; x < size; x++) {
      fluteProfile[x] = Math.sin((x / size) * flutes * Math.PI * 2) * 0.5 + 0.5;
    }
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const flute = fluteProfile[x];
        const glaze = fbm(x, y, 2.0, 2.0, 2, 3.1, 7.2) * 0.045;
        const h = clamp(flute * 0.86 + 0.08 + glaze, 0, 1);
        const col = mixRgb(valley, base, flute * 0.88 + 0.12 + glaze);
        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;
        const rVal = clamp(Math.round((0.18 + (1 - flute) * 0.15) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = h;
      }
    }
  } else if (preset === 'woven-linen') {
    const base = parseHexRgb(opts.baseColor ?? '#DED4C3');
    const warpCol = parseHexRgb(opts.accentColor ?? '#C2B49E');
    normalStrength = opts.normalStrength ?? 1.75;
    recommended = { metalness: 0.0, roughness: 0.88, normalScale: 0.72 };
    const threads = 32;
    const sinTX = new Float32Array(size);
    const sinTY = new Float32Array(size);
    const cellX = new Int32Array(size);
    const cellY = new Int32Array(size);
    for (let i = 0; i < size; i++) {
      const f = (i / size) * threads;
      cellX[i] = Math.floor(f);
      cellY[i] = Math.floor(f);
      const s = Math.sin(f * Math.PI * 2) * 0.5 + 0.5;
      sinTX[i] = s;
      sinTY[i] = s;
    }
    for (let y = 0; y < size; y++) {
      const cy = cellY[y];
      const weft = sinTY[y];
      for (let x = 0; x < size; x++) {
        const warp = sinTX[x];
        const over = (cellX[x] + cy) % 2 === 0;
        const threadH = over ? warp * 0.75 + weft * 0.25 : weft * 0.75 + warp * 0.25;
        const slub = fbm(x, y, 2.2, 2.2, 2, 1.9, 4.1) * 0.1;
        const col = mixRgb(warpCol, base, clamp(threadH + slub, 0, 1));
        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;
        const rVal = clamp(Math.round((0.82 + (1 - threadH) * 0.14) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = clamp(threadH + slub, 0, 1);
      }
    }
  } else {
    // fine-paper
    const base = parseHexRgb(opts.baseColor ?? '#F6F2EA');
    const fiber = parseHexRgb(opts.accentColor ?? '#E4DDD1');
    normalStrength = opts.normalStrength ?? 0.9;
    recommended = { metalness: 0.0, roughness: 0.9, normalScale: 0.34 };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const tooth = fbm(x, y, 6.0, 6.0, 2, 1.5, 8.1);
        const rag = sample(x, y, 2.6, 5.8, 11.2, 2.4) * 0.5;
        const t = clamp(0.5 + tooth * 0.24 + rag * 0.16, 0, 1);
        const col = mixRgb(fiber, base, t);
        const idx = (y * size + x) * 4;
        aData[idx] = Math.round(col[0]);
        aData[idx + 1] = Math.round(col[1]);
        aData[idx + 2] = Math.round(col[2]);
        aData[idx + 3] = 255;
        const rVal = clamp(Math.round((0.86 + (1 - t) * 0.12) * 255), 0, 255);
        rData[idx] = rData[idx + 1] = rData[idx + 2] = rVal;
        rData[idx + 3] = 255;
        heights[y * size + x] = t;
      }
    }
  }

  const normalData = buildNormalData(heights, size, normalStrength);
  const albedoMap = configureDataTexture(aData, size, repeat, true, tracker);
  const roughnessMap = configureDataTexture(rData, size, repeat, false, tracker);
  const normalMap = configureDataTexture(normalData, size, repeat, false, tracker);

  return {
    size,
    map: albedoMap,
    albedoMap,
    roughnessMap,
    normalMap,
    recommended,
  };
}

/**
 * Convenience helper: returns a calibrated `THREE.MeshPhysicalMaterial` wired with
 * a freshly generated seamless 4D PBR texture set and tracked in `tracker`.
 */
export function createPbrMaterial(
  preset: PbrMaterialPreset,
  opts: PbrTextureSetOptions = {},
  tracker?: ThreeResourceTracker
): THREE.MeshPhysicalMaterial {
  const set = createPbrTextureSet(preset, opts, tracker);
  const mat = new THREE.MeshPhysicalMaterial({
    map: set.albedoMap,
    roughnessMap: set.roughnessMap,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(set.recommended.normalScale, set.recommended.normalScale),
    metalness: set.recommended.metalness,
    roughness: set.recommended.roughness,
    clearcoat: set.recommended.clearcoat ?? 0,
    clearcoatRoughness: set.recommended.clearcoatRoughness ?? 0.2,
    envMapIntensity: 1.5,
  });
  tracker?.track(mat);
  return mat;
}

export const textures = {
  createPbrTextureSet,
  createPbrMaterial,
};

export const texturesSdk = textures;
