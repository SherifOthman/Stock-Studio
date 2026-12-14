import * as THREE from 'three';
import { ADDITION, Brush, Evaluator, INTERSECTION, SUBTRACTION } from 'three-bvh-csg';
import { MeshBVH } from 'three-mesh-bvh';
import type { ThreeResourceTracker } from './threeHelpers';

export type CsgOperation = 'subtract' | 'intersect' | 'union' | 'difference';

function mapCsgOp(op: CsgOperation): number {
  switch (op) {
    case 'union':
      return ADDITION;
    case 'intersect':
      return INTERSECTION;
    case 'subtract':
    case 'difference':
    default:
      return SUBTRACTION;
  }
}

/**
 * Normalizes any BufferGeometry before `three-bvh-csg` operations to guarantee
 * matching `position`, `normal`, and `uv` Float32 attributes and consistent index
 * topology across `three@0.187.0` primitives and custom geometries.
 */
export function normalizeForCsg(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geo = source.index ? source.toNonIndexed() : source.clone();

  // Strip auxiliary attributes (tangent, color, uv1, morph targets) that cause CSG mismatches
  for (const attrName of Object.keys(geo.attributes)) {
    if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'uv') {
      geo.deleteAttribute(attrName);
    }
  }
  geo.clearGroups();

  const pos = geo.getAttribute('position');
  if (!pos || pos.count === 0) {
    throw new Error('normalizeForCsg: geometry has empty position attribute');
  }

  // Ensure standard Float32 position buffer
  if (!(pos.array instanceof Float32Array)) {
    const arr = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      arr[i * 3] = pos.getX(i);
      arr[i * 3 + 1] = pos.getY(i);
      arr[i * 3 + 2] = pos.getZ(i);
    }
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  }

  // Ensure smooth valid normals
  if (!geo.getAttribute('normal') || geo.getAttribute('normal').count !== pos.count) {
    geo.computeVertexNormals();
  }

  // Ensure valid planar box-projected UVs when missing
  const existingUv = geo.getAttribute('uv');
  if (!existingUv || existingUv.count !== pos.count) {
    geo.computeBoundingBox();
    const box = geo.boundingBox ?? new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    const size = new THREE.Vector3();
    box.getSize(size);
    const sx = Math.max(1e-4, size.x);
    const sy = Math.max(1e-4, size.y);
    const sz = Math.max(1e-4, size.z);
    const uvArr = new Float32Array(pos.count * 2);
    const normAttr = geo.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      const px = (pos.getX(i) - box.min.x) / sx;
      const py = (pos.getY(i) - box.min.y) / sy;
      const pz = (pos.getZ(i) - box.min.z) / sz;
      const nx = Math.abs(normAttr.getX(i));
      const ny = Math.abs(normAttr.getY(i));
      const nz = Math.abs(normAttr.getZ(i));
      if (ny >= nx && ny >= nz) {
        uvArr[i * 2] = px;
        uvArr[i * 2 + 1] = pz;
      } else if (nx >= ny && nx >= nz) {
        uvArr[i * 2] = pz;
        uvArr[i * 2 + 1] = py;
      } else {
        uvArr[i * 2] = px;
        uvArr[i * 2 + 1] = py;
      }
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  }

  return geo;
}

export interface CsgTransformOpts {
  positionA?: [number, number, number];
  rotationA?: [number, number, number];
  scaleA?: [number, number, number];
  positionB?: [number, number, number];
  rotationB?: [number, number, number];
  scaleB?: [number, number, number];
  useGroups?: boolean;
}

/**
 * Performs a deterministic CSG boolean operation (`subtract` | `intersect` | `union`)
 * on two Three.js BufferGeometries with automatic attribute normalization & cleanup.
 */
export function csgBoolean(
  geoA: THREE.BufferGeometry,
  geoB: THREE.BufferGeometry,
  op: CsgOperation = 'subtract',
  opts: CsgTransformOpts = {},
  tracker?: ThreeResourceTracker
): THREE.BufferGeometry {
  const normA = normalizeForCsg(geoA);
  const normB = normalizeForCsg(geoB);

  const brushA = new Brush(normA);
  if (opts.positionA) brushA.position.set(...opts.positionA);
  if (opts.rotationA) brushA.rotation.set(...opts.rotationA);
  if (opts.scaleA) brushA.scale.set(...opts.scaleA);
  brushA.updateMatrixWorld(true);

  const brushB = new Brush(normB);
  if (opts.positionB) brushB.position.set(...opts.positionB);
  if (opts.rotationB) brushB.rotation.set(...opts.rotationB);
  if (opts.scaleB) brushB.scale.set(...opts.scaleB);
  brushB.updateMatrixWorld(true);

  const evaluator = new Evaluator();
  evaluator.useGroups = Boolean(opts.useGroups);
  evaluator.attributes = ['position', 'normal', 'uv'];

  const resultBrush = evaluator.evaluate(brushA, brushB, mapCsgOp(op));
  const outGeo = resultBrush.geometry.clone();
  outGeo.computeBoundingBox();
  outGeo.computeBoundingSphere();

  normA.dispose();
  normB.dispose();
  resultBrush.geometry.dispose();

  return tracker ? tracker.track(outGeo) : outGeo;
}

/**
 * Evaluates a CSG boolean between two positioned THREE.Mesh instances and returns
 * a clean THREE.Mesh with the resulting geometry tracked in `tracker`.
 */
export function csgMesh(
  meshA: THREE.Mesh,
  meshB: THREE.Mesh,
  op: CsgOperation = 'subtract',
  material?: THREE.Material,
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  meshA.updateMatrixWorld(true);
  meshB.updateMatrixWorld(true);

  const normA = normalizeForCsg(meshA.geometry);
  normA.applyMatrix4(meshA.matrixWorld);
  const normB = normalizeForCsg(meshB.geometry);
  normB.applyMatrix4(meshB.matrixWorld);

  const outGeo = csgBoolean(normA, normB, op, {}, tracker);
  normA.dispose();
  normB.dispose();

  const mat =
    material ??
    (Array.isArray(meshA.material) ? meshA.material[0] : meshA.material) ??
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.35, metalness: 0.2 });

  const mesh = new THREE.Mesh(outGeo, mat);
  mesh.castShadow = meshA.castShadow;
  mesh.receiveShadow = meshA.receiveShadow;
  return tracker ? tracker.track(mesh) : mesh;
}

export const csg = {
  normalizeForCsg,
  boolean: csgBoolean,
  mesh: csgMesh,
  Brush,
  Evaluator,
  MeshBVH,
  SUBTRACTION,
  ADDITION,
  INTERSECTION,
};
