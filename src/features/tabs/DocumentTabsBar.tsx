import { TabStrip } from '../../components/ui/TabStrip';
import { revealActiveTab } from '../../components/ui/revealActiveTab';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftToLine, Check, FileCode2, Pencil, Plus, X } from 'lucide-react';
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
import { TabStatus } from '../../core/types';
import { isDocumentEmpty } from '../../lib/utils';
import { DocumentTabState, useStudioStore } from '../../store/useStudioStore';

interface TabStatusVisual {
  label: string;
  activeClass: string;
  inactiveClass: string;
  dotClass: string;
  iconClass: string;
}

const TAB_STATUS_VISUALS: Record<Exclude<TabStatus, 'none'>, TabStatusVisual> = {
  ready: {
    label: 'Ready',
    activeClass:
      'bg-[#1B253B] border-[#3B82F6]/65 border-t-2 border-t-[#3B82F6] shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.22)] text-[#FFFFFF]',
    inactiveClass:
      'bg-[#0D231B] border-[#184835] border-t-2 border-t-[#10B981]/80 text-[#A7F3D0] hover:text-[#FFFFFF] hover:bg-[#112D23]',
    dotClass: 'bg-[#10B981]',
    iconClass: 'text-[#34D399]',
  },
  in_progress: {
    label: 'In Progress',
    activeClass:
      'bg-[#1B253B] border-[#3B4C6E] border-t-2 border-t-[#3B82F6] shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.22)] text-[#FFFFFF]',
    inactiveClass:
      'bg-[#0F131C] border-[#1E2534] text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#161C29]',
    dotClass: 'bg-[#A855F7]',
    iconClass: 'text-[#C084FC]',
  },
  needs_attention: {
    label: 'Needs Attention',
    activeClass:
      'bg-[#1F1A10] border-[#F59E0B]/55 border-t-2 border-t-[#F59E0B] shadow-[inset_0_-2px_0_0_#60A5FA] text-[#FFFFFF]',
    inactiveClass:
      'bg-[#17130B] border-[#332712] border-t-2 border-t-[#F59E0B]/80 text-[#FCD34D] hover:text-[#FEF3C7] hover:bg-[#1F190E]',
    dotClass: 'bg-[#F59E0B]',
    iconClass: 'text-[#FBBF24]',
  },
};

const TAB_STATUS_MENU_OPTIONS: Array<{
  value: TabStatus;
  label: string;
  dotClass: string;
}> = [
  { value: 'ready', label: 'Ready for Export', dotClass: 'bg-[#10B981]' },
  { value: 'in_progress', label: 'In Progress', dotClass: 'bg-[#A855F7]' },
  { value: 'needs_attention', label: 'Needs Attention', dotClass: 'bg-[#F59E0B]' },
  { value: 'none', label: 'Clear Status', dotClass: 'bg-[#475569]' },
];

export const DocumentTabsBar: React.FC = () => {
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabId = useStudioStore((s) => s.activeTabId);
  const backgroundActivityTabIds = useStudioStore((s) => s.backgroundActivityTabIds);
  const activeDocument = useStudioStore((s) => s.document);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const switchDocumentTab = useStudioStore((s) => s.switchDocumentTab);
  const renameDocumentTab = useStudioStore((s) => s.renameDocumentTab);
  const moveDocumentTab = useStudioStore((s) => s.moveDocumentTab);
  const setDocumentTabStatus = useStudioStore((s) => s.setDocumentTabStatus);
  const closeDocumentTab = useStudioStore((s) => s.closeDocumentTab);

  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [pendingCloseTab, setPendingCloseTab] = useState<{ id: string; name: string } | null>(null);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ tabId: string; position: 'before' | 'after' } | null>(null);
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabMenuRef = useRef<HTMLDivElement | null>(null);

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

  useEffect(() => {
    if (!tabMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (tabMenuRef.current && !tabMenuRef.current.contains(e.target as Node)) {
        setTabMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabMenu(null);
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [tabMenu]);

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
    // Zero-nag instant close on blank/empty documents or tabs already exported since last edit
    if (isDocumentEmpty(targetDoc) || tab.exportedSinceLastEdit) {
      closeDocumentTab(tab.id);
      return;
    }
    setPendingCloseTab({ id: tab.id, name: targetDoc.name });
  };

  const computeDropPosition = (e: React.DragEvent<HTMLDivElement>): 'before' | 'after' => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return 'before';
    return e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
  };

  const handleTabDrop = (targetTabId: string, position: 'before' | 'after', fallbackDraggedId?: string) => {
    const sourceId = draggedTabId || fallbackDraggedId;
    setDraggedTabId(null);
    setDropTarget(null);
    if (!sourceId || sourceId === targetTabId) return;

    const fromIndex = tabs.findIndex((t) => t.id === sourceId);
    const targetIndex = tabs.findIndex((t) => t.id === targetTabId);
    if (fromIndex === -1 || targetIndex === -1) return;

    let toIndex = position === 'before' ? targetIndex : targetIndex + 1;
    if (fromIndex < toIndex) {
      toIndex -= 1;
    }
    if (toIndex !== fromIndex) {
      moveDocumentTab(sourceId, toIndex);
    }
  };

  const activeMenuTab = tabMenu ? tabs.find((t) => t.id === tabMenu.tabId) ?? null : null;

  return (
    <>
      <TabStrip active={activeTabId} select={id => switchDocumentTab(id, { userInitiated: true })}
        tabs={tabs.map(tab => ({ id: tab.id, name: tab.id === activeTabId ? activeDocument.name : tab.document.name }))}>
      <div
        ref={tabListRef}
        role="tablist"
        aria-label="Open Documents"
        className="h-9 shrink-0 bg-[#0C0F16] border-b border-[#1F2636] px-2 flex items-end justify-start gap-1 overflow-x-auto studio-scroll select-none"
      >
        {tabs.map((tab, tabIndex) => {
          const isActive = tab.id === activeTabId;
          const hasBgActivity = !isActive && Boolean(backgroundActivityTabIds[tab.id]);
          const isEditing = editingTabId === tab.id;
          const isDragging = draggedTabId === tab.id;
          const isDropBefore = dropTarget?.tabId === tab.id && dropTarget.position === 'before' && !isDragging;
          const isDropAfter = dropTarget?.tabId === tab.id && dropTarget.position === 'after' && !isDragging;
          const docName = isActive ? activeDocument.name : tab.document.name;
          const artboard = isActive ? activeDocument.artboard : tab.document.artboard;
          const tabStatus: TabStatus = tab.status ?? 'none';
          const statusVisual = tabStatus !== 'none' ? TAB_STATUS_VISUALS[tabStatus] : null;

          const tabSurfaceClass = statusVisual
            ? isActive
              ? statusVisual.activeClass
              : statusVisual.inactiveClass
            : isActive
              ? 'bg-[#1B253B] border-[#3B4C6E] border-t-2 border-t-[#3B82F6] shadow-[inset_0_-1px_0_0_rgba(255,255,255,0.22)] text-[#FFFFFF]'
              : 'bg-[#0F131C] border-[#1E2534] text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#161C29]';

          const iconColorClass = statusVisual
            ? statusVisual.iconClass
            : isActive
              ? 'text-[#60A5FA]'
              : hasBgActivity
                ? 'text-[#34D399]'
                : 'text-[#5F6C8A]';

          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={isActive ? 0 : -1}
              ref={isActive ? revealActiveTab : undefined}
              aria-selected={isActive}
              data-tab-status={tabStatus}
              draggable={!isEditing && tabs.length > 1}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const clampedX = Math.min(e.clientX, Math.max(12, window.innerWidth - 200));
                const clampedY = Math.min(e.clientY, Math.max(12, window.innerHeight - 230));
                setTabMenu({ tabId: tab.id, x: clampedX, y: clampedY });
              }}
              onDragStart={(e) => {
                if (isEditing) {
                  e.preventDefault();
                  return;
                }
                setTabMenu(null);
                setDraggedTabId(tab.id);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', tab.id);
                }
              }}
              onDragOver={(e) => {
                if (!draggedTabId && !e.dataTransfer?.types?.includes('text/plain')) return;
                e.preventDefault();
                if (e.dataTransfer) {
                  e.dataTransfer.dropEffect = 'move';
                }
                if (draggedTabId === tab.id) {
                  if (dropTarget) setDropTarget(null);
                  return;
                }
                const pos = computeDropPosition(e);
                if (dropTarget?.tabId !== tab.id || dropTarget.position !== pos) {
                  setDropTarget({ tabId: tab.id, position: pos });
                }
              }}
              onDragLeave={(e) => {
                if (dropTarget?.tabId === tab.id && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropTarget(null);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const pos = dropTarget?.tabId === tab.id ? dropTarget.position : computeDropPosition(e);
                const dtId = e.dataTransfer?.getData('text/plain') || undefined;
                handleTabDrop(tab.id, pos, dtId);
              }}
              onDragEnd={() => {
                setDraggedTabId(null);
                setDropTarget(null);
              }}
              onKeyDown={(e) => {
                if (isEditing || !e.altKey) return;
                if (e.key === 'ArrowLeft' && tabIndex > 0) {
                  e.preventDefault();
                  moveDocumentTab(tab.id, tabIndex - 1);
                } else if (e.key === 'ArrowRight' && tabIndex < tabs.length - 1) {
                  e.preventDefault();
                  moveDocumentTab(tab.id, tabIndex + 1);
                }
              }}
              onClick={() => {
                if (tabMenu) setTabMenu(null);
                if (!isActive) switchDocumentTab(tab.id, { userInitiated: true });
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                beginRename(tab.id, docName);
              }}
              className={`group relative h-7 max-w-[230px] min-w-[120px] px-2 rounded-t-md border border-b-0 flex items-center gap-1.5 text-[11px] transition-colors cursor-pointer shrink-0 ${tabSurfaceClass} ${
                isDragging ? 'opacity-45' : ''
              } ${isDropBefore ? 'ring-0 shadow-[-2px_0_0_0_#3B82F6]' : ''} ${
                isDropAfter ? 'ring-0 shadow-[2px_0_0_0_#3B82F6]' : ''
              }`}
            >
              {statusVisual ? (
                <span
                  title={`Status: ${statusVisual.label} (right-click tab to change)`}
                  aria-label={`Tab status: ${statusVisual.label}`}
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusVisual.dotClass}`}
                />
              ) : (
                <span className="relative inline-flex shrink-0">
                  <FileCode2 className={`w-3 h-3 shrink-0 ${iconColorClass}`} />
                  {hasBgActivity && (
                    <span
                      title="Updated by AI in background"
                      aria-label="Updated by AI in background"
                      className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-[#34D399] ring-1 ring-[#0F131C]"
                    />
                  )}
                </span>
              )}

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
                  title={
                    statusVisual
                      ? `${statusVisual.label} • Drag to reorder • Double-click to rename • Right-click for options`
                      : 'Drag to reorder • Double-click to rename • Right-click for status (Alt+←/→ to move)'
                  }
                  className={`flex-1 min-w-0 truncate text-left ${isActive ? 'font-semibold text-white' : 'font-medium'}`}
                >
                  {docName.replace(/_+/g, ' ')}
                </span>
              )}

              <span className="text-[9px] font-mono tabular-nums text-[#64708C] shrink-0 hidden sm:inline">
                {artboard.width}×{artboard.height}
              </span>

              {tabStatus === 'ready' && (
                <span
                  title="Ready for Export"
                  aria-label="Ready for Export"
                  className="px-1.5 py-0.5 rounded bg-[#0D2B20] border border-[#10B981]/50 text-[#34D399] text-[9px] font-mono font-semibold uppercase tracking-wide leading-none shrink-0"
                >
                  READY
                </span>
              )}

              <StudioTooltip
                content={tabs.length > 1 ? 'Close tab' : 'Close tab and open blank canvas'}
                side="bottom"
              >
                <button
                  type="button"
                  aria-label={`Close ${docName}`}
                  draggable={false}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRequestCloseTab(tab);
                  }}
                  className={`w-4 h-4 rounded flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'text-[#CBD5E1] hover:text-white hover:bg-[#3B4760]'
                      : 'text-[#5F6C8A] opacity-55 group-hover:opacity-100 hover:text-white hover:bg-[#232C42]'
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
            className="mb-1 h-6 w-6 rounded border border-dashed border-[#242E42] hover:border-[#3B82F6]/70 flex items-center justify-center text-[#64748B] hover:text-white transition-colors cursor-pointer shrink-0 ml-0.5"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </StudioTooltip>
      </div>

      </TabStrip>
      {tabMenu && activeMenuTab && (
        <div
          ref={tabMenuRef}
          role="menu"
          aria-label="Tab options"
          style={{ left: tabMenu.x, top: tabMenu.y }}
          className="fixed z-50 w-48 rounded-lg border border-[#242C40] bg-[#111622] py-1 shadow-xl text-[11px] text-[#DCE4F5]"
        >
          <div className="px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider text-[#64708C]">
            Tab Status
          </div>
          {TAB_STATUS_MENU_OPTIONS.map((opt) => {
            const isSelected = (activeMenuTab.status ?? 'none') === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitem"
                onClick={() => {
                  setDocumentTabStatus({ tabId: activeMenuTab.id, status: opt.value });
                  setTabMenu(null);
                }}
                className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-[#1A2234] transition-colors cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${opt.dotClass}`} />
                  <span>{opt.label}</span>
                </span>
                {isSelected && <Check className="w-3 h-3 text-[#60A5FA]" />}
              </button>
            );
          })}

          <div className="my-1 border-t border-[#1F2636]" />

          {tabs.length > 1 && tabs[0]?.id !== activeMenuTab.id && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                moveDocumentTab(activeMenuTab.id, 0);
                setTabMenu(null);
              }}
              className="w-full px-2.5 py-1.5 flex items-center gap-2 text-left hover:bg-[#1A2234] transition-colors cursor-pointer"
            >
              <ArrowLeftToLine className="w-3 h-3 text-[#8B97B4]" />
              <span>Move to Front</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const targetName =
                activeMenuTab.id === activeTabId ? activeDocument.name : activeMenuTab.document.name;
              setTabMenu(null);
              beginRename(activeMenuTab.id, targetName);
            }}
            className="w-full px-2.5 py-1.5 flex items-center gap-2 text-left hover:bg-[#1A2234] transition-colors cursor-pointer"
          >
            <Pencil className="w-3 h-3 text-[#8B97B4]" />
            <span>Rename Tab</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = activeMenuTab;
              setTabMenu(null);
              handleRequestCloseTab(target);
            }}
            className="w-full px-2.5 py-1.5 flex items-center gap-2 text-left text-[#FCA5A5] hover:bg-[#2A171C] transition-colors cursor-pointer"
          >
            <X className="w-3 h-3" />
            <span>Close Tab</span>
          </button>
        </div>
      )}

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
                ? `"${pendingCloseTab.name}" has not been exported yet since your last edit. Close anyway? You can still reopen it from the Gallery later, though this tab's undo history will reset.`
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
