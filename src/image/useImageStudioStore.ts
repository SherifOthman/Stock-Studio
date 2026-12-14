import { create } from 'zustand';
import { triggerBlobDownload } from '../adapters/renderAdapter';
import {
  isStudioAlertsEnabled,
  notifyStudioEvent,
} from '../utils/studioNotifications';
import { defaultImageBridgeAdapter } from './imageBridgeAdapter';
import {
  loadImageWorkspaceLocal,
  saveImageWorkspaceLocal,
} from './imagePersistence';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageAuditSummary,
  type ImageBridgeConnectionStatus,
  type ImageBridgeHealthStatus,
  type ImageCatalogEntry,
  type ImageExportQueueItem,
  type ImageInspectionBanner,
  type ImageInspectorTab,
  type ImageMcpActivityEntry,
  type ImageOutputDirsInfo,
  type ImagePreviewViewMode,
  type ImageRenderArtifactPaths,
  type ImageRenderJobState,
  type ImageSceneState,
  type ImageSessionSnapshot,
  type ImageSettings,
  type ImageTabSummary,
  type ImageTabWorkflowStatus,
} from './types';

const DEFAULT_IMAGE_SETTINGS: ImageSettings = {
  preset: '16:9-wallpaper',
  width: 6720,
  height: 3780,
  backgroundMode: 'studio',
  format: 'jpg',
  seedPhase: 0,
};

const DEFAULT_OUTPUT_DIRS: ImageOutputDirsInfo = {
  rootDir: 'D:\\VectorMotion-Images',
  draftsDir: 'D:\\VectorMotion-Images\\drafts',
  exportsDir: 'D:\\VectorMotion-Images\\exports',
};

const DEFAULT_RENDER_JOB: ImageRenderJobState = {
  status: 'idle',
  tier: null,
  elapsedSec: 0,
};

const DEFAULT_AUDIT: ImageAuditSummary = {
  status: 'unrun',
  checkedAt: null,
  summary: 'Open a scene or ask AI to build an image.',
  backgroundPurityOk: null,
  framingIssues: [],
  checks: [],
};

const DEFAULT_TABS: ImageTabSummary[] = [
  {
    tabId: 'tab-1',
    title: 'Untitled Image 1',
    status: 'in_progress',
    engine: null,
    hasScene: false,
    width: 6720,
    height: 3780,
    backgroundMode: 'studio',
    format: 'jpg',
    auditStatus: 'unrun',
    exportStatus: 'idle',
    finalOutputPath: null,
  },
];

let bridgeSubscribed = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let runtimeDisposerFn: (() => void) | null = null;
let hydrateStarted = false;

function persistWorkspaceSnapshot(state: ImageStudioStoreState): void {
  void saveImageWorkspaceLocal({
    version: 1,
    savedAt: new Date().toISOString(),
    activeTabId: state.activeTabId,
    tabs: state.tabs,
    scenesByTabId: state.scenesByTabId,
    catalogEntries: state.catalogEntries,
    thumbnailsById: state.thumbnailsById,
    customExportsDir: state.customExportsDir,
    keepAwakeEnabled: state.keepAwakeEnabled,
    followAiLive: state.followAiLive,
  });
}

function sanitizeLocalSettings(patch: Partial<ImageSettings>, base: ImageSettings): ImageSettings {
  const nextPreset = patch.preset ?? (patch.width || patch.height ? 'custom' : base.preset);
  let width = patch.width ?? base.width;
  let height = patch.height ?? base.height;
  if (nextPreset !== 'custom' && nextPreset in IMAGE_DIMENSION_PRESETS) {
    const p = IMAGE_DIMENSION_PRESETS[nextPreset];
    width = p.width;
    height = p.height;
  } else {
    width = Math.max(1280, Math.min(12000, Math.round(width)));
    height = Math.max(1280, Math.min(12000, Math.round(height)));
  }
  const backgroundMode = patch.backgroundMode ?? base.backgroundMode;
  let format = patch.format ?? base.format;
  if (backgroundMode === 'transparent') format = 'png';
  const seedPhase = patch.seedPhase !== undefined ? Math.max(0, Math.min(Math.PI * 2, patch.seedPhase)) : base.seedPhase;
  return { preset: nextPreset, width, height, backgroundMode, format, seedPhase };
}

export interface ImageStudioStoreState {
  activeTabId: string;
  aiActiveTabId: string;
  tabs: ImageTabSummary[];
  scenesByTabId: Record<string, { scene: ImageSceneState | null; settings: ImageSettings }>;
  scene: ImageSceneState | null;
  settings: ImageSettings;
  renderJob: ImageRenderJobState;
  artifacts: ImageRenderArtifactPaths;
  audit: ImageAuditSummary;
  exportQueue: ImageExportQueueItem[];
  wakeLockActive: boolean;
  keepAwakeEnabled: boolean;
  catalogCount: number;
  outputDirs: ImageOutputDirsInfo;
  customExportsDir: string | null;

  viewMode: ImagePreviewViewMode;
  showCheckerboard: boolean;
  rightPanelTab: ImageInspectorTab;
  mcpDrawerOpen: boolean;
  showRightPanel: boolean;
  catalogOpen: boolean;
  catalogEntries: ImageCatalogEntry[];
  thumbnailsById: Record<string, string>;
  catalogLoading: boolean;
  catalogError: string | null;
  exportDialogOpen: boolean;
  exportDialogMode: 'setup' | 'monitor';
  exportSubmitting: boolean;

  bridgeStatus: ImageBridgeConnectionStatus;
  bridgeDetail: string | null;
  bridgeHealth: ImageBridgeHealthStatus;
  mcpActivity: ImageMcpActivityEntry[];
  activeMcpTool: string | null;
  followAiLive: boolean;
  shotsBanner: ImageInspectionBanner | null;
  runtimeError: string | null;
  toastMessage: string | null;
  toastActionLabel: string | null;
  toastActionKind: 'exports' | 'drafts' | null;

  hydrateLocalWorkspace: () => Promise<void>;
  initBridge: () => void;
  toggleBridgeConnection: () => void;
  applyServerSnapshot: (snapshot: ImageSessionSnapshot) => void;
  createTab: (title?: string) => Promise<void>;
  switchTab: (tabId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  setTabStatus: (tabId: string, status: ImageTabWorkflowStatus) => Promise<void>;
  updateSettings: (patch: Partial<ImageSettings>) => void;
  setViewMode: (mode: ImagePreviewViewMode) => void;
  toggleCheckerboard: () => void;
  setRightPanelTab: (tab: ImageInspectorTab) => void;
  setMcpDrawerOpen: (open: boolean) => void;
  toggleMcpDrawer: () => void;
  toggleRightPanel: () => void;
  setCatalogOpen: (open: boolean) => void;
  setExportDialogOpen: (open: boolean) => void;
  setExportDialogMode: (mode: 'setup' | 'monitor') => void;
  openExportDialog: (mode?: 'setup' | 'monitor') => void;
  toggleFollowAiLive: () => void;
  fetchCatalog: () => Promise<void>;
  loadCatalogScene: (id: string, options?: { newTab?: boolean }) => Promise<void>;
  deleteCatalogEntry: (id: string) => Promise<void>;
  saveSceneThumbnail: (sceneId: string, dataUrl: string) => Promise<void>;
  exportCatalogBackup: () => Promise<void>;
  importCatalogBackup: (file: File) => Promise<void>;
  startRender: (tier: 'draft' | 'final', options?: { overrideDir?: string }) => Promise<void>;
  enqueueReadyTabs: () => Promise<void>;
  cancelRender: (jobId?: string) => Promise<void>;
  toggleKeepAwake: (enabled: boolean) => Promise<void>;
  chooseExportsFolder: () => Promise<void>;
  runAudit: () => Promise<void>;
  openOutputFolder: (bucket?: 'root' | 'drafts' | 'exports') => Promise<void>;
  dismissShotsBanner: () => void;
  setRuntimeError: (err: string | null) => void;
  registerRuntimeDisposer: (fn: (() => void) | null) => void;
  releaseRuntimeResources: () => void;
  showToast: (msg: string, opts?: { actionLabel?: string; actionKind?: 'exports' | 'drafts' }) => void;
  clearToast: () => void;
}

export const useImageStudioStore = create<ImageStudioStoreState>((set, get) => ({
  activeTabId: 'tab-1',
  aiActiveTabId: 'tab-1',
  tabs: DEFAULT_TABS,
  scenesByTabId: { 'tab-1': { scene: null, settings: DEFAULT_IMAGE_SETTINGS } },
  scene: null,
  settings: DEFAULT_IMAGE_SETTINGS,
  renderJob: DEFAULT_RENDER_JOB,
  artifacts: {},
  audit: DEFAULT_AUDIT,
  exportQueue: [],
  wakeLockActive: false,
  keepAwakeEnabled: true,
  catalogCount: 0,
  outputDirs: DEFAULT_OUTPUT_DIRS,
  customExportsDir: null,

  viewMode: 'live',
  showCheckerboard: true,
  rightPanelTab: 'stage',
  mcpDrawerOpen: false,
  showRightPanel: true,
  catalogOpen: false,
  catalogEntries: [],
  thumbnailsById: {},
  catalogLoading: false,
  catalogError: null,
  exportDialogOpen: false,
  exportDialogMode: 'setup',
  exportSubmitting: false,

  bridgeStatus: 'disconnected',
  bridgeDetail: null,
  bridgeHealth: { wsConnected: false, tunnelActive: false, tunnelUrl: null, lastMcpRequestAt: null },
  mcpActivity: [],
  activeMcpTool: null,
  followAiLive: true,
  shotsBanner: null,
  runtimeError: null,
  toastMessage: null,
  toastActionLabel: null,
  toastActionKind: null,

  hydrateLocalWorkspace: async () => {
    if (hydrateStarted) return;
    hydrateStarted = true;
    const saved = await loadImageWorkspaceLocal();
    if (!saved || get().bridgeStatus === 'connected') return;
    const targetTab = saved.tabs.find((t) => t.tabId === saved.activeTabId) ?? saved.tabs[0];
    const slot = targetTab ? saved.scenesByTabId?.[targetTab.tabId] : undefined;
    set({
      activeTabId: targetTab?.tabId ?? 'tab-1',
      tabs: saved.tabs.length > 0 ? saved.tabs : DEFAULT_TABS,
      scenesByTabId: saved.scenesByTabId ?? {},
      scene: slot?.scene ?? null,
      settings: slot?.settings ?? DEFAULT_IMAGE_SETTINGS,
      catalogEntries: saved.catalogEntries ?? [],
      thumbnailsById: saved.thumbnailsById ?? {},
      catalogCount: saved.catalogEntries?.length ?? 0,
      customExportsDir: saved.customExportsDir ?? null,
      keepAwakeEnabled: saved.keepAwakeEnabled ?? true,
      followAiLive: saved.followAiLive ?? true,
    });
  },

  initBridge: () => {
    void get().hydrateLocalWorkspace();
    if (bridgeSubscribed) return;
    bridgeSubscribed = true;

    defaultImageBridgeAdapter.subscribeStatus((status, detail) => {
      set({ bridgeStatus: status, bridgeDetail: detail ?? null });
      if (status === 'connected') void get().fetchCatalog();
    });
    defaultImageBridgeAdapter.subscribeHealth((health) => set({ bridgeHealth: health }));
    defaultImageBridgeAdapter.subscribeStateSync((snapshot) => get().applyServerSnapshot(snapshot));
    defaultImageBridgeAdapter.subscribeMcpActivity((entry) => {
      set((s) => {
        const nextLog = [entry, ...s.mcpActivity.filter((e) => e.id !== entry.id)].slice(0, 40);
        return { mcpActivity: nextLog, activeMcpTool: entry.status === 'running' ? entry.tool : null };
      });
    });
    defaultImageBridgeAdapter.subscribeShotsReady((banner) => {
      set((s) => ({
        shotsBanner: {
          count: (s.shotsBanner?.count ?? 0) + banner.count,
          folderPath: banner.folderPath || s.shotsBanner?.folderPath || '',
        },
      }));
    });
    defaultImageBridgeAdapter.subscribeShotsAlertReady(({ count, unitLabel }) => {
      if (count > 0 && isStudioAlertsEnabled()) {
        notifyStudioEvent({
          kind: 'shots',
          title: 'VectorMotion Image — Shots Ready',
          body: `AI finished preparing ${count} inspection ${unitLabel}${count === 1 ? '' : 's'} and is waiting for you.`,
          tag: 'vm-image-shots',
        });
      }
    });

    void defaultImageBridgeAdapter.connect({ retry: true }).catch(() => {});
  },

  toggleBridgeConnection: () => {
    const st = get().bridgeStatus;
    if (st === 'connected' || st === 'connecting') defaultImageBridgeAdapter.disconnect();
    else void defaultImageBridgeAdapter.connect({ retry: true }).catch(() => {});
  },

  applyServerSnapshot: (snapshot) => {
    set((prev) => {
      const nextMap = { ...prev.scenesByTabId };
      nextMap[snapshot.tabId] = { scene: snapshot.scene, settings: snapshot.settings };
      const followId = prev.followAiLive ? snapshot.tabId : prev.activeTabId;
      const effectiveTabExists = snapshot.tabs.some((t) => t.tabId === followId);
      const nextActive = effectiveTabExists ? followId : snapshot.tabId;
      const activeSlot = nextMap[nextActive] ?? { scene: snapshot.scene, settings: snapshot.settings };
      const nextState: ImageStudioStoreState = {
        ...prev,
        aiActiveTabId: snapshot.tabId,
        activeTabId: nextActive,
        tabs: snapshot.tabs,
        scenesByTabId: nextMap,
        scene: activeSlot.scene,
        settings: activeSlot.settings,
        renderJob: snapshot.renderJob,
        artifacts: snapshot.artifacts,
        audit: snapshot.audit,
        exportQueue: snapshot.exportQueue ?? [],
        wakeLockActive: snapshot.wakeLockActive,
        catalogCount: snapshot.catalogCount,
        outputDirs: snapshot.outputDirs,
      };
      persistWorkspaceSnapshot(nextState);
      return nextState;
    });
  },

  createTab: async (title) => {
    if (get().bridgeStatus === 'connected') {
      const res = await defaultImageBridgeAdapter.createTab(title);
      if (res.snapshot) get().applyServerSnapshot(res.snapshot);
      return;
    }
    const id = `tab-${Date.now().toString(36)}`;
    set((s) => {
      const newTab: ImageTabSummary = {
        tabId: id,
        title: title || `Untitled Image ${s.tabs.length + 1}`,
        status: 'in_progress',
        engine: null,
        hasScene: false,
        width: 6720,
        height: 3780,
        backgroundMode: 'studio',
        format: 'jpg',
        auditStatus: 'unrun',
        exportStatus: 'idle',
      };
      return {
        tabs: [...s.tabs, newTab],
        activeTabId: id,
        scene: null,
        settings: DEFAULT_IMAGE_SETTINGS,
        scenesByTabId: { ...s.scenesByTabId, [id]: { scene: null, settings: DEFAULT_IMAGE_SETTINGS } },
      };
    });
  },

  switchTab: async (tabId) => {
    if (get().bridgeStatus === 'connected') {
      const res = await defaultImageBridgeAdapter.switchTab(tabId);
      if (res.snapshot) get().applyServerSnapshot(res.snapshot);
      return;
    }
    set((s) => {
      const slot = s.scenesByTabId[tabId] ?? { scene: null, settings: DEFAULT_IMAGE_SETTINGS };
      return { activeTabId: tabId, scene: slot.scene, settings: slot.settings };
    });
  },

  closeTab: async (tabId) => {
    if (get().bridgeStatus === 'connected') {
      const res = await defaultImageBridgeAdapter.closeTab(tabId);
      if (res.snapshot) get().applyServerSnapshot(res.snapshot);
      return;
    }
    set((s) => {
      if (s.tabs.length <= 1) return s;
      const nextTabs = s.tabs.filter((t) => t.tabId !== tabId);
      const nextActive = s.activeTabId === tabId ? nextTabs[0].tabId : s.activeTabId;
      const slot = s.scenesByTabId[nextActive] ?? { scene: null, settings: DEFAULT_IMAGE_SETTINGS };
      return { tabs: nextTabs, activeTabId: nextActive, scene: slot.scene, settings: slot.settings };
    });
  },

  setTabStatus: async (tabId, status) => {
    if (get().bridgeStatus === 'connected') {
      const res = await defaultImageBridgeAdapter.setTabStatus(tabId, status);
      if (res.snapshot) get().applyServerSnapshot(res.snapshot);
    }
  },

  updateSettings: (patch) => {
    const { activeTabId, settings, bridgeStatus } = get();
    const next = sanitizeLocalSettings(patch, settings);
    set((s) => {
      const nextTabs = s.tabs.map((t) =>
        t.tabId === activeTabId
          ? { ...t, width: next.width, height: next.height, backgroundMode: next.backgroundMode, format: next.format }
          : t
      );
      const nextMap = { ...s.scenesByTabId, [activeTabId]: { scene: s.scene, settings: next } };
      return { settings: next, tabs: nextTabs, scenesByTabId: nextMap };
    });
    if (bridgeStatus === 'connected') {
      void defaultImageBridgeAdapter.updateSettings(next, activeTabId).catch(() => {});
    }
  },

  setViewMode: (viewMode) => set({ viewMode }),
  toggleCheckerboard: () => set((s) => ({ showCheckerboard: !s.showCheckerboard })),
  setRightPanelTab: (rightPanelTab) =>
    set({
      rightPanelTab: rightPanelTab === 'mcp' ? 'stage' : rightPanelTab,
      mcpDrawerOpen: rightPanelTab === 'mcp' ? true : get().mcpDrawerOpen,
      showRightPanel: true,
    }),
  setMcpDrawerOpen: (mcpDrawerOpen) => set({ mcpDrawerOpen }),
  toggleMcpDrawer: () => set((s) => ({ mcpDrawerOpen: !s.mcpDrawerOpen })),
  toggleRightPanel: () => set((s) => ({ showRightPanel: !s.showRightPanel })),
  setCatalogOpen: (catalogOpen) => {
    set({ catalogOpen });
    if (catalogOpen) void get().fetchCatalog();
  },
  setExportDialogOpen: (exportDialogOpen) => set({ exportDialogOpen }),
  setExportDialogMode: (exportDialogMode) => set({ exportDialogMode }),
  openExportDialog: (mode = 'setup') => set({ exportDialogOpen: true, exportDialogMode: mode }),
  toggleFollowAiLive: () => set((s) => ({ followAiLive: !s.followAiLive })),

  fetchCatalog: async () => {
    set({ catalogLoading: true, catalogError: null });
    try {
      const res = await defaultImageBridgeAdapter.fetchCatalog();
      set({ catalogEntries: res.entries, catalogCount: res.entries.length, catalogLoading: false });
    } catch (err) {
      set({ catalogLoading: false, catalogError: err instanceof Error ? err.message : 'Failed loading catalog' });
    }
  },

  loadCatalogScene: async (id, options) => {
    try {
      const res = await defaultImageBridgeAdapter.loadCatalogEntry(id, {
        newTab: options?.newTab ?? true,
        tabId: options?.newTab ? undefined : get().activeTabId,
      });
      if (res.snapshot) get().applyServerSnapshot(res.snapshot);
      set({ catalogOpen: false });
    } catch (err) {
      get().showToast(`Failed to load catalog item: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  deleteCatalogEntry: async (id) => {
    try {
      await defaultImageBridgeAdapter.deleteCatalogEntry(id);
      await get().fetchCatalog();
      get().showToast('Deleted image from catalog.');
    } catch (err) {
      get().showToast(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  saveSceneThumbnail: async (sceneId, dataUrl) => {
    set((s) => ({ thumbnailsById: { ...s.thumbnailsById, [sceneId]: dataUrl } }));
    if (get().bridgeStatus === 'connected') {
      await defaultImageBridgeAdapter.saveCatalogThumbnail(sceneId, dataUrl).catch(() => {});
    }
  },

  exportCatalogBackup: async () => {
    try {
      const res = await defaultImageBridgeAdapter.exportCatalogBackupBundle();
      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
      triggerBlobDownload(blob, `vectormotion-image-catalog-${new Date().toISOString().slice(0, 10)}.json`);
      get().showToast('Catalog backup exported.');
    } catch (err) {
      get().showToast(`Backup export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  importCatalogBackup: async (file) => {
    try {
      const text = await file.text();
      const json = JSON.parse(text) as unknown;
      const res = await defaultImageBridgeAdapter.importCatalogBackupBundle(json);
      await get().fetchCatalog();
      get().showToast(`Imported ${res.importedCount} image(s) into catalog.`);
    } catch (err) {
      get().showToast(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  startRender: async (tier, options) => {
    const { activeTabId, settings, customExportsDir } = get();
    set({ exportSubmitting: true });
    try {
      const res = await defaultImageBridgeAdapter.startRender({
        tier,
        tabId: activeTabId,
        settings,
        outputDir: options?.overrideDir ?? customExportsDir ?? undefined,
      });
      if (tier === 'final') {
        set({ exportDialogOpen: false });
        get().showToast('Queued high-res image export.');
      } else {
        get().showToast((res as { ok?: boolean }).ok ? 'Preview captured & audited.' : 'Preview capture failed.');
      }
    } catch (err) {
      get().showToast(`Render failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      set({ exportSubmitting: false });
    }
  },

  enqueueReadyTabs: async () => {
    const readyCount = get().tabs.filter((t) => t.status === 'ready' && t.hasScene).length;
    if (readyCount === 0) {
      get().showToast('No tabs marked READY to export.');
      return;
    }
    set({ exportSubmitting: true });
    try {
      const res = await defaultImageBridgeAdapter.exportAllReady(get().customExportsDir ?? undefined, true);
      set({ exportDialogOpen: false });
      get().showToast(
        res.queuedCount > 0
          ? `Queued ${res.queuedCount} ready image${res.queuedCount === 1 ? '' : 's'} for high-res export.`
          : 'No ready images found to export.'
      );
    } catch (err) {
      get().showToast(`Batch export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      set({ exportSubmitting: false });
    }
  },

  cancelRender: async (jobId) => {
    await defaultImageBridgeAdapter.cancelRender(jobId).catch(() => {});
  },

  toggleKeepAwake: async (enabled) => {
    set({ keepAwakeEnabled: enabled });
    await defaultImageBridgeAdapter.setWakeLockEnabled(enabled).catch(() => {});
  },

  chooseExportsFolder: async () => {
    const typed = window.prompt(
      'Enter folder path for high-res image exports (leave empty for default D:\\VectorMotion-Images\\exports):',
      get().customExportsDir || get().outputDirs.exportsDir
    );
    if (typed === null) return;
    set({ customExportsDir: typed.trim() || null });
  },

  runAudit: async () => {
    await defaultImageBridgeAdapter.runAudit(get().activeTabId).catch(() => {});
  },

  openOutputFolder: async (bucket = 'root') => {
    await defaultImageBridgeAdapter.openOutputFolder(bucket).catch(() => {});
  },

  dismissShotsBanner: () => set({ shotsBanner: null }),
  setRuntimeError: (runtimeError) => set({ runtimeError }),
  registerRuntimeDisposer: (fn) => { runtimeDisposerFn = fn; },
  releaseRuntimeResources: () => {
    if (runtimeDisposerFn) {
      try { runtimeDisposerFn(); } catch { /* ignore */ }
      runtimeDisposerFn = null;
    }
  },

  showToast: (msg, opts) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: msg, toastActionLabel: opts?.actionLabel ?? null, toastActionKind: opts?.actionKind ?? null });
    toastTimer = setTimeout(() => get().clearToast(), 5000);
  },
  clearToast: () => set({ toastMessage: null, toastActionLabel: null, toastActionKind: null }),
}));
