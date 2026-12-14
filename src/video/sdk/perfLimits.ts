/**
 * Centralized tunable performance & VRAM safety limits for Video & Image Studio SDK.
 * Adjust these constants after local GPU benchmarking to scale quality vs. export speed.
 */
export const PERF_LIMITS = {
  /** Maximum planar Reflector render target size (prevents WebGL OOM during 6K–10K exports). */
  MAX_REFLECTOR_RES: 1024,
  /** Maximum Gray-Scott Reaction-Diffusion simulation grid dimension (fast bake, zero MCP timeout). */
  MAX_RD_GRID: 256,
  /** Default MarchingCubes voxel grid resolution. */
  DEFAULT_MC_RES: 48,
  /** Maximum MarchingCubes voxel grid resolution. */
  MAX_MC_RES: 64,
  /** Maximum pre-baked rigid bodies in a single cannon-es deterministic simulation. */
  MAX_PHYSICS_BODIES: 120,
  /** Maximum pre-baked simulation steps in cannon-es deterministic cache. */
  MAX_PHYSICS_STEPS: 600,
  /** Default procedural PBR texture resolution (tileable albedo/normal/roughness). */
  DEFAULT_PBR_TEX_RES: 512,
  /** Maximum procedural PBR texture resolution. */
  MAX_PBR_TEX_RES: 2048,
  /** Maximum generated L-System branching segments to keep scene graph and geometry light. */
  MAX_LSYSTEM_SEGMENTS: 4000,
} as const;

export type PerfLimitsConfig = typeof PERF_LIMITS;
