import React, { useState } from 'react';
import { FileCode2, Plus, X } from 'lucide-react';
import { ConfirmDialog, StudioTooltip } from '../../components/ui/Primitives';
import { extractLayers } from '../../core/document/svgEngine';
import { StudioDocument } from '../../core/types';
import { DocumentTabState, useStudioStore } from '../../store/useStudioStore';

function isTabNonEmpty(
  tab: DocumentTabState,
  activeTabId: string,
  activeDoc: StudioDocument
): boolean {
  const doc = tab.id === activeTabId ? activeDoc : tab.document;
  try {
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    if (layers.length === 0) return false;
    if (layers.length > 1) return true;
    const only = layers[0];
    // Treat a fresh blank canvas containing only the default BG_Backdrop rect as empty
    if (only.id === 'BG_Backdrop' && only.childIds.length === 0 && only.elementCount <= 1) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export const DocumentTabsBar: React.FC = () => {
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabId = useStudioStore((s) => s.activeTabId);
  const activeDocument = useStudioStore((s) => s.document);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const switchDocumentTab = useStudioStore((s) => s.switchDocumentTab);
  const renameDocumentTab = useStudioStore((s) => s.renameDocumentTab);
  const closeDocumentTab = useStudioStore((s) => s.closeDocumentTab);

  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [pendingCloseTab, setPendingCloseTab] = useState<{ id: string; name: string } | null>(null);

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
    if (isTabNonEmpty(tab, activeTabId, activeDocument)) {
      const displayName = tab.id === activeTabId ? activeDocument.name : tab.document.name;
      setPendingCloseTab({ id: tab.id, name: displayName });
    } else {
      closeDocumentTab(tab.id);
    }
  };

  return (
    <>
      <div
        role="tablist"
        aria-label="Open Documents"
        className="h-8 shrink-0 bg-[#0E1119] border-b border-[#242B3D] px-1.5 flex items-center gap-1 overflow-x-auto studio-scroll select-none"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isEditing = editingTabId === tab.id;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              onClick={() => {
                if (!isActive) switchDocumentTab(tab.id);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                beginRename(tab.id, tab.document.name);
              }}
              className={`group h-7 max-w-[210px] min-w-[116px] px-2 rounded-t-md border border-b-0 flex items-center gap-1.5 text-[11px] transition-colors cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-[#171C2B] border-[#2C354D] border-t-2 border-t-[#4F7CFF] text-white'
                  : 'bg-[#111520] border-transparent text-[#8B97B4] hover:text-[#D5DDF0] hover:bg-[#151A28]'
              }`}
            >
              <FileCode2
                className={`w-3 h-3 shrink-0 ${isActive ? 'text-[#60A5FA]' : 'text-[#5F6C8A]'}`}
              />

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
                  className="flex-1 min-w-0 h-5 px-1 bg-[#0B0D12] border border-[#4F7CFF] rounded text-[11px] text-white focus:outline-none"
                />
              ) : (
                <span
                  title="Double-click to rename document"
                  className="flex-1 min-w-0 truncate font-medium"
                >
                  {tab.document.name}
                </span>
              )}

              <span className="text-[9px] font-mono tabular-nums text-[#64708C] shrink-0 hidden sm:inline">
                {tab.document.artboard.width}×{tab.document.artboard.height}
              </span>

              <StudioTooltip
                content={tabs.length > 1 ? 'Close tab' : 'Close tab and open blank canvas'}
                side="bottom"
              >
                <button
                  type="button"
                  aria-label={`Close ${tab.document.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRequestCloseTab(tab);
                  }}
                  className={`w-4 h-4 rounded flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'text-[#7D89A6] hover:text-white hover:bg-[#242D45]'
                      : 'text-[#5F6C8A] opacity-60 group-hover:opacity-100 hover:text-white hover:bg-[#242D45]'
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
            className="h-6 w-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer shrink-0 ml-0.5"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </StudioTooltip>
      </div>

      <ConfirmDialog
        open={pendingCloseTab !== null}
        onClose={() => setPendingCloseTab(null)}
        onConfirm={() => {
          if (pendingCloseTab) {
            closeDocumentTab(pendingCloseTab.id);
          }
          setPendingCloseTab(null);
        }}
        title="Close Tab?"
        description={
          pendingCloseTab
            ? `Close "${pendingCloseTab.name}"? You can reopen it anytime, though this tab's undo history will reset.`
            : ''
        }
        note="Your project is automatically saved in the Gallery and will not be deleted."
        confirmLabel="Close Tab"
        cancelLabel="Keep Open"
        variant="primary"
      />
    </>
  );
};
