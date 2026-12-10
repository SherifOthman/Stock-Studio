import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1920, 1080) },
    uChromaticAberration: { value: 0.0011 },
    uVignetteStrength: { value: 0.28 },
    uExposure: { value: 1.08 },
    uContrast: { value: 1.06 }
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
    varying vec2 vUv;

    // ACES Filmic Tone Mapping (Stephen Hill fit)
    vec3 ACESFilm(vec3 x) {
      float a = 2.51;
      float b = 0.03;
      float c = 2.43;
      float d = 0.59;
      float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    // Interleaved gradient noise for clean 8-bit gradient dithering
    float interleavedGradientNoise(vec2 fragCoord) {
      vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
      return fract(magic.z * fract(dot(fragCoord, magic.xy)));
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float r2 = dot(centered, centered);
      vec2 dir = centered * (uChromaticAberration * r2 * 2.6);

      // Edge-weighted optical chromatic aberration in linear HDR space
      float r = texture2D(tDiffuse, clamp(vUv + dir, 0.0005, 0.9995)).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, clamp(vUv - dir, 0.0005, 0.9995)).b;
      vec3 col = vec3(r, g, b);

      col *= uExposure;

      // Soft radial studio vignette
      float vig = 1.0 - smoothstep(0.28, 1.05, length(centered * vec2(1.15, 1.0))) * uVignetteStrength;
      col *= vig;

      // ACES Filmic tone mapping
      col = ACESFilm(col);

      // Subtle luxury S-curve contrast in perceptual-adjacent space before gamma
      col = pow(col, vec3(1.0 / 2.2));
      col = clamp(mix(col, col * col * (3.0 - 2.0 * col), (uContrast - 1.0) * 1.4), 0.0, 1.0);

      // Spatial dithering (+-0.6 / 255) to eliminate H.264 8-bit dark gradient banding
      float noise = (interleavedGradientNoise(gl_FragCoord.xy) - 0.5) * (1.2 / 255.0);
      col = clamp(col + noise, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `
};

export function createPipeline({ canvas, width, height, scene, camera, bloom = {}, grade = {} }) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true
  });

  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;

  const renderTarget = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    samples: 4,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter
  });

  const composer = new EffectComposer(renderer, renderTarget);
  composer.setPixelRatio(1);
  composer.setSize(width, height);

  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(width, height),
    bloom.strength ?? 0.55,
    bloom.radius ?? 0.7,
    bloom.threshold ?? 0.65
  );
  composer.addPass(bloomPass);

  const gradePass = new ShaderPass(CinematicGradeShader);
  gradePass.uniforms.uResolution.value.set(width, height);
  if (grade.chromaticAberration !== undefined) {
    gradePass.uniforms.uChromaticAberration.value = grade.chromaticAberration;
  }
  if (grade.vignetteStrength !== undefined) {
    gradePass.uniforms.uVignetteStrength.value = grade.vignetteStrength;
  }
  if (grade.exposure !== undefined) {
    gradePass.uniforms.uExposure.value = grade.exposure;
  }
  if (grade.contrast !== undefined) {
    gradePass.uniforms.uContrast.value = grade.contrast;
  }
  gradePass.renderToScreen = true;
  composer.addPass(gradePass);

  return {
    renderer,
    composer,
    bloomPass,
    gradePass,
    dispose() {
      composer.dispose();
      renderTarget.dispose();
      renderer.dispose();
    }
  };
}

export function getWebGLInfo(renderer) {
  const gl = renderer.getContext();
  const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    vendor: debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    renderer: debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    version: gl.getParameter(gl.VERSION)
  };
}
