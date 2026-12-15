import { useRenderService } from '../components/ui/useRenderService';
import { ExportCenter, BatchSelection } from '../components/ui/ExportCenter';
import { ExportResult } from '../components/ui/ExportResult';
import { eligibleForBatch } from '../utils/mediaReview';
import { ExportCheck } from '../components/ui/StudioUtilities';
import React from 'react';
import {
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

export const ImageExportDialog: React.FC<{ opaque?: boolean }> = ({ opaque }) => {
  const open = useImageStudioStore((s) => s.exportDialogOpen);
  const exportDialogMode = useImageStudioStore((s) => s.exportDialogMode);
  const setOpen = useImageStudioStore((s) => s.setExportDialogOpen);
  const setExportDialogMode = useImageStudioStore((s) => s.setExportDialogMode);
  const activeTabId = useImageStudioStore(s => s.activeTabId);
  const scene = useImageStudioStore((s) => s.scene);
  const tabs = useImageStudioStore((s) => s.tabs);
  const auditStatus = useImageStudioStore(s=>s.audit.status);
  const connected = useImageStudioStore(s=>s.bridgeStatus === 'connected');
  const settings = useImageStudioStore((s) => s.settings);
  const canExport = useRenderService('image', open, connected, activeTabId, scene?.code, settings);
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
  const isMonitorMode = exportDialogMode === 'monitor';
  const setTabStatus = useImageStudioStore(s => s.setTabStatus);
  const activeTab = tabs.find(tab => tab.tabId === activeTabId);
  const exportableTabsCount = tabs.filter(
    eligibleForBatch
  ).length;

  if (!open) return null;

  const activeSaveFolder = customExportsDir || outputDirs.exportsDir;

  return (
    <ExportCenter kind="Image" mode={exportDialogMode} setMode={setExportDialogMode}
      close={() => setOpen(false)} pending={activeJobs.length} history={finishedJobs.length}>
        <div className="p-4 flex flex-col gap-4 min-h-0 overflow-y-auto">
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
                      <ExportResult studio="image" key={job.jobId} job={job} title={formatReadableTitle(job.title)} />
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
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
                      {opaque ? 'opaque preview' : settings.backgroundMode}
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
                {settings.backgroundMode === 'transparent' ? (
                  <div className="text-xs text-slate-200">PNG (lossless)</div>
                ) : <div className="grid grid-cols-2 gap-2">
                  {(['jpg', 'png'] as ImageOutputFormat[]).map((fmt) => {
                    const active = settings.format === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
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
                </div>}
              </div>

                {opaque && <p className="text-xs text-amber-300">The preview appears opaque. PNG alone does not remove the background.</p>}
                <ExportCheck width={settings.width} height={settings.height} status={auditStatus} connected={canExport} />
                {activeTab?.hasScene && <BatchSelection selected={activeTab.status === 'ready'}
                  disabled={!connected || exportSubmitting || (activeTab.status !== 'ready' && activeTab.auditStatus !== 'pass') || ['queued','rendering'].includes(activeTab.status)}
                  change={checked => void setTabStatus(activeTabId, checked ? 'ready' : 'in_progress')} />}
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
                {exportableTabsCount > (activeTab && eligibleForBatch(activeTab) ? 1 : 0) ? (
                  <Button
                    variant="outline"
                    disabled={!connected || exportSubmitting}
                    onClick={() => void enqueueReadyTabs()}
                    className="h-9 gap-1.5 text-[11.5px]"
                  >
                    <Layers className="w-3.5 h-3.5 text-[#34D399]" />
                    Export batch ({exportableTabsCount})
                  </Button>
                ) : (
                  <div />
                )}

                <Button
                  disabled={!scene || !canExport || exportSubmitting}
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
    </ExportCenter>
  );
};
