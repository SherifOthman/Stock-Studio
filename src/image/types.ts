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
export type ImagePreviewViewMode = 'live' | 'preview';
export type ImageInspectorTab = 'stage' | 'mcp';
export type ImageBridgeConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type ImageTabWorkflowStatus = 'in_progress' | 'ready' | 'queued' | 'rendering';

export const IMAGE_DIMENSION_PRESETS: Record<
  Exclude<ImageDimensionPreset, 'custom'>,
  { width: number; height: number; shortLabel: string; aspectLabel: string; usage: string }
> = {
  '16:9-wallpaper': {
    width: 6720,
    height: 3780,
    shortLabel: '6720×3780',
    aspectLabel: '16:9 • 25.4 MP',
    usage: 'Flagship desktop wallpapers, grainy glass gradients, UI banners',
  },
  '3:2-photo': {
    width: 6000,
    height: 4000,
    shortLabel: '6000×4000',
    aspectLabel: '3:2 • 24 MP',
    usage: 'DSLR editorial textures, paper/marble grain, leaf shadows',
  },
  '1:1-square': {
    width: 5000,
    height: 5000,
    shortLabel: '5000×5000',
    aspectLabel: '1:1 • 25 MP',
    usage: 'Square social covers, tileable textures & centered overlays',
  },
  '2:3-portrait': {
    width: 4000,
    height: 6000,
    shortLabel: '4000×6000',
    aspectLabel: '2:3 • 24 MP',
    usage: 'Vertical posters, mobile lockscreens, book covers',
  },
  '16:9-8k': {
    width: 8000,
    height: 4500,
    shortLabel: '8000×4500',
    aspectLabel: '16:9 • 36 MP',
    usage: 'Ultra-sharp 8K hero backgrounds & dark neon curves',
  },
  '3:1-banner': {
    width: 10000,
    height: 3333,
    shortLabel: '10000×3333',
    aspectLabel: '3:1 • 33.3 MP',
    usage: 'Wide anamorphic optical light flares & PNG overlay streaks',
  },
};

export interface ImageMcpActivityEntry {
  id: string;
  tool: string;
  status: 'running' | 'ok' | 'error';
  summary: string;
  durationMs?: number;
  timestamp: number;
}

export interface ImageInspectionBanner {
  count: number;
  folderPath: string;
}

export interface ImageSettings {
  preset: ImageDimensionPreset;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  seedPhase: number;
}

export interface ImageSceneState {
  sceneId: string;
  title: string;
  engine: ImageEngineMode;
  code: string;
  updatedAt: string;
  description?: string;
  niche?: string;
  tags?: string[];
}

export interface ImageRenderArtifactPaths {
  previewImagePath?: string | null;
  previewImageUrl?: string | null;
  finalOutputPath?: string | null;
  finalOutputUrl?: string | null;
  renderedAt?: string | null;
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

export interface ImageAuditSummary {
  status: 'unrun' | 'pass' | 'warn' | 'fail';
  checkedAt: string | null;
  summary: string;
  backgroundPurityOk: boolean | null;
  framingIssues: string[];
  checks?: ImageAuditCheckItem[];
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
  auditStatus: ImageAuditSummary['status'];
  exportStatus: ImageRenderJobState['status'];
  finalOutputPath?: string | null;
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

export interface ImageBridgeHealthStatus {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export interface ImageOutputDirsInfo {
  rootDir: string;
  draftsDir: string;
  exportsDir: string;
}

export interface ImageCatalogEntry {
  id: string;
  title: string;
  engine: ImageEngineMode;
  niche: string;
  summary: string;
  tags: string[];
  preset: ImageDimensionPreset;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  seedPhase: number;
  exportFilename: string;
  thumbnailFilename?: string;
  thumbnailUrl?: string;
  status?: 'draft' | 'exported';
  hasSavedCode?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface ImageSessionSnapshot {
  version: number;
  tabId: string;
  tabs: ImageTabSummary[];
  scene: ImageSceneState | null;
  settings: ImageSettings;
  renderJob: ImageRenderJobState;
  artifacts: ImageRenderArtifactPaths;
  audit: ImageAuditSummary;
  exportQueue: ImageExportQueueItem[];
  wakeLockActive: boolean;
  catalogCount: number;
  outputDirs: ImageOutputDirsInfo;
}
