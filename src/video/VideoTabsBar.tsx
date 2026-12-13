import React from 'react';
import { CheckCircle2, Clock, Film, Loader2, Plus, X } from 'lucide-react';
import { useVideoStudioStore } from './useVideoStudioStore';

export const VideoTabsBar: React.FC = () => {
  const tabs = useVideoStudioStore((s) => s.tabs);
  const activeTabId = useVideoStudioStore((s) => s.activeTabId);
  const aiActiveTabId = useVideoStudioStore((s) => s.aiActiveTabId);
  const activeMcpTool = useVideoStudioStore((s) => s.activeMcpTool);
  const exportQueue = useVideoStudioStore((s) => s.exportQueue);
  const createTab = useVideoStudioStore((s) => s.createTab);
  const switchTab = useVideoStudioStore((s) => s.switchTab);
  const closeTab = useVideoStudioStore((s) => s.closeTab);
  const setTabStatus = useVideoStudioStore((s) => s.setTabStatus);

  return (
    <div
      role="tablist"
      aria-label="Open Video Tabs"
      onWheel={(e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.currentTarget.scrollLeft += e.deltaY;
        }
      }}
      className="h-8 shrink-0 bg-[#0D1017] border-b border-[#1B2232] px-2.5 flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden select-none"
    >
      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const activeJob = exportQueue.find(
          (q) => q.tabId === tab.tabId && (q.status === 'rendering' || q.status === 'queued')
        );
        const pct =
          activeJob && activeJob.totalFrames > 0
            ? Math.min(100, Math.round((activeJob.frame / activeJob.totalFrames) * 100))
            : 0;

        const tabToneClass =
          tab.status === 'ready'
            ? isActive
              ? 'bg-[#123828] border-[#34D399]/80 text-[#ECFDF5]'
              : 'bg-[#0C241B] border-[#1E5B42] text-[#A7F3D0] hover:border-[#34D399]/60 hover:text-white'
            : tab.status === 'rendering'
              ? 'bg-[#12263F] border-[#38BDF8]/75 text-[#E0F2FE]'
              : tab.status === 'queued'
                ? 'bg-[#2B210E] border-[#FBBF24]/60 text-[#FEF3C7]'
                : isActive
                  ? 'bg-[#172033] border-[#38BDF8]/55 text-white'
                  : 'bg-[#0B0E14] border-[#1D2436] text-[#8B97B4] hover:border-[#2B3752] hover:text-[#E6ECF8]';

        return (
          <div
            key={tab.tabId}
            role="tab"
            aria-selected={isActive}
            onClick={() => void switchTab(tab.tabId)}
            className={`group h-6 max-w-[230px] px-2 rounded-md border flex items-center gap-1.5 text-[11px] cursor-pointer transition-colors shrink-0 ${tabToneClass}`}
          >
            {tab.status === 'rendering' ? (
              <Loader2 className="w-3 h-3 text-[#38BDF8] animate-spin shrink-0" />
            ) : tab.status === 'queued' ? (
              <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
            ) : tab.status === 'ready' ? (
              <CheckCircle2 className="w-3 h-3 text-[#34D399] shrink-0" />
            ) : (
              <Film className="w-3 h-3 text-[#64748B] shrink-0" />
            )}

            <span className="truncate font-medium">
              {tab.title.replace(/[_]+/g, ' ').trim()}
            </span>

            {!isActive && activeMcpTool && aiActiveTabId === tab.tabId && (
              <span
                title="AI is currently working in this background tab"
                className="w-1.5 h-1.5 rounded-full bg-[#38BDF8] animate-pulse shrink-0"
              />
            )}

            {tab.engine && (
              <span className="text-[9.5px] font-mono uppercase text-[#7DD3FC] shrink-0">
                {tab.engine === '3d-webgl' ? '3D' : '2D'}
              </span>
            )}

            {tab.hasFinal && tab.status !== 'rendering' && tab.status !== 'queued' && (
              <span
                title="Already exported"
                className="text-[9px] font-mono uppercase bg-[#0F2920] text-[#34D399] px-1 rounded shrink-0"
              >
                Exported
              </span>
            )}

            {tab.status === 'rendering' && activeJob && (
              <span className="text-[9.5px] font-mono tabular-nums text-[#7DD3FC] shrink-0">
                {pct}%
              </span>
            )}

            {isActive &&
              tab.hasScene &&
              tab.status !== 'rendering' &&
              tab.status !== 'queued' && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void setTabStatus(
                      tab.tabId,
                      tab.status === 'ready' ? 'in_progress' : 'ready'
                    );
                  }}
                  title={
                    tab.status === 'ready'
                      ? 'Ready for Export (click to mark In Progress)'
                      : 'Mark Tab Ready for Export'
                  }
                  className={`px-1 rounded text-[9px] font-mono uppercase cursor-pointer transition-colors shrink-0 ${
                    tab.status === 'ready'
                      ? 'bg-[#0F2920] text-[#34D399]'
                      : 'bg-[#141B29] text-[#64748B] hover:text-[#93C5FD]'
                  }`}
                >
                  {tab.status === 'ready' ? 'Ready' : 'Draft'}
                </button>
              )}

            {(tabs.length > 1 || tab.hasScene) && (
              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.tabId);
                }}
                className="p-0.5 rounded text-[#64748B] hover:text-white hover:bg-[#232D44] opacity-70 group-hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={() => void createTab()}
        aria-label="New Video Tab"
        title="New Video Tab"
        className="h-6 w-6 rounded-md border border-dashed border-[#242E42] hover:border-[#38BDF8]/60 text-[#8B97B4] hover:text-white inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
