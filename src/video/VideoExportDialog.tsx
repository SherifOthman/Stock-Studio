import React, { useEffect } from 'react';
import {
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
  Square,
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
  if (sec === null || !Number.isFinite(sec)) return '...';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `~${s}s`;
  const m = Math.floor(s / 60);
  return `~${m}m ${s % 60}s`;
}

function formatReadableTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export const VideoExportDialog: React.FC = () => {
  const open = useVideoStudioStore((s) => s.exportDialogOpen);
  const setOpen = useVideoStudioStore((s) => s.setExportDialogOpen);
  const scene = useVideoStudioStore((s) => s.scene);
  const tabs = useVideoStudioStore((s) => s.tabs);
  const settings = useVideoStudioStore((s) => s.settings);
  const thumbnailsById = useVideoStudioStore((s) => s.thumbnailsById);
  const outputDirs = useVideoStudioStore((s) => s.outputDirs);
  const customExportsDir = useVideoStudioStore((s) => s.customExportsDir);
  const renderJob = useVideoStudioStore((s) => s.renderJob);
  const exportQueue = useVideoStudioStore((s) => s.exportQueue);
  const exportSubmitting = useVideoStudioStore((s) => s.exportSubmitting);
  const keepAwakeEnabled = useVideoStudioStore((s) => s.keepAwakeEnabled);

  const updateSettings = useVideoStudioStore((s) => s.updateSettings);
  const startRender = useVideoStudioStore((s) => s.startRender);
  const enqueueReadyTabs = useVideoStudioStore((s) => s.enqueueReadyTabs);
  const pauseRender = useVideoStudioStore((s) => s.pauseRender);
  const resumeRender = useVideoStudioStore((s) => s.resumeRender);
  const cancelRender = useVideoStudioStore((s) => s.cancelRender);
  const toggleKeepAwake = useVideoStudioStore((s) => s.toggleKeepAwake);
  const chooseDefaultExportsFolder = useVideoStudioStore((s) => s.chooseDefaultExportsFolder);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);

  const activeJobs = exportQueue.filter(
    (q) => q.status === 'rendering' || q.status === 'queued'
  );
  const activeExportJob = activeJobs.find((q) => q.status === 'rendering');
  const exportableTabsCount = tabs.filter(
    (t) => t.hasScene && (t.status === 'ready' || t.status === 'in_progress')
  ).length;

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

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export Video"
      className="fixed inset-0 z-[140] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="w-full max-w-[440px] max-h-[88vh] rounded-xl bg-[#10141C] border border-[#232C40] shadow-[0_24px_80px_rgba(0,0,0,0.85)] flex flex-col overflow-hidden">
        {/* Clean Header */}
        <div className="px-4 py-3 border-b border-[#1D2434] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Film className="w-4 h-4 text-[#38BDF8]" />
            <h2 className="text-[13px] font-semibold text-[#F8FAFC]">Export Video</h2>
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

        {/* Focused Uncluttered Body */}
        <div className="p-4 space-y-3.5 text-xs overflow-y-auto studio-scroll flex-1 min-h-0">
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

          {/* Clean Resolution & Frame Rate Controls Only (Background comes directly from Stage Sidebar) */}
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

          {/* Active & Queued Jobs ONLY — completed jobs auto-clear so the dialog stays compact */}
          {activeJobs.length > 0 && (
            <div className="p-2.5 rounded-lg bg-[#0B0E14] border border-[#24324A] space-y-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-[#E6ECF8]">
                  Exporting ({activeJobs.length})
                </span>
                <div className="flex items-center gap-2">
                  {activeExportJob && (
                    <button
                      type="button"
                      onClick={() =>
                        void (activeExportJob.paused ? resumeRender() : pauseRender())
                      }
                      className="text-[10.5px] text-[#7DD3FC] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      {activeExportJob.paused ? (
                        <>
                          <Play className="w-3 h-3" />
                          <span>Resume</span>
                        </>
                      ) : (
                        <>
                          <Pause className="w-3 h-3" />
                          <span>Pause</span>
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void cancelRender({ tier: 'final' })}
                    className="text-[10.5px] text-[#FCA5A5] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Square className="w-2.5 h-2.5" />
                    <span>Cancel</span>
                  </button>
                </div>
              </div>

              <div className="space-y-1.5 max-h-32 overflow-y-auto studio-scroll">
                {activeJobs.map((item) => {
                  const pct =
                    item.totalFrames > 0
                      ? Math.min(100, Math.round((item.frame / item.totalFrames) * 100))
                      : 0;
                  return (
                    <div
                      key={item.jobId}
                      className="p-2 rounded bg-[#0E131D] border border-[#1B2436] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10.5px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {item.status === 'rendering' ? (
                            item.paused ? (
                              <Pause className="w-3 h-3 text-[#FBBF24] shrink-0" />
                            ) : (
                              <Loader2 className="w-3 h-3 animate-spin text-[#38BDF8] shrink-0" />
                            )
                          ) : (
                            <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
                          )}
                          <span className="font-medium text-[#E6ECF8] truncate">
                            {formatReadableTitle(item.title)}
                          </span>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 font-mono text-[10px]">
                          {item.status === 'rendering' && (
                            <span className={item.paused ? 'text-[#FBBF24]' : 'text-[#7DD3FC]'}>
                              {item.paused
                                ? `Paused ${pct}%`
                                : item.frame === 0
                                  ? 'Starting...'
                                  : `${pct}% · F${item.frame}/${item.totalFrames} · ${formatEta(item.etaSec)}`}
                            </span>
                          )}
                          {item.status === 'queued' && (
                            <span className="text-[#FBBF24]">Queued</span>
                          )}
                          <button
                            type="button"
                            onClick={() => void cancelRender({ jobId: item.jobId })}
                            className="text-[#94A3B8] hover:text-[#FCA5A5] cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </div>

                      {item.status === 'rendering' && (
                        <div className="w-full h-1.5 bg-[#1B2334] rounded-full overflow-hidden">
                          <div
                            className={`h-full transition-all duration-200 ${
                              item.paused
                                ? 'bg-[#FBBF24]'
                                : item.frame === 0
                                  ? 'bg-[#38BDF8] animate-pulse'
                                  : 'bg-[#38BDF8]'
                            }`}
                            style={{ width: `${Math.max(item.frame === 0 ? 8 : 0, pct)}%` }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!activeExportJob && renderJob.status === 'error' && renderJob.error && (
            <div className="p-2.5 rounded bg-[#251518] border border-[#532B30] text-[11px] text-[#FCA5A5] break-words">
              {renderJob.error}
            </div>
          )}
        </div>

        {/* Clean Action Footer */}
        <div className="px-4 py-3 border-t border-[#1D2434] bg-[#0C1017] flex items-center justify-between gap-2 shrink-0">
          {exportableTabsCount > 1 ? (
            <Button
              variant="secondary"
              size="xs"
              disabled={exportSubmitting}
              onClick={() => void enqueueReadyTabs()}
            >
              {exportSubmitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#38BDF8]" />
              ) : (
                <Layers className="w-3.5 h-3.5 text-[#34D399]" />
              )}
              <span>Export All ({exportableTabsCount})</span>
            </Button>
          ) : (
            <div />
          )}

          <Button
            variant="default"
            size="sm"
            disabled={!scene || exportSubmitting}
            onClick={() => void startRender('final')}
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
      </div>
    </div>
  );
};
