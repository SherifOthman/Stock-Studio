import { create } from 'zustand';
import { defaultBridgeAdapter } from '../adapters/bridgeAdapter';
import {
  defaultBrowserRenderAdapter,
  StudioRenderAdapter,
} from '../adapters/renderAdapter';
import { defaultStorageAdapter } from '../adapters/storageAdapter';
import { isStudioAlertsEnabled, notifyStudioEvent } from '../utils/studioNotifications';
import { useWorkspaceStore } from '../video/useWorkspaceStore';
import { runSeamAudit } from '../core/audit/seamAudit';
import {
  computeSpatialDiagnostics,
  isPatternSvgDocument,
  runStockAudit,
} from '../core/audit/stockAudit';
import { ENABLE_MOTION_STUDIO } from '../core/config/features';
import { StudioCommand, StudioCommandBus } from '../core/commands/commandBus';
import {
  createBlankStudioSvg,
  createDefaultStudioDocument,
  deleteLayerSvg,
  ensureValidStudioSvg,
  extractDefsMarkup,
  extractLayers,
  getLayerSvgDetails,
  getViewBoxDimensions,
  parseSvgRoot,
  pasteLayerMarkupSvg,
  resizeArtboardSvg,
  sanitizeSvgMarkup,
  upsertLayerSvg,
} from '../core/document/svgEngine';
import { parseSvgTransformAttrToMatrix } from '../core/document/transformMatrix';
import { GeneratorId, PROCEDURAL_GENERATORS } from '../core/generators/proceduralRegistry';
import { projectGallery } from '../core/storage/projectGallery';
import {
  AiTabActivityEvent,
  ARTBOARD_PRESETS,
  ArtboardPresetId,
  AuditReport,
  BridgeConnectionStatus,
  BridgeHealthStatus,
  ClipboardLayerItem,
  CommandExecutionResult,
  CommandLogEntry,
  DocumentTabSummary,
  InspectionBannerState,
  LayerBoundingBox,
  LayerTransform,
  LibraryAsset,
  PlaybackState,
  SeamAuditReport,
  StudioDocument,
  StudioMode,
  StudioTool,
  TabStatus,
  VectorLayerMeta,
} from '../core/types';
import { isDocumentEmpty } from '../lib/utils';

export type LeftPanelTab = 'layers' | 'kit' | 'backdrops';
export type RightDockTab = 'layers' | 'properties' | 'activity' | 'audit';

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

export interface DocumentTabState {
  id: string;
  document: StudioDocument;
  selectedLayerIds: string[];
  isolatedGroupId: string | null;
  isolatedLayerIds: string[];
  collapsedGroups: Record<string, boolean>;
  historyPast: HistoryEntry[];
  historyFuture: HistoryEntry[];
  mode: StudioMode;
  zoom: number;
  panX: number;
  panY: number;
  exportedSinceLastEdit: boolean;
  status: TabStatus;
}

export interface DispatchOptions {
  /** Coalesce rapid continuous edits (e.g. sliders, color drags, arrow nudges) into one Illustrator Undo step */
  coalesceKey?: string;
}

interface StudioStoreState {
  // Multi-document workspace tabs (uiSelectedTabId === activeTabId, strictly decoupled from aiActiveTabId)
  tabs: DocumentTabState[];
  activeTabId: string;
  /** Live viewport sync toggle: when true, UI switches to aiActiveTabId on AI tab activity */
  followAiLive: boolean;
  /** Tab currently being modified by the MCP server (decoupled from activeTabId) */
  aiActiveTabId: string | null;
  /** Latest real-time tab activity event received from MCP server */
  aiLastActivity: AiTabActivityEvent | null;
  /** Non-active tabs that recently received AI/MCP writes (cleared when user clicks the tab) */
  backgroundActivityTabIds: Record<string, number>;

  // Cross-tab layer clipboard
  clipboardLayers: ClipboardLayerItem[];
  clipboardSourceTabId: string | null;

  // Non-intrusive studio toast notification & AI visual inspection banner
  toastNotice: string | null;
  inspectionBanner: InspectionBannerState | null;

  // Core active document & derived 1-to-1 live layers
  document: StudioDocument;
  layers: VectorLayerMeta[];
  auditReport: AuditReport;
  seamAuditReport: SeamAuditReport;

  // Undo / Redo history (Adobe Illustrator-style snapshots with exact selection & mode)
  historyPast: HistoryEntry[];
  historyFuture: HistoryEntry[];

  // UI & Workspace State
  mode: StudioMode;
  leftTab: LeftPanelTab;
  rightDockTab: RightDockTab;
  showLeftRail: boolean;
  showRightDock: boolean;
  showGrid: boolean;
  snapToGrid: boolean;
  gridSize: number;
  selectedLayerIds: string[];
  /** Primary active selection (last item in selectedLayerIds) */
  selectedLayerId: string | null;
  /** Illustrator-style double-click group isolation mode */
  isolatedGroupId: string | null;
  /** Non-destructive Multi-Solo isolation layer IDs */
  isolatedLayerIds: string[];
  /** Backdrop used during Solo isolation & Copy Isolated Shot ('#F1F5F9' | '#0F172A' | '#64748B' | 'checkerboard') */
  soloBackdrop: string;
  collapsedGroups: Record<string, boolean>;
  activeTool: StudioTool;
  zoom: number;
  panX: number;
  panY: number;
  playgroundOpen: boolean;
  rawSvgOpen: boolean;
  exportOpen: boolean;
  shortcutsOpen: boolean;
  galleryOpen: boolean;
  contextMenu: { x: number; y: number; layerId: string } | null;

  // Client-side progressive Live Draw reveal (non-blocking, zero MCP overhead)
  liveRevealEnabled: boolean;
  liveRevealDelayMs: number;
  hiddenRevealLayerIds: string[];

  // Live SVG bounding boxes (for tightly framed 28x28 layer thumbnails)
  layerBBoxes: Record<string, CachedLayerBox>;

  // Auto-saved Project Gallery & Asset Library (IndexedDB)
  galleryProjects: StudioDocument[];
  libraryAssets: LibraryAsset[];
  libraryLoaded: boolean;

  // Motion Playback
  playback: PlaybackState;

  // Local Companion Bridge (disabled by default)
  bridgeStatus: BridgeConnectionStatus;
  bridgeDetail: string;
  bridgeHealth: BridgeHealthStatus;
  activeMcpRequestCount: number;
  lastMcpEditAt: number | null;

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
  setRightDockTab: (tab: RightDockTab) => void;
  toggleAllPanels: () => void;
  toggleRightDock: () => void;
  setShowRightDock: (show: boolean) => void;
  toggleGrid: () => void;
  toggleSnapToGrid: () => void;
  setGridSize: (size: number) => void;
  setSelectedLayerId: (layerId: string | null) => void;
  setSelectedLayerIds: (layerIds: string[]) => void;
  toggleLayerSelection: (layerId: string) => void;
  clearSelection: () => void;
  setIsolatedGroupId: (groupId: string | null) => void;
  toggleSoloLayer: (layerId: string) => void;
  setIsolatedLayerIds: (layerIds: string[]) => void;
  setSoloBackdrop: (backdrop: string) => void;
  clearSoloLayers: () => void;
  copyIsolatedShot: (layerIds?: string[]) => Promise<boolean>;
  toggleGroupCollapse: (groupId: string) => void;
  toggleLayerLock: (layerId: string) => void;
  setActiveTool: (tool: StudioTool) => void;
  setViewport: (patch: Partial<{ zoom: number; panX: number; panY: number }>) => void;
  resetViewport: () => void;
  setPlaygroundOpen: (open: boolean) => void;
  setRawSvgOpen: (open: boolean) => void;
  setExportOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  setGalleryOpen: (open: boolean) => void;
  setLiveRevealEnabled: (enabled: boolean) => void;
  setLiveRevealDelayMs: (delayMs: number) => void;
  flushLiveReveal: () => void;
  clearCommandLog: () => void;
  openContextMenu: (x: number, y: number, layerId: string) => void;
  closeContextMenu: () => void;
  setPlayback: (patch: Partial<PlaybackState>) => void;
  setLayerBBoxes: (boxes: Record<string, CachedLayerBox>) => void;
  refreshLiveAudit: () => void;
  showToast: (message: string) => void;
  dismissInspectionBanner: () => void;
  openInspectionFolder: () => Promise<void>;
  toggleBridgeConnection: () => void;

  // Multi-Document Tabs & Cross-Tab Clipboard
  setFollowAiLive: (enabled: boolean) => void;
  recordAiTabActivity: (event: AiTabActivityEvent) => void;
  jumpToAiActiveTab: () => void;
  createDocumentTab: (options?: {
    name?: string;
    preset?: ArtboardPresetId;
    width?: number;
    height?: number;
    backgroundColor?: string;
    isPattern?: boolean;
    activateInUi?: boolean;
  }) => DocumentTabSummary;
  switchDocumentTab: (
    tabId: string,
    options?: { activateInUi?: boolean; userInitiated?: boolean }
  ) => DocumentTabSummary;
  renameDocumentTab: (tabId: string, newName: string) => void;
  markTabExported: (tabId?: string) => void;
  setDocumentTabStatus: (params: {
    tabId?: string;
    tabIds?: string[];
    status: TabStatus;
  }) => { updatedTabIds: string[]; status: TabStatus; tabs: DocumentTabSummary[] };
  moveDocumentTab: (tabId: string, toIndex: number) => DocumentTabSummary[];
  reorderDocumentTabs: (options: {
    tabIds?: string[];
    moveToFront?: string[];
    moveToBack?: string[];
    tabId?: string;
    toIndex?: number;
    status?: TabStatus;
  }) => { count: number; activeTabId: string; tabs: DocumentTabSummary[] };
  closeDocumentTab: (tabId: string) => void;
  deleteDocumentTab: (tabId: string) => {
    deletedTabId: string;
    activeTabId: string;
    remainingCount: number;
    tabs: DocumentTabSummary[];
  };
  listDocumentTabs: () => DocumentTabSummary[];
  importSvgAsNewTab: (filename: string, rawSvg: string) => void;
  copySelectedLayers: () => number;
  pasteClipboardLayers: () => Promise<string[]>;

  // Auto-saved Project Gallery & Asset Library helpers
  refreshGallery: () => Promise<void>;
  openProjectInTab: (
    projectId: string,
    options?: { activateInUi?: boolean }
  ) => Promise<{ tab: DocumentTabSummary; wasAlreadyOpen: boolean } | null>;
  duplicateGalleryProject: (projectId: string) => Promise<StudioDocument | null>;
  deleteGalleryProject: (projectId: string) => Promise<void>;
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

const DRAWABLE_LEAF_SELECTOR = 'path,rect,circle,ellipse,polygon,polyline,line,text,image';

let offscreenMeasureHost: HTMLDivElement | null = null;
let lastBBoxCache: { key: string; boxes: LayerBoundingBox[] } | null = null;

function getOffscreenMeasureHost(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (offscreenMeasureHost && document.body.contains(offscreenMeasureHost)) {
    return offscreenMeasureHost;
  }
  const host = document.createElement('div');
  host.setAttribute('data-vm-measure-host', 'true');
  host.style.cssText =
    'position:fixed;left:-99999px;top:-99999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;';
  document.body.appendChild(host);
  offscreenMeasureHost = host;
  return host;
}

function mountOffscreenSvgForDoc(doc: StudioDocument): SVGSVGElement | null {
  const host = getOffscreenMeasureHost();
  if (!host) return null;

  const { svg } = parseSvgRoot(doc.svgString);
  const imported = document.importNode(svg, true) as unknown as SVGSVGElement;
  imported.setAttribute('width', String(doc.artboard.width));
  imported.setAttribute('height', String(doc.artboard.height));
  imported.setAttribute('viewBox', `0 0 ${doc.artboard.width} ${doc.artboard.height}`);
  imported.style.width = `${doc.artboard.width}px`;
  imported.style.height = `${doc.artboard.height}px`;
  host.textContent = '';
  host.appendChild(imported);
  return imported;
}

function isHiddenInSubtree(el: Element, stopAt: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.getAttribute('display') === 'none' || cur.getAttribute('visibility') === 'hidden') {
      return true;
    }
    if (cur === stopAt) break;
    cur = cur.parentElement;
  }
  return false;
}

function computeAccumulatedAttrMatrix(el: Element, rootSvg: Element): DOMMatrix {
  const chain: Element[] = [];
  let cur: Element | null = el;
  while (cur && cur !== rootSvg) {
    chain.unshift(cur);
    cur = cur.parentElement;
  }
  let mat = new DOMMatrix();
  for (const node of chain) {
    const t = node.getAttribute('transform');
    if (t) {
      mat = mat.multiply(parseSvgTransformAttrToMatrix(t));
    }
  }
  return mat;
}

function computeGroupWorldBBox(
  rootSvg: SVGSVGElement,
  gEl: SVGGElement
): { x: number; y: number; width: number; height: number } | null {
  if (isHiddenInSubtree(gEl, rootSvg)) return null;

  const rootCtm = typeof rootSvg.getCTM === 'function' ? rootSvg.getCTM() : null;
  let invRootCtm: DOMMatrix | null = null;
  if (rootCtm) {
    const det = rootCtm.a * rootCtm.d - rootCtm.b * rootCtm.c;
    if (Math.abs(det) > 1e-8) {
      invRootCtm = rootCtm.inverse();
    }
  }

  const leaves = Array.from(gEl.querySelectorAll(DRAWABLE_LEAF_SELECTOR));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const leaf of leaves) {
    if (leaf.closest('defs') || isHiddenInSubtree(leaf, gEl)) continue;
    try {
      const gfx = leaf as SVGGraphicsElement;
      if (typeof gfx.getBBox !== 'function') continue;
      const raw = gfx.getBBox();
      if (
        !Number.isFinite(raw.x) ||
        !Number.isFinite(raw.y) ||
        !Number.isFinite(raw.width) ||
        !Number.isFinite(raw.height)
      ) {
        continue;
      }
      if (raw.width === 0 && raw.height === 0) continue;

      const leafCtm = typeof gfx.getCTM === 'function' ? gfx.getCTM() : null;
      const rel =
        invRootCtm && leafCtm
          ? invRootCtm.multiply(leafCtm)
          : computeAccumulatedAttrMatrix(leaf, rootSvg);

      const corners = [
        new DOMPoint(raw.x, raw.y).matrixTransform(rel),
        new DOMPoint(raw.x + raw.width, raw.y).matrixTransform(rel),
        new DOMPoint(raw.x, raw.y + raw.height).matrixTransform(rel),
        new DOMPoint(raw.x + raw.width, raw.y + raw.height).matrixTransform(rel),
      ];

      let lMinX = Infinity;
      let lMinY = Infinity;
      let lMaxX = -Infinity;
      let lMaxY = -Infinity;
      for (const pt of corners) {
        if (pt.x < lMinX) lMinX = pt.x;
        if (pt.x > lMaxX) lMaxX = pt.x;
        if (pt.y < lMinY) lMinY = pt.y;
        if (pt.y > lMaxY) lMaxY = pt.y;
      }

      // Intersect leaf bounds with every active userSpaceOnUse <clipPath> on leaf or ancestors
      let curClipNode: Element | null = leaf;
      let clippedOut = false;
      while (curClipNode && curClipNode !== rootSvg) {
        const styleAttr = curClipNode.getAttribute('style') || '';
        const styleClipMatch = styleAttr.match(/(?:^|;)\s*clip-path\s*:\s*([^;]+)/i);
        const rawClipAttr = (styleClipMatch ? styleClipMatch[1] : curClipNode.getAttribute('clip-path') || '').trim();
        const urlMatch = rawClipAttr.match(/url\(\s*['"]?#([^)'"]+)['"]?\s*\)/i);
        if (urlMatch) {
          const clipId = urlMatch[1].trim();
          let clipEl: Element | null = null;
          for (const cp of Array.from(rootSvg.querySelectorAll('clipPath'))) {
            if ((cp.getAttribute('id') || '').trim() === clipId) {
              clipEl = cp;
              break;
            }
          }
          if (clipEl && (clipEl.getAttribute('clipPathUnits') || '').trim() !== 'objectBoundingBox') {
            const clipGfxLeaves = Array.from(clipEl.querySelectorAll(DRAWABLE_LEAF_SELECTOR));
            let cMinX = Infinity;
            let cMinY = Infinity;
            let cMaxX = -Infinity;
            let cMaxY = -Infinity;
            const nodeCtm =
              typeof (curClipNode as SVGGraphicsElement).getCTM === 'function'
                ? (curClipNode as SVGGraphicsElement).getCTM()
                : null;
            const nodeRel =
              invRootCtm && nodeCtm
                ? invRootCtm.multiply(nodeCtm)
                : computeAccumulatedAttrMatrix(curClipNode, rootSvg);
            for (const cLeaf of clipGfxLeaves) {
              try {
                const cRaw = (cLeaf as SVGGraphicsElement).getBBox();
                if (!Number.isFinite(cRaw.x) || !Number.isFinite(cRaw.y) || (cRaw.width === 0 && cRaw.height === 0)) {
                  continue;
                }
                const cPts = [
                  new DOMPoint(cRaw.x, cRaw.y).matrixTransform(nodeRel),
                  new DOMPoint(cRaw.x + cRaw.width, cRaw.y).matrixTransform(nodeRel),
                  new DOMPoint(cRaw.x, cRaw.y + cRaw.height).matrixTransform(nodeRel),
                  new DOMPoint(cRaw.x + cRaw.width, cRaw.y + cRaw.height).matrixTransform(nodeRel),
                ];
                for (const cpPt of cPts) {
                  if (cpPt.x < cMinX) cMinX = cpPt.x;
                  if (cpPt.x > cMaxX) cMaxX = cpPt.x;
                  if (cpPt.y < cMinY) cMinY = cpPt.y;
                  if (cpPt.y > cMaxY) cMaxY = cpPt.y;
                }
              } catch {
                // Skip non-measurable clipPath child
              }
            }
            if (Number.isFinite(cMinX) && Number.isFinite(cMinY)) {
              lMinX = Math.max(lMinX, cMinX);
              lMinY = Math.max(lMinY, cMinY);
              lMaxX = Math.min(lMaxX, cMaxX);
              lMaxY = Math.min(lMaxY, cMaxY);
              if (lMaxX <= lMinX || lMaxY <= lMinY) {
                clippedOut = true;
                break;
              }
            }
          }
        }
        curClipNode = curClipNode.parentElement;
      }

      if (clippedOut) continue;

      if (lMinX < minX) minX = lMinX;
      if (lMaxX > maxX) maxX = lMaxX;
      if (lMinY < minY) minY = lMinY;
      if (lMaxY > maxY) maxY = lMaxY;
    } catch {
      // Skip non-measurable leaf
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }

  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(0, Math.round(maxX - minX)),
    height: Math.max(0, Math.round(maxY - minY)),
  };
}

/**
 * Computes a layer's exact untransformed local center and current parent-space visual center
 * directly from `doc.svgString` (zero React render lag) so MCP/UI flips always stay in place.
 */
export function measureLayerVisualCenterForDoc(
  doc: StudioDocument,
  layerId: string,
  transform: LayerTransform
): { x: number; y: number; localCenterX: number; localCenterY: number } | undefined {
  const host = getOffscreenMeasureHost();
  if (!host) {
    return getLayerVisualCenter(layerId, transform);
  }
  try {
    const svgEl = mountOffscreenSvgForDoc(doc);
    if (!svgEl) return undefined;
    const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(layerId)}"]`);
    if (!gEl) return undefined;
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
  } finally {
    host.textContent = '';
  }
}

/**
 * Synchronously measures exact world-space bounding boxes for every managed layer & nested subgroup
 * directly from `doc.svgString` (including all ancestor group transforms, with zero React render lag).
 */
export function measureLiveLayerBoundingBoxes(doc: StudioDocument): LayerBoundingBox[] {
  const cacheKey = `${doc.artboard.width}x${doc.artboard.height}:${doc.svgString}`;
  if (lastBBoxCache && lastBBoxCache.key === cacheKey) {
    return lastBBoxCache.boxes.map((b) => ({ ...b }));
  }

  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
  const host = getOffscreenMeasureHost();
  const margin = Math.max(2, Math.round(Math.max(doc.artboard.width, doc.artboard.height) * 0.02));

  if (!host) {
    return layers.map((l) => ({
      layerId: l.id,
      name: l.name,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      outOfBounds: false,
    }));
  }

  const results: LayerBoundingBox[] = [];
  try {
    const svgEl = mountOffscreenSvgForDoc(doc);
    if (!svgEl) {
      return layers.map((l) => ({
        layerId: l.id,
        name: l.name,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        outOfBounds: false,
      }));
    }

    for (const layer of layers) {
      const gEl = svgEl.querySelector<SVGGElement>(`g[id="${CSS.escape(layer.id)}"]`);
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

      const box = computeGroupWorldBBox(svgEl, gEl);
      if (!box) {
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

      const outOfBounds =
        (box.width > 0 || box.height > 0) &&
        (box.x < -margin ||
          box.y < -margin ||
          box.x + box.width > doc.artboard.width + margin ||
          box.y + box.height > doc.artboard.height + margin);

      results.push({
        layerId: layer.id,
        name: layer.name,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        outOfBounds,
      });
    }
  } finally {
    host.textContent = '';
  }

  lastBBoxCache = { key: cacheKey, boxes: results };
  return results.map((b) => ({ ...b }));
}

function runConsistentAudit(doc: StudioDocument): AuditReport {
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
  const boxes = measureLiveLayerBoundingBoxes(doc);
  const spatial = computeSpatialDiagnostics(layers, boxes, doc.artboard);
  return runStockAudit(doc.svgString, doc.artboard, boxes, spatial, {
    documentName: doc.name,
  });
}

function runConsistentSeamAudit(doc: StudioDocument): SeamAuditReport {
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
  const boxes = measureLiveLayerBoundingBoxes(doc);
  return runSeamAudit(doc.svgString, doc.artboard, layers, boxes, undefined, {
    documentName: doc.name,
  });
}

function makeTabFromDocument(doc: StudioDocument): DocumentTabState {
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
  const firstSelectable =
    [...layers].reverse().find((l) => !l.locked)?.id ?? layers[layers.length - 1]?.id ?? null;
  const mode: StudioMode =
    ENABLE_MOTION_STUDIO && ARTBOARD_PRESETS[doc.artboard.preset]?.category === 'video'
      ? 'motion'
      : 'vector';
  return {
    id: doc.id,
    document: doc,
    selectedLayerIds: firstSelectable ? [firstSelectable] : [],
    isolatedGroupId: null,
    isolatedLayerIds: [],
    collapsedGroups: {},
    historyPast: [],
    historyFuture: [],
    mode,
    zoom: 1,
    panX: 0,
    panY: 0,
    exportedSinceLastEdit: false,
    status: 'none',
  };
}

function detectDocumentPatternFlag(doc: StudioDocument): boolean {
  if (typeof doc.artboard.isPattern === 'boolean') {
    return doc.artboard.isPattern;
  }
  try {
    const { svg } = parseSvgRoot(doc.svgString);
    return isPatternSvgDocument(svg, doc.name);
  } catch {
    return false;
  }
}

function summarizeTab(tab: DocumentTabState, activeTabId: string): DocumentTabSummary {
  const layers = extractLayers(
    tab.document.svgString,
    tab.document.motions,
    tab.document.lockedLayers
  );
  const isEmpty = isDocumentEmpty(tab.document);
  const isPattern = detectDocumentPatternFlag(tab.document);
  return {
    id: tab.id,
    name: tab.document.name,
    width: tab.document.artboard.width,
    height: tab.document.artboard.height,
    preset: tab.document.artboard.preset,
    layerCount: layers.length,
    isEmpty,
    ...(isPattern ? { isPattern: true } : {}),
    isActive: tab.id === activeTabId,
    status: tab.status ?? 'none',
  };
}

function syncActiveTabInList(
  tabs: DocumentTabState[],
  activeTabId: string,
  snapshot: Omit<DocumentTabState, 'id' | 'exportedSinceLastEdit' | 'status'> & {
    exportedSinceLastEdit?: boolean;
    status?: TabStatus;
  }
): DocumentTabState[] {
  let found = false;
  const next = tabs.map((t) => {
    if (t.id !== activeTabId) return t;
    found = true;
    return {
      id: t.id,
      ...snapshot,
      exportedSinceLastEdit:
        snapshot.exportedSinceLastEdit !== undefined
          ? snapshot.exportedSinceLastEdit
          : t.exportedSinceLastEdit,
      status: snapshot.status !== undefined ? snapshot.status : t.status ?? 'none',
    };
  });
  return found
    ? next
    : [
        ...next,
        {
          id: activeTabId,
          ...snapshot,
          exportedSinceLastEdit: snapshot.exportedSinceLastEdit ?? false,
          status: snapshot.status ?? 'none',
        },
      ];
}

const initialDocument = createDefaultStudioDocument();
const initialLayers = extractLayers(
  initialDocument.svgString,
  initialDocument.motions,
  initialDocument.lockedLayers
);
const initialAudit = runStockAudit(initialDocument.svgString, initialDocument.artboard);
const initialSeamAudit = runSeamAudit(
  initialDocument.svgString,
  initialDocument.artboard,
  initialLayers,
  []
);
const initialTab: DocumentTabState = {
  id: initialDocument.id,
  document: initialDocument,
  selectedLayerIds: ['Focal_Core'],
  isolatedGroupId: null,
  isolatedLayerIds: [],
  collapsedGroups: {},
  historyPast: [],
  historyFuture: [],
  mode: 'vector',
  zoom: 1,
  panX: 0,
  panY: 0,
  exportedSinceLastEdit: false,
  status: 'none',
};

const MAX_HISTORY = 40;
const MAX_HISTORY_BYTES = 24 * 1024 * 1024; // 24 MB per tab SVG heap cap

function trimHistoryToBudget(entries: HistoryEntry[]): HistoryEntry[] {
  const capped = entries.length > MAX_HISTORY ? entries.slice(-MAX_HISTORY) : entries;
  let totalBytes = 0;
  let startIdx = capped.length;
  for (let i = capped.length - 1; i >= 0; i--) {
    const entryBytes = (capped[i].document.svgString?.length ?? 0) * 2;
    if (totalBytes + entryBytes > MAX_HISTORY_BYTES && i < capped.length - 1) {
      break;
    }
    totalBytes += entryBytes;
    startIdx = i;
  }
  return startIdx === 0 ? capped : capped.slice(startIdx);
}
const COALESCE_WINDOW_MS = 750;
const DEFAULT_LIVE_REVEAL_DELAY_MS = 120;
const LIVE_REVEAL_ENABLED_STORAGE_KEY = 'vm_live_reveal_enabled';
const LIVE_REVEAL_DELAY_STORAGE_KEY = 'vm_live_reveal_delay_ms';

function loadInitialLiveRevealEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(LIVE_REVEAL_ENABLED_STORAGE_KEY);
    if (raw === 'false' || raw === '0') return false;
    if (raw === 'true' || raw === '1') return true;
  } catch {
    // Ignore storage read errors
  }
  return true;
}

function loadInitialLiveRevealDelayMs(): number {
  if (typeof window === 'undefined') return DEFAULT_LIVE_REVEAL_DELAY_MS;
  try {
    const raw = window.localStorage.getItem(LIVE_REVEAL_DELAY_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return Math.max(30, Math.min(1000, Math.round(parsed)));
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_LIVE_REVEAL_DELAY_MS;
}

// History transaction & coalescing coordinator (pure module state — never leaks into React renders)
let historyBatchDepth = 0;
let activeCoalesceKey: string | undefined;
let lastCoalescedHistory: { key: string; timestamp: number } | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let liveRevealTimer: ReturnType<typeof setTimeout> | null = null;
let lastRevealStepAt = 0;
let inspectionListenerBound = false;

function stopLiveRevealTimer(resetCadence = true): void {
  if (liveRevealTimer !== null) {
    clearTimeout(liveRevealTimer);
    liveRevealTimer = null;
  }
  if (resetCadence) {
    lastRevealStepAt = 0;
  }
}

function scheduleNextLiveRevealTick(overrideWaitMs?: number): void {
  stopLiveRevealTimer(false);
  const cur = useStudioStore.getState();
  if (!cur.liveRevealEnabled || cur.hiddenRevealLayerIds.length === 0) {
    if (cur.hiddenRevealLayerIds.length > 0) {
      useStudioStore.setState({ hiddenRevealLayerIds: [] });
    }
    return;
  }
  const delayMs = Math.max(30, Math.min(1000, cur.liveRevealDelayMs || DEFAULT_LIVE_REVEAL_DELAY_MS));
  const waitMs =
    typeof overrideWaitMs === 'number' && Number.isFinite(overrideWaitMs)
      ? Math.max(16, Math.min(delayMs, Math.round(overrideWaitMs)))
      : delayMs;
  liveRevealTimer = setTimeout(() => {
    liveRevealTimer = null;
    const latest = useStudioStore.getState();
    if (!latest.liveRevealEnabled || latest.hiddenRevealLayerIds.length === 0) {
      if (latest.hiddenRevealLayerIds.length > 0) {
        useStudioStore.setState({ hiddenRevealLayerIds: [] });
      }
      return;
    }
    lastRevealStepAt = Date.now();
    const nextHidden = latest.hiddenRevealLayerIds.slice(1);
    useStudioStore.setState({ hiddenRevealLayerIds: nextHidden });
    if (nextHidden.length > 0) {
      scheduleNextLiveRevealTick();
    }
  }, waitMs);
}

/**
 * Purely client-side visual reveal queue (never delays or blocks MCP/AI execution).
 * Keeps multi-chunk `batch_upsert_layers` and rapid sequential `upsert_layer` calls
 * strictly in FIFO order so chunk boundaries never pop out-of-order.
 */
function enqueueLiveRevealLayers(newLayerIds: string[]): void {
  const uniqueIds = Array.from(new Set(newLayerIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) return;

  const state = useStudioStore.getState();
  if (!state.liveRevealEnabled) return;

  const delayMs = Math.max(30, Math.min(1000, state.liveRevealDelayMs || DEFAULT_LIVE_REVEAL_DELAY_MS));
  const now = Date.now();
  const elapsedSinceLastStep = lastRevealStepAt > 0 ? now - lastRevealStepAt : Infinity;
  const queueAlreadyActive =
    state.hiddenRevealLayerIds.length > 0 ||
    liveRevealTimer !== null ||
    elapsedSinceLastStep < delayMs;

  if (queueAlreadyActive) {
    // Queue or pacing window is already running: mask ALL incoming layers in strict FIFO order
    // (including index 0 of subsequent chunks and single `upsert_layer` arrivals).
    useStudioStore.setState((cur) => {
      const existing = new Set(cur.hiddenRevealLayerIds);
      const merged = [...cur.hiddenRevealLayerIds];
      for (const id of uniqueIds) {
        if (!existing.has(id)) {
          existing.add(id);
          merged.push(id);
        }
      }
      return merged.length === cur.hiddenRevealLayerIds.length
        ? {}
        : { hiddenRevealLayerIds: merged };
    });

    if (liveRevealTimer === null) {
      const remaining = Math.max(16, delayMs - elapsedSinceLastStep);
      scheduleNextLiveRevealTick(remaining);
    }
    return;
  }

  // Idle start: reveal the very first layer immediately and start the pacing window for any follow-up layers
  lastRevealStepAt = now;
  if (uniqueIds.length < 2) return;

  const masked = uniqueIds.slice(1);
  useStudioStore.setState((cur) => {
    const existing = new Set(cur.hiddenRevealLayerIds);
    const merged = [...cur.hiddenRevealLayerIds];
    for (const id of masked) {
      if (!existing.has(id)) {
        existing.add(id);
        merged.push(id);
      }
    }
    return { hiddenRevealLayerIds: merged };
  });

  if (liveRevealTimer === null) {
    scheduleNextLiveRevealTick();
  }
}

function formatReadableCommandEntry(
  command: unknown,
  result: CommandExecutionResult
): {
  summary: string;
  affectedLayerId?: string;
  affectedLayerIds?: string[];
  details?: string;
} {
  const cmd = (command && typeof command === 'object' ? command : {}) as Record<string, unknown>;
  const type = result.commandType;

  if (!result.ok) {
    return {
      summary: result.error || `Failed ${type}`,
      details: result.error,
    };
  }

  let affectedLayerId: string | undefined;
  let affectedLayerIds: string[] | undefined;

  if (typeof cmd.id === 'string') affectedLayerId = cmd.id;
  else if (typeof cmd.layerId === 'string') affectedLayerId = cmd.layerId;
  else if (typeof cmd.targetLayerId === 'string') affectedLayerId = cmd.targetLayerId;
  else if (typeof cmd.groupId === 'string') affectedLayerId = cmd.groupId;

  if (Array.isArray(cmd.layers)) {
    const ids = cmd.layers
      .map((item) => (item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string');
    if (ids.length > 0) {
      affectedLayerIds = ids;
      affectedLayerId = ids[0];
    }
  } else if (Array.isArray(cmd.layerIds)) {
    const ids = cmd.layerIds.filter((id): id is string => typeof id === 'string');
    if (ids.length > 0) {
      affectedLayerIds = ids;
      affectedLayerId = ids[0];
    }
  }

  let summary = type.replace(/_/g, ' ');
  if (type === 'batch_upsert_layers' && affectedLayerIds) {
    summary = `Upserted ${affectedLayerIds.length} layers`;
  } else if (type === 'upsert_layer' && affectedLayerId) {
    summary = `Upserted ${affectedLayerId}`;
  } else if (type === 'delete_layer' && affectedLayerId) {
    summary = `Deleted ${affectedLayerId}`;
  } else if (type === 'rename_layer' && affectedLayerId) {
    summary = `Renamed ${affectedLayerId}`;
  } else if (type === 'set_layer_visibility' && affectedLayerId) {
    summary = `${cmd.visible ? 'Showed' : 'Hid'} ${affectedLayerId}`;
  } else if (type === 'inspect_scene') {
    summary = 'Inspected live scene';
  } else if (type === 'capture_inspection_shots') {
    const shotCount = Array.isArray(cmd.shots) ? cmd.shots.length : 0;
    summary = `Captured ${shotCount} inspection shot${shotCount === 1 ? '' : 's'}`;
  } else if (type === 'run_stock_audit') {
    summary = 'Ran stock readiness audit';
  } else if (type === 'audit_seams') {
    summary = 'Ran geometric seam audit';
  } else if (type === 'export_clean_svg') {
    summary = 'Exported clean SVG';
  } else if (type === 'get_layer_svg' && affectedLayerId) {
    summary = `Read SVG for ${affectedLayerId}`;
  } else if (type === 'set_artboard') {
    summary = `Updated artboard${cmd.preset ? ` (${String(cmd.preset)})` : ''}`;
  } else if (type === 'list_gallery_projects') {
    summary = cmd.search ? `Searched Project Gallery ("${String(cmd.search)}")` : 'Listed Project Gallery';
  } else if (type === 'scan_gallery_issues') {
    summary = 'Scanned Project Gallery for issues';
  } else if (type === 'inspect_gallery_project') {
    summary = `Inspected Gallery project${cmd.name ? ` "${String(cmd.name)}"` : cmd.projectId ? ` (${String(cmd.projectId)})` : ''}`;
  } else if (type === 'open_gallery_project') {
    summary = `Reopened Gallery project${cmd.name ? ` "${String(cmd.name)}"` : cmd.projectId ? ` (${String(cmd.projectId)})` : ''}`;
  } else if (type === 'clear_canvas') {
    summary = 'Cleared canvas';
  } else if (type === 'reorder_tabs') {
    summary = 'Reordered document tabs';
  } else if (type === 'set_tab_status') {
    summary = `Set tab status (${String(cmd.status ?? 'none')})`;
  } else if (affectedLayerId) {
    summary = `${type.replace(/_/g, ' ')} · ${affectedLayerId}`;
  }

  let details: string | undefined;
  try {
    const compactPayload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cmd)) {
      if (k === 'innerSvg' || k === 'defsSvg' || k === 'svgString') {
        compactPayload[k] = typeof v === 'string' ? `<svg markup: ${v.length} chars>` : v;
      } else if (k === 'layers' && Array.isArray(v)) {
        compactPayload[k] = v.map((item) =>
          item && typeof item === 'object' ? (item as { id?: string }).id ?? 'layer' : 'layer'
        );
      } else {
        compactPayload[k] = v;
      }
    }
    details = JSON.stringify(compactPayload, null, 2);
  } catch {
    details = undefined;
  }

  return { summary, affectedLayerId, affectedLayerIds, details };
}

function isDocumentMeaningfullyChanged(a: StudioDocument, b: StudioDocument): boolean {
  if (a.svgString !== b.svgString) return true;
  if (a.name !== b.name) return true;
  if (
    a.artboard.preset !== b.artboard.preset ||
    a.artboard.width !== b.artboard.width ||
    a.artboard.height !== b.artboard.height ||
    a.artboard.backgroundMode !== b.artboard.backgroundMode ||
    a.artboard.backgroundColor !== b.artboard.backgroundColor ||
    a.artboard.isPattern !== b.artboard.isPattern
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

const READ_ONLY_MCP_COMMANDS = new Set([
  'get_document',
  'list_layers',
  'get_layer_svg',
  'inspect_scene',
  'capture_inspection_shots',
  'run_stock_audit',
  'audit_seams',
  'export_clean_svg',
  'list_document_tabs',
  'list_gallery_projects',
  'scan_gallery_issues',
  'inspect_gallery_project',
  'list_library_assets',
  'list_generators',
  'list_palettes',
]);

function upsertGalleryList(list: StudioDocument[], doc: StudioDocument): StudioDocument[] {
  const next = list.filter((item) => item.id !== doc.id);
  next.unshift(doc);
  return next.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

const FOLLOW_AI_STORAGE_KEY = 'vm_follow_ai_live';

function loadInitialFollowAiLive(): boolean {
  const globalFollow = useWorkspaceStore.getState().followAiGlobal;
  if (typeof window === 'undefined') return globalFollow;
  try {
    const rawGlobal = window.localStorage.getItem('vm_follow_ai_global');
    if (rawGlobal === 'false' || rawGlobal === 'true') return globalFollow;
    const raw = window.localStorage.getItem(FOLLOW_AI_STORAGE_KEY);
    if (raw === 'false' || raw === '0') return false;
    if (raw === 'true' || raw === '1') return true;
  } catch {
    // Ignore storage read errors
  }
  return globalFollow;
}

const saveTimersByDocId = new Map<string, ReturnType<typeof setTimeout>>();

function cancelScheduledPersistDocument(docId: string): void {
  const existing = saveTimersByDocId.get(docId);
  if (existing) {
    clearTimeout(existing);
    saveTimersByDocId.delete(docId);
  }
}

function schedulePersistDocument(doc: StudioDocument): void {
  cancelScheduledPersistDocument(doc.id);
  const timer = setTimeout(() => {
    saveTimersByDocId.delete(doc.id);
    void projectGallery.saveProject(doc);
  }, 250);
  saveTimersByDocId.set(doc.id, timer);
}

function persistDocumentImmediately(doc: StudioDocument): Promise<void> {
  cancelScheduledPersistDocument(doc.id);
  return projectGallery.saveProject(doc);
}

let commandBusSingleton: StudioCommandBus | null = null;

function getCommandBus(): StudioCommandBus {
  if (commandBusSingleton) return commandBusSingleton;
  commandBusSingleton = new StudioCommandBus({
    getDocument: (tabId) => {
      const state = useStudioStore.getState();
      if (!tabId || tabId === state.activeTabId) {
        return state.document;
      }
      const targetTab = state.tabs.find((t) => t.id === tabId);
      if (!targetTab) {
        const archived = state.galleryProjects.find((p) => p.id === tabId);
        if (archived) {
          throw new Error(
            `Document tab "${tabId}" is closed, but project "${archived.name}" is saved in the Project Gallery. Call open_gallery_project({ projectId: "${tabId}" }) to reopen it and resume editing.`
          );
        }
        throw new Error(
          `Document tab "${tabId}" not found. If it was closed, call list_gallery_projects or open_gallery_project to reopen it from the Project Gallery.`
        );
      }
      return targetTab.document;
    },
    getMode: () => useStudioStore.getState().mode,
    shouldFollowAi: () => useStudioStore.getState().followAiLive,
    commitDocument: (nextDoc, recordHistory, tabId) => {
      useStudioStore.setState((state) => {
        const isBackgroundTab = Boolean(tabId && tabId !== state.activeTabId);

        if (isBackgroundTab && tabId) {
          const targetTab = state.tabs.find((t) => t.id === tabId);
          if (!targetTab) return {};
          const changed = isDocumentMeaningfullyChanged(targetTab.document, nextDoc);
          const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
          const validIds = targetTab.selectedLayerIds.filter((id) =>
            layers.some((l) => l.id === id)
          );
          const isolatedStillValid =
            targetTab.isolatedGroupId !== null &&
            layers.some(
              (l) => l.id === targetTab.isolatedGroupId && l.isGroup && l.childIds.length > 0
            );
          const validSoloIds = (targetTab.isolatedLayerIds ?? []).filter((id) =>
            layers.some((l) => l.id === id)
          );

          let historyPast = targetTab.historyPast;
          let historyFuture = targetTab.historyFuture;
          if (recordHistory && changed) {
            historyPast = trimHistoryToBudget([
              ...targetTab.historyPast,
              {
                document: targetTab.document,
                selectedLayerIds: [...targetTab.selectedLayerIds],
                mode: targetTab.mode,
              },
            ]);
            historyFuture = [];
          }

          const shouldPersist = changed && !isDocumentEmpty(nextDoc);
          if (shouldPersist) {
            schedulePersistDocument(nextDoc);
          }

          const nextTabs = state.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  document: nextDoc,
                  selectedLayerIds: validIds,
                  isolatedGroupId: isolatedStillValid ? targetTab.isolatedGroupId : null,
                  isolatedLayerIds: validSoloIds,
                  historyPast,
                  historyFuture,
                  exportedSinceLastEdit: changed ? false : t.exportedSinceLastEdit,
                }
              : t
          );

          return {
            tabs: nextTabs,
            ...(shouldPersist
              ? { galleryProjects: upsertGalleryList(state.galleryProjects, nextDoc) }
              : {}),
            ...(changed
              ? {
                  backgroundActivityTabIds: {
                    ...state.backgroundActivityTabIds,
                    [tabId]: Date.now(),
                  },
                }
              : {}),
          };
        }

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
        const validSoloIds = state.isolatedLayerIds.filter((id) =>
          layers.some((l) => l.id === id)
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
            lastCoalescedHistory = { key: activeCoalesceKey!, timestamp: now };
            historyFuture = [];
          } else {
            historyPast = trimHistoryToBudget([...state.historyPast, makeHistorySnapshot(state)]);
            historyFuture = [];
            lastCoalescedHistory = activeCoalesceKey
              ? { key: activeCoalesceKey, timestamp: now }
              : null;
          }
        }

        const shouldPersist = changed && !isDocumentEmpty(nextDoc);
        if (shouldPersist) {
          schedulePersistDocument(nextDoc);
        }

        const nextIsolated = isolatedStillValid ? state.isolatedGroupId : null;
        const nextTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
          document: nextDoc,
          selectedLayerIds: validIds,
          isolatedGroupId: nextIsolated,
          isolatedLayerIds: validSoloIds,
          collapsedGroups: state.collapsedGroups,
          historyPast,
          historyFuture,
          mode: state.mode,
          zoom: state.zoom,
          panX: state.panX,
          panY: state.panY,
          ...(changed ? { exportedSinceLastEdit: false } : {}),
        });

        return {
          tabs: nextTabs,
          document: nextDoc,
          layers,
          historyPast,
          historyFuture,
          selectedLayerIds: validIds,
          selectedLayerId: validIds[validIds.length - 1] ?? null,
          isolatedGroupId: nextIsolated,
          isolatedLayerIds: validSoloIds,
          ...(shouldPersist
            ? { galleryProjects: upsertGalleryList(state.galleryProjects, nextDoc) }
            : {}),
        };
      });
    },
    setSelectedLayerIds: (layerIds, tabId) => {
      const unique = Array.from(new Set(layerIds));
      useStudioStore.setState((state) => {
        if (tabId && tabId !== state.activeTabId) {
          return {
            tabs: state.tabs.map((t) =>
              t.id === tabId ? { ...t, selectedLayerIds: unique } : t
            ),
          };
        }
        return {
          selectedLayerIds: unique,
          selectedLayerId: unique[unique.length - 1] ?? null,
        };
      });
    },
    undo: (tabId) => {
      const before = useStudioStore.getState();
      if (tabId && tabId !== before.activeTabId) {
        const targetTab = before.tabs.find((t) => t.id === tabId);
        if (!targetTab) {
          throw new Error(`Document tab "${tabId}" not found`);
        }
        if (targetTab.historyPast.length === 0) {
          const curLayers = extractLayers(
            targetTab.document.svgString,
            targetTab.document.motions,
            targetTab.document.lockedLayers
          );
          return {
            undone: false,
            historyRemaining: 0,
            documentName: targetTab.document.name,
            layerCount: curLayers.length,
          };
        }
        const prevEntry = targetTab.historyPast[targetTab.historyPast.length - 1];
        const nextPast = targetTab.historyPast.slice(0, -1);
        const nextFuture = [
          {
            document: targetTab.document,
            selectedLayerIds: [...targetTab.selectedLayerIds],
            mode: targetTab.mode,
          },
          ...targetTab.historyFuture,
        ].slice(0, MAX_HISTORY);
        schedulePersistDocument(prevEntry.document);
        useStudioStore.setState((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  document: prevEntry.document,
                  selectedLayerIds: prevEntry.selectedLayerIds,
                  mode: prevEntry.mode,
                  historyPast: nextPast,
                  historyFuture: nextFuture,
                  exportedSinceLastEdit: false,
                }
              : t
          ),
          galleryProjects: upsertGalleryList(state.galleryProjects, prevEntry.document),
          backgroundActivityTabIds: {
            ...state.backgroundActivityTabIds,
            [tabId]: Date.now(),
          },
        }));
        const restoredLayers = extractLayers(
          prevEntry.document.svgString,
          prevEntry.document.motions,
          prevEntry.document.lockedLayers
        );
        return {
          undone: true,
          historyRemaining: nextPast.length,
          documentName: prevEntry.document.name,
          layerCount: restoredLayers.length,
        };
      }

      if (before.historyPast.length === 0) {
        return {
          undone: false,
          historyRemaining: 0,
          documentName: before.document.name,
          layerCount: before.layers.length,
        };
      }
      before.undo();
      const after = useStudioStore.getState();
      return {
        undone: true,
        historyRemaining: after.historyPast.length,
        documentName: after.document.name,
        layerCount: after.layers.length,
      };
    },
    refreshLibrary: async () => {
      await useStudioStore.getState().refreshLibrary();
    },
    setAuditReport: (report, tabId) => {
      const state = useStudioStore.getState();
      // Only update the visible Inspector Audit tab when the audit ran on the active UI tab
      if (tabId && tabId !== state.activeTabId) return;
      const doc = state.document;
      useStudioStore.setState({
        auditReport: report,
        seamAuditReport: runConsistentSeamAudit(doc),
      });
    },
    storage: defaultStorageAdapter,
    scene: {
      measureBoundingBoxes: (targetDoc) =>
        measureLiveLayerBoundingBoxes(targetDoc ?? useStudioStore.getState().document),
      getLayerVisualCenter: (targetDoc, layerId, transform) =>
        measureLayerVisualCenterForDoc(targetDoc, layerId, transform),
      captureSnapshotBase64: (doc, crop, options) =>
        defaultBrowserRenderAdapter.renderSnapshotBase64(
          doc,
          options?.maxDim ?? 960,
          crop,
          options
        ),
    },
    tabs: {
      createTab: (input) => useStudioStore.getState().createDocumentTab(input),
      listTabs: () => useStudioStore.getState().listDocumentTabs(),
      switchTab: (tabId, options) => useStudioStore.getState().switchDocumentTab(tabId, options),
      renameTab: (tabId, newName) => {
        const before = useStudioStore.getState();
        if (!before.tabs.some((t) => t.id === tabId)) {
          throw new Error(`Document tab "${tabId}" not found`);
        }
        before.renameDocumentTab(tabId, newName);
        const after = useStudioStore.getState();
        const updated = after.tabs.find((t) => t.id === tabId);
        if (!updated) {
          throw new Error(`Document tab "${tabId}" not found`);
        }
        return summarizeTab(updated, after.activeTabId);
      },
      deleteTab: (tabId) => useStudioStore.getState().deleteDocumentTab(tabId),
      reorderTabs: (params) => useStudioStore.getState().reorderDocumentTabs(params),
      setTabStatus: (params) => useStudioStore.getState().setDocumentTabStatus(params),
    },
    gallery: {
      listProjects: async () => {
        const state = useStudioStore.getState();
        const persisted = await projectGallery.listProjects();
        const byId = new Map<string, StudioDocument>();
        for (const doc of persisted) {
          byId.set(doc.id, doc);
        }
        for (const cached of state.galleryProjects) {
          const existing = byId.get(cached.id);
          if (!existing || (cached.updatedAt || 0) >= (existing.updatedAt || 0)) {
            byId.set(cached.id, cached);
          }
        }
        // Overlay live in-memory open tabs so recent edits are always reflected immediately
        for (const tab of state.tabs) {
          const liveDoc = tab.id === state.activeTabId ? state.document : tab.document;
          if (!isDocumentEmpty(liveDoc) || byId.has(liveDoc.id)) {
            byId.set(liveDoc.id, liveDoc);
          }
        }
        return Array.from(byId.values()).sort(
          (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
        );
      },
      getProject: async (projectId) => {
        const state = useStudioStore.getState();
        const openTab = state.tabs.find((t) => t.id === projectId);
        if (openTab) {
          return openTab.id === state.activeTabId ? state.document : openTab.document;
        }
        const cached = state.galleryProjects.find((p) => p.id === projectId);
        if (cached) return cached;
        return projectGallery.getProject(projectId);
      },
      openProjectInTab: async (projectId, options) => {
        const result = await useStudioStore.getState().openProjectInTab(projectId, options);
        if (!result) {
          throw new Error(`Gallery project "${projectId}" could not be found`);
        }
        return result;
      },
    },
  });
  return commandBusSingleton;
}

export const useStudioStore = create<StudioStoreState>((set, get) => ({
  tabs: [initialTab],
  activeTabId: initialTab.id,
  followAiLive: loadInitialFollowAiLive(),
  aiActiveTabId: null,
  aiLastActivity: null,
  backgroundActivityTabIds: {},
  clipboardLayers: [],
  clipboardSourceTabId: null,
  toastNotice: null,
  inspectionBanner: null,

  document: initialDocument,
  layers: initialLayers,
  auditReport: initialAudit,
  seamAuditReport: initialSeamAudit,
  historyPast: [],
  historyFuture: [],

  mode: 'vector',
  leftTab: 'layers',
  rightDockTab: 'layers',
  showLeftRail: false,
  showRightDock: true,
  showGrid: false,
  snapToGrid: false,
  gridSize: 100,
  selectedLayerIds: ['Focal_Core'],
  selectedLayerId: 'Focal_Core',
  isolatedGroupId: null,
  isolatedLayerIds: [],
  soloBackdrop: '#F1F5F9',
  collapsedGroups: {},
  activeTool: 'select',
  zoom: 1,
  panX: 0,
  panY: 0,
  playgroundOpen: false,
  rawSvgOpen: false,
  exportOpen: false,
  shortcutsOpen: false,
  galleryOpen: false,
  contextMenu: null,
  liveRevealEnabled: loadInitialLiveRevealEnabled(),
  liveRevealDelayMs: loadInitialLiveRevealDelayMs(),
  hiddenRevealLayerIds: [],

  layerBBoxes: {},

  galleryProjects: [initialDocument],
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
  bridgeHealth: {
    wsConnected: false,
    tunnelActive: false,
    tunnelUrl: null,
    lastMcpRequestAt: null,
  },
  activeMcpRequestCount: 0,
  lastMcpEditAt: null,

  commandLog: [],

  initialize: async () => {
    // Restore replaces the tab array. Hold incoming commands until that write completes.
    let finishRestore!: () => void;
    const restoredTabs = new Promise<void>((resolve) => { finishRestore = resolve; });
    defaultBridgeAdapter.setCommandHandler(async (rawCmd) => {
      await restoredTabs;
      return get().dispatchCommand(rawCmd, 'bridge');
    });
    defaultBridgeAdapter.subscribe((status, detail) => {
      set({
        bridgeStatus: status,
        bridgeDetail: detail ?? (status === 'disconnected' ? 'Browser-only mode' : ''),
      });
    });
    defaultBridgeAdapter.subscribeHealth((health) => {
      set({ bridgeHealth: health });
    });
    defaultBridgeAdapter.subscribeAiTabActivity((event) => {
      get().recordAiTabActivity(event);
    });
    defaultBridgeAdapter.startAutoConnect();

    if (typeof window !== 'undefined' && !inspectionListenerBound) {
      inspectionListenerBound = true;
      window.addEventListener('vm:inspection-shots-ready', (ev: Event) => {
        const custom = ev as CustomEvent<{ count?: number; folderPath?: string; files?: string[] }>;
        const detail = custom.detail ?? {};
        const count = typeof detail.count === 'number' ? detail.count : 0;
        if (count > 0) {
          set({
            inspectionBanner: {
              count,
              folderPath: detail.folderPath || 'inspection-shots/',
              files: Array.isArray(detail.files) ? detail.files : [],
              timestamp: Date.now(),
            },
          });
        }
      });
      window.addEventListener('vm:inspection-shots-alert-ready', (ev: Event) => {
        const custom = ev as CustomEvent<{ count?: number; unitLabel?: 'shot' | 'file' }>;
        const count = typeof custom.detail?.count === 'number' ? custom.detail.count : 0;
        const unitLabel = custom.detail?.unitLabel === 'file' ? 'file' : 'shot';
        if (count > 0 && isStudioAlertsEnabled()) {
          notifyStudioEvent({
            kind: 'shots',
            title: 'VectorMotion SVG — Shots Ready',
            body: `AI finished preparing ${count} inspection ${unitLabel}${count === 1 ? '' : 's'} and is waiting for you.`,
            tag: 'vm-svg-shots',
          });
        }
      });
    }

    try {
      let [projects, assets] = await Promise.all([
        projectGallery.listProjects(),
        defaultStorageAdapter.listAssets(),
      ]);

      // Auto-hydrate SVG gallery from unified disk backup when opening in a fresh isolated browser profile
      if (
        projects.length === 0 &&
        typeof window !== 'undefined' &&
        typeof fetch === 'function' &&
        window.location?.protocol?.startsWith('http') &&
        !String(typeof navigator !== 'undefined' ? navigator.userAgent : '').includes('jsdom')
      ) {
        try {
          const restoreRes = await fetch('/api/unified-backup/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fromDisk: true }),
          });
          if (restoreRes.ok) {
            const restored = (await restoreRes.json()) as { svgProjects?: unknown[] };
            if (Array.isArray(restored.svgProjects) && restored.svgProjects.length > 0) {
              await projectGallery.importBackupPayload(
                JSON.stringify({ version: 1, projects: restored.svgProjects })
              );
              projects = await projectGallery.listProjects();
            }
          }
        } catch {
          // Ignore when backend disk restore is unavailable (e.g. standalone offline build)
        }
      }

      const projectMap = new Map(projects.map((p) => [p.id, p]));
      const session = projectGallery.loadOpenTabSession();
      for (const id of session.tabIds ?? []) {
        if (projectMap.has(id)) continue;
        const blank = projectGallery.restoreBlankTab(id);
        if (blank) projectMap.set(id, blank);
      }
      if (projectMap.size > 0) {

        let restoredDocs: StudioDocument[] = [];
        if (session.tabIds !== null) {
          restoredDocs = session.tabIds
            .map((id) => projectMap.get(id))
            .filter((p): p is StudioDocument => Boolean(p));
        } else {
          // First session after upgrade: open up to 5 most recent projects cleanly
          restoredDocs = projects.slice(0, 5);
        }

        if (restoredDocs.length === 0) {
          restoredDocs = [projects[0]];
        }

        const loadedTabs = restoredDocs.map((proj) => makeTabFromDocument(proj));
        const activeTab =
          (session.activeTabId
            ? loadedTabs.find((t) => t.id === session.activeTabId)
            : undefined) ?? loadedTabs[0];

        const layers = extractLayers(
          activeTab.document.svgString,
          activeTab.document.motions,
          activeTab.document.lockedLayers
        );
        const audit = runConsistentAudit(activeTab.document);
        const seamAudit = runConsistentSeamAudit(activeTab.document);
        projectGallery.saveOpenTabSession(
          loadedTabs.map((t) => t.id),
          activeTab.id
        );

        lastCoalescedHistory = null;
        stopLiveRevealTimer();
        set({
          tabs: loadedTabs,
          activeTabId: activeTab.id,
          mode: ENABLE_MOTION_STUDIO ? activeTab.mode : 'vector',
          document: activeTab.document,
          layers,
          auditReport: audit,
          seamAuditReport: seamAudit,
          hiddenRevealLayerIds: [],
          historyPast: [],
          historyFuture: [],
          selectedLayerIds: activeTab.selectedLayerIds,
          selectedLayerId:
            activeTab.selectedLayerIds[activeTab.selectedLayerIds.length - 1] ?? null,
          isolatedGroupId: null,
          isolatedLayerIds: [],
          collapsedGroups: {},
          galleryProjects: projects,
          libraryAssets: assets,
          libraryLoaded: true,
        });
      } else {
        await persistDocumentImmediately(initialDocument);
        projectGallery.saveOpenTabSession([initialDocument.id], initialDocument.id);
        set({
          galleryProjects: [initialDocument],
          libraryAssets: assets,
          libraryLoaded: true,
        });
      }
    } catch {
      set({ libraryLoaded: true });
    } finally {
      finishRestore();
    }
  },

  dispatchCommand: async (command, source = 'ui', options) => {
    const bus = getCommandBus();
    const prevKey = activeCoalesceKey;
    activeCoalesceKey = options?.coalesceKey;
    const prevLayerIds = new Set(get().layers.map((l) => l.id));
    const cmdObj =
      command && typeof command === 'object' ? (command as Record<string, unknown>) : null;
    const cmdTabId =
      cmdObj && typeof cmdObj.tabId === 'string' ? cmdObj.tabId : undefined;
    const cmdType = cmdObj && typeof cmdObj.type === 'string' ? cmdObj.type : undefined;
    const targetedActiveTab = !cmdTabId || cmdTabId === get().activeTabId;

    // Pre-enqueue newly arriving drawing layers BEFORE bus.execute mutates the SVG DOM
    // so CanvasStage stamps data-vm-reveal-hidden="true" prior to mount (zero 1-frame flash,
    // zero MCP blocking, and strictly draw-only — read/inspect/audit tools are untouched).
    let preQueuedRevealIds: string[] = [];
    if (
      targetedActiveTab &&
      get().liveRevealEnabled &&
      (cmdType === 'batch_upsert_layers' || (source === 'bridge' && cmdType === 'upsert_layer'))
    ) {
      if (cmdType === 'batch_upsert_layers' && Array.isArray(cmdObj?.layers)) {
        preQueuedRevealIds = (cmdObj.layers as Array<{ id?: unknown }>)
          .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
          .filter((id) => Boolean(id) && !prevLayerIds.has(id));
      } else if (cmdType === 'upsert_layer' && typeof cmdObj?.id === 'string') {
        const id = cmdObj.id.trim();
        if (id && !prevLayerIds.has(id)) {
          preQueuedRevealIds = [id];
        }
      }
      if (preQueuedRevealIds.length > 0) {
        enqueueLiveRevealLayers(preQueuedRevealIds);
      }
    }

    if (source === 'bridge') {
      set((state) => ({ activeMcpRequestCount: state.activeMcpRequestCount + 1 }));
    }
    let result: CommandExecutionResult;
    try {
      result = await bus.execute(command, { source });
    } finally {
      activeCoalesceKey = prevKey;
      if (source === 'bridge') {
        set((state) => ({
          activeMcpRequestCount: Math.max(0, state.activeMcpRequestCount - 1),
        }));
      }
    }

    // Reconcile pre-queued reveal IDs if the command failed or created no matching layers
    if (preQueuedRevealIds.length > 0) {
      const currentLayerIds = new Set(get().layers.map((l) => l.id));
      const invalidIds = new Set(
        result.ok
          ? preQueuedRevealIds.filter((id) => !currentLayerIds.has(id))
          : preQueuedRevealIds
      );
      if (invalidIds.size > 0) {
        set((state) => {
          const filtered = state.hiddenRevealLayerIds.filter((id) => !invalidIds.has(id));
          return filtered.length === state.hiddenRevealLayerIds.length
            ? {}
            : { hiddenRevealLayerIds: filtered };
        });
      }
    }

    const formatted = formatReadableCommandEntry(command, result);
    const entry: CommandLogEntry = {
      id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      source,
      commandType: result.commandType,
      ok: result.ok,
      summary: formatted.summary,
      durationMs: result.durationMs,
      affectedLayerId: formatted.affectedLayerId,
      affectedLayerIds: formatted.affectedLayerIds,
      details: formatted.details,
    };

    const isMcpWrite =
      source === 'bridge' && result.ok && !READ_ONLY_MCP_COMMANDS.has(result.commandType);

    set((state) => ({
      commandLog: [entry, ...state.commandLog].slice(0, 80),
      ...(isMcpWrite ? { lastMcpEditAt: Date.now() } : {}),
    }));

    if (isMcpWrite) {
      const resolvedTabId =
        cmdTabId ??
        (result.commandType === 'create_document_tab' ||
        result.commandType === 'switch_document_tab' ||
        result.commandType === 'rename_tab' ||
        result.commandType === 'open_gallery_project'
          ? (result.data as { tab?: { id?: string } } | undefined)?.tab?.id
          : undefined) ??
        get().activeTabId;
      if (resolvedTabId) {
        const matchedTab = get().tabs.find((t) => t.id === resolvedTabId);
        if (matchedTab) {
          get().recordAiTabActivity({
            tabId: resolvedTabId,
            tabName: matchedTab.document.name,
            action: result.commandType,
            timestamp: Date.now(),
          });
        }
      }
    }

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
              historyPast: trimHistoryToBudget([...state.historyPast, beforeSnapshot]),
              historyFuture: [],
            }));
          }
        }
      }
    }
  },

  undo: () => {
    lastCoalescedHistory = null;
    stopLiveRevealTimer();
    set((state) => {
      if (state.historyPast.length === 0) return state;
      const previous = state.historyPast[state.historyPast.length - 1];
      const nextPast = state.historyPast.slice(0, -1);
      const prevDoc = previous.document;
      const layers = extractLayers(prevDoc.svgString, prevDoc.motions, prevDoc.lockedLayers);
      const auditReport = runConsistentAudit(prevDoc);
      const seamAuditReport = runConsistentSeamAudit(prevDoc);
      const validIds = previous.selectedLayerIds.filter((id) => layers.some((l) => l.id === id));
      const artboardResized =
        prevDoc.artboard.width !== state.document.artboard.width ||
        prevDoc.artboard.height !== state.document.artboard.height;
      const nextFuture = [makeHistorySnapshot(state), ...state.historyFuture].slice(0, MAX_HISTORY);
      const nextZoom = artboardResized ? 1 : state.zoom;
      const nextPanX = artboardResized ? 0 : state.panX;
      const nextPanY = artboardResized ? 0 : state.panY;
      schedulePersistDocument(prevDoc);

      const nextTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
        document: prevDoc,
        selectedLayerIds: validIds,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        collapsedGroups: state.collapsedGroups,
        historyPast: nextPast,
        historyFuture: nextFuture,
        mode: ENABLE_MOTION_STUDIO ? previous.mode : 'vector',
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        exportedSinceLastEdit: false,
      });

      return {
        tabs: nextTabs,
        mode: ENABLE_MOTION_STUDIO ? previous.mode : 'vector',
        document: prevDoc,
        layers,
        auditReport,
        seamAuditReport,
        hiddenRevealLayerIds: [],
        selectedLayerIds: validIds,
        selectedLayerId: validIds[validIds.length - 1] ?? null,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        historyPast: nextPast,
        historyFuture: nextFuture,
        contextMenu: null,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        galleryProjects: upsertGalleryList(state.galleryProjects, prevDoc),
        playback:
          previous.mode === 'vector' || !ENABLE_MOTION_STUDIO
            ? { ...state.playback, isPlaying: false, currentTime: 0 }
            : state.playback,
      };
    });
  },

  redo: () => {
    lastCoalescedHistory = null;
    stopLiveRevealTimer();
    set((state) => {
      if (state.historyFuture.length === 0) return state;
      const next = state.historyFuture[0];
      const remainingFuture = state.historyFuture.slice(1);
      const nextDoc = next.document;
      const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
      const auditReport = runConsistentAudit(nextDoc);
      const seamAuditReport = runConsistentSeamAudit(nextDoc);
      const validIds = next.selectedLayerIds.filter((id) => layers.some((l) => l.id === id));
      const artboardResized =
        nextDoc.artboard.width !== state.document.artboard.width ||
        nextDoc.artboard.height !== state.document.artboard.height;
      const nextPast = trimHistoryToBudget([...state.historyPast, makeHistorySnapshot(state)]);
      const nextZoom = artboardResized ? 1 : state.zoom;
      const nextPanX = artboardResized ? 0 : state.panX;
      const nextPanY = artboardResized ? 0 : state.panY;
      schedulePersistDocument(nextDoc);

      const nextTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
        document: nextDoc,
        selectedLayerIds: validIds,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        collapsedGroups: state.collapsedGroups,
        historyPast: nextPast,
        historyFuture: remainingFuture,
        mode: ENABLE_MOTION_STUDIO ? next.mode : 'vector',
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        exportedSinceLastEdit: false,
      });

      return {
        tabs: nextTabs,
        mode: ENABLE_MOTION_STUDIO ? next.mode : 'vector',
        document: nextDoc,
        layers,
        auditReport,
        seamAuditReport,
        hiddenRevealLayerIds: [],
        selectedLayerIds: validIds,
        selectedLayerId: validIds[validIds.length - 1] ?? null,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        historyPast: nextPast,
        historyFuture: remainingFuture,
        contextMenu: null,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        galleryProjects: upsertGalleryList(state.galleryProjects, nextDoc),
        playback:
          next.mode === 'vector' || !ENABLE_MOTION_STUDIO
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
      let nextSeamAudit = state.seamAuditReport;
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
      const hasCustomDimensions =
        curPreset !== undefined &&
        (state.document.artboard.width !== curPreset.width ||
          state.document.artboard.height !== curPreset.height);

      if (presetChanged || nextBgMode !== state.document.artboard.backgroundMode) {
        const targetPreset = ARTBOARD_PRESETS[targetPresetId];
        const nextWidth = hasCustomDimensions ? state.document.artboard.width : targetPreset.width;
        const nextHeight = hasCustomDimensions
          ? state.document.artboard.height
          : targetPreset.height;
        const dimensionsChanged =
          nextWidth !== state.document.artboard.width ||
          nextHeight !== state.document.artboard.height;
        let nextSvg = state.document.svgString;

        if (presetChanged && dimensionsChanged) {
          shouldResetViewport = true;
          nextSvg = resizeArtboardSvg(nextSvg, nextWidth, nextHeight, {
            recenterLayers: true,
          });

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
              const output = gen.generate(nextWidth, nextHeight, {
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
            width: nextWidth,
            height: nextHeight,
            backgroundMode: nextBgMode,
          },
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        nextLayers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        nextAudit = runConsistentAudit(nextDoc);
        nextSeamAudit = runConsistentSeamAudit(nextDoc);
        schedulePersistDocument(nextDoc);
      }

      const nextZoom = shouldResetViewport ? 1 : state.zoom;
      const nextPanX = shouldResetViewport ? 0 : state.panX;
      const nextPanY = shouldResetViewport ? 0 : state.panY;
      const nextTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
        document: nextDoc,
        selectedLayerIds: state.selectedLayerIds,
        isolatedGroupId: state.isolatedGroupId,
        isolatedLayerIds: state.isolatedLayerIds,
        collapsedGroups: state.collapsedGroups,
        historyPast: state.historyPast,
        historyFuture: state.historyFuture,
        mode,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        ...(nextDoc !== state.document ? { exportedSinceLastEdit: false } : {}),
      });

      return {
        tabs: nextTabs,
        mode,
        document: nextDoc,
        layers: nextLayers,
        auditReport: nextAudit,
        seamAuditReport: nextSeamAudit,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        playback:
          mode === 'vector'
            ? { ...state.playback, isPlaying: false, currentTime: 0 }
            : state.playback,
      };
    });
  },

  setLeftTab: (leftTab) => set({ leftTab }),
  setRightDockTab: (rightDockTab) => set({ rightDockTab }),
  toggleAllPanels: () =>
    set((state) => ({
      showLeftRail: false,
      showRightDock: !state.showRightDock,
    })),
  toggleRightDock: () => set((state) => ({ showRightDock: !state.showRightDock })),
  setShowRightDock: (showRightDock) => set({ showRightDock }),
  toggleGrid: () => set((state) => ({ showGrid: !state.showGrid })),
  toggleSnapToGrid: () =>
    set((state) => ({
      snapToGrid: !state.snapToGrid,
      // Auto-reveal grid when user enables Snap to Grid so alignment grid is immediately visible
      showGrid: !state.snapToGrid ? true : state.showGrid,
    })),
  setGridSize: (size) => set({ gridSize: Math.max(10, Math.min(500, Math.round(size))) }),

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

  setIsolatedGroupId: (isolatedGroupId) =>
    set({
      isolatedGroupId,
      isolatedLayerIds: isolatedGroupId ? [isolatedGroupId] : [],
    }),

  toggleSoloLayer: (layerId) =>
    set((state) => {
      const exists = state.isolatedLayerIds.includes(layerId);
      const next = exists
        ? state.isolatedLayerIds.filter((id) => id !== layerId)
        : [...state.isolatedLayerIds, layerId];
      const nextGroup =
        next.length === 1 && state.layers.find((l) => l.id === next[0])?.isGroup
          ? next[0]
          : null;
      return {
        isolatedLayerIds: next,
        isolatedGroupId: nextGroup,
      };
    }),

  setIsolatedLayerIds: (layerIds) =>
    set((state) => {
      const unique = Array.from(new Set(layerIds.filter(Boolean)));
      const nextGroup =
        unique.length === 1 && state.layers.find((l) => l.id === unique[0])?.isGroup
          ? unique[0]
          : null;
      return {
        isolatedLayerIds: unique,
        isolatedGroupId: nextGroup,
      };
    }),

  setSoloBackdrop: (backdrop) => {
    const trimmed = backdrop.trim();
    if (trimmed.toLowerCase() === 'checkerboard') {
      set({ soloBackdrop: 'checkerboard' });
    } else if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      set({ soloBackdrop: trimmed.toUpperCase() });
    } else {
      set({ soloBackdrop: '#F1F5F9' });
    }
  },

  clearSoloLayers: () => set({ isolatedLayerIds: [], isolatedGroupId: null }),

  copyIsolatedShot: async (explicitLayerIds) => {
    const state = get();
    const targetIds = Array.from(
      new Set((explicitLayerIds && explicitLayerIds.length > 0 ? explicitLayerIds : state.isolatedLayerIds).filter(Boolean))
    );
    if (targetIds.length === 0) {
      state.showToast('Solo one or more layers first to copy an isolated shot');
      return false;
    }

    state.flushLiveReveal();
    const doc = state.document;
    const boxes = measureLiveLayerBoundingBoxes(doc);
    const boxMap = new Map(boxes.map((b) => [b.layerId, b]));

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const id of targetIds) {
      const liveBox = boxMap.get(id);
      const cached = state.layerBBoxes[id];
      const box =
        liveBox && (liveBox.width > 0 || liveBox.height > 0)
          ? liveBox
          : cached && (cached.width > 0 || cached.height > 0)
            ? cached
            : null;
      if (!box) continue;
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }

    let crop: { x: number; y: number; width: number; height: number } | undefined;
    if (Number.isFinite(minX) && Number.isFinite(minY) && maxX > minX && maxY > minY) {
      const span = Math.max(maxX - minX, maxY - minY);
      const pad = Math.max(40, Math.round(span * 0.08));
      const x = Math.max(0, Math.floor(minX - pad));
      const y = Math.max(0, Math.floor(minY - pad));
      const right = Math.min(doc.artboard.width, Math.ceil(maxX + pad));
      const bottom = Math.min(doc.artboard.height, Math.ceil(maxY + pad));
      if (right > x && bottom > y) {
        crop = {
          x,
          y,
          width: Math.max(8, right - x),
          height: Math.max(8, bottom - y),
        };
      }
    }

    try {
      const backdropOpts =
        state.soloBackdrop === 'checkerboard'
          ? { backdropMode: 'checkerboard' as const }
          : {
              backdropMode: 'solid' as const,
              backdropColor: state.soloBackdrop || '#F1F5F9',
            };
      const dataUrl = await defaultBrowserRenderAdapter.renderSnapshotBase64(doc, 1536, crop, {
        format: 'png',
        maxDim: 1536,
        isolateLayerIds: targetIds,
        ...backdropOpts,
      });
      if (!dataUrl || typeof navigator === 'undefined' || !navigator.clipboard?.write) {
        state.showToast('Clipboard write blocked — allow clipboard access in browser');
        return false;
      }
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const pngBlob = blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      const label =
        targetIds.length === 1
          ? state.layers.find((l) => l.id === targetIds[0])?.name || targetIds[0]
          : `${targetIds.length} layers`;
      state.showToast(`Isolated shot copied (${label}) — ready to paste`);
      return true;
    } catch {
      state.showToast('Failed to copy isolated shot to clipboard');
      return false;
    }
  },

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
      zoom: patch.zoom !== undefined ? Math.max(0.15, Math.min(12, patch.zoom)) : state.zoom,
      panX: patch.panX !== undefined ? patch.panX : state.panX,
      panY: patch.panY !== undefined ? patch.panY : state.panY,
    })),

  resetViewport: () => set({ zoom: 1, panX: 0, panY: 0 }),

  setPlaygroundOpen: (playgroundOpen) => set({ playgroundOpen }),

  setRawSvgOpen: (rawSvgOpen) => set({ rawSvgOpen }),

  setExportOpen: (exportOpen) => {
    if (exportOpen) {
      stopLiveRevealTimer();
      set({ exportOpen: true, hiddenRevealLayerIds: [] });
    } else {
      set({ exportOpen: false });
    }
  },

  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),

  setGalleryOpen: (galleryOpen) => {
    set({ galleryOpen });
    if (galleryOpen) {
      // Flush active tab so thumbnail & timestamp in Gallery are always 100% current
      const curDoc = get().document;
      void persistDocumentImmediately(curDoc).then(() => get().refreshGallery());
    }
  },

  setLiveRevealEnabled: (liveRevealEnabled) => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LIVE_REVEAL_ENABLED_STORAGE_KEY, liveRevealEnabled ? 'true' : 'false');
      } catch {
        // Ignore storage write errors
      }
    }
    if (!liveRevealEnabled) {
      stopLiveRevealTimer();
      set({ liveRevealEnabled: false, hiddenRevealLayerIds: [] });
    } else {
      set({ liveRevealEnabled: true });
    }
  },

  setLiveRevealDelayMs: (delayMs) => {
    const clamped = Math.max(30, Math.min(1000, Math.round(delayMs)));
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LIVE_REVEAL_DELAY_STORAGE_KEY, String(clamped));
      } catch {
        // Ignore storage write errors
      }
    }
    set({ liveRevealDelayMs: clamped });
    if (get().liveRevealEnabled && get().hiddenRevealLayerIds.length > 0) {
      scheduleNextLiveRevealTick();
    }
  },

  flushLiveReveal: () => {
    stopLiveRevealTimer();
    if (get().hiddenRevealLayerIds.length > 0) {
      set({ hiddenRevealLayerIds: [] });
    }
  },

  clearCommandLog: () => set({ commandLog: [] }),

  openContextMenu: (x, y, layerId) => set({ contextMenu: { x, y, layerId } }),

  closeContextMenu: () => set({ contextMenu: null }),

  setPlayback: (patch) =>
    set((state) => ({
      playback: { ...state.playback, ...patch },
    })),

  setLayerBBoxes: (layerBBoxes) => set({ layerBBoxes }),

  refreshLiveAudit: () => {
    const doc = get().document;
    const auditReport = runConsistentAudit(doc);
    const seamAuditReport = runConsistentSeamAudit(doc);
    set({ auditReport, seamAuditReport });
  },

  showToast: (message) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastNotice: message });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      set({ toastNotice: null });
    }, 2600);
  },

  dismissInspectionBanner: () => set({ inspectionBanner: null }),

  openInspectionFolder: async () => {
    const res = await defaultBridgeAdapter.openInspectionFolder();
    if (!res.ok) {
      get().showToast(res.error || 'Could not open inspection-shots folder');
    }
  },

  toggleBridgeConnection: () => {
    const status = defaultBridgeAdapter.getStatus();
    if (status === 'connected' || status === 'connecting') {
      defaultBridgeAdapter.disconnect();
    } else {
      defaultBridgeAdapter.connect();
    }
  },

  setFollowAiLive: (enabled) => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(FOLLOW_AI_STORAGE_KEY, enabled ? 'true' : 'false');
      } catch {
        // Ignore storage write errors
      }
    }
    useWorkspaceStore.getState().setFollowAiGlobal(enabled);
    set({ followAiLive: enabled });
    if (enabled) {
      const state = get();
      if (
        state.aiActiveTabId &&
        state.aiActiveTabId !== state.activeTabId &&
        state.tabs.some((t) => t.id === state.aiActiveTabId)
      ) {
        state.switchDocumentTab(state.aiActiveTabId, { activateInUi: true });
      }
    }
  },

  recordAiTabActivity: (event) => {
    const state = get();
    const matchedTab = state.tabs.find((t) => t.id === event.tabId);
    const resolvedName = event.tabName?.trim() || matchedTab?.document.name || event.tabId;
    const normalized: AiTabActivityEvent = {
      tabId: event.tabId,
      tabName: resolvedName,
      action: event.action,
      timestamp: event.timestamp || Date.now(),
    };

    if (matchedTab && state.followAiLive && event.tabId !== state.activeTabId) {
      set({
        aiActiveTabId: event.tabId,
        aiLastActivity: normalized,
      });
      get().switchDocumentTab(event.tabId, { activateInUi: true });
      return;
    }

    set((prev) => ({
      aiActiveTabId: matchedTab ? event.tabId : prev.aiActiveTabId,
      aiLastActivity: normalized,
      ...(matchedTab && event.tabId !== prev.activeTabId
        ? {
            backgroundActivityTabIds: {
              ...prev.backgroundActivityTabIds,
              [event.tabId]: normalized.timestamp,
            },
          }
        : {}),
    }));
  },

  jumpToAiActiveTab: () => {
    const state = get();
    const targetId = state.aiLastActivity?.tabId ?? state.aiActiveTabId;
    if (!targetId) return;
    if (state.tabs.some((t) => t.id === targetId)) {
      state.switchDocumentTab(targetId, { activateInUi: true });
    }
  },

  createDocumentTab: (options) => {
    lastCoalescedHistory = null;
    const state = get();
    const activateInUi = options?.activateInUi !== false;
    const syncedTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: state.document,
      selectedLayerIds: state.selectedLayerIds,
      isolatedGroupId: state.isolatedGroupId,
      isolatedLayerIds: state.isolatedLayerIds,
      collapsedGroups: state.collapsedGroups,
      historyPast: state.historyPast,
      historyFuture: state.historyFuture,
      mode: state.mode,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });

    const requestedPresetObj = options?.preset ? ARTBOARD_PRESETS[options.preset] : undefined;
    const defaultPresetId: ArtboardPresetId = '16:9-4k';
    const defaultPresetObj = ARTBOARD_PRESETS[defaultPresetId];

    // Preserve explicit custom width/height OR requested preset dimensions without ever overwriting them;
    // when omitted, ALWAYS default strictly to 16:9-4k (5334x3000, 16 MP universal stock-safe size).
    const width = Math.max(
      100,
      Math.min(
        10000,
        Math.round(options?.width ?? requestedPresetObj?.width ?? defaultPresetObj.width)
      )
    );
    const height = Math.max(
      100,
      Math.min(
        10000,
        Math.round(options?.height ?? requestedPresetObj?.height ?? defaultPresetObj.height)
      )
    );

    const matchedPresetBySize = Object.values(ARTBOARD_PRESETS).find(
      (p) => p.category === 'stock' && p.width === width && p.height === height
    )?.id as ArtboardPresetId | undefined;

    const presetId: ArtboardPresetId =
      options?.preset && requestedPresetObj
        ? options.preset
        : matchedPresetBySize ?? defaultPresetId;

    const backgroundColor = options?.backgroundColor ?? '#0D1220';
    const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const nextIndex = syncedTabs.length + 1;
    const name = options?.name?.trim() || `Untitled ${nextIndex}`;
    const svgString = createBlankStudioSvg(width, height, backgroundColor, {
      isPattern: options?.isPattern,
    });

    const newDoc: StudioDocument = {
      id: docId,
      name,
      artboard: {
        preset: presetId,
        width,
        height,
        backgroundMode: 'solid',
        backgroundColor,
      },
      svgString,
      motions: {},
      lockedLayers: { BG_Backdrop: true },
      updatedAt: Date.now(),
    };

    const newMode: StudioMode = state.mode;
    const newTab: DocumentTabState = {
      id: docId,
      document: newDoc,
      selectedLayerIds: [],
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      historyPast: [],
      historyFuture: [],
      mode: newMode,
      zoom: 1,
      panX: 0,
      panY: 0,
      exportedSinceLastEdit: false,
      status: 'none',
    };

    // Keep blank tabs across reloads without publishing them to the gallery.
    projectGallery.rememberBlankTab(newDoc);
    const nextTabs = [...syncedTabs, newTab];

    if (!activateInUi) {
      projectGallery.saveOpenTabSession(
        nextTabs.map((t) => t.id),
        state.activeTabId
      );
      set({
        tabs: nextTabs,
        aiActiveTabId: newTab.id,
        aiLastActivity: {
          tabId: newTab.id,
          tabName: newDoc.name,
          action: 'create_document_tab',
          timestamp: Date.now(),
        },
        backgroundActivityTabIds: {
          ...state.backgroundActivityTabIds,
          [newTab.id]: Date.now(),
        },
      });
      return summarizeTab(newTab, state.activeTabId);
    }

    const layers = extractLayers(newDoc.svgString, newDoc.motions, newDoc.lockedLayers);
    const auditReport = runConsistentAudit(newDoc);
    const seamAuditReport = runConsistentSeamAudit(newDoc);
    stopLiveRevealTimer();
    projectGallery.saveOpenTabSession(
      nextTabs.map((t) => t.id),
      newTab.id
    );

    set({
      tabs: nextTabs,
      activeTabId: newTab.id,
      document: newDoc,
      layers,
      auditReport,
      seamAuditReport,
      hiddenRevealLayerIds: [],
      historyPast: [],
      historyFuture: [],
      selectedLayerIds: [],
      selectedLayerId: null,
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      mode: newMode,
      zoom: 1,
      panX: 0,
      panY: 0,
      contextMenu: null,
      playback: { ...state.playback, isPlaying: false, currentTime: 0 },
    });

    return summarizeTab(newTab, newTab.id);
  },

  switchDocumentTab: (tabId, options) => {
    lastCoalescedHistory = null;
    const state = get();
    const activateInUi = options?.activateInUi !== false;
    const syncedTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: state.document,
      selectedLayerIds: state.selectedLayerIds,
      isolatedGroupId: state.isolatedGroupId,
      isolatedLayerIds: state.isolatedLayerIds,
      collapsedGroups: state.collapsedGroups,
      historyPast: state.historyPast,
      historyFuture: state.historyFuture,
      mode: state.mode,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });

    const target = syncedTabs.find((t) => t.id === tabId);
    if (!target) {
      throw new Error(`Document tab "${tabId}" not found`);
    }

    if (!activateInUi) {
      set({
        tabs: syncedTabs,
        aiActiveTabId: target.id,
        aiLastActivity: {
          tabId: target.id,
          tabName: target.document.name,
          action: 'switch_document_tab',
          timestamp: Date.now(),
        },
        ...(target.id !== state.activeTabId
          ? {
              backgroundActivityTabIds: {
                ...state.backgroundActivityTabIds,
                [target.id]: Date.now(),
              },
            }
          : {}),
      });
      return summarizeTab(target, state.activeTabId);
    }

    const layers = extractLayers(
      target.document.svgString,
      target.document.motions,
      target.document.lockedLayers
    );
    const validSelected = target.selectedLayerIds.filter((id) =>
      layers.some((l) => l.id === id)
    );
    const auditReport = runConsistentAudit(target.document);
    const seamAuditReport = runConsistentSeamAudit(target.document);
    stopLiveRevealTimer();
    projectGallery.saveOpenTabSession(
      syncedTabs.map((t) => t.id),
      target.id
    );

    const nextBackgroundActivity = { ...state.backgroundActivityTabIds };
    delete nextBackgroundActivity[target.id];

    const shouldPauseFollowAi =
      options?.userInitiated === true && state.followAiLive && target.id !== state.activeTabId;
    if (shouldPauseFollowAi) {
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(FOLLOW_AI_STORAGE_KEY, 'false');
        } catch {
          // Ignore storage write errors
        }
      }
      useWorkspaceStore.getState().setFollowAiGlobal(false);
    }

    set({
      tabs: syncedTabs,
      activeTabId: target.id,
      ...(shouldPauseFollowAi ? { followAiLive: false } : {}),
      backgroundActivityTabIds: nextBackgroundActivity,
      document: target.document,
      layers,
      auditReport,
      seamAuditReport,
      hiddenRevealLayerIds: [],
      selectedLayerIds: validSelected,
      selectedLayerId: validSelected[validSelected.length - 1] ?? null,
      isolatedGroupId: target.isolatedGroupId,
      isolatedLayerIds: target.isolatedLayerIds ?? [],
      collapsedGroups: target.collapsedGroups,
      historyPast: target.historyPast,
      historyFuture: target.historyFuture,
      mode: target.mode,
      zoom: target.zoom,
      panX: target.panX,
      panY: target.panY,
      contextMenu: null,
      playback: { ...state.playback, isPlaying: false, currentTime: 0 },
    });

    return summarizeTab(target, target.id);
  },

  renameDocumentTab: (tabId, newName) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    set((state) => {
      let updatedDoc: StudioDocument | null = null;
      const nextTabs = state.tabs.map((t) => {
        if (t.id !== tabId) return t;
        const baseDoc = t.id === state.activeTabId ? state.document : t.document;
        updatedDoc = { ...baseDoc, name: trimmed, updatedAt: Date.now() };
        const nameChanged = baseDoc.name !== trimmed;
        return {
          ...t,
          document: updatedDoc,
          exportedSinceLastEdit: nameChanged ? false : t.exportedSinceLastEdit,
        };
      });
      const shouldPersist = Boolean(updatedDoc && !isDocumentEmpty(updatedDoc));
      if (updatedDoc && shouldPersist) {
        void persistDocumentImmediately(updatedDoc);
      }
      const nextAiLastActivity =
        state.aiLastActivity && state.aiLastActivity.tabId === tabId
          ? { ...state.aiLastActivity, tabName: trimmed }
          : state.aiLastActivity;
      return {
        tabs: nextTabs,
        aiLastActivity: nextAiLastActivity,
        ...(state.activeTabId === tabId && updatedDoc ? { document: updatedDoc } : {}),
        ...(updatedDoc && shouldPersist
          ? { galleryProjects: upsertGalleryList(state.galleryProjects, updatedDoc) }
          : {}),
      };
    });
  },

  markTabExported: (tabId) => {
    const exportedAt = Date.now();
    let docToPersist: StudioDocument | null = null;
    set((state) => {
      const targetId = tabId ?? state.activeTabId;
      const matchedTab = state.tabs.find((t) => t.id === targetId);
      if (matchedTab) {
        docToPersist = { ...matchedTab.document, exportedAt };
      } else {
        const matchedGallery = state.galleryProjects.find((p) => p.id === targetId);
        if (matchedGallery) {
          docToPersist = { ...matchedGallery, exportedAt };
        }
      }
      return {
        tabs: state.tabs.map((t) =>
          t.id === targetId
            ? {
                ...t,
                document: docToPersist && t.id === targetId ? docToPersist : t.document,
                exportedSinceLastEdit: true,
                status: 'none' as TabStatus,
              }
            : t
        ),
        ...(state.activeTabId === targetId && docToPersist ? { document: docToPersist } : {}),
        ...(docToPersist
          ? { galleryProjects: upsertGalleryList(state.galleryProjects, docToPersist) }
          : {}),
      };
    });
    if (docToPersist) {
      void projectGallery.saveProject(docToPersist);
    }
  },

  setDocumentTabStatus: (params) => {
    const state = get();
    const targetSet = new Set<string>();
    if (Array.isArray(params.tabIds)) {
      for (const id of params.tabIds) {
        if (typeof id === 'string' && id.trim()) targetSet.add(id.trim());
      }
    }
    if (typeof params.tabId === 'string' && params.tabId.trim()) {
      targetSet.add(params.tabId.trim());
    }
    if (targetSet.size === 0 && state.activeTabId) {
      targetSet.add(state.activeTabId);
    }

    const updatedTabIds: string[] = [];
    const nextTabs = state.tabs.map((t) => {
      if (!targetSet.has(t.id)) return t;
      updatedTabIds.push(t.id);
      return t.status === params.status ? t : { ...t, status: params.status };
    });

    if (updatedTabIds.length > 0) {
      set({ tabs: nextTabs });
    }

    const updated = get();
    return {
      updatedTabIds,
      status: params.status,
      tabs: updated.tabs.map((t) =>
        summarizeTab(
          t.id === updated.activeTabId ? { ...t, document: updated.document } : t,
          updated.activeTabId
        )
      ),
    };
  },

  moveDocumentTab: (tabId, toIndex) => {
    const res = get().reorderDocumentTabs({ tabId, toIndex });
    return res.tabs;
  },

  reorderDocumentTabs: (options) => {
    const state = get();
    const current = state.tabs;
    const statusTargetIds = new Set<string>();
    if (options.status) {
      for (const id of options.moveToFront ?? []) statusTargetIds.add(id);
      for (const id of options.moveToBack ?? []) statusTargetIds.add(id);
      for (const id of options.tabIds ?? []) statusTargetIds.add(id);
      if (options.tabId) statusTargetIds.add(options.tabId);
    }

    const byId = new Map(current.map((t) => [t.id, t]));
    let next = [...current];

    if (current.length > 1) {
      // 1. Explicit full or partial ordering: listed IDs come first in exact order, remaining stay in relative order
      if (Array.isArray(options.tabIds) && options.tabIds.length > 0) {
        const seen = new Set<string>();
        const ordered: DocumentTabState[] = [];
        for (const id of options.tabIds) {
          const found = byId.get(id);
          if (found && !seen.has(id)) {
            ordered.push(found);
            seen.add(id);
          }
        }
        for (const t of next) {
          if (!seen.has(t.id)) {
            ordered.push(t);
          }
        }
        next = ordered;
      }

      // 2. Move specific tabs to the front (leftmost positions) in the exact requested order
      if (Array.isArray(options.moveToFront) && options.moveToFront.length > 0) {
        const frontSet = new Set<string>();
        const frontTabs: DocumentTabState[] = [];
        for (const id of options.moveToFront) {
          const found = byId.get(id);
          if (found && !frontSet.has(id)) {
            frontTabs.push(found);
            frontSet.add(id);
          }
        }
        if (frontTabs.length > 0) {
          next = [...frontTabs, ...next.filter((t) => !frontSet.has(t.id))];
        }
      }

      // 3. Move specific tabs to the back (rightmost positions) in the exact requested order
      if (Array.isArray(options.moveToBack) && options.moveToBack.length > 0) {
        const backSet = new Set<string>();
        const backTabs: DocumentTabState[] = [];
        for (const id of options.moveToBack) {
          const found = byId.get(id);
          if (found && !backSet.has(id)) {
            backTabs.push(found);
            backSet.add(id);
          }
        }
        if (backTabs.length > 0) {
          next = [...next.filter((t) => !backSet.has(t.id)), ...backTabs];
        }
      }

      // 4. Move a single tab to an exact clamped 0-based index
      if (options.tabId && typeof options.toIndex === 'number' && Number.isFinite(options.toIndex)) {
        const fromIdx = next.findIndex((t) => t.id === options.tabId);
        if (fromIdx !== -1) {
          const clamped = Math.max(0, Math.min(next.length - 1, Math.trunc(options.toIndex)));
          if (fromIdx !== clamped) {
            const [moved] = next.splice(fromIdx, 1);
            next.splice(clamped, 0, moved);
          }
        }
      }
    }

    // 5. Optional semantic status update applied cleanly to the moved tabs in the same call
    let statusChanged = false;
    if (options.status && statusTargetIds.size > 0) {
      next = next.map((t) => {
        if (!statusTargetIds.has(t.id) || t.status === options.status) return t;
        statusChanged = true;
        return { ...t, status: options.status! };
      });
    }

    const orderChanged = next.some((t, i) => t.id !== current[i]?.id);
    if (orderChanged || statusChanged) {
      set({ tabs: next });
    }

    const updated = get();
    return {
      count: updated.tabs.length,
      activeTabId: updated.activeTabId,
      tabs: updated.tabs.map((t) =>
        summarizeTab(
          t.id === updated.activeTabId ? { ...t, document: updated.document } : t,
          updated.activeTabId
        )
      ),
    };
  },

  closeDocumentTab: (tabId) => {
    lastCoalescedHistory = null;
    const state = get();
    const idx = state.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;

    const closingDoc = tabId === state.activeTabId ? state.document : state.tabs[idx].document;
    const closingIsEmpty = isDocumentEmpty(closingDoc);
    let nextGallery: StudioDocument[];

    if (closingIsEmpty) {
      // Never save an untouched empty tab to the Gallery when closing it.
      cancelScheduledPersistDocument(closingDoc.id);
      void projectGallery.deleteProject(closingDoc.id);
      nextGallery = state.galleryProjects.filter((p) => p.id !== closingDoc.id);
    } else {
      // Closing a non-empty tab NEVER deletes the project from the IndexedDB Gallery.
      // Flush the closing tab's latest state so it remains safely archived in the Gallery.
      void persistDocumentImmediately(closingDoc);
      nextGallery = upsertGalleryList(state.galleryProjects, closingDoc);
    }

    const nextBackgroundActivity = { ...state.backgroundActivityTabIds };
    delete nextBackgroundActivity[tabId];
    const nextAiActiveTabId = state.aiActiveTabId === tabId ? null : state.aiActiveTabId;
    const nextAiLastActivity =
      state.aiLastActivity?.tabId === tabId ? null : state.aiLastActivity;

    const remaining = state.tabs.filter((t) => t.id !== tabId);

    if (remaining.length === 0) {
      // Always keep at least one blank tab open (do NOT insert blank tab into Gallery until drawn on)
      const width = ARTBOARD_PRESETS['16:9-4k'].width;
      const height = ARTBOARD_PRESETS['16:9-4k'].height;
      const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const blankDoc: StudioDocument = {
        id: docId,
        name: 'Untitled 1',
        artboard: {
          preset: '16:9-4k',
          width,
          height,
          backgroundMode: 'solid',
          backgroundColor: '#0D1220',
        },
        svgString: createBlankStudioSvg(width, height, '#0D1220'),
        motions: {},
        lockedLayers: { BG_Backdrop: true },
        updatedAt: Date.now(),
      };
      const blankTab = makeTabFromDocument(blankDoc);
      const layers = extractLayers(blankDoc.svgString, blankDoc.motions, blankDoc.lockedLayers);
      projectGallery.saveOpenTabSession([blankTab.id], blankTab.id);
      stopLiveRevealTimer();
      set({
        tabs: [blankTab],
        activeTabId: blankTab.id,
        aiActiveTabId: nextAiActiveTabId,
        aiLastActivity: nextAiLastActivity,
        backgroundActivityTabIds: {},
        document: blankDoc,
        layers,
        auditReport: runConsistentAudit(blankDoc),
        seamAuditReport: runConsistentSeamAudit(blankDoc),
        hiddenRevealLayerIds: [],
        historyPast: [],
        historyFuture: [],
        selectedLayerIds: [],
        selectedLayerId: null,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        collapsedGroups: {},
        mode: 'vector',
        zoom: 1,
        panX: 0,
        panY: 0,
        contextMenu: null,
        galleryProjects: nextGallery,
      });
      return;
    }

    if (state.activeTabId !== tabId) {
      projectGallery.saveOpenTabSession(
        remaining.map((t) => t.id),
        state.activeTabId
      );
      set({
        tabs: remaining,
        galleryProjects: nextGallery,
        backgroundActivityTabIds: nextBackgroundActivity,
        aiActiveTabId: nextAiActiveTabId,
        aiLastActivity: nextAiLastActivity,
      });
      return;
    }

    const nextActive = remaining[Math.max(0, idx - 1)];
    const layers = extractLayers(
      nextActive.document.svgString,
      nextActive.document.motions,
      nextActive.document.lockedLayers
    );
    const validSelected = nextActive.selectedLayerIds.filter((id) =>
      layers.some((l) => l.id === id)
    );
    projectGallery.saveOpenTabSession(
      remaining.map((t) => t.id),
      nextActive.id
    );
    stopLiveRevealTimer();
    set({
      tabs: remaining,
      activeTabId: nextActive.id,
      aiActiveTabId: nextAiActiveTabId,
      aiLastActivity: nextAiLastActivity,
      backgroundActivityTabIds: nextBackgroundActivity,
      document: nextActive.document,
      layers,
      auditReport: runConsistentAudit(nextActive.document),
      seamAuditReport: runConsistentSeamAudit(nextActive.document),
      hiddenRevealLayerIds: [],
      selectedLayerIds: validSelected,
      selectedLayerId: validSelected[validSelected.length - 1] ?? null,
      isolatedGroupId: nextActive.isolatedGroupId,
      isolatedLayerIds: nextActive.isolatedLayerIds ?? [],
      collapsedGroups: nextActive.collapsedGroups,
      historyPast: nextActive.historyPast,
      historyFuture: nextActive.historyFuture,
      mode: nextActive.mode,
      zoom: nextActive.zoom,
      panX: nextActive.panX,
      panY: nextActive.panY,
      contextMenu: null,
      galleryProjects: nextGallery,
    });
  },

  deleteDocumentTab: (tabId) => {
    const before = get();
    if (!before.tabs.some((t) => t.id === tabId)) {
      throw new Error(`Document tab "${tabId}" not found`);
    }
    before.closeDocumentTab(tabId);
    const after = get();
    const tabs = after.listDocumentTabs();
    return {
      deletedTabId: tabId,
      activeTabId: after.activeTabId,
      remainingCount: tabs.length,
      tabs,
    };
  },

  listDocumentTabs: () => {
    const state = get();
    const synced = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: state.document,
      selectedLayerIds: state.selectedLayerIds,
      isolatedGroupId: state.isolatedGroupId,
      isolatedLayerIds: state.isolatedLayerIds,
      collapsedGroups: state.collapsedGroups,
      historyPast: state.historyPast,
      historyFuture: state.historyFuture,
      mode: state.mode,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });
    return synced.map((t) => summarizeTab(t, state.activeTabId));
  },

  importSvgAsNewTab: (filename, rawSvg) => {
    const cleaned = sanitizeSvgMarkup(rawSvg);
    const { svg } = parseSvgRoot(cleaned);
    const { width, height } = getViewBoxDimensions(svg);
    const safeW = Math.max(100, Math.min(10000, Math.round(width)));
    const safeH = Math.max(100, Math.min(10000, Math.round(height)));
    const normalized = ensureValidStudioSvg(cleaned, safeW, safeH);
    const title = filename.replace(/\.svg$/i, '').trim() || 'Imported SVG';

    // Detect artboard background hex if first layer has a full-canvas solid rect
    let detectedBg = '#0D1220';
    try {
      const { svg: normSvg } = parseSvgRoot(normalized);
      const firstRect = normSvg.querySelector('g > rect');
      const fill = firstRect?.getAttribute('fill')?.trim() || '';
      const rw = parseFloat(firstRect?.getAttribute('width') || '0');
      const rh = parseFloat(firstRect?.getAttribute('height') || '0');
      if (/^#[0-9a-fA-F]{6}$/.test(fill) && rw >= safeW * 0.95 && rh >= safeH * 0.95) {
        detectedBg = fill;
      }
    } catch {
      // Fall back to default studio backdrop color
    }

    lastCoalescedHistory = null;
    const state = get();
    const syncedTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: state.document,
      selectedLayerIds: state.selectedLayerIds,
      isolatedGroupId: state.isolatedGroupId,
      isolatedLayerIds: state.isolatedLayerIds,
      collapsedGroups: state.collapsedGroups,
      historyPast: state.historyPast,
      historyFuture: state.historyFuture,
      mode: state.mode,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });

    const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const newDoc: StudioDocument = {
      id: docId,
      name: title,
      artboard: {
        preset: safeW === safeH ? '1:1-3k' : safeH > safeW ? '9:16-4k' : '16:9-4k',
        width: safeW,
        height: safeH,
        backgroundMode: 'solid',
        backgroundColor: detectedBg,
      },
      svgString: normalized,
      motions: {},
      lockedLayers: {},
      updatedAt: Date.now(),
    };

    const newTab = makeTabFromDocument(newDoc);
    const layers = extractLayers(newDoc.svgString, newDoc.motions, newDoc.lockedLayers);
    void persistDocumentImmediately(newDoc);
    const nextTabs = [...syncedTabs, newTab];
    projectGallery.saveOpenTabSession(
      nextTabs.map((t) => t.id),
      newTab.id
    );

    stopLiveRevealTimer();
    set({
      tabs: nextTabs,
      activeTabId: newTab.id,
      document: newDoc,
      layers,
      auditReport: runConsistentAudit(newDoc),
      seamAuditReport: runConsistentSeamAudit(newDoc),
      hiddenRevealLayerIds: [],
      historyPast: [],
      historyFuture: [],
      selectedLayerIds: newTab.selectedLayerIds,
      selectedLayerId:
        newTab.selectedLayerIds[newTab.selectedLayerIds.length - 1] ?? null,
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      mode: 'vector',
      zoom: 1,
      panX: 0,
      panY: 0,
      contextMenu: null,
      galleryProjects: upsertGalleryList(state.galleryProjects, newDoc),
    });
    get().showToast(`Imported "${title}" (${layers.length} layer${layers.length === 1 ? '' : 's'})`);
  },

  copySelectedLayers: () => {
    const state = get();
    if (state.selectedLayerIds.length === 0) return 0;

    // Exclude descendants of any other selected group so copying a group doesn't duplicate its children
    const selectedSet = new Set(state.selectedLayerIds);
    const layerById = new Map(state.layers.map((l) => [l.id, l]));
    const topIds = state.selectedLayerIds.filter((id) => {
      let parentId = layerById.get(id)?.parentId ?? null;
      while (parentId) {
        if (selectedSet.has(parentId)) return false;
        parentId = layerById.get(parentId)?.parentId ?? null;
      }
      return true;
    });

    const defsSvg = extractDefsMarkup(state.document.svgString);
    const items: ClipboardLayerItem[] = [];
    for (const id of topIds) {
      const details = getLayerSvgDetails(state.document.svgString, id);
      const meta = layerById.get(id);
      if (!details || !meta) continue;
      items.push({
        id: details.id,
        name: details.name,
        outerSvg: details.outerSvg,
        defsSvg,
        motion: meta.motion,
      });
    }

    if (items.length === 0) return 0;
    set({
      clipboardLayers: items,
      clipboardSourceTabId: state.activeTabId,
    });
    get().showToast(`Copied ${items.length} layer${items.length === 1 ? '' : 's'}`);
    return items.length;
  },

  pasteClipboardLayers: async () => {
    const state = get();
    if (state.clipboardLayers.length === 0) return [];

    const sameTab = state.clipboardSourceTabId === state.activeTabId;
    const offset = sameTab
      ? Math.round(Math.min(state.document.artboard.width, state.document.artboard.height) * 0.025)
      : 0;

    const pastedIds: string[] = [];
    await get().runAtomicAction(() => {
      const cur = get();
      let workingSvg = cur.document.svgString;
      const nextMotions = { ...cur.document.motions };

      for (const item of cur.clipboardLayers) {
        const res = pasteLayerMarkupSvg(workingSvg, item, {
          offsetX: offset,
          offsetY: offset,
          parentId: cur.isolatedGroupId,
        });
        if (res.pastedLayerId) {
          workingSvg = res.svgString;
          pastedIds.push(res.pastedLayerId);
          if (item.motion && item.motion.enabled) {
            nextMotions[res.pastedLayerId] = { ...item.motion };
          }
        }
      }

      if (pastedIds.length > 0) {
        const nextDoc: StudioDocument = {
          ...cur.document,
          svgString: workingSvg,
          motions: nextMotions,
          updatedAt: Date.now(),
        };
        const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        const auditReport = runConsistentAudit(nextDoc);
        const seamAuditReport = runConsistentSeamAudit(nextDoc);
        schedulePersistDocument(nextDoc);
        const nextTabs = syncActiveTabInList(cur.tabs, cur.activeTabId, {
          document: nextDoc,
          selectedLayerIds: pastedIds,
          isolatedGroupId: cur.isolatedGroupId,
          isolatedLayerIds: cur.isolatedLayerIds,
          collapsedGroups: cur.collapsedGroups,
          historyPast: cur.historyPast,
          historyFuture: cur.historyFuture,
          mode: cur.mode,
          zoom: cur.zoom,
          panX: cur.panX,
          panY: cur.panY,
          exportedSinceLastEdit: false,
        });
        set({
          tabs: nextTabs,
          document: nextDoc,
          layers,
          auditReport,
          seamAuditReport,
          selectedLayerIds: pastedIds,
          selectedLayerId: pastedIds[pastedIds.length - 1] ?? null,
          galleryProjects: upsertGalleryList(cur.galleryProjects, nextDoc),
        });
      }
    });

    if (pastedIds.length > 0) {
      get().showToast(`Pasted ${pastedIds.length} layer${pastedIds.length === 1 ? '' : 's'}`);
    }
    return pastedIds;
  },

  refreshGallery: async () => {
    const projects = await projectGallery.listProjects();
    set({ galleryProjects: projects });
  },

  openProjectInTab: async (projectId, options) => {
    const activateInUi = options?.activateInUi ?? true;
    const state = get();
    const existingTab = state.tabs.find((t) => t.id === projectId);
    if (existingTab) {
      const latestDoc =
        existingTab.id === state.activeTabId ? state.document : existingTab.document;
      if (activateInUi) {
        get().switchDocumentTab(projectId);
        set({ galleryOpen: false });
      } else {
        set((cur) => ({
          aiActiveTabId: existingTab.id,
          aiLastActivity: {
            tabId: existingTab.id,
            tabName: latestDoc.name,
            action: 'open_gallery_project',
            timestamp: Date.now(),
          },
          ...(existingTab.id !== cur.activeTabId
            ? {
                backgroundActivityTabIds: {
                  ...cur.backgroundActivityTabIds,
                  [existingTab.id]: Date.now(),
                },
              }
            : {}),
        }));
      }
      const nextActiveId = get().activeTabId;
      return {
        tab: summarizeTab({ ...existingTab, document: latestDoc }, nextActiveId),
        wasAlreadyOpen: true,
      };
    }

    const doc =
      state.galleryProjects.find((p) => p.id === projectId) ??
      (await projectGallery.getProject(projectId));
    if (!doc) {
      if (activateInUi) {
        get().showToast('Project could not be found in Gallery');
      }
      return null;
    }

    const syncedTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: state.document,
      selectedLayerIds: state.selectedLayerIds,
      isolatedGroupId: state.isolatedGroupId,
      isolatedLayerIds: state.isolatedLayerIds,
      collapsedGroups: state.collapsedGroups,
      historyPast: state.historyPast,
      historyFuture: state.historyFuture,
      mode: state.mode,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });

    const reopenedTab = makeTabFromDocument(doc);
    const nextTabs = [...syncedTabs, reopenedTab];

    if (!activateInUi) {
      projectGallery.saveOpenTabSession(
        nextTabs.map((t) => t.id),
        state.activeTabId
      );
      set((cur) => ({
        tabs: nextTabs,
        galleryProjects: upsertGalleryList(cur.galleryProjects, doc),
        aiActiveTabId: reopenedTab.id,
        aiLastActivity: {
          tabId: reopenedTab.id,
          tabName: doc.name,
          action: 'open_gallery_project',
          timestamp: Date.now(),
        },
        backgroundActivityTabIds: {
          ...cur.backgroundActivityTabIds,
          [reopenedTab.id]: Date.now(),
        },
      }));
      return {
        tab: summarizeTab(reopenedTab, state.activeTabId),
        wasAlreadyOpen: false,
      };
    }

    lastCoalescedHistory = null;
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    const auditReport = runConsistentAudit(doc);
    const seamAuditReport = runConsistentSeamAudit(doc);
    stopLiveRevealTimer();
    projectGallery.saveOpenTabSession(
      nextTabs.map((t) => t.id),
      reopenedTab.id
    );

    set({
      tabs: nextTabs,
      activeTabId: reopenedTab.id,
      document: doc,
      galleryProjects: upsertGalleryList(state.galleryProjects, doc),
      layers,
      auditReport,
      seamAuditReport,
      hiddenRevealLayerIds: [],
      historyPast: [],
      historyFuture: [],
      selectedLayerIds: reopenedTab.selectedLayerIds,
      selectedLayerId:
        reopenedTab.selectedLayerIds[reopenedTab.selectedLayerIds.length - 1] ?? null,
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      mode: reopenedTab.mode,
      zoom: 1,
      panX: 0,
      panY: 0,
      contextMenu: null,
      galleryOpen: false,
      playback: { ...state.playback, isPlaying: false, currentTime: 0 },
    });
    get().showToast(`Opened "${doc.name}"`);
    return {
      tab: summarizeTab(reopenedTab, reopenedTab.id),
      wasAlreadyOpen: false,
    };
  },

  duplicateGalleryProject: async (projectId) => {
    const state = get();
    const openTab = state.tabs.find((t) => t.id === projectId);
    if (openTab) {
      const latestDoc = openTab.id === state.activeTabId ? state.document : openTab.document;
      await persistDocumentImmediately(latestDoc);
    }

    const copy = await projectGallery.duplicateProject(projectId);
    if (!copy) return null;

    set((s) => ({
      galleryProjects: upsertGalleryList(s.galleryProjects, copy),
    }));
    get().showToast(`Duplicated "${copy.name}"`);
    return copy;
  },

  deleteGalleryProject: async (projectId) => {
    const timer = saveTimersByDocId.get(projectId);
    if (timer) {
      clearTimeout(timer);
      saveTimersByDocId.delete(projectId);
    }
    await projectGallery.deleteProject(projectId);

    const state = get();
    const nextGallery = state.galleryProjects.filter((p) => p.id !== projectId);
    const nextBackgroundActivity = { ...state.backgroundActivityTabIds };
    delete nextBackgroundActivity[projectId];
    const nextAiActiveTabId = state.aiActiveTabId === projectId ? null : state.aiActiveTabId;
    const nextAiLastActivity =
      state.aiLastActivity?.tabId === projectId ? null : state.aiLastActivity;

    const tabIdx = state.tabs.findIndex((t) => t.id === projectId);

    if (tabIdx === -1) {
      set({
        galleryProjects: nextGallery,
        aiActiveTabId: nextAiActiveTabId,
        aiLastActivity: nextAiLastActivity,
        backgroundActivityTabIds: nextBackgroundActivity,
      });
      get().showToast('Project deleted from Gallery');
      return;
    }

    const remaining = state.tabs.filter((t) => t.id !== projectId);
    if (remaining.length === 0) {
      const width = ARTBOARD_PRESETS['16:9-4k'].width;
      const height = ARTBOARD_PRESETS['16:9-4k'].height;
      const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const blankDoc: StudioDocument = {
        id: docId,
        name: 'Untitled 1',
        artboard: {
          preset: '16:9-4k',
          width,
          height,
          backgroundMode: 'solid',
          backgroundColor: '#0D1220',
        },
        svgString: createBlankStudioSvg(width, height, '#0D1220'),
        motions: {},
        lockedLayers: { BG_Backdrop: true },
        updatedAt: Date.now(),
      };
      const blankTab = makeTabFromDocument(blankDoc);
      const layers = extractLayers(blankDoc.svgString, blankDoc.motions, blankDoc.lockedLayers);
      projectGallery.saveOpenTabSession([blankTab.id], blankTab.id);
      stopLiveRevealTimer();
      set({
        tabs: [blankTab],
        activeTabId: blankTab.id,
        aiActiveTabId: nextAiActiveTabId,
        aiLastActivity: nextAiLastActivity,
        backgroundActivityTabIds: {},
        document: blankDoc,
        layers,
        auditReport: runConsistentAudit(blankDoc),
        seamAuditReport: runConsistentSeamAudit(blankDoc),
        hiddenRevealLayerIds: [],
        historyPast: [],
        historyFuture: [],
        selectedLayerIds: [],
        selectedLayerId: null,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        collapsedGroups: {},
        mode: 'vector',
        zoom: 1,
        panX: 0,
        panY: 0,
        contextMenu: null,
        galleryProjects: nextGallery,
      });
      get().showToast('Project deleted from Gallery');
      return;
    }

    if (state.activeTabId !== projectId) {
      projectGallery.saveOpenTabSession(
        remaining.map((t) => t.id),
        state.activeTabId
      );
      set({
        tabs: remaining,
        galleryProjects: nextGallery,
        aiActiveTabId: nextAiActiveTabId,
        aiLastActivity: nextAiLastActivity,
        backgroundActivityTabIds: nextBackgroundActivity,
      });
      get().showToast('Project deleted from Gallery');
      return;
    }

    const nextActive = remaining[Math.max(0, tabIdx - 1)];
    const layers = extractLayers(
      nextActive.document.svgString,
      nextActive.document.motions,
      nextActive.document.lockedLayers
    );
    const validSelected = nextActive.selectedLayerIds.filter((id) =>
      layers.some((l) => l.id === id)
    );
    projectGallery.saveOpenTabSession(
      remaining.map((t) => t.id),
      nextActive.id
    );
    stopLiveRevealTimer();
    set({
      tabs: remaining,
      activeTabId: nextActive.id,
      aiActiveTabId: nextAiActiveTabId,
      aiLastActivity: nextAiLastActivity,
      backgroundActivityTabIds: nextBackgroundActivity,
      document: nextActive.document,
      layers,
      auditReport: runConsistentAudit(nextActive.document),
      seamAuditReport: runConsistentSeamAudit(nextActive.document),
      hiddenRevealLayerIds: [],
      selectedLayerIds: validSelected,
      selectedLayerId: validSelected[validSelected.length - 1] ?? null,
      isolatedGroupId: nextActive.isolatedGroupId,
      isolatedLayerIds: nextActive.isolatedLayerIds ?? [],
      collapsedGroups: nextActive.collapsedGroups,
      historyPast: nextActive.historyPast,
      historyFuture: nextActive.historyFuture,
      mode: nextActive.mode,
      zoom: nextActive.zoom,
      panX: nextActive.panX,
      panY: nextActive.panY,
      contextMenu: null,
      galleryProjects: nextGallery,
    });
    get().showToast('Project deleted from Gallery');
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

  exportBackupJson: async () => {
    // Ensure current active tab state is persisted right before exporting backup
    const state = get();
    await persistDocumentImmediately(state.document);
    return defaultStorageAdapter.exportBackupJson();
  },

  importBackupJson: async (json) => {
    const res = await defaultStorageAdapter.importBackupJson(json);
    await get().refreshLibrary();
    const projects = await projectGallery.listProjects();
    if (projects.length > 0) {
      const loadedTabs = projects.slice(0, 5).map((proj) => makeTabFromDocument(proj));
      const activeTab = loadedTabs[0];
      const layers = extractLayers(
        activeTab.document.svgString,
        activeTab.document.motions,
        activeTab.document.lockedLayers
      );
      const auditReport = runConsistentAudit(activeTab.document);
      const seamAuditReport = runConsistentSeamAudit(activeTab.document);
      projectGallery.saveOpenTabSession(
        loadedTabs.map((t) => t.id),
        activeTab.id
      );
      lastCoalescedHistory = null;
      stopLiveRevealTimer();
      set({
        tabs: loadedTabs,
        activeTabId: activeTab.id,
        mode: activeTab.mode,
        document: activeTab.document,
        layers,
        auditReport,
        seamAuditReport,
        hiddenRevealLayerIds: [],
        historyPast: [],
        historyFuture: [],
        selectedLayerIds: activeTab.selectedLayerIds,
        selectedLayerId:
          activeTab.selectedLayerIds[activeTab.selectedLayerIds.length - 1] ?? null,
        isolatedGroupId: null,
        isolatedLayerIds: [],
        collapsedGroups: {},
        galleryProjects: projects,
      });
    }
    return res;
  },

  resetToDefaultComposition: () => {
    lastCoalescedHistory = null;
    const state = get();
    const fresh = {
      ...createDefaultStudioDocument(),
      id: state.document.id,
      name: state.document.name,
    };
    const layers = extractLayers(fresh.svgString, fresh.motions, fresh.lockedLayers);
    const auditReport = runConsistentAudit(fresh);
    const seamAuditReport = runConsistentSeamAudit(fresh);
    stopLiveRevealTimer();
    schedulePersistDocument(fresh);
    const nextPast = [...state.historyPast.slice(-(MAX_HISTORY - 1)), makeHistorySnapshot(state)];
    const nextTabs = syncActiveTabInList(state.tabs, state.activeTabId, {
      document: fresh,
      selectedLayerIds: ['Focal_Core'],
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      historyPast: nextPast,
      historyFuture: [],
      mode: 'vector',
      zoom: 1,
      panX: 0,
      panY: 0,
      exportedSinceLastEdit: false,
    });
    set({
      tabs: nextTabs,
      mode: 'vector',
      document: fresh,
      layers,
      auditReport,
      seamAuditReport,
      hiddenRevealLayerIds: [],
      historyPast: nextPast,
      historyFuture: [],
      selectedLayerIds: ['Focal_Core'],
      selectedLayerId: 'Focal_Core',
      isolatedGroupId: null,
      isolatedLayerIds: [],
      collapsedGroups: {},
      activeTool: 'select',
      zoom: 1,
      panX: 0,
      panY: 0,
      contextMenu: null,
      galleryProjects: upsertGalleryList(state.galleryProjects, fresh),
      playback: { ...state.playback, isPlaying: false, currentTime: 0 },
    });
  },

  getActiveRenderAdapter: () => defaultBrowserRenderAdapter,
}));

useWorkspaceStore.subscribe((state, prevState) => {
  if (state.followAiRevision === prevState.followAiRevision) return;
  const next = state.followAiGlobal;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(FOLLOW_AI_STORAGE_KEY, next ? 'true' : 'false');
    } catch {
      // Ignore storage write errors
    }
  }
  const cur = useStudioStore.getState();
  if (cur.followAiLive !== next) {
    useStudioStore.setState({ followAiLive: next });
  }
  if (
    next &&
    cur.aiActiveTabId &&
    cur.aiActiveTabId !== cur.activeTabId &&
    cur.tabs.some((t) => t.id === cur.aiActiveTabId)
  ) {
    cur.switchDocumentTab(cur.aiActiveTabId, { activateInUi: true });
  }
});
