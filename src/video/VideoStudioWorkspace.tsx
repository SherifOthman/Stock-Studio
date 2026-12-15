import { FocusButton } from '../components/ui/FocusButton';
import { backgroundOptions } from '../utils/stageCaptureAndBgLock';
import { InspectorPanel } from '../components/ui/InspectorPanel';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clapperboard,
  Film,
  FolderOpen,
  Grid2x2,
  Images,
  Loader2,
  Lock,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
  XCircle,
  RefreshCw,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import {
  copyCanvasPngWithFallback,
  detectLockedBackgroundMode,
  sanitizeShotSlug,
  saveCanvasToReviewFolder,
} from '../utils/stageCaptureAndBgLock';
import { openUnifiedReviewFolder } from '../utils/unifiedBackup';
import {
  getResolutionDimensions,
  type VideoAspectRatio,
  type VideoBackgroundMode,
  type VideoFps,
  type VideoLoopMode,
  type VideoPreviewViewMode,
} from './types';
import { useVideoStudioStore } from './useVideoStudioStore';
import { useWorkspaceStore } from './useWorkspaceStore';
import { VideoCatalogModal } from './VideoCatalogModal';
import { VideoExportDialog } from './VideoExportDialog';
import { VideoLiveStage, type VideoTransparentBackdrop } from './VideoLiveStage';
import { VideoStudioHeader } from './VideoStudioHeader';
import { VideoTabsBar } from './VideoTabsBar';

function formatEtaCompact(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  return `~${m}m ${s % 60}s left`;
}

function formatTimecode(frame: number, fps: number): string {
  const sec = frame / Math.max(1, fps);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

function formatTimeAgo(ts: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  return `${min}m ago`;
}

const BACKGROUND_GRID_OPTIONS: Array<{
  id: VideoBackgroundMode;
  label: string;
  swatchStyle: React.CSSProperties;
}> = [
  {
    id: 'studio',
    label: 'Studio',
    swatchStyle: { background: 'linear-gradient(135deg, #1E3A8A, #0B1120)' },
  },
  {
    id: 'black',
    label: 'Black',
    swatchStyle: { background: '#000000' },
  },
  {
    id: 'greenscreen',
    label: 'Green',
    swatchStyle: { background: '#00FF00' },
  },
  {
    id: 'transparent',
    label: 'Alpha',
    swatchStyle: {
      backgroundImage:
        'linear-gradient(45deg, #475569 25%, transparent 25%), linear-gradient(-45deg, #475569 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #475569 75%), linear-gradient(-45deg, transparent 75%, #475569 75%)',
      backgroundSize: '8px 8px',
      backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0px',
      backgroundColor: '#1E293B',
    },
  },
];

export const VideoStudioWorkspace: React.FC = () => {
  const activateBridge = useVideoStudioStore((s) => s.activateBridge);
  const releaseRuntimeResources = useVideoStudioStore((s) => s.releaseRuntimeResources);
  const scene = useVideoStudioStore((s) => s.scene);
  const settings = useVideoStudioStore((s) => s.settings);
  const renderJob = useVideoStudioStore((s) => s.renderJob);
  const artifacts = useVideoStudioStore((s) => s.artifacts);
  const audit = useVideoStudioStore((s) => s.audit);
  const playing = useVideoStudioStore((s) => s.playing);
  const playbackRate = useVideoStudioStore((s) => s.playbackRate);
  const currentFrame = useVideoStudioStore((s) => s.currentFrame);
  const viewMode = useVideoStudioStore((s) => s.viewMode);
  const showSafeArea = useVideoStudioStore((s) => s.showSafeArea);
  const showRightPanel = useVideoStudioStore((s) => s.showRightPanel);
  const mcpDrawerOpen = useVideoStudioStore((s) => s.mcpDrawerOpen);
  const setMcpDrawerOpen = useVideoStudioStore((s) => s.setMcpDrawerOpen);
  const toggleMcpDrawer = useVideoStudioStore((s) => s.toggleMcpDrawer);
  const catalogOpen = useVideoStudioStore((s) => s.catalogOpen);
  const exportDialogOpen = useVideoStudioStore((s) => s.exportDialogOpen);
  const mcpActivityLog = useVideoStudioStore((s) => s.mcpActivityLog);
  const activeMcpTool = useVideoStudioStore((s) => s.activeMcpTool);
  const bridgeHealth = useVideoStudioStore((s) => s.bridgeHealth);
  const bridgeStatus = useVideoStudioStore((s) => s.bridgeStatus);
  const inspectionBanner = useVideoStudioStore((s) => s.inspectionBanner);
  const exportCompleteBanner = useVideoStudioStore((s) => s.exportCompleteBanner);
  const toastNotice = useVideoStudioStore((s) => s.toastNotice);

  const updateSettings = useVideoStudioStore((s) => s.updateSettings);
  const togglePlaying = useVideoStudioStore((s) => s.togglePlaying);
  const setPlaybackRate = useVideoStudioStore((s) => s.setPlaybackRate);
  const replayPlayback = useVideoStudioStore((s) => s.replayPlayback);
  const setCurrentFrame = useVideoStudioStore((s) => s.setCurrentFrame);
  const stepFrame = useVideoStudioStore((s) => s.stepFrame);
  const stepSeconds = useVideoStudioStore((s) => s.stepSeconds);
  const setViewMode = useVideoStudioStore((s) => s.setViewMode);
  const toggleSafeArea = useVideoStudioStore((s) => s.toggleSafeArea);
  const clearMcpActivityLog = useVideoStudioStore((s) => s.clearMcpActivityLog);
  const dismissInspectionBanner = useVideoStudioStore((s) => s.dismissInspectionBanner);
  const dismissExportCompleteBanner = useVideoStudioStore((s) => s.dismissExportCompleteBanner);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);
  const pauseRender = useVideoStudioStore((s) => s.pauseRender);
  const resumeRender = useVideoStudioStore((s) => s.resumeRender);
  const cancelRender = useVideoStudioStore((s) => s.cancelRender);
  const runAudit = useVideoStudioStore((s) => s.runAudit);
  const showToast = useVideoStudioStore((s) => s.showToast);
  const videoExportSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageExportSummary = useWorkspaceStore((s) => s.imageExportSummary);
  const isAnyExportRendering = Boolean(
    (videoExportSummary && !videoExportSummary.paused) ||
      (imageExportSummary && !imageExportSummary.paused)
  );
  const bgLock = useMemo(
    () => detectLockedBackgroundMode(scene?.code),
    [scene?.code]
  );

  const [alphaKey, setAlphaKey] = useState('');
  const previewKey = scene ? [scene.sceneId, scene.updatedAt, settings.aspectRatio].join('/') : '';
  const [transparentBackdrop, setTransparentBackdrop] = useState<VideoTransparentBackdrop>('dark');
  const [refreshPreview, setRefreshPreview] = useState(0);
  const [screenTest, setScreenTest] = useState(false);
  const [auditExpanded, setAuditExpanded] = useState(false);
  const [timeTick, setTimeTick] = useState(() => Date.now());
  const [capturingFrame, setCapturingFrame] = useState(false);

  const handleCopyCurrentFrame = async () => {
    const canvas = document.querySelector('[data-testid="video-live-canvas"]') as HTMLCanvasElement | null;
    if (!canvas || !scene) {
      showToast('Switch to Live stage with a loaded scene to copy a frame');
      return;
    }
    setCapturingFrame(true);
    try {
      const slug = sanitizeShotSlug(scene.title, 'video_frame');
      const res = await copyCanvasPngWithFallback(canvas, `video_${slug}_f${currentFrame}.png`);
      showToast(
        res.status === 'clipboard'
          ? `Copied frame F${currentFrame} PNG to clipboard`
          : 'Saved frame shot to Review Folder'
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Frame copy failed');
    } finally {
      setCapturingFrame(false);
    }
  };

  const handleSaveFrameShot = async () => {
    const canvas = document.querySelector('[data-testid="video-live-canvas"]') as HTMLCanvasElement | null;
    if (!canvas || !scene) {
      showToast('Switch to Live stage with a loaded scene to save a shot');
      return;
    }
    setCapturingFrame(true);
    try {
      const slug = sanitizeShotSlug(scene.title, 'video_shot');
      const res = await saveCanvasToReviewFolder(canvas, `video_${slug}_f${currentFrame}.png`);
      showToast(res.saved ? `Saved shot to Review Folder (${res.filename})` : 'Shot capture failed');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Shot save failed');
    } finally {
      setCapturingFrame(false);
    }
  };

  useEffect(() => {
    activateBridge();
    return () => {
      releaseRuntimeResources();
    };
  }, [activateBridge, releaseRuntimeResources]);

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden && document.title.startsWith('✓ Export Done')) {
        document.title = 'VectorMotion Studio';
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (!mcpDrawerOpen || mcpActivityLog.length === 0) return;
    const timer = window.setInterval(() => setTimeTick(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [mcpDrawerOpen, mcpActivityLog.length]);

  useEffect(() => {
    if (!mcpDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMcpDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mcpDrawerOpen, setMcpDrawerOpen]);

  const totalFrames = Math.max(1, Math.round(settings.durationSec * settings.fps));
  const dims = getResolutionDimensions(settings.resolution, settings.aspectRatio ?? '16:9');
  const isRendering = renderJob.status === 'drafting' || renderJob.status === 'rendering';
  const renderPercent =
    renderJob.totalFrames > 0
      ? Math.min(100, Math.round((renderJob.frame / renderJob.totalFrames) * 100))
      : 0;

  // Deterministic live playback clock paced to exact FPS * playbackRate (stopped when exporting to free GPU)
  useEffect(() => {
    if (!playing || viewMode !== 'live' || !scene || isAnyExportRendering) return;
    let rafId = 0;
    let lastTick = performance.now();
    const frameIntervalMs = 1000 / Math.max(1, settings.fps);

    const scheduleFrame = (cb: (ts: number) => void): number =>
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(cb)
        : window.setTimeout(() => cb(performance.now()), Math.max(16, Math.round(frameIntervalMs)));
    const cancelScheduledFrame = (id: number) => {
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      } else {
        window.clearTimeout(id);
      }
    };

    const tick = (now: number) => {
      const rate = useVideoStudioStore.getState().playbackRate;
      const effectiveIntervalMs = frameIntervalMs / Math.max(0.25, rate);
      const dt = now - lastTick;
      if (dt >= effectiveIntervalMs) {
        const steps = Math.max(1, Math.floor(dt / effectiveIntervalMs));
        lastTick = now - (dt % effectiveIntervalMs);
        const state = useVideoStudioStore.getState();
        const total = Math.max(1, Math.round(state.settings.durationSec * state.settings.fps));
        const nextFrame = state.currentFrame + steps;
        if (nextFrame >= total) {
          if (state.settings.loopMode === 'seamless') {
            state.setCurrentFrame(nextFrame % total);
          } else {
            state.setCurrentFrame(total - 1);
            state.setPlaying(false);
            return;
          }
        } else {
          state.setCurrentFrame(nextFrame);
        }
      }
      rafId = scheduleFrame(tick);
    };

    rafId = scheduleFrame(tick);
    return () => cancelScheduledFrame(rafId);
  }, [playing, playbackRate, scene, settings.fps, viewMode, isAnyExportRendering]);

  // Transport keyboard shortcuts: Space = Play/Pause, R = Replay, Left/Right = Frame, Shift+Left/Right = 1s
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || catalogOpen || exportDialogOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.closest('[role="dialog"], [role="separator"]') ||
          (e.code === 'Space' && target.closest('button, [role="tab"]')) ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const hasDraft = Boolean(artifacts.draftMp4Url);
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!scene) return;
        e.preventDefault();
        togglePlaying();
      } else if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!scene && !(viewMode === 'draft' && hasDraft)) return;
        e.preventDefault();
        replayPlayback();
      } else if (e.key === 'ArrowLeft' && viewMode === 'live' && scene) {
        e.preventDefault();
        if (e.shiftKey) stepSeconds(-1);
        else stepFrame(-1);
      } else if (e.key === 'ArrowRight' && viewMode === 'live' && scene) {
        e.preventDefault();
        if (e.shiftKey) stepSeconds(1);
        else stepFrame(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    artifacts.draftMp4Url,
    catalogOpen,
    exportDialogOpen,
    replayPlayback,
    scene,
    stepFrame,
    stepSeconds,
    togglePlaying,
    viewMode,
  ]);

  const actMetrics = useMemo(() => {
    const dur = Math.max(2, settings.durationSec);
    const introPct =
      settings.loopMode === 'oneshot-3act' ? Math.min(75, (settings.introSec / dur) * 100) : 0;
    const outroPct =
      settings.loopMode === 'oneshot-3act'
        ? Math.min(100 - introPct, (settings.outroSec / dur) * 100)
        : 0;
    const holdPct = Math.max(0, 100 - introPct - outroPct);
    const holdSec = Math.max(0, dur - settings.introSec - settings.outroSec);
    return { introPct, holdPct, outroPct, holdSec };
  }, [settings.durationSec, settings.introSec, settings.outroSec, settings.loopMode]);

  const viewTabs: Array<{ id: VideoPreviewViewMode; label: string; icon: React.ReactNode }> = [
    { id: 'live', label: 'Live', icon: <Clapperboard className="w-3.5 h-3.5" /> },
    { id: 'draft', label: 'Draft', icon: <Film className="w-3.5 h-3.5" /> },
    { id: 'contact-sheet', label: 'Sheet', icon: <Grid2x2 className="w-3.5 h-3.5" /> },
  ];

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';

  return (
    <div
      data-testid="video-studio-workspace"
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#0B0D12] text-[#E6ECF8]"
    >
      <VideoStudioHeader />
      <VideoTabsBar />
      <VideoCatalogModal />
      <VideoExportDialog />

      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* Main Stage + Scrubber Transport */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative bg-[#080A0F]">
          {/* Stage Top Bar */}
          <div className="vm-stage-bar h-9 shrink-0 px-4 border-b border-[#181E2B] bg-[#0C0F16] flex items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Video Stage View Mode"
              className="inline-flex items-center gap-0.5 p-0.5 rounded bg-[#07090E] border border-[#1E2536] shrink-0"
            >
              {viewTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={viewMode === tab.id}
                  onClick={() => setViewMode(tab.id)}
                  className={`h-6 px-2.5 rounded text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    viewMode === tab.id
                      ? 'bg-[#1A2336] text-white'
                      : 'text-[#8B97B4] hover:text-[#E6ECF8]'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.id === 'draft' && artifacts.draftMp4Url && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#34D399]" />
                  )}
                  {tab.id === 'contact-sheet' && artifacts.contactSheetUrl && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#38BDF8]" />
                  )}
                </button>
              ))}
            </div>

            <div className="vm-stage-meta hidden sm:flex items-center gap-2 min-w-0 truncate text-[11px] text-[#8B97B4]">
              <span title={scene?.title.replace(/_+/g, ' ')} className="font-medium text-[#E6ECF8] truncate max-w-[220px]">
                {scene ? scene.title.replace(/_+/g, ' ') : 'No Scene Loaded'}
              </span>
              <span aria-hidden="true" className="text-[#475569]">·</span>
              <span className="font-mono tabular-nums text-[#94A3B8] whitespace-nowrap">
                {scene ? (scene.engine === '3d-webgl' ? '3D' : '2D') : '—'} · {dims.width}×{dims.height} ·{' '}
                {settings.fps}fps · {settings.loopMode === 'seamless' ? 'Loop' : '3-Act'}
              </span>
            </div>

            <div className="flex items-center gap-1">
              {scene && viewMode === 'live' && (
                <button type="button" title="Refresh preview at current frame" aria-label="Refresh preview"
                  onClick={() => setRefreshPreview(value => value + 1)}
                  className="vm-control"><RefreshCw size={14} /></button>
              )}
            <button
              type="button"
              onClick={toggleSafeArea}
              aria-pressed={showSafeArea}
              className={`h-6 px-2 rounded border text-[11px] font-medium transition-colors cursor-pointer shrink-0 ${
                showSafeArea
                  ? 'bg-[#16233A] border-[#3B82F6]/60 text-[#93C5FD]'
                  : 'bg-[#0E121B] border-[#1F2636] text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              Safe Guides
            </button>
            </div>
          </div>

          {/* Centered Unobstructed 16:9 / 9:16 Isolated Artboard Stage */}
          <div className="flex-1 min-h-0 flex items-center justify-center p-5 overflow-hidden studio-canvas-bg">
            <div
              data-testid="video-artboard-frame"
              style={{ border: '1px solid rgba(255, 255, 255, 0.18)' }}
              className={`isolate relative max-h-full rounded-[4px] bg-[#06080D] shadow-[0_18px_52px_rgba(0,0,0,0.68)] overflow-hidden ${
                !scene && viewMode === 'live' ? 'w-full h-full border-none' :
                settings.aspectRatio === '9:16'
                  ? 'h-full aspect-[9/16]'
                  : 'w-full max-w-[1160px] aspect-video'
              }`}
            >
              <VideoLiveStage
                refreshPreview={refreshPreview}
                onAlpha={setAlphaKey} previewKey={previewKey}
                transparentBackdrop={transparentBackdrop}
                screenTest={screenTest}
              />
            </div>
          </div>

          {/* Bottom Timeline & Deterministic Playback Transport */}
          <div className="vm-timeline min-h-[94px] py-2 shrink-0 border-t border-[#1A2030] bg-[#0D1119] px-4 flex flex-col justify-center gap-1.5">
            <div className="vm-ruler">
              {[0, 1, 2, 3, 4].map((mark) => {
                const frame = Math.round((totalFrames - 1) * mark / 4);
                return (
                  <button key={mark} type="button" disabled={!scene}
                    aria-label={`Jump to frame ${frame}`}
                    onClick={() => setCurrentFrame(frame)}>
                    {(frame / Math.max(1, settings.fps)).toFixed(2)}s
                  </button>
                );
              })}
            </div>
            <div className="relative flex items-center gap-3">
              <div className="flex-1 relative h-5 flex items-center">
                {settings.loopMode === 'oneshot-3act' && (
                  <div className="pointer-events-none absolute inset-x-0 top-0 h-1.5 rounded-full overflow-hidden flex opacity-80">
                    <div
                      style={{ width: `${actMetrics.introPct}%` }}
                      className="bg-[#38BDF8]"
                      title={`Intro (${settings.introSec.toFixed(1)}s)`}
                    />
                    <div
                      style={{ width: `${actMetrics.holdPct}%` }}
                      className="bg-[#34D399]"
                      title={`Alive Hold (${actMetrics.holdSec.toFixed(1)}s)`}
                    />
                    <div
                      style={{ width: `${actMetrics.outroPct}%` }}
                      className="bg-[#F59E0B]"
                      title={`Outro (${settings.outroSec.toFixed(1)}s)`}
                    />
                  </div>
                )}
                <input
                  type="range"
                  aria-label="Video Frame Scrubber"
                  min={0}
                  max={Math.max(0, totalFrames - 1)}
                  value={currentFrame}
                  onChange={(e) => setCurrentFrame(Number(e.target.value))}
                  className="w-full accent-[#38BDF8] h-1.5 bg-[#1B2334] rounded-lg cursor-pointer mt-2"
                />
              </div>
              <span className="font-mono tabular-nums text-[11px] text-[#CBD5E1] w-[134px] text-right shrink-0">
                {formatTimecode(currentFrame, settings.fps)} / {settings.durationSec.toFixed(1)}s
              </span>
            </div>

            <div className="flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-1">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepSeconds(-1)}
                  disabled={!scene}
                  aria-label="Back 1 Second"
                  title="Back 1s (Shift + Left)"
                  className="px-1.5"
                >
                  <ChevronsLeft className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepFrame(-1)}
                  disabled={!scene}
                  aria-label="Previous Frame"
                  title="Previous Frame (Left)"
                  className="px-1.5"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="default"
                  size="xs"
                  onClick={togglePlaying}
                  disabled={!scene}
                  aria-label={playing ? 'Pause Preview' : 'Play Preview'}
                  title={playing ? 'Pause (Space or click video)' : 'Play (Space or click video)'}
                  className="px-2.5"
                >
                  {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  <span>{playing ? 'Pause' : 'Play'}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={replayPlayback}
                  disabled={!scene && !(viewMode === 'draft' && artifacts.draftMp4Url)}
                  aria-label="Replay Video"
                  title="Replay from start (R)"
                  className="px-2"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Replay</span>
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepFrame(1)}
                  disabled={!scene}
                  aria-label="Next Frame"
                  title="Next Frame (Right)"
                  className="px-1.5"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepSeconds(1)}
                  disabled={!scene}
                  aria-label="Forward 1 Second"
                  title="Forward 1s (Shift + Right)"
                  className="px-1.5"
                >
                  <ChevronsRight className="w-3.5 h-3.5" />
                </Button>
                <button
                  type="button"
                  onClick={() =>
                    setPlaybackRate(playbackRate === 1 ? 2 : playbackRate === 2 ? 0.5 : 1)
                  }
                  title="Cycle Preview Speed (0.5x / 1x / 2x)"
                  className="ml-1 h-6 px-1.5 rounded bg-[#0B0E14] border border-[#20283A] text-[10px] font-mono text-[#93C5FD] hover:text-white cursor-pointer"
                >
                  {playbackRate}×
                </button>
                <span className="ml-2 font-mono tabular-nums text-[#8B97B4]">
                  F{currentFrame} / {totalFrames - 1}
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <FocusButton />
                {settings.backgroundMode === 'transparent' && previewKey && alphaKey === previewKey && (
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
                      ] as Array<{ id: VideoTransparentBackdrop; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setTransparentBackdrop(opt.id)}
                        title={`Preview transparent stage over ${opt.label} backdrop (preview only)`}
                        className={`h-5 px-2 rounded text-[10px] font-medium transition-colors cursor-pointer ${
                          transparentBackdrop === opt.id
                            ? 'bg-[#16253C] text-[#7DD3FC]'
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
                    title="Preview pure-black overlay composited with Screen blend over a sample backdrop (preview only)"
                    className={`h-6 px-2 rounded-md border text-[10.5px] font-medium inline-flex items-center gap-1 transition-colors cursor-pointer ${
                      screenTest
                        ? 'bg-[#1E1B4B] border-[#818CF8]/70 text-[#E0E7FF]'
                        : 'bg-[#0B0E14] border-[#1F2636] text-[#94A3B8] hover:text-white hover:border-[#334155]'
                    }`}
                  >
                    <Sparkles className="w-3 h-3 text-[#A5B4FC]" />
                    <span>Screen Test</span>
                  </button>
                )}

                {viewMode === 'live' && scene && (
                  <div className="inline-flex items-center gap-1">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={capturingFrame}
                      onClick={() => void handleCopyCurrentFrame()}
                      title={`Copy frame F${currentFrame} PNG to clipboard for AI review`}
                      className="h-6 px-2 gap-1"
                    >
                      <Camera className="w-3 h-3 text-[#38BDF8]" />
                      <span className="hidden xl:inline">Copy Frame</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={capturingFrame}
                      onClick={() => void handleSaveFrameShot()}
                      title="Save current frame directly into Unified Review Folder (Max 10)"
                      className="h-6 px-2 gap-1"
                    >
                      <Images className="w-3 h-3 text-[#34D399]" />
                      <span className="hidden xl:inline">Save Shot</span>
                    </Button>
                  </div>
                )}

                {settings.loopMode === 'oneshot-3act' && (
                  <span className="hidden lg:inline font-mono tabular-nums text-[#7D8CA8]">
                    Intro {settings.introSec.toFixed(1)}s · Hold {actMetrics.holdSec.toFixed(1)}s ·
                    Outro {settings.outroSec.toFixed(1)}s
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Export Complete Floating Banner (with 1-click Open Exports Folder) */}
          {exportCompleteBanner && (
            <div
              role="status"
              aria-live="polite"
              className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[150] flex items-center gap-3 px-3.5 py-2 rounded-lg bg-[#0D1E18]/96 border border-[#34D399]/70 shadow-[0_14px_40px_rgba(0,0,0,0.75)] text-xs text-[#ECFDF5]"
            >
              <CheckCircle2 className="w-4 h-4 text-[#34D399] shrink-0" />
              <div className="min-w-0 max-w-[260px]">
                <div className="font-semibold truncate">
                  Export Done: {exportCompleteBanner.title.replace(/[_]+/g, ' ')}
                </div>
                {typeof exportCompleteBanner.elapsedSec === 'number' &&
                  exportCompleteBanner.elapsedSec > 0 && (
                    <div className="text-[10px] font-mono text-[#A7F3D0]">
                      Finished in {Math.round(exportCompleteBanner.elapsedSec)}s
                    </div>
                  )}
              </div>
              <button
                type="button"
                onClick={() => {
                  void openOutputFolder('exports');
                  dismissExportCompleteBanner();
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#10B981] hover:bg-[#059669] text-white font-medium text-[11px] transition-colors cursor-pointer whitespace-nowrap"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Open Exports
              </button>
              <button
                type="button"
                onClick={dismissExportCompleteBanner}
                aria-label="Dismiss export complete banner"
                className="p-0.5 rounded text-[#A7F3D0] hover:text-white hover:bg-[#134E3A] transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Exact SVG-Style Floating Inspection Shots Banner */}
          {inspectionBanner && !exportCompleteBanner && (
            <div
              role="status"
              aria-live="polite"
              className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[125] flex items-center gap-3 px-3.5 py-2 rounded-lg bg-[#11151C]/96 border border-[#3B82F6]/60 shadow-[0_14px_40px_rgba(0,0,0,0.72)] text-xs text-[#F8FAFC]"
            >
              <Images className="w-4 h-4 text-[#60A5FA] shrink-0" />
              <span className="font-medium whitespace-nowrap">
                AI prepared {inspectionBanner.count} inspection file
                {inspectionBanner.count === 1 ? '' : 's'}
              </span>
              <button
                type="button"
                onClick={() => void openUnifiedReviewFolder()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#2563EB] hover:bg-[#3B82F6] text-white font-medium text-[11px] transition-colors cursor-pointer whitespace-nowrap"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Open Folder
              </button>
              <button
                type="button"
                onClick={dismissInspectionBanner}
                aria-label="Dismiss inspection banner"
                className="p-0.5 rounded text-[#94A3B8] hover:text-white hover:bg-[#1E293B] transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {toastNotice && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none fixed bottom-6 left-1/2 -translate-x-1/2 z-[160] px-3.5 py-1.5 rounded-md bg-[#11151C]/95 border border-[#38BDF8]/55 shadow-[0_12px_36px_rgba(0,0,0,0.68)] text-xs font-medium text-[#F8FAFC] whitespace-nowrap"
            >
              {toastNotice}
            </div>
          )}
        </div>

        {/* Decluttered Right Inspector: Stage always primary, collapsible 1-line Audit, MCP in secondary drawer */}
        {showRightPanel && (
          <InspectorPanel label="Video Studio Inspector">
            <div className="h-9 shrink-0 px-3 border-b border-[#1D2333] bg-[#0C0F16] flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#E2E8F0]">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#38BDF8]" />
                <span>Stage</span>
              </div>

              <button
                type="button"
                onClick={toggleMcpDrawer}
                title="Open Video MCP Activity Drawer"
                aria-expanded={mcpDrawerOpen}
                className={`h-6 px-2 rounded border text-[10.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  mcpDrawerOpen
                    ? 'bg-[#12253D] border-[#38BDF8]/60 text-[#7DD3FC]'
                    : 'bg-[#0B0E14] border-[#1E2638] text-[#8B97B4] hover:text-white hover:border-[#2E3A54]'
                }`}
              >
                {activeMcpTool ? (
                  <Loader2 className="w-3 h-3 text-[#38BDF8] animate-spin" />
                ) : (
                  <Activity className="w-3 h-3" />
                )}
                <span>MCP</span>
                {mcpActivityLog.length > 0 && (
                  <span className="font-mono text-[9.5px] text-[#7DD3FC]">
                    {mcpActivityLog.length}
                  </span>
                )}
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3.5 space-y-3.5">
                <div>
                  <label className="flex items-center justify-between text-[10.5px] text-[#8B97B4] mb-1.5">
                    <span>Background Mode</span>
                    {bgLock.lockedMode && (
                      <span
                        title={bgLock.reason ?? undefined}
                        className="inline-flex items-center gap-1 text-[10px] text-[#FBBF24]"
                      >
                        <Lock className="w-2.5 h-2.5" />
                        <span>Locked</span>
                      </span>
                    )}
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {backgroundOptions(BACKGROUND_GRID_OPTIONS, scene?.code, bgLock.lockedMode).map((bg) => {
                      const active = settings.backgroundMode === bg.id;
                      const lockedOut = Boolean(bgLock.lockedMode && bgLock.lockedMode !== bg.id);
                      return (
                        <button
                          key={bg.id}
                          type="button"
                          disabled={lockedOut}
                          title={lockedOut ? bgLock.reason ?? 'Locked by scene compositing mode' : bg.label}
                          onClick={() => updateSettings({ backgroundMode: bg.id })}
                          className={`h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors ${
                            lockedOut
                              ? 'bg-[#090C11] border-[#171C28] text-[#475569] opacity-45 cursor-not-allowed'
                              : active
                                ? 'bg-[#162238] border-[#38BDF8]/70 text-white cursor-pointer'
                                : 'bg-[#0B0E14] border-[#1F2636] text-[#94A3B8] hover:border-[#2E3A54] hover:text-[#E6ECF8] cursor-pointer'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            style={bg.swatchStyle}
                            className="w-3 h-3 rounded-xs border border-white/20 shrink-0"
                          />
                          <span>{bg.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  {bgLock.reason && (
                    <p className="mt-1 text-[10px] text-[#94A3B8] leading-snug">{bgLock.reason}</p>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10.5px] text-[#8B97B4] mb-1">Preview FPS</label>
                    <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                      {([30, 60] as VideoFps[]).map((fps) => (
                        <button
                          key={fps}
                          type="button"
                          onClick={() => updateSettings({ fps })}
                          className={`h-6 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                            settings.fps === fps
                              ? 'bg-[#1E293B] text-white'
                              : 'text-[#8B97B4] hover:text-white'
                          }`}
                        >
                          {fps}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[10.5px] text-[#8B97B4] mb-1">Aspect Ratio</label>
                    <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                      {(['16:9', '9:16'] as VideoAspectRatio[]).map((ratio) => (
                        <button
                          key={ratio}
                          type="button"
                          onClick={() => updateSettings({ aspectRatio: ratio })}
                          className={`h-6 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                            (settings.aspectRatio ?? '16:9') === ratio
                              ? 'bg-[#1E293B] text-white'
                              : 'text-[#8B97B4] hover:text-white'
                          }`}
                        >
                          {ratio}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between text-[10.5px] mb-1">
                    <span className="text-[#8B97B4]">Duration</span>
                    <span className="font-mono tabular-nums text-[#E6ECF8]">
                      {settings.durationSec.toFixed(0)}s
                    </span>
                  </div>
                  <input
                    type="range"
                    aria-label="Duration Seconds"
                    min={5}
                    max={20}
                    step={1}
                    value={settings.durationSec}
                    onChange={(e) => updateSettings({ durationSec: Number(e.target.value) })}
                    className="w-full accent-[#38BDF8] h-1.5 bg-[#1B2334] rounded-lg cursor-pointer"
                  />
                </div>

                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1">Timing Mode</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                    {(
                      [
                        { id: 'seamless', label: 'Seamless' },
                        { id: 'oneshot-3act', label: '3-Act' },
                      ] as Array<{ id: VideoLoopMode; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => updateSettings({ loopMode: opt.id })}
                        className={`h-6 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                          settings.loopMode === opt.id
                            ? 'bg-[#1E293B] text-white'
                            : 'text-[#8B97B4] hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {settings.loopMode === 'oneshot-3act' && (
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex items-center justify-between text-[10px] text-[#8B97B4] mb-0.5">
                        <span>Intro</span>
                        <span className="font-mono text-[#CBD5E1]">{settings.introSec.toFixed(1)}s</span>
                      </div>
                      <input
                        type="range"
                        aria-label="Intro Seconds"
                        min={0}
                        max={Math.max(1, Math.floor(settings.durationSec * 0.7))}
                        step={0.2}
                        value={settings.introSec}
                        onChange={(e) => updateSettings({ introSec: Number(e.target.value) })}
                        className="w-full accent-[#38BDF8] h-1 bg-[#1B2334] rounded cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between text-[10px] text-[#8B97B4] mb-0.5">
                        <span>Outro</span>
                        <span className="font-mono text-[#CBD5E1]">{settings.outroSec.toFixed(1)}s</span>
                      </div>
                      <input
                        type="range"
                        aria-label="Outro Seconds"
                        min={0}
                        max={Math.max(0, Math.floor(settings.durationSec * 0.4))}
                        step={0.2}
                        value={settings.outroSec}
                        onChange={(e) => updateSettings({ outroSec: Number(e.target.value) })}
                        className="w-full accent-[#F59E0B] h-1 bg-[#1B2334] rounded cursor-pointer"
                      />
                    </div>
                  </div>
                )}

                {isRendering && (
                  <div className="p-2.5 rounded bg-[#0B0E14] border border-[#24324A] space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="inline-flex items-center gap-1.5 text-[#E6ECF8] font-medium">
                        {renderJob.paused ? (
                          <Pause className="w-3.5 h-3.5 text-[#FBBF24]" />
                        ) : (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#38BDF8]" />
                        )}
                        <span>
                          {renderJob.paused
                            ? 'Paused'
                            : renderJob.tier === 'draft'
                              ? 'Drafting...'
                              : 'Exporting...'}
                        </span>
                      </span>
                      <span className="font-mono tabular-nums text-[#7DD3FC]">{renderPercent}%</span>
                    </div>
                    <div className="w-full h-1.5 bg-[#1B2334] rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-200 ${
                          renderJob.paused ? 'bg-[#FBBF24]' : 'bg-[#38BDF8]'
                        }`}
                        style={{ width: `${renderPercent}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-[#7D8CA8]">
                      <span>
                        F{renderJob.frame} / {renderJob.totalFrames}
                        {!renderJob.paused && renderJob.etaSec !== null
                          ? ` · ${formatEtaCompact(renderJob.etaSec)}`
                          : ''}
                      </span>
                      <div className="flex items-center gap-2">
                        {renderJob.tier === 'final' && (
                          <button
                            type="button"
                            onClick={() =>
                              void (renderJob.paused ? resumeRender() : pauseRender())
                            }
                            className="text-[#7DD3FC] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                          >
                            {renderJob.paused ? (
                              <>
                                <Play className="w-2.5 h-2.5" />
                                <span>Resume</span>
                              </>
                            ) : (
                              <>
                                <Pause className="w-2.5 h-2.5" />
                                <span>Pause</span>
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            void cancelRender(
                              renderJob.jobId ? { jobId: renderJob.jobId } : undefined
                            )
                          }
                          className="text-[#FCA5A5] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Square className="w-2.5 h-2.5" />
                          <span>Cancel</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Compact 1-Line Expandable Commercial Audit */}
                <div className="pt-2.5 border-t border-[#1D2434]">
                  {(() => {
                    const checks = audit.checks ?? [];
                    const passCount = checks.filter((c) => c.status === 'pass').length;
                    const issueCount = checks.filter(
                      (c) => c.status === 'fail' || c.status === 'warn'
                    ).length;
                    const headline =
                      audit.status === 'pass'
                        ? checks.length > 0
                          ? `PASS ${passCount}/${checks.length}`
                          : 'PASS'
                        : audit.status === 'fail'
                          ? issueCount > 0
                            ? `FAIL · ${issueCount} issue${issueCount === 1 ? '' : 's'}`
                            : 'FAIL'
                          : audit.status === 'warn'
                            ? issueCount > 0
                              ? `WARN · ${issueCount} note${issueCount === 1 ? '' : 's'}`
                              : 'WARN'
                            : 'Pending';

                    return (
                      <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] overflow-hidden">
                        <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
                          <button
                            type="button"
                            onClick={() => setAuditExpanded((v) => !v)}
                            aria-expanded={auditExpanded}
                            className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer group"
                          >
                            {auditExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5 text-[#64748B] group-hover:text-white shrink-0" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-[#64748B] group-hover:text-white shrink-0" />
                            )}
                            {audit.status === 'pass' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399] shrink-0" />
                            ) : audit.status === 'fail' ? (
                              <XCircle className="w-3.5 h-3.5 text-[#F87171] shrink-0" />
                            ) : audit.status === 'warn' ? (
                              <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24] shrink-0" />
                            ) : (
                              <ShieldCheck className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
                            )}
                            <span className="text-[10.5px] font-medium text-[#94A3B8] shrink-0">
                              Audit
                            </span>
                            <span
                              className={`text-[10.5px] font-mono font-semibold truncate ${
                                audit.status === 'pass'
                                  ? 'text-[#34D399]'
                                  : audit.status === 'fail'
                                    ? 'text-[#FCA5A5]'
                                    : audit.status === 'warn'
                                      ? 'text-[#FCD34D]'
                                      : 'text-[#64748B]'
                              }`}
                            >
                              {headline}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={!scene || isRendering}
                            onClick={() => void runAudit()}
                            className="px-1.5 py-0.5 rounded text-[10px] font-medium text-[#7DD3FC] hover:bg-[#13253D] cursor-pointer disabled:opacity-40 shrink-0"
                          >
                            Run
                          </button>
                        </div>

                        {auditExpanded && (
                          <div className="px-2.5 pb-2.5 pt-1.5 border-t border-[#182032] space-y-2">
                            <p className="text-[10.5px] text-[#94A3B8] leading-snug">
                              {audit.summary}
                            </p>
                            {checks.length > 0 && (
                              <div className="pt-1 border-t border-[#161D2C] space-y-1">
                                {checks.map((chk) => (
                                  <div
                                    key={chk.id}
                                    className="flex items-center justify-between gap-2 text-[10px]"
                                  >
                                    <span className="text-[#CBD5E1] truncate" title={chk.detail}>
                                      {chk.label}
                                    </span>
                                    <span
                                      className={`font-mono uppercase shrink-0 ${
                                        chk.status === 'pass'
                                          ? 'text-[#34D399]'
                                          : chk.status === 'fail'
                                            ? 'text-[#F87171]'
                                            : chk.status === 'warn'
                                              ? 'text-[#FBBF24]'
                                              : 'text-[#64748B]'
                                      }`}
                                    >
                                      {chk.status}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
            </div>
          </InspectorPanel>
        )}

        {/* Secondary Video MCP Activity Drawer (Opens on demand only; never auto-opens) */}
        {mcpDrawerOpen && (
          <div
            role="dialog"
            aria-label="Video MCP Activity Drawer"
            className="absolute top-0 right-0 bottom-0 z-40 w-[320px] max-w-[90vw] bg-[#0F141E] border-l border-[#233049] shadow-[-16px_0_48px_rgba(0,0,0,0.72)] flex flex-col overflow-hidden"
          >
            <div className="h-9 px-3 border-b border-[#1D2538] bg-[#0B0F17] flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                {activeMcpTool ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 text-[#38BDF8] animate-spin shrink-0" />
                    <span className="text-[11.5px] font-semibold text-[#BAE6FD] truncate">
                      AI: {activeMcpTool}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        isWsConnected ? 'bg-[#34D399]' : 'bg-[#64748B]'
                      }`}
                    />
                    <span className="text-[11.5px] font-semibold text-[#F1F5F9] truncate">
                      {isWsConnected
                        ? `Video MCP (${mcpActivityLog.length})`
                        : 'Video MCP · Offline'}
                    </span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {mcpActivityLog.length > 0 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={clearMcpActivityLog}
                    className="h-6 px-2 text-[10px]"
                  >
                    Clear
                  </Button>
                )}
                <button
                  type="button"
                  onClick={() => setMcpDrawerOpen(false)}
                  aria-label="Close MCP Drawer"
                  className="p-1 rounded text-[#8B97B4] hover:text-white hover:bg-[#1B2438] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-[#1A202E]">
              {mcpActivityLog.length === 0 ? (
                <div className="py-12 px-5 text-center flex flex-col items-center gap-2">
                  <Activity className="w-6 h-6 text-[#3E4A66]" />
                  <div className="text-xs font-medium text-[#CBD5E1]">No MCP activity yet</div>
                  <p className="text-[11px] text-[#6F7C9B]">
                    Live AI tool calls to <span className="font-mono">vectormotion-video</span>{' '}
                    will stream here automatically.
                  </p>
                </div>
              ) : (
                mcpActivityLog.map((entry) => (
                  <div key={entry.id} className="px-3 py-2 hover:bg-[#141925] transition-colors">
                    <div className="flex items-start gap-2">
                      <span
                        className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${
                          entry.status === 'running'
                            ? 'bg-[#38BDF8] animate-pulse'
                            : entry.status === 'ok'
                              ? 'bg-[#34D399]'
                              : 'bg-[#F87171]'
                        }`}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-[11px] text-[#E6ECF8] font-medium truncate">
                          {entry.tool}
                        </div>
                        <div className="text-[10.5px] text-[#94A3B8] leading-snug break-words">
                          {entry.summary}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-[#6F7C9B]">
                          <span className="text-[#60A5FA]">MCP</span>
                          {typeof entry.durationMs === 'number' && (
                            <>
                              <span>·</span>
                              <span>{entry.durationMs}ms</span>
                            </>
                          )}
                          <span>·</span>
                          <span>{formatTimeAgo(entry.timestamp, timeTick)}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
