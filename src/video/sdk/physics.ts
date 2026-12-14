import * as CANNON from 'cannon-es';
import * as THREE from 'three';
import { seededRandom } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';

export type RigidBodyShapeSpec =
  | 'sphere'
  | 'box'
  | 'cylinder'
  | { kind?: 'sphere'; type?: 'sphere'; radius?: number; size?: number }
  | {
      kind?: 'box';
      type?: 'box';
      halfExtents?: number | [number, number, number];
      size?: number | [number, number, number];
      width?: number;
      height?: number;
      depth?: number;
    }
  | {
      kind?: 'cylinder';
      type?: 'cylinder';
      radiusTop?: number;
      radiusBottom?: number;
      radius?: number;
      height?: number;
      segments?: number;
    };

export type Vec3Like = [number, number, number] | { x?: number; y?: number; z?: number };
export type BoundsXZLike = number | [number, number] | { x?: number; z?: number };
export type GravityLike = number | Vec3Like;

export interface RigidBodyConfig {
  shape?: RigidBodyShapeSpec;
  mass?: number;
  position?: Vec3Like;
  quaternion?: [number, number, number, number];
  velocity?: Vec3Like;
  angularVelocity?: Vec3Like;
  linearDamping?: number;
  angularDamping?: number;
}

export interface BakeRigidBodyOptions {
  bodies: RigidBodyConfig[];
  durationSec?: number;
  stepRate?: number;
  /** Gravity vector `[gx, gy, gz]`, `{x,y,z}`, or scalar vertical acceleration (e.g. `-9.81` -> `[0, -9.81, 0]`). */
  gravity?: GravityLike;
  /** Optional static ground plane height (default `0`; set `null` to disable floor). */
  groundY?: number | null;
  /** Optional invisible containment box half-extents `[halfX, halfZ]` or scalar `halfExtent` (e.g. `3.6` -> `[3.6, 3.6]`). */
  containerBoundsXZ?: BoundsXZLike | null;
  restitution?: number;
  friction?: number;
  /** Optional tiny deterministic impulse jitter seed to break perfect symmetry. */
  jitterSeed?: number;
}

export interface BakedBodyTransform {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

export interface BakedPhysicsSim {
  bodyCount: number;
  totalSteps: number;
  stepCount: number;
  stepRate: number;
  durationSec: number;
  /** O(1) linearly/SLERP-interpolated body transform at arbitrary `timeSec` for deterministic random seek. */
  sampleBody: (bodyIndex: number, timeSec: number) => BakedBodyTransform;
  /** Apply baked transforms for `timeSec` directly onto an array of Three.js Object3Ds. */
  applyToObjects: (objects: THREE.Object3D[], timeSec: number) => void;
}

function finiteNum(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function normalizeVec3(input: unknown, fallback: [number, number, number]): [number, number, number] {
  if (Array.isArray(input)) {
    return [
      finiteNum(input[0], fallback[0]),
      finiteNum(input[1], fallback[1]),
      finiteNum(input[2], fallback[2]),
    ];
  }
  if (input && typeof input === 'object') {
    const obj = input as { x?: unknown; y?: unknown; z?: unknown };
    return [
      finiteNum(obj.x, fallback[0]),
      finiteNum(obj.y, fallback[1]),
      finiteNum(obj.z, fallback[2]),
    ];
  }
  return fallback;
}

function normalizeGravity(input: GravityLike | undefined): [number, number, number] {
  if (typeof input === 'number' && Number.isFinite(input)) {
    return [0, input, 0];
  }
  return normalizeVec3(input, [0, -9.81, 0]);
}

function normalizeContainerBoundsXZ(
  input: BoundsXZLike | null | undefined
): [number, number] | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number' && Number.isFinite(input)) {
    const h = Math.max(0.1, Math.abs(input));
    return [h, h];
  }
  if (Array.isArray(input)) {
    const hx = Math.max(0.1, Math.abs(finiteNum(input[0], 3)));
    const hz = Math.max(0.1, Math.abs(finiteNum(input[1], hx)));
    return [hx, hz];
  }
  if (typeof input === 'object') {
    const obj = input as { x?: unknown; z?: unknown; halfX?: unknown; halfZ?: unknown };
    const hx = Math.max(0.1, Math.abs(finiteNum(obj.x ?? obj.halfX, 3)));
    const hz = Math.max(0.1, Math.abs(finiteNum(obj.z ?? obj.halfZ, hx)));
    return [hx, hz];
  }
  return null;
}

function createCannonShape(shape?: RigidBodyShapeSpec): CANNON.Shape {
  if (!shape) {
    return new CANNON.Sphere(0.5);
  }
  if (typeof shape === 'string') {
    const k = shape.toLowerCase();
    if (k === 'box') return new CANNON.Box(new CANNON.Vec3(0.5, 0.5, 0.5));
    if (k === 'cylinder') return new CANNON.Cylinder(0.4, 0.4, 1.0, 12);
    return new CANNON.Sphere(0.5);
  }

  const raw = shape as Record<string, unknown>;
  const rawKind = String(raw.kind ?? raw.type ?? '').toLowerCase();

  // Infer shape when omitted from fields present
  const kind =
    rawKind ||
    (raw.halfExtents !== undefined || raw.width !== undefined || raw.depth !== undefined
      ? 'box'
      : raw.radiusTop !== undefined || raw.radiusBottom !== undefined || raw.height !== undefined
        ? 'cylinder'
        : 'sphere');

  if (kind === 'sphere') {
    const r = Math.max(0.02, finiteNum(raw.radius ?? (typeof raw.size === 'number' ? raw.size * 0.5 : undefined), 0.5));
    return new CANNON.Sphere(r);
  }
  if (kind === 'cylinder') {
    const baseR = finiteNum(raw.radius, 0.4);
    const rt = Math.max(0.02, finiteNum(raw.radiusTop, baseR));
    const rb = Math.max(0.02, finiteNum(raw.radiusBottom, baseR));
    const h = Math.max(0.02, finiteNum(raw.height, 1.0));
    const segs = Math.max(6, Math.min(32, Math.round(finiteNum(raw.segments, 12))));
    return new CANNON.Cylinder(rt, rb, h, segs);
  }

  // Default / 'box'
  let hx = 0.5;
  let hy = 0.5;
  let hz = 0.5;
  if (typeof raw.halfExtents === 'number' && Number.isFinite(raw.halfExtents)) {
    hx = hy = hz = raw.halfExtents;
  } else if (Array.isArray(raw.halfExtents)) {
    hx = finiteNum(raw.halfExtents[0], 0.5);
    hy = finiteNum(raw.halfExtents[1], hx);
    hz = finiteNum(raw.halfExtents[2], hx);
  } else if (typeof raw.size === 'number' && Number.isFinite(raw.size)) {
    hx = hy = hz = raw.size * 0.5;
  } else if (Array.isArray(raw.size)) {
    hx = finiteNum(raw.size[0], 1) * 0.5;
    hy = finiteNum(raw.size[1], hx * 2) * 0.5;
    hz = finiteNum(raw.size[2], hx * 2) * 0.5;
  } else if (raw.width !== undefined || raw.height !== undefined || raw.depth !== undefined) {
    hx = finiteNum(raw.width, 1) * 0.5;
    hy = finiteNum(raw.height, 1) * 0.5;
    hz = finiteNum(raw.depth, 1) * 0.5;
  }
  return new CANNON.Box(
    new CANNON.Vec3(Math.max(0.02, Math.abs(hx)), Math.max(0.02, Math.abs(hy)), Math.max(0.02, Math.abs(hz)))
  );
}

/**
 * Deterministic Pre-Baked Rigid-Body Physics (`cannon-es`).
 * Runs the full simulation ONCE inside `createScene()` and stores compact Float32Arrays
 * so `update(frame)` seeks any arbitrary frame in O(1) with 100% deterministic parity
 * between live preview, random scrubbing, and Playwright 4K/6K frame capture.
 */
export function bakeRigidBodySim(opts: BakeRigidBodyOptions): BakedPhysicsSim {
  const durationSec = Math.max(0.5, Math.min(30, finiteNum(opts?.durationSec, 8)));
  const stepRate = Math.max(20, Math.min(120, Math.round(finiteNum(opts?.stepRate, 60))));
  const rawSteps = Math.ceil(durationSec * stepRate) + 1;
  const stepCount = Math.max(2, Math.min(PERF_LIMITS.MAX_PHYSICS_STEPS, rawSteps));
  const dt = durationSec / (stepCount - 1);

  const rawBodies = Array.isArray(opts?.bodies) ? opts.bodies.filter((b): b is RigidBodyConfig => Boolean(b && typeof b === 'object')) : [];
  const bodiesCfg = rawBodies.slice(0, PERF_LIMITS.MAX_PHYSICS_BODIES);
  const bodyCount = bodiesCfg.length;

  const world = new CANNON.World();
  const [gx, gy, gz] = normalizeGravity(opts?.gravity);
  world.gravity.set(gx, gy, gz);
  world.broadphase = new CANNON.SAPBroadphase(world);
  world.allowSleep = false;

  const physMat = new CANNON.Material('vmDefault');
  const contactMat = new CANNON.ContactMaterial(physMat, physMat, {
    friction: finiteNum(opts?.friction, 0.32),
    restitution: finiteNum(opts?.restitution, 0.35),
  });
  world.addContactMaterial(contactMat);
  world.defaultContactMaterial = contactMat;

  if (opts?.groundY !== null) {
    const floor = new CANNON.Body({ mass: 0, material: physMat });
    floor.addShape(new CANNON.Plane());
    floor.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    floor.position.set(0, finiteNum(opts?.groundY, 0), 0);
    world.addBody(floor);
  }

  const boundsXZ = normalizeContainerBoundsXZ(opts?.containerBoundsXZ);
  if (boundsXZ) {
    const [halfX, halfZ] = boundsXZ;
    const wallSpecs: Array<{ pos: [number, number, number]; rot: [number, number, number] }> = [
      { pos: [-halfX, 0, 0], rot: [0, Math.PI / 2, 0] },
      { pos: [halfX, 0, 0], rot: [0, -Math.PI / 2, 0] },
      { pos: [0, 0, -halfZ], rot: [0, 0, 0] },
      { pos: [0, 0, halfZ], rot: [0, Math.PI, 0] },
    ];
    for (const w of wallSpecs) {
      const wall = new CANNON.Body({ mass: 0, material: physMat });
      wall.addShape(new CANNON.Plane());
      wall.position.set(w.pos[0], w.pos[1], w.pos[2]);
      wall.quaternion.setFromEuler(w.rot[0], w.rot[1], w.rot[2]);
      world.addBody(wall);
    }
  }

  const rand = opts?.jitterSeed !== undefined ? seededRandom(opts.jitterSeed) : null;
  const simBodies: CANNON.Body[] = [];

  for (let i = 0; i < bodyCount; i++) {
    const cfg = bodiesCfg[i];
    const [px, py, pz] = normalizeVec3(cfg.position, [0, 1 + i * 0.25, 0]);
    const body = new CANNON.Body({
      mass: Math.max(0, finiteNum(cfg.mass, 1)),
      material: physMat,
      shape: createCannonShape(cfg.shape),
      position: new CANNON.Vec3(px, py, pz),
      linearDamping: finiteNum(cfg.linearDamping, 0.04),
      angularDamping: finiteNum(cfg.angularDamping, 0.06),
    });
    if (Array.isArray(cfg.quaternion) && cfg.quaternion.length >= 4) {
      body.quaternion.set(
        finiteNum(cfg.quaternion[0], 0),
        finiteNum(cfg.quaternion[1], 0),
        finiteNum(cfg.quaternion[2], 0),
        finiteNum(cfg.quaternion[3], 1)
      );
    }
    if (cfg.velocity) {
      const [vx, vy, vz] = normalizeVec3(cfg.velocity, [0, 0, 0]);
      body.velocity.set(vx, vy, vz);
    }
    if (cfg.angularVelocity) {
      const [ax, ay, az] = normalizeVec3(cfg.angularVelocity, [0, 0, 0]);
      body.angularVelocity.set(ax, ay, az);
    }
    if (rand && body.mass > 0) {
      body.angularVelocity.x += (rand() - 0.5) * 0.25;
      body.angularVelocity.y += (rand() - 0.5) * 0.25;
      body.angularVelocity.z += (rand() - 0.5) * 0.25;
    }
    world.addBody(body);
    simBodies.push(body);
  }

  // Packed per-step buffers: [step * bodyCount * 3] for pos, [step * bodyCount * 4] for quat
  const positions = new Float32Array(stepCount * bodyCount * 3);
  const quaternions = new Float32Array(stepCount * bodyCount * 4);

  const recordStep = (s: number) => {
    const pBase = s * bodyCount * 3;
    const qBase = s * bodyCount * 4;
    for (let i = 0; i < bodyCount; i++) {
      const b = simBodies[i];
      positions[pBase + i * 3] = b.position.x;
      positions[pBase + i * 3 + 1] = b.position.y;
      positions[pBase + i * 3 + 2] = b.position.z;
      quaternions[qBase + i * 4] = b.quaternion.x;
      quaternions[qBase + i * 4 + 1] = b.quaternion.y;
      quaternions[qBase + i * 4 + 2] = b.quaternion.z;
      quaternions[qBase + i * 4 + 3] = b.quaternion.w;
    }
  };

  recordStep(0);
  for (let s = 1; s < stepCount; s++) {
    world.step(dt);
    recordStep(s);
  }

  const sampleBody = (bodyIndex: number, timeSec: number): BakedBodyTransform => {
    if (bodyCount === 0 || bodyIndex < 0 || bodyIndex >= bodyCount) {
      return { position: new THREE.Vector3(0, 0, 0), quaternion: new THREE.Quaternion(0, 0, 0, 1) };
    }
    const clampedT = Math.max(0, Math.min(durationSec, finiteNum(timeSec, 0)));
    const fIdx = (clampedT / durationSec) * (stepCount - 1);
    const i0 = Math.min(stepCount - 1, Math.floor(fIdx));
    const i1 = Math.min(stepCount - 1, i0 + 1);
    const alpha = fIdx - i0;

    const p0 = (i0 * bodyCount + bodyIndex) * 3;
    const p1 = (i1 * bodyCount + bodyIndex) * 3;
    const px = positions[p0] + (positions[p1] - positions[p0]) * alpha;
    const py = positions[p0 + 1] + (positions[p1 + 1] - positions[p0 + 1]) * alpha;
    const pz = positions[p0 + 2] + (positions[p1 + 2] - positions[p0 + 2]) * alpha;

    const q0 = (i0 * bodyCount + bodyIndex) * 4;
    const q1 = (i1 * bodyCount + bodyIndex) * 4;
    let qx0 = quaternions[q0];
    let qy0 = quaternions[q0 + 1];
    let qz0 = quaternions[q0 + 2];
    let qw0 = quaternions[q0 + 3];
    let qx1 = quaternions[q1];
    let qy1 = quaternions[q1 + 1];
    let qz1 = quaternions[q1 + 2];
    let qw1 = quaternions[q1 + 3];

    // Shortest-path nlerp for smooth deterministic rotation interpolation
    const dot = qx0 * qx1 + qy0 * qy1 + qz0 * qz1 + qw0 * qw1;
    if (dot < 0) {
      qx1 = -qx1;
      qy1 = -qy1;
      qz1 = -qz1;
      qw1 = -qw1;
    }
    let rx = qx0 + (qx1 - qx0) * alpha;
    let ry = qy0 + (qy1 - qy0) * alpha;
    let rz = qz0 + (qz1 - qz0) * alpha;
    let rw = qw0 + (qw1 - qw0) * alpha;
    const len = Math.hypot(rx, ry, rz, rw) || 1;
    rx /= len;
    ry /= len;
    rz /= len;
    rw /= len;

    return {
      position: new THREE.Vector3(px, py, pz),
      quaternion: new THREE.Quaternion(rx, ry, rz, rw),
    };
  };

  const applyToObjects = (objects: THREE.Object3D[], timeSec: number): void => {
    const n = Math.min(objects.length, bodyCount);
    for (let i = 0; i < n; i++) {
      const tr = sampleBody(i, timeSec);
      objects[i].position.copy(tr.position);
      objects[i].quaternion.copy(tr.quaternion);
    }
  };

  return {
    bodyCount,
    totalSteps: stepCount,
    stepCount,
    stepRate,
    durationSec,
    sampleBody,
    applyToObjects,
  };
}

export const physics = {
  bakeRigidBodySim,
};

export const physicsSdk = physics;
