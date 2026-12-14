export type StudioMode = 'vector' | 'motion';

export type StudioTool =
  | 'select'
  | 'direct-select'
  | 'pan'
  | 'pen'
  | 'pencil'
  | 'rect'
  | 'ellipse'
  | 'polygon'
  | 'star'
  | 'line'
  | 'eyedropper';

export type ArtboardPresetId =
  | '16:9-4k'
  | '3:2-stock'
  | '9:16-4k'
  | '1:1-3k'
  | '4:3-4k'
  | '4k-uhd'
  | '1080p'
  | '4k-vertical'
  | '1080p-vertical';

export type ArtboardBackgroundMode = 'solid' | 'black' | 'chroma-green' | 'transparent';

export interface ArtboardPreset {
  id: ArtboardPresetId;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
  aspectLabel: string;
  category: 'stock' | 'video';
}

export interface ArtboardConfig {
  preset: ArtboardPresetId;
  width: number;
  height: number;
  backgroundMode: ArtboardBackgroundMode;
  backgroundColor: string;
  isPattern?: boolean;
}

export interface LayerTransform {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  originX: number;
  originY: number;
}

export type MotionPreset =
  | 'none'
  | 'float'
  | 'pulse'
  | 'rotate'
  | 'orbit'
  | 'drift'
  | 'scale-in';

export type EasingType = 'linear' | 'ease-in-out' | 'ease-out' | 'sine';

export interface MotionKeyframe {
  t: number; // normalized [0, 1]
  x?: number;
  y?: number;
  scale?: number;
  rotation?: number;
  opacity?: number;
}

export interface LayerMotionConfig {
  preset: MotionPreset;
  enabled: boolean;
  intensity: number;
  speed: number;
  phaseOffset: number;
  easing: EasingType;
  customKeyframes?: MotionKeyframe[];
}

export interface EvaluatedMotionDelta {
  dx: number;
  dy: number;
  scaleMult: number;
  dRotation: number;
  opacityMult: number;
}

export type ParametricShapeKind = 'rect' | 'ellipse' | 'polygon' | 'star' | 'line';

export interface ShapeMeta {
  kind: ParametricShapeKind;
  rx?: number;
  maxRx?: number;
  rectX?: number;
  rectY?: number;
  rectWidth?: number;
  rectHeight?: number;
  sides?: number;
  points?: number;
  innerRatio?: number;
  strokeWidth?: number;
}

export interface GradientStop {
  offset: number; // 0..100
  color: string; // #RRGGBB
}

export type LayerFillMode = 'none' | 'solid' | 'linear' | 'radial';

export interface LayerFillStyle {
  mode: LayerFillMode;
  color: string;
  gradientId?: string;
  angle: number; // 0..360 for linear gradient
  stops: GradientStop[];
}

export interface LayerStrokeStyle {
  enabled: boolean;
  color: string;
  width: number;
  linecap: 'butt' | 'round' | 'square';
  linejoin: 'miter' | 'round' | 'bevel';
}

export interface LayerPaintStyle {
  fill: LayerFillStyle;
  stroke: LayerStrokeStyle;
  hasEditableShapes: boolean;
}

export type LayerSemanticRole = 'backdrop' | 'lighting' | 'foreground' | 'subject';

export interface VectorLayerMeta {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  isGroup: boolean;
  childIds: string[];
  visible: boolean;
  locked: boolean;
  role?: LayerSemanticRole;
  transform: LayerTransform;
  colors: string[];
  elementCount: number;
  motion: LayerMotionConfig;
  shapeMeta?: ShapeMeta;
  /** Serialized <g> outer markup for live mini-thumbnail rendering */
  thumbnailMarkup: string;
}

export interface BackdropGeneratorState {
  generatorId:
    | 'solid'
    | 'clean-gradient'
    | 'isometric-grid'
    | 'geometric-waves'
    | 'concentric-rings'
    | 'tech-mesh';
  seed: number;
  density: number;
  angle: number;
  palette: {
    bg: string;
    primary: string;
    secondary: string;
    accent: string;
  };
}

export interface StudioDocument {
  id: string;
  name: string;
  artboard: ArtboardConfig;
  svgString: string;
  motions: Record<string, LayerMotionConfig>;
  lockedLayers: Record<string, boolean>;
  backdropGenerator?: BackdropGeneratorState;
  updatedAt: number;
  exportedAt?: number;
}

export type AssetSource = 'user' | 'ai' | 'gallery';

export interface LibraryAsset {
  id: string;
  name: string;
  svg: string;
  width: number;
  height: number;
  source: AssetSource;
  sourceRef?: string;
  tags: string[];
  createdAt: number;
}

export type AuditSeverity = 'FAIL' | 'WARN' | 'INFO';

export type AuditHazardCode =
  | 'EMBEDDED_RASTER_IMAGE'
  | 'LIVE_TEXT_ELEMENT'
  | 'SVG_FILTER_EFFECT'
  | 'SVG_USE_OR_SYMBOL'
  | 'SVG_PATTERN_PAINT'
  | 'BLEND_MODE_EFFECT'
  | 'EPS10_RASTER_RISK'
  | 'RADIAL_GRADIENT_FOCAL_OFFSET'
  | 'GRADIENT_STROKE_ON_PATH'
  | 'GIANT_BLEND_OVERLAY'
  | 'DUPLICATE_NESTED_BLEND_MODE'
  | 'BLEND_MODE_ISOLATED_CONTEXT'
  | 'REDUNDANT_WRAPPER_OR_LOOSE_SHADOW'
  | 'LOOSE_ROOT_FRAGMENT'
  | 'GENERIC_LAYER_NAME'
  | 'ARTBOARD_BLEED_CLIP_OR_RECT'
  | 'SEMI_TRANSPARENT_OPACITY'
  | 'CLIP_OR_MASK_COMPLEXITY'
  | 'OPEN_FILLED_PATH'
  | 'OPEN_FILLED_POLYLINE'
  | 'EMPTY_PATH_GEOMETRY'
  | 'STRAY_OR_ZERO_AREA_SHAPE'
  | 'UNPAINTED_GHOST_SHAPE'
  | 'INVALID_XML_ID'
  | 'OUT_OF_BOUNDS_GEOMETRY'
  | 'BROKEN_URL_REF';

export type CompositionHintCode =
  | 'FOREGROUND_OVERLAP'
  | 'FOREGROUND_OCCLUSION'
  | 'LOW_CONTRAST'
  | 'SPARSE_SCENE'
  | 'FLAT_HIERARCHY';

export interface CompositionHint {
  id: string;
  code: CompositionHintCode;
  layerId?: string;
  message: string;
}

export type TabStatus = 'none' | 'in_progress' | 'ready' | 'needs_attention';

export interface DocumentTabSummary {
  id: string;
  name: string;
  width: number;
  height: number;
  preset: ArtboardPresetId;
  layerCount: number;
  isEmpty: boolean;
  isPattern?: boolean;
  isActive: boolean;
  isMcpTarget?: boolean;
  status?: TabStatus;
}

export interface GalleryProjectSummary {
  id: string;
  name: string;
  preset: ArtboardPresetId;
  width: number;
  height: number;
  backgroundMode: ArtboardBackgroundMode;
  backgroundColor: string;
  isPattern: boolean;
  updatedAt: number;
  updatedAtIso: string;
  isOpenInTab: boolean;
  isActiveUiTab: boolean;
  isMcpTarget?: boolean;
  layerCount: number;
  topLevelLayers: Array<{ id: string; name: string; childCount: number }>;
  dominantColors: string[];
  svgCharLength: number;
}

export interface AiTabActivityEvent {
  tabId: string;
  tabName?: string;
  action: string;
  timestamp: number;
}

export interface ClipboardLayerItem {
  id: string;
  name: string;
  outerSvg: string;
  defsSvg?: string;
  motion: LayerMotionConfig;
}

export type AlignmentMode =
  | 'left'
  | 'centerX'
  | 'right'
  | 'top'
  | 'centerY'
  | 'bottom'
  | 'distributeH'
  | 'distributeV';

export interface InheritedTransformOffset {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

export interface LayerSvgDetails {
  id: string;
  name: string;
  parentId: string | null;
  isGroup: boolean;
  childIds: string[];
  visible: boolean;
  colors: string[];
  elementCount: number;
  transform: LayerTransform;
  innerSvg: string;
  outerSvg: string;
  referencedDefsSvg?: string;
  boundingBox?: LayerBoundingBox;
  inheritedTransformOffset?: InheritedTransformOffset;
  children?: LayerSvgDetails[];
}

export interface AuditIssue {
  id: string;
  code: AuditHazardCode;
  severity: AuditSeverity;
  layerId?: string;
  elementTag: string;
  elementIndex?: number;
  message: string;
  autoFixable: boolean;
}

export interface AuditReport {
  status: 'PASS' | 'WARN' | 'FAIL';
  issues: AuditIssue[];
  infoSummary?: Partial<Record<AuditHazardCode, number>>;
  compositionHints: CompositionHint[];
  summary: string;
  checkedAt: number;
  canAutoFlatten: boolean;
  hazardCount: {
    fail: number;
    warn: number;
    info?: number;
  };
}

export type SeamDefectType =
  | 'OUT_OF_BOUNDS'
  | 'STRAY_OR_EMPTY_PATH'
  | 'INTRA_GROUP_OCCLUSION'
  | 'CONTAINMENT_VIOLATION'
  | 'MITER_STEP_MISMATCH'
  | 'SLOPED_SURFACE_FLAT_SHADOW';

export type SeamDefectSeverity = 'high' | 'medium' | 'low';

export interface SeamDefect {
  type: SeamDefectType;
  severity: SeamDefectSeverity;
  groupId?: string;
  layerId: string;
  relatedLayerId?: string;
  approxCoords: string;
  bbox: { x: number; y: number; width: number; height: number };
  detail: string;
  suggestedFix: string;
  metrics?: Record<string, number | string>;
}

export type LayoutPrecisionDefectType =
  | 'CONTAINMENT_OVERFLOW'
  | 'ROUNDED_CORNER_BLEED'
  | 'FLUSH_EDGE_UNDERFLOW'
  | 'CENTER_ALIGNMENT_DRIFT'
  | 'GRID_ALIGNMENT_DRIFT'
  | 'BILATERAL_ASYMMETRY';

export type LayoutPrecisionCheckKind = 'containment' | 'flush' | 'alignment' | 'symmetry';

export interface LayoutPrecisionDefect {
  type: LayoutPrecisionDefectType;
  severity: SeamDefectSeverity;
  source: 'tagged' | 'auto';
  layerId: string;
  relatedLayerId?: string;
  approxCoords: string;
  bbox: { x: number; y: number; width: number; height: number };
  deltas: {
    dx?: number;
    dy?: number;
    gapPx?: number;
    overflowPx?: number;
    asymmetryPx?: number;
  };
  detail: string;
  suggestedFix: string;
}

export interface LayoutPrecisionReport {
  scope: 'scene' | 'layer';
  targetLayerId?: string;
  artboard: { width: number; height: number };
  defectCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  defects: LayoutPrecisionDefect[];
  summary: string;
}

export interface SeamAuditReport {
  scope: 'scene' | 'layer';
  targetLayerId?: string;
  artboard: { width: number; height: number };
  checkedGroupCount: number;
  checkedLayerCount: number;
  defectCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  defects: SeamDefect[];
  summary: string;
  layoutPrecision?: LayoutPrecisionReport;
}

export interface LayerBoundingBox {
  layerId: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  outOfBounds: boolean;
}

export interface SnapshotCropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotRenderOptions {
  format?: 'jpeg' | 'png';
  quality?: number;
  maxDim?: number;
  drawCoordinateRuler?: boolean;
  /** Optional bounding-box & coordinate tag overlay painted non-destructively onto the inspection canvas */
  showBboxLabels?: boolean;
  /** Pre-measured visible layer bounding boxes intersecting the snapshot viewport (used when showBboxLabels is true) */
  overlayBoundingBoxes?: LayerBoundingBox[];
  /** Optional slim dark header bar drawn above the artwork (zero artwork overlap) */
  headerBannerText?: string;
  /** Non-destructive isolated rendering: keep only these layer IDs (+ ancestor wrappers & defs) */
  isolateLayerIds?: string[];
  /** Backdrop mode when rendering snapshots (defaults to 'solid' with '#F1F5F9' when isolateLayerIds is set) */
  backdropMode?: 'document' | 'checkerboard' | 'solid';
  /** Solid #RRGGBB background color used when backdropMode === 'solid' (defaults to '#F1F5F9') */
  backdropColor?: string;
  /** Optional pre-prepared export SVG string reused across multi-shot inspection batches to avoid redundant DOM parses */
  precomputedExportSvg?: string;
}

export interface InspectionBannerState {
  count: number;
  folderPath: string;
  files: string[];
  timestamp: number;
}

export interface SpatialLayerBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  cx: number;
  cy: number;
}

export interface SpatialOverlapWarning {
  layerA: string;
  layerB: string;
  overlapPct: number;
  intersectedBox: { x: number; y: number; width: number; height: number };
}

export interface SpatialOcclusionWarning {
  upperLayer: string;
  lowerLayer: string;
  coveredPct: number;
}

export interface SpatialDiagnostics {
  layers: SpatialLayerBox[];
  overlaps: SpatialOverlapWarning[];
  occlusions: SpatialOcclusionWarning[];
  outOfBounds: string[];
}

export type SceneInspectionLayer = Omit<VectorLayerMeta, 'motion' | 'thumbnailMarkup'> & {
  motion?: LayerMotionConfig;
};

export interface SceneInspectionReport {
  documentId: string;
  documentName: string;
  artboard: ArtboardConfig;
  isPattern?: boolean;
  layerCount: number;
  totalLayerCount?: number;
  layers?: SceneInspectionLayer[];
  boundingBoxes: LayerBoundingBox[];
  spatialDiagnostics?: SpatialDiagnostics;
  inspectedRegion?: SnapshotCropRegion;
  isolatedLayerIds?: string[];
  audit: AuditReport;
  seamAudit?: SeamAuditReport;
  snapshotBase64?: string;
  timestamp: number;
}

export interface PlaybackState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  fps: 30 | 60;
  seamlessLoop: boolean;
}

export interface CommandExecutionResult<T = unknown> {
  ok: boolean;
  commandType: string;
  data?: T;
  error?: string;
  durationMs: number;
}

export interface CommandLogEntry {
  id: string;
  timestamp: number;
  source: 'ui' | 'playground' | 'bridge';
  commandType: string;
  ok: boolean;
  summary: string;
  durationMs: number;
  affectedLayerId?: string;
  affectedLayerIds?: string[];
  details?: string;
}

export type BridgeConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface BridgeHealthStatus {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export const DEFAULT_LAYER_MOTION: LayerMotionConfig = {
  preset: 'none',
  enabled: false,
  intensity: 1,
  speed: 1,
  phaseOffset: 0,
  easing: 'sine',
};

export const ARTBOARD_PRESETS: Record<ArtboardPresetId, ArtboardPreset> = {
  // Vector Studio Presets (Universal 16–17.3 MP Stock Commercial: Adobe Stock >=15 MP, Vecteezy 4–25 MP, Shutterstock/Freepik >=4 MP)
  '16:9-4k': {
    id: '16:9-4k',
    label: '16:9 Landscape',
    shortLabel: '16:9',
    width: 5334,
    height: 3000,
    aspectLabel: '5334×3000',
    category: 'stock',
  },
  '3:2-stock': {
    id: '3:2-stock',
    label: '3:2 Stock',
    shortLabel: '3:2',
    width: 5000,
    height: 3334,
    aspectLabel: '5000×3334',
    category: 'stock',
  },
  '9:16-4k': {
    id: '9:16-4k',
    label: '9:16 Vertical',
    shortLabel: '9:16',
    width: 3000,
    height: 5334,
    aspectLabel: '3000×5334',
    category: 'stock',
  },
  '1:1-3k': {
    id: '1:1-3k',
    label: '1:1 Square',
    shortLabel: '1:1',
    width: 4000,
    height: 4000,
    aspectLabel: '4000×4000',
    category: 'stock',
  },
  '4:3-4k': {
    id: '4:3-4k',
    label: '4:3 Standard',
    shortLabel: '4:3',
    width: 4800,
    height: 3600,
    aspectLabel: '4800×3600',
    category: 'stock',
  },

  // Motion Studio Presets (Video)
  '4k-uhd': {
    id: '4k-uhd',
    label: '4K UHD 16:9',
    shortLabel: '4K',
    width: 3840,
    height: 2160,
    aspectLabel: '3840×2160',
    category: 'video',
  },
  '1080p': {
    id: '1080p',
    label: 'Full HD 16:9',
    shortLabel: '1080p',
    width: 1920,
    height: 1080,
    aspectLabel: '1920×1080',
    category: 'video',
  },
  '4k-vertical': {
    id: '4k-vertical',
    label: '4K Vertical 9:16',
    shortLabel: '4K 9:16',
    width: 2160,
    height: 3840,
    aspectLabel: '2160×3840',
    category: 'video',
  },
  '1080p-vertical': {
    id: '1080p-vertical',
    label: 'Full HD Vertical 9:16',
    shortLabel: 'HD 9:16',
    width: 1080,
    height: 1920,
    aspectLabel: '1080×1920',
    category: 'video',
  },
};
