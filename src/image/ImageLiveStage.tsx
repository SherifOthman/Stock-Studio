import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, CheckCircle2, Image as ImageIcon, RefreshCw } from 'lucide-react';
import * as THREE from 'three';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  createStudioPostPipeline,
  ThreeResourceTracker,
  vmVideo,
  type StudioPostPipeline,
  type VideoSceneInstance,
} from '../video/sdk';
import { useImageStudioStore } from './useImageStudioStore';

const PREVIEW_MAX = 1280;

interface ActiveImageRuntime {
  engine: '2d-canvas' | '3d-webgl';
  instance: VideoSceneInstance;
  tracker: ThreeResourceTracker;
  renderer?: THREE.WebGLRenderer;
  pipeline?: StudioPostPipeline;
  ctx2d?: CanvasRenderingContext2D;
  dispose: () => void;
}

function getPreviewDimensions(width: number, height: number): { w: number; h: number } {
  const longest = Math.max(width, height);
  if (longest <= PREVIEW_MAX) return { w: width, h: height };
  const s = PREVIEW_MAX / longest;
  return { w: Math.max(320, Math.round(width * s)), h: Math.max(320, Math.round(height * s)) };
}

export const ImageLiveStage: React.FC = () => {
  const scene = useImageStudioStore((s) => s.scene);
  const settings = useImageStudioStore((s) => s.settings);
  const artifacts = useImageStudioStore((s) => s.artifacts);
  const viewMode = useImageStudioStore((s) => s.viewMode);
  const setViewMode = useImageStudioStore((s) => s.setViewMode);
  const showCheckerboard = useImageStudioStore((s) => s.showCheckerboard);
  const runtimeError = useImageStudioStore((s) => s.runtimeError);
  const setRuntimeError = useImageStudioStore((s) => s.setRuntimeError);
  const setCatalogOpen = useImageStudioStore((s) => s.setCatalogOpen);
  const catalogCount = useImageStudioStore((s) => s.catalogCount);
  const saveSceneThumbnail = useImageStudioStore((s) => s.saveSceneThumbnail);
  const registerRuntimeDisposer = useImageStudioStore((s) => s.registerRuntimeDisposer);

  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<ActiveImageRuntime | null>(null);
  const thumbKeyRef = useRef<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [showSafeArea, setShowSafeArea] = useState(false);

  const { w: previewW, h: previewH } = getPreviewDimensions(settings.width, settings.height);

  useEffect(() => {
    const disposePrevious = () => {
      const rt = runtimeRef.current;
      if (rt) {
        try { rt.dispose(); } catch { /* ignore */ }
        runtimeRef.current = null;
      }
      registerRuntimeDisposer(null);
      if (stageHostRef.current) stageHostRef.current.innerHTML = '';
    };

    disposePrevious();
    setRuntimeError(null);

    if (!scene?.code.trim() || viewMode !== 'live') {
      return disposePrevious;
    }

    const compiled = compileVideoSceneCode(scene.code);
    if (!compiled.ok) {
      setRuntimeError(compiled.error);
      return disposePrevious;
    }

    const host = stageHostRef.current;
    if (!host) return disposePrevious;

    const canvas = document.createElement('canvas');
    canvas.width = previewW;
    canvas.height = previewH;
    canvas.className = 'w-full h-full object-contain block';
    canvas.style.aspectRatio = `${settings.width} / ${settings.height}`;
    host.appendChild(canvas);

    const tracker = new ThreeResourceTracker();
    const bgMode = settings.backgroundMode;
    const baseCtx = {
      width: previewW,
      height: previewH,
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

    try {
      if (scene.engine === '2d-canvas') {
        const ctx2d = canvas.getContext('2d', { alpha: true });
        if (!ctx2d) throw new Error('Unable to acquire 2D canvas context.');
        const instance = compiled.factory.createScene({ ...baseCtx, ctx2d }, vmVideo, tracker);
        if (instance.engine !== '2d-canvas') throw new Error('Scene returned 3d-webgl while configured for 2d-canvas.');
        runtimeRef.current = {
          engine: '2d-canvas',
          instance,
          tracker,
          ctx2d,
          dispose: () => {
            instance.dispose?.();
            tracker.disposeAll();
          },
        };
      } else {
        const renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          alpha: true,
          preserveDrawingBuffer: true,
          powerPreference: 'default',
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        renderer.setSize(previewW, previewH, false);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.0;

        const instance = compiled.factory.createScene({ ...baseCtx, renderer }, vmVideo, tracker);
        if (instance.engine !== '3d-webgl') {
          renderer.dispose();
          throw new Error('Scene returned 2d-canvas while configured for 3d-webgl.');
        }
        if (instance.backdrop && bgMode !== 'studio') instance.backdrop.visible = false;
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
          width: previewW,
          height: previewH,
          backgroundMode: bgMode,
          bloom: instance.bloom,
          grade: instance.grade,
          postProcessing: instance.postProcessing,
          backdrop: instance.backdrop,
        });

        runtimeRef.current = {
          engine: '3d-webgl',
          instance,
          tracker,
          renderer,
          pipeline,
          dispose: () => {
            pipeline.dispose();
            instance.dispose?.();
            tracker.disposeAll();
            renderer.forceContextLoss();
            renderer.dispose();
          },
        };
      }
      registerRuntimeDisposer(disposePrevious);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    }

    return disposePrevious;
  }, [scene?.sceneId, scene?.updatedAt, scene?.engine, previewW, previewH, settings.backgroundMode, viewMode, reloadNonce, registerRuntimeDisposer, setRuntimeError]);

  // Render active seedPhase immediately
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt || !scene || viewMode !== 'live') return;
    const frame = buildFrameInfo({
      frameIndex: 0,
      totalFrames: 300,
      fps: 30,
      durationSec: 10,
      loopMode: 'seamless',
      introSec: 0,
      outroSec: 0,
    });
    frame.phase = settings.seedPhase;
    frame.t = settings.seedPhase / (Math.PI * 2);
    frame.timeSec = frame.t * 10;

    try {
      if (rt.engine === '2d-canvas' && rt.instance.engine === '2d-canvas' && rt.ctx2d) {
        rt.ctx2d.clearRect(0, 0, previewW, previewH);
        rt.instance.renderFrame(rt.ctx2d, frame);
      } else if (rt.engine === '3d-webgl' && rt.instance.engine === '3d-webgl' && rt.pipeline) {
        rt.instance.update(frame);
        rt.pipeline.render();
      }

      const key = `${scene.sceneId}:${scene.updatedAt}:${settings.backgroundMode}`;
      if (thumbKeyRef.current !== key) {
        thumbKeyRef.current = key;
        const srcCanvas = stageHostRef.current?.querySelector('canvas');
        if (srcCanvas) {
          const thumbCanvas = document.createElement('canvas');
          const tw = 320;
          const th = Math.max(100, Math.round((previewH / previewW) * tw));
          thumbCanvas.width = tw;
          thumbCanvas.height = th;
          const tctx = thumbCanvas.getContext('2d');
          if (tctx) {
            tctx.fillStyle = '#0F172A';
            tctx.fillRect(0, 0, tw, th);
            tctx.drawImage(srcCanvas, 0, 0, tw, th);
            void saveSceneThumbnail(scene.sceneId, thumbCanvas.toDataURL('image/jpeg', 0.8));
          }
        }
      }
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    }
  }, [scene, viewMode, settings.seedPhase, settings.backgroundMode, previewW, previewH, saveSceneThumbnail, setRuntimeError]);

  const checkerBgStyle: React.CSSProperties | undefined =
    settings.backgroundMode === 'transparent' && showCheckerboard
      ? {
          backgroundImage:
            'linear-gradient(45deg, #1E293B 25%, transparent 25%), linear-gradient(-45deg, #1E293B 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1E293B 75%), linear-gradient(-45deg, transparent 75%, #1E293B 75%)',
          backgroundSize: '20px 20px',
          backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
          backgroundColor: '#0F172A',
        }
      : { backgroundColor: '#05070B' };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#080B10] relative overflow-hidden">
      {/* Compact Top Stage Switch Bar */}
      <div className="h-9 px-3 border-b border-[#181E2C] bg-[#0B0E15] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 bg-[#111622] border border-[#1E273B] rounded-lg p-0.5">
          <button
            type="button"
            onClick={() => setViewMode('live')}
            className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
              viewMode === 'live' ? 'bg-[#0891B2] text-white' : 'text-[#8B97B4] hover:text-white'
            }`}
          >
            Live Stage
          </button>
          <button
            type="button"
            disabled={!artifacts.previewImageUrl}
            onClick={() => setViewMode('preview')}
            className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 ${
              viewMode === 'preview' ? 'bg-[#0891B2] text-white' : 'text-[#8B97B4] hover:text-white'
            }`}
          >
            AI Inspection Shot
          </button>
        </div>

        <div className="flex items-center gap-2 text-[11px] font-mono text-[#94A3B8] min-w-0">
          {scene && (
            <span className="truncate max-w-[260px] text-[#E2E8F0] font-sans font-medium">
              {scene.title.replace(/[_]+/g, ' ')}
            </span>
          )}
          <span className="text-[#334155]">•</span>
          <span>
            {settings.width}×{settings.height}
          </span>
          <span className="text-[#334155]">•</span>
          <span className="uppercase">{settings.format}</span>
          {settings.backgroundMode === 'transparent' && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#083344] text-[#67E8F9] text-[10px]">
              <CheckCircle2 className="w-3 h-3" /> Alpha PNG
            </span>
          )}
          <button
            type="button"
            onClick={() => setShowSafeArea((v) => !v)}
            className={`ml-1 px-2 py-0.5 rounded text-[10.5px] font-sans border transition-colors cursor-pointer ${
              showSafeArea
                ? 'bg-[#162238] border-[#38BDF8]/70 text-[#7DD3FC]'
                : 'bg-[#0B0E14] border-[#1F2636] text-[#8B97B4] hover:text-white'
            }`}
          >
            Safe Guides
          </button>
        </div>
      </div>

      {/* Main Viewport Canvas Container */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-4 overflow-hidden">
        {!scene ? (
          <div className="max-w-md text-center flex flex-col items-center gap-3 p-6 rounded-xl bg-[#0E131D] border border-[#1B2335]">
            <div className="w-11 h-11 rounded-xl bg-[#083344]/60 border border-[#06B6D4]/30 flex items-center justify-center">
              <ImageIcon className="w-5 h-5 text-[#22D3EE]" />
            </div>
            <h3 className="text-[14px] font-semibold text-[#F1F5F9]">VectorMotion Image Studio</h3>
            <p className="text-[12px] text-[#8B97B4] leading-relaxed">
              Native 6K–10K Non-AI commercial stock graphics, ribbed frosted gradients, transparent optical flares, and seamless textures. Ask your connected AI model or open your saved catalog.
            </p>
            <button
              type="button"
              onClick={() => setCatalogOpen(true)}
              className="mt-1 px-3 py-1.5 rounded-lg bg-[#161E2E] hover:bg-[#1E293B] border border-[#28354D] text-[12px] text-[#E2E8F0] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5 text-[#22D3EE]" />
              Browse Catalog ({catalogCount})
            </button>
          </div>
        ) : viewMode === 'preview' && artifacts.previewImageUrl ? (
          <div className="max-w-full max-h-full rounded-lg overflow-hidden border border-[#1E293B] shadow-2xl">
            <img
              src={artifacts.previewImageUrl}
              alt={scene.title}
              className="max-w-full max-h-[calc(100vh-190px)] object-contain block"
            />
          </div>
        ) : (
          <div
            className="relative max-w-full max-h-full rounded-lg overflow-hidden border border-[#1E293B] shadow-2xl flex items-center justify-center"
            style={{
              aspectRatio: `${settings.width} / ${settings.height}`,
              width: settings.width >= settings.height ? 'min(100%, 1060px)' : 'auto',
              height: settings.height > settings.width ? 'calc(100% - 8px)' : 'auto',
              ...checkerBgStyle,
            }}
          >
            <div ref={stageHostRef} className="w-full h-full flex items-center justify-center" />
            {showSafeArea && (
              <div className="pointer-events-none absolute inset-0 z-10">
                <div className="absolute inset-[5%] border border-dashed border-[#38BDF8]/45 rounded-xs" />
                <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/15" />
                <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/15" />
                <div className="absolute top-1/3 left-0 right-0 h-px bg-white/15" />
                <div className="absolute top-2/3 left-0 right-0 h-px bg-white/15" />
              </div>
            )}
            {runtimeError && (
              <div className="absolute inset-x-3 bottom-3 bg-[#450A0A]/90 border border-[#991B1B] rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-[11px] text-[#FECACA]">
                <div className="flex items-center gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-[#F87171]" />
                  <span className="truncate">{runtimeError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="px-2 py-0.5 rounded bg-[#7F1D1D] hover:bg-[#991B1B] text-white shrink-0 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" /> Retry
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
