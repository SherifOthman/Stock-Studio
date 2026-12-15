import { eligibleForBatch, invalidateReview, settingsChanged } from '../utils/mediaReview';
import { create } from 'zustand';
import { triggerBlobDownload } from '../adapters/renderAdapter';
import { isStudioAlertsEnabled, notifyStudioEvent } from '../utils/studioNotifications';
import { useWorkspaceStore } from './useWorkspaceStore';
import type {
  VideoAuditSummary,
  VideoBridgeConnectionStatus,
  VideoBridgeHealthStatus,
  VideoCatalogEntry,
  VideoInspectionBanner,
  VideoInspectorTab,
  VideoMcpActivityEntry,
  VideoOutputDirsInfo,
  VideoPreviewViewMode,
  VideoRenderArtifactPaths,
  VideoRenderJobState,
  VideoRenderQueueItem,
  VideoSceneState,
  VideoSessionSnapshot,
  VideoSettings,
  VideoTabSummary,
  VideoTabWorkflowStatus,
} from './types';
import { defaultVideoBridgeAdapter } from './videoBridgeAdapter';
import {
  loadVideoWorkspaceLocal,
  saveVideoWorkspaceLocal,
} from './videoPersistence';

const DEFAULT_VIDEO_SETTINGS: VideoSettings = {
  resolution: '1080p',
  aspectRatio: '16:9',
  fps: 30,
  durationSec: 10,
  loopMode: 'seamless',
  introSec: 1.5,
  outroSec: 0,
  backgroundMode: 'studio',
  format: 'mp4-h264',
};

const DEFAULT_OUTPUT_DIRS: VideoOutputDirsInfo = {
  rootDir: '%LOCALAPPDATA%\\VectorMotion\\video',
  draftsDir: '%LOCALAPPDATA%\\VectorMotion\\drafts\\video',
  exportsDir: 'D:\\Stock Content\\_INBOX\\VectorMotion\\Video',
};

const DEFAULT_RENDER_JOB: VideoRenderJobState = {
  status: 'idle',
  tier: null,
  frame: 0,
  totalFrames: 0,
  elapsedSec: 0,
  etaSec: null,
};

const DEFAULT_ARTIFACTS: VideoRenderArtifactPaths = {
  draftMp4Path: null,
  draftMp4Url: null,
  contactSheetPath: null,
  contactSheetUrl: null,
  finalOutputPath: null,
  finalOutputUrl: null,
  renderedAt: null,
};

const DEFAULT_AUDIT: VideoAuditSummary = {
  status: 'unrun',
  checkedAt: null,
  summary: 'Author a scene via AI or load a saved project, then run Audit or Draft Preview.',
  loopDeltaMae: null,
  backgroundPurityOk: null,
  framingIssues: [],
  checks: [],
};

const DEFAULT_BRIDGE_HEALTH: VideoBridgeHealthStatus = {
  wsConnected: false,
  tunnelActive: false,
  tunnelUrl: null,
  lastMcpRequestAt: null,
};

const INITIAL_TAB_SUMMARY: VideoTabSummary = {
  tabId: 'tab_1',
  title: 'Video 1',
  status: 'in_progress',
  engine: null,
  hasScene: false,
  resolution: '1080p',
  aspectRatio: '16:9',
  fps: 30,
  durationSec: 10,
  backgroundMode: 'studio',
  auditStatus: 'unrun',
  hasDraft: false,
  hasFinal: false,
  updatedAt: new Date().toISOString(),
};

function normalizeClientSettings(
  current: VideoSettings,
  patch: Partial<VideoSettings>
): VideoSettings {
  const next: VideoSettings = { ...current, ...patch };
  next.durationSec = Math.max(5, Math.min(30, Number(next.durationSec) || current.durationSec));
  next.introSec = Math.max(0, Math.min(next.durationSec * 0.75, Number(next.introSec) || 0));
  next.outroSec = Math.max(
    0,
    Math.min(Math.max(0, next.durationSec - next.introSec), Number(next.outroSec) || 0)
  );
  if (next.backgroundMode === 'transparent') {
    next.format = 'mov-prores4444';
  } else if (patch.backgroundMode !== undefined && patch.format === undefined) {
    next.format = 'mp4-h264';
  }
  if (next.aspectRatio !== '9:16') {
    next.aspectRatio = '16:9';
  }
  return next;
}

const runtimeDisposers = new Set<() => void>();
const notifiedCompletedExportIds = new Set<string>();
let bridgeSubscribed = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let idbSaveTimer: ReturnType<typeof setTimeout> | null = null;
let browserWakeLockSentinel: { release: () => Promise<void> } | null = null;

async function syncBrowserScreenWakeLock(shouldKeepAwake: boolean): Promise<void> {
  if (typeof navigator === 'undefined') return;
  const wlApi = (navigator as unknown as {
    wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
  }).wakeLock;
  if (!wlApi) return;

  if (shouldKeepAwake && !browserWakeLockSentinel) {
    try {
      browserWakeLockSentinel = await wlApi.request('screen');
    } catch {
      browserWakeLockSentinel = null;
    }
  } else if (!shouldKeepAwake && browserWakeLockSentinel) {
    const sentinel = browserWakeLockSentinel;
    browserWakeLockSentinel = null;
    try {
      await sentinel.release();
    } catch {
      // ignore
    }
  }
}

function mergeMonotonicExportQueue(
  prevQueue: VideoRenderQueueItem[],
  incomingQueue: VideoRenderQueueItem[]
): VideoRenderQueueItem[] {
  const prevById = new Map(prevQueue.map((q) => [q.jobId, q]));
  return incomingQueue.map((item) => {
    if (item.status !== 'rendering') return item;
    const prev = prevById.get(item.jobId);
    if (prev && prev.status === 'rendering' && prev.frame > item.frame) {
      return {
        ...item,
        frame: prev.frame,
        elapsedSec: Math.max(item.elapsedSec, prev.elapsedSec),
        etaSec: prev.etaSec ?? item.etaSec,
      };
    }
    return item;
  });
}

function publishVideoExportSummary(queue: VideoRenderQueueItem[]): void {
  const active = queue.filter((q) => q.status === 'rendering' || q.status === 'queued');
  if (active.length === 0) {
    useWorkspaceStore.getState().setVideoExportSummary(null);
    return;
  }
  const rendering = active.find((q) => q.status === 'rendering') ?? active[0];
  const clampedFrame = Math.max(0, Math.min(rendering.totalFrames || 0, rendering.frame || 0));
  const pct =
    rendering.totalFrames > 0
      ? Math.min(100, Math.round((clampedFrame / rendering.totalFrames) * 100))
      : 0;
  useWorkspaceStore.getState().setVideoExportSummary({
    activeCount: active.length,
    queuedCount: active.filter((q) => q.status === 'queued').length,
    pct,
    title: rendering.title,
    paused: Boolean(rendering.paused),
    message: rendering.message,
    frame: clampedFrame,
    totalFrames: rendering.totalFrames,
    etaSec: rendering.etaSec ?? null,
  });
}

export interface VideoStudioStoreState {
  activeTabId: string;
  aiActiveTabId: string | null;
  followAiLive: boolean;
  tabs: VideoTabSummary[];
  scenesByTabId: Record<string, { scene: VideoSceneState | null; settings: VideoSettings }>;
  thumbnailsById: Record<string, string>;
  localRestored: boolean;
  scene: VideoSceneState | null;
  settings: VideoSettings;
  outputDirs: VideoOutputDirsInfo;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifactPaths;
  audit: VideoAuditSummary;
  exportQueue: VideoRenderQueueItem[];
  dismissedCompletedJobIds: string[];
  exportSubmitting: boolean;
  keepAwakeEnabled: boolean;
  wakeLockActive: boolean;
  customExportsDir: string | null;
  playing: boolean;
  playbackRate: 0.5 | 1 | 2;
  replayNonce: number;
  currentFrame: number;
  viewMode: VideoPreviewViewMode;
  showSafeArea: boolean;
  showRightPanel: boolean;
  rightPanelTab: VideoInspectorTab;
  mcpDrawerOpen: boolean;
  exportDialogOpen: boolean;
  exportDialogMode: 'setup' | 'monitor';
  runtimeError: string | null;
  catalogOpen: boolean;
  catalogCount: number;
  catalogEntries: VideoCatalogEntry[];
  catalogPath: string | null;
  catalogLoading: boolean;
  catalogError: string | null;
  bridgeStatus: VideoBridgeConnectionStatus;
  bridgeDetail: string;
  bridgeHealth: VideoBridgeHealthStatus;
  mcpActivityLog: VideoMcpActivityEntry[];
  activeMcpTool: string | null;
  inspectionBanner: VideoInspectionBanner | null;
  exportCompleteBanner: { jobId: string; title: string; elapsedSec?: number } | null;
  toastNotice: string | null;

  restoreLocalWorkspace: () => Promise<void>;
  schedulePersistLocal: () => void;
  activateBridge: () => void;
  deactivateBridge: () => void;
  toggleBridgeConnection: () => void;
  applyServerSnapshot: (
    snapshot: VideoSessionSnapshot,
    options?: { forceFocus?: boolean }
  ) => void;
  toggleFollowAiLive: () => void;
  createTab: (title?: string) => Promise<void>;
  switchTab: (tabId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  setTabStatus: (tabId: string, status: VideoTabWorkflowStatus) => Promise<void>;
  updateSettings: (patch: Partial<VideoSettings>) => void;
  setRuntimeError: (error: string | null) => void;
  setPlaying: (playing: boolean) => void;
  togglePlaying: () => void;
  setPlaybackRate: (rate: 0.5 | 1 | 2) => void;
  replayPlayback: () => void;
  setCurrentFrame: (frame: number) => void;
  stepFrame: (delta: number) => void;
  stepSeconds: (deltaSec: number) => void;
  setViewMode: (mode: VideoPreviewViewMode) => void;
  toggleSafeArea: () => void;
  toggleRightPanel: () => void;
  setRightPanelTab: (tab: VideoInspectorTab) => void;
  setMcpDrawerOpen: (open: boolean) => void;
  toggleMcpDrawer: () => void;
  setExportDialogOpen: (open: boolean) => void;
  openExportDialog: (mode?: 'setup' | 'monitor') => void;
  setExportDialogMode: (mode: 'setup' | 'monitor') => void;
  setCatalogOpen: (open: boolean) => void;
  fetchCatalog: () => Promise<void>;
  loadCatalogScene: (id: string, newTab?: boolean) => Promise<void>;
  deleteCatalogEntry: (id: string) => Promise<void>;
  saveSceneThumbnail: (sceneId: string, dataUrl: string) => Promise<void>;
  exportCatalogBackup: () => Promise<void>;
  importCatalogBackup: (file: File) => Promise<void>;
  startRender: (tier: 'draft' | 'final', tabId?: string) => Promise<void>;
  enqueueReadyTabs: (onlyReady?: boolean) => Promise<void>;
  pauseRender: () => Promise<void>;
  resumeRender: () => Promise<void>;
  cancelRender: (opts?: { jobId?: string; tier?: 'draft' | 'final' }) => Promise<void>;
  clearCompletedExports: () => void;
  toggleKeepAwake: (enabled: boolean) => Promise<void>;
  chooseDefaultExportsFolder: () => Promise<void>;
  runAudit: () => Promise<void>;
  openOutputFolder: (bucket?: 'root' | 'drafts' | 'exports') => Promise<void>;
  saveRenderedVideoAs: () => Promise<void>;
  clearMcpActivityLog: () => void;
  dismissInspectionBanner: () => void;
  dismissExportCompleteBanner: () => void;
  showToast: (message: string) => void;
  registerRuntimeDisposer: (fn: () => void) => () => void;
  releaseRuntimeResources: () => void;
}

export const useVideoStudioStore = create<VideoStudioStoreState>((set, get) => ({
  activeTabId: 'tab_1',
  aiActiveTabId: null,
  followAiLive: useWorkspaceStore.getState().followAiGlobal,
  tabs: [INITIAL_TAB_SUMMARY],
  scenesByTabId: { tab_1: { scene: null, settings: { ...DEFAULT_VIDEO_SETTINGS } } },
  thumbnailsById: {},
  localRestored: false,
  scene: null,
  settings: { ...DEFAULT_VIDEO_SETTINGS },
  outputDirs: { ...DEFAULT_OUTPUT_DIRS },
  renderJob: { ...DEFAULT_RENDER_JOB },
  artifacts: { ...DEFAULT_ARTIFACTS },
  audit: { ...DEFAULT_AUDIT },
  exportQueue: [],
  dismissedCompletedJobIds: [],
  exportSubmitting: false,
  keepAwakeEnabled: true,
  wakeLockActive: false,
  customExportsDir: null,
  playing: false,
  playbackRate: 1,
  replayNonce: 0,
  currentFrame: 0,
  viewMode: 'live',
  showSafeArea: false,
  showRightPanel: true,
  rightPanelTab: 'stage',
  mcpDrawerOpen: false,
  exportDialogOpen: false,
  exportDialogMode: 'setup',
  runtimeError: null,
  catalogOpen: false,
  catalogCount: 0,
  catalogEntries: [],
  catalogPath: null,
  catalogLoading: false,
  catalogError: null,
  bridgeStatus: 'disconnected',
  bridgeDetail: 'Video MCP offline (port 4120)',
  bridgeHealth: { ...DEFAULT_BRIDGE_HEALTH },
  mcpActivityLog: [],
  activeMcpTool: null,
  inspectionBanner: null,
  exportCompleteBanner: null,
  toastNotice: null,

  schedulePersistLocal: () => {
    if (idbSaveTimer) clearTimeout(idbSaveTimer);
    idbSaveTimer = setTimeout(() => {
      idbSaveTimer = null;
      const st = get();
      void saveVideoWorkspaceLocal({
        version: 1,
        savedAt: new Date().toISOString(),
        activeTabId: st.activeTabId,
        tabs: st.tabs,
        scenesByTabId: st.scenesByTabId,
        catalogEntries: st.catalogEntries,
        thumbnailsById: st.thumbnailsById,
        customExportsDir: st.customExportsDir,
        keepAwakeEnabled: st.keepAwakeEnabled,
        followAiLive: st.followAiLive,
      });
    }, 250);
  },

  restoreLocalWorkspace: async () => {
    if (get().localRestored) return;
    const saved = await loadVideoWorkspaceLocal();
    if (!saved) {
      set({ localRestored: true });
      return;
    }
    const current = get();
    // Do not clobber live server-synced scene if WS already synced a scene
    if (current.scene) {
      set({
        localRestored: true,
        catalogEntries:
          current.catalogEntries.length > 0 ? current.catalogEntries : saved.catalogEntries ?? [],
      });
      return;
    }

    const activeEntry =
      saved.scenesByTabId?.[saved.activeTabId] ??
      Object.values(saved.scenesByTabId || {})[0];
    set({
      localRestored: true,
      activeTabId: saved.activeTabId || 'tab_1',
      followAiLive: useWorkspaceStore.getState().followAiGlobal,
      tabs: saved.tabs?.length ? saved.tabs : [INITIAL_TAB_SUMMARY],
      scenesByTabId: saved.scenesByTabId || {},
      thumbnailsById: saved.thumbnailsById || {},
      scene: activeEntry?.scene ?? null,
      settings: activeEntry?.settings
        ? normalizeClientSettings(DEFAULT_VIDEO_SETTINGS, activeEntry.settings)
        : { ...DEFAULT_VIDEO_SETTINGS },
      catalogEntries: saved.catalogEntries ?? [],
      catalogCount: (saved.catalogEntries ?? []).length,
      customExportsDir: saved.customExportsDir ?? null,
      keepAwakeEnabled: saved.keepAwakeEnabled ?? true,
    });
  },

  activateBridge: () => {
    void get().restoreLocalWorkspace();
    if (!bridgeSubscribed) {
      bridgeSubscribed = true;
      defaultVideoBridgeAdapter.subscribeStatus((status, detail) => {
        set({
          bridgeStatus: status,
          bridgeDetail: detail ?? '',
        });
      });
      defaultVideoBridgeAdapter.subscribeHealth((health) => {
        set({ bridgeHealth: health });
      });
      defaultVideoBridgeAdapter.subscribeStateSync((snapshot) => {
        get().applyServerSnapshot(snapshot);
      });
      defaultVideoBridgeAdapter.subscribeMcpActivity((entry) => {
        set((state) => {
          const idx = state.mcpActivityLog.findIndex((e) => e.id === entry.id);
          const nextLog =
            idx >= 0
              ? state.mcpActivityLog.map((e, i) => (i === idx ? entry : e))
              : [entry, ...state.mcpActivityLog].slice(0, 80);
          const running = nextLog.find((e) => e.status === 'running');
          return {
            mcpActivityLog: nextLog,
            activeMcpTool: running ? running.tool : null,
          };
        });
      });
      defaultVideoBridgeAdapter.subscribeInspectionReady((banner) => {
        set({ inspectionBanner: banner });
      });
      defaultVideoBridgeAdapter.subscribeInspectionAlertReady(({ count, unitLabel }) => {
        if (count > 0 && isStudioAlertsEnabled()) {
          notifyStudioEvent({
            kind: 'shots',
            title: 'VectorMotion Video — Shots Ready',
            body: `AI finished preparing ${count} inspection ${unitLabel}${count === 1 ? '' : 's'} and is waiting for you.`,
            tag: 'vm-video-shots',
          });
        }
      });
    }
    defaultVideoBridgeAdapter.startAutoConnect();
  },

  deactivateBridge: () => {
    defaultVideoBridgeAdapter.disconnect();
  },

  toggleBridgeConnection: () => {
    if (defaultVideoBridgeAdapter.isConnected()) {
      defaultVideoBridgeAdapter.disconnect();
    } else {
      get().activateBridge();
      defaultVideoBridgeAdapter.connect();
    }
  },

  applyServerSnapshot: (snapshot, options) => {
    const prev = get();
    const forceFocus = options?.forceFocus === true;
    const incomingTabId = snapshot.activeTabId || prev.activeTabId || 'tab_1';
    const nextScenesMap = { ...prev.scenesByTabId };
    nextScenesMap[incomingTabId] = {
      scene: snapshot.scene,
      settings: snapshot.settings,
    };

    const nextQueue = snapshot.exportQueue
      ? mergeMonotonicExportQueue(prev.exportQueue, snapshot.exportQueue)
      : prev.exportQueue;
    publishVideoExportSummary(nextQueue);
    const nextKeepAwake = snapshot.keepAwakeEnabled ?? prev.keepAwakeEnabled;
    const hasActiveQueueJob = nextQueue.some((q) => q.status === 'rendering');
    void syncBrowserScreenWakeLock(nextKeepAwake && hasActiveQueueJob);

    // Never play sound or OS notifications on export completion (keep silent visual banner only);
    // sound + Windows popups are reserved strictly for AI inspection shots!
    let newlyCompletedJob: VideoRenderQueueItem | null = null;
    for (const job of nextQueue) {
      if (job.status === 'complete' && !notifiedCompletedExportIds.has(job.jobId)) {
        const wasActiveBefore = prev.exportQueue.some(
          (p) => p.jobId === job.jobId && (p.status === 'rendering' || p.status === 'queued')
        );
        notifiedCompletedExportIds.add(job.jobId);
        if (wasActiveBefore) {
          newlyCompletedJob = job;
        }
      }
    }

    // If Follow AI is OFF and the user is looking at a different still-open tab, don't hijack viewport
    // UNLESS this snapshot came directly from an explicit user action (createTab/switchTab/closeTab/loadCatalogScene).
    const userTabStillExists = Boolean(
      snapshot.tabs?.some((t) => t.tabId === prev.activeTabId)
    );
    const shouldStayOnUserTab =
      !forceFocus && !prev.followAiLive && userTabStillExists && incomingTabId !== prev.activeTabId;

    if (shouldStayOnUserTab) {
      const userTabQueueJob = nextQueue.find(
        (q) => q.tabId === prev.activeTabId && (q.status === 'rendering' || q.status === 'queued')
      );
      set((state) => ({
        aiActiveTabId: incomingTabId,
        tabs: snapshot.tabs && snapshot.tabs.length > 0 ? snapshot.tabs : state.tabs,
        scenesByTabId: nextScenesMap,
        outputDirs: snapshot.outputDirs,
        catalogCount:
          typeof snapshot.catalogCount === 'number' ? snapshot.catalogCount : state.catalogCount,
        exportQueue: nextQueue,
        renderJob: userTabQueueJob
          ? {
              status: userTabQueueJob.status === 'rendering' ? 'rendering' : 'idle',
              tier: 'final',
              jobId: userTabQueueJob.jobId,
              paused: userTabQueueJob.paused,
              frame: userTabQueueJob.frame,
              totalFrames: userTabQueueJob.totalFrames,
              elapsedSec: userTabQueueJob.elapsedSec,
              etaSec: userTabQueueJob.etaSec,
            }
          : state.renderJob,
        keepAwakeEnabled: nextKeepAwake,
        wakeLockActive: snapshot.wakeLockActive ?? hasActiveQueueJob,
        exportCompleteBanner: newlyCompletedJob
          ? {
              jobId: newlyCompletedJob.jobId,
              title: newlyCompletedJob.title,
              elapsedSec: newlyCompletedJob.elapsedSec,
            }
          : state.exportCompleteBanner,
        customExportsDir:
          snapshot.customExportsDir ?? snapshot.outputDirs?.exportsDir ?? state.customExportsDir,
      }));
      get().schedulePersistLocal();
      return;
    }

    const tabChanged = incomingTabId !== prev.activeTabId;
    const totalFrames = Math.max(
      1,
      Math.round(snapshot.settings.durationSec * snapshot.settings.fps)
    );
    const prevSceneUpdated = prev.scene?.updatedAt;
    const nextSceneUpdated = snapshot.scene?.updatedAt;
    const prevFinalUrl = prev.artifacts.finalOutputUrl ?? null;
    const nextFinalUrl = snapshot.artifacts?.finalOutputUrl ?? null;

    set((state) => ({
      activeTabId: incomingTabId,
      aiActiveTabId: incomingTabId,
      tabs: snapshot.tabs && snapshot.tabs.length > 0 ? snapshot.tabs : state.tabs,
      scenesByTabId: nextScenesMap,
      scene: snapshot.scene,
      settings: snapshot.settings,
      outputDirs: snapshot.outputDirs,
      catalogCount:
        typeof snapshot.catalogCount === 'number' ? snapshot.catalogCount : state.catalogCount,
      renderJob: snapshot.renderJob,
      artifacts: snapshot.artifacts ?? DEFAULT_ARTIFACTS,
      audit: snapshot.audit,
      exportQueue: nextQueue,
      keepAwakeEnabled: nextKeepAwake,
      wakeLockActive: snapshot.wakeLockActive ?? hasActiveQueueJob,
      exportCompleteBanner: newlyCompletedJob
        ? {
            jobId: newlyCompletedJob.jobId,
            title: newlyCompletedJob.title,
            elapsedSec: newlyCompletedJob.elapsedSec,
          }
        : state.exportCompleteBanner,
      customExportsDir: snapshot.customExportsDir ?? snapshot.outputDirs?.exportsDir ?? state.customExportsDir,
      playing: !snapshot.scene ? false : state.playing,
      currentFrame:
        !snapshot.scene || tabChanged || prevSceneUpdated !== nextSceneUpdated
          ? 0
          : Math.min(state.currentFrame, totalFrames - 1),
      runtimeError:
        tabChanged || prevSceneUpdated !== nextSceneUpdated ? null : state.runtimeError,
    }));

    get().schedulePersistLocal();
    if (nextFinalUrl && nextFinalUrl !== prevFinalUrl) {
      get().showToast('Final video exported cleanly');
    }
  },

  toggleFollowAiLive: () => {
    const next = !(useWorkspaceStore.getState().followAiGlobal && get().followAiLive);
    const aiTab = get().aiActiveTabId;
    useWorkspaceStore.getState().setFollowAiGlobal(next);
    set({ followAiLive: next });
    if (next && aiTab && aiTab !== get().activeTabId) {
      void defaultVideoBridgeAdapter.switchTab(aiTab).then((res) => {
        if (res.snapshot) get().applyServerSnapshot(res.snapshot, { forceFocus: true });
      });
    }
    get().schedulePersistLocal();
  },

  createTab: async (title) => {
    const res = await defaultVideoBridgeAdapter.createTab(title);
    if (res.snapshot) {
      get().applyServerSnapshot(res.snapshot, { forceFocus: true });
      return;
    }
    if (!res.ok) {
      // Offline fallback: create local tab cleanly
      const id = `tab_${Date.now().toString(36)}`;
      const newTab: VideoTabSummary = {
        ...INITIAL_TAB_SUMMARY,
        tabId: id,
        title: title || `Video ${get().tabs.length + 1}`,
        updatedAt: new Date().toISOString(),
      };
      set((state) => ({
        activeTabId: id,
        tabs: [...state.tabs, newTab],
        scenesByTabId: {
          ...state.scenesByTabId,
          [id]: { scene: null, settings: { ...DEFAULT_VIDEO_SETTINGS } },
        },
        scene: null,
        settings: { ...DEFAULT_VIDEO_SETTINGS },
        currentFrame: 0,
        playing: false,
      }));
      get().schedulePersistLocal();
    }
  },

  switchTab: async (tabId) => {
    const aiTab = get().aiActiveTabId;
    if (aiTab && tabId !== aiTab && get().followAiLive) {
      useWorkspaceStore.getState().setFollowAiGlobal(false);
      set({ followAiLive: false });
    }
    const res = await defaultVideoBridgeAdapter.switchTab(tabId);
    if (res.snapshot) {
      get().applyServerSnapshot(res.snapshot, { forceFocus: true });
      return;
    }
    if (!res.ok) {
      const local = get().scenesByTabId[tabId];
      set({
        activeTabId: tabId,
        scene: local?.scene ?? null,
        settings: local?.settings ?? { ...DEFAULT_VIDEO_SETTINGS },
        currentFrame: 0,
        runtimeError: null,
      });
      get().schedulePersistLocal();
    }
  },

  closeTab: async (tabId) => {
    const res = await defaultVideoBridgeAdapter.closeTab(tabId);
    if (res.snapshot) {
      get().applyServerSnapshot(res.snapshot, { forceFocus: true });
      return;
    }
    if (!res.ok) {
      set((state) => {
        const nextTabs = state.tabs.filter((t) => t.tabId !== tabId);
        if (nextTabs.length === 0) {
          return {
            activeTabId: 'tab_1',
            tabs: [INITIAL_TAB_SUMMARY],
            scene: null,
            settings: { ...DEFAULT_VIDEO_SETTINGS },
          };
        }
        const nextActive =
          state.activeTabId === tabId ? nextTabs[0].tabId : state.activeTabId;
        const nextCached = state.scenesByTabId[nextActive];
        return {
          activeTabId: nextActive,
          tabs: nextTabs,
          scene: nextCached?.scene ?? null,
          settings: nextCached?.settings ?? { ...DEFAULT_VIDEO_SETTINGS },
        };
      });
      get().schedulePersistLocal();
    }
  },

  setTabStatus: async (tabId, status) => {
    const res = await defaultVideoBridgeAdapter.setTabStatus(status, tabId);
    if (res.snapshot) {
      get().applyServerSnapshot(res.snapshot);
    }
  },

  updateSettings: (patch) => {
    const next = normalizeClientSettings(get().settings, patch);
    if (!settingsChanged(get().settings, next)) return;
    const totalFrames = Math.max(1, Math.round(next.durationSec * next.fps));
    const tabId = get().activeTabId;
    set((state) => ({
      settings: next,
      audit: { ...DEFAULT_AUDIT },
      tabs: state.tabs.map(t => t.tabId === tabId ? invalidateReview(t) : t),
      scenesByTabId: {
        ...state.scenesByTabId,
        [tabId]: { scene: state.scene, settings: next },
      },
      currentFrame: Math.min(state.currentFrame, totalFrames - 1),
    }));
    defaultVideoBridgeAdapter.syncSettings(next, tabId);
    get().schedulePersistLocal();
  },

  setRuntimeError: (runtimeError) => set({ runtimeError }),

  setPlaying: (playing) => set({ playing }),

  setPlaybackRate: (playbackRate) => set({ playbackRate }),

  togglePlaying: () =>
    set((state) => {
      if (!state.playing) {
        const totalFrames = Math.max(
          1,
          Math.round(state.settings.durationSec * state.settings.fps)
        );
        if (state.currentFrame >= totalFrames - 1) {
          return { playing: true, currentFrame: 0 };
        }
      }
      return { playing: !state.playing };
    }),

  replayPlayback: () =>
    set((state) => ({
      currentFrame: 0,
      playing: true,
      replayNonce: state.replayNonce + 1,
    })),

  setCurrentFrame: (frame) => {
    const { durationSec, fps } = get().settings;
    const totalFrames = Math.max(1, Math.round(durationSec * fps));
    const clamped = Math.max(0, Math.min(totalFrames - 1, Math.round(frame)));
    set({ currentFrame: clamped });
  },

  stepFrame: (delta) => {
    const { durationSec, fps } = get().settings;
    const totalFrames = Math.max(1, Math.round(durationSec * fps));
    const next = (get().currentFrame + delta + totalFrames) % totalFrames;
    set({ playing: false, currentFrame: next });
  },

  stepSeconds: (deltaSec) => {
    const { durationSec, fps, loopMode } = get().settings;
    const totalFrames = Math.max(1, Math.round(durationSec * fps));
    const raw = get().currentFrame + Math.round(deltaSec * fps);
    const next =
      loopMode === 'seamless'
        ? ((raw % totalFrames) + totalFrames) % totalFrames
        : Math.max(0, Math.min(totalFrames - 1, raw));
    set({ playing: false, currentFrame: next });
  },

  setViewMode: (viewMode) => set({ viewMode }),

  toggleSafeArea: () => set((state) => ({ showSafeArea: !state.showSafeArea })),

  toggleRightPanel: () => set((state) => ({ showRightPanel: !state.showRightPanel })),

  setRightPanelTab: (rightPanelTab) =>
    set({
      rightPanelTab: rightPanelTab === 'mcp' ? 'stage' : rightPanelTab,
      mcpDrawerOpen: rightPanelTab === 'mcp' ? true : get().mcpDrawerOpen,
      showRightPanel: true,
    }),

  setMcpDrawerOpen: (mcpDrawerOpen) => set({ mcpDrawerOpen }),

  toggleMcpDrawer: () => set((state) => ({ mcpDrawerOpen: !state.mcpDrawerOpen })),

  setExportDialogOpen: (exportDialogOpen) => set({ exportDialogOpen }),

  openExportDialog: (mode = 'setup') =>
    set({ exportDialogOpen: true, exportDialogMode: mode }),

  setExportDialogMode: (exportDialogMode) => set({ exportDialogMode }),

  setCatalogOpen: (catalogOpen) => {
    set({ catalogOpen });
    if (catalogOpen) {
      void get().fetchCatalog();
    }
  },

  fetchCatalog: async () => {
    set({ catalogLoading: true, catalogError: null });
    const res = await defaultVideoBridgeAdapter.getCatalog();
    if (!res.ok) {
      // Keep locally cached catalog entries visible even when port 4120 is offline
      const cached = get().catalogEntries;
      set({
        catalogLoading: false,
        catalogError:
          cached.length > 0
            ? `${res.error || 'Video MCP offline (port 4120)'} — showing ${cached.length} locally cached project(s).`
            : res.error || 'Start Video MCP (port 4120) to sync catalog.',
      });
      return;
    }
    set({
      catalogLoading: false,
      catalogEntries: res.entries,
      catalogCount: res.entries.length,
      catalogPath: res.catalogPath ?? null,
      catalogError: null,
    });
    get().schedulePersistLocal();
  },

  loadCatalogScene: async (id, newTab = false) => {
    const res = await defaultVideoBridgeAdapter.loadCatalogEntry({ id, newTab });
    if (res.ok && res.snapshot) {
      get().applyServerSnapshot(res.snapshot, { forceFocus: true });
      set({ catalogOpen: false, viewMode: 'live', playing: true });
      get().showToast(`Loaded project`);
      return;
    }
    if (res.ok && res.localEntry && res.localCode) {
      const entry = res.localEntry;
      const nextSettings: VideoSettings = {
        ...get().settings,
        resolution: entry.resolution ?? '4k',
        aspectRatio: entry.aspectRatio ?? '16:9',
        fps: entry.fps ?? 60,
        durationSec: entry.durationSec ?? 10,
        loopMode: entry.loopMode ?? 'seamless',
        backgroundMode: entry.backgroundMode ?? 'studio',
        format: entry.backgroundMode === 'transparent' ? 'mov-prores4444' : 'mp4-h264',
      };
      const loadedScene: VideoSceneState = {
        sceneId: entry.id,
        title: entry.title,
        engine: entry.engine,
        code: res.localCode,
        updatedAt: entry.updatedAt || new Date().toISOString(),
        niche: entry.niche,
        tags: entry.tags,
      };
      set((state) => {
        const targetTabId = newTab ? `tab_${Date.now().toString(36)}` : state.activeTabId;
        const summary: VideoTabSummary = {
          ...INITIAL_TAB_SUMMARY,
          tabId: targetTabId,
          title: entry.title,
          status: 'ready',
          engine: entry.engine,
          hasScene: true,
          resolution: nextSettings.resolution,
          aspectRatio: nextSettings.aspectRatio ?? '16:9',
          fps: nextSettings.fps,
          durationSec: nextSettings.durationSec,
          backgroundMode: nextSettings.backgroundMode,
          updatedAt: loadedScene.updatedAt,
        };
        const exists = state.tabs.some((t) => t.tabId === targetTabId);
        const nextTabs = exists
          ? state.tabs.map((t) => (t.tabId === targetTabId ? summary : t))
          : [...state.tabs, summary];
        return {
          tabs: nextTabs,
          activeTabId: targetTabId,
          scene: loadedScene,
          settings: nextSettings,
          scenesByTabId: {
            ...state.scenesByTabId,
            [targetTabId]: { scene: loadedScene, settings: nextSettings },
          },
          catalogOpen: false,
          viewMode: 'live',
          playing: true,
          currentFrame: 0,
        };
      });
      get().schedulePersistLocal();
      get().showToast(`Loaded "${entry.title}" (Offline Preview)`);
      return;
    }
    get().showToast(res.error || 'Could not load saved scene source from disk');
  },

  deleteCatalogEntry: async (id) => {
    const res = await defaultVideoBridgeAdapter.deleteCatalogEntry(id);
    if (!res.ok) {
      get().showToast(res.error || 'Could not delete catalog entry');
      return;
    }
    set((state) => {
      const next = state.catalogEntries.filter((e) => e.id !== id);
      return {
        catalogEntries: next,
        catalogCount: typeof res.count === 'number' ? res.count : next.length,
      };
    });
    get().schedulePersistLocal();
    get().showToast('Removed project');
  },

  saveSceneThumbnail: async (sceneId, dataUrl) => {
    if (!sceneId || !dataUrl) return;
    set((state) => ({
      thumbnailsById: { ...state.thumbnailsById, [sceneId]: dataUrl },
    }));
    get().schedulePersistLocal();
    const res = await defaultVideoBridgeAdapter.uploadCatalogThumbnail(sceneId, dataUrl);
    if (res.ok && res.thumbnailUrl) {
      set((state) => ({
        catalogEntries: state.catalogEntries.map((e) =>
          e.id === sceneId ? { ...e, thumbnailUrl: res.thumbnailUrl! } : e
        ),
      }));
    }
  },

  exportCatalogBackup: async () => {
    try {
      const serverRes = await defaultVideoBridgeAdapter.exportCatalogBackup();
      const payload =
        serverRes.ok && serverRes.bundle
          ? serverRes.bundle
          : {
              version: 1,
              exportedAt: new Date().toISOString(),
              entries: get().catalogEntries.map((e) => ({
                ...e,
                thumbnailBase64: e.thumbnailDataUrl || get().thumbnailsById[e.id],
              })),
            };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const dateStr = new Date().toISOString().slice(0, 10);
      const saved = await triggerBlobDownload(blob, `vectormotion-video-backup-${dateStr}.json`);
      if (saved.saved) {
        get().showToast(`Exported ${payload.entries.length} project(s) to JSON`);
      }
    } catch (err) {
      get().showToast(err instanceof Error ? `Backup failed: ${err.message}` : 'Backup export failed');
    }
  },

  importCatalogBackup: async (file) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { entries?: unknown[] };
      if (!parsed || !Array.isArray(parsed.entries)) {
        get().showToast('Invalid JSON backup file');
        return;
      }
      const res = await defaultVideoBridgeAdapter.importCatalogBackup({
        entries: parsed.entries,
      });
      if (res.ok) {
        await get().fetchCatalog();
        get().showToast(`Imported ${res.importedCount ?? 0} project(s) cleanly`);
      } else {
        // Offline fallback merge into browser cache
        const valid = parsed.entries.filter(
          (e): e is VideoCatalogEntry =>
            Boolean(e && typeof e === 'object' && typeof (e as VideoCatalogEntry).title === 'string')
        );
        set((state) => ({
          catalogEntries: [...valid, ...state.catalogEntries.filter((x) => !valid.some((v) => v.id === x.id))],
          catalogCount: valid.length + state.catalogEntries.filter((x) => !valid.some((v) => v.id === x.id)).length,
        }));
        get().schedulePersistLocal();
        get().showToast(`Imported ${valid.length} project(s) into local cache`);
      }
    } catch (err) {
      get().showToast(err instanceof Error ? `Import failed: ${err.message}` : 'Invalid backup JSON');
    }
  },

  startRender: async (tier, tabId) => {
    const targetTabId = tabId || get().activeTabId;
    const cachedScene = get().scenesByTabId[targetTabId]?.scene ?? get().scene;
    if (!cachedScene) {
      get().showToast('Load a scene first before rendering');
      return;
    }
    set({ exportSubmitting: true, playing: false });
    try {
      if (targetTabId === get().activeTabId && get().scene) {
        defaultVideoBridgeAdapter.syncSettings(get().settings, targetTabId);
        defaultVideoBridgeAdapter.syncScene(
          {
            sceneId: get().scene!.sceneId,
            title: get().scene!.title,
            engine: get().scene!.engine,
            code: get().scene!.code,
            description: get().scene!.description,
          },
          targetTabId
        );
      }
      const res = await defaultVideoBridgeAdapter.triggerRender(tier, targetTabId);
      if (res.snapshot) {
        get().applyServerSnapshot(res.snapshot);
      }
      if (!res.ok) {
        get().showToast(
          res.error || 'Could not start render (ensure Video MCP is running on port 4120)'
        );
      } else {
        if (tier === 'final') set({exportDialogMode: 'monitor'});
        get().showToast(
          tier === 'draft'
            ? 'Draft Preview + 3×3 Contact Sheet started...'
            : 'Export started — progress shown below'
        );
      }
    } finally {
      set({ exportSubmitting: false });
    }
  },

  enqueueReadyTabs: async (onlyReady = true) => {
    if (onlyReady) {
      const readyCount = get().tabs.filter(eligibleForBatch).length;
      if (readyCount === 0) {
        get().showToast('No tabs marked READY for export');
        return;
      }
    }
    set({ exportSubmitting: true, playing: false });
    try {
      const res = await defaultVideoBridgeAdapter.enqueueExports({
        queueReady: true,
        onlyReady,
      });
      if (res.snapshot) {
        get().applyServerSnapshot(res.snapshot);
      }
      if (!res.ok) {
        get().showToast(
          res.error || (onlyReady ? 'No READY tabs to enqueue' : 'No scenes ready to enqueue')
        );
      } else {
        set({exportDialogMode: 'monitor'});
        get().showToast(`Queued ${res.queuedCount ?? 1} video(s) for sequential export`);
      }
    } finally {
      set({ exportSubmitting: false });
    }
  },

  pauseRender: async () => {
    const res = await defaultVideoBridgeAdapter.pauseRender();
    if (res.snapshot) get().applyServerSnapshot(res.snapshot);
    get().showToast(res.ok ? 'Export paused' : res.error || 'Could not pause export');
  },

  resumeRender: async () => {
    const res = await defaultVideoBridgeAdapter.resumeRender();
    if (res.snapshot) get().applyServerSnapshot(res.snapshot);
    get().showToast(res.ok ? 'Export resumed' : res.error || 'Could not resume export');
  },

  cancelRender: async (opts) => {
    const currentTabId = get().activeTabId;
    const res = await defaultVideoBridgeAdapter.cancelRender(
      opts?.jobId
        ? { jobId: opts.jobId, tier: opts.tier ?? 'final' }
        : { ...opts, tabId: currentTabId }
    );
    if (res.snapshot) {
      const snap = res.snapshot;
      const nextQueue = snap.exportQueue
        ? mergeMonotonicExportQueue(get().exportQueue, snap.exportQueue)
        : get().exportQueue;
      publishVideoExportSummary(nextQueue);
      set((state) => {
        const currentTabQueueJob = nextQueue.find(
          (q) => q.tabId === state.activeTabId && (q.status === 'rendering' || q.status === 'queued')
        );
        const sameTab = snap.activeTabId === state.activeTabId;
        return {
          tabs: snap.tabs && snap.tabs.length > 0 ? snap.tabs : state.tabs,
          exportQueue: nextQueue,
          wakeLockActive: snap.wakeLockActive ?? false,
          renderJob: sameTab
            ? snap.renderJob
            : currentTabQueueJob
              ? {
                  status: currentTabQueueJob.status === 'rendering' ? 'rendering' : 'idle',
                  tier: 'final',
                  jobId: currentTabQueueJob.jobId,
                  paused: currentTabQueueJob.paused,
                  frame: currentTabQueueJob.frame,
                  totalFrames: currentTabQueueJob.totalFrames,
                  elapsedSec: currentTabQueueJob.elapsedSec,
                  etaSec: currentTabQueueJob.etaSec,
                }
              : state.renderJob.status === 'rendering' || state.renderJob.status === 'drafting'
                ? { status: 'cancelled', tier: state.renderJob.tier, frame: 0, totalFrames: 0, elapsedSec: 0, etaSec: null }
                : state.renderJob,
        };
      });
    }
    if (!res.ok) {
      get().showToast(res.error || 'No active render to cancel');
    } else {
      get().showToast('Cancelled render cleanly');
    }
  },

  clearCompletedExports: () => {
    set((state) => {
      const finishedIds = state.exportQueue
        .filter((q) => q.status === 'complete' || q.status === 'error' || q.status === 'cancelled')
        .map((q) => q.jobId);
      const merged = Array.from(new Set([...state.dismissedCompletedJobIds, ...finishedIds]));
      return { dismissedCompletedJobIds: merged };
    });
  },

  toggleKeepAwake: async (enabled) => {
    set({ keepAwakeEnabled: enabled });
    const res = await defaultVideoBridgeAdapter.setWakeLockEnabled(enabled);
    if (res.ok) {
      set({
        keepAwakeEnabled: res.keepAwakeEnabled ?? enabled,
        wakeLockActive: res.wakeLockActive ?? false,
      });
    }
    const hasRendering = get().exportQueue.some((q) => q.status === 'rendering');
    void syncBrowserScreenWakeLock(enabled && hasRendering);
    get().schedulePersistLocal();
  },

  chooseDefaultExportsFolder: async () => {
    const res = await defaultVideoBridgeAdapter.chooseExportsFolder();
    if (!res.ok) {
      get().showToast(res.error || 'Start Video MCP (port 4120) to pick Exports folder');
      return;
    }
    if (res.selected && res.exportsDir) {
      set((state) => ({
        customExportsDir: res.exportsDir!,
        outputDirs: { ...state.outputDirs, exportsDir: res.exportsDir! },
      }));
      get().schedulePersistLocal();
      get().showToast(`Default Exports folder: ${res.exportsDir}`);
    }
  },

  runAudit: async () => {
    const scene = get().scene;
    if (!scene) {
      get().showToast('Load a scene first before running audit');
      return;
    }
    const tabId = get().activeTabId;
    defaultVideoBridgeAdapter.syncSettings(get().settings, tabId);
    defaultVideoBridgeAdapter.syncScene(
      {
        sceneId: scene.sceneId,
        title: scene.title,
        engine: scene.engine,
        code: scene.code,
        description: scene.description,
      },
      tabId
    );
    const res = await defaultVideoBridgeAdapter.triggerAudit(tabId);
    if (!res.ok) {
      get().showToast(res.error || 'Audit failed — ensure Video MCP is running on port 4120');
    } else {
      get().showToast('Video Audit completed');
    }
  },

  openOutputFolder: async (bucket = 'root') => {
    const res = await defaultVideoBridgeAdapter.openOutputFolder(bucket);
    if (res.ok) {
      get().showToast(
        bucket === 'drafts'
          ? 'Opened Inspection Shots folder'
          : bucket === 'exports'
            ? 'Opened Video Exports folder'
            : 'Opened Video Output folder'
      );
    } else {
      get().showToast(res.error || 'Start Video MCP (port 4120) to open folder');
    }
  },

  saveRenderedVideoAs: async () => {
    const { artifacts, scene, settings } = get();
    if (!artifacts.finalOutputUrl) {
      get().showToast('Render the final video first before saving');
      return;
    }
    try {
      const resp = await fetch(artifacts.finalOutputUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const rawPath = artifacts.finalOutputPath || '';
      const fromPath = rawPath.split(/[\\/]/).pop();
      const ext =
        settings.backgroundMode === 'transparent' || settings.format === 'mov-prores4444'
          ? 'mov'
          : 'mp4';
      const fallbackName = `${(scene?.sceneId || 'vectormotion_video')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')}_${settings.resolution}_${settings.fps}fps.${ext}`;
      const filename = fromPath || fallbackName;
      const result = await triggerBlobDownload(blob, filename);
      if (result.saved) {
        get().showToast(`Saved ${result.filename}`);
      }
    } catch (err) {
      get().showToast(
        err instanceof Error ? `Save failed: ${err.message}` : 'Failed to save rendered video'
      );
    }
  },

  clearMcpActivityLog: () => set({ mcpActivityLog: [] }),

  dismissInspectionBanner: () => set({ inspectionBanner: null }),

  dismissExportCompleteBanner: () => set({ exportCompleteBanner: null }),

  showToast: (message) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastNotice: message });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      set({ toastNotice: null });
    }, 3200);
  },

  registerRuntimeDisposer: (fn) => {
    runtimeDisposers.add(fn);
    return () => {
      runtimeDisposers.delete(fn);
    };
  },

  releaseRuntimeResources: () => {
    set({ playing: false });
    void syncBrowserScreenWakeLock(false);
    const disposers = Array.from(runtimeDisposers);
    runtimeDisposers.clear();
    for (const disposer of disposers) {
      try {
        disposer();
      } catch {
        // Ensure every disposer runs safely
      }
    }
  },
}));

useWorkspaceStore.subscribe((state, prevState) => {
  if (state.followAiRevision === prevState.followAiRevision) return;
  const next = state.followAiGlobal;
  const cur = useVideoStudioStore.getState();
  if (cur.followAiLive !== next) {
    useVideoStudioStore.setState({ followAiLive: next });
    cur.schedulePersistLocal();
  }
  if (
    next &&
    cur.aiActiveTabId &&
    cur.aiActiveTabId !== cur.activeTabId &&
    cur.bridgeStatus === 'connected'
  ) {
    void defaultVideoBridgeAdapter.switchTab(cur.aiActiveTabId).then((res) => {
      if (res.snapshot) useVideoStudioStore.getState().applyServerSnapshot(res.snapshot, { forceFocus: true });
    });
  }
});
