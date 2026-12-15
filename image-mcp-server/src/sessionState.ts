import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideDir,
  ensureImageOutputDirs,
  resolveImageOutputDirs,
} from './outputPaths.js';
import { appendImageCatalogEntry, getImageCatalogCount } from './imageCatalog.js';

export type ImageEngineMode = '3d-webgl' | '2d-canvas';
export type ImageDimensionPreset =
  | '16:9-wallpaper'
  | '3:2-photo'
  | '1:1-square'
  | '2:3-portrait'
  | '16:9-8k'
  | '3:1-banner'
  | 'custom';
export type ImageBackgroundMode = 'studio' | 'black' | 'transparent';
export type ImageOutputFormat = 'jpg' | 'png';
export type ImageTabWorkflowStatus = 'in_progress' | 'ready' | 'queued' | 'rendering';

export const IMAGE_DIMENSION_PRESETS: Record<
  Exclude<ImageDimensionPreset, 'custom'>,
  { width: number; height: number; label: string; usage: string }
> = {
  '16:9-wallpaper': {
    width: 6720,
    height: 3780,
    label: '6720×3780 (16:9 • 25.4 MP)',
    usage: 'Flagship desktop wallpapers, Hero UI banners, presentation slides',
  },
  '3:2-photo': {
    width: 6000,
    height: 4000,
    label: '6000×4000 (3:2 • 24 MP)',
    usage: 'Classic DSLR print & commercial editorial backgrounds',
  },
  '1:1-square': {
    width: 5000,
    height: 5000,
    label: '5000×5000 (1:1 • 25 MP)',
    usage: 'Square album covers, social carousels, textures & overlay packs',
  },
  '2:3-portrait': {
    width: 4000,
    height: 6000,
    label: '4000×6000 (2:3 • 24 MP)',
    usage: 'Vertical posters, mobile wallpapers, book covers & Pinterest/Stories',
  },
  '16:9-8k': {
    width: 8000,
    height: 4500,
    label: '8000×4500 (16:9 • 36 MP)',
    usage: 'Ultra-high-res 8K abstract displays & trade show backdrops',
  },
  '3:1-banner': {
    width: 10000,
    height: 3333,
    label: '10000×3333 (3:1 • 33.3 MP)',
    usage: 'Ultra-wide anamorphic light flares, optical streaks & banner PNG overlays',
  },
};

export interface ImageSettings {
  preset: ImageDimensionPreset;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  /** Deterministic phase [0, 2*PI) evaluated when rendering the hero still or variant. */
  seedPhase: number;
}

export interface ImageSceneRecord {
  sceneId: string;
  title: string;
  engine: ImageEngineMode;
  code: string;
  updatedAt: string;
  description?: string;
  niche?: string;
  tags?: string[];
}

export interface ImageRenderArtifacts {
  previewImagePath: string | null;
  previewImageUrl: string | null;
  finalOutputPath: string | null;
  finalOutputUrl: string | null;
  renderedAt: string | null;
}

export interface ImageRenderJobState {
  status: 'idle' | 'drafting' | 'rendering' | 'complete' | 'cancelled' | 'error';
  tier: 'draft' | 'final' | null;
  jobId?: string | null;
  elapsedSec: number;
  message?: string;
  error?: string;
}

export interface ImageAuditCheckItem {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  detail: string;
}

export interface ImageAuditState {
  status: 'unrun' | 'pass' | 'warn' | 'fail';
  checkedAt: string | null;
  summary: string;
  backgroundPurityOk: boolean | null;
  framingIssues: string[];
  checks: ImageAuditCheckItem[];
}

export interface ImageTabState {
  tabId: string;
  title: string;
  status: ImageTabWorkflowStatus;
  scene: ImageSceneRecord | null;
  settings: ImageSettings;
  renderJob: ImageRenderJobState;
  artifacts: ImageRenderArtifacts;
  audit: ImageAuditState;
  updatedAt: string;
}

export interface ImageTabSummary {
  tabId: string;
  title: string;
  status: ImageTabWorkflowStatus;
  engine: ImageEngineMode | null;
  hasScene: boolean;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  auditStatus: ImageAuditState['status'];
  exportStatus: ImageRenderJobState['status'];
  finalOutputPath: string | null;
}

export interface ImageExportQueueItem {
  jobId: string;
  tabId: string;
  title: string;
  status: 'queued' | 'rendering' | 'complete' | 'cancelled' | 'error';
  width: number;
  height: number;
  format: ImageOutputFormat;
  backgroundMode: ImageBackgroundMode;
  elapsedSec: number;
  outputPath?: string | null;
  outputUrl?: string | null;
  error?: string;
}

export interface ImageWorkspaceSnapshot {
  version: number;
  tabId: string;
  tabs: ImageTabSummary[];
  scene: ImageSceneRecord | null;
  settings: ImageSettings;
  renderJob: ImageRenderJobState;
  artifacts: ImageRenderArtifacts;
  audit: ImageAuditState;
  exportQueue: ImageExportQueueItem[];
  wakeLockActive: boolean;
  catalogCount: number;
  outputDirs: { rootDir: string; draftsDir: string; exportsDir: string };
}

const MIN_CUSTOM_IMAGE_SIDE = 2000;
const MAX_CUSTOM_IMAGE_SIDE = 10000;
const MIN_CUSTOM_IMAGE_PIXELS = 6_000_000;
const MAX_CUSTOM_IMAGE_PIXELS = 50_000_000;

export function resolveImageDimensions(settings: Partial<ImageSettings>): { width: number; height: number; preset: ImageDimensionPreset } {
  const preset = settings.preset ?? '16:9-wallpaper';
  if (preset !== 'custom' && IMAGE_DIMENSION_PRESETS[preset]) {
    const p = IMAGE_DIMENSION_PRESETS[preset];
    return { width: p.width, height: p.height, preset };
  }
  let w = Math.max(MIN_CUSTOM_IMAGE_SIDE, Math.min(MAX_CUSTOM_IMAGE_SIDE, Math.round(Number(settings.width) || 6720)));
  let h = Math.max(MIN_CUSTOM_IMAGE_SIDE, Math.min(MAX_CUSTOM_IMAGE_SIDE, Math.round(Number(settings.height) || 3780)));
  const px = w * h;
  if (px < MIN_CUSTOM_IMAGE_PIXELS) {
    const up = Math.sqrt(MIN_CUSTOM_IMAGE_PIXELS / Math.max(1, px));
    w = Math.min(MAX_CUSTOM_IMAGE_SIDE, Math.ceil(w * up));
    h = Math.min(MAX_CUSTOM_IMAGE_SIDE, Math.ceil(h * up));
  } else if (px > MAX_CUSTOM_IMAGE_PIXELS) {
    const down = Math.sqrt(MAX_CUSTOM_IMAGE_PIXELS / px);
    w = Math.max(MIN_CUSTOM_IMAGE_SIDE, Math.floor(w * down));
    h = Math.max(MIN_CUSTOM_IMAGE_SIDE, Math.floor(h * down));
  }
  return { width: w, height: h, preset: 'custom' };
}

export function createDefaultImageSettings(): ImageSettings {
  return {
    preset: '16:9-wallpaper',
    width: 6720,
    height: 3780,
    backgroundMode: 'studio',
    format: 'jpg',
    seedPhase: 0,
  };
}

export function createEmptyArtifacts(): ImageRenderArtifacts {
  return {
    previewImagePath: null,
    previewImageUrl: null,
    finalOutputPath: null,
    finalOutputUrl: null,
    renderedAt: null,
  };
}

export function createIdleRenderJob(): ImageRenderJobState {
  return { status: 'idle', tier: null, jobId: null, elapsedSec: 0 };
}

export function createUnrunAudit(): ImageAuditState {
  return {
    status: 'unrun',
    checkedAt: null,
    summary: 'Scene updated — run audit_image_scene or Capture Preview to verify.',
    backgroundPurityOk: null,
    framingIssues: [],
    checks: [],
  };
}

function clampPhase(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const twoPi = Math.PI * 2;
  return ((v % twoPi) + twoPi) % twoPi;
}

export function sanitizeImageSettings(
  patch: Partial<ImageSettings>,
  base: ImageSettings = createDefaultImageSettings()
): ImageSettings {
  const nextPreset: ImageDimensionPreset =
    patch.preset && (patch.preset === 'custom' || patch.preset in IMAGE_DIMENSION_PRESETS)
      ? patch.preset
      : patch.width !== undefined || patch.height !== undefined
        ? 'custom'
        : base.preset;

  const dims = resolveImageDimensions({
    preset: nextPreset,
    width: patch.width ?? base.width,
    height: patch.height ?? base.height,
  });

  const backgroundMode: ImageBackgroundMode =
    patch.backgroundMode === 'black' ||
    patch.backgroundMode === 'transparent' ||
    patch.backgroundMode === 'studio'
      ? patch.backgroundMode
      : base.backgroundMode;

  let format: ImageOutputFormat =
    patch.format === 'png' || patch.format === 'jpg' ? patch.format : base.format;
  if (backgroundMode === 'transparent') {
    format = 'png';
  }

  const seedPhase =
    patch.seedPhase !== undefined ? clampPhase(Number(patch.seedPhase)) : base.seedPhase;

  return {
    preset: dims.preset,
    width: dims.width,
    height: dims.height,
    backgroundMode,
    format,
    seedPhase,
  };
}

export const IMAGE_WORKSPACE_STATE_FILENAME = 'image-workspace-state.json';
const MAX_OPEN_TABS = 12;

export class ImageSessionStore {
  private tabs: ImageTabState[] = [];
  private activeTabId = 'tab-1';
  private nextTabNum = 2;
  private exportQueue: ImageExportQueueItem[] = [];
  private wakeLockActive = false;
  private version = 1;
  readonly overrideOutputRoot?: string;
  private persistEnabled: boolean;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<(snapshot: ImageWorkspaceSnapshot) => void>();

  constructor(options?: { outputRoot?: string; persist?: boolean }) {
    this.overrideOutputRoot = options?.outputRoot;
    this.persistEnabled = options?.persist !== false;

    const restored = this.persistEnabled ? this.loadPersistedState() : false;
    if (!restored || this.tabs.length === 0) {
      this.tabs = [
        {
          tabId: 'tab-1',
          title: 'Untitled Image 1',
          status: 'in_progress',
          scene: null,
          settings: createDefaultImageSettings(),
          renderJob: createIdleRenderJob(),
          artifacts: createEmptyArtifacts(),
          audit: createUnrunAudit(),
          updatedAt: new Date().toISOString(),
        },
      ];
      this.activeTabId = 'tab-1';
      this.nextTabNum = 2;
    } else {
      let maxNum = 1;
      for (const tab of this.tabs) {
        const m = /^tab-(\d+)$/.exec(tab.tabId);
        if (m) maxNum = Math.max(maxNum, Number(m[1]));
      }
      this.nextTabNum = maxNum + 1;
    }
  }

  private getStateFilePath(): string {
    const dirs = resolveImageOutputDirs({ overrideRoot: this.overrideOutputRoot });
    return path.join(dirs.rootDir, IMAGE_WORKSPACE_STATE_FILENAME);
  }

  private schedulePersist(): void {
    if (!this.persistEnabled) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushPersistence();
    }, 120);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  flushPersistence(): void {
    if (!this.persistEnabled) return;
    try {
      const dirs = ensureImageOutputDirs(resolveImageOutputDirs({ overrideRoot: this.overrideOutputRoot }));
      const statePath = path.join(dirs.rootDir, IMAGE_WORKSPACE_STATE_FILENAME);
      assertPathInsideDir(dirs.rootDir, statePath);
      const payload = {
        savedAt: new Date().toISOString(),
        activeTabId: this.activeTabId,
        tabs: this.tabs.map((tab) => ({
          ...tab,
          status: tab.status === 'queued' || tab.status === 'rendering' ? 'ready' : tab.status,
          renderJob:
            tab.renderJob.status === 'drafting' || tab.renderJob.status === 'rendering'
              ? createIdleRenderJob()
              : tab.renderJob,
        })),
      };
      const tmp = `${statePath}.tmp_${process.pid}_${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, statePath);
    } catch {
      // Ignore persistence failures
    }
  }

  private loadPersistedState(): boolean {
    const statePath = this.getStateFilePath();
    if (!fs.existsSync(statePath)) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        activeTabId?: string;
        tabs?: Partial<ImageTabState>[];
      };
      if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) return false;
      const loadedTabs: ImageTabState[] = [];
      for (let i = 0; i < Math.min(MAX_OPEN_TABS, raw.tabs.length); i++) {
        const t = raw.tabs[i];
        if (!t || typeof t !== 'object') continue;
        const tabId =
          typeof t.tabId === 'string' && t.tabId.trim() ? t.tabId.trim().slice(0, 32) : `tab-${i + 1}`;
        const scene =
          t.scene && typeof t.scene === 'object' && typeof t.scene.code === 'string'
            ? {
                sceneId: String(t.scene.sceneId || tabId),
                title: String(t.scene.title || t.title || 'Untitled Image'),
                engine: (t.scene.engine === '3d-webgl' ? '3d-webgl' : '2d-canvas') as ImageEngineMode,
                code: t.scene.code,
                updatedAt: String(t.scene.updatedAt || new Date().toISOString()),
                description: typeof t.scene.description === 'string' ? t.scene.description : undefined,
                niche: typeof t.scene.niche === 'string' ? t.scene.niche : undefined,
                tags: Array.isArray(t.scene.tags) ? t.scene.tags.map(String) : undefined,
              }
            : null;
        loadedTabs.push({
          tabId,
          title: typeof t.title === 'string' && t.title.trim() ? t.title : scene?.title || `Image ${i + 1}`,
          status: t.status === 'ready' ? 'ready' : 'in_progress',
          scene,
          settings: sanitizeImageSettings(t.settings ?? {}),
          renderJob: createIdleRenderJob(),
          artifacts: {
            previewImagePath: t.artifacts?.previewImagePath ?? null,
            previewImageUrl: t.artifacts?.previewImageUrl ?? null,
            finalOutputPath: t.artifacts?.finalOutputPath ?? null,
            finalOutputUrl: t.artifacts?.finalOutputUrl ?? null,
            renderedAt: t.artifacts?.renderedAt ?? null,
          },
          audit:
            t.audit && typeof t.audit === 'object'
              ? {
                  status:
                    t.audit.status === 'pass' || t.audit.status === 'warn' || t.audit.status === 'fail'
                      ? t.audit.status
                      : 'unrun',
                  checkedAt: t.audit.checkedAt ?? null,
                  summary: String(t.audit.summary || ''),
                  backgroundPurityOk: t.audit.backgroundPurityOk ?? null,
                  framingIssues: Array.isArray(t.audit.framingIssues) ? t.audit.framingIssues : [],
                  checks: Array.isArray(t.audit.checks) ? t.audit.checks : [],
                }
              : createUnrunAudit(),
          updatedAt: String(t.updatedAt || new Date().toISOString()),
        });
      }
      if (loadedTabs.length === 0) return false;
      this.tabs = loadedTabs;
      const foundActive = loadedTabs.find((x) => x.tabId === raw.activeTabId);
      this.activeTabId = foundActive ? foundActive.tabId : loadedTabs[0].tabId;
      return true;
    } catch {
      return false;
    }
  }

  subscribe(fn: (snapshot: ImageWorkspaceSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.version += 1;
    this.schedulePersist();
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  getTab(tabId?: string): ImageTabState {
    if (tabId) {
      const found = this.tabs.find((t) => t.tabId === tabId);
      if (!found) throw new Error(`Image tab "${tabId}" not found.`);
      return found;
    }
    const active = this.tabs.find((t) => t.tabId === this.activeTabId);
    return active ?? this.tabs[0];
  }

  listTabs(): ImageTabSummary[] {
    return this.tabs.map((t) => ({
      tabId: t.tabId,
      title: t.title,
      status: t.status,
      engine: t.scene?.engine ?? null,
      hasScene: Boolean(t.scene?.code),
      width: t.settings.width,
      height: t.settings.height,
      backgroundMode: t.settings.backgroundMode,
      format: t.settings.format,
      auditStatus: t.audit.status,
      exportStatus: t.renderJob.status,
      finalOutputPath: t.artifacts.finalOutputPath,
    }));
  }

  createTab(options?: {
    title?: string;
    settings?: Partial<ImageSettings>;
    activate?: boolean;
  }): ImageTabState {
    if (this.tabs.length >= MAX_OPEN_TABS) {
      throw new Error(`Maximum open image tabs (${MAX_OPEN_TABS}) reached.`);
    }
    let idx = Math.max(this.nextTabNum, this.tabs.length + 1);
    let candidateId = `tab-${idx}`;
    while (
      this.reservedForExport(candidateId) ||
      this.tabs.some((t) => t.tabId === candidateId) ||
      this.exportQueue.some((q) => q.tabId === candidateId)
    ) {
      idx += 1;
      candidateId = `tab-${idx}`;
    }
    this.nextTabNum = idx + 1;
    const title = options?.title?.trim() || `Untitled Image ${idx}`;
    const newTab: ImageTabState = {
      tabId: candidateId,
      title,
      status: 'in_progress',
      scene: null,
      settings: sanitizeImageSettings(options?.settings ?? {}),
      renderJob: createIdleRenderJob(),
      artifacts: createEmptyArtifacts(),
      audit: createUnrunAudit(),
      updatedAt: new Date().toISOString(),
    };
    this.tabs.push(newTab);
    if (options?.activate !== false) {
      this.activeTabId = newTab.tabId;
    }
    this.emit();
    return newTab;
  }

  switchTab(tabId: string): ImageTabState {
    const target = this.tabs.find((t) => t.tabId === tabId);
    if (!target) throw new Error(`Image tab "${tabId}" not found.`);
    this.activeTabId = target.tabId;
    this.emit();
    return target;
  }

  // A background render keeps its original tab ID until its last write.
  private reservedForExport(id: string): boolean {
    return this.exportQueue.some(job => job.tabId === id &&
      (job.status === 'rendering' || job.status === 'queued'));
  }

  closeTab(tabId: string): { closedTabId: string; activeTabId: string; remainingTabs: number } {
    if (this.tabs.length <= 1) {
      const only = this.tabs[0];
      if (only.tabId !== tabId) throw new Error('Unknown image tab: ' + tabId);
      if (this.reservedForExport(tabId) || this.exportQueue.some((q) => q.tabId === tabId)) {
        let n = Math.max(this.nextTabNum, 1);
        while (
          this.reservedForExport('tab-' + n) ||
          this.exportQueue.some((q) => q.tabId === 'tab-' + n)
        ) {
          n++;
        }
        only.tabId = 'tab-' + n;
        this.nextTabNum = n + 1;
      }
      only.title = 'Untitled Image 1';
      only.status = 'in_progress';
      only.scene = null;
      only.settings = createDefaultImageSettings();
      only.renderJob = createIdleRenderJob();
      only.artifacts = createEmptyArtifacts();
      only.audit = createUnrunAudit();
      only.updatedAt = new Date().toISOString();
      this.activeTabId = only.tabId;
      this.emit();
      return { closedTabId: tabId, activeTabId: this.activeTabId, remainingTabs: 1 };
    }
    const idx = this.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) throw new Error(`Image tab "${tabId}" not found.`);
    this.tabs.splice(idx, 1);
    if (this.activeTabId === tabId) {
      const nextIdx = Math.max(0, Math.min(idx, this.tabs.length - 1));
      this.activeTabId = this.tabs[nextIdx].tabId;
    }
    this.emit();
    return { closedTabId: tabId, activeTabId: this.activeTabId, remainingTabs: this.tabs.length };
  }

  setTabStatus(status: ImageTabWorkflowStatus, tabId?: string): ImageTabState {
    const tab = this.getTab(tabId);
    tab.status = status;
    tab.updatedAt = new Date().toISOString();
    this.emit();
    return tab;
  }

  setScene(
    input: {
      sceneId?: string;
      title: string;
      engine: ImageEngineMode;
      code: string;
      description?: string;
      niche?: string;
      tags?: string[];
      settings?: Partial<ImageSettings>;
    },
    tabId?: string
  ): ImageSceneRecord {
    const tab = this.getTab(tabId);
    const id = (input.sceneId?.trim() || tab.scene?.sceneId || `img-${crypto.randomBytes(3).toString('hex')}`).slice(0, 64);
    const nextScene: ImageSceneRecord = {
      sceneId: id,
      title: input.title.trim().slice(0, 120),
      engine: input.engine,
      code: input.code,
      updatedAt: new Date().toISOString(),
      description: input.description?.trim().slice(0, 300),
      niche: input.niche?.trim().slice(0, 64),
      tags: input.tags?.slice(0, 16),
    };
    tab.scene = nextScene;
    tab.title = nextScene.title;
    tab.status = 'in_progress';
    if (input.settings) {
      tab.settings = sanitizeImageSettings(input.settings, tab.settings);
    }
    tab.audit = createUnrunAudit();
    tab.renderJob = createIdleRenderJob();
    tab.artifacts = createEmptyArtifacts();
    tab.updatedAt = nextScene.updatedAt;

    appendImageCatalogEntry(
      {
        id: nextScene.sceneId,
        title: nextScene.title,
        engine: nextScene.engine,
        niche: nextScene.niche,
        summary: nextScene.description,
        tags: nextScene.tags,
        preset: tab.settings.preset,
        width: tab.settings.width,
        height: tab.settings.height,
        backgroundMode: tab.settings.backgroundMode,
        format: tab.settings.format,
        seedPhase: tab.settings.seedPhase,
        exportFilename: '',
        status: 'draft',
        code: nextScene.code,
      },
      this.overrideOutputRoot
    );

    this.emit();
    return nextScene;
  }

  updateSettings(patch: Partial<ImageSettings>, tabId?: string): ImageSettings {
    const tab = this.getTab(tabId);
    const next = sanitizeImageSettings(patch, tab.settings);
    if (Object.keys(next).some(key => next[key as keyof ImageSettings] !== tab.settings[key as keyof ImageSettings])) {
      tab.audit = createUnrunAudit();
      if (tab.status === 'ready') tab.status = 'in_progress';
    }
    tab.settings = next;
    tab.updatedAt = new Date().toISOString();
    this.emit();
    return next;
  }

  updateRenderJob(patch: Partial<ImageRenderJobState>, tabId?: string): ImageRenderJobState {
    const tab = this.getTab(tabId);
    tab.renderJob = { ...tab.renderJob, ...patch };
    tab.updatedAt = new Date().toISOString();
    this.emit();
    return tab.renderJob;
  }

  setArtifacts(patch: Partial<ImageRenderArtifacts>, tabId?: string): ImageRenderArtifacts {
    const tab = this.getTab(tabId);
    tab.artifacts = { ...tab.artifacts, ...patch };
    tab.updatedAt = new Date().toISOString();
    this.emit();
    return tab.artifacts;
  }

  setAudit(audit: ImageAuditState, tabId?: string): ImageAuditState {
    const tab = this.getTab(tabId);
    tab.audit = audit;
    tab.updatedAt = new Date().toISOString();
    this.emit();
    return tab.audit;
  }

  setExportQueue(items: ImageExportQueueItem[]): void {
    this.exportQueue = items;
    this.emit();
  }

  setWakeLockActive(active: boolean): void {
    if (this.wakeLockActive !== active) {
      this.wakeLockActive = active;
      this.emit();
    }
  }

  clearScene(tabId?: string): void {
    const tab = this.getTab(tabId);
    tab.scene = null;
    tab.title = `Untitled Image`;
    tab.status = 'in_progress';
    tab.renderJob = createIdleRenderJob();
    tab.artifacts = createEmptyArtifacts();
    tab.audit = createUnrunAudit();
    tab.updatedAt = new Date().toISOString();
    this.emit();
  }

  getSnapshot(tabId?: string): ImageWorkspaceSnapshot {
    const tab = this.getTab(tabId);
    return {
      version: this.version,
      tabId: tab.tabId,
      tabs: this.listTabs(),
      scene: tab.scene ? { ...tab.scene } : null,
      settings: { ...tab.settings },
      renderJob: { ...tab.renderJob },
      artifacts: { ...tab.artifacts },
      audit: {
        ...tab.audit,
        framingIssues: [...tab.audit.framingIssues],
        checks: tab.audit.checks.map((c) => ({ ...c })),
      },
      exportQueue: this.exportQueue.map((q) => ({ ...q })),
      wakeLockActive: this.wakeLockActive,
      catalogCount: getImageCatalogCount(this.overrideOutputRoot),
      outputDirs: resolveImageOutputDirs({ overrideRoot: this.overrideOutputRoot }),
    };
  }
}
