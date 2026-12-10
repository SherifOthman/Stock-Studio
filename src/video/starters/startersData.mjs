// =========================================================================
// 1. Abstract Silk Waves (3D WebGL — Calm 12s Seamless Loop)
// =========================================================================
const ABSTRACT_SILK_WAVES_CODE = `export function createScene(ctx, vmVideo, tracker) {
  const { THREE } = vmVideo;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, ctx.width / ctx.height, 0.1, 100);
  camera.position.set(0, 0.18, 8.35);

  const BACKDROP_VERT = \`
    varying vec3 vWorldDir;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vWorldDir = normalize(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const BACKDROP_FRAG = \`
    uniform float uPhase;
    varying vec3 vWorldDir;
    void main() {
      vec3 d = normalize(vWorldDir);
      float horizon = exp(-pow((d.y + 0.06) * 2.3, 2.0));
      float centerGlow = exp(-pow(length(d.xy - vec2(0.06 * sin(uPhase), 0.03 * cos(uPhase))) * 1.45, 2.0));
      float goldDust = exp(-pow(length(d.xy - vec2(-0.30 + 0.05 * cos(uPhase), 0.14)) * 2.1, 2.0));

      vec3 base = vec3(0.0018, 0.0032, 0.0085);
      vec3 cobaltMist = vec3(0.008, 0.026, 0.078) * horizon * 0.55;
      vec3 sapphireCore = vec3(0.012, 0.048, 0.125) * centerGlow * 0.45;
      vec3 warmAccent = vec3(0.055, 0.032, 0.012) * goldDust * 0.25;

      gl_FragColor = vec4(base + cobaltMist + sapphireCore + warmAccent, 1.0);
    }
  \`;

  const SILK_VERT = \`
    uniform float uPhase;
    uniform float uAmp;
    uniform float uFreq;
    uniform float uTwist;
    uniform float uArch;
    uniform float uSeed;

    varying vec3 vWorldPos;
    varying vec3 vWorldNormal;
    varying vec2 vUv;
    varying float vCrest;

    vec3 evalRibbon(vec2 uvCoord) {
      float u = uvCoord.x;
      float v = uvCoord.y;
      float x = (u - 0.5) * 18.0;
      float w = (v - 0.5) * 4.3;

      // Calm 1x periodic silk undulations (12s luxury cadence, zero jitter)
      float wave1 = sin(x * uFreq - uPhase + uSeed) * uAmp;
      float wave2 = cos(x * (uFreq * 1.55) + uPhase + uSeed * 1.7) * (uAmp * 0.34);
      float ripple = sin(x * (uFreq * 2.4) - uPhase + w * 0.9 + uSeed) * (uAmp * 0.11);

      float spineZ = sin(x * 0.26 + uSeed * 0.9 + sin(uPhase + uSeed) * 0.18) * 1.75;
      float spineY = cos(x * 0.20 + uSeed) * uArch + wave1 + wave2;

      float angle = x * uTwist + sin(x * 0.42 - uPhase + uSeed) * 0.44 + 0.16 * cos(uPhase + uSeed);
      float ca = cos(angle);
      float sa = sin(angle);

      float cup = (w * w) * 0.085 * sin(x * 0.35 + uSeed) + ripple;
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

      vCrest = clamp(0.5 + 0.5 * sin(p.x * uFreq - uPhase + uSeed), 0.0, 1.0);
      vec4 wp = modelMatrix * vec4(p, 1.0);
      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * n);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const SILK_FRAG = \`
    uniform float uPhase;
    uniform vec3 uKeyDir;
    uniform vec3 uGoldDir;
    uniform vec3 uRimDir;
    uniform float uGoldBias;
    uniform float uOpacity;
    uniform float uHardAlpha;

    varying vec3 vWorldPos;
    varying vec3 vWorldNormal;
    varying vec2 vUv;
    varying float vCrest;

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

      vec3 obsidian = vec3(0.003, 0.006, 0.016);
      vec3 cobaltBody = vec3(0.018, 0.092, 0.34);
      vec3 electricCyan = vec3(0.14, 0.82, 1.18);
      vec3 champagneGold = vec3(1.20, 0.78, 0.32);

      float fiber = 0.5 + 0.5 * sin(vUv.x * 68.0 - uPhase + sin(vUv.y * 12.0) * 1.2);
      float caustic = pow(fiber, 3.5) * (0.20 + 0.38 * vCrest);

      float filmParam = (1.0 - ndotv) * 0.76 + vUv.x * 0.25 + 0.06 * sin(uPhase + vUv.y * 3.14159);
      vec3 irid = thinFilm(filmParam);
      vec3 baseSilk = mix(obsidian, cobaltBody * (0.38 + 0.55 * irid), 0.14 + 0.62 * fresnel);

      vec3 Lkey = normalize(uKeyDir - vWorldPos);
      vec3 Lgold = normalize(uGoldDir - vWorldPos);
      vec3 Lrim = normalize(uRimDir - vWorldPos);

      vec3 Hkey = normalize(Lkey + V);
      vec3 Hgold = normalize(Lgold + V);
      vec3 Hrim = normalize(Lrim + V);

      float diffKey = max(dot(N, Lkey), 0.0) * 0.42 + 0.08;
      float diffGold = max(dot(N, Lgold), 0.0);

      float coatKey = pow(max(dot(N, Hkey), 0.0), 220.0);
      float silkKey = pow(max(dot(N, Hkey), 0.0), 28.0);
      float coatGold = pow(max(dot(N, Hgold), 0.0), 190.0);
      float silkGold = pow(max(dot(N, Hgold), 0.0), 26.0);
      float rimSpec = pow(max(dot(N, Hrim), 0.0), 34.0);

      vec3 col = baseSilk * (0.45 + 0.55 * diffKey);
      col += cobaltBody * caustic * (0.26 + 0.48 * fresnel);
      col += mix(cobaltBody, electricCyan, 0.78) * (silkKey * 0.34 + coatKey * 1.22);
      col += champagneGold * (silkGold * (0.22 + uGoldBias * 0.52) + coatGold * (0.90 + uGoldBias * 0.60) + diffGold * 0.06 * uGoldBias);
      col += mix(electricCyan, champagneGold, 0.22 + 0.45 * uGoldBias) * (rimFresnel * 0.80 + rimSpec * 0.26);

      float edgeV = smoothstep(0.0, 0.20, vUv.y) * smoothstep(1.0, 0.80, vUv.y);
      float edgeU = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
      float alpha = edgeV * edgeU * uOpacity * (0.58 + 0.42 * clamp(fresnel * 1.15 + coatKey + coatGold, 0.0, 1.0));

      if (uHardAlpha > 0.5) {
        if (alpha < 0.28) discard;
        gl_FragColor = vec4(col, 1.0);
      } else {
        gl_FragColor = vec4(col * alpha, alpha);
      }
    }
  \`;

  const BOKEH_VERT = \`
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
      vec3 pos = position;
      pos.x += sin(uPhase + aSeed) * aOrbit.x;
      pos.y += cos(uPhase + aSeed * 1.7) * aOrbit.y;
      pos.z += sin(uPhase + aSeed * 2.3) * aOrbit.z;
      vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
      gl_Position = projectionMatrix * mvPos;
      float dist = max(-mvPos.z, 0.8);
      gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (7.0 / dist), 2.0, 120.0);
      float pulse = 0.78 + 0.22 * sin(uPhase + aSeed * 3.1);
      float depthFade = smoothstep(14.5, 5.0, dist) * smoothstep(0.9, 2.2, dist);
      vAlpha = pulse * depthFade;
      vSoftness = smoothstep(18.0, 52.0, gl_PointSize);
    }
  \`;

  const BOKEH_FRAG = \`
    varying float vKind;
    varying float vAlpha;
    varying float vSoftness;
    void main() {
      vec2 c = gl_PointCoord - 0.5;
      float r = length(c) * 2.0;
      if (r > 1.0) discard;
      float disc = smoothstep(1.0, 0.55, r);
      float ring = smoothstep(0.35, 0.78, r) * smoothstep(1.0, 0.82, r);
      float core = exp(-r * r * 6.5);
      float shape = mix(core * 0.85 + disc * 0.32, disc * 0.40 + ring * 0.52, vSoftness);
      vec3 cyan = vec3(0.28, 0.88, 1.25);
      vec3 gold = vec3(1.30, 0.86, 0.38);
      vec3 ice = vec3(0.65, 0.85, 1.15);
      vec3 col = vKind < 0.42 ? gold : (vKind < 0.82 ? cyan : ice);
      float alpha = shape * vAlpha * mix(0.48, 0.11, vSoftness);
      gl_FragColor = vec4(col * alpha, alpha);
    }
  \`;

  // 1. Studio Obsidian Backdrop Dome (auto-hidden in transparent/black/greenscreen modes)
  const backdropMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
  }));
  const backdrop = tracker.track(new THREE.Mesh(new THREE.SphereGeometry(42, 48, 32), backdropMat));
  scene.add(backdrop);

  // 2. Five Sculpted Liquid Silk Ribbons (calm 1x wave speeds)
  const sharedGeo = tracker.track(new THREE.PlaneGeometry(1, 1, 240, 72));
  const ribbonSpecs = [
    { pos: [0.0, -0.1, 0.0], rot: [0.18, -0.14, 0.16], scale: [1.05, 1.0, 1.0], amp: 0.82, freq: 0.42, twist: 0.22, arch: 0.58, seed: 0.4, goldBias: 0.15, opacity: 0.94 },
    { pos: [0.4, 0.62, -1.35], rot: [-0.22, 0.20, -0.16], scale: [1.18, 1.10, 1.0], amp: 0.92, freq: 0.35, twist: -0.19, arch: -0.48, seed: 2.1, goldBias: 0.35, opacity: 0.82 },
    { pos: [-0.55, -0.80, 1.22], rot: [0.28, 0.10, -0.22], scale: [0.92, 0.70, 1.0], amp: 0.66, freq: 0.48, twist: 0.28, arch: 0.38, seed: 3.8, goldBias: 0.65, opacity: 0.88 },
    { pos: [0.15, 0.20, -2.75], rot: [0.08, -0.22, 0.08], scale: [1.32, 1.26, 1.0], amp: 1.05, freq: 0.29, twist: 0.15, arch: 0.72, seed: 5.2, goldBias: 0.08, opacity: 0.68 },
    { pos: [-0.28, 0.22, 1.88], rot: [-0.14, -0.12, 0.30], scale: [0.88, 0.42, 1.0], amp: 0.52, freq: 0.52, twist: -0.32, arch: -0.28, seed: 1.35, goldBias: 0.92, opacity: 0.90 },
  ];

  const ribbonMats = [];
  const keyDir = new THREE.Vector3(4.5, 5.2, 5.8);
  const goldDir = new THREE.Vector3(-5.5, -2.5, 4.2);
  const rimDir = new THREE.Vector3(0.0, 4.5, -5.5);

  for (const spec of ribbonSpecs) {
    const mat = tracker.track(new THREE.ShaderMaterial({
      uniforms: {
        uPhase: { value: 0 },
        uAmp: { value: spec.amp },
        uFreq: { value: spec.freq },
        uTwist: { value: spec.twist },
        uArch: { value: spec.arch },
        uSeed: { value: spec.seed },
        uKeyDir: { value: keyDir.clone() },
        uGoldDir: { value: goldDir.clone() },
        uRimDir: { value: rimDir.clone() },
        uGoldBias: { value: spec.goldBias },
        uOpacity: { value: spec.opacity },
        uHardAlpha: { value: ctx.isGreenscreen ? 1.0 : 0.0 },
      },
      vertexShader: SILK_VERT,
      fragmentShader: SILK_FRAG,
      transparent: !ctx.isGreenscreen,
      depthWrite: ctx.isGreenscreen,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(sharedGeo, mat);
    mesh.position.set(...spec.pos);
    mesh.rotation.set(...spec.rot);
    mesh.scale.set(...spec.scale);
    scene.add(mesh);
    ribbonMats.push(mat);
  }

  // 3. Soft Drifting Bokeh Particles (omitted on greenscreen to protect chroma purity)
  let bokehMat = null;
  if (!ctx.isGreenscreen) {
    const particleCount = 160;
    const rand = vmVideo.math.seededRandom(77319);
    const positions = new Float32Array(particleCount * 3);
    const sizes = new Float32Array(particleCount);
    const kinds = new Float32Array(particleCount);
    const seeds = new Float32Array(particleCount);
    const orbits = new Float32Array(particleCount * 3);

    for (let i = 0; i < particleCount; i++) {
      const isFg = i < 24;
      positions[i * 3] = (rand() - 0.5) * (isFg ? 9.0 : 14.5);
      positions[i * 3 + 1] = (rand() - 0.5) * (isFg ? 4.8 : 8.0);
      positions[i * 3 + 2] = isFg ? 2.6 + rand() * 3.0 : -4.2 + rand() * 6.5;
      sizes[i] = isFg ? 32 + rand() * 48 : 7 + rand() * 16;
      kinds[i] = rand();
      seeds[i] = rand() * Math.PI * 2;
      orbits[i * 3] = (isFg ? 0.26 : 0.16) + rand() * 0.24;
      orbits[i * 3 + 1] = (isFg ? 0.18 : 0.12) + rand() * 0.20;
      orbits[i * 3 + 2] = 0.12 + rand() * 0.22;
    }

    const bokehGeo = tracker.track(new THREE.BufferGeometry());
    bokehGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    bokehGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    bokehGeo.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
    bokehGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    bokehGeo.setAttribute('aOrbit', new THREE.BufferAttribute(orbits, 3));

    bokehMat = tracker.track(new THREE.ShaderMaterial({
      uniforms: { uPhase: { value: 0 }, uHeight: { value: ctx.height } },
      vertexShader: BOKEH_VERT,
      fragmentShader: BOKEH_FRAG,
      transparent: true,
      depthWrite: false,
      blending: ctx.isTransparent ? THREE.NormalBlending : THREE.AdditiveBlending,
    }));
    scene.add(new THREE.Points(bokehGeo, bokehMat));
  }

  return {
    engine: '3d-webgl',
    scene,
    camera,
    backdrop,
    bloom: { strength: 0.38, radius: 0.60, threshold: 0.74 },
    grade: { chromaticAberration: 0.0009, vignetteStrength: 0.32, exposure: 0.96, contrast: 1.10 },
    update(frame) {
      const p = frame.phase;
      backdropMat.uniforms.uPhase.value = p;
      if (bokehMat) bokehMat.uniforms.uPhase.value = p;

      const kx = 4.6 + 1.2 * Math.sin(p);
      const ky = 5.0 + 0.9 * Math.cos(p);
      const kz = 5.6 + 0.8 * Math.sin(p);
      const gx = -5.2 + 1.1 * Math.cos(p + 1.2);
      const gy = -2.4 + 0.85 * Math.sin(p + 0.8);
      const gz = 4.2 + 0.75 * Math.cos(p);

      for (const rm of ribbonMats) {
        rm.uniforms.uPhase.value = p;
        rm.uniforms.uKeyDir.value.set(kx, ky, kz);
        rm.uniforms.uGoldDir.value.set(gx, gy, gz);
      }

      vmVideo.three.cameraRig.crane(camera, p, {
        basePos: [0, 0.18, 8.35],
        drift: [0.38, 0.18, 0.24],
        lookAt: [0.08 * Math.cos(p), -0.03 * Math.sin(p), -0.8],
        rollAmp: 0.018,
      });
    },
    dispose() {},
  };
}`;

// =========================================================================
// 2. AI Neural Horizon (3D WebGL — Zero-Snap Continuous Periodic Flyover)
// =========================================================================
const AI_NEURAL_HORIZON_CODE = `export function createScene(ctx, vmVideo, tracker) {
  const { THREE } = vmVideo;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(44, ctx.width / ctx.height, 0.1, 120);
  camera.position.set(0, 3.6, 6.2);

  const NX = 76;
  const NZ = 80;
  const DX = 0.70;
  const DZ = 0.60;
  const PERIOD_L = 6.0;         // Exact 10 cells * 0.60
  const Z_NEAR = 8.4;
  const Z_FAR = Z_NEAR - (NZ - 1) * DZ;
  const SPAN_Z = PERIOD_L * 8;  // 48.0 world units (exact multiple of PERIOD_L)

  const getXBase = (ix) => (ix - (NX - 1) * 0.5) * DX;
  const getZBase = (iz) => Z_NEAR - iz * DZ;

  // Strictly continuous C-infinity periodic terrain & smooth boundary fog (ZERO discrete cellShift jumps!)
  const TERRAIN_GLSL = \`
    const float TWO_PI = 6.28318530718;
    const float PERIOD_L = 6.0;
    const float SPAN_Z = 48.0;
    const float Z_WRAP_MIN = -39.6;

    float wrapContinuousZ(float zBase, float scroll) {
      return Z_WRAP_MIN + mod((zBase + scroll) - Z_WRAP_MIN, SPAN_Z);
    }

    float terrainHeight(float x, float zMat, float phase) {
      float kz1 = TWO_PI / PERIOD_L;
      float kz2 = (2.0 * TWO_PI) / PERIOD_L;
      float valleyProfile = 1.0 - 0.58 * exp(-x * x * 0.018);
      float outerLift = smoothstep(4.0, 22.0, abs(x)) * 1.45;
      float w1 = sin(x * 0.24 + zMat * kz1 + phase) * 0.92;
      float w2 = cos(x * 0.41 - zMat * kz1 + phase) * 0.58;
      float w3 = sin(x * 0.15 + zMat * kz2 - phase) * 0.36;
      float micro = cos(x * 0.88 + zMat * kz2 + phase) * 0.14;
      return (w1 + w2 + w3 + micro) * valleyProfile + outerLift - 1.35;
    }

    // Fades strictly to 0 well inside wrap boundaries [-39.6 .. +8.4] so wrap-around is 100% invisible
    float fogFactor(float zWorld) {
      return smoothstep(-36.5, -12.0, zWorld) * smoothstep(6.2, 1.8, zWorld);
    }
  \`;

  const SKY_VERT = \`
    varying vec3 vDir;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vDir = normalize(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const SKY_FRAG = \`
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
      vec3 subtleAmber = vec3(0.18, 0.085, 0.022) * exp(-pow((d.x - 0.16 * sin(uPhase)) * 3.8, 2.0)) * horizon * 0.28;
      gl_FragColor = vec4(zenith + deepSapphire * wideGlow * 0.75 + horizonCyan * (horizon * 0.48 + centerBeam * 0.42) + subtleAmber, 1.0);
    }
  \`;

  // Terrain mesh stays fixed in zWorld while zMat = zWorld - uScroll flows continuously (zero vertex jumps!)
  const SURFACE_VERT = \`
    \${TERRAIN_GLSL}
    uniform float uPhase;
    uniform float uScroll;
    varying vec3 vWorldPos;
    varying vec3 vNormal;
    varying float vFog;
    varying float vRidge;

    void main() {
      float x = position.x;
      float zWorld = position.z;
      float zMat = zWorld - uScroll;
      float y = terrainHeight(x, zMat, uPhase) - 0.05;
      float eps = 0.25;
      float hx = terrainHeight(x + eps, zMat, uPhase) - terrainHeight(x - eps, zMat, uPhase);
      float hz = terrainHeight(x, zMat + eps, uPhase) - terrainHeight(x, zMat - eps, uPhase);
      vNormal = normalize(vec3(-hx / (2.0 * eps), 1.0, -hz / (2.0 * eps)));
      vFog = fogFactor(zWorld);
      vRidge = smoothstep(-0.8, 1.2, y);
      vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
      vWorldPos = wp.xyz;
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const SURFACE_FRAG = \`
    varying vec3 vWorldPos;
    varying vec3 vNormal;
    varying float vFog;
    varying float vRidge;
    void main() {
      vec3 N = normalize(vNormal);
      vec3 V = normalize(cameraPosition - vWorldPos);
      float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.4);
      vec3 col = vec3(0.003, 0.007, 0.020) + vec3(0.016, 0.075, 0.22) * (fresnel * 0.72 + vRidge * 0.16);
      float alpha = smoothstep(0.0, 0.22, vFog);
      gl_FragColor = vec4(col * alpha, alpha);
    }
  \`;

  const FILAMENT_VERT = \`
    \${TERRAIN_GLSL}
    attribute float aKind;
    uniform float uPhase;
    uniform float uScroll;
    varying float vFog;
    varying float vPulse;
    varying float vAmberPulse;
    varying float vRidge;
    varying float vKind;

    void main() {
      float x = position.x;
      float zWorld = position.z;
      float zMat = zWorld - uScroll;
      float y = terrainHeight(x, zMat, uPhase);
      vFog = fogFactor(zWorld);
      vRidge = smoothstep(-1.1, 1.2, y);
      vKind = aKind;

      float kz1 = TWO_PI / PERIOD_L;
      vPulse = pow(0.5 + 0.5 * sin(zMat * kz1 + uPhase * 2.0 + x * 0.22), 7.5);
      vAmberPulse = pow(0.5 + 0.5 * cos(x * 0.35 - zMat * kz1 + uPhase), 13.0);

      vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const FILAMENT_FRAG = \`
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
      vec3 col = mix(deepCobalt, electricCyan, 0.22 + 0.45 * vRidge) + electricCyan * vPulse * 1.15 + amberGlow * vAmberPulse * 0.85;
      float alpha = vFog * diagWeight * (0.18 + 0.38 * vRidge + 0.42 * vPulse + 0.24 * vAmberPulse);
      gl_FragColor = vec4(col * alpha, alpha);
    }
  \`;

  // Continuous-scroll nodes: each node smoothly glides +uScroll and wraps invisibly behind fog!
  const NODE_VERT = \`
    \${TERRAIN_GLSL}
    attribute float aIsAmber;
    attribute float aElevated;
    attribute float aSeed;
    attribute float aSize;
    uniform float uPhase;
    uniform float uScroll;
    uniform float uHeight;
    varying float vIsAmber;
    varying float vAlpha;
    varying float vPulse;

    void main() {
      float x = position.x;
      float zWorld = wrapContinuousZ(position.z, uScroll);
      float zMat = zWorld - uScroll;
      float y = terrainHeight(x, zMat, uPhase) + aElevated;
      float fog = fogFactor(zWorld);
      float pulse = 0.68 + 0.32 * sin(uPhase * 2.0 + aSeed);
      vIsAmber = aIsAmber;
      vPulse = pulse;

      vec4 mvPos = modelViewMatrix * vec4(x, y, zWorld, 1.0);
      gl_Position = projectionMatrix * mvPos;
      float dist = max(-mvPos.z, 1.0);
      gl_PointSize = clamp(aSize * (uHeight / 1080.0) * (17.0 / dist), 1.5, 38.0);
      vAlpha = fog * (0.55 + 0.45 * pulse);
    }
  \`;

  const NODE_FRAG = \`
    varying float vIsAmber;
    varying float vAlpha;
    varying float vPulse;
    void main() {
      vec2 c = gl_PointCoord - 0.5;
      float r = length(c) * 2.0;
      if (r > 1.0) discard;
      float core = exp(-r * r * 14.0);
      float halo = exp(-r * r * 3.4) * 0.55;
      vec3 col = mix(vec3(0.22, 0.90, 1.42), vec3(1.65, 0.86, 0.22), vIsAmber) * (0.85 + 0.35 * vPulse);
      float alpha = (core * 1.45 + halo) * vAlpha;
      gl_FragColor = vec4(col * alpha, alpha);
    }
  \`;

  // Continuous-scroll 3D Data Arcs: every arc's anchor wraps as a rigid whole tile behind the fog plane!
  const ARC_VERT = \`
    \${TERRAIN_GLSL}
    attribute float aTileAnchorZ;
    attribute float aRelZ;
    attribute float aArcU;
    attribute float aHeight;
    attribute float aIsAmber;
    attribute float aPhaseOffset;
    attribute float aSpeedMul;
    uniform float uPhase;
    uniform float uScroll;
    varying float vArcU;
    varying float vIsAmber;
    varying float vPhaseOffset;
    varying float vSpeedMul;
    varying float vFog;

    void main() {
      float x = position.x;
      // Wrap the whole arc using its shared tile anchor so endpoints NEVER split or snap!
      float wrappedAnchor = wrapContinuousZ(aTileAnchorZ, uScroll);
      float zWorld = wrappedAnchor + aRelZ;
      float zMat = zWorld - uScroll;
      float y = terrainHeight(x, zMat, uPhase) + sin(aArcU * 3.14159265) * aHeight;

      vArcU = aArcU;
      vIsAmber = aIsAmber;
      vPhaseOffset = aPhaseOffset;
      vSpeedMul = aSpeedMul;
      // Fade cleanly based on the tile anchor so an entire arc enters/exits horizon fog smoothly
      vFog = fogFactor(wrappedAnchor) * fogFactor(zWorld);

      vec4 wp = modelMatrix * vec4(x, y, zWorld, 1.0);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const ARC_FRAG = \`
    uniform float uT;
    varying float vArcU;
    varying float vIsAmber;
    varying float vPhaseOffset;
    varying float vSpeedMul;
    varying float vFog;
    void main() {
      float head = fract(uT * vSpeedMul + vPhaseOffset);
      float d = abs(vArcU - head);
      d = min(d, 1.0 - d);
      float packet = exp(-d * d * 95.0);
      float trail = exp(-pow(fract(head - vArcU) * 4.5, 2.0)) * 0.45;
      float endFade = smoothstep(0.0, 0.08, vArcU) * smoothstep(1.0, 0.92, vArcU);
      vec3 col = mix(vec3(0.22, 0.94, 1.45), vec3(1.55, 0.90, 0.28), vIsAmber);
      float intensity = (0.14 + packet * 1.40 + trail) * endFade * vFog;
      gl_FragColor = vec4(col * intensity, intensity);
    }
  \`;

  // 1. Sky Dome
  const skyMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
  }));
  const backdrop = tracker.track(new THREE.Mesh(new THREE.SphereGeometry(75, 48, 32), skyMat));
  scene.add(backdrop);

  // 2. Occluding Dark Glassy Terrain Surface
  const surfPos = new Float32Array(NX * NZ * 3);
  const surfIndices = [];
  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      const idx = iz * NX + ix;
      surfPos[idx * 3] = getXBase(ix);
      surfPos[idx * 3 + 1] = 0;
      surfPos[idx * 3 + 2] = getZBase(iz);
    }
  }
  for (let iz = 0; iz < NZ - 1; iz++) {
    for (let ix = 0; ix < NX - 1; ix++) {
      const a = iz * NX + ix;
      surfIndices.push(a, a + NX, a + 1, a + 1, a + NX, a + NX + 1);
    }
  }
  const surfGeo = tracker.track(new THREE.BufferGeometry());
  surfGeo.setAttribute('position', new THREE.BufferAttribute(surfPos, 3));
  surfGeo.setIndex(surfIndices);
  const surfMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 }, uScroll: { value: 0 } },
    vertexShader: SURFACE_VERT,
    fragmentShader: SURFACE_FRAG,
    transparent: true,
    depthWrite: true,
  }));
  scene.add(new THREE.Mesh(surfGeo, surfMat));

  // 3. Neural Filament Network
  const segList = [];
  const segKinds = [];
  const pushSeg = (ix1, iz1, ix2, iz2, kind) => {
    segList.push(getXBase(ix1), 0, getZBase(iz1), getXBase(ix2), 0, getZBase(iz2));
    segKinds.push(kind, kind);
  };
  for (let iz = 0; iz < NZ; iz++) {
    for (let ix = 0; ix < NX; ix++) {
      if (ix + 1 < NX) pushSeg(ix, iz, ix + 1, iz, 0);
      if (iz + 1 < NZ) pushSeg(ix, iz, ix, iz + 1, 0);
      if (ix + 1 < NX && iz + 1 < NZ && (ix + (iz % 10)) % 3 === 0) {
        pushSeg(ix, iz, ix + 1, iz + 1, 1);
      }
    }
  }
  const lineGeo = tracker.track(new THREE.BufferGeometry());
  lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(segList, 3));
  lineGeo.setAttribute('aKind', new THREE.Float32BufferAttribute(segKinds, 1));
  const lineMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 }, uScroll: { value: 0 } },
    vertexShader: FILAMENT_VERT,
    fragmentShader: FILAMENT_FRAG,
    transparent: true,
    depthWrite: false,
    blending: ctx.isTransparent ? THREE.NormalBlending : THREE.AdditiveBlending,
  }));
  scene.add(new THREE.LineSegments(lineGeo, lineMat));

  // 4. Strictly Periodic Glowing Nodes (tiled cleanly across 8 PERIOD_L spans)
  const nodePosArr = [];
  const nodeAmberArr = [];
  const nodeElevArr = [];
  const nodeSeedArr = [];
  const nodeSizeArr = [];

  for (let tile = 0; tile < 8; tile++) {
    const tileZ0 = Z_FAR + tile * PERIOD_L;
    for (let kz = 0; kz < 10; kz++) {
      const z = tileZ0 + kz * DZ;
      for (let ix = 0; ix < NX; ix += 2) {
        const h1 = vmVideo.math.hash2D(ix, kz);
        const h2 = vmVideo.math.hash2D(ix + 91, kz + 17);
        const x = getXBase(ix);
        nodePosArr.push(x, 0, z);
        nodeAmberArr.push(h1 > 0.80 ? 1.0 : 0.0);
        nodeElevArr.push(0.0);
        nodeSeedArr.push(h2 * Math.PI * 2);
        nodeSizeArr.push(h1 > 0.80 ? 16.0 + h2 * 12.0 : 9.0 + h2 * 8.0);

        if (ix % 4 === 0 && kz % 2 === 0 && h1 > 0.36) {
          nodePosArr.push(x, 0, z);
          nodeAmberArr.push(h2 > 0.70 ? 1.0 : 0.0);
          nodeElevArr.push(0.55 + h2 * 1.15);
          nodeSeedArr.push(h1 * Math.PI * 2);
          nodeSizeArr.push(21.0 + h1 * 16.0);
        }
      }
    }
  }
  const nodeGeo = tracker.track(new THREE.BufferGeometry());
  nodeGeo.setAttribute('position', new THREE.Float32BufferAttribute(nodePosArr, 3));
  nodeGeo.setAttribute('aIsAmber', new THREE.Float32BufferAttribute(nodeAmberArr, 1));
  nodeGeo.setAttribute('aElevated', new THREE.Float32BufferAttribute(nodeElevArr, 1));
  nodeGeo.setAttribute('aSeed', new THREE.Float32BufferAttribute(nodeSeedArr, 1));
  nodeGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(nodeSizeArr, 1));

  const nodeMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 }, uScroll: { value: 0 }, uHeight: { value: ctx.height } },
    vertexShader: NODE_VERT,
    fragmentShader: NODE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: ctx.isTransparent ? THREE.NormalBlending : THREE.AdditiveBlending,
  }));
  scene.add(new THREE.Points(nodeGeo, nodeMat));

  // 5. Continuous Rigid-Tile Sweeping 3D Data Arcs (ZERO mid-clip snap!)
  const ARC_SEGS = 28;
  const arcBlueprints = [
    { x0: -9.5, dz0: 1.0, x1: 6.8, dz1: -2.2, h: 2.7, amber: 0, speed: 1, off: 0.12 },
    { x0: 11.2, dz0: 0.4, x1: -4.4, dz1: -3.2, h: 3.3, amber: 1, speed: 1, off: 0.58 },
    { x0: -13.5, dz0: 2.2, x1: -2.2, dz1: -1.1, h: 2.2, amber: 0, speed: 2, off: 0.31 },
  ];
  const arcPositions = [];
  const arcAnchorZ = [];
  const arcRelZ = [];
  const arcU = [];
  const arcH = [];
  const arcAmber = [];
  const arcOff = [];
  const arcSpd = [];

  for (let tile = 0; tile < 8; tile++) {
    const anchorZ = Z_FAR + (tile + 0.5) * PERIOD_L;
    for (const bp of arcBlueprints) {
      for (let s = 0; s < ARC_SEGS; s++) {
        const u0 = s / ARC_SEGS;
        const u1 = (s + 1) / ARC_SEGS;
        const xA = bp.x0 + (bp.x1 - bp.x0) * u0;
        const xB = bp.x0 + (bp.x1 - bp.x0) * u1;
        const rA = bp.dz0 + (bp.dz1 - bp.dz0) * u0;
        const rB = bp.dz0 + (bp.dz1 - bp.dz0) * u1;

        arcPositions.push(xA, 0, 0, xB, 0, 0);
        arcAnchorZ.push(anchorZ, anchorZ);
        arcRelZ.push(rA, rB);
        arcU.push(u0, u1);
        arcH.push(bp.h, bp.h);
        arcAmber.push(bp.amber, bp.amber);
        arcOff.push(bp.off, bp.off);
        arcSpd.push(bp.speed, bp.speed);
      }
    }
  }
  const arcGeo = tracker.track(new THREE.BufferGeometry());
  arcGeo.setAttribute('position', new THREE.Float32BufferAttribute(arcPositions, 3));
  arcGeo.setAttribute('aTileAnchorZ', new THREE.Float32BufferAttribute(arcAnchorZ, 1));
  arcGeo.setAttribute('aRelZ', new THREE.Float32BufferAttribute(arcRelZ, 1));
  arcGeo.setAttribute('aArcU', new THREE.Float32BufferAttribute(arcU, 1));
  arcGeo.setAttribute('aHeight', new THREE.Float32BufferAttribute(arcH, 1));
  arcGeo.setAttribute('aIsAmber', new THREE.Float32BufferAttribute(arcAmber, 1));
  arcGeo.setAttribute('aPhaseOffset', new THREE.Float32BufferAttribute(arcOff, 1));
  arcGeo.setAttribute('aSpeedMul', new THREE.Float32BufferAttribute(arcSpd, 1));

  const arcMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 }, uScroll: { value: 0 }, uT: { value: 0 } },
    vertexShader: ARC_VERT,
    fragmentShader: ARC_FRAG,
    transparent: true,
    depthWrite: false,
    blending: ctx.isTransparent ? THREE.NormalBlending : THREE.AdditiveBlending,
  }));
  scene.add(new THREE.LineSegments(arcGeo, arcMat));

  return {
    engine: '3d-webgl',
    scene,
    camera,
    backdrop,
    bloom: { strength: 0.48, radius: 0.60, threshold: 0.64 },
    grade: { chromaticAberration: 0.0009, vignetteStrength: 0.28, exposure: 0.96, contrast: 1.09 },
    update(frame) {
      const p = frame.phase;
      const scroll = frame.t * PERIOD_L;

      skyMat.uniforms.uPhase.value = p;
      surfMat.uniforms.uPhase.value = p;
      surfMat.uniforms.uScroll.value = scroll;
      lineMat.uniforms.uPhase.value = p;
      lineMat.uniforms.uScroll.value = scroll;
      nodeMat.uniforms.uPhase.value = p;
      nodeMat.uniforms.uScroll.value = scroll;
      arcMat.uniforms.uPhase.value = p;
      arcMat.uniforms.uScroll.value = scroll;
      arcMat.uniforms.uT.value = frame.t;

      camera.position.x = 1.05 * Math.sin(p);
      camera.position.y = 3.55 + 0.22 * Math.cos(p);
      camera.position.z = 6.2;
      camera.lookAt(0.32 * Math.sin(p + 0.4), 0.14 + 0.08 * Math.cos(p), -20.0);
      camera.rotation.z += 0.018 * Math.cos(p);
    },
    dispose() {},
  };
}`;

// =========================================================================
// 3. 3D Sapphire Glass & Orbital Rings (3D WebGL — Genuine 3D Precession & Orbit)
// =========================================================================
const SAPPHIRE_GLASS_RINGS_CODE = `export function createScene(ctx, vmVideo, tracker) {
  const { THREE } = vmVideo;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, ctx.width / ctx.height, 0.1, 100);
  camera.position.set(0, 0.25, 11.8);

  if (ctx.renderer) {
    vmVideo.three.buildStudioLightingRig(ctx.renderer, scene, 'luxury-dark', tracker);
  }

  const BACKDROP_VERT = \`
    varying vec3 vDir;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vDir = normalize(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  \`;

  const BACKDROP_FRAG = \`
    varying vec3 vDir;
    void main() {
      vec3 d = normalize(vDir);
      float centerDist = length(d.xy * vec2(0.85, 1.1));
      float radialGlow = exp(-centerDist * centerDist * 3.8);
      float softHorizon = exp(-pow((d.y + 0.08) * 2.5, 2.0)) * 0.45;
      vec3 outerNavy = vec3(0.004, 0.008, 0.022);
      vec3 centerNavy = vec3(0.016, 0.042, 0.112);
      vec3 cyanTint = vec3(0.010, 0.055, 0.120);
      gl_FragColor = vec4(mix(outerNavy, centerNavy, radialGlow) + cyanTint * softHorizon * radialGlow, 1.0);
    }
  \`;

  const CORE_VERT = \`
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
  \`;

  const CORE_FRAG = \`
    uniform float uPhase;
    varying vec3 vWorldPos;
    varying vec3 vWorldNormal;
    varying vec3 vLocalPos;
    void main() {
      vec3 N = normalize(vWorldNormal);
      vec3 V = normalize(cameraPosition - vWorldPos);
      float ndotv = clamp(dot(N, V), 0.0, 1.0);
      float fresnel = pow(1.0 - ndotv, 2.6);

      float theta = atan(vLocalPos.z, vLocalPos.x);
      float caustic = 0.5 + 0.5 * sin(theta * 3.0 + vLocalPos.y * 4.5 - uPhase);
      float caustic2 = 0.5 + 0.5 * cos(theta * 2.0 - vLocalPos.y * 3.2 + uPhase * 2.0);
      float shimmer = pow(caustic * caustic2, 1.6);

      vec3 deepSapphire = vec3(0.008, 0.028, 0.095);
      vec3 royalCobalt = vec3(0.032, 0.145, 0.48);
      vec3 iceCyan = vec3(0.14, 0.68, 1.05);
      vec3 warmGoldGlint = vec3(0.95, 0.68, 0.30);

      vec3 Hkey = normalize(normalize(vec3(-4.0, 5.0, 4.5)) + V);
      vec3 Hrim = normalize(normalize(vec3(5.0, 3.0, -4.0)) + V);
      float specKey = pow(max(dot(N, Hkey), 0.0), 96.0);
      float specRim = pow(max(dot(N, Hrim), 0.0), 42.0);

      vec3 col = mix(deepSapphire, royalCobalt, 0.25 + 0.55 * fresnel + 0.35 * shimmer);
      col += iceCyan * (fresnel * 0.60 + specRim * 0.52);
      col += warmGoldGlint * (specKey * 0.80);
      gl_FragColor = vec4(col, 1.0);
    }
  \`;

  // 1. Midnight-Navy Radial Studio Backdrop (automatically hidden in transparent/black/greenscreen)
  const backdropMat = tracker.track(new THREE.ShaderMaterial({
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
  }));
  const backdrop = tracker.track(new THREE.Mesh(new THREE.SphereGeometry(48, 48, 32), backdropMat));
  scene.add(backdrop);

  // 2. Centerpiece Sapphire Core + Refractive Glass Shell
  const coreGeo = tracker.track(new THREE.SphereGeometry(1.02, 64, 48));
  const coreMat = tracker.track(new THREE.ShaderMaterial({
    uniforms: { uPhase: { value: 0 } },
    vertexShader: CORE_VERT,
    fragmentShader: CORE_FRAG,
  }));
  const coreMesh = new THREE.Mesh(coreGeo, coreMat);
  scene.add(coreMesh);

  const glassGeo = tracker.track(new THREE.SphereGeometry(1.38, 84, 56));
  const glassMat = vmVideo.three.createMaterialPreset('sapphire-glass', tracker);
  const glassMesh = new THREE.Mesh(glassGeo, glassMat);
  scene.add(glassMesh);

  // 3. Beveled Luxury Orbital Rings with Genuine 3D Gyroscopic Tilt & Precession
  function createBeveledRingGeometry(radius, width, thickness) {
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
      new THREE.Vector2(rIn + bevel, -halfT),
    ];
    const geo = new THREE.LatheGeometry(profile, 160);
    geo.computeVertexNormals();
    return tracker.track(geo);
  }

  const goldMat = vmVideo.three.createMaterialPreset('brushed-gold', tracker);
  const platinumMat = vmVideo.three.createMaterialPreset('brushed-platinum', tracker);
  const beadGoldMat = tracker.track(new THREE.MeshStandardMaterial({
    color: 0xffd27d,
    emissive: 0x663f10,
    emissiveIntensity: 0.55,
    metalness: 0.95,
    roughness: 0.12,
    envMapIntensity: 2.0,
  }));
  const beadPlatinumMat = tracker.track(new THREE.MeshStandardMaterial({
    color: 0xeaf4ff,
    emissive: 0x164a78,
    emissiveIntensity: 0.50,
    metalness: 0.96,
    roughness: 0.10,
    envMapIntensity: 2.0,
  }));
  const beadGeo = tracker.track(new THREE.SphereGeometry(0.085, 24, 16));
  const collarGeo = tracker.track(new THREE.BoxGeometry(0.18, 0.11, 0.18));

  function makeRing(cfg) {
    const precessGroup = new THREE.Group();
    const tiltGroup = new THREE.Group();
    const spinGroup = new THREE.Group();

    const ringMesh = new THREE.Mesh(createBeveledRingGeometry(cfg.radius, cfg.bandW, cfg.bandT), cfg.mat);
    spinGroup.add(ringMesh);

    // Sculpted metallic accent clasps + luminous orbital satellites so 3D rotation reads unmistakably
    for (let i = 0; i < cfg.beadCount; i++) {
      const ang = (i / cfg.beadCount) * Math.PI * 2;
      const bead = new THREE.Mesh(beadGeo, cfg.beadMat);
      bead.position.set(Math.cos(ang) * cfg.radius, 0, Math.sin(ang) * cfg.radius);
      spinGroup.add(bead);

      const clasp = new THREE.Mesh(collarGeo, cfg.claspMat);
      const claspAng = ang + Math.PI / cfg.beadCount;
      clasp.position.set(Math.cos(claspAng) * cfg.radius, 0, Math.sin(claspAng) * cfg.radius);
      clasp.rotation.y = -claspAng;
      spinGroup.add(clasp);
    }

    tiltGroup.add(spinGroup);
    precessGroup.add(tiltGroup);
    scene.add(precessGroup);
    return { precessGroup, tiltGroup, spinGroup, cfg };
  }

  const rings = [
    makeRing({
      radius: 2.05, bandW: 0.13, bandT: 0.06, mat: goldMat, beadMat: beadPlatinumMat, claspMat: platinumMat,
      beadCount: 2, baseTilt: [0.58, 0.0, -0.36], tiltWaveX: 0.34, tiltWaveZ: 0.24, precessMul: 1, spinMul: 1, phaseOff: 0,
    }),
    makeRing({
      radius: 2.70, bandW: 0.145, bandT: 0.058, mat: platinumMat, beadMat: beadGoldMat, claspMat: goldMat,
      beadCount: 3, baseTilt: [-0.72, 0.0, 0.48], tiltWaveX: 0.28, tiltWaveZ: 0.32, precessMul: -1, spinMul: -2, phaseOff: 1.6,
    }),
    makeRing({
      radius: 3.36, bandW: 0.10, bandT: 0.050, mat: goldMat, beadMat: beadPlatinumMat, claspMat: platinumMat,
      beadCount: 4, baseTilt: [1.08, 0.0, 0.26], tiltWaveX: 0.24, tiltWaveZ: 0.30, precessMul: 1, spinMul: 1, phaseOff: 3.1,
    }),
  ];

  return {
    engine: '3d-webgl',
    scene,
    camera,
    backdrop,
    bloom: { strength: 0.30, radius: 0.52, threshold: 0.80 },
    grade: { chromaticAberration: 0.0006, vignetteStrength: 0.26, exposure: 1.0, contrast: 1.08 },
    update(frame) {
      const p = frame.phase;
      coreMat.uniforms.uPhase.value = p;
      coreMesh.rotation.y = p;
      glassMesh.rotation.y = p * 1.0;

      // True 3D gyroscopic orbital precession & dynamic plane tilting (100% periodic)
      for (const r of rings) {
        const c = r.cfg;
        r.precessGroup.rotation.y = c.precessMul * p;
        r.tiltGroup.rotation.x = c.baseTilt[0] + Math.sin(p + c.phaseOff) * c.tiltWaveX;
        r.tiltGroup.rotation.z = c.baseTilt[2] + Math.cos(p + c.phaseOff) * c.tiltWaveZ;
        r.spinGroup.rotation.y = c.spinMul * p;
      }

      // Slow sweeping cinematic 3D camera orbit (reveals depth & parallax cleanly)
      vmVideo.three.cameraRig.orbit(camera, p, {
        radius: 11.7,
        baseAzimuth: 0,
        azimuthSwingRad: 0.36,
        baseY: 0.28,
        bobY: 0.46,
        lookAt: [0, 0, 0],
      });
    },
    dispose() {},
  };
}`;

// =========================================================================
// 4. 2D Corporate Growth Chart (2D Canvas — 3-Act Timing, Zero Second Shimmer Sweep!)
// =========================================================================
const CORPORATE_GROWTH_CHART_CODE = `export function createScene(ctx, vmVideo) {
  const { easing, canvas2d } = vmVideo;
  const { clamp01 } = vmVideo.math;

  const chart = { left: 270, right: 1650, top: 185, bottom: 875, width: 1380, height: 690 };
  const barRatios = [0.24, 0.34, 0.43, 0.56, 0.72, 0.90];
  const barWidth = 122;
  const sidePad = 85;
  const usableW = chart.width - sidePad * 2;
  const stepX = (usableW - barWidth) / (barRatios.length - 1);

  const bars = barRatios.map((ratio, i) => {
    const x = chart.left + sidePad + i * stepX;
    const targetH = ratio * chart.height;
    const topY = chart.bottom - targetH;
    return {
      x,
      cx: x + barWidth * 0.5,
      w: barWidth,
      targetH,
      topY,
      startNorm: 0.16 + i * 0.062,
      durNorm: 0.22,
    };
  });

  const peakPts = bars.map((b) => ({ x: b.cx, y: b.topY - 54 }));
  const arrowTipPt = { x: chart.right - 34, y: chart.top + 8 };
  const controlPts = [{ x: chart.left + 28, y: peakPts[0].y + 52 }, ...peakPts, arrowTipPt];
  const curveLookup = canvas2d.buildSmoothCurve(controlPts, 72);
  const milestonePoints = peakPts.map((pt, idx) => ({
    x: pt.x,
    y: pt.y,
    uThreshold: curveLookup.milestoneU[idx + 1],
  }));

  return {
    engine: '2d-canvas',
    renderFrame(c, frame) {
      // 1. Background strictly honors studio / black / greenscreen / transparent
      canvas2d.paintBackground2D(c, ctx.width, ctx.height, ctx.backgroundMode, (bgCtx, w, h) => {
        const bgGrad = bgCtx.createRadialGradient(w * 0.5, h * 0.46, w * 0.06, w * 0.5, h * 0.5, w * 0.62);
        bgGrad.addColorStop(0, '#10203d');
        bgGrad.addColorStop(0.55, '#0a1428');
        bgGrad.addColorStop(1, '#050b17');
        bgCtx.fillStyle = bgGrad;
        bgCtx.fillRect(0, 0, w, h);
      });

      // 3-Act Architecture:
      // Act 1 (intro 0..1) builds grid -> bars -> golden curve + arrow.
      // Act 2 (hold) keeps chart clean and alive (NO unwanted second shimmer sweep!).
      // Act 3 (optional outro) fades gracefully if outroSec > 0.
      const act = frame.threeAct;
      const intro = act.intro;
      const outroAlpha = 1 - easing.easeInOutCubic(act.outro);
      // Subtle calm alive breathing during Hold (2.8s gentle breath cycle)
      const holdBreath = act.holdElapsedSec > 0
        ? 0.5 - 0.5 * Math.cos(act.holdElapsedSec * Math.PI * 0.65)
        : 0;

      canvas2d.withVirtualSpace(c, ctx.width, ctx.height, (g) => {
        g.save();
        g.globalAlpha = outroAlpha;

        if (ctx.backgroundMode === 'studio') {
          canvas2d.drawDotGrid(g, { spacing: 60, size: 2, color: 'rgba(130, 175, 225, 0.055)' });

          const auraStrength = easing.easeOutCubic(clamp01((intro - 0.18) / 0.55));
          if (auraStrength > 0.001) {
            const aura = g.createRadialGradient(1120, 620, 40, 1120, 620, 620);
            const breatheMul = 1 + holdBreath * 0.14;
            aura.addColorStop(0, \`rgba(20, 184, 166, \${0.11 * auraStrength * breatheMul})\`);
            aura.addColorStop(0.6, \`rgba(14, 116, 144, \${0.045 * auraStrength * breatheMul})\`);
            aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
            g.fillStyle = aura;
            g.fillRect(200, 100, 1520, 900);
          }

          // Dark glass presentation card frame
          const frameFade = easing.easeOutCubic(clamp01(intro / 0.18));
          g.save();
          g.globalAlpha = outroAlpha * frameFade;
          g.fillStyle = 'rgba(8, 17, 34, 0.42)';
          g.strokeStyle = 'rgba(148, 188, 232, 0.12)';
          g.lineWidth = 1.5;
          g.beginPath();
          g.roundRect(185, 115, 1550, 845, 22);
          g.fill();
          g.stroke();
          g.restore();
        }

        // 2. Grid lines & clean axes
        const hGridCount = 5;
        for (let i = 1; i <= hGridCount; i++) {
          const p = easing.easeOutQuart(clamp01((intro - i * 0.015) / 0.15));
          if (p <= 0) continue;
          const y = chart.bottom - (i / hGridCount) * chart.height;
          g.strokeStyle = 'rgba(148, 188, 232, 0.11)';
          g.lineWidth = 1.25;
          g.beginPath();
          g.moveTo(chart.left, y);
          g.lineTo(chart.left + chart.width * p, y);
          g.stroke();
        }

        for (let i = 0; i < bars.length; i++) {
          const p = easing.easeOutQuart(clamp01((intro - 0.02 - i * 0.014) / 0.14));
          if (p <= 0) continue;
          g.strokeStyle = 'rgba(148, 188, 232, 0.065)';
          g.lineWidth = 1.0;
          g.beginPath();
          g.moveTo(bars[i].cx, chart.bottom);
          g.lineTo(bars[i].cx, chart.bottom - chart.height * p);
          g.stroke();
        }

        const axisP = easing.easeOutQuart(clamp01(intro / 0.20));
        if (axisP > 0) {
          g.strokeStyle = 'rgba(195, 220, 248, 0.50)';
          g.lineWidth = 2.5;
          g.lineCap = 'round';
          g.beginPath();
          g.moveTo(chart.left, chart.bottom);
          g.lineTo(chart.left, chart.bottom - chart.height * axisP);
          g.stroke();

          g.beginPath();
          g.moveTo(chart.left, chart.bottom);
          g.lineTo(chart.left + chart.width * axisP, chart.bottom);
          g.stroke();

          for (let i = 1; i <= hGridCount; i++) {
            const tickThresh = i / hGridCount;
            if (axisP > tickThresh * 0.85) {
              const tickFade = clamp01((axisP - tickThresh * 0.85) / 0.15);
              const y = chart.bottom - tickThresh * chart.height;
              g.strokeStyle = \`rgba(195, 220, 248, \${0.42 * tickFade})\`;
              g.lineWidth = 2.0;
              g.beginPath();
              g.moveTo(chart.left - 10, y);
              g.lineTo(chart.left, y);
              g.stroke();
            }
          }
        }

        // 3. Six Staggered Emerald-Teal Rounded Bars
        for (let i = 0; i < bars.length; i++) {
          const b = bars[i];
          const prog = easing.easeOutQuart(clamp01((intro - b.startNorm) / b.durNorm));
          if (prog <= 0.001) continue;

          const curH = b.targetH * prog;
          const curY = chart.bottom - curH;
          const cornerR = Math.min(14, curH * 0.5);

          g.save();
          if (!ctx.isGreenscreen) {
            g.shadowColor = 'rgba(4, 12, 26, 0.50)';
            g.shadowBlur = 20;
            g.shadowOffsetY = 8;
          }
          const barGrad = g.createLinearGradient(0, curY, 0, chart.bottom);
          barGrad.addColorStop(0, '#36f1b4');
          barGrad.addColorStop(0.28, '#10b99e');
          barGrad.addColorStop(1, '#064663');
          g.fillStyle = barGrad;
          canvas2d.drawRoundedTopBar(g, b.x, curY, b.w, curH, cornerR);
          g.fill();
          g.restore();

          // Subtle bevel & top highlight cap (calm static sheen — no flashing)
          g.save();
          canvas2d.drawRoundedTopBar(g, b.x, curY, b.w, curH, cornerR);
          g.clip();
          const sideShine = g.createLinearGradient(b.x, 0, b.x + 28, 0);
          sideShine.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
          sideShine.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
          g.fillStyle = sideShine;
          g.fillRect(b.x, curY, 28, curH);

          g.fillStyle = 'rgba(176, 255, 232, 0.80)';
          g.fillRect(b.x, curY, b.w, Math.min(6, curH));
          g.restore();
        }

        // Re-crisp baseline on top of bar bottoms
        if (axisP > 0) {
          g.strokeStyle = 'rgba(210, 232, 255, 0.55)';
          g.lineWidth = 2.5;
          g.beginPath();
          g.moveTo(chart.left, chart.bottom);
          g.lineTo(chart.left + chart.width * axisP, chart.bottom);
          g.stroke();
        }

        // 4. Golden-Amber Trend Line, Under-Curve Glow, Milestones & Arrowhead
        const curveU = easing.easeInOutCubic(clamp01((intro - 0.48) / 0.52));
        if (curveU > 0.002) {
          const sample = canvas2d.sampleSmoothCurve(curveLookup, curveU);
          const activePts = curveLookup.pts.slice(0, sample.maxIndex + 1);
          activePts.push(sample.partialPoint);

          if (!ctx.isGreenscreen && activePts.length >= 2) {
            g.save();
            g.beginPath();
            g.moveTo(activePts[0].x, chart.bottom);
            for (let i = 0; i < activePts.length; i++) g.lineTo(activePts[i].x, activePts[i].y);
            g.lineTo(sample.x, chart.bottom);
            g.closePath();
            const underGrad = g.createLinearGradient(0, chart.top, 0, chart.bottom);
            underGrad.addColorStop(0, 'rgba(251, 191, 36, 0.17)');
            underGrad.addColorStop(0.55, 'rgba(245, 158, 11, 0.05)');
            underGrad.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
            g.fillStyle = underGrad;
            g.fill();
            g.restore();
          }

          canvas2d.drawGlowingCurve(g, activePts, {
            coreWidth: 4.5,
            disableBloom: ctx.isGreenscreen,
          });

          // Crisp milestone dots (NO second traveling shimmer sweep after intro!)
          for (let i = 0; i < milestonePoints.length; i++) {
            const mp = milestonePoints[i];
            if (curveU < mp.uThreshold) continue;
            const since = clamp01((curveU - mp.uThreshold) / 0.08);
            const pop = easing.easeOutCubic(since);

            if (!ctx.isGreenscreen && since < 1.0) {
              g.strokeStyle = \`rgba(255, 224, 130, \${(1 - since) * 0.65})\`;
              g.lineWidth = 2.5;
              g.beginPath();
              g.arc(mp.x, mp.y, 12 + since * 24, 0, Math.PI * 2);
              g.stroke();
            }

            if (!ctx.isGreenscreen) {
              const haloR = (i === milestonePoints.length - 1 ? 30 : 22) * pop;
              const halo = g.createRadialGradient(mp.x, mp.y, 0, mp.x, mp.y, haloR);
              halo.addColorStop(0, 'rgba(255, 228, 148, 0.80)');
              halo.addColorStop(0.45, 'rgba(245, 158, 11, 0.30)');
              halo.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
              g.fillStyle = halo;
              g.beginPath();
              g.arc(mp.x, mp.y, haloR, 0, Math.PI * 2);
              g.fill();
            }

            g.fillStyle = '#091426';
            g.beginPath();
            g.arc(mp.x, mp.y, 9.5 * pop, 0, Math.PI * 2);
            g.fill();

            g.strokeStyle = '#ffd166';
            g.lineWidth = 3.0;
            g.beginPath();
            g.arc(mp.x, mp.y, 9.5 * pop, 0, Math.PI * 2);
            g.stroke();

            g.fillStyle = '#fff9e6';
            g.beginPath();
            g.arc(mp.x, mp.y, 4.6 * pop, 0, Math.PI * 2);
            g.fill();
          }

          // Subtle calm glow at final arrowhead during Alive Hold only
          if (!ctx.isGreenscreen && curveU > 0.96) {
            const tipFade = clamp01((curveU - 0.96) / 0.04);
            const auraR = 42 + holdBreath * 8;
            const tipGlow = g.createRadialGradient(sample.x, sample.y, 0, sample.x, sample.y, auraR);
            tipGlow.addColorStop(0, \`rgba(255, 240, 185, \${(0.45 + 0.14 * holdBreath) * tipFade})\`);
            tipGlow.addColorStop(0.5, \`rgba(251, 191, 36, \${(0.22 + 0.08 * holdBreath) * tipFade})\`);
            tipGlow.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
            g.fillStyle = tipGlow;
            g.beginPath();
            g.arc(sample.x, sample.y, auraR, 0, Math.PI * 2);
            g.fill();
          }

          const arrowScale = clamp01(curveU / 0.06) * (1 + holdBreath * 0.035);
          canvas2d.drawArrowhead(g, sample.x, sample.y, sample.angle, arrowScale * 1.05, {
            fill: '#fff5cf',
            glowColor: ctx.isGreenscreen ? undefined : 'rgba(255, 209, 102, 0.80)',
            glowBlur: ctx.isGreenscreen ? 0 : 14 + holdBreath * 5,
          });
        }

        g.restore();
      });
    },
    dispose() {},
  };
}`;

export const VIDEO_STARTER_SCENES = [
  {
    id: 'abstract-silk-waves',
    title: 'Abstract Silk Waves (3D)',
    engine: '3d-webgl',
    description:
      'Calm 12-second seamless luxury loop of sculpted cobalt-and-gold liquid silk ribbons with subtle studio bokeh.',
    recommendedDurationSec: 12,
    recommendedLoopMode: 'seamless',
    recommendedBackgroundMode: 'studio',
    recommendedIntroSec: 0,
    recommendedOutroSec: 0,
    tags: ['3d', 'abstract', 'luxury', 'seamless', 'silk'],
    code: ABSTRACT_SILK_WAVES_CODE,
  },
  {
    id: 'ai-neural-horizon',
    title: 'AI Neural Horizon (3D)',
    engine: '3d-webgl',
    description:
      'Continuous zero-snap infinite neural landscape flyover with glowing cyan/amber nodes and seamless data arcs.',
    recommendedDurationSec: 8,
    recommendedLoopMode: 'seamless',
    recommendedBackgroundMode: 'studio',
    recommendedIntroSec: 0,
    recommendedOutroSec: 0,
    tags: ['3d', 'ai', 'technology', 'network', 'seamless'],
    code: AI_NEURAL_HORIZON_CODE,
  },
  {
    id: 'sapphire-glass-rings',
    title: '3D Sapphire Glass & Orbital Rings',
    engine: '3d-webgl',
    description:
      'Refractive sapphire core surrounded by brushed-gold & platinum beveled rings with genuine 3D orbital precession and sweeping studio camera orbit.',
    recommendedDurationSec: 10,
    recommendedLoopMode: 'seamless',
    recommendedBackgroundMode: 'studio',
    recommendedIntroSec: 0,
    recommendedOutroSec: 0,
    tags: ['3d', 'glass', 'gold', 'luxury', 'orbital'],
    code: SAPPHIRE_GLASS_RINGS_CODE,
  },
  {
    id: 'corporate-growth-chart',
    title: '2D Corporate Growth Chart',
    engine: '2d-canvas',
    description:
      'Typography-free fintech growth chart using 3-Act timing (crisp intro -> calm alive hold -> optional outro) with zero redundant shimmer sweep.',
    recommendedDurationSec: 8,
    recommendedLoopMode: 'oneshot-3act',
    recommendedBackgroundMode: 'studio',
    recommendedIntroSec: 4.4,
    recommendedOutroSec: 0,
    tags: ['2d', 'corporate', 'fintech', 'chart', '3-act'],
    code: CORPORATE_GROWTH_CHART_CODE,
  },
];

export function getVideoStarterById(id) {
  return VIDEO_STARTER_SCENES.find((s) => s.id === id);
}
