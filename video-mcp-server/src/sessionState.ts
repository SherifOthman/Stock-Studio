import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideDir,
  ensureVideoOutputDirs,
  resolveVideoOutputDirs,
} from './outputPaths.js';
import { appendVideoCatalogEntry, getVideoCatalogCount } from './videoCatalog.js';

export type VideoEngineMode = '3d-webgl' | '2d-canvas';
export type VideoResolutionPreset = '1080p' | '4k';
export type VideoAspectRatio = '16:9' | '9:16';
export type VideoFps = 30 | 60;
export type VideoLoopMode = 'seamless' | 'oneshot-3act';
export type VideoBackgroundMode = 'studio' | 'black' | 'greenscreen' | 'transparent';
export type VideoOutputFormat = 'mp4-h264' | 'mov-prores4444';
export type VideoTabWorkflowStatus = 'in_progress' | 'ready' | 'queued' | 'rendering';

export interface VideoSettings {
  resolution: VideoResolutionPreset;
  aspectRatio?: VideoAspectRatio;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  introSec: number;
  outroSec: number;
  backgroundMode: VideoBackgroundMode;
  format: VideoOutputFormat;
}

export interface VideoSceneRecord {
  sceneId: string;
  title: string;
  engine: VideoEngineMode;
  code: string;
  updatedAt: string;
  description?: string;
  niche?: string;
  tags?: string[];
}

export interface VideoRenderArtifacts {
  draftMp4Path: string | null;
  draftMp4Url: string | null;
  contactSheetPath: string | null;
  contactSheetUrl: string | null;
  finalOutputPath: string | null;
  finalOutputUrl: string | null;
  renderedAt: string | null;
}

export interface VideoRenderJobState {
  status: 'idle' | 'drafting' | 'rendering' | 'complete' | 'cancelled' | 'error';
  paused?: boolean;
  tier: 'draft' | 'final' | null;
  jobId?: string | null;
  frame: number;
  totalFrames: number;
  elapsedSec: number;
  etaSec: number | null;
  message?: string;
  error?: string;
}

export interface VideoAuditCheckItem {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  detail: string;
}

export interface VideoAuditState {
  status: 'unrun' | 'pass' | 'warn' | 'fail';
  checkedAt: string | null;
  summary: string;
  loopDeltaMae: number | null;
  backgroundPurityOk: boolean | null;
  framingIssues: string[];
  checks: VideoAuditCheckItem[];
}

export interface VideoTabState {
  tabId: string;
  title: string;
  status: VideoTabWorkflowStatus;
  scene: VideoSceneRecord | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifacts;
  audit: VideoAuditState;
  updatedAt: string;
}

export interface VideoTabSummary {
  tabId: string;
  title: string;
  status: VideoTabWorkflowStatus;
  engine: VideoEngineMode | null;
  hasScene: boolean;
  resolution: VideoResolutionPreset;
  aspectRatio: VideoAspectRatio;
  fps: VideoFps;
  durationSec: number;
  backgroundMode: VideoBackgroundMode;
  auditStatus: VideoAuditState['status'];
  hasDraft: boolean;
  hasFinal: boolean;
  updatedAt: string;
}

export interface VideoRenderQueueItem {
  jobId: string;
  tabId: string;
  title: string;
  resolution: VideoResolutionPreset;
  aspectRatio: VideoAspectRatio;
  fps: VideoFps;
  backgroundMode: VideoBackgroundMode;
  format: VideoOutputFormat;
  status: 'queued' | 'rendering' | 'complete' | 'cancelled' | 'error';
  paused?: boolean;
  message?: string;
  frame: number;
  totalFrames: number;
  elapsedSec: number;
  etaSec: number | null;
  outputDir: string;
  outputPath?: string | null;
  outputUrl?: string | null;
  error?: string;
  createdAt: string;
}

export interface VideoSessionSnapshot {
  service: 'vectormotion-video';
  version: string;
  outputDirs: {
    rootDir: string;
    draftsDir: string;
    exportsDir: string;
  };
  activeTabId: string;
  tabs: VideoTabSummary[];
  scene: VideoSceneRecord | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifacts;
  audit: VideoAuditState;
  exportQueue: VideoRenderQueueItem[];
  keepAwakeEnabled: boolean;
  wakeLockActive: boolean;
  customExportsDir: string | null;
  catalogCount: number;
}

export const WORKSPACE_STATE_FILENAME = 'video-workspace-state.json';
export const MAX_VIDEO_TABS = 10;

export const DEFAULT_VIDEO_SETTINGS: VideoSettings = {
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

function createIdleRenderJob(): VideoRenderJobState {
  return {
    status: 'idle',
    tier: null,
    jobId: null,
    frame: 0,
    totalFrames: 0,
    elapsedSec: 0,
    etaSec: null,
  };
}

function createEmptyArtifacts(): VideoRenderArtifacts {
  return {
    draftMp4Path: null,
    draftMp4Url: null,
    contactSheetPath: null,
    contactSheetUrl: null,
    finalOutputPath: null,
    finalOutputUrl: null,
    renderedAt: null,
  };
}

function createEmptyAudit(summary = 'No video scene audited yet.'): VideoAuditState {
  return {
    status: 'unrun',
    checkedAt: null,
    summary,
    loopDeltaMae: null,
    backgroundPurityOk: null,
    framingIssues: [],
    checks: [],
  };
}

function createBlankTab(tabId: string, title = 'Untitled Scene'): VideoTabState {
  return {
    tabId,
    title,
    status: 'in_progress',
    scene: null,
    settings: { ...DEFAULT_VIDEO_SETTINGS },
    renderJob: createIdleRenderJob(),
    artifacts: createEmptyArtifacts(),
    audit: createEmptyAudit(),
    updatedAt: new Date().toISOString(),
  };
}

function cloneTab(tab: VideoTabState): VideoTabState {
  return {
    ...tab,
    scene: tab.scene ? { ...tab.scene, tags: tab.scene.tags ? [...tab.scene.tags] : undefined } : null,
    settings: { ...tab.settings },
    renderJob: { ...tab.renderJob },
    artifacts: { ...tab.artifacts },
    audit: {
      ...tab.audit,
      framingIssues: [...tab.audit.framingIssues],
      checks: tab.audit.checks.map((c) => ({ ...c })),
    },
  };
}

export function normalizeVideoSettings(
  current: VideoSettings,
  patch: Partial<VideoSettings>
): VideoSettings {
  const next: VideoSettings = {
    ...current,
    ...patch,
  };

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

export interface VideoSessionStoreOptions {
  /** Persist tabs & workspace state to `<VIDEO_OUTPUT_DIR>/video-workspace-state.json`. */
  persist?: boolean;
  /** Optional root directory override (useful for isolated tests). */
  overrideRoot?: string;
}

interface PersistedWorkspacePayload {
  version: number;
  updatedAt: string;
  activeTabId: string;
  customExportsDir: string | null;
  keepAwakeEnabled: boolean;
  tabs: VideoTabState[];
}

export class VideoSessionStore {
  private tabs: VideoTabState[] = [];
  private activeTabId: string = 'tab_1';
  private tabCounter = 1;
  private exportQueue: VideoRenderQueueItem[] = [];
  private keepAwakeEnabled = true;
  private wakeLockActive = false;
  private customExportsDir: string | null = null;
  private persistEnabled: boolean;
  readonly overrideRoot?: string;

  constructor(options?: VideoSessionStoreOptions) {
    this.persistEnabled = Boolean(options?.persist);
    this.overrideRoot = options?.overrideRoot;

    const loaded = this.persistEnabled ? this.loadFromDisk() : false;
    if (!loaded) {
      this.tabs = [createBlankTab('tab_1', 'Video 1')];
      this.activeTabId = 'tab_1';
    }
  }

  private getStateFilePath(): string {
    const dirs = resolveVideoOutputDirs({ overrideRoot: this.overrideRoot });
    const filePath = path.join(dirs.rootDir, WORKSPACE_STATE_FILENAME);
    assertPathInsideDir(dirs.rootDir, filePath);
    return filePath;
  }

  private persistToDisk(): void {
    if (!this.persistEnabled) return;
    try {
      const dirs = ensureVideoOutputDirs(
        resolveVideoOutputDirs({ overrideRoot: this.overrideRoot })
      );
      const statePath = path.join(dirs.rootDir, WORKSPACE_STATE_FILENAME);
      assertPathInsideDir(dirs.rootDir, statePath);
      const payload: PersistedWorkspacePayload = {
        version: 2,
        updatedAt: new Date().toISOString(),
        activeTabId: this.activeTabId,
        customExportsDir: this.customExportsDir,
        keepAwakeEnabled: this.keepAwakeEnabled,
        tabs: this.tabs.map((tab) => cloneTab(tab)),
      };
      const tmpPath = `${statePath}.tmp_${process.pid}_${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpPath, statePath);
    } catch {
      // Best-effort disk persistence
    }
  }

  private loadFromDisk(): boolean {
    try {
      const statePath = this.getStateFilePath();
      if (!fs.existsSync(statePath)) return false;
      const raw = fs.readFileSync(statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedWorkspacePayload>;
      if (!parsed || !Array.isArray(parsed.tabs) || parsed.tabs.length === 0) {
        return false;
      }

      const restoredTabs: VideoTabState[] = [];
      for (const rawTab of parsed.tabs.slice(0, MAX_VIDEO_TABS)) {
        if (!rawTab || typeof rawTab !== 'object' || typeof rawTab.tabId !== 'string') continue;
        const cleanStatus: VideoTabWorkflowStatus =
          rawTab.status === 'ready'
            ? 'ready'
            : 'in_progress'; // Reset transient 'queued'/'rendering' on server restart
        const cleanRenderJob = createIdleRenderJob();
        const settings = normalizeVideoSettings(
          DEFAULT_VIDEO_SETTINGS,
          rawTab.settings ?? {}
        );
        const scene =
          rawTab.scene &&
          typeof rawTab.scene.title === 'string' &&
          typeof rawTab.scene.code === 'string'
            ? { ...rawTab.scene }
            : null;
        const audit: VideoAuditState = rawTab.audit
          ? {
              status: rawTab.audit.status ?? 'unrun',
              checkedAt: rawTab.audit.checkedAt ?? null,
              summary: rawTab.audit.summary ?? 'Restored from saved workspace.',
              loopDeltaMae: rawTab.audit.loopDeltaMae ?? null,
              backgroundPurityOk: rawTab.audit.backgroundPurityOk ?? null,
              framingIssues: Array.isArray(rawTab.audit.framingIssues)
                ? [...rawTab.audit.framingIssues]
                : [],
              checks: Array.isArray(rawTab.audit.checks)
                ? rawTab.audit.checks.map((c) => ({ ...c }))
                : [],
            }
          : createEmptyAudit();
        const artifacts: VideoRenderArtifacts = {
          ...createEmptyArtifacts(),
          ...(rawTab.artifacts ?? {}),
        };
        restoredTabs.push({
          tabId: rawTab.tabId,
          title:
            typeof rawTab.title === 'string' && rawTab.title.trim()
              ? rawTab.title.trim()
              : scene?.title || rawTab.tabId,
          status: cleanStatus,
          scene,
          settings,
          renderJob: cleanRenderJob,
          artifacts,
          audit,
          updatedAt:
            typeof rawTab.updatedAt === 'string'
              ? rawTab.updatedAt
              : new Date().toISOString(),
        });

        const matchNum = /^tab_(\d+)$/.exec(rawTab.tabId);
        if (matchNum) {
          this.tabCounter = Math.max(this.tabCounter, Number(matchNum[1]));
        }
      }

      if (restoredTabs.length === 0) return false;
      this.tabs = restoredTabs;
      const hasActive =
        typeof parsed.activeTabId === 'string' &&
        this.tabs.some((t) => t.tabId === parsed.activeTabId);
      this.activeTabId = hasActive ? parsed.activeTabId! : this.tabs[0].tabId;
      this.customExportsDir =
        typeof parsed.customExportsDir === 'string' && parsed.customExportsDir.trim()
          ? parsed.customExportsDir.trim()
          : null;
      if (typeof parsed.keepAwakeEnabled === 'boolean') {
        this.keepAwakeEnabled = parsed.keepAwakeEnabled;
      }
      return true;
    } catch {
      return false;
    }
  }

  private resolveTab(tabId?: string): VideoTabState {
    if (tabId) {
      const found = this.tabs.find((t) => t.tabId === tabId);
      if (!found) {
        throw new Error(`Unknown video tabId "${tabId}". Call list_video_tabs to inspect open tabs.`);
      }
      return found;
    }
    let active = this.tabs.find((t) => t.tabId === this.activeTabId);
    if (!active) {
      active = this.tabs[0];
      if (!active) {
        active = createBlankTab('tab_1', 'Video 1');
        this.tabs = [active];
      }
      this.activeTabId = active.tabId;
    }
    return active;
  }

  getTabState(tabId?: string): VideoTabState {
    return cloneTab(this.resolveTab(tabId));
  }

  getActiveTabId(): string {
    return this.resolveTab().tabId;
  }

  listTabs(): VideoTabSummary[] {
    return this.tabs.map((t) => ({
      tabId: t.tabId,
      title: t.title,
      status: t.status,
      engine: t.scene?.engine ?? null,
      hasScene: Boolean(t.scene),
      resolution: t.settings.resolution,
      aspectRatio: t.settings.aspectRatio ?? '16:9',
      fps: t.settings.fps,
      durationSec: t.settings.durationSec,
      backgroundMode: t.settings.backgroundMode,
      auditStatus: t.audit.status,
      hasDraft: Boolean(t.artifacts.draftMp4Path || t.artifacts.contactSheetPath),
      hasFinal: Boolean(t.artifacts.finalOutputPath),
      updatedAt: t.updatedAt,
    }));
  }

  createTab(options?: {
    tabId?: string;
    title?: string;
    settings?: Partial<VideoSettings>;
    switchTo?: boolean;
  }): VideoTabState {
    if (this.tabs.length >= MAX_VIDEO_TABS) {
      throw new Error(`Maximum of ${MAX_VIDEO_TABS} open video tabs reached. Close an unused tab first.`);
    }
    let nextId = options?.tabId
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .slice(0, 32);
    if (!nextId || this.reservedForExport(nextId) || this.tabs.some((t) => t.tabId === nextId)) {
      do {
        this.tabCounter += 1;
        nextId = `tab_${this.tabCounter}`;
      } while (this.reservedForExport(nextId) || this.tabs.some((t) => t.tabId === nextId));
    }

    const tab = createBlankTab(
      nextId,
      options?.title?.trim().slice(0, 80) || `Video ${this.tabCounter}`
    );
    if (options?.settings) {
      tab.settings = normalizeVideoSettings(tab.settings, options.settings);
    }
    this.tabs.push(tab);
    if (options?.switchTo !== false) {
      this.activeTabId = tab.tabId;
    }
    this.persistToDisk();
    return cloneTab(tab);
  }

  switchTab(tabId: string): VideoTabState {
    const target = this.resolveTab(tabId);
    this.activeTabId = target.tabId;
    this.persistToDisk();
    return cloneTab(target);
  }

  // A background render keeps its original tab ID until its last write.
  private reservedForExport(id: string): boolean {
    return this.exportQueue.some(job => job.tabId === id &&
      (job.status === 'rendering' || job.status === 'queued'));
  }

  closeTab(tabId: string): { closedTabId: string; activeTabId: string; remainingTabs: number } {
    const idx = this.tabs.findIndex((t) => t.tabId === tabId);
    if (idx === -1) {
      throw new Error(`Unknown video tabId "${tabId}".`);
    }
    if (this.tabs.length === 1) {
      let n = 1;
      while (this.reservedForExport('tab_' + n)) n++;
      const replacement = createBlankTab('tab_' + n, 'Video 1');
      this.tabs = [replacement];
      this.activeTabId = replacement.tabId;
      this.persistToDisk();
      return { closedTabId: tabId, activeTabId: this.activeTabId, remainingTabs: 1 };
    }
    this.tabs.splice(idx, 1);
    if (this.activeTabId === tabId) {
      const fallback = this.tabs[Math.max(0, idx - 1)] || this.tabs[0];
      this.activeTabId = fallback.tabId;
    }
    this.persistToDisk();
    return {
      closedTabId: tabId,
      activeTabId: this.activeTabId,
      remainingTabs: this.tabs.length,
    };
  }

  setTabStatus(status: VideoTabWorkflowStatus, tabId?: string): VideoTabState {
    const tab = this.resolveTab(tabId);
    tab.status = status;
    tab.updatedAt = new Date().toISOString();
    this.persistToDisk();
    return cloneTab(tab);
  }

  getSnapshot(tabId?: string): VideoSessionSnapshot {
    const outputDirs = resolveVideoOutputDirs({ overrideRoot: this.overrideRoot });
    const effectiveExportsDir = this.customExportsDir || outputDirs.exportsDir;
    const active = cloneTab(this.resolveTab(tabId));
    return {
      service: 'vectormotion-video',
      version: '2.0.0',
      outputDirs: {
        ...outputDirs,
        exportsDir: effectiveExportsDir,
      },
      activeTabId: this.activeTabId,
      tabs: this.listTabs(),
      scene: active.scene,
      settings: active.settings,
      renderJob: active.renderJob,
      artifacts: active.artifacts,
      audit: active.audit,
      exportQueue: this.exportQueue.map((item) => ({ ...item })),
      keepAwakeEnabled: this.keepAwakeEnabled,
      wakeLockActive: this.wakeLockActive,
      customExportsDir: this.customExportsDir,
      catalogCount: getVideoCatalogCount(this.overrideRoot),
    };
  }

  updateSettings(patch: Partial<VideoSettings>, tabId?: string): VideoSettings {
    const tab = this.resolveTab(tabId);
    const next = normalizeVideoSettings(tab.settings, patch);
    if (Object.keys(next).some(key => next[key as keyof VideoSettings] !== tab.settings[key as keyof VideoSettings])) {
      tab.audit = createEmptyAudit('Settings changed. Run the audit again.');
      if (tab.status === 'ready') tab.status = 'in_progress';
    }
    tab.settings = next;
    tab.updatedAt = new Date().toISOString();
    this.persistToDisk();
    return { ...tab.settings };
  }

  setScene(
    input: {
      sceneId?: string;
      title: string;
      engine: VideoEngineMode;
      code: string;
      description?: string;
      niche?: string;
      tags?: string[];
      saveToCatalogDraft?: boolean;
    },
    tabId?: string
  ): VideoSceneRecord {
    const tab = this.resolveTab(tabId);
    const cleanId =
      (input.sceneId || input.title)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || `scene_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;

    const cleanTags = Array.isArray(input.tags)
      ? input.tags
          .map((t) => String(t).trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 16)
      : undefined;

    const nowIso = new Date().toISOString();
    tab.scene = {
      sceneId: cleanId,
      title: input.title.trim().slice(0, 120) || 'Untitled Procedural Video',
      engine: input.engine,
      code: input.code,
      description: input.description?.trim().slice(0, 300),
      niche: input.niche?.trim().slice(0, 64),
      tags: cleanTags,
      updatedAt: nowIso,
    };
    tab.title = tab.scene.title;
    if (tab.status !== 'queued' && tab.status !== 'rendering') {
      tab.status = 'in_progress';
    }
    tab.updatedAt = nowIso;

    tab.audit = createEmptyAudit(
      'Scene updated — run audit_video_scene or Render Draft to inspect.'
    );

    if (this.persistEnabled && input.saveToCatalogDraft !== false) {
      try {
        appendVideoCatalogEntry(
          {
            id: tab.scene.sceneId,
            title: tab.scene.title,
            engine: tab.scene.engine,
            niche: tab.scene.niche || '',
            summary: tab.scene.description || '',
            tags: tab.scene.tags || [],
            backgroundMode: tab.settings.backgroundMode,
            resolution: tab.settings.resolution,
            aspectRatio: tab.settings.aspectRatio ?? '16:9',
            fps: tab.settings.fps,
            durationSec: tab.settings.durationSec,
            loopMode: tab.settings.loopMode,
            exportFilename: '',
            status: 'draft',
            code: tab.scene.code,
          },
          this.overrideRoot
        );
      } catch {
        // Non-fatal auto-save
      }
    }

    this.persistToDisk();
    return { ...tab.scene };
  }

  updateRenderJob(patch: Partial<VideoRenderJobState>, tabId?: string): VideoRenderJobState {
    const tab = this.resolveTab(tabId);
    tab.renderJob = { ...tab.renderJob, ...patch };
    tab.updatedAt = new Date().toISOString();
    return { ...tab.renderJob };
  }

  updateArtifacts(patch: Partial<VideoRenderArtifacts>, tabId?: string): VideoRenderArtifacts {
    const tab = this.resolveTab(tabId);
    tab.artifacts = { ...tab.artifacts, ...patch };
    tab.updatedAt = new Date().toISOString();
    this.persistToDisk();
    return { ...tab.artifacts };
  }

  setAudit(next: VideoAuditState, tabId?: string): VideoAuditState {
    const tab = this.resolveTab(tabId);
    tab.audit = {
      ...next,
      framingIssues: [...next.framingIssues],
      checks: next.checks.map((c) => ({ ...c })),
    };
    tab.updatedAt = new Date().toISOString();
    this.persistToDisk();
    return tab.audit;
  }

  clearScene(tabId?: string): void {
    const tab = this.resolveTab(tabId);
    tab.scene = null;
    tab.status = 'in_progress';
    tab.audit = createEmptyAudit('No video scene loaded.');
    tab.updatedAt = new Date().toISOString();
    this.persistToDisk();
  }

  getExportQueue(): VideoRenderQueueItem[] {
    return this.exportQueue.map((i) => ({ ...i }));
  }

  setExportQueue(items: VideoRenderQueueItem[]): void {
    this.exportQueue = items.map((i) => ({ ...i }));
  }

  isKeepAwakeEnabled(): boolean {
    return this.keepAwakeEnabled;
  }

  setKeepAwakeEnabled(enabled: boolean): void {
    this.keepAwakeEnabled = enabled;
    this.persistToDisk();
  }

  setWakeLockActive(active: boolean): void {
    this.wakeLockActive = active;
  }

  getCustomExportsDir(): string | null {
    return this.customExportsDir;
  }

  setCustomExportsDir(dirPath: string | null): void {
    this.customExportsDir = dirPath && dirPath.trim() ? dirPath.trim() : null;
    this.persistToDisk();
  }

  getEffectiveExportsDir(): string {
    if (this.customExportsDir && this.customExportsDir.trim()) {
      return path.resolve(this.customExportsDir);
    }
    return resolveVideoOutputDirs({ overrideRoot: this.overrideRoot }).exportsDir;
  }
}
