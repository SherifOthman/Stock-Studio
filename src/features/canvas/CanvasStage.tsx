import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  ChevronRight,
  Crop,
  FileCode2,
  FolderOpen,
  Grid3x3,
  Magnet,
  Maximize2,
  PanelLeftOpen,
  PanelRightOpen,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import { parseColorToRgba, rgbToHex } from '../../core/audit/stockAudit';
import {
  buildDrawnShapeMarkup,
  buildPolygonPoints,
  buildStarPoints,
  getContrastingVectorColor,
} from '../../core/document/svgEngine';
import {
  decomposeMatrixToLayerTransform,
  getAncestorWorldMatrix,
  getLayerWorldMatrix,
  layerTransformToMatrix,
  worldDeltaToLocalDelta,
  worldPointToLocalPoint,
} from '../../core/document/transformMatrix';
import {
  combineTransformWithMotion,
  evaluateLayerMotion,
  formatSvgTransform,
} from '../../core/motion/motionEngine';
import {
  ArtboardBackgroundMode,
  LayerTransform,
  ParametricShapeKind,
  StudioTool,
} from '../../core/types';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import {
  CachedLayerBox,
  registerLiveCanvasSvg,
  useStudioStore,
} from '../../store/useStudioStore';
import { BezierAnchor, serializeBezierToSvgPath } from './tools/bezierPath';
import { DirectSelectionOverlay } from './tools/DirectSelectionOverlay';
import { LiveCornerWidgets } from './tools/LiveCornerWidgets';
import { computeSmartGuidesSnap, SnapBox } from './tools/smartGuides';
import { useDirectSelection } from './tools/useDirectSelection';
import { useDragToCrop } from './tools/useDragToCrop';
import { usePenAndPencil } from './tools/usePenAndPencil';

type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface SelectionBox {
  /** Artboard-local CSS coordinates (pre-zoom) */
  cssCx: number;
  cssCy: number;
  cssW: number;
  cssH: number;
  /** Exact SVG artboard coordinates */
  svgCx: number;
  svgCy: number;
  svgW: number;
  svgH: number;
  /** Local rotation in degrees (non-zero for single OBB selection) */
  rotation: number;
  /** Single-layer OBB metadata for glitch-free local-axis transform */
  isSingleObb: boolean;
  rawBox?: { x: number; y: number; width: number; height: number };
  label: string;
  allLocked: boolean;
}

interface MarqueeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DrawPreview {
  kind: ParametricShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const VECTOR_BG_MODES: Array<{ id: ArtboardBackgroundMode; label: string; tip: string }> = [
  { id: 'solid', label: 'BG On', tip: 'Show background layer on artboard' },
  {
    id: 'transparent',
    label: 'Transparent',
    tip: 'Hide background layer for transparent PNG preview & export',
  },
];

const MOTION_BG_MODES: Array<{ id: ArtboardBackgroundMode; label: string; tip: string }> = [
  { id: 'solid', label: 'Solid', tip: 'Solid artboard backdrop' },
  { id: 'black', label: 'Black', tip: 'Pure black video backdrop' },
  { id: 'chroma-green', label: 'Chroma', tip: 'Chroma key green backdrop' },
  { id: 'transparent', label: 'Alpha', tip: 'Transparent alpha checkerboard' },
];

const HANDLE_BASE_ANGLES: Record<ResizeHandle, number> = {
  e: 0,
  se: 45,
  s: 90,
  sw: 135,
  w: 180,
  nw: 225,
  n: 270,
  ne: 315,
};

function getRotatedCursor(handle: ResizeHandle, rotationDeg: number): string {
  const angle = (((HANDLE_BASE_ANGLES[handle] + rotationDeg) % 180) + 180) % 180;
  if (angle < 22.5 || angle >= 157.5) return 'ew-resize';
  if (angle < 67.5) return 'nwse-resize';
  if (angle < 112.5) return 'ns-resize';
  return 'nesw-resize';
}

const HANDLE_POSITIONS: Record<ResizeHandle, string> = {
  nw: '-top-1 -left-1',
  n: '-top-1 left-1/2 -translate-x-1/2',
  ne: '-top-1 -right-1',
  e: 'top-1/2 -right-1 -translate-y-1/2',
  se: '-bottom-1 -right-1',
  s: '-bottom-1 left-1/2 -translate-x-1/2',
  sw: '-bottom-1 -left-1',
  w: 'top-1/2 -left-1 -translate-y-1/2',
};

const SHAPE_TOOLS: StudioTool[] = ['rect', 'ellipse', 'polygon', 'star', 'line'];

function isShapeTool(tool: StudioTool): tool is ParametricShapeKind {
  return SHAPE_TOOLS.includes(tool);
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function snapLine45(x1: number, y1: number, x2: number, y2: number): { x2: number; y2: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return { x2, y2 };
  const angle = Math.atan2(dy, dx);
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  return {
    x2: x1 + Math.cos(snapped) * dist,
    y2: y1 + Math.sin(snapped) * dist,
  };
}

function constrainSquare(
  x1: number,
  y1: number,
  x2: number,
  y2: number
): { x2: number; y2: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return {
    x2: x1 + (dx >= 0 ? side : -side),
    y2: y1 + (dy >= 0 ? side : -side),
  };
}

type DragSession =
  | {
      kind: 'pan';
      startClientX: number;
      startClientY: number;
      startPanX: number;
      startPanY: number;
    }
  | {
      kind: 'marquee';
      startClientX: number;
      startClientY: number;
      stageRect: DOMRect;
    }
  | {
      kind: 'draw';
      shapeKind: ParametricShapeKind;
      startSvgX: number;
      startSvgY: number;
      currSvgX: number;
      currSvgY: number;
    }
  | {
      kind: 'move';
      startClientX: number;
      startClientY: number;
      startBox: SelectionBox | null;
      siblingBoxes: SnapBox[];
      targets: Array<{ id: string; initial: LayerTransform }>;
      latestUpdates: Array<{ layerId: string; transform: Partial<LayerTransform> }>;
      hasMoved: boolean;
      altDuplicate: boolean;
    }
  | {
      kind: 'resize';
      handle: ResizeHandle;
      startClientX: number;
      startClientY: number;
      startBox: SelectionBox;
      targets: Array<{
        id: string;
        initial: LayerTransform;
        rawBox?: { x: number; y: number; width: number; height: number };
      }>;
      latestUpdates: Array<{ layerId: string; transform: Partial<LayerTransform> }>;
    }
  | {
      kind: 'rotate';
      centerClientX: number;
      centerClientY: number;
      startBox: SelectionBox;
      startAngleDeg: number;
      targets: Array<{
        id: string;
        initial: LayerTransform;
        rawBox?: { x: number; y: number; width: number; height: number };
      }>;
      latestUpdates: Array<{ layerId: string; transform: Partial<LayerTransform> }>;
    };

export const CanvasStage: React.FC = () => {
  const document = useStudioStore((s) => s.document);
  const layers = useStudioStore((s) => s.layers);
  const mode = useStudioStore((s) => s.mode);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const setSelectedLayerIds = useStudioStore((s) => s.setSelectedLayerIds);
  const toggleLayerSelection = useStudioStore((s) => s.toggleLayerSelection);
  const clearSelection = useStudioStore((s) => s.clearSelection);
  const isolatedGroupId = useStudioStore((s) => s.isolatedGroupId);
  const setIsolatedGroupId = useStudioStore((s) => s.setIsolatedGroupId);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const runAtomicAction = useStudioStore((s) => s.runAtomicAction);
  const activeTool = useStudioStore((s) => s.activeTool);
  const zoom = useStudioStore((s) => s.zoom);
  const panX = useStudioStore((s) => s.panX);
  const panY = useStudioStore((s) => s.panY);
  const setViewport = useStudioStore((s) => s.setViewport);
  const resetViewport = useStudioStore((s) => s.resetViewport);
  const playback = useStudioStore((s) => s.playback);
  const setPlayback = useStudioStore((s) => s.setPlayback);
  const setLayerBBoxes = useStudioStore((s) => s.setLayerBBoxes);
  const refreshLiveAudit = useStudioStore((s) => s.refreshLiveAudit);
  const openContextMenu = useStudioStore((s) => s.openContextMenu);
  const showToast = useStudioStore((s) => s.showToast);
  const showGrid = useStudioStore((s) => s.showGrid);
  const snapToGrid = useStudioStore((s) => s.snapToGrid);
  const gridSize = useStudioStore((s) => s.gridSize);
  const toggleGrid = useStudioStore((s) => s.toggleGrid);
  const toggleSnapToGrid = useStudioStore((s) => s.toggleSnapToGrid);
  const showLeftRail = useStudioStore((s) => s.showLeftRail);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const toggleAllPanels = useStudioStore((s) => s.toggleAllPanels);
  const setShowRightDock = useStudioStore((s) => s.setShowRightDock);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);

  const mainRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const fileDragDepthRef = useRef(0);

  const [spaceDown, setSpaceDown] = useState(false);
  const [isDraggingSvg, setIsDraggingSvg] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 900, height: 600 });
  const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const [drawPreview, setDrawPreview] = useState<DrawPreview | null>(null);
  const [liveAngleReadout, setLiveAngleReadout] = useState<number | null>(null);
  const [isAltDragging, setIsAltDragging] = useState(false);
  const [smartGuides, setSmartGuides] = useState<{ vLines: number[]; hLines: number[] }>({
    vLines: [],
    hLines: [],
  });

  // Eyedropper feedback toast
  const [eyedropperNotice, setEyedropperNotice] = useState<{
    hex: string;
    label: string;
  } | null>(null);

  const dragRef = useRef<DragSession | null>(null);

  const isFileTransfer = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const handleFileDragEnter = (e: React.DragEvent) => {
    if (!isFileTransfer(e)) return;
    e.preventDefault();
    fileDragDepthRef.current += 1;
    setIsDraggingSvg(true);
  };

  const handleFileDragOver = (e: React.DragEvent) => {
    if (!isFileTransfer(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleFileDragLeave = (e: React.DragEvent) => {
    if (!isFileTransfer(e)) return;
    e.preventDefault();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) {
      setIsDraggingSvg(false);
    }
  };

  const handleFileDrop = async (e: React.DragEvent) => {
    if (!isFileTransfer(e)) return;
    e.preventDefault();
    fileDragDepthRef.current = 0;
    setIsDraggingSvg(false);

    const droppedFiles = Array.from(e.dataTransfer.files ?? []);
    const svgFiles = droppedFiles.filter(
      (f) => f.name.toLowerCase().endsWith('.svg') || f.type === 'image/svg+xml'
    );

    if (svgFiles.length === 0) {
      showToast('Drop a valid .svg file to import into editable layers');
      return;
    }

    let importedCount = 0;
    for (const file of svgFiles) {
      try {
        const text = await file.text();
        if (!text.includes('<svg')) continue;
        importSvgAsNewTab(file.name, text);
        importedCount++;
      } catch {
        // Continue trying remaining files
      }
    }

    if (importedCount === 0) {
      showToast('Dropped file is not a valid SVG');
    }
  };

  // Observe stage container size
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Spacebar temporary pan (Vector) or Play/Pause (Motion)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTypingTarget(e.target)) {
        e.preventDefault();
        if (mode === 'motion') {
          const playing = useStudioStore.getState().playback.isPlaying;
          setPlayback({ isPlaying: !playing });
        } else {
          setSpaceDown(true);
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [mode, setPlayback]);

  // Fit artboard dimensions at zoom = 1
  const baseArtboardSize = useMemo(() => {
    const padding = 96;
    const availW = Math.max(240, stageSize.width - padding);
    const availH = Math.max(200, stageSize.height - padding);
    const aspect = document.artboard.width / document.artboard.height;
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    return { width: Math.round(w), height: Math.round(h) };
  }, [stageSize, document.artboard.width, document.artboard.height]);

  const cssPerSvgX = baseArtboardSize.width / Math.max(1, document.artboard.width);
  const cssPerSvgY = baseArtboardSize.height / Math.max(1, document.artboard.height);

  // Convert client screen coordinates to artboard SVG coordinates
  const clientToSvgCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const host = svgHostRef.current;
      if (!host) return { x: document.artboard.width / 2, y: document.artboard.height / 2 };
      const rect = host.getBoundingClientRect();
      const nx = (clientX - rect.left) / Math.max(1, rect.width);
      const ny = (clientY - rect.top) / Math.max(1, rect.height);
      return {
        x: Math.round(nx * document.artboard.width * 10) / 10,
        y: Math.round(ny * document.artboard.height * 10) / 10,
      };
    },
    [document.artboard.width, document.artboard.height]
  );

  // Interactive Copy Preview (2048px PNG) & Drag-to-Crop Copy Zoom (1536px PNG) to clipboard
  const dragCrop = useDragToCrop({
    document,
    clientToSvgCoords,
    showToast,
  });

  // Modular Pen (P) & Freehand Pencil (N) tool hook
  const {
    penAnchors,
    penHoverPt,
    penCtrlHeld,
    pencilPoints,
    handlePenCanvasPointerDown,
    handlePencilCanvasPointerDown,
  } = usePenAndPencil({
    activeTool,
    document,
    layers,
    isolatedGroupId,
    zoom,
    clientToSvgPoint: clientToSvgCoords,
    dispatchCommand,
    setSelectedLayerIds,
  });

  const singleSelectedLayerId = selectedLayerIds.length === 1 ? selectedLayerIds[0] : null;
  const singleSelectedLayerMeta = useMemo(
    () => (singleSelectedLayerId ? layers.find((l) => l.id === singleSelectedLayerId) ?? null : null),
    [layers, singleSelectedLayerId]
  );

  // Modular Direct Selection Tool (A) hook for anchor & Bézier handle editing
  const directSel = useDirectSelection({
    activeTool,
    selectedLayerId: singleSelectedLayerId,
    layers,
    svgString: document.svgString,
    isLocked: Boolean(singleSelectedLayerMeta?.locked),
    svgHostRef,
    clientToSvgPoint: clientToSvgCoords,
    dispatchCommand,
  });

  const handleCommitLiveCornerRx = useCallback(
    (layerId: string, nextRx: number) => {
      void dispatchCommand(
        { type: 'update_shape_params', layerId, params: { rx: nextRx } },
        'ui'
      );
    },
    [dispatchCommand]
  );

  // Measure live SVG-space AABB of a <g id="...">
  const measureGroupSvgBBox = useCallback(
    (svgEl: SVGSVGElement, gEl: SVGGElement): CachedLayerBox | null => {
      try {
        const raw = gEl.getBBox();
        if (raw.width === 0 && raw.height === 0) return null;
        const rootCtm = svgEl.getCTM();
        const elCtm = gEl.getCTM();
        if (rootCtm && elCtm) {
          const rel = rootCtm.inverse().multiply(elCtm);
          const pts = [
            new DOMPoint(raw.x, raw.y).matrixTransform(rel),
            new DOMPoint(raw.x + raw.width, raw.y).matrixTransform(rel),
            new DOMPoint(raw.x, raw.y + raw.height).matrixTransform(rel),
            new DOMPoint(raw.x + raw.width, raw.y + raw.height).matrixTransform(rel),
          ];
          const minX = Math.min(...pts.map((p) => p.x));
          const maxX = Math.max(...pts.map((p) => p.x));
          const minY = Math.min(...pts.map((p) => p.y));
          const maxY = Math.max(...pts.map((p) => p.y));
          return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        }
        return { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
      } catch {
        return null;
      }
    },
    []
  );

  // Measure and cache all layer bounding boxes for crisp 28x28 live thumbnails
  const refreshThumbnailBBoxes = useCallback(() => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;
    const currentLayers = useStudioStore.getState().layers;
    const boxes: Record<string, CachedLayerBox> = {};

    for (const l of currentLayers) {
      const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(l.id)}"]`);
      if (!gEl) continue;
      try {
        const raw = gEl.getBBox();
        if (raw.width > 0 || raw.height > 0) {
          const svgBox = measureGroupSvgBBox(svgEl, gEl);
          boxes[l.id] = svgBox ?? {
            x: raw.x,
            y: raw.y,
            width: Math.max(10, raw.width),
            height: Math.max(10, raw.height),
          };
        }
      } catch {
        // Hidden element fallback
      }
    }
    setLayerBBoxes(boxes);
  }, [measureGroupSvgBBox, setLayerBBoxes]);

  // Mount live SVG DOM
  useEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;

    const parser = new DOMParser();
    const parsed = parser.parseFromString(document.svgString, 'image/svg+xml');
    const svgEl = parsed.documentElement;
    if (!svgEl || svgEl.tagName.toLowerCase() !== 'svg') return;

    svgEl.setAttribute('width', '100%');
    svgEl.setAttribute('height', '100%');
    svgEl.style.display = 'block';
    svgEl.style.overflow = 'visible';

    if (document.artboard.backgroundMode !== 'solid') {
      for (const child of Array.from(svgEl.children)) {
        if (child.tagName.toLowerCase() === 'g') {
          const id = child.getAttribute('id') || '';
          if (id.startsWith('BG_')) {
            child.setAttribute('display', 'none');
          }
        }
      }
    }

    host.innerHTML = '';
    const imported = window.document.importNode(svgEl, true) as unknown as SVGSVGElement;
    host.appendChild(imported);
    registerLiveCanvasSvg(imported);

    const rafId = requestAnimationFrame(() => {
      refreshThumbnailBBoxes();
      refreshLiveAudit();
    });

    return () => {
      cancelAnimationFrame(rafId);
      registerLiveCanvasSvg(null);
    };
  }, [
    document.id,
    document.svgString,
    document.artboard.backgroundMode,
    refreshThumbnailBBoxes,
    refreshLiveAudit,
  ]);

  // Multi-level Illustrator Isolation Mode live-DOM visual dimming (never modifies SVG source-of-truth)
  useEffect(() => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;

    const allGroups = Array.from(svgEl.querySelectorAll<SVGGElement>('g'));
    for (const g of allGroups) {
      g.style.opacity = '';
    }

    if (!isolatedGroupId) return;

    const isolatedEl = svgEl.querySelector<SVGGElement>(
      `g[id="${CSS.escape(isolatedGroupId)}"]`
    );
    if (!isolatedEl) return;

    // Walk up from isolatedEl to root <svg>, dimming siblings at EVERY ancestor level (excluding BG_*)
    let curr: Element | null = isolatedEl;
    while (curr && curr !== svgEl) {
      const parent: Element | null = curr.parentElement;
      if (!parent) break;
      for (const sibling of Array.from(parent.children)) {
        if (sibling === curr) continue;
        if (sibling.tagName.toLowerCase() === 'g' && sibling.hasAttribute('id')) {
          const sibId = sibling.getAttribute('id') || '';
          if (!sibId.startsWith('BG_')) {
            (sibling as SVGGElement).style.opacity = '0.24';
          }
        }
      }
      curr = parent;
    }
  }, [isolatedGroupId, document.svgString, document.artboard.backgroundMode]);

  // Apply deterministic motion transforms in Motion Studio
  const applyMotionTransformsToDom = useCallback((timeSec: number) => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;

    const state = useStudioStore.getState();
    const { duration, seamlessLoop } = state.playback;
    const t = duration > 0 ? timeSec / duration : 0;
    const refSize = Math.min(state.document.artboard.width, state.document.artboard.height);

    for (const layer of state.layers) {
      const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(layer.id)}"]`);
      if (!gEl) continue;

      if (state.mode === 'motion' && layer.motion.enabled && layer.motion.preset !== 'none') {
        const delta = evaluateLayerMotion(layer.motion, t, seamlessLoop, refSize);
        const combined = combineTransformWithMotion(layer.transform, delta);
        const str = formatSvgTransform(combined);
        if (str) gEl.setAttribute('transform', str);
        else gEl.removeAttribute('transform');

        if (delta.opacityMult < 0.999) {
          gEl.setAttribute('opacity', String(delta.opacityMult));
        } else {
          gEl.removeAttribute('opacity');
        }
      } else {
        const baseStr = formatSvgTransform(layer.transform);
        if (baseStr) gEl.setAttribute('transform', baseStr);
        else gEl.removeAttribute('transform');
        gEl.removeAttribute('opacity');
      }
    }
  }, []);

  useEffect(() => {
    applyMotionTransformsToDom(playback.currentTime);
  }, [
    playback.currentTime,
    playback.duration,
    playback.seamlessLoop,
    mode,
    document.svgString,
    document.motions,
    applyMotionTransformsToDom,
  ]);

  // 60fps playback loop in Motion Studio
  useEffect(() => {
    if (!playback.isPlaying || mode !== 'motion') return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dtSec = (now - lastTs) / 1000;
      lastTs = now;

      const cur = useStudioStore.getState().playback;
      let nextTime = cur.currentTime + dtSec;
      if (nextTime >= cur.duration) {
        if (cur.seamlessLoop) {
          nextTime = nextTime % cur.duration;
        } else {
          nextTime = cur.duration;
          setPlayback({ currentTime: nextTime, isPlaying: false });
          applyMotionTransformsToDom(nextTime);
          return;
        }
      }

      setPlayback({ currentTime: nextTime });
      applyMotionTransformsToDom(nextTime);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playback.isPlaying, mode, setPlayback, applyMotionTransformsToDom]);

  // Deduplicate selected IDs so if both a group and its child are selected, only the group is manipulated
  const deduplicateIds = useCallback(
    (ids: string[]) => {
      const byId = new Map(layers.map((l) => [l.id, l]));
      return ids.filter((id) => {
        let curr = byId.get(id)?.parentId ?? null;
        while (curr) {
          if (ids.includes(curr)) return false;
          curr = byId.get(curr)?.parentId ?? null;
        }
        return true;
      });
    },
    [layers]
  );

  const effectiveSelectedIds = useMemo(
    () => deduplicateIds(selectedLayerIds),
    [deduplicateIds, selectedLayerIds]
  );

  // Compute true Oriented Bounding Box (OBB) for explicit layer IDs
  const computeSelectionBoxForIds = useCallback(
    (rawIds: string[]): SelectionBox | null => {
      const ids = deduplicateIds(rawIds);
      if (ids.length === 0 || !svgHostRef.current) return null;
      const svgEl = svgHostRef.current.querySelector('svg');
      if (!svgEl) return null;

      if (ids.length === 1) {
        const id = ids[0];
        const meta = layers.find((l) => l.id === id);
        if (!meta || !meta.visible) return null;
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(id)}"]`);
        if (!gEl) return null;

        let ancestorsIdentity = true;
        let parentId = meta.parentId;
        while (parentId) {
          const p = layers.find((l) => l.id === parentId);
          if (
            p &&
            (Math.abs(p.transform.x) > 0.01 ||
              Math.abs(p.transform.y) > 0.01 ||
              Math.abs(p.transform.scaleX - 1) > 0.001 ||
              Math.abs(p.transform.scaleY - 1) > 0.001 ||
              Math.abs(p.transform.rotation) > 0.01)
          ) {
            ancestorsIdentity = false;
            break;
          }
          parentId = p?.parentId ?? null;
        }

        if (ancestorsIdentity) {
          try {
            const raw = gEl.getBBox();
            const rawW = Math.max(raw.width, 16);
            const rawH = Math.max(raw.height, 16);
            const rawX = raw.width < 16 ? raw.x - (16 - raw.width) / 2 : raw.x;
            const rawY = raw.height < 16 ? raw.y - (16 - raw.height) / 2 : raw.y;

            const t = meta.transform;
            const localCx = rawX + rawW / 2;
            const localCy = rawY + rawH / 2;

            const scaledCx = (localCx - t.originX) * t.scaleX;
            const scaledCy = (localCy - t.originY) * t.scaleY;

            const rad = (t.rotation * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);

            const svgCx = t.originX + t.x + (scaledCx * cos - scaledCy * sin);
            const svgCy = t.originY + t.y + (scaledCx * sin + scaledCy * cos);
            const svgW = Math.max(12, rawW * Math.abs(t.scaleX));
            const svgH = Math.max(12, rawH * Math.abs(t.scaleY));

            return {
              svgCx,
              svgCy,
              svgW,
              svgH,
              cssCx: svgCx * cssPerSvgX,
              cssCy: svgCy * cssPerSvgY,
              cssW: svgW * cssPerSvgX,
              cssH: svgH * cssPerSvgY,
              rotation: t.rotation,
              isSingleObb: true,
              rawBox: { x: rawX, y: rawY, width: rawW, height: rawH },
              label: meta.name,
              allLocked: meta.locked,
            };
          } catch {
            return null;
          }
        }
      }

      let svgMinX = Infinity;
      let svgMinY = Infinity;
      let svgMaxX = -Infinity;
      let svgMaxY = -Infinity;
      let matchedCount = 0;
      let allLocked = true;
      let singleName = '';

      for (const id of ids) {
        const meta = layers.find((l) => l.id === id);
        if (!meta || !meta.visible) continue;
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(id)}"]`);
        if (!gEl) continue;

        const svgBox = measureGroupSvgBBox(svgEl, gEl);
        if (!svgBox) continue;

        svgMinX = Math.min(svgMinX, svgBox.x);
        svgMinY = Math.min(svgMinY, svgBox.y);
        svgMaxX = Math.max(svgMaxX, svgBox.x + Math.max(12, svgBox.width));
        svgMaxY = Math.max(svgMaxY, svgBox.y + Math.max(12, svgBox.height));

        if (!meta.locked) allLocked = false;
        singleName = meta.name;
        matchedCount++;
      }

      if (matchedCount === 0 || !Number.isFinite(svgMinX)) return null;

      const svgW = Math.max(12, svgMaxX - svgMinX);
      const svgH = Math.max(12, svgMaxY - svgMinY);
      const svgCx = svgMinX + svgW / 2;
      const svgCy = svgMinY + svgH / 2;

      return {
        svgCx,
        svgCy,
        svgW,
        svgH,
        cssCx: svgCx * cssPerSvgX,
        cssCy: svgCy * cssPerSvgY,
        cssW: svgW * cssPerSvgX,
        cssH: svgH * cssPerSvgY,
        rotation: 0,
        isSingleObb: false,
        label: matchedCount > 1 ? `${matchedCount} layers` : singleName,
        allLocked,
      };
    },
    [deduplicateIds, layers, measureGroupSvgBBox, cssPerSvgX, cssPerSvgY]
  );

  useEffect(() => {
    if (dragRef.current) return;
    const id = requestAnimationFrame(() =>
      setSelectionBox(computeSelectionBoxForIds(effectiveSelectedIds))
    );
    return () => cancelAnimationFrame(id);
  }, [computeSelectionBoxForIds, effectiveSelectedIds, document.svgString, playback.currentTime, mode]);

  // Build drag targets with raw local bboxes
  const buildUnlockedTargets = (ids: string[]) => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    const targets: Array<{
      id: string;
      initial: LayerTransform;
      rawBox?: { x: number; y: number; width: number; height: number };
    }> = [];

    for (const id of ids) {
      const meta = layers.find((l) => l.id === id);
      if (!meta || meta.locked || !meta.visible) continue;
      let rawBox: { x: number; y: number; width: number; height: number } | undefined;
      if (svgEl) {
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(id)}"]`);
        if (gEl) {
          try {
            const raw = gEl.getBBox();
            const rawW = Math.max(raw.width, 16);
            const rawH = Math.max(raw.height, 16);
            const rawX = raw.width < 16 ? raw.x - (16 - raw.width) / 2 : raw.x;
            const rawY = raw.height < 16 ? raw.y - (16 - raw.height) / 2 : raw.y;
            rawBox = { x: rawX, y: rawY, width: rawW, height: rawH };
          } catch {
            rawBox = undefined;
          }
        }
      }
      targets.push({
        id: meta.id,
        initial: { ...meta.transform },
        rawBox,
      });
    }
    return targets;
  };

  // Start resize from any of the 8 Illustrator OBB handles
  const handleResizePointerDown = (e: React.PointerEvent, handle: ResizeHandle) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!selectionBox || selectionBox.allLocked) return;
    const targets = buildUnlockedTargets(effectiveSelectedIds);
    if (targets.length === 0) return;

    dragRef.current = {
      kind: 'resize',
      handle,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startBox: { ...selectionBox },
      targets,
      latestUpdates: [],
    };
    stageRef.current?.setPointerCapture(e.pointerId);
  };

  // Start rotation from top rotation handle
  const handleRotatePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!selectionBox || selectionBox.allLocked || !svgHostRef.current) return;
    const targets = buildUnlockedTargets(effectiveSelectedIds);
    if (targets.length === 0) return;

    const hostRect = svgHostRef.current.getBoundingClientRect();
    const centerClientX = hostRect.left + selectionBox.cssCx * zoom;
    const centerClientY = hostRect.top + selectionBox.cssCy * zoom;
    const startAngleDeg =
      (Math.atan2(e.clientY - centerClientY, e.clientX - centerClientX) * 180) / Math.PI;

    dragRef.current = {
      kind: 'rotate',
      centerClientX,
      centerClientY,
      startBox: { ...selectionBox },
      startAngleDeg,
      targets,
      latestUpdates: [],
    };
    setLiveAngleReadout(Math.round(selectionBox.rotation));
    stageRef.current?.setPointerCapture(e.pointerId);
  };

  // Wheel Zoom
  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      setViewport({ zoom: zoom * factor });
    }
  };

  // Resolve owning managed <g id="..."> respecting Illustrator group isolation mode
  const findOwningManagedLayerId = useCallback(
    (
      el: Element | null,
      svgEl: SVGSVGElement,
      scopeParentId: string | null = isolatedGroupId
    ): string | null => {
      if (!el || !svgEl.contains(el)) return null;
      const byId = new Map(layers.map((l) => [l.id, l]));

      // Collect managed ancestor chain from innermost to outermost
      const chain: string[] = [];
      let curr: Node | null = el;
      while (curr && curr !== svgEl) {
        if (curr.nodeType === Node.ELEMENT_NODE) {
          const elem = curr as Element;
          if (
            elem.tagName.toLowerCase() === 'g' &&
            elem.hasAttribute('id') &&
            elem.getAttribute('data-vm-internal') !== 'true'
          ) {
            const id = elem.getAttribute('id')!;
            if (byId.has(id)) {
              chain.push(id);
            }
          }
        }
        curr = curr.parentNode;
      }

      if (chain.length === 0) return null;

      if (scopeParentId !== null) {
        // Inside group isolation: select the direct child of `scopeParentId`
        const scopeIdx = chain.indexOf(scopeParentId);
        if (scopeIdx <= 0) return null;
        return chain[scopeIdx - 1];
      }

      // Default Illustrator mode: single-click selects top-most parent group
      return chain[chain.length - 1];
    },
    [layers, isolatedGroupId]
  );

  // True Z-order hit testing across all elements at (clientX, clientY), skipping locked/hidden layers
  const findTopUnlockedLayerAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      includeLocked = false,
      scopeParentId: string | null = isolatedGroupId
    ): string | null => {
      const svgEl = svgHostRef.current?.querySelector('svg');
      if (!svgEl) return null;

      const byId = new Map(layers.map((l) => [l.id, l]));
      const stack = window.document.elementsFromPoint(clientX, clientY);

      for (const el of stack) {
        if (!svgEl.contains(el) || el === svgEl) continue;
        const id = findOwningManagedLayerId(el, svgEl, scopeParentId);
        if (!id) continue;
        const meta = byId.get(id);
        if (!meta || !meta.visible) continue;
        if (meta.id.startsWith('BG_') && document.artboard.backgroundMode !== 'solid') continue;
        if (!includeLocked && meta.locked) continue;
        return id;
      }

      // Proximity fallback (10px) for very thin stroked lines / open paths
      const scopedOrder = layers.filter(
        (l) => l.parentId === scopeParentId && l.visible && (includeLocked || !l.locked)
      );
      for (let i = scopedOrder.length - 1; i >= 0; i--) {
        const meta = scopedOrder[i];
        if (meta.id.startsWith('BG_')) continue;
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(meta.id)}"]`);
        if (!gEl) continue;
        const isThinStrokeLayer =
          meta.shapeMeta?.kind === 'line' ||
          Boolean(gEl.querySelector('line, path[fill="none"], polyline'));
        if (!isThinStrokeLayer) continue;

        const r = gEl.getBoundingClientRect();
        const pad = 10;
        if (
          clientX >= r.left - pad &&
          clientX <= r.right + pad &&
          clientY >= r.top - pad &&
          clientY <= r.bottom + pad
        ) {
          return meta.id;
        }
      }

      return null;
    },
    [layers, findOwningManagedLayerId, document.artboard.backgroundMode, isolatedGroupId]
  );

  // Sample exact hex color under pointer for Eyedropper Tool (I)
  const sampleHexAtPoint = useCallback(
    (clientX: number, clientY: number): string | null => {
      const svgEl = svgHostRef.current?.querySelector('svg');
      if (!svgEl) return null;

      const stack = window.document.elementsFromPoint(clientX, clientY);
      const resolvePaint = (val: string | null): string | null => {
        if (!val || val === 'none' || val === 'transparent') return null;
        const urlMatch = val.match(/url\(#([^)]+)\)/);
        if (urlMatch) {
          const grad = svgEl.querySelector(`[id="${CSS.escape(urlMatch[1])}"]`);
          const stop = grad?.querySelector('stop');
          const stopColor = stop?.getAttribute('stop-color');
          if (stopColor) {
            const rgba = parseColorToRgba(stopColor);
            if (rgba) return rgbToHex(rgba.r, rgba.g, rgba.b);
          }
          return null;
        }
        const rgba = parseColorToRgba(val);
        return rgba ? rgbToHex(rgba.r, rgba.g, rgba.b) : null;
      };

      for (const el of stack) {
        if (!svgEl.contains(el) || el === svgEl) continue;
        const tag = el.tagName.toLowerCase();
        if (tag === 'g' || tag === 'defs') continue;
        const fromFill = resolvePaint(el.getAttribute('fill'));
        if (fromFill) return fromFill;
        const fromStroke = resolvePaint(el.getAttribute('stroke'));
        if (fromStroke) return fromStroke;
        const computed = window.getComputedStyle(el);
        const compFill = resolvePaint(computed.fill);
        if (compFill) return compFill;
        const compStroke = resolvePaint(computed.stroke);
        if (compStroke) return compStroke;
      }

      return document.artboard.backgroundColor.toUpperCase();
    },
    [document.artboard.backgroundColor]
  );

  // Right-click context menu on canvas
  const handleCanvasContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const hitId =
      findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false) ??
      findTopUnlockedLayerAtPoint(e.clientX, e.clientY, true);

    if (hitId) {
      const hitMeta = layers.find((l) => l.id === hitId);
      if (hitMeta && !hitMeta.locked && !selectedLayerIds.includes(hitId)) {
        setSelectedLayerId(hitId);
        setSelectionBox(computeSelectionBoxForIds([hitId]));
      }
      openContextMenu(e.clientX, e.clientY, hitId);
    } else if (selectedLayerIds.length > 0) {
      openContextMenu(e.clientX, e.clientY, selectedLayerIds[selectedLayerIds.length - 1]);
    }
  };

  // Stage pointer down: pan, pen, eyedropper, draw shape, select+move, Alt+Drag duplicate, Shift+Click multi-select, or marquee
  const handleStagePointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) return;

    const isPanGesture = activeTool === 'pan' || spaceDown || e.button === 1;
    if (isPanGesture) {
      dragRef.current = {
        kind: 'pan',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
      };
      stageRef.current?.setPointerCapture(e.pointerId);
      return;
    }

    if (dragCrop.isCropMode) return;

    // Eyedropper Tool (I): sample hex from clicked element and recolor selected layer(s)
    if (activeTool === 'eyedropper') {
      const hex = sampleHexAtPoint(e.clientX, e.clientY);
      if (hex) {
        const unlockedTargets = selectedLayerIds
          .map((id) => layers.find((l) => l.id === id))
          .filter((l): l is NonNullable<typeof l> => Boolean(l && !l.locked && l.colors.length > 0));

        if (unlockedTargets.length > 0) {
          void runAtomicAction(async () => {
            for (const target of unlockedTargets) {
              const primaryColor = target.colors[0];
              if (primaryColor.toUpperCase() !== hex.toUpperCase()) {
                await dispatchCommand(
                  {
                    type: 'recolor_layer',
                    layerId: target.id,
                    fromColor: primaryColor,
                    toColor: hex,
                  },
                  'ui'
                );
              }
            }
          });
          setEyedropperNotice({ hex, label: `Applied ${hex}` });
        } else {
          setEyedropperNotice({ hex, label: `Sampled ${hex}` });
        }
        setTimeout(() => setEyedropperNotice(null), 1800);
      }
      return;
    }

    // Pen Tool (P): handled by modular usePenAndPencil hook (supports Alt break-handle & Ctrl/Cmd adjust)
    if (activeTool === 'pen') {
      handlePenCanvasPointerDown(e);
      return;
    }

    // Freehand Pencil Tool (N): handled by modular usePenAndPencil hook
    if (activeTool === 'pencil') {
      handlePencilCanvasPointerDown(e);
      return;
    }

    // Direct Selection Tool (A): click a layer to inspect & edit its anchor points / live corners
    if (activeTool === 'direct-select') {
      const hitId = findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false);
      if (!hitId) {
        directSel.setSelectedAnchorIndex(null);
        clearSelection();
        setSelectionBox(null);
        return;
      }
      if (!selectedLayerIds.includes(hitId)) {
        setSelectedLayerId(hitId);
        setSelectionBox(computeSelectionBoxForIds([hitId]));
      } else {
        directSel.setSelectedAnchorIndex(null);
      }
      return;
    }

    // Illustrator Shape Drawing Tools (Rectangle, Ellipse, Polygon, Star, Line)
    if (isShapeTool(activeTool)) {
      let pt = clientToSvgCoords(e.clientX, e.clientY);
      if (snapToGrid && !e.metaKey && !e.ctrlKey) {
        pt = {
          x: Math.round(pt.x / gridSize) * gridSize,
          y: Math.round(pt.y / gridSize) * gridSize,
        };
      }
      dragRef.current = {
        kind: 'draw',
        shapeKind: activeTool,
        startSvgX: pt.x,
        startSvgY: pt.y,
        currSvgX: pt.x,
        currSvgY: pt.y,
      };
      setDrawPreview({
        kind: activeTool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      });
      stageRef.current?.setPointerCapture(e.pointerId);
      return;
    }

    // Select Tool (V): True Z-order hit-test directly on visible unlocked SVG geometry
    const hitId = findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false);

    if (!hitId) {
      // Clicking outside steps up one isolation level cleanly (multi-level Illustrator behavior)
      if (isolatedGroupId !== null) {
        const isoMeta = layers.find((l) => l.id === isolatedGroupId);
        setIsolatedGroupId(isoMeta?.parentId ?? null);
      }
      if (!e.shiftKey) {
        clearSelection();
        setSelectionBox(null);
      }
      const stageRect = stageRef.current?.getBoundingClientRect();
      if (stageRect) {
        dragRef.current = {
          kind: 'marquee',
          startClientX: e.clientX,
          startClientY: e.clientY,
          stageRect,
        };
        stageRef.current?.setPointerCapture(e.pointerId);
      }
      return;
    }

    // Shift + Click: add/remove layer from multi-selection immediately
    if (e.shiftKey) {
      const exists = selectedLayerIds.includes(hitId);
      const nextMulti = exists
        ? selectedLayerIds.filter((id) => id !== hitId)
        : [...selectedLayerIds, hitId];
      toggleLayerSelection(hitId);
      setSelectionBox(computeSelectionBoxForIds(nextMulti));
      return;
    }

    const alreadySelected = selectedLayerIds.includes(hitId);
    const nextIds = alreadySelected ? effectiveSelectedIds : [hitId];

    if (!alreadySelected) {
      setSelectedLayerId(hitId);
    }

    // Compute & show selection box synchronously on click (never blocked by dragRef!)
    const immediateBox = computeSelectionBoxForIds(nextIds);
    setSelectionBox(immediateBox);

    const targets = buildUnlockedTargets(nextIds);
    if (targets.length > 0) {
      // Snapshot visible sibling layer bounding boxes for Illustrator Smart Guides
      const targetIdSet = new Set(targets.map((t) => t.id));
      const svgEl = svgHostRef.current?.querySelector('svg');
      const siblingBoxes: SnapBox[] = [];
      if (svgEl) {
        for (const sib of layers) {
          if (
            sib.parentId !== isolatedGroupId ||
            !sib.visible ||
            sib.id.startsWith('BG_') ||
            targetIdSet.has(sib.id)
          ) {
            continue;
          }
          const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(sib.id)}"]`);
          if (!gEl) continue;
          const b = measureGroupSvgBBox(svgEl, gEl);
          if (b && b.width > 0 && b.height > 0) {
            siblingBoxes.push({ id: sib.id, x: b.x, y: b.y, width: b.width, height: b.height });
          }
        }
      }

      dragRef.current = {
        kind: 'move',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startBox: immediateBox ? { ...immediateBox } : null,
        siblingBoxes,
        targets: targets.map((t) => ({ id: t.id, initial: t.initial })),
        latestUpdates: [],
        hasMoved: false,
        altDuplicate: e.altKey,
      };
      stageRef.current?.setPointerCapture(e.pointerId);
    }
  };

  // Illustrator-style Double-Click: enter group isolation mode to edit individual child sub-layers
  const handleStageDoubleClick = (e: React.MouseEvent) => {
    if (activeTool !== 'select') return;

    const hitId = findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false, isolatedGroupId);
    if (!hitId) {
      if (isolatedGroupId !== null) {
        const isoMeta = layers.find((l) => l.id === isolatedGroupId);
        setIsolatedGroupId(isoMeta?.parentId ?? null);
      }
      return;
    }

    const hitMeta = layers.find((l) => l.id === hitId);
    if (hitMeta && hitMeta.isGroup && hitMeta.childIds.length > 0) {
      setIsolatedGroupId(hitMeta.id);
      const childHit = findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false, hitMeta.id);
      const fallbackChild =
        [...hitMeta.childIds]
          .reverse()
          .find((cid) => {
            const c = layers.find((l) => l.id === cid);
            return Boolean(c && c.visible && !c.locked);
          }) ?? hitMeta.childIds[hitMeta.childIds.length - 1];
      const nextSelect = childHit ?? fallbackChild;
      if (nextSelect) {
        setSelectedLayerId(nextSelect);
        setSelectionBox(computeSelectionBoxForIds([nextSelect]));
      }
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;

    const svgUnitsPerPx =
      document.artboard.width / Math.max(1, baseArtboardSize.width * zoom);

    if (drag.kind === 'pan') {
      setViewport({
        panX: drag.startPanX + (e.clientX - drag.startClientX),
        panY: drag.startPanY + (e.clientY - drag.startClientY),
      });
      return;
    }

    if (drag.kind === 'draw') {
      let pt = clientToSvgCoords(e.clientX, e.clientY);
      if (snapToGrid && !e.metaKey && !e.ctrlKey) {
        pt = {
          x: Math.round(pt.x / gridSize) * gridSize,
          y: Math.round(pt.y / gridSize) * gridSize,
        };
      }
      if (e.shiftKey) {
        if (drag.shapeKind === 'line') {
          const snapped = snapLine45(drag.startSvgX, drag.startSvgY, pt.x, pt.y);
          pt = { x: snapped.x2, y: snapped.y2 };
        } else {
          const sq = constrainSquare(drag.startSvgX, drag.startSvgY, pt.x, pt.y);
          pt = { x: sq.x2, y: sq.y2 };
        }
      }
      drag.currSvgX = pt.x;
      drag.currSvgY = pt.y;
      setDrawPreview({
        kind: drag.shapeKind,
        x1: drag.startSvgX,
        y1: drag.startSvgY,
        x2: pt.x,
        y2: pt.y,
      });
      return;
    }

    if (drag.kind === 'marquee') {
      const x1 = drag.startClientX - drag.stageRect.left;
      const y1 = drag.startClientY - drag.stageRect.top;
      const x2 = e.clientX - drag.stageRect.left;
      const y2 = e.clientY - drag.stageRect.top;
      setMarquee({
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        width: Math.abs(x2 - x1),
        height: Math.abs(y2 - y1),
      });
      return;
    }

    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;

    if (drag.kind === 'move') {
      const distPx = Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY);
      if (!drag.hasMoved && distPx < 2.5) return;
      drag.hasMoved = true;

      if (e.altKey && !drag.altDuplicate) drag.altDuplicate = true;
      if (drag.altDuplicate && !isAltDragging) setIsAltDragging(true);

      let svgDx = (e.clientX - drag.startClientX) * svgUnitsPerPx;
      let svgDy = (e.clientY - drag.startClientY) * svgUnitsPerPx;

      // Grid Snapping (when enabled) or Magenta Smart Guides snapping
      let vLines: number[] = [];
      let hLines: number[] = [];
      if (drag.startBox && !e.metaKey && !e.ctrlKey) {
        if (snapToGrid) {
          const rawLeft = drag.startBox.svgCx - drag.startBox.svgW / 2 + svgDx;
          const rawTop = drag.startBox.svgCy - drag.startBox.svgH / 2 + svgDy;
          const snappedLeft = Math.round(rawLeft / gridSize) * gridSize;
          const snappedTop = Math.round(rawTop / gridSize) * gridSize;
          svgDx += snappedLeft - rawLeft;
          svgDy += snappedTop - rawTop;
        } else {
          const snapTol = Math.max(16, document.artboard.width * 0.0055);
          const snapRes = computeSmartGuidesSnap(
            drag.startBox,
            svgDx,
            svgDy,
            { width: document.artboard.width, height: document.artboard.height },
            drag.siblingBoxes,
            snapTol
          );
          svgDx = snapRes.dx;
          svgDy = snapRes.dy;
          vLines = snapRes.vLines;
          hLines = snapRes.hLines;
        }
      }
      setSmartGuides((prev) => {
        const sameV =
          prev.vLines.length === vLines.length &&
          prev.vLines.every((v, i) => Math.abs(v - vLines[i]) < 0.1);
        const sameH =
          prev.hLines.length === hLines.length &&
          prev.hLines.every((h, i) => Math.abs(h - hLines[i]) < 0.1);
        return sameV && sameH ? prev : { vLines, hLines };
      });

      const updates: Array<{ layerId: string; transform: Partial<LayerTransform> }> = [];
      for (const t of drag.targets) {
        // Exact 2D affine inverse mapping so dragging inside rotated/scaled parent groups tracks 1:1
        const parentMat = getAncestorWorldMatrix(t.id, layers);
        const localDelta = worldDeltaToLocalDelta(svgDx, svgDy, parentMat);
        const nextX = Math.round((t.initial.x + localDelta.dx) * 10) / 10;
        const nextY = Math.round((t.initial.y + localDelta.dy) * 10) / 10;
        const nextT: LayerTransform = { ...t.initial, x: nextX, y: nextY };
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));
        updates.push({ layerId: t.id, transform: { x: nextX, y: nextY } });
      }
      drag.latestUpdates = updates;

      if (drag.startBox) {
        const nextSvgCx = drag.startBox.svgCx + svgDx;
        const nextSvgCy = drag.startBox.svgCy + svgDy;
        setSelectionBox({
          ...drag.startBox,
          svgCx: nextSvgCx,
          svgCy: nextSvgCy,
          cssCx: nextSvgCx * cssPerSvgX,
          cssCy: nextSvgCy * cssPerSvgY,
        });
      }
      return;
    }

    if (drag.kind === 'resize') {
      const worldDx = (e.clientX - drag.startClientX) * svgUnitsPerPx;
      const worldDy = (e.clientY - drag.startClientY) * svgUnitsPerPx;
      const box = drag.startBox;
      const h = drag.handle;

      const dirX = h.includes('e') ? 1 : h.includes('w') ? -1 : 0;
      const dirY = h.includes('s') ? 1 : h.includes('n') ? -1 : 0;

      const rad = (box.rotation * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      const localDx = worldDx * cos + worldDy * sin;
      const localDy = -worldDx * sin + worldDy * cos;

      const startW = Math.max(12, box.svgW);
      const startH = Math.max(12, box.svgH);

      const rawW = dirX !== 0 ? Math.max(12, startW + dirX * localDx) : startW;
      const rawH = dirY !== 0 ? Math.max(12, startH + dirY * localDy) : startH;

      let factorX = rawW / startW;
      let factorY = rawH / startH;

      // Smooth branch-free Shift aspect-ratio lock
      if (e.shiftKey) {
        let uniform: number;
        if (dirX !== 0 && dirY !== 0) {
          const proj =
            (localDx * dirX * startW + localDy * dirY * startH) /
            (startW * startW + startH * startH);
          uniform = Math.max(0.05, 1 + proj);
        } else if (dirX !== 0) {
          uniform = factorX;
        } else {
          uniform = factorY;
        }
        factorX = uniform;
        factorY = uniform;
      }

      const resizeSingle = drag.targets.length === 1 ? drag.targets[0] : undefined;
      const resizeRaw = resizeSingle?.rawBox;
      if (box.isSingleObb && resizeSingle && resizeRaw) {
        const t = resizeSingle;
        const raw = resizeRaw;
        const signX = t.initial.scaleX < 0 ? -1 : 1;
        const signY = t.initial.scaleY < 0 ? -1 : 1;
        const origMagX = Math.max(0.05, Math.abs(t.initial.scaleX));
        const origMagY = Math.max(0.05, Math.abs(t.initial.scaleY));

        const nextMagX = clamp(origMagX * factorX, 0.05, 20);
        const nextMagY = clamp(origMagY * factorY, 0.05, 20);
        const effFactorX = nextMagX / origMagX;
        const effFactorY = nextMagY / origMagY;

        const nextScaleX = Math.round(signX * nextMagX * 10000) / 10000;
        const nextScaleY = Math.round(signY * nextMagY * 10000) / 10000;

        const newW = startW * effFactorX;
        const newH = startH * effFactorY;

        const shiftLocalX = (dirX * (newW - startW)) / 2;
        const shiftLocalY = (dirY * (newH - startH)) / 2;

        const newSvgCx = box.svgCx + (shiftLocalX * cos - shiftLocalY * sin);
        const newSvgCy = box.svgCy + (shiftLocalX * sin + shiftLocalY * cos);

        const localCenterX = raw.x + raw.width / 2;
        const localCenterY = raw.y + raw.height / 2;
        const scaledCx = (localCenterX - t.initial.originX) * nextScaleX;
        const scaledCy = (localCenterY - t.initial.originY) * nextScaleY;
        const rotCx = scaledCx * cos - scaledCy * sin;
        const rotCy = scaledCx * sin + scaledCy * cos;

        const nextX = Math.round((newSvgCx - t.initial.originX - rotCx) * 10) / 10;
        const nextY = Math.round((newSvgCy - t.initial.originY - rotCy) * 10) / 10;

        const nextT: LayerTransform = {
          ...t.initial,
          x: nextX,
          y: nextY,
          scaleX: nextScaleX,
          scaleY: nextScaleY,
        };

        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));

        drag.latestUpdates = [
          {
            layerId: t.id,
            transform: { x: nextX, y: nextY, scaleX: nextScaleX, scaleY: nextScaleY },
          },
        ];

        setSelectionBox({
          ...box,
          svgCx: newSvgCx,
          svgCy: newSvgCy,
          svgW: newW,
          svgH: newH,
          cssCx: newSvgCx * cssPerSvgX,
          cssCy: newSvgCy * cssPerSvgY,
          cssW: newW * cssPerSvgX,
          cssH: newH * cssPerSvgY,
        });
        return;
      }

      // Multi-layer / transformed-ancestor AABB resize using exact 2D DOMMatrix composition
      const anchorX = box.svgCx - (dirX * startW) / 2;
      const anchorY = box.svgCy - (dirY * startH) / 2;
      const worldScaleMat = new DOMMatrix()
        .translate(anchorX, anchorY)
        .scale(factorX, factorY)
        .translate(-anchorX, -anchorY);

      const updates: Array<{ layerId: string; transform: Partial<LayerTransform> }> = [];
      for (const t of drag.targets) {
        const parentMat = getAncestorWorldMatrix(t.id, layers);
        const parentDet = parentMat.a * parentMat.d - parentMat.b * parentMat.c;
        const nextWorld = worldScaleMat.multiply(parentMat).multiply(layerTransformToMatrix(t.initial));
        const nextLocalMat = Math.abs(parentDet) > 1e-8 ? parentMat.inverse().multiply(nextWorld) : nextWorld;
        const decomposed = decomposeMatrixToLayerTransform(
          nextLocalMat,
          t.initial.originX,
          t.initial.originY,
          t.initial.scaleX < 0 ? -1 : 1
        );

        const signX = decomposed.scaleX < 0 ? -1 : 1;
        const signY = decomposed.scaleY < 0 ? -1 : 1;
        const nextScaleX =
          Math.round(signX * clamp(Math.abs(decomposed.scaleX), 0.05, 20) * 10000) / 10000;
        const nextScaleY =
          Math.round(signY * clamp(Math.abs(decomposed.scaleY), 0.05, 20) * 10000) / 10000;
        const nextX = Math.round(decomposed.x * 10) / 10;
        const nextY = Math.round(decomposed.y * 10) / 10;
        const nextRot = Math.round(decomposed.rotation * 10) / 10;

        const nextT: LayerTransform = {
          ...t.initial,
          x: nextX,
          y: nextY,
          scaleX: nextScaleX,
          scaleY: nextScaleY,
          rotation: nextRot,
        };
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));

        updates.push({
          layerId: t.id,
          transform: { x: nextX, y: nextY, scaleX: nextScaleX, scaleY: nextScaleY, rotation: nextRot },
        });
      }

      const newW = startW * factorX;
      const newH = startH * factorY;
      const newSvgCx = box.svgCx + (dirX * (newW - startW)) / 2;
      const newSvgCy = box.svgCy + (dirY * (newH - startH)) / 2;

      drag.latestUpdates = updates;
      setSelectionBox({
        ...box,
        svgCx: newSvgCx,
        svgCy: newSvgCy,
        svgW: newW,
        svgH: newH,
        cssCx: newSvgCx * cssPerSvgX,
        cssCy: newSvgCy * cssPerSvgY,
        cssW: newW * cssPerSvgX,
        cssH: newH * cssPerSvgY,
      });
      return;
    }

    if (drag.kind === 'rotate') {
      const box = drag.startBox;
      const currAngleDeg =
        (Math.atan2(e.clientY - drag.centerClientY, e.clientX - drag.centerClientX) * 180) /
        Math.PI;
      let deltaDeg = currAngleDeg - drag.startAngleDeg;
      if (e.shiftKey) {
        const targetAbs = Math.round((box.rotation + deltaDeg) / 15) * 15;
        deltaDeg = targetAbs - box.rotation;
      }

      const nextDisplayAngle = Math.round((box.rotation + deltaDeg) * 10) / 10;
      setLiveAngleReadout(Math.round(nextDisplayAngle));

      const updates: Array<{ layerId: string; transform: Partial<LayerTransform> }> = [];

      const rotateSingle = drag.targets.length === 1 ? drag.targets[0] : undefined;
      const rotateRaw = rotateSingle?.rawBox;
      if (box.isSingleObb && rotateSingle && rotateRaw) {
        const t = rotateSingle;
        const raw = rotateRaw;
        const nextRot = Math.round((t.initial.rotation + deltaDeg) * 10) / 10;
        const nextRad = (nextRot * Math.PI) / 180;
        const cos = Math.cos(nextRad);
        const sin = Math.sin(nextRad);

        const localCenterX = raw.x + raw.width / 2;
        const localCenterY = raw.y + raw.height / 2;
        const scaledCx = (localCenterX - t.initial.originX) * t.initial.scaleX;
        const scaledCy = (localCenterY - t.initial.originY) * t.initial.scaleY;
        const rotCx = scaledCx * cos - scaledCy * sin;
        const rotCy = scaledCx * sin + scaledCy * cos;

        const nextX = Math.round((box.svgCx - t.initial.originX - rotCx) * 10) / 10;
        const nextY = Math.round((box.svgCy - t.initial.originY - rotCy) * 10) / 10;

        const nextT: LayerTransform = {
          ...t.initial,
          x: nextX,
          y: nextY,
          rotation: nextRot,
        };
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));

        drag.latestUpdates = [
          { layerId: t.id, transform: { x: nextX, y: nextY, rotation: nextRot } },
        ];
        setSelectionBox({
          ...box,
          rotation: nextRot,
        });
        return;
      }

      // Multi-layer / transformed-ancestor rotation via exact 2D DOMMatrix composition
      const worldRotMat = new DOMMatrix()
        .translate(box.svgCx, box.svgCy)
        .rotate(deltaDeg)
        .translate(-box.svgCx, -box.svgCy);

      for (const t of drag.targets) {
        const parentMat = getAncestorWorldMatrix(t.id, layers);
        const parentDet = parentMat.a * parentMat.d - parentMat.b * parentMat.c;
        const nextWorld = worldRotMat.multiply(parentMat).multiply(layerTransformToMatrix(t.initial));
        const nextLocalMat = Math.abs(parentDet) > 1e-8 ? parentMat.inverse().multiply(nextWorld) : nextWorld;
        const decomposed = decomposeMatrixToLayerTransform(
          nextLocalMat,
          t.initial.originX,
          t.initial.originY,
          t.initial.scaleX < 0 ? -1 : 1
        );

        const nextX = Math.round(decomposed.x * 10) / 10;
        const nextY = Math.round(decomposed.y * 10) / 10;
        const nextRot = Math.round(decomposed.rotation * 10) / 10;

        const nextT: LayerTransform = {
          ...t.initial,
          x: nextX,
          y: nextY,
          rotation: nextRot,
        };
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));

        updates.push({
          layerId: t.id,
          transform: { x: nextX, y: nextY, rotation: nextRot },
        });
      }

      drag.latestUpdates = updates;
      setSelectionBox({
        ...box,
        rotation: deltaDeg,
      });
    }
  };

  const handleStagePointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    setLiveAngleReadout(null);
    setIsAltDragging(false);
    setSmartGuides({ vLines: [], hLines: [] });

    if (!drag) return;

    if (drag.kind === 'draw') {
      setDrawPreview(null);
      const dist = Math.hypot(drag.currSvgX - drag.startSvgX, drag.currSvgY - drag.startSvgY);
      const minSide = Math.round(
        Math.min(document.artboard.width, document.artboard.height) * 0.14
      );

      let x1 = drag.startSvgX;
      let y1 = drag.startSvgY;
      let x2 = drag.currSvgX;
      let y2 = drag.currSvgY;

      if (dist < 14) {
        const half = Math.round(minSide / 2);
        if (drag.shapeKind === 'line') {
          x1 = drag.startSvgX - half;
          y1 = drag.startSvgY;
          x2 = drag.startSvgX + half;
          y2 = drag.startSvgY;
        } else {
          x1 = drag.startSvgX - half;
          y1 = drag.startSvgY - half;
          x2 = drag.startSvgX + half;
          y2 = drag.startSvgY + half;
        }
      }

      // If drawing inside an isolated group, map artboard coords into that group's local coordinate space
      let drawX1 = x1;
      let drawY1 = y1;
      let drawX2 = x2;
      let drawY2 = y2;
      if (isolatedGroupId) {
        const parentMat = getLayerWorldMatrix(isolatedGroupId, layers);
        const p1 = worldPointToLocalPoint(x1, y1, parentMat);
        const p2 = worldPointToLocalPoint(x2, y2, parentMat);
        drawX1 = p1.x;
        drawY1 = p1.y;
        drawX2 = p2.x;
        drawY2 = p2.y;
      }

      const lineStroke = getContrastingVectorColor(document.artboard.backgroundColor);
      const built = buildDrawnShapeMarkup({
        kind: drag.shapeKind,
        x1: drawX1,
        y1: drawY1,
        x2: drawX2,
        y2: drawY2,
        fill: '#4F7CFF',
        stroke: lineStroke,
        strokeWidth: Math.max(8, Math.round(document.artboard.width * 0.0035)),
      });

      const basePrefix = built.defaultName;
      const existingIds = new Set(layers.map((l) => l.id));
      let idx = 1;
      let nextId = `${basePrefix}_${idx}`;
      while (existingIds.has(nextId)) {
        idx++;
        nextId = `${basePrefix}_${idx}`;
      }

      void dispatchCommand(
        {
          type: 'upsert_layer',
          id: nextId,
          name: `${built.defaultName} ${idx}`,
          parentId: isolatedGroupId ?? undefined,
          innerSvg: built.innerSvg,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            originX: built.originX,
            originY: built.originY,
          },
        },
        'ui'
      );
      // Illustrator behavior: STAY on the active shape tool so user can draw continuously!
      return;
    }

    if (drag.kind === 'marquee') {
      const finalMarquee = marquee;
      setMarquee(null);
      if (finalMarquee && finalMarquee.width > 5 && finalMarquee.height > 5) {
        const svgEl = svgHostRef.current?.querySelector('svg');
        if (svgEl) {
          const mLeft = drag.stageRect.left + finalMarquee.x;
          const mTop = drag.stageRect.top + finalMarquee.y;
          const mRight = mLeft + finalMarquee.width;
          const mBottom = mTop + finalMarquee.height;

          const hits: string[] = [];
          for (const l of layers) {
            if (l.parentId !== isolatedGroupId || l.locked || !l.visible) continue;
            const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(l.id)}"]`);
            if (!gEl) continue;
            const r = gEl.getBoundingClientRect();
            const intersects =
              r.width > 0 &&
              r.height > 0 &&
              r.left <= mRight &&
              r.right >= mLeft &&
              r.top <= mBottom &&
              r.bottom >= mTop;
            if (intersects) hits.push(l.id);
          }
          if (hits.length > 0) {
            setSelectedLayerIds(hits);
            setSelectionBox(computeSelectionBoxForIds(hits));
          }
        }
      }
      return;
    }

    if (drag.kind === 'move') {
      if (!drag.hasMoved || drag.latestUpdates.length === 0) {
        // Pure click without movement: ensure selection box stays synced
        const curIds = useStudioStore.getState().selectedLayerIds;
        setSelectionBox(computeSelectionBoxForIds(curIds));
        return;
      }

      // Alt + Drag to Duplicate: restore original layer transform, duplicate via command bus, place copy at exact drop spot
      if (drag.altDuplicate) {
        const svgEl = svgHostRef.current?.querySelector('svg');
        if (svgEl) {
          for (const t of drag.targets) {
            const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
            if (gEl) gEl.setAttribute('transform', formatSvgTransform(t.initial));
          }
        }
        const updatesSnapshot = [...drag.latestUpdates];
        void runAtomicAction(async () => {
          const newIds: string[] = [];
          for (const u of updatesSnapshot) {
            const dupRes = await dispatchCommand(
              { type: 'duplicate_layer', layerId: u.layerId },
              'ui'
            );
            const duplicatedId =
              dupRes.ok &&
              dupRes.data &&
              typeof dupRes.data === 'object' &&
              'duplicatedLayerId' in dupRes.data
                ? String((dupRes.data as { duplicatedLayerId: string }).duplicatedLayerId)
                : null;
            if (duplicatedId) {
              newIds.push(duplicatedId);
              await dispatchCommand(
                {
                  type: 'update_layer_transform',
                  layerId: duplicatedId,
                  transform: u.transform,
                },
                'ui'
              );
            }
          }
          if (newIds.length > 0) {
            setSelectedLayerIds(newIds);
          }
        });
        return;
      }

      if (drag.latestUpdates.length === 1) {
        const only = drag.latestUpdates[0];
        void dispatchCommand(
          {
            type: 'update_layer_transform',
            layerId: only.layerId,
            transform: only.transform,
          },
          'ui'
        );
      } else {
        void dispatchCommand(
          {
            type: 'batch_update_transforms',
            updates: drag.latestUpdates,
          },
          'ui'
        );
      }
      return;
    }

    if (
      (drag.kind === 'resize' || drag.kind === 'rotate') &&
      drag.latestUpdates.length > 0
    ) {
      if (drag.latestUpdates.length === 1) {
        const only = drag.latestUpdates[0];
        void dispatchCommand(
          {
            type: 'update_layer_transform',
            layerId: only.layerId,
            transform: only.transform,
          },
          'ui'
        );
      } else {
        void dispatchCommand(
          {
            type: 'batch_update_transforms',
            updates: drag.latestUpdates,
          },
          'ui'
        );
      }
    }
  };

  // Strictly isolated backdrop modes per studio mode
  const visibleBgModes = mode === 'motion' ? MOTION_BG_MODES : VECTOR_BG_MODES;

  const artboardBgClass =
    document.artboard.backgroundMode === 'transparent'
      ? 'studio-checkerboard'
      : document.artboard.backgroundMode === 'black'
        ? 'bg-black'
        : document.artboard.backgroundMode === 'chroma-green'
          ? 'bg-[#00FF00]'
          : '';

  const artboardBgStyle =
    document.artboard.backgroundMode === 'solid'
      ? { backgroundColor: document.artboard.backgroundColor }
      : undefined;

  const stageCursorClass = dragCrop.isCropMode
    ? 'cursor-crosshair'
    : activeTool === 'pan' || spaceDown
      ? 'cursor-grab active:cursor-grabbing'
      : isShapeTool(activeTool) ||
          activeTool === 'pen' ||
          activeTool === 'pencil' ||
          activeTool === 'eyedropper'
        ? 'cursor-crosshair'
        : isAltDragging
          ? 'cursor-copy'
          : 'cursor-default';

  const penClosePreview =
    activeTool === 'pen' &&
    !penCtrlHeld &&
    penAnchors.length >= 3 &&
    penHoverPt !== null &&
    Math.hypot(penHoverPt.x - penAnchors[0].x, penHoverPt.y - penAnchors[0].y) <=
      Math.max(18, 22 / Math.max(0.12, zoom)) * 1.4;

  const liveCornerRectMeta =
    singleSelectedLayerMeta &&
    !singleSelectedLayerMeta.locked &&
    singleSelectedLayerMeta.shapeMeta?.kind === 'rect'
      ? singleSelectedLayerMeta.shapeMeta
      : null;

  return (
    <main
      ref={mainRef}
      onDragEnter={handleFileDragEnter}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={(e) => void handleFileDrop(e)}
      className="flex-1 relative studio-canvas-bg overflow-hidden flex flex-col select-none"
    >
      {/* Drag-and-Drop .svg Import Overlay */}
      {isDraggingSvg && (
        <div className="pointer-events-none absolute inset-0 z-50 bg-[#0B0D12]/80 backdrop-blur-[2px] flex items-center justify-center p-6">
          <div className="rounded-xl border-2 border-dashed border-[#4F7CFF] bg-[#12151E]/95 px-10 py-8 shadow-[0_24px_70px_rgba(0,0,0,0.75)] flex flex-col items-center gap-2.5 text-center max-w-sm">
            <div className="w-11 h-11 rounded-lg bg-[#1A2236] border border-[#4F7CFF]/50 flex items-center justify-center text-[#60A5FA]">
              <FileCode2 className="w-6 h-6" />
            </div>
            <div className="text-sm font-semibold text-[#F1F5FF]">Drop .svg to Import</div>
            <p className="text-xs text-[#9BA6C0] leading-relaxed">
              Extracts viewBox, &lt;defs&gt;, and top-level layer groups into a new editable Studio
              tab.
            </p>
          </div>
        </div>
      )}
      {/* Subtle Restore Buttons when Side Panels are Hidden via Tab / Shift+Tab */}
      {!showLeftRail && (
        <div className="absolute top-3 left-3 z-20">
          <StudioTooltip content="Show Panels" shortcut="Tab" side="right">
            <button
              type="button"
              aria-label="Show Panels"
              onClick={toggleAllPanels}
              className="h-8 w-8 rounded-md bg-[#12151E]/95 border border-[#242B3D] text-[#8B97B4] hover:text-white hover:border-[#4F7CFF]/60 shadow-lg flex items-center justify-center cursor-pointer transition-colors"
            >
              <PanelLeftOpen className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
        </div>
      )}

      {!showRightDock && (
        <div className="absolute top-3 right-3 z-20">
          <StudioTooltip
            content="Show Right Dock"
            shortcut={STUDIO_SHORTCUTS.toggleRightDock()}
            side="left"
          >
            <button
              type="button"
              aria-label="Show Right Dock"
              onClick={() => setShowRightDock(true)}
              className="h-8 w-8 rounded-md bg-[#12151E]/95 border border-[#242B3D] text-[#8B97B4] hover:text-white hover:border-[#4F7CFF]/60 shadow-lg flex items-center justify-center cursor-pointer transition-colors"
            >
              <PanelRightOpen className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
        </div>
      )}

      {/* Top Floating Viewport Micro-Bar (Background Toggle + Grid/Snap + Zoom) */}
      <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 bg-[#12151E]/95 backdrop-blur-sm border border-[#242B3D] rounded-lg px-2 py-1 shadow-lg">
        {/* Mode-Isolated Background Switcher */}
        <div className="flex items-center gap-0.5 pr-2 border-r border-[#242B3D]">
          {visibleBgModes.map((m) => {
            const active = document.artboard.backgroundMode === m.id;
            return (
              <StudioTooltip key={m.id} content={m.tip} side="bottom">
                <button
                  type="button"
                  onClick={() =>
                    void dispatchCommand({ type: 'set_artboard', backgroundMode: m.id }, 'ui')
                  }
                  className={`h-7 px-2 rounded text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#1A2236] text-white border border-[#4F7CFF]/50'
                      : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
                  }`}
                >
                  {m.label}
                </button>
              </StudioTooltip>
            );
          })}
        </div>

        {/* Artboard Grid & Snap-to-Grid Toggles */}
        <div className="flex items-center gap-0.5 pr-2 border-r border-[#242B3D]">
          <StudioTooltip
            content={showGrid ? 'Hide Artboard Grid' : 'Show Artboard Grid'}
            shortcut={STUDIO_SHORTCUTS.toggleGrid()}
            side="bottom"
          >
            <button
              type="button"
              aria-label="Toggle Artboard Grid"
              aria-pressed={showGrid}
              onClick={toggleGrid}
              className={`h-7 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap transition-colors cursor-pointer ${
                showGrid
                  ? 'bg-[#1A2236] text-[#93C5FD] border border-[#4F7CFF]/50'
                  : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
              }`}
            >
              <Grid3x3 className="w-3.5 h-3.5" />
              <span>Grid</span>
            </button>
          </StudioTooltip>

          <StudioTooltip
            content={snapToGrid ? 'Disable Snap to Grid' : 'Enable Snap to Grid'}
            side="bottom"
          >
            <button
              type="button"
              aria-label="Toggle Snap to Grid"
              aria-pressed={snapToGrid}
              onClick={toggleSnapToGrid}
              className={`h-7 w-7 rounded flex items-center justify-center transition-colors cursor-pointer ${
                snapToGrid
                  ? 'bg-[#1A2236] text-[#93C5FD] border border-[#4F7CFF]/50'
                  : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
              }`}
            >
              <Magnet className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-1">
          <StudioTooltip content="Zoom Out" shortcut={STUDIO_SHORTCUTS.zoomOut()} side="bottom">
            <button
              type="button"
              aria-label="Zoom Out"
              onClick={() => setViewport({ zoom: zoom / 1.2 })}
              className="h-7 w-7 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <span className="text-[11px] font-mono tabular-nums text-[#E6ECF8] w-11 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <StudioTooltip content="Zoom In" shortcut={STUDIO_SHORTCUTS.zoomIn()} side="bottom">
            <button
              type="button"
              aria-label="Zoom In"
              onClick={() => setViewport({ zoom: zoom * 1.2 })}
              className="h-7 w-7 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <StudioTooltip content="Fit to View" shortcut={STUDIO_SHORTCUTS.fitToView()} side="bottom">
            <button
              type="button"
              aria-label="Fit to View"
              onClick={resetViewport}
              className="h-7 w-7 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
        </div>

        {/* Clipboard Snapshot Controls (Copy Preview + Interactive Drag-to-Crop Copy Zoom) */}
        <div className="flex items-center gap-0.5 pl-2 border-l border-[#242B3D]">
          <StudioTooltip
            content="Copy crisp 2048px PNG of the full artboard to clipboard"
            side="bottom"
          >
            <button
              type="button"
              aria-label="Copy Preview"
              disabled={dragCrop.isCopyingPreview}
              onClick={() => void dragCrop.copyFullPreview()}
              className="h-7 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
              <span>Copy Preview</span>
            </button>
          </StudioTooltip>
          <StudioTooltip
            content={
              dragCrop.isCropMode
                ? 'Drag any region on canvas to copy 1536px PNG (Esc to cancel)'
                : 'Drag-to-Crop: drag any rectangle to copy a 1536px PNG zoom'
            }
            shortcut={dragCrop.isCropMode ? 'Esc' : undefined}
            side="bottom"
          >
            <button
              type="button"
              aria-label="Copy Zoom"
              aria-pressed={dragCrop.isCropMode}
              onClick={dragCrop.toggleCropMode}
              className={`h-7 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap transition-colors cursor-pointer ${
                dragCrop.isCropMode
                  ? 'bg-[#4F7CFF] text-white border border-[#60A5FA] shadow-sm'
                  : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
              }`}
            >
              <Crop className="w-3.5 h-3.5" />
              <span>{dragCrop.isCropMode ? 'Cropping…' : 'Copy Zoom'}</span>
            </button>
          </StudioTooltip>
        </div>
      </div>

      {/* Illustrator Group Isolation Breadcrumb Bar */}
      {isolatedGroupId && (() => {
        const breadcrumb: Array<{ id: string; name: string }> = [];
        let currId: string | null = isolatedGroupId;
        while (currId) {
          const found = layers.find((l) => l.id === currId);
          if (!found) break;
          breadcrumb.unshift({ id: found.id, name: found.name });
          currId = found.parentId;
        }
        return (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#12151E]/95 backdrop-blur-sm border border-[#4F7CFF]/60 shadow-lg text-[11px] text-[#E6ECF8]">
            <FolderOpen className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
            <button
              type="button"
              onClick={() => {
                setIsolatedGroupId(null);
                setSelectedLayerId(isolatedGroupId);
              }}
              className="text-[#8B97B4] hover:text-white cursor-pointer"
            >
              Artboard
            </button>
            {breadcrumb.map((crumb, idx) => (
              <React.Fragment key={crumb.id}>
                <ChevronRight className="w-3 h-3 text-[#5F6C8A] shrink-0" />
                <button
                  type="button"
                  onClick={() => {
                    if (idx < breadcrumb.length - 1) {
                      setIsolatedGroupId(crumb.id);
                    }
                  }}
                  className={
                    idx === breadcrumb.length - 1
                      ? 'font-medium text-white'
                      : 'text-[#8B97B4] hover:text-white cursor-pointer'
                  }
                >
                  {crumb.name}
                </button>
              </React.Fragment>
            ))}
            <button
              type="button"
              aria-label="Step up one isolation level"
              onClick={() => {
                const isoMeta = layers.find((l) => l.id === isolatedGroupId);
                setIsolatedGroupId(isoMeta?.parentId ?? null);
                setSelectedLayerId(isolatedGroupId);
              }}
              className="ml-1 pl-1.5 border-l border-[#242B3D] text-[#8B97B4] hover:text-white inline-flex items-center gap-0.5 cursor-pointer"
            >
              <X className="w-3 h-3" />
              <span>Esc</span>
            </button>
          </div>
        );
      })()}

      {/* Eyedropper Sampled Feedback Toast */}
      {eyedropperNotice && (
        <div className="pointer-events-none absolute top-14 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3 py-1.5 rounded-md bg-[#12151E]/95 border border-[#2C354D] shadow-lg text-xs text-[#E6ECF8] font-mono">
          <span
            className="w-3.5 h-3.5 rounded-xs border border-white/25 shrink-0"
            style={{ backgroundColor: eyedropperNotice.hex }}
          />
          <span>{eyedropperNotice.label}</span>
        </div>
      )}

      {/* Subtle Active Tool Hint Bars */}
      {dragCrop.isCropMode && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-40 px-3 py-1.5 rounded-md bg-[#12151E]/95 border border-[#4F7CFF]/70 shadow-lg text-[11px] text-[#E6ECF8] whitespace-nowrap">
          Drag any rectangle across the canvas to copy a 1536px PNG crop · Press <span className="font-mono text-[#93C5FD]">Esc</span> to cancel
        </div>
      )}
      {!dragCrop.isCropMode && activeTool === 'pen' && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-md bg-[#12151E]/90 border border-[#242B3D] text-[11px] text-[#9BA6C0] whitespace-nowrap">
          Click: anchor · Drag: curve · Alt+Drag: corner handle · Ctrl/Cmd: adjust · Enter: finish
        </div>
      )}
      {!dragCrop.isCropMode && activeTool === 'direct-select' && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-md bg-[#12151E]/90 border border-[#242B3D] text-[11px] text-[#9BA6C0] whitespace-nowrap">
          Drag anchor/handle · Alt+Drag handle: break symmetry · Alt+Click anchor: sharp/smooth · Del: remove
        </div>
      )}
      {!dragCrop.isCropMode && activeTool === 'pencil' && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-md bg-[#12151E]/90 border border-[#242B3D] text-[11px] text-[#9BA6C0] whitespace-nowrap">
          Draw freehand stroke · Release near start point to auto-close smooth Bézier shape
        </div>
      )}

      {/* Interactive Stage Surface */}
      <div
        ref={stageRef}
        onWheel={handleWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onDoubleClick={handleStageDoubleClick}
        onContextMenu={handleCanvasContextMenu}
        className={`flex-1 relative w-full h-full flex items-center justify-center overflow-hidden ${stageCursorClass}`}
      >
        <div
          style={{
            transform: `translate(${panX}px, ${panY}px) scale(${zoom})`,
            transformOrigin: 'center center',
          }}
          className="relative"
        >
          {/* Artboard Frame */}
          <div
            style={{
              width: baseArtboardSize.width,
              height: baseArtboardSize.height,
              ...artboardBgStyle,
            }}
            className={`relative shadow-[0_24px_70px_rgba(0,0,0,0.65)] ring-1 ring-[#2B3550] ${artboardBgClass}`}
          >
            {/* Live SVG Mount */}
            <div ref={svgHostRef} className="w-full h-full" />

            {/* Subtle Artboard Grid Overlay (Ctrl/Cmd + ') — Non-Exported Sibling */}
            {showGrid && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full z-10"
              >
                <defs>
                  <pattern
                    id="vm_artboard_grid_minor"
                    width={gridSize}
                    height={gridSize}
                    patternUnits="userSpaceOnUse"
                  >
                    <path
                      d={`M ${gridSize} 0 L 0 0 0 ${gridSize}`}
                      fill="none"
                      stroke="rgba(148, 163, 184, 0.18)"
                      strokeWidth={Math.max(1.2, document.artboard.width * 0.00045)}
                    />
                  </pattern>
                  <pattern
                    id="vm_artboard_grid_major"
                    width={gridSize * 4}
                    height={gridSize * 4}
                    patternUnits="userSpaceOnUse"
                  >
                    <rect
                      width={gridSize * 4}
                      height={gridSize * 4}
                      fill="url(#vm_artboard_grid_minor)"
                    />
                    <path
                      d={`M ${gridSize * 4} 0 L 0 0 0 ${gridSize * 4}`}
                      fill="none"
                      stroke="rgba(148, 163, 184, 0.34)"
                      strokeWidth={Math.max(2, document.artboard.width * 0.00075)}
                    />
                  </pattern>
                </defs>
                <rect
                  width={document.artboard.width}
                  height={document.artboard.height}
                  fill="url(#vm_artboard_grid_major)"
                />
              </svg>
            )}

            {/* Magenta Smart Guides (Artboard + Sibling Edges & Centers) */}
            {(smartGuides.vLines.length > 0 || smartGuides.hLines.length > 0) && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20"
              >
                {smartGuides.vLines.map((vx, i) => (
                  <line
                    key={`vg-${i}`}
                    x1={vx}
                    y1={0}
                    x2={vx}
                    y2={document.artboard.height}
                    stroke="#EC4899"
                    strokeWidth={Math.max(2, document.artboard.width * 0.0014)}
                  />
                ))}
                {smartGuides.hLines.map((hy, i) => (
                  <line
                    key={`hg-${i}`}
                    x1={0}
                    y1={hy}
                    x2={document.artboard.width}
                    y2={hy}
                    stroke="#EC4899"
                    strokeWidth={Math.max(2, document.artboard.width * 0.0014)}
                  />
                ))}
              </svg>
            )}

            {/* Live Vector Shape Drawing Preview */}
            {drawPreview && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible"
              >
                <DrawPreviewShape preview={drawPreview} artboardWidth={document.artboard.width} />
              </svg>
            )}

            {/* Live Pen Tool Bézier Path Preview */}
            {activeTool === 'pen' && penAnchors.length > 0 && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20"
              >
                <PenPreviewOverlay
                  nodes={penAnchors}
                  hoverPt={penCtrlHeld ? null : penHoverPt}
                  closing={penClosePreview}
                  artboardWidth={document.artboard.width}
                />
              </svg>
            )}

            {/* Live Freehand Pencil Stroke Preview */}
            {activeTool === 'pencil' && pencilPoints && pencilPoints.length > 1 && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20"
              >
                <polyline
                  points={pencilPoints.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="none"
                  stroke="#38BDF8"
                  strokeWidth={Math.max(4, document.artboard.width * 0.0025)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}

            {/* Direct Selection Tool (A) Bézier Anchor & Handle Overlay */}
            {directSel.isActive && directSel.currentData && !playback.isPlaying && (
              <DirectSelectionOverlay
                artboardWidth={document.artboard.width}
                artboardHeight={document.artboard.height}
                cssPerSvgUnit={((cssPerSvgX + cssPerSvgY) / 2) * zoom}
                currentData={directSel.currentData}
                allPaths={directSel.allPaths}
                activePathIndex={directSel.activePathIndex}
                selectedAnchorIndex={directSel.selectedAnchorIndex}
                layerWorldMatrix={directSel.layerWorldMatrix}
                onAnchorPointerDown={directSel.handleAnchorPointerDown}
                onHandlePointerDown={directSel.handleControlPointerDown}
                onSelectSubPath={directSel.selectSubPath}
              />
            )}

            {/* Illustrator OBB Selection Overlay + Live Corner Radius Widgets */}
            {selectionBox &&
              !playback.isPlaying &&
              (activeTool === 'select' ||
                (activeTool === 'direct-select' && liveCornerRectMeta !== null)) && (
                <div
                  style={{
                    left: selectionBox.cssCx - selectionBox.cssW / 2,
                    top: selectionBox.cssCy - selectionBox.cssH / 2,
                    width: selectionBox.cssW,
                    height: selectionBox.cssH,
                    transform: `rotate(${selectionBox.rotation}deg)`,
                    transformOrigin: 'center center',
                  }}
                  className={`pointer-events-none absolute border ${
                    selectionBox.allLocked
                      ? 'border-dashed border-[#F59E0B]/70'
                      : activeTool === 'direct-select'
                        ? 'border-sky-400/75'
                        : 'border-[#4F7CFF]'
                  }`}
                >
                  {/* Layer Label Tag */}
                  {activeTool === 'select' && (
                    <div className="pointer-events-none absolute -top-6 left-0 px-1.5 py-0.5 rounded bg-[#4F7CFF] text-[10px] font-medium text-white whitespace-nowrap shadow-xs flex items-center gap-1">
                      <span>{selectionBox.label}</span>
                      {isAltDragging && (
                        <span className="px-1 rounded bg-white/20 text-[9px] font-semibold">
                          +Copy
                        </span>
                      )}
                    </div>
                  )}

                  {/* Live Rotation Angle Readout */}
                  {liveAngleReadout !== null && (
                    <div
                      style={{ transform: `translateX(-50%) rotate(${-selectionBox.rotation}deg)` }}
                      className="pointer-events-none absolute -top-14 left-1/2 px-2 py-0.5 rounded bg-[#0B0D12] border border-[#4F7CFF] font-mono tabular-nums text-[10px] text-white whitespace-nowrap shadow-md"
                    >
                      {liveAngleReadout}°
                    </div>
                  )}

                  {/* On-Canvas Illustrator Live Corner Radius Widgets for Selected Rectangles */}
                  {selectionBox.isSingleObb &&
                    singleSelectedLayerId &&
                    liveCornerRectMeta && (
                      <LiveCornerWidgets
                        layerId={singleSelectedLayerId}
                        rx={liveCornerRectMeta.rx ?? 0}
                        maxRx={liveCornerRectMeta.maxRx ?? 0}
                        boxWidthCss={selectionBox.cssW}
                        boxHeightCss={selectionBox.cssH}
                        rotationDeg={selectionBox.rotation}
                        rectWidthSvg={
                          liveCornerRectMeta.rectWidth ??
                          selectionBox.rawBox?.width ??
                          selectionBox.svgW
                        }
                        rectHeightSvg={
                          liveCornerRectMeta.rectHeight ??
                          selectionBox.rawBox?.height ??
                          selectionBox.svgH
                        }
                        svgHostRef={svgHostRef}
                        onCommitRx={handleCommitLiveCornerRx}
                      />
                    )}

                  {!selectionBox.allLocked && activeTool === 'select' && (
                    <>
                      {/* Top Rotation Stem & Handle */}
                      <div className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 w-px h-6 bg-[#4F7CFF]" />
                      <StudioTooltip content="Drag to rotate" shortcut="Shift 15°" side="top">
                        <button
                          type="button"
                          aria-label="Rotate selection"
                          onPointerDown={handleRotatePointerDown}
                          className="pointer-events-auto absolute -top-9 left-1/2 -translate-x-1/2 w-5 h-5 rounded-full bg-[#12151E] border border-[#4F7CFF] text-[#E6ECF8] hover:bg-[#4F7CFF] hover:text-white flex items-center justify-center cursor-grab active:cursor-grabbing shadow-sm"
                        >
                          <RotateCw className="w-2.5 h-2.5" />
                        </button>
                      </StudioTooltip>

                      {/* 8 Rotated Illustrator Resize Handles */}
                      {(Object.keys(HANDLE_POSITIONS) as ResizeHandle[]).map((handle) => (
                        <div
                          key={handle}
                          onPointerDown={(e) => handleResizePointerDown(e, handle)}
                          style={{ cursor: getRotatedCursor(handle, selectionBox.rotation) }}
                          className={`pointer-events-auto absolute ${HANDLE_POSITIONS[handle]} w-2.5 h-2.5 bg-white border border-[#4F7CFF] hover:scale-125 transition-transform shadow-xs`}
                        />
                      ))}
                    </>
                  )}
                </div>
              )}
            {/* Interactive Drag-to-Crop Overlay (captures pointer cleanly without disturbing vector selection) */}
            {dragCrop.isCropMode && (
              <div
                onPointerDown={dragCrop.handleCropPointerDown}
                onPointerMove={dragCrop.handleCropPointerMove}
                onPointerUp={(e) => void dragCrop.handleCropPointerUp(e)}
                onPointerCancel={dragCrop.cancelCropMode}
                className="absolute inset-0 z-50 cursor-crosshair select-none"
              >
                {!dragCrop.cropRect || (dragCrop.cropRect.width === 0 && dragCrop.cropRect.height === 0) ? (
                  <div className="absolute inset-0 bg-black/35" />
                ) : (
                  (() => {
                    const leftPx = dragCrop.cropRect.x * cssPerSvgX;
                    const topPx = dragCrop.cropRect.y * cssPerSvgY;
                    const widthPx = dragCrop.cropRect.width * cssPerSvgX;
                    const heightPx = dragCrop.cropRect.height * cssPerSvgY;
                    return (
                      <>
                        {/* 4 translucent dim panels leaving the active crop cutout crystal clear */}
                        <div
                          style={{ top: 0, left: 0, right: 0, height: topPx }}
                          className="pointer-events-none absolute bg-black/50"
                        />
                        <div
                          style={{
                            top: topPx + heightPx,
                            left: 0,
                            right: 0,
                            bottom: 0,
                          }}
                          className="pointer-events-none absolute bg-black/50"
                        />
                        <div
                          style={{ top: topPx, left: 0, width: leftPx, height: heightPx }}
                          className="pointer-events-none absolute bg-black/50"
                        />
                        <div
                          style={{
                            top: topPx,
                            left: leftPx + widthPx,
                            right: 0,
                            height: heightPx,
                          }}
                          className="pointer-events-none absolute bg-black/50"
                        />
                        {/* Active Crop Box Border + Live SVG Pixel Dimensions Badge */}
                        <div
                          style={{
                            left: leftPx,
                            top: topPx,
                            width: widthPx,
                            height: heightPx,
                          }}
                          className="pointer-events-none absolute border-2 border-[#60A5FA] shadow-[0_0_0_1px_rgba(12,17,28,0.85)]"
                        >
                          <div
                            style={{ transform: `scale(${1 / Math.max(0.25, zoom)})`, transformOrigin: 'top left' }}
                            className="absolute -top-7 left-0 px-2 py-0.5 rounded bg-[#0F131D]/95 border border-[#4F7CFF]/70 text-[11px] font-mono tabular-nums text-white whitespace-nowrap shadow-md"
                          >
                            {dragCrop.cropRect.width} × {dragCrop.cropRect.height} px · ({dragCrop.cropRect.x}, {dragCrop.cropRect.y})
                          </div>
                        </div>
                      </>
                    );
                  })()
                )}
              </div>
            )}
          </div>
        </div>

        {/* Drag-Marquee Selection Box */}
        {marquee && (
          <div
            style={{
              left: marquee.x,
              top: marquee.y,
              width: marquee.width,
              height: marquee.height,
            }}
            className="pointer-events-none absolute z-30 border border-[#4F7CFF] bg-[#4F7CFF]/12"
          />
        )}
      </div>
    </main>
  );
};

const PenPreviewOverlay: React.FC<{
  nodes: BezierAnchor[];
  hoverPt: { x: number; y: number } | null;
  closing: boolean;
  artboardWidth: number;
}> = ({ nodes, hoverPt, closing, artboardWidth }) => {
  const sw = Math.max(3, artboardWidth * 0.0018);
  const anchorR = sw * 2.2;
  const d = serializeBezierToSvgPath({ anchors: nodes, closed: false });
  const last = nodes[nodes.length - 1];
  const rubberEnd = closing ? nodes[0] : hoverPt;

  return (
    <g>
      {nodes.length >= 2 && (
        <path
          d={d}
          fill="none"
          stroke="#4F7CFF"
          strokeWidth={sw * 1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {rubberEnd && (
        <line
          x1={last.x}
          y1={last.y}
          x2={rubberEnd.x}
          y2={rubberEnd.y}
          stroke="#60A5FA"
          strokeWidth={sw}
          strokeDasharray={`${sw * 3} ${sw * 2}`}
        />
      )}
      {nodes.map((n, idx) => {
        const hasOut = Math.hypot(n.outX - n.x, n.outY - n.y) > 2;
        const hasIn = Math.hypot(n.inX - n.x, n.inY - n.y) > 2;
        return (
          <g key={idx}>
            {hasOut && (
              <>
                <line x1={n.x} y1={n.y} x2={n.outX} y2={n.outY} stroke="#60A5FA" strokeWidth={sw * 0.7} />
                <circle cx={n.outX} cy={n.outY} r={anchorR * 0.65} fill="#60A5FA" />
              </>
            )}
            {hasIn && (
              <>
                <line x1={n.x} y1={n.y} x2={n.inX} y2={n.inY} stroke="#60A5FA" strokeWidth={sw * 0.7} />
                <circle cx={n.inX} cy={n.inY} r={anchorR * 0.65} fill="#60A5FA" />
              </>
            )}
            <rect
              x={n.x - anchorR}
              y={n.y - anchorR}
              width={anchorR * 2}
              height={anchorR * 2}
              fill={idx === 0 && closing ? '#34D399' : '#FFFFFF'}
              stroke={idx === 0 && closing ? '#065F46' : '#4F7CFF'}
              strokeWidth={sw * 0.9}
            />
          </g>
        );
      })}
    </g>
  );
};

const DrawPreviewShape: React.FC<{ preview: DrawPreview; artboardWidth: number }> = ({
  preview,
  artboardWidth,
}) => {
  const left = Math.min(preview.x1, preview.x2);
  const top = Math.min(preview.y1, preview.y2);
  const w = Math.max(4, Math.abs(preview.x2 - preview.x1));
  const h = Math.max(4, Math.abs(preview.y2 - preview.y1));
  const cx = left + w / 2;
  const cy = top + h / 2;
  const strokeW = Math.max(3, artboardWidth * 0.0018);

  if (preview.kind === 'line') {
    return (
      <line
        x1={preview.x1}
        y1={preview.y1}
        x2={preview.x2}
        y2={preview.y2}
        stroke="#4F7CFF"
        strokeWidth={strokeW * 2}
        strokeLinecap="round"
        strokeDasharray={`${strokeW * 4} ${strokeW * 2}`}
      />
    );
  }

  if (preview.kind === 'rect') {
    return (
      <rect
        x={left}
        y={top}
        width={w}
        height={h}
        fill="#4F7CFF"
        fillOpacity={0.28}
        stroke="#60A5FA"
        strokeWidth={strokeW}
      />
    );
  }

  if (preview.kind === 'ellipse') {
    return (
      <ellipse
        cx={cx}
        cy={cy}
        rx={w / 2}
        ry={h / 2}
        fill="#4F7CFF"
        fillOpacity={0.28}
        stroke="#60A5FA"
        strokeWidth={strokeW}
      />
    );
  }

  if (preview.kind === 'polygon') {
    return (
      <polygon
        points={buildPolygonPoints(cx, cy, w / 2, h / 2, 6)}
        fill="#4F7CFF"
        fillOpacity={0.28}
        stroke="#60A5FA"
        strokeWidth={strokeW}
      />
    );
  }

  return (
    <polygon
      points={buildStarPoints(cx, cy, w / 2, h / 2, 5, 0.45)}
      fill="#4F7CFF"
      fillOpacity={0.28}
      stroke="#60A5FA"
      strokeWidth={strokeW}
    />
  );
};

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return type !== 'range' && type !== 'checkbox' && type !== 'radio' && type !== 'button';
  }
  return false;
}
