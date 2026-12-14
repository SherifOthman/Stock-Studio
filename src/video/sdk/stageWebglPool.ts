import * as THREE from 'three';

export type StageWebglSlotKey = 'video-live' | 'image-live';

interface PooledWebglSlot {
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
}

export interface AcquireStageWebglOptions {
  width: number;
  height: number;
  preserveDrawingBuffer?: boolean;
  className?: string;
  title?: string;
  testId?: string;
}

const stagePool = new Map<StageWebglSlotKey, PooledWebglSlot>();

function applyCanvasAttributes(canvas: HTMLCanvasElement, opts: AcquireStageWebglOptions): void {
  if (opts.className !== undefined) canvas.className = opts.className;
  if (opts.title !== undefined) canvas.title = opts.title;
  if (opts.testId !== undefined) canvas.setAttribute('data-testid', opts.testId);
}

function resetRendererForNewScene(
  renderer: THREE.WebGLRenderer,
  width: number,
  height: number
): void {
  renderer.renderLists.dispose();
  renderer.state.reset();
  renderer.shadowMap.enabled = false;
  renderer.setRenderTarget(null);
  renderer.setScissorTest(false);
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.setClearColor(0x000000, 0);
}

function isSlotUsable(slot: PooledWebglSlot): boolean {
  try {
    const gl = slot.renderer.getContext();
    return Boolean(gl && !gl.isContextLost());
  } catch {
    return false;
  }
}

/**
 * Reuses a single persistent WebGLRenderer + <canvas> per live stage key so
 * switching tabs, changing studio settings, or toggling workspaces never churns
 * Chrome WebGL contexts or triggers domain-level 3D API blocking via forceContextLoss().
 */
export function acquireStageWebglRenderer(
  key: StageWebglSlotKey,
  host: HTMLElement,
  opts: AcquireStageWebglOptions
): { canvas: HTMLCanvasElement; renderer: THREE.WebGLRenderer } {
  const existing = stagePool.get(key);
  if (existing && isSlotUsable(existing)) {
    applyCanvasAttributes(existing.canvas, opts);
    host.replaceChildren(existing.canvas);
    resetRendererForNewScene(existing.renderer, opts.width, opts.height);
    return existing;
  }

  if (existing) {
    stagePool.delete(key);
    try {
      existing.renderer.dispose();
    } catch {
      // Ignore cleanup errors on lost WebGL slot
    }
  }

  const buildCanvas = () => {
    const c = document.createElement('canvas');
    c.width = opts.width;
    c.height = opts.height;
    applyCanvasAttributes(c, opts);
    host.replaceChildren(c);
    return c;
  };

  let canvas = buildCanvas();
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      premultipliedAlpha: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: opts.preserveDrawingBuffer ?? false,
    });
  } catch {
    // Retry once on a fresh canvas with conservative flags if high-performance fails
    canvas = buildCanvas();
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: true,
      premultipliedAlpha: false,
      powerPreference: 'default',
      preserveDrawingBuffer: opts.preserveDrawingBuffer ?? false,
      failIfMajorPerformanceCaveat: false,
    });
  }

  resetRendererForNewScene(renderer, opts.width, opts.height);
  const slot: PooledWebglSlot = { canvas, renderer };
  stagePool.set(key, slot);
  return slot;
}

/**
 * Cleans up per-scene GPU draw lists between scenes while keeping the underlying
 * Chromium WebGL context alive and reusable for zero context-loss churn.
 */
export function releaseStageWebglScene(renderer?: THREE.WebGLRenderer): void {
  if (!renderer) return;
  try {
    renderer.renderLists.dispose();
    renderer.state.reset();
    renderer.setRenderTarget(null);
  } catch {
    // Ignore errors if browser context already lost externally
  }
}

/**
 * Discards a pooled slot only when Chromium itself fires `webglcontextlost`.
 */
export function invalidateStageWebglRenderer(key: StageWebglSlotKey): void {
  const existing = stagePool.get(key);
  if (!existing) return;
  stagePool.delete(key);
  try {
    existing.renderer.dispose();
  } catch {
    // Ignore cleanup errors
  }
}
