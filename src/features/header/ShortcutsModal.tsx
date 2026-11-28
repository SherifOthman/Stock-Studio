import React, { useEffect, useMemo, useRef } from 'react';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { useStudioStore } from '../../store/useStudioStore';

export const ShortcutsPopover: React.FC<{
  anchorRef: React.RefObject<HTMLDivElement | null>;
}> = ({ anchorRef }) => {
  const open = useStudioStore((s) => s.shortcutsOpen);
  const setOpen = useStudioStore((s) => s.setShortcutsOpen);
  const popoverRef = useRef<HTMLDivElement>(null);

  const essentialShortcuts = useMemo(
    () => [
      {
        title: 'Tools',
        items: [
          { keys: ['V'], action: 'Select & Transform' },
          { keys: ['A'], action: 'Direct Selection (Anchors)' },
          { keys: ['H'], action: 'Hand / Pan' },
          { keys: ['P'], action: 'Pen (Bézier path)' },
          { keys: ['N'], action: 'Pencil (Freehand Bézier)' },
          { keys: ['M'], action: 'Rectangle' },
          { keys: ['L'], action: 'Ellipse' },
          { keys: ['\\'], action: 'Line Segment' },
          { keys: ['I'], action: 'Eyedropper' },
        ],
      },
      {
        title: 'Canvas & Arrange',
        items: [
          {
            keys: [`${STUDIO_SHORTCUTS.undo()} / ${STUDIO_SHORTCUTS.redo()}`],
            action: 'Undo / Redo',
          },
          {
            keys: [`${STUDIO_SHORTCUTS.copy()} / ${STUDIO_SHORTCUTS.paste()}`],
            action: 'Copy / Paste (across tabs)',
          },
          { keys: ['Alt', 'Drag'], action: 'Duplicate / Break handle' },
          { keys: ['Alt', 'Click'], action: 'Toggle sharp / smooth anchor' },
          { keys: ['Shift', 'Drag'], action: 'Constrain / Aspect lock' },
          {
            keys: [`${STUDIO_SHORTCUTS.group()} / ${STUDIO_SHORTCUTS.ungroup()}`],
            action: 'Group / Ungroup',
          },
          { keys: [STUDIO_SHORTCUTS.duplicate()], action: 'Duplicate layer' },
          {
            keys: [`${STUDIO_SHORTCUTS.bringForward()} / ${STUDIO_SHORTCUTS.sendBackward()}`],
            action: 'Bring Forward / Send Backward',
          },
          {
            keys: [`${STUDIO_SHORTCUTS.bringToFront()} / ${STUDIO_SHORTCUTS.sendToBack()}`],
            action: 'To Front / To Back',
          },
          {
            keys: [`${STUDIO_SHORTCUTS.fitToView()} / ${STUDIO_SHORTCUTS.zoomIn()}`],
            action: 'Fit / Zoom In-Out',
          },
          { keys: [STUDIO_SHORTCUTS.toggleGrid()], action: 'Toggle artboard grid' },
          { keys: [STUDIO_SHORTCUTS.swapFillStroke()], action: 'Swap Fill & Stroke' },
          { keys: ['Tab', STUDIO_SHORTCUTS.toggleRightDock()], action: 'Toggle panels / dock' },
          { keys: ['Arrows'], action: 'Nudge (Shift 10×)' },
        ],
      },
    ],
    []
  );

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current?.contains(target) ||
        anchorRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [open, setOpen, anchorRef]);

  if (!open) return null;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Essential Shortcuts"
      className="absolute right-0 top-full mt-1.5 z-50 w-80 rounded-lg bg-[#12151E] border border-[#2C354D] shadow-[0_18px_48px_rgba(0,0,0,0.68)] p-3 flex flex-col gap-3 select-none"
    >
      {essentialShortcuts.map((group) => (
        <div key={group.title} className="flex flex-col gap-1.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6F7C9B]">
            {group.title}
          </div>
          <div className="flex flex-col gap-1">
            {group.items.map((item) => (
              <div
                key={item.action}
                className="flex items-center justify-between gap-2 text-[11px]"
              >
                <span className="text-[#C5CFE4] truncate">{item.action}</span>
                <div className="flex items-center gap-0.5 shrink-0">
                  {item.keys.map((k, idx) => (
                    <kbd
                      key={idx}
                      className="px-1.5 py-0.5 rounded bg-[#1A1F2E] border border-[#2E3852] font-mono text-[10px] text-[#E6ECF8] leading-none"
                    >
                      {k}
                    </kbd>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
};
