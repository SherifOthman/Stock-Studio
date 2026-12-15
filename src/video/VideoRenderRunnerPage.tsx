import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  createStudioPostPipeline,
  ThreeResourceTracker,
  vmVideo,
  type StudioPostPipeline,
  type VideoSceneInstance,
  type VideoSdkBackgroundMode,
  type VideoSdkEngineMode,
  type VideoSdkLoopMode,
} from './sdk';

interface RunnerInitConfig {
  code: string;
  engine: VideoSdkEngineMode;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  loopMode: VideoSdkLoopMode;
  introSec: number;
  outroSec: number;
  backgroundMode: VideoSdkBackgroundMode;
}

interface RunnerStreamConfig {
  wsIngestUrl: string;
  totalFrames: number;
  frameTimeoutMs?: number;
}

interface RunnerAuditSampleRequest {
  frameIndices: number[];
  totalFrames: number;
}

interface RunnerAuditSampleResult {
  frameIndex: number;
  width: number;
  height: number;
  rgbaBase64: string;
}

interface RunnerState {
  config: RunnerInitConfig;
  tracker: ThreeResourceTracker;
  instance: VideoSceneInstance;
  canvas: HTMLCanvasElement;
  ctx2d?: CanvasRenderingContext2D;
  renderer?: THREE.WebGLRenderer;
  pipeline?: StudioPostPipeline;
  aborted: boolean;
  paused: boolean;
  pboRing?: [WebGLBuffer, WebGLBuffer];
  gl2?: WebGL2RenderingContext | null;
  readbackBuf: Uint8Array;
}

declare global {
  interface Window {
    __vmRunnerReady?: boolean;
    __vmRenderInit?: (cfg: RunnerInitConfig) => Promise<{
      ok: boolean;
      glRenderer?: string;
      usesWebGL2Pbo?: boolean;
      error?: string;
    }>;
    __vmRenderStreamAll?: (cfg: RunnerStreamConfig) => Promise<{
      ok: boolean;
      framesSent: number;
      error?: string;
    }>;
    __vmCaptureAuditSamples?: (req: RunnerAuditSampleRequest) => Promise<{
      ok: boolean;
      samples: RunnerAuditSampleResult[];
      error?: string;
    }>;
    __vmRenderAbort?: () => void;
    __vmRenderSetPaused?: (paused: boolean) => void;
    __vmRenderDispose?: () => void;
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/** Flip raw bottom-up WebGL RGBA pixels into top-down orientation (used ONLY for small audit samples). */
function flipRowsTopDown(src: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const out = new Uint8Array(src.length);
  for (let y = 0; y < height; y++) {
    const srcOff = (height - 1 - y) * rowBytes;
    const dstOff = y * rowBytes;
    out.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
  return out;
}

/**
 * Dedicated full-bleed headless Playwright render route (`/?renderRunner=1`).
 * Streams raw RGBA frames over a single loopback Binary WebSocket directly into FFmpeg stdin.
 * Uses WebGL2 double-buffered PBO readback with clean 2-frame drain (zero JS vertical flip;
 * FFmpeg applies `-vf vflip` on the native encoder thread).
 */
export const VideoRenderRunnerPage: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<RunnerState | null>(null);

  useEffect(() => {
    const disposeState = () => {
      const st = stateRef.current;
      if (!st) return;
      stateRef.current = null;
      try {
        st.instance.dispose?.();
      } catch {
        // ignore
      }
      try {
        st.pipeline?.dispose();
      } catch {
        // ignore
      }
      if (st.gl2 && st.pboRing) {
        try {
          st.gl2.deleteBuffer(st.pboRing[0]);
          st.gl2.deleteBuffer(st.pboRing[1]);
        } catch {
          // ignore
        }
      }
      st.tracker.disposeAll();
      try {
        st.renderer?.dispose();
        st.renderer?.forceContextLoss();
      } catch {
        // ignore
      }
    };

    window.__vmRenderDispose = disposeState;
    window.__vmRenderAbort = () => {
      if (stateRef.current) {
        stateRef.current.aborted = true;
      }
    };
    window.__vmRenderSetPaused = (paused: boolean) => {
      if (stateRef.current) {
        stateRef.current.paused = Boolean(paused);
      }
    };

    window.__vmRenderInit = async (cfg: RunnerInitConfig) => {
      disposeState();
      const canvas = canvasRef.current;
      if (!canvas) return { ok: false, error: 'Render canvas not mounted' };

      // Replace canvas DOM node cleanly when switching 2D <-> WebGL context types
      const freshCanvas = document.createElement('canvas');
      freshCanvas.width = cfg.width;
      freshCanvas.height = cfg.height;
      freshCanvas.style.width = `${cfg.width}px`;
      freshCanvas.style.height = `${cfg.height}px`;
      freshCanvas.style.display = 'block';
      canvas.replaceWith(freshCanvas);
      canvasRef.current = freshCanvas;

      const compiled = compileVideoSceneCode(cfg.code);
      if (!compiled.ok) {
        return { ok: false, error: compiled.error };
      }

      const tracker = new ThreeResourceTracker();
      const setupCtx = {
        width: cfg.width,
        height: cfg.height,
        fps: cfg.fps,
        durationSec: cfg.durationSec,
        loopMode: cfg.loopMode,
        introSec: cfg.introSec,
        outroSec: cfg.outroSec,
        backgroundMode: cfg.backgroundMode,
        isTransparent: cfg.backgroundMode === 'transparent',
        isGreenscreen: cfg.backgroundMode === 'greenscreen',
        isPureBlack: cfg.backgroundMode === 'black',
      };

      try {
        const readbackBuf = new Uint8Array(cfg.width * cfg.height * 4);
        if (cfg.engine === '2d-canvas') {
          const ctx2d = freshCanvas.getContext('2d', { alpha: true, willReadFrequently: true });
          if (!ctx2d) return { ok: false, error: 'Failed to create 2D Canvas context' };
          ctx2d.imageSmoothingEnabled = true;
          ctx2d.imageSmoothingQuality = 'high';
          const instance = compiled.factory.createScene(
            { ...setupCtx, ctx2d },
            vmVideo,
            tracker
          );
          if (instance.engine !== '2d-canvas') {
            return { ok: false, error: 'Expected 2d-canvas scene instance' };
          }
          stateRef.current = {
            config: cfg,
            tracker,
            instance,
            canvas: freshCanvas,
            ctx2d,
            aborted: false,
            paused: false,
            readbackBuf,
          };
          return { ok: true, glRenderer: 'HTML5 Canvas 2D', usesWebGL2Pbo: false };
        }

        const renderer = new THREE.WebGLRenderer({
          canvas: freshCanvas,
          antialias: true,
          alpha: true,
          premultipliedAlpha: false,
          powerPreference: 'high-performance',
          preserveDrawingBuffer: true,
        });
        renderer.setPixelRatio(1);
        renderer.setSize(cfg.width, cfg.height, false);

        const instance = compiled.factory.createScene(
          { ...setupCtx, renderer },
          vmVideo,
          tracker
        );
        if (instance.engine !== '3d-webgl') {
          renderer.dispose();
          return { ok: false, error: 'Expected 3d-webgl scene instance' };
        }
        tracker.track(instance.scene);

        const pipeline = createStudioPostPipeline({
          renderer,
          scene: instance.scene,
          camera: instance.camera,
          width: cfg.width,
          height: cfg.height,
          backgroundMode: cfg.backgroundMode,
          ao: instance.ao,
          bloom: instance.bloom,
          dof: instance.dof,
          grade: instance.grade,
          postProcessing: instance.postProcessing,
          backdrop: instance.backdrop,
        });
        await pipeline.ready;

        const rawGl = renderer.getContext();
        let gl2: WebGL2RenderingContext | null = null;
        let pboRing: [WebGLBuffer, WebGLBuffer] | undefined;
        let glRenderer = 'WebGL';

        try {
          const dbg = rawGl.getExtension('WEBGL_debug_renderer_info');
          if (dbg) {
            glRenderer = String(rawGl.getParameter(dbg.UNMASKED_RENDERER_WEBGL));
          }
        } catch {
          // ignore
        }

        if (new URLSearchParams(location.search).get('mode') === 'performance' && typeof WebGL2RenderingContext !== 'undefined' && rawGl instanceof WebGL2RenderingContext) {
          const b0 = rawGl.createBuffer();
          const b1 = rawGl.createBuffer();
          if (b0 && b1) {
            const byteLen = cfg.width * cfg.height * 4;
            rawGl.bindBuffer(rawGl.PIXEL_PACK_BUFFER, b0);
            rawGl.bufferData(rawGl.PIXEL_PACK_BUFFER, byteLen, rawGl.STREAM_READ);
            rawGl.bindBuffer(rawGl.PIXEL_PACK_BUFFER, b1);
            rawGl.bufferData(rawGl.PIXEL_PACK_BUFFER, byteLen, rawGl.STREAM_READ);
            rawGl.bindBuffer(rawGl.PIXEL_PACK_BUFFER, null);
            gl2 = rawGl;
            pboRing = [b0, b1];
          }
        }

        stateRef.current = {
          config: cfg,
          tracker,
          instance,
          canvas: freshCanvas,
          renderer,
          pipeline,
          aborted: false,
          paused: false,
          gl2,
          pboRing,
          readbackBuf,
        };

        return { ok: true, glRenderer, usesWebGL2Pbo: Boolean(pboRing) };
      } catch (err) {
        tracker.disposeAll();
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    window.__vmRenderStreamAll = async (streamCfg: RunnerStreamConfig) => {
      const st = stateRef.current;
      if (!st) return { ok: false, framesSent: 0, error: 'Render runner not initialized' };
      st.aborted = false;

      const { config } = st;
      const totalFrames = Math.max(1, Math.round(streamCfg.totalFrames));
      const frameTimeoutMs = streamCfg.frameTimeoutMs ?? 12_000;

      const ws = new WebSocket(streamCfg.wsIngestUrl);
      ws.binaryType = 'arraybuffer';

      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('Failed to open Binary Ingest WebSocket'));
      });

      const waitIfPaused = async () => {
        while (st.paused && !st.aborted) {
          await new Promise<void>((r) => window.setTimeout(r, 80));
        }
      };

      const sendBinaryAndAwaitAck = (bytes: Uint8Array): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          if (st.aborted) {
            reject(new Error('Render cancelled'));
            return;
          }
          let inactiveMs = 0;
          const timer = window.setInterval(() => {
            if (st.paused) return;
            inactiveMs += 500;
            if (inactiveMs >= frameTimeoutMs) {
              cleanup();
              reject(new Error(`Frame transfer timed out after ${frameTimeoutMs}ms`));
            }
          }, 500);

          const cleanup = () => {
            window.clearInterval(timer);
            ws.removeEventListener('message', onMsg);
            ws.removeEventListener('close', onClose);
            ws.removeEventListener('error', onErr);
          };

          const onMsg = (ev: MessageEvent) => {
            const text = typeof ev.data === 'string' ? ev.data : '';
            if (text === 'pause') {
              st.paused = true;
              return;
            }
            if (text === 'resume') {
              st.paused = false;
              return;
            }
            cleanup();
            if (text === 'abort') {
              st.aborted = true;
              reject(new Error('Render cancelled by server'));
            } else {
              resolve();
            }
          };
          const onClose = () => {
            cleanup();
            reject(new Error('Ingest WebSocket closed unexpectedly'));
          };
          const onErr = () => {
            cleanup();
            reject(new Error('Ingest WebSocket transport error'));
          };

          ws.addEventListener('message', onMsg);
          ws.addEventListener('close', onClose);
          ws.addEventListener('error', onErr);
          ws.send(bytes as Uint8Array<ArrayBuffer>);
        });

      let framesSent = 0;

      try {
        if (config.engine === '2d-canvas' && st.instance.engine === '2d-canvas' && st.ctx2d) {
          for (let i = 0; i < totalFrames; i++) {
            await waitIfPaused();
            if (st.aborted) throw new Error('Render cancelled');
            const frame = buildFrameInfo({
              frameIndex: i,
              totalFrames,
              fps: config.fps,
              durationSec: config.durationSec,
              loopMode: config.loopMode,
              introSec: config.introSec,
              outroSec: config.outroSec,
            });
            st.instance.renderFrame(st.ctx2d, frame);
            const imgData = st.ctx2d.getImageData(0, 0, config.width, config.height);
            await sendBinaryAndAwaitAck(
              new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength)
            );
            framesSent++;
          }
        } else if (
          config.engine === '3d-webgl' &&
          st.instance.engine === '3d-webgl' &&
          st.renderer &&
          st.pipeline
        ) {
          const gl2 = st.gl2;
          const pboRing = st.pboRing;

          if (gl2 && pboRing) {
            // Overlap GPU render + WebGL2 PBO DMA with 1 in-flight WS/FFmpeg ack for peak throughput
            let pendingSlot: number | null = null;
            let inflightAck: Promise<void> | null = null;
            for (let i = 0; i < totalFrames; i++) {
              await waitIfPaused();
              if (st.aborted) throw new Error('Render cancelled');
              const frame = buildFrameInfo({
                frameIndex: i,
                totalFrames,
                fps: config.fps,
                durationSec: config.durationSec,
                loopMode: config.loopMode,
                introSec: config.introSec,
                outroSec: config.outroSec,
              });
              st.instance.update(frame);
              st.pipeline.render();

              const writeSlot = i & 1;
              gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pboRing[writeSlot]);
              if (gl2.isContextLost()) throw Error('WebGL context lost during video export');
              gl2.readPixels(0, 0, config.width, config.height, gl2.RGBA, gl2.UNSIGNED_BYTE, 0);
              gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);

              if (config.width > 1920) {
                // Brief WDDM scheduler yield at 4K prevents Windows TDR / Chrome GPU-process resets on integrated GPUs
                await new Promise<void>((r) => window.setTimeout(r, 8));
              }

              if (pendingSlot !== null) {
                if (inflightAck) {
                  await inflightAck;
                  inflightAck = null;
                }
                gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pboRing[pendingSlot]);
                gl2.getBufferSubData(gl2.PIXEL_PACK_BUFFER, 0, st.readbackBuf);
                gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
                inflightAck = sendBinaryAndAwaitAck(st.readbackBuf);
                framesSent++;
              }
              pendingSlot = writeSlot;
            }

            if (inflightAck) {
              await inflightAck;
              inflightAck = null;
            }

            if (pendingSlot !== null && !st.aborted) {
              gl2.finish();
              gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pboRing[pendingSlot]);
              gl2.getBufferSubData(gl2.PIXEL_PACK_BUFFER, 0, st.readbackBuf);
              gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
              if (gl2.isContextLost()) throw Error('WebGL context lost on readback');
              await sendBinaryAndAwaitAck(st.readbackBuf);
              framesSent++;
              if (config.width > 1920) {
                await new Promise<void>((r) => window.setTimeout(r, 8));
              }
            }
          } else {
            const gl = st.renderer.getContext();
            for (let i = 0; i < totalFrames; i++) {
              await waitIfPaused();
              if (st.aborted) throw new Error('Render cancelled');
              const frame = buildFrameInfo({
                frameIndex: i,
                totalFrames,
                fps: config.fps,
                durationSec: config.durationSec,
                loopMode: config.loopMode,
                introSec: config.introSec,
                outroSec: config.outroSec,
              });
              st.instance.update(frame);
              st.pipeline.render();
              if (gl.isContextLost()) throw Error('WebGL context lost during video export');
              gl.readPixels(
                0,
                0,
                config.width,
                config.height,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                st.readbackBuf
              );
              if (gl.isContextLost()) throw Error('WebGL context lost on readback');
              await sendBinaryAndAwaitAck(st.readbackBuf);
              framesSent++;
              if (config.width > 1920) {
                await new Promise<void>((r) => window.setTimeout(r, 8));
              }
            }
          }
        }

        ws.send('done');
        ws.close();
        return { ok: true, framesSent };
      } catch (err) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return {
          ok: false,
          framesSent,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    window.__vmCaptureAuditSamples = async (req: RunnerAuditSampleRequest) => {
      const st = stateRef.current;
      if (!st) return { ok: false, samples: [], error: 'Render runner not initialized' };

      const { config } = st;
      const samples: RunnerAuditSampleResult[] = [];
      try {
        for (const frameIndex of req.frameIndices) {
          const frame = buildFrameInfo({
            frameIndex,
            totalFrames: req.totalFrames,
            fps: config.fps,
            durationSec: config.durationSec,
            loopMode: config.loopMode,
            introSec: config.introSec,
            outroSec: config.outroSec,
          });

          let topDownBytes: Uint8Array;
          if (config.engine === '2d-canvas' && st.instance.engine === '2d-canvas' && st.ctx2d) {
            st.instance.renderFrame(st.ctx2d, frame);
            const img = st.ctx2d.getImageData(0, 0, config.width, config.height);
            topDownBytes = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
          } else if (
            config.engine === '3d-webgl' &&
            st.instance.engine === '3d-webgl' &&
            st.renderer &&
            st.pipeline
          ) {
            st.instance.update(frame);
            st.pipeline.render();
            const gl = st.renderer.getContext();
            gl.finish();
            if (gl.isContextLost()) throw Error('WebGL context lost during video export');
              gl.readPixels(0, 0, config.width, config.height, gl.RGBA, gl.UNSIGNED_BYTE, st.readbackBuf);
            topDownBytes = flipRowsTopDown(st.readbackBuf, config.width, config.height);
          } else {
            return { ok: false, samples: [], error: 'Unsupported render runner state' };
          }

          samples.push({
            frameIndex,
            width: config.width,
            height: config.height,
            rgbaBase64: uint8ToBase64(topDownBytes),
          });
        }
        return { ok: true, samples };
      } catch (err) {
        return {
          ok: false,
          samples: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    window.__vmRunnerReady = true;

    return () => {
      window.__vmRunnerReady = false;
      disposeState();
    };
  }, []);

  return (
    <div
      style={{
        margin: 0,
        padding: 0,
        width: '100vw',
        height: '100vh',
        overflow: 'hidden',
        background: 'transparent',
      }}
    >
      <canvas ref={canvasRef} style={{ display: 'block' }} />
    </div>
  );
};
