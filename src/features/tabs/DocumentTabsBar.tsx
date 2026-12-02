import React, { useEffect, useRef, useState } from 'react';
import { FileCode2, Plus, X } from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/shadcn/alert-dialog';
import { isDocumentEmpty } from '../../lib/utils';
import { DocumentTabState, useStudioStore } from '../../store/useStudioStore';

export const DocumentTabsBar: React.FC = () => {
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabId = useStudioStore((s) => s.activeTabId);
  const backgroundActivityTabIds = useStudioStore((s) => s.backgroundActivityTabIds);
  const activeDocument = useStudioStore((s) => s.document);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const switchDocumentTab = useStudioStore((s) => s.switchDocumentTab);
  const renameDocumentTab = useStudioStore((s) => s.renameDocumentTab);
  const closeDocumentTab = useStudioStore((s) => s.closeDocumentTab);

  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [pendingCloseTab, setPendingCloseTab] = useState<{ id: string; name: string } | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > 0 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheel);
    };
  }, []);

  const beginRename = (tabId: string, currentName: string) => {
    setEditingTabId(tabId);
    setDraftName(currentName);
  };

  const commitRename = (tabId: string) => {
    const trimmed = draftName.trim();
    setEditingTabId(null);
    if (trimmed) {
      renameDocumentTab(tabId, trimmed);
    }
  };

  const handleRequestCloseTab = (tab: DocumentTabState) => {
    const targetDoc = tab.id === activeTabId ? activeDocument : tab.document;
    // Zero-nag instant close on blank/empty documents
    if (isDocumentEmpty(targetDoc)) {
      closeDocumentTab(tab.id);
      return;
    }
    setPendingCloseTab({ id: tab.id, name: targetDoc.name });
  };

  return (
    <>
      <div
        ref={tabListRef}
        role="tablist"
        aria-label="Open Documents"
        className="h-8 shrink-0 bg-[#0C0F16] border-b border-[#1F2636] px-1.5 flex items-center justify-start gap-1 overflow-x-auto studio-scroll select-none"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const hasBgActivity = !isActive && Boolean(backgroundActivityTabIds[tab.id]);
          const isEditing = editingTabId === tab.id;
          const docName = isActive ? activeDocument.name : tab.document.name;
          const artboard = isActive ? activeDocument.artboard : tab.document.artboard;

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              onClick={() => {
                if (!isActive) switchDocumentTab(tab.id, { userInitiated: true });
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                beginRename(tab.id, docName);
              }}
              className={`group h-7 max-w-[220px] min-w-[120px] px-2 rounded-t-md border border-b-0 flex items-center gap-1.5 text-[11px] transition-colors cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-[#151A25] border-[#263046] border-t-2 border-t-[#3B82F6] text-[#F8FAFC]'
                  : 'bg-[#0F131C] border-transparent text-[#8B97B4] hover:text-[#DCE4F5] hover:bg-[#131824]'
              }`}
            >
              <span className="relative inline-flex shrink-0">
                <FileCode2
                  className={`w-3 h-3 shrink-0 ${isActive ? 'text-[#60A5FA]' : hasBgActivity ? 'text-[#34D399]' : 'text-[#5F6C8A]'}`}
                />
                {hasBgActivity && (
                  <span
                    title="Updated by AI in background"
                    aria-label="Updated by AI in background"
                    className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-[#34D399] ring-1 ring-[#0F131C] animate-pulse"
                  />
                )}
              </span>

              {isEditing ? (
                <input
                  autoFocus
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={() => commitRename(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRename(tab.id);
                    if (e.key === 'Escape') setEditingTabId(null);
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="flex-1 min-w-0 h-5 px-1 bg-[#090C12] border border-[#3B82F6] rounded text-[11px] text-white focus:outline-none"
                />
              ) : (
                <span
                  title="Double-click to rename document"
                  className="flex-1 min-w-0 truncate font-medium text-left"
                >
                  {docName}
                </span>
              )}

              <span className="text-[9px] font-mono tabular-nums text-[#64708C] shrink-0 hidden sm:inline">
                {artboard.width}×{artboard.height}
              </span>

              <StudioTooltip
                content={tabs.length > 1 ? 'Close tab' : 'Close tab and open blank canvas'}
                side="bottom"
              >
                <button
                  type="button"
                  aria-label={`Close ${docName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRequestCloseTab(tab);
                  }}
                  className={`w-4 h-4 rounded flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'text-[#7D89A6] hover:text-white hover:bg-[#232C42]'
                      : 'text-[#5F6C8A] opacity-60 group-hover:opacity-100 hover:text-white hover:bg-[#232C42]'
                  }`}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </StudioTooltip>
            </div>
          );
        })}

        <StudioTooltip content="New blank document tab" side="bottom">
          <button
            type="button"
            aria-label="New blank document tab"
            onClick={() => createDocumentTab()}
            className="h-6 w-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#171C29] transition-colors cursor-pointer shrink-0 ml-0.5"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </StudioTooltip>
      </div>

      <AlertDialog
        open={pendingCloseTab !== null}
        onOpenChange={(open) => {
          if (!open) setPendingCloseTab(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close Tab?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingCloseTab
                ? `Close "${pendingCloseTab.name}"? You can reopen it anytime, though this tab's undo history will reset.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="rounded-md bg-[#0E1729] border border-[#223659] px-3 py-2 text-[11px] text-[#93C5FD]">
            Your project is automatically saved in the Gallery and will not be deleted.
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Open</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingCloseTab) {
                  closeDocumentTab(pendingCloseTab.id);
                }
                setPendingCloseTab(null);
              }}
            >
              Close Tab
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
