import React, { useEffect, useMemo } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Film,
  Grid2x2,
  Loader2,
  Pause,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  XCircle,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import {
  getResolutionDimensions,
  type VideoBackgroundMode,
  type VideoFps,
  type VideoLoopMode,
  type VideoPreviewViewMode,
  type VideoResolutionPreset,
} from './types';
import { useVideoStudioStore } from './useVideoStudioStore';
import { VideoCatalogModal } from './VideoCatalogModal';
import { VideoLiveStage } from './VideoLiveStage';
import { VideoStudioHeader } from './VideoStudioHeader';

function formatTimecode(frame: number, fps: number): string {
  const sec = frame / Math.max(1, fps);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

const BACKGROUND_GRID_OPTIONS: Array<{
  id: VideoBackgroundMode;
  label: string;
  swatchStyle: React.CSSProperties;
  formatLine: string;
}> = [
  {
    id: 'studio',
    label: 'Studio',
    swatchStyle: { background: 'linear-gradient(135deg, #1E3A8A, #0B1120)' },
    formatLine: 'MP4 H.264 · BT.709 (Studio Backdrop)',
  },
  {
    id: 'black',
    label: 'Black',
    swatchStyle: { background: '#000000' },
    formatLine: 'MP4 H.264 · BT.709 (#000000 Screen/Add)',
  },
  {
    id: 'greenscreen',
    label: 'Green',
    swatchStyle: { background: '#00FF00' },
    formatLine: 'MP4 H.264 · BT.709 (#00FF00 Chroma Key)',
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
    formatLine: 'MOV ProRes 4444 · 10-bit True Alpha',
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
  const currentFrame = useVideoStudioStore((s) => s.currentFrame);
  const viewMode = useVideoStudioStore((s) => s.viewMode);
  const showSafeArea = useVideoStudioStore((s) => s.showSafeArea);
  const showRightPanel = useVideoStudioStore((s) => s.showRightPanel);
  const toastNotice = useVideoStudioStore((s) => s.toastNotice);

  const updateSettings = useVideoStudioStore((s) => s.updateSettings);
  const togglePlaying = useVideoStudioStore((s) => s.togglePlaying);
  const setCurrentFrame = useVideoStudioStore((s) => s.setCurrentFrame);
  const stepFrame = useVideoStudioStore((s) => s.stepFrame);
  const setViewMode = useVideoStudioStore((s) => s.setViewMode);
  const toggleSafeArea = useVideoStudioStore((s) => s.toggleSafeArea);
  const startRender = useVideoStudioStore((s) => s.startRender);
  const cancelRender = useVideoStudioStore((s) => s.cancelRender);
  const runAudit = useVideoStudioStore((s) => s.runAudit);

  // Lazily activate isolated Video MCP bridge (port 4120) when entering Video Studio
  // and guarantee playback/WebGL resource disposal on unmount.
  useEffect(() => {
    activateBridge();
    return () => {
      releaseRuntimeResources();
    };
  }, [activateBridge, releaseRuntimeResources]);

  const totalFrames = Math.max(1, Math.round(settings.durationSec * settings.fps));
  const dims = getResolutionDimensions(settings.resolution);
  const isRendering = renderJob.status === 'drafting' || renderJob.status === 'rendering';
  const renderPercent =
    renderJob.totalFrames > 0
      ? Math.min(100, Math.round((renderJob.frame / renderJob.totalFrames) * 100))
      : 0;

  // Deterministic live playback clock (requestAnimationFrame paced to exact target FPS)
  useEffect(() => {
    if (!playing || viewMode !== 'live') return;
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
      const dt = now - lastTick;
      if (dt >= frameIntervalMs) {
        const steps = Math.max(1, Math.floor(dt / frameIntervalMs));
        lastTick = now - (dt % frameIntervalMs);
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
  }, [playing, settings.fps, viewMode]);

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

  const activeBgMeta =
    BACKGROUND_GRID_OPTIONS.find((b) => b.id === settings.backgroundMode) ??
    BACKGROUND_GRID_OPTIONS[0];

  const viewTabs: Array<{ id: VideoPreviewViewMode; label: string; icon: React.ReactNode }> = [
    { id: 'live', label: 'Live', icon: <Clapperboard className="w-3.5 h-3.5" /> },
    { id: 'draft', label: 'Draft', icon: <Film className="w-3.5 h-3.5" /> },
    { id: 'contact-sheet', label: 'Sheet', icon: <Grid2x2 className="w-3.5 h-3.5" /> },
  ];

  return (
    <div
      data-testid="video-studio-workspace"
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#0B0D12] text-[#E6ECF8]"
    >
      <VideoStudioHeader />
      <VideoCatalogModal />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Main Stage + Scrubber Transport */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative bg-[#080A0F]">
          {/* Stage Top Bar: View Switcher + ONE concise spec readout + Safe Guides */}
          <div className="h-9 shrink-0 px-4 border-b border-[#181E2B] bg-[#0C0F16] flex items-center justify-between gap-3">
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

            {/* Single concise inline spec readout (zero duplication elsewhere) */}
            <div className="hidden sm:flex items-center gap-2 min-w-0 truncate text-[11px] text-[#8B97B4]">
              <span className="font-medium text-[#E6ECF8] truncate max-w-[220px]">
                {scene ? scene.title : 'Ready for AI or Starter'}
              </span>
              <span aria-hidden="true" className="text-[#475569]">·</span>
              <span className="font-mono tabular-nums text-[#94A3B8] whitespace-nowrap">
                {scene ? (scene.engine === '3d-webgl' ? '3D' : '2D') : '—'} · {dims.width}×{dims.height} ·{' '}
                {settings.fps}fps · {settings.loopMode === 'seamless' ? 'Loop' : '3-Act'}
              </span>
            </div>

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

          {/* Centered Unobstructed 16:9 Live Preview / Draft / Contact Sheet Stage */}
          <div className="flex-1 min-h-0 flex items-center justify-center p-5 overflow-hidden">
            <div className="relative w-full max-w-[1160px] aspect-video max-h-full rounded-lg border border-[#1E2638] bg-[#06080D] shadow-[0_24px_70px_rgba(0,0,0,0.65)] overflow-hidden">
              <VideoLiveStage />
            </div>
          </div>

          {/* Bottom Timeline & Deterministic Playback Transport */}
          <div className="h-[72px] shrink-0 border-t border-[#1A2030] bg-[#0D1119] px-4 flex flex-col justify-center gap-1.5">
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
              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepFrame(-1)}
                  aria-label="Previous Frame"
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
                  className="px-2.5"
                >
                  {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  <span>{playing ? 'Pause' : 'Play'}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => stepFrame(1)}
                  aria-label="Next Frame"
                  className="px-1.5"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
                <span className="ml-2 font-mono tabular-nums text-[#8B97B4]">
                  F{currentFrame} / {totalFrames - 1}
                </span>
              </div>

              {settings.loopMode === 'oneshot-3act' && (
                <span className="font-mono tabular-nums text-[#7D8CA8]">
                  Intro {settings.introSec.toFixed(1)}s · Hold {actMetrics.holdSec.toFixed(1)}s · Outro{' '}
                  {settings.outroSec.toFixed(1)}s
                </span>
              )}
            </div>
          </div>

          {toastNotice && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none fixed bottom-24 left-1/2 -translate-x-1/2 z-[120] px-3.5 py-1.5 rounded-md bg-[#11151C]/95 border border-[#38BDF8]/55 shadow-[0_12px_36px_rgba(0,0,0,0.68)] text-xs font-medium text-[#F8FAFC] whitespace-nowrap"
            >
              {toastNotice}
            </div>
          )}
        </div>

        {/* Collapsible Right Video Control Panel (284px, Human-Useful Controls Only) */}
        {showRightPanel && (
          <aside
            aria-label="Video Output Controls"
            className="w-[284px] shrink-0 border-l border-[#1E2536] bg-[#10141C] flex flex-col overflow-y-auto select-none"
          >
            {/* Section 1: Specs & Background Mode */}
            <div className="p-3.5 border-b border-[#1A2130] space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#8B97B4]">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#38BDF8]" />
                <span>Specs</span>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1">Resolution</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                    {(['1080p', '4k'] as VideoResolutionPreset[]).map((res) => (
                      <button
                        key={res}
                        type="button"
                        onClick={() => updateSettings({ resolution: res })}
                        className={`h-6 rounded text-[11px] font-mono uppercase cursor-pointer transition-colors ${
                          settings.resolution === res
                            ? 'bg-[#1E293B] text-white'
                            : 'text-[#8B97B4] hover:text-white'
                        }`}
                      >
                        {res}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1">FPS</label>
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
                  min={2}
                  max={20}
                  step={1}
                  value={settings.durationSec}
                  onChange={(e) => updateSettings({ durationSec: Number(e.target.value) })}
                  className="w-full accent-[#38BDF8] h-1.5 bg-[#1B2334] rounded-lg cursor-pointer"
                />
              </div>

              <div>
                <label className="block text-[10.5px] text-[#8B97B4] mb-1">Timing</label>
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

              {/* Compact 2x2 Microstock Background Mode Grid + single format readout underneath */}
              <div>
                <label className="block text-[10.5px] text-[#8B97B4] mb-1.5">
                  Background Mode
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  {BACKGROUND_GRID_OPTIONS.map((bg) => {
                    const active = settings.backgroundMode === bg.id;
                    return (
                      <button
                        key={bg.id}
                        type="button"
                        onClick={() => updateSettings({ backgroundMode: bg.id })}
                        className={`h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#162238] border-[#38BDF8]/70 text-white'
                            : 'bg-[#0B0E14] border-[#1F2636] text-[#94A3B8] hover:border-[#2E3A54] hover:text-[#E6ECF8]'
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
                <div className="mt-1.5 text-[10px] font-mono text-[#7D8CA8] truncate">
                  {activeBgMeta.formatLine}
                </div>
              </div>
            </div>

            {/* Section 2: Render Actions + Live Progress / Cancel */}
            <div className="p-3.5 border-b border-[#1A2130] space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#8B97B4]">
                  <Film className="w-3.5 h-3.5 text-[#38BDF8]" />
                  <span>Render</span>
                </div>
                {renderJob.status !== 'idle' && (
                  <span
                    className={`text-[10px] font-mono uppercase ${
                      renderJob.status === 'complete'
                        ? 'text-[#34D399]'
                        : renderJob.status === 'error'
                          ? 'text-[#F87171]'
                          : renderJob.status === 'cancelled'
                            ? 'text-[#FBBF24]'
                            : 'text-[#38BDF8]'
                    }`}
                  >
                    {renderJob.status}
                  </span>
                )}
              </div>

              {isRendering && (
                <div className="p-2.5 rounded bg-[#0B0E14] border border-[#24324A] space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1.5 text-[#E6ECF8] font-medium">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#38BDF8]" />
                      <span>{renderJob.tier === 'draft' ? 'Drafting...' : 'Exporting...'}</span>
                    </span>
                    <span className="font-mono tabular-nums text-[#7DD3FC]">{renderPercent}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-[#1B2334] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#38BDF8] transition-all duration-200"
                      style={{ width: `${renderPercent}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10px] font-mono text-[#7D8CA8]">
                    <span>
                      F{renderJob.frame} / {renderJob.totalFrames}
                    </span>
                    <span>
                      {renderJob.etaSec !== null
                        ? `ETA ${renderJob.etaSec.toFixed(0)}s`
                        : `${renderJob.elapsedSec.toFixed(1)}s`}
                    </span>
                  </div>
                </div>
              )}

              {renderJob.status === 'error' && renderJob.error && (
                <div className="p-2 rounded bg-[#251518] border border-[#532B30] text-[10px] text-[#FCA5A5] break-words">
                  {renderJob.error}
                </div>
              )}

              <div className="grid grid-cols-1 gap-1.5">
                {isRendering ? (
                  <Button
                    variant="destructive"
                    size="xs"
                    onClick={() => void cancelRender()}
                    className="w-full justify-center"
                  >
                    <Square className="w-3 h-3" />
                    <span>Cancel Render</span>
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={!scene}
                      onClick={() => void startRender('draft')}
                      className="w-full justify-center"
                    >
                      <Grid2x2 className="w-3.5 h-3.5 text-[#38BDF8]" />
                      <span>Render Draft (360p + Sheet)</span>
                    </Button>
                    <Button
                      variant="default"
                      size="xs"
                      disabled={!scene}
                      onClick={() => void startRender('final')}
                      className="w-full justify-center"
                    >
                      <Film className="w-3.5 h-3.5" />
                      <span>
                        Export Final ({settings.resolution.toUpperCase()}{' '}
                        {settings.format === 'mov-prores4444' ? 'MOV' : 'MP4'})
                      </span>
                    </Button>
                  </>
                )}
              </div>
            </div>

            {/* Section 3: Compact Audit Status */}
            <div className="p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#8B97B4]">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#34D399]" />
                  <span>Audit</span>
                </div>
                <button
                  type="button"
                  disabled={!scene || isRendering}
                  onClick={() => void runAudit()}
                  className="text-[11px] font-medium text-[#7DD3FC] hover:text-white disabled:opacity-40 cursor-pointer"
                >
                  Run Audit
                </button>
              </div>

              <div className="p-2.5 rounded bg-[#0B0E14] border border-[#1F2636] text-[11px] text-[#94A3B8] leading-snug space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium">
                  {audit.status === 'pass' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399] shrink-0" />
                  ) : audit.status === 'fail' ? (
                    <XCircle className="w-3.5 h-3.5 text-[#F87171] shrink-0" />
                  ) : audit.status === 'warn' ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24] shrink-0" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
                  )}
                  <span
                    className={
                      audit.status === 'pass'
                        ? 'text-[#34D399]'
                        : audit.status === 'fail'
                          ? 'text-[#FCA5A5]'
                          : audit.status === 'warn'
                            ? 'text-[#FCD34D]'
                            : 'text-[#CBD5E1]'
                    }
                  >
                    {audit.status === 'unrun' ? 'Pending' : audit.status.toUpperCase()}
                  </span>
                </div>
                <p className="text-[10.5px] text-[#8B97B4]">{audit.summary}</p>

                {audit.checks && audit.checks.length > 0 && (
                  <div className="pt-1.5 border-t border-[#1B2232] space-y-1">
                    {audit.checks.map((chk) => (
                      <div key={chk.id} className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="text-[#CBD5E1] truncate">{chk.label}</span>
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
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};
