import * as THREE from 'three';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { clamp } from './mathAndMotion';
import type {
  VideoAoConfig,
  VideoBloomConfig,
  VideoDofConfig,
  VideoGradeConfig,
  VideoPostProcessingConfig,
  VideoSdkBackgroundMode,
} from './types';

const CINEMATIC_GRADE_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1920, 1080) },
    uChromaticAberration: { value: 0.0008 },
    uVignetteStrength: { value: 0.28 },
    uExposure: { value: 1.0 },
    uContrast: { value: 1.06 },
    uHalation: { value: 0.0 },
    uFilmGrain: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uChromaticAberration;
    uniform float uVignetteStrength;
    uniform float uExposure;
    uniform float uContrast;
    uniform float uHalation;
    uniform float uFilmGrain;
    varying vec2 vUv;

    vec3 acesFilm(vec3 x) {
      float a = 2.51;
      float b = 0.03;
      float c = 2.43;
      float d = 0.59;
      float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    float interleavedGradientNoise(vec2 fragCoord) {
      vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
      return fract(magic.z * fract(dot(fragCoord, magic.xy)));
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);
      vec2 offset = centered * dist * uChromaticAberration;

      float r = texture2D(tDiffuse, clamp(vUv + offset, 0.0, 1.0)).r;
      vec4 centerSample = texture2D(tDiffuse, vUv);
      float g = centerSample.g;
      float b = texture2D(tDiffuse, clamp(vUv - offset, 0.0, 1.0)).b;

      vec3 col = vec3(r, g, b) * uExposure;

      // Subtle analog film halation around bright speculars
      if (uHalation > 0.001) {
        vec2 texel = (1.0 / max(uResolution, vec2(1.0))) * 3.5;
        vec3 haloSample =
          texture2D(tDiffuse, clamp(vUv + vec2(texel.x, 0.0), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv - vec2(texel.x, 0.0), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv + vec2(0.0, texel.y), 0.0, 1.0)).rgb +
          texture2D(tDiffuse, clamp(vUv - vec2(0.0, texel.y), 0.0, 1.0)).rgb;
        haloSample *= 0.25 * uExposure;
        float haloLuma = dot(haloSample, vec3(0.2126, 0.7152, 0.0722));
        float haloMask = smoothstep(0.78, 1.45, haloLuma);
        col += vec3(1.0, 0.34, 0.14) * haloMask * uHalation;
      }

      col = acesFilm(col);
      col = pow(col, vec3(1.0 / 2.2));
      col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);

      float vig = 1.0 - smoothstep(0.34, 1.05, dist) * uVignetteStrength;
      col *= vig;

      // Deterministic fine film grain + Interleaved Gradient Noise dithering
      float ignSample = interleavedGradientNoise(vUv * uResolution) - 0.5;
      float grain = uFilmGrain > 0.0001 ? ignSample * uFilmGrain : 0.0;
      float ign = ignSample / 255.0;
      col = clamp(col + ign + grain, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export interface StudioPostPipeline {
  ready?: Promise<void>;
  render: () => void;
  setSize: (width: number, height: number) => void;
  setFocus?: (focusDistance: number) => void;
  dispose: () => void;
}

function waitForSmaaPassTexturesReady(smaaPass: SMAAPass | null): Promise<void> {
  if (!smaaPass) return Promise.resolve();
  const internal = smaaPass as unknown as {
    _areaTexture?: THREE.Texture;
    _searchTexture?: THREE.Texture;
  };
  const textures = [internal._areaTexture, internal._searchTexture].filter(
    (tex): tex is THREE.Texture => Boolean(tex)
  );
  if (textures.length === 0) return Promise.resolve();

  const waitOne = (tex: THREE.Texture) =>
    new Promise<void>((resolve) => {
      const img = tex.image as HTMLImageElement | undefined;
      if (!img) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        tex.needsUpdate = true;
        resolve();
      };
      if (img.complete && img.naturalWidth > 0) {
        if (typeof img.decode === 'function') {
          void img.decode().then(finish, finish);
        } else {
          finish();
        }
        return;
      }
      img.addEventListener('load', finish, { once: true });
      img.addEventListener('error', finish, { once: true });
      setTimeout(finish, 500);
    });

  return Promise.all(textures.map(waitOne)).then(() => undefined);
}

function resolveAoTargetSize(width: number, height: number, maxRes: number): { w: number; h: number } {
  const safeMax = clamp(Math.round(maxRes), 256, 1920);
  const longEdge = Math.max(width, height, 1);
  if (longEdge <= safeMax) {
    return { w: Math.max(2, Math.round(width)), h: Math.max(2, Math.round(height)) };
  }
  const scale = safeMax / longEdge;
  return {
    w: Math.max(2, Math.round(width * scale)),
    h: Math.max(2, Math.round(height * scale)),
  };
}

/**
 * Alpha-safe & Greenscreen-safe 3D Post-Processing Pipeline:
 * - studio / black: HDR RenderTarget -> RenderPass -> optional opt-in GTAOPass (contact shadows) ->
 *   UnrealBloomPass -> optional BokehPass (BEFORE Color Grading) -> ACES + Halation/Grain/IGN GradePass.
 * - greenscreen: Direct ACES tone-mapped render onto exact #00FF00 background (ZERO AO/bloom/DOF bleed!).
 * - transparent: Direct ACES tone-mapped render with clearAlpha = 0 (strictly preserves alpha === 0 background!).
 */
export function createStudioPostPipeline(params: {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  width: number;
  height: number;
  backgroundMode: VideoSdkBackgroundMode;
  ao?: boolean | VideoAoConfig;
  bloom?: VideoBloomConfig;
  dof?: VideoDofConfig;
  grade?: VideoGradeConfig;
  postProcessing?: VideoPostProcessingConfig;
  backdrop?: THREE.Object3D | null;
}): StudioPostPipeline {
  const { renderer, scene, camera, width, height, backgroundMode, ao, bloom, dof, grade, postProcessing, backdrop } = params;

  if (backdrop) {
    backdrop.visible = backgroundMode === 'studio';
  }

  const ppDisabled =
    postProcessing === false ||
    (postProcessing !== undefined && postProcessing.enabled === false);

  const rawAo: boolean | VideoAoConfig | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.ao !== undefined
      ? postProcessing.ao
      : ao;

  // Strictly OPT-IN (false by default) so shader/overlay scenes never pay AO GPU cost
  const aoEnabled =
    rawAo === true || (typeof rawAo === 'object' && rawAo !== null && rawAo.enabled !== false);
  const cfgAo: VideoAoConfig = typeof rawAo === 'object' && rawAo !== null ? rawAo : {};

  const effectiveGrade: VideoGradeConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.grade !== undefined
      ? postProcessing.grade === false
        ? false
        : { ...grade, ...postProcessing.grade }
      : grade;

  const effectiveBloom: VideoBloomConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.bloom !== undefined
      ? postProcessing.bloom === false
        ? false
        : { ...bloom, ...postProcessing.bloom }
      : bloom;

  const effectiveDof: VideoDofConfig | false | undefined =
    postProcessing && typeof postProcessing === 'object' && postProcessing.dof !== undefined
      ? postProcessing.dof === false
        ? false
        : { ...dof, ...postProcessing.dof }
      : dof;

  // Strict Alpha-Safe (transparent), Chroma-Safe (greenscreen), OR explicit postProcessing: false direct path
  if (backgroundMode === 'transparent' || backgroundMode === 'greenscreen' || ppDisabled) {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure =
      effectiveGrade && typeof effectiveGrade === 'object' ? (effectiveGrade.exposure ?? 1.0) : 1.0;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    if (backgroundMode === 'transparent') {
      scene.background = null;
      renderer.setClearColor(0x000000, 0);
    } else if (backgroundMode === 'greenscreen') {
      scene.background = null;
      renderer.setClearColor(0x00ff00, 1);
    } else if (backgroundMode === 'black') {
      scene.background = new THREE.Color(0x000000);
      renderer.setClearColor(0x000000, 1);
    } else {
      renderer.setClearColor(0x020612, 1);
    }

    return {
      ready: Promise.resolve(),
      render() {
        renderer.clear(true, true, true);
        renderer.render(scene, camera);
      },
      setSize(w: number, h: number) {
        renderer.setSize(w, h, false);
        camera.aspect = w / Math.max(1, h);
        camera.updateProjectionMatrix();
      },
      dispose() {
        // Direct renderer path allocates no extra render targets
      },
    };
  }

  // Full HDR composer: RenderPass -> optional GTAOPass -> optional UnrealBloomPass -> optional BokehPass -> GradePass
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  if (backgroundMode === 'black') {
    scene.background = new THREE.Color(0x000000);
    renderer.setClearColor(0x000000, 1);
  } else {
    renderer.setClearColor(0x020612, 1);
  }

  // Enable WebGL2 hardware MSAA (4x) on HalfFloat RT up to 4K when GTAOPass is off;
  // fall back to lightweight SMAAPass when MSAA is disabled (e.g. >4K or GTAOPass active).
  const isWebGL2 = renderer.capabilities?.isWebGL2 ?? true;
  const maxSamples = Math.min(4, renderer.capabilities?.maxSamples || 4);
  const msaaSamples = isWebGL2 && !aoEnabled && Math.max(width, height) <= 4096 ? maxSamples : 0;
  const rt = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    samples: msaaSamples,
  });

  const composer = new EffectComposer(renderer, rt);
  composer.setSize(width, height);
  composer.addPass(new RenderPass(scene, camera));

  // Opt-in GTAOPass (Screen-Space Contact Shadows & Crevice AO)
  let gtaoPass: GTAOPass | null = null;
  const aoMaxRes = cfgAo.maxResolution ?? 1280;
  if (aoEnabled && backgroundMode === 'studio') {
    const aoDims = resolveAoTargetSize(width, height, aoMaxRes);
    gtaoPass = new GTAOPass(scene, camera, aoDims.w, aoDims.h);
    gtaoPass.output = GTAOPass.OUTPUT.Default;
    gtaoPass.blendIntensity = clamp(cfgAo.blendIntensity ?? 0.82, 0, 1.5);
    gtaoPass.updateGtaoMaterial({
      radius: clamp(cfgAo.radius ?? 0.35, 0.05, 4.0),
      distanceExponent: clamp(cfgAo.distanceExponent ?? 1.8, 0.5, 4.0),
      thickness: clamp(cfgAo.thickness ?? 1.0, 0.1, 5.0),
      scale: clamp(cfgAo.scale ?? 1.0, 0.2, 3.0),
      samples: clamp(Math.round(cfgAo.samples ?? 12), 4, 24),
    });
    gtaoPass.updatePdMaterial({
      lumaPhi: 10,
      depthPhi: 2,
      normalPhi: 3,
      radius: 4,
      rings: 2,
      samples: 12,
    });
    composer.addPass(gtaoPass);
  }

  let smaaPass: SMAAPass | null = null;
  if (msaaSamples === 0 && typeof Image !== 'undefined') {
    smaaPass = new SMAAPass();
    smaaPass.setSize(width, height);
    composer.addPass(smaaPass);
  }
  const readyPromise = waitForSmaaPassTexturesReady(smaaPass);

  const bloomEnabled =
    effectiveBloom !== false && (effectiveBloom?.enabled ?? true);
  let bloomPass: UnrealBloomPass | null = null;
  const resolveBloomSize = (w: number, h: number) => {
    const scale = w > 1920 ? 1920 / w : 1;
    return {
      bw: Math.max(2, Math.round(w * scale)),
      bh: Math.max(2, Math.round(h * scale)),
    };
  };
  if (bloomEnabled) {
    const cfgBloom = typeof effectiveBloom === 'object' ? effectiveBloom : {};
    const { bw, bh } = resolveBloomSize(width, height);
    bloomPass = new UnrealBloomPass(
      new THREE.Vector2(bw, bh),
      cfgBloom.strength ?? 0.24,
      cfgBloom.radius ?? 0.38,
      cfgBloom.threshold ?? 0.92
    );
    composer.addPass(bloomPass);
  }

  // BokehPass (Optical Macro DOF) runs strictly BEFORE Color Grading / ACES output pass
  let bokehPass: BokehPass | null = null;
  if (effectiveDof && typeof effectiveDof === 'object' && effectiveDof.enabled !== false) {
    bokehPass = new BokehPass(scene, camera, {
      focus: effectiveDof.focus ?? 10.0,
      aperture: effectiveDof.aperture ?? 0.00025,
      maxblur: effectiveDof.maxblur ?? 0.008,
    });
    composer.addPass(bokehPass);
  }

  let gradePass: ShaderPass | null = null;
  if (effectiveGrade !== false) {
    const cfgGrade = typeof effectiveGrade === 'object' ? effectiveGrade : {};
    gradePass = new ShaderPass(CINEMATIC_GRADE_SHADER);
    gradePass.uniforms.uResolution.value.set(width, height);
    gradePass.uniforms.uChromaticAberration.value =
      backgroundMode === 'black' ? 0 : (cfgGrade.chromaticAberration ?? 0.0007);
    gradePass.uniforms.uVignetteStrength.value =
      backgroundMode === 'black' ? 0 : (cfgGrade.vignetteStrength ?? 0.28);
    gradePass.uniforms.uExposure.value = cfgGrade.exposure ?? 1.0;
    gradePass.uniforms.uContrast.value = cfgGrade.contrast ?? 1.06;
    gradePass.uniforms.uHalation.value =
      backgroundMode === 'black' ? 0 : clamp(cfgGrade.halation ?? 0, 0, 0.35);
    gradePass.uniforms.uFilmGrain.value =
      backgroundMode === 'black' ? 0 : clamp(cfgGrade.filmGrain ?? 0, 0, 0.12);
    composer.addPass(gradePass);
  }

  return {
    ready: readyPromise,
    render() {
      composer.render();
    },
    setFocus(focusDistance: number) {
      const uniforms = bokehPass?.uniforms as Record<string, THREE.IUniform<number>> | undefined;
      if (uniforms?.focus) {
        uniforms.focus.value = Math.max(0.1, focusDistance);
      }
    },
    setSize(w: number, h: number) {
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      if (gtaoPass) {
        const aoDims = resolveAoTargetSize(w, h, aoMaxRes);
        gtaoPass.setSize(aoDims.w, aoDims.h);
      }
      smaaPass?.setSize(w, h);
      if (bloomPass) {
        const { bw, bh } = resolveBloomSize(w, h);
        bloomPass.setSize(bw, bh);
      }
      bokehPass?.setSize(w, h);
      if (gradePass) {
        gradePass.uniforms.uResolution.value.set(w, h);
      }
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    },
    dispose() {
      try {
        if (gtaoPass) {
          gtaoPass.dispose();
          // Also explicitly dispose internal shader materials omitted by upstream GTAOPass.dispose()
          const extra = gtaoPass as unknown as {
            gtaoMaterial?: THREE.Material;
            blendMaterial?: THREE.Material;
          };
          extra.gtaoMaterial?.dispose?.();
          extra.blendMaterial?.dispose?.();
        }
        smaaPass?.dispose();
        bloomPass?.dispose();
        bokehPass?.dispose();
        gradePass?.dispose?.();
        composer.dispose();
        rt.dispose();
      } catch {
        // ignore
      }
    },
  };
}
