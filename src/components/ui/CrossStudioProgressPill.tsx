import React from 'react';
import { Film, Image as ImageIcon, Loader2, Pause } from 'lucide-react';
import { StudioTooltip } from './Primitives';
import { useImageStudioStore } from '../../image/useImageStudioStore';
import { useVideoStudioStore } from '../../video/useVideoStudioStore';
import { useWorkspaceStore, type CrossStudioExportSummary } from '../../video/useWorkspaceStore';
import type { StudioWorkspaceMode } from '../../video/types';

function formatSummaryTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatDockEta(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return 'estimating...';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s left`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s left`;
}

function openMonitorForStudio(targetStudio: StudioWorkspaceMode, currentStudio: StudioWorkspaceMode): void {
  if (currentStudio !== targetStudio) {
    useWorkspaceStore.getState().setActiveWorkspace(targetStudio);
  }
  if (targetStudio === 'video') {
    useVideoStudioStore.getState().openExportDialog('monitor');
  } else if (targetStudio === 'image') {
    useImageStudioStore.getState().openExportDialog('monitor');
  }
}

/**
 * Persistent bottom-right sidebar dock showing active Video/Image export jobs.
 * Lives cleanly inside the right Inspector & MCP drawer so top header controls never shift.
 */
export const CrossStudioExportDock: React.FC = () => {
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const videoSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageSummary = useWorkspaceStore((s) => s.imageExportSummary);
  const videoDrafting = useVideoStudioStore((s) => s.renderJob.status === 'drafting');
  const imageDrafting = useImageStudioStore((s) => s.renderJob.status === 'drafting');

  const showVideoDrafting = !videoSummary && videoDrafting;
  const showImageDrafting = !imageSummary && imageDrafting;

  if (!videoSummary && !imageSummary && !showVideoDrafting && !showImageDrafting) {
    return null;
  }

  return (
    <div
      data-testid="cross-studio-export-dock"
      className="shrink-0 border-t border-[#1F2636] bg-[#0B0E15] p-2.5 space-y-2"
    >
      {videoSummary && (() => {
        const frame = videoSummary.frame ?? 0;
        const total = videoSummary.totalFrames ?? 0;
        const barWidthPct = frame === 0 ? 0 : Math.max(1, videoSummary.pct);
        const isQuickPreviewYield =
          Boolean(videoSummary.paused) &&
          typeof videoSummary.message === 'string' &&
          videoSummary.message.includes('quick preview');
        const statusText = videoSummary.paused
          ? isQuickPreviewYield
            ? 'Paused for quick preview...'
            : `Paused at ${videoSummary.pct}%`
          : frame === 0
            ? 'Starting encoder...'
            : total > 0 && frame >= total
              ? 'Finalizing file...'
              : `${videoSummary.pct}% · F${frame}/${total}`;

        return (
          <button
            type="button"
            onClick={() => openMonitorForStudio('video', activeWorkspace)}
            title="Click to monitor, pause, or cancel video export queue"
            className="w-full text-left rounded-lg border border-[#1E2A3F] bg-[#0E1420] hover:bg-[#131C2D] px-2.5 py-2 transition-colors cursor-pointer space-y-1.5"
          >
            <div className="flex items-center gap-1.5 text-[11px]">
              {videoSummary.paused ? (
                <Pause className="w-3.5 h-3.5 text-[#FBBF24] shrink-0" />
              ) : (
                <Loader2 className="w-3.5 h-3.5 text-[#38BDF8] animate-spin shrink-0" />
              )}
              <Film className="w-3 h-3 text-[#64748B] shrink-0" />
              <span className="font-medium text-[#E2E8F0] truncate flex-1 min-w-0">
                {formatSummaryTitle(videoSummary.title)}
              </span>
              {videoSummary.activeCount > 1 && (
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#162236] text-[#7DD3FC] shrink-0">
                  {videoSummary.activeCount} left
                </span>
              )}
            </div>

            <div className="w-full h-1.5 bg-[#161E2E] rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-200 ${
                  videoSummary.paused
                    ? 'bg-[#FBBF24]'
                    : 'bg-gradient-to-r from-[#0284C7] to-[#38BDF8]'
                }`}
                style={{ width: `${barWidthPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
              <span className={videoSummary.paused ? 'text-[#FBBF24]' : 'text-[#7DD3FC]'}>
                {statusText}
              </span>
              <span className="text-[#94A3B8]">
                {videoSummary.paused ? 'Paused' : formatDockEta(videoSummary.etaSec)}
              </span>
            </div>
          </button>
        );
      })()}

      {imageSummary && (
        <button
          type="button"
          onClick={() => openMonitorForStudio('image', activeWorkspace)}
          title="Click to monitor or cancel image export queue"
          className="w-full text-left rounded-lg border border-[#1E2A3F] bg-[#0D1620] hover:bg-[#111E2C] px-2.5 py-2 transition-colors cursor-pointer space-y-1"
        >
          <div className="flex items-center gap-1.5 text-[11px]">
            <Loader2 className="w-3.5 h-3.5 text-[#22D3EE] animate-spin shrink-0" />
            <ImageIcon className="w-3 h-3 text-[#64748B] shrink-0" />
            <span className="font-medium text-[#E2E8F0] truncate flex-1 min-w-0">
              {formatSummaryTitle(imageSummary.title)}
            </span>
            {imageSummary.activeCount > 1 && (
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#132939] text-[#67E8F9] shrink-0">
                {imageSummary.activeCount} left
              </span>
            )}
          </div>
          <div className="flex items-center justify-between text-[10px] font-mono text-[#67E8F9]">
            <span>Exporting image...</span>
            <span className="text-[#64748B]">Single frame</span>
          </div>
        </button>
      )}

      {(showVideoDrafting || showImageDrafting) && (
        <div className="rounded-lg border border-[#1E2638] bg-[#0E131D] px-2.5 py-1.5 flex items-center gap-2 text-[10.5px] font-mono text-[#7DD3FC]">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span>{showVideoDrafting ? 'Capturing draft preview...' : 'Capturing inspection preview...'}</span>
        </div>
      )}
    </div>
  );
};

interface CrossStudioProgressPillProps {
  currentStudio: StudioWorkspaceMode;
  onOpenCurrentQueue?: () => void;
  draftingLabel?: string | null;
}

function formatSummaryLabel(
  summary: CrossStudioExportSummary,
  studioPrefix: string | null,
  showPercentage: boolean
): string {
  const prefix = studioPrefix ? `${studioPrefix} ` : '';
  const state = summary.paused ? 'Paused' : showPercentage ? summary.pct + '%' : 'Exporting';
  return prefix + state + (summary.activeCount > 1 ? ' · ' + summary.activeCount + ' left' : '');
}

export const CrossStudioProgressPill: React.FC<CrossStudioProgressPillProps> = ({
  currentStudio,
  onOpenCurrentQueue,
  draftingLabel,
}) => {
  const videoSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageSummary = useWorkspaceStore((s) => s.imageExportSummary);

  const items: Array<{
    key: string;
    targetStudio: StudioWorkspaceMode;
    summary: CrossStudioExportSummary;
    isCurrent: boolean;
    showPct: boolean;
  }> = [];

  if (videoSummary) {
    items.push({
      key: 'video',
      targetStudio: 'video',
      summary: videoSummary,
      isCurrent: currentStudio === 'video',
      showPct: true,
    });
  }
  if (imageSummary) {
    items.push({
      key: 'image',
      targetStudio: 'image',
      summary: imageSummary,
      isCurrent: currentStudio === 'image',
      showPct: false,
    });
  }

  if (items.length === 0 && !draftingLabel) {
    return null;
  }

  const handleClickItem = (targetStudio: StudioWorkspaceMode, isCurrent: boolean) => {
    if (isCurrent && onOpenCurrentQueue) {
      onOpenCurrentQueue();
      return;
    }
    openMonitorForStudio(targetStudio, currentStudio);
  };

  return (
    <div className="inline-flex items-center gap-1 shrink-0">
      {items.map((item) => {
        const label = formatSummaryLabel(
          item.summary,
          item.isCurrent ? null : item.targetStudio === 'video' ? 'Video' : 'Image',
          item.showPct
        );
        const tooltip = item.isCurrent
          ? `Active ${item.targetStudio} export: ${item.summary.title} (${item.summary.activeCount} active) — click to monitor or cancel`
          : `Background ${item.targetStudio} export running: ${item.summary.title} — click to open queue`;

        return (
          <StudioTooltip key={item.key} content={tooltip} side="bottom">
            <button
              type="button"
              onClick={() => handleClickItem(item.targetStudio, item.isCurrent)}
              className={`relative h-7 px-2 rounded-md border text-[11px] font-mono tabular-nums inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors overflow-hidden ${
                item.summary.paused
                  ? 'border-[#F59E0B]/55 bg-[#261B0A] hover:bg-[#33240D] text-[#FCD34D]'
                  : item.targetStudio === 'video'
                    ? 'border-[#38BDF8]/55 bg-[#102036] hover:bg-[#152B47] text-[#7DD3FC] hover:text-white'
                    : 'border-[#22D3EE]/55 bg-[#0C2636] hover:bg-[#10344A] text-[#67E8F9] hover:text-white'
              }`}
            >
              {item.summary.paused ? (
                <Pause className="w-3 h-3 text-[#FBBF24] shrink-0" />
              ) : (
                <Loader2 className="w-3 h-3 text-[#FBBF24] animate-spin shrink-0" />
              )}
              <span>{label}</span>
              {item.showPct && (item.summary.frame ?? 0) > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-0 left-0 h-[2px] bg-[#F59E0B] transition-all duration-300"
                  style={{ width: `${item.summary.pct}%` }}
                />
              )}
            </button>
          </StudioTooltip>
        );
      })}
    </div>
  );
};
