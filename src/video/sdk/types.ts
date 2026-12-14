import type * as THREE from 'three';

export type VideoSdkEngineMode = '3d-webgl' | '2d-canvas';
export type VideoSdkBackgroundMode = 'studio' | 'black' | 'greenscreen' | 'transparent';
export type VideoSdkLoopMode = 'seamless' | 'oneshot-3act';

export type StudioRigPreset =
  | 'luxury-dark'
  | 'clean-white'
  | 'golden-hour'
  | 'cyber-cyan'
  | 'editorial-neutral'
  | 'neutral-studio'
  | 'architectural-softbox'
  | 'warm-daylight'
  | 'editorial-rim'
  | 'satin-darkroom'
  | 'white-cyclorama';

export type MaterialPresetName =
  | 'sapphire-glass'
  | 'liquid-silk'
  | 'brushed-gold'
  | 'brushed-platinum'
  | 'matte-ceramic'
  | 'glowing-plasma'
  | 'obsidian-glass';

export type ShaderBackdropPreset =
  | 'liquid-silk'
  | 'aurora'
  | 'caustics'
  | 'quantum-waves'
  | 'frosted-glass'
  | 'bokeh'
  | 'ribbed-glass'
  | 'smoke-curl'
  | 'flame-ethereal'
  | 'holographic-ribbon';

export type ProceduralTextureKind =
  | 'micro-grain'
  | 'satin-metal'
  | 'brushed-radial'
  | 'hex-grid'
  | 'carbon-weave'
  | 'water-ripples';

export interface ThreeActTiming {
  /** Normalized progress of Act 1 intro (0..1). */
  intro: number;
  /** Normalized progress of Act 2 hold (0..1); stays 0 during intro, 1 during outro. */
  hold: number;
  /** Normalized progress of Act 3 outro (0..1); 0 until outro begins. */
  outro: number;
  /** Overall visibility envelope (0 -> 1 in intro, 1 in hold, 1 -> 0 in outro). */
  envelope: number;
  /** Continuous elapsed seconds inside the hold phase for gentle alive micro-motion. */
  holdElapsedSec: number;
  /** Active act label. */
  act: 'intro' | 'hold' | 'outro';
  /** Computed hold duration in seconds (expands automatically as total duration grows). */
  holdDurationSec: number;
}

export interface VideoFrameInfo {
  frameIndex: number;
  totalFrames: number;
  fps: number;
  durationSec: number;
  /** Normalized progress in [0, 1) for seamless loops (frameIndex / totalFrames), or [0, 1] for one-shot. */
  t: number;
  /** Exact periodic phase in [0, 2*PI) for seamless loops: 2*PI * (frameIndex / totalFrames). */
  phase: number;
  /** Current timestamp in seconds. */
  timeSec: number;
  /** Computed 3-Act timeline state (intro -> alive hold -> optional outro). */
  threeAct: ThreeActTiming;
}

export interface VideoBloomConfig {
  enabled?: boolean;
  strength?: number;
  radius?: number;
  threshold?: number;
}

export interface VideoDofConfig {
  enabled?: boolean;
  /** Focus distance from camera in world units (default 10). */
  focus?: number;
  /** Optical aperture size (default 0.00025). */
  aperture?: number;
  /** Maximum blur radius (default 0.008). */
  maxblur?: number;
}

export interface VideoGradeConfig {
  chromaticAberration?: number;
  vignetteStrength?: number;
  exposure?: number;
  contrast?: number;
  /** Subtle warm highlight film halation (0..0.35, default 0). */
  halation?: number;
  /** Deterministic fine film grain intensity (0..0.12, default 0). */
  filmGrain?: number;
}

export interface VideoAoConfig {
  /** Opt-in screen-space contact shadows via GTAOPass (default false). */
  enabled?: boolean;
  /** World-space occlusion sampling radius (default 0.35). */
  radius?: number;
  /** Distance falloff exponent (default 1.8). */
  distanceExponent?: number;
  /** Occlusion thickness parameter (default 1.0). */
  thickness?: number;
  /** AO scale multiplier (default 1.0). */
  scale?: number;
  /** Samples per pixel (default 12, clamped 4..24). */
  samples?: number;
  /** Multiplicative blend intensity over the lit scene (0..1.5, default 0.82). */
  blendIntensity?: number;
  /** Cap on GTAO internal long-edge resolution for 4K/6K GPU TDR safety (default 1280). */
  maxResolution?: number;
}

export type VideoPostProcessingConfig =
  | false
  | {
      enabled?: boolean;
      /** Opt-in GTAO contact shadows (default false; automatically bypassed in transparent/greenscreen). */
      ao?: boolean | VideoAoConfig;
      bloom?: false | VideoBloomConfig;
      dof?: false | VideoDofConfig;
      grade?: false | VideoGradeConfig;
    };

export interface VideoSceneSetupContext {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  loopMode: VideoSdkLoopMode;
  introSec: number;
  outroSec: number;
  backgroundMode: VideoSdkBackgroundMode;
  /** True when backgroundMode === 'transparent' (alpha === 0 required on background). */
  isTransparent: boolean;
  /** True when backgroundMode === 'greenscreen' (#00FF00 exact chroma background, zero bloom bleed). */
  isGreenscreen: boolean;
  /** True when backgroundMode === 'black' (#000000 pure black for Screen/Add overlays). */
  isPureBlack: boolean;
  /** Provided for 2d-canvas scenes. */
  ctx2d?: CanvasRenderingContext2D;
  /** Provided for 3d-webgl scenes. */
  renderer?: THREE.WebGLRenderer;
}

export interface VideoScene2DInstance {
  engine: '2d-canvas';
  renderFrame: (ctx: CanvasRenderingContext2D, frame: VideoFrameInfo) => void;
  dispose?: () => void;
}

export interface VideoScene3DInstance {
  engine: '3d-webgl';
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Optional opt-in GTAO contact shadows (default disabled). */
  ao?: boolean | VideoAoConfig;
  bloom?: VideoBloomConfig;
  dof?: VideoDofConfig;
  grade?: VideoGradeConfig;
  /** Optional unified post-processing config (`false` disables ao/bloom/dof/grade composer for crisp direct tone-mapping). */
  postProcessing?: VideoPostProcessingConfig;
  /** Optional custom backdrop object hidden automatically in black/greenscreen/transparent modes. */
  backdrop?: THREE.Object3D | null;
  update: (frame: VideoFrameInfo) => void;
  dispose?: () => void;
}

export type VideoSceneInstance = VideoScene2DInstance | VideoScene3DInstance;

export interface VideoStarterMeta {
  id: string;
  title: string;
  engine: VideoSdkEngineMode;
  description: string;
  recommendedDurationSec: number;
  recommendedLoopMode: VideoSdkLoopMode;
  recommendedBackgroundMode: VideoSdkBackgroundMode;
  recommendedIntroSec: number;
  recommendedOutroSec: number;
  tags: string[];
  code: string;
}
