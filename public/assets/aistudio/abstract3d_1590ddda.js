import * as THREE from 'three';

const BACKDROP_VERT = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const BACKDROP_FRAG = /* glsl */ `
  uniform float uPhase;
  varying vec3 vWorldDir;

  void main() {
    vec3 d = normalize(vWorldDir);
    // Rich obsidian studio gradient with subtle deep cobalt & warm rim atmosphere
    float horizon = exp(-pow((d.y + 0.06) * 2.3, 2.0));
    float centerGlow = exp(-pow(length(d.xy - vec2(0.08 * sin(uPhase), 0.04 * cos(uPhase))) * 1.45, 2.0));
    float goldDust = exp(-pow(length(d.xy - vec2(-0.32 + 0.06 * cos(uPhase), 0.14)) * 2.1, 2.0));

    vec3 base = vec3(0.0018, 0.0032, 0.0085);
    vec3 cobaltMist = vec3(0.008, 0.026, 0.078) * horizon * 0.55;
    vec3 sapphireCore = vec3(0.012, 0.048, 0.125) * centerGlow * 0.45;
    vec3 warmAccent = vec3(0.055, 0.032, 0.012) * goldDust * 0.25;

    vec3 col = base + cobaltMist + sapphireCore + warmAccent;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const SILK_VERT = /* glsl */ `
  uniform float uPhase;
  uniform float uAmp;
  uniform float uFreq;
  uniform float uTwist;
  uniform float uArch;
  uniform float uWaveSpeed;
  uniform float uSeed;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec2 vUv;
  varying float vCrest;

  vec3 evalRibbon(vec2 uvCoord) {
    float u = uvCoord.x; // 0..1 along length
    float v = uvCoord.y; // 0..1 across width
    float x = (u - 0.5) * 18.0;
    float w = (v - 0.5) * 4.4;

    float phase = uPhase * uWaveSpeed;
    float wave1 = sin(x * uFreq - phase + uSeed) * uAmp;
    float wave2 = cos(x * (uFreq * 1.65) + uPhase + uSeed * 1.7) * (uAmp * 0.42);
    float ripple = sin(x * (uFreq * 3.1) - uPhase * 2.0 + w * 1.2 + uSeed) * (uAmp * 0.16);

    // Graceful S-curve spine + vertical arch
    float spineZ = sin(x * 0.28 + uSeed * 0.9 + sin(uPhase + uSeed) * 0.25) * 1.85;
    float spineY = cos(x * 0.22 + uSeed) * uArch + wave1 + wave2;

    // Smooth silk torsion along length (strictly periodic in uPhase)
    float angle = x * uTwist + sin(x * 0.45 - phase + uSeed) * 0.58 + 0.22 * cos(uPhase + uSeed);
    float ca = cos(angle);
    float sa = sin(angle);

    // Cross-sectional curvature so each ribbon looks sculpted, never flat
    float cup = (w * w) * 0.095 * sin(x * 0.35 + uSeed + uPhase * 0.0) + ripple;
    vec3 localOffset = vec3(0.0, w * ca - cup * sa, w * sa + cup * ca);

    return vec3(x, spineY, spineZ) + localOffset;
  }

  void main() {
    vUv = uv;
    float epsU = 0.0025;
    float epsV = 0.004;

    vec3 p = evalRibbon(uv);
    vec3 pu = evalRibbon(uv + vec2(epsU, 0.0)) - evalRibbon(uv - vec2(epsU, 0.0));
    vec3 pv = evalRibbon(uv + vec2(0.0, epsV)) - evalRibbon(uv - vec2(0.0, epsV));
    vec3 n = normalize(cross(pu, pv));

    // Crest factor highlights smooth ridges of the silk wave
    vCrest = clamp(0.5 + 0.5 * sin(p.x * uFreq - uPhase * uWaveSpeed + uSeed), 0.0, 1.0);

    vec4 wp = modelMatrix * vec4(p, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * n);

    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SILK_FRAG = /* glsl */ `
  uniform float uPhase;
  uniform vec3 uKeyDir;
  uniform vec3 uGoldDir;
  uniform vec3 uRimDir;
  uniform float uGoldBias;
  uniform float uOpacity;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec2 vUv;
  varying float vCrest;

  // Cosine palette for smooth thin-film interference without banding
  vec3 thinFilm(float t) {
    vec3 a = vec3(0.24, 0.36, 0.54);
    vec3 b = vec3(0.26, 0.34, 0.42);
    vec3 c = vec3(1.0, 1.0, 1.0);
    vec3 d = vec3(0.02, 0.18, 0.42);
    return a + b * cos(6.2831853 * (c * t + d));
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    if (!gl_FrontFacing) N = -N;

    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
    float fresnel = pow(1.0 - ndotv, 2.8);
    float rimFresnel = pow(1.0 - ndotv, 4.4);

    // Smoked obsidian core body with deep cobalt subsurface scatter
    vec3 obsidian = vec3(0.003, 0.006, 0.016);
    vec3 cobaltBody = vec3(0.018, 0.092, 0.34);
    vec3 electricCyan = vec3(0.14, 0.82, 1.18);
    vec3 champagneGold = vec3(1.22, 0.78, 0.32);

    // Subtle micro-caustic flowing sheen along silk fibers
    float fiber = 0.5 + 0.5 * sin(vUv.x * 78.0 - uPhase * 2.0 + sin(vUv.y * 14.0) * 1.4);
    float caustic = pow(fiber, 3.5) * (0.22 + 0.42 * vCrest);

    // Thin-film iridescence driven by viewing angle + surface flow
    float filmParam = (1.0 - ndotv) * 0.78 + vUv.x * 0.25 + 0.08 * sin(uPhase + vUv.y * 3.14159);
    vec3 irid = thinFilm(filmParam);
    vec3 baseSilk = mix(obsidian, cobaltBody * (0.38 + 0.55 * irid), 0.14 + 0.62 * fresnel);

    // Lighting: 3 studio lights (cyan key, champagne-gold kicker, deep cobalt fill)
    vec3 Lkey = normalize(uKeyDir - vWorldPos);
    vec3 Lgold = normalize(uGoldDir - vWorldPos);
    vec3 Lrim = normalize(uRimDir - vWorldPos);

    vec3 Hkey = normalize(Lkey + V);
    vec3 Hgold = normalize(Lgold + V);
    vec3 Hrim = normalize(Lrim + V);

    float diffKey = max(dot(N, Lkey), 0.0) * 0.42 + 0.08;
    float diffGold = max(dot(N, Lgold), 0.0);

    // Dual-lobe specular: crisp blown-glass clearcoat + sculpted silk sheen
    float coatKey = pow(max(dot(N, Hkey), 0.0), 220.0);
    float silkKey = pow(max(dot(N, Hkey), 0.0), 28.0);

    float coatGold = pow(max(dot(N, Hgold), 0.0), 190.0);
    float silkGold = pow(max(dot(N, Hgold), 0.0), 26.0);

    float rimSpec = pow(max(dot(N, Hrim), 0.0), 34.0);

    vec3 col = baseSilk * (0.45 + 0.55 * diffKey);
    col += cobaltBody * caustic * (0.28 + 0.52 * fresnel);
    col += mix(cobaltBody, electricCyan, 0.78) * (silkKey * 0.34 + coatKey * 1.28);
    col += champagneGold * (silkGold * (0.22 + uGoldBias * 0.55) + coatGold * (0.95 + uGoldBias * 0.65) + diffGold * 0.06 * uGoldBias);
    col += mix(electricCyan, champagneGold, 0.22 + 0.45 * uGoldBias) * (rimFresnel * 0.85 + rimSpec * 0.28);

    // Organic feathered edge fade across ribbon width and far ends
    float edgeV = smoothstep(0.0, 0.20, vUv.y) * smoothstep(1.0, 0.80, vUv.y);
    float edgeU = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
    float alpha = edgeV * edgeU * uOpacity * (0.58 + 0.42 * clamp(fresnel * 1.15 + coatKey + coatGold, 0.0, 1.0));

    gl_FragColor = vec4(col * alpha, alpha);
  }
`;

const GLOW_PLANE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const GLOW_PLANE_FRAG = /* glsl */ `
  uniform float uPhase;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uIntensity;
  varying vec2 vUv;

  void main() {
    vec2 p = vUv - 0.5;
    float d = length(p * vec2(0.95, 1.45));
    float falloff = exp(-d * d * 8.5);
    float breathe = 0.85 + 0.15 * sin(uPhase);
    float mixFactor = 0.5 + 0.5 * sin(vUv.x * 3.14159 + uPhase);
    vec3 col = mix(uColorA, uColorB, mixFactor) * falloff * uIntensity * breathe;
    gl_FragColor = vec4(col, falloff * 0.8);
  }
`;

const BOKEH_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aKind;
  attribute float aSeed;
  attribute vec3 aOrbit;

  uniform float uPhase;
  uniform float uHeight;

  varying float vKind;
  varying float vAlpha;
  varying float vSoftness;

  void main() {
    vKind = aKind;

    // Closed periodic 3D Lissajous orbit -> bit-exact seamless loop
    vec3 pos = position;
    pos.x += sin(uPhase + aSeed) * aOrbit.x + cos(uPhase * 2.0 + aSeed * 1.3) * (aOrbit.x * 0.32);
    pos.y += cos(uPhase + aSeed * 1.7) * aOrbit.y + sin(uPhase * 2.0 + aSeed * 0.8) * (aOrbit.y * 0.25);
    pos.z += sin(uPhase + aSeed * 2.3) * aOrbit.z;

    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;

    float dist = max(-mvPos.z, 0.8);
    gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (7.2 / dist), 2.0, 140.0);

    float pulse = 0.72 + 0.28 * sin(uPhase * 2.0 + aSeed * 3.1);
    float depthFade = smoothstep(14.5, 5.0, dist) * smoothstep(0.9, 2.2, dist);
    vAlpha = pulse * depthFade;
    // Larger foreground bokeh gets softer optical aperture disc look
    vSoftness = smoothstep(18.0, 55.0, gl_PointSize);
  }
`;

const BOKEH_FRAG = /* glsl */ `
  varying float vKind;
  varying float vAlpha;
  varying float vSoftness;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r = length(c) * 2.0;
    if (r > 1.0) discard;

    // Optical bokeh aperture profile: soft disc + slight bright ring on large particles
    float disc = smoothstep(1.0, 0.55, r);
    float ring = smoothstep(0.35, 0.78, r) * smoothstep(1.0, 0.82, r);
    float core = exp(-r * r * 6.5);
    float shape = mix(core * 0.9 + disc * 0.35, disc * 0.42 + ring * 0.55, vSoftness);

    vec3 cyan = vec3(0.28, 0.88, 1.25);
    vec3 gold = vec3(1.35, 0.86, 0.38);
    vec3 ice = vec3(0.65, 0.85, 1.15);

    vec3 col = vKind < 0.42 ? gold : (vKind < 0.82 ? cyan : ice);
    float alpha = shape * vAlpha * mix(0.55, 0.13, vSoftness);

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

export function createAbstract3DScene(width, height) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);
  camera.position.set(0, 0.2, 8.2);

  // 1. Studio Obsidian Backdrop Dome
  const backdropMat = new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    side: THREE.BackSide,
    depthWrite: false
  });
  const backdrop = new THREE.Mesh(new THREE.SphereGeometry(42, 48, 32), backdropMat);
  scene.add(backdrop);

  // 2. Soft Volumetric Caustic Glow Planes behind ribbons
  const glowGroup = new THREE.Group();
  const glowMats = [];
  const glowConfigs = [
    { pos: [-1.8, 0.3, -4.6], scale: [13, 6.5, 1], rotZ: 0.18, colA: [0.04, 0.24, 0.68], colB: [0.10, 0.55, 0.82], intensity: 0.22 },
    { pos: [2.2, -0.4, -3.9], scale: [10, 5.2, 1], rotZ: -0.22, colA: [0.68, 0.38, 0.10], colB: [0.05, 0.32, 0.72], intensity: 0.16 }
  ];
  for (const cfg of glowConfigs) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uPhase: { value: 0 },
        uColorA: { value: new THREE.Color(...cfg.colA) },
        uColorB: { value: new THREE.Color(...cfg.colB) },
        uIntensity: { value: cfg.intensity }
      },
      vertexShader: GLOW_PLANE_VERT,
      fragmentShader: GLOW_PLANE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    mesh.position.set(...cfg.pos);
    mesh.scale.set(...cfg.scale);
    mesh.rotation.z = cfg.rotZ;
    glowGroup.add(mesh);
    glowMats.push(mat);
  }
  scene.add(glowGroup);

  // 3. Sculpted Liquid Silk / Glass Ribbons (5 layered ribbons)
  const sharedGeo = new THREE.PlaneGeometry(1, 1, 320, 96);
  const ribbonSpecs = [
    { pos: [0.0, -0.1, 0.0], rot: [0.18, -0.14, 0.16], scale: [1.05, 1.0, 1.0], amp: 0.95, freq: 0.44, twist: 0.24, arch: 0.65, speed: 1, seed: 0.4, goldBias: 0.15, opacity: 0.94 },
    { pos: [0.4, 0.65, -1.35], rot: [-0.24, 0.22, -0.18], scale: [1.18, 1.12, 1.0], amp: 1.1, freq: 0.36, twist: -0.21, arch: -0.55, speed: 1, seed: 2.1, goldBias: 0.35, opacity: 0.82 },
    { pos: [-0.6, -0.85, 1.25], rot: [0.32, 0.1, -0.24], scale: [0.92, 0.72, 1.0], amp: 0.78, freq: 0.52, twist: 0.31, arch: 0.42, speed: 2, seed: 3.8, goldBias: 0.65, opacity: 0.88 },
    { pos: [0.15, 0.2, -2.85], rot: [0.08, -0.25, 0.08], scale: [1.35, 1.32, 1.0], amp: 1.25, freq: 0.3, twist: 0.16, arch: 0.85, speed: 1, seed: 5.2, goldBias: 0.05, opacity: 0.68 },
    { pos: [-0.3, 0.25, 1.95], rot: [-0.14, -0.12, 0.34], scale: [0.88, 0.44, 1.0], amp: 0.62, freq: 0.58, twist: -0.36, arch: -0.32, speed: 2, seed: 1.35, goldBias: 0.95, opacity: 0.9 }
  ];

  const ribbonMats = [];
  const keyDir = new THREE.Vector3(4.5, 5.2, 5.8);
  const goldDir = new THREE.Vector3(-5.5, -2.5, 4.2);
  const rimDir = new THREE.Vector3(0.0, 4.5, -5.5);

  for (const spec of ribbonSpecs) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uPhase: { value: 0 },
        uAmp: { value: spec.amp },
        uFreq: { value: spec.freq },
        uTwist: { value: spec.twist },
        uArch: { value: spec.arch },
        uWaveSpeed: { value: spec.speed },
        uSeed: { value: spec.seed },
        uKeyDir: { value: keyDir.clone() },
        uGoldDir: { value: goldDir.clone() },
        uRimDir: { value: rimDir.clone() },
        uGoldBias: { value: spec.goldBias },
        uOpacity: { value: spec.opacity }
      },
      vertexShader: SILK_VERT,
      fragmentShader: SILK_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending
    });

    const mesh = new THREE.Mesh(sharedGeo, mat);
    mesh.position.set(...spec.pos);
    mesh.rotation.set(...spec.rot);
    mesh.scale.set(...spec.scale);
    scene.add(mesh);
    ribbonMats.push(mat);
  }

  // 4. Drifting Bokeh Light Particles (foreground optical rings + mid/bg micro-dust)
  const particleCount = 220;
  const rand = seededRandom(77319);
  const positions = new Float32Array(particleCount * 3);
  const sizes = new Float32Array(particleCount);
  const kinds = new Float32Array(particleCount);
  const seeds = new Float32Array(particleCount);
  const orbits = new Float32Array(particleCount * 3);

  for (let i = 0; i < particleCount; i++) {
    const isForeground = i < 34;
    const x = (rand() - 0.5) * (isForeground ? 9.5 : 15.0);
    const y = (rand() - 0.5) * (isForeground ? 5.2 : 8.5);
    const z = isForeground ? 2.6 + rand() * 3.1 : -4.5 + rand() * 7.0;

    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    sizes[i] = isForeground ? 36 + rand() * 58 : 7 + rand() * 19;
    kinds[i] = rand();
    seeds[i] = rand() * Math.PI * 2;

    orbits[i * 3] = (isForeground ? 0.35 : 0.22) + rand() * 0.35;
    orbits[i * 3 + 1] = (isForeground ? 0.25 : 0.16) + rand() * 0.28;
    orbits[i * 3 + 2] = 0.15 + rand() * 0.3;
  }

  const bokehGeo = new THREE.BufferGeometry();
  bokehGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  bokehGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  bokehGeo.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
  bokehGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  bokehGeo.setAttribute('aOrbit', new THREE.BufferAttribute(orbits, 3));

  const bokehMat = new THREE.ShaderMaterial({
    uniforms: {
      uPhase: { value: 0 },
      uHeight: { value: height }
    },
    vertexShader: BOKEH_VERT,
    fragmentShader: BOKEH_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const bokehPoints = new THREE.Points(bokehGeo, bokehMat);
  scene.add(bokehPoints);

  return {
    scene,
    camera,
    bloom: {
      strength: 0.44,
      radius: 0.62,
      threshold: 0.72
    },
    grade: {
      chromaticAberration: 0.0011,
      vignetteStrength: 0.36,
      exposure: 0.94,
      contrast: 1.12
    },
    update(_frameIndex, _totalFrames, _t, phase) {
      backdropMat.uniforms.uPhase.value = phase;
      bokehMat.uniforms.uPhase.value = phase;
      for (const gm of glowMats) {
        gm.uniforms.uPhase.value = phase;
      }

      // Smooth periodic orbiting studio lights
      const kx = 4.8 * Math.cos(phase * 0.0 + 0.3) + 1.6 * Math.sin(phase);
      const ky = 5.0 + 1.2 * Math.cos(phase);
      const kz = 5.6 + 1.1 * Math.sin(phase);

      const gx = -5.2 + 1.4 * Math.cos(phase + 1.2);
      const gy = -2.4 + 1.1 * Math.sin(phase + 0.8);
      const gz = 4.2 + 0.9 * Math.cos(phase);

      for (const rm of ribbonMats) {
        rm.uniforms.uPhase.value = phase;
        rm.uniforms.uKeyDir.value.set(kx, ky, kz);
        rm.uniforms.uGoldDir.value.set(gx, gy, gz);
      }

      // Slow cinematic elliptical camera crane drift
      camera.position.x = 0.55 * Math.sin(phase);
      camera.position.y = 0.22 + 0.28 * Math.cos(phase);
      camera.position.z = 8.15 + 0.38 * Math.sin(phase + 0.7);
      camera.lookAt(0.12 * Math.cos(phase), -0.04 * Math.sin(phase), -0.8);
      camera.rotation.z += 0.028 * Math.sin(phase);
    },
    dispose() {
      sharedGeo.dispose();
      backdrop.geometry.dispose();
      backdropMat.dispose();
      bokehGeo.dispose();
      bokehMat.dispose();
      for (const m of ribbonMats) m.dispose();
      for (const gm of glowMats) gm.dispose();
    }
  };
}
