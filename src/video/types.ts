export type StudioWorkspaceMode = 'svg' | 'video' | 'image';

export type VideoEngineMode = '3d-webgl' | '2d-canvas';
export type VideoResolutionPreset = '1080p' | '4k';
export type VideoAspectRatio = '16:9' | '9:16';
export type VideoFps = 30 | 60;
export type VideoLoopMode = 'seamless' | 'oneshot-3act';
export type VideoBackgroundMode = 'studio' | 'black' | 'greenscreen' | 'transparent';
export type VideoOutputFormat = 'mp4-h264' | 'mov-prores4444';
export type VideoPreviewViewMode = 'live' | 'draft' | 'contact-sheet';
export type VideoInspectorTab = 'stage' | 'mcp';
export type VideoBridgeConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type VideoTabWorkflowStatus = 'in_progress' | 'ready' | 'queued' | 'rendering';

export interface VideoMcpActivityEntry {
  id: string;
  tool: string;
  status: 'running' | 'ok' | 'error';
  summary: string;
  durationMs?: number;
  timestamp: number;
}

export interface VideoInspectionBanner {
  count: number;
  folderPath: string;
  files: string[];
}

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

export interface VideoSceneState {
  sceneId: string;
  title: string;
  engine: VideoEngineMode;
  code: string;
  updatedAt: string;
  description?: string;
  niche?: string;
  tags?: string[];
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

export interface VideoAuditSummary {
  status: 'unrun' | 'pass' | 'warn' | 'fail';
  checkedAt: string | null;
  summary: string;
  loopDeltaMae: number | null;
  backgroundPurityOk: boolean | null;
  framingIssues: string[];
  checks?: VideoAuditCheckItem[];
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
  auditStatus: VideoAuditSummary['status'];
  hasDraft: boolean;
  hasFinal: boolean;
  updatedAt: string;
}

export interface VideoTabClientState {
  tabId: string;
  title: string;
  status: VideoTabWorkflowStatus;
  scene: VideoSceneState | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifactPaths;
  audit: VideoAuditSummary;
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
  aspectRatio?: VideoAspectRatio;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  thumbnailFilename?: string;
  thumbnailUrl?: string;
  thumbnailDataUrl?: string;
  status?: 'draft' | 'exported';
  hasSavedCode?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface VideoSessionSnapshot {
  service: 'vectormotion-video';
  version: string;
  outputDirs: VideoOutputDirsInfo;
  activeTabId?: string;
  tabs?: VideoTabSummary[];
  catalogCount?: number;
  scene: VideoSceneState | null;
  settings: VideoSettings;
  renderJob: VideoRenderJobState;
  artifacts: VideoRenderArtifactPaths;
  audit: VideoAuditSummary;
  exportQueue?: VideoRenderQueueItem[];
  keepAwakeEnabled?: boolean;
  wakeLockActive?: boolean;
  customExportsDir?: string | null;
}

export interface VideoBridgeHealthStatus {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export function getResolutionDimensions(
  preset: VideoResolutionPreset,
  aspectRatio: VideoAspectRatio = '16:9'
): {
  width: number;
  height: number;
} {
  const longEdge = preset === '4k' ? 3840 : 1920;
  const shortEdge = preset === '4k' ? 2160 : 1080;
  return aspectRatio === '9:16'
    ? { width: shortEdge, height: longEdge }
    : { width: longEdge, height: shortEdge };
}
