import { z } from 'zod';
import {
  computeSpatialDiagnostics,
  flattenSvgForIllustrator,
  runStockAudit,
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
  prepareExportSvg,
  recolorLayerSvg,
  renameLayerSvg,
  reorderLayersSvg,
  resizeArtboardSvg,
  setLayerVisibilitySvg,
  ungroupLayerSvg,
  updateLayerTransformSvg,
  updateShapeParamsSvg,
  upsertLayerSvg,
} from '../document/svgEngine';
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
  LayerBoundingBox,
  LibraryAsset,
  OnlineAssetResult,
  SceneInspectionLayer,
  SceneInspectionReport,
  SnapshotCropRegion,
  StudioDocument,
  StudioMode,
} from '../types';

const ArtboardPresetSchema = z.enum([
  '16:9-4k',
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

export const StudioCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('set_artboard'),
    preset: ArtboardPresetSchema.optional(),
    width: z.number().int().min(100).max(8000).optional(),
    height: z.number().int().min(100).max(8000).optional(),
    backgroundMode: BackgroundModeSchema.optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
  z.object({
    type: z.literal('set_document_svg'),
    svg: z.string().min(10),
    name: z.string().min(1).max(120).optional(),
  }),
  z.object({
    type: z.literal('clear_canvas'),
    preset: ArtboardPresetSchema.optional(),
    width: z.number().int().min(100).max(8000).optional(),
    height: z.number().int().min(100).max(8000).optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    name: z.string().min(1).max(120).optional(),
  }),
  z.object({
    type: z.literal('upsert_layer'),
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(80).optional(),
    parentId: z.string().min(1).max(80).optional(),
    innerSvg: z.string(),
    defsSvg: z.string().optional(),
    transform: LayerTransformPartialSchema.optional(),
    insertIndex: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal('get_layer_svg'),
    layerId: z.string().min(1),
  }),
  z.object({
    type: z.literal('update_layer_transform'),
    layerId: z.string().min(1),
    transform: LayerTransformPartialSchema,
  }),
  z.object({
    type: z.literal('batch_update_transforms'),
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
    layerId: z.string().min(1),
    action: z.enum(['front', 'forward', 'backward', 'back']),
  }),
  z.object({
    type: z.literal('update_shape_params'),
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
    layerId: z.string().min(1),
    fromColor: z.string().min(3),
    toColor: z.string().min(3),
  }),
  z.object({
    type: z.literal('reorder_layers'),
    orderedLayerIds: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    type: z.literal('move_layer_in_tree'),
    sourceLayerId: z.string().min(1),
    targetLayerId: z.string().min(1),
    position: z.enum(['before', 'after', 'inside']),
  }),
  z.object({
    type: z.literal('group_layers'),
    layerIds: z.array(z.string().min(1)).min(1),
    groupId: z.string().min(1).max(80).optional(),
    groupName: z.string().min(1).max(80).optional(),
    parentId: z.string().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal('ungroup_layer'),
    groupId: z.string().min(1),
  }),
  z.object({
    type: z.literal('toggle_layer_visibility'),
    layerId: z.string().min(1),
    visible: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('set_layer_visibility'),
    layerId: z.string().min(1),
    visible: z.boolean().optional(),
    locked: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('rename_layer'),
    layerId: z.string().min(1),
    newName: z.string().min(1).max(80),
  }),
  z.object({
    type: z.literal('duplicate_layer'),
    layerId: z.string().min(1),
    newId: z.string().min(1).max(80).optional(),
    newName: z.string().min(1).max(80).optional(),
    offsetX: z.number().optional(),
    offsetY: z.number().optional(),
    parentId: z.string().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal('delete_layer'),
    layerId: z.string().min(1),
  }),
  z.object({
    type: z.literal('search_online_assets'),
    query: z.string().min(1).max(80),
    limit: z.number().int().min(1).max(60).optional(),
  }),
  z.object({
    type: z.literal('download_online_asset'),
    prefix: z.string().min(1),
    name: z.string().min(1),
    source: z.enum(['user', 'ai', 'gallery']).optional(),
    insertIntoCanvas: z.boolean().optional(),
    color: z.string().optional(),
  }),
  z.object({
    type: z.literal('insert_library_asset'),
    assetId: z.string().min(1),
    x: z.number().optional(),
    y: z.number().optional(),
    scale: z.number().min(0.1).max(5).optional(),
    targetSize: z.number().min(10).max(4000).optional(),
    color: z.string().optional(),
  }),
  z.object({
    type: z.literal('set_layer_motion'),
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
    region: z
      .object({
        layerId: z.string().min(1).optional(),
        padding: z.number().min(0).max(1000).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('run_stock_audit'),
  }),
  z.object({
    type: z.literal('flatten_for_illustrator'),
    canvasBgHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    removeFilters: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('export_clean_svg'),
    backgroundMode: BackgroundModeSchema.optional(),
    flattenOpacity: z.boolean().optional(),
    includeHiddenLayers: z.boolean().optional(),
  }),
]);

export type StudioCommand = z.infer<typeof StudioCommandSchema>;

export interface CommandBusStoragePort {
  listAssets: () => Promise<LibraryAsset[]>;
  saveAsset: (asset: LibraryAsset) => Promise<void>;
}

export interface CommandBusGalleryPort {
  search: (query: string, limit?: number) => Promise<OnlineAssetResult[]>;
  downloadSvg: (
    prefix: string,
    name: string
  ) => Promise<{ svg: string; title: string; tags: string[] }>;
}

export interface CommandBusScenePort {
  measureBoundingBoxes: () => LayerBoundingBox[];
  captureSnapshotBase64: (doc: StudioDocument, crop?: SnapshotCropRegion) => Promise<string>;
}

export interface StudioCommandBusDeps {
  getDocument: () => StudioDocument;
  getMode?: () => StudioMode;
  commitDocument: (next: StudioDocument, recordHistory: boolean) => void;
  setSelectedLayerIds: (layerIds: string[]) => void;
  refreshLibrary: () => Promise<void>;
  setAuditReport: (report: AuditReport) => void;
  storage: CommandBusStoragePort;
  gallery: CommandBusGalleryPort;
  scene: CommandBusScenePort;
}

export class StudioCommandBus {
  private deps: StudioCommandBusDeps;

  constructor(deps: StudioCommandBusDeps) {
    this.deps = deps;
  }

  async execute(rawCommand: unknown): Promise<CommandExecutionResult> {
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
      const data = await this.dispatchValidated(cmd);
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

  private dispatchAudit(doc: StudioDocument): AuditReport {
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    const boxes = this.deps.scene.measureBoundingBoxes();
    const spatial = computeSpatialDiagnostics(layers, boxes, doc.artboard);
    const report = runStockAudit(doc.svgString, doc.artboard, boxes, spatial);
    this.deps.setAuditReport(report);
    return report;
  }

  private async dispatchValidated(cmd: StudioCommand): Promise<unknown> {
    const doc = this.deps.getDocument();

    switch (cmd.type) {
      case 'set_artboard': {
        const presetId: ArtboardPresetId = cmd.preset ?? doc.artboard.preset;
        const presetObj = ARTBOARD_PRESETS[presetId];
        const width = cmd.width ?? (cmd.preset ? presetObj.width : doc.artboard.width);
        const height = cmd.height ?? (cmd.preset ? presetObj.height : doc.artboard.height);
        const backgroundMode: ArtboardBackgroundMode =
          cmd.backgroundMode ?? doc.artboard.backgroundMode;
        const backgroundColor = cmd.backgroundColor ?? doc.artboard.backgroundColor;

        let nextSvg = resizeArtboardSvg(doc.svgString, width, height);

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

        const nextDoc: StudioDocument = {
          ...doc,
          artboard: {
            preset: presetId,
            width,
            height,
            backgroundMode,
            backgroundColor,
          },
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        this.dispatchAudit(nextDoc);
        return { artboard: nextDoc.artboard };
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
        this.deps.commitDocument(nextDoc, true);
        const audit = this.dispatchAudit(nextDoc);
        const layers = extractLayers(nextDoc.svgString, nextDoc.motions, nextDoc.lockedLayers);
        return { layerCount: layers.length, layers: layers.map((l) => l.id), audit };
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([]);
        this.dispatchAudit(nextDoc);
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
        });
        const nextDoc: StudioDocument = {
          ...doc,
          svgString,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([layerId]);
        const audit = this.dispatchAudit(nextDoc);
        return { layerId, parentId, auditStatus: audit.status };
      }

      case 'get_layer_svg': {
        const details = getLayerSvgDetails(doc.svgString, cmd.layerId);
        if (!details) {
          throw new Error(`Layer "${cmd.layerId}" not found`);
        }
        const boxes = this.deps.scene.measureBoundingBoxes();
        const boundingBox = boxes.find((b) => b.layerId === details.id);
        return {
          ...details,
          ...(boundingBox ? { boundingBox } : {}),
        };
      }

      case 'update_layer_transform': {
        const nextSvg = updateLayerTransformSvg(doc.svgString, cmd.layerId, cmd.transform);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        this.dispatchAudit(nextDoc);
        return { layerId: cmd.layerId, transform: cmd.transform };
      }

      case 'batch_update_transforms': {
        const nextSvg = batchUpdateTransformsSvg(doc.svgString, cmd.updates);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        this.dispatchAudit(nextDoc);
        return { count: cmd.updates.length };
      }

      case 'align_layers': {
        const allLayers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boxes = this.deps.scene.measureBoundingBoxes();
        const boxById = new Map(boxes.map((b) => [b.layerId, b]));
        const uniqueIds = Array.from(new Set(cmd.layerIds));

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
              const dx = firstCx + step * i - curCx;
              if (Math.abs(dx) > 0.1) {
                updates.push({
                  layerId: item.layer.id,
                  transform: { x: Math.round((item.layer.transform.x + dx) * 10) / 10 },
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
              const dy = firstCy + step * i - curCy;
              if (Math.abs(dy) > 0.1) {
                updates.push({
                  layerId: item.layer.id,
                  transform: { y: Math.round((item.layer.transform.y + dy) * 10) / 10 },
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
            let dx = 0;
            let dy = 0;
            if (cmd.alignment === 'left') dx = refMinX - box.x;
            else if (cmd.alignment === 'centerX') dx = refCx - (box.x + box.width / 2);
            else if (cmd.alignment === 'right') dx = refMaxX - (box.x + box.width);
            else if (cmd.alignment === 'top') dy = refMinY - box.y;
            else if (cmd.alignment === 'centerY') dy = refCy - (box.y + box.height / 2);
            else if (cmd.alignment === 'bottom') dy = refMaxY - (box.y + box.height);

            if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
              updates.push({
                layerId: layer.id,
                transform: {
                  x: Math.round((layer.transform.x + dx) * 10) / 10,
                  y: Math.round((layer.transform.y + dy) * 10) / 10,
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
          this.deps.commitDocument(nextDoc, true);
          this.dispatchAudit(nextDoc);
        }

        return { alignment: cmd.alignment, updatedCount: updates.length, layerIds: uniqueIds };
      }

      case 'flip_layer': {
        const nextSvg = flipLayerSvg(doc.svgString, cmd.layerId, cmd.axis, cmd.visualCenter);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        return { layerId: cmd.layerId, axis: cmd.axis };
      }

      case 'arrange_layer': {
        const nextSvg = arrangeLayerSvg(doc.svgString, cmd.layerId, cmd.action);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        return { layerId: cmd.layerId, action: cmd.action };
      }

      case 'update_shape_params': {
        const nextSvg = updateShapeParamsSvg(doc.svgString, cmd.layerId, cmd.params);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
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
        this.deps.commitDocument(nextDoc, true);
        this.dispatchAudit(nextDoc);
        return { layerId: cmd.layerId, fromColor: cmd.fromColor, toColor: cmd.toColor };
      }

      case 'reorder_layers': {
        const nextSvg = reorderLayersSvg(doc.svgString, cmd.orderedLayerIds);
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        return { orderedLayerIds: cmd.orderedLayerIds };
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
        this.deps.commitDocument(nextDoc, true);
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([groupId]);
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds(childIds);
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
        this.deps.commitDocument(nextDoc, true);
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
        this.deps.commitDocument(nextDoc, true);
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([newLayerId]);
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([duplicatedLayerId]);
        return { duplicatedLayerId };
      }

      case 'delete_layer': {
        const nextSvg = deleteLayerSvg(doc.svgString, cmd.layerId);
        const nextMotions = { ...doc.motions };
        delete nextMotions[cmd.layerId];
        const nextLocked = { ...doc.lockedLayers };
        delete nextLocked[cmd.layerId];
        const nextDoc: StudioDocument = {
          ...doc,
          svgString: nextSvg,
          motions: nextMotions,
          lockedLayers: nextLocked,
          updatedAt: Date.now(),
        };
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([]);
        this.dispatchAudit(nextDoc);
        return { deletedLayerId: cmd.layerId };
      }

      case 'search_online_assets': {
        const results = await this.deps.gallery.search(cmd.query, cmd.limit ?? 24);
        return { query: cmd.query, count: results.length, results };
      }

      case 'download_online_asset': {
        const sourceRef = `${cmd.prefix}:${cmd.name}`;
        const existingAssets = await this.deps.storage.listAssets();
        let asset = existingAssets.find((a) => a.sourceRef === sourceRef);

        if (!asset) {
          const downloaded = await this.deps.gallery.downloadSvg(cmd.prefix, cmd.name);
          asset = {
            id: `asset_${cmd.prefix}_${cmd.name}_${Date.now().toString(36)}`,
            name: downloaded.title,
            svg: downloaded.svg,
            width: 256,
            height: 256,
            source: cmd.source ?? 'gallery',
            sourceRef,
            tags: downloaded.tags,
            createdAt: Date.now(),
          };
          await this.deps.storage.saveAsset(asset);
          await this.deps.refreshLibrary();
        }

        let insertedLayerId: string | undefined;
        if (cmd.insertIntoCanvas !== false) {
          const contrastingColor =
            cmd.color || getContrastingVectorColor(doc.artboard.backgroundColor);
          const inserted = insertAssetAsLayer(
            doc.svgString,
            { name: asset.name, svg: asset.svg, defaultColor: contrastingColor },
            doc.artboard
          );
          const nextDoc: StudioDocument = {
            ...doc,
            svgString: inserted.svgString,
            updatedAt: Date.now(),
          };
          this.deps.commitDocument(nextDoc, true);
          this.deps.setSelectedLayerIds([inserted.layerId]);
          this.dispatchAudit(nextDoc);
          insertedLayerId = inserted.layerId;
        }

        return { assetId: asset.id, name: asset.name, insertedLayerId, cached: true };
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
        this.deps.commitDocument(nextDoc, true);
        this.deps.setSelectedLayerIds([inserted.layerId]);
        this.dispatchAudit(nextDoc);
        return { layerId: inserted.layerId, assetId: found.id };
      }

      case 'set_layer_motion': {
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
        this.deps.commitDocument(nextDoc, true);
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
        this.deps.commitDocument(nextDoc, true);
        this.dispatchAudit(nextDoc);
        return { layerId, generatorId: cmd.generatorId };
      }

      case 'run_stock_audit': {
        const report = this.dispatchAudit(doc);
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
        this.deps.commitDocument(nextDoc, true);
        const audit = this.dispatchAudit(nextDoc);
        return {
          flattenedCount: result.flattenedCount,
          removedFiltersCount: result.removedFiltersCount,
          audit,
        };
      }

      case 'export_clean_svg': {
        const svg = prepareExportSvg(doc.svgString, {
          backgroundMode: cmd.backgroundMode ?? doc.artboard.backgroundMode,
          backgroundColor: doc.artboard.backgroundColor,
          flattenOpacity: cmd.flattenOpacity ?? true,
          includeHiddenLayers: cmd.includeHiddenLayers ?? false,
        });
        return {
          name: doc.name,
          artboard: doc.artboard,
          svg,
        };
      }

      case 'inspect_scene': {
        const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
        const boundingBoxes = this.deps.scene.measureBoundingBoxes();
        const spatialDiagnostics = computeSpatialDiagnostics(layers, boundingBoxes, doc.artboard);
        const audit = runStockAudit(doc.svgString, doc.artboard, boundingBoxes, spatialDiagnostics);
        this.deps.setAuditReport(audit);

        // Resolve optional zoomed-in region crop
        let crop: SnapshotCropRegion | undefined;
        if (cmd.region?.layerId) {
          const targetBox = boundingBoxes.find((b) => b.layerId === cmd.region?.layerId);
          if (targetBox && targetBox.width > 0 && targetBox.height > 0) {
            const pad = cmd.region.padding ?? 80;
            const x = Math.max(0, Math.floor(targetBox.x - pad));
            const y = Math.max(0, Math.floor(targetBox.y - pad));
            const right = Math.min(doc.artboard.width, Math.ceil(targetBox.x + targetBox.width + pad));
            const bottom = Math.min(doc.artboard.height, Math.ceil(targetBox.y + targetBox.height + pad));
            crop = {
              x,
              y,
              width: Math.max(1, right - x),
              height: Math.max(1, bottom - y),
            };
          }
        } else if (
          cmd.region?.x !== undefined &&
          cmd.region?.y !== undefined &&
          cmd.region?.width !== undefined &&
          cmd.region?.height !== undefined
        ) {
          crop = {
            x: cmd.region.x,
            y: cmd.region.y,
            width: cmd.region.width,
            height: cmd.region.height,
          };
        }

        const snapshotBase64 = await this.deps.scene.captureSnapshotBase64(doc, crop);
        const isVectorMode = (this.deps.getMode?.() ?? 'vector') === 'vector';

        // Strict Vector Studio isolation: strip `motion` metadata completely when in Vector mode
        const sanitizedLayers: SceneInspectionLayer[] = layers.map(
          ({ thumbnailMarkup: _omitThumb, motion, ...rest }) =>
            isVectorMode
              ? { ...rest, thumbnailMarkup: '' }
              : { ...rest, motion, thumbnailMarkup: '' }
        );

        const report: SceneInspectionReport = {
          documentId: doc.id,
          documentName: doc.name,
          artboard: doc.artboard,
          layerCount: layers.length,
          layers: sanitizedLayers,
          boundingBoxes,
          spatialDiagnostics,
          audit,
          snapshotBase64,
          timestamp: Date.now(),
        };
        return report;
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
    innerSvg: `<polygon points="820,420 960,500 960,660 820,740 680,660 680,500" fill="#10B981" stroke="#F8FAFC" stroke-width="10" /><circle cx="820" cy="580" r="56" fill="#0D1220" />`,
  },
  get_layer_svg: {
    type: 'get_layer_svg',
    layerId: 'Layer_Focal_Core',
  },
  align_layers: {
    type: 'align_layers',
    layerIds: ['Layer_Focal_Core', 'Layer_Satellite_Nodes'],
    alignment: 'centerX',
  },
  update_layer_transform: {
    type: 'update_layer_transform',
    layerId: 'Layer_Focal_Core',
    transform: { x: 120, y: -60, scaleX: 1.15, scaleY: 1.15, rotation: 15 },
  },
  group_layers: {
    type: 'group_layers',
    layerIds: ['Layer_Focal_Core', 'Layer_Satellite_Nodes'],
    groupId: 'Group_Orbital_Assembly',
    groupName: 'Orbital Assembly',
  },
  duplicate_layer: {
    type: 'duplicate_layer',
    layerId: 'Layer_Focal_Core',
    newId: 'Layer_Focal_Core_Alt',
    newName: 'Focal Core Alt',
    offsetX: 280,
    offsetY: 0,
  },
  flatten_for_illustrator: {
    type: 'flatten_for_illustrator',
    removeFilters: true,
  },
};
