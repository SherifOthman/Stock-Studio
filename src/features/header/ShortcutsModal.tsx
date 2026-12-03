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
        title: 'Canvas & Navigation',
        items: [
          { keys: ['Drag'], action: 'Pan anywhere on canvas' },
          { keys: ['Click'], action: 'Inspect & highlight layer' },
          { keys: ['Wheel'], action: 'Zoom smoothly at cursor' },
          {
            keys: [`${STUDIO_SHORTCUTS.fitToView()} / ${STUDIO_SHORTCUTS.zoomIn()}`],
            action: 'Fit to View / Zoom In-Out',
          },
          { keys: ['Tab'], action: 'Toggle Right Inspector' },
        ],
      },
      {
        title: 'Quick Capture & Copy Zoom',
        items: [
          { keys: ['C'], action: 'Copy full PNG preview' },
          { keys: ['Z'], action: 'Toggle Copy Zoom mode' },
          { keys: ['Enter'], action: 'Capture current zoomed view' },
          { keys: ['Space', 'Drag'], action: 'Pan canvas while in Copy Zoom' },
          { keys: ['Esc'], action: 'Exit Copy Zoom / clear selection' },
        ],
      },
      {
        title: 'Document & Layers',
        items: [
          {
            keys: [`${STUDIO_SHORTCUTS.undo()} / ${STUDIO_SHORTCUTS.redo()}`],
            action: 'Undo / Redo',
          },
          {
            keys: [`${STUDIO_SHORTCUTS.copy()} / ${STUDIO_SHORTCUTS.paste()}`],
            action: 'Copy / Paste layer across tabs',
          },
          { keys: ['Del'], action: 'Delete selected layer' },
          { keys: ['?'], action: 'Toggle shortcuts menu' },
        ],
      },
    ],
    []
  );

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target;
      if (
        target instanceof Node &&
        (popoverRef.current?.contains(target) || anchorRef.current?.contains(target))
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
      aria-label="Keyboard Shortcuts"
      className="absolute right-0 top-full mt-1.5 z-50 w-80 rounded-lg bg-[#11151C] border border-[#242B3D] shadow-[0_18px_48px_rgba(0,0,0,0.72)] p-3.5 flex flex-col gap-3 select-none"
    >
      {essentialShortcuts.map((group) => (
        <div key={group.title} className="flex flex-col gap-1.5">
          <div className="text-[11px] font-medium text-[#7D89A6]">
            {group.title}
          </div>
          <div className="flex flex-col gap-1">
            {group.items.map((item) => (
              <div
                key={item.action}
                className="flex items-center justify-between gap-2 text-[11px]"
              >
                <span className="text-[#CBD5E1] truncate">{item.action}</span>
                <div className="flex items-center gap-0.5 shrink-0">
                  {item.keys.map((k, idx) => (
                    <kbd
                      key={idx}
                      className="px-1.5 py-0.5 rounded bg-[#181E2B] border border-[#2A334A] font-mono text-[10px] text-[#F1F5FF] leading-none"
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
