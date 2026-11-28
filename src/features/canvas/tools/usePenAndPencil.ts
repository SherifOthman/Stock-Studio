import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StudioCommand } from '../../../core/commands/commandBus';
import { getContrastingVectorColor } from '../../../core/document/svgEngine';
import {
  getLayerWorldMatrix,
  worldPointToLocalPoint,
} from '../../../core/document/transformMatrix';
import { StudioDocument, StudioTool, VectorLayerMeta } from '../../../core/types';
import {
  BezierAnchor,
  constrainAnchorDrag45,
  moveBezierAnchor,
  moveBezierHandle,
  serializeBezierToSvgPath,
} from './bezierPath';
import { fitFreehandToBezierPath, Point2D } from './pencilTool';

interface UsePenAndPencilArgs {
  activeTool: StudioTool;
  document: StudioDocument;
  layers: VectorLayerMeta[];
  isolatedGroupId: string | null;
  zoom: number;
  clientToSvgPoint: (clientX: number, clientY: number) => { x: number; y: number };
  dispatchCommand: (
    command: StudioCommand,
    source?: 'ui' | 'bridge' | 'playground'
  ) => unknown;
  setSelectedLayerIds: (ids: string[]) => void;
}

type PenAdjustDrag =
  | {
      kind: 'new-handle';
      index: number;
      altBroken: boolean;
    }
  | {
      kind: 'adjust-anchor';
      index: number;
      startX: number;
      startY: number;
      startAnchors: BezierAnchor[];
    }
  | {
      kind: 'adjust-handle';
      index: number;
      which: 'in' | 'out';
      startAnchors: BezierAnchor[];
    };

export function usePenAndPencil({
  activeTool,
  document: studioDoc,
  layers,
  isolatedGroupId,
  zoom,
  clientToSvgPoint,
  dispatchCommand,
  setSelectedLayerIds,
}: UsePenAndPencilArgs) {
  // Pen tool draft anchors (stored in artboard world space until committed)
  const [penAnchors, setPenAnchors] = useState<BezierAnchor[]>([]);
  const [penHoverPt, setPenHoverPt] = useState<Point2D | null>(null);
  const [penCtrlHeld, setPenCtrlHeld] = useState(false);

  const penAnchorsRef = useRef<BezierAnchor[]>([]);
  penAnchorsRef.current = penAnchors;
  const penDragRef = useRef<PenAdjustDrag | null>(null);

  // Pencil freehand live points (stored in artboard world space until committed)
  const [pencilPoints, setPencilPoints] = useState<Point2D[] | null>(null);
  const pencilPointsRef = useRef<Point2D[] | null>(null);
  pencilPointsRef.current = pencilPoints;

  const commitPenPath = useCallback(
    (anchors: BezierAnchor[], closed: boolean) => {
      if (anchors.length < 2) {
        setPenAnchors([]);
        setPenHoverPt(null);
        return;
      }

      const parentMat = isolatedGroupId
        ? getLayerWorldMatrix(isolatedGroupId, layers)
        : new DOMMatrix();

      const mappedAnchors: BezierAnchor[] = anchors.map((a) => {
        const pt = worldPointToLocalPoint(a.x, a.y, parentMat);
        const inPt = worldPointToLocalPoint(a.inX, a.inY, parentMat);
        const outPt = worldPointToLocalPoint(a.outX, a.outY, parentMat);
        return {
          x: pt.x,
          y: pt.y,
          inX: inPt.x,
          inY: inPt.y,
          outX: outPt.x,
          outY: outPt.y,
          smooth: a.smooth,
        };
      });

      const d = serializeBezierToSvgPath({ anchors: mappedAnchors, closed });
      if (!d) {
        setPenAnchors([]);
        return;
      }

      const xs = mappedAnchors.map((a) => a.x);
      const ys = mappedAnchors.map((a) => a.y);
      const originX = Math.round(((Math.min(...xs) + Math.max(...xs)) / 2) * 10) / 10;
      const originY = Math.round(((Math.min(...ys) + Math.max(...ys)) / 2) * 10) / 10;

      const color = getContrastingVectorColor(studioDoc.artboard.backgroundColor);
      const strokeW = Math.max(
        4,
        Math.round(Math.min(studioDoc.artboard.width, studioDoc.artboard.height) * 0.005)
      );

      const id = `Pen_Path_${Math.floor(100 + Math.random() * 900)}`;
      const innerSvg = closed
        ? `<path d="${d}" fill="${color}" stroke="none" />`
        : `<path d="${d}" fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" />`;

      dispatchCommand(
        {
          type: 'upsert_layer',
          id,
          name: closed ? 'Pen Shape' : 'Pen Path',
          parentId: isolatedGroupId ?? undefined,
          innerSvg,
          transform: { originX, originY },
        },
        'ui'
      );

      setSelectedLayerIds([id]);
      setPenAnchors([]);
      setPenHoverPt(null);
      penDragRef.current = null;
    },
    [
      dispatchCommand,
      isolatedGroupId,
      layers,
      setSelectedLayerIds,
      studioDoc.artboard.backgroundColor,
      studioDoc.artboard.height,
      studioDoc.artboard.width,
    ]
  );

  const commitPencilStroke = useCallback(
    (rawWorldPoints: Point2D[]) => {
      const minDim = Math.min(studioDoc.artboard.width, studioDoc.artboard.height);
      const epsilon = Math.max(3, minDim * 0.0035);
      const closeThreshold = Math.max(24, minDim * 0.028);

      const parentMat = isolatedGroupId
        ? getLayerWorldMatrix(isolatedGroupId, layers)
        : new DOMMatrix();

      const localPts = rawWorldPoints.map((p) =>
        worldPointToLocalPoint(p.x, p.y, parentMat)
      );

      const fitted = fitFreehandToBezierPath(localPts, {
        epsilon,
        closeThreshold,
        tension: 1,
      });

      if (!fitted) return;

      const color = getContrastingVectorColor(studioDoc.artboard.backgroundColor);
      const strokeW = Math.max(4, Math.round(minDim * 0.0045));
      const id = `Pencil_Path_${Math.floor(100 + Math.random() * 900)}`;

      const innerSvg = fitted.closed
        ? `<path d="${fitted.d}" fill="${color}" stroke="none" />`
        : `<path d="${fitted.d}" fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" />`;

      dispatchCommand(
        {
          type: 'upsert_layer',
          id,
          name: fitted.closed ? 'Freehand Shape' : 'Freehand Stroke',
          parentId: isolatedGroupId ?? undefined,
          innerSvg,
          transform: { originX: fitted.originX, originY: fitted.originY },
        },
        'ui'
      );

      setSelectedLayerIds([id]);
    },
    [
      dispatchCommand,
      isolatedGroupId,
      layers,
      setSelectedLayerIds,
      studioDoc.artboard.backgroundColor,
      studioDoc.artboard.height,
      studioDoc.artboard.width,
    ]
  );

  // Clear drafts when switching away from Pen / Pencil
  useEffect(() => {
    if (activeTool !== 'pen') {
      setPenAnchors([]);
      setPenHoverPt(null);
      setPenCtrlHeld(false);
      penDragRef.current = null;
    }
    if (activeTool !== 'pencil') {
      setPencilPoints(null);
    }
  }, [activeTool]);

  // Keyboard listeners for Pen tool (Enter, Escape, Backspace, Ctrl/Cmd hold indicator)
  useEffect(() => {
    if (activeTool !== 'pen') return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) setPenCtrlHeld(true);
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (penAnchorsRef.current.length === 0) return;

      const meta = e.metaKey || e.ctrlKey;
      if (meta && !e.shiftKey && (e.code === 'KeyZ' || e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        e.stopPropagation();
        setPenAnchors((prev) => prev.slice(0, -1));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commitPenPath(penAnchorsRef.current, false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setPenAnchors([]);
        setPenHoverPt(null);
        penDragRef.current = null;
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        setPenAnchors((prev) => prev.slice(0, -1));
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) setPenCtrlHeld(false);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [activeTool, commitPenPath]);

  // Global drag tracking for Pen handle pulling / Ctrl-adjust & Pencil drawing
  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      if (activeTool === 'pen') {
        const pt = clientToSvgPoint(e.clientX, e.clientY);
        const drag = penDragRef.current;

        if (!drag) {
          if (penAnchorsRef.current.length > 0) {
            setPenHoverPt(pt);
          }
          return;
        }

        if (drag.kind === 'new-handle') {
          setPenAnchors((prev) => {
            const idx = drag.index;
            const target = prev[idx];
            if (!target) return prev;
            const dx = pt.x - target.x;
            const dy = pt.y - target.y;
            const breakSym = e.altKey || drag.altBroken;
            if (e.altKey) drag.altBroken = true;

            return prev.map((a, i) => {
              if (i !== idx) return a;
              if (breakSym) {
                // Alt+Drag: move ONLY outgoing handle to create a crisp corner curve
                return {
                  ...a,
                  outX: pt.x,
                  outY: pt.y,
                  smooth: false,
                };
              }
              return {
                ...a,
                inX: a.x - dx,
                inY: a.y - dy,
                outX: pt.x,
                outY: pt.y,
                smooth: true,
              };
            });
          });
        } else if (drag.kind === 'adjust-anchor') {
          let targetX = pt.x;
          let targetY = pt.y;
          if (e.shiftKey) {
            const snapped = constrainAnchorDrag45(
              drag.startX,
              drag.startY,
              targetX,
              targetY
            );
            targetX = snapped.x;
            targetY = snapped.y;
          }
          const dx = targetX - drag.startX;
          const dy = targetY - drag.startY;
          setPenAnchors(moveBezierAnchor(drag.startAnchors, drag.index, dx, dy));
        } else if (drag.kind === 'adjust-handle') {
          setPenAnchors(
            moveBezierHandle(
              drag.startAnchors,
              drag.index,
              drag.which,
              pt.x,
              pt.y,
              e.altKey
            )
          );
        }
      } else if (activeTool === 'pencil' && pencilPointsRef.current) {
        const pt = clientToSvgPoint(e.clientX, e.clientY);
        const minSpacing = Math.max(2, 6 / Math.max(0.15, zoom));
        setPencilPoints((prev) => {
          if (!prev || prev.length === 0) return [pt];
          const last = prev[prev.length - 1];
          if (Math.hypot(pt.x - last.x, pt.y - last.y) < minSpacing) return prev;
          return [...prev, pt];
        });
      }
    };

    const handleUp = () => {
      if (activeTool === 'pen' && penDragRef.current) {
        penDragRef.current = null;
      }
      if (activeTool === 'pencil' && pencilPointsRef.current) {
        const pts = pencilPointsRef.current;
        setPencilPoints(null);
        if (pts.length >= 2) {
          commitPencilStroke(pts);
        }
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
  }, [activeTool, clientToSvgPoint, commitPencilStroke, zoom]);

  const handlePenCanvasPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (activeTool !== 'pen' || e.button !== 0) return;
      e.preventDefault();

      const pt = clientToSvgPoint(e.clientX, e.clientY);
      const current = penAnchorsRef.current;
      const hitThreshold = Math.max(18, 22 / Math.max(0.12, zoom));

      // Holding Ctrl / Cmd while in Pen tool lets you grab & adjust any existing anchor or handle on the active draft!
      if ((e.ctrlKey || e.metaKey) && current.length > 0) {
        for (let i = 0; i < current.length; i++) {
          const a = current[i];
          if (Math.hypot(pt.x - a.outX, pt.y - a.outY) <= hitThreshold && Math.hypot(a.outX - a.x, a.outY - a.y) > 1) {
            penDragRef.current = {
              kind: 'adjust-handle',
              index: i,
              which: 'out',
              startAnchors: current,
            };
            return;
          }
          if (Math.hypot(pt.x - a.inX, pt.y - a.inY) <= hitThreshold && Math.hypot(a.inX - a.x, a.inY - a.y) > 1) {
            penDragRef.current = {
              kind: 'adjust-handle',
              index: i,
              which: 'in',
              startAnchors: current,
            };
            return;
          }
          if (Math.hypot(pt.x - a.x, pt.y - a.y) <= hitThreshold) {
            penDragRef.current = {
              kind: 'adjust-anchor',
              index: i,
              startX: a.x,
              startY: a.y,
              startAnchors: current,
            };
            return;
          }
        }
        return;
      }

      // Clicking near the first anchor closes the path cleanly
      if (current.length >= 3) {
        const first = current[0];
        if (Math.hypot(pt.x - first.x, pt.y - first.y) <= hitThreshold * 1.4) {
          commitPenPath(current, true);
          return;
        }
      }

      // Double-click finishes an open path
      if (e.detail >= 2 && current.length >= 2) {
        commitPenPath(current, false);
        return;
      }

      const newAnchor: BezierAnchor = {
        x: pt.x,
        y: pt.y,
        inX: pt.x,
        inY: pt.y,
        outX: pt.x,
        outY: pt.y,
        smooth: false,
      };
      const next = [...current, newAnchor];
      setPenAnchors(next);
      penDragRef.current = {
        kind: 'new-handle',
        index: next.length - 1,
        altBroken: e.altKey,
      };
    },
    [activeTool, clientToSvgPoint, commitPenPath, zoom]
  );

  const handlePencilCanvasPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (activeTool !== 'pencil' || e.button !== 0) return;
      e.preventDefault();
      const pt = clientToSvgPoint(e.clientX, e.clientY);
      setPencilPoints([pt]);
    },
    [activeTool, clientToSvgPoint]
  );

  const finishPenOpen = useCallback(() => {
    commitPenPath(penAnchorsRef.current, false);
  }, [commitPenPath]);

  const cancelPen = useCallback(() => {
    setPenAnchors([]);
    setPenHoverPt(null);
    penDragRef.current = null;
  }, []);

  return {
    penAnchors,
    penHoverPt,
    penCtrlHeld,
    pencilPoints,
    handlePenCanvasPointerDown,
    handlePencilCanvasPointerDown,
    finishPenOpen,
    cancelPen,
  };
}
