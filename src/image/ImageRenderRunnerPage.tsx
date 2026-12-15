import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  createStudioPostPipeline,
  ThreeResourceTracker,
  vmVideo,
  type VideoSdkBackgroundMode,
  type VideoSdkEngineMode,
} from '../video/sdk';

interface ImageRenderRequestConfig {
  code: string;
  engine: VideoSdkEngineMode;
  width: number;
  height: number;
  backgroundMode: VideoSdkBackgroundMode;
  phase: number;
  wsUrl: string;
}

declare global {
  interface Window {
    __vmImageRunnerReady?: boolean;
    __vmImageRenderAndStream?: (cfg: ImageRenderRequestConfig) => Promise<void>;
  }
}

function flipRgbaVerticalInPlace(buf: Uint8Array, width: number, height: number): void {
  const rowBytes = width * 4;
  const tmp = new Uint8Array(rowBytes);
  const halfH = Math.floor(height / 2);
  for (let y = 0; y < halfH; y++) {
    const topOff = y * rowBytes;
    const botOff = (height - 1 - y) * rowBytes;
    tmp.set(buf.subarray(topOff, topOff + rowBytes));
    buf.copyWithin(topOff, botOff, botOff + rowBytes);
    buf.set(tmp, botOff);
  }
}

/**
 * Isolated headless Playwright image capture route (`/?renderImageRunner=1`).
 * Renders a single 6K–10K deterministic frame cleanly (zero MSAA OOM at >2K) and streams
 * raw RGBA pixels over ephemeral WebSocket back to `image-mcp-server`.
 */
export const ImageRenderRunnerPage: React.FC = () => {
  const mountRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    window.__vmImageRenderAndStream = async (cfg: ImageRenderRequestConfig) => {
      const compiled = compileVideoSceneCode(cfg.code);
      if (!compiled.ok) throw new Error(compiled.error);

      const canvas = document.createElement('canvas');
      canvas.width = cfg.width;
      canvas.height = cfg.height;
      const host = mountRef.current;
      if (host) {
        host.innerHTML = '';
        host.appendChild(canvas);
      }

      const tracker = new ThreeResourceTracker();
      const bgMode: VideoSdkBackgroundMode = cfg.backgroundMode;
      const baseCtx = {
        width: cfg.width,
        height: cfg.height,
        fps: 30,
        durationSec: 10,
        loopMode: 'seamless' as const,
        introSec: 0,
        outroSec: 0,
        backgroundMode: bgMode,
        isTransparent: bgMode === 'transparent',
        isGreenscreen: false,
        isPureBlack: bgMode === 'black',
      };

      const frame = buildFrameInfo({
        frameIndex: 0,
        totalFrames: 300,
        fps: 30,
        durationSec: 10,
        loopMode: 'seamless',
        introSec: 0,
        outroSec: 0,
      });
      frame.phase = cfg.phase;
      frame.t = cfg.phase / (Math.PI * 2);
      frame.timeSec = frame.t * 10;

      let rgba: Uint8Array;

      const cleanup: Array<() => void> = [() => tracker.disposeAll()];
      try {
        if (cfg.engine === '2d-canvas') {
          const ctx2d = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
          if (!ctx2d) throw new Error('Unable to acquire 2D canvas context.');
          const instance = compiled.factory.createScene({ ...baseCtx, ctx2d }, vmVideo, tracker);
          cleanup.push(() => instance.dispose?.());
          if (instance.engine !== '2d-canvas') throw new Error('Scene returned 3d-webgl while configured for 2d-canvas.');
          ctx2d.clearRect(0, 0, cfg.width, cfg.height);
          instance.renderFrame(ctx2d, frame);
          const imgData = ctx2d.getImageData(0, 0, cfg.width, cfg.height);
          rgba = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
        } else {
          const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            alpha: true,
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance',
          });
          cleanup.unshift(() => renderer.dispose());
          renderer.setPixelRatio(1);
          renderer.setSize(cfg.width, cfg.height, false);
          renderer.outputColorSpace = THREE.SRGBColorSpace;
          renderer.toneMapping = THREE.ACESFilmicToneMapping;
          renderer.toneMappingExposure = 1.0;

          const instance = compiled.factory.createScene({ ...baseCtx, renderer }, vmVideo, tracker);
          cleanup.push(() => instance.dispose?.());
          if (instance.engine !== '3d-webgl') {

            throw new Error('Scene returned 2d-canvas while configured for 3d-webgl.');
          }

          if (instance.backdrop && bgMode !== 'studio') {
            instance.backdrop.visible = false;
          }
          if (bgMode === 'transparent') {
            renderer.setClearColor(0x000000, 0);
            instance.scene.background = null;
          } else if (bgMode === 'black') {
            renderer.setClearColor(0x000000, 1);
            instance.scene.background = new THREE.Color(0x000000);
          }

          const pipeline = createStudioPostPipeline({
            renderer,
            scene: instance.scene,
            camera: instance.camera,
            width: cfg.width,
            height: cfg.height,
            backgroundMode: bgMode,
            ao: instance.ao,
            bloom: instance.bloom,
            dof: instance.dof,
            grade: instance.grade,
            postProcessing: instance.postProcessing,
            backdrop: instance.backdrop,
          });

          cleanup.push(() => pipeline.dispose());
          await pipeline.ready;
          instance.update(frame);
          pipeline.render();

          const gl = renderer.getContext();
          rgba = new Uint8Array(cfg.width * cfg.height * 4);
          gl.readPixels(0, 0, cfg.width, cfg.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          if (gl.isContextLost()) throw Error('WebGL context lost on image readback');
          flipRgbaVerticalInPlace(rgba, cfg.width, cfg.height);



        }

      } finally {
        for (const dispose of cleanup.reverse()) {
          try { dispose(); } catch (err) { console.warn('Image resource cleanup', err); }
        }
      }
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(cfg.wsUrl);
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          ws.send(rgba.buffer instanceof ArrayBuffer ? new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength) : rgba.slice());
          setTimeout(() => {
            try { ws.close(); } catch { /* ignore */ }
            resolve();
          }, 80);
        };
        ws.onerror = () => reject(new Error('Failed streaming pixel buffer over ingest WebSocket.'));
      });
    };

    window.__vmImageRunnerReady = true;
    return () => {
      window.__vmImageRunnerReady = false;
      delete window.__vmImageRenderAndStream;
    };
  }, []);

  return (
    <div
      ref={mountRef}
      style={{
        width: '100vw',
        height: '100vh',
        margin: 0,
        padding: 0,
        overflow: 'hidden',
        background: 'transparent',
      }}
    />
  );
};
