import { resolveVideoOutputDirs } from './outputPaths.js';
import { getVideoCatalogCount } from './videoCatalog.js';

export type VideoEngineMode = '3d-webgl' | '2d-canvas';
export type VideoResolutionPreset = '1080p' | '4k';
export type VideoFps = 30 | 60;
export type VideoLoopMode = 'seamless' | 'oneshot-3act';
export type VideoBackgroundMode = 'studio' | 'black' | 'greenscreen' | 'transparent';
export type VideoOutputFormat = 'mp4-h264' | 'mov-prores4444';

export interface VideoSettings {
  resolution: VideoResolutionPreset;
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
  tier: 'draft' | 'final' | null;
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

export interface VideoSessionSnapshot {
  service: 'vectormotion-video';
  version: string;
  outputDirs: {
    rootDir: string;
    draftsDir: string;
    exportsDir: string;
  };
  scene: VideoSceneRecord | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifacts;
  audit: VideoAuditState;
  catalogCount: number;
}

export const DEFAULT_VIDEO_SETTINGS: VideoSettings = {
  resolution: '1080p',
  fps: 30,
  durationSec: 10,
  loopMode: 'seamless',
  introSec: 1.5,
  outroSec: 0,
  backgroundMode: 'studio',
  format: 'mp4-h264',
};

export function normalizeVideoSettings(
  current: VideoSettings,
  patch: Partial<VideoSettings>
): VideoSettings {
  const next: VideoSettings = {
    ...current,
    ...patch,
  };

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

export class VideoSessionStore {
  private scene: VideoSceneRecord | null = null;
  private settings: VideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
  private renderJob: VideoRenderJobState = {
    status: 'idle',
    tier: null,
    frame: 0,
    totalFrames: 0,
    elapsedSec: 0,
    etaSec: null,
  };
  private artifacts: VideoRenderArtifacts = {
    draftMp4Path: null,
    draftMp4Url: null,
    contactSheetPath: null,
    contactSheetUrl: null,
    finalOutputPath: null,
    finalOutputUrl: null,
    renderedAt: null,
  };
  private audit: VideoAuditState = {
    status: 'unrun',
    checkedAt: null,
    summary: 'No video scene audited yet.',
    loopDeltaMae: null,
    backgroundPurityOk: null,
    framingIssues: [],
    checks: [],
  };

  getSnapshot(): VideoSessionSnapshot {
    const outputDirs = resolveVideoOutputDirs();
    return {
      service: 'vectormotion-video',
      version: '1.0.0',
      outputDirs,
      scene: this.scene ? { ...this.scene } : null,
      settings: { ...this.settings },
      renderJob: { ...this.renderJob },
      artifacts: { ...this.artifacts },
      audit: {
        ...this.audit,
        framingIssues: [...this.audit.framingIssues],
        checks: this.audit.checks.map((c) => ({ ...c })),
      },
      catalogCount: getVideoCatalogCount(),
    };
  }

  updateSettings(patch: Partial<VideoSettings>): VideoSettings {
    this.settings = normalizeVideoSettings(this.settings, patch);
    return { ...this.settings };
  }

  setScene(input: {
    sceneId?: string;
    title: string;
    engine: VideoEngineMode;
    code: string;
    description?: string;
    niche?: string;
    tags?: string[];
  }): VideoSceneRecord {
    const cleanId =
      (input.sceneId || input.title)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || `scene_${Date.now().toString(36)}`;

    const cleanTags = Array.isArray(input.tags)
      ? input.tags
          .map((t) => String(t).trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 16)
      : undefined;

    this.scene = {
      sceneId: cleanId,
      title: input.title.trim().slice(0, 120) || 'Untitled Procedural Video',
      engine: input.engine,
      code: input.code,
      description: input.description?.trim().slice(0, 300),
      niche: input.niche?.trim().slice(0, 64),
      tags: cleanTags,
      updatedAt: new Date().toISOString(),
    };

    this.audit = {
      status: 'unrun',
      checkedAt: null,
      summary: 'Scene updated — run audit_video_scene or Render Draft to inspect.',
      loopDeltaMae: null,
      backgroundPurityOk: null,
      framingIssues: [],
      checks: [],
    };

    return { ...this.scene };
  }

  updateRenderJob(patch: Partial<VideoRenderJobState>): VideoRenderJobState {
    this.renderJob = { ...this.renderJob, ...patch };
    return { ...this.renderJob };
  }

  updateArtifacts(patch: Partial<VideoRenderArtifacts>): VideoRenderArtifacts {
    this.artifacts = { ...this.artifacts, ...patch };
    return { ...this.artifacts };
  }

  setAudit(next: VideoAuditState): VideoAuditState {
    this.audit = {
      ...next,
      framingIssues: [...next.framingIssues],
      checks: next.checks.map((c) => ({ ...c })),
    };
    return this.audit;
  }

  clearScene(): void {
    this.scene = null;
    this.audit = {
      status: 'unrun',
      checkedAt: null,
      summary: 'No video scene loaded.',
      loopDeltaMae: null,
      backgroundPurityOk: null,
      framingIssues: [],
      checks: [],
    };
  }
}
