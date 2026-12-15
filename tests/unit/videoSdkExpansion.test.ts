import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createStudioPostPipeline, PERF_LIMITS, vmVideo } from '../../src/video/sdk';

test('PERF_LIMITS centralizes safe memory and performance caps and is exposed on vmVideo', () => {
  assert.equal(vmVideo.perfLimits, PERF_LIMITS);
  assert.equal(PERF_LIMITS.MAX_REFLECTOR_RES, 1024);
  assert.equal(PERF_LIMITS.MAX_RD_GRID, 256);
  assert.equal(PERF_LIMITS.DEFAULT_MC_RES, 48);
  assert.equal(PERF_LIMITS.MAX_PHYSICS_BODIES, 120);
  assert.equal(PERF_LIMITS.MAX_PHYSICS_STEPS, 600);
});

test('New easing curves easeInBack and easeInOutBack respect boundary invariants', () => {
  assert.ok(typeof vmVideo.easing.easeInBack === 'function');
  assert.ok(typeof vmVideo.easing.easeInOutBack === 'function');
  assert.ok(Math.abs(vmVideo.easing.easeInBack(0)) < 1e-6);
  assert.ok(Math.abs(vmVideo.easing.easeInBack(1) - 1) < 1e-6);
  assert.ok(vmVideo.easing.easeInBack(0.25) < 0, 'easeInBack should anticipate below 0');
  assert.ok(Math.abs(vmVideo.easing.easeInOutBack(0)) < 1e-6);
  assert.ok(Math.abs(vmVideo.easing.easeInOutBack(1) - 1) < 1e-6);
  assert.ok(Math.abs(vmVideo.easing.easeInOutBack(0.5) - 0.5) < 1e-6);
});

test('CSG boolean subtraction produces valid non-empty normalized BufferGeometry and tracks cleanup', () => {
  const tracker = new vmVideo.three.ThreeResourceTracker();
  const box = new THREE.BoxGeometry(2, 2, 2);
  const sphere = new THREE.SphereGeometry(1.15, 16, 12);

  const carved = vmVideo.csg.boolean(box, sphere, 'subtract', { positionB: [0.3, 0.2, 0] }, tracker);
  const posAttr = carved.getAttribute('position');
  const normAttr = carved.getAttribute('normal');
  const uvAttr = carved.getAttribute('uv');

  assert.ok(posAttr && posAttr.count > 36, 'CSG subtraction should produce carved triangles');
  assert.ok(normAttr && normAttr.count === posAttr.count);
  assert.ok(uvAttr && uvAttr.count === posAttr.count);

  box.dispose();
  sphere.dispose();
  tracker.disposeAll();
});

test('Voronoi generator is deterministic across runs and extrudes valid 3D cell group', () => {
  const d1 = vmVideo.voronoi.generate({ count: 18, width: 1000, height: 1000, seed: 1234, relaxIterations: 2 });
  const d2 = vmVideo.voronoi.generate({ count: 18, width: 1000, height: 1000, seed: 1234, relaxIterations: 2 });

  assert.equal(d1.cells.length, 18);
  assert.equal(d2.cells.length, 18);
  assert.ok(Math.abs(d1.cells[0].cx - d2.cells[0].cx) < 1e-9);
  assert.ok(Math.abs(d1.cells[0].cy - d2.cells[0].cy) < 1e-9);

  // Preserve small custom aspect ratios accurately
  const dSmall = vmVideo.voronoi.generate({ count: 12, width: 16, height: 9, seed: 7 });
  assert.equal(dSmall.width, 16);
  assert.equal(dSmall.height, 9);

  const tracker = new vmVideo.three.ThreeResourceTracker();
  const group = vmVideo.voronoi.createExtrudedGroup(d1, { worldWidth: 6, depth: 0.2 }, tracker);
  assert.equal(group.children.length, 18);

  const groupBox = new THREE.Box3().setFromObject(group);
  assert.ok(!groupBox.isEmpty(), 'Voronoi group Box3 must be non-empty');
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  groupBox.getCenter(center);
  groupBox.getSize(size);
  assert.ok(Math.abs(center.x) < 0.08 && Math.abs(center.y) < 0.08 && Math.abs(center.z) < 1e-5, 'Voronoi group must center around (0,0,0)');
  assert.ok(size.x > 5.5 && size.y > 5.5 && size.z > 0.2, 'Voronoi group must span expected XY/+Z volume');

  const firstMesh = group.children[0] as import('three').Mesh;
  assert.ok(firstMesh.geometry.boundingBox && !firstMesh.geometry.boundingBox.isEmpty(), 'Voronoi extruded geometry must have valid non-empty bounds facing XY/+Z');
  const normAttr = firstMesh.geometry.getAttribute('normal');
  assert.ok(normAttr && normAttr.count > 0, 'Voronoi geometry must compute vertex normals');
  let maxZ = -Infinity;
  let minZ = Infinity;
  for (let i = 0; i < normAttr.count; i++) {
    const nz = normAttr.getZ(i);
    if (nz > maxZ) maxZ = nz;
    if (nz < minZ) minZ = nz;
  }
  assert.ok(maxZ > 0.9 && minZ < -0.9, 'Voronoi extruded shards must have outward +Z front caps and -Z back caps');
  tracker.disposeAll();
});

test('Baked cannon-es physics is O(1) deterministic across arbitrary random frame seeks', () => {
  const baked = vmVideo.physics.bakeRigidBodySim({
    durationSec: 2.0,
    stepRate: 60,
    gravity: [0, -9.8, 0],
    groundY: 0,
    bodies: [
      { shape: { kind: 'sphere', radius: 0.4 }, mass: 1, position: [0, 3.0, 0] },
      { shape: { kind: 'box', halfExtents: [0.35, 0.35, 0.35] }, mass: 1.5, position: [0.2, 4.5, 0.1] },
    ],
  });

  assert.equal(baked.bodyCount, 2);
  assert.ok(baked.totalSteps <= PERF_LIMITS.MAX_PHYSICS_STEPS);

  const s1 = baked.sampleBody(0, 0.75);
  const pos1 = s1.position.clone();
  const quat1 = s1.quaternion.clone();

  // Seek backwards, forwards, and return to exact timestamp 0.75
  baked.sampleBody(0, 1.9);
  baked.sampleBody(0, 0.05);
  baked.sampleBody(1, 1.2);
  const s2 = baked.sampleBody(0, 0.75);

  assert.ok(pos1.distanceTo(s2.position) < 1e-7, 'Random seek must produce identical position');
  assert.ok(Math.abs(quat1.dot(s2.quaternion)) > 0.999999, 'Random seek must produce identical quaternion');
  assert.ok(pos1.y < 3.0, 'Gravity should pull sphere downward');
});

test('Procedural PBR texture bank enforces SRGB albedo, linear normal/roughness, and determinism', () => {
  const tracker = new vmVideo.three.ThreeResourceTracker();
  const t1 = vmVideo.textures.createPbrTextureSet('veined-marble', { size: 64, seed: 77 }, tracker);
  const t2 = vmVideo.textures.createPbrTextureSet('veined-marble', { size: 64, seed: 77 }, tracker);

  assert.equal(t1.size, 64);
  assert.equal(t1.map.colorSpace, THREE.SRGBColorSpace);
  assert.equal(t1.normalMap.colorSpace, THREE.NoColorSpace);
  assert.equal(t1.roughnessMap.colorSpace, THREE.NoColorSpace);

  const d1 = t1.map.image.data as Uint8Array;
  const d2 = t2.map.image.data as Uint8Array;
  assert.equal(d1.length, 64 * 64 * 4);
  assert.deepEqual(Array.from(d1.slice(0, 64)), Array.from(d2.slice(0, 64)));

  const mat = vmVideo.textures.createPbrMaterial('brushed-brass', { size: 64, seed: 91 }, tracker);
  assert.ok(mat.map && mat.normalMap && mat.roughnessMap);
  assert.ok(mat.metalness > 0.8);
  tracker.disposeAll();
});

test('Bio-sims enforce MAX_RD_GRID cap, periodic seamless simplex/membrane wrap, and L-System generation', () => {
  const tracker = new vmVideo.three.ThreeResourceTracker();

  // Reaction-diffusion grid cap & LinearFilter upscaling
  const rd = vmVideo.bio.bakeReactionDiffusion(
    { gridSize: 512, iterations: 12, seed: 42 },
    tracker
  );
  assert.equal(rd.gridSize, PERF_LIMITS.MAX_RD_GRID);
  assert.equal(rd.albedoMap.magFilter, THREE.LinearFilter);
  assert.equal(rd.heightMap.colorSpace, THREE.NoColorSpace);

  // Periodic simplex noise exact 2π loop wrap
  const noise = vmVideo.bio.createSimplexNoise(99);
  const p0 = noise.periodicNoise3D(1.2, -0.5, 0, 1.5);
  const pEnd = noise.periodicNoise3D(1.2, -0.5, Math.PI * 2, 1.5);
  assert.ok(Math.abs(p0 - pEnd) < 1e-9, 'periodicNoise3D must loop seamlessly at 2π');

  // Harmonic membrane periodic wrap
  const mem = vmVideo.bio.createHarmonicMembrane({ segX: 16, segZ: 12 }, tracker);
  mem.update(0);
  const yStart = (mem.mesh.geometry.getAttribute('position') as THREE.BufferAttribute).getY(20);
  mem.update(Math.PI * 2);
  const yEnd = (mem.mesh.geometry.getAttribute('position') as THREE.BufferAttribute).getY(20);
  assert.ok(Math.abs(yStart - yEnd) < 1e-6, 'Harmonic membrane must loop seamlessly at 2π');

  // L-System botanical generator
  const lsys = vmVideo.bio.generateLSystem({ iterations: 2, seed: 101 });
  assert.ok(lsys.segments.length > 0 && lsys.segments.length <= PERF_LIMITS.MAX_LSYSTEM_SEGMENTS);
  const lsysGroup = lsys.toGroup(new THREE.MeshBasicMaterial(), tracker);
  assert.equal(lsysGroup.children.length, 1);

  tracker.disposeAll();
});

test('Commercial kits, 3D transitions, and Three.js addons construct and track cleanly', () => {
  const tracker = new vmVideo.three.ThreeResourceTracker();

  assert.ok(vmVideo.three.MarchingCubes);
  assert.ok(vmVideo.three.SVGLoader);
  assert.ok(vmVideo.three.Reflector);
  assert.ok(vmVideo.three.BokehPass);
  assert.ok(vmVideo.three.RectAreaLightUniformsLib);
  assert.equal(typeof vmVideo.three.extrudeSvgPaths, 'function');
  assert.equal(typeof vmVideo.three.createReflectiveFloor, 'function');
  assert.equal(typeof vmVideo.three.createMarchingCubesField, 'function');

  const pedestal = vmVideo.kits.createProductPedestal({ shape: 'cylinder' }, tracker);
  const col = vmVideo.kits.createFlutedColumn({ flutes: 16 }, tracker);
  const cyc = vmVideo.kits.createCycloramaSweep({}, tracker);
  const arch = vmVideo.kits.createArchitecturalArch({}, tracker);
  const lightbox = vmVideo.kits.createStudioLightbox({}, tracker);
  const frond = vmVideo.kits.createBotanicalFrond({ leafPairs: 8 }, tracker);
  const prism = vmVideo.kits.createOpticalPrism({}, tracker);
  const caustic = vmVideo.kits.createCausticPlane({}, tracker);
  caustic.update(Math.PI * 0.5);

  assert.ok(pedestal.children.length >= 1);
  assert.ok(col.geometry.getAttribute('position').count > 0);
  assert.ok(cyc.geometry.getAttribute('position').count > 0);
  assert.ok(arch.geometry.getAttribute('position').count > 0);
  assert.ok(lightbox.children.length >= 2);
  assert.ok(frond.children.length >= 16);
  assert.ok(prism.geometry.getAttribute('position').count > 0);
  assert.equal(caustic.uniforms.uPhase.value, Math.PI * 0.5);

  const shutter = vmVideo.transitions.createTransitionShutter3D(
    { style: 'louvers', count: 8 },
    tracker
  );
  shutter.update(0.5);
  assert.equal(shutter.panels.length, 8);

  tracker.disposeAll();
});

test('createStudioPostPipeline unifies postProcessing.ts export, uses WebGL2 MSAA up to 4K, and provides ready promise', async () => {
  assert.equal(createStudioPostPipeline, vmVideo.three.createStudioPostPipeline);

  const rendererStub = {
    capabilities: { isWebGL2: true, maxSamples: 4 },
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    setClearColor() {},
    clear() {},
    render() {},
    setSize() {},
    getPixelRatio() {
      return 1;
    },
    getDrawingBufferSize(target: THREE.Vector2) {
      return target.set(3840, 2160);
    },
  } as unknown as THREE.WebGLRenderer;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);

  const transparentPipe = createStudioPostPipeline({
    renderer: rendererStub,
    scene,
    camera,
    width: 3840,
    height: 2160,
    backgroundMode: 'transparent',
  });
  assert.ok(transparentPipe.ready instanceof Promise);
  await transparentPipe.ready;
  transparentPipe.dispose();

  const fs = await import('node:fs');
  const path = await import('node:path');
  const threeHelpersSrc = fs.readFileSync(path.resolve('src/video/sdk/threeHelpers.ts'), 'utf8');
  assert.equal(threeHelpersSrc.includes('FXAAShader'), false, 'Legacy FXAA pipeline must not shadow postProcessing.ts');
  const postSrc = fs.readFileSync(path.resolve('src/video/sdk/postProcessing.ts'), 'utf8');
  assert.ok(postSrc.includes('Math.max(width, height) <= 4096'), 'MSAA should cover up to 4096 on both axes');
});
