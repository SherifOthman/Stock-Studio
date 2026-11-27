import React, { useEffect, useRef } from 'react';
import { useStudioStore } from '../../store/useStudioStore';

const ESSENTIAL_SHORTCUTS: Array<{
  title: string;
  items: Array<{ keys: string[]; action: string }>;
}> = [
  {
    title: 'Tools',
    items: [
      { keys: ['V'], action: 'Select & Transform' },
      { keys: ['H'], action: 'Hand / Pan' },
      { keys: ['P'], action: 'Pen (Bézier path)' },
      { keys: ['M'], action: 'Rectangle' },
      { keys: ['L'], action: 'Ellipse' },
      { keys: ['\\'], action: 'Line Segment' },
      { keys: ['I'], action: 'Eyedropper' },
    ],
  },
  {
    title: 'Canvas & Arrange',
    items: [
      { keys: ['⌘Z / ⌘⇧Z'], action: 'Undo / Redo (also Ctrl+Y)' },
      { keys: ['Alt', 'Drag'], action: 'Duplicate on canvas' },
      { keys: ['Shift', 'Drag'], action: 'Constrain / Aspect lock' },
      { keys: ['⌘G / ⌘⇧G'], action: 'Group / Ungroup' },
      { keys: ['⌘D'], action: 'Duplicate layer' },
      { keys: ['] / ['], action: 'Forward / Backward' },
      { keys: ['⌘⇧] / ['], action: 'To Front / To Back' },
      { keys: ['⌘0 / ±'], action: 'Fit / Zoom In-Out' },
      { keys: ['Arrows'], action: 'Nudge (Shift 10×)' },
    ],
  },
];

export const ShortcutsPopover: React.FC<{
  anchorRef: React.RefObject<HTMLDivElement | null>;
}> = ({ anchorRef }) => {
  const open = useStudioStore((s) => s.shortcutsOpen);
  const setOpen = useStudioStore((s) => s.setShortcutsOpen);
  const popoverRef = useRef<HTMLDivElement>(null);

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
      className="absolute right-0 top-full mt-1.5 z-50 w-72 rounded-lg bg-[#12151E] border border-[#2C354D] shadow-[0_18px_48px_rgba(0,0,0,0.68)] p-3 flex flex-col gap-3 select-none"
    >
      {ESSENTIAL_SHORTCUTS.map((group) => (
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
