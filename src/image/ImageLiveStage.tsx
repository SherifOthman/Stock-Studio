import { ShotsFolder } from '../components/ui/ShotsFolder';
import { FocusButton } from '../components/ui/FocusButton';
import { previewHasAlpha } from '../utils/stageCaptureAndBgLock';
import { SceneStarter } from '../components/ui/SceneStarter';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Camera,
  CheckCircle2,
  Image as ImageIcon,
  Images,
  Maximize2,
  Minus,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import * as THREE from 'three';
import {
  copyCanvasPngWithFallback,
  sanitizeShotSlug,
  saveCanvasToReviewFolder,
} from '../utils/stageCaptureAndBgLock';
import {
  buildFrameInfo,
  compileVideoSceneCode,
  createStudioPostPipeline,
  ThreeResourceTracker,
  vmVideo,
  type StudioPostPipeline,
  type VideoSceneInstance,
} from '../video/sdk';
import {
  acquireStageWebglRenderer,
  invalidateStageWebglRenderer,
  releaseStageWebglScene,
} from '../video/sdk/stageWebglPool';
import { useWorkspaceStore } from '../video/useWorkspaceStore';
import { useImageStudioStore } from './useImageStudioStore';

const PREVIEW_MAX = 1920;
const STAGE_PADDING = 36;

function formatExportResolutionTag(width: number, height: number): string {
  const longest = Math.max(width, height);
  if (longest >= 9600) return '10K';
  if (longest >= 7680) return '8K';
  if (longest >= 5760) return '6K';
  if (longest >= 3840) return '4K';
  if (longest >= 2560) return '2.5K';
  return `${width}×${height}`;
}

type TransparentBackdropMode = 'dark' | 'light' | 'sample';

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

function formatAspectRatioLabel(width: number, height: number): string {
  if (!width || !height) return '1:1';
  const ratio = width / height;
  const known: Array<[number, string]> = [
    [1, '1:1'],
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [3 / 2, '3:2'],
    [2 / 3, '2:3'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [4 / 5, '4:5'],
    [5 / 4, '5:4'],
    [21 / 9, '21:9'],
    [3, '3:1'],
    [2, '2:1'],
    [1 / 2, '1:2'],
  ];
  for (const [target, label] of known) {
    if (Math.abs(ratio - target) / target < 0.015) {
      return label;
    }
  }
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(width), Math.round(height));
  return `${Math.round(width / d)}:${Math.round(height / d)}`;
}

export const ImageLiveStage: React.FC<{
  previewKey: string; opaque: boolean; onOpaque: (key: string) => void;
}> = ({previewKey, opaque, onOpaque}) => {
  const scene = useImageStudioStore((s) => s.scene);
  const settings = useImageStudioStore((s) => s.settings);
  const artifacts = useImageStudioStore((s) => s.artifacts);
  const viewMode = useImageStudioStore((s) => s.viewMode);
  const setViewMode = useImageStudioStore((s) => s.setViewMode);
  const runtimeError = useImageStudioStore((s) => s.runtimeError);
  const setRuntimeError = useImageStudioStore((s) => s.setRuntimeError);
  const setCatalogOpen = useImageStudioStore((s) => s.setCatalogOpen);
  const bridgeStatus = useImageStudioStore((s) => s.bridgeStatus);
  const catalogCount = useImageStudioStore((s) => s.catalogCount);
  const saveSceneThumbnail = useImageStudioStore((s) => s.saveSceneThumbnail);
  const registerRuntimeDisposer = useImageStudioStore((s) => s.registerRuntimeDisposer);
  const updateSettings = useImageStudioStore((s) => s.updateSettings);
  const startRender = useImageStudioStore((s) => s.startRender);
  const showToast = useImageStudioStore((s) => s.showToast);
  const videoExportSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageExportSummary = useWorkspaceStore((s) => s.imageExportSummary);
  const isAnyExportRendering = Boolean(
    (videoExportSummary && !videoExportSummary.paused) ||
      (imageExportSummary && !imageExportSummary.paused)
  );

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<ActiveImageRuntime | null>(null);
  const thumbKeyRef = useRef<string | null>(null);

  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 900, h: 560 });
  const lastRecovery = useRef(0);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [resumeDuringExport, setResumeDuringExport] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);
  const [pageHidden, setPageHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false
  );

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

  const handleCopyPreviewShot = async () => {
    const canvas = stageHostRef.current?.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas || !scene) {
      showToast('Open Live Stage with a rendered image to copy preview');
      return;
    }
    setCapturingShot(true);
    try {
      const slug = sanitizeShotSlug(scene.title, 'image_preview');
      const res = await copyCanvasPngWithFallback(canvas, `image_${slug}.png`);
      showToast(
        res.status === 'clipboard'
          ? 'Copied preview PNG to clipboard'
          : 'Saved preview shot to Review Folder'
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Preview copy failed');
    } finally {
      setCapturingShot(false);
    }
  };

  const handleSavePreviewShot = async () => {
    const canvas = stageHostRef.current?.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas || !scene) {
      await startRender('draft');
      return;
    }
    setCapturingShot(true);
    try {
      const slug = sanitizeShotSlug(scene.title, 'image_shot');
      const res = await saveCanvasToReviewFolder(canvas, `image_${slug}.png`);
      showToast(res.saved ? `Saved shot to Review Folder (${res.filename})` : 'Shot capture failed');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save shot failed');
    } finally {
      setCapturingShot(false);
    }
  };

  // Preview-only backdrop states (zero effect on native export)
  const [transparentBackdrop, setTransparentBackdrop] = useState<TransparentBackdropMode>('dark');
  const [screenTest, setScreenTest] = useState(false);

  // CSS-transform-only zoom & pan state (never resizes WebGL/Canvas buffer)
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);

  const { w: previewW, h: previewH } = getPreviewDimensions(settings.width, settings.height);
  const aspectLabel = useMemo(
    () => formatAspectRatioLabel(settings.width, settings.height),
    [settings.width, settings.height]
  );

  // Measure available stage viewport so the Artboard always fits cleanly with exact width/height aspect ratio
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize({ w: rect.width, h: rect.height });
      }
    };
    update();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => update());
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const artboardDims = useMemo(() => {
    const availW = Math.max(160, viewportSize.w - STAGE_PADDING * 2);
    const availH = Math.max(160, viewportSize.h - STAGE_PADDING * 2);
    const ratio = Math.max(0.05, settings.width / Math.max(1, settings.height));
    let w = availW;
    let h = w / ratio;
    if (h > availH) {
      h = availH;
      w = h * ratio;
    }
    return {
      w: Math.max(80, Math.round(w)),
      h: Math.max(80, Math.round(h)),
    };
  }, [viewportSize.w, viewportSize.h, settings.width, settings.height]);

  const nativeScale = useMemo(() => {
    if (artboardDims.w <= 0) return 1;
    return Math.max(0.5, Math.min(4, previewW / artboardDims.w));
  }, [previewW, artboardDims.w]);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Reset zoom/pan cleanly when scene, dimensions, or viewMode changes
  useEffect(() => {
    resetView();
  }, [scene?.sceneId, settings.width, settings.height, viewMode, resetView]);

  const clampZoom = useCallback((next: number) => {
    return Math.max(0.25, Math.min(4, Math.round(next * 100) / 100));
  }, []);

  const handleZoomIn = () => setZoom((z) => clampZoom(z * 1.25));
  const handleZoomOut = () =>
    setZoom((z) => {
      const next = clampZoom(z / 1.25);
      if (next <= 1) setPan({ x: 0, y: 0 });
      return next;
    });

  const handleZoom100 = () => {
    setZoom(clampZoom(nativeScale));
    setPan({ x: 0, y: 0 });
  };

  const handleWheelZoom = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!scene) return;
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom((z) => {
        const next = clampZoom(z * factor);
        if (next <= 1) setPan({ x: 0, y: 0 });
        return next;
      });
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scene || zoom <= 1 || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsPanning(true);
    panStartRef.current = { x: e.clientX, y: e.clientY, originX: pan.x, originY: pan.y };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isPanning || !panStartRef.current) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    setPan({
      x: panStartRef.current.originX + dx,
      y: panStartRef.current.originY + dy,
    });
  };

  const handlePointerUp = () => {
    setIsPanning(false);
    panStartRef.current = null;
  };

  useEffect(() => {
    const disposePrevious = () => {
      const rt = runtimeRef.current;
      if (rt) {
        try {
          rt.dispose();
        } catch {
          /* ignore */
        }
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
        const canvas = document.createElement('canvas');
        canvas.width = previewW;
        canvas.height = previewH;
        canvas.className = 'w-full h-full block';
        canvas.setAttribute('data-testid', 'image-live-canvas');
        host.replaceChildren(canvas);

        const ctx2d = canvas.getContext('2d', { alpha: true });
        if (!ctx2d) throw new Error('Unable to acquire 2D canvas context.');
        const instance = compiled.factory.createScene({ ...baseCtx, ctx2d }, vmVideo, tracker);
        if (instance.engine !== '2d-canvas') {
          throw new Error('Scene returned 3d-webgl while configured for 2d-canvas.');
        }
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
        const { canvas, renderer } = acquireStageWebglRenderer('image-live', host, {
          width: previewW,
          height: previewH,
          preserveDrawingBuffer: true,
          className: 'w-full h-full block',
          testId: 'image-live-canvas',
        });

        const handleContextLost = (e: Event) => {
          e.preventDefault();
          invalidateStageWebglRenderer('image-live');
          setRuntimeError('WebGL context was lost. Click Retry or close & reopen Chrome if blocked.');
        };
        const handleContextRestored = () => {
          if (Date.now() - lastRecovery.current < 60_000) {
            setRuntimeError('Repeated graphics reset. Stop heavy renders and retry after checking device health.');
            return;
          }
          lastRecovery.current = Date.now();
          setRuntimeError(null);
          setReloadNonce((n) => n + 1);
        };
        canvas.addEventListener('webglcontextlost', handleContextLost, false);
        canvas.addEventListener('webglcontextrestored', handleContextRestored, false);

        const instance = compiled.factory.createScene({ ...baseCtx, renderer }, vmVideo, tracker);
        if (instance.engine !== '3d-webgl') {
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
          ao: instance.ao,
          bloom: instance.bloom,
          dof: instance.dof,
          grade: instance.grade,
          postProcessing: instance.postProcessing,
          backdrop: instance.backdrop,
        });

        let pipelineDisposed = false;
        runtimeRef.current = {
          engine: '3d-webgl',
          instance,
          tracker,
          renderer,
          pipeline,
          dispose: () => {
            pipelineDisposed = true;
            canvas.removeEventListener('webglcontextlost', handleContextLost);
            canvas.removeEventListener('webglcontextrestored', handleContextRestored);
            pipeline.dispose();
            instance.dispose?.();
            tracker.disposeAll();
            releaseStageWebglScene(renderer);
          },
        };
        void pipeline.ready?.then(() => {
          if (!pipelineDisposed && runtimeRef.current?.pipeline === pipeline && !stageRenderSuspended) {
            pipeline.render();
          }
        });
      }
      registerRuntimeDisposer(disposePrevious);
    } catch (err) {
      tracker.disposeAll();
      setRuntimeError(err instanceof Error ? err.message : String(err));
    }

    return disposePrevious;
  }, [
    scene?.sceneId,
    scene?.updatedAt,
    scene?.engine,
    previewW,
    previewH,
    settings.backgroundMode,
    viewMode,
    reloadNonce,
    registerRuntimeDisposer,
    setRuntimeError,
  ]);

  // Render active seedPhase immediately (suspended while GPU is busy exporting)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt || !scene || viewMode !== 'live' || stageRenderSuspended) return;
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

      if (settings.backgroundMode === 'transparent') {
        const canvas = stageHostRef.current?.querySelector('canvas');
        if (canvas) onOpaque(previewHasAlpha(canvas) === false ? previewKey : '');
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
  }, [
    scene,
    viewMode,
    settings.seedPhase,
    settings.backgroundMode,
    previewW,
    previewH,
    stageRenderSuspended,
    previewKey, onOpaque, reloadNonce,
    saveSceneThumbnail,
    setRuntimeError,
  ]);

  const isScreenTestActive = settings.backgroundMode === 'black' && screenTest && viewMode === 'live';

  const artboardBackdropClass =
    settings.backgroundMode === 'transparent'
      ? transparentBackdrop === 'light'
        ? 'studio-checkerboard-light'
        : transparentBackdrop === 'sample'
          ? 'studio-sample-backdrop'
          : 'studio-checkerboard'
      : isScreenTestActive
        ? 'studio-sample-backdrop'
        : settings.backgroundMode === 'black'
          ? 'bg-black'
          : 'bg-[#05070B]';

  const zoomPercent = Math.round(zoom * 100);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#080B10] relative overflow-hidden">
      {/* Compact Top Stage Switch Bar */}
      <div className="vm-stage-bar h-9 px-3 border-b border-[#181E2C] bg-[#0B0E15] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-0.5 bg-[#07090E] border border-[#1E2536] rounded p-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setViewMode('live')}
            className={`h-6 px-2.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
              viewMode === 'live' ? 'bg-[#162834] text-[#E0F2FE]' : 'text-[#8B97B4] hover:text-white'
            }`}
          >
            Live
          </button>
          <button
            type="button"
            disabled={!artifacts.previewImageUrl}
            onClick={() => setViewMode('preview')}
            className={`h-6 px-2.5 rounded text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 ${
              viewMode === 'preview' ? 'bg-[#162834] text-[#E0F2FE]' : 'text-[#8B97B4] hover:text-white'
            }`}
          >
            Inspection
          </button>
        </div>

        <div className="vm-stage-meta hidden sm:flex items-center gap-2 text-[11px] font-mono text-[#94A3B8] min-w-0">
          {scene && (
            <span title={scene.title.replace(/_+/g, ' ')} className="truncate max-w-[240px] text-[#E2E8F0] font-sans font-medium">
              {scene.title.replace(/[_]+/g, ' ')}
            </span>
          )}
          <span className="text-[#334155]">·</span>
          <span className="tabular-nums text-[#CBD5E1]">
            {settings.width}×{settings.height} · {aspectLabel}
          </span>
          <span className="text-[#334155]">·</span>
          {settings.backgroundMode !== 'transparent' && <span className="uppercase">{settings.format}</span>}
          <span
            title={`Live Stage renders capped at ≤${PREVIEW_MAX}px for fast interactive preview; Final Export renders natively at full ${settings.width}×${settings.height} resolution.`}
            className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700/80 text-[#94A3B8] text-[10px]"
            data-testid="image-stage-resolution-badge"
          >
            {Math.max(settings.width, settings.height) > PREVIEW_MAX
              ? `Preview ≤1080p · Export ${formatExportResolutionTag(settings.width, settings.height)}`
              : `Native Preview · Export ${formatExportResolutionTag(settings.width, settings.height)}`}
          </span>
          {settings.backgroundMode === 'transparent' && (
            opaque ? <span className="text-amber-300">Opaque PNG</span> :
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#083344] text-[#67E8F9] text-[10px]">
              <CheckCircle2 className="w-3 h-3" /> Alpha PNG
            </span>
          )}
          {isScreenTestActive && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1E1B4B] border border-[#818CF8]/40 text-[#C7D2FE] text-[10px]">
              <Sparkles className="w-3 h-3" /> Screen Preview
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {scene && viewMode === 'live' && (
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="Reload / refresh image preview"
              aria-label="Reload preview"
              className="vm-control"
            >
              <RefreshCw size={14} />
            </button>
          )}
          <FocusButton />
        </div>
      </div>

      {/* Main Precision Artboard Viewport (Dot-Grid Studio Surface) */}
      <div
        ref={viewportRef}
        onWheel={handleWheelZoom}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`flex-1 min-h-0 flex items-center justify-center overflow-hidden studio-canvas-bg relative select-none ${
          scene && zoom > 1 ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : ''
        }`}
      >
        {!scene ? (
          <SceneStarter studio="image" connected={bridgeStatus === 'connected'}
            count={catalogCount} openCatalog={() => setCatalogOpen(true)}
            spec={[settings.width + '×' + settings.height, settings.format.toUpperCase(), settings.backgroundMode].join(' · ')} />
        ) : (
          /* CSS-transform zoom/pan wrapper: never alters canvas or WebGL buffer size */
          <div
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="will-change-transform flex items-center justify-center"
          >
            {/* Isolated Artboard matching exact width/height preset ratio */}
            <div
              data-testid="image-artboard-frame"
              style={{
                width: `${artboardDims.w}px`,
                height: `${artboardDims.h}px`,
                aspectRatio: `${settings.width} / ${settings.height}`,
                border: '1px solid rgba(255, 255, 255, 0.18)',
              }}
              className="isolate relative rounded-[4px] overflow-hidden shadow-[0_18px_52px_rgba(0,0,0,0.68)] shrink-0"
            >
              {/* Artboard-scoped preview backdrop layer (checkerboard / sample / black) */}
              <div
                aria-hidden="true"
                className={`absolute inset-0 pointer-events-none ${artboardBackdropClass}`}
              />

              {viewMode === 'preview' && artifacts.previewImageUrl ? (
                <img
                  src={artifacts.previewImageUrl}
                  alt={scene.title}
                  draggable={false}
                  className="relative z-[1] w-full h-full object-contain block"
                />
              ) : (
                <div
                  ref={stageHostRef}
                  className={`relative z-[1] w-full h-full flex items-center justify-center ${
                    isScreenTestActive ? 'mix-blend-screen' : ''
                  }`}
                />
              )}

              {gpuPausedForExport && viewMode === 'live' && (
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



              {runtimeError && viewMode === 'live' && (
                <div className="absolute inset-x-3 bottom-3 z-20 rounded-md bg-[#241216]/95 border border-[#7F1D1D] px-3.5 py-2.5 text-left shadow-lg">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#FCA5A5]">
                    <span className="inline-flex items-center gap-2">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#F87171]" />
                      <span>
                        {/WebGL/i.test(runtimeError)
                          ? 'Browser WebGL Context Blocked'
                          : 'Image Scene Runtime Error'}
                      </span>
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {/WebGL/i.test(runtimeError) && artifacts.previewImageUrl && (
                        <button
                          type="button"
                          onClick={() => setViewMode('preview')}
                          className="h-6 px-2 rounded bg-[#162238] hover:bg-[#1E2E4D] border border-[#22D3EE]/50 text-[10.5px] font-medium text-[#67E8F9] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <ImageIcon className="w-3 h-3" />
                          <span>Open Shot</span>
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
                      Graphics unavailable. Stop other renders, then retry. If the display flashed, check graphics diagnostics before continuing.
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Unified Compact Stage Bottom Bar: Dimensions + Variation Phase | Preview Backdrop Switcher | Zoom Controls */}
      <div className="vm-image-controls h-10 shrink-0 border-t border-[#181E2C] bg-[#0B0E15] px-3 flex items-center justify-between gap-3 select-none">
        {/* Left: Native Dimensions + Aspect Ratio + Variation Phase */}
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            data-testid="image-dimensions-badge"
            className="text-[11px] font-mono tabular-nums text-[#CBD5E1] whitespace-nowrap"
          >
            {settings.width}×{settings.height} <span className="text-[#475569]">·</span>{' '}
            <span className="text-[#67E8F9]">{aspectLabel}</span>
          </span>

          <span className="h-3.5 w-px bg-[#1E2638] hidden lg:block" />

          <div className="hidden lg:flex items-center gap-1.5 text-[11px] text-[#8B97B4]">
            <span className="text-[10.5px] text-[#64748B]">Phase</span>
            <input
              type="range"
              aria-label="Variation Phase"
              min={0}
              max={6.283}
              step={0.05}
              disabled={!scene}
              value={settings.seedPhase}
              onChange={(e) => updateSettings({ seedPhase: Number(e.target.value) })}
              className="w-24 accent-[#06B6D4] cursor-pointer"
            />
            <span className="font-mono tabular-nums text-[10px] text-[#94A3B8] w-10">
              {settings.seedPhase.toFixed(2)}
            </span>
            <button
              type="button"
              disabled={!scene || settings.seedPhase === 0}
              onClick={() => updateSettings({ seedPhase: 0 })}
              className="p-1 rounded hover:bg-[#171E2E] text-[#64748B] hover:text-white cursor-pointer disabled:opacity-35"
              title="Reset variation phase"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Center: Preview-Only Backdrop Switcher (Alpha modes OR Screen Test for Pure Black overlays) */}
        <div className="flex items-center gap-1.5 shrink-0">
          {settings.backgroundMode === 'transparent' && !opaque && (
            <div
              role="group"
              aria-label="Preview Backdrop"
              className="inline-flex items-center gap-0.5 p-0.5 rounded-md bg-[#07090E] border border-[#1E2536]"
            >
              {(
                [
                  { id: 'dark', label: 'Dark' },
                  { id: 'light', label: 'Light' },
                  { id: 'sample', label: 'Sample' },
                ] as Array<{ id: TransparentBackdropMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTransparentBackdrop(opt.id)}
                  title={`Preview transparent artboard over ${opt.label} backdrop (preview only)`}
                  className={`h-6 px-2 rounded text-[10.5px] font-medium transition-colors cursor-pointer ${
                    transparentBackdrop === opt.id
                      ? 'bg-[#162834] text-[#67E8F9]'
                      : 'text-[#8B97B4] hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {settings.backgroundMode === 'black' && (
            <button
              type="button"
              onClick={() => setScreenTest((v) => !v)}
              aria-pressed={screenTest}
              title="Preview pure-black overlay composited with Screen blend over a sample backdrop (preview only, export remains pure black)"
              className={`h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                screenTest
                  ? 'bg-[#1E1B4B] border-[#818CF8]/70 text-[#E0E7FF]'
                  : 'bg-[#0E121B] border-[#1F2636] text-[#94A3B8] hover:text-white hover:border-[#334155]'
              }`}
            >
              <Sparkles className="w-3 h-3 text-[#A5B4FC]" />
              <span>Screen Test</span>
            </button>
          )}
        </div>

        {/* Right: Capture + Shots + Fit / 100% / Zoom Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <div className="inline-flex items-center gap-1 pr-2 mr-1 border-r border-[#1E2638]">
            {scene && viewMode === 'live' && (
              <>
                <button
                  type="button"
                  disabled={capturingShot}
                  onClick={() => void handleCopyPreviewShot()}
                  title="Copy live image preview PNG to clipboard for AI review"
                  className="h-6 px-2 rounded border border-[#1F2636] bg-[#0E121B] hover:border-[#22D3EE]/50 text-[11px] font-medium text-[#CBD5E1] hover:text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40"
                >
                  <Camera className="w-3 h-3 text-[#22D3EE]" />
                  <span>Copy preview</span>
                </button>
                <button
                  type="button"
                  disabled={capturingShot}
                  onClick={() => void handleSavePreviewShot()}
                  title="Save preview shot directly to Unified Review Folder (Max 10)"
                  className="h-6 px-2 rounded border border-[#1F2636] bg-[#0E121B] hover:border-[#34D399]/50 text-[11px] font-medium text-[#CBD5E1] hover:text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40"
                >
                  <Images className="w-3 h-3 text-[#34D399]" />
                  <span>Save shot</span>
                </button>
              </>
            )}
            <ShotsFolder />
          </div>
          <button
            type="button"
            disabled={!scene}
            onClick={handleZoomOut}
            aria-label="Zoom out"
            title="Zoom out"
            className="h-6 w-6 rounded border border-[#1F2636] bg-[#0E121B] hover:border-[#334155] text-[#94A3B8] hover:text-white inline-flex items-center justify-center cursor-pointer disabled:opacity-40"
          >
            <Minus className="w-3 h-3" />
          </button>
          <span className="w-11 text-center font-mono tabular-nums text-[11px] text-[#CBD5E1]">
            {zoomPercent}%
          </span>
          <button
            type="button"
            disabled={!scene}
            onClick={handleZoomIn}
            aria-label="Zoom in"
            title="Zoom in"
            className="h-6 w-6 rounded border border-[#1F2636] bg-[#0E121B] hover:border-[#334155] text-[#94A3B8] hover:text-white inline-flex items-center justify-center cursor-pointer disabled:opacity-40"
          >
            <Plus className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={!scene}
            onClick={resetView}
            title="Fit Artboard to Viewport"
            className={`h-6 px-2 rounded border text-[10.5px] font-medium inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-40 ${
              zoom === 1 && pan.x === 0 && pan.y === 0
                ? 'bg-[#162834] border-[#22D3EE]/50 text-[#67E8F9]'
                : 'bg-[#0E121B] border-[#1F2636] text-[#94A3B8] hover:text-white'
            }`}
          >
            <Maximize2 className="w-2.5 h-2.5" />
            <span>Fit</span>
          </button>
          <button
            type="button"
            disabled={!scene}
            onClick={handleZoom100}
            title="Zoom to 100% preview pixel scale"
            className={`h-6 px-2 rounded border text-[10.5px] font-mono transition-colors cursor-pointer disabled:opacity-40 ${
              Math.abs(zoom - nativeScale) < 0.03 && zoom !== 1
                ? 'bg-[#162834] border-[#22D3EE]/50 text-[#67E8F9]'
                : 'bg-[#0E121B] border-[#1F2636] text-[#94A3B8] hover:text-white'
            }`}
          >
            100%
          </button>
        </div>
      </div>
    </div>
  );
};
