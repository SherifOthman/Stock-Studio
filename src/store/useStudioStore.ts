import { create } from 'zustand';
import { defaultBridgeAdapter } from '../adapters/bridgeAdapter';
import { defaultOnlineGalleryAdapter } from '../adapters/onlineGalleryAdapter';
import {
  defaultBrowserRenderAdapter,
  NativeDesktopRenderAdapter,
  StudioRenderAdapter,
} from '../adapters/renderAdapter';
import { defaultStorageAdapter } from '../adapters/storageAdapter';
import { runStockAudit } from '../core/audit/stockAudit';
import { StudioCommand, StudioCommandBus } from '../core/commands/commandBus';
import {
  createDefaultStudioDocument,
  deleteLayerSvg,
  extractLayers,
  resizeArtboardSvg,
  sanitizeSvgMarkup,
  upsertLayerSvg,
} from '../core/document/svgEngine';
import { GeneratorId, PROCEDURAL_GENERATORS } from '../core/generators/proceduralRegistry';
import {
  ARTBOARD_PRESETS,
  ArtboardPresetId,
  AuditReport,
  BridgeConnectionStatus,
  CommandExecutionResult,
  CommandLogEntry,
  LayerBoundingBox,
  LayerTransform,
  LibraryAsset,
  PlaybackState,
  StudioDocument,
  StudioMode,
  StudioTool,
  VectorLayerMeta,
} from '../core/types';

export type LeftPanelTab = 'layers' | 'kit' | 'backdrops';

export interface CachedLayerBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HistoryEntry {
  document: StudioDocument;
  selectedLayerIds: string[];
  mode: StudioMode;
}

export interface DispatchOptions {
  /** Coalesce rapid continuous edits (e.g. sliders, color drags, arrow nudges) into one Illustrator Undo step */
  coalesceKey?: string;
}

interface StudioStoreState {
  // Core document & derived 1-to-1 live layers
  document: StudioDocument;
  layers: VectorLayerMeta[];
  auditReport: AuditReport;

  // Undo / Redo history (Adobe Illustrator-style snapshots with exact selection & mode)
  historyPast: HistoryEntry[];
  historyFuture: HistoryEntry[];

  // UI & Workspace State
  mode: StudioMode;
  leftTab: LeftPanelTab;
  selectedLayerIds: string[];
  /** Primary active selection (last item in selectedLayerIds) */
  selectedLayerId: string | null;
  /** Illustrator-style double-click group isolation mode */
  isolatedGroupId: string | null;
  collapsedGroups: Record<string, boolean>;
  activeTool: StudioTool;
  zoom: number;
  panX: number;
  panY: number;
  playgroundOpen: boolean;
  exportOpen: boolean;
  shortcutsOpen: boolean;
  contextMenu: { x: number; y: number; layerId: string } | null;

  // Live SVG bounding boxes (for tightly framed 28x28 layer thumbnails)
  layerBBoxes: Record<string, CachedLayerBox>;

  // Silent background IndexedDB cache
  libraryAssets: LibraryAsset[];
  libraryLoaded: boolean;

  // Motion Playback
  playback: PlaybackState;

  // Local Companion Bridge (disabled by default)
  bridgeStatus: BridgeConnectionStatus;
  bridgeDetail: string;

  // Command execution log
  commandLog: CommandLogEntry[];

  // Actions
  initialize: () => Promise<void>;
  dispatchCommand: (
    command: StudioCommand | unknown,
    source?: 'ui' | 'playground' | 'bridge',
    options?: DispatchOptions
  ) => Promise<CommandExecutionResult>;
  /** Executes multiple commands as a single atomic Undo/Redo step (e.g. Alt+Drag duplicate, multi-delete, multi-recolor) */
  runAtomicAction: <T>(
    fn: () => Promise<T> | T,
    options?: DispatchOptions
  ) => Promise<T>;
  undo: () => void;
  redo: () => void;
  setMode: (mode: StudioMode) => void;
  setLeftTab: (tab: LeftPanelTab) => void;
  setSelectedLayerId: (layerId: string | null) => void;
  setSelectedLayerIds: (layerIds: string[]) => void;
  toggleLayerSelection: (layerId: string) => void;
  clearSelection: () => void;
  setIsolatedGroupId: (groupId: string | null) => void;
  toggleGroupCollapse: (groupId: string) => void;
  toggleLayerLock: (layerId: string) => void;
  setActiveTool: (tool: StudioTool) => void;
  setViewport: (patch: Partial<{ zoom: number; panX: number; panY: number }>) => void;
  resetViewport: () => void;
  setPlaygroundOpen: (open: boolean) => void;
  setExportOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  openContextMenu: (x: number, y: number, layerId: string) => void;
  closeContextMenu: () => void;
  setPlayback: (patch: Partial<PlaybackState>) => void;
  setLayerBBoxes: (boxes: Record<string, CachedLayerBox>) => void;
  toggleBridgeConnection: () => void;

  // Background IndexedDB cache helpers
  refreshLibrary: () => Promise<void>;
  importSvgFileToLibrary: (name: string, rawSvg: string, source?: 'user' | 'ai') => Promise<LibraryAsset>;
  deleteLibraryAsset: (id: string) => Promise<void>;
  exportBackupJson: () => Promise<string>;
  importBackupJson: (json: string) => Promise<{ projectsImported: number; assetsImported: number }>;
  resetToDefaultComposition: () => void;

  getActiveRenderAdapter: () => StudioRenderAdapter;
}

// Live SVG DOM ref registered by CanvasStage for real getBBox() measurements
let liveSvgElementRef: SVGSVGElement | null = null;

export function registerLiveCanvasSvg(el: SVGSVGElement | null): void {
  liveSvgElementRef = el;
}

export function getLiveCanvasSvg(): SVGSVGElement | null {
  return liveSvgElementRef;
}

/**
 * Measures the exact live SVG-space bounding box of a managed layer group <g id="...">
 * accounting for its current SVG CTM transform (used by Align tools & overlays).
 */
export function measureLiveLayerBox(layerId: string): CachedLayerBox | null {
  if (!liveSvgElementRef) return null;
  const gEl = liveSvgElementRef.querySelector<SVGGElement>(`g[id="${CSS.escape(layerId)}"]`);
  if (!gEl) return null;
  try {
    const raw = gEl.getBBox();
    if (raw.width === 0 && raw.height === 0) return null;
    const rootCtm = liveSvgElementRef.getCTM();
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
}

/**
 * Computes a layer's exact untransformed local center and current world visual center
 * so center-preserving flips never shift the layer's visual position.
 */
export function getLayerVisualCenter(
  layerId: string,
  transform: LayerTransform
): { x: number; y: number; localCenterX: number; localCenterY: number } | undefined {
  if (!liveSvgElementRef) return undefined;
  const gEl = liveSvgElementRef.querySelector<SVGGElement>(`g[id="${CSS.escape(layerId)}"]`);
  if (!gEl) return undefined;

  try {
    const raw = gEl.getBBox();
    if (raw.width === 0 && raw.height === 0) return undefined;
    const localCenterX = raw.x + raw.width / 2;
    const localCenterY = raw.y + raw.height / 2;
    const lx = (localCenterX - transform.originX) * transform.scaleX;
    const ly = (localCenterY - transform.originY) * transform.scaleY;
    const rad = (transform.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const worldX = transform.originX + transform.x + (lx * cos - ly * sin);
    const worldY = transform.originY + transform.y + (lx * sin + ly * cos);
    return { x: worldX, y: worldY, localCenterX, localCenterY };
  } catch {
    return undefined;
  }
}

export function measureLiveLayerBoundingBoxes(doc: StudioDocument): LayerBoundingBox[] {
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
  if (!liveSvgElementRef) {
    return layers.map((l) => ({
      layerId: l.id,
      name: l.name,
      x: 0,
      y: 0,
      width: doc.artboard.width,
      height: doc.artboard.height,
      outOfBounds: false,
    }));
  }

  const results: LayerBoundingBox[] = [];
  const margin = Math.max(doc.artboard.width, doc.artboard.height) * 0.02;

  for (const layer of layers) {
    const gEl = liveSvgElementRef.querySelector<SVGGElement>(
      `g[id="${CSS.escape(layer.id)}"]`
    );
    if (!gEl || !layer.visible) {
      results.push({
        layerId: layer.id,
        name: layer.name,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        outOfBounds: false,
      });
      continue;
    }

    try {
      const rawBox = gEl.getBBox();
      const rootCtm = liveSvgElementRef.getCTM();
      const elCtm = gEl.getCTM();
      let x = rawBox.x;
      let y = rawBox.y;
      let width = rawBox.width;
      let height = rawBox.height;

      if (rootCtm && elCtm) {
        const rel = rootCtm.inverse().multiply(elCtm);
        const corners = [
          new DOMPoint(rawBox.x, rawBox.y).matrixTransform(rel),
          new DOMPoint(rawBox.x + rawBox.width, rawBox.y).matrixTransform(rel),
          new DOMPoint(rawBox.x, rawBox.y + rawBox.height).matrixTransform(rel),
          new DOMPoint(rawBox.x + rawBox.width, rawBox.y + rawBox.height).matrixTransform(rel),
        ];
        const minX = Math.min(...corners.map((c) => c.x));
        const maxX = Math.max(...corners.map((c) => c.x));
        const minY = Math.min(...corners.map((c) => c.y));
        const maxY = Math.max(...corners.map((c) => c.y));
        x = Math.round(minX);
        y = Math.round(minY);
        width = Math.round(maxX - minX);
        height = Math.round(maxY - minY);
      }

      const outOfBounds =
        width > 0 &&
        height > 0 &&
        (x < -margin ||
          y < -margin ||
          x + width > doc.artboard.width + margin ||
          y + height > doc.artboard.height + margin);

      results.push({
        layerId: layer.id,
        name: layer.name,
        x,
        y,
        width,
        height,
        outOfBounds,
      });
    } catch {
      results.push({
        layerId: layer.id,
        name: layer.name,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        outOfBounds: false,
      });
    }
  }

  return results;
}

const initialDocument = createDefaultStudioDocument();
const initialLayers = extractLayers(
  initialDocument.svgString,
  initialDocument.motions,
  initialDocument.lockedLayers
);
const initialAudit = runStockAudit(initialDocument.svgString, initialDocument.artboard);

const nativeRenderAdapter = new NativeDesktopRenderAdapter(
  defaultBridgeAdapter,
  defaultBrowserRenderAdapter
);

const MAX_HISTORY = 150;
const COALESCE_WINDOW_MS = 750;

// History transaction & coalescing coordinator (pure module state — never leaks into React renders)
let historyBatchDepth = 0;
let activeCoalesceKey: string | undefined;
let lastCoalescedHistory: { key: string; timestamp: number } | null = null;

function isDocumentMeaningfullyChanged(a: StudioDocument, b: StudioDocument): boolean {
  if (a.svgString !== b.svgString) return true;
  if (a.name !== b.name) return true;
  if (
    a.artboard.preset !== b.artboard.preset ||
    a.artboard.width !== b.artboard.width ||
    a.artboard.height !== b.artboard.height ||
    a.artboard.backgroundMode !== b.artboard.backgroundMode ||
    a.artboard.backgroundColor !== b.artboard.backgroundColor
  ) {
    return true;
  }
  if (JSON.stringify(a.motions) !== JSON.stringify(b.motions)) return true;
  if (JSON.stringify(a.lockedLayers) !== JSON.stringify(b.lockedLayers)) return true;
  if (JSON.stringify(a.backdropGenerator ?? null) !== JSON.stringify(b.backdropGenerator ?? null)) {
    return true;
  }
  return false;
}

function makeHistorySnapshot(state: {
  document: StudioDocument;
  selectedLayerIds: string[];
  mode: StudioMode;
}): HistoryEntry {
  return {
    document: state.document,
    selectedLayerIds: [...state.selectedLayerIds],
    mode: state.mode,
  };
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersistDocument(doc: StudioDocument): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void defaultStorageAdapter.saveProject(doc);
  }, 400);
}

let commandBusSingleton: StudioCommandBus | null = null;

function getCommandBus(): StudioCommandBus {
  if (commandBusSingleton) return commandBusSingleton;
  commandBusSingleton = new StudioCommandBus({
    getDocument: () => useStudioStore.getState().document,
    getMode: () => useStudioStore.getState().mode,
    commitDocument: (nextDoc, recordHistory) => {
      useStudioStore.setState((state) => {
        const changed = isDocumentMeaningfullyChanged(state.document, nextDoc);
        const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        const validIds = state.selectedLayerIds.filter((id) =>
          layers.some((l) => l.id === id)
        );
        const isolatedStillValid =
          state.isolatedGroupId !== null &&
          layers.some(
            (l) => l.id === state.isolatedGroupId && l.isGroup && l.childIds.length > 0
          );

        let historyPast = state.historyPast;
        let historyFuture = state.historyFuture;

        // Only record history when document actually changed and we are not inside an atomic batch
        if (recordHistory && changed && historyBatchDepth === 0) {
          const now = Date.now();
          const shouldCoalesce =
            Boolean(activeCoalesceKey) &&
            lastCoalescedHistory !== null &&
            lastCoalescedHistory.key === activeCoalesceKey &&
            now - lastCoalescedHistory.timestamp <= COALESCE_WINDOW_MS &&
            state.historyPast.length > 0;

          if (shouldCoalesce) {
            // Keep original pre-drag snapshot in historyPast, just refresh timestamp & clear redo stack
            lastCoalescedHistory = { key: activeCoalesceKey!, timestamp: now };
            historyFuture = [];
          } else {
            historyPast = [
              ...state.historyPast.slice(-(MAX_HISTORY - 1)),
              makeHistorySnapshot(state),
            ];
            historyFuture = [];
            lastCoalescedHistory = activeCoalesceKey
              ? { key: activeCoalesceKey, timestamp: now }
              : null;
          }
        }

        if (changed) {
          schedulePersistDocument(nextDoc);
        }

        return {
          document: nextDoc,
          layers,
          historyPast,
          historyFuture,
          selectedLayerIds: validIds,
          selectedLayerId: validIds[validIds.length - 1] ?? null,
          isolatedGroupId: isolatedStillValid ? state.isolatedGroupId : null,
        };
      });
    },
    setSelectedLayerIds: (layerIds) => {
      const unique = Array.from(new Set(layerIds));
      useStudioStore.setState({
        selectedLayerIds: unique,
        selectedLayerId: unique[unique.length - 1] ?? null,
      });
    },
    refreshLibrary: async () => {
      await useStudioStore.getState().refreshLibrary();
    },
    setAuditReport: (report) => {
      useStudioStore.setState({ auditReport: report });
    },
    storage: defaultStorageAdapter,
    gallery: defaultOnlineGalleryAdapter,
    scene: {
      measureBoundingBoxes: () =>
        measureLiveLayerBoundingBoxes(useStudioStore.getState().document),
      captureSnapshotBase64: (doc, crop) =>
        defaultBrowserRenderAdapter.renderSnapshotBase64(doc, 1280, crop),
    },
  });
  return commandBusSingleton;
}

export const useStudioStore = create<StudioStoreState>((set, get) => ({
  document: initialDocument,
  layers: initialLayers,
  auditReport: initialAudit,
  historyPast: [],
  historyFuture: [],

  mode: 'vector',
  leftTab: 'layers',
  selectedLayerIds: ['Layer_Focal_Core'],
  selectedLayerId: 'Layer_Focal_Core',
  isolatedGroupId: null,
  collapsedGroups: {},
  activeTool: 'select',
  zoom: 1,
  panX: 0,
  panY: 0,
  playgroundOpen: false,
  exportOpen: false,
  shortcutsOpen: false,
  contextMenu: null,

  layerBBoxes: {},

  libraryAssets: [],
  libraryLoaded: false,

  playback: {
    isPlaying: false,
    currentTime: 0,
    duration: 5,
    fps: 60,
    seamlessLoop: true,
  },

  bridgeStatus: 'disconnected',
  bridgeDetail: 'Browser-only mode',

  commandLog: [],

  initialize: async () => {
    defaultBridgeAdapter.setCommandHandler((rawCmd) =>
      get().dispatchCommand(rawCmd, 'bridge')
    );
    defaultBridgeAdapter.subscribe((status, detail) => {
      set({
        bridgeStatus: status,
        bridgeDetail: detail ?? (status === 'disconnected' ? 'Browser-only mode' : ''),
      });
    });
    defaultBridgeAdapter.startAutoConnect();

    try {
      const [projects, assets] = await Promise.all([
        defaultStorageAdapter.listProjects(),
        defaultStorageAdapter.listAssets(),
      ]);

      if (projects.length > 0) {
        const latest = projects[0];
        const layers = extractLayers(latest.svgString, latest.motions, latest.lockedLayers);
        const audit = runStockAudit(latest.svgString, latest.artboard);
        const firstSelectable =
          [...layers].reverse().find((l) => !l.locked)?.id ?? layers[layers.length - 1]?.id ?? null;
        const initialMode: StudioMode =
          ARTBOARD_PRESETS[latest.artboard.preset]?.category === 'video' ? 'motion' : 'vector';

        lastCoalescedHistory = null;
        set({
          mode: initialMode,
          document: latest,
          layers,
          auditReport: audit,
          historyPast: [],
          historyFuture: [],
          selectedLayerIds: firstSelectable ? [firstSelectable] : [],
          selectedLayerId: firstSelectable,
          libraryAssets: assets,
          libraryLoaded: true,
        });
      } else {
        await defaultStorageAdapter.saveProject(initialDocument);
        set({
          libraryAssets: assets,
          libraryLoaded: true,
        });
      }
    } catch {
      set({ libraryLoaded: true });
    }
  },

  dispatchCommand: async (command, source = 'ui', options) => {
    const bus = getCommandBus();
    const prevKey = activeCoalesceKey;
    activeCoalesceKey = options?.coalesceKey;
    let result: CommandExecutionResult;
    try {
      result = await bus.execute(command);
    } finally {
      activeCoalesceKey = prevKey;
    }

    const entry: CommandLogEntry = {
      id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      source,
      commandType: result.commandType,
      ok: result.ok,
      summary: result.ok
        ? `Executed ${result.commandType}`
        : result.error || `Failed ${result.commandType}`,
      durationMs: result.durationMs,
    };

    set((state) => ({
      commandLog: [entry, ...state.commandLog].slice(0, 40),
    }));

    return result;
  },

  runAtomicAction: async (fn, options) => {
    const isOuter = historyBatchDepth === 0;
    const beforeSnapshot = isOuter ? makeHistorySnapshot(get()) : null;
    historyBatchDepth++;
    try {
      return await fn();
    } finally {
      historyBatchDepth = Math.max(0, historyBatchDepth - 1);
      if (isOuter && beforeSnapshot) {
        const afterState = get();
        if (isDocumentMeaningfullyChanged(beforeSnapshot.document, afterState.document)) {
          const now = Date.now();
          const key = options?.coalesceKey;
          const shouldCoalesce =
            Boolean(key) &&
            lastCoalescedHistory !== null &&
            lastCoalescedHistory.key === key &&
            now - lastCoalescedHistory.timestamp <= COALESCE_WINDOW_MS &&
            afterState.historyPast.length > 0;

          if (shouldCoalesce) {
            lastCoalescedHistory = { key: key!, timestamp: now };
            set({ historyFuture: [] });
          } else {
            lastCoalescedHistory = key ? { key, timestamp: now } : null;
            set((state) => ({
              historyPast: [...state.historyPast.slice(-(MAX_HISTORY - 1)), beforeSnapshot],
              historyFuture: [],
            }));
          }
        }
      }
    }
  },

  undo: () => {
    // Cancel any open coalesce chain immediately so the next edit always starts fresh
    lastCoalescedHistory = null;
    set((state) => {
      if (state.historyPast.length === 0) return state;
      const previous = state.historyPast[state.historyPast.length - 1];
      const nextPast = state.historyPast.slice(0, -1);
      const prevDoc = previous.document;
      const layers = extractLayers(prevDoc.svgString, prevDoc.motions, prevDoc.lockedLayers);
      const auditReport = runStockAudit(prevDoc.svgString, prevDoc.artboard);
      const validIds = previous.selectedLayerIds.filter((id) => layers.some((l) => l.id === id));
      const artboardResized =
        prevDoc.artboard.width !== state.document.artboard.width ||
        prevDoc.artboard.height !== state.document.artboard.height;
      schedulePersistDocument(prevDoc);

      return {
        mode: previous.mode,
        document: prevDoc,
        layers,
        auditReport,
        selectedLayerIds: validIds,
        selectedLayerId: validIds[validIds.length - 1] ?? null,
        isolatedGroupId: null,
        historyPast: nextPast,
        historyFuture: [makeHistorySnapshot(state), ...state.historyFuture].slice(0, MAX_HISTORY),
        contextMenu: null,
        ...(artboardResized ? { zoom: 1, panX: 0, panY: 0 } : {}),
        playback:
          previous.mode === 'vector'
            ? { ...state.playback, isPlaying: false, currentTime: 0 }
            : state.playback,
      };
    });
  },

  redo: () => {
    lastCoalescedHistory = null;
    set((state) => {
      if (state.historyFuture.length === 0) return state;
      const next = state.historyFuture[0];
      const remainingFuture = state.historyFuture.slice(1);
      const nextDoc = next.document;
      const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
      const auditReport = runStockAudit(nextDoc.svgString, nextDoc.artboard);
      const validIds = next.selectedLayerIds.filter((id) => layers.some((l) => l.id === id));
      const artboardResized =
        nextDoc.artboard.width !== state.document.artboard.width ||
        nextDoc.artboard.height !== state.document.artboard.height;
      schedulePersistDocument(nextDoc);

      return {
        mode: next.mode,
        document: nextDoc,
        layers,
        auditReport,
        selectedLayerIds: validIds,
        selectedLayerId: validIds[validIds.length - 1] ?? null,
        isolatedGroupId: null,
        historyPast: [...state.historyPast, makeHistorySnapshot(state)].slice(-MAX_HISTORY),
        historyFuture: remainingFuture,
        contextMenu: null,
        ...(artboardResized ? { zoom: 1, panX: 0, panY: 0 } : {}),
        playback:
          next.mode === 'vector'
            ? { ...state.playback, isPlaying: false, currentTime: 0 }
            : state.playback,
      };
    });
  },

  setMode: (mode) => {
    lastCoalescedHistory = null;
    set((state) => {
      if (state.mode === mode) return state;
      let nextDoc = state.document;
      let nextLayers = state.layers;
      let nextAudit = state.auditReport;
      let shouldResetViewport = false;

      const curPreset = ARTBOARD_PRESETS[state.document.artboard.preset];
      let targetPresetId: ArtboardPresetId = state.document.artboard.preset;

      // Strictly separate Vector presets (stock) from Motion presets (video)
      if (mode === 'vector' && curPreset?.category === 'video') {
        targetPresetId =
          curPreset.id === '4k-vertical' || curPreset.id === '1080p-vertical'
            ? '9:16-4k'
            : '16:9-4k';
      } else if (mode === 'motion' && curPreset?.category === 'stock') {
        targetPresetId = curPreset.id === '9:16-4k' ? '4k-vertical' : '4k-uhd';
      }

      const nextBgMode =
        mode === 'vector' &&
        (state.document.artboard.backgroundMode === 'black' ||
          state.document.artboard.backgroundMode === 'chroma-green')
          ? 'solid'
          : state.document.artboard.backgroundMode;

      const presetChanged = targetPresetId !== state.document.artboard.preset;

      if (presetChanged || nextBgMode !== state.document.artboard.backgroundMode) {
        const targetPreset = ARTBOARD_PRESETS[targetPresetId];
        let nextSvg = state.document.svgString;

        if (presetChanged) {
          shouldResetViewport = true;
          nextSvg = resizeArtboardSvg(nextSvg, targetPreset.width, targetPreset.height);

          // Regenerate active procedural backdrop at exact new dimensions
          if (state.document.backdropGenerator) {
            const gen =
              PROCEDURAL_GENERATORS[state.document.backdropGenerator.generatorId as GeneratorId];
            const existingLayers = extractLayers(
              nextSvg,
              state.document.motions,
              state.document.lockedLayers
            );
            const hasBg = existingLayers.some((l) => l.id.startsWith('BG_'));
            if (gen && hasBg) {
              const output = gen.generate(targetPreset.width, targetPreset.height, {
                generatorId: state.document.backdropGenerator.generatorId,
                seed: state.document.backdropGenerator.seed,
                density: state.document.backdropGenerator.density,
                angle: state.document.backdropGenerator.angle,
                palette: { id: 'custom', name: 'Custom', ...state.document.backdropGenerator.palette },
              });
              for (const l of existingLayers) {
                if (l.id.startsWith('BG_') && l.id !== output.layerId) {
                  nextSvg = deleteLayerSvg(nextSvg, l.id);
                }
              }
              nextSvg = upsertLayerSvg(nextSvg, {
                id: output.layerId,
                name: output.layerName,
                innerSvg: output.innerSvg,
                defsSvg: output.defsSvg,
                insertIndex: 0,
              }).svgString;
            }
          }
        }

        nextDoc = {
          ...state.document,
          artboard: {
            ...state.document.artboard,
            preset: targetPresetId,
            width: targetPreset.width,
            height: targetPreset.height,
            backgroundMode: nextBgMode,
          },
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        nextLayers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        nextAudit = runStockAudit(nextDoc.svgString, nextDoc.artboard);
        schedulePersistDocument(nextDoc);
      }

      return {
        mode,
        document: nextDoc,
        layers: nextLayers,
        auditReport: nextAudit,
        ...(shouldResetViewport ? { zoom: 1, panX: 0, panY: 0 } : {}),
        playback:
          mode === 'vector'
            ? { ...state.playback, isPlaying: false, currentTime: 0 }
            : state.playback,
      };
    });
  },

  setLeftTab: (leftTab) => set({ leftTab }),

  setSelectedLayerId: (layerId) =>
    set({
      selectedLayerIds: layerId ? [layerId] : [],
      selectedLayerId: layerId,
    }),

  setSelectedLayerIds: (layerIds) => {
    const unique = Array.from(new Set(layerIds));
    set({
      selectedLayerIds: unique,
      selectedLayerId: unique[unique.length - 1] ?? null,
    });
  },

  toggleLayerSelection: (layerId) =>
    set((state) => {
      const exists = state.selectedLayerIds.includes(layerId);
      const next = exists
        ? state.selectedLayerIds.filter((id) => id !== layerId)
        : [...state.selectedLayerIds, layerId];
      return {
        selectedLayerIds: next,
        selectedLayerId: next[next.length - 1] ?? null,
      };
    }),

  clearSelection: () => set({ selectedLayerIds: [], selectedLayerId: null }),

  setIsolatedGroupId: (isolatedGroupId) => set({ isolatedGroupId }),

  toggleGroupCollapse: (groupId) =>
    set((state) => ({
      collapsedGroups: {
        ...state.collapsedGroups,
        [groupId]: !state.collapsedGroups[groupId],
      },
    })),

  toggleLayerLock: (layerId) => {
    lastCoalescedHistory = null;
    set((state) => {
      const nextLocked = {
        ...state.document.lockedLayers,
        [layerId]: !state.document.lockedLayers[layerId],
      };
      const nextDoc: StudioDocument = {
        ...state.document,
        lockedLayers: nextLocked,
        updatedAt: Date.now(),
      };
      const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
      schedulePersistDocument(nextDoc);
      const recordNow = historyBatchDepth === 0;
      return {
        document: nextDoc,
        layers,
        historyPast: recordNow
          ? [...state.historyPast.slice(-(MAX_HISTORY - 1)), makeHistorySnapshot(state)]
          : state.historyPast,
        historyFuture: recordNow ? [] : state.historyFuture,
      };
    });
  },

  setActiveTool: (activeTool) => set({ activeTool }),

  setViewport: (patch) =>
    set((state) => ({
      zoom: patch.zoom !== undefined ? Math.max(0.15, Math.min(6, patch.zoom)) : state.zoom,
      panX: patch.panX !== undefined ? patch.panX : state.panX,
      panY: patch.panY !== undefined ? patch.panY : state.panY,
    })),

  resetViewport: () => set({ zoom: 1, panX: 0, panY: 0 }),

  setPlaygroundOpen: (playgroundOpen) => set({ playgroundOpen }),

  setExportOpen: (exportOpen) => set({ exportOpen }),

  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),

  openContextMenu: (x, y, layerId) => set({ contextMenu: { x, y, layerId } }),

  closeContextMenu: () => set({ contextMenu: null }),

  setPlayback: (patch) =>
    set((state) => ({
      playback: { ...state.playback, ...patch },
    })),

  setLayerBBoxes: (layerBBoxes) => set({ layerBBoxes }),

  toggleBridgeConnection: () => {
    const status = defaultBridgeAdapter.getStatus();
    if (status === 'connected' || status === 'connecting') {
      defaultBridgeAdapter.disconnect();
    } else {
      defaultBridgeAdapter.connect();
    }
  },

  refreshLibrary: async () => {
    const assets = await defaultStorageAdapter.listAssets();
    set({ libraryAssets: assets, libraryLoaded: true });
  },

  importSvgFileToLibrary: async (name, rawSvg, source = 'user') => {
    const cleanSvg = sanitizeSvgMarkup(rawSvg);
    const asset: LibraryAsset = {
      id: `asset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: name.replace(/\.svg$/i, '').trim() || 'Imported Vector',
      svg: cleanSvg,
      width: 256,
      height: 256,
      source,
      tags: ['imported', 'svg'],
      createdAt: Date.now(),
    };
    await defaultStorageAdapter.saveAsset(asset);
    await get().refreshLibrary();
    return asset;
  },

  deleteLibraryAsset: async (id) => {
    await defaultStorageAdapter.deleteAsset(id);
    await get().refreshLibrary();
  },

  exportBackupJson: () => defaultStorageAdapter.exportBackupJson(),

  importBackupJson: async (json) => {
    const res = await defaultStorageAdapter.importBackupJson(json);
    await get().refreshLibrary();
    const projects = await defaultStorageAdapter.listProjects();
    if (projects.length > 0) {
      const latest = projects[0];
      const layers = extractLayers(latest.svgString, latest.motions, latest.lockedLayers);
      const auditReport = runStockAudit(latest.svgString, latest.artboard);
      lastCoalescedHistory = null;
      set({ document: latest, layers, auditReport, historyPast: [], historyFuture: [] });
    }
    return res;
  },

  resetToDefaultComposition: () => {
    lastCoalescedHistory = null;
    const fresh = createDefaultStudioDocument();
    const layers = extractLayers(fresh.svgString, fresh.motions, fresh.lockedLayers);
    const auditReport = runStockAudit(fresh.svgString, fresh.artboard);
    schedulePersistDocument(fresh);
    set((state) => ({
      mode: 'vector',
      document: fresh,
      layers,
      auditReport,
      historyPast: [...state.historyPast.slice(-(MAX_HISTORY - 1)), makeHistorySnapshot(state)],
      historyFuture: [],
      selectedLayerIds: ['Layer_Focal_Core'],
      selectedLayerId: 'Layer_Focal_Core',
      isolatedGroupId: null,
      activeTool: 'select',
      zoom: 1,
      panX: 0,
      panY: 0,
      contextMenu: null,
      playback: { ...state.playback, isPlaying: false, currentTime: 0 },
    }));
  },

  getActiveRenderAdapter: () =>
    defaultBridgeAdapter.isConnected() ? nativeRenderAdapter : defaultBrowserRenderAdapter,
}));
