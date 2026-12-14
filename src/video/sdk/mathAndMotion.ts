import type { ThreeActTiming, VideoFrameInfo, VideoSdkLoopMode } from './types';

export const TWO_PI = Math.PI * 2;

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Deterministic linear congruential PRNG (zero Math.random nondeterminism). */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Deterministic 2D integer hash in [0, 1). */
export function hash2D(ix: number, iz: number): number {
  let h = ((Math.imul(ix, 374761393)) ^ Math.imul(iz, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Deterministic smooth 2D value noise in [-1, 1] (zero external noise dependencies). */
export function noise2D(x: number, y: number, seed = 1337): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const sx = (seed * 17) | 0;
  const sy = (seed * 31) | 0;
  const n00 = hash2D(xi + sx, yi + sy) * 2 - 1;
  const n10 = hash2D(xi + 1 + sx, yi + sy) * 2 - 1;
  const n01 = hash2D(xi + sx, yi + 1 + sy) * 2 - 1;
  const n11 = hash2D(xi + 1 + sx, yi + 1 + sy) * 2 - 1;
  return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v);
}

/** Smooth tileable periodic 2D noise on a [0, period) × [0, period) torus so procedural textures tile seamlessly. */
export function tileableNoise2D(
  x: number,
  y: number,
  periodX = 16,
  periodY = 16,
  seed = 1337
): number {
  const px = Math.max(2, Math.round(periodX));
  const py = Math.max(2, Math.round(periodY));
  const wx = ((x % px) + px) % px;
  const wy = ((y % py) + py) % py;
  const xi = Math.floor(wx);
  const yi = Math.floor(wy);
  const xf = wx - xi;
  const yf = wy - yi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
  const sx = (seed * 17) | 0;
  const sy = (seed * 31) | 0;
  const x0 = xi % px;
  const x1 = (xi + 1) % px;
  const y0 = yi % py;
  const y1 = (yi + 1) % py;
  const n00 = hash2D(x0 + sx, y0 + sy) * 2 - 1;
  const n10 = hash2D(x1 + sx, y0 + sy) * 2 - 1;
  const n01 = hash2D(x0 + sx, y1 + sy) * 2 - 1;
  const n11 = hash2D(x1 + sx, y1 + sy) * 2 - 1;
  return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v);
}

/**
 * After Effects-style staggered element timeline helper in [0, 1].
 * Returns eased normalized progress for element `index` starting at `index * delaySec` over `durationSec`.
 */
export function stagger(
  timeSec: number,
  index: number,
  delaySec: number,
  durationSec: number,
  easeFn: (t: number) => number = (t) => 1 - Math.pow(1 - clamp01(t), 3)
): number {
  const dur = Math.max(0.01, durationSec);
  const start = Math.max(0, index * Math.max(0, delaySec));
  const localT = clamp01((timeSec - start) / dur);
  return easeFn(localT);
}

/**
 * Analytical damped harmonic spring step curve in [0, ~1.x -> 1] (normalized t in [0, 1]).
 * f(0) === 0 and f(1) settles cleanly to 1.0 without frame-to-frame state drift.
 */
export function spring(
  t: number,
  opts: { stiffness?: number; damping?: number; mass?: number } = {}
): number {
  const x = clamp01(t);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const stiffness = Math.max(10, opts.stiffness ?? 180);
  const damping = Math.max(1, opts.damping ?? 18);
  const mass = Math.max(0.1, opts.mass ?? 1);
  const omega0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  // Scale time so response completes cleanly inside normalized [0, 1]
  const tau = x * 1.15;

  let val: number;
  if (zeta < 1) {
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
    val =
      1 -
      Math.exp(-zeta * omega0 * tau) *
        (Math.cos(omegaD * tau) + ((zeta * omega0) / omegaD) * Math.sin(omegaD * tau));
  } else {
    val = 1 - Math.exp(-omega0 * tau) * (1 + omega0 * tau);
  }
  // Smooth end-blend over final 8% so f(1) === 1.0 exact
  const tailBlend = smoothstep(0.9, 1.0, x);
  return lerp(val, 1, tailBlend);
}

/** Multi-octave deterministic Fractal Brownian Motion (fBM) in roughly [-1, 1]. */
export function fbm2D(x: number, y: number, octaves = 4, seed = 1337): number {
  const count = Math.max(1, Math.min(8, Math.round(octaves)));
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < count; i++) {
    sum += amp * noise2D(x * freq, y * freq, seed + i * 97);
    norm += amp;
    amp *= 0.5;
    freq *= 2.02;
  }
  return norm > 0 ? sum / norm : 0;
}

/**
 * Periodic 2D noise sampled along a closed circle of radius `radius` as `phase` advances 0..2*PI.
 * Guarantees exact seamless loop continuity f(0) === f(2*PI).
 */
export function periodicNoise2D(phase: number, yOffset = 0, radius = 1.5, seed = 1337): number {
  const nx = Math.cos(phase) * radius;
  const ny = Math.sin(phase) * radius + yOffset;
  return fbm2D(nx, ny, 3, seed);
}

// =========================================================================
// Studio Easing Curves (all guarantee f(0) = 0, f(1) = 1)
// =========================================================================

export const easing = {
  linear: (t: number): number => clamp01(t),
  easeInOutSine: (t: number): number => -(Math.cos(Math.PI * clamp01(t)) - 1) / 2,
  easeOutCubic: (t: number): number => 1 - Math.pow(1 - clamp01(t), 3),
  easeInCubic: (t: number): number => {
    const x = clamp01(t);
    return x * x * x;
  },
  easeInOutCubic: (t: number): number => {
    const x = clamp01(t);
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  },
  easeOutQuart: (t: number): number => 1 - Math.pow(1 - clamp01(t), 4),
  easeInOutQuart: (t: number): number => {
    const x = clamp01(t);
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  },
  easeOutQuint: (t: number): number => 1 - Math.pow(1 - clamp01(t), 5),
  easeOutExpo: (t: number): number => {
    const x = clamp01(t);
    return x >= 1 ? 1 : 1 - Math.pow(2, -10 * x);
  },
  easeInBack: (t: number, overshoot = 1.45): number => {
    const x = clamp01(t);
    const c3 = overshoot + 1;
    return c3 * x * x * x - overshoot * x * x;
  },
  easeOutBack: (t: number, overshoot = 1.45): number => {
    const x = clamp01(t);
    const c3 = overshoot + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + overshoot * Math.pow(x - 1, 2);
  },
  easeInOutBack: (t: number, overshoot = 1.45): number => {
    const x = clamp01(t);
    const c2 = overshoot * 1.525;
    return x < 0.5
      ? (Math.pow(2 * x, 2) * ((c2 + 1) * 2 * x - c2)) / 2
      : (Math.pow(2 * x - 2, 2) * ((c2 + 1) * (x * 2 - 2) + c2) + 2) / 2;
  },
};

// =========================================================================
// Strict Periodic Loop Math Helpers (guarantee f(0) === f(1) with C∞ smoothness)
// =========================================================================

export const loopMath = {
  /** Exact periodic angle in radians; integer cycles guarantee zero seam jump. */
  angle: (t: number, cycles = 1, phaseOffsetRad = 0): number => {
    const intCycles = Math.round(cycles);
    return t * TWO_PI * intCycles + phaseOffsetRad;
  },

  /** Periodic sine oscillation centered at 0 with exact integer cycles. */
  sin: (t: number, cycles = 1, amplitude = 1, phaseOffsetRad = 0): number =>
    Math.sin(loopMath.angle(t, cycles, phaseOffsetRad)) * amplitude,

  /** Periodic cosine oscillation centered at 0 with exact integer cycles. */
  cos: (t: number, cycles = 1, amplitude = 1, phaseOffsetRad = 0): number =>
    Math.cos(loopMath.angle(t, cycles, phaseOffsetRad)) * amplitude,

  /** Smooth periodic wave in [min, max]. */
  wave: (t: number, min = 0, max = 1, cycles = 1, phaseOffsetRad = 0): number => {
    const u = 0.5 - 0.5 * Math.cos(loopMath.angle(t, cycles, phaseOffsetRad));
    return lerp(min, max, u);
  },

  /** Smooth C2 ping-pong pulse (0 -> 1 -> 0) over one full loop. */
  pingPong: (t: number, cycles = 1): number => {
    const u = 0.5 - 0.5 * Math.cos(loopMath.angle(t, cycles, 0));
    return u;
  },

  /** Closed 3D Lissajous figure for organic seamless camera/particle orbits. */
  lissajous3D: (
    t: number,
    radii: [number, number, number],
    cycles: [number, number, number] = [1, 1, 2],
    offsets: [number, number, number] = [0, Math.PI * 0.5, Math.PI * 0.25]
  ): [number, number, number] => [
    Math.sin(loopMath.angle(t, cycles[0], offsets[0])) * radii[0],
    Math.cos(loopMath.angle(t, cycles[1], offsets[1])) * radii[1],
    Math.sin(loopMath.angle(t, cycles[2], offsets[2])) * radii[2],
  ],
};

// =========================================================================
// 3-Act Timing Engine (Intro -> Alive Hold -> Optional Outro)
// Increasing total duration expands the Hold instead of stretching Intro/Outro!
// =========================================================================

export function computeThreeAct(
  timeSec: number,
  durationSec: number,
  introSec: number,
  outroSec: number
): ThreeActTiming {
  const safeDuration = Math.max(0.1, durationSec);
  const clampedIntro = clamp(introSec, 0, safeDuration * 0.85);
  const clampedOutro = clamp(outroSec, 0, Math.max(0, safeDuration - clampedIntro));
  const holdDurationSec = Math.max(0, safeDuration - clampedIntro - clampedOutro);
  const outroStartSec = clampedIntro + holdDurationSec;
  const tSec = clamp(timeSec, 0, safeDuration);

  const intro = clampedIntro <= 0 ? 1 : clamp01(tSec / clampedIntro);
  const outro =
    clampedOutro <= 0 || tSec <= outroStartSec
      ? 0
      : clamp01((tSec - outroStartSec) / clampedOutro);

  let hold = 0;
  let holdElapsedSec = 0;
  if (tSec >= clampedIntro) {
    if (holdDurationSec <= 0) {
      hold = 1;
      holdElapsedSec = 0;
    } else if (tSec >= outroStartSec) {
      hold = 1;
      holdElapsedSec = holdDurationSec;
    } else {
      holdElapsedSec = tSec - clampedIntro;
      hold = clamp01(holdElapsedSec / holdDurationSec);
    }
  }

  const act: ThreeActTiming['act'] =
    clampedIntro > 0 && tSec < clampedIntro
      ? 'intro'
      : clampedOutro > 0 && tSec > outroStartSec
        ? 'outro'
        : 'hold';

  const envelope = easing.easeOutCubic(intro) * (1 - easing.easeInOutCubic(outro));

  return {
    intro,
    hold,
    outro,
    envelope,
    holdElapsedSec,
    act,
    holdDurationSec,
  };
}

/** Compute deterministic VideoFrameInfo from exact frameIndex and session timing. */
export function buildFrameInfo(params: {
  frameIndex: number;
  totalFrames: number;
  fps: number;
  durationSec: number;
  loopMode: VideoSdkLoopMode;
  introSec: number;
  outroSec: number;
}): VideoFrameInfo {
  const totalFrames = Math.max(1, Math.round(params.totalFrames));
  const fps = Math.max(1, params.fps);
  const frameIndex = clamp(Math.round(params.frameIndex), 0, totalFrames);
  const t =
    params.loopMode === 'seamless'
      ? frameIndex / totalFrames
      : totalFrames <= 1
        ? 0
        : clamp01(frameIndex / (totalFrames - 1));
  const timeSec = frameIndex / fps;
  const phase = TWO_PI * (frameIndex / totalFrames);
  const threeAct = computeThreeAct(timeSec, params.durationSec, params.introSec, params.outroSec);

  return {
    frameIndex,
    totalFrames,
    fps,
    durationSec: params.durationSec,
    t,
    phase,
    timeSec,
    threeAct,
  };
}

// =========================================================================
// OKLab Perceptual Color Helpers (for smooth banding-free commercial ramps)
// =========================================================================

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const clamped = clamp01(c);
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgb(lr), linearToSrgb(lg), linearToSrgb(lb)];
}

export const color = {
  hexToRgb,
  rgbToHex,
  rgbToOklab,
  oklabToRgb,
  /** Perceptually smooth interpolation between two hex colors in OKLab space. */
  oklabLerp(hexA: string, hexB: string, t: number): string {
    const u = clamp01(t);
    const labA = rgbToOklab(...hexToRgb(hexA));
    const labB = rgbToOklab(...hexToRgb(hexB));
    const rgb = oklabToRgb(
      lerp(labA[0], labB[0], u),
      lerp(labA[1], labB[1], u),
      lerp(labA[2], labB[2], u)
    );
    return rgbToHex(rgb[0], rgb[1], rgb[2]);
  },
  /** Generate an N-step perceptual OKLab gradient ramp. */
  oklabRamp(hexStops: string[], steps = 5): string[] {
    if (hexStops.length === 0) return ['#000000'];
    if (hexStops.length === 1 || steps <= 1) return [hexStops[0]];
    const out: string[] = [];
    for (let i = 0; i < steps; i++) {
      const u = i / (steps - 1);
      const segPos = u * (hexStops.length - 1);
      const idx = Math.min(hexStops.length - 2, Math.floor(segPos));
      const frac = segPos - idx;
      out.push(color.oklabLerp(hexStops[idx], hexStops[idx + 1], frac));
    }
    return out;
  },
};
