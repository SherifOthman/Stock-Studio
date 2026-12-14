import React from 'react';
import { Loader2, Pause } from 'lucide-react';
import { StudioTooltip } from './Primitives';
import { useImageStudioStore } from '../../image/useImageStudioStore';
import { useVideoStudioStore } from '../../video/useVideoStudioStore';
import { useWorkspaceStore, type CrossStudioExportSummary } from '../../video/useWorkspaceStore';
import type { StudioWorkspaceMode } from '../../video/types';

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
  const pctSuffix = showPercentage ? `${summary.pct}%` : 'Exporting...';
  if (summary.paused) {
    return summary.activeCount > 1
      ? `${prefix}Paused 1/${summary.activeCount}`
      : `${prefix}Paused ${summary.pct}%`;
  }
  if (summary.activeCount > 1) {
    return showPercentage
      ? `${prefix}1/${summary.activeCount} · ${summary.pct}%`
      : `${prefix}1/${summary.activeCount}`;
  }
  return `${prefix}${pctSuffix}`;
}

export const CrossStudioProgressPill: React.FC<CrossStudioProgressPillProps> = ({
  currentStudio,
  onOpenCurrentQueue,
  draftingLabel,
}) => {
  const videoSummary = useWorkspaceStore((s) => s.videoExportSummary);
  const imageSummary = useWorkspaceStore((s) => s.imageExportSummary);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);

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
    setActiveWorkspace(targetStudio);
    if (targetStudio === 'video') {
      useVideoStudioStore.getState().openExportDialog('monitor');
    } else if (targetStudio === 'image') {
      useImageStudioStore.getState().openExportDialog('monitor');
    }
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
              <span
                aria-hidden="true"
                className="absolute bottom-0 left-0 h-[2px] bg-[#F59E0B] transition-all duration-300"
                style={{ width: `${Math.max(8, item.summary.pct)}%` }}
              />
            </button>
          </StudioTooltip>
        );
      })}

      {draftingLabel && items.every((i) => !i.isCurrent) && (
        <StudioTooltip content="Preview capture running" side="bottom">
          <button
            type="button"
            onClick={() => onOpenCurrentQueue?.()}
            className="h-7 px-2 rounded-md border border-[#38BDF8]/45 bg-[#102036] text-[11px] font-mono text-[#7DD3FC] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Loader2 className="w-3 h-3 text-[#38BDF8] animate-spin shrink-0" />
            <span>{draftingLabel}</span>
          </button>
        </StudioTooltip>
      )}
    </div>
  );
};
