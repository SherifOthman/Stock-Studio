import {
  DEFAULT_LAYER_MOTION,
  EasingType,
  EvaluatedMotionDelta,
  LayerMotionConfig,
  LayerTransform,
  MotionKeyframe,
} from '../types';

const IDENTITY_DELTA: EvaluatedMotionDelta = {
  dx: 0,
  dy: 0,
  scaleMult: 1,
  dRotation: 0,
  opacityMult: 1,
};

export function applyEasing(t: number, easing: EasingType): number {
  const clamped = Math.max(0, Math.min(1, t));
  switch (easing) {
    case 'linear':
      return clamped;
    case 'ease-out':
      return 1 - Math.pow(1 - clamped, 3);
    case 'ease-in-out':
      return clamped < 0.5
        ? 4 * clamped * clamped * clamped
        : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
    case 'sine':
    default:
      return (1 - Math.cos(Math.PI * clamped)) / 2;
  }
}

function interpolateKeyframes(
  keyframes: MotionKeyframe[],
  t: number,
  easing: EasingType,
  seamlessLoop: boolean
): EvaluatedMotionDelta {
  if (keyframes.length === 0) return IDENTITY_DELTA;
  const sorted = [...keyframes].sort((a, b) => a.t - b.t);
  if (sorted.length === 1) {
    const kf = sorted[0];
    return {
      dx: kf.x ?? 0,
      dy: kf.y ?? 0,
      scaleMult: kf.scale ?? 1,
      dRotation: kf.rotation ?? 0,
      opacityMult: kf.opacity ?? 1,
    };
  }

  let prev = sorted[0];
  let next = sorted[sorted.length - 1];

  if (t <= sorted[0].t) {
    if (seamlessLoop && sorted[sorted.length - 1].t < 1) {
      prev = sorted[sorted.length - 1];
      next = sorted[0];
      const span = 1 - prev.t + next.t;
      const localT = span > 0 ? (t + (1 - prev.t)) / span : 0;
      const eased = applyEasing(localT, easing);
      return lerpKeyframes(prev, next, eased);
    }
    return lerpKeyframes(sorted[0], sorted[0], 0);
  }

  if (t >= sorted[sorted.length - 1].t) {
    if (seamlessLoop && sorted[sorted.length - 1].t < 1) {
      prev = sorted[sorted.length - 1];
      next = sorted[0];
      const span = 1 - prev.t + next.t;
      const localT = span > 0 ? (t - prev.t) / span : 0;
      const eased = applyEasing(localT, easing);
      return lerpKeyframes(prev, next, eased);
    }
    return lerpKeyframes(next, next, 1);
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    if (t >= sorted[i].t && t <= sorted[i + 1].t) {
      prev = sorted[i];
      next = sorted[i + 1];
      break;
    }
  }

  const span = next.t - prev.t;
  const localT = span > 0 ? (t - prev.t) / span : 0;
  const eased = applyEasing(localT, easing);
  return lerpKeyframes(prev, next, eased);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpKeyframes(a: MotionKeyframe, b: MotionKeyframe, t: number): EvaluatedMotionDelta {
  return {
    dx: lerp(a.x ?? 0, b.x ?? 0, t),
    dy: lerp(a.y ?? 0, b.y ?? 0, t),
    scaleMult: lerp(a.scale ?? 1, b.scale ?? 1, t),
    dRotation: lerp(a.rotation ?? 0, b.rotation ?? 0, t),
    opacityMult: lerp(a.opacity ?? 1, b.opacity ?? 1, t),
  };
}

/**
 * Deterministic t ∈ [0, 1] motion evaluator.
 * Guarantees mathematically exact seamless looping when `seamlessLoop === true`
 * by constraining wave frequencies to integer cycles per loop duration.
 */
export function evaluateLayerMotion(
  config: LayerMotionConfig | undefined,
  rawT: number,
  seamlessLoop: boolean,
  artboardReferenceSize = 2250
): EvaluatedMotionDelta {
  if (!config || !config.enabled || (config.preset === 'none' && !config.customKeyframes?.length)) {
    return IDENTITY_DELTA;
  }

  // Normalize t cleanly into [0, 1)
  const t = seamlessLoop ? ((rawT % 1) + 1) % 1 : Math.max(0, Math.min(1, rawT));

  if (config.customKeyframes && config.customKeyframes.length > 0) {
    return interpolateKeyframes(config.customKeyframes, t, config.easing, seamlessLoop);
  }

  const cycles = seamlessLoop ? Math.max(1, Math.round(config.speed)) : Math.max(0.25, config.speed);
  const phase = (config.phaseOffset || 0) * Math.PI * 2;
  const intensity = config.intensity ?? 1;
  // Scale translation amplitudes proportionally to artboard size
  const ampScale = artboardReferenceSize / 2250;

  // Periodic angle guaranteed to satisfy angle(0) === angle(1) mod 2π when seamlessLoop=true
  const theta = Math.PI * 2 * cycles * t + phase;

  switch (config.preset) {
    case 'float': {
      // Zero-referenced periodic oscillation so t=0 starts smoothly
      const dy = (Math.sin(theta) - Math.sin(phase)) * 68 * intensity * ampScale;
      const dx = (Math.cos(theta) - Math.cos(phase)) * 18 * intensity * ampScale;
      return {
        dx,
        dy,
        scaleMult: 1,
        dRotation: Math.sin(theta) * 1.8 * intensity,
        opacityMult: 1,
      };
    }

    case 'pulse': {
      const wave = Math.sin(theta);
      return {
        dx: 0,
        dy: 0,
        scaleMult: 1 + wave * 0.085 * intensity,
        dRotation: 0,
        opacityMult: 1,
      };
    }

    case 'rotate': {
      const magnitude = Math.abs(intensity);
      if (magnitude === 0) return IDENTITY_DELTA;
      const progress = seamlessLoop
        ? (t * cycles) % 1
        : applyEasing(Math.min(1, t * cycles), config.easing);
      const direction = intensity >= 0 ? 1 : -1;
      const turns = seamlessLoop ? Math.max(1, Math.round(cycles * Math.max(1, magnitude))) : cycles * magnitude;
      return {
        dx: 0,
        dy: 0,
        scaleMult: 1,
        dRotation: (seamlessLoop ? t * 360 * turns : progress * 360 * turns) * direction,
        opacityMult: 1,
      };
    }

    case 'orbit': {
      const radius = 95 * intensity * ampScale;
      return {
        dx: (Math.cos(theta) - Math.cos(phase)) * radius,
        dy: (Math.sin(theta) - Math.sin(phase)) * radius,
        scaleMult: 1,
        dRotation: 0,
        opacityMult: 1,
      };
    }

    case 'drift': {
      // Closed figure-8 Lissajous curve: exact seamless return at t=1
      const dx = Math.sin(theta) * 120 * intensity * ampScale;
      const dy = Math.sin(2 * theta) * 52 * intensity * ampScale;
      return {
        dx,
        dy,
        scaleMult: 1,
        dRotation: Math.cos(theta) * 3.5 * intensity,
        opacityMult: 1,
      };
    }

    case 'scale-in': {
      if (seamlessLoop) {
        // Seamless breathing bell curve: starts at 1, dips smoothly, returns to 1
        const bell = 0.5 - 0.5 * Math.cos(theta);
        return {
          dx: 0,
          dy: 0,
          scaleMult: 1 - 0.24 * Math.min(2, intensity) * bell,
          dRotation: 0,
          opacityMult: 1,
        };
      }
      const eased = applyEasing(t, config.easing);
      const minScale = Math.max(0.25, 1 - 0.35 * intensity);
      return {
        dx: 0,
        dy: 0,
        scaleMult: minScale + (1 - minScale) * eased,
        dRotation: 0,
        opacityMult: Math.min(1, 0.3 + 0.7 * eased),
      };
    }

    case 'none':
    default:
      return IDENTITY_DELTA;
  }
}

export function combineTransformWithMotion(
  base: LayerTransform,
  delta: EvaluatedMotionDelta
): LayerTransform {
  return {
    x: base.x + delta.dx,
    y: base.y + delta.dy,
    scaleX: base.scaleX * delta.scaleMult,
    scaleY: base.scaleY * delta.scaleMult,
    rotation: base.rotation + delta.dRotation,
    originX: base.originX,
    originY: base.originY,
  };
}

export function formatSvgTransform(t: LayerTransform): string {
  const x = round2(t.x);
  const y = round2(t.y);
  const ox = round2(t.originX);
  const oy = round2(t.originY);
  const rot = round2(t.rotation);
  const sx = round4(t.scaleX);
  const sy = round4(t.scaleY);

  const isIdentity =
    x === 0 && y === 0 && rot === 0 && sx === 1 && sy === 1;
  if (isIdentity) return '';

  const parts: string[] = [];
  if (x !== 0 || y !== 0) {
    parts.push(`translate(${x} ${y})`);
  }
  if (rot !== 0 || sx !== 1 || sy !== 1) {
    if (ox !== 0 || oy !== 0) {
      parts.push(`translate(${ox} ${oy})`);
    }
    if (rot !== 0) {
      parts.push(`rotate(${rot})`);
    }
    if (sx !== 1 || sy !== 1) {
      parts.push(sx === sy ? `scale(${sx})` : `scale(${sx} ${sy})`);
    }
    if (ox !== 0 || oy !== 0) {
      parts.push(`translate(${-ox} ${-oy})`);
    }
  }
  return parts.join(' ');
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function normalizeLayerMotion(partial?: Partial<LayerMotionConfig>): LayerMotionConfig {
  return {
    ...DEFAULT_LAYER_MOTION,
    ...partial,
  };
}

export const MOTION_PRESET_LABELS: Record<LayerMotionConfig['preset'], string> = {
  none: 'Static',
  float: 'Float',
  pulse: 'Pulse',
  rotate: 'Rotate',
  orbit: 'Orbit',
  drift: 'Figure-8 Drift',
  'scale-in': 'Scale Breathe',
};
