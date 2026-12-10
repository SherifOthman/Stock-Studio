import * as THREE from 'three';

const BACKDROP_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vDir = normalize(wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const BACKDROP_FRAG = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vec3 d = normalize(vDir);
    // Clean, calm deep midnight-navy studio radial gradient
    float centerDist = length(d.xy * vec2(0.85, 1.1));
    float radialGlow = exp(-centerDist * centerDist * 3.8);
    float softHorizon = exp(-pow((d.y + 0.08) * 2.5, 2.0)) * 0.45;

    vec3 outerNavy = vec3(0.004, 0.008, 0.022);
    vec3 centerNavy = vec3(0.016, 0.042, 0.112);
    vec3 cyanTint = vec3(0.010, 0.055, 0.120);

    vec3 col = mix(outerNavy, centerNavy, radialGlow) + cyanTint * softHorizon * radialGlow;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const CORE_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalPos;

  void main() {
    vLocalPos = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const CORE_FRAG = /* glsl */ `
  uniform float uPhase;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalPos;

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndotv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = pow(1.0 - ndotv, 2.6);

    // Subtle internal liquid sapphire depth swirl (periodic with uPhase & azimuthal angle)
    float theta = atan(vLocalPos.z, vLocalPos.x);
    float caustic = 0.5 + 0.5 * sin(theta * 3.0 + vLocalPos.y * 4.5 - uPhase);
    float caustic2 = 0.5 + 0.5 * cos(theta * 2.0 - vLocalPos.y * 3.2 + uPhase * 2.0);
    float shimmer = pow(caustic * caustic2, 1.6);

    vec3 deepSapphire = vec3(0.008, 0.028, 0.095);
    vec3 royalCobalt = vec3(0.032, 0.145, 0.48);
    vec3 iceCyan = vec3(0.14, 0.68, 1.05);
    vec3 warmGoldGlint = vec3(0.95, 0.68, 0.30);

    vec3 keyDir = normalize(vec3(-4.0, 5.0, 4.5));
    vec3 rimDir = normalize(vec3(5.0, 3.0, -4.0));
    vec3 Hkey = normalize(keyDir + V);
    vec3 Hrim = normalize(rimDir + V);

    float specKey = pow(max(dot(N, Hkey), 0.0), 96.0);
    float specRim = pow(max(dot(N, Hrim), 0.0), 42.0);

    vec3 col = mix(deepSapphire, royalCobalt, 0.25 + 0.55 * fresnel + 0.35 * shimmer);
    col += iceCyan * (fresnel * 0.62 + specRim * 0.55);
    col += warmGoldGlint * (specKey * 0.85);

    gl_FragColor = vec4(col, 1.0);
  }
`;

const DUST_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aKind;
  attribute float aSeed;
  attribute float aRadius;

  uniform float uPhase;
  uniform float uHeight;

  varying float vKind;
  varying float vAlpha;
  varying float vBlur;

  void main() {
    vKind = aKind;

    // Gentle closed periodic 3D circular drift (1x phase)
    vec3 pos = position;
    pos.x += cos(uPhase + aSeed) * aRadius;
    pos.y += sin(uPhase + aSeed * 1.3) * (aRadius * 0.72);
    pos.z += sin(uPhase + aSeed * 0.7) * (aRadius * 0.65);

    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;

    float dist = max(-mvPos.z, 1.5);
    gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (9.0 / dist), 2.0, 46.0);

    float pulse = 0.76 + 0.24 * sin(uPhase + aSeed * 2.1);
    float depthFade = smoothstep(18.0, 9.5, dist) * smoothstep(2.5, 4.8, dist);
    vAlpha = pulse * depthFade;
    vBlur = smoothstep(10.0, 28.0, gl_PointSize);
  }
`;

const DUST_FRAG = /* glsl */ `
  varying float vKind;
  varying float vAlpha;
  varying float vBlur;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r = length(c) * 2.0;
    if (r > 1.0) discard;

    float sharp = exp(-r * r * 7.5);
    float bokeh = smoothstep(1.0, 0.35, r) * 0.55;
    float shape = mix(sharp, bokeh, vBlur);

    vec3 warmGold = vec3(1.25, 0.88, 0.45);
    vec3 coolCyan = vec3(0.38, 0.88, 1.25);
    vec3 col = vKind < 0.48 ? warmGold : coolCyan;

    float alpha = shape * vAlpha * mix(0.48, 0.20, vBlur);
    gl_FragColor = vec4(col * alpha, alpha);
  }
`;

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function createBrushedMetalTexture() {
  const w = 512;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, w, h);

  const rand = seededRandom(42019);
  for (let y = 0; y < h; y++) {
    const v = Math.floor(114 + rand() * 28);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(0, y, w, 1);
  }
  for (let i = 0; i < 320; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const len = 30 + rand() * 140;
    const v = rand() > 0.5 ? 158 : 98;
    ctx.fillStyle = `rgba(${v},${v},${v},0.35)`;
    ctx.fillRect(x, y, len, 1);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 1);
  return tex;
}

function createBeveledRingGeometry(radius, width, thickness, radialSegments = 180) {
  const halfW = width * 0.5;
  const halfT = thickness * 0.5;
  const bevel = Math.min(width, thickness) * 0.24;

  const rIn = radius - halfW;
  const rOut = radius + halfW;

  const profile = [
    new THREE.Vector2(rIn + bevel, -halfT),
    new THREE.Vector2(rOut - bevel, -halfT),
    new THREE.Vector2(rOut, -halfT + bevel),
    new THREE.Vector2(rOut, halfT - bevel),
    new THREE.Vector2(rOut - bevel, halfT),
    new THREE.Vector2(rIn + bevel, halfT),
    new THREE.Vector2(rIn, halfT - bevel),
    new THREE.Vector2(rIn, -halfT + bevel),
    new THREE.Vector2(rIn + bevel, -halfT)
  ];

  const geo = new THREE.LatheGeometry(profile, radialSegments);
  geo.computeVertexNormals();
  return geo;
}

function buildStudioEnvironment(renderer) {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x030815);

  const addPanel = (color, intensity, pos, scale, rot) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    mesh.position.set(...pos);
    mesh.scale.set(...scale);
    mesh.rotation.set(...rot);
    envScene.add(mesh);
  };

  // Warm champagne-gold softbox upper-left
  addPanel(0xffe0ad, 4.2, [-8, 6.5, 6], [9, 6, 1], [0.45, 0.65, 0]);
  // Cool electric-cyan strip light upper-right/back
  addPanel(0x52dcff, 4.6, [8.5, 4.5, -5.5], [10, 4.5, 1], [0.35, -0.85, 0]);
  // Crisp white overhead specular strip for sharp glass/metal reflections
  addPanel(0xf5f9ff, 3.4, [0, 9.5, 2], [12, 2.2, 1], [Math.PI * 0.45, 0, 0]);
  // Deep cobalt under-fill
  addPanel(0x1648b8, 1.8, [0, -8, 3], [14, 10, 1], [-Math.PI * 0.42, 0, 0]);
  // Subtle warm-gold rear edge kicker
  addPanel(0xffbe66, 2.4, [-6, -2.5, -8], [7, 5, 1], [0, 0.55, 0]);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const rt = pmrem.fromScene(envScene, 0.035);
  pmrem.dispose();

  for (const child of envScene.children) {
    child.geometry.dispose();
    child.material.dispose();
  }
  return rt;
}

export function createGlassRingsScene(width, height) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 100);
  camera.position.set(0, 0.05, 12.1);

  // 1. Clean Midnight-Navy Radial Studio Backdrop
  const backdropMat = new THREE.ShaderMaterial({
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    side: THREE.BackSide,
    depthWrite: false
  });
  const backdrop = new THREE.Mesh(new THREE.SphereGeometry(48, 48, 32), backdropMat);
  scene.add(backdrop);

  // 2. Studio Lighting
  const keyLight = new THREE.DirectionalLight(0xffe4b8, 2.4);
  keyLight.position.set(-5.5, 6.0, 5.5);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x5ae0ff, 2.6);
  rimLight.position.set(6.0, 3.5, -5.0);
  scene.add(rimLight);

  const fillLight = new THREE.DirectionalLight(0x1e56cc, 1.15);
  fillLight.position.set(1.5, -5.0, 4.0);
  scene.add(fillLight);

  // 3. Centerpiece: Dark-Sapphire Core + Glossy Refractive Crystal Glass Outer Sphere
  const coreGeo = new THREE.SphereGeometry(1.02, 64, 48);
  const coreMat = new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: CORE_VERT,
    fragmentShader: CORE_FRAG
  });
  const coreMesh = new THREE.Mesh(coreGeo, coreMat);
  scene.add(coreMesh);

  const glassGeo = new THREE.SphereGeometry(1.38, 96, 64);
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0x0b2d72),
    roughness: 0.03,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.02,
    ior: 1.52,
    reflectivity: 1.0,
    iridescence: 0.45,
    iridescenceIOR: 1.36,
    envMapIntensity: 2.3,
    transparent: true,
    opacity: 0.56,
    depthWrite: false
  });
  const glassMesh = new THREE.Mesh(glassGeo, glassMat);
  scene.add(glassMesh);

  // 4. Three Tilted Brushed-Gold & Platinum Orbital Rings
  const brushedTex = createBrushedMetalTexture();

  const goldMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xe6b85c),
    metalness: 0.96,
    roughness: 0.22,
    roughnessMap: brushedTex,
    bumpMap: brushedTex,
    bumpScale: 0.004,
    envMapIntensity: 1.85
  });

  const warmGoldMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xdca246),
    metalness: 0.95,
    roughness: 0.24,
    roughnessMap: brushedTex,
    bumpMap: brushedTex,
    bumpScale: 0.004,
    envMapIntensity: 1.8
  });

  const platinumMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xdce6f5),
    metalness: 0.98,
    roughness: 0.15,
    roughnessMap: brushedTex,
    bumpMap: brushedTex,
    bumpScale: 0.003,
    envMapIntensity: 1.95
  });

  const beadGoldMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xffd27d),
    emissive: new THREE.Color(0x663f10),
    emissiveIntensity: 0.65,
    metalness: 0.95,
    roughness: 0.12,
    envMapIntensity: 2.0
  });

  const beadPlatinumMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xeaf4ff),
    emissive: new THREE.Color(0x164a78),
    emissiveIntensity: 0.55,
    metalness: 0.96,
    roughness: 0.10,
    envMapIntensity: 2.0
  });

  const ringGeos = [];
  const beadGeo = new THREE.SphereGeometry(0.068, 24, 16);

  function createOrbitalRing({ radius, bandW, bandT, tilt, material, speedMul, swayAmp, swayAxis, swayPhaseOffset, beadCount, beadMaterial }) {
    const tiltGroup = new THREE.Group();
    tiltGroup.rotation.set(...tilt);

    const spinGroup = new THREE.Group();
    const geo = createBeveledRingGeometry(radius, bandW, bandT, 180);
    ringGeos.push(geo);

    const mesh = new THREE.Mesh(geo, material);
    spinGroup.add(mesh);

    if (beadCount > 0) {
      for (let i = 0; i < beadCount; i++) {
        const ang = (i / beadCount) * Math.PI * 2;
        const bead = new THREE.Mesh(beadGeo, beadMaterial);
        bead.position.set(Math.cos(ang) * radius, 0, Math.sin(ang) * radius);
        spinGroup.add(bead);
      }
    }

    tiltGroup.add(spinGroup);
    scene.add(tiltGroup);
    return { tiltGroup, spinGroup, baseTilt: tilt, speedMul, swayAmp, swayAxis, swayPhaseOffset };
  }

  const rings = [
    createOrbitalRing({
      radius: 2.06,
      bandW: 0.115,
      bandT: 0.055,
      tilt: [0.50, 0.12, -0.34],
      material: goldMat,
      speedMul: 1,
      swayAmp: 0.04,
      swayAxis: 'x',
      swayPhaseOffset: 0.0,
      beadCount: 0,
      beadMaterial: null
    }),
    createOrbitalRing({
      radius: 2.68,
      bandW: 0.135,
      bandT: 0.052,
      tilt: [-0.66, -0.18, 0.46],
      material: platinumMat,
      speedMul: -2,
      swayAmp: 0.035,
      swayAxis: 'z',
      swayPhaseOffset: Math.PI * 0.5,
      beadCount: 2,
      beadMaterial: beadGoldMat
    }),
    createOrbitalRing({
      radius: 3.32,
      bandW: 0.088,
      bandT: 0.045,
      tilt: [1.06, 0.22, 0.20],
      material: warmGoldMat,
      speedMul: 1,
      swayAmp: 0.03,
      swayAxis: 'x',
      swayPhaseOffset: Math.PI,
      beadCount: 3,
      beadMaterial: beadPlatinumMat
    })
  ];

  // 5. Slow Drifting Soft Dust Motes (90 subtle warm-gold & cyan bokeh particles)
  const dustCount = 90;
  const rand = seededRandom(89413);
  const dustPos = new Float32Array(dustCount * 3);
  const dustSize = new Float32Array(dustCount);
  const dustKind = new Float32Array(dustCount);
  const dustSeed = new Float32Array(dustCount);
  const dustRadius = new Float32Array(dustCount);

  for (let i = 0; i < dustCount; i++) {
    const isNear = i < 18;
    const angle = rand() * Math.PI * 2;
    const distFromCenter = isNear ? 1.8 + rand() * 3.8 : 2.8 + rand() * 4.5;
    dustPos[i * 3] = Math.cos(angle) * distFromCenter;
    dustPos[i * 3 + 1] = (rand() - 0.5) * 4.6;
    dustPos[i * 3 + 2] = isNear ? 2.6 + rand() * 3.2 : -3.5 + rand() * 5.0;

    dustSize[i] = isNear ? 18 + rand() * 22 : 5 + rand() * 9;
    dustKind[i] = rand();
    dustSeed[i] = rand() * Math.PI * 2;
    dustRadius[i] = 0.14 + rand() * 0.12;
  }

  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  dustGeo.setAttribute('aSize', new THREE.BufferAttribute(dustSize, 1));
  dustGeo.setAttribute('aKind', new THREE.BufferAttribute(dustKind, 1));
  dustGeo.setAttribute('aSeed', new THREE.BufferAttribute(dustSeed, 1));
  dustGeo.setAttribute('aRadius', new THREE.BufferAttribute(dustRadius, 1));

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
  scene.add(dustPoints);

  let envRT = null;

  return {
    scene,
    camera,
    bloom: {
      strength: 0.34,
      radius: 0.56,
      threshold: 0.78
    },
    grade: {
      chromaticAberration: 0.0007,
      vignetteStrength: 0.28,
      exposure: 1.0,
      contrast: 1.08
    },
    onRendererReady(renderer) {
      envRT = buildStudioEnvironment(renderer);
      scene.environment = envRT.texture;
    },
    update(_frameIndex, _totalFrames, _t, phase) {
      coreMat.uniforms.uPhase.value = phase;
      dustMat.uniforms.uPhase.value = phase;

      // Calm exact-integer 1x full rotation of sapphire sphere
      coreMesh.rotation.y = phase;
      glassMesh.rotation.y = phase;

      // Exact integer orbital rotations + gentle periodic harmonic nutation
      for (const r of rings) {
        r.spinGroup.rotation.y = r.speedMul * phase;
        const sway = Math.sin(phase + r.swayPhaseOffset) * r.swayAmp;
        r.tiltGroup.rotation.x = r.baseTilt[0] + (r.swayAxis === 'x' ? sway : 0);
        r.tiltGroup.rotation.z = r.baseTilt[2] + (r.swayAxis === 'z' ? sway : 0);
      }

      // Minimal, slow luxury camera drift keeping centerpiece sharp, centered, and unclipped
      camera.position.x = 0.34 * Math.sin(phase);
      camera.position.y = 0.05 + 0.14 * Math.cos(phase);
      camera.position.z = 12.1 + 0.22 * Math.sin(phase);
      camera.lookAt(0, 0, 0);
    },
    dispose() {
      if (envRT) envRT.dispose();
      backdrop.geometry.dispose();
      backdropMat.dispose();
      coreGeo.dispose();
      coreMat.dispose();
      glassGeo.dispose();
      glassMat.dispose();
      beadGeo.dispose();
      for (const g of ringGeos) g.dispose();
      brushedTex.dispose();
      goldMat.dispose();
      warmGoldMat.dispose();
      platinumMat.dispose();
      beadGoldMat.dispose();
      beadPlatinumMat.dispose();
      dustGeo.dispose();
      dustMat.dispose();
    }
  };
}
