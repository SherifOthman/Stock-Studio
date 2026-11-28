import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StudioCommand } from '../../../core/commands/commandBus';
import { parseSvgRoot } from '../../../core/document/svgEngine';
import {
  getLayerWorldMatrix,
  worldPointToLocalPoint,
} from '../../../core/document/transformMatrix';
import { StudioTool, VectorLayerMeta } from '../../../core/types';
import {
  constrainAnchorDrag45,
  deleteBezierAnchor,
  EditablePathData,
  moveBezierAnchor,
  moveBezierHandle,
  parsePolygonPointsToBezier,
  parseSvgPathToBezier,
  serializeBezierToSvgPath,
  toggleBezierAnchorSmooth,
} from './bezierPath';

interface DirectSelectionPathEntry {
  index: number;
  tag: 'path' | 'polygon' | 'polyline';
  data: EditablePathData;
}

interface UseDirectSelectionArgs {
  activeTool: StudioTool;
  selectedLayerId: string | null;
  layers: VectorLayerMeta[];
  svgString: string;
  isLocked: boolean;
  svgHostRef: React.RefObject<HTMLDivElement | null>;
  clientToSvgPoint: (clientX: number, clientY: number) => { x: number; y: number };
  dispatchCommand: (
    command: StudioCommand,
    source?: 'ui' | 'bridge' | 'playground',
    options?: { coalesceKey?: string; coalesceMs?: number }
  ) => unknown;
}

type DirectDragState =
  | {
      kind: 'anchor';
      index: number;
      startLocalX: number;
      startLocalY: number;
      startAnchors: EditablePathData['anchors'];
      startClientX: number;
      startClientY: number;
      moved: boolean;
      altDown: boolean;
    }
  | {
      kind: 'handle';
      index: number;
      which: 'in' | 'out';
      startAnchors: EditablePathData['anchors'];
      moved: boolean;
    };

function extractEditablePathsFromLayer(
  svgString: string,
  layerId: string
): DirectSelectionPathEntry[] {
  const { svg } = parseSvgRoot(svgString);
  const g = Array.from(svg.querySelectorAll('g[id]')).find(
    (el) => el.getAttribute('id') === layerId
  );
  if (!g) return [];

  const allowed = new Set(['path', 'polygon', 'polyline']);
  const elements: Element[] = [];
  const walk = (node: Element, skipNestedManagedGroups: boolean) => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'defs') continue;
      if (
        skipNestedManagedGroups &&
        tag === 'g' &&
        child.getAttribute('id') &&
        !child.getAttribute('id')!.startsWith('__VM_') &&
        child.getAttribute('data-vm-internal') !== 'true'
      ) {
        continue;
      }
      if (allowed.has(tag)) {
        elements.push(child);
      } else {
        walk(child, skipNestedManagedGroups);
      }
    }
  };
  walk(g, true);
  if (elements.length === 0) {
    walk(g, false);
  }

  const entries: DirectSelectionPathEntry[] = [];
  elements.forEach((el, idx) => {
    const tag = el.tagName.toLowerCase() as 'path' | 'polygon' | 'polyline';
    let parsed: EditablePathData | null = null;
    if (tag === 'path') {
      parsed = parseSvgPathToBezier(el.getAttribute('d') || '');
    } else {
      parsed = parsePolygonPointsToBezier(
        el.getAttribute('points') || '',
        tag === 'polygon'
      );
    }
    if (parsed && parsed.anchors.length >= 2) {
      entries.push({ index: idx, tag, data: parsed });
    }
  });

  return entries;
}

function findLiveEditableDomElement(
  svgHost: HTMLDivElement | null,
  layerId: string,
  pathIndex: number
): Element | null {
  if (!svgHost) return null;
  const g = svgHost.querySelector(`g[id="${CSS.escape(layerId)}"]`);
  if (!g) return null;

  const allowed = new Set(['path', 'polygon', 'polyline']);
  const elements: Element[] = [];
  const walk = (node: Element, skipNestedManagedGroups: boolean) => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'defs') continue;
      if (
        skipNestedManagedGroups &&
        tag === 'g' &&
        child.getAttribute('id') &&
        !child.getAttribute('id')!.startsWith('__VM_') &&
        child.getAttribute('data-vm-internal') !== 'true'
      ) {
        continue;
      }
      if (allowed.has(tag)) {
        elements.push(child);
      } else {
        walk(child, skipNestedManagedGroups);
      }
    }
  };
  walk(g, true);
  if (elements.length === 0) walk(g, false);
  return elements[pathIndex] ?? null;
}

export function useDirectSelection({
  activeTool,
  selectedLayerId,
  layers,
  svgString,
  isLocked,
  svgHostRef,
  clientToSvgPoint,
  dispatchCommand,
}: UseDirectSelectionArgs) {
  const isActive = activeTool === 'direct-select' && Boolean(selectedLayerId) && !isLocked;

  const [activePathIndex, setActivePathIndex] = useState(0);
  const [selectedAnchorIndex, setSelectedAnchorIndex] = useState<number | null>(null);
  const [liveData, setLiveData] = useState<EditablePathData | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef<DirectDragState | null>(null);
  const latestDataRef = useRef<EditablePathData | null>(null);

  const parsedEntries = useMemo(() => {
    if (!isActive || !selectedLayerId) return [];
    return extractEditablePathsFromLayer(svgString, selectedLayerId);
  }, [isActive, selectedLayerId, svgString]);

  const safePathIndex = useMemo(() => {
    if (parsedEntries.length === 0) return 0;
    const exists = parsedEntries.some((e) => e.index === activePathIndex);
    return exists ? activePathIndex : parsedEntries[0].index;
  }, [parsedEntries, activePathIndex]);

  const activeEntry = useMemo(
    () => parsedEntries.find((e) => e.index === safePathIndex) ?? null,
    [parsedEntries, safePathIndex]
  );

  // Reset anchor & sub-path index when switching layers or exiting tool
  useEffect(() => {
    setActivePathIndex(0);
    setSelectedAnchorIndex(null);
    setLiveData(null);
    dragRef.current = null;
    latestDataRef.current = null;
    setIsDragging(false);
  }, [selectedLayerId, isActive]);

  // Clear stale liveData when SVG document updates externally (undo/redo/commit)
  useEffect(() => {
    if (!dragRef.current) {
      setLiveData(null);
      latestDataRef.current = null;
      if (
        selectedAnchorIndex !== null &&
        activeEntry &&
        selectedAnchorIndex >= activeEntry.data.anchors.length
      ) {
        setSelectedAnchorIndex(Math.max(0, activeEntry.data.anchors.length - 1));
      }
    }
  }, [svgString, activeEntry, selectedAnchorIndex]);

  const layerWorldMatrix = useMemo(() => {
    if (!selectedLayerId) return new DOMMatrix();
    return getLayerWorldMatrix(selectedLayerId, layers);
  }, [selectedLayerId, layers]);

  const currentData = liveData ?? activeEntry?.data ?? null;

  const commitPathData = useCallback(
    (nextData: EditablePathData) => {
      if (!selectedLayerId) return;
      const d = serializeBezierToSvgPath(nextData);
      if (!d) return;
      dispatchCommand(
        {
          type: 'update_layer_path',
          layerId: selectedLayerId,
          pathIndex: safePathIndex,
          d,
        },
        'ui'
      );
    },
    [dispatchCommand, safePathIndex, selectedLayerId]
  );

  // Capture Delete / Backspace to remove selected anchor cleanly without deleting the entire layer
  useEffect(() => {
    if (!isActive || selectedAnchorIndex === null || !currentData) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        const next = deleteBezierAnchor(currentData, selectedAnchorIndex);
        if (next) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedAnchorIndex(
            Math.min(selectedAnchorIndex, next.anchors.length - 1)
          );
          commitPathData(next);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isActive, selectedAnchorIndex, currentData, commitPathData]);

  // Global pointermove / pointerup listeners while dragging anchor or handle
  useEffect(() => {
    if (!isDragging || !selectedLayerId || !activeEntry) return;

    const handleMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;

      const worldPt = clientToSvgPoint(e.clientX, e.clientY);
      const localPt = worldPointToLocalPoint(worldPt.x, worldPt.y, layerWorldMatrix);

      let nextAnchors = d.startAnchors;
      if (d.kind === 'anchor') {
        if (!d.moved && Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY) > 2.5) {
          d.moved = true;
        }
        if (!d.moved) return;

        let targetX = localPt.x;
        let targetY = localPt.y;
        if (e.shiftKey) {
          const snapped = constrainAnchorDrag45(
            d.startLocalX,
            d.startLocalY,
            targetX,
            targetY
          );
          targetX = snapped.x;
          targetY = snapped.y;
        }
        const dx = targetX - d.startLocalX;
        const dy = targetY - d.startLocalY;
        nextAnchors = moveBezierAnchor(d.startAnchors, d.index, dx, dy);
      } else {
        d.moved = true;
        nextAnchors = moveBezierHandle(
          d.startAnchors,
          d.index,
          d.which,
          localPt.x,
          localPt.y,
          e.altKey
        );
      }

      const nextData: EditablePathData = {
        anchors: nextAnchors,
        closed: activeEntry.data.closed,
      };
      latestDataRef.current = nextData;
      setLiveData(nextData);

      // Update live SVG <path> DOM element directly at 60fps
      const liveEl = findLiveEditableDomElement(
        svgHostRef.current,
        selectedLayerId,
        safePathIndex
      );
      if (liveEl && liveEl.tagName.toLowerCase() === 'path') {
        liveEl.setAttribute('d', serializeBezierToSvgPath(nextData));
      }
    };

    const handleUp = () => {
      const d = dragRef.current;
      const latest = latestDataRef.current;
      dragRef.current = null;
      latestDataRef.current = null;
      setIsDragging(false);

      if (!d) return;

      // Alt + Click (without drag) toggles between sharp corner and smooth symmetric Bézier anchor
      if (d.kind === 'anchor' && !d.moved && d.altDown) {
        const toggled = toggleBezierAnchorSmooth(
          d.startAnchors,
          d.index,
          activeEntry.data.closed
        );
        commitPathData({ anchors: toggled, closed: activeEntry.data.closed });
        setLiveData(null);
        return;
      }

      if (d.moved && latest) {
        commitPathData(latest);
      } else {
        setLiveData(null);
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
  }, [
    isDragging,
    selectedLayerId,
    activeEntry,
    clientToSvgPoint,
    layerWorldMatrix,
    svgHostRef,
    safePathIndex,
    commitPathData,
  ]);

  const handleAnchorPointerDown = useCallback(
    (index: number, e: React.PointerEvent) => {
      if (!currentData || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();

      const anchor = currentData.anchors[index];
      if (!anchor) return;

      setSelectedAnchorIndex(index);
      dragRef.current = {
        kind: 'anchor',
        index,
        startLocalX: anchor.x,
        startLocalY: anchor.y,
        startAnchors: currentData.anchors,
        startClientX: e.clientX,
        startClientY: e.clientY,
        moved: false,
        altDown: e.altKey,
      };
      setIsDragging(true);
    },
    [currentData]
  );

  const handleControlPointerDown = useCallback(
    (index: number, which: 'in' | 'out', e: React.PointerEvent) => {
      if (!currentData || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();

      setSelectedAnchorIndex(index);
      dragRef.current = {
        kind: 'handle',
        index,
        which,
        startAnchors: currentData.anchors,
        moved: false,
      };
      setIsDragging(true);
    },
    [currentData]
  );

  const selectSubPath = useCallback((pathIdx: number) => {
    setActivePathIndex(pathIdx);
    setSelectedAnchorIndex(null);
    setLiveData(null);
  }, []);

  return {
    isActive,
    currentData,
    allPaths: parsedEntries,
    activePathIndex: safePathIndex,
    selectedAnchorIndex,
    setSelectedAnchorIndex,
    layerWorldMatrix,
    isDragging,
    handleAnchorPointerDown,
    handleControlPointerDown,
    selectSubPath,
  };
}
