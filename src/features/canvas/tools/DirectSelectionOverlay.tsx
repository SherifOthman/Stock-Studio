import React, { useMemo } from 'react';
import {
  EditablePathData,
  hasHandleOffset,
  serializeBezierToSvgPath,
} from './bezierPath';

interface DirectSelectionOverlayProps {
  artboardWidth: number;
  artboardHeight: number;
  cssPerSvgUnit: number;
  currentData: EditablePathData;
  allPaths: Array<{ index: number; data: EditablePathData }>;
  activePathIndex: number;
  selectedAnchorIndex: number | null;
  layerWorldMatrix: DOMMatrix;
  onAnchorPointerDown: (index: number, e: React.PointerEvent) => void;
  onHandlePointerDown: (
    index: number,
    which: 'in' | 'out',
    e: React.PointerEvent
  ) => void;
  onSelectSubPath: (pathIndex: number) => void;
}

function mapPt(x: number, y: number, m: DOMMatrix): { x: number; y: number } {
  const pt = new DOMPoint(x, y).matrixTransform(m);
  return { x: pt.x, y: pt.y };
}

export const DirectSelectionOverlay: React.FC<DirectSelectionOverlayProps> = ({
  artboardWidth,
  artboardHeight,
  cssPerSvgUnit,
  currentData,
  allPaths,
  activePathIndex,
  selectedAnchorIndex,
  layerWorldMatrix,
  onAnchorPointerDown,
  onHandlePointerDown,
  onSelectSubPath,
}) => {
  // Compensate visual sizes for zoom so anchor squares & handle circles stay crisp at any zoom
  const s = 1 / Math.max(0.06, cssPerSvgUnit);
  const strokeW = 1.5 * s;
  const anchorHalf = 4.25 * s;
  const handleRadius = 3.5 * s;
  const hitRadius = 9 * s;

  const matrixCss = useMemo(() => {
    const m = layerWorldMatrix;
    return `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`;
  }, [layerWorldMatrix]);

  const activePathD = useMemo(
    () => serializeBezierToSvgPath(currentData),
    [currentData]
  );

  const worldAnchors = useMemo(
    () =>
      currentData.anchors.map((a) => ({
        anchor: mapPt(a.x, a.y, layerWorldMatrix),
        inPt: mapPt(a.inX, a.inY, layerWorldMatrix),
        outPt: mapPt(a.outX, a.outY, layerWorldMatrix),
        hasIn: hasHandleOffset(a, 'in'),
        hasOut: hasHandleOffset(a, 'out'),
        smooth: a.smooth,
      })),
    [currentData.anchors, layerWorldMatrix]
  );

  const n = worldAnchors.length;
  const shouldShowHandlesFor = (idx: number): boolean => {
    if (selectedAnchorIndex === null) return true;
    if (idx === selectedAnchorIndex) return true;
    if (idx === selectedAnchorIndex - 1 || idx === selectedAnchorIndex + 1) return true;
    if (currentData.closed) {
      if (selectedAnchorIndex === 0 && idx === n - 1) return true;
      if (selectedAnchorIndex === n - 1 && idx === 0) return true;
    }
    return false;
  };

  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none z-30 overflow-visible"
      viewBox={`0 0 ${artboardWidth} ${artboardHeight}`}
    >
      {/* Secondary clickable sub-paths inside the same layer */}
      {allPaths
        .filter((p) => p.index !== activePathIndex)
        .map((p) => (
          <path
            key={p.index}
            d={serializeBezierToSvgPath(p.data)}
            transform={matrixCss}
            fill="none"
            stroke="#38BDF8"
            strokeOpacity={0.35}
            strokeWidth={strokeW}
            strokeDasharray={`${5 * s} ${4 * s}`}
            className="pointer-events-auto cursor-pointer"
            onPointerDown={(e) => {
              e.stopPropagation();
              onSelectSubPath(p.index);
            }}
          />
        ))}

      {/* Active path outline highlight */}
      <path
        d={activePathD}
        transform={matrixCss}
        fill="none"
        stroke="#38BDF8"
        strokeWidth={strokeW}
      />

      {/* Tangent lines & Bézier control handles */}
      {worldAnchors.map((pt, idx) => {
        if (!shouldShowHandlesFor(idx)) return null;
        const isSelected = idx === selectedAnchorIndex;
        const lineOpacity = isSelected ? 0.95 : 0.6;

        return (
          <g key={`handles-${idx}`}>
            {pt.hasIn && (
              <>
                <line
                  x1={pt.anchor.x}
                  y1={pt.anchor.y}
                  x2={pt.inPt.x}
                  y2={pt.inPt.y}
                  stroke="#38BDF8"
                  strokeOpacity={lineOpacity}
                  strokeWidth={1.15 * s}
                />
                <circle
                  cx={pt.inPt.x}
                  cy={pt.inPt.y}
                  r={hitRadius}
                  fill="transparent"
                  className="pointer-events-auto cursor-grab active:cursor-grabbing"
                  onPointerDown={(e) => onHandlePointerDown(idx, 'in', e)}
                />
                <circle
                  cx={pt.inPt.x}
                  cy={pt.inPt.y}
                  r={handleRadius}
                  fill={isSelected ? '#38BDF8' : '#FFFFFF'}
                  stroke="#0284C7"
                  strokeWidth={1.25 * s}
                  className="pointer-events-none"
                />
              </>
            )}

            {pt.hasOut && (
              <>
                <line
                  x1={pt.anchor.x}
                  y1={pt.anchor.y}
                  x2={pt.outPt.x}
                  y2={pt.outPt.y}
                  stroke="#38BDF8"
                  strokeOpacity={lineOpacity}
                  strokeWidth={1.15 * s}
                />
                <circle
                  cx={pt.outPt.x}
                  cy={pt.outPt.y}
                  r={hitRadius}
                  fill="transparent"
                  className="pointer-events-auto cursor-grab active:cursor-grabbing"
                  onPointerDown={(e) => onHandlePointerDown(idx, 'out', e)}
                />
                <circle
                  cx={pt.outPt.x}
                  cy={pt.outPt.y}
                  r={handleRadius}
                  fill={isSelected ? '#38BDF8' : '#FFFFFF'}
                  stroke="#0284C7"
                  strokeWidth={1.25 * s}
                  className="pointer-events-none"
                />
              </>
            )}
          </g>
        );
      })}

      {/* Anchor point squares */}
      {worldAnchors.map((pt, idx) => {
        const isSelected = idx === selectedAnchorIndex;
        return (
          <g key={`anchor-${idx}`}>
            <rect
              x={pt.anchor.x - hitRadius}
              y={pt.anchor.y - hitRadius}
              width={hitRadius * 2}
              height={hitRadius * 2}
              fill="transparent"
              className="pointer-events-auto cursor-move"
              onPointerDown={(e) => onAnchorPointerDown(idx, e)}
            />
            <rect
              x={pt.anchor.x - anchorHalf}
              y={pt.anchor.y - anchorHalf}
              width={anchorHalf * 2}
              height={anchorHalf * 2}
              rx={0.5 * s}
              fill={isSelected ? '#0EA5E9' : '#FFFFFF'}
              stroke={isSelected ? '#FFFFFF' : '#0284C7'}
              strokeWidth={1.4 * s}
              className="pointer-events-none"
            />
          </g>
        );
      })}
    </svg>
  );
};
