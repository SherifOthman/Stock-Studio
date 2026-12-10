import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clapperboard, Film, Grid2x2, RefreshCw } from 'lucide-react';
import * as THREE from 'three';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  createStudioPostPipeline,
  ThreeResourceTracker,
  vmVideo,
  type StudioPostPipeline,
  type VideoSceneInstance,
} from './sdk';
import { VIDEO_STARTER_SCENES } from './starters';
import { useVideoStudioStore } from './useVideoStudioStore';

const PREVIEW_WIDTH = 1280;
const PREVIEW_HEIGHT = 720;

interface ActiveRuntime {
  engine: '2d-canvas' | '3d-webgl';
  instance: VideoSceneInstance;
  tracker: ThreeResourceTracker;
  renderer?: THREE.WebGLRenderer;
  pipeline?: StudioPostPipeline;
  ctx2d?: CanvasRenderingContext2D;
  dispose: () => void;
}

export const VideoLiveStage: React.FC = () => {
  const scene = useVideoStudioStore((s) => s.scene);
  const settings = useVideoStudioStore((s) => s.settings);
  const artifacts = useVideoStudioStore((s) => s.artifacts);
  const currentFrame = useVideoStudioStore((s) => s.currentFrame);
  const viewMode = useVideoStudioStore((s) => s.viewMode);
  const showSafeArea = useVideoStudioStore((s) => s.showSafeArea);
  const runtimeError = useVideoStudioStore((s) => s.runtimeError);
  const setRuntimeError = useVideoStudioStore((s) => s.setRuntimeError);
  const loadStarterScene = useVideoStudioStore((s) => s.loadStarterScene);
  const registerRuntimeDisposer = useVideoStudioStore((s) => s.registerRuntimeDisposer);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const runtimeRef = useRef<ActiveRuntime | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Build / hot-reload deterministic 2D or 3D runtime cleanly when scene or background changes
  useEffect(() => {
    const cleanupCurrent = () => {
      if (runtimeRef.current) {
        try {
          runtimeRef.current.dispose();
        } catch {
          // ignore
        }
        runtimeRef.current = null;
      }
    };

    cleanupCurrent();

    if (!scene || viewMode !== 'live') {
      return cleanupCurrent;
    }

    const canvas = canvasRef.current;
    if (!canvas) return cleanupCurrent;

    canvas.width = PREVIEW_WIDTH;
    canvas.height = PREVIEW_HEIGHT;

    const compiled = compileVideoSceneCode(scene.code);
    if (!compiled.ok) {
      setRuntimeError(compiled.error);
      return cleanupCurrent;
    }

    const tracker = new ThreeResourceTracker();
    let renderer: THREE.WebGLRenderer | undefined;
    let pipeline: StudioPostPipeline | undefined;
    let ctx2d: CanvasRenderingContext2D | undefined;
    let handleContextLost: ((e: Event) => void) | undefined;
    let handleContextRestored: (() => void) | undefined;

    try {
      const setupCtx = {
        width: PREVIEW_WIDTH,
        height: PREVIEW_HEIGHT,
        fps: settings.fps,
        durationSec: settings.durationSec,
        loopMode: settings.loopMode,
        introSec: settings.introSec,
        outroSec: settings.outroSec,
        backgroundMode: settings.backgroundMode,
        isTransparent: settings.backgroundMode === 'transparent',
        isGreenscreen: settings.backgroundMode === 'greenscreen',
        isPureBlack: settings.backgroundMode === 'black',
      };

      if (scene.engine === '2d-canvas') {
        const ctx = canvas.getContext('2d', { alpha: true });
        if (!ctx) {
          throw new Error('Could not initialize 2D Canvas context.');
        }
        ctx2d = ctx;
        const instance = compiled.factory.createScene(
          { ...setupCtx, ctx2d: ctx },
          vmVideo,
          tracker
        );
        if (instance.engine !== '2d-canvas' || typeof instance.renderFrame !== 'function') {
          throw new Error('2D scene must return { engine: "2d-canvas", renderFrame(ctx, frame) }.');
        }
        runtimeRef.current = {
          engine: '2d-canvas',
          instance,
          tracker,
          ctx2d: ctx,
          dispose: () => {
            try {
              instance.dispose?.();
            } catch {
              // ignore
            }
            tracker.disposeAll();
          },
        };
      } else {
        handleContextLost = (e: Event) => {
          e.preventDefault();
          setContextLost(true);
        };
        handleContextRestored = () => {
          setContextLost(false);
          setReloadNonce((n) => n + 1);
        };
        canvas.addEventListener('webglcontextlost', handleContextLost, false);
        canvas.addEventListener('webglcontextrestored', handleContextRestored, false);

        renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          alpha: true,
          premultipliedAlpha: false,
          powerPreference: 'high-performance',
          preserveDrawingBuffer: false,
        });
        renderer.setPixelRatio(1);
        renderer.setSize(PREVIEW_WIDTH, PREVIEW_HEIGHT, false);

        const instance = compiled.factory.createScene(
          { ...setupCtx, renderer },
          vmVideo,
          tracker
        );
        if (instance.engine !== '3d-webgl' || !instance.scene || !instance.camera) {
          throw new Error(
            '3D scene must return { engine: "3d-webgl", scene, camera, update(frame) }.'
          );
        }
        tracker.track(instance.scene);

        pipeline = createStudioPostPipeline({
          renderer,
          scene: instance.scene,
          camera: instance.camera,
          width: PREVIEW_WIDTH,
          height: PREVIEW_HEIGHT,
          backgroundMode: settings.backgroundMode,
          bloom: instance.bloom,
          grade: instance.grade,
          backdrop: instance.backdrop,
        });

        runtimeRef.current = {
          engine: '3d-webgl',
          instance,
          tracker,
          renderer,
          pipeline,
          dispose: () => {
            if (handleContextLost) {
              canvas.removeEventListener('webglcontextlost', handleContextLost);
            }
            if (handleContextRestored) {
              canvas.removeEventListener('webglcontextrestored', handleContextRestored);
            }
            try {
              instance.dispose?.();
            } catch {
              // ignore
            }
            try {
              pipeline?.dispose();
            } catch {
              // ignore
            }
            tracker.disposeAll();
            try {
              renderer?.dispose();
            } catch {
              // ignore
            }
          },
        };
      }

      setRuntimeError(null);
      setContextLost(false);
    } catch (err) {
      tracker.disposeAll();
      try {
        pipeline?.dispose();
        renderer?.dispose();
      } catch {
        // ignore
      }
      setRuntimeError(err instanceof Error ? err.message : String(err));
      return cleanupCurrent;
    }

    const unregister = registerRuntimeDisposer(() => {
      cleanupCurrent();
    });

    return () => {
      unregister();
      cleanupCurrent();
    };
  }, [
    scene?.sceneId,
    scene?.code,
    scene?.engine,
    settings.backgroundMode,
    settings.fps,
    settings.durationSec,
    settings.loopMode,
    settings.introSec,
    settings.outroSec,
    viewMode,
    reloadNonce,
    registerRuntimeDisposer,
    setRuntimeError,
  ]);

  // Render exact deterministic frame whenever currentFrame changes
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt || viewMode !== 'live' || contextLost) return;

    const totalFrames = Math.max(1, Math.round(settings.durationSec * settings.fps));
    const frame = buildFrameInfo({
      frameIndex: currentFrame,
      totalFrames,
      fps: settings.fps,
      durationSec: settings.durationSec,
      loopMode: settings.loopMode,
      introSec: settings.introSec,
      outroSec: settings.outroSec,
    });

    try {
      if (rt.engine === '2d-canvas' && rt.instance.engine === '2d-canvas' && rt.ctx2d) {
        rt.instance.renderFrame(rt.ctx2d, frame);
      } else if (rt.engine === '3d-webgl' && rt.instance.engine === '3d-webgl' && rt.pipeline) {
        rt.instance.update(frame);
        rt.pipeline.render();
      }
    } catch (err) {
      setRuntimeError(`Frame ${currentFrame} error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [
    currentFrame,
    settings.durationSec,
    settings.fps,
    settings.loopMode,
    settings.introSec,
    settings.outroSec,
    settings.backgroundMode,
    scene?.code,
    scene?.engine,
    viewMode,
    contextLost,
    reloadNonce,
    setRuntimeError,
  ]);

  // Empty state: invite AI or 1-click load of the 4 polished starter benchmarks
  if (!scene && viewMode === 'live') {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-[#06080D]">
        <div className="w-11 h-11 rounded-lg bg-[#111827] border border-[#1F2A40] flex items-center justify-center mb-3.5 text-[#38BDF8]">
          <Clapperboard className="w-5 h-5" />
        </div>
        <h2 className="text-[14px] font-semibold text-[#F1F5F9] tracking-tight">
          AI-First Programmatic Video Stage
        </h2>
        <p className="text-[12px] text-[#8B97B4] max-w-md mt-1 leading-relaxed">
          Drive scenes from AI via <span className="font-mono text-[#BAE6FD]">vectormotion-video</span>{' '}
          (port <span className="font-mono text-[#BAE6FD]">4120</span>) or launch a calibrated 2D/3D benchmark starter below.
        </p>

        <div className="mt-5 grid grid-cols-2 gap-2.5 w-full max-w-xl">
          {VIDEO_STARTER_SCENES.map((starter) => (
            <button
              key={starter.id}
              type="button"
              onClick={() => loadStarterScene(starter.id)}
              className="group text-left p-3 rounded-md bg-[#0E131D] hover:bg-[#131B2A] border border-[#1E273B] hover:border-[#38BDF8]/55 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-[#E6ECF8] group-hover:text-white truncate">
                  {starter.title}
                </span>
                <span className="text-[10px] font-mono uppercase text-[#7DD3FC] shrink-0">
                  {starter.engine === '3d-webgl' ? '3D' : '2D'} · {starter.recommendedDurationSec}s
                </span>
              </div>
              <p className="text-[11px] text-[#7D8CA8] mt-1 line-clamp-2 leading-snug">
                {starter.description}
              </p>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      className="absolute inset-0 overflow-hidden"
      style={
        settings.backgroundMode === 'transparent' && viewMode === 'live'
          ? {
              backgroundImage:
                'linear-gradient(45deg, #161C29 25%, transparent 25%), linear-gradient(-45deg, #161C29 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #161C29 75%), linear-gradient(-45deg, transparent 75%, #161C29 75%)',
              backgroundSize: '20px 20px',
              backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
              backgroundColor: '#0E121B',
            }
          : { backgroundColor: '#04060A' }
      }
    >
      {/* Live Canvas Stage */}
      {viewMode === 'live' && (
        <canvas
          key={scene?.engine ?? 'none'}
          ref={canvasRef}
          data-testid="video-live-canvas"
          className="w-full h-full block object-contain"
        />
      )}

      {/* Draft MP4 Player */}
      {viewMode === 'draft' && (
        <div className="w-full h-full flex items-center justify-center bg-[#04060A]">
          {artifacts.draftMp4Url ? (
            <video
              key={artifacts.draftMp4Url}
              src={artifacts.draftMp4Url}
              controls
              autoPlay
              loop={settings.loopMode === 'seamless'}
              className="w-full h-full object-contain"
            />
          ) : (
            <div className="text-center px-6">
              <Film className="w-6 h-6 text-[#64748B] mx-auto mb-2" />
              <div className="text-[12px] font-medium text-[#CBD5E1]">No Draft MP4 Rendered Yet</div>
              <p className="text-[11px] text-[#64748B] mt-1">
                Click <span className="text-[#93C5FD]">Render Draft</span> in the right panel to generate a fast 360p MP4 + 3×3 Contact Sheet.
              </p>
            </div>
          )}
        </div>
      )}

      {/* 3x3 Contact Sheet Viewer */}
      {viewMode === 'contact-sheet' && (
        <div className="w-full h-full flex items-center justify-center bg-[#04060A] p-2">
          {artifacts.contactSheetUrl ? (
            <img
              key={artifacts.contactSheetUrl}
              src={artifacts.contactSheetUrl}
              alt="3x3 Video Contact Sheet"
              className="max-w-full max-h-full object-contain rounded border border-[#1E2638]"
            />
          ) : (
            <div className="text-center px-6">
              <Grid2x2 className="w-6 h-6 text-[#64748B] mx-auto mb-2" />
              <div className="text-[12px] font-medium text-[#CBD5E1]">No Contact Sheet Generated Yet</div>
              <p className="text-[11px] text-[#64748B] mt-1">
                Draft Preview automatically builds a timestamped 3×3 Contact Sheet JPG in your drafts folder.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Broadcast Safe-Area Guides (90% Action / 80% Title) */}
      {showSafeArea && viewMode === 'live' && (
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute inset-[5%] border border-dashed border-[#38BDF8]/40" />
          <div className="absolute inset-[10%] border border-dashed border-[#FBBF24]/35" />
        </div>
      )}

      {/* WebGL Context Lost Recovery Banner */}
      {contextLost && viewMode === 'live' && (
        <div className="absolute inset-0 bg-[#070A10]/90 flex flex-col items-center justify-center p-6 text-center">
          <AlertTriangle className="w-6 h-6 text-[#FBBF24] mb-2" />
          <div className="text-[13px] font-semibold text-white">WebGL Context Lost</div>
          <p className="text-[11px] text-[#94A3B8] mt-1 max-w-sm">
            The integrated GPU reset the WebGL context. Click below to cleanly rebuild the preview stage.
          </p>
          <button
            type="button"
            onClick={() => {
              setContextLost(false);
              setReloadNonce((n) => n + 1);
            }}
            className="mt-3 h-7 px-3 rounded bg-[#2563EB] hover:bg-[#3B82F6] text-white text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Restore Stage</span>
          </button>
        </div>
      )}

      {/* Sandboxed Scene Compile/Runtime Error Overlay */}
      {runtimeError && viewMode === 'live' && !contextLost && (
        <div className="absolute inset-x-4 bottom-4 rounded-md bg-[#241216]/95 border border-[#7F1D1D] px-3.5 py-2.5 text-left shadow-lg">
          <div className="flex items-center gap-2 text-[11px] font-semibold text-[#FCA5A5]">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>Scene Runtime Error (Isolated from SVG Studio)</span>
          </div>
          <pre className="mt-1 text-[11px] font-mono text-[#FECACA] whitespace-pre-wrap break-words max-h-24 overflow-y-auto">
            {runtimeError}
          </pre>
        </div>
      )}
    </div>
  );
};
