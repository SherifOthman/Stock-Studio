import { TabStrip } from '../components/ui/TabStrip';
import { revealActiveTab } from '../components/ui/revealActiveTab';
import React, { useMemo } from 'react';
import { Clock, Film, Loader2, Plus, X } from 'lucide-react';
import type { VideoTabSummary } from './types';
import { useVideoStudioStore } from './useVideoStudioStore';

function getTabSortPriority(tab: VideoTabSummary, isRenderingOrQueued: boolean): number {
  if (tab.status === 'rendering' || isRenderingOrQueued) return 0;
  if (tab.status === 'queued') return 1;
  if (tab.status === 'ready') return 2;
  return 3;
}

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
  const cancelRender = useVideoStudioStore((s) => s.cancelRender);

  // Auto-sort: rendering/queued -> ready -> in_progress (stable order within each group)
  const orderedTabs = useMemo(() => {
    const busyTabIds = new Set(
      exportQueue
        .filter((q) => q.status === 'rendering' || q.status === 'queued')
        .map((q) => q.tabId)
    );
    return tabs
      .map((tab, index) => ({ tab, index }))
      .sort((a, b) => {
        const diff =
          getTabSortPriority(a.tab, busyTabIds.has(a.tab.tabId)) -
          getTabSortPriority(b.tab, busyTabIds.has(b.tab.tabId));
        return diff !== 0 ? diff : a.index - b.index;
      })
      .map((entry) => entry.tab);
  }, [tabs, exportQueue]);

  return (
    <TabStrip active={activeTabId} select={switchTab}
      tabs={orderedTabs.map(tab => ({ id: tab.tabId, name: tab.title }))}>
    <div
      role="tablist"
      aria-label="Open Video Tabs"
      onWheel={(e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.currentTarget.scrollLeft += e.deltaY;
        }
      }}
      className="h-9 shrink-0 bg-[#0C0F16] border-b border-[#1F2636] px-2 flex items-end gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden select-none"
    >
      {orderedTabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const activeJob = exportQueue.find(
          (q) => q.tabId === tab.tabId && (q.status === 'rendering' || q.status === 'queued')
        );
        const isRendering = tab.status === 'rendering' || activeJob?.status === 'rendering';
        const isQueued = !isRendering && (tab.status === 'queued' || activeJob?.status === 'queued');
        const isBusy = isRendering || isQueued;
        const isReady = !isBusy && tab.status === 'ready';
        const pct =
          activeJob && activeJob.totalFrames > 0
            ? Math.min(100, Math.round((activeJob.frame / activeJob.totalFrames) * 100))
            : 0;

        const tabToneClass = isBusy
          ? isActive
            ? 'bg-[#281C0B] border-[#F59E0B]/80 border-t-2 border-t-[#FBBF24] text-white'
            : 'bg-[#281C0B] border-[#F59E0B]/60 border-t-2 border-t-[#F59E0B]/70 text-[#FDE68A] hover:bg-[#33230E]'
          : isActive
            ? isReady
              ? 'bg-[#1B253B] border-[#38BDF8]/65 border-t-2 border-t-[#38BDF8] text-white shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.22)]'
              : 'bg-[#1B253B] border-[#3B4C6E] border-t-2 border-t-[#38BDF8] text-white shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.22)]'
            : isReady
              ? 'bg-[#0D231B] border-[#184835] border-t-2 border-t-[#10B981]/80 text-[#A7F3D0] hover:bg-[#112D23] hover:text-white'
              : 'bg-[#0F131C] border-[#1E2534] text-[#8B97B4] hover:bg-[#161C29] hover:text-[#E6ECF8]';

        return (
          <div
            key={tab.tabId}
            role="tab"
            title={tab.title.replace(/_+/g, ' ')}
            tabIndex={0}
            onKeyDown={e => {
              if (e.target !== e.currentTarget || !['Enter', ' '].includes(e.key)) return;
              e.preventDefault();
              e.stopPropagation();
              void switchTab(tab.tabId);
            }}
            ref={isActive ? revealActiveTab : undefined}
            aria-selected={isActive}
            data-tab-status={isRendering ? 'rendering' : isQueued ? 'queued' : tab.status}
            onClick={() => void switchTab(tab.tabId)}
            className={`group relative overflow-hidden h-7 max-w-[248px] min-w-[120px] px-2.5 rounded-t-md border border-b-0 flex items-center gap-1.5 text-[11px] cursor-pointer transition-colors shrink-0 ${tabToneClass}`}
          >
            {isRendering ? (
              <Loader2 className="w-3 h-3 text-[#FBBF24] animate-spin shrink-0" />
            ) : isQueued ? (
              <Clock className="w-3 h-3 text-[#FBBF24] shrink-0" />
            ) : isReady ? (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-[#10B981] shrink-0"
              />
            ) : (
              <Film
                className={`w-3 h-3 shrink-0 ${isActive ? 'text-[#38BDF8]' : 'text-[#64748B]'}`}
              />
            )}

            <span className={`truncate flex-1 min-w-0 ${isActive ? 'font-semibold' : 'font-medium'}`}>
              {tab.title.replace(/[_]+/g, ' ').trim()}
            </span>

            {!isActive && activeMcpTool && aiActiveTabId === tab.tabId && (
              <span
                title="AI is currently working in this background tab"
                className="w-1.5 h-1.5 rounded-full bg-[#38BDF8] animate-pulse shrink-0"
              />
            )}

            {tab.engine && !isBusy && (
              <span className="text-[9.5px] font-mono uppercase text-[#7DD3FC]/85 shrink-0">
                {tab.engine === '3d-webgl' ? '3D' : '2D'}
              </span>
            )}

            {isBusy && (
              <span className="text-[9.5px] font-mono tabular-nums text-[#FCD34D] shrink-0">
                {isRendering ? `${pct}%` : 'Queued'}
              </span>
            )}

            {isBusy && activeJob && (
              <button
                type="button"
                aria-label={`Cancel export ${tab.title}`}
                title="Cancel export"
                onClick={(e) => {
                  e.stopPropagation();
                  void cancelRender({ jobId: activeJob.jobId, tier: 'final' });
                }}
                className="w-4 h-4 rounded flex items-center justify-center text-[#FBBF24] hover:text-white hover:bg-[#92400E]/60 cursor-pointer shrink-0"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            )}

            {isReady && (
              <button
                type="button"
                title="Click to return to draft"
                onClick={(e) => {
                  e.stopPropagation();
                  void setTabStatus(tab.tabId, 'in_progress');
                }}
                className="px-1.5 py-0.5 rounded bg-[#0D2B20] border border-[#10B981]/50 text-[#34D399] hover:bg-[#123D2D] text-[9px] font-mono font-semibold uppercase tracking-wide leading-none cursor-pointer shrink-0"
              >
                {tab.auditStatus === 'pass' ? 'Checked' : tab.auditStatus === 'fail' ? 'Failed' : 'Needs review'}
              </button>
            )}

            {!isReady && tab.hasScene && !isBusy && (
              <button
                type="button"
                title={tab.auditStatus === 'pass' ? 'Approve after visual review' : 'Run and pass the audit first'}
                disabled={tab.auditStatus !== 'pass'}
                onClick={(e) => {
                  e.stopPropagation();
                  void setTabStatus(tab.tabId, 'ready');
                }}
                className="vm-approval px-1.5 py-0.5 rounded bg-[#141D2D] border border-[#24324A] text-[#94A3B8] hover:text-[#34D399] hover:border-[#10B981]/50 text-[9px] font-mono uppercase leading-none cursor-pointer transition-opacity shrink-0"
              >
                {tab.auditStatus === 'pass' ? 'Approve' : 'Draft'}
              </button>
            )}

            {tab.hasFinal && !isBusy && !isReady && (
              <span
                title="Already exported"
                className="text-[9px] font-mono uppercase bg-[#0F2920] text-[#34D399] px-1 py-0.5 rounded leading-none shrink-0"
              >
                Done
              </span>
            )}

            {(tabs.length > 1 || tab.hasScene) && !isBusy && (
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

            {isBusy && (
              <span
                aria-hidden="true"
                className="absolute bottom-0 left-0 h-[2px] bg-[#F59E0B] transition-all duration-300"
                style={{ width: `${Math.max(isRendering ? 8 : 4, pct)}%` }}
              />
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={() => void createTab()}
        aria-label="New Video Tab"
        title="New Video Tab"
        className="mb-1 h-6 w-6 rounded border border-dashed border-[#242E42] hover:border-[#38BDF8]/70 text-[#64748B] hover:text-white inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
    </TabStrip>
  );
};
