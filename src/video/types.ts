export type StudioWorkspaceMode = 'svg' | 'video';

export type VideoEngineMode = '3d-webgl' | '2d-canvas';
export type VideoResolutionPreset = '1080p' | '4k';
export type VideoFps = 30 | 60;
export type VideoLoopMode = 'seamless' | 'oneshot-3act';
export type VideoBackgroundMode = 'studio' | 'black' | 'greenscreen' | 'transparent';
export type VideoOutputFormat = 'mp4-h264' | 'mov-prores4444';
export type VideoPreviewViewMode = 'live' | 'draft' | 'contact-sheet';
export type VideoBridgeConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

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

export interface VideoSceneState {
  sceneId: string;
  title: string;
  engine: VideoEngineMode;
  code: string;
  updatedAt: string;
  description?: string;
}

export interface VideoRenderArtifactPaths {
  draftMp4Path?: string | null;
  draftMp4Url?: string | null;
  contactSheetPath?: string | null;
  contactSheetUrl?: string | null;
  finalOutputPath?: string | null;
  finalOutputUrl?: string | null;
  renderedAt?: string | null;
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

export interface VideoAuditSummary {
  status: 'unrun' | 'pass' | 'warn' | 'fail';
  checkedAt: string | null;
  summary: string;
  loopDeltaMae: number | null;
  backgroundPurityOk: boolean | null;
  framingIssues: string[];
  checks?: VideoAuditCheckItem[];
}

export interface VideoOutputDirsInfo {
  rootDir: string;
  draftsDir: string;
  exportsDir: string;
}

export interface VideoCatalogEntry {
  id: string;
  title: string;
  engine: VideoEngineMode;
  niche: string;
  summary: string;
  tags: string[];
  backgroundMode: VideoBackgroundMode;
  resolution: VideoResolutionPreset;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  createdAt: string;
}

export interface VideoSessionSnapshot {
  service: 'vectormotion-video';
  version: string;
  outputDirs: VideoOutputDirsInfo;
  catalogCount?: number;
  scene: VideoSceneState | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifactPaths;
  audit: VideoAuditSummary;
}

export interface VideoBridgeHealthStatus {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export function getResolutionDimensions(preset: VideoResolutionPreset): {
  width: number;
  height: number;
} {
  return preset === '4k' ? { width: 3840, height: 2160 } : { width: 1920, height: 1080 };
}
