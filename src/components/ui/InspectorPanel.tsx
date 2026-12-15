import { useState, type ReactNode } from 'react';
import { CrossStudioExportDock } from './CrossStudioProgressPill';

const key = 'vm.inspector.width';
const clamp = (width: number) => Math.min(440, Math.max(280, width));

export function InspectorPanel({ label, children }: { label: string; children: ReactNode }) {
  const [width, setWidth] = useState(() => {
    try { return clamp(Number(localStorage.getItem(key)) || 300); }
    catch { return 300; }
  });

  function commit(value: number) {
    const next = clamp(value);
    setWidth(next);
    try { localStorage.setItem(key, String(next)); } catch { /* Keep in memory. */ }
  }

  return (
    <aside aria-label={label} style={{ width }} className="vm-inspector relative shrink-0 flex flex-col h-full overflow-hidden select-none bg-[#10141C] border-l border-[#1F2636]">
      <div
        role="separator"
        aria-label="Inspector width"
        aria-orientation="vertical"
        aria-valuemin={280}
        aria-valuemax={440}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag or use arrow keys to resize. Double-click to reset."
        className="vm-resize"
        onDoubleClick={() => commit(300)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          event.stopPropagation();
          commit(width + (event.key === 'ArrowLeft' ? 10 : -10));
        }}
        onPointerDown={(event) => {
          if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const edge = event.currentTarget.parentElement!.getBoundingClientRect().right;
          setWidth(clamp(Math.round(edge - event.clientX)));
        }}
        onLostPointerCapture={() => commit(width)}
      />
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{children}</div>
      <CrossStudioExportDock />
    </aside>
  );
}
