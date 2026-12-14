import * as THREE from 'three';
import { clamp01, easing, seededRandom } from './mathAndMotion';
import type { ThreeResourceTracker } from './threeHelpers';
import type { VideoSdkBackgroundMode } from './types';

export type TransitionWipeStyle =
  | 'split-doors'
  | 'diagonal-blinds'
  | 'radial-iris'
  | 'ink-brush'
  | 'geometric-mosaic'
  | 'prism-shutter';

export interface LumaWipe2DOptions {
  style?: TransitionWipeStyle;
  backgroundMode?: VideoSdkBackgroundMode;
  /** Fill color for the wipe reveal shape (defaults to `#FFFFFF` for black luma mattes, `#F8FAFC` for alpha/greenscreen). */
  fillColor?: string;
  /** Optional secondary accent edge stripe color for editorial polish. */
  accentColor?: string;
  /** Number of louvers / panels / mosaic columns (default 8). */
  divisions?: number;
  /** Angle in degrees for diagonal blinds/shutter (default -24). */
  angleDeg?: number;
  seed?: number;
  /** When true, sweeps in (0 -> 0.5 full cover) then sweeps out (0.5 -> 1.0 clear). Default false (0 -> 1 cover). */
  inOut?: boolean;
}

/**
 * Draws crisp editorial 2D transition wipes & matte reveals calibrated cleanly for
 * `black` (pure `#000000` -> `#FFFFFF` luma matte), `transparent` (alpha cutout),
 * and `greenscreen` (`#00FF00` chroma cutout with zero feathered fringe).
 */
export function drawLumaWipe2D(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  opts: LumaWipe2DOptions = {}
): void {
  const style = opts.style ?? 'diagonal-blinds';
  const bgMode = opts.backgroundMode ?? 'black';
  const fillColor = opts.fillColor ?? (bgMode === 'black' ? '#FFFFFF' : '#F8FAFC');
  const accentColor = opts.accentColor;
  const divisions = Math.max(2, Math.min(24, Math.round(opts.divisions ?? 8)));
  const pRaw = clamp01(progress);
  const inOut = Boolean(opts.inOut);

  // Paint clean base background first
  ctx.save();
  if (bgMode === 'transparent') {
    ctx.clearRect(0, 0, width, height);
  } else if (bgMode === 'greenscreen') {
    ctx.fillStyle = '#00FF00';
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
  }

  // Hard boundary guarantees (both inOut: false and inOut: true):
  // - pRaw <= 0: 100% pure base background (#000000 / transparent / #00FF00)
  // - !inOut && pRaw >= 1: 100% solid fillColor (#FFFFFF) with zero cracks/leftover pixels
  // - inOut && pRaw >= 1: 100% pure base background (zero leftover pixels after wipe-out)
  if (pRaw <= 0) {
    ctx.restore();
    return;
  }
  if (!inOut && pRaw >= 1) {
    ctx.fillStyle = fillColor;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }
  if (inOut && pRaw >= 1) {
    ctx.restore();
    return;
  }

  const inPhase = inOut ? clamp01(pRaw * 2) : pRaw;
  const outPhase = inOut ? clamp01((pRaw - 0.5) * 2) : 0;

  if (style === 'split-doors') {
    const covIn = easing.easeInOutCubic(inPhase);
    const covOut = easing.easeInOutCubic(outPhase);
    const halfW = width * 0.5;
    const xStart = covOut * halfW;
    const wSpan = Math.max(0, (covIn - covOut) * halfW);
    if (wSpan > 0.5) {
      ctx.fillStyle = fillColor;
      ctx.fillRect(xStart, 0, wSpan + 1, height);
      ctx.fillRect(width - xStart - wSpan - 1, 0, wSpan + 1, height);
      if (accentColor && bgMode !== 'black') {
        const edgeW = Math.max(4, width * 0.008);
        ctx.fillStyle = accentColor;
        ctx.fillRect(xStart + wSpan - edgeW, 0, edgeW, height);
        ctx.fillRect(width - xStart - wSpan, 0, edgeW, height);
      }
    }
  } else if (style === 'diagonal-blinds' || style === 'prism-shutter') {
    const angle = ((opts.angleDeg ?? (style === 'prism-shutter' ? -32 : -22)) * Math.PI) / 180;
    const diag = Math.hypot(width, height) * 1.15;
    const slatW = diag / divisions;

    ctx.translate(width * 0.5, height * 0.5);
    ctx.rotate(angle);
    ctx.translate(-diag * 0.5, -diag * 0.5);

    for (let i = 0; i < divisions; i++) {
      const stagger = (i / Math.max(1, divisions - 1)) * 0.28;
      const localIn = easing.easeInOutQuart(clamp01((inPhase - stagger * 0.65) / (1 - stagger * 0.65)));
      const localOut = inOut
        ? easing.easeInOutQuart(clamp01((outPhase - stagger * 0.65) / (1 - stagger * 0.65)))
        : 0;
      const fillFrac = Math.max(0, localIn - localOut);
      if (fillFrac <= 0.001) continue;
      const x0 = i * slatW + localOut * slatW;
      const w = fillFrac * (slatW + 1.5);
      ctx.fillStyle = fillColor;
      ctx.fillRect(x0, 0, w, diag);
      if (accentColor && style === 'prism-shutter' && bgMode !== 'black') {
        ctx.fillStyle = accentColor;
        ctx.fillRect(x0 + w - Math.min(w, slatW * 0.14), 0, Math.min(w, slatW * 0.14), diag);
      }
    }
  } else if (style === 'radial-iris') {
    const maxR = Math.hypot(width * 0.5, height * 0.5) * 1.04;
    const outerR = easing.easeInOutCubic(inPhase) * maxR;
    const innerR = inOut ? easing.easeInOutCubic(outPhase) * maxR : 0;
    if (outerR > innerR + 0.5) {
      ctx.beginPath();
      ctx.arc(width * 0.5, height * 0.5, outerR, 0, Math.PI * 2);
      if (innerR > 0.5) {
        ctx.arc(width * 0.5, height * 0.5, innerR, 0, Math.PI * 2, true);
      }
      ctx.fillStyle = fillColor;
      ctx.fill('evenodd');
    }
  } else if (style === 'ink-brush') {
    // Pre-consume deterministic PRNG per band & bristle so bands activating/deactivating
    // never shift subsequent bands' random sequence (fixes stutter/choppiness completely).
    const rand = seededRandom(opts.seed ?? 8842);
    const bandCount = Math.max(6, divisions);
    const bandH = height / bandCount;
    const bristles = 9;
    const overscan = Math.max(24, width * 0.08);
    ctx.fillStyle = fillColor;

    for (let i = 0; i < bandCount; i++) {
      const delay = rand() * 0.24;
      const dir = i % 2 === 0 ? 1 : -1;
      const bristleHeights: number[] = [];
      const bristleJitters: number[] = [];
      for (let b = 0; b < bristles; b++) {
        bristleHeights.push((bandH / bristles) * (1.55 + rand() * 0.45));
        bristleJitters.push((rand() - 0.5) * width * 0.055);
      }

      const localIn = easing.easeInOutSine(clamp01((inPhase - delay) / Math.max(0.05, 1 - delay)));
      const localOut = inOut
        ? easing.easeInOutSine(clamp01((outPhase - delay) / Math.max(0.05, 1 - delay)))
        : 0;
      const span = Math.max(0, localIn - localOut);
      if (span <= 0.0005) continue;

      const yCenter = (i + 0.5) * bandH;
      const totalSweep = width + overscan * 2;
      // Smooth sine envelope guarantees bristle tip jitter decays cleanly to 0 at both endpoints
      const leadEnvelope = Math.sin(localIn * Math.PI);
      const trailEnvelope = inOut ? Math.sin(localOut * Math.PI) : 0;

      for (let b = 0; b < bristles; b++) {
        const frac = b / (bristles - 1) - 0.5;
        const bh = bristleHeights[b];
        const j = bristleJitters[b];
        const leadDist = localIn * totalSweep + j * leadEnvelope;
        const trailDist = inOut ? localOut * totalSweep + j * trailEnvelope : 0;
        const strokeLen = leadDist - trailDist;
        if (strokeLen <= 0.5) continue;

        const x0 =
          dir > 0
            ? -overscan + trailDist
            : width + overscan - leadDist;
        const y0 = yCenter + frac * bandH - bh * 0.5;
        const capRadius = Math.min(bh * 0.45, strokeLen * 0.45) * (inOut ? 1 : 1 - Math.pow(localIn, 4));
        ctx.beginPath();
        if (capRadius > 0.75) {
          ctx.roundRect(x0, y0, strokeLen, bh, capRadius);
        } else {
          ctx.rect(x0, y0, strokeLen, bh);
        }
        ctx.fill();
      }
    }
  } else {
    // geometric-mosaic
    const rand = seededRandom(opts.seed ?? 4096);
    const cols = divisions;
    const rows = Math.max(2, Math.round((cols * height) / Math.max(1, width)));
    const cw = width / cols;
    const ch = height / rows;
    ctx.fillStyle = fillColor;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const order = ((c + r) / Math.max(1, cols + rows - 2)) * 0.55 + rand() * 0.25;
        const localIn = easing.easeOutBack(clamp01((inPhase - order * 0.65) / (1 - order * 0.65)));
        const localOut = inOut
          ? easing.easeInCubic(clamp01((outPhase - order * 0.65) / (1 - order * 0.65)))
          : 0;
        const scale = clamp01(Math.min(1, localIn) * (1 - localOut));
        if (scale <= 0.01) continue;
        const cx = (c + 0.5) * cw;
        const cy = (r + 0.5) * ch;
        const rw = (cw + 1.5) * scale;
        const rh = (ch + 1.5) * scale;
        ctx.fillRect(cx - rw * 0.5, cy - rh * 0.5, rw, rh);
      }
    }
  }

  ctx.restore();
}

export interface TransitionShutter3DHandle {
  group: THREE.Group;
  panels: THREE.Mesh[];
  /** Deterministic reveal/cover progress `p ∈ [0, 1]`. */
  update: (progress: number) => void;
}

/**
 * Creates a 3D rotating architectural louver / geometric shutter transition rig
 * suitable for `studio`, `black`, `greenscreen`, or `transparent` 3D editorial wipes.
 */
export function createTransitionShutter3D(
  opts: {
    count?: number;
    width?: number;
    height?: number;
    depth?: number;
    style?: 'louvers' | 'split-monoliths' | 'flip-tiles';
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): TransitionShutter3DHandle {
  const style = opts.style ?? 'louvers';
  const count = Math.max(2, Math.min(20, Math.round(opts.count ?? (style === 'split-monoliths' ? 2 : 10))));
  const totalW = opts.width ?? 12;
  const totalH = opts.height ?? 7;
  const depth = opts.depth ?? 0.22;

  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({
      color: 0xe2e8f0,
      roughness: 0.25,
      metalness: 0.4,
      clearcoat: 0.35,
    });
  if (!opts.material && tracker) tracker.track(mat);

  const group = new THREE.Group();
  const panels: THREE.Mesh[] = [];
  const slatW = totalW / count;
  const geo = new THREE.BoxGeometry(slatW * 1.01, totalH, depth);
  if (tracker) tracker.track(geo);

  for (let i = 0; i < count; i++) {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(-totalW * 0.5 + (i + 0.5) * slatW, 0, 0);
    group.add(mesh);
    panels.push(mesh);
  }
  if (tracker) tracker.track(group);

  const update = (progress: number) => {
    const p = clamp01(progress);
    for (let i = 0; i < panels.length; i++) {
      const m = panels[i];
      if (style === 'split-monoliths') {
        const side = i === 0 ? -1 : 1;
        const slide = easing.easeInOutQuart(p);
        m.position.x = side * (slatW * 0.5 + (1 - slide) * (totalW * 0.55));
        m.rotation.set(0, 0, 0);
      } else if (style === 'flip-tiles') {
        const stagger = (i / Math.max(1, count - 1)) * 0.3;
        const local = easing.easeInOutCubic(clamp01((p - stagger) / (1 - stagger)));
        m.rotation.y = (1 - local) * (Math.PI * 0.5);
        m.scale.setScalar(0.15 + local * 0.85);
      } else {
        // architectural louvers rotating from edge-on (open) to flush closed
        const stagger = (i / Math.max(1, count - 1)) * 0.35;
        const local = easing.easeInOutCubic(clamp01((p - stagger) / (1 - stagger)));
        m.rotation.y = (1 - local) * (Math.PI * 0.5);
      }
    }
  };

  update(0);
  return { group, panels, update };
}

export const transitions = {
  drawLumaWipe2D,
  createTransitionShutter3D,
};
