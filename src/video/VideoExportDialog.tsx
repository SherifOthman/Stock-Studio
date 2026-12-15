import { eligibleForBatch } from '../utils/mediaReview';
import { ExportCheck } from '../components/ui/StudioUtilities';
import React, { useEffect } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  Film,
  FolderCog,
  FolderOpen,
  Layers,
  Loader2,
  Moon,
  Pause,
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import {
  getResolutionDimensions,
  type VideoFps,
  type VideoResolutionPreset,
} from './types';
import { useVideoStudioStore } from './useVideoStudioStore';

function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return 'estimating...';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  return `~${m}m ${s % 60}s left`;
}

function formatReadableTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export const VideoExportDialog: React.FC = () => {
  const open = useVideoStudioStore((s) => s.exportDialogOpen);
  const exportDialogMode = useVideoStudioStore((s) => s.exportDialogMode);
  const setOpen = useVideoStudioStore((s) => s.setExportDialogOpen);
  const setExportDialogMode = useVideoStudioStore((s) => s.setExportDialogMode);
  const scene = useVideoStudioStore((s) => s.scene);
  const tabs = useVideoStudioStore((s) => s.tabs);
  const activeTabId = useVideoStudioStore((s) => s.activeTabId);
  const scenesByTabId = useVideoStudioStore((s) => s.scenesByTabId);
  const auditStatus = useVideoStudioStore(s=>s.audit.status);
  const connected = useVideoStudioStore(s=>s.bridgeStatus === 'connected');
  const settings = useVideoStudioStore((s) => s.settings);
  const thumbnailsById = useVideoStudioStore((s) => s.thumbnailsById);
  const outputDirs = useVideoStudioStore((s) => s.outputDirs);
  const customExportsDir = useVideoStudioStore((s) => s.customExportsDir);
  const renderJob = useVideoStudioStore((s) => s.renderJob);
  const exportQueue = useVideoStudioStore((s) => s.exportQueue);
  const dismissedCompletedJobIds = useVideoStudioStore((s) => s.dismissedCompletedJobIds);
  const exportSubmitting = useVideoStudioStore((s) => s.exportSubmitting);
  const keepAwakeEnabled = useVideoStudioStore((s) => s.keepAwakeEnabled);

  const updateSettings = useVideoStudioStore((s) => s.updateSettings);
  const startRender = useVideoStudioStore((s) => s.startRender);
  const enqueueReadyTabs = useVideoStudioStore((s) => s.enqueueReadyTabs);
  const pauseRender = useVideoStudioStore((s) => s.pauseRender);
  const resumeRender = useVideoStudioStore((s) => s.resumeRender);
  const cancelRender = useVideoStudioStore((s) => s.cancelRender);
  const clearCompletedExports = useVideoStudioStore((s) => s.clearCompletedExports);
  const toggleKeepAwake = useVideoStudioStore((s) => s.toggleKeepAwake);
  const chooseDefaultExportsFolder = useVideoStudioStore((s) => s.chooseDefaultExportsFolder);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);

  const activeJobs = exportQueue.filter(
    (q) => q.status === 'rendering' || q.status === 'queued'
  );
  const dismissedSet = new Set(dismissedCompletedJobIds);
  const finishedJobs = exportQueue.filter(
    (q) =>
      (q.status === 'complete' || q.status === 'error' || q.status === 'cancelled') &&
      !dismissedSet.has(q.jobId)
  );
  const activeBatchCount = activeJobs.length;
  const activeExportJob = activeJobs.find((q) => q.status === 'rendering');
  const queuedJobs = activeJobs.filter((q) => q.status === 'queued');
  const isMonitorMode =
    (activeJobs.length > 0 || finishedJobs.length > 0) && exportDialogMode === 'monitor';

  const exportableTabsCount = tabs.filter(
    eligibleForBatch
  ).length;

  useEffect(() => {
    if (activeJobs.length === 0 && finishedJobs.length === 0 && exportDialogMode === 'monitor') {
      setExportDialogMode('setup');
    }
  }, [activeJobs.length, finishedJobs.length, exportDialogMode, setExportDialogMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const aspect = settings.aspectRatio ?? '16:9';
  const dims = getResolutionDimensions(settings.resolution, aspect);
  const isProRes =
    settings.backgroundMode === 'transparent' || settings.format === 'mov-prores4444';
  const exportsDirLabel = customExportsDir || outputDirs.exportsDir;
  const thumbSrc = scene ? thumbnailsById[scene.sceneId] : undefined;
  const bgLabel =
    settings.backgroundMode === 'greenscreen'
      ? 'Green'
      : settings.backgroundMode === 'transparent'
        ? 'Alpha'
        : settings.backgroundMode === 'black'
          ? 'Black'
          : 'Studio';

  const currentJob = activeExportJob ?? queuedJobs[0];
  const currentTabSceneId = currentJob
    ? scenesByTabId[currentJob.tabId]?.scene?.sceneId
    : undefined;
  const currentJobThumb =
    (currentTabSceneId ? thumbnailsById[currentTabSceneId] : undefined) ||
    (currentJob?.tabId === activeTabId ? thumbSrc : undefined);
  const currentPct =
    currentJob && currentJob.totalFrames > 0
      ? Math.min(100, Math.round((currentJob.frame / currentJob.totalFrames) * 100))
      : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isMonitorMode ? 'Active Export Progress' : 'Export Video'}
      className="fixed inset-0 z-[140] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="w-full max-w-[440px] max-h-[88vh] rounded-xl bg-[#10141C] border border-[#232C40] shadow-[0_24px_80px_rgba(0,0,0,0.85)] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#1D2434] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            {isMonitorMode && currentJob ? (
              currentJob.paused ? (
                <Pause className="w-4 h-4 text-[#FBBF24]" />
              ) : (
                <Loader2 className="w-4 h-4 text-[#38BDF8] animate-spin" />
              )
            ) : (
              <Film className="w-4 h-4 text-[#38BDF8]" />
            )}
            <h2 className="text-[13px] font-semibold text-[#F8FAFC]">
              {isMonitorMode
                ? activeBatchCount > 1
                  ? `Exporting 1 of ${activeBatchCount}`
                  : activeBatchCount === 1
                    ? 'Exporting Video'
                    : 'Recent Exports'
                : 'Export Video'}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close Export Dialog"
            className="p-1 rounded text-[#8B97B4] hover:text-white hover:bg-[#1A2132] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {isMonitorMode && (currentJob || finishedJobs.length > 0) ? (
          /* ================= LIVE EXPORT MONITOR MODE ================= */
          <>
            <div className="p-4 space-y-3.5 text-xs overflow-y-auto studio-scroll flex-1 min-h-0">
              {/* Currently Rendering Hero Card */}
              {currentJob && (
              <div className="p-3 rounded-lg bg-[#0B0E14] border border-[#24324A] space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-16 h-9 rounded bg-[#06080D] border border-[#1C2334] overflow-hidden shrink-0 flex items-center justify-center">
                    {currentJobThumb ? (
                      <img src={currentJobThumb} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <Film className="w-4 h-4 text-[#475569]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-semibold text-[#F8FAFC] truncate">
                      {formatReadableTitle(currentJob.title)}
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10.5px]">
                      <span className={currentJob.paused ? 'text-[#FBBF24]' : 'text-[#7DD3FC]'}>
                        {currentJob.paused
                          ? `Paused at ${currentPct}%`
                          : currentJob.frame === 0
                            ? 'Starting encoder...'
                            : `${currentPct}% · F${currentJob.frame}/${currentJob.totalFrames}`}
                      </span>
                      <span className="text-[#94A3B8]">
                        {currentJob.paused ? '' : formatEta(currentJob.etaSec)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Crisp Progress Bar */}
                <div className="w-full h-2 bg-[#161E2E] rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-200 rounded-full ${
                      currentJob.paused
                        ? 'bg-[#FBBF24]'
                        : currentJob.frame === 0
                          ? 'bg-[#38BDF8] animate-pulse'
                          : 'bg-gradient-to-r from-[#0284C7] to-[#38BDF8]'
                    }`}
                    style={{ width: `${Math.max(currentJob.frame === 0 ? 8 : 2, currentPct)}%` }}
                  />
                </div>

                {/* Interactive Pause / Resume + Cancel Controls */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void (currentJob.paused ? resumeRender() : pauseRender())
                    }
                    className="flex-1 h-7"
                  >
                    {currentJob.paused ? (
                      <>
                        <Play className="w-3.5 h-3.5 text-[#34D399]" />
                        <span>Resume Export</span>
                      </>
                    ) : (
                      <>
                        <Pause className="w-3.5 h-3.5 text-[#FBBF24]" />
                        <span>Pause Export</span>
                      </>
                    )}
                  </Button>

                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void cancelRender({ jobId: currentJob.jobId })}
                    className="h-7 px-2.5 text-[#FCA5A5] hover:text-white hover:bg-[#2A151B]"
                  >
                    <Square className="w-3 h-3" />
                    <span>Cancel</span>
                  </Button>
                </div>
              </div>
              )}

              {/* Up Next Queue */}
              {queuedJobs.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-medium text-[#8B97B4] px-0.5">
                    Up Next ({queuedJobs.length})
                  </div>
                  <div className="space-y-1.5 max-h-36 overflow-y-auto studio-scroll">
                    {queuedJobs.map((item, idx) => (
                      <div
                        key={item.jobId}
                        className="px-2.5 py-2 rounded-md bg-[#0B0E14] border border-[#1B2436] flex items-center justify-between gap-2 text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-[10px] font-mono text-[#64748B] shrink-0">
                            #{idx + 2}
                          </span>
                          <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
                          <span className="text-[#CBD5E1] truncate">
                            {formatReadableTitle(item.title)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void cancelRender({ jobId: item.jobId })}
                          title="Cancel queued export"
                          className="p-0.5 rounded text-[#64748B] hover:text-[#FCA5A5] hover:bg-[#1B2436] cursor-pointer shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Completed / Finished History with Clear Completed */}
              {finishedJobs.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-[10.5px] font-medium text-[#8B97B4]">
                      Finished ({finishedJobs.length})
                    </span>
                    <button
                      type="button"
                      onClick={clearCompletedExports}
                      className="inline-flex items-center gap-1 text-[10.5px] text-[#94A3B8] hover:text-white cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Clear Completed</span>
                    </button>
                  </div>
                  <div className="space-y-1 max-h-28 overflow-y-auto studio-scroll">
                    {finishedJobs.map((item) => (
                      <div
                        key={item.jobId}
                        className="px-2.5 py-1.5 rounded-md bg-[#0B0E14] border border-[#192232] flex items-center justify-between gap-2 text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <CheckCircle2
                            className={`w-3 h-3 shrink-0 ${
                              item.status === 'complete'
                                ? 'text-[#34D399]'
                                : item.status === 'cancelled'
                                  ? 'text-[#64748B]'
                                  : 'text-[#F87171]'
                            }`}
                          />
                          <span className="text-[#94A3B8] truncate">
                            {formatReadableTitle(item.title)}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono uppercase text-[#64748B] shrink-0">
                          {item.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Clean Monitor Footer */}
            <div className="px-4 py-3 border-t border-[#1D2434] bg-[#0C1017] flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setExportDialogMode('setup')}
                  className="text-[#94A3B8] hover:text-white"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Video</span>
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void openOutputFolder('exports')}
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#34D399]" />
                  <span>Exports</span>
                </Button>
              </div>

              {activeJobs.length > 1 && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void cancelRender({ tier: 'final' })}
                  className="text-[#FCA5A5] hover:text-white hover:bg-[#2A151B]"
                >
                  <Square className="w-3 h-3" />
                  <span>Cancel All</span>
                </Button>
              )}
            </div>
          </>
        ) : (
          /* ================= EXPORT SETUP MODE (Idle or explicitly adding another) ================= */
          <>
            <div className="p-4 space-y-3.5 text-xs overflow-y-auto studio-scroll flex-1 min-h-0">
              {activeJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setExportDialogMode('monitor')}
                  className="w-full px-2.5 py-1.5 rounded-md bg-[#112238] border border-[#38BDF8]/40 text-[11px] text-[#7DD3FC] hover:text-white flex items-center justify-between cursor-pointer transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>
                      View Active Export ({activeBatchCount})
                    </span>
                  </span>
                  <span className="font-mono">{currentPct}%</span>
                </button>
              )}

              {/* Scene Preview Card */}
              <div className="p-2.5 rounded-lg bg-[#0B0E14] border border-[#1E2638] flex items-center gap-3">
                <div className="w-16 h-9 rounded bg-[#06080D] border border-[#1C2334] overflow-hidden shrink-0 flex items-center justify-center">
                  {thumbSrc ? (
                    <img src={thumbSrc} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <Film className="w-4 h-4 text-[#475569]" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] font-medium text-[#E6ECF8] truncate">
                    {scene ? formatReadableTitle(scene.title) : 'No Scene Loaded'}
                  </div>
                  <div className="text-[10.5px] font-mono text-[#7DD3FC] mt-0.5">
                    {dims.width}×{dims.height} · {settings.fps}fps · {bgLabel} ({isProRes ? 'MOV' : 'MP4'})
                  </div>
                </div>
              </div>

              {/* Resolution & Frame Rate Controls */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1">Resolution</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                    {(['1080p', '4k'] as VideoResolutionPreset[]).map((res) => (
                      <button
                        key={res}
                        type="button"
                        onClick={() => updateSettings({ resolution: res })}
                        className={`h-7 rounded text-[11px] font-mono uppercase cursor-pointer transition-colors ${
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
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1">Frame Rate</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0B0E14] p-0.5 rounded border border-[#20283A]">
                    {([30, 60] as VideoFps[]).map((fps) => (
                      <button
                        key={fps}
                        type="button"
                        onClick={() => updateSettings({ fps })}
                        className={`h-7 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                          settings.fps === fps
                            ? 'bg-[#1E293B] text-white'
                            : 'text-[#8B97B4] hover:text-white'
                        }`}
                      >
                        {fps} FPS
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Save Destination + Keep Awake */}
              <div className="p-2.5 rounded-lg bg-[#0B0E14] border border-[#1E2638] space-y-2">
                <ExportCheck width={dims.width} height={dims.height} frames={Math.round(settings.durationSec*settings.fps)} status={auditStatus} connected={connected} />
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10px] text-[#8B97B4]">Save Folder</div>
                    <div className="text-[10.5px] font-mono text-[#CBD5E1] truncate" title={exportsDirLabel}>
                      {exportsDirLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => void chooseDefaultExportsFolder()}
                      className="h-7 px-2"
                    >
                      <FolderCog className="w-3.5 h-3.5 text-[#38BDF8]" />
                      <span>Change</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => void openOutputFolder('exports')}
                      title="Open Folder"
                      className="h-7 px-2"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>

                <label className="pt-1.5 border-t border-[#171E2E] flex items-center justify-between gap-2 cursor-pointer">
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#CBD5E1]">
                    <Moon className="w-3.5 h-3.5 text-[#FBBF24]" />
                    <span>Keep PC awake while exporting</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={keepAwakeEnabled}
                    onChange={(e) => void toggleKeepAwake(e.target.checked)}
                    className="accent-[#38BDF8] w-3.5 h-3.5 cursor-pointer"
                  />
                </label>
              </div>

              {!activeExportJob && renderJob.status === 'error' && renderJob.error && (
                <div className="p-2.5 rounded bg-[#251518] border border-[#532B30] text-[11px] text-[#FCA5A5] break-words">
                  {renderJob.error}
                </div>
              )}
            </div>

            {/* Setup Action Footer */}
            <div className="px-4 py-3 border-t border-[#1D2434] bg-[#0C1017] flex items-center justify-between gap-2 shrink-0">
              {exportableTabsCount > 1 ? (
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={exportSubmitting}
                  onClick={() => {
                    setExportDialogMode('monitor');
                    void enqueueReadyTabs(true);
                  }}
                >
                  {exportSubmitting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#38BDF8]" />
                  ) : (
                    <Layers className="w-3.5 h-3.5 text-[#34D399]" />
                  )}
                  <span>Export approved ({exportableTabsCount})</span>
                </Button>
              ) : (
                <div />
              )}

              <Button
                variant="default"
                size="sm"
                disabled={!scene || !connected || exportSubmitting}
                onClick={() => {
                  setExportDialogMode('monitor');
                  void startRender('final');
                }}
              >
                {exportSubmitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>
                  {exportSubmitting
                    ? 'Starting...'
                    : activeJobs.length > 0
                      ? 'Add to Queue'
                      : `Export ${settings.resolution.toUpperCase()}`}
                </span>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
