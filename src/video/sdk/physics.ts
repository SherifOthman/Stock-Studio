import * as CANNON from 'cannon-es';
import * as THREE from 'three';
import { clamp, seededRandom } from './mathAndMotion';
import { PERF_LIMITS } from './perfLimits';

export type BakedBodyShape =
  | { kind: 'sphere'; radius: number }
  | { kind: 'box'; halfExtents: [number, number, number] }
  | { kind: 'cylinder'; radiusTop: number; radiusBottom: number; height: number; segments?: number };

export interface BakedBodyConfig {
  shape: BakedBodyShape;
  mass?: number;
  position: [number, number, number];
  quaternion?: [number, number, number, number];
  velocity?: [number, number, number];
  angularVelocity?: [number, number, number];
  linearDamping?: number;
  angularDamping?: number;
}

export interface BakeRigidBodyOptions {
  bodies: BakedBodyConfig[];
  durationSec: number;
  /** Fixed simulation frequency in Hz (default 60). */
  stepRate?: number;
  gravity?: [number, number, number];
  /** Optional infinite static floor plane at Y = groundY. */
  groundY?: number | null;
  /** Optional invisible containment box half-extents `[x, z]` centered at origin. */
  containerBoundsXZ?: [number, number] | null;
  restitution?: number;
  friction?: number;
  /** Optional micro-perturbation seed for natural stacked collapses (deterministic). */
  jitterSeed?: number;
  jitterAmount?: number;
}

export interface BakedBodySample {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

export interface BakedRigidBodySimulation {
  readonly bodyCount: number;
  readonly totalSteps: number;
  readonly stepRate: number;
  readonly durationSec: number;
  /** O(1) deterministic transform lookup for any arbitrary `timeSec` (supports random scrubbing & chunked export). */
  sampleBody: (bodyIndex: number, timeSec: number, outPos?: THREE.Vector3, outQuat?: THREE.Quaternion) => BakedBodySample;
  /** O(N) deterministic mesh update applying pre-baked transforms to an array of Three.js Object3Ds. */
  applyToObjects: (objects: THREE.Object3D[], timeSec: number) => void;
}

const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();

function createCannonShape(shape: BakedBodyShape): CANNON.Shape {
  if (shape.kind === 'sphere') {
    return new CANNON.Sphere(Math.max(0.01, shape.radius));
  }
  if (shape.kind === 'cylinder') {
    return new CANNON.Cylinder(
      Math.max(0.01, shape.radiusTop),
      Math.max(0.01, shape.radiusBottom),
      Math.max(0.01, shape.height),
      Math.max(6, Math.min(24, shape.segments ?? 12))
    );
  }
  return new CANNON.Box(
    new CANNON.Vec3(
      Math.max(0.01, shape.halfExtents[0]),
      Math.max(0.01, shape.halfExtents[1]),
      Math.max(0.01, shape.halfExtents[2])
    )
  );
}

/**
 * Deterministically simulates a `cannon-es` rigid-body world ONCE inside `createScene()`,
 * baking every body's position + quaternion per substep into flat `Float32Array` buffers.
 * Per-frame playback (`sampleBody` / `applyToObjects`) is strictly O(1) per body and
 * 100% deterministic under arbitrary forward/backward seeking and 4K headless rendering.
 */
export function bakeRigidBodySim(opts: BakeRigidBodyOptions): BakedRigidBodySimulation {
  const clampedBodies = opts.bodies.slice(0, PERF_LIMITS.MAX_PHYSICS_BODIES);
  const bodyCount = clampedBodies.length;
  const stepRate = clamp(Math.round(opts.stepRate ?? 60), 24, 120);
  const dt = 1 / stepRate;
  const durationSec = Math.max(0.25, opts.durationSec);
  const totalSteps = clamp(
    Math.ceil(durationSec * stepRate) + 1,
    2,
    PERF_LIMITS.MAX_PHYSICS_STEPS
  );

  const world = new CANNON.World();
  const [gx, gy, gz] = opts.gravity ?? [0, -9.81, 0];
  world.gravity.set(gx, gy, gz);
  world.broadphase = new CANNON.SAPBroadphase(world);
  world.allowSleep = false;

  const defaultMat = new CANNON.Material('vmDefault');
  const contactMat = new CANNON.ContactMaterial(defaultMat, defaultMat, {
    friction: opts.friction ?? 0.35,
    restitution: opts.restitution ?? 0.42,
  });
  world.addContactMaterial(contactMat);
  world.defaultContactMaterial = contactMat;

  if (opts.groundY !== null && opts.groundY !== undefined) {
    const groundBody = new CANNON.Body({ mass: 0, material: defaultMat });
    groundBody.addShape(new CANNON.Plane());
    groundBody.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    groundBody.position.set(0, opts.groundY, 0);
    world.addBody(groundBody);
  }

  if (opts.containerBoundsXZ) {
    const [halfX, halfZ] = opts.containerBoundsXZ;
    const wallSpecs: Array<{ pos: [number, number, number]; euler: [number, number, number] }> = [
      { pos: [-halfX, 0, 0], euler: [0, Math.PI / 2, 0] },
      { pos: [halfX, 0, 0], euler: [0, -Math.PI / 2, 0] },
      { pos: [0, 0, -halfZ], euler: [0, 0, 0] },
      { pos: [0, 0, halfZ], euler: [0, Math.PI, 0] },
    ];
    for (const wall of wallSpecs) {
      const wb = new CANNON.Body({ mass: 0, material: defaultMat });
      wb.addShape(new CANNON.Plane());
      wb.position.set(...wall.pos);
      wb.quaternion.setFromEuler(...wall.euler);
      world.addBody(wb);
    }
  }

  const rand = opts.jitterSeed !== undefined ? seededRandom(opts.jitterSeed) : null;
  const jitter = opts.jitterAmount ?? 0;

  const simBodies: CANNON.Body[] = clampedBodies.map((cfg) => {
    const b = new CANNON.Body({
      mass: cfg.mass ?? 1,
      material: defaultMat,
      linearDamping: cfg.linearDamping ?? 0.04,
      angularDamping: cfg.angularDamping ?? 0.06,
    });
    b.addShape(createCannonShape(cfg.shape));
    const jx = rand ? (rand() - 0.5) * jitter : 0;
    const jz = rand ? (rand() - 0.5) * jitter : 0;
    b.position.set(cfg.position[0] + jx, cfg.position[1], cfg.position[2] + jz);
    if (cfg.quaternion) {
      b.quaternion.set(...cfg.quaternion);
    }
    if (cfg.velocity) {
      b.velocity.set(...cfg.velocity);
    }
    if (cfg.angularVelocity) {
      b.angularVelocity.set(...cfg.angularVelocity);
    }
    world.addBody(b);
    return b;
  });

  // Flat typed caches: [step * bodyCount * 3] for pos, [step * bodyCount * 4] for quat
  const positions = new Float32Array(totalSteps * bodyCount * 3);
  const quaternions = new Float32Array(totalSteps * bodyCount * 4);

  const recordStep = (step: number) => {
    for (let i = 0; i < bodyCount; i++) {
      const b = simBodies[i];
      const pOff = (step * bodyCount + i) * 3;
      positions[pOff] = b.position.x;
      positions[pOff + 1] = b.position.y;
      positions[pOff + 2] = b.position.z;

      const qOff = (step * bodyCount + i) * 4;
      quaternions[qOff] = b.quaternion.x;
      quaternions[qOff + 1] = b.quaternion.y;
      quaternions[qOff + 2] = b.quaternion.z;
      quaternions[qOff + 3] = b.quaternion.w;
    }
  };

  recordStep(0);
  for (let step = 1; step < totalSteps; step++) {
    world.step(dt);
    recordStep(step);
  }

  const maxStepIndex = totalSteps - 1;
  const sampleBody = (
    bodyIndex: number,
    timeSec: number,
    outPos = new THREE.Vector3(),
    outQuat = new THREE.Quaternion()
  ): BakedBodySample => {
    if (bodyCount === 0 || bodyIndex < 0 || bodyIndex >= bodyCount) {
      return { position: outPos.set(0, 0, 0), quaternion: outQuat.identity() };
    }
    const clampedTime = clamp(timeSec, 0, maxStepIndex * dt);
    const exactStep = clampedTime * stepRate;
    const s0 = Math.min(maxStepIndex, Math.floor(exactStep));
    const s1 = Math.min(maxStepIndex, s0 + 1);
    const alpha = exactStep - s0;

    const p0 = (s0 * bodyCount + bodyIndex) * 3;
    const p1 = (s1 * bodyCount + bodyIndex) * 3;
    outPos.set(
      positions[p0] + (positions[p1] - positions[p0]) * alpha,
      positions[p0 + 1] + (positions[p1 + 1] - positions[p0 + 1]) * alpha,
      positions[p0 + 2] + (positions[p1 + 2] - positions[p0 + 2]) * alpha
    );

    const q0 = (s0 * bodyCount + bodyIndex) * 4;
    const q1 = (s1 * bodyCount + bodyIndex) * 4;
    _qA.set(quaternions[q0], quaternions[q0 + 1], quaternions[q0 + 2], quaternions[q0 + 3]);
    _qB.set(quaternions[q1], quaternions[q1 + 1], quaternions[q1 + 2], quaternions[q1 + 3]);
    outQuat.copy(_qA).slerp(_qB, alpha);

    return { position: outPos, quaternion: outQuat };
  };

  const applyToObjects = (objects: THREE.Object3D[], timeSec: number) => {
    const count = Math.min(objects.length, bodyCount);
    for (let i = 0; i < count; i++) {
      const obj = objects[i];
      if (!obj) continue;
      sampleBody(i, timeSec, obj.position, obj.quaternion);
    }
  };

  return {
    bodyCount,
    totalSteps,
    stepRate,
    durationSec: maxStepIndex * dt,
    sampleBody,
    applyToObjects,
  };
}

export const physics = {
  CANNON,
  bakeRigidBodySim,
};
