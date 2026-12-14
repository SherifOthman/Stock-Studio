import { createNoise2D, createNoise3D, createNoise4D } from 'simplex-noise';
import * as THREE from 'three';
import { clamp, clamp01, lerp, seededRandom } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';
import type { ThreeResourceTracker } from './threeHelpers';

export interface SeededSimplexNoise {
  noise2D: (x: number, y: number) => number;
  noise3D: (x: number, y: number, z: number) => number;
  noise4D: (x: number, y: number, z: number, w: number) => number;
  /** Seamless periodic 3D noise looping cleanly as `phase` runs from `0` to `2*PI`. */
  periodicNoise3D: (x: number, y: number, phase: number, loopRadius?: number) => number;
}

/**
 * Creates a strictly deterministic seeded 2D/3D/4D Simplex noise suite via `simplex-noise`.
 */
export function createSimplexNoise(seed = 1337): SeededSimplexNoise {
  const rng2 = seededRandom(seed + 11);
  const rng3 = seededRandom(seed + 37);
  const rng4 = seededRandom(seed + 73);
  const noise2D = createNoise2D(rng2);
  const noise3D = createNoise3D(rng3);
  const noise4D = createNoise4D(rng4);
  return {
    noise2D,
    noise3D,
    noise4D,
    periodicNoise3D: (x: number, y: number, phase: number, loopRadius = 1.0) =>
      noise4D(x, y, Math.cos(phase) * loopRadius, Math.sin(phase) * loopRadius),
  };
}

export interface ReactionDiffusionOptions {
  /** Grid size clamped <= PERF_LIMITS.MAX_RD_GRID (default 128 for fast bake + smooth GPU upscale). */
  gridSize?: number;
  /** Number of Gray-Scott diffusion steps (default 1600, clamped <= 4000). */
  iterations?: number;
  /** Feed rate F (coral ~0.0545, mitosis ~0.0367, labyrinth ~0.029). */
  feed?: number;
  /** Kill rate k (coral ~0.062, mitosis ~0.0649, labyrinth ~0.057). */
  kill?: number;
  seed?: number;
  seedClusters?: number;
  colorA?: THREE.ColorRepresentation;
  colorB?: THREE.ColorRepresentation;
  colorC?: THREE.ColorRepresentation;
  repeat?: [number, number];
}

export interface ReactionDiffusionResult {
  gridSize: number;
  /** Normalized final chemical B concentration in [0..1] (length = gridSize * gridSize). */
  field: Float32Array;
  albedoMap: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  heightMap: THREE.DataTexture;
  dispose: () => void;
}

/**
 * Deterministically pre-bakes a tileable Gray-Scott Reaction-Diffusion (Turing coral/cellular)
 * simulation on a fast grid (`<= PERF_LIMITS.MAX_RD_GRID`) and outputs smoothly upscaled
 * Three.js DataTextures (albedo, normal, height). Runs once in `createScene()` with zero per-frame cost.
 */
export function bakeReactionDiffusion(
  opts: ReactionDiffusionOptions = {},
  tracker?: ThreeResourceTracker
): ReactionDiffusionResult {
  const size = clamp(Math.round(opts.gridSize ?? 128), 32, PERF_LIMITS.MAX_RD_GRID);
  const iterations = clamp(Math.round(opts.iterations ?? 1400), 100, 4000);
  const feed = opts.feed ?? 0.0545;
  const kill = opts.kill ?? 0.062;
  const dA = 1.0;
  const dB = 0.5;
  const dt = 1.0;

  const total = size * size;
  let a0 = new Float32Array(total).fill(1);
  let b0 = new Float32Array(total).fill(0);
  let a1 = new Float32Array(total);
  let b1 = new Float32Array(total);

  const rand = seededRandom(opts.seed ?? 9091);
  const clusters = clamp(Math.round(opts.seedClusters ?? 18), 3, 64);
  const patchRadius = Math.max(2, Math.floor(size * 0.035));
  for (let c = 0; c < clusters; c++) {
    const cx = Math.floor(rand() * size);
    const cy = Math.floor(rand() * size);
    for (let dy = -patchRadius; dy <= patchRadius; dy++) {
      for (let dx = -patchRadius; dx <= patchRadius; dx++) {
        if (dx * dx + dy * dy <= patchRadius * patchRadius) {
          const px = (cx + dx + size) % size;
          const py = (cy + dy + size) % size;
          const idx = py * size + px;
          a0[idx] = 0.5;
          b0[idx] = 0.25 + rand() * 0.15;
        }
      }
    }
  }

  for (let iter = 0; iter < iterations; iter++) {
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const row = y * size;
      const rowM = ym * size;
      const rowP = yp * size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const idx = row + x;
        const a = a0[idx];
        const b = b0[idx];

        const lapA =
          a0[row + xm] * 0.2 +
          a0[row + xp] * 0.2 +
          a0[rowM + x] * 0.2 +
          a0[rowP + x] * 0.2 +
          a0[rowM + xm] * 0.05 +
          a0[rowM + xp] * 0.05 +
          a0[rowP + xm] * 0.05 +
          a0[rowP + xp] * 0.05 -
          a;

        const lapB =
          b0[row + xm] * 0.2 +
          b0[row + xp] * 0.2 +
          b0[rowM + x] * 0.2 +
          b0[rowP + x] * 0.2 +
          b0[rowM + xm] * 0.05 +
          b0[rowM + xp] * 0.05 +
          b0[rowP + xm] * 0.05 +
          b0[rowP + xp] * 0.05 -
          b;

        const abb = a * b * b;
        a1[idx] = clamp01(a + (dA * lapA - abb + feed * (1 - a)) * dt);
        b1[idx] = clamp01(b + (dB * lapB + abb - (kill + feed) * b) * dt);
      }
    }
    const tmpA = a0;
    a0 = a1;
    a1 = tmpA;
    const tmpB = b0;
    b0 = b1;
    b1 = tmpB;
  }

  // Normalize B concentration cleanly into [0..1]
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < total; i++) {
    if (b0[i] < minV) minV = b0[i];
    if (b0[i] > maxV) maxV = b0[i];
  }
  const span = Math.max(1e-4, maxV - minV);
  const field = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    field[i] = clamp01((b0[i] - minV) / span);
  }

  const colA = new THREE.Color(opts.colorA ?? 0x161b26);
  const colB = new THREE.Color(opts.colorB ?? 0x2dd4bf);
  const colC = new THREE.Color(opts.colorC ?? 0xf8fafc);

  const albedoBytes = new Uint8Array(total * 4);
  const heightBytes = new Uint8Array(total * 4);
  const normalBytes = new Uint8Array(total * 4);

  for (let i = 0; i < total; i++) {
    const v = field[i];
    const p4 = i * 4;
    const c =
      v < 0.5
        ? colA.clone().lerp(colB, v * 2)
        : colB.clone().lerp(colC, (v - 0.5) * 2);
    albedoBytes[p4] = Math.round(clamp01(c.r) * 255);
    albedoBytes[p4 + 1] = Math.round(clamp01(c.g) * 255);
    albedoBytes[p4 + 2] = Math.round(clamp01(c.b) * 255);
    albedoBytes[p4 + 3] = 255;

    const hByte = Math.round(v * 255);
    heightBytes[p4] = hByte;
    heightBytes[p4 + 1] = hByte;
    heightBytes[p4 + 2] = hByte;
    heightBytes[p4 + 3] = 255;
  }

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (field[y * size + xm] - field[y * size + xp]) * 3.0;
      const dy = (field[ym * size + x] - field[yp * size + x]) * 3.0;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const p4 = (y * size + x) * 4;
      normalBytes[p4] = Math.round(clamp01(dx * inv * 0.5 + 0.5) * 255);
      normalBytes[p4 + 1] = Math.round(clamp01(dy * inv * 0.5 + 0.5) * 255);
      normalBytes[p4 + 2] = Math.round(clamp01(inv * 0.5 + 0.5) * 255);
      normalBytes[p4 + 3] = 255;
    }
  }

  const repeat: [number, number] = opts.repeat ?? [1, 1];
  const makeTex = (bytes: Uint8Array, isSrgb: boolean) => {
    const tex = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat[0], repeat[1]);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.colorSpace = isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tracker ? tracker.track(tex) : tex;
  };

  const albedoMap = makeTex(albedoBytes, true);
  const normalMap = makeTex(normalBytes, false);
  const heightMap = makeTex(heightBytes, false);

  return {
    gridSize: size,
    field,
    albedoMap,
    normalMap,
    heightMap,
    dispose: () => {
      albedoMap.dispose();
      normalMap.dispose();
      heightMap.dispose();
    },
  };
}

/**
 * Generates deterministic divergence-free 3D curl-noise streamlines via seeded Simplex noise.
 */
export function generateCurlFlowPaths(opts: {
  count?: number;
  steps?: number;
  stepSize?: number;
  noiseScale?: number;
  spread?: number;
  seed?: number;
} = {}): THREE.Vector3[][] {
  const count = clamp(Math.round(opts.count ?? 28), 1, 120);
  const steps = clamp(Math.round(opts.steps ?? 48), 4, 160);
  const stepSize = opts.stepSize ?? 0.14;
  const noiseScale = opts.noiseScale ?? 0.35;
  const spread = opts.spread ?? 2.8;
  const seed = opts.seed ?? 3031;

  const simplex = createSimplexNoise(seed);
  const rand = seededRandom(seed + 101);
  const eps = 0.01;

  const samplePotential = (x: number, y: number, z: number): [number, number, number] => [
    simplex.noise3D(x * noiseScale, y * noiseScale, z * noiseScale),
    simplex.noise3D(x * noiseScale + 31.4, y * noiseScale + 17.2, z * noiseScale + 11.8),
    simplex.noise3D(x * noiseScale - 19.7, y * noiseScale + 43.1, z * noiseScale - 27.3),
  ];

  const curlAt = (x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 => {
    const [, py1, pz1] = samplePotential(x, y + eps, z);
    const [, py0, pz0] = samplePotential(x, y - eps, z);
    const [px1, , pz2] = samplePotential(x, y, z + eps);
    const [px0, , pz3] = samplePotential(x, y, z - eps);
    const [, py2, pz4] = samplePotential(x + eps, y, z);
    const [, py3, pz5] = samplePotential(x - eps, y, z);
    const inv2e = 0.5 / eps;
    const cx = (pz1 - pz0) * inv2e - (py1 - py0) * 0 + (py0 - py1) * 0;
    void cx;
    const dPzDy = (pz1 - pz0) * inv2e;
    const dPyDz = (samplePotential(x, y, z + eps)[1] - samplePotential(x, y, z - eps)[1]) * inv2e;
    const dPxDz = (px1 - px0) * inv2e;
    const dPzDx = (pz4 - pz5) * inv2e;
    const dPyDx = (py2 - py3) * inv2e;
    const dPxDy = (samplePotential(x, y + eps, z)[0] - samplePotential(x, y - eps, z)[0]) * inv2e;
    void pz2;
    void pz3;
    return out.set(dPzDy - dPyDz, dPxDz - dPzDx, dPyDx - dPxDy).normalize();
  };

  const paths: THREE.Vector3[][] = [];
  const vel = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const pts: THREE.Vector3[] = [];
    const cur = new THREE.Vector3(
      (rand() - 0.5) * spread * 2,
      (rand() - 0.5) * spread * 1.4,
      (rand() - 0.5) * spread * 1.4
    );
    pts.push(cur.clone());
    for (let s = 0; s < steps; s++) {
      curlAt(cur.x, cur.y, cur.z, vel);
      cur.addScaledVector(vel, stepSize);
      pts.push(cur.clone());
    }
    paths.push(pts);
  }
  return paths;
}

export interface LSystemSegment {
  start: THREE.Vector3;
  end: THREE.Vector3;
  depth: number;
  radius: number;
}

export interface LSystemResult {
  segments: LSystemSegment[];
  toGroup: (material: THREE.Material, tracker?: ThreeResourceTracker) => THREE.Group;
}

/**
 * Deterministic 3D L-System generator for botanical stems, corals, and architectural lattices.
 */
export function generateLSystem(opts: {
  axiom?: string;
  rules?: Record<string, string>;
  iterations?: number;
  angleDeg?: number;
  stepLength?: number;
  lengthDecay?: number;
  baseRadius?: number;
  seed?: number;
  jitterDeg?: number;
} = {}): LSystemResult {
  const axiom = opts.axiom ?? 'F';
  const rules = opts.rules ?? { F: 'F[+F&F][-F^F][/F]' };
  const iterations = clamp(Math.round(opts.iterations ?? 3), 1, 5);
  const angleRad = ((opts.angleDeg ?? 26) * Math.PI) / 180;
  const jitterRad = ((opts.jitterDeg ?? 4) * Math.PI) / 180;
  const baseStep = opts.stepLength ?? 0.65;
  const decay = clamp(opts.lengthDecay ?? 0.74, 0.45, 0.95);
  const baseRadius = opts.baseRadius ?? 0.055;
  const rand = seededRandom(opts.seed ?? 5150);

  let sentence = axiom;
  for (let i = 0; i < iterations; i++) {
    let next = '';
    for (let k = 0; k < sentence.length; k++) {
      const ch = sentence[k];
      next += rules[ch] ?? ch;
      if (next.length > 24_000) break;
    }
    sentence = next;
  }

  const segments: LSystemSegment[] = [];
  const pos = new THREE.Vector3(0, 0, 0);
  const quat = new THREE.Quaternion();
  const stack: Array<{ pos: THREE.Vector3; quat: THREE.Quaternion; depth: number }> = [];
  let depth = 0;

  const axisX = new THREE.Vector3(1, 0, 0);
  const axisY = new THREE.Vector3(0, 1, 0);
  const axisZ = new THREE.Vector3(0, 0, 1);
  const qStep = new THREE.Quaternion();
  const upDir = new THREE.Vector3();

  const turn = (axis: THREE.Vector3, sign: number) => {
    const a = sign * (angleRad + (rand() - 0.5) * 2 * jitterRad);
    qStep.setFromAxisAngle(axis, a);
    quat.multiply(qStep);
  };

  for (let i = 0; i < sentence.length; i++) {
    if (segments.length >= PERF_LIMITS.MAX_LSYSTEM_SEGMENTS) break;
    const ch = sentence[i];
    if (ch === 'F') {
      const len = baseStep * Math.pow(decay, depth);
      const start = pos.clone();
      upDir.set(0, len, 0).applyQuaternion(quat);
      pos.add(upDir);
      segments.push({
        start,
        end: pos.clone(),
        depth,
        radius: Math.max(0.006, baseRadius * Math.pow(0.76, depth)),
      });
    } else if (ch === '+') {
      turn(axisZ, 1);
    } else if (ch === '-') {
      turn(axisZ, -1);
    } else if (ch === '&') {
      turn(axisX, 1);
    } else if (ch === '^') {
      turn(axisX, -1);
    } else if (ch === '/') {
      turn(axisY, 1);
    } else if (ch === '\\') {
      turn(axisY, -1);
    } else if (ch === '[') {
      stack.push({ pos: pos.clone(), quat: quat.clone(), depth });
      depth++;
    } else if (ch === ']') {
      const popped = stack.pop();
      if (popped) {
        pos.copy(popped.pos);
        quat.copy(popped.quat);
        depth = popped.depth;
      }
    }
  }

  const toGroup = (material: THREE.Material, tracker?: ThreeResourceTracker): THREE.Group => {
    const group = new THREE.Group();
    const unitCyl = new THREE.CylinderGeometry(0.75, 1.0, 1, 8, 1);
    unitCyl.translate(0, 0.5, 0);
    if (tracker) tracker.track(unitCyl);

    const inst = new THREE.InstancedMesh(unitCyl, material, Math.max(1, segments.length));
    const dummy = new THREE.Object3D();
    const dir = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      dir.subVectors(seg.end, seg.start);
      const len = Math.max(1e-4, dir.length());
      dummy.position.copy(seg.start);
      dummy.quaternion.setFromUnitVectors(up, dir.clone().divideScalar(len));
      dummy.scale.set(seg.radius, len, seg.radius);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    return tracker ? tracker.track(group) : group;
  };

  return { segments, toGroup };
}

export interface HarmonicMembraneHandle {
  mesh: THREE.Mesh;
  /** Deterministic O(1) periodic vertex wave evaluation for seamless loops (`phase` in 0..2*PI). */
  update: (phase: number) => void;
}

/**
 * Creates a closed-form harmonic silk/cloth wave membrane whose surface displacement is
 * 100% periodic over `phase ∈ [0, 2π]` (guaranteed seamless loop + fast per-frame update).
 */
export function createHarmonicMembrane(
  opts: {
    width?: number;
    depth?: number;
    segX?: number;
    segZ?: number;
    amplitude?: number;
    freqX?: number;
    freqZ?: number;
    cycles?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): HarmonicMembraneHandle {
  const width = opts.width ?? 8;
  const depth = opts.depth ?? 5;
  const segX = clamp(Math.round(opts.segX ?? 72), 8, 160);
  const segZ = clamp(Math.round(opts.segZ ?? 48), 8, 160);
  const amplitude = opts.amplitude ?? 0.55;
  const freqX = opts.freqX ?? 1.25;
  const freqZ = opts.freqZ ?? 1.05;
  const cycles = Math.max(1, Math.round(opts.cycles ?? 1));

  const geo = new THREE.PlaneGeometry(width, depth, segX, segZ);
  geo.rotateX(-Math.PI / 2);
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const baseX = new Float32Array(posAttr.count);
  const baseZ = new Float32Array(posAttr.count);
  for (let i = 0; i < posAttr.count; i++) {
    baseX[i] = posAttr.getX(i);
    baseZ[i] = posAttr.getZ(i);
  }

  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({
      color: 0xe2e8f0,
      roughness: 0.28,
      metalness: 0.12,
      sheen: 0.65,
      sheenRoughness: 0.4,
      side: THREE.DoubleSide,
    });

  if (tracker) {
    tracker.track(geo);
    if (!opts.material) tracker.track(mat);
  }

  const mesh = new THREE.Mesh(geo, mat);
  if (tracker) tracker.track(mesh);

  const update = (phase: number) => {
    const p1 = phase * cycles;
    const p2 = phase * cycles * 2;
    for (let i = 0; i < posAttr.count; i++) {
      const x = baseX[i];
      const z = baseZ[i];
      const waveA = Math.sin(x * freqX + p1) * Math.cos(z * freqZ - p1);
      const waveB = Math.sin((x * 0.7 - z * 0.9) * freqX + p2) * 0.42;
      const edgeFade = lerp(0.85, 1.0, 1 - Math.min(1, Math.abs(x / (width * 0.5)) * 0.35));
      posAttr.setY(i, (waveA + waveB) * amplitude * edgeFade);
    }
    posAttr.needsUpdate = true;
    geo.computeVertexNormals();
  };

  update(0);
  return { mesh, update };
}

export const bio = {
  createSimplexNoise,
  bakeReactionDiffusion,
  generateCurlFlowPaths,
  generateLSystem,
  createHarmonicMembrane,
};
