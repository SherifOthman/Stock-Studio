import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Clapperboard,
  Film,
  Grid2x2,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react';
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
import {
  acquireStageWebglRenderer,
  invalidateStageWebglRenderer,
  releaseStageWebglScene,
} from './sdk/stageWebglPool';
import { useVideoStudioStore } from './useVideoStudioStore';
import { useWorkspaceStore } from './useWorkspaceStore';

const PREVIEW_LONG = 1280;
const PREVIEW_SHORT = 720;

interface ActiveRuntime {
  engine: '2d-canvas' | '3d-webgl';
  instance: VideoSceneInstance;
  tracker: ThreeResourceTracker;
  renderer?: THREE.WebGLRenderer;
  pipeline?: StudioPostPipeline;
  ctx2d?: CanvasRenderingContext2D;
  dispose: () => void;
}

export type VideoTransparentBackdrop = 'dark' | 'light' | 'sample';

export interface VideoLiveStageProps {
  transparentBackdrop?: VideoTransparentBackdrop;
  screenTest?: boolean;
}

export const VideoLiveStage: React.FC<VideoLiveStageProps> = ({
  transparentBackdrop = 'dark',
  screenTest = false,
}) => {
  const scene = useVideoStudioStore((s) => s.scene);
  const settings = useVideoStudioStore((s) => s.settings);
  const artifacts = useVideoStudioStore((s) => s.artifacts);
  const currentFrame = useVideoStudioStore((s) => s.currentFrame);
  const playing = useVideoStudioStore((s) => s.playing);
  const playbackRate = useVideoStudioStore((s) => s.playbackRate);
  const viewMode = useVideoStudioStore((s) => s.viewMode);
  const setViewMode = useVideoStudioStore((s) => s.setViewMode);
  const showSafeArea = useVideoStudioStore((s) => s.showSafeArea);
  const replayNonce = useVideoStudioStore((s) => s.replayNonce);
  const runtimeError = useVideoStudioStore((s) => s.runtimeError);
  const setRuntimeError = useVideoStudioStore((s) => s.setRuntimeError);
  const togglePlaying = useVideoStudioStore((s) => s.togglePlaying);
  const setCatalogOpen = useVideoStudioStore((s) => s.setCatalogOpen);
  const catalogCount = useVideoStudioStore((s) => s.catalogCount);
  const bridgeStatus = useVideoStudioStore((s) => s.bridgeStatus);
  const saveSceneThumbnail = useVideoStudioStore((s) => s.saveSceneThumbnail);
  const registerRuntimeDisposer = useVideoStudioStore((s) => s.registerRuntimeDisposer);
  const videoExportSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageExportSummary = useWorkspaceStore((s) => s.imageExportSummary);
  const isAnyExportRendering = Boolean(
    (videoExportSummary && !videoExportSummary.paused) ||
      (imageExportSummary && !imageExportSummary.paused)
  );

  const previewWidth = settings.aspectRatio === '9:16' ? PREVIEW_SHORT : PREVIEW_LONG;
  const previewHeight = settings.aspectRatio === '9:16' ? PREVIEW_LONG : PREVIEW_SHORT;

  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draftVideoRef = useRef<HTMLVideoElement | null>(null);
  const runtimeRef = useRef<ActiveRuntime | null>(null);
  const capturedThumbKeyRef = useRef<string | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [clickBadge, setClickBadge] = useState<'play' | 'pause' | null>(null);
  const [resumeDuringExport, setResumeDuringExport] = useState(false);
  const [pageHidden, setPageHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false
  );
  const badgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isAnyExportRendering && resumeDuringExport) {
      setResumeDuringExport(false);
    }
  }, [isAnyExportRendering, resumeDuringExport]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setPageHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const gpuPausedForExport = isAnyExportRendering && !resumeDuringExport;
  const stageRenderSuspended = gpuPausedForExport || pageHidden;

  const handleStageClickToggle = () => {
    if (!scene) return;
    const nextAction = playing ? 'pause' : 'play';
    togglePlaying();
    setClickBadge(nextAction);
    if (badgeTimerRef.current) clearTimeout(badgeTimerRef.current);
    badgeTimerRef.current = setTimeout(() => setClickBadge(null), 450);
  };

  useEffect(() => {
    if (viewMode === 'draft' && draftVideoRef.current) {
      draftVideoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, viewMode]);

  useEffect(() => {
    if (viewMode === 'draft' && replayNonce > 0 && draftVideoRef.current) {
      draftVideoRef.current.currentTime = 0;
      draftVideoRef.current.playbackRate = playbackRate;
      void draftVideoRef.current.play().catch(() => {});
    }
  }, [playbackRate, replayNonce, viewMode]);

  // Build / hot-reload deterministic 2D or 3D runtime on a fresh <canvas> with strict WebGL cleanup
  useEffect(() => {
    let mountedCanvas: HTMLCanvasElement | null = null;
    const cleanupCurrent = () => {
      if (runtimeRef.current) {
        try {
          runtimeRef.current.dispose();
        } catch {
          // ignore
        }
        runtimeRef.current = null;
      }
      if (mountedCanvas) {
        mountedCanvas.remove();
        mountedCanvas = null;
      }
      if (canvasRef.current && !canvasRef.current.isConnected) {
        canvasRef.current = null;
      }
    };

    cleanupCurrent();

    if (!scene || viewMode !== 'live') {
      return cleanupCurrent;
    }

    const host = stageHostRef.current;
    if (!host) return cleanupCurrent;

    const createFreshStageCanvas = (): HTMLCanvasElement => {
      const c = document.createElement('canvas');
      c.width = previewWidth;
      c.height = previewHeight;
      c.className = 'w-full h-full block object-contain cursor-pointer';
      c.title = 'Click stage to Play / Pause (Space)';
      c.setAttribute('data-testid', 'video-live-canvas');
      host.replaceChildren(c);
      canvasRef.current = c;
      mountedCanvas = c;
      return c;
    };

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
        width: previewWidth,
        height: previewHeight,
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
        const canvas = createFreshStageCanvas();
        const ctx = canvas.getContext('2d', { alpha: true });
        if (!ctx) {
          throw new Error('Could not initialize 2D Canvas context.');
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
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
        const acquired = acquireStageWebglRenderer('video-live', host, {
          width: previewWidth,
          height: previewHeight,
          preserveDrawingBuffer: true,
          className: 'w-full h-full block object-contain cursor-pointer',
          title: 'Click stage to Play / Pause (Space)',
          testId: 'video-live-canvas',
        });
        const canvas = acquired.canvas;
        renderer = acquired.renderer;
        canvasRef.current = canvas;
        mountedCanvas = canvas;

        handleContextLost = (e: Event) => {
          e.preventDefault();
          invalidateStageWebglRenderer('video-live');
          setContextLost(true);
        };
        handleContextRestored = () => {
          setContextLost(false);
          setReloadNonce((n) => n + 1);
        };
        canvas.addEventListener('webglcontextlost', handleContextLost, false);
        canvas.addEventListener('webglcontextrestored', handleContextRestored, false);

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
          width: previewWidth,
          height: previewHeight,
          backgroundMode: settings.backgroundMode,
          ao: instance.ao,
          bloom: instance.bloom,
          dof: instance.dof,
          grade: instance.grade,
          postProcessing: instance.postProcessing,
          backdrop: instance.backdrop,
        });

        const boundCanvas = canvas;
        runtimeRef.current = {
          engine: '3d-webgl',
          instance,
          tracker,
          renderer,
          pipeline,
          dispose: () => {
            if (handleContextLost) {
              boundCanvas.removeEventListener('webglcontextlost', handleContextLost);
            }
            if (handleContextRestored) {
              boundCanvas.removeEventListener('webglcontextrestored', handleContextRestored);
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
            releaseStageWebglScene(renderer);
          },
        };
      }

      setRuntimeError(null);
      setContextLost(false);
    } catch (err) {
      tracker.disposeAll();
      try {
        pipeline?.dispose();
        releaseStageWebglScene(renderer);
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
    settings.aspectRatio,
    settings.fps,
    settings.durationSec,
    settings.loopMode,
    settings.introSec,
    settings.outroSec,
    viewMode,
    reloadNonce,
    previewWidth,
    previewHeight,
    registerRuntimeDisposer,
    setRuntimeError,
  ]);

  // Render exact deterministic frame whenever currentFrame changes (unless suspended for 4K/6K GPU relief)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt || viewMode !== 'live' || contextLost || stageRenderSuspended) return;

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

      // Auto-capture lightweight 320x180 JPEG thumbnail once per scene version right after drawing frame
      const thumbKey = scene ? `${scene.sceneId}::${scene.updatedAt}::${settings.backgroundMode}` : '';
      if (scene && thumbKey && capturedThumbKeyRef.current !== thumbKey && canvasRef.current) {
        capturedThumbKeyRef.current = thumbKey;
        try {
          const thumbCanvas = document.createElement('canvas');
          thumbCanvas.width = 320;
          thumbCanvas.height = 180;
          const tctx = thumbCanvas.getContext('2d');
          if (tctx) {
            tctx.fillStyle = settings.backgroundMode === 'transparent' ? '#1E293B' : '#06080D';
            tctx.fillRect(0, 0, 320, 180);
            tctx.drawImage(canvasRef.current, 0, 0, 320, 180);
            const dataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
            if (dataUrl.startsWith('data:image/jpeg')) {
              void saveSceneThumbnail(scene.sceneId, dataUrl);
            }
          }
        } catch {
          // Non-fatal in mock/test DOMs without canvas.toDataURL
        }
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
    stageRenderSuspended,
    reloadNonce,
    setRuntimeError,
  ]);

  // Empty state: clean AI-ready prompt + quick button to open saved Catalog projects
  if (!scene && viewMode === 'live') {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-[#06080D]">
        <div className="w-12 h-12 rounded-xl bg-[#111827] border border-[#1F2A40] flex items-center justify-center mb-3.5 text-[#38BDF8]">
          <Clapperboard className="w-5 h-5" />
        </div>
        <h2 className="text-[14px] font-semibold text-[#F1F5F9] tracking-tight">
          Ready for Procedural Video
        </h2>
        <p className="text-[12px] text-[#8B97B4] max-w-md mt-1.5 leading-relaxed">
          Send a scene from AI via{' '}
          <span className="font-mono text-[#BAE6FD]">vectormotion-video</span> (port{' '}
          <span className="font-mono text-[#BAE6FD]">4120</span>), or reopen a saved scene from your{' '}
          Catalog. Workspace auto-saves locally across refreshes.
        </p>

        <div className="mt-5 flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setCatalogOpen(true)}
            className="h-8 px-3.5 rounded-md bg-[#162238] hover:bg-[#1E2E4D] border border-[#2F4368] text-xs font-medium text-[#E6ECF8] inline-flex items-center gap-2 cursor-pointer transition-colors"
          >
            <BookOpen className="w-3.5 h-3.5 text-[#38BDF8]" />
            <span>Open Saved Projects ({catalogCount})</span>
          </button>
          <span className="text-[11px] font-mono text-[#64748B]">
            Bridge: {bridgeStatus === 'connected' ? 'Connected' : 'Waiting (4120)'}
          </span>
        </div>
      </div>
    );
  }

  const isScreenTestActive =
    settings.backgroundMode === 'black' && screenTest && viewMode === 'live';

  const artboardBackdropClass =
    viewMode !== 'live'
      ? 'bg-[#04060A]'
      : settings.backgroundMode === 'transparent'
        ? transparentBackdrop === 'light'
          ? 'studio-checkerboard-light'
          : transparentBackdrop === 'sample'
            ? 'studio-sample-backdrop'
            : 'studio-checkerboard'
        : isScreenTestActive
          ? 'studio-sample-backdrop'
          : settings.backgroundMode === 'black'
            ? 'bg-black'
            : 'bg-[#04060A]';

  return (
    <div className="absolute inset-0 overflow-hidden isolate">
      {/* Artboard-scoped preview backdrop layer */}
      <div
        aria-hidden="true"
        className={`absolute inset-0 pointer-events-none ${artboardBackdropClass}`}
      />

      {/* Live Canvas Stage (mounts a fresh <canvas> per runtime, click anywhere to Play/Pause) */}
      {viewMode === 'live' && (
        <div
          ref={stageHostRef}
          onClick={handleStageClickToggle}
          title="Click stage to Play / Pause (Space)"
          className={`relative z-[1] w-full h-full cursor-pointer ${
            isScreenTestActive ? 'mix-blend-screen' : ''
          }`}
        />
      )}

      {viewMode === 'live' && clickBadge && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="w-14 h-14 rounded-full bg-[#0B101B]/80 border border-white/20 flex items-center justify-center text-white shadow-xl backdrop-blur-xs">
            {clickBadge === 'play' ? <Play className="w-6 h-6 ml-0.5" /> : <Pause className="w-6 h-6" />}
          </div>
        </div>
      )}

      {/* Draft MP4 Player */}
      {viewMode === 'draft' && (
        <div className="w-full h-full flex items-center justify-center bg-[#04060A]">
          {artifacts.draftMp4Url ? (
            <video
              ref={draftVideoRef}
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

      {/* GPU Relief Overlay when a final 4K/6K export is actively encoding */}
      {gpuPausedForExport && viewMode === 'live' && !contextLost && (
        <div className="absolute inset-0 z-[15] bg-[#060911]/82 backdrop-blur-[2px] flex flex-col items-center justify-center p-4 text-center">
          <div className="px-4 py-3 rounded-xl bg-[#0F141E]/95 border border-[#F59E0B]/45 shadow-xl max-w-xs space-y-2">
            <div className="text-[12px] font-semibold text-[#FDE68A]">
              Preview paused during 4K/6K export
            </div>
            <p className="text-[10.5px] text-[#94A3B8] leading-snug">
              GPU resources are reserved for maximum export speed &amp; stability.
            </p>
            <button
              type="button"
              onClick={() => setResumeDuringExport(true)}
              className="mt-1 h-6 px-3 rounded bg-[#1E293B] hover:bg-[#334155] border border-[#475569] text-[11px] font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3 h-3 text-[#34D399]" />
              <span>Resume Preview</span>
            </button>
          </div>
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
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#FCA5A5]">
            <span className="inline-flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {/WebGL/i.test(runtimeError)
                  ? 'Browser WebGL Context Blocked'
                  : 'Scene Runtime Error (Isolated from SVG Studio)'}
              </span>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {/WebGL/i.test(runtimeError) && artifacts.draftMp4Url && (
                <button
                  type="button"
                  onClick={() => setViewMode('draft')}
                  className="h-6 px-2 rounded bg-[#162238] hover:bg-[#1E2E4D] border border-[#38BDF8]/50 text-[10.5px] font-medium text-[#7DD3FC] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Film className="w-3 h-3" />
                  <span>Open Draft</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setRuntimeError(null);
                  setReloadNonce((n) => n + 1);
                }}
                className="h-6 px-2 rounded bg-[#3B1D24] hover:bg-[#522832] border border-[#991B1B]/60 text-[10.5px] font-medium text-white inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Retry</span>
              </button>
            </div>
          </div>
          <pre className="mt-1 text-[11px] font-mono text-[#FECACA] whitespace-pre-wrap break-words max-h-24 overflow-y-auto">
            {runtimeError}
          </pre>
          {/WebGL/i.test(runtimeError) && (
            <p className="mt-1.5 text-[10.5px] text-[#FDA4AF]">
              Chrome temporarily blocked WebGL in this window (after a GPU reset/crash or Graphics Acceleration setting change). Close &amp; reopen Chrome completely (all windows). To help prevent future blocks, enable &quot;Override software rendering list&quot; at chrome://flags/#ignore-gpu-blocklist and verify Graphics Acceleration is ON in chrome://settings/system.
            </p>
          )}
        </div>
      )}
    </div>
  );
};
