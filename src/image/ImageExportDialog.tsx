import { eligibleForBatch } from '../utils/mediaReview';
import { ExportCheck } from '../components/ui/StudioUtilities';
import React, { useEffect } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  FolderCog,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Moon,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageDimensionPreset,
  type ImageOutputFormat,
} from './types';
import { useImageStudioStore } from './useImageStudioStore';

function formatReadableTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export const ImageExportDialog: React.FC = () => {
  const open = useImageStudioStore((s) => s.exportDialogOpen);
  const exportDialogMode = useImageStudioStore((s) => s.exportDialogMode);
  const setOpen = useImageStudioStore((s) => s.setExportDialogOpen);
  const setExportDialogMode = useImageStudioStore((s) => s.setExportDialogMode);
  const scene = useImageStudioStore((s) => s.scene);
  const tabs = useImageStudioStore((s) => s.tabs);
  const auditStatus = useImageStudioStore(s=>s.audit.status);
  const connected = useImageStudioStore(s=>s.bridgeStatus === 'connected');
  const settings = useImageStudioStore((s) => s.settings);
  const thumbnailsById = useImageStudioStore((s) => s.thumbnailsById);
  const outputDirs = useImageStudioStore((s) => s.outputDirs);
  const customExportsDir = useImageStudioStore((s) => s.customExportsDir);
  const exportQueue = useImageStudioStore((s) => s.exportQueue);
  const dismissedCompletedJobIds = useImageStudioStore((s) => s.dismissedCompletedJobIds);
  const exportSubmitting = useImageStudioStore((s) => s.exportSubmitting);
  const keepAwakeEnabled = useImageStudioStore((s) => s.keepAwakeEnabled);

  const updateSettings = useImageStudioStore((s) => s.updateSettings);
  const startRender = useImageStudioStore((s) => s.startRender);
  const enqueueReadyTabs = useImageStudioStore((s) => s.enqueueReadyTabs);
  const cancelRender = useImageStudioStore((s) => s.cancelRender);
  const clearCompletedExports = useImageStudioStore((s) => s.clearCompletedExports);
  const toggleKeepAwake = useImageStudioStore((s) => s.toggleKeepAwake);
  const chooseExportsFolder = useImageStudioStore((s) => s.chooseExportsFolder);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);

  const activeJobs = exportQueue.filter((q) => q.status === 'rendering' || q.status === 'queued');
  const dismissedSet = new Set(dismissedCompletedJobIds);
  const finishedJobs = exportQueue.filter(
    (q) =>
      (q.status === 'complete' || q.status === 'error' || q.status === 'cancelled') &&
      !dismissedSet.has(q.jobId)
  );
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

  const activeSaveFolder = customExportsDir || outputDirs.exportsDir;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export Commercial Image"
      className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4 select-none"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-lg max-h-[92vh] bg-[#11151E] border border-[#252E44] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isMonitorMode && scene && (
              <button
                type="button"
                onClick={() => setExportDialogMode('setup')}
                className="p-1 rounded hover:bg-[#1E2638] text-[#94A3B8] hover:text-white cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
              </button>
            )}
            <ImageIcon className="w-4 h-4 text-[#22D3EE]" />
            <h2 className="text-[13px] font-semibold text-[#F1F5F9]">
              {isMonitorMode
                ? activeJobs.length > 0
                  ? activeJobs.length > 1
                    ? `Exporting 1 of ${activeJobs.length}`
                    : 'Exporting Image'
                  : 'Recent Exports'
                : 'Export High-Res Image'}
            </h2>
          </div>
          <Button size="icon" variant="ghost" onClick={() => setOpen(false)} className="w-7 h-7">
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="p-4 flex flex-col gap-4 max-h-[75vh] overflow-y-auto">
          {isMonitorMode ? (
            <div className="flex flex-col gap-3">
              {activeJobs.map((job) => (
                <div key={job.jobId} className="rounded-lg border border-[#1E2A3F] bg-[#0B101A] p-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[#E2E8F0] truncate">
                      {formatReadableTitle(job.title)}
                    </div>
                    <div className="text-[10.5px] font-mono text-[#67E8F9]">
                      {job.width}×{job.height} • {job.format.toUpperCase()} • {job.status}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {job.status === 'rendering' ? (
                      <Loader2 className="w-4 h-4 text-[#22D3EE] animate-spin" />
                    ) : (
                      <Clock className="w-4 h-4 text-[#FBBF24]" />
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void cancelRender(job.jobId)}
                      title="Cancel export"
                      className="h-7 px-2 border-[#7F1D1D] text-[#FCA5A5] hover:text-white hover:bg-[#2A151B]"
                    >
                      <Square className="w-3 h-3 mr-1" />
                      Cancel
                    </Button>
                  </div>
                </div>
              ))}

              {finishedJobs.length > 0 && (
                <div className="space-y-1.5 pt-1">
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
                  <div className="space-y-1 max-h-32 overflow-y-auto studio-scroll">
                    {finishedJobs.map((job) => (
                      <div
                        key={job.jobId}
                        className="px-2.5 py-1.5 rounded-md bg-[#0B0E14] border border-[#192232] flex items-center justify-between gap-2 text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <CheckCircle2
                            className={`w-3 h-3 shrink-0 ${
                              job.status === 'complete'
                                ? 'text-[#34D399]'
                                : job.status === 'cancelled'
                                  ? 'text-[#64748B]'
                                  : 'text-[#F87171]'
                            }`}
                          />
                          <span className="text-[#94A3B8] truncate">
                            {formatReadableTitle(job.title)}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono uppercase text-[#64748B] shrink-0">
                          {job.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              {activeJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setExportDialogMode('monitor')}
                  className="w-full px-2.5 py-1.5 rounded-md bg-[#0C2636] border border-[#22D3EE]/40 text-[11px] text-[#67E8F9] hover:text-white flex items-center justify-between cursor-pointer transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>View Active Export ({activeJobs.length})</span>
                  </span>
                </button>
              )}
              {scene && (
                <div className="flex items-center gap-3 rounded-lg border border-[#1D2538] bg-[#0B0E15] p-2.5">
                  <div className="w-16 h-9 rounded bg-[#141925] overflow-hidden flex items-center justify-center shrink-0">
                    {thumbnailsById[scene.sceneId] ? (
                      <img src={thumbnailsById[scene.sceneId]} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <ImageIcon className="w-4 h-4 text-[#475569]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-[#E6ECF8] truncate">
                      {formatReadableTitle(scene.title)}
                    </div>
                    <div className="text-[10.5px] font-mono text-[#67E8F9]">
                      {settings.width}×{settings.height} • {settings.format.toUpperCase()} •{' '}
                      {settings.backgroundMode}
                    </div>
                  </div>
                </div>
              )}

              <div>
                <div className="text-[11px] font-medium text-[#94A3B8] mb-1.5">Commercial Preset</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(Object.keys(IMAGE_DIMENSION_PRESETS) as Array<Exclude<ImageDimensionPreset, 'custom'>>).map(
                    (presetKey) => {
                      const info = IMAGE_DIMENSION_PRESETS[presetKey];
                      const active = settings.preset === presetKey;
                      return (
                        <button
                          key={presetKey}
                          type="button"
                          onClick={() => updateSettings({ preset: presetKey })}
                          className={`p-2 rounded-lg border text-left transition-colors cursor-pointer ${
                            active
                              ? 'bg-[#083344] border-[#06B6D4] text-white'
                              : 'bg-[#0B0E15] border-[#1D2538] text-[#94A3B8] hover:text-white'
                          }`}
                        >
                          <div className="text-[11px] font-mono font-semibold text-[#67E8F9]">
                            {info.shortLabel}
                          </div>
                          <div className="text-[10px] text-[#94A3B8]">{info.aspectLabel}</div>
                        </button>
                      );
                    }
                  )}
                </div>
              </div>

              <div>
                <div className="text-[11px] font-medium text-[#94A3B8] mb-1.5">File Format</div>
                <div className="grid grid-cols-2 gap-2">
                  {(['jpg', 'png'] as ImageOutputFormat[]).map((fmt) => {
                    const lockedPng = settings.backgroundMode === 'transparent' && fmt === 'jpg';
                    const active = settings.format === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        disabled={lockedPng}
                        onClick={() => updateSettings({ format: fmt })}
                        className={`h-8 rounded-lg border text-[11.5px] font-semibold cursor-pointer disabled:opacity-35 ${
                          active
                            ? 'bg-[#0891B2] border-[#22D3EE] text-white'
                            : 'bg-[#0B0E15] border-[#1D2538] text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        {fmt === 'jpg' ? 'JPG (4:4:4 Max Quality)' : 'PNG (Lossless RGBA)'}
                      </button>
                    );
                  })}
                </div>
              </div>

                <ExportCheck width={settings.width} height={settings.height} status={auditStatus} connected={connected} />
              <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] p-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-wide text-[#64748B]">Save Folder</div>
                  <div className="text-[11px] font-mono text-[#CBD5E1] truncate">{activeSaveFolder}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button size="sm" variant="outline" onClick={() => void chooseExportsFolder()} className="h-7 gap-1 px-2 text-[11px]">
                    <FolderCog className="w-3 h-3" /> Change
                  </Button>
                  <Button size="icon" variant="outline" onClick={() => void openOutputFolder('exports')} className="w-7 h-7">
                    <FolderOpen className="w-3 h-3 text-[#34D399]" />
                  </Button>
                </div>
              </div>

              <label className="flex items-center justify-between gap-2 cursor-pointer text-[11.5px] text-[#CBD5E1]">
                <span className="inline-flex items-center gap-1.5">
                  <Moon className="w-3.5 h-3.5 text-[#67E8F9]" />
                  Keep PC awake during batch export
                </span>
                <input
                  type="checkbox"
                  checked={keepAwakeEnabled}
                  onChange={(e) => void toggleKeepAwake(e.target.checked)}
                  className="accent-[#06B6D4] w-4 h-4 cursor-pointer"
                />
              </label>

              <div className="flex items-center justify-between gap-2 pt-1">
                {exportableTabsCount > 1 ? (
                  <Button
                    variant="outline"
                    disabled={exportSubmitting}
                    onClick={() => void enqueueReadyTabs()}
                    className="h-9 gap-1.5 text-[11.5px]"
                  >
                    <Layers className="w-3.5 h-3.5 text-[#34D399]" />
                    Export approved ({exportableTabsCount})
                  </Button>
                ) : (
                  <div />
                )}

                <Button
                  disabled={!scene || !connected || exportSubmitting}
                  onClick={() => void startRender('final')}
                  className="h-9 px-4 gap-1.5 text-[12px] font-semibold bg-[#0891B2] hover:bg-[#06B6D4] text-white"
                >
                  {exportSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  Export {settings.width}×{settings.height}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
