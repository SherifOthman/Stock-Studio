import { FolderOpen, Images, X } from 'lucide-react';
import { useEffect } from 'react';
import { defaultBridgeAdapter } from './adapters/bridgeAdapter';
import { openUnifiedReviewFolder } from './utils/unifiedBackup';
import { StudioTooltipProvider } from './components/ui/Primitives';
import { UnifiedBackupDialog } from './components/ui/UnifiedBackupDialog';
import { ENABLE_MOTION_STUDIO } from './core/config/features';
import { CanvasStage } from './features/canvas/CanvasStage';
import { LayerContextMenu } from './features/contextMenu/LayerContextMenu';
import { ExportDialog } from './features/export/ExportDialog';
import { ProjectGalleryModal } from './features/gallery/ProjectGalleryModal';
import { RawSvgDialog } from './features/header/RawSvgDialog';
import { StudioHeader } from './features/header/StudioHeader';
import { RightInspector } from './features/inspector/RightInspector';
import { DocumentTabsBar } from './features/tabs/DocumentTabsBar';
import { MotionTimeline } from './features/timeline/MotionTimeline';
import { defaultImageBridgeAdapter } from './image/imageBridgeAdapter';
import { ImageRenderRunnerPage } from './image/ImageRenderRunnerPage';
import { ImageStudioWorkspace } from './image/ImageStudioWorkspace';
import { useImageStudioStore } from './image/useImageStudioStore';
import { useStudioStore } from './store/useStudioStore';
import { useVideoStudioStore } from './video/useVideoStudioStore';
import { useWorkspaceStore } from './video/useWorkspaceStore';
import { defaultVideoBridgeAdapter } from './video/videoBridgeAdapter';
import { VideoRenderRunnerPage } from './video/VideoRenderRunnerPage';
import { VideoStudioWorkspace } from './video/VideoStudioWorkspace';

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'file',
  'color',
  'image',
]);

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

export default function App() {
  const isRenderRunner =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('renderRunner') === '1';
  const isImageRenderRunner =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('renderImageRunner') === '1';
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const initialize = useStudioStore((s) => s.initialize);
  const mode = useStudioStore((s) => s.mode);
  const toastNotice = useStudioStore((s) => s.toastNotice);
  const inspectionBanner = useStudioStore((s) => s.inspectionBanner);
  const openInspectionFolder = useStudioStore((s) => s.openInspectionFolder);
  const dismissInspectionBanner = useStudioStore((s) => s.dismissInspectionBanner);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);

  // Keep ALL THREE studio WebSocket bridges (4110 SVG, 4120 Video, 4130 Image) and their
  // store-level command handlers alive at app root regardless of which workspace tab is visible.
  useEffect(() => {
    if (isRenderRunner || isImageRenderRunner) return;
    void initialize();
    useVideoStudioStore.getState().activateBridge();
    useImageStudioStore.getState().initBridge();
  }, [initialize, isRenderRunner, isImageRenderRunner]);

  // Nudge the newly focused studio bridge immediately on workspace change and reset transient drawers.
  useEffect(() => {
    if (isRenderRunner || isImageRenderRunner) return;
    if (activeWorkspace === 'svg') {
      defaultBridgeAdapter.ensureConnectedNow();
    } else if (activeWorkspace === 'video') {
      if (!defaultVideoBridgeAdapter.isConnected()) {
        defaultVideoBridgeAdapter.startAutoConnect();
      }
    } else if (activeWorkspace === 'image') {
      if (!defaultImageBridgeAdapter.isConnected()) {
        void defaultImageBridgeAdapter.connect({ retry: true }).catch(() => {});
      }
    }
    if (activeWorkspace !== 'image') {
      useImageStudioStore.getState().setMcpDrawerOpen(false);
    }
  }, [activeWorkspace, isRenderRunner, isImageRenderRunner]);

  // Listen to Unified Hub corridor switches (`select_studio`) when running under Vite dev server
  useEffect(() => {
    if (isRenderRunner || isImageRenderRunner || typeof EventSource === 'undefined') return;
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/hub-workspace/stream');
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { studio?: string };
          if (
            useWorkspaceStore.getState().followAiGlobal &&
            (msg.studio === 'svg' || msg.studio === 'video' || msg.studio === 'image')
          ) {
            useWorkspaceStore.getState().setActiveWorkspace(msg.studio);
            if (msg.studio === 'svg') {
              defaultBridgeAdapter.ensureConnectedNow();
            } else if (msg.studio === 'video' && !defaultVideoBridgeAdapter.isConnected()) {
              defaultVideoBridgeAdapter.startAutoConnect();
            } else if (msg.studio === 'image' && !defaultImageBridgeAdapter.isConnected()) {
              void defaultImageBridgeAdapter.connect({ retry: true }).catch(() => {});
            }
          }
        } catch { /* ignore */ }
      };
    } catch { /* ignore */ }
    return () => {
      try { es?.close(); } catch { /* ignore */ }
    };
  }, [isRenderRunner, isImageRenderRunner]);

  // Lightweight navigation guard ONLY while an active MCP edit is running
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const state = useStudioStore.getState();
      const isMcpEditing =
        state.activeMcpRequestCount > 0 ||
        (state.lastMcpEditAt !== null && Date.now() - state.lastMcpEditAt < 4000);
      if (isMcpEditing) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Streamlined AI Vector Companion keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (useWorkspaceStore.getState().activeWorkspace !== 'svg') return;
      if (isTextEntryTarget(e.target)) return;

      const state = useStudioStore.getState();
      const meta = e.metaKey || e.ctrlKey;
      const code = e.code;

      const isAnyModalOpen =
        state.exportOpen ||
        state.galleryOpen ||
        state.rawSvgOpen ||
        state.shortcutsOpen ||
        state.playgroundOpen ||
        (e.target instanceof Element && Boolean(e.target.closest('[role="dialog"]')));

      // Escape: close popovers/modals, exit isolation/solo, or clear selection
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (state.contextMenu) state.closeContextMenu();
        else if (state.shortcutsOpen) state.setShortcutsOpen(false);
        else if (state.rawSvgOpen) state.setRawSvgOpen(false);
        else if (state.galleryOpen) state.setGalleryOpen(false);
        else if (state.exportOpen) state.setExportOpen(false);
        else if (state.playgroundOpen) state.setPlaygroundOpen(false);
        else if (state.isolatedLayerIds.length > 0) {
          state.clearSoloLayers();
        } else if (state.isolatedGroupId) {
          const exitingGroupId = state.isolatedGroupId;
          const exitingMeta = state.layers.find((l) => l.id === exitingGroupId);
          state.setIsolatedGroupId(exitingMeta?.parentId ?? null);
          state.setSelectedLayerId(exitingGroupId);
        } else {
          state.clearSelection();
        }
        return;
      }

      // Suspend all canvas-level shortcuts (Tab, Delete/Backspace, Undo/Redo, Copy/Paste, Zoom) while a modal is open
      if (isAnyModalOpen) return;

      // Ctrl/Cmd + Z (Undo) | Ctrl/Cmd + Shift + Z or Ctrl/Cmd + Y (Redo)
      if (meta && !e.altKey && (code === 'KeyZ' || e.key.toLowerCase() === 'z')) {
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (meta && !e.altKey && !e.shiftKey && (code === 'KeyY' || e.key.toLowerCase() === 'y')) {
        e.preventDefault();
        redo();
        return;
      }

      // Ctrl/Cmd + C : Copy selected layer(s) | Ctrl/Cmd + V : Paste layer(s) across tabs
      if (meta && !e.altKey && !e.shiftKey && code === 'KeyC') {
        if (state.selectedLayerIds.length > 0) {
          e.preventDefault();
          state.copySelectedLayers();
        }
        return;
      }
      if (meta && !e.altKey && !e.shiftKey && code === 'KeyV') {
        if (state.clipboardLayers.length > 0) {
          e.preventDefault();
          void state.pasteClipboardLayers();
        }
        return;
      }

      // Tab / Shift+Tab : Toggle Right Inspector
      if (e.key === 'Tab' && !meta && !e.altKey) {
        e.preventDefault();
        state.toggleRightDock();
        return;
      }

      // ? : Toggle shortcuts popover
      if (e.key === '?') {
        e.preventDefault();
        state.setShortcutsOpen(!state.shortcutsOpen);
        return;
      }

      // Ctrl/Cmd + 0 : Fit artboard to view | Ctrl/Cmd + =/- : Zoom In / Out
      if (meta && (e.key === '0' || code === 'Digit0')) {
        e.preventDefault();
        state.resetViewport();
        return;
      }
      if (meta && (e.key === '=' || e.key === '+' || code === 'Equal' || code === 'NumpadAdd')) {
        e.preventDefault();
        state.setViewport({ zoom: state.zoom * 1.2 });
        return;
      }
      if (meta && (e.key === '-' || e.key === '_' || code === 'Minus' || code === 'NumpadSubtract')) {
        e.preventDefault();
        state.setViewport({ zoom: state.zoom / 1.2 });
        return;
      }

      // Delete / Backspace : Delete selected unlocked layer(s)
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (e.defaultPrevented) return;
        const unlocked = state.selectedLayerIds.filter(
          (id) => !state.layers.find((l) => l.id === id)?.locked
        );
        if (unlocked.length > 0) {
          e.preventDefault();
          void state.runAtomicAction(async () => {
            for (const id of unlocked) {
              await state.dispatchCommand({ type: 'delete_layer', layerId: id }, 'ui');
            }
          });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

  if (isRenderRunner) {
    return <VideoRenderRunnerPage />;
  }

  if (isImageRenderRunner) {
    return <ImageRenderRunnerPage />;
  }

  if (activeWorkspace === 'video') {
    return (
      <StudioTooltipProvider>
        <VideoStudioWorkspace />
        <UnifiedBackupDialog />
      </StudioTooltipProvider>
    );
  }

  if (activeWorkspace === 'image') {
    return (
      <StudioTooltipProvider>
        <ImageStudioWorkspace />
        <UnifiedBackupDialog />
      </StudioTooltipProvider>
    );
  }

  return (
    <StudioTooltipProvider>
      <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0B0D12] text-[#E6ECF8]">
        <StudioHeader />

        <div className="relative flex-1 min-h-0 flex overflow-hidden">
          <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative">
            <DocumentTabsBar />
            <CanvasStage />
            {ENABLE_MOTION_STUDIO && mode === 'motion' && <MotionTimeline />}

            {inspectionBanner && (
              <div
                role="status"
                aria-live="polite"
                className="fixed bottom-16 left-1/2 -translate-x-1/2 z-[125] flex items-center gap-3 px-3.5 py-2 rounded-lg bg-[#11151C]/96 border border-[#3B82F6]/60 shadow-[0_14px_40px_rgba(0,0,0,0.72)] text-xs text-[#F8FAFC]"
              >
                <Images className="w-4 h-4 text-[#60A5FA] shrink-0" />
                <span className="font-medium whitespace-nowrap">
                  AI prepared {inspectionBanner.count} inspection shot
                  {inspectionBanner.count === 1 ? '' : 's'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void openInspectionFolder();
                    void openUnifiedReviewFolder();
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#2563EB] hover:bg-[#3B82F6] text-white font-medium text-[11px] transition-colors cursor-pointer whitespace-nowrap"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  Open Folder
                </button>
                <button
                  type="button"
                  onClick={dismissInspectionBanner}
                  aria-label="Dismiss inspection banner"
                  className="p-0.5 rounded text-[#94A3B8] hover:text-white hover:bg-[#1E293B] transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {toastNotice && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none fixed bottom-5 left-1/2 -translate-x-1/2 z-[120] px-3.5 py-1.5 rounded-md bg-[#11151C]/95 border border-[#3B82F6]/55 shadow-[0_12px_36px_rgba(0,0,0,0.68)] text-xs font-medium text-[#F8FAFC] whitespace-nowrap"
              >
                {toastNotice}
              </div>
            )}
          </div>

          {showRightDock && <RightInspector />}
        </div>

        <RawSvgDialog />
        <ProjectGalleryModal />
        <ExportDialog />
        <LayerContextMenu />
        <UnifiedBackupDialog />
      </div>
    </StudioTooltipProvider>
  );
}
