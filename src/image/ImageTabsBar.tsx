import React, { useMemo } from 'react';
import { Clock, Image as ImageIcon, Loader2, Plus, X } from 'lucide-react';
import type { ImageTabSummary } from './types';
import { useImageStudioStore } from './useImageStudioStore';

function getTabSortPriority(tab: ImageTabSummary): number {
  if (tab.status === 'ready') return 0;
  if (tab.status === 'rendering' || tab.status === 'queued') return 1;
  return 2;
}

export const ImageTabsBar: React.FC = () => {
  const tabs = useImageStudioStore((s) => s.tabs);
  const activeTabId = useImageStudioStore((s) => s.activeTabId);
  const aiActiveTabId = useImageStudioStore((s) => s.aiActiveTabId);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const createTab = useImageStudioStore((s) => s.createTab);
  const switchTab = useImageStudioStore((s) => s.switchTab);
  const closeTab = useImageStudioStore((s) => s.closeTab);
  const setTabStatus = useImageStudioStore((s) => s.setTabStatus);

  // Auto-sort: ready -> rendering/queued -> in_progress (stable order within each group)
  const orderedTabs = useMemo(() => {
    return tabs
      .map((tab, index) => ({ tab, index }))
      .sort((a, b) => {
        const diff = getTabSortPriority(a.tab) - getTabSortPriority(b.tab);
        return diff !== 0 ? diff : a.index - b.index;
      })
      .map((entry) => entry.tab);
  }, [tabs]);

  return (
    <div
      role="tablist"
      aria-label="Open Image Tabs"
      onWheel={(e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.currentTarget.scrollLeft += e.deltaY;
        }
      }}
      className="h-9 shrink-0 bg-[#0C0F16] border-b border-[#1F2636] px-2 flex items-end gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden select-none"
    >
      {orderedTabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const isReady = tab.status === 'ready';
        const isBusy = tab.status === 'rendering' || tab.status === 'queued';

        const tabToneClass = isActive
          ? isReady
            ? 'bg-[#172628] border-[#2DD4BF]/55 border-t-2 border-t-[#10B981] text-white shadow-[inset_0_-2px_0_0_#22D3EE]'
            : 'bg-[#172031] border-[#334155] border-t-2 border-t-[#06B6D4] text-white shadow-[inset_0_-2px_0_0_#22D3EE]'
          : isReady
            ? 'bg-[#0C1D18] border-[#183E30] border-t-2 border-t-[#10B981]/80 text-[#A7F3D0] hover:bg-[#112921] hover:text-white'
            : tab.status === 'rendering'
              ? 'bg-[#0E2230] border-[#06B6D4]/55 text-[#CFFAFE]'
              : tab.status === 'queued'
                ? 'bg-[#241C0E] border-[#FBBF24]/50 text-[#FEF3C7]'
                : 'bg-[#0F131C] border-[#1E2534] text-[#8B97B4] hover:bg-[#161C29] hover:text-[#E6ECF8]';

        return (
          <div
            key={tab.tabId}
            role="tab"
            aria-selected={isActive}
            data-tab-status={tab.status}
            onClick={() => void switchTab(tab.tabId)}
            className={`group h-7 max-w-[248px] min-w-[120px] px-2.5 rounded-t-md border border-b-0 flex items-center gap-1.5 text-[11px] cursor-pointer transition-colors shrink-0 ${tabToneClass}`}
          >
            {tab.status === 'rendering' ? (
              <Loader2 className="w-3 h-3 text-[#22D3EE] animate-spin shrink-0" />
            ) : tab.status === 'queued' ? (
              <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
            ) : isReady ? (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-[#10B981] shrink-0"
              />
            ) : (
              <ImageIcon
                className={`w-3 h-3 shrink-0 ${isActive ? 'text-[#22D3EE]' : 'text-[#64748B]'}`}
              />
            )}

            <span className={`truncate flex-1 min-w-0 ${isActive ? 'font-semibold' : 'font-medium'}`}>
              {tab.title.replace(/[_]+/g, ' ').trim()}
            </span>

            {!isActive && activeMcpTool && aiActiveTabId === tab.tabId && (
              <span
                title="AI is currently working in this background tab"
                className="w-1.5 h-1.5 rounded-full bg-[#22D3EE] animate-pulse shrink-0"
              />
            )}

            {tab.engine && (
              <span className="text-[9.5px] font-mono uppercase text-[#67E8F9]/85 shrink-0">
                {tab.engine === '3d-webgl' ? '3D' : '2D'}
              </span>
            )}

            {isReady && (
              <button
                type="button"
                title="Ready for Export (click to mark In Progress)"
                onClick={(e) => {
                  e.stopPropagation();
                  void setTabStatus(tab.tabId, 'in_progress');
                }}
                className="px-1.5 py-0.5 rounded bg-[#0D2B20] border border-[#10B981]/50 text-[#34D399] hover:bg-[#123D2D] text-[9px] font-mono font-semibold uppercase tracking-wide leading-none cursor-pointer shrink-0"
              >
                READY
              </button>
            )}

            {!isReady && tab.hasScene && !isBusy && (
              <button
                type="button"
                title="Mark Ready for Export"
                onClick={(e) => {
                  e.stopPropagation();
                  void setTabStatus(tab.tabId, 'ready');
                }}
                className="opacity-0 group-hover:opacity-100 px-1.5 py-0.5 rounded bg-[#141D2D] border border-[#24324A] text-[#94A3B8] hover:text-[#34D399] hover:border-[#10B981]/50 text-[9px] font-mono uppercase leading-none cursor-pointer transition-opacity shrink-0"
              >
                Ready
              </button>
            )}

            {tab.finalOutputPath && !isBusy && !isReady && (
              <span
                title="Already exported"
                className="text-[9px] font-mono uppercase bg-[#0F2920] text-[#34D399] px-1 py-0.5 rounded leading-none shrink-0"
              >
                Done
              </span>
            )}

            {tabs.length > 1 && !isBusy && (
              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                title="Close tab"
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.tabId);
                }}
                className="w-4 h-4 rounded flex items-center justify-center text-[#64748B] opacity-60 group-hover:opacity-100 hover:text-white hover:bg-[#243047] cursor-pointer shrink-0"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
        );
      })}

      <button
        type="button"
        title="New Image Tab"
        aria-label="New Image Tab"
        onClick={() => void createTab()}
        className="mb-1 h-6 w-6 rounded border border-dashed border-[#243049] text-[#64748B] hover:text-white hover:border-[#22D3EE]/70 flex items-center justify-center shrink-0 cursor-pointer transition-colors"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
