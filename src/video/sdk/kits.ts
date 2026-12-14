import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { csgBoolean } from './csg';
import { clamp, clamp01, seededRandom } from './mathAndMotion';
import type { ThreeResourceTracker } from './threeHelpers';

/* ============================================================================
 * 1. ARCHITECTURAL & PRODUCT STAGING KIT (3D)
 * ========================================================================== */

export function createProductPedestal(
  opts: {
    shape?: 'cylinder' | 'rounded-plinth' | 'stepped';
    radius?: number;
    height?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Group {
  const shape = opts.shape ?? 'cylinder';
  const radius = opts.radius ?? 1.4;
  const height = opts.height ?? 1.2;
  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({
      color: 0xebe6de,
      roughness: 0.32,
      metalness: 0.04,
      clearcoat: 0.25,
    });
  if (!opts.material && tracker) tracker.track(mat);

  const group = new THREE.Group();
  if (shape === 'rounded-plinth') {
    const geo = new RoundedBoxGeometry(radius * 2, height, radius * 2, 4, Math.min(0.18, radius * 0.14));
    if (tracker) tracker.track(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = height * 0.5;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  } else if (shape === 'stepped') {
    const baseGeo = new THREE.CylinderGeometry(radius * 1.22, radius * 1.26, height * 0.22, 64);
    const topGeo = new THREE.CylinderGeometry(radius, radius * 1.03, height * 0.78, 64);
    if (tracker) {
      tracker.track(baseGeo);
      tracker.track(topGeo);
    }
    const base = new THREE.Mesh(baseGeo, mat);
    base.position.y = height * 0.11;
    base.receiveShadow = true;
    base.castShadow = true;
    const top = new THREE.Mesh(topGeo, mat);
    top.position.y = height * 0.22 + height * 0.39;
    top.receiveShadow = true;
    top.castShadow = true;
    group.add(base, top);
  } else {
    const geo = new THREE.CylinderGeometry(radius, radius, height, 64);
    if (tracker) tracker.track(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = height * 0.5;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return tracker ? tracker.track(group) : group;
}

export function createFlutedColumn(
  opts: {
    radius?: number;
    height?: number;
    flutes?: number;
    fluteDepth?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const radius = opts.radius ?? 0.65;
  const height = opts.height ?? 4.2;
  const flutes = clamp(Math.round(opts.flutes ?? 16), 6, 36);
  const fluteDepth = opts.fluteDepth ?? radius * 0.09;
  const radialSegs = flutes * 6;

  const geo = new THREE.CylinderGeometry(radius, radius, height, radialSegs, 1);
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 1e-4) {
      const ang = Math.atan2(z, x);
      const groove = Math.cos(ang * flutes) * 0.5 + 0.5;
      const nextR = r - groove * fluteDepth;
      pos.setX(i, (x / r) * nextR);
      pos.setZ(i, (z / r) * nextR);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({ color: 0xe8e4dc, roughness: 0.35, metalness: 0.05 });
  if (tracker) {
    tracker.track(geo);
    if (!opts.material) tracker.track(mat);
  }
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return tracker ? tracker.track(mesh) : mesh;
}

/**
 * Seamless photographic studio cyclorama infinity wall (curved L-sweep).
 */
export function createCycloramaSweep(
  opts: {
    width?: number;
    floorDepth?: number;
    wallHeight?: number;
    curveRadius?: number;
    color?: THREE.ColorRepresentation;
    roughness?: number;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const width = opts.width ?? 22;
  const floorDepth = opts.floorDepth ?? 10;
  const wallHeight = opts.wallHeight ?? 10;
  const curveRadius = Math.min(opts.curveRadius ?? 3.2, floorDepth * 0.6, wallHeight * 0.6);

  const profile: Array<[number, number]> = [];
  profile.push([floorDepth, 0]);
  profile.push([curveRadius, 0]);
  const arcSegs = 20;
  for (let i = 1; i <= arcSegs; i++) {
    const a = (i / arcSegs) * (Math.PI * 0.5);
    const z = curveRadius - Math.sin(a) * curveRadius;
    const y = curveRadius - Math.cos(a) * curveRadius;
    profile.push([z, y]);
  }
  profile.push([0, wallHeight]);

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const halfW = width * 0.5;

  for (let i = 0; i < profile.length; i++) {
    const [z, y] = profile[i];
    const v = i / (profile.length - 1);
    positions.push(-halfW, y, z, halfW, y, z);
    uvs.push(0, v, 1, v);
    if (i < profile.length - 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xe8e6e1,
    roughness: opts.roughness ?? 0.88,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  if (tracker) {
    tracker.track(geo);
    tracker.track(mat);
  }
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  return tracker ? tracker.track(mesh) : mesh;
}

/**
 * Architectural cutout wall with a precision CSG arch opening (`three-bvh-csg`).
 */
export function createArchitecturalArch(
  opts: {
    width?: number;
    height?: number;
    depth?: number;
    openingWidth?: number;
    openingHeight?: number;
    material?: THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const width = opts.width ?? 4.6;
  const height = opts.height ?? 5.2;
  const depth = opts.depth ?? 0.7;
  const openW = Math.min(width * 0.72, opts.openingWidth ?? width * 0.52);
  const openH = Math.min(height * 0.78, opts.openingHeight ?? height * 0.64);
  const archR = openW * 0.5;
  const rectH = Math.max(0.2, openH - archR);

  const wallGeo = new THREE.BoxGeometry(width, height, depth);
  const rectCut = new THREE.BoxGeometry(openW, rectH + 0.1, depth * 1.4);
  const cylCut = new THREE.CylinderGeometry(archR, archR, depth * 1.4, 32);
  cylCut.rotateX(Math.PI / 2);

  const step1 = csgBoolean(
    wallGeo,
    rectCut,
    'subtract',
    { positionB: [0, -height * 0.5 + rectH * 0.5 - 0.05, 0] }
  );
  const finalGeo = csgBoolean(
    step1,
    cylCut,
    'subtract',
    { positionB: [0, -height * 0.5 + rectH, 0] },
    tracker
  );

  wallGeo.dispose();
  rectCut.dispose();
  cylCut.dispose();
  step1.dispose();

  const mat =
    opts.material ??
    new THREE.MeshPhysicalMaterial({ color: 0xe9e4dc, roughness: 0.52, metalness: 0.02 });
  if (!opts.material && tracker) tracker.track(mat);

  const mesh = new THREE.Mesh(finalGeo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return tracker ? tracker.track(mesh) : mesh;
}

export function createStudioLightbox(
  opts: {
    width?: number;
    height?: number;
    color?: THREE.ColorRepresentation;
    emissiveIntensity?: number;
    frameColor?: THREE.ColorRepresentation;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Group {
  const width = opts.width ?? 3.6;
  const height = opts.height ?? 2.0;
  const group = new THREE.Group();

  const frameGeo = new RoundedBoxGeometry(width + 0.18, height + 0.18, 0.16, 3, 0.04);
  const frameMat = new THREE.MeshStandardMaterial({
    color: opts.frameColor ?? 0x1e2430,
    roughness: 0.45,
    metalness: 0.65,
  });
  const panelGeo = new THREE.PlaneGeometry(width, height);
  const panelMat = new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xfff7ed,
    emissive: new THREE.Color(opts.color ?? 0xfff7ed),
    emissiveIntensity: opts.emissiveIntensity ?? 1.4,
    roughness: 0.25,
    metalness: 0,
  });

  if (tracker) {
    tracker.track(frameGeo);
    tracker.track(frameMat);
    tracker.track(panelGeo);
    tracker.track(panelMat);
  }

  const frame = new THREE.Mesh(frameGeo, frameMat);
  const panel = new THREE.Mesh(panelGeo, panelMat);
  panel.position.z = 0.085;
  group.add(frame, panel);
  return tracker ? tracker.track(group) : group;
}

/* ============================================================================
 * 2. TYPOGRAPHY-FREE KINETIC HUD & DATA VISUALS KIT (2D Canvas)
 * ========================================================================== */

export function drawKineticHudRing(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  phase: number,
  opts: {
    primaryColor?: string;
    secondaryColor?: string;
    ticks?: number;
    lineWidth?: number;
    opacity?: number;
  } = {}
): void {
  const primary = opts.primaryColor ?? '#38BDF8';
  const secondary = opts.secondaryColor ?? 'rgba(148, 163, 184, 0.45)';
  const ticks = clamp(Math.round(opts.ticks ?? 36), 8, 96);
  const lw = opts.lineWidth ?? 2;

  ctx.save();
  ctx.globalAlpha = opts.opacity ?? 1;
  ctx.translate(cx, cy);

  // Outer dashed precision ring
  ctx.save();
  ctx.rotate(phase);
  ctx.strokeStyle = secondary;
  ctx.lineWidth = lw * 0.75;
  ctx.setLineDash([8, 10]);
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Counter-rotating sweeping telemetry arcs
  ctx.save();
  ctx.rotate(-phase * 2);
  ctx.strokeStyle = primary;
  ctx.lineWidth = lw * 1.4;
  ctx.lineCap = 'round';
  for (let i = 0; i < 3; i++) {
    const start = (i * Math.PI * 2) / 3;
    ctx.beginPath();
    ctx.arc(0, 0, radius * 0.84, start, start + Math.PI * 0.36);
    ctx.stroke();
  }
  ctx.restore();

  // Radial calibration ticks (100% typography-free)
  ctx.strokeStyle = primary;
  for (let i = 0; i < ticks; i++) {
    const a = (i / ticks) * Math.PI * 2 + phase * 0.5;
    const major = i % 6 === 0;
    const r0 = radius * (major ? 0.66 : 0.71);
    const r1 = radius * 0.76;
    ctx.globalAlpha = (opts.opacity ?? 1) * (major ? 0.92 : 0.4);
    ctx.lineWidth = major ? lw : lw * 0.65;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
    ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
    ctx.stroke();
  }
  ctx.restore();
}

export function drawTelemetryEqualizer(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  phase: number,
  opts: {
    bars?: number;
    colorA?: string;
    colorB?: string;
    gap?: number;
    seed?: number;
  } = {}
): void {
  const bars = clamp(Math.round(opts.bars ?? 24), 4, 96);
  const gap = opts.gap ?? 5;
  const barW = Math.max(2, (width - gap * (bars - 1)) / bars);
  const rand = seededRandom(opts.seed ?? 6061);

  ctx.save();
  const grad = ctx.createLinearGradient(x, y + height, x, y);
  grad.addColorStop(0, opts.colorA ?? '#0EA5E9');
  grad.addColorStop(1, opts.colorB ?? '#A78BFA');
  ctx.fillStyle = grad;

  for (let i = 0; i < bars; i++) {
    const freq = 1 + (i % 3);
    const offset = rand() * Math.PI * 2;
    const norm = 0.2 + 0.75 * (0.5 + 0.5 * Math.sin(phase * freq + offset + i * 0.35));
    const bh = Math.max(4, norm * height);
    const bx = x + i * (barW + gap);
    ctx.beginPath();
    ctx.roundRect(bx, y + height - bh, barW, bh, Math.min(barW * 0.5, 4));
    ctx.fill();
  }
  ctx.restore();
}

export function drawDataNodeGraph(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  phase: number,
  opts: {
    nodeCount?: number;
    nodeColor?: string;
    edgeColor?: string;
    seed?: number;
  } = {}
): void {
  const count = clamp(Math.round(opts.nodeCount ?? 14), 4, 48);
  const rand = seededRandom(opts.seed ?? 7171);
  const nodes: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < count; i++) {
    const bx = x + (0.08 + rand() * 0.84) * width;
    const by = y + (0.08 + rand() * 0.84) * height;
    const ox = Math.cos(phase + i * 1.1) * width * 0.018;
    const oy = Math.sin(phase * 2 + i * 0.9) * height * 0.018;
    nodes.push({ x: bx + ox, y: by + oy, r: 4 + rand() * 5 });
  }

  ctx.save();
  ctx.strokeStyle = opts.edgeColor ?? 'rgba(56, 189, 248, 0.32)';
  ctx.lineWidth = 1.5;
  const maxDist = Math.hypot(width, height) * 0.32;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
      if (d < maxDist) {
        ctx.globalAlpha = clamp01(1 - d / maxDist) * 0.75;
        ctx.beginPath();
        ctx.moveTo(nodes[i].x, nodes[i].y);
        ctx.lineTo(nodes[j].x, nodes[j].y);
        ctx.stroke();
      }
    }
  }

  ctx.globalAlpha = 1;
  ctx.fillStyle = opts.nodeColor ?? '#38BDF8';
  for (const n of nodes) {
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

export function drawMinimalChartCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  phase: number,
  opts: {
    lineColor?: string;
    fillColor?: string;
    cardFill?: string;
    borderColor?: string;
    seed?: number;
  } = {}
): void {
  const rand = seededRandom(opts.seed ?? 9191);
  ctx.save();
  ctx.fillStyle = opts.cardFill ?? 'rgba(15, 23, 42, 0.78)';
  ctx.strokeStyle = opts.borderColor ?? 'rgba(148, 163, 184, 0.24)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 16);
  ctx.fill();
  ctx.stroke();

  // Horizontal subtle grid lines (zero text!)
  const pad = Math.min(width, height) * 0.14;
  const gx = x + pad;
  const gy = y + pad;
  const gw = width - pad * 2;
  const gh = height - pad * 2;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const ly = gy + (gh * i) / 3;
    ctx.beginPath();
    ctx.moveTo(gx, ly);
    ctx.lineTo(gx + gw, ly);
    ctx.stroke();
  }

  const pts = 14;
  const coords: Array<[number, number]> = [];
  for (let i = 0; i < pts; i++) {
    const u = i / (pts - 1);
    const base = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(u * Math.PI * 2.4 + phase + rand() * 0.2));
    coords.push([gx + u * gw, gy + gh * (1 - base)]);
  }

  ctx.beginPath();
  ctx.moveTo(coords[0][0], gy + gh);
  for (const [px, py] of coords) ctx.lineTo(px, py);
  ctx.lineTo(coords[coords.length - 1][0], gy + gh);
  ctx.closePath();
  ctx.fillStyle = opts.fillColor ?? 'rgba(56, 189, 248, 0.18)';
  ctx.fill();

  ctx.beginPath();
  coords.forEach(([px, py], idx) => (idx === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
  ctx.strokeStyle = opts.lineColor ?? '#38BDF8';
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();
}

/* ============================================================================
 * 3. BOTANICAL / ORGANIC & OPTICAL VFX KIT (3D)
 * ========================================================================== */

export function createBotanicalFrond(
  opts: {
    length?: number;
    leafPairs?: number;
    arch?: number;
    leafColor?: THREE.ColorRepresentation;
    roughness?: number;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Group {
  const length = opts.length ?? 3.8;
  const leafPairs = clamp(Math.round(opts.leafPairs ?? 11), 4, 24);
  const arch = opts.arch ?? 0.65;

  const mat = new THREE.MeshPhysicalMaterial({
    color: opts.leafColor ?? 0x3b6e52,
    roughness: opts.roughness ?? 0.42,
    metalness: 0.02,
    clearcoat: 0.18,
    side: THREE.DoubleSide,
  });
  if (tracker) tracker.track(mat);

  const group = new THREE.Group();
  const spinePts: THREE.Vector3[] = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    spinePts.push(new THREE.Vector3(0, t * length, Math.sin(t * Math.PI * 0.65) * arch));
  }
  const spineCurve = new THREE.CatmullRomCurve3(spinePts);
  const spineGeo = new THREE.TubeGeometry(spineCurve, 24, 0.024, 8, false);
  if (tracker) tracker.track(spineGeo);
  group.add(new THREE.Mesh(spineGeo, mat));

  // Stylized leaf blade shape
  const leafShape = new THREE.Shape();
  leafShape.moveTo(0, 0);
  leafShape.bezierCurveTo(0.28, 0.18, 0.34, 0.65, 0, 1.0);
  leafShape.bezierCurveTo(-0.34, 0.65, -0.28, 0.18, 0, 0);
  const leafGeo = new THREE.ShapeGeometry(leafShape, 12);
  if (tracker) tracker.track(leafGeo);

  for (let i = 1; i <= leafPairs; i++) {
    const u = 0.14 + (i / (leafPairs + 1)) * 0.8;
    const pt = spineCurve.getPoint(u);
    const scale = Math.sin(u * Math.PI) * 0.82 + 0.18;
    for (const side of [-1, 1]) {
      const leaf = new THREE.Mesh(leafGeo, mat);
      leaf.position.copy(pt);
      leaf.scale.set(scale * 0.55, scale * 0.85, 1);
      leaf.rotation.set(0.22 * u, side * 0.28, -side * (1.05 - u * 0.35));
      leaf.castShadow = true;
      group.add(leaf);
    }
  }
  return tracker ? tracker.track(group) : group;
}

export function createOpticalPrism(
  opts: {
    radius?: number;
    length?: number;
    ior?: number;
    dispersion?: number;
    tint?: THREE.ColorRepresentation;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Mesh {
  const radius = opts.radius ?? 1.1;
  const length = opts.length ?? 3.2;
  const geo = new THREE.CylinderGeometry(radius, radius, length, 3, 1);
  geo.rotateZ(Math.PI / 2);

  const mat = new THREE.MeshPhysicalMaterial({
    color: opts.tint ?? 0xffffff,
    roughness: 0.04,
    metalness: 0.0,
    transmission: 0.96,
    thickness: radius * 1.6,
    ior: opts.ior ?? 1.54,
    iridescence: opts.dispersion ?? 0.65,
    iridescenceIOR: 1.38,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
  });

  if (tracker) {
    tracker.track(geo);
    tracker.track(mat);
  }
  const mesh = new THREE.Mesh(geo, mat);
  return tracker ? tracker.track(mesh) : mesh;
}

export interface CausticPlaneHandle {
  mesh: THREE.Mesh;
  uniforms: { uPhase: { value: number }; uColor: { value: THREE.Color }; uIntensity: { value: number } };
  update: (phase: number) => void;
}

export function createCausticPlane(
  opts: {
    width?: number;
    height?: number;
    color?: THREE.ColorRepresentation;
    intensity?: number;
    additive?: boolean;
  } = {},
  tracker?: ThreeResourceTracker
): CausticPlaneHandle {
  const geo = new THREE.PlaneGeometry(opts.width ?? 10, opts.height ?? 10, 1, 1);
  const uniforms = {
    uPhase: { value: 0 },
    uColor: { value: new THREE.Color(opts.color ?? 0x7dd3fc) },
    uIntensity: { value: opts.intensity ?? 0.85 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: opts.additive !== false ? THREE.AdditiveBlending : THREE.NormalBlending,
    side: THREE.DoubleSide,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uPhase;
      uniform vec3 uColor;
      uniform float uIntensity;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 6.0;
        float acc = 0.0;
        for (int i = 0; i < 4; i++) {
          float fi = float(i) + 1.0;
          vec2 q = p * fi * 0.65;
          float w = sin(q.x + cos(q.y + uPhase) * 1.4) + cos(q.y - sin(q.x - uPhase) * 1.4);
          acc += 1.0 / (1.0 + abs(w) * 7.5);
        }
        float edge = smoothstep(0.5, 0.14, length(vUv - 0.5));
        float c = pow(clamp(acc * 0.34, 0.0, 1.0), 1.8) * edge * uIntensity;
        gl_FragColor = vec4(uColor * c, c);
      }
    `,
  });

  if (tracker) {
    tracker.track(geo);
    tracker.track(mat);
  }
  const mesh = new THREE.Mesh(geo, mat);
  if (tracker) tracker.track(mesh);

  return {
    mesh,
    uniforms,
    update: (phase: number) => {
      uniforms.uPhase.value = phase;
    },
  };
}

export const kits = {
  // Architectural & Product Staging
  createProductPedestal,
  createFlutedColumn,
  createCycloramaSweep,
  createArchitecturalArch,
  createStudioLightbox,
  // Typography-Free Kinetic HUD & Data Visuals
  drawKineticHudRing,
  drawTelemetryEqualizer,
  drawDataNodeGraph,
  drawMinimalChartCard,
  // Botanical / Organic & Optical VFX
  createBotanicalFrond,
  createOpticalPrism,
  createCausticPlane,
};
