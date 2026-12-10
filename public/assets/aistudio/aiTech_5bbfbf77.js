import * as THREE from 'three';

const SHIFT_CELLS = 10;
const NX = 84;
const NZ = 88;
const DX = 0.66;
const DZ = 0.60;
const PERIOD_L = SHIFT_CELLS * DZ; // 6.0 world units
const Z_NEAR = 8.2;

function getZBase(iz) {
  return Z_NEAR - iz * DZ;
}

function getXBase(ix) {
  return (ix - (NX - 1) * 0.5) * DX;
}

// Shared GLSL terrain height function — strictly periodic in zMat with period PERIOD_L (6.0)
// and in uPhase with period 2*PI so endless forward flyover loops seamlessly.
const TERRAIN_GLSL = /* glsl */ `
  const float PI = 3.14159265359;
  const float TWO_PI = 6.28318530718;
  const float PERIOD_L = 6.0;

  float terrainHeight(float x, float zMat, float phase) {
    float kz1 = TWO_PI / PERIOD_L;        // 1 cycle per 6.0 units
    float kz2 = (2.0 * TWO_PI) / PERIOD_L; // 2 cycles per 6.0 units

    // Central luminous data valley flanked by sweeping futuristic ridges
    float valleyProfile = 1.0 - 0.58 * exp(-x * x * 0.018);
    float outerLift = smoothstep(4.0, 22.0, abs(x)) * 1.45;

    float w1 = sin(x * 0.24 + zMat * kz1 + phase) * 0.95;
    float w2 = cos(x * 0.41 - zMat * kz1 + phase) * 0.62;
    float w3 = sin(x * 0.15 + zMat * kz2 - phase * 2.0) * 0.42;
    float micro = cos(x * 0.88 + zMat * kz2 + phase) * 0.16;

    return (w1 + w2 + w3 + micro) * valleyProfile + outerLift - 1.35;
  }

  float fogFactor(float zWorld) {
    // Smooth atmospheric dissipation into horizon fog
    return smoothstep(-39.0, -11.0, zWorld) * smoothstep(9.0, 4.2, zWorld);
  }
`;

const SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vDir = normalize(wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SKY_FRAG = /* glsl */ `
  uniform float uPhase;
  varying vec3 vDir;

  void main() {
    vec3 d = normalize(vDir);
    float horizon = exp(-pow((d.y + 0.03) * 6.5, 2.0));
    float wideGlow = exp(-pow((d.y + 0.02) * 2.4, 2.0));
    float centerBeam = exp(-pow(d.x * 2.1, 2.0)) * horizon;

    vec3 zenith = vec3(0.002, 0.005, 0.015);
    vec3 deepSapphire = vec3(0.008, 0.036, 0.105);
    vec3 horizonCyan = vec3(0.022, 0.115, 0.245);
    vec3 subtleAmber = vec3(0.18, 0.085, 0.022) * exp(-pow((d.x - 0.18 * sin(uPhase)) * 3.8, 2.0)) * horizon * 0.30;

    vec3 col = zenith + deepSapphire * wideGlow * 0.75 + horizonCyan * (horizon * 0.48 + centerBeam * 0.42) + subtleAmber;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const SURFACE_VERT = /* glsl */ `
  ${TERRAIN_GLSL}
  attribute float aZMat;
  uniform float uPhase;
  uniform float uZFrac;

  varying vec3 vWorldPos;
  varying vec3 vNormal;
  varying float vFog;
  varying float vRidge;

  void main() {
    float x = position.x;
    float zWorld = position.z + uZFrac;
    float zMat = aZMat;

    float y = terrainHeight(x, zMat, uPhase) - 0.05;
    float eps = 0.25;
    float hx = terrainHeight(x + eps, zMat, uPhase) - terrainHeight(x - eps, zMat, uPhase);
    float hz = terrainHeight(x, zMat + eps, uPhase) - terrainHeight(x, zMat - eps, uPhase);
    vec3 n = normalize(vec3(-hx / (2.0 * eps), 1.0, -hz / (2.0 * eps)));

    vNormal = n;
    vFog = fogFactor(zWorld);
    vRidge = smoothstep(-0.8, 1.2, y);

    vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SURFACE_FRAG = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec3 vNormal;
  varying float vFog;
  varying float vRidge;

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.4);

    vec3 darkGlass = vec3(0.003, 0.007, 0.020);
    vec3 cobaltSheen = vec3(0.016, 0.075, 0.22);

    vec3 col = darkGlass + cobaltSheen * (fresnel * 0.72 + vRidge * 0.16);
    float alpha = smoothstep(0.0, 0.22, vFog);

    gl_FragColor = vec4(col * alpha, alpha);
  }
`;

const FILAMENT_VERT = /* glsl */ `
  ${TERRAIN_GLSL}
  attribute float aZMat;
  attribute float aKind;
  uniform float uPhase;
  uniform float uZFrac;

  varying float vFog;
  varying float vPulse;
  varying float vAmberPulse;
  varying float vRidge;
  varying float vKind;

  void main() {
    float x = position.x;
    float zWorld = position.z + uZFrac;
    float zMat = aZMat;

    float y = terrainHeight(x, zMat, uPhase);
    vFog = fogFactor(zWorld);
    vRidge = smoothstep(-1.1, 1.2, y);
    vKind = aKind;

    float kz1 = TWO_PI / PERIOD_L;
    // Traveling periodic cyan neural pulse waves forward & outward
    float waveA = 0.5 + 0.5 * sin(zMat * kz1 * 1.0 + uPhase * 2.0 + x * 0.22);
    vPulse = pow(waveA, 8.0);

    // Secondary periodic amber synaptic surge
    float waveB = 0.5 + 0.5 * cos(x * 0.35 - zMat * kz1 + uPhase);
    vAmberPulse = pow(waveB, 14.0);

    vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FILAMENT_FRAG = /* glsl */ `
  varying float vFog;
  varying float vPulse;
  varying float vAmberPulse;
  varying float vRidge;
  varying float vKind;

  void main() {
    vec3 deepCobalt = vec3(0.05, 0.24, 0.62);
    vec3 electricCyan = vec3(0.16, 0.86, 1.25);
    vec3 amberGlow = vec3(1.45, 0.78, 0.22);

    float diagWeight = vKind > 0.5 ? 0.55 : 1.0;
    vec3 col = mix(deepCobalt, electricCyan, 0.22 + 0.45 * vRidge);
    col += electricCyan * vPulse * 1.15;
    col += amberGlow * vAmberPulse * 0.85;

    float alpha = vFog * diagWeight * (0.18 + 0.38 * vRidge + 0.44 * vPulse + 0.25 * vAmberPulse);
    gl_FragColor = vec4(col * alpha, alpha);
  }
`;

const NODE_VERT = /* glsl */ `
  ${TERRAIN_GLSL}
  attribute float aZMat;
  attribute float aIsAmber;
  attribute float aElevated;
  attribute float aSeed;
  attribute float aSize;

  uniform float uPhase;
  uniform float uZFrac;
  uniform float uHeight;

  varying float vIsAmber;
  varying float vAlpha;
  varying float vPulse;

  void main() {
    float x = position.x;
    float zWorld = position.z + uZFrac;
    float zMat = aZMat;

    float y = terrainHeight(x, zMat, uPhase) + aElevated;
    float fog = fogFactor(zWorld);

    float pulse = 0.65 + 0.35 * sin(uPhase * 2.0 + aSeed);
    vIsAmber = aIsAmber;
    vPulse = pulse;

    vec4 mvPos = modelViewMatrix * vec4(x, y, zWorld, 1.0);
    gl_Position = projectionMatrix * mvPos;

    float dist = max(-mvPos.z, 1.0);
    gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (18.0 / dist), 1.5, 42.0);
    vAlpha = fog * (0.55 + 0.45 * pulse);
  }
`;

const NODE_FRAG = /* glsl */ `
  varying float vIsAmber;
  varying float vAlpha;
  varying float vPulse;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r = length(c) * 2.0;
    if (r > 1.0) discard;

    float core = exp(-r * r * 14.0);
    float halo = exp(-r * r * 3.4) * 0.55;
    float intensity = core * 1.45 + halo;

    vec3 cyan = vec3(0.22, 0.90, 1.42);
    vec3 amber = vec3(1.65, 0.86, 0.22);
    vec3 col = mix(cyan, amber, vIsAmber) * (0.85 + 0.4 * vPulse);

    float alpha = intensity * vAlpha;
    gl_FragColor = vec4(col * alpha, alpha);
  }
`;

const TETHER_VERT = /* glsl */ `
  ${TERRAIN_GLSL}
  attribute float aZMat;
  attribute float aTopOffset;
  attribute float aIsAmber;
  attribute float aSeed;

  uniform float uPhase;
  uniform float uZFrac;

  varying float vIsAmber;
  varying float vAlpha;
  varying float vEnd;

  void main() {
    float x = position.x;
    float zWorld = position.z + uZFrac;
    float zMat = aZMat;

    float y = terrainHeight(x, zMat, uPhase) + aTopOffset;
    float fog = fogFactor(zWorld);

    vIsAmber = aIsAmber;
    vEnd = aTopOffset > 0.01 ? 1.0 : 0.0;
    vAlpha = fog * (0.45 + 0.35 * sin(uPhase * 2.0 + aSeed));

    vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const TETHER_FRAG = /* glsl */ `
  varying float vIsAmber;
  varying float vAlpha;
  varying float vEnd;

  void main() {
    vec3 cyan = vec3(0.2, 0.85, 1.25);
    vec3 amber = vec3(1.4, 0.82, 0.25);
    vec3 col = mix(cyan, amber, vIsAmber);
    float a = vAlpha * (0.25 + 0.55 * vEnd);
    gl_FragColor = vec4(col * a, a);
  }
`;

const ARC_VERT = /* glsl */ `
  ${TERRAIN_GLSL}
  attribute float aZMat;
  attribute float aArcU;
  attribute float aHeight;
  attribute float aIsAmber;
  attribute float aPhaseOffset;
  attribute float aSpeedMul;

  uniform float uPhase;
  uniform float uZFrac;

  varying float vArcU;
  varying float vIsAmber;
  varying float vPhaseOffset;
  varying float vSpeedMul;
  varying float vFog;

  void main() {
    float x = position.x;
    float zWorld = position.z + uZFrac;
    float zMat = aZMat;

    float baseH = terrainHeight(x, zMat, uPhase);
    float arch = sin(aArcU * 3.14159265) * aHeight;
    float y = baseH + arch;

    vArcU = aArcU;
    vIsAmber = aIsAmber;
    vPhaseOffset = aPhaseOffset;
    vSpeedMul = aSpeedMul;
    vFog = fogFactor(zWorld);

    vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const ARC_FRAG = /* glsl */ `
  uniform float uT;
  varying float vArcU;
  varying float vIsAmber;
  varying float vPhaseOffset;
  varying float vSpeedMul;
  varying float vFog;

  void main() {
    // Seamless traveling pulse packet along the data arc
    float head = fract(uT * vSpeedMul + vPhaseOffset);
    float d = abs(vArcU - head);
    d = min(d, 1.0 - d);
    float packet = exp(-d * d * 95.0);
    float trail = exp(-pow(fract(head - vArcU) * 4.5, 2.0)) * 0.45;
    float endFade = smoothstep(0.0, 0.08, vArcU) * smoothstep(1.0, 0.92, vArcU);

    vec3 cyan = vec3(0.22, 0.94, 1.45);
    vec3 amber = vec3(1.55, 0.9, 0.28);
    vec3 col = mix(cyan, amber, vIsAmber);

    float intensity = (0.14 + packet * 1.45 + trail) * endFade * vFog;
    gl_FragColor = vec4(col * intensity, intensity);
  }
`;

const DUST_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aSeed;
  attribute float aKind;
  uniform float uPhase;
  uniform float uHeight;
  varying float vAlpha;
  varying float vKind;

  void main() {
    vKind = aKind;
    vec3 pos = position;
    pos.x += sin(uPhase + aSeed) * 0.45;
    pos.y += cos(uPhase + aSeed * 1.3) * 0.25;
    pos.z += sin(uPhase * 2.0 + aSeed * 0.7) * 0.45;

    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float dist = max(-mvPos.z, 1.0);
    gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (10.0 / dist), 1.5, 16.0);
    vAlpha = (0.35 + 0.35 * sin(uPhase * 2.0 + aSeed)) * smoothstep(38.0, 12.0, dist);
  }
`;

const DUST_FRAG = /* glsl */ `
  varying float vAlpha;
  varying float vKind;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r = length(c) * 2.0;
    if (r > 1.0) discard;
    float glow = exp(-r * r * 5.0);
    vec3 col = vKind < 0.22 ? vec3(1.4, 0.85, 0.3) : vec3(0.32, 0.88, 1.35);
    gl_FragColor = vec4(col * glow * vAlpha, glow * vAlpha);
  }
`;

function hash2D(ix, modIz) {
  let h = ((ix * 374761393) ^ (modIz * 668265263)) >>> 0;
  h = ((h ^ (h >> 13)) * 1274126177) >>> 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

function modPos(n, m) {
  return ((n % m) + m) % m;
}

export function createAITechScene(width, height) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(44, width / height, 0.1, 120);
  camera.position.set(0, 3.65, 6.2);

  // 1. Sky & Horizon Atmospheric Dome
  const skyMat = new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false
  });
  const skyDome = new THREE.Mesh(new THREE.SphereGeometry(75, 48, 32), skyMat);
  skyDome.renderOrder = 0;
  scene.add(skyDome);

  // 2. Occluding Dark Glassy Terrain Surface
  const surfVertexCount = NX * NZ;
  const surfPos = new Float32Array(surfVertexCount * 3);
  const surfZMat = new Float32Array(surfVertexCount);
  const surfIndices = [];

  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      const idx = iz * NX + ix;
      surfPos[idx * 3] = getXBase(ix);
      surfPos[idx * 3 + 1] = 0;
      surfPos[idx * 3 + 2] = getZBase(iz);
      surfZMat[idx] = getZBase(iz);
    }
  }
  for (let iz = 0; iz < NZ - 1; iz++) {
    for (let ix = 0; ix < NX - 1; ix++) {
      const a = iz * NX + ix;
      const b = a + 1;
      const c = (iz + 1) * NX + ix;
      const d = c + 1;
      surfIndices.push(a, c, b, b, c, d);
    }
  }
  const surfGeo = new THREE.BufferGeometry();
  surfGeo.setAttribute('position', new THREE.BufferAttribute(surfPos, 3));
  const surfZMatAttr = new THREE.BufferAttribute(surfZMat, 1);
  surfZMatAttr.setUsage(THREE.DynamicDrawUsage);
  surfGeo.setAttribute('aZMat', surfZMatAttr);
  surfGeo.setIndex(surfIndices);

  const surfMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uZFrac: { value: 0 }
    },
    vertexShader: SURFACE_VERT,
    fragmentShader: SURFACE_FRAG,
    transparent: true,
    depthWrite: true
  });
  const surfMesh = new THREE.Mesh(surfGeo, surfMat);
  surfMesh.renderOrder = 1;
  scene.add(surfMesh);

  // 3. Neural Filament Network (LineSegments)
  const segList = [];
  const segMeta = []; // stores { ix, iz, kind } per segment vertex
  const pushSeg = (ix1, iz1, ix2, iz2, kind) => {
    segList.push(getXBase(ix1), 0, getZBase(iz1), getXBase(ix2), 0, getZBase(iz2));
    segMeta.push({ ix: ix1, iz: iz1, kind }, { ix: ix2, iz: iz2, kind });
  };

  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      if (ix + 1 < NX) pushSeg(ix, iz, ix + 1, iz, 0);
      if (iz + 1 < NZ) pushSeg(ix, iz, ix, iz + 1, 0);
      // Selective diagonal synaptic filaments periodic in SHIFT_CELLS
      if (ix + 1 < NX && iz + 1 < NZ) {
        const modIz = modPos(iz, SHIFT_CELLS);
        if ((ix + modIz) % 3 === 0) {
          pushSeg(ix, iz, ix + 1, iz + 1, 1);
        }
      }
    }
  }

  const lineVertCount = segMeta.length;
  const linePos = new Float32Array(segList);
  const lineZMat = new Float32Array(lineVertCount);
  const lineKind = new Float32Array(lineVertCount);
  for (let i = 0; i < lineVertCount; i++) {
    lineZMat[i] = getZBase(segMeta[i].iz);
    lineKind[i] = segMeta[i].kind;
  }

  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
  const lineZMatAttr = new THREE.BufferAttribute(lineZMat, 1);
  lineZMatAttr.setUsage(THREE.DynamicDrawUsage);
  lineGeo.setAttribute('aZMat', lineZMatAttr);
  lineGeo.setAttribute('aKind', new THREE.BufferAttribute(lineKind, 1));

  const lineMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uZFrac: { value: 0 }
    },
    vertexShader: FILAMENT_VERT,
    fragmentShader: FILAMENT_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const lineMesh = new THREE.LineSegments(lineGeo, lineMat);
  lineMesh.renderOrder = 2;
  scene.add(lineMesh);

  // 4. Glowing Neural Nodes + Elevated Synaptic Tethers
  const nodeIndices = [];
  const tetherMeta = [];
  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      // Grid nodes + elevated nodes
      nodeIndices.push({ ix, iz, elevated: 0 });
      // Elevated synaptic node every ~7th cell periodically
      if (ix % 4 === 1 && iz % 2 === 0) {
        nodeIndices.push({ ix, iz, elevated: 1 });
        tetherMeta.push({ ix, iz, top: 0 }, { ix, iz, top: 1 });
      }
    }
  }

  const nodeCount = nodeIndices.length;
  const nodePos = new Float32Array(nodeCount * 3);
  const nodeZMat = new Float32Array(nodeCount);
  const nodeAmber = new Float32Array(nodeCount);
  const nodeElev = new Float32Array(nodeCount);
  const nodeSeed = new Float32Array(nodeCount);
  const nodeSize = new Float32Array(nodeCount);

  for (let i = 0; i < nodeCount; i++) {
    const n = nodeIndices[i];
    nodePos[i * 3] = getXBase(n.ix);
    nodePos[i * 3 + 1] = 0;
    nodePos[i * 3 + 2] = getZBase(n.iz);
  }

  const nodeGeo = new THREE.BufferGeometry();
  nodeGeo.setAttribute('position', new THREE.BufferAttribute(nodePos, 3));
  const nodeZMatAttr = new THREE.BufferAttribute(nodeZMat, 1);
  const nodeAmberAttr = new THREE.BufferAttribute(nodeAmber, 1);
  const nodeElevAttr = new THREE.BufferAttribute(nodeElev, 1);
  const nodeSeedAttr = new THREE.BufferAttribute(nodeSeed, 1);
  const nodeSizeAttr = new THREE.BufferAttribute(nodeSize, 1);
  for (const attr of [nodeZMatAttr, nodeAmberAttr, nodeElevAttr, nodeSeedAttr, nodeSizeAttr]) {
    attr.setUsage(THREE.DynamicDrawUsage);
  }
  nodeGeo.setAttribute('aZMat', nodeZMatAttr);
  nodeGeo.setAttribute('aIsAmber', nodeAmberAttr);
  nodeGeo.setAttribute('aElevated', nodeElevAttr);
  nodeGeo.setAttribute('aSeed', nodeSeedAttr);
  nodeGeo.setAttribute('aSize', nodeSizeAttr);

  const nodeMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uZFrac: { value: 0 },
      uHeight: { value: height }
    },
    vertexShader: NODE_VERT,
    fragmentShader: NODE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const nodePoints = new THREE.Points(nodeGeo, nodeMat);
  nodePoints.renderOrder = 4;
  scene.add(nodePoints);

  // Vertical delicate tethers for elevated nodes
  const tetherCount = tetherMeta.length;
  const tetherPos = new Float32Array(tetherCount * 3);
  const tetherZMat = new Float32Array(tetherCount);
  const tetherTop = new Float32Array(tetherCount);
  const tetherAmber = new Float32Array(tetherCount);
  const tetherSeed = new Float32Array(tetherCount);

  for (let i = 0; i < tetherCount; i++) {
    const t = tetherMeta[i];
    tetherPos[i * 3] = getXBase(t.ix);
    tetherPos[i * 3 + 1] = 0;
    tetherPos[i * 3 + 2] = getZBase(t.iz);
  }

  const tetherGeo = new THREE.BufferGeometry();
  tetherGeo.setAttribute('position', new THREE.BufferAttribute(tetherPos, 3));
  const tetherZMatAttr = new THREE.BufferAttribute(tetherZMat, 1);
  const tetherTopAttr = new THREE.BufferAttribute(tetherTop, 1);
  const tetherAmberAttr = new THREE.BufferAttribute(tetherAmber, 1);
  const tetherSeedAttr = new THREE.BufferAttribute(tetherSeed, 1);
  for (const attr of [tetherZMatAttr, tetherTopAttr, tetherAmberAttr, tetherSeedAttr]) {
    attr.setUsage(THREE.DynamicDrawUsage);
  }
  tetherGeo.setAttribute('aZMat', tetherZMatAttr);
  tetherGeo.setAttribute('aTopOffset', tetherTopAttr);
  tetherGeo.setAttribute('aIsAmber', tetherAmberAttr);
  tetherGeo.setAttribute('aSeed', tetherSeedAttr);

  const tetherMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uZFrac: { value: 0 }
    },
    vertexShader: TETHER_VERT,
    fragmentShader: TETHER_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const tetherLines = new THREE.LineSegments(tetherGeo, tetherMat);
  tetherLines.renderOrder = 3;
  scene.add(tetherLines);

  // 5. Sweeping 3D Data Arcs above the terrain (repeated periodically every PERIOD_L)
  const ARC_SEGS = 28;
  const arcBlueprints = [
    { x0: -9.5, dz0: 1.2, x1: 6.8, dz1: -2.4, h: 2.8, amber: 0, speed: 1, off: 0.12 },
    { x0: 11.2, dz0: 0.4, x1: -4.4, dz1: -3.6, h: 3.4, amber: 1, speed: 1, off: 0.58 },
    { x0: -14.0, dz0: 2.6, x1: -2.2, dz1: -1.2, h: 2.3, amber: 0, speed: 2, off: 0.31 }
  ];
  const periodTiles = 9; // covers z from +8 to -46 cleanly
  const arcPositions = [];
  const arcZMatBase = [];
  const arcU = [];
  const arcHeight = [];
  const arcAmber = [];
  const arcPhaseOff = [];
  const arcSpeedMul = [];

  for (let tile = -1; tile < periodTiles; tile++) {
    const tileBaseZ = Z_NEAR - tile * PERIOD_L;
    for (const bp of arcBlueprints) {
      const zStart = tileBaseZ + bp.dz0;
      const zEnd = tileBaseZ + bp.dz1;
      for (let s = 0; s < ARC_SEGS; s++) {
        const u0 = s / ARC_SEGS;
        const u1 = (s + 1) / ARC_SEGS;
        const xA = bp.x0 + (bp.x1 - bp.x0) * u0;
        const zA = zStart + (zEnd - zStart) * u0;
        const xB = bp.x0 + (bp.x1 - bp.x0) * u1;
        const zB = zStart + (zEnd - zStart) * u1;

        arcPositions.push(xA, 0, zA, xB, 0, zB);
        arcZMatBase.push(zA, zB);
        arcU.push(u0, u1);
        arcHeight.push(bp.h, bp.h);
        arcAmber.push(bp.amber, bp.amber);
        arcPhaseOff.push(bp.off, bp.off);
        arcSpeedMul.push(bp.speed, bp.speed);
      }
    }
  }

  const arcGeo = new THREE.BufferGeometry();
  arcGeo.setAttribute('position', new THREE.Float32BufferAttribute(arcPositions, 3));
  const arcZMatAttr = new THREE.Float32BufferAttribute(arcZMatBase, 1);
  arcZMatAttr.setUsage(THREE.DynamicDrawUsage);
  arcGeo.setAttribute('aZMat', arcZMatAttr);
  arcGeo.setAttribute('aArcU', new THREE.Float32BufferAttribute(arcU, 1));
  arcGeo.setAttribute('aHeight', new THREE.Float32BufferAttribute(arcHeight, 1));
  arcGeo.setAttribute('aIsAmber', new THREE.Float32BufferAttribute(arcAmber, 1));
  arcGeo.setAttribute('aPhaseOffset', new THREE.Float32BufferAttribute(arcPhaseOff, 1));
  arcGeo.setAttribute('aSpeedMul', new THREE.Float32BufferAttribute(arcSpeedMul, 1));

  const arcMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uZFrac: { value: 0 },
      uT: { value: 0 }
    },
    vertexShader: ARC_VERT,
    fragmentShader: ARC_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const arcLines = new THREE.LineSegments(arcGeo, arcMat);
  arcLines.renderOrder = 5;
  scene.add(arcLines);

  // 6. Floating Atmospheric Micro-Dust
  const dustCount = 180;
  const dustPos = new Float32Array(dustCount * 3);
  const dustSize = new Float32Array(dustCount);
  const dustSeed = new Float32Array(dustCount);
  const dustKind = new Float32Array(dustCount);
  for (let i = 0; i < dustCount; i++) {
    dustPos[i * 3] = (hash2D(i, 11) - 0.5) * 34.0;
    dustPos[i * 3 + 1] = 0.6 + hash2D(i, 23) * 7.2;
    dustPos[i * 3 + 2] = 4.0 - hash2D(i, 37) * 38.0;
    dustSize[i] = 6.0 + hash2D(i, 53) * 14.0;
    dustSeed[i] = hash2D(i, 71) * Math.PI * 2;
    dustKind[i] = hash2D(i, 97);
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  dustGeo.setAttribute('aSize', new THREE.BufferAttribute(dustSize, 1));
  dustGeo.setAttribute('aSeed', new THREE.BufferAttribute(dustSeed, 1));
  dustGeo.setAttribute('aKind', new THREE.BufferAttribute(dustKind, 1));

  const dustMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uHeight: { value: height }
    },
    vertexShader: DUST_VERT,
    fragmentShader: DUST_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const dustPoints = new THREE.Points(dustGeo, dustMat);
  dustPoints.renderOrder = 6;
  scene.add(dustPoints);

  return {
    scene,
    camera,
    bloom: {
      strength: 0.56,
      radius: 0.62,
      threshold: 0.58
    },
    grade: {
      chromaticAberration: 0.001,
      vignetteStrength: 0.30,
      exposure: 0.96,
      contrast: 1.10
    },
    update(_frameIndex, _totalFrames, t, phase) {
      const u = t * SHIFT_CELLS;
      const cellShift = Math.floor(u);
      const frac = u - cellShift;
      const zFrac = frac * DZ;
      const zMatShift = cellShift * DZ;

      skyMat.uniforms.uPhase.value = phase;
      surfMat.uniforms.uPhase.value = phase;
      surfMat.uniforms.uZFrac.value = zFrac;
      lineMat.uniforms.uPhase.value = phase;
      lineMat.uniforms.uZFrac.value = zFrac;
      nodeMat.uniforms.uPhase.value = phase;
      nodeMat.uniforms.uZFrac.value = zFrac;
      tetherMat.uniforms.uPhase.value = phase;
      tetherMat.uniforms.uZFrac.value = zFrac;
      arcMat.uniforms.uPhase.value = phase;
      arcMat.uniforms.uZFrac.value = zFrac;
      arcMat.uniforms.uT.value = t;
      dustMat.uniforms.uPhase.value = phase;

      // Update surface aZMat
      for (let iz = 0; iz < NZ; iz++) {
        const zMatVal = getZBase(iz) + zMatShift;
        const rowOff = iz * NX;
        for (let ix = 0; ix < NX; ix++) {
          surfZMat[rowOff + ix] = zMatVal;
        }
      }
      surfZMatAttr.needsUpdate = true;

      // Update filament aZMat
      for (let i = 0; i < lineVertCount; i++) {
        lineZMat[i] = getZBase(segMeta[i].iz) + zMatShift;
      }
      lineZMatAttr.needsUpdate = true;

      // Update nodes periodically mod SHIFT_CELLS so color/elevation move rigidly with terrain
      for (let i = 0; i < nodeCount; i++) {
        const n = nodeIndices[i];
        const logicalIz = n.iz - cellShift;
        const modIz = modPos(logicalIz, SHIFT_CELLS);
        const h1 = hash2D(n.ix, modIz);
        const h2 = hash2D(n.ix + 91, modIz + 17);

        nodeZMat[i] = getZBase(n.iz) + zMatShift;
        if (n.elevated) {
          const active = h1 > 0.34;
          nodeAmber[i] = h2 > 0.72 ? 1.0 : 0.0;
          nodeElev[i] = active ? 0.55 + h2 * 1.15 : 0.0;
          nodeSize[i] = active ? 22.0 + h1 * 18.0 : 0.0;
        } else {
          nodeAmber[i] = h1 > 0.82 ? 1.0 : 0.0;
          nodeElev[i] = 0.0;
          nodeSize[i] = h1 > 0.82 ? 15.0 + h2 * 12.0 : 8.5 + h2 * 8.0;
        }
        nodeSeed[i] = h2 * Math.PI * 2;
      }
      nodeZMatAttr.needsUpdate = true;
      nodeAmberAttr.needsUpdate = true;
      nodeElevAttr.needsUpdate = true;
      nodeSeedAttr.needsUpdate = true;
      nodeSizeAttr.needsUpdate = true;

      // Update vertical synaptic tethers
      for (let i = 0; i < tetherCount; i++) {
        const tm = tetherMeta[i];
        const logicalIz = tm.iz - cellShift;
        const modIz = modPos(logicalIz, SHIFT_CELLS);
        const h1 = hash2D(tm.ix, modIz);
        const h2 = hash2D(tm.ix + 91, modIz + 17);
        const active = h1 > 0.34;

        tetherZMat[i] = getZBase(tm.iz) + zMatShift;
        tetherTop[i] = tm.top && active ? 0.55 + h2 * 1.15 : 0.0;
        tetherAmber[i] = h2 > 0.72 ? 1.0 : 0.0;
        tetherSeed[i] = h2 * Math.PI * 2;
      }
      tetherZMatAttr.needsUpdate = true;
      tetherTopAttr.needsUpdate = true;
      tetherAmberAttr.needsUpdate = true;
      tetherSeedAttr.needsUpdate = true;

      // Shift data arcs rigidly by cellShift * DZ, keeping seamless period PERIOD_L
      for (let i = 0; i < arcZMatBase.length; i++) {
        arcZMatAttr.array[i] = arcZMatBase[i] + zMatShift;
      }
      arcZMatAttr.needsUpdate = true;
      arcLines.position.z = 0;

      // Elevated drone camera glide with gentle banking and subtle horizon roll
      camera.position.x = 1.15 * Math.sin(phase);
      camera.position.y = 3.55 + 0.24 * Math.cos(phase);
      camera.position.z = 6.2;
      camera.lookAt(0.35 * Math.sin(phase + 0.4), 0.15 + 0.1 * Math.cos(phase), -20.0);
      camera.rotation.z += 0.022 * Math.cos(phase);
    },
    dispose() {
      skyDome.geometry.dispose();
      skyMat.dispose();
      surfGeo.dispose();
      surfMat.dispose();
      lineGeo.dispose();
      lineMat.dispose();
      nodeGeo.dispose();
      nodeMat.dispose();
      tetherGeo.dispose();
      tetherMat.dispose();
      arcGeo.dispose();
      arcMat.dispose();
      dustGeo.dispose();
      dustMat.dispose();
    }
  };
}
