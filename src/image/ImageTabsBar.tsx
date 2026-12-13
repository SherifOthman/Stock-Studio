import React from 'react';
import { CheckCircle2, Clock, Image as ImageIcon, Loader2, Plus, X } from 'lucide-react';
import { useImageStudioStore } from './useImageStudioStore';

export const ImageTabsBar: React.FC = () => {
  const tabs = useImageStudioStore((s) => s.tabs);
  const activeTabId = useImageStudioStore((s) => s.activeTabId);
  const aiActiveTabId = useImageStudioStore((s) => s.aiActiveTabId);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const createTab = useImageStudioStore((s) => s.createTab);
  const switchTab = useImageStudioStore((s) => s.switchTab);
  const closeTab = useImageStudioStore((s) => s.closeTab);
  const setTabStatus = useImageStudioStore((s) => s.setTabStatus);

  return (
    <div
      role="tablist"
      aria-label="Open Image Tabs"
      onWheel={(e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.currentTarget.scrollLeft += e.deltaY;
        }
      }}
      className="h-8 shrink-0 bg-[#0D1017] border-b border-[#1B2232] px-2.5 flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden select-none"
    >
      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const tabToneClass =
          tab.status === 'ready'
            ? isActive
              ? 'bg-[#123828] border-[#34D399]/80 text-[#ECFDF5]'
              : 'bg-[#0C241B] border-[#1E5B42] text-[#A7F3D0] hover:border-[#34D399]/60 hover:text-white'
            : tab.status === 'rendering'
              ? 'bg-[#12263F] border-[#06B6D4]/75 text-[#E0F2FE]'
              : tab.status === 'queued'
                ? 'bg-[#2B210E] border-[#FBBF24]/60 text-[#FEF3C7]'
                : isActive
                  ? 'bg-[#172033] border-[#06B6D4]/55 text-white'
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
              <Loader2 className="w-3 h-3 text-[#22D3EE] animate-spin shrink-0" />
            ) : tab.status === 'queued' ? (
              <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
            ) : tab.status === 'ready' ? (
              <CheckCircle2 className="w-3 h-3 text-[#34D399] shrink-0" />
            ) : (
              <ImageIcon className="w-3 h-3 text-[#64748B] shrink-0" />
            )}

            <span className="truncate font-medium">
              {tab.title.replace(/[_]+/g, ' ').trim()}
            </span>

            {!isActive && activeMcpTool && aiActiveTabId === tab.tabId && (
              <span className="w-1.5 h-1.5 rounded-full bg-[#22D3EE] animate-pulse shrink-0" />
            )}

            {tab.engine && (
              <span className="text-[9.5px] font-mono uppercase text-[#67E8F9] shrink-0">
                {tab.engine === '3d-webgl' ? '3D' : '2D'}
              </span>
            )}

            {tab.finalOutputPath && tab.status !== 'rendering' && tab.status !== 'queued' && (
              <span className="text-[9px] font-mono uppercase bg-[#0F2920] text-[#34D399] px-1 rounded shrink-0">
                Exported
              </span>
            )}

            {tab.hasScene && tab.status !== 'rendering' && tab.status !== 'queued' && (
              <button
                type="button"
                title={tab.status === 'ready' ? 'Mark In Progress' : 'Mark Ready for Export'}
                onClick={(e) => {
                  e.stopPropagation();
                  void setTabStatus(tab.tabId, tab.status === 'ready' ? 'in_progress' : 'ready');
                }}
                className="opacity-0 group-hover:opacity-100 text-[9px] px-1 rounded bg-[#1E293B] text-[#CBD5E1] hover:text-white cursor-pointer"
              >
                {tab.status === 'ready' ? 'Draft' : 'Ready'}
              </button>
            )}

            {tabs.length > 1 && tab.status !== 'rendering' && tab.status !== 'queued' && (
              <button
                type="button"
                title="Close tab"
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.tabId);
                }}
                className="opacity-60 group-hover:opacity-100 hover:text-[#FCA5A5] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        );
      })}

      <button
        type="button"
        title="New Image Tab"
        onClick={() => void createTab()}
        className="w-6 h-6 rounded-md border border-dashed border-[#243049] text-[#64748B] hover:text-white hover:border-[#38BDF8] flex items-center justify-center shrink-0 cursor-pointer"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
