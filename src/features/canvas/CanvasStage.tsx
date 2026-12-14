import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Crop,
  FileCode2,
  Focus,
  FolderOpen,
  Maximize2,
  Scan,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import { StudioDivider } from '../../components/ui/StudioControls';
import {
  CachedLayerBox,
  registerLiveCanvasSvg,
  useStudioStore,
} from '../../store/useStudioStore';
import { useDragToCrop } from './tools/useDragToCrop';

interface SelectionOverlayBox {
  svgX: number;
  svgY: number;
  svgW: number;
  svgH: number;
  label: string;
  layerId: string;
  allLocked: boolean;
}

interface PanClickSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startPanX: number;
  startPanY: number;
  moved: boolean;
  allowClickSelect: boolean;
}

const CLICK_DRAG_THRESHOLD_PX = 4;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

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

export const CanvasStage: React.FC = () => {
  const document = useStudioStore((s) => s.document);
  const layers = useStudioStore((s) => s.layers);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const clearSelection = useStudioStore((s) => s.clearSelection);
  const isolatedGroupId = useStudioStore((s) => s.isolatedGroupId);
  const isolatedLayerIds = useStudioStore((s) => s.isolatedLayerIds);
  const soloBackdrop = useStudioStore((s) => s.soloBackdrop);
  const setSoloBackdrop = useStudioStore((s) => s.setSoloBackdrop);
  const clearSoloLayers = useStudioStore((s) => s.clearSoloLayers);
  const copyIsolatedShot = useStudioStore((s) => s.copyIsolatedShot);
  const zoom = useStudioStore((s) => s.zoom);
  const panX = useStudioStore((s) => s.panX);
  const panY = useStudioStore((s) => s.panY);
  const setViewport = useStudioStore((s) => s.setViewport);
  const resetViewport = useStudioStore((s) => s.resetViewport);
  const setLayerBBoxes = useStudioStore((s) => s.setLayerBBoxes);
  const refreshLiveAudit = useStudioStore((s) => s.refreshLiveAudit);
  const openContextMenu = useStudioStore((s) => s.openContextMenu);
  const showToast = useStudioStore((s) => s.showToast);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);
  const hiddenRevealLayerIds = useStudioStore((s) => s.hiddenRevealLayerIds);
  const liveRevealDelayMs = useStudioStore((s) => s.liveRevealDelayMs);
  const flushLiveReveal = useStudioStore((s) => s.flushLiveReveal);
  const openInspectionFolder = useStudioStore((s) => s.openInspectionFolder);

  const stageRef = useRef<HTMLDivElement>(null);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const fileDragDepthRef = useRef(0);
  const panSessionRef = useRef<PanClickSession | null>(null);

  const [spaceDown, setSpaceDown] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isDraggingSvg, setIsDraggingSvg] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 900, height: 600 });
  const [selectionBox, setSelectionBox] = useState<SelectionOverlayBox | null>(null);
  const [isCopyingIsolated, setIsCopyingIsolated] = useState(false);

  // Drag & Drop .svg import handlers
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

  // Spacebar pan override (lets user pan smoothly while inside Copy Zoom without exiting)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTypingTarget(e.target)) {
        const state = useStudioStore.getState();
        const modalOpen =
          state.exportOpen ||
          state.galleryOpen ||
          state.rawSvgOpen ||
          state.shortcutsOpen ||
          state.playgroundOpen ||
          (e.target instanceof Element && Boolean(e.target.closest('[role="dialog"]')));
        if (modalOpen) return;
        e.preventDefault();
        setSpaceDown(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false);
    };
    const onBlur = () => setSpaceDown(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Exact cursor-centered wheel zoom (works in normal view AND inside Copy Zoom mode)
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const state = useStudioStore.getState();
      const curZoom = state.zoom;
      const curPanX = state.panX;
      const curPanY = state.panY;

      const delta = clamp(e.deltaY, -120, 120);
      const factor = Math.pow(1.0018, -delta);
      const nextZoom = clamp(curZoom * factor, 0.15, 12);
      if (Math.abs(nextZoom - curZoom) < 1e-5) return;

      const rect = el.getBoundingClientRect();
      const stageCenterX = rect.left + rect.width / 2;
      const stageCenterY = rect.top + rect.height / 2;
      const mx = e.clientX - stageCenterX;
      const my = e.clientY - stageCenterY;

      const artboardLocalX = (mx - curPanX) / curZoom;
      const artboardLocalY = (my - curPanY) / curZoom;

      const nextPanX = mx - artboardLocalX * nextZoom;
      const nextPanY = my - artboardLocalY * nextZoom;

      state.setViewport({
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
      });
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Fit artboard dimensions at zoom = 1
  const baseArtboardSize = useMemo(() => {
    const padding = 72;
    const availW = Math.max(240, stageSize.width - padding);
    const availH = Math.max(200, stageSize.height - padding);
    const aspect = document.artboard.width / Math.max(1, document.artboard.height);
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    return { width: Math.round(w), height: Math.round(h) };
  }, [stageSize, document.artboard.width, document.artboard.height]);

  const displayWidth = baseArtboardSize.width * zoom;
  const displayHeight = baseArtboardSize.height * zoom;
  const cssPerSvgX = displayWidth / Math.max(1, document.artboard.width);
  const cssPerSvgY = displayHeight / Math.max(1, document.artboard.height);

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

  // Interactive Copy Preview & Supercharged Copy Zoom (flushes Live Reveal automatically)
  const dragCrop = useDragToCrop({
    document,
    clientToSvgCoords,
    showToast,
    onBeforeCapture: flushLiveReveal,
    isPanOverrideActive: spaceDown,
  });

  // 1-click / Enter-key capture of the exact currently visible zoomed viewport inside Copy Zoom mode
  const handleCaptureVisibleViewport = useCallback(() => {
    const stageEl = stageRef.current;
    const hostEl = svgHostRef.current;
    if (!stageEl || !hostEl) return;

    const stageRect = stageEl.getBoundingClientRect();
    const hostRect = hostEl.getBoundingClientRect();

    const interLeft = Math.max(stageRect.left, hostRect.left);
    const interTop = Math.max(stageRect.top, hostRect.top);
    const interRight = Math.min(stageRect.right, hostRect.right);
    const interBottom = Math.min(stageRect.bottom, hostRect.bottom);

    if (interRight <= interLeft + 4 || interBottom <= interTop + 4) {
      showToast('Artboard is outside viewport — click Fit to recenter');
      return;
    }

    const topLeftSvg = clientToSvgCoords(interLeft, interTop);
    const bottomRightSvg = clientToSvgCoords(interRight, interBottom);

    void dragCrop.copyRegion(
      {
        x: topLeftSvg.x,
        y: topLeftSvg.y,
        width: Math.max(8, bottomRightSvg.x - topLeftSvg.x),
        height: Math.max(8, bottomRightSvg.y - topLeftSvg.y),
      },
      'Current zoomed view'
    );
  }, [clientToSvgCoords, dragCrop, showToast]);

  // Direct keyboard shortcuts: C (Copy Preview), Z (Toggle Copy Zoom), Enter (Capture View in Copy Zoom)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const state = useStudioStore.getState();
      if (
        state.exportOpen ||
        state.galleryOpen ||
        state.rawSvgOpen ||
        state.shortcutsOpen ||
        state.playgroundOpen ||
        (e.target instanceof Element && Boolean(e.target.closest('[role="dialog"]')))
      ) {
        return;
      }

      if (e.code === 'KeyC' && !e.shiftKey) {
        e.preventDefault();
        void dragCrop.copyFullPreview();
        return;
      }

      if (e.code === 'KeyZ' && !e.shiftKey) {
        e.preventDefault();
        dragCrop.toggleCropMode();
        return;
      }

      if (e.key === 'Enter' && dragCrop.isCropMode) {
        e.preventDefault();
        handleCaptureVisibleViewport();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dragCrop, handleCaptureVisibleViewport]);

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

  // Measure and cache all layer bounding boxes for crisp thumbnails and Properties metadata
  const refreshThumbnailBBoxes = useCallback(() => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;
    const currentLayers = useStudioStore.getState().layers;
    const boxes: Record<string, CachedLayerBox> = {};

    for (const l of currentLayers) {
      const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(l.id)}"]`);
      if (!gEl) continue;
      const svgBox = measureGroupSvgBBox(svgEl, gEl);
      if (svgBox && (svgBox.width > 0 || svgBox.height > 0)) {
        boxes[l.id] = svgBox;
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
    svgEl.setAttribute('shape-rendering', 'geometricPrecision');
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

    // Pre-stamp Live Draw Reveal hidden attributes BEFORE attaching to the DOM so newly
    // queued layers never flash at full opacity for 1 frame during multi-chunk arrivals.
    const liveState = useStudioStore.getState();
    if (liveState.isolatedLayerIds.length === 0 && liveState.hiddenRevealLayerIds.length > 0) {
      const hiddenSet = new Set(liveState.hiddenRevealLayerIds);
      const fadeMs = Math.min(260, Math.max(120, Math.round(liveState.liveRevealDelayMs * 1.4)));
      imported.style.setProperty('--vm-reveal-fade-ms', `${fadeMs}ms`);
      for (const g of Array.from(imported.querySelectorAll<SVGGElement>('g[id]'))) {
        if (g.closest('defs')) continue;
        const id = g.getAttribute('id') || '';
        if (hiddenSet.has(id)) {
          g.setAttribute('data-vm-reveal-transition', 'true');
          g.setAttribute('data-vm-reveal-hidden', 'true');
        }
      }
    }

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

  // Apply purely visual non-destructive Multi-Solo isolation + Smooth Progressive Live Draw fade-in masking
  // Uses scoped data-vm-* attributes driven by CSS so author-authored inline style.opacity / style.display
  // (e.g. mix-blend-mode translucent overlays or display:none sub-shapes) are never overwritten.
  useEffect(() => {
    const svgEl = svgHostRef.current?.querySelector('svg');
    if (!svgEl) return;

    const NON_VISUAL_ROOT_TAGS = new Set(['defs', 'title', 'desc', 'metadata', 'style']);
    const hiddenSet = new Set(hiddenRevealLayerIds);
    const fadeMs = Math.min(260, Math.max(120, Math.round(liveRevealDelayMs * 1.4)));
    svgEl.style.setProperty('--vm-reveal-fade-ms', `${fadeMs}ms`);

    // Clear prior studio solo attributes without touching author inline style.display
    for (const el of Array.from(
      svgEl.querySelectorAll<SVGElement>('[data-vm-solo-hidden], [data-vm-solo-visible]')
    )) {
      el.removeAttribute('data-vm-solo-hidden');
      el.removeAttribute('data-vm-solo-visible');
    }

    const allGroups = Array.from(svgEl.querySelectorAll<SVGGElement>('g[id]'));
    const hasActiveReveal = hiddenSet.size > 0;
    for (const g of allGroups) {
      if (g.closest('defs')) continue;
      const id = g.getAttribute('id') || '';
      if (hiddenSet.has(id) && isolatedLayerIds.length === 0) {
        g.setAttribute('data-vm-reveal-transition', 'true');
        g.setAttribute('data-vm-reveal-hidden', 'true');
      } else {
        if (hasActiveReveal || g.hasAttribute('data-vm-reveal-hidden')) {
          g.setAttribute('data-vm-reveal-transition', 'true');
        }
        g.removeAttribute('data-vm-reveal-hidden');
      }
    }

    if (isolatedLayerIds.length === 0) return;

    const targetSet = new Set(isolatedLayerIds);
    const matchedGroups = allGroups.filter((g) => {
      if (g.closest('defs')) return false;
      const id = g.getAttribute('id');
      return Boolean(id && targetSet.has(id));
    });
    if (matchedGroups.length === 0) return;

    const matchedSet = new Set<Element>(matchedGroups);
    const keepNodes = new Set<Element>();
    const forceVisibleNodes = new Set<Element>();

    for (const g of matchedGroups) {
      keepNodes.add(g);
      forceVisibleNodes.add(g);
      for (const desc of Array.from(g.querySelectorAll('*'))) {
        keepNodes.add(desc);
      }
      let parent: Element | null = g.parentElement;
      while (parent && parent !== svgEl) {
        keepNodes.add(parent);
        forceVisibleNodes.add(parent);
        parent = parent.parentElement;
      }
    }

    const applyIsolationTree = (container: Element) => {
      for (const child of Array.from(container.children)) {
        const tag = child.tagName.toLowerCase();
        if (container === svgEl && NON_VISUAL_ROOT_TAGS.has(tag)) continue;

        if (!keepNodes.has(child)) {
          child.setAttribute('data-vm-solo-hidden', 'true');
          continue;
        }

        if (forceVisibleNodes.has(child) && child.getAttribute('display') === 'none') {
          child.setAttribute('data-vm-solo-visible', 'true');
        } else {
          child.removeAttribute('data-vm-solo-visible');
        }

        // Recurse into ancestor wrappers to hide non-isolated siblings,
        // while keeping full descendant subtrees of explicitly matched target groups visible.
        if (!matchedSet.has(child)) {
          applyIsolationTree(child);
        }
      }
    };

    applyIsolationTree(svgEl);
  }, [
    isolatedLayerIds,
    hiddenRevealLayerIds,
    liveRevealDelayMs,
    document.svgString,
    document.artboard.backgroundMode,
  ]);

  // Compute crisp read-only highlight bounding box for selected layer(s)
  const computeSelectionBoxForIds = useCallback(
    (ids: string[]): SelectionOverlayBox | null => {
      if (ids.length === 0 || !svgHostRef.current) return null;
      const svgEl = svgHostRef.current.querySelector('svg');
      if (!svgEl) return null;

      let svgMinX = Infinity;
      let svgMinY = Infinity;
      let svgMaxX = -Infinity;
      let svgMaxY = -Infinity;
      let matchedCount = 0;
      let allLocked = true;
      let singleName = '';
      let singleId = '';

      for (const id of ids) {
        const meta = layers.find((l) => l.id === id);
        if (!meta || !meta.visible) continue;
        const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(id)}"]`);
        if (!gEl) continue;

        const svgBox = measureGroupSvgBBox(svgEl, gEl);
        if (!svgBox) continue;

        svgMinX = Math.min(svgMinX, svgBox.x);
        svgMinY = Math.min(svgMinY, svgBox.y);
        svgMaxX = Math.max(svgMaxX, svgBox.x + Math.max(8, svgBox.width));
        svgMaxY = Math.max(svgMaxY, svgBox.y + Math.max(8, svgBox.height));

        if (!meta.locked) allLocked = false;
        singleName = meta.name;
        singleId = meta.id;
        matchedCount++;
      }

      if (matchedCount === 0 || !Number.isFinite(svgMinX)) return null;

      const svgW = Math.max(8, svgMaxX - svgMinX);
      const svgH = Math.max(8, svgMaxY - svgMinY);

      return {
        svgX: svgMinX,
        svgY: svgMinY,
        svgW: Math.round(svgW),
        svgH: Math.round(svgH),
        label: matchedCount > 1 ? `${matchedCount} layers` : singleName,
        layerId: matchedCount > 1 ? '' : singleId,
        allLocked,
      };
    },
    [layers, measureGroupSvgBBox]
  );

  useEffect(() => {
    const id = requestAnimationFrame(() =>
      setSelectionBox(computeSelectionBoxForIds(selectedLayerIds))
    );
    return () => cancelAnimationFrame(id);
  }, [computeSelectionBoxForIds, selectedLayerIds, document.svgString]);

  // Resolve owning managed <g id="..."> under cursor
  const findOwningManagedLayerId = useCallback(
    (
      el: Element | null,
      svgEl: SVGSVGElement,
      scopeParentId: string | null = isolatedGroupId
    ): string | null => {
      if (!el || !svgEl.contains(el)) return null;
      const byId = new Map(layers.map((l) => [l.id, l]));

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
            if (byId.has(id)) chain.push(id);
          }
        }
        curr = curr.parentNode;
      }

      if (chain.length === 0) return null;
      if (scopeParentId !== null) {
        const scopeIdx = chain.indexOf(scopeParentId);
        if (scopeIdx <= 0) return null;
        return chain[scopeIdx - 1];
      }
      return chain[chain.length - 1];
    },
    [layers, isolatedGroupId]
  );

  const findTopVisibleLayerAtPoint = useCallback(
    (clientX: number, clientY: number): string | null => {
      const svgEl = svgHostRef.current?.querySelector('svg');
      if (!svgEl) return null;

      const byId = new Map(layers.map((l) => [l.id, l]));
      const soloSet = new Set(isolatedLayerIds);
      const isSoloActive = soloSet.size > 0;
      const stack = window.document.elementsFromPoint(clientX, clientY);

      for (const el of stack) {
        if (!svgEl.contains(el) || el === svgEl) continue;
        const id = findOwningManagedLayerId(
          el,
          svgEl,
          isSoloActive ? null : isolatedGroupId
        );
        if (!id) continue;
        const meta = byId.get(id);
        if (!meta) continue;
        if (!isSoloActive && !meta.visible) continue;
        if (
          !isSoloActive &&
          meta.id.startsWith('BG_') &&
          document.artboard.backgroundMode !== 'solid'
        ) {
          continue;
        }
        return id;
      }

      return null;
    },
    [
      layers,
      findOwningManagedLayerId,
      document.artboard.backgroundMode,
      isolatedGroupId,
      isolatedLayerIds,
    ]
  );

  // Drag anywhere to pan (>=4px threshold); click <4px to inspect layer or clear selection
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) return;

    // While in Copy Zoom mode, allow panning via Space+Left-Drag or Middle-Mouse Drag
    if (dragCrop.isCropMode && !spaceDown && e.button !== 1) {
      return;
    }

    if (e.button !== 0 && e.button !== 1) return;

    panSessionRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      moved: false,
      allowClickSelect: e.button === 0 && !spaceDown && !dragCrop.isCropMode,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = panSessionRef.current;
    if (!session) return;

    const dx = e.clientX - session.startClientX;
    const dy = e.clientY - session.startClientY;
    if (!session.moved && Math.hypot(dx, dy) >= CLICK_DRAG_THRESHOLD_PX) {
      session.moved = true;
      setIsPanning(true);
    }

    if (session.moved) {
      setViewport({
        panX: session.startPanX + dx,
        panY: session.startPanY + dy,
      });
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = panSessionRef.current;
    if (!session) return;
    panSessionRef.current = null;
    setIsPanning(false);

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture already released
    }

    // Pure click (<4px movement): select clicked layer or clear selection on empty canvas
    if (!session.moved && session.allowClickSelect) {
      const hitId = findTopVisibleLayerAtPoint(e.clientX, e.clientY);
      if (hitId) {
        setSelectedLayerId(hitId);
      } else {
        clearSelection();
        setSelectionBox(null);
      }
    }
  };

  const handleCanvasContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (dragCrop.isCropMode) return;
    const hitId = findTopVisibleLayerAtPoint(e.clientX, e.clientY);
    if (hitId) {
      setSelectedLayerId(hitId);
      openContextMenu(e.clientX, e.clientY, hitId);
    }
  };

  // Solo mode summary
  const isSoloMode = isolatedLayerIds.length > 0;
  const soloSummary = useMemo(() => {
    if (isolatedLayerIds.length === 0) return '';
    if (isolatedLayerIds.length === 1) {
      const meta = layers.find((l) => l.id === isolatedLayerIds[0]);
      return meta?.name || isolatedLayerIds[0];
    }
    return `${isolatedLayerIds.length} layers`;
  }, [isolatedLayerIds, layers]);

  const handleCopyIsolatedShot = useCallback(async () => {
    if (isCopyingIsolated) return;
    setIsCopyingIsolated(true);
    try {
      await copyIsolatedShot();
    } finally {
      setIsCopyingIsolated(false);
    }
  }, [copyIsolatedShot, isCopyingIsolated]);

  const artboardBgClass = isSoloMode
    ? soloBackdrop === 'checkerboard'
      ? 'studio-mid-checkerboard'
      : ''
    : document.artboard.backgroundMode === 'transparent'
      ? 'studio-checkerboard'
      : '';
  const artboardBgStyle: React.CSSProperties = isSoloMode
    ? soloBackdrop === 'checkerboard'
      ? {}
      : { backgroundColor: soloBackdrop || '#F1F5F9' }
    : document.artboard.backgroundMode === 'solid'
      ? { backgroundColor: document.artboard.backgroundColor }
      : document.artboard.backgroundMode === 'black'
        ? { backgroundColor: '#000000' }
        : document.artboard.backgroundMode === 'chroma-green'
          ? { backgroundColor: '#00FF00' }
          : {};

  const stageCursor = dragCrop.isCropMode
    ? spaceDown
      ? isPanning
        ? 'cursor-grabbing'
        : 'cursor-grab'
      : 'cursor-crosshair'
    : isPanning
      ? 'cursor-grabbing'
      : 'cursor-grab';

  return (
    <main
      onDragEnter={handleFileDragEnter}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={(e) => void handleFileDrop(e)}
      className="flex-1 min-w-0 min-h-0 flex flex-col relative bg-[#0A0D12] overflow-hidden select-none"
    >
      {/* Drag-and-Drop SVG Import Overlay */}
      {isDraggingSvg && (
        <div className="pointer-events-none absolute inset-3 z-50 rounded-xl border-2 border-dashed border-[#4F7CFF] bg-[#0B0D12]/88 backdrop-blur-xs flex flex-col items-center justify-center gap-2.5">
          <div className="w-12 h-12 rounded-xl bg-[#4F7CFF]/15 border border-[#4F7CFF]/45 flex items-center justify-center text-[#60A5FA]">
            <FileCode2 className="w-6 h-6" />
          </div>
          <div className="text-sm font-semibold text-white">Drop .svg file to import</div>
          <div className="text-xs text-[#8B97B4]">
            Opens as a new editable Studio tab and auto-saves to your Catalog
          </div>
        </div>
      )}

      {/* Multi-Solo Isolation Toolbar */}
      {isSoloMode && !dragCrop.isCropMode && (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-2.5 py-1 rounded-md bg-[#11151C]/96 border border-[#3B82F6]/55 text-xs text-[#E6ECF8] shadow-[0_10px_28px_rgba(0,0,0,0.6)]">
          <Focus className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
          <span className="font-medium text-[#F8FAFC] max-w-[180px] truncate whitespace-nowrap">
            Solo · {soloSummary}
          </span>
          <StudioDivider orientation="vertical" />
          <div className="flex items-center gap-1" role="group" aria-label="Solo backdrop">
            {(
              [
                { value: '#F1F5F9', label: 'Light (#F1F5F9)' },
                { value: '#0F172A', label: 'Dark (#0F172A)' },
                { value: '#64748B', label: 'Mid-Gray (#64748B)' },
                { value: 'checkerboard', label: 'Checkerboard' },
              ] as const
            ).map((opt) => {
              const active = soloBackdrop === opt.value;
              return (
                <StudioTooltip key={opt.value} content={`Backdrop: ${opt.label}`} side="bottom">
                  <button
                    type="button"
                    aria-label={`Solo backdrop ${opt.label}`}
                    aria-pressed={active}
                    onClick={() => setSoloBackdrop(opt.value)}
                    className={`h-5 w-5 rounded border transition-all cursor-pointer shrink-0 ${
                      opt.value === 'checkerboard' ? 'studio-mid-checkerboard' : ''
                    } ${
                      active
                        ? 'border-[#60A5FA] ring-1 ring-[#60A5FA] scale-105'
                        : 'border-[#334155] hover:border-[#94A3B8]'
                    }`}
                    style={
                      opt.value === 'checkerboard' ? undefined : { backgroundColor: opt.value }
                    }
                  />
                </StudioTooltip>
              );
            })}
          </div>
          <StudioDivider orientation="vertical" />
          <button
            type="button"
            disabled={isCopyingIsolated}
            onClick={() => void handleCopyIsolatedShot()}
            className="h-6 px-2 rounded bg-[#1A2540] hover:bg-[#243459] border border-[#3B82F6]/50 text-[11px] font-medium text-[#E6ECF8] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Camera className="w-3 h-3 text-[#60A5FA]" />
            <span>{isCopyingIsolated ? 'Copying...' : 'Copy Isolated Shot'}</span>
          </button>
          <button
            type="button"
            onClick={clearSoloLayers}
            className="h-6 px-2 rounded hover:bg-[#1E2538] text-[11px] font-medium text-[#9BA6C0] hover:text-white inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
          >
            <X className="w-3 h-3" />
            <span>Exit Solo</span>
          </button>
        </div>
      )}

      {/* Compact Bottom-Left Artboard Dimensions Readout (matches Video & Image Studio) */}
      {(() => {
        const w = Math.max(1, Math.round(document.artboard.width));
        const h = Math.max(1, Math.round(document.artboard.height));
        const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
        const d = gcd(w, h);
        const rw = Math.round(w / d);
        const rh = Math.round(h / d);
        const ratioLabel = rw <= 32 && rh <= 32 ? `${rw}:${rh}` : `${(w / h).toFixed(2)}:1`;
        return (
          <StudioTooltip content="Artboard Dimensions — edit in Right Inspector (Props)" side="top">
            <button
              type="button"
              onClick={() => {
                const st = useStudioStore.getState();
                if (!st.showRightDock) st.toggleRightDock();
                st.setRightDockTab('properties');
              }}
              className="absolute bottom-3.5 left-3.5 z-30 h-8 px-2.5 rounded-lg bg-[#11151C]/95 border border-[#232B3D] hover:border-[#3B82F6]/55 shadow-[0_10px_28px_rgba(0,0,0,0.55)] backdrop-blur-xs flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-[#C5CFE4] hover:text-white transition-colors cursor-pointer"
            >
              <span>
                {w}×{h}
              </span>
              <span className="text-[#4C5875]">·</span>
              <span className="text-[#93C5FD]">{ratioLabel}</span>
            </button>
          </StudioTooltip>
        );
      })()}

      {/* Minimal Bottom-Right Floating Bar (strictly Canvas View & Screenshot Capture) */}
      <div className="absolute bottom-3.5 right-3.5 z-30 flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[#11151C]/95 border border-[#232B3D] shadow-[0_10px_28px_rgba(0,0,0,0.55)] backdrop-blur-xs">
        <div className="flex items-center gap-0.5">
          <StudioTooltip content="Zoom Out" side="top">
            <button
              type="button"
              aria-label="Zoom Out"
              onClick={() => setViewport({ zoom: zoom / 1.25 })}
              className="h-6 w-6 rounded flex items-center justify-center text-[#9BA6C0] hover:text-white hover:bg-[#1C2334] transition-colors cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <span className="w-11 text-center font-mono tabular-nums text-[11px] text-[#DCE4F5]">
            {Math.round(zoom * 100)}%
          </span>
          <StudioTooltip content="Zoom In" side="top">
            <button
              type="button"
              aria-label="Zoom In"
              onClick={() => setViewport({ zoom: zoom * 1.25 })}
              className="h-6 w-6 rounded flex items-center justify-center text-[#9BA6C0] hover:text-white hover:bg-[#1C2334] transition-colors cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <StudioTooltip content="Fit Artboard to View" shortcut="Ctrl+0" side="top">
            <button
              type="button"
              aria-label="Fit to View"
              onClick={resetViewport}
              className="h-6 px-1.5 rounded text-[11px] text-[#9BA6C0] hover:text-white hover:bg-[#1C2334] inline-flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>Fit</span>
            </button>
          </StudioTooltip>
        </div>

        <StudioDivider orientation="vertical" />

        <StudioTooltip content="Copy full 2048px PNG preview to clipboard" shortcut="C" side="top">
          <button
            type="button"
            disabled={dragCrop.isCopyingPreview}
            onClick={() => void dragCrop.copyFullPreview()}
            className="h-6 px-2 rounded text-[11px] font-medium text-[#C5CFE4] hover:text-white hover:bg-[#1C2334] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap"
          >
            <Camera className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span>Copy Preview</span>
          </button>
        </StudioTooltip>

        <StudioTooltip
          content="Toggle Copy Zoom (drag box, Space+Drag to pan, wheel to zoom, Enter to capture view)"
          shortcut="Z"
          side="top"
        >
          <button
            type="button"
            disabled={dragCrop.isCopyingPreview}
            onClick={dragCrop.toggleCropMode}
            className={`h-6 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap ${
              dragCrop.isCropMode
                ? 'bg-[#3B82F6] text-white'
                : 'text-[#C5CFE4] hover:text-white hover:bg-[#1C2334]'
            }`}
          >
            <Crop className="w-3.5 h-3.5" />
            <span>Copy Zoom</span>
          </button>
        </StudioTooltip>

        {dragCrop.isCropMode && (
          <>
            <StudioTooltip
              content="Copy the exact zoomed viewport currently on screen"
              shortcut="Enter"
              side="top"
            >
              <button
                type="button"
                disabled={dragCrop.isCopyingPreview}
                onClick={handleCaptureVisibleViewport}
                className="h-6 px-2 rounded bg-[#1A2540] border border-[#3B82F6]/60 hover:bg-[#243459] text-[11px] font-medium text-[#E6ECF8] inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Scan className="w-3 h-3 text-[#60A5FA]" />
                <span>Capture View</span>
              </button>
            </StudioTooltip>
            <StudioTooltip content="Exit Copy Zoom" shortcut="Esc" side="top">
              <button
                type="button"
                aria-label="Exit Copy Zoom"
                onClick={dragCrop.cancelCropMode}
                className="h-6 w-6 rounded flex items-center justify-center text-[#9BA6C0] hover:text-white hover:bg-[#1C2334] transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </StudioTooltip>
          </>
        )}

        <StudioDivider orientation="vertical" />

        <StudioTooltip content="Open inspection-shots folder in File Explorer" side="top">
          <button
            type="button"
            onClick={() => void openInspectionFolder()}
            className="h-6 px-2 rounded text-[11px] font-medium text-[#C5CFE4] hover:text-white hover:bg-[#1C2334] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span>Shots</span>
          </button>
        </StudioTooltip>
      </div>

      {/* Main Interactive Viewport (renders SVG at true zoomed layout pixels — zero CSS scale raster blur) */}
      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onContextMenu={handleCanvasContextMenu}
        className={`flex-1 min-h-0 relative overflow-hidden studio-canvas-bg ${stageCursor}`}
      >
        <div
          style={{
            left: stageSize.width / 2 - displayWidth / 2 + panX,
            top: stageSize.height / 2 - displayHeight / 2 + panY,
            width: displayWidth,
            height: displayHeight,
            ...artboardBgStyle,
          }}
          className={`absolute shadow-[0_24px_72px_rgba(0,0,0,0.68)] ring-1 ring-[#263046] ${artboardBgClass}`}
        >
          {/* Live Vector SVG Host */}
          <div ref={svgHostRef} className="w-full h-full" />

          {/* Crisp 1:1 Screen-Resolution Layer Selection Highlight Box */}
          {selectionBox && !dragCrop.isCropMode && (
            <div
              style={{
                left: selectionBox.svgX * cssPerSvgX,
                top: selectionBox.svgY * cssPerSvgY,
                width: selectionBox.svgW * cssPerSvgX,
                height: selectionBox.svgH * cssPerSvgY,
              }}
              className={`pointer-events-none absolute border ${
                selectionBox.allLocked
                  ? 'border-dashed border-[#F59E0B]/75'
                  : 'border-[#3B82F6] shadow-[0_0_0_1px_rgba(59,130,246,0.28)]'
              }`}
            >
              <div className="pointer-events-none absolute -top-6 left-0 px-1.5 py-0.5 rounded bg-[#11151C]/95 border border-[#3B82F6]/65 text-[10px] font-medium text-[#F8FAFC] whitespace-nowrap shadow-md flex items-center gap-1.5">
                <span>{selectionBox.label}</span>
                <span className="font-mono tabular-nums text-[#93C5FD]">
                  {selectionBox.svgW}×{selectionBox.svgH}
                </span>
              </div>
            </div>
          )}

          {/* Unobstructed Drag-to-Crop Overlay (pointer-events-none while Space is held so panning works live) */}
          {dragCrop.isCropMode && (
            <div
              onPointerDown={dragCrop.handleCropPointerDown}
              onPointerMove={dragCrop.handleCropPointerMove}
              onPointerUp={(e) => void dragCrop.handleCropPointerUp(e)}
              onPointerCancel={dragCrop.cancelCropMode}
              className={`absolute inset-0 z-50 select-none ${
                spaceDown ? 'pointer-events-none' : 'cursor-crosshair'
              }`}
            >
              {!dragCrop.cropRect ||
              (dragCrop.cropRect.width === 0 && dragCrop.cropRect.height === 0) ? (
                <div className="pointer-events-none absolute inset-0 bg-black/20" />
              ) : (
                (() => {
                  const leftPx = dragCrop.cropRect.x * cssPerSvgX;
                  const topPx = dragCrop.cropRect.y * cssPerSvgY;
                  const widthPx = dragCrop.cropRect.width * cssPerSvgX;
                  const heightPx = dragCrop.cropRect.height * cssPerSvgY;
                  return (
                    <>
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
                      <div
                        style={{
                          left: leftPx,
                          top: topPx,
                          width: widthPx,
                          height: heightPx,
                        }}
                        className="pointer-events-none absolute border-2 border-[#60A5FA] shadow-[0_0_0_1px_rgba(12,17,28,0.85)]"
                      >
                        <div className="absolute -top-7 left-0 px-2 py-0.5 rounded bg-[#0F131D]/95 border border-[#4F7CFF]/70 text-[11px] font-mono tabular-nums text-white whitespace-nowrap shadow-md">
                          {dragCrop.cropRect.width} × {dragCrop.cropRect.height} px · (
                          {dragCrop.cropRect.x}, {dragCrop.cropRect.y})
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
    </main>
  );
};
