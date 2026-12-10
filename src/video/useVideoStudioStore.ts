import { create } from 'zustand';
import { getVideoStarterById } from './starters';
import type {
  VideoAuditSummary,
  VideoBridgeConnectionStatus,
  VideoBridgeHealthStatus,
  VideoCatalogEntry,
  VideoOutputDirsInfo,
  VideoPreviewViewMode,
  VideoRenderArtifactPaths,
  VideoRenderJobState,
  VideoSceneState,
  VideoSessionSnapshot,
  VideoSettings,
} from './types';
import { defaultVideoBridgeAdapter } from './videoBridgeAdapter';

const DEFAULT_VIDEO_SETTINGS: VideoSettings = {
  resolution: '1080p',
  fps: 30,
  durationSec: 10,
  loopMode: 'seamless',
  introSec: 1.5,
  outroSec: 0,
  backgroundMode: 'studio',
  format: 'mp4-h264',
};

const DEFAULT_OUTPUT_DIRS: VideoOutputDirsInfo = {
  rootDir: 'D:\\VectorMotion-Videos',
  draftsDir: 'D:\\VectorMotion-Videos\\drafts',
  exportsDir: 'D:\\VectorMotion-Videos\\exports',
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
  summary: 'Load a starter or let AI author a scene, then run Audit or Draft Preview.',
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

function normalizeClientSettings(
  current: VideoSettings,
  patch: Partial<VideoSettings>
): VideoSettings {
  const next: VideoSettings = { ...current, ...patch };
  next.durationSec = Math.max(2, Math.min(30, Number(next.durationSec) || current.durationSec));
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
  return next;
}

const runtimeDisposers = new Set<() => void>();
let bridgeSubscribed = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export interface VideoStudioStoreState {
  scene: VideoSceneState | null;
  settings: VideoSettings;
  outputDirs: VideoOutputDirsInfo;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifactPaths;
  audit: VideoAuditSummary;
  playing: boolean;
  currentFrame: number;
  viewMode: VideoPreviewViewMode;
  showSafeArea: boolean;
  showRightPanel: boolean;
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
  toastNotice: string | null;

  activateBridge: () => void;
  deactivateBridge: () => void;
  toggleBridgeConnection: () => void;
  applyServerSnapshot: (snapshot: VideoSessionSnapshot) => void;
  updateSettings: (patch: Partial<VideoSettings>) => void;
  loadStarterScene: (starterId: string) => void;
  setRuntimeError: (error: string | null) => void;
  setPlaying: (playing: boolean) => void;
  togglePlaying: () => void;
  setCurrentFrame: (frame: number) => void;
  stepFrame: (delta: number) => void;
  setViewMode: (mode: VideoPreviewViewMode) => void;
  toggleSafeArea: () => void;
  toggleRightPanel: () => void;
  setCatalogOpen: (open: boolean) => void;
  fetchCatalog: () => Promise<void>;
  deleteCatalogEntry: (id: string) => Promise<void>;
  startRender: (tier: 'draft' | 'final') => Promise<void>;
  cancelRender: () => Promise<void>;
  runAudit: () => Promise<void>;
  openOutputFolder: (bucket?: 'root' | 'drafts' | 'exports') => Promise<void>;
  showToast: (message: string) => void;
  registerRuntimeDisposer: (fn: () => void) => () => void;
  releaseRuntimeResources: () => void;
}

export const useVideoStudioStore = create<VideoStudioStoreState>((set, get) => ({
  scene: null,
  settings: { ...DEFAULT_VIDEO_SETTINGS },
  outputDirs: { ...DEFAULT_OUTPUT_DIRS },
  renderJob: { ...DEFAULT_RENDER_JOB },
  artifacts: { ...DEFAULT_ARTIFACTS },
  audit: { ...DEFAULT_AUDIT },
  playing: false,
  currentFrame: 0,
  viewMode: 'live',
  showSafeArea: false,
  showRightPanel: true,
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
  toastNotice: null,

  activateBridge: () => {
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

  applyServerSnapshot: (snapshot) => {
    const totalFrames = Math.max(1, Math.round(snapshot.settings.durationSec * snapshot.settings.fps));
    const prevSceneUpdated = get().scene?.updatedAt;
    const nextSceneUpdated = snapshot.scene?.updatedAt;
    set((state) => ({
      scene: snapshot.scene,
      settings: snapshot.settings,
      outputDirs: snapshot.outputDirs,
      catalogCount:
        typeof snapshot.catalogCount === 'number' ? snapshot.catalogCount : state.catalogCount,
      renderJob: snapshot.renderJob,
      artifacts: snapshot.artifacts ?? DEFAULT_ARTIFACTS,
      audit: snapshot.audit,
      currentFrame:
        prevSceneUpdated !== nextSceneUpdated
          ? 0
          : Math.min(state.currentFrame, totalFrames - 1),
      runtimeError: prevSceneUpdated !== nextSceneUpdated ? null : state.runtimeError,
    }));
  },

  updateSettings: (patch) => {
    const next = normalizeClientSettings(get().settings, patch);
    const totalFrames = Math.max(1, Math.round(next.durationSec * next.fps));
    set((state) => ({
      settings: next,
      currentFrame: Math.min(state.currentFrame, totalFrames - 1),
    }));
    defaultVideoBridgeAdapter.syncSettings(next);
  },

  loadStarterScene: (starterId) => {
    const starter = getVideoStarterById(starterId);
    if (!starter) return;
    const nextScene: VideoSceneState = {
      sceneId: starter.id,
      title: starter.title,
      engine: starter.engine,
      code: starter.code,
      description: starter.description,
      updatedAt: new Date().toISOString(),
    };
    const nextSettings = normalizeClientSettings(get().settings, {
      durationSec: starter.recommendedDurationSec,
      loopMode: starter.recommendedLoopMode,
      backgroundMode: starter.recommendedBackgroundMode,
      introSec: starter.recommendedIntroSec,
      outroSec: starter.recommendedOutroSec,
    });
    set({
      scene: nextScene,
      settings: nextSettings,
      currentFrame: 0,
      playing: true,
      viewMode: 'live',
      runtimeError: null,
      audit: {
        status: 'unrun',
        checkedAt: null,
        summary: `Loaded starter "${starter.title}" — ready for live preview, audit, or draft render.`,
        loopDeltaMae: null,
        backgroundPurityOk: null,
        framingIssues: [],
        checks: [],
      },
    });
    defaultVideoBridgeAdapter.syncSettings(nextSettings);
    defaultVideoBridgeAdapter.syncScene({
      sceneId: nextScene.sceneId,
      title: nextScene.title,
      engine: nextScene.engine,
      code: nextScene.code,
      description: nextScene.description,
    });
    get().showToast(`Loaded "${starter.title}"`);
  },

  setRuntimeError: (runtimeError) => set({ runtimeError }),

  setPlaying: (playing) => set({ playing }),

  togglePlaying: () => set((state) => ({ playing: !state.playing })),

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

  setViewMode: (viewMode) => set({ viewMode }),

  toggleSafeArea: () => set((state) => ({ showSafeArea: !state.showSafeArea })),

  toggleRightPanel: () => set((state) => ({ showRightPanel: !state.showRightPanel })),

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
      set({
        catalogLoading: false,
        catalogError: res.error || 'Start Video MCP (port 4120) to view catalog.',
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
    get().showToast('Removed entry from Video Catalog');
  },

  startRender: async (tier) => {
    const scene = get().scene;
    if (!scene) {
      get().showToast('Load a scene first before rendering');
      return;
    }
    // Ensure server has latest scene & settings before triggering render
    defaultVideoBridgeAdapter.syncSettings(get().settings);
    defaultVideoBridgeAdapter.syncScene({
      sceneId: scene.sceneId,
      title: scene.title,
      engine: scene.engine,
      code: scene.code,
      description: scene.description,
    });
    const res = await defaultVideoBridgeAdapter.triggerRender(tier);
    if (!res.ok) {
      get().showToast(res.error || 'Could not start render (ensure Video MCP is running on port 4120)');
    } else {
      get().showToast(
        tier === 'draft'
          ? 'Draft Preview + 3×3 Contact Sheet started...'
          : 'Final Production Export started...'
      );
    }
  },

  cancelRender: async () => {
    const res = await defaultVideoBridgeAdapter.cancelRender();
    if (!res.ok) {
      get().showToast(res.error || 'No active render to cancel');
    } else {
      get().showToast('Render cancelled cleanly');
    }
  },

  runAudit: async () => {
    const scene = get().scene;
    if (!scene) {
      get().showToast('Load a scene first before running audit');
      return;
    }
    defaultVideoBridgeAdapter.syncSettings(get().settings);
    defaultVideoBridgeAdapter.syncScene({
      sceneId: scene.sceneId,
      title: scene.title,
      engine: scene.engine,
      code: scene.code,
      description: scene.description,
    });
    const res = await defaultVideoBridgeAdapter.triggerAudit();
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
          ? 'Opened Video Drafts folder'
          : bucket === 'exports'
            ? 'Opened Video Exports folder'
            : 'Opened Video Output folder'
      );
    } else {
      get().showToast(res.error || 'Start Video MCP (port 4120) to open output folder');
    }
  },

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
    // Pause playback and dispose any active WebGL / Canvas runtime resources while keeping scene code in store
    set({ playing: false });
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
