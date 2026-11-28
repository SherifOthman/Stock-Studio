import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowUpDown,
  ChevronRight,
  Circle,
  FolderOpen,
  GripHorizontal,
  GripVertical,
  Hand,
  Hexagon,
  Maximize2,
  Minus,
  MousePointer2,
  PenTool,
  Pipette,
  RotateCw,
  Square,
  Star,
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
import {
  CachedLayerBox,
  registerLiveCanvasSvg,
  useStudioStore,
} from '../../store/useStudioStore';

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

interface PenNode {
  x: number;
  y: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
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

function buildPenPathD(nodes: PenNode[], closed: boolean): string {
  if (nodes.length === 0) return '';
  const r = (n: number) => Math.round(n * 10) / 10;
  let d = `M ${r(nodes[0].x)} ${r(nodes[0].y)}`;

  const segment = (a: PenNode, b: PenNode) => {
    const aHasHandle = Math.hypot(a.outX - a.x, a.outY - a.y) > 0.5;
    const bHasHandle = Math.hypot(b.inX - b.x, b.inY - b.y) > 0.5;
    if (aHasHandle || bHasHandle) {
      return ` C ${r(a.outX)} ${r(a.outY)}, ${r(b.inX)} ${r(b.inY)}, ${r(b.x)} ${r(b.y)}`;
    }
    return ` L ${r(b.x)} ${r(b.y)}`;
  };

  for (let i = 1; i < nodes.length; i++) {
    d += segment(nodes[i - 1], nodes[i]);
  }
  if (closed && nodes.length >= 3) {
    d += segment(nodes[nodes.length - 1], nodes[0]) + ' Z';
  }
  return d;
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
      kind: 'pen-handle';
      nodeIndex: number;
    }
  | {
      kind: 'move';
      startClientX: number;
      startClientY: number;
      startBox: SelectionBox | null;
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
  const setActiveTool = useStudioStore((s) => s.setActiveTool);
  const zoom = useStudioStore((s) => s.zoom);
  const panX = useStudioStore((s) => s.panX);
  const panY = useStudioStore((s) => s.panY);
  const setViewport = useStudioStore((s) => s.setViewport);
  const resetViewport = useStudioStore((s) => s.resetViewport);
  const playback = useStudioStore((s) => s.playback);
  const setPlayback = useStudioStore((s) => s.setPlayback);
  const setLayerBBoxes = useStudioStore((s) => s.setLayerBBoxes);
  const openContextMenu = useStudioStore((s) => s.openContextMenu);

  const mainRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const toolStripRef = useRef<HTMLDivElement>(null);

  const [spaceDown, setSpaceDown] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 900, height: 600 });
  const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const [drawPreview, setDrawPreview] = useState<DrawPreview | null>(null);
  const [liveAngleReadout, setLiveAngleReadout] = useState<number | null>(null);
  const [isAltDragging, setIsAltDragging] = useState(false);
  const [smartGuides, setSmartGuides] = useState<{ v: number | null; h: number | null }>({
    v: null,
    h: null,
  });

  // Pen Tool live draft state
  const [penNodes, setPenNodes] = useState<PenNode[]>([]);
  const [penHoverPt, setPenHoverPt] = useState<{ x: number; y: number } | null>(null);

  // Eyedropper feedback toast
  const [eyedropperNotice, setEyedropperNotice] = useState<{
    hex: string;
    label: string;
  } | null>(null);

  // Draggable & flippable floating tool strip (defaults cleanly near top-left)
  const [toolStripPos, setToolStripPos] = useState({ x: 14, y: 14 });
  const [toolStripOrientation, setToolStripOrientation] = useState<'vertical' | 'horizontal'>(
    'vertical'
  );

  const dragRef = useRef<DragSession | null>(null);

  // Clear unfinished pen draft if switching away from Pen tool
  useEffect(() => {
    if (activeTool !== 'pen') {
      setPenNodes([]);
      setPenHoverPt(null);
    }
  }, [activeTool]);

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

  // Commit finished Pen path (closed filled or open stroked) — stays on Pen tool!
  const commitPenPath = useCallback(
    (nodes: PenNode[], closed: boolean) => {
      if (nodes.length < 2) {
        setPenNodes([]);
        return;
      }
      const d = buildPenPathD(nodes, closed);
      const xs = nodes.map((n) => n.x);
      const ys = nodes.map((n) => n.y);
      const originX = Math.round(((Math.min(...xs) + Math.max(...xs)) / 2) * 10) / 10;
      const originY = Math.round(((Math.min(...ys) + Math.max(...ys)) / 2) * 10) / 10;

      const strokeCol = getContrastingVectorColor(document.artboard.backgroundColor);
      const strokeW = Math.max(8, Math.round(document.artboard.width * 0.0035));
      const innerSvg = closed
        ? `<path d="${d}" fill="#4F7CFF" />`
        : `<path d="${d}" fill="none" stroke="${strokeCol}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" />`;

      const existingIds = new Set(useStudioStore.getState().layers.map((l) => l.id));
      let idx = 1;
      let nextId = `Layer_Path_${idx}`;
      while (existingIds.has(nextId)) {
        idx++;
        nextId = `Layer_Path_${idx}`;
      }

      setPenNodes([]);
      setPenHoverPt(null);
      void dispatchCommand(
        {
          type: 'upsert_layer',
          id: nextId,
          name: `Path ${idx}`,
          innerSvg,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            originX,
            originY,
          },
        },
        'ui'
      );
    },
    [dispatchCommand, document.artboard.backgroundColor, document.artboard.width]
  );

  // Keyboard handling for active Pen path (Enter finishes, Ctrl/Cmd+Z undoes last anchor, Esc cancels)
  useEffect(() => {
    if (activeTool !== 'pen' || penNodes.length === 0) return;
    const onPenKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const meta = e.metaKey || e.ctrlKey;
      if (meta && !e.shiftKey && (e.code === 'KeyZ' || e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        setPenNodes((prev) => prev.slice(0, -1));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commitPenPath(penNodes, false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setPenNodes([]);
        setPenHoverPt(null);
      }
    };
    window.addEventListener('keydown', onPenKey, true);
    return () => window.removeEventListener('keydown', onPenKey, true);
  }, [activeTool, penNodes, commitPenPath]);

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

    const rafId = requestAnimationFrame(() => refreshThumbnailBBoxes());

    return () => {
      cancelAnimationFrame(rafId);
      registerLiveCanvasSvg(null);
    };
  }, [document.svgString, document.artboard.backgroundMode, refreshThumbnailBBoxes]);

  // Illustrator Isolation Mode live-DOM visual dimming (never modifies SVG source-of-truth)
  useEffect(() => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;

    const topGroups = Array.from(svgEl.children).filter(
      (c) => c.tagName.toLowerCase() === 'g' && c.hasAttribute('id')
    );

    if (!isolatedGroupId) {
      for (const g of topGroups) {
        (g as SVGGElement).style.opacity = '';
      }
      return;
    }

    const isolatedEl = svgEl.querySelector<SVGGElement>(
      `g[id="${CSS.escape(isolatedGroupId)}"]`
    );
    for (const g of topGroups) {
      const id = g.getAttribute('id') || '';
      const isBg = id.startsWith('BG_');
      const containsIsolated =
        isolatedEl !== null && (g === isolatedEl || g.contains(isolatedEl));
      (g as SVGGElement).style.opacity = isBg || containsIsolated ? '' : '0.28';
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

    // Pen Tool (P): click to add anchors, drag to pull Bézier handles, click start anchor to close
    if (activeTool === 'pen') {
      const pt = clientToSvgCoords(e.clientX, e.clientY);
      const svgUnitsPerPx = document.artboard.width / Math.max(1, baseArtboardSize.width * zoom);
      const closeThreshold = 22 * svgUnitsPerPx;

      if (
        penNodes.length >= 3 &&
        Math.hypot(pt.x - penNodes[0].x, pt.y - penNodes[0].y) <= closeThreshold
      ) {
        commitPenPath(penNodes, true);
        return;
      }

      const nextNode: PenNode = {
        x: pt.x,
        y: pt.y,
        inX: pt.x,
        inY: pt.y,
        outX: pt.x,
        outY: pt.y,
      };
      const nodeIndex = penNodes.length;
      setPenNodes((prev) => [...prev, nextNode]);
      dragRef.current = { kind: 'pen-handle', nodeIndex };
      stageRef.current?.setPointerCapture(e.pointerId);
      return;
    }

    // Illustrator Shape Drawing Tools (Rectangle, Ellipse, Polygon, Star, Line)
    if (isShapeTool(activeTool)) {
      const pt = clientToSvgCoords(e.clientX, e.clientY);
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
      // Clicking outside an isolated group exits isolation mode cleanly (Adobe Illustrator behavior)
      if (isolatedGroupId !== null) {
        setIsolatedGroupId(null);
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
      dragRef.current = {
        kind: 'move',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startBox: immediateBox ? { ...immediateBox } : null,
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
    if (activeTool === 'pen' && penNodes.length >= 2) {
      commitPenPath(penNodes, false);
      return;
    }

    if (activeTool !== 'select') return;

    const hitId = findTopUnlockedLayerAtPoint(e.clientX, e.clientY, false, isolatedGroupId);
    if (!hitId) {
      if (isolatedGroupId !== null) {
        setIsolatedGroupId(null);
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
    if (activeTool === 'pen' && !dragRef.current) {
      setPenHoverPt(clientToSvgCoords(e.clientX, e.clientY));
    }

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

    if (drag.kind === 'pen-handle') {
      const pt = clientToSvgCoords(e.clientX, e.clientY);
      setPenNodes((prev) =>
        prev.map((node, i) => {
          if (i !== drag.nodeIndex) return node;
          const dx = pt.x - node.x;
          const dy = pt.y - node.y;
          return {
            ...node,
            outX: pt.x,
            outY: pt.y,
            inX: node.x - dx,
            inY: node.y - dy,
          };
        })
      );
      return;
    }

    if (drag.kind === 'draw') {
      let pt = clientToSvgCoords(e.clientX, e.clientY);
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

      // Magenta Smart Guides snapping to artboard center X/Y
      let snapV: number | null = null;
      let snapH: number | null = null;
      if (drag.startBox && !e.metaKey && !e.ctrlKey) {
        const snapTol = Math.max(18, document.artboard.width * 0.006);
        const targetCx = document.artboard.width / 2;
        const targetCy = document.artboard.height / 2;
        if (Math.abs(drag.startBox.svgCx + svgDx - targetCx) <= snapTol) {
          svgDx = targetCx - drag.startBox.svgCx;
          snapV = targetCx;
        }
        if (Math.abs(drag.startBox.svgCy + svgDy - targetCy) <= snapTol) {
          svgDy = targetCy - drag.startBox.svgCy;
          snapH = targetCy;
        }
      }
      setSmartGuides((prev) =>
        prev.v === snapV && prev.h === snapH ? prev : { v: snapV, h: snapH }
      );

      const updates: Array<{ layerId: string; transform: Partial<LayerTransform> }> = [];
      for (const t of drag.targets) {
        const nextX = Math.round((t.initial.x + svgDx) * 10) / 10;
        const nextY = Math.round((t.initial.y + svgDy) * 10) / 10;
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

      // Multi-layer AABB resize
      const anchorX = box.svgCx - (dirX * startW) / 2;
      const anchorY = box.svgCy - (dirY * startH) / 2;

      const updates: Array<{ layerId: string; transform: Partial<LayerTransform> }> = [];
      for (const t of drag.targets) {
        const signX = t.initial.scaleX < 0 ? -1 : 1;
        const signY = t.initial.scaleY < 0 ? -1 : 1;
        const nextScaleX =
          Math.round(signX * clamp(Math.abs(t.initial.scaleX) * factorX, 0.05, 20) * 10000) /
          10000;
        const nextScaleY =
          Math.round(signY * clamp(Math.abs(t.initial.scaleY) * factorY, 0.05, 20) * 10000) /
          10000;

        const pivotWorldX = t.initial.originX + t.initial.x;
        const pivotWorldY = t.initial.originY + t.initial.y;
        const nextX =
          Math.round((t.initial.x + (pivotWorldX - anchorX) * (factorX - 1)) * 10) / 10;
        const nextY =
          Math.round((t.initial.y + (pivotWorldY - anchorY) * (factorY - 1)) * 10) / 10;

        const nextT: LayerTransform = {
          ...t.initial,
          x: nextX,
          y: nextY,
          scaleX: nextScaleX,
          scaleY: nextScaleY,
        };
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(t.id)}"]`);
        if (gEl) gEl.setAttribute('transform', formatSvgTransform(nextT));

        updates.push({
          layerId: t.id,
          transform: { x: nextX, y: nextY, scaleX: nextScaleX, scaleY: nextScaleY },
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

      const rad = (deltaDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      for (const t of drag.targets) {
        const nextRot = Math.round((t.initial.rotation + deltaDeg) * 10) / 10;
        const relX = t.initial.originX + t.initial.x - box.svgCx;
        const relY = t.initial.originY + t.initial.y - box.svgCy;
        const rotX = relX * cos - relY * sin;
        const rotY = relX * sin + relY * cos;

        const nextX = Math.round((box.svgCx + rotX - t.initial.originX) * 10) / 10;
        const nextY = Math.round((box.svgCy + rotY - t.initial.originY) * 10) / 10;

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
    setSmartGuides({ v: null, h: null });

    if (!drag) return;

    if (drag.kind === 'pen-handle') {
      return;
    }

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

      const lineStroke = getContrastingVectorColor(document.artboard.backgroundColor);
      const built = buildDrawnShapeMarkup({
        kind: drag.shapeKind,
        x1,
        y1,
        x2,
        y2,
        fill: '#4F7CFF',
        stroke: lineStroke,
        strokeWidth: Math.max(8, Math.round(document.artboard.width * 0.0035)),
      });

      const basePrefix = `Layer_${built.defaultName}`;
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

  // Drag handler for floating Illustrator Tool Strip
  const handleToolStripDragStart = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = toolStripPos.x;
    const origY = toolStripPos.y;

    const onMove = (ev: PointerEvent) => {
      const containerRect = mainRef.current?.getBoundingClientRect();
      const stripRect = toolStripRef.current?.getBoundingClientRect();
      const maxX = Math.max(12, (containerRect?.width ?? 900) - (stripRect?.width ?? 44) - 12);
      const maxY = Math.max(12, (containerRect?.height ?? 600) - (stripRect?.height ?? 320) - 12);
      setToolStripPos({
        x: clamp(origX + (ev.clientX - startX), 10, maxX),
        y: clamp(origY + (ev.clientY - startY), 10, maxY),
      });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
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

  const toolStripItems: Array<{
    id: StudioTool;
    label: string;
    shortcut?: string;
    icon: React.ReactNode;
    dividerBefore?: boolean;
  }> = [
    { id: 'select', label: 'Selection Tool', shortcut: 'V', icon: <MousePointer2 className="w-3.5 h-3.5" /> },
    { id: 'pan', label: 'Hand / Pan Tool', shortcut: 'H', icon: <Hand className="w-3.5 h-3.5" /> },
    { id: 'pen', label: 'Pen Tool', shortcut: 'P', icon: <PenTool className="w-3.5 h-3.5" />, dividerBefore: true },
    { id: 'rect', label: 'Rectangle Tool', shortcut: 'M', icon: <Square className="w-3.5 h-3.5" /> },
    { id: 'ellipse', label: 'Ellipse Tool', shortcut: 'L', icon: <Circle className="w-3.5 h-3.5" /> },
    { id: 'polygon', label: 'Polygon Tool', icon: <Hexagon className="w-3.5 h-3.5" /> },
    { id: 'star', label: 'Star Tool', icon: <Star className="w-3.5 h-3.5" /> },
    {
      id: 'line',
      label: 'Line Segment Tool',
      shortcut: '\\',
      icon: <Minus className="w-3.5 h-3.5 -rotate-45" />,
    },
    {
      id: 'eyedropper',
      label: 'Eyedropper Tool',
      shortcut: 'I',
      icon: <Pipette className="w-3.5 h-3.5" />,
      dividerBefore: true,
    },
  ];

  const isHorizontalStrip = toolStripOrientation === 'horizontal';

  const stageCursorClass =
    activeTool === 'pan' || spaceDown
      ? 'cursor-grab active:cursor-grabbing'
      : isShapeTool(activeTool) || activeTool === 'pen' || activeTool === 'eyedropper'
        ? 'cursor-crosshair'
        : isAltDragging
          ? 'cursor-copy'
          : 'cursor-default';

  const penClosePreview =
    activeTool === 'pen' &&
    penNodes.length >= 3 &&
    penHoverPt !== null &&
    Math.hypot(penHoverPt.x - penNodes[0].x, penHoverPt.y - penNodes[0].y) <=
      22 * (document.artboard.width / Math.max(1, baseArtboardSize.width * zoom));

  return (
    <main
      ref={mainRef}
      className="flex-1 relative studio-canvas-bg overflow-hidden flex flex-col select-none"
    >
      {/* Draggable & Flippable Floating Illustrator Tool Strip (Defaults Top-Left) */}
      <div
        ref={toolStripRef}
        style={{ left: toolStripPos.x, top: toolStripPos.y }}
        className={`absolute z-20 flex ${
          isHorizontalStrip ? 'flex-row' : 'flex-col'
        } items-center gap-0.5 bg-[#12151E]/95 backdrop-blur-sm border border-[#242B3D] rounded-lg p-1 shadow-[0_12px_32px_rgba(0,0,0,0.55)]`}
      >
        {/* Drag Handle */}
        <StudioTooltip content="Drag toolbar anywhere" side={isHorizontalStrip ? 'bottom' : 'right'}>
          <div
            onPointerDown={handleToolStripDragStart}
            aria-label="Drag toolbar"
            className={`${
              isHorizontalStrip ? 'w-5 h-7' : 'w-7 h-4'
            } flex items-center justify-center text-[#5F6C8A] hover:text-[#C5CFE4] cursor-grab active:cursor-grabbing shrink-0`}
          >
            {isHorizontalStrip ? (
              <GripVertical className="w-3 h-3" />
            ) : (
              <GripHorizontal className="w-3 h-3" />
            )}
          </div>
        </StudioTooltip>

        {toolStripItems.map((tool) => {
          const isActive =
            tool.id === 'pan'
              ? activeTool === 'pan' || spaceDown
              : activeTool === tool.id && !spaceDown;
          return (
            <React.Fragment key={tool.id}>
              {tool.dividerBefore && (
                <div
                  className={
                    isHorizontalStrip ? 'h-5 w-px bg-[#242B3D] mx-0.5' : 'w-5 h-px bg-[#242B3D] my-0.5'
                  }
                />
              )}
              <StudioTooltip
                content={tool.label}
                shortcut={tool.shortcut}
                side={isHorizontalStrip ? 'bottom' : 'right'}
              >
                <button
                  type="button"
                  aria-label={tool.label}
                  onClick={() => setActiveTool(tool.id)}
                  className={`h-8 w-8 rounded-md flex items-center justify-center cursor-pointer transition-colors ${
                    isActive
                      ? 'bg-[#4F7CFF] text-white shadow-xs'
                      : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
                  }`}
                >
                  {tool.icon}
                </button>
              </StudioTooltip>
            </React.Fragment>
          );
        })}

        {/* Orientation Flip Button */}
        <div
          className={
            isHorizontalStrip ? 'h-5 w-px bg-[#242B3D] mx-0.5' : 'w-5 h-px bg-[#242B3D] my-0.5'
          }
        />
        <StudioTooltip
          content={isHorizontalStrip ? 'Switch to vertical toolbar' : 'Switch to horizontal toolbar'}
          side={isHorizontalStrip ? 'bottom' : 'right'}
        >
          <button
            type="button"
            aria-label="Toggle toolbar orientation"
            onClick={() =>
              setToolStripOrientation((prev) => (prev === 'vertical' ? 'horizontal' : 'vertical'))
            }
            className="h-7 w-7 rounded-md flex items-center justify-center text-[#6F7C9B] hover:text-white hover:bg-[#1A1F2E] cursor-pointer transition-colors"
          >
            {isHorizontalStrip ? (
              <ArrowUpDown className="w-3 h-3" />
            ) : (
              <ArrowLeftRight className="w-3 h-3" />
            )}
          </button>
        </StudioTooltip>
      </div>

      {/* Top Floating Viewport Bar (Background Toggle + Zoom) */}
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

        {/* Zoom Controls */}
        <div className="flex items-center gap-1">
          <StudioTooltip content="Zoom Out" shortcut="⌘-" side="bottom">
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
          <StudioTooltip content="Zoom In" shortcut="⌘+" side="bottom">
            <button
              type="button"
              aria-label="Zoom In"
              onClick={() => setViewport({ zoom: zoom * 1.2 })}
              className="h-7 w-7 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <StudioTooltip content="Fit to View" shortcut="⌘0" side="bottom">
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
              aria-label="Exit group isolation"
              onClick={() => {
                setIsolatedGroupId(null);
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

      {/* Subtle Pen Tool Hint Bar */}
      {activeTool === 'pen' && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-md bg-[#12151E]/90 border border-[#242B3D] text-[11px] text-[#9BA6C0] whitespace-nowrap">
          Click: anchor · Drag: curve · Click start: close · Enter: finish · Esc: cancel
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

            {/* Magenta Smart Guides (Center Alignment Snap) */}
            {(smartGuides.v !== null || smartGuides.h !== null) && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20"
              >
                {smartGuides.v !== null && (
                  <line
                    x1={smartGuides.v}
                    y1={0}
                    x2={smartGuides.v}
                    y2={document.artboard.height}
                    stroke="#EC4899"
                    strokeWidth={Math.max(2, document.artboard.width * 0.0014)}
                  />
                )}
                {smartGuides.h !== null && (
                  <line
                    x1={0}
                    y1={smartGuides.h}
                    x2={document.artboard.width}
                    y2={smartGuides.h}
                    stroke="#EC4899"
                    strokeWidth={Math.max(2, document.artboard.width * 0.0014)}
                  />
                )}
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
            {activeTool === 'pen' && penNodes.length > 0 && (
              <svg
                viewBox={`0 0 ${document.artboard.width} ${document.artboard.height}`}
                className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20"
              >
                <PenPreviewOverlay
                  nodes={penNodes}
                  hoverPt={penHoverPt}
                  closing={penClosePreview}
                  artboardWidth={document.artboard.width}
                />
              </svg>
            )}

            {/* Illustrator OBB Selection Overlay — container is pointer-events-none so clicks always hit real SVG Z-order! */}
            {selectionBox &&
              !playback.isPlaying &&
              activeTool === 'select' && (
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
                      : 'border-[#4F7CFF]'
                  }`}
                >
                  {/* Layer Label Tag */}
                  <div className="pointer-events-none absolute -top-6 left-0 px-1.5 py-0.5 rounded bg-[#4F7CFF] text-[10px] font-medium text-white whitespace-nowrap shadow-xs flex items-center gap-1">
                    <span>{selectionBox.label}</span>
                    {isAltDragging && (
                      <span className="px-1 rounded bg-white/20 text-[9px] font-semibold">
                        +Copy
                      </span>
                    )}
                  </div>

                  {/* Live Rotation Angle Readout */}
                  {liveAngleReadout !== null && (
                    <div
                      style={{ transform: `translateX(-50%) rotate(${-selectionBox.rotation}deg)` }}
                      className="pointer-events-none absolute -top-14 left-1/2 px-2 py-0.5 rounded bg-[#0B0D12] border border-[#4F7CFF] font-mono tabular-nums text-[10px] text-white whitespace-nowrap shadow-md"
                    >
                      {liveAngleReadout}°
                    </div>
                  )}

                  {!selectionBox.allLocked && (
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
  nodes: PenNode[];
  hoverPt: { x: number; y: number } | null;
  closing: boolean;
  artboardWidth: number;
}> = ({ nodes, hoverPt, closing, artboardWidth }) => {
  const sw = Math.max(3, artboardWidth * 0.0018);
  const anchorR = sw * 2.2;
  const d = buildPenPathD(nodes, false);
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
