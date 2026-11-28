import React, { useEffect, useRef, useState } from 'react';

type CornerKey = 'nw' | 'ne' | 'se' | 'sw';

interface LiveCornerWidgetsProps {
  layerId: string;
  rx: number;
  maxRx: number;
  boxWidthCss: number;
  boxHeightCss: number;
  rotationDeg: number;
  rectWidthSvg: number;
  rectHeightSvg: number;
  svgHostRef: React.RefObject<HTMLDivElement | null>;
  onCommitRx: (layerId: string, nextRx: number) => void;
}

const CORNERS: Array<{
  key: CornerKey;
  inwardX: number;
  inwardY: number;
  fromLeft: boolean;
  fromTop: boolean;
}> = [
  { key: 'nw', inwardX: Math.SQRT1_2, inwardY: Math.SQRT1_2, fromLeft: true, fromTop: true },
  { key: 'ne', inwardX: -Math.SQRT1_2, inwardY: Math.SQRT1_2, fromLeft: false, fromTop: true },
  { key: 'se', inwardX: -Math.SQRT1_2, inwardY: -Math.SQRT1_2, fromLeft: false, fromTop: false },
  { key: 'sw', inwardX: Math.SQRT1_2, inwardY: -Math.SQRT1_2, fromLeft: true, fromTop: false },
];

export const LiveCornerWidgets: React.FC<LiveCornerWidgetsProps> = ({
  layerId,
  rx,
  maxRx,
  boxWidthCss,
  boxHeightCss,
  rotationDeg,
  rectWidthSvg,
  rectHeightSvg,
  svgHostRef,
  onCommitRx,
}) => {
  const [dragState, setDragState] = useState<{
    corner: CornerKey;
    liveRx: number;
  } | null>(null);

  const dragRef = useRef<{
    corner: CornerKey;
    inwardX: number;
    inwardY: number;
    startClientX: number;
    startClientY: number;
    startRx: number;
    maxRx: number;
    rotationRad: number;
    cssPerSvg: number;
    latestRx: number;
    moved: boolean;
  } | null>(null);

  const cssPerSvgX = rectWidthSvg > 0 ? boxWidthCss / rectWidthSvg : 1;
  const cssPerSvgY = rectHeightSvg > 0 ? boxHeightCss / rectHeightSvg : 1;
  const avgCssPerSvg = Math.max(0.01, (cssPerSvgX + cssPerSvgY) / 2);

  const displayRx = dragState ? dragState.liveRx : rx;

  useEffect(() => {
    if (!dragState) return;

    const handleMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;

      const dxClient = e.clientX - d.startClientX;
      const dyClient = e.clientY - d.startClientY;
      if (!d.moved && Math.hypot(dxClient, dyClient) > 2) {
        d.moved = true;
      }

      // Rotate screen delta into local OBB coordinate space
      const cosR = Math.cos(-d.rotationRad);
      const sinR = Math.sin(-d.rotationRad);
      const localDx = dxClient * cosR - dyClient * sinR;
      const localDy = dxClient * sinR + dyClient * cosR;

      // Project onto inward 45° diagonal; moving rx by Δr moves widget inset by Δr on both X and Y (diagonal = Δr * √2)
      const diagCss = localDx * d.inwardX + localDy * d.inwardY;
      const deltaRx = diagCss / (Math.SQRT2 * d.cssPerSvg);
      const nextRx = Math.max(0, Math.min(d.maxRx, Math.round(d.startRx + deltaRx)));
      d.latestRx = nextRx;

      // Live DOM update for silky 60fps corner rounding
      const rectEl = svgHostRef.current
        ?.querySelector(`g[id="${CSS.escape(layerId)}"] rect`) as SVGRectElement | null;
      if (rectEl) {
        rectEl.setAttribute('rx', String(nextRx));
        rectEl.setAttribute('ry', String(nextRx));
      }

      setDragState({ corner: d.corner, liveRx: nextRx });
    };

    const handleUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      setDragState(null);
      if (d && d.moved && d.latestRx !== d.startRx) {
        onCommitRx(layerId, d.latestRx);
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [dragState !== null, layerId, onCommitRx, svgHostRef]);

  // Hide corner targets if the rectangle is zoomed too tiny to fit them cleanly
  if (Math.min(boxWidthCss, boxHeightCss) < 34 || maxRx <= 0) {
    return null;
  }

  const minSideCss = Math.min(boxWidthCss, boxHeightCss);
  const baseInset = 12;
  const maxInset = Math.max(baseInset, minSideCss * 0.44);
  const insetCss = Math.max(baseInset, Math.min(maxInset, baseInset + displayRx * avgCssPerSvg));

  return (
    <>
      {CORNERS.map((c) => {
        const isActive = dragState?.corner === c.key;
        const posStyle: React.CSSProperties = {
          position: 'absolute',
          left: c.fromLeft ? insetCss - 6 : undefined,
          right: !c.fromLeft ? insetCss - 6 : undefined,
          top: c.fromTop ? insetCss - 6 : undefined,
          bottom: !c.fromTop ? insetCss - 6 : undefined,
        };

        return (
          <button
            key={c.key}
            type="button"
            data-vm-live-corner={c.key}
            title="Drag diagonally to round corners · Double-click to toggle sharp/rounded"
            style={posStyle}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.preventDefault();
              dragRef.current = {
                corner: c.key,
                inwardX: c.inwardX,
                inwardY: c.inwardY,
                startClientX: e.clientX,
                startClientY: e.clientY,
                startRx: rx,
                maxRx,
                rotationRad: (rotationDeg * Math.PI) / 180,
                cssPerSvg: avgCssPerSvg,
                latestRx: rx,
                moved: false,
              };
              setDragState({ corner: c.key, liveRx: rx });
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              const targetRx = rx > 0 ? 0 : Math.max(4, Math.round(maxRx * 0.28));
              onCommitRx(layerId, targetRx);
            }}
            className={`pointer-events-auto w-3 h-3 rounded-full border-[1.5px] flex items-center justify-center transition-transform cursor-nwse-resize ${
              isActive
                ? 'bg-sky-500 border-white scale-125 shadow-[0_0_0_2px_rgba(56,189,248,0.45)]'
                : 'bg-white border-sky-500 hover:scale-125 shadow-sm'
            }`}
          >
            <span
              className={`w-1 h-1 rounded-full ${isActive ? 'bg-white' : 'bg-sky-500'}`}
            />
          </button>
        );
      })}

      {dragState && (
        <div
          className="pointer-events-none absolute -top-9 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded bg-zinc-950/95 border border-sky-500/70 text-[10px] font-mono tabular-nums text-sky-200 whitespace-nowrap shadow-lg"
          style={{
            transform: `translateX(-50%) rotate(${-rotationDeg}deg)`,
          }}
        >
          R: {dragState.liveRx}px
        </div>
      )}
    </>
  );
};
