import { z } from 'zod';
import { runLayoutPrecisionAudit } from '../audit/layoutPrecisionAudit';
import { runSeamAudit } from '../audit/seamAudit';
import {
  computeClipAwareElementWorldBBox,
  computeSpatialDiagnostics,
  flattenSvgForIllustrator,
  isPatternSvgDocument,
  resolveClipAwareLayerBox,
  runStockAudit,
  scanDocumentOutOfBoundsLayers,
} from '../audit/stockAudit';
import {
  arrangeLayerSvg,
  batchUpdateTransformsSvg,
  createBlankStudioSvg,
  deleteLayerSvg,
  duplicateLayerSvg,
  ensureValidStudioSvg,
  extractLayers,
  flipLayerSvg,
  getContrastingVectorColor,
  getLayerSvgDetails,
  groupLayersSvg,
  insertAssetAsLayer,
  moveLayerInTreeSvg,
  parseSvgRoot,
  patchSvgDefs,
  recolorLayerSvg,
  renameLayerSvg,
  reorderLayersSvgDetailed,
  resizeArtboardSvg,
  serializeSvgRoot,
  setLayerVisibilitySvg,
  ungroupLayerSvg,
  updateLayerPaintSvg,
  updateLayerPathSvg,
  updateLayerTransformSvg,
  updateShapeParamsSvg,
  upsertLayerSvg,
} from '../document/svgEngine';
import {
  decomposeMatrixToLayerTransform,
  getAncestorWorldMatrix,
  worldDeltaToLocalDelta,
} from '../document/transformMatrix';
import { exportCleanSvg } from '../export/exportCleanSvg';
import {
  GeneratorId,
  PROCEDURAL_GENERATORS,
  STUDIO_PALETTES,
} from '../generators/proceduralRegistry';
import { normalizeLayerMotion } from '../motion/motionEngine';
import {
  ARTBOARD_PRESETS,
  ArtboardBackgroundMode,
  ArtboardPresetId,
  AuditReport,
  CommandExecutionResult,
  DocumentTabSummary,
  GalleryProjectSummary,
  InheritedTransformOffset,
  LayerBoundingBox,
  LayerSvgDetails,
  LayerTransform,
  LibraryAsset,
  SceneInspectionLayer,
  SceneInspectionReport,
  SnapshotCropRegion,
  SnapshotRenderOptions,
  StudioDocument,
  StudioMode,
  TabStatus,
  VectorLayerMeta,
} from '../types';

const TabStatusSchema = z.enum(['none', 'in_progress', 'ready', 'needs_attention']);

const ArtboardPresetSchema = z.enum([
  '16:9-4k',
  '3:2-stock',
  '9:16-4k',
  '1:1-3k',
  '4:3-4k',
  '4k-uhd',
  '1080p',
  '4k-vertical',
  '1080p-vertical',
]);
const BackgroundModeSchema = z.enum(['solid', 'black', 'chroma-green', 'transparent']);
const MotionPresetSchema = z.enum([
  'none',
  'float',
  'pulse',
  'rotate',
  'orbit',
  'drift',
  'scale-in',
]);
const EasingSchema = z.enum(['linear', 'ease-in-out', 'ease-out', 'sine']);

const KeyframeSchema = z.object({
  t: z.number().min(0).max(1),
  x: z.number().optional(),
  y: z.number().optional(),
  scale: z.number().positive().optional(),
  rotation: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
});

// Allow negative scales for horizontal/vertical flipping while rejecting zero
const NonZeroScaleSchema = z
  .number()
  .min(-20)
  .max(20)
  .refine((n) => Math.abs(n) >= 0.05, 'Scale magnitude must be >= 0.05');

const LayerTransformPartialSchema = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  scaleX: NonZeroScaleSchema.optional(),
  scaleY: NonZeroScaleSchema.optional(),
  rotation: z.number().min(-3600).max(3600).optional(),
  originX: z.number().optional(),
  originY: z.number().optional(),
});

const LayerSemanticRoleSchema = z.enum(['backdrop', 'lighting', 'foreground', 'subject']);

const UpsertLayerItemSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(80).optional(),
  parentId: z.string().min(1).max(80).optional(),
  innerSvg: z.string(),
  defsSvg: z.string().optional(),
  transform: LayerTransformPartialSchema.optional(),
  insertIndex: z.number().int().min(0).optional(),
  role: LayerSemanticRoleSchema.optional(),
  stripWrapperOpacityAndBlend: z.boolean().optional(),
});

function toCompactBBox(box?: LayerBoundingBox): {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
} {
  if (!box) {
    return { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    right: box.x + box.width,
    bottom: box.y + box.height,
  };
}

const OptionalTabIdField = {
  tabId: z.string().min(1).max(80).optional(),
};

export const StudioCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('set_artboard'),
    ...OptionalTabIdField,
    preset: ArtboardPresetSchema.optional(),
    width: z.number().int().min(100).max(10000).optional(),
    height: z.number().int().min(100).max(10000).optional(),
    backgroundMode: BackgroundModeSchema.optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    recenterLayers: z.boolean().optional(),
    isPattern: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('set_document_svg'),
    ...OptionalTabIdField,
    svg: z.string().min(10),
    name: z.string().min(1).max(120).optional(),
  }),
  z.object({
    type: z.literal('get_document_svg'),
    ...OptionalTabIdField,
  }),
  z.object({
    type: z.literal('clear_canvas'),
    ...OptionalTabIdField,
    preset: ArtboardPresetSchema.optional(),
    width: z.number().int().min(100).max(10000).optional(),
    height: z.number().int().min(100).max(10000).optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    name: z.string().min(1).max(120).optional(),
  }),
  UpsertLayerItemSchema.extend({
    type: z.literal('upsert_layer'),
    ...OptionalTabIdField,
  }),
  z.object({
    type: z.literal('batch_upsert_layers'),
    ...OptionalTabIdField,
    layers: z.array(UpsertLayerItemSchema).optional().default([]),
    defsSvg: z.string().optional(),
    removeDefIds: z.array(z.string().min(1)).optional(),
    deleteLayerIds: z.array(z.string().min(1)).optional(),
    pruneUnusedDefs: z.boolean().optional(),
  }).refine(
    (v) =>
      (v.layers?.length ?? 0) > 0 ||
      Boolean(v.defsSvg && v.defsSvg.trim().length > 0) ||
      (v.removeDefIds?.length ?? 0) > 0 ||
      (v.deleteLayerIds?.length ?? 0) > 0 ||
      v.pruneUnusedDefs === true,
    {
      message:
        'batch_upsert_layers requires at least one of layers, defsSvg, removeDefIds, deleteLayerIds, or pruneUnusedDefs: true.',
    }
  ),
  z.object({
    type: z.literal('get_layer_svg'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    includeChildren: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('batch_get_layers'),
    ...OptionalTabIdField,
    layerIds: z.array(z.string().min(1)).min(1),
    includeChildren: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('undo_last'),
    ...OptionalTabIdField,
  }),
  z.object({
    type: z.literal('update_layer_transform'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    transform: LayerTransformPartialSchema,
  }),
  z.object({
    type: z.literal('batch_update_transforms'),
    ...OptionalTabIdField,
    updates: z
      .array(
        z.object({
          layerId: z.string().min(1),
          transform: LayerTransformPartialSchema,
        })
      )
      .min(1),
  }),
  z.object({
    type: z.literal('align_layers'),
    ...OptionalTabIdField,
    layerIds: z.array(z.string().min(1)).min(1),
    alignment: z.enum([
      'left',
      'centerX',
      'right',
      'top',
      'centerY',
      'bottom',
      'distributeH',
      'distributeV',
    ]),
  }),
  z.object({
    type: z.literal('flip_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    axis: z.enum(['horizontal', 'vertical']),
    visualCenter: z
      .object({
        x: z.number(),
        y: z.number(),
        localCenterX: z.number(),
        localCenterY: z.number(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('arrange_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    action: z.enum(['front', 'forward', 'backward', 'back']),
  }),
  z.object({
    type: z.literal('update_shape_params'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    params: z.object({
      rx: z.number().min(0).optional(),
      sides: z.number().int().min(3).max(12).optional(),
      points: z.number().int().min(3).max(16).optional(),
      innerRatio: z.number().min(0.15).max(0.85).optional(),
      strokeWidth: z.number().min(1).max(120).optional(),
    }),
  }),
  z.object({
    type: z.literal('recolor_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    fromColor: z.string().min(3),
    toColor: z.string().min(3),
  }),
  z.object({
    type: z.literal('update_layer_path'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    pathIndex: z.number().int().min(0).optional(),
    d: z.string().min(1),
  }),
  z.object({
    type: z.literal('update_layer_paint'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    fill: z
      .object({
        mode: z.enum(['none', 'solid', 'linear', 'radial']).optional(),
        color: z.string().min(3).optional(),
        angle: z.number().min(0).max(360).optional(),
        stops: z
          .array(
            z.object({
              offset: z.number().min(0).max(100),
              color: z.string().min(3),
            })
          )
          .min(2)
          .max(8)
          .optional(),
      })
      .optional(),
    stroke: z
      .object({
        enabled: z.boolean().optional(),
        color: z.string().min(3).optional(),
        width: z.number().min(0.5).max(200).optional(),
        linecap: z.enum(['butt', 'round', 'square']).optional(),
        linejoin: z.enum(['miter', 'round', 'bevel']).optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('reorder_layers'),
    ...OptionalTabIdField,
    orderedLayerIds: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    type: z.literal('move_layer_in_tree'),
    ...OptionalTabIdField,
    sourceLayerId: z.string().min(1),
    targetLayerId: z.string().min(1),
    position: z.enum(['before', 'after', 'inside']),
  }),
  z.object({
    type: z.literal('group_layers'),
    ...OptionalTabIdField,
    layerIds: z.array(z.string().min(1)).min(1),
    groupId: z.string().min(1).max(80).optional(),
    groupName: z.string().min(1).max(80).optional(),
    parentId: z.string().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal('ungroup_layer'),
    ...OptionalTabIdField,
    groupId: z.string().min(1),
  }),
  z.object({
    type: z.literal('toggle_layer_visibility'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    visible: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('set_layer_visibility'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    visible: z.boolean().optional(),
    locked: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('rename_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    newName: z.string().min(1).max(80),
  }),
  z.object({
    type: z.literal('duplicate_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    newId: z.string().min(1).max(80).optional(),
    newName: z.string().min(1).max(80).optional(),
    offsetX: z.number().optional(),
    offsetY: z.number().optional(),
    parentId: z.string().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal('delete_layer'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
  }),
  z.object({
    type: z.literal('insert_library_asset'),
    ...OptionalTabIdField,
    assetId: z.string().min(1),
    x: z.number().optional(),
    y: z.number().optional(),
    scale: z.number().min(0.1).max(5).optional(),
    targetSize: z.number().min(10).max(8000).optional(),
    color: z.string().optional(),
  }),
  z.object({
    type: z.literal('set_layer_motion'),
    ...OptionalTabIdField,
    layerId: z.string().min(1),
    motion: z.object({
      preset: MotionPresetSchema.optional(),
      enabled: z.boolean().optional(),
      intensity: z.number().min(-3).max(3).optional(),
      speed: z.number().min(0.25).max(8).optional(),
      phaseOffset: z.number().min(0).max(1).optional(),
      easing: EasingSchema.optional(),
      customKeyframes: z.array(KeyframeSchema).optional(),
    }),
  }),
  z.object({
    type: z.literal('apply_generator'),
    ...OptionalTabIdField,
    generatorId: z.enum([
      'solid',
      'clean-gradient',
      'isometric-grid',
      'geometric-waves',
      'concentric-rings',
      'tech-mesh',
    ]),
    seed: z.number().int().optional(),
    density: z.number().min(1).max(10).optional(),
    angle: z.number().min(0).max(360).optional(),
    palette: z
      .object({
        bg: z.string(),
        primary: z.string(),
        secondary: z.string(),
        accent: z.string(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('inspect_scene'),
    ...OptionalTabIdField,
    includeLayerTree: z.boolean().optional(),
    format: z.enum(['jpeg', 'png']).optional(),
    includeImage: z.boolean().optional(),
    isolate: z.boolean().optional(),
    isolateLayerIds: z.array(z.string().min(1).max(80)).min(1).max(20).optional(),
    isolateBackground: z
      .string()
      .regex(/^(checkerboard|#[0-9a-fA-F]{6})$/i)
      .optional(),
    showRulers: z.boolean().optional(),
    showBboxLabels: z.boolean().optional(),
    region: z
      .object({
        layerId: z.string().min(1).optional(),
        padding: z.number().min(0).max(2000).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('audit_seams'),
    ...OptionalTabIdField,
    layerId: z.string().min(1).optional(),
    includeLayoutPrecision: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('run_stock_audit'),
    ...OptionalTabIdField,
  }),
  z.object({
    type: z.literal('flatten_for_illustrator'),
    ...OptionalTabIdField,
    canvasBgHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    removeFilters: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('export_clean_svg'),
    ...OptionalTabIdField,
    backgroundMode: BackgroundModeSchema.optional(),
    flattenOpacity: z.boolean().optional(),
    includeHiddenLayers: z.boolean().optional(),
    clipToArtboard: z.boolean().optional(),
    microstockEps10Safe: z.boolean().optional(),
    allowLegacyUnsafe: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('create_document_tab'),
    name: z.string().min(1).max(120).optional(),
    preset: ArtboardPresetSchema.optional(),
    width: z.number().int().min(100).max(10000).optional(),
    height: z.number().int().min(100).max(10000).optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    isPattern: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('list_document_tabs'),
  }),
  z.object({
    type: z.literal('switch_document_tab'),
    tabId: z.string().min(1),
  }),
  z.object({
    type: z.literal('rename_tab'),
    tabId: z.string().min(1),
    newName: z.string().min(1).max(120),
  }),
  z.object({
    type: z.literal('delete_tab'),
    tabId: z.string().min(1),
  }),
  z.object({
    type: z.literal('reorder_tabs'),
    tabIds: z.array(z.string().min(1)).optional(),
    moveToFront: z.array(z.string().min(1)).optional(),
    moveToBack: z.array(z.string().min(1)).optional(),
    tabId: z.string().min(1).optional(),
    toIndex: z.number().int().min(0).optional(),
    status: TabStatusSchema.optional(),
  }),
  z.object({
    type: z.literal('set_tab_status'),
    tabId: z.string().min(1).optional(),
    tabIds: z.array(z.string().min(1)).optional(),
    status: TabStatusSchema,
  }),
  z.object({
    type: z.literal('list_gallery_projects'),
    search: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    includeThumbnails: z.boolean().optional(),
    maxThumbnails: z.number().int().min(1).max(20).optional(),
    thumbnailMaxDim: z.number().int().min(120).max(960).optional(),
  }),
  z.object({
    type: z.literal('scan_gallery_issues'),
    search: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  z.object({
    type: z.literal('inspect_gallery_project'),
    projectId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(200).optional(),
    includeImage: z.boolean().optional(),
    format: z.enum(['jpeg', 'png']).optional(),
    includeSvgCode: z.boolean().optional(),
    maxSvgChars: z.number().int().min(1000).max(10_000_000).optional(),
    includeLayerTree: z.boolean().optional(),
    includeAudit: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('open_gallery_project'),
    projectId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(200).optional(),
  }),
  z.object({
    type: z.literal('capture_inspection_shots'),
    ...OptionalTabIdField,
    showRulers: z.boolean().optional(),
    showBboxLabels: z.boolean().optional(),
    shots: z
      .array(
        z.object({
          label: z.string().min(1).max(80),
          mode: z.enum(['full', 'layer', 'rect']),
          layerId: z.string().min(1).max(80).optional(),
          paddingPx: z.number().min(0).max(2000).optional(),
          isolate: z.boolean().optional(),
          isolateLayerIds: z.array(z.string().min(1).max(80)).min(1).max(20).optional(),
          isolateBackground: z
            .string()
            .regex(/^(checkerboard|#[0-9a-fA-F]{6})$/i)
            .optional(),
          showRulers: z.boolean().optional(),
          showBboxLabels: z.boolean().optional(),
          rect: z
            .object({
              x: z.number(),
              y: z.number(),
              width: z.number().positive(),
              height: z.number().positive(),
            })
            .optional(),
        })
      )
      .min(1)
      .max(10),
  }),
]);

export type StudioCommand = z.infer<typeof StudioCommandSchema>;

export interface CommandBusStoragePort {
  listAssets: () => Promise<LibraryAsset[]>;
  saveAsset: (asset: LibraryAsset) => Promise<void>;
}

export interface CommandBusScenePort {
  measureBoundingBoxes: (doc?: StudioDocument) => LayerBoundingBox[];
  getLayerVisualCenter?: (
    doc: StudioDocument,
    layerId: string,
    transform: LayerTransform
  ) => { x: number; y: number; localCenterX: number; localCenterY: number } | undefined;
  captureSnapshotBase64: (
    doc: StudioDocument,
    crop?: SnapshotCropRegion,
    options?: SnapshotRenderOptions
  ) => Promise<string>;
}

export interface CommandBusTabsPort {
  createTab: (input?: {
    name?: string;
    preset?: ArtboardPresetId;
    width?: number;
    height?: number;
    backgroundColor?: string;
    isPattern?: boolean;
    activateInUi?: boolean;
  }) => DocumentTabSummary;
  listTabs: () => DocumentTabSummary[];
  switchTab: (tabId: string, options?: { activateInUi?: boolean }) => DocumentTabSummary;
  renameTab?: (tabId: string, newName: string) => DocumentTabSummary;
  deleteTab?: (tabId: string) => {
    deletedTabId: string;
    activeTabId: string;
    remainingCount: number;
    tabs: DocumentTabSummary[];
  };
  reorderTabs?: (params: {
    tabIds?: string[];
    moveToFront?: string[];
    moveToBack?: string[];
    tabId?: string;
    toIndex?: number;
    status?: TabStatus;
  }) => {
    count: number;
    activeTabId: string;
    tabs: DocumentTabSummary[];
  };
  setTabStatus?: (params: {
    tabId?: string;
    tabIds?: string[];
    status: TabStatus;
  }) => {
    updatedTabIds: string[];
    status: TabStatus;
    tabs: DocumentTabSummary[];
  };
}

/**
 * Read/Inspect/Reopen-only Project Gallery port for MCP & CommandBus.
 * Intentionally omits any deletion method so MCP tools can NEVER delete saved gallery projects.
 */
export interface CommandBusGalleryPort {
  listProjects: () => Promise<StudioDocument[]>;
  getProject: (projectId: string) => Promise<StudioDocument | null>;
  openProjectInTab: (
    projectId: string,
    options?: { activateInUi?: boolean }
  ) => Promise<{ tab: DocumentTabSummary; wasAlreadyOpen: boolean }>;
}

export interface StudioCommandBusDeps {
  getDocument: (tabId?: string) => StudioDocument;
  getMode?: () => StudioMode;
  shouldFollowAi?: () => boolean;
  commitDocument: (next: StudioDocument, recordHistory: boolean, tabId?: string) => void;
  undo?: (tabId?: string) => {
    undone: boolean;
    historyRemaining: number;
    documentName: string;
    layerCount: number;
  };
  setSelectedLayerIds: (layerIds: string[], tabId?: string) => void;
  refreshLibrary: () => Promise<void>;
  setAuditReport: (report: AuditReport, tabId?: string) => void;
  storage: CommandBusStoragePort;
  scene: CommandBusScenePort;
  tabs?: CommandBusTabsPort;
  gallery?: CommandBusGalleryPort;
}

export interface CommandExecuteContext {
  source?: 'ui' | 'playground' | 'bridge';
}

export class StudioCommandBus {
  private deps: StudioCommandBusDeps;

  constructor(deps: StudioCommandBusDeps) {
    this.deps = deps;
  }

  async execute(
    rawCommand: unknown,
    context?: CommandExecuteContext
  ): Promise<CommandExecutionResult> {
    const start = performance.now();
    const parsed = StudioCommandSchema.safeParse(rawCommand);

    if (!parsed.success) {
      const cmdType =
        typeof rawCommand === 'object' && rawCommand !== null && 'type' in rawCommand
          ? String((rawCommand as { type: unknown }).type)
          : 'unknown';
      return {
        ok: false,
        commandType: cmdType,
        error: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'command'}: ${i.message}`)
          .join('; '),
        durationMs: Math.round(performance.now() - start),
      };
    }

    const cmd = parsed.data;
    try {
      const data = await this.dispatchValidated(cmd, context);
      return {
        ok: true,
        commandType: cmd.type,
        data,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return {
        ok: false,
        commandType: cmd.type,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - start),
      };
    }
  }

  async executeBatch(commands: unknown[]): Promise<CommandExecutionResult[]> {
    const results: CommandExecutionResult[] = [];
    for (const cmd of commands) {
      results.push(await this.execute(cmd));
    }
    return results;
  }

  private resolveDocIsPattern(doc: StudioDocument, parsedSvg?: Element | null): boolean {
    if (typeof doc.artboard.isPattern === 'boolean') {
      return doc.artboard.isPattern;
    }
    return isPatternSvgDocument(parsedSvg ?? doc.svgString, doc.name);
  }

  private dispatchAudit(doc: StudioDocument, tabId?: string): AuditReport {
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    const boxes = this.deps.scene.measureBoundingBoxes(doc);
    const spatial = computeSpatialDiagnostics(layers, boxes, doc.artboard);
    const report = runStockAudit(doc.svgString, doc.artboard, boxes, spatial, {
      documentName: doc.name,
      isPattern: this.resolveDocIsPattern(doc),
    });
    this.deps.setAuditReport(report, tabId);
    return report;
  }

  private collectSubtreeLayerIds(layers: VectorLayerMeta[], rootId: string): string[] {
    const byId = new Map(layers.map((l) => [l.id, l]));
    const result: string[] = [];
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const node = byId.get(id);
      if (!node) continue;
      result.push(id);
      for (const cid of node.childIds) {
        stack.push(cid);
      }
    }
    return result;
  }

  private formatInlineAuditIssues(audit: AuditReport) {
    const actionable = audit.issues.filter((i) => i.severity !== 'INFO');
    if (audit.status === 'PASS' || actionable.length === 0) return undefined;
    return actionable.slice(0, 25).map((issue) => ({
      code: issue.code,
      severity: issue.severity,
      ...(issue.layerId ? { layerId: issue.layerId } : {}),
      elementTag: issue.elementTag,
      ...(issue.elementIndex !== undefined ? { elementIndex: issue.elementIndex } : {}),
      message: issue.message,
    }));
  }

  private detectOutOfBoundsUpsertedLayers(
    doc: StudioDocument,
    layerIds: string[],
    boxes: LayerBoundingBox[]
  ) {
    if (layerIds.length === 0 || this.resolveDocIsPattern(doc)) {
      return [];
    }

    let svg: Element | null = null;
    try {
      svg = parseSvgRoot(doc.svgString).svg;
    } catch {
      svg = null;
    }

    const boxById = new Map(boxes.map((b) => [b.layerId, b]));
    const seen = new Set<string>();
    const warnings: Array<{
      layerId: string;
      bbox: { x: number; y: number; width: number; height: number };
      overflow: { left: number; top: number; right: number; bottom: number };
      suggestion: string;
    }> = [];
    const TOL = 1;
    const { width: artW, height: artH } = doc.artboard;

    for (const layerId of layerIds) {
      if (seen.has(layerId)) continue;
      seen.add(layerId);

      let effectiveBox: { x: number; y: number; width: number; height: number } | undefined;
      const measured = boxById.get(layerId);
      if (measured && (measured.width > 0 || measured.height > 0)) {
        const resolved = svg ? resolveClipAwareLayerBox(svg, layerId, measured) : measured;
        effectiveBox = {
          x: resolved.x,
          y: resolved.y,
          width: resolved.width,
          height: resolved.height,
        };
      } else if (svg) {
        let targetEl: Element | null = null;
        for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
          if (g.closest('defs')) continue;
          if ((g.getAttribute('id') || '').trim() === layerId) {
            targetEl = g;
            break;
          }
        }
        if (targetEl) {
          const estimated = computeClipAwareElementWorldBBox(svg, targetEl);
          if (estimated && (estimated.width > 0 || estimated.height > 0)) {
            effectiveBox = estimated;
          }
        }
      }

      if (!effectiveBox) continue;

      const left = effectiveBox.x < -TOL ? Math.round(-effectiveBox.x * 10) / 10 : 0;
      const top = effectiveBox.y < -TOL ? Math.round(-effectiveBox.y * 10) / 10 : 0;
      const right =
        effectiveBox.x + effectiveBox.width > artW + TOL
          ? Math.round((effectiveBox.x + effectiveBox.width - artW) * 10) / 10
          : 0;
      const bottom =
        effectiveBox.y + effectiveBox.height > artH + TOL
          ? Math.round((effectiveBox.y + effectiveBox.height - artH) * 10) / 10
          : 0;

      if (left > 0 || top > 0 || right > 0 || bottom > 0) {
        warnings.push({
          layerId,
          bbox: {
            x: Math.round(effectiveBox.x),
            y: Math.round(effectiveBox.y),
            width: Math.round(effectiveBox.width),
            height: Math.round(effectiveBox.height),
          },
          overflow: { left, top, right, bottom },
          suggestion: `Layer "${layerId}" extends past artboard [0, 0, ${artW}, ${artH}]. Call clip_layer_to_artboard({ layerId: "${layerId}" }) to trim geometry cleanly.`,
        });
      }
    }

    return warnings;
  }

  private computeInheritedTransformOffset(
    layerId: string,
    allLayers: VectorLayerMeta[]
  ): InheritedTransformOffset | undefined {
    const ancestorMatrix = getAncestorWorldMatrix(layerId, allLayers);
    const decomposed = decomposeMatrixToLayerTransform(ancestorMatrix, 0, 0);
    const isIdentity =
      Math.abs(decomposed.x) <= 0.01 &&
      Math.abs(decomposed.y) <= 0.01 &&
      Math.abs(decomposed.scaleX - 1) <= 0.0005 &&
      Math.abs(decomposed.scaleY - 1) <= 0.0005 &&
      Math.abs(decomposed.rotation) <= 0.01;
    if (isIdentity) return undefined;
    return {
      x: decomposed.x,
      y: decomposed.y,
      scaleX: decomposed.scaleX,
      scaleY: decomposed.scaleY,
      rotation: decomposed.rotation,
    };
  }

  private buildEnrichedLayerDetails(
    doc: StudioDocument,
    allLayers: VectorLayerMeta[],
    boxById: Map<string, LayerBoundingBox>,
    layerId: string,
    includeChildren: boolean
  ): LayerSvgDetails | null {
    const details = getLayerSvgDetails(doc.svgString, layerId);
    if (!details) return null;
    const boundingBox = boxById.get(details.id);
    const inheritedTransformOffset = this.computeInheritedTransformOffset(details.id, allLayers);

    let children: LayerSvgDetails[] | undefined;
    if (includeChildren && details.childIds.length > 0) {
      children = details.childIds
        .map((cid) => this.buildEnrichedLayerDetails(doc, allLayers, boxById, cid, true))
        .filter((entry): entry is LayerSvgDetails => entry !== null);
    }

    return {
      ...details,
      ...(boundingBox ? { boundingBox } : {}),
      ...(inheritedTransformOffset ? { inheritedTransformOffset } : {}),
      ...(children && children.length > 0 ? { children } : {}),
    };
  }

  private async dispatchValidated(
    cmd: StudioCommand,
    context?: CommandExecuteContext
  ): Promise<unknown> {
    const activateInUi =
      context?.source === 'bridge' ? (this.deps.shouldFollowAi?.() ?? true) : true;

    // Tab management commands operate on the workspace tab list rather than a single document
    if (cmd.type === 'create_document_tab') {
      if (!this.deps.tabs) {
        throw new Error('Document tabs are not enabled in this session');
      }
      const tab = this.deps.tabs.createTab({
        name: cmd.name,
        preset: cmd.preset,
        width: cmd.width,
        height: cmd.height,
        backgroundColor: cmd.backgroundColor,
        isPattern: cmd.isPattern,
        activateInUi,
      });
      return { tab };
    }
    if (cmd.type === 'list_document_tabs') {
      if (!this.deps.tabs) {
        throw new Error('Document tabs are not enabled in this session');
      }
      const tabs = this.deps.tabs.listTabs();
      return { count: tabs.length, tabs };
    }
    if (cmd.type === 'switch_document_tab') {
      if (!this.deps.tabs) {
        throw new Error('Document tabs are not enabled in this session');
      }
      const tab = this.deps.tabs.switchTab(cmd.tabId, { activateInUi });
      return { tab };
    }
    if (cmd.type === 'rename_tab') {
      if (!this.deps.tabs?.renameTab) {
        throw new Error('Renaming document tabs is not enabled in this session');
      }
      const tab = this.deps.tabs.renameTab(cmd.tabId, cmd.newName);
      return { tab };
    }
    if (cmd.type === 'delete_tab') {
      if (!this.deps.tabs?.deleteTab) {
        throw new Error('Deleting document tabs is not enabled in this session');
      }
      return this.deps.tabs.deleteTab(cmd.tabId);
    }
    if (cmd.type === 'reorder_tabs') {
      if (!this.deps.tabs?.reorderTabs) {
        throw new Error('Reordering document tabs is not enabled in this session');
      }
      return this.deps.tabs.reorderTabs({
        tabIds: cmd.tabIds,
        moveToFront: cmd.moveToFront,
        moveToBack: cmd.moveToBack,
        tabId: cmd.tabId,
        toIndex: cmd.toIndex,
        status: cmd.status,
      });
    }
    if (cmd.type === 'set_tab_status') {
      if (!this.deps.tabs?.setTabStatus) {
        throw new Error('Setting document tab status is not enabled in this session');
      }
      return this.deps.tabs.setTabStatus({
        tabId: cmd.tabId,
        tabIds: cmd.tabIds,
        status: cmd.status,
      });
    }

    if (
      cmd.type === 'list_gallery_projects' ||
      cmd.type === 'scan_gallery_issues' ||
      cmd.type === 'inspect_gallery_project' ||
      cmd.type === 'open_gallery_project'
    ) {
      if (!this.deps.gallery) {
        throw new Error('Project Gallery access is not enabled in this session');
      }

      const openTabs = this.deps.tabs ? this.deps.tabs.listTabs() : [];
      const openTabById = new Map(openTabs.map((t) => [t.id, t]));
      const activeUiTabId = openTabs.find((t) => t.isActive)?.id ?? null;

      const extractDominantColors = (svgString: string, maxColors = 8): string[] => {
        const counts = new Map<string, number>();
        const hexRe = /#([0-9a-fA-F]{6})\b/g;
        let m: RegExpExecArray | null;
        while ((m = hexRe.exec(svgString)) !== null) {
          const hex = `#${m[1].toUpperCase()}`;
          counts.set(hex, (counts.get(hex) ?? 0) + 1);
        }
        return Array.from(counts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, maxColors)
          .map(([hex]) => hex);
      };

      const summarizeProject = (proj: StudioDocument): GalleryProjectSummary => {
        const layers = extractLayers(proj.svgString, proj.motions, proj.lockedLayers);
        let isPattern = false;
        try {
          const { svg } = parseSvgRoot(proj.svgString);
          isPattern = this.resolveDocIsPattern(proj, svg);
        } catch {
          isPattern = typeof proj.artboard.isPattern === 'boolean' ? proj.artboard.isPattern : false;
        }
        const topLevelLayers = layers
          .filter((l) => l.parentId === null)
          .map((l) => ({
            id: l.id,
            name: l.name,
            childCount: l.childIds.length,
          }));
        const updatedAt = proj.updatedAt || 0;
        return {
          id: proj.id,
          name: proj.name,
          preset: proj.artboard.preset,
          width: proj.artboard.width,
          height: proj.artboard.height,
          backgroundMode: proj.artboard.backgroundMode,
          backgroundColor: proj.artboard.backgroundColor,
          isPattern,
          updatedAt,
          updatedAtIso: updatedAt > 0 ? new Date(updatedAt).toISOString() : '',
          isOpenInTab: openTabById.has(proj.id),
          isActiveUiTab: activeUiTabId === proj.id,
          layerCount: layers.length,
          topLevelLayers,
          dominantColors: extractDominantColors(proj.svgString),
          svgCharLength: proj.svgString.length,
        };
      };

      const resolveProjectDoc = async (
        projectId?: string,
        name?: string
      ): Promise<StudioDocument> => {
        const cleanId = projectId?.trim();
        const cleanName = name?.trim();
        if (!cleanId && !cleanName) {
          throw new Error('Provide either "projectId" or "name" to locate a gallery project');
        }
        if (cleanId) {
          const direct = await this.deps.gallery!.getProject(cleanId);
          if (direct) return direct;
        }
        const all = await this.deps.gallery!.listProjects();
        if (cleanId) {
          const byId = all.find((p) => p.id === cleanId);
          if (byId) return byId;
        }
        if (cleanName) {
          const needle = cleanName.toLowerCase();
          const exactMatches = all.filter((p) => p.name.trim().toLowerCase() === needle);
          if (exactMatches.length === 1) return exactMatches[0];
          if (exactMatches.length > 1) {
            throw new Error(
              `Multiple gallery projects match name "${cleanName}". Specify projectId explicitly: ${exactMatches
                .map((p) => `${p.name} (${p.id})`)
                .join(', ')}`
            );
          }
          const partialMatches = all.filter((p) => p.name.trim().toLowerCase().includes(needle));
          if (partialMatches.length === 1) return partialMatches[0];
          if (partialMatches.length > 1) {
            throw new Error(
              `Multiple gallery projects partially match "${cleanName}". Specify projectId explicitly: ${partialMatches
                .map((p) => `${p.name} (${p.id})`)
                .join(', ')}`
            );
          }
        }
        throw new Error(
          `Gallery project ${cleanId ? `"${cleanId}"` : `"${cleanName}"`} not found. Call list_gallery_projects to view available saved projects.`
        );
      };

      if (cmd.type === 'list_gallery_projects') {
        const allDocs = await this.deps.gallery.listProjects();
        const query = cmd.search?.trim().toLowerCase() || '';
        const matchedEntries = allDocs
          .map((proj) => ({ proj, summary: summarizeProject(proj) }))
          .filter(({ proj, summary }) => {
            if (!query) return true;
            if (summary.name.toLowerCase().includes(query)) return true;
            if (summary.id.toLowerCase().includes(query)) return true;
            const layers = extractLayers(proj.svgString, proj.motions, proj.lockedLayers);
            return layers.some(
              (l) =>
                l.id.toLowerCase().includes(query) || l.name.toLowerCase().includes(query)
            );
          });

        const limit = cmd.limit ?? matchedEntries.length;
        const sliced = matchedEntries.slice(0, limit);
        const includeThumbnails = cmd.includeThumbnails === true;
        const maxThumbnails = cmd.maxThumbnails ?? 12;
        const thumbnailMaxDim = cmd.thumbnailMaxDim ?? 480;

        const thumbnails: Array<{
          projectId: string;
          name: string;
          dataUrl: string;
          width: number;
          height: number;
        }> = [];

        if (includeThumbnails) {
          for (const { proj } of sliced.slice(0, maxThumbnails)) {
            try {
              const dataUrl = await this.deps.scene.captureSnapshotBase64(proj, undefined, {
                format: 'jpeg',
                quality: 0.78,
                maxDim: thumbnailMaxDim,
              });
              if (dataUrl) {
                thumbnails.push({
                  projectId: proj.id,
                  name: proj.name,
                  dataUrl,
                  width: proj.artboard.width,
                  height: proj.artboard.height,
                });
              }
            } catch {
              // Skip thumbnail error for individual item without failing listing
            }
          }
        }

        const summaries = sliced.map((entry) => entry.summary);
        const openCount = summaries.filter((s) => s.isOpenInTab).length;
        return {
          totalInGallery: allDocs.length,
          matchedCount: matchedEntries.length,
          returnedCount: summaries.length,
          openCount,
          closedCount: summaries.length - openCount,
          projects: summaries,
          ...(includeThumbnails ? { thumbnails } : {}),
        };
      }

      if (cmd.type === 'scan_gallery_issues') {
        const allDocs = await this.deps.gallery.listProjects();
        const query = cmd.search?.trim().toLowerCase() || '';
        const filteredDocs = query
          ? allDocs.filter(
              (proj) =>
                proj.name.toLowerCase().includes(query) || proj.id.toLowerCase().includes(query)
            )
          : allDocs;

        interface ScannedIssueEntry {
          projectId: string;
          name: string;
          isPattern: boolean;
          isOpenInTab: boolean;
          outOfBoundsCount: number;
          outOfBoundsLayers: string[];
          opacityCount: number;
          transparentStopCount: number;
          blendModeCount: number;
          filterCount: number;
          cleanupTier: 'clean' | 'tier-a-easy' | 'tier-b-complex';
          auditStatus: 'PASS' | 'WARN' | 'FAIL';
          seamDefectCount: number;
          _score: number;
          _failBoost: number;
          _updatedAt: number;
        }

        const issueEntries: ScannedIssueEntry[] = [];

        for (const proj of filteredDocs) {
          let svg: Element | null = null;
          try {
            svg = parseSvgRoot(proj.svgString).svg;
          } catch {
            svg = null;
          }
          const isPattern = this.resolveDocIsPattern(proj, svg);
          const layers = extractLayers(proj.svgString, proj.motions, proj.lockedLayers);

          // Fast 0ms analytical bounding boxes (no DOM rendering or rasterization)
          const boxes: LayerBoundingBox[] = [];
          if (svg) {
            for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
              if (g.closest('defs')) continue;
              const lid = (g.getAttribute('id') || '').trim();
              if (!lid) continue;
              const b = computeClipAwareElementWorldBBox(svg, g);
              if (b) {
                boxes.push({
                  layerId: lid,
                  name: (g.getAttribute('data-name') || lid).trim(),
                  x: Math.round(b.x * 10) / 10,
                  y: Math.round(b.y * 10) / 10,
                  width: Math.round(b.width * 10) / 10,
                  height: Math.round(b.height * 10) / 10,
                  outOfBounds:
                    b.x < -1 ||
                    b.y < -1 ||
                    b.x + b.width > proj.artboard.width + 1 ||
                    b.y + b.height > proj.artboard.height + 1,
                });
              }
            }
          }

          const oob = svg
            ? scanDocumentOutOfBoundsLayers(svg, proj.artboard, { includeStrokePadding: true })
            : { outOfBoundsCount: 0, outOfBoundsLayers: [] };

          const spatial = computeSpatialDiagnostics(layers, boxes, proj.artboard);
          const audit = runStockAudit(proj.svgString, proj.artboard, boxes, spatial, {
            documentName: proj.name,
            isPattern,
          });
          const seam = runSeamAudit(proj.svgString, proj.artboard, layers, boxes, undefined, {
            documentName: proj.name,
            isPattern,
          });

          const opacityCount =
            (audit.infoSummary?.SEMI_TRANSPARENT_OPACITY ?? 0) +
            audit.issues.filter((i) => i.code === 'SEMI_TRANSPARENT_OPACITY').length;
          const transparentStopCount = audit.issues.filter(
            (i) => i.code === 'EPS10_RASTER_RISK'
          ).length;
          const blendModeCount = audit.issues.filter(
            (i) => i.code === 'BLEND_MODE_EFFECT' || i.code === 'GIANT_BLEND_OVERLAY'
          ).length;
          const filterCount = audit.issues.filter(
            (i) => i.code === 'SVG_FILTER_EFFECT'
          ).length;
          const failWarnCount = audit.issues.filter(
            (i) => i.severity === 'FAIL' || i.severity === 'WARN'
          ).length;
          const seamDefectCount = seam.defects.length;

          const hasIssue =
            oob.outOfBoundsCount > 0 ||
            audit.status === 'FAIL' ||
            audit.status === 'WARN' ||
            opacityCount > 0 ||
            transparentStopCount > 0 ||
            blendModeCount > 0 ||
            filterCount > 0 ||
            seamDefectCount > 0;

          if (!hasIssue) continue;

          const cleanupTier: 'clean' | 'tier-a-easy' | 'tier-b-complex' =
            blendModeCount > 0 || filterCount > 0 || transparentStopCount > 0 || opacityCount >= 12
              ? 'tier-b-complex'
              : 'tier-a-easy';

          issueEntries.push({
            projectId: proj.id,
            name: proj.name,
            isPattern,
            isOpenInTab: openTabById.has(proj.id),
            outOfBoundsCount: oob.outOfBoundsCount,
            outOfBoundsLayers: oob.outOfBoundsLayers,
            opacityCount,
            transparentStopCount,
            blendModeCount,
            filterCount,
            cleanupTier,
            auditStatus: audit.status,
            seamDefectCount,
            _score:
              oob.outOfBoundsCount +
              failWarnCount +
              opacityCount +
              transparentStopCount +
              blendModeCount +
              filterCount +
              seamDefectCount,
            _failBoost: audit.status === 'FAIL' ? 2 : audit.status === 'WARN' ? 1 : 0,
            _updatedAt: proj.updatedAt || 0,
          });
        }

        issueEntries.sort((a, b) => {
          if (b._score !== a._score) return b._score - a._score;
          if (b._failBoost !== a._failBoost) return b._failBoost - a._failBoost;
          return b._updatedAt - a._updatedAt;
        });

        const limit = cmd.limit ?? issueEntries.length;
        const results = issueEntries.slice(0, limit).map((entry) => ({
          projectId: entry.projectId,
          name: entry.name,
          isPattern: entry.isPattern,
          isOpenInTab: entry.isOpenInTab,
          outOfBoundsCount: entry.outOfBoundsCount,
          outOfBoundsLayers: entry.outOfBoundsLayers,
          opacityCount: entry.opacityCount,
          transparentStopCount: entry.transparentStopCount,
          blendModeCount: entry.blendModeCount,
          filterCount: entry.filterCount,
          cleanupTier: entry.cleanupTier,
          auditStatus: entry.auditStatus,
          seamDefectCount: entry.seamDefectCount,
        }));

        return {
          totalScanned: filteredDocs.length,
          issueProjectCount: issueEntries.length,
          cleanProjectCount: filteredDocs.length - issueEntries.length,
          projects: results,
        };
      }

      if (cmd.type === 'inspect_gallery_project') {
        const proj = await resolveProjectDoc(cmd.projectId, cmd.name);
        const summary = summarizeProject(proj);
        const layers = extractLayers(proj.svgString, proj.motions, proj.lockedLayers);
        const isVectorMode = (this.deps.getMode?.() ?? 'vector') === 'vector';
        const includeLayerTree = cmd.includeLayerTree !== false;
        const includeAudit = cmd.includeAudit !== false;
        const includeImage = cmd.includeImage !== false;
        const includeSvgCode = cmd.includeSvgCode !== false;
        const maxSvgChars = cmd.maxSvgChars ?? 120_000;

        const boundingBoxes = includeAudit
          ? this.deps.scene.measureBoundingBoxes(proj)
          : undefined;
        const spatialDiagnostics =
          includeAudit && boundingBoxes
            ? computeSpatialDiagnostics(layers, boundingBoxes, proj.artboard)
            : undefined;
        const audit =
          includeAudit && boundingBoxes
            ? runStockAudit(proj.svgString, proj.artboard, boundingBoxes, spatialDiagnostics, {
                documentName: proj.name,
              })
            : undefined;
        const seamAudit =
          includeAudit && boundingBoxes
            ? runSeamAudit(proj.svgString, proj.artboard, layers, boundingBoxes, undefined, {
                documentName: proj.name,
              })
            : undefined;

        const snapshotBase64 = includeImage
          ? await this.deps.scene.captureSnapshotBase64(proj, undefined, {
              format: cmd.format ?? 'jpeg',
              quality: 0.88,
              maxDim: 960,
            })
          : undefined;

        const sanitizedLayers: SceneInspectionLayer[] | undefined = includeLayerTree
          ? layers.map(({ thumbnailMarkup: _omitThumb, motion, ...rest }) =>
              isVectorMode ? rest : { ...rest, motion }
            )
          : undefined;

        const totalSvgChars = proj.svgString.length;
        const svgTruncated = includeSvgCode && totalSvgChars > maxSvgChars;
        const svgCode = includeSvgCode
          ? svgTruncated
            ? `${proj.svgString.slice(0, maxSvgChars)}\n<!-- ... truncated (${totalSvgChars - maxSvgChars} more chars; pass higher maxSvgChars or open_gallery_project + get_layer_svg for full per-layer markup) -->`
            : proj.svgString
          : undefined;

        return {
          project: summary,
          artboard: proj.artboard,
          layerCount: layers.length,
          ...(sanitizedLayers ? { layers: sanitizedLayers } : {}),
          ...(boundingBoxes ? { boundingBoxes } : {}),
          ...(spatialDiagnostics ? { spatialDiagnostics } : {}),
          ...(audit ? { audit } : {}),
          ...(seamAudit ? { seamAudit } : {}),
          ...(includeSvgCode ? { svgCode, totalSvgChars, svgTruncated } : {}),
          ...(snapshotBase64 ? { snapshotBase64 } : {}),
        };
      }

      // open_gallery_project
      const proj = await resolveProjectDoc(cmd.projectId, cmd.name);
      const { tab, wasAlreadyOpen } = await this.deps.gallery.openProjectInTab(proj.id, {
        activateInUi,
      });
      const layers = extractLayers(proj.svgString, proj.motions, proj.lockedLayers);
      return {
        tab,
        wasAlreadyOpen,
        projectId: proj.id,
        name: proj.name,
        artboard: proj.artboard,
        layerCount: layers.length,
        topLevelLayerIds: layers.filter((l) => l.parentId === null).map((l) => l.id),
      };
    }

    const targetTabId = 'tabId' in cmd ? cmd.tabId : undefined;
    const doc = this.deps.getDocument(targetTabId);
    const commitDoc = (next: StudioDocument, recordHistory: boolean) =>
      this.deps.commitDocument(next, recordHistory, targetTabId);
    const selectLayers = (layerIds: string[]) =>
      this.deps.setSelectedLayerIds(layerIds, targetTabId);
    const auditDoc = (target: StudioDocument) => this.dispatchAudit(target, targetTabId);

    switch (cmd.type) {
      case 'set_artboard': {
        const targetCategory = (this.deps.getMode?.() ?? 'vector') === 'motion' ? 'video' : 'stock';
        const basePresetId: ArtboardPresetId = cmd.preset ?? doc.artboard.preset;
        const basePresetObj = ARTBOARD_PRESETS[basePresetId];
        const width = cmd.width ?? (cmd.preset ? basePresetObj.width : doc.artboard.width);
        const height = cmd.height ?? (cmd.preset ? basePresetObj.height : doc.artboard.height);
        const matchedPresetId =
          !cmd.preset && (cmd.width !== undefined || cmd.height !== undefined)
            ? (Object.values(ARTBOARD_PRESETS).find(
                (p) => p.category === targetCategory && p.width === width && p.height === height
              )?.id as ArtboardPresetId | undefined)
            : undefined;
        const presetId: ArtboardPresetId = cmd.preset ?? matchedPresetId ?? doc.artboard.preset;
        const backgroundMode: ArtboardBackgroundMode =
          cmd.backgroundMode ?? doc.artboard.backgroundMode;
        const backgroundColor = cmd.backgroundColor ?? doc.artboard.backgroundColor;

        let nextSvg = resizeArtboardSvg(doc.svgString, width, height, {
          recenterLayers: cmd.recenterLayers ?? false,
        });

        // If a procedural backdrop is active and dimensions changed, regenerate BG_* crisp at exact new dimensions
        if (
          doc.backdropGenerator &&
          (width !== doc.artboard.width || height !== doc.artboard.height)
        ) {
          const gen = PROCEDURAL_GENERATORS[doc.backdropGenerator.generatorId as GeneratorId];
          const existingLayers = extractLayers(nextSvg, doc.motions, doc.lockedLayers);
          const hasBg = existingLayers.some((l) => l.id.startsWith('BG_'));
          if (gen && hasBg) {
            const output = gen.generate(width, height, {
              generatorId: doc.backdropGenerator.generatorId,
              seed: doc.backdropGenerator.seed,
              density: doc.backdropGenerator.density,
              angle: doc.backdropGenerator.angle,
              palette: { id: 'custom', name: 'Custom', ...doc.backdropGenerator.palette },
            });
            for (const l of existingLayers) {
              if (l.id.startsWith('BG_') && l.id !== output.layerId) {
                nextSvg = deleteLayerSvg(nextSvg, l.id);
              }
            }
            nextSvg = upsertLayerSvg(nextSvg, {
              id: output.layerId,
              name: output.layerName,
              innerSvg: output.innerSvg,
              defsSvg: output.defsSvg,
              insertIndex: 0,
            }).svgString;
          }
        }

        if (cmd.isPattern !== undefined) {
          const { svg: parsedSvg } = parseSvgRoot(nextSvg);
          if (cmd.isPattern) {
            parsedSvg.setAttribute('data-vm-pattern', 'true');
            if (parsedSvg.getAttribute('data-pattern')?.trim().toLowerCase() === 'false') {
              parsedSvg.removeAttribute('data-pattern');
            }
          } else {
            // Explicitly stamp data-vm-pattern="false" and clear legacy pattern flags so name
            // heuristics (e.g., tabs named "Seamless Pattern") never flip it back to true.
            parsedSvg.setAttribute('data-vm-pattern', 'false');
            parsedSvg.removeAttribute('data-pattern');
            for (const child of Array.from(parsedSvg.children)) {
              if (child.tagName.toLowerCase() !== 'g') continue;
              child.removeAttribute('data-vm-pattern');
              child.removeAttribute('data-pattern');
              if (child.getAttribute('data-vm-role')?.trim().toLowerCase() === 'pattern') {
                child.removeAttribute('data-vm-role');
              }
            }
          }
          nextSvg = serializeSvgRoot(parsedSvg);
        }

        const nextIsPattern =
          cmd.isPattern !== undefined ? cmd.isPattern : doc.artboard.isPattern;

        const nextDoc: StudioDocument = {
          ...doc,
          artboard: {
            preset: presetId,
            width,
            height,
            backgroundMode,
            backgroundColor,
            ...(nextIsPattern !== undefined ? { isPattern: nextIsPattern } : {}),
          },
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return {
          artboard: nextDoc.artboard,
          isPattern: this.resolveDocIsPattern(nextDoc),
        };
      }

      case 'set_document_svg': {
        const normalized = ensureValidStudioSvg(
          cmd.svg,
          doc.artboard.width,
          doc.artboard.height
        );
        const nextDoc: StudioDocument = {
          ...doc,
          name: cmd.name ?? doc.name,
          svgString: normalized,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        const audit = auditDoc(nextDoc);
        const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        return { layerCount: layers.length, layers: layers.map((l) => l.id), audit };
      }

      case 'get_document_svg': {
        return {
          id: doc.id,
          name: doc.name,
          artboard: doc.artboard,
          isPattern: this.resolveDocIsPattern(doc),
          svg: doc.svgString,
        };
      }

      case 'clear_canvas': {
        const presetId: ArtboardPresetId = cmd.preset ?? doc.artboard.preset;
        const presetObj = ARTBOARD_PRESETS[presetId];
        const width = cmd.width ?? (cmd.preset ? presetObj.width : doc.artboard.width);
        const height = cmd.height ?? (cmd.preset ? presetObj.height : doc.artboard.height);
        const backgroundColor = cmd.backgroundColor ?? '#0D1220';
        const svgString = createBlankStudioSvg(width, height, backgroundColor);

        const nextDoc: StudioDocument = {
          ...doc,
          name: cmd.name ?? doc.name,
          artboard: {
            preset: presetId,
            width,
            height,
            backgroundMode: 'solid',
            backgroundColor,
          },
          svgString,
          motions: {},
          lockedLayers: { BG_Backdrop: true },
          backdropGenerator: undefined,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([]);
        auditDoc(nextDoc);
        return {
          cleared: true,
          artboard: nextDoc.artboard,
          layers: ['BG_Backdrop'],
        };
      }

      case 'upsert_layer': {
        const { svgString, layerId, parentId } = upsertLayerSvg(doc.svgString, {
          id: cmd.id,
          name: cmd.name,
          parentId: cmd.parentId,
          innerSvg: cmd.innerSvg,
          defsSvg: cmd.defsSvg,
          transform: cmd.transform,
          insertIndex: cmd.insertIndex,
          role: cmd.role,
        });
        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([layerId]);
        const boxes = this.deps.scene.measureBoundingBoxes(nextDoc);
        const bbox = toCompactBBox(boxes.find((b) => b.layerId === layerId));
        const audit = auditDoc(nextDoc);
        const auditIssues = this.formatInlineAuditIssues(audit);
        const outOfBoundsLayers = this.detectOutOfBoundsUpsertedLayers(nextDoc, [layerId], boxes);
        return {
          layerId,
          parentId,
          bbox,
          auditStatus: audit.status,
          ...(auditIssues ? { auditIssues } : {}),
          ...(outOfBoundsLayers.length > 0 ? { outOfBoundsLayers } : {}),
        };
      }

      case 'batch_upsert_layers': {
        let workingSvg = doc.svgString;
        if (cmd.defsSvg && cmd.defsSvg.trim().length > 0) {
          const merged = patchSvgDefs(workingSvg, { defsSvg: cmd.defsSvg });
          workingSvg = merged.svgString;
        }

        const upserted: Array<{ layerId: string; parentId: string | null }> = [];
        for (const item of cmd.layers ?? []) {
          const res = upsertLayerSvg(workingSvg, {
            id: item.id,
            name: item.name,
            parentId: item.parentId,
            innerSvg: item.innerSvg,
            defsSvg: item.defsSvg,
            transform: item.transform,
            insertIndex: item.insertIndex,
            role: item.role,
            stripWrapperOpacityAndBlend: item.stripWrapperOpacityAndBlend,
          });
          workingSvg = res.svgString;
          upserted.push({ layerId: res.layerId, parentId: res.parentId });
        }

        const deletedLayerIds: string[] = [];
        if (cmd.deleteLayerIds && cmd.deleteLayerIds.length > 0) {
          for (const rawDelId of cmd.deleteLayerIds) {
            const nextSvg = deleteLayerSvg(workingSvg, rawDelId);
            if (nextSvg !== workingSvg) {
              workingSvg = nextSvg;
              deletedLayerIds.push(rawDelId);
            }
          }
        }

        let removedDefIds: string[] = [];
        let prunedDefsCount = 0;
        if (
          (cmd.removeDefIds && cmd.removeDefIds.length > 0) ||
          cmd.pruneUnusedDefs === true
        ) {
          const defCleanup = patchSvgDefs(workingSvg, {
            removeDefIds: cmd.removeDefIds,
            pruneUnusedDefs: cmd.pruneUnusedDefs === true,
          });
          workingSvg = defCleanup.svgString;
          removedDefIds = defCleanup.removedDefIds;
          prunedDefsCount = defCleanup.prunedDefsCount;
        }

        const nextDoc: StudioDocument = {
          ...doc,
          svgString: workingSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        const lastId = upserted[upserted.length - 1]?.layerId;
        if (lastId) {
          selectLayers([lastId]);
        }
        const boxes = this.deps.scene.measureBoundingBoxes(nextDoc);
        const boxById = new Map(boxes.map((b) => [b.layerId, b]));
        const audit = auditDoc(nextDoc);
        const auditIssues = this.formatInlineAuditIssues(audit);
        const outOfBoundsLayers = this.detectOutOfBoundsUpsertedLayers(
          nextDoc,
          upserted.map((u) => u.layerId),
          boxes
        );
        return {
          results: upserted.map((entry) => ({
            layerId: entry.layerId,
            parentId: entry.parentId,
            bbox: toCompactBBox(boxById.get(entry.layerId)),
          })),
          ...(deletedLayerIds.length > 0 ? { deletedLayerIds } : {}),
          ...(removedDefIds.length > 0 ? { removedDefIds } : {}),
          ...(prunedDefsCount > 0 ? { prunedDefsCount } : {}),
          auditStatus: audit.status,
          ...(auditIssues ? { auditIssues } : {}),
          ...(outOfBoundsLayers.length > 0 ? { outOfBoundsLayers } : {}),
        };
      }

      case 'get_layer_svg': {
        const allLayers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boxes = this.deps.scene.measureBoundingBoxes(doc);
        const boxById = new Map(boxes.map((b) => [b.layerId, b]));
        const details = this.buildEnrichedLayerDetails(
          doc,
          allLayers,
          boxById,
          cmd.layerId,
          cmd.includeChildren === true
        );
        if (!details) {
          throw new Error(`Layer "${cmd.layerId}" not found`);
        }
        return details;
      }

      case 'batch_get_layers': {
        const allLayers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boxes = this.deps.scene.measureBoundingBoxes(doc);
        const boxById = new Map(boxes.map((b) => [b.layerId, b]));
        const uniqueIds = Array.from(new Set(cmd.layerIds));
        const layers: LayerSvgDetails[] = [];
        const missingIds: string[] = [];

        for (const id of uniqueIds) {
          const details = this.buildEnrichedLayerDetails(
            doc,
            allLayers,
            boxById,
            id,
            cmd.includeChildren === true
          );
          if (details) {
            layers.push(details);
          } else {
            missingIds.push(id);
          }
        }

        return {
          count: layers.length,
          layers,
          ...(missingIds.length > 0 ? { missingIds } : {}),
        };
      }

      case 'undo_last': {
        if (!this.deps.undo) {
          throw new Error('Undo is not enabled in this session');
        }
        return this.deps.undo(targetTabId);
      }

      case 'update_layer_transform': {
        const nextSvg = updateLayerTransformSvg(doc.svgString, cmd.layerId, cmd.transform);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, transform: cmd.transform };
      }

      case 'batch_update_transforms': {
        const nextSvg = batchUpdateTransformsSvg(doc.svgString, cmd.updates);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { count: cmd.updates.length };
      }

      case 'align_layers': {
        const allLayers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boxes = this.deps.scene.measureBoundingBoxes(doc);
        const boxById = new Map(boxes.map((b) => [b.layerId, b]));
        const uniqueIds = Array.from(new Set(cmd.layerIds));

        const missingIds = uniqueIds.filter((id) => !allLayers.some((l) => l.id === id));
        if (missingIds.length > 0) {
          throw new Error(`Layer(s) not found for alignment: ${missingIds.join(', ')}`);
        }

        const targets = uniqueIds
          .map((id) => {
            const layer = allLayers.find((l) => l.id === id);
            const box = boxById.get(id);
            if (!layer || !box || (box.width === 0 && box.height === 0)) return null;
            return { layer, box };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);

        if (targets.length === 0) {
          throw new Error('No visible layers with measurable geometry found for alignment');
        }

        const updates: Array<{ layerId: string; transform: { x?: number; y?: number } }> = [];

        if (cmd.alignment === 'distributeH' || cmd.alignment === 'distributeV') {
          if (targets.length < 3) {
            throw new Error('Distribution requires at least 3 layers');
          }
          if (cmd.alignment === 'distributeH') {
            const sorted = [...targets].sort(
              (a, b) => a.box.x + a.box.width / 2 - (b.box.x + b.box.width / 2)
            );
            const firstCx = sorted[0].box.x + sorted[0].box.width / 2;
            const lastCx =
              sorted[sorted.length - 1].box.x + sorted[sorted.length - 1].box.width / 2;
            const step = (lastCx - firstCx) / (sorted.length - 1);
            for (let i = 1; i < sorted.length - 1; i++) {
              const item = sorted[i];
              const curCx = item.box.x + item.box.width / 2;
              const worldDx = firstCx + step * i - curCx;
              if (Math.abs(worldDx) > 0.1) {
                const local = worldDeltaToLocalDelta(
                  worldDx,
                  0,
                  getAncestorWorldMatrix(item.layer.id, allLayers)
                );
                updates.push({
                  layerId: item.layer.id,
                  transform: {
                    x: Math.round((item.layer.transform.x + local.dx) * 10) / 10,
                    y: Math.round((item.layer.transform.y + local.dy) * 10) / 10,
                  },
                });
              }
            }
          } else {
            const sorted = [...targets].sort(
              (a, b) => a.box.y + a.box.height / 2 - (b.box.y + b.box.height / 2)
            );
            const firstCy = sorted[0].box.y + sorted[0].box.height / 2;
            const lastCy =
              sorted[sorted.length - 1].box.y + sorted[sorted.length - 1].box.height / 2;
            const step = (lastCy - firstCy) / (sorted.length - 1);
            for (let i = 1; i < sorted.length - 1; i++) {
              const item = sorted[i];
              const curCy = item.box.y + item.box.height / 2;
              const worldDy = firstCy + step * i - curCy;
              if (Math.abs(worldDy) > 0.1) {
                const local = worldDeltaToLocalDelta(
                  0,
                  worldDy,
                  getAncestorWorldMatrix(item.layer.id, allLayers)
                );
                updates.push({
                  layerId: item.layer.id,
                  transform: {
                    x: Math.round((item.layer.transform.x + local.dx) * 10) / 10,
                    y: Math.round((item.layer.transform.y + local.dy) * 10) / 10,
                  },
                });
              }
            }
          }
        } else {
          // Single layer aligns to artboard; multiple layers align to combined selection bounds
          let refMinX = 0;
          let refMaxX = doc.artboard.width;
          let refMinY = 0;
          let refMaxY = doc.artboard.height;

          if (targets.length > 1) {
            refMinX = Math.min(...targets.map((t) => t.box.x));
            refMaxX = Math.max(...targets.map((t) => t.box.x + t.box.width));
            refMinY = Math.min(...targets.map((t) => t.box.y));
            refMaxY = Math.max(...targets.map((t) => t.box.y + t.box.height));
          }

          const refCx = (refMinX + refMaxX) / 2;
          const refCy = (refMinY + refMaxY) / 2;

          for (const { layer, box } of targets) {
            let worldDx = 0;
            let worldDy = 0;
            if (cmd.alignment === 'left') worldDx = refMinX - box.x;
            else if (cmd.alignment === 'centerX') worldDx = refCx - (box.x + box.width / 2);
            else if (cmd.alignment === 'right') worldDx = refMaxX - (box.x + box.width);
            else if (cmd.alignment === 'top') worldDy = refMinY - box.y;
            else if (cmd.alignment === 'centerY') worldDy = refCy - (box.y + box.height / 2);
            else if (cmd.alignment === 'bottom') worldDy = refMaxY - (box.y + box.height);

            if (Math.abs(worldDx) > 0.1 || Math.abs(worldDy) > 0.1) {
              const local = worldDeltaToLocalDelta(
                worldDx,
                worldDy,
                getAncestorWorldMatrix(layer.id, allLayers)
              );
              updates.push({
                layerId: layer.id,
                transform: {
                  x: Math.round((layer.transform.x + local.dx) * 10) / 10,
                  y: Math.round((layer.transform.y + local.dy) * 10) / 10,
                },
              });
            }
          }
        }

        if (updates.length > 0) {
          const nextSvg = batchUpdateTransformsSvg(doc.svgString, updates);
          const nextDoc: StudioDocument = {
            ...doc,
            svgString: nextSvg,
            updatedAt: Date.now(),
          };
          commitDoc(nextDoc, true);
          auditDoc(nextDoc);
        }

        return { alignment: cmd.alignment, updatedCount: updates.length, layerIds: uniqueIds };
      }

      case 'flip_layer': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const target = layers.find((l) => l.id === cmd.layerId);
        if (!target) {
          throw new Error(`Layer "${cmd.layerId}" not found`);
        }
        const resolvedVisualCenter =
          cmd.visualCenter ??
          this.deps.scene.getLayerVisualCenter?.(doc, target.id, target.transform);
        const nextSvg = flipLayerSvg(doc.svgString, cmd.layerId, cmd.axis, resolvedVisualCenter);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, axis: cmd.axis };
      }

      case 'arrange_layer': {
        const nextSvg = arrangeLayerSvg(doc.svgString, cmd.layerId, cmd.action);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        return { layerId: cmd.layerId, action: cmd.action };
      }

      case 'update_shape_params': {
        const nextSvg = updateShapeParamsSvg(doc.svgString, cmd.layerId, cmd.params);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, params: cmd.params };
      }

      case 'recolor_layer': {
        const nextSvg = recolorLayerSvg(
          doc.svgString,
          cmd.layerId,
          cmd.fromColor,
          cmd.toColor
        );
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, fromColor: cmd.fromColor, toColor: cmd.toColor };
      }

      case 'update_layer_path': {
        const nextSvg = updateLayerPathSvg(
          doc.svgString,
          cmd.layerId,
          cmd.pathIndex ?? 0,
          cmd.d
        );
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, pathIndex: cmd.pathIndex ?? 0 };
      }

      case 'update_layer_paint': {
        const nextSvg = updateLayerPaintSvg(doc.svgString, cmd.layerId, {
          fill: cmd.fill,
          stroke: cmd.stroke,
        });
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, fill: cmd.fill, stroke: cmd.stroke };
      }

      case 'reorder_layers': {
        const reorderRes = reorderLayersSvgDetailed(doc.svgString, cmd.orderedLayerIds);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: reorderRes.svgString,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        const warningParts: string[] = [];
        if (reorderRes.omittedBackdropIds.length > 0) {
          warningParts.push(
            `Omitted backdrop layer(s) [${reorderRes.omittedBackdropIds.join(', ')}] were kept anchored at index 0 (bottom of stack) to prevent occluding the artwork. Delete any redundant BG_Backdrop with delete_layer if your scene draws its own full background.`
          );
        }
        const omittedNonBackdrops = reorderRes.omittedLayerIds.filter(
          (id) => !reorderRes.omittedBackdropIds.includes(id)
        );
        if (omittedNonBackdrops.length > 0) {
          warningParts.push(
            `Omitted top-level layer(s) [${omittedNonBackdrops.join(', ')}] were preserved at their prior relative Z-order slots.`
          );
        }
        return {
          orderedLayerIds: reorderRes.finalOrder,
          omittedLayerIds: reorderRes.omittedLayerIds,
          ...(warningParts.length > 0 ? { warning: warningParts.join(' ') } : {}),
        };
      }

      case 'move_layer_in_tree': {
        const nextSvg = moveLayerInTreeSvg(
          doc.svgString,
          cmd.sourceLayerId,
          cmd.targetLayerId,
          cmd.position
        );
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        return {
          sourceLayerId: cmd.sourceLayerId,
          targetLayerId: cmd.targetLayerId,
          position: cmd.position,
        };
      }

      case 'group_layers': {
        const { svgString, groupId } = groupLayersSvg(
          doc.svgString,
          cmd.layerIds,
          cmd.groupName,
          { groupId: cmd.groupId, parentId: cmd.parentId }
        );
        if (!groupId) throw new Error('No valid layers to group');
        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([groupId]);
        return { groupId };
      }

      case 'ungroup_layer': {
        const { svgString, childIds } = ungroupLayerSvg(doc.svgString, cmd.groupId);
        if (childIds.length === 0) throw new Error('Layer is not a group with child layers');
        const nextMotions = { ...doc.motions };
        delete nextMotions[cmd.groupId];
        const nextLocked = { ...doc.lockedLayers };
        delete nextLocked[cmd.groupId];

        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          motions: nextMotions,
          lockedLayers: nextLocked,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers(childIds);
        auditDoc(nextDoc);
        return { ungroupedId: cmd.groupId, childIds };
      }

      case 'toggle_layer_visibility': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const target = layers.find((l) => l.id === cmd.layerId);
        if (!target) throw new Error(`Layer "${cmd.layerId}" not found`);
        const nextVisible = cmd.visible !== undefined ? cmd.visible : !target.visible;
        const nextSvg = setLayerVisibilitySvg(doc.svgString, cmd.layerId, nextVisible);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId: cmd.layerId, visible: nextVisible };
      }

      case 'set_layer_visibility': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const target = layers.find((l) => l.id === cmd.layerId);
        if (!target) throw new Error(`Layer "${cmd.layerId}" not found`);
        const nextVisible = cmd.visible !== undefined ? cmd.visible : target.visible;
        const nextLockedVal = cmd.locked !== undefined ? cmd.locked : target.locked;
        const nextSvg =
          cmd.visible !== undefined
            ? setLayerVisibilitySvg(doc.svgString, cmd.layerId, nextVisible)
            : doc.svgString;
        const nextLocked = {
          ...doc.lockedLayers,
          [cmd.layerId]: nextLockedVal,
        };
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          lockedLayers: nextLocked,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        if (cmd.visible !== undefined) {
          auditDoc(nextDoc);
        }
        return { layerId: cmd.layerId, visible: nextVisible, locked: nextLockedVal };
      }

      case 'rename_layer': {
        const { svgString, newLayerId } = renameLayerSvg(
          doc.svgString,
          cmd.layerId,
          cmd.newName
        );
        const nextMotions = { ...doc.motions };
        if (nextMotions[cmd.layerId] && newLayerId !== cmd.layerId) {
          nextMotions[newLayerId] = nextMotions[cmd.layerId];
          delete nextMotions[cmd.layerId];
        }
        const nextLocked = { ...doc.lockedLayers };
        if (nextLocked[cmd.layerId] !== undefined && newLayerId !== cmd.layerId) {
          nextLocked[newLayerId] = nextLocked[cmd.layerId];
          delete nextLocked[cmd.layerId];
        }
        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          motions: nextMotions,
          lockedLayers: nextLocked,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([newLayerId]);
        return { oldLayerId: cmd.layerId, newLayerId };
      }

      case 'duplicate_layer': {
        const { svgString, duplicatedLayerId } = duplicateLayerSvg(
          doc.svgString,
          cmd.layerId,
          {
            newId: cmd.newId,
            newName: cmd.newName,
            offsetX: cmd.offsetX,
            offsetY: cmd.offsetY,
            parentId: cmd.parentId,
          }
        );
        if (!duplicatedLayerId) throw new Error(`Layer "${cmd.layerId}" not found`);
        const nextMotions = { ...doc.motions };
        if (doc.motions[cmd.layerId]) {
          nextMotions[duplicatedLayerId] = { ...doc.motions[cmd.layerId] };
        }
        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          motions: nextMotions,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([duplicatedLayerId]);
        auditDoc(nextDoc);
        return { duplicatedLayerId };
      }

      case 'delete_layer': {
        const layersBefore = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        if (!layersBefore.some((l) => l.id === cmd.layerId)) {
          throw new Error(`Layer "${cmd.layerId}" not found`);
        }
        const removedIds = this.collectSubtreeLayerIds(layersBefore, cmd.layerId);
        const nextSvg = deleteLayerSvg(doc.svgString, cmd.layerId);
        const nextMotions = { ...doc.motions };
        const nextLocked = { ...doc.lockedLayers };
        for (const id of removedIds) {
          delete nextMotions[id];
          delete nextLocked[id];
        }
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          motions: nextMotions,
          lockedLayers: nextLocked,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([]);
        auditDoc(nextDoc);
        return {
          deletedLayerId: cmd.layerId,
          removedDescendantIds: removedIds.filter((id) => id !== cmd.layerId),
        };
      }

      case 'insert_library_asset': {
        const assets = await this.deps.storage.listAssets();
        const found = assets.find((a) => a.id === cmd.assetId);
        if (!found) throw new Error(`Library asset "${cmd.assetId}" not found`);

        const contrastingColor =
          cmd.color || getContrastingVectorColor(doc.artboard.backgroundColor);
        const inserted = insertAssetAsLayer(
          doc.svgString,
          { name: found.name, svg: found.svg, defaultColor: contrastingColor },
          doc.artboard,
          { x: cmd.x, y: cmd.y, scale: cmd.scale, targetSize: cmd.targetSize }
        );
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: inserted.svgString,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        selectLayers([inserted.layerId]);
        auditDoc(nextDoc);
        return { layerId: inserted.layerId, assetId: found.id };
      }

      case 'set_layer_motion': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        if (!layers.some((l) => l.id === cmd.layerId)) {
          throw new Error(`Layer "${cmd.layerId}" not found`);
        }
        const current = normalizeLayerMotion(doc.motions[cmd.layerId]);
        const merged = {
          ...current,
          ...cmd.motion,
          enabled:
            cmd.motion.enabled !== undefined
              ? cmd.motion.enabled
              : cmd.motion.preset !== undefined
                ? cmd.motion.preset !== 'none'
                : current.enabled,
        };
        const nextDoc: StudioDocument = {
          ...doc,
          motions: {
            ...doc.motions,
            [cmd.layerId]: merged,
          },
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        return { layerId: cmd.layerId, motion: merged };
      }

      case 'apply_generator': {
        const gen = PROCEDURAL_GENERATORS[cmd.generatorId as GeneratorId];
        if (!gen) throw new Error(`Unknown generator "${cmd.generatorId}"`);
        const palette = cmd.palette
          ? { id: 'custom', name: 'Custom', ...cmd.palette }
          : STUDIO_PALETTES[0];
        const output = gen.generate(doc.artboard.width, doc.artboard.height, {
          generatorId: cmd.generatorId,
          seed: cmd.seed ?? 42,
          density: cmd.density ?? 5,
          angle: cmd.angle ?? 135,
          palette,
        });

        let svgWorking = doc.svgString;
        const currentLayers = extractLayers(svgWorking, doc.motions, doc.lockedLayers);
        for (const layer of currentLayers) {
          if (layer.id.startsWith('BG_') && layer.id !== output.layerId) {
            svgWorking = deleteLayerSvg(svgWorking, layer.id);
          }
        }

        const { svgString, layerId } = upsertLayerSvg(svgWorking, {
          id: output.layerId,
          name: output.layerName,
          innerSvg: output.innerSvg,
          defsSvg: output.defsSvg,
          insertIndex: 0,
        });

        const nextDoc: StudioDocument = {
          ...doc,
          artboard: {
            ...doc.artboard,
            backgroundColor: output.backgroundColor,
          },
          svgString,
          lockedLayers: {
            ...doc.lockedLayers,
            [layerId]: doc.lockedLayers[layerId] ?? true,
          },
          backdropGenerator: {
            generatorId: cmd.generatorId,
            seed: cmd.seed ?? 42,
            density: cmd.density ?? 5,
            angle: cmd.angle ?? 135,
            palette: {
              bg: palette.bg,
              primary: palette.primary,
              secondary: palette.secondary,
              accent: palette.accent,
            },
          },
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        auditDoc(nextDoc);
        return { layerId, generatorId: cmd.generatorId };
      }

      case 'run_stock_audit': {
        const report = auditDoc(doc);
        return report;
      }

      case 'flatten_for_illustrator': {
        const bgHex = cmd.canvasBgHex ?? doc.artboard.backgroundColor ?? '#0D1220';
        const result = flattenSvgForIllustrator(doc.svgString, bgHex, {
          removeFilters: cmd.removeFilters ?? true,
          stripInternalAttrs: false,
        });
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: result.svgString,
          updatedAt: Date.now(),
        };
        commitDoc(nextDoc, true);
        const audit = auditDoc(nextDoc);
        return {
          flattenedCount: result.flattenedCount,
          removedFiltersCount: result.removedFiltersCount,
          bakedBackgroundHex: bgHex,
          remainingRasterTriggers: result.remainingRasterTriggers,
          audit,
        };
      }

      case 'export_clean_svg': {
        const safeMode = cmd.microstockEps10Safe === true;
        const flattenOpacity = cmd.flattenOpacity ?? safeMode;
        const allowLegacyUnsafe = cmd.allowLegacyUnsafe === true;

        // Hard-block EPS-10 export if ANY blocking stock audit FAIL remains
        // (live transparency, blend modes, masks, filters, <use>/<symbol>, <pattern> paints,
        // live <text>, embedded rasters, open filled paths, empty geometry, or broken url(#...))
        // unless caller explicitly passes `allowLegacyUnsafe: true` or `flattenOpacity: true`.
        if (!allowLegacyUnsafe && !flattenOpacity) {
          const preAudit = auditDoc(doc);
          const blockingFails = preAudit.issues.filter((i) => i.severity === 'FAIL');
          if (blockingFails.length > 0) {
            const byLayer = new Map<string, string[]>();
            for (const b of blockingFails) {
              const key = b.layerId || 'root';
              const list = byLayer.get(key) ?? [];
              list.push(`${b.code} (<${b.elementTag ?? 'el'}>)`);
              byLayer.set(key, list);
            }
            const previewLines = Array.from(byLayer.entries())
              .slice(0, 10)
              .map(([lid, items]) => `- ${lid}: ${items.slice(0, 4).join(', ')}${items.length > 4 ? ` (+${items.length - 4} more)` : ''}`);
            throw new Error(
              `EXPORT BLOCKED (100% Opaque EPS-10 Standard Gate): Found ${blockingFails.length} blocking FAIL issue(s) across ${byLayer.size} layer(s):\n` +
                previewLines.join('\n') +
                `\nResolve all stock audit FAIL issues (opacity < 1, stop-opacity < 1, mix-blend-mode, <filter>, <mask>, <use>/<symbol>, <pattern>, live <text>, embedded rasters, broken url(#...)) before export, OR pass allowLegacyUnsafe: true only when intentionally exporting an uncleaned legacy file.`
            );
          }
        }

        const svg = exportCleanSvg(doc.svgString, {
          backgroundMode: cmd.backgroundMode ?? 'solid',
          backgroundColor: doc.artboard.backgroundColor,
          flattenOpacity,
          includeHiddenLayers: cmd.includeHiddenLayers ?? false,
          clipToArtboard: cmd.clipToArtboard ?? true,
          microstockEps10Safe: safeMode,
        });
        return {
          name: doc.name,
          artboard: doc.artboard,
          microstockEps10Safe: safeMode,
          ...(allowLegacyUnsafe ? { legacyUnsafeOverride: true } : {}),
          svg,
        };
      }

      case 'audit_seams': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boundingBoxes = this.deps.scene.measureBoundingBoxes(doc);
        const report = runSeamAudit(doc.svgString, doc.artboard, layers, boundingBoxes, cmd.layerId, {
          documentName: doc.name,
          isPattern: this.resolveDocIsPattern(doc),
        });
        if (cmd.includeLayoutPrecision) {
          report.layoutPrecision = runLayoutPrecisionAudit(
            doc.svgString,
            doc.artboard,
            layers,
            boundingBoxes,
            { layerId: cmd.layerId }
          );
        }
        return report;
      }

      case 'inspect_scene': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boundingBoxes = this.deps.scene.measureBoundingBoxes(doc);
        const spatialDiagnostics = computeSpatialDiagnostics(layers, boundingBoxes, doc.artboard);
        const resolvedIsPattern = this.resolveDocIsPattern(doc);
        const audit = runStockAudit(doc.svgString, doc.artboard, boundingBoxes, spatialDiagnostics, {
          documentName: doc.name,
          isPattern: resolvedIsPattern,
        });
        this.deps.setAuditReport(audit, targetTabId);

        // Resolve optional zoomed-in region crop (exact world-space bbox including ancestor transforms)
        let crop: SnapshotCropRegion | undefined;
        if (cmd.region?.layerId) {
          const targetLayer = layers.find((l) => l.id === cmd.region?.layerId);
          if (!targetLayer) {
            throw new Error(`Layer "${cmd.region.layerId}" not found for region inspection`);
          }
          const targetBox = boundingBoxes.find((b) => b.layerId === targetLayer.id);
          if (!targetBox || (targetBox.width <= 0 && targetBox.height <= 0)) {
            throw new Error(
              `Layer "${cmd.region.layerId}" is hidden or has no measurable geometry to inspect`
            );
          }
          const pad = cmd.region.padding ?? 80;
          const rawW = Math.max(2, targetBox.width);
          const rawH = Math.max(2, targetBox.height);
          const x = Math.max(0, Math.floor(targetBox.x - pad));
          const y = Math.max(0, Math.floor(targetBox.y - pad));
          const right = Math.min(doc.artboard.width, Math.ceil(targetBox.x + rawW + pad));
          const bottom = Math.min(doc.artboard.height, Math.ceil(targetBox.y + rawH + pad));
          if (right <= x || bottom <= y) {
            throw new Error(
              `Layer "${cmd.region.layerId}" lies completely outside artboard bounds (${doc.artboard.width}x${doc.artboard.height})`
            );
          }
          crop = {
            x,
            y,
            width: Math.max(2, right - x),
            height: Math.max(2, bottom - y),
          };
        } else if (
          cmd.region?.x !== undefined &&
          cmd.region?.y !== undefined &&
          cmd.region?.width !== undefined &&
          cmd.region?.height !== undefined
        ) {
          const x = Math.max(0, Math.min(doc.artboard.width - 2, Math.floor(cmd.region.x)));
          const y = Math.max(0, Math.min(doc.artboard.height - 2, Math.floor(cmd.region.y)));
          const right = Math.min(doc.artboard.width, Math.ceil(cmd.region.x + cmd.region.width));
          const bottom = Math.min(doc.artboard.height, Math.ceil(cmd.region.y + cmd.region.height));
          if (right <= x || bottom <= y) {
            throw new Error('Requested inspection region does not intersect the artboard');
          }
          crop = {
            x,
            y,
            width: Math.max(2, right - x),
            height: Math.max(2, bottom - y),
          };
        }

        const effectiveIsolateIds =
          cmd.isolateLayerIds && cmd.isolateLayerIds.length > 0
            ? cmd.isolateLayerIds
            : cmd.isolate && cmd.region?.layerId
              ? [cmd.region.layerId]
              : undefined;

        // If isolating multiple layers without an explicit crop, auto-frame their combined bounds
        if (!crop && effectiveIsolateIds && effectiveIsolateIds.length > 0) {
          const matchedBoxes = effectiveIsolateIds
            .map((id) => boundingBoxes.find((b) => b.layerId === id))
            .filter(
              (b): b is LayerBoundingBox => Boolean(b && (b.width > 0 || b.height > 0))
            );
          if (matchedBoxes.length > 0) {
            const pad = cmd.region?.padding ?? 80;
            const minX = Math.min(...matchedBoxes.map((b) => b.x));
            const minY = Math.min(...matchedBoxes.map((b) => b.y));
            const maxX = Math.max(...matchedBoxes.map((b) => b.x + b.width));
            const maxY = Math.max(...matchedBoxes.map((b) => b.y + b.height));
            const x = Math.max(0, Math.floor(minX - pad));
            const y = Math.max(0, Math.floor(minY - pad));
            const right = Math.min(doc.artboard.width, Math.ceil(maxX + pad));
            const bottom = Math.min(doc.artboard.height, Math.ceil(maxY + pad));
            if (right > x && bottom > y) {
              crop = {
                x,
                y,
                width: Math.max(2, right - x),
                height: Math.max(2, bottom - y),
              };
            }
          }
        }

        const inspectedRegion: SnapshotCropRegion = crop ?? {
          x: 0,
          y: 0,
          width: doc.artboard.width,
          height: doc.artboard.height,
        };

        const resolveIsolateBackdrop = (
          bg?: string
        ): Pick<SnapshotRenderOptions, 'backdropMode' | 'backdropColor'> => {
          const trimmed = bg?.trim();
          if (trimmed && trimmed.toLowerCase() === 'checkerboard') {
            return { backdropMode: 'checkerboard' };
          }
          if (trimmed && /^#[0-9a-fA-F]{6}$/.test(trimmed)) {
            return { backdropMode: 'solid', backdropColor: trimmed.toUpperCase() };
          }
          return { backdropMode: 'solid', backdropColor: '#F1F5F9' };
        };

        const shouldIncludeImage = cmd.includeImage !== false;
        const showRulers = cmd.showRulers ?? Boolean(crop);
        const showBboxLabels = Boolean(cmd.showBboxLabels);
        const snapshotBase64 = shouldIncludeImage
          ? await this.deps.scene.captureSnapshotBase64(doc, crop, {
              format: cmd.format ?? 'jpeg',
              quality: 0.88,
              maxDim: 960,
              drawCoordinateRuler: showRulers,
              showBboxLabels,
              ...(showBboxLabels ? { overlayBoundingBoxes: boundingBoxes } : {}),
              ...(effectiveIsolateIds
                ? {
                    isolateLayerIds: effectiveIsolateIds,
                    ...resolveIsolateBackdrop(cmd.isolateBackground),
                  }
                : {}),
            })
          : undefined;

        const seamAudit = runSeamAudit(
          doc.svgString,
          doc.artboard,
          layers,
          boundingBoxes,
          cmd.region?.layerId,
          { documentName: doc.name }
        );
        const isVectorMode = (this.deps.getMode?.() ?? 'vector') === 'vector';

        // Strict Vector Studio isolation & lean payload: completely omit `thumbnailMarkup` and strip `motion` in Vector mode
        const allSanitizedLayers: SceneInspectionLayer[] = layers.map(
          ({ thumbnailMarkup: _omitThumb, motion, ...rest }) =>
            isVectorMode ? rest : { ...rest, motion }
        );

        // Compact mode: honor `includeLayerTree: false` on BOTH full-canvas AND zoomed `region` calls.
        // Defaults to `false` when `region` is provided, and `true` on full-canvas calls unless explicitly set to `false`.
        const includeLayerTree = cmd.includeLayerTree ?? !crop;

        let reportBoxes = boundingBoxes;
        let reportSpatial = spatialDiagnostics;
        let reportLayerCount = layers.length;

        if (!includeLayerTree && crop) {
          const cropRight = crop.x + crop.width;
          const cropBottom = crop.y + crop.height;
          const intersectingIds = new Set<string>();
          if (cmd.region?.layerId) {
            intersectingIds.add(cmd.region.layerId);
          }
          for (const b of boundingBoxes) {
            if (b.width <= 0 && b.height <= 0) continue;
            const intersects =
              b.x < cropRight &&
              b.x + b.width > crop.x &&
              b.y < cropBottom &&
              b.y + b.height > crop.y;
            if (intersects) {
              intersectingIds.add(b.layerId);
            }
          }
          reportBoxes = boundingBoxes.filter((b) => intersectingIds.has(b.layerId));
          reportLayerCount = reportBoxes.length;
          reportSpatial = {
            layers: spatialDiagnostics.layers.filter((l) => intersectingIds.has(l.id)),
            overlaps: spatialDiagnostics.overlaps.filter(
              (o) => intersectingIds.has(o.layerA) || intersectingIds.has(o.layerB)
            ),
            occlusions: spatialDiagnostics.occlusions.filter(
              (o) => intersectingIds.has(o.upperLayer) || intersectingIds.has(o.lowerLayer)
            ),
            outOfBounds: spatialDiagnostics.outOfBounds.filter((id) => intersectingIds.has(id)),
          };
        }

        const report: SceneInspectionReport = {
          documentId: doc.id,
          documentName: doc.name,
          artboard: doc.artboard,
          isPattern: resolvedIsPattern,
          inspectedRegion,
          ...(effectiveIsolateIds ? { isolatedLayerIds: effectiveIsolateIds } : {}),
          layerCount: reportLayerCount,
          ...(reportLayerCount !== layers.length ? { totalLayerCount: layers.length } : {}),
          ...(includeLayerTree ? { layers: allSanitizedLayers } : {}),
          boundingBoxes: reportBoxes,
          spatialDiagnostics: reportSpatial,
          audit,
          seamAudit,
          ...(snapshotBase64 !== undefined ? { snapshotBase64 } : {}),
          timestamp: Date.now(),
        };
        return report;
      }

      case 'capture_inspection_shots': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boundingBoxes = this.deps.scene.measureBoundingBoxes(doc);
        const renderedShots: Array<{
          index: number;
          label: string;
          mode: 'full' | 'layer' | 'rect';
          layerId?: string;
          isolateLayerIds?: string[];
          bannerText: string;
          region: SnapshotCropRegion;
          dataUrl: string;
        }> = [];

        for (let i = 0; i < cmd.shots.length; i++) {
          const spec = cmd.shots[i];
          const numStr = String(i + 1).padStart(2, '0');
          let crop: SnapshotCropRegion | undefined;

          if (spec.mode === 'layer') {
            if (!spec.layerId) {
              throw new Error(`Shot #${i + 1} ("${spec.label}") with mode "layer" requires layerId`);
            }
            const targetLayer = layers.find((l) => l.id === spec.layerId);
            if (!targetLayer) {
              throw new Error(`Layer "${spec.layerId}" not found for inspection shot "${spec.label}"`);
            }
            const targetBox = boundingBoxes.find((b) => b.layerId === targetLayer.id);
            if (!targetBox || (targetBox.width <= 0 && targetBox.height <= 0)) {
              throw new Error(
                `Layer "${spec.layerId}" is hidden or has no measurable geometry for shot "${spec.label}"`
              );
            }
            const pad = spec.paddingPx ?? 80;
            const rawW = Math.max(2, targetBox.width);
            const rawH = Math.max(2, targetBox.height);
            const x = Math.max(0, Math.floor(targetBox.x - pad));
            const y = Math.max(0, Math.floor(targetBox.y - pad));
            const right = Math.min(doc.artboard.width, Math.ceil(targetBox.x + rawW + pad));
            const bottom = Math.min(doc.artboard.height, Math.ceil(targetBox.y + rawH + pad));
            if (right <= x || bottom <= y) {
              throw new Error(
                `Layer "${spec.layerId}" lies outside artboard bounds (${doc.artboard.width}x${doc.artboard.height})`
              );
            }
            crop = {
              x,
              y,
              width: Math.max(2, right - x),
              height: Math.max(2, bottom - y),
            };
          } else if (spec.mode === 'rect') {
            if (!spec.rect) {
              throw new Error(`Shot #${i + 1} ("${spec.label}") with mode "rect" requires rect`);
            }
            const x = Math.max(0, Math.min(doc.artboard.width - 2, Math.floor(spec.rect.x)));
            const y = Math.max(0, Math.min(doc.artboard.height - 2, Math.floor(spec.rect.y)));
            const right = Math.min(doc.artboard.width, Math.ceil(spec.rect.x + spec.rect.width));
            const bottom = Math.min(doc.artboard.height, Math.ceil(spec.rect.y + spec.rect.height));
            if (right <= x || bottom <= y) {
              throw new Error(`Rect for inspection shot "${spec.label}" does not intersect the artboard`);
            }
            crop = {
              x,
              y,
              width: Math.max(2, right - x),
              height: Math.max(2, bottom - y),
            };
          }

          const effectiveIsolateIds =
            spec.isolateLayerIds && spec.isolateLayerIds.length > 0
              ? spec.isolateLayerIds
              : spec.isolate && spec.layerId
                ? [spec.layerId]
                : undefined;

          // If full/layer mode with isolateLayerIds and no crop yet, auto-crop to combined isolated layers when mode === 'layer'
          const region: SnapshotCropRegion = crop ?? {
            x: 0,
            y: 0,
            width: doc.artboard.width,
            height: doc.artboard.height,
          };

          const suffix =
            spec.mode === 'layer' && spec.layerId
              ? ` (${spec.layerId})`
              : spec.mode === 'rect'
                ? ` (${region.x},${region.y} ${region.width}×${region.height})`
                : ' (full)';
          const isolatedTag = effectiveIsolateIds ? ' [ISOLATED]' : '';
          const bannerText = `${numStr} — ${spec.label}${suffix}${isolatedTag}`;

          const isolateBackdropOpts: Pick<SnapshotRenderOptions, 'backdropMode' | 'backdropColor'> =
            spec.isolateBackground?.trim().toLowerCase() === 'checkerboard'
              ? { backdropMode: 'checkerboard' }
              : spec.isolateBackground && /^#[0-9a-fA-F]{6}$/.test(spec.isolateBackground.trim())
                ? { backdropMode: 'solid', backdropColor: spec.isolateBackground.trim().toUpperCase() }
                : { backdropMode: 'solid', backdropColor: '#F1F5F9' };

          const shotShowRulers = spec.showRulers ?? cmd.showRulers ?? false;
          const shotShowBboxLabels = spec.showBboxLabels ?? cmd.showBboxLabels ?? false;

          const dataUrl = await this.deps.scene.captureSnapshotBase64(doc, crop, {
            format: 'jpeg',
            quality: 0.92,
            maxDim: spec.mode === 'full' ? 1600 : 1400,
            headerBannerText: bannerText,
            drawCoordinateRuler: shotShowRulers,
            showBboxLabels: shotShowBboxLabels,
            ...(shotShowBboxLabels ? { overlayBoundingBoxes: boundingBoxes } : {}),
            ...(effectiveIsolateIds
              ? {
                  isolateLayerIds: effectiveIsolateIds,
                  ...isolateBackdropOpts,
                }
              : {}),
          });

          renderedShots.push({
            index: i + 1,
            label: spec.label,
            mode: spec.mode,
            ...(spec.layerId ? { layerId: spec.layerId } : {}),
            ...(effectiveIsolateIds ? { isolateLayerIds: effectiveIsolateIds } : {}),
            bannerText,
            region,
            dataUrl,
          });
        }

        return {
          count: renderedShots.length,
          shots: renderedShots,
        };
      }
    }
  }
}

export const COMMAND_PLAYGROUND_EXAMPLES: Record<string, StudioCommand> = {
  inspect_scene: { type: 'inspect_scene' },
  clear_canvas: {
    type: 'clear_canvas',
    preset: '16:9-4k',
    backgroundColor: '#0D1220',
  },
  upsert_layer: {
    type: 'upsert_layer',
    id: 'Hero_Emblem_Core',
    name: 'Geometric Emblem',
    innerSvg: `<polygon points="1093,560 1280,667 1280,880 1093,987 907,880 907,667" fill="#10B981" stroke="#F8FAFC" stroke-width="14" /><circle cx="1093" cy="773" r="75" fill="#0D1220" />`,
  },
  get_layer_svg: {
    type: 'get_layer_svg',
    layerId: 'Focal_Core',
  },
  align_layers: {
    type: 'align_layers',
    layerIds: ['Focal_Core', 'Satellite_Nodes'],
    alignment: 'centerX',
  },
  update_layer_transform: {
    type: 'update_layer_transform',
    layerId: 'Focal_Core',
    transform: { x: 120, y: -60, scaleX: 1.15, scaleY: 1.15, rotation: 15 },
  },
  group_layers: {
    type: 'group_layers',
    layerIds: ['Focal_Core', 'Satellite_Nodes'],
    groupId: 'Orbital_Assembly',
    groupName: 'Orbital Assembly',
  },
  duplicate_layer: {
    type: 'duplicate_layer',
    layerId: 'Focal_Core',
    newId: 'Focal_Core_Alt',
    newName: 'Focal Core Alt',
    offsetX: 280,
    offsetY: 0,
  },
  flatten_for_illustrator: {
    type: 'flatten_for_illustrator',
    removeFilters: true,
  },
};
