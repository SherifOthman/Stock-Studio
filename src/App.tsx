import { useEffect } from 'react';
import { StudioTooltipProvider } from './components/ui/Primitives';
import { extractLayerPaintStyle } from './core/document/svgEngine';
import { getAncestorWorldMatrix, worldDeltaToLocalDelta } from './core/document/transformMatrix';
import { CanvasStage } from './features/canvas/CanvasStage';
import { LayerContextMenu } from './features/contextMenu/LayerContextMenu';
import { ExportDialog } from './features/export/ExportDialog';
import { ProjectGalleryModal } from './features/gallery/ProjectGalleryModal';
import { StudioHeader } from './features/header/StudioHeader';
import { RightInspector } from './features/inspector/RightInspector';
import { CommandPlaygroundDrawer } from './features/playground/CommandPlaygroundDrawer';
import { DocumentTabsBar } from './features/tabs/DocumentTabsBar';
import { MotionTimeline } from './features/timeline/MotionTimeline';
import { LeftToolRail } from './features/toolbar/LeftToolRail';
import { useStudioStore } from './store/useStudioStore';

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
  const initialize = useStudioStore((s) => s.initialize);
  const mode = useStudioStore((s) => s.mode);
  const toastNotice = useStudioStore((s) => s.toastNotice);
  const showLeftRail = useStudioStore((s) => s.showLeftRail);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);

  useEffect(() => {
    void initialize();
  }, [initialize]);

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

  // Authentic Adobe Illustrator keyboard shortcuts (layout-independent via e.code where appropriate)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTextEntryTarget(e.target)) return;

      const state = useStudioStore.getState();
      const meta = e.metaKey || e.ctrlKey;
      const code = e.code;

      // Ctrl/Cmd + Z (Undo) | Ctrl/Cmd + Shift + Z or Ctrl/Cmd + Y (Redo) — layout-independent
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

      // Ctrl/Cmd + C : Copy selected layer(s) | Ctrl/Cmd + V : Paste layer(s) (works across document tabs!)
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

      // Tab : Toggle all side panels | Shift + Tab : Toggle right dock only (Illustrator shortcut)
      if (e.key === 'Tab' && !meta && !e.altKey) {
        e.preventDefault();
        if (e.shiftKey) state.toggleRightDock();
        else state.toggleAllPanels();
        return;
      }

      // Ctrl/Cmd + ' : Toggle Artboard Grid overlay
      if (meta && !e.altKey && (code === 'Quote' || e.key === "'")) {
        e.preventDefault();
        state.toggleGrid();
        return;
      }

      // Shift + X : Swap Fill & Stroke on single selected unlocked layer (Illustrator shortcut)
      if (!meta && !e.altKey && e.shiftKey && code === 'KeyX') {
        if (state.selectedLayerIds.length === 1) {
          const primary = state.layers.find((l) => l.id === state.selectedLayerIds[0]);
          if (primary && !primary.locked) {
            const paint = extractLayerPaintStyle(state.document.svgString, primary.id);
            if (paint.hasEditableShapes) {
              e.preventDefault();
              const prevFillEnabled = paint.fill.mode !== 'none';
              const prevFillColor =
                paint.fill.mode === 'solid'
                  ? paint.fill.color
                  : paint.fill.stops[0]?.color ?? '#4F7CFF';
              const prevStrokeEnabled = paint.stroke.enabled;
              const prevStrokeColor = paint.stroke.color;
              void state.dispatchCommand(
                {
                  type: 'update_layer_paint',
                  layerId: primary.id,
                  fill: prevStrokeEnabled
                    ? { mode: 'solid', color: prevStrokeColor }
                    : { mode: 'none' },
                  stroke: prevFillEnabled
                    ? {
                        enabled: true,
                        color: prevFillColor,
                        width: Math.max(2, paint.stroke.width || 6),
                      }
                    : { enabled: false },
                },
                'ui'
              );
              return;
            }
          }
        }
      }

      // ? : Toggle compact shortcuts popover
      if (e.key === '?') {
        e.preventDefault();
        state.setShortcutsOpen(!state.shortcutsOpen);
        return;
      }

      // Escape: respect defaultPrevented if Pen tool already consumed Esc; step up one isolation level at a time
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (state.contextMenu) state.closeContextMenu();
        else if (state.shortcutsOpen) state.setShortcutsOpen(false);
        else if (state.galleryOpen) state.setGalleryOpen(false);
        else if (state.exportOpen) state.setExportOpen(false);
        else if (state.playgroundOpen) state.setPlaygroundOpen(false);
        else if (state.activeTool !== 'select') state.setActiveTool('select');
        else if (state.isolatedGroupId) {
          const exitingGroupId = state.isolatedGroupId;
          const exitingMeta = state.layers.find((l) => l.id === exitingGroupId);
          state.setIsolatedGroupId(exitingMeta?.parentId ?? null);
          state.setSelectedLayerId(exitingGroupId);
        } else state.clearSelection();
        return;
      }

      // Authentic Illustrator Tool Shortcuts:
      // V (Select), A (Direct Select), H (Hand), P (Pen), N (Pencil), M (Rectangle), L (Ellipse), \ (Line), I (Eyedropper)
      if (!meta && !e.altKey) {
        if (code === 'KeyV') {
          e.preventDefault();
          state.setActiveTool('select');
          return;
        }
        if (code === 'KeyA') {
          e.preventDefault();
          state.setActiveTool('direct-select');
          return;
        }
        if (code === 'KeyH') {
          e.preventDefault();
          state.setActiveTool('pan');
          return;
        }
        if (code === 'KeyP') {
          e.preventDefault();
          state.setActiveTool('pen');
          return;
        }
        if (code === 'KeyN') {
          e.preventDefault();
          state.setActiveTool('pencil');
          return;
        }
        if (code === 'KeyM') {
          e.preventDefault();
          state.setActiveTool('rect');
          return;
        }
        if (code === 'KeyL') {
          e.preventDefault();
          state.setActiveTool('ellipse');
          return;
        }
        if (e.key === '\\' || code === 'Backslash') {
          e.preventDefault();
          state.setActiveTool('line');
          return;
        }
        if (code === 'KeyI') {
          e.preventDefault();
          state.setActiveTool('eyedropper');
          return;
        }
      }

      // Arrange shortcuts: ] (Forward), [ (Backward), ⌘/Ctrl+Shift+] (Front), ⌘/Ctrl+Shift+[ (Back)
      if (
        e.key === ']' ||
        e.key === '}' ||
        e.key === '[' ||
        e.key === '{' ||
        code === 'BracketRight' ||
        code === 'BracketLeft'
      ) {
        const primaryId = state.selectedLayerId;
        const primary = primaryId ? state.layers.find((l) => l.id === primaryId) : null;
        if (primary && !primary.locked) {
          e.preventDefault();
          const isRight = e.key === ']' || e.key === '}' || code === 'BracketRight';
          const action =
            meta && e.shiftKey
              ? isRight
                ? 'front'
                : 'back'
              : isRight
                ? 'forward'
                : 'backward';
          void state.dispatchCommand(
            { type: 'arrange_layer', layerId: primary.id, action },
            'ui'
          );
          return;
        }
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

      // Ctrl/Cmd + G : Group | Ctrl/Cmd + Shift + G : Ungroup
      if (meta && code === 'KeyG') {
        e.preventDefault();
        if (e.shiftKey) {
          const primaryId = state.selectedLayerId;
          const primary = state.layers.find((l) => l.id === primaryId);
          if (primary && primary.isGroup && primary.childIds.length > 0) {
            void state.dispatchCommand({ type: 'ungroup_layer', groupId: primary.id }, 'ui');
          }
        } else if (state.selectedLayerIds.length > 0) {
          void state.dispatchCommand(
            { type: 'group_layers', layerIds: state.selectedLayerIds },
            'ui'
          );
        }
        return;
      }

      // Ctrl/Cmd + D : Atomic Duplicate selected layer(s)
      if (meta && code === 'KeyD') {
        e.preventDefault();
        if (state.selectedLayerIds.length > 0) {
          const ids = [...state.selectedLayerIds];
          void state.runAtomicAction(async () => {
            const newIds: string[] = [];
            for (const id of ids) {
              const res = await state.dispatchCommand(
                { type: 'duplicate_layer', layerId: id },
                'ui'
              );
              if (
                res.ok &&
                res.data &&
                typeof res.data === 'object' &&
                'duplicatedLayerId' in res.data
              ) {
                newIds.push(String((res.data as { duplicatedLayerId: string }).duplicatedLayerId));
              }
            }
            if (newIds.length > 0) {
              useStudioStore.getState().setSelectedLayerIds(newIds);
            }
          });
        }
        return;
      }

      // Delete / Backspace : Atomic Delete selected unlocked layer(s)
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
        return;
      }

      // Arrow Keys (+ Shift for 10x) : Coalesced nudge selected unlocked layer(s)
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight'
      ) {
        const unlocked = state.selectedLayerIds
          .map((id) => state.layers.find((l) => l.id === id))
          .filter((l): l is NonNullable<typeof l> => Boolean(l && !l.locked));

        if (unlocked.length > 0) {
          e.preventDefault();
          const baseStep = Math.max(1, Math.round(state.document.artboard.width / 400));
          const step = e.shiftKey ? baseStep * 10 : baseStep;
          const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
          const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;

          const updates = unlocked.map((l) => {
            const localDelta = worldDeltaToLocalDelta(
              dx,
              dy,
              getAncestorWorldMatrix(l.id, state.layers)
            );
            return {
              layerId: l.id,
              transform: {
                x: Math.round((l.transform.x + localDelta.dx) * 10) / 10,
                y: Math.round((l.transform.y + localDelta.dy) * 10) / 10,
              },
            };
          });
          const coalesceKey = `nudge:${unlocked.map((l) => l.id).join(',')}`;

          if (updates.length === 1) {
            void state.dispatchCommand(
              {
                type: 'update_layer_transform',
                layerId: updates[0].layerId,
                transform: updates[0].transform,
              },
              'ui',
              { coalesceKey }
            );
          } else {
            void state.dispatchCommand(
              { type: 'batch_update_transforms', updates },
              'ui',
              { coalesceKey }
            );
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

  return (
    <StudioTooltipProvider>
      <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0B0D12] text-[#E6ECF8]">
        <StudioHeader />

        <div className="flex-1 min-h-0 flex overflow-hidden">
          {showLeftRail && <LeftToolRail />}

          <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative">
            <DocumentTabsBar />
            <CanvasStage />
            {mode === 'motion' && <MotionTimeline />}

            {toastNotice && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none fixed bottom-5 left-1/2 -translate-x-1/2 z-[120] px-3.5 py-1.5 rounded-md bg-[#12151E]/95 border border-[#4F7CFF]/55 shadow-[0_12px_36px_rgba(0,0,0,0.65)] text-xs font-medium text-[#F1F5FF] whitespace-nowrap"
              >
                {toastNotice}
              </div>
            )}
          </div>

          {showRightDock && <RightInspector />}
        </div>

        <CommandPlaygroundDrawer />
        <ProjectGalleryModal />
        <ExportDialog />
        <LayerContextMenu />
      </div>
    </StudioTooltipProvider>
  );
}
