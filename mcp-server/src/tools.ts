import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StudioWebSocketBridge } from './bridge.js';
import {
  clipSvgLayerToArtboard,
  clipSvgMarkupToBoundarySvg,
  extractPrimarySvgStyle,
  GeometryPathInput,
  GeometryStyleOptions,
  GeometryTransformOffset,
  runBooleanPaths,
  runCheckPathContact,
  runExpandStroke,
  runMirrorAndArray,
  runProjectShadow,
  runRoundAndOffset,
  runSamplePathPoints,
} from './geometryEngine.js';
import {
  computeLayerAnchors,
  computePlaneMount,
  createPerspectiveBox,
} from './perspectiveMath.js';
import {
  runExtrudePath,
  runProjectToQuad,
  runRevolveProfile,
  runSplinePath,
} from './formEngine.js';
import {
  runBlendPaths,
  runCreate2PtPerspectiveBox,
  runCreateWaterReflection,
  runWrapToCylinder,
} from './vectorToolsEngine.js';
import { runCarveShadedRegion } from './shadingAndLightingEngine.js';
import { ColorCompositingError, ShadowEffectSpec } from './colorCompositingEngine.js';
import { bakeReceiversAtomically, samplePathDToPolygon } from './lightingEngine.js';
import { runGenerateSurfaceDetail } from './detailGeneratorsEngine.js';
import {
  getInspectionShotsDir,
  noteSvgMcpToolEnd,
  noteSvgMcpToolStart,
  saveInspectionShotsToDisk,
  saveTabOverviewShotsToDisk,
} from './inspectionManager.js';
import {
  analyzeLayoutPrecisionInNode,
  analyzeProjectSvgInNode,
  bakeLayersOpaqueInSvg,
} from './nodeAuditEngine.js';
import { computeFitOrAlignToTarget } from './layoutAlignEngine.js';
import { resolveRepoRoot } from './repoRoot.js';

import { STUDIO_MCP_INSTRUCTIONS } from './instructions.js';
import {
  classifyErrorKind,
  getDiagnosticContext,
  isDiagnosticsEnabled,
  runWithDiagnosticContext,
  summarizeMcpContent,
  updateDiagnosticContext,
} from '../../shared/mcpDiagnostics.mjs';

export { STUDIO_MCP_INSTRUCTIONS };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

const INLINE_CONTAINMENT_DEFECT_TYPES = new Set([
  'CONTAINMENT_OVERFLOW',
  'ROUNDED_CORNER_BLEED',
  'FLUSH_EDGE_UNDERFLOW',
]);

/**
 * Advisory-only, concise containment/overhang scanner (capped at maxWarnings, default 5)
 * used inline by `upsert_layer` and `batch_upsert_layers` to flag interior shapes poking outside
 * curved/rounded/stroked host containers immediately without blocking authoring.
 */
export function collectConciseContainmentWarnings(params: {
  svgString: string;
  width?: number;
  height?: number;
  touchedLayerIds?: string[];
  maxWarnings?: number;
}): string[] {
  const maxWarnings = Math.max(1, Math.min(5, params.maxWarnings ?? 5));
  const report = analyzeLayoutPrecisionInNode({
    svgString: params.svgString,
    width: params.width,
    height: params.height,
    options: {
      checks: ['containment', 'flush'],
      maxDefects: 20,
    },
  });
  if (!report.defects || report.defects.length === 0) return [];

  const touched = new Set(
    (params.touchedLayerIds ?? [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  );
  const matchesTouched = (layerId: string, relatedLayerId?: string): boolean => {
    if (touched.size === 0) return true;
    if (touched.has(layerId)) return true;
    if (relatedLayerId && touched.has(relatedLayerId)) return true;
    for (const id of touched) {
      if (layerId.startsWith(`${id}/`) || layerId.startsWith(`${id}#`)) return true;
      if (relatedLayerId && (relatedLayerId.startsWith(`${id}/`) || relatedLayerId.startsWith(`${id}#`))) {
        return true;
      }
    }
    return false;
  };

  const warnings: string[] = [];
  for (const d of report.defects) {
    if (!INLINE_CONTAINMENT_DEFECT_TYPES.has(d.type)) continue;
    if (!matchesTouched(d.layerId, d.relatedLayerId)) continue;
    const rel = d.relatedLayerId ? ` vs ${d.relatedLayerId}` : '';
    const metric =
      typeof d.deltas?.overflowPx === 'number'
        ? ` (+${Math.round(d.deltas.overflowPx)}px)`
        : typeof d.deltas?.gapPx === 'number'
          ? ` (${Math.round(d.deltas.gapPx)}px gap)`
          : '';
    const fixHint =
      d.type === 'FLUSH_EDGE_UNDERFLOW'
        ? 'Use fit_or_align_to_target(flush* + clipToTarget:true).'
        : 'Trim with carve_shaded_region, boolean_path(intersect), or fit_or_align_to_target(clipToTarget:true).';
    warnings.push(`[${d.type}] ${d.layerId}${rel}${metric}: ${fixHint}`);
    if (warnings.length >= maxWarnings) break;
  }
  return warnings;
}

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

const ArtboardPresetSchema = z.enum([
  '16:9-4k',
  '3:2-stock',
  '4:3-4k',
  '1:1-3k',
  '9:16-4k',
]);

const LightingMoodSchema = z.union([
  z.enum(['golden-hour', 'cool-daylight', 'overcast', 'studio-warm', 'moonlight']),
  z.object({
    keyLightHex: z.string().describe('Primary key-light tint #RRGGBB (e.g., #FFD27D for warm sun).'),
    ambientShadowHex: z.string().describe('Cool/ambient shadow tint #RRGGBB (e.g., #2C3E7A).'),
    bounceHex: z.string().optional().describe('Optional reflected bounce-light tint #RRGGBB on the shadow rim.'),
    intensity: z.number().min(0.15).max(1.0).optional().describe('Temperature-shift strength 0.15..1.0 (default 0.65).'),
  }),
]);

const OptionalTabIdField = {
  tabId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional target document tab ID (defaults to the MCP server tracked target tab, isolated from UI tab browsing).'),
};

const UpsertLayerShape = {
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(80).optional(),
  parentId: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe('Optional existing parent group ID to nest this layer inside (true Illustrator sub-layer).'),
  role: z
    .enum(['backdrop', 'lighting', 'foreground'])
    .optional()
    .describe('Optional semantic layer role for overlap/contrast audits (backdrop, lighting, or foreground).'),
  innerSvg: z.string(),
  defsSvg: z.string().optional(),
  transform: LayerTransformPartialSchema.optional(),
  insertIndex: z.number().int().min(0).optional(),
  stripWrapperOpacityAndBlend: z
    .boolean()
    .optional()
    .describe('Optional: when true, removes any leftover opacity, fill-opacity, stroke-opacity, or mix-blend-mode attributes/styles on the existing outer `<g>` wrapper.'),
};

function ensureKitDir(): void {
  fs.mkdirSync(KIT_DIR, { recursive: true });
}

function sanitizeKitId(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'kit_item';
}

function parseKitSvg(svgMarkup: string, uniquePrefix: string): { innerSvg: string; defsSvg?: string } {
  const trimmed = svgMarkup.trim();
  const rootMatch = trimmed.match(/^<svg\b([^>]*)>([\s\S]*)<\/svg>$/i);
  const rootAttrs = rootMatch ? rootMatch[1] : '';
  let body = rootMatch ? rootMatch[2].trim() : trimmed;

  // Hoist <defs> blocks cleanly
  const defsChunks: string[] = [];
  body = body.replace(/<defs\b[^>]*>([\s\S]*?)<\/defs>/gi, (_full, inner: string) => {
    if (inner.trim()) defsChunks.push(inner.trim());
    return '';
  });

  // Namespace internal IDs in defs + body to prevent duplicate-ID collisions across multiple inserts
  const idMatches = new Set<string>();
  const scanRegex = /\bid\s*=\s*["']([^"']+)["']/gi;
  for (const source of [...defsChunks, body]) {
    let m: RegExpExecArray | null;
    while ((m = scanRegex.exec(source)) !== null) {
      idMatches.add(m[1]);
    }
  }

  let defsSvg = defsChunks.length > 0 ? defsChunks.join('\n') : undefined;
  if (idMatches.size > 0) {
    const rewriteIds = (chunk: string): string => {
      let out = chunk;
      for (const oldId of idMatches) {
        const nextId = `${uniquePrefix}_${oldId}`;
        out = out
          .replace(new RegExp(`\\bid\\s*=\\s*["']${oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'g'), `id="${nextId}"`)
          .replace(new RegExp(`url\\(#${oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`, 'g'), `url(#${nextId})`)
          .replace(new RegExp(`(xlink:href|href)\\s*=\\s*["']#${oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'g'), `$1="#${nextId}"`);
      }
      return out;
    };
    body = rewriteIds(body);
    if (defsSvg) defsSvg = rewriteIds(defsSvg);
  }

  // Normalize custom viewBox origin (vx, vy) if non-zero
  const vbMatch = rootAttrs.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (vbMatch) {
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      const [vx, vy] = parts;
      if (vx !== 0 || vy !== 0) {
        body = `<g transform="translate(${-vx} ${-vy})">\n${body}\n</g>`;
      }
    }
  }

  return { innerSvg: body.trim(), defsSvg };
}

function formatToolResult(res: { ok: boolean; error?: string; data?: unknown }) {
  if (!res.ok) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: res.error || 'Command failed' }],
    };
  }
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(res.data ?? { ok: true }, null, 2) }],
  };
}

/**
 * Strip any motion metadata from scene inspection payloads so the AI stays strictly in Vector/Illustrator mode.
 */
function stripMotionFromSceneData(data: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(data.layers)) return data;
  return {
    ...data,
    layers: data.layers.map((layer) => {
      if (layer && typeof layer === 'object') {
        const { motion: _omitMotion, ...rest } = layer as Record<string, unknown>;
        return rest;
      }
      return layer;
    }),
  };
}

/**
 * Transport-agnostic Vector/Illustrator MCP tool registration.
 * Can be mounted on stdio (Antigravity) or Streamable HTTP (Gemini Web / Remote MCP) without changes.
 */
export function registerStudioTools(server: McpServer, bridge: StudioWebSocketBridge): void {
  // Unknown and delegated operations may mutate state. Leave their hints unspecified.
  const queries = new Set(['list_document_tabs', 'list_image_tabs', 'list_video_tabs',
    'list_image_catalog', 'list_video_catalog', 'get_hub_status', 'get_tool_schema']);
  const annotationsFor = (name: string) => queries.has(name)
    ? { readOnlyHint: true, openWorldHint: false }
    : { readOnlyHint: false };

  const originalTool = server.tool.bind(server);
  const studioServer = {
    tool<Args extends z.ZodRawShape>(
      name: string,
      description: string,
      paramsSchema: Args,
      cb: (args: z.infer<z.ZodObject<Args>>, extra: unknown) => Promise<{
        isError?: boolean;
        content: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; data: string; mimeType: string }
        >;
      }>
    ) {
      return originalTool(
        name,
        description,
        paramsSchema,
        annotationsFor(name),
        (async (args: z.infer<z.ZodObject<Args>>, extra: unknown) => {
          noteSvgMcpToolStart();
          const diagEnabled = isDiagnosticsEnabled();
          if (diagEnabled) {
            const rawArgs = args as Record<string, unknown> | undefined;
            updateDiagnosticContext({
              toolName: name,
              ...(Array.isArray(rawArgs?.layers) ? { batchSize: rawArgs.layers.length } : {}),
            });
          }
          try {
            const result = await cb(args, extra);
            if (diagEnabled && result) {
              const firstErrText = result.isError
                ? result.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text
                : undefined;
              updateDiagnosticContext({
                isError: Boolean(result.isError),
                contentSummary: summarizeMcpContent(result.content),
                ...(firstErrText ? { error: firstErrText, errorKind: classifyErrorKind(firstErrText, 'tool_error') } : {}),
              });
            }
            return result;
          } catch (err) {
            if (diagEnabled) {
              const msg = err instanceof Error ? err.message : String(err);
              updateDiagnosticContext({
                isError: true,
                error: msg,
                errorKind: classifyErrorKind(msg, 'tool_error'),
              });
            }
            throw err;
          } finally {
            noteSvgMcpToolEnd();
          }
        }) as never
      );
    },
  };

  const getBridgeMcpTabId = (): string | null =>
    typeof bridge.getMcpActiveTabId === 'function' ? bridge.getMcpActiveTabId() : null;

  const setBridgeMcpTabId = (tabId: string | null): void => {
    if (typeof bridge.setMcpActiveTabId === 'function') {
      bridge.setMcpActiveTabId(tabId);
    }
  };

  const cacheBridgeTabName = (tabId: string | undefined, tabName: string | undefined): void => {
    if (tabId && tabName && typeof bridge.cacheTabName === 'function') {
      bridge.cacheTabName(tabId, tabName);
    }
  };

  const getCachedBridgeTabName = (tabId: string | undefined): string | undefined =>
    tabId && typeof bridge.getCachedTabName === 'function'
      ? bridge.getCachedTabName(tabId)
      : undefined;

  const emitBridgeTabActivity = (
    tabId: string | undefined,
    action: string,
    tabName?: string
  ): void => {
    if (!tabId) return;
    if (typeof bridge.emitAiTabActivity === 'function') {
      bridge.emitAiTabActivity({
        tabId,
        tabName: tabName ?? getCachedBridgeTabName(tabId),
        action,
      });
    }
  };

  const READ_ONLY_TAB_COMMANDS = new Set([
    'get_layer_svg',
    'batch_get_layers',
    'inspect_scene',
    'run_stock_audit',
    'audit_seams',
    'export_clean_svg',
    'capture_inspection_shots',
    'list_document_tabs',
    'list_gallery_projects',
    'scan_gallery_issues',
    'inspect_gallery_project',
  ]);

  const runSerialized = <T>(tabId: string | undefined, fn: () => Promise<T>): Promise<T> =>
    typeof bridge.runSerializedForTab === 'function'
      ? bridge.runSerializedForTab(tabId, fn)
      : fn();

  const resolveTargetTabId = (explicitTabId?: string): string | undefined =>
    explicitTabId && explicitTabId.trim().length > 0
      ? explicitTabId.trim()
      : getBridgeMcpTabId() ?? undefined;

  const executeForTab = async <T = unknown>(
    command: Record<string, unknown>,
    explicitTabId?: string,
    timeoutMs?: number,
    options?: { suppressActivityEvent?: boolean }
  ) => {
    const targetTabId = resolveTargetTabId(explicitTabId);
    const res = await bridge.executeCommand<T>(
      targetTabId ? { ...command, tabId: targetTabId } : command,
      timeoutMs
    );
    const cmdType = String(command.type ?? 'unknown');
    if (
      res.ok &&
      !options?.suppressActivityEvent &&
      !READ_ONLY_TAB_COMMANDS.has(cmdType) &&
      targetTabId
    ) {
      emitBridgeTabActivity(targetTabId, cmdType);
    }
    return res;
  };

  // 0. Document Tabs (Safe Multi-Document Workflow)
  studioServer.tool(
    'list_document_tabs',
    'List all open Studio document tabs with their IDs, names, artboard dimensions, `layerCount`, `isEmpty` flag, UI active state, and `isMcpTarget` indicator.',
    {},
    async () => {
      const res = await bridge.executeCommand<{
        count: number;
        tabs: Array<
          Record<string, unknown> & {
            id?: string;
            tabId?: string;
            name?: string;
            layerCount?: number;
            isEmpty?: boolean;
            isActive?: boolean;
            active?: boolean;
          }
        >;
      }>({ type: 'list_document_tabs' });
      if (!res.ok || !res.data) return formatToolResult(res);
      const mcpTarget = getBridgeMcpTabId();
      return formatToolResult({
        ok: true,
        data: {
          ...res.data,
          mcpActiveTabId: mcpTarget,
          tabs: res.data.tabs.map((t) => {
            const resolvedId = t.id ?? t.tabId;
            if (resolvedId && typeof t.name === 'string') {
              cacheBridgeTabName(resolvedId, t.name);
            }
            const uiActive = Boolean(t.isActive ?? t.active);
            const layerCount = typeof t.layerCount === 'number' ? t.layerCount : 0;
            const isEmpty =
              typeof t.isEmpty === 'boolean' ? t.isEmpty : layerCount === 0;
            return {
              ...t,
              layerCount,
              isEmpty,
              isMcpTarget: mcpTarget !== null ? resolvedId === mcpTarget : uiActive,
            };
          }),
        },
      });
    }
  );

  studioServer.tool(
    'create_document_tab',
    'Create and target a brand-new blank document tab (recommended before starting a new illustration when the active tab already has artwork; for cleaning up multiple existing gallery files, use `batch_gallery_prep` -> `bake_layer_opaque` / `batch_patch_documents` -> `batch_finalize_tabs`). Updates `mcpActiveTabId` and emits `ai:tab_activity` (follows live only when Follow AI is ON; works silently in background when OFF). Defaults strictly to 16:9-4k (5334×3000, 16 MP universal stock-safe artboard). Set `isPattern: true` for seamless edge-bleeding pattern tiles so motifs may cross artboard edges without false out-of-bounds audit warnings and clip cleanly per-layer to `[0, 0, width, height]` on export. STRICT 100% OPAQUE EPS-10 & COMMERCIAL HYGIENE RULES: (1) Buyer-ready semantic hierarchy: organize top-level groups (`BG_Sky`, `BG_Environment`, `Hero_*`, `Prop_*`, `Midground_*`, `FG_*`), keeping each standalone asset + its cast shadow and sub-parts in ONE parent `<g>`, never leave generic names (`Group_2`, `Layer_1`), keep single-shape layers flat. (2) ZERO live transparency (`opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`), ZERO `mix-blend-mode` (`screen`, `multiply`, etc., and no `*_Screen`/`*_Multiply` IDs), ZERO `<clipPath>` / `clip-path`, ZERO `<filter>` / `<mask>`, ZERO `<use>` / `<symbol>` / `<pattern>` paint servers, ZERO live `<text>` / `<image>`, ZERO hidden/stray/zero-area/unpainted ghost shapes, and ALWAYS close filled `<path>` with `Z` (use `<polygon>` instead of filled open `<polyline>`). (3) Opaque EPS-10 Lighting & Shadow Craft Rules: [a] No Floating Glow Discs — bake light directly into the receiving surface\'s own `userSpaceOnUse` radialGradient (split multi-pane windows along mullions; bake soffit lights into the upper shadow/concrete band); [b] Geometric Texture Darkening Under Opaque Shadows — match outer shadow stop to local surface hex and re-draw intersecting deck/plank/tile seams darkened ~25-30% via Paper.js geometric trimming (ZERO `<clipPath>`) using `project_shadow` (`preserveTexture: true`, passing the seams-only `textureLinesLayerId`, never a full floor slab); [c] No Flat Slab Shadows Over Water Reflections — use tight beam contact shadows or `create_water_reflection(..., opaqueBake: true, shadowZones: [...])`; [d] Legacy Cleanup Workflow — `batch_gallery_prep` or `backup_gallery_project` first, then `bake_layer_opaque` / `batch_patch_documents` (auto-pruning unused `<defs>`), `run_stock_audit` 0 FAIL/0 WARN, export without `allowLegacyUnsafe`; [e] Strict Artboard Bounds — mathematically trim vertices, strokes, and Bézier control points inside `[0..width, 0..height]`. (4) NEVER offset radialGradient `fx`/`fy` from `cx`/`cy`, NEVER use `stroke="url(#...)"`, and NEVER manually rewrite heavy Bézier markup generated by `create_water_reflection`. (5) Physical Assembly & Craft Realism: NEVER stack flat parts lazily with floating air gaps or awkward seam overlaps; seat mechanical shafts/blades/pipes into hubs, flanges, bearings, collars, or rotor drums with proper Z-order and zero gap (`round_and_offset` for fillets/bevels, `mirror_and_array` for symmetry); unite continuous organic/fluid assemblies (magma+lava, taproot+roots, trunk+branches, vessel+spout) via `boolean_path(operation: "unite")` into ONE seamless contour with zero internal dividing lines, then color-zone/shade strictly inside via `carve_shaded_region` (trimming excess overlaps, ZERO `<clipPath>`); verify touching connections via `check_path_contact` before visual inspection. (6) ALWAYS run `run_stock_audit` (`0 FAIL`) + `audit_seams` + `request_visual_inspection` and pause for screenshots before finishing.',
    {
      name: z.string().min(1).max(120).optional(),
      preset: ArtboardPresetSchema.optional().describe('Defaults to "16:9-4k" (5334×3000, 16 MP) when preset, width, and height are omitted.'),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      isPattern: z.boolean().optional().describe('When true, marks the document as a seamless/bleed pattern (`data-vm-pattern="true"`) so edge-crossing motifs pass audits cleanly and clip to the artboard on export.'),
    },
    async (args) => {
      const needsDefaultPreset =
        args.preset === undefined && args.width === undefined && args.height === undefined;
      const res = await bridge.executeCommand<{ tab?: { id?: string; tabId?: string; name?: string } }>({
        type: 'create_document_tab',
        ...args,
        ...(needsDefaultPreset ? { preset: '16:9-4k' as const } : {}),
      });
      const createdId = res.data?.tab?.id ?? res.data?.tab?.tabId;
      const createdName = res.data?.tab?.name ?? args.name;
      if (res.ok && createdId) {
        setBridgeMcpTabId(createdId);
        cacheBridgeTabName(createdId, createdName);
        emitBridgeTabActivity(createdId, 'create_document_tab', createdName);
      }
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'switch_document_tab',
    'Switch the MCP server tracked `mcpActiveTabId` to another open document tab by tabId (also switches the user UI viewport ONLY when "Follow AI" is ON; when OFF, targets the tab silently in the background without hijacking the user viewport).',
    {
      tabId: z.string().min(1),
    },
    async (args) => {
      const res = await bridge.executeCommand<{ tab?: { id?: string; tabId?: string; name?: string } }>({
        type: 'switch_document_tab',
        ...args,
      });
      if (res.ok) {
        const resolvedId = res.data?.tab?.id ?? res.data?.tab?.tabId ?? args.tabId;
        const resolvedName = res.data?.tab?.name;
        setBridgeMcpTabId(resolvedId);
        cacheBridgeTabName(resolvedId, resolvedName);
        emitBridgeTabActivity(resolvedId, 'switch_document_tab', resolvedName);
      }
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'rename_tab',
    'Rename an open Studio document tab cleanly by `tabId` (e.g., removing numbering prefixes/suffixes or setting a buyer-ready title). Emits `ai:tab_activity`.',
    {
      tabId: z.string().min(1),
      newName: z.string().min(1).max(120),
    },
    async (args) => {
      const res = await bridge.executeCommand<{ tab?: { id?: string; name?: string } }>({
        type: 'rename_tab',
        tabId: args.tabId,
        newName: args.newName,
      });
      if (res.ok) {
        const resolvedId = res.data?.tab?.id ?? args.tabId;
        const resolvedName = res.data?.tab?.name ?? args.newName;
        cacheBridgeTabName(resolvedId, resolvedName);
        emitBridgeTabActivity(resolvedId, 'rename_tab', resolvedName);
      }
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'delete_tab',
    'Close and remove an open Studio document tab by `tabId` (ideal for cleaning up orphaned or accidental empty tabs). Empty tabs are never saved to the Gallery. Updates `mcpActiveTabId` if the deleted tab was currently targeted.',
    {
      tabId: z.string().min(1),
    },
    async (args) => {
      const res = await bridge.executeCommand<{
        deletedTabId?: string;
        activeTabId?: string;
        remainingCount?: number;
        tabs?: Array<{ id?: string; name?: string }>;
      }>({
        type: 'delete_tab',
        tabId: args.tabId,
      });
      if (res.ok) {
        if (typeof bridge.deleteCachedTabName === 'function') {
          bridge.deleteCachedTabName(args.tabId);
        }
        if (getBridgeMcpTabId() === args.tabId) {
          const fallbackTab = res.data?.tabs?.[0];
          const nextId = fallbackTab?.id ?? res.data?.activeTabId ?? null;
          setBridgeMcpTabId(nextId);
          if (nextId) {
            cacheBridgeTabName(nextId, fallbackTab?.name);
            emitBridgeTabActivity(nextId, 'delete_tab', fallbackTab?.name);
          }
        }
      }
      return formatToolResult(res);
    }
  );

  const TabStatusZod = z.enum(['none', 'in_progress', 'ready', 'needs_attention']);

  studioServer.tool(
    'reorder_tabs',
    'Reorder open Studio document tabs in the top tab bar (and optionally apply a subtle visual status accent) without switching the user\'s active tab or mutating any artwork. ' +
      'WHEN TO USE: When many tabs are open and you have finished one or more deliverables (scenes, patterns, icons), call `reorder_tabs({ moveToFront: [readyTabIds...], status: "ready" })` at completion so every finished, export-ready tab moves to the very front (leftmost positions) WITH a subtle emerald Ready accent — letting the user spot and export completed work instantly (the green accent clears automatically once exported). Also useful to push blank/draft/older tabs to the end (`moveToBack`), place a specific tab at a 0-based slot (`tabId` + `toIndex`), or specify an explicit sequence (`tabIds`). Any omitted open tabs remain intact in their existing relative order. ' +
      'WHEN NOT TO USE: Do not call repeatedly mid-edit while still building a single artwork; for mixed per-tab status/order/rename updates across multiple tabs, prefer `batch_update_tabs`.',
    {
      moveToFront: z
        .array(z.string().min(1))
        .optional()
        .describe('Tab IDs to move to the very front (leftmost positions, index 0..N-1) in this exact order — ideal for surfacing finished/ready tabs.'),
      moveToBack: z
        .array(z.string().min(1))
        .optional()
        .describe('Tab IDs to push to the very end (rightmost positions) in this exact order — e.g., drafts or reference tabs.'),
      tabIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Explicit ordered list of tab IDs to place from left to right (any omitted open tabs stay in their existing relative order afterward).'),
      tabId: z
        .string()
        .min(1)
        .optional()
        .describe('Single tab ID to move when paired with `toIndex`.'),
      toIndex: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('0-based destination index (clamped to open tab range) when paired with `tabId`.'),
      status: TabStatusZod
        .optional()
        .describe('Optional subtle semantic status accent to apply to the targeted/moved tabs in the same call: "ready" (emerald — finished & ready for export), "in_progress" (sky), "needs_attention" (amber), or "none" (clear).'),
    },
    async (args) => {
      const res = await bridge.executeCommand<{
        count?: number;
        activeTabId?: string;
        tabs?: Array<{ id?: string; name?: string; status?: string }>;
      }>({
        type: 'reorder_tabs',
        ...(args.tabIds ? { tabIds: args.tabIds } : {}),
        ...(args.moveToFront ? { moveToFront: args.moveToFront } : {}),
        ...(args.moveToBack ? { moveToBack: args.moveToBack } : {}),
        ...(args.tabId ? { tabId: args.tabId } : {}),
        ...(typeof args.toIndex === 'number' ? { toIndex: args.toIndex } : {}),
        ...(args.status ? { status: args.status } : {}),
      });
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'set_tab_status',
    'Set a subtle, non-distracting semantic color accent on one or more open document tabs (thin 2px top highlight + status dot + whisper tint) without switching tabs or editing artwork. ' +
      'WHEN TO USE: Mark completed, audit-passing deliverables as `"ready"` (emerald green — automatically clears once the user exports the tab) so finished work stands out clearly from drafts; mark actively worked tabs as `"in_progress"` (sky) when juggling multiple open tabs; mark tabs that have a visual caveat or await user feedback as `"needs_attention"` (amber); or use `"none"` to clear. For multi-tab batches with mixed statuses, moves, or renames, prefer `batch_update_tabs` or `batch_finalize_tabs`. ' +
      'WHEN NOT TO USE: Do not spam status flips between minor intermediate layer edits.',
    {
      tabId: z
        .string()
        .min(1)
        .optional()
        .describe('Single target tab ID (defaults to active MCP/UI tab if both `tabId` and `tabIds` are omitted).'),
      tabIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Multiple tab IDs to update to the same status in one call.'),
      status: TabStatusZod.describe(
        'Semantic tab accent: "ready" (emerald — done & ready to export), "in_progress" (sky), "needs_attention" (amber), or "none" (clear accent).'
      ),
    },
    async (args) => {
      const resolvedSingle = !args.tabIds?.length ? resolveTargetTabId(args.tabId) : args.tabId;
      const res = await bridge.executeCommand<{
        updatedTabIds?: string[];
        status?: string;
        tabs?: Array<{ id?: string; name?: string; status?: string }>;
      }>({
        type: 'set_tab_status',
        ...(resolvedSingle ? { tabId: resolvedSingle } : {}),
        ...(args.tabIds ? { tabIds: args.tabIds } : {}),
        status: args.status,
      });
      return formatToolResult(res);
    }
  );

  // 0B. Project Gallery (Read / Inspect / Reopen ONLY — NO Deletion Allowed)
  studioServer.tool(
    'list_gallery_projects',
    'Browse all saved & open projects in the VectorMotion Studio Project Gallery (read-only — strictly NO delete capability). Use this to review existing concepts before creating a new illustration so ideas are never duplicated, or to find an accidentally closed/saved tab that needs to be reopened. Returns project IDs, names, dimensions, `isPattern`, `isOpenInTab`, `updatedAtIso`, `layerCount`, `topLevelLayers`, `dominantColors`, and optional rendered preview thumbnails (both inline MCP image blocks and optional disk export to `inspection-shots/gallery-overview/`).',
    {
      search: z
        .string()
        .max(120)
        .optional()
        .describe('Optional case-insensitive filter matching project name, ID, or any layer ID/name inside the project.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('Maximum number of gallery projects to return (most recently updated first).'),
      includeThumbnails: z
        .boolean()
        .optional()
        .describe('When true, renders offscreen JPEG preview thumbnails for up to `maxThumbnails` projects and returns them as MCP image blocks alongside the structured text catalog.'),
      maxThumbnails: z
        .number()
        .int()
        .min(1)
        .max(24)
        .optional()
        .describe('Maximum number of thumbnails to render when `includeThumbnails: true` (default 12).'),
      thumbnailMaxDim: z
        .number()
        .int()
        .min(160)
        .max(1200)
        .optional()
        .describe('Maximum pixel dimension for rendered thumbnails (default 480).'),
      saveThumbnailsToInspectionFolder: z
        .boolean()
        .optional()
        .describe('When true with `includeThumbnails: true`, also saves the rendered gallery thumbnails into `inspection-shots/gallery-overview/` so the user can view or attach them easily.'),
    },
    async (args) => {
      const includeThumbnails = args?.includeThumbnails === true;
      const res = await bridge.executeCommand<{
        totalInGallery: number;
        matchedCount: number;
        returnedCount: number;
        openCount: number;
        closedCount: number;
        projects: Array<
          Record<string, unknown> & {
            id?: string;
            name?: string;
            isOpenInTab?: boolean;
            isActiveUiTab?: boolean;
            isMcpTarget?: boolean;
          }
        >;
        thumbnails?: Array<{
          projectId: string;
          name: string;
          dataUrl: string;
          width: number;
          height: number;
        }>;
      }>({
        type: 'list_gallery_projects',
        ...(args?.search ? { search: args.search } : {}),
        ...(args?.limit !== undefined ? { limit: args.limit } : {}),
        includeThumbnails,
        ...(args?.maxThumbnails !== undefined ? { maxThumbnails: args.maxThumbnails } : {}),
        ...(args?.thumbnailMaxDim !== undefined ? { thumbnailMaxDim: args.thumbnailMaxDim } : {}),
      });

      if (!res.ok || !res.data) {
        return formatToolResult(res);
      }

      const mcpTarget = getBridgeMcpTabId();
      const { thumbnails, projects, ...restMeta } = res.data;
      const annotatedProjects = (projects ?? []).map((p) => {
        const pid = typeof p.id === 'string' ? p.id : undefined;
        const isOpen = Boolean(p.isOpenInTab);
        const uiActive = Boolean(p.isActiveUiTab);
        return {
          ...p,
          isMcpTarget: isOpen && (mcpTarget !== null ? pid === mcpTarget : uiActive),
        };
      });

      const content: Array<
        | { type: 'image'; data: string; mimeType: string }
        | { type: 'text'; text: string }
      > = [];

      let savedThumbnailsInfo: { folderPath: string; files: string[] } | undefined;
      const thumbnailOrder: Array<{ index: number; projectId: string; name: string }> = [];

      if (includeThumbnails && Array.isArray(thumbnails) && thumbnails.length > 0) {
        for (let i = 0; i < thumbnails.length; i++) {
          const thumb = thumbnails[i];
          if (!thumb?.dataUrl) continue;
          const mimeMatch = thumb.dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
          const mimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
          const cleanBase64 = thumb.dataUrl.replace(/^data:image\/[^;]+;base64,/i, '');
          if (!cleanBase64) continue;
          content.push({
            type: 'image',
            data: cleanBase64,
            mimeType,
          });
          thumbnailOrder.push({
            index: thumbnailOrder.length + 1,
            projectId: thumb.projectId,
            name: thumb.name,
          });
        }

        if (args?.saveThumbnailsToInspectionFolder === true) {
          try {
            const galleryDir = path.join(getInspectionShotsDir(), 'gallery-overview');
            const saved = saveTabOverviewShotsToDisk(
              thumbnails.map((t) => ({ tabName: t.name || t.projectId, dataUrl: t.dataUrl })),
              { clearFolder: true, overrideDir: galleryDir }
            );
            savedThumbnailsInfo = { folderPath: saved.folderPath, files: saved.files };
          } catch {
            // Non-fatal on restricted filesystems
          }
        }
      }

      content.push({
        type: 'text',
        text: JSON.stringify(
          {
            ...restMeta,
            mcpActiveTabId: mcpTarget,
            projects: annotatedProjects,
            ...(thumbnailOrder.length > 0 ? { thumbnailOrder } : {}),
            ...(savedThumbnailsInfo ? { savedThumbnails: savedThumbnailsInfo } : {}),
            note: 'Read/inspect/reopen-only Gallery catalog (deletion is permanently disabled for MCP). Use inspect_gallery_project to inspect full SVG code + rendered image of any closed or open project, or open_gallery_project to reopen a closed project into a tab and resume editing.',
          },
          null,
          2
        ),
      });

      return { content };
    }
  );

  studioServer.tool(
    'scan_gallery_issues',
    'Fast, 100% read-only Gallery QA & EPS-10 triage scanner (0–few ms per project, zero rendering/rasterization) that inspects all saved Project Gallery artworks in one call and returns ONLY projects with issues: out-of-bounds layers/paths, live transparency (`opacityCount`), `stop-opacity < 1` / masks (`transparentStopCount`), `mix-blend-mode` / `*_Screen`/`*_Multiply` (`blendModeCount`), `<filter>` (`filterCount`), `cleanupTier` (`"tier-a-easy"` vs `"tier-b-complex"`), `auditStatus`, and `seamDefectCount`, sorted by most issues first. Strictly read-only — never mutates projects or switches tabs.',
    {
      search: z
        .string()
        .max(120)
        .optional()
        .describe('Optional case-insensitive substring filter on project name or ID.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('Optional maximum number of issue projects to return (default: all projects with issues).'),
    },
    async (args) => {
      const res = await executeForTab(
        {
          type: 'scan_gallery_issues',
          ...(args.search ? { search: args.search } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
        undefined,
        90_000,
        { suppressActivityEvent: true }
      );
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'backup_gallery_project',
    'Create a timestamped safety JSON backup of a saved Project Gallery artwork in `workspace/backups/<slug>-<YYYYMMDD-HHMMSS>.json` BEFORE making any cleanup or legacy edits. Strictly read-only on the gallery — never modifies or deletes projects.',
    {
      projectId: z
        .string()
        .min(1)
        .optional()
        .describe('Exact Gallery project ID (from `list_gallery_projects`). Provide `projectId` or `name`.'),
      name: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Case-insensitive project name lookup when `projectId` is omitted.'),
    },
    async (args) => {
      if (!args?.projectId && !args?.name) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'backup_gallery_project requires either `projectId` or `name`.',
            },
          ],
        };
      }
      const res = await executeForTab<Record<string, unknown>>(
        {
          type: 'inspect_gallery_project',
          ...(args.projectId ? { projectId: args.projectId } : {}),
          ...(args.name ? { name: args.name } : {}),
          includeImage: false,
          includeSvgCode: true,
          maxSvgChars: 500000,
          includeLayerTree: true,
          includeAudit: true,
        },
        undefined,
        90_000,
        { suppressActivityEvent: true }
      );
      if (!res.ok || !res.data) {
        return formatToolResult(res);
      }

      try {
        const backupsDir = path.join(REPO_ROOT, 'workspace', 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        const rawName = String(
          (res.data.project as { name?: string } | undefined)?.name ??
            args.name ??
            args.projectId ??
            'gallery-project'
        );
        const slug =
          rawName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'gallery-project';
        const now = new Date();
        const pad2 = (n: number) => String(n).padStart(2, '0');
        const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
        const backupFileName = `${slug}-${stamp}.json`;
        const backupFilePath = path.join(backupsDir, backupFileName);
        const payload = {
          version: 1,
          backedUpAt: now.toISOString(),
          ...res.data,
        };
        fs.writeFileSync(backupFilePath, JSON.stringify(payload, null, 2), 'utf8');
        return formatToolResult({
          ok: true,
          data: {
            backupPath: backupFilePath,
            backupFileName,
            bytes: Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8'),
            project: res.data.project,
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: `Failed to write gallery backup JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  );

  studioServer.tool(
    'inspect_gallery_project',
    'Inspect ANY saved or open Project Gallery artwork offscreen without opening or switching tabs (read-only — strictly NO delete or mutation). Returns BOTH a rendered preview image block (when `includeImage` is true, default true) AND full structured JSON containing the raw SVG code (`svgCode`), layer hierarchy, dominant palette, bounding boxes, `spatialDiagnostics`, `audit`, and `seamAudit` — so clients that cannot view MCP images still receive complete visual & code details.',
    {
      projectId: z
        .string()
        .min(1)
        .optional()
        .describe('Exact Gallery project ID (from `list_gallery_projects`). Provide `projectId` or `name`.'),
      name: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Case-insensitive project name lookup (exact or unique partial match) when `projectId` is omitted.'),
      includeImage: z
        .boolean()
        .optional()
        .describe('Include a rendered JPEG/PNG image preview block (default true).'),
      format: z.enum(['jpeg', 'png']).optional().describe('Image preview format (default "jpeg").'),
      includeSvgCode: z
        .boolean()
        .optional()
        .describe('Include the project full SVG source code in the JSON response (default true) so artwork structure can be inspected even when image blocks are not displayed.'),
      maxSvgChars: z
        .number()
        .int()
        .min(2000)
        .max(500000)
        .optional()
        .describe('Maximum SVG code character length before clean truncation (default 120000).'),
      includeLayerTree: z.boolean().optional().describe('Include full layer hierarchy metadata (default true).'),
      includeAudit: z
        .boolean()
        .optional()
        .describe('Include bounding boxes, spatialDiagnostics, stock audit, and seamAudit (default true).'),
    },
    async (args) => {
      if (!args?.projectId && !args?.name) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'inspect_gallery_project requires either `projectId` or `name`. Call list_gallery_projects first to see available saved projects.',
            },
          ],
        };
      }

      const includeImage = args.includeImage ?? true;
      const format = args.format ?? 'jpeg';

      const res = await bridge.executeCommand<{
        project?: Record<string, unknown> & {
          id?: string;
          name?: string;
          isOpenInTab?: boolean;
          isActiveUiTab?: boolean;
        };
        snapshotBase64?: string;
        [key: string]: unknown;
      }>({
        type: 'inspect_gallery_project',
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.name ? { name: args.name } : {}),
        includeImage,
        format,
        ...(args.includeSvgCode !== undefined ? { includeSvgCode: args.includeSvgCode } : {}),
        ...(args.maxSvgChars !== undefined ? { maxSvgChars: args.maxSvgChars } : {}),
        ...(args.includeLayerTree !== undefined ? { includeLayerTree: args.includeLayerTree } : {}),
        ...(args.includeAudit !== undefined ? { includeAudit: args.includeAudit } : {}),
      });

      if (!res.ok) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: res.error || 'inspect_gallery_project failed',
            },
          ],
        };
      }

      const data = res.data ?? {};
      const { snapshotBase64, ...rawMeta } = data;
      const cleanMeta = stripMotionFromSceneData(rawMeta);
      // Compact verbose identity transform & shapeMeta noise on layer trees to save ~60% context
      if (Array.isArray(cleanMeta.layers)) {
        cleanMeta.layers = cleanMeta.layers.map((layer: unknown) => {
          if (!layer || typeof layer !== 'object') return layer;
          const rec = { ...(layer as Record<string, unknown>) };
          if (rec.locked === false) delete rec.locked;
          if (Array.isArray(rec.childIds) && rec.childIds.length === 0) delete rec.childIds;
          const tx = rec.transform as
            | { x?: number; y?: number; scaleX?: number; scaleY?: number; rotation?: number }
            | undefined;
          if (
            tx &&
            Math.abs(tx.x ?? 0) < 1e-4 &&
            Math.abs(tx.y ?? 0) < 1e-4 &&
            Math.abs((tx.scaleX ?? 1) - 1) < 1e-4 &&
            Math.abs((tx.scaleY ?? 1) - 1) < 1e-4 &&
            Math.abs(tx.rotation ?? 0) < 1e-4
          ) {
            delete rec.transform;
          }
          delete rec.shapeMeta;
          return rec;
        });
      }
      const mcpTarget = getBridgeMcpTabId();
      if (cleanMeta.project && typeof cleanMeta.project === 'object') {
        const projObj = cleanMeta.project as Record<string, unknown>;
        const pid = typeof projObj.id === 'string' ? projObj.id : undefined;
        const isOpen = Boolean(projObj.isOpenInTab);
        const uiActive = Boolean(projObj.isActiveUiTab);
        projObj.isMcpTarget = isOpen && (mcpTarget !== null ? pid === mcpTarget : uiActive);
      }

      const content: Array<
        | { type: 'image'; data: string; mimeType: string }
        | { type: 'text'; text: string }
      > = [];

      if (includeImage && typeof snapshotBase64 === 'string' && snapshotBase64.length > 0) {
        const mimeMatch = snapshotBase64.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
        const detectedMimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
        const cleanBase64 = snapshotBase64.replace(/^data:image\/[^;]+;base64,/i, '');
        const ext =
          detectedMimeType === 'image/png'
            ? 'png'
            : detectedMimeType === 'image/webp'
              ? 'webp'
              : 'jpg';
        try {
          const snapshotPath = path.join(os.tmpdir(), `vectormotion-gallery-preview.${ext}`);
          fs.writeFileSync(snapshotPath, Buffer.from(cleanBase64, 'base64'));
        } catch {
          // Non-fatal on restricted filesystems
        }
        content.push({
          type: 'image',
          data: cleanBase64,
          mimeType: detectedMimeType,
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(cleanMeta, null, 2),
      });

      return { content };
    }
  );

  studioServer.tool(
    'open_gallery_project',
    'Reopen a saved Project Gallery artwork into a Studio document tab (or target it if already open) and set it as `mcpActiveTabId` so you can resume editing seamlessly after a tab was closed or saved-and-closed. Strictly honors "Follow AI Live": when Follow AI is ON, focuses the reopened tab in the UI; when Follow AI is OFF, reopens and edits it silently in the background without hijacking the user viewport. Strictly non-destructive (never deletes or overwrites other tabs).',
    {
      projectId: z
        .string()
        .min(1)
        .optional()
        .describe('Exact Gallery project ID (from `list_gallery_projects`). Provide `projectId` or `name`.'),
      name: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Case-insensitive project name lookup (exact or unique partial match) when `projectId` is omitted.'),
    },
    async (args) => {
      if (!args?.projectId && !args?.name) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'open_gallery_project requires either `projectId` or `name`. Call list_gallery_projects first to see available saved projects.',
            },
          ],
        };
      }

      const res = await bridge.executeCommand<{
        tab?: { id?: string; tabId?: string; name?: string };
        wasAlreadyOpen?: boolean;
        projectId?: string;
        name?: string;
        artboard?: Record<string, unknown>;
        layerCount?: number;
        topLevelLayerIds?: string[];
      }>({
        type: 'open_gallery_project',
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.name ? { name: args.name } : {}),
      });

      if (res.ok) {
        const reopenedId = res.data?.tab?.id ?? res.data?.tab?.tabId ?? res.data?.projectId;
        const reopenedName = res.data?.tab?.name ?? res.data?.name ?? args.name;
        if (reopenedId) {
          setBridgeMcpTabId(reopenedId);
          cacheBridgeTabName(reopenedId, reopenedName);
          emitBridgeTabActivity(reopenedId, 'open_gallery_project', reopenedName);
        }
      }

      return formatToolResult(res);
    }
  );

  // 1. Canvas & Document Setup
  studioServer.tool(
    'clear_canvas',
    'Reset the target Studio vector document to a clean blank artboard with a single solid BG_Backdrop layer (prefer create_document_tab if active tab already has user artwork).',
    {
      ...OptionalTabIdField,
      preset: ArtboardPresetSchema.optional(),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      name: z.string().min(1).max(120).optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'clear_canvas', ...args }, tabId))
  );

  studioServer.tool(
    'set_artboard',
    'Resize or configure the vector artboard preset, dimensions, solid/transparent background settings, optional `isPattern` seamless edge-bleed flag, and optional recenterLayers (defaults to false).',
    {
      ...OptionalTabIdField,
      preset: ArtboardPresetSchema.optional(),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      recenterLayers: z.boolean().optional(),
      isPattern: z.boolean().optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(
        await executeForTab(
          {
            type: 'set_artboard',
            ...args,
            recenterLayers: args.recenterLayers ?? false,
          },
          tabId
        )
      )
  );

  studioServer.tool(
    'set_document_svg',
    'Replace the entire target Studio SVG document with a complete Illustrator-compatible SVG string.',
    {
      ...OptionalTabIdField,
      svg: z.string().min(10),
      name: z.string().min(1).max(120).optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'set_document_svg', ...args }, tabId))
  );

  const attachInlineContainmentWarnings = async <T extends Record<string, unknown>>(
    res: { ok: boolean; data?: T; error?: string },
    targetTabId: string | undefined,
    touchedLayerIds: string[]
  ): Promise<{ ok: boolean; data?: T; error?: string }> => {
    if (!res.ok || touchedLayerIds.length === 0) return res;
    const runCheck = async () => {
      const docRes = await executeForTab<{
        svg?: string;
        artboard?: { width?: number; height?: number };
      }>(
        { type: 'get_document_svg' },
        targetTabId,
        15_000,
        { suppressActivityEvent: true }
      );
      if (docRes.ok && typeof docRes.data?.svg === 'string' && docRes.data.svg.includes('<svg')) {
        const warnings = collectConciseContainmentWarnings({
          svgString: docRes.data.svg,
          width: docRes.data.artboard?.width,
          height: docRes.data.artboard?.height,
          touchedLayerIds,
          maxWarnings: 5,
        });
        if (warnings.length > 0 && res.data && typeof res.data === 'object') {
          return {
            ...res,
            data: {
              ...res.data,
              containmentWarnings: warnings,
            },
          };
        }
      }
      return res;
    };
    try {
      const parentCtx = isDiagnosticsEnabled() ? getDiagnosticContext() : undefined;
      if (parentCtx) {
        return await runWithDiagnosticContext(
          {
            requestId: parentCtx.requestId,
            parentId: parentCtx.requestId,
            origin: 'internal',
            internalReason: 'containment_check',
          },
          runCheck
        );
      }
      return await runCheck();
    } catch {
      // Advisory only: never fail or slow down upsert when mock bridges omit get_document_svg
    }
    return res;
  };

  // 2. Illustrator Layer & Nested Hierarchy Authoring
  studioServer.tool(
    'upsert_layer',
    'Create or update an Illustrator `<g>` layer or sub-layer with 100% OPAQUE EPS-10 pure vector SVG geometry and commercial buyer-ready hygiene. HARD BANS: ZERO `opacity < 1`, `fill-opacity`/`stroke-opacity`/`stop-opacity < 1`, `rgba()`, `mix-blend-mode`, `*_Screen`/`*_Multiply`, `<clipPath>`/`clip-path`, `<image>`, `<filter>`, `<text>`, `<mask>`, `<use>`, `<symbol>`, `<pattern>` paint servers, or unclosed filled `<path>` missing `Z`. HYGIENE: unique semantic English `id` (never `Layer_N`/`Group_N`/`Asset_*`), self-contained prop groups (`parentId`), zero hidden items (`display="none"`/`visibility="hidden"`), zero stray 1-point paths, zero zero-area/unpainted ghost shapes, and closed `<polygon>` instead of filled `<polyline>`. INTERIOR CLIPPING & CONTACT RULE: NEVER hand-draw interior stripes, wing trims, or solar grids over curved/rounded silhouettes — clip them flush via `carve_shaded_region`, `boolean_path(intersect)`, or `fit_or_align_to_target(clipToTarget: true)`, and verify touching assemblies via `check_path_contact`. Returns concise advisory `containmentWarnings` (<=5) if overhang/corner bleed is detected.',
    {
      ...OptionalTabIdField,
      ...UpsertLayerShape,
    },
    async ({ tabId, ...args }) => {
      const targetTabId = resolveTargetTabId(tabId);
      const res = await executeForTab<Record<string, unknown>>(
        { type: 'upsert_layer', ...args },
        targetTabId
      );
      const touched = [args.id, args.parentId].filter((v): v is string => typeof v === 'string' && v.length > 0);
      return formatToolResult(await attachInlineContainmentWarnings(res, targetTabId, touched));
    }
  );

  studioServer.tool(
    'batch_upsert_layers',
    'Create or update multiple Illustrator `<g>` layers/sub-layers, merge `<defs>`, delete targeted layers, remove explicit `<defs>` IDs (`removeDefIds`), and optionally prune unreferenced legacy `<defs>` (`pruneUnusedDefs`) in a single call (automatically chunked safely for heavy payloads; returns per-layer bboxes, inline `auditStatus`/`auditIssues`, and concise advisory `containmentWarnings` <= 5 if any shape bleeds outside its container). HARD BANS: ZERO `opacity < 1`, `stop-opacity < 1`, `rgba()`, `mix-blend-mode`, `*_Screen`/`*_Multiply`, `<clipPath>`/`clip-path`, `<filter>`, `<mask>`, `<use>`, `<symbol>`, `<pattern>` paint servers, `<text>`, `stroke="url(#...)"`, radialGradient `fx`/`fy` offsets, or unclosed filled `<path>`. INTERIOR CLIPPING & CONTACT RULE: NEVER hand-draw interior stripes, wing trims, or solar grids over curved/rounded silhouettes — clip them flush via `carve_shaded_region`, `boolean_path(intersect)`, or `fit_or_align_to_target(clipToTarget: true)`, and verify touching assemblies with `check_path_contact`.',
    {
      ...OptionalTabIdField,
      layers: z.array(z.object(UpsertLayerShape)).optional().default([]),
      defsSvg: z
        .string()
        .optional()
        .describe('Optional `<defs>` child elements to merge into document `<defs>` (replaces matching IDs).'),
      removeDefIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Optional list of `<defs>` IDs to remove explicitly (e.g., leftover `*_Screen` / `*_Multiply` gradients).'),
      deleteLayerIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Optional list of layer IDs to delete in the same atomic patch.'),
      pruneUnusedDefs: z
        .boolean()
        .optional()
        .describe('Optional: when true, removes all transitively unreferenced `<defs>` definitions after applying layer/def edits.'),
    },
    async ({ tabId, layers = [], defsSvg, removeDefIds, deleteLayerIds, pruneUnusedDefs }) => {
      if (
        layers.length === 0 &&
        !(defsSvg && defsSvg.trim().length > 0) &&
        !(removeDefIds && removeDefIds.length > 0) &&
        !(deleteLayerIds && deleteLayerIds.length > 0) &&
        pruneUnusedDefs !== true
      ) {
        return formatToolResult({
          ok: false,
          error:
            'batch_upsert_layers requires at least one of layers, defsSvg, removeDefIds, deleteLayerIds, or pruneUnusedDefs: true.',
        });
      }

      const targetTabId = resolveTargetTabId(tabId);
      const touchedLayerIds = Array.from(
        new Set(
          layers.flatMap((l) => [l.id, l.parentId].filter((v): v is string => typeof v === 'string' && v.length > 0))
        )
      );
      const MAX_LAYERS_PER_CHUNK = 15;
      const MAX_CHUNK_BYTES = 250 * 1024;

      // Partition heavy multi-layer batches into safe sequential chunks so large SVG payloads
      // never stall the browser main thread, WebSocket frame, or reverse-proxy tunnel.
      type LayerItem = (typeof layers)[number];
      const chunks: LayerItem[][] = [];
      let currentChunk: LayerItem[] = [];
      let currentBytes = 0;

      for (const layer of layers) {
        const approxBytes = Buffer.byteLength(JSON.stringify(layer), 'utf8');
        if (
          currentChunk.length > 0 &&
          (currentChunk.length >= MAX_LAYERS_PER_CHUNK || currentBytes + approxBytes > MAX_CHUNK_BYTES)
        ) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentBytes = 0;
        }
        currentChunk.push(layer);
        currentBytes += approxBytes;
      }
      if (currentChunk.length > 0) {
        chunks.push(currentChunk);
      }

      if (chunks.length <= 1) {
        const singleRes = await executeForTab<Record<string, unknown>>(
          {
            type: 'batch_upsert_layers',
            layers,
            ...(defsSvg ? { defsSvg } : {}),
            ...(removeDefIds && removeDefIds.length > 0 ? { removeDefIds } : {}),
            ...(deleteLayerIds && deleteLayerIds.length > 0 ? { deleteLayerIds } : {}),
            ...(pruneUnusedDefs === true ? { pruneUnusedDefs: true } : {}),
          },
          targetTabId,
          90_000
        );
        return formatToolResult(await attachInlineContainmentWarnings(singleRes, targetTabId, touchedLayerIds));
      }

      return runSerialized(targetTabId, async () => {
        const aggregatedResults: Array<Record<string, unknown>> = [];
        const outOfBoundsByLayerId = new Map<string, Record<string, unknown>>();
        let finalAuditStatus: unknown = undefined;
        let finalAuditIssues: unknown = undefined;
        let finalDeletedLayerIds: string[] | undefined;
        let finalRemovedDefIds: string[] | undefined;
        let finalPrunedDefsCount: number | undefined;

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const isFirst = i === 0;
          const isLast = i === chunks.length - 1;
          try {
            const res = await executeForTab<{
              results?: Array<Record<string, unknown>>;
              deletedLayerIds?: string[];
              removedDefIds?: string[];
              prunedDefsCount?: number;
              auditStatus?: unknown;
              auditIssues?: unknown;
              outOfBoundsLayers?: Array<Record<string, unknown>>;
            }>(
              {
                type: 'batch_upsert_layers',
                layers: chunk,
                ...(isFirst && defsSvg ? { defsSvg } : {}),
                ...(isLast && deleteLayerIds && deleteLayerIds.length > 0
                  ? { deleteLayerIds }
                  : {}),
                ...(isLast && removeDefIds && removeDefIds.length > 0 ? { removeDefIds } : {}),
                ...(isLast && pruneUnusedDefs === true ? { pruneUnusedDefs: true } : {}),
                ...(!isLast ? { skipAudit: true } : {}),
              },
              targetTabId,
              90_000,
              { suppressActivityEvent: true }
            );
            if (!res.ok) {
              const failedIds = chunk.map((l) => l.id).join(', ');
              return formatToolResult({
                ok: false,
                error: `batch_upsert_layers failed on chunk ${i + 1}/${chunks.length} (layers: ${failedIds}) after ${aggregatedResults.length} layer(s) succeeded: ${res.error || 'Unknown error'}`,
              });
            }
            if (Array.isArray(res.data?.results)) {
              aggregatedResults.push(...res.data.results);
            }
            if (Array.isArray(res.data?.outOfBoundsLayers)) {
              for (const entry of res.data.outOfBoundsLayers) {
                const lid = typeof entry.layerId === 'string' ? entry.layerId : '';
                if (lid) {
                  outOfBoundsByLayerId.set(lid, entry);
                }
              }
            }
            if (isLast) {
              finalDeletedLayerIds = res.data?.deletedLayerIds;
              finalRemovedDefIds = res.data?.removedDefIds;
              finalPrunedDefsCount = res.data?.prunedDefsCount;
            }
            finalAuditStatus = res.data?.auditStatus;
            finalAuditIssues = res.data?.auditIssues;
          } catch (err) {
            const failedIds = chunk.map((l) => l.id).join(', ');
            return formatToolResult({
              ok: false,
              error: `batch_upsert_layers exception on chunk ${i + 1}/${chunks.length} (layers: ${failedIds}): ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }

        if (targetTabId) {
          emitBridgeTabActivity(targetTabId, 'batch_upsert_layers');
        }

        const aggregatedOutOfBounds = Array.from(outOfBoundsByLayerId.values());

        return formatToolResult(
          await attachInlineContainmentWarnings(
            {
              ok: true,
              data: {
                results: aggregatedResults,
                chunksExecuted: chunks.length,
                ...(finalDeletedLayerIds && finalDeletedLayerIds.length > 0
                  ? { deletedLayerIds: finalDeletedLayerIds }
                  : {}),
                ...(finalRemovedDefIds && finalRemovedDefIds.length > 0
                  ? { removedDefIds: finalRemovedDefIds }
                  : {}),
                ...(typeof finalPrunedDefsCount === 'number' && finalPrunedDefsCount > 0
                  ? { prunedDefsCount: finalPrunedDefsCount }
                  : {}),
                ...(finalAuditStatus !== undefined ? { auditStatus: finalAuditStatus } : {}),
                ...(finalAuditIssues !== undefined ? { auditIssues: finalAuditIssues } : {}),
                ...(aggregatedOutOfBounds.length > 0
                  ? { outOfBoundsLayers: aggregatedOutOfBounds }
                  : {}),
              },
            },
            targetTabId,
            touchedLayerIds
          )
        );
      });
    }
  );

  studioServer.tool(
    'get_layer_svg',
    'Read the exact inner SVG markup, outerSvg, referencedDefsSvg (all `<defs>` gradients/clipPaths transitively referenced by this layer), child layer IDs, colors, transform, inheritedTransformOffset (when nested inside a transformed parent group), and live bounding box of a layer. Set includeChildren: true to fetch all nested child sub-layers in 1 call.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      includeChildren: z
        .boolean()
        .optional()
        .describe('When true, recursively includes all nested descendant layers (innerSvg, bbox, transform, inheritedTransformOffset) in 1 call.'),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'get_layer_svg', ...args }, tabId))
  );

  studioServer.tool(
    'batch_get_layers',
    'Read multiple layers (innerSvg, outerSvg, referencedDefsSvg, bbox, transform, and inheritedTransformOffset) in a single call to save tool budget and avoid coordinate drift. Optionally pass includeChildren: true.',
    {
      ...OptionalTabIdField,
      layerIds: z.array(z.string().min(1)).min(1),
      includeChildren: z
        .boolean()
        .optional()
        .describe('When true, recursively includes nested child sub-layers for each requested group.'),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'batch_get_layers', ...args }, tabId))
  );

  studioServer.tool(
    'undo_last',
    'Immediately undo the most recent edit/command on the target document for fast, safe rollback.',
    {
      ...OptionalTabIdField,
    },
    async ({ tabId }) =>
      formatToolResult(await executeForTab({ type: 'undo_last' }, tabId))
  );

  studioServer.tool(
    'update_layer_transform',
    'Update position (x, y), scale (scaleX, scaleY), rotation, or origin of an existing layer or group.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      transform: LayerTransformPartialSchema,
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'update_layer_transform', ...args }, tabId))
  );

  studioServer.tool(
    'batch_update_transforms',
    'Update transforms (x, y, scaleX, scaleY, rotation, origin) across multiple layers atomically in one command.',
    {
      ...OptionalTabIdField,
      updates: z
        .array(
          z.object({
            layerId: z.string().min(1),
            transform: LayerTransformPartialSchema,
          })
        )
        .min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'batch_update_transforms', ...args }, tabId))
  );

  studioServer.tool(
    'update_shape_params',
    'Update parametric shape attributes (rx corner radius, polygon sides, star points/innerRatio, strokeWidth) on an existing shape layer.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      params: z.object({
        rx: z.number().min(0).optional(),
        sides: z.number().int().min(3).max(12).optional(),
        points: z.number().int().min(3).max(16).optional(),
        innerRatio: z.number().min(0.15).max(0.85).optional(),
        strokeWidth: z.number().min(1).max(120).optional(),
      }),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'update_shape_params', ...args }, tabId))
  );

  studioServer.tool(
    'recolor_layer',
    'Replace a fill/stroke/gradient-stop color inside a layer or group with a new solid #RRGGBB hex color.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      fromColor: z.string().min(3),
      toColor: z.string().min(3),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'recolor_layer', ...args }, tabId))
  );

  studioServer.tool(
    'update_layer_paint',
    'Update fill (none, solid, linear, or radial gradient) and stroke (color, width, linecap, linejoin) on an existing layer.',
    {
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
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'update_layer_paint', ...args }, tabId))
  );

  studioServer.tool(
    'update_layer_path',
    'Replace the SVG path `d` string of a specific path element inside an existing layer.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      pathIndex: z.number().int().min(0).optional(),
      d: z.string().min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'update_layer_path', ...args }, tabId))
  );

  studioServer.tool(
    'duplicate_layer',
    'Clone an existing layer or group with optional custom ID, name, X/Y offset, and target parentId.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      newId: z.string().min(1).max(80),
      newName: z.string().min(1).max(80).optional(),
      offsetX: z.number().optional(),
      offsetY: z.number().optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'duplicate_layer', ...args }, tabId))
  );

  studioServer.tool(
    'group_layers',
    'Group one or more layers into ONE intuitive, buyer-ready semantic Illustrator parent `<g>` container (e.g., `BG_Sky`, `BG_Environment`, `Hero_*`, `Prop_*`, optionally nested under `parentId`) so every complete standalone asset holds its cast shadows and sub-parts together cleanly for easy editing/animation. NEVER randomly merge unrelated objects, NEVER create bloated or chaotically nested layer trees, and NEVER leave loose root `Shadow_*` or split prop fragments. Keep shading/effects proportional to the scene, never manually rewrite heavy `create_water_reflection` Bézier markup (leave intact or re-invoke it), and after finishing any reorganization or visual fix ALWAYS run `run_stock_audit` + `audit_seams` + `request_visual_inspection` (up to 10 shots) and pause for user screenshots. Children inside the newly created group are ordered strictly in the exact bottom-to-top sequence passed in `layerIds` (consistent with `reorder_layers`).',
    {
      ...OptionalTabIdField,
      layerIds: z
        .array(z.string().min(1))
        .min(1)
        .describe('Layer IDs to group, ordered strictly bottom-to-top as they should stack inside the new group.'),
      groupId: z.string().min(1).max(80),
      groupName: z.string().min(1).max(80),
      parentId: z.string().min(1).max(80).optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'group_layers', ...args }, tabId))
  );

  studioServer.tool(
    'ungroup_layer',
    'Ungroup an Illustrator group <g>, promoting its direct child layers to the parent level while preserving transforms.',
    {
      ...OptionalTabIdField,
      groupId: z.string().min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'ungroup_layer', ...args }, tabId))
  );

  studioServer.tool(
    'rename_layer',
    'Rename an existing layer or group (updates both SVG id and Illustrator display name).',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      name: z.string().min(1).max(80),
    },
    async ({ tabId, layerId, name }) =>
      formatToolResult(
        await executeForTab({ type: 'rename_layer', layerId, newName: name }, tabId)
      )
  );

  studioServer.tool(
    'set_layer_visibility',
    'Show/hide or lock/unlock an existing layer or group.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      visible: z.boolean().optional(),
      locked: z.boolean().optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'set_layer_visibility', ...args }, tabId))
  );

  studioServer.tool(
    'align_layers',
    'Align one or more layers (to artboard when 1 layer, or combined bounds when 2+ layers) or evenly distribute 3+ layers horizontally/vertically.',
    {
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
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'align_layers', ...args }, tabId))
  );

  studioServer.tool(
    'move_layer_in_tree',
    'Move a layer or group before, after, or inside another layer/group in the Illustrator hierarchy.',
    {
      ...OptionalTabIdField,
      sourceLayerId: z.string().min(1).optional().describe('ID of the layer or group to move.'),
      layerId: z.string().min(1).optional().describe('Alias for sourceLayerId.'),
      targetLayerId: z.string().min(1),
      position: z.enum(['before', 'after', 'inside']),
    },
    async ({ tabId, sourceLayerId, layerId, ...args }) => {
      const resolvedSource = sourceLayerId ?? layerId;
      if (!resolvedSource) {
        return formatToolResult({
          ok: false,
          error: 'move_layer_in_tree requires sourceLayerId (or layerId).',
        });
      }
      return formatToolResult(
        await executeForTab(
          { type: 'move_layer_in_tree', sourceLayerId: resolvedSource, ...args },
          tabId
        )
      );
    }
  );

  studioServer.tool(
    'arrange_layer',
    'Change Z-order of a layer relative to siblings (front, forward, backward, back).',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      action: z.enum(['front', 'forward', 'backward', 'back']),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'arrange_layer', ...args }, tabId))
  );

  studioServer.tool(
    'flip_layer',
    'Flip a layer horizontally or vertically around its visual center.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
      axis: z.enum(['horizontal', 'vertical']),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'flip_layer', ...args }, tabId))
  );

  studioServer.tool(
    'reorder_layers',
    'Reorder top-level layers in Z-order (bottom to top). Any omitted backdrop layer (`BG_Backdrop` or `role="backdrop"`) stays anchored strictly at index 0 (never moved on top of artwork); any other omitted top-level layers retain their prior relative slots, and `omittedLayerIds` is returned so redundant backdrops can be deleted cleanly.',
    {
      ...OptionalTabIdField,
      orderedLayerIds: z.array(z.string().min(1)).min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'reorder_layers', ...args }, tabId))
  );

  studioServer.tool(
    'delete_layer',
    'Delete a layer or group by its ID.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'delete_layer', ...args }, tabId))
  );

  // 3. Procedural Backdrop Generators, Visual Inspection, Stock Audit & Clean SVG Export
  studioServer.tool(
    'apply_generator',
    'Generate a clean procedural vector backdrop (solid, clean-gradient, isometric-grid, geometric-waves, concentric-rings, tech-mesh) with custom seed, density, angle, and solid #RRGGBB palette.',
    {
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
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'apply_generator', ...args }, tabId))
  );

  studioServer.tool(
    'inspect_scene',
    'Fast, deterministic live Vector canvas inspection (<1s, zero external API calls). Always renders directly offscreen from the resolved target tab SVG state (even when the user is viewing another tab). Supports non-destructive isolated/solo inspection (`isolate: true` with `region.layerId`, or `isolateLayerIds: [...]`) with selectable `isolateBackground` (any `#RRGGBB` hex color or `"checkerboard"`, defaulting to clean solid light neutral `#F1F5F9`; pass `"#0F172A"` for bright/pale clouds, ripples, or highlights) without mutating any document visibility flags (preserving ancestor `<g>` wrappers and explicitly isolated `BG_*` layers). Returns a crisp JPEG/PNG snapshot, layer tree, bounding boxes, `spatialDiagnostics`, `audit` (stock audit), and `seamAudit`.',
    {
      ...OptionalTabIdField,
      includeLayerTree: z.boolean().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      includeImage: z.boolean().optional(),
      showRulers: z
        .boolean()
        .optional()
        .describe(
          'Draw non-destructive artboard-pixel coordinate rulers and subtle dashed gridlines in outward canvas gutters (zero artwork occlusion; defaults to true on zoomed `region` crops and false on full-artboard snapshots).'
        ),
      showBboxLabels: z
        .boolean()
        .optional()
        .describe(
          'When true (default false), overlays dashed layer bounding boxes and compact `id [x,y w×h]` labels on visible non-backdrop layers intersecting the snapshot.'
        ),
      isolate: z
        .boolean()
        .optional()
        .describe('When true with `region.layerId`, renders ONLY that layer (and its descendants/ancestors) over `isolateBackground` (default `#F1F5F9`) without modifying document visibility.'),
      isolateLayerIds: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('Optional list of layer IDs to render in isolation over `isolateBackground` (default `#F1F5F9`; auto-frames their combined bbox when `region` is omitted).'),
      isolateBackground: z
        .string()
        .regex(/^(checkerboard|#[0-9a-fA-F]{6})$/i)
        .optional()
        .describe('Backdrop for isolated rendering: any `#RRGGBB` solid hex color (default `"#F1F5F9"`, or `"#0F172A"` for bright/light-colored 100% opaque shapes, clouds, ripples, or highlights) or `"checkerboard"`.'),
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
    },
    async (args) => {
      const includeLayerTree = args?.includeLayerTree ?? !args?.region;
      const includeImage = args?.includeImage ?? true;
      const format = args?.format ?? 'jpeg';

      const res = await executeForTab<{
        documentId?: string;
        snapshotBase64?: string;
        artboard?: { width: number; height: number };
        inspectedRegion?: { x: number; y: number; width: number; height: number };
        isolatedLayerIds?: string[];
        boundingBoxes?: Array<{
          layerId: string;
          name?: string;
          x: number;
          y: number;
          width: number;
          height: number;
        }>;
        seamAudit?: { summary?: string };
        [key: string]: unknown;
      }>(
        {
          type: 'inspect_scene',
          includeLayerTree,
          includeImage,
          format,
          ...(args?.showRulers !== undefined ? { showRulers: args.showRulers } : {}),
          ...(args?.showBboxLabels !== undefined ? { showBboxLabels: args.showBboxLabels } : {}),
          ...(args?.isolate !== undefined ? { isolate: args.isolate } : {}),
          ...(args?.isolateLayerIds ? { isolateLayerIds: args.isolateLayerIds } : {}),
          ...(args?.isolateBackground ? { isolateBackground: args.isolateBackground } : {}),
          ...(args?.region ? { region: args.region } : {}),
        },
        args?.tabId
      );

      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: res.error || 'inspect_scene failed' }],
        };
      }

      const data = res.data ?? {};
      const { snapshotBase64, ...rawMeta } = data;
      const cleanMeta = stripMotionFromSceneData(rawMeta);
      // Compact verbose identity transform & shapeMeta noise on layer trees to save ~60% context
      if (Array.isArray(cleanMeta.layers)) {
        cleanMeta.layers = cleanMeta.layers.map((layer: unknown) => {
          if (!layer || typeof layer !== 'object') return layer;
          const rec = { ...(layer as Record<string, unknown>) };
          if (rec.locked === false) delete rec.locked;
          if (Array.isArray(rec.childIds) && rec.childIds.length === 0) delete rec.childIds;
          const tx = rec.transform as
            | { x?: number; y?: number; scaleX?: number; scaleY?: number; rotation?: number }
            | undefined;
          if (
            tx &&
            Math.abs(tx.x ?? 0) < 1e-4 &&
            Math.abs(tx.y ?? 0) < 1e-4 &&
            Math.abs((tx.scaleX ?? 1) - 1) < 1e-4 &&
            Math.abs((tx.scaleY ?? 1) - 1) < 1e-4 &&
            Math.abs(tx.rotation ?? 0) < 1e-4
          ) {
            delete rec.transform;
          }
          delete rec.shapeMeta;
          return rec;
        });
      }

      const content: Array<
        | { type: 'image'; data: string; mimeType: string }
        | { type: 'text'; text: string }
      > = [];

      if (includeImage && typeof snapshotBase64 === 'string' && snapshotBase64.length > 0) {
        const mimeMatch = snapshotBase64.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
        const detectedMimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
        const cleanBase64 = snapshotBase64.replace(/^data:image\/[^;]+;base64,/i, '');
        const ext =
          detectedMimeType === 'image/png'
            ? 'png'
            : detectedMimeType === 'image/webp'
              ? 'webp'
              : 'jpg';
        try {
          const snapshotPath = path.join(os.tmpdir(), `vectormotion-studio-preview.${ext}`);
          fs.writeFileSync(snapshotPath, Buffer.from(cleanBase64, 'base64'));
        } catch {
          // Non-fatal on restricted filesystems
        }
        content.push({
          type: 'image',
          data: cleanBase64,
          mimeType: detectedMimeType,
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(cleanMeta, null, 2),
      });

      return { content };
    }
  );

  studioServer.tool(
    'audit_seams',
    'Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, no external APIs). Reports 6 objective defect checks: OUT_OF_BOUNDS, STRAY_OR_EMPTY_PATH, INTRA_GROUP_OCCLUSION, CONTAINMENT_VIOLATION (high — clip-aware, rounded-rect & SVG A-arc aware check for elements tagged data-vm-inside="parentId" spilling outside parent silhouette), MITER_STEP_MISMATCH (medium — 2–30px vertical step mismatches at shared architectural/furniture corner edges; skips natural/organic layers, rounded cards, and elements/ancestors with `rotate(...)` transforms such as clock hands), and SLOPED_SURFACE_FLAT_SHADOW (medium — horizontal shadow ellipses crossing sloped planes). Pass `includeLayoutPrecision: true` to optionally attach the full `layoutPrecision` report in one call.',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .optional()
        .describe('Optional semantic group ID to inspect exclusively (omit to audit the entire target scene).'),
      includeLayoutPrecision: z
        .boolean()
        .optional()
        .describe('When true (default false), also attaches the deterministic `layoutPrecision` audit report (overflow, rounded corner bleed, flush underflow, center/grid drift, opt-in symmetry).'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args?.tabId);
      // Node-first execution: fetch SVG once and run Single-Source-of-Truth runSeamAudit directly in Node (~5ms)
      try {
        const docRes = await executeForTab<{
          svg?: string;
          name?: string;
          artboard?: { width?: number; height?: number; backgroundColor?: string };
        }>(
          { type: 'get_document_svg' },
          targetTabId,
          90_000,
          { suppressActivityEvent: true }
        );
        if (docRes.ok && typeof docRes.data?.svg === 'string' && docRes.data.svg.includes('<svg')) {
          const analysis = analyzeProjectSvgInNode({
            svgString: docRes.data.svg,
            documentName: docRes.data.name,
            width: docRes.data.artboard?.width,
            height: docRes.data.artboard?.height,
            backgroundColor: docRes.data.artboard?.backgroundColor,
            seamLayerId: args?.layerId,
          });
          const report: Record<string, unknown> = { ...analysis.seamReport };
          if (args?.includeLayoutPrecision === true) {
            report.layoutPrecision = analyzeLayoutPrecisionInNode({
              svgString: docRes.data.svg,
              width: analysis.width,
              height: analysis.height,
              options: args?.layerId ? { layerId: args.layerId } : undefined,
            });
          }
          return formatToolResult({ ok: true, data: report });
        }
      } catch {
        // Fallback smoothly to browser execution (e.g. mock test bridges without get_document_svg)
      }
      return formatToolResult(
        await executeForTab(
          {
            type: 'audit_seams',
            ...(args?.layerId ? { layerId: args.layerId } : {}),
            ...(args?.includeLayoutPrecision !== undefined
              ? { includeLayoutPrecision: args.includeLayoutPrecision }
              : {}),
          },
          targetTabId
        )
      );
    }
  );

  studioServer.tool(
    'run_stock_audit',
    'Run the commercial stock (Adobe Stock, Freepik & Shutterstock) and strict 100% Opaque Zero-<clipPath> EPS-10 compliance audit (Node-first ~5ms). Deterministically flags as blocking FAIL: `SEMI_TRANSPARENT_OPACITY` (ANY `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `rgba()`/`transparent`), `BLEND_MODE_EFFECT` (ANY `mix-blend-mode` + legacy `*_Screen`/`*_Multiply` IDs), `CLIP_OR_MASK_COMPLEXITY` (ANY `<clipPath>` or `clip-path`), `EPS10_RASTER_RISK` (`stop-opacity < 1`, translucent gradient groups, `<mask>`), `SVG_FILTER_EFFECT`, `SVG_USE_OR_SYMBOL` (`<use>`/`<symbol>`), `SVG_PATTERN_PAINT` (`<pattern>` paint servers), `EMBEDDED_RASTER_IMAGE`, `LIVE_TEXT_ELEMENT`, `OPEN_FILLED_PATH`, `EMPTY_PATH_GEOMETRY`, `BROKEN_URL_REF`. Flags commercial hygiene warnings (`WARN`): `GENERIC_LAYER_NAME` (`Layer_N`/`Group_N`, unnamed top-level `<g>`, duplicate `<g id>`), `STRAY_OR_ZERO_AREA_SHAPE` (1-point paths, `width=0`/`r=0`/zero-length lines), `UNPAINTED_GHOST_SHAPE` (no fill & no stroke), `OPEN_FILLED_POLYLINE` (Shutterstock open filled polyline), `RADIAL_GRADIENT_FOCAL_OFFSET`, `GRADIENT_STROKE_ON_PATH`, `REDUNDANT_WRAPPER_OR_LOOSE_SHADOW`, `ARTBOARD_BLEED_CLIP_OR_RECT`, `OUT_OF_BOUNDS_GEOMETRY`, and `LOOSE_ROOT_FRAGMENT`. Resolve all FAILs and warnings (0 FAIL / 0 WARN) before calling `export_clean_svg` or `batch_finalize_tabs`.',
    {
      ...OptionalTabIdField,
    },
    async ({ tabId }) => {
      const targetTabId = resolveTargetTabId(tabId);
      // Node-first execution: fetch SVG once and run Single-Source-of-Truth runStockAudit directly in Node (~5ms)
      try {
        const docRes = await executeForTab<{
          svg?: string;
          name?: string;
          artboard?: { width?: number; height?: number; backgroundColor?: string };
        }>(
          { type: 'get_document_svg' },
          targetTabId,
          90_000,
          { suppressActivityEvent: true }
        );
        if (docRes.ok && typeof docRes.data?.svg === 'string' && docRes.data.svg.includes('<svg')) {
          const analysis = analyzeProjectSvgInNode({
            svgString: docRes.data.svg,
            documentName: docRes.data.name,
            width: docRes.data.artboard?.width,
            height: docRes.data.artboard?.height,
            backgroundColor: docRes.data.artboard?.backgroundColor,
          });
          return formatToolResult({ ok: true, data: analysis.stockReport });
        }
      } catch {
        // Fallback smoothly to browser execution if bridge does not support get_document_svg
      }
      return formatToolResult(await executeForTab({ type: 'run_stock_audit' }, targetTabId));
    }
  );

  studioServer.tool(
    'flatten_for_illustrator',
    'LEGACY-MIGRATION UTILITY ONLY (new illustrations must be authored 100% opaque from the start): bake legacy semi-transparent fills/strokes, `stop-opacity < 1` gradient stops, and translucent `<g opacity < 1>` groups into 100% opaque `#RRGGBB` colors against a single global `canvasBgHex`, strip ALL `mix-blend-mode` attributes and SVG filters, and report `remainingRasterTriggers`. For multi-colored scenes, prefer `bake_layer_opaque` to pre-blend each layer against its exact local `targetBgHex` rather than flattening the whole canvas to one color.',
    {
      ...OptionalTabIdField,
      canvasBgHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      removeFilters: z.boolean().optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'flatten_for_illustrator', ...args }, tabId))
  );

  studioServer.tool(
    'export_clean_svg',
    'Export the target Vector document as a 100% opaque commercial Adobe Illustrator SVG (`backgroundMode: "solid"` default, exact nested semantic top-level group IDs, pure transforms, strictly ZERO `<clipPath>`, full hidden-element pruning including hidden leaves and inline CSS, pruned orphan `<defs>`, and stripped internal `data-vm-*` metadata). HARD-BLOCKED BY DEFAULT: refuses export (`isError: true`) if ANY stock audit `FAIL` remains (live transparency `opacity < 1`/`stop-opacity < 1`/`rgba()`, `mix-blend-mode`, `*_Screen`/`*_Multiply`, `<clipPath>`/`clip-path`, `<mask>`, `<filter>`, `<use>`/`<symbol>`, `<pattern>` paint servers, live `<text>`, embedded rasters, unclosed filled `<path>`, empty geometry, or broken `url(#...)`), unless `allowLegacyUnsafe: true` is explicitly passed for inspecting/archiving uncleaned legacy files. For multi-tab batches, prefer `batch_finalize_tabs`.',
    {
      ...OptionalTabIdField,
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      microstockEps10Safe: z
        .boolean()
        .optional()
        .describe('Legacy optional switch: when true, bakes all opacity/alpha stops opaque against canvas backgroundColor in addition to artboard clipping.'),
      flattenOpacity: z
        .boolean()
        .optional()
        .describe('Legacy optional switch: bake semi-transparent fills/stops opaque against the artboard background (defaults to false; author scenes 100% opaque or use `bake_layer_opaque` instead).'),
      includeHiddenLayers: z.boolean().optional(),
      clipToArtboard: z
        .boolean()
        .optional()
        .describe('Optional: clip overflowing top-level groups per-layer to exact `[0, width] x [0, height]` bounds (defaults strictly to true).'),
      allowLegacyUnsafe: z
        .boolean()
        .optional()
        .describe('Explicit override (default false): set true ONLY when intentionally exporting an uncleaned legacy file that still contains stock audit FAIL blockers.'),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(
        await executeForTab(
          {
            type: 'export_clean_svg',
            ...args,
            backgroundMode: args.backgroundMode ?? 'solid',
            microstockEps10Safe: args.microstockEps10Safe ?? false,
            flattenOpacity: args.flattenOpacity ?? Boolean(args.microstockEps10Safe),
            clipToArtboard: args.clipToArtboard ?? true,
            allowLegacyUnsafe: args.allowLegacyUnsafe ?? false,
          },
          tabId
        )
      )
  );

  // 4. Private Reusable Local Kit Tools (workspace/my-kit/)
  studioServer.tool(
    'save_to_kit',
    'Save an original reusable SVG component into the private local kit (workspace/my-kit/) as .svg + metadata .json, and notify the open Studio tab.',
    {
      id: z.string().min(1).max(80),
      name: z.string().min(1).max(120),
      category: z.string().min(1).max(60).optional(),
      tags: z.array(z.string()).optional(),
      svg: z.string().min(5),
      overwrite: z.boolean().optional(),
    },
    async ({ id, name, category, tags, svg, overwrite }) => {
      ensureKitDir();
      const safeId = sanitizeKitId(id);
      const svgPath = path.join(KIT_DIR, `${safeId}.svg`);
      const metaPath = path.join(KIT_DIR, `${safeId}.json`);
      if (fs.existsSync(svgPath) && !overwrite) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Kit item "${safeId}" already exists in workspace/my-kit/. Pass overwrite: true to replace it or choose a different id.`,
            },
          ],
        };
      }
      const metadata = {
        id: safeId,
        name,
        category: category || 'general',
        tags: tags || [],
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(svgPath, svg.trim() + '\n', 'utf8');
      fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');
      bridge.broadcast({ kind: 'kit_updated', id: safeId });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: true, ...metadata, svgPath }, null, 2),
          },
        ],
      };
    }
  );

  studioServer.tool(
    'list_kit',
    'List reusable SVG components saved in the private local kit (workspace/my-kit/) by scanning .svg files.',
    {
      category: z.string().optional(),
    },
    async ({ category }) => {
      ensureKitDir();
      const svgFiles = fs.readdirSync(KIT_DIR).filter((f) => f.endsWith('.svg'));
      const items = svgFiles
        .map((svgFile) => {
          const id = svgFile.slice(0, -4);
          const svgPath = path.join(KIT_DIR, svgFile);
          const metaPath = path.join(KIT_DIR, `${id}.json`);
          const stat = fs.statSync(svgPath);
          let meta: {
            id?: string;
            name?: string;
            category?: string;
            tags?: string[];
            updatedAt?: string;
          } = {};
          if (fs.existsSync(metaPath)) {
            try {
              meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as typeof meta;
            } catch {
              // ignore malformed meta
            }
          }
          return {
            id: meta.id || id,
            name: meta.name || id.replace(/_/g, ' '),
            category: meta.category || 'general',
            tags: Array.isArray(meta.tags) ? meta.tags : [],
            updatedAt: meta.updatedAt || stat.mtime.toISOString(),
          };
        })
        .filter((item) => !category || item.category === category)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ count: items.length, items }, null, 2),
          },
        ],
      };
    }
  );

  studioServer.tool(
    'insert_from_kit',
    'Insert a saved SVG component from workspace/my-kit/ onto the target Studio canvas as a layer (hoists <defs>, normalizes viewBox, and avoids duplicate IDs).',
    {
      ...OptionalTabIdField,
      id: z.string().min(1).max(80),
      layerId: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scaleX: NonZeroScaleSchema.optional(),
      scaleY: NonZeroScaleSchema.optional(),
    },
    async ({ tabId, id, layerId, parentId, x, y, scaleX, scaleY }) => {
      ensureKitDir();
      const safeId = sanitizeKitId(id);
      const svgPath = path.join(KIT_DIR, `${safeId}.svg`);
      const metaPath = path.join(KIT_DIR, `${safeId}.json`);
      if (!fs.existsSync(svgPath)) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Kit item "${safeId}" not found in workspace/my-kit/` }],
        };
      }
      const rawSvg = fs.readFileSync(svgPath, 'utf8');
      const uniqueSuffix = Date.now().toString(36).slice(-4);
      const { innerSvg, defsSvg } = parseKitSvg(rawSvg, `kit_${safeId}_${uniqueSuffix}`);
      let displayName = safeId;
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { name?: string };
          if (meta.name) displayName = meta.name;
        } catch {
          // ignore malformed meta
        }
      }
      const targetLayerId = layerId || `Kit_${safeId}_${uniqueSuffix}`;
      const transform =
        x !== undefined || y !== undefined || scaleX !== undefined || scaleY !== undefined
          ? { x, y, scaleX, scaleY }
          : undefined;
      return formatToolResult(
        await executeForTab(
          {
            type: 'upsert_layer',
            id: targetLayerId,
            name: displayName,
            ...(parentId ? { parentId } : {}),
            innerSvg,
            ...(defsSvg ? { defsSvg } : {}),
            transform,
          },
          tabId
        )
      );
    }
  );

  // =========================================================================
  // 5. AI Illustrator Vector Geometry & 0ms Perspective Toolkit
  // =========================================================================

  interface CanvasLayerLookup {
    id: string;
    name: string;
    parentId: string | null;
    innerSvg: string;
    outerSvg: string;
    referencedDefsSvg?: string;
    colors?: string[];
    boundingBox?: { x: number; y: number; width: number; height: number };
    transform?: {
      x: number;
      y: number;
      scaleX: number;
      scaleY: number;
      rotation: number;
      originX?: number;
      originY?: number;
    };
    inheritedTransformOffset?: GeometryTransformOffset;
  }

  function sampleHexColorFromLayer(layer?: CanvasLayerLookup): string | undefined {
    if (!layer) return undefined;
    const isHex = (v?: string): v is string =>
      Boolean(v && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v.trim()));
    const primary = extractPrimarySvgStyle(layer.innerSvg);
    if (isHex(primary.fill)) return primary.fill.trim();
    if (Array.isArray(layer.colors)) {
      const firstHex = layer.colors.find((c) => isHex(c));
      if (firstHex) return firstHex.trim();
    }
    if (layer.referencedDefsSvg) {
      const stopMatch = layer.referencedDefsSvg.match(
        /\bstop-color\s*=\s*["'](#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3}))["']/i
      );
      if (stopMatch && stopMatch[1]) return stopMatch[1].trim();
    }
    const fillHexMatch = layer.innerSvg.match(
      /\bfill\s*=\s*["'](#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3}))["']/i
    );
    if (fillHexMatch && fillHexMatch[1]) return fillHexMatch[1].trim();
    return undefined;
  }

  async function resolveTabArtboardSize(
    targetTabId?: string
  ): Promise<{ width: number; height: number } | undefined> {
    try {
      const tabsRes = await bridge.executeCommand<{
        tabs?: Array<{
          id?: string;
          tabId?: string;
          width?: number;
          height?: number;
          isActive?: boolean;
          active?: boolean;
        }>;
      }>({ type: 'list_document_tabs' });
      if (!tabsRes.ok || !Array.isArray(tabsRes.data?.tabs)) return undefined;
      const matched =
        (targetTabId
          ? tabsRes.data.tabs.find((t) => (t.id ?? t.tabId) === targetTabId)
          : undefined) ?? tabsRes.data.tabs.find((t) => Boolean(t.isActive ?? t.active)) ?? tabsRes.data.tabs[0];
      if (
        matched &&
        typeof matched.width === 'number' &&
        typeof matched.height === 'number' &&
        matched.width > 0 &&
        matched.height > 0
      ) {
        return { width: matched.width, height: matched.height };
      }
    } catch {
      // Non-fatal fallback
    }
    return undefined;
  }

  const PathInputSchema = z
    .object({
      layerId: z
        .string()
        .min(1)
        .optional()
        .describe('Existing Studio canvas layer ID to read live SVG geometry from.'),
      d: z
        .string()
        .min(1)
        .optional()
        .describe('Raw SVG path `d` attribute string.'),
      svg: z
        .string()
        .min(1)
        .optional()
        .describe('Raw SVG markup fragment (<path>, <rect>, <polygon>, <circle>, <g>, etc.).'),
    })
    .refine(
      (v) => Boolean(v.layerId || v.d || v.svg),
      'Provide at least one of `layerId`, `d`, or `svg`.'
    );

  const StyleOptionsSchema = z
    .object({
      fill: z.string().optional(),
      stroke: z.string().optional(),
      strokeWidth: z.number().min(0).optional(),
      opacity: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Legacy optional field: omit or keep 1 for 100% opaque EPS-10 compliance (opacity < 1 triggers blocking stock audit FAIL).'),
    })
    .optional();

  async function fetchCanvasLayer(layerId: string, tabId?: string): Promise<CanvasLayerLookup> {
    const res = await executeForTab<CanvasLayerLookup>(
      {
        type: 'get_layer_svg',
        layerId,
        includeChildren: true,
      },
      tabId
    );
    if (!res.ok || !res.data) {
      throw new Error(res.error || `Failed to read canvas layer "${layerId}".`);
    }
    return res.data;
  }

  async function resolvePathInput(
    input: {
      layerId?: string;
      d?: string;
      svg?: string;
    },
    tabId?: string
  ): Promise<{
    resolved: GeometryPathInput;
    inferredStyle: GeometryStyleOptions;
    canvasLayer?: CanvasLayerLookup;
  }> {
    if (input.layerId) {
      const layer = await fetchCanvasLayer(input.layerId, tabId);
      // outerSvg already includes the layer's own <g transform="...">;
      // apply only inheritedTransformOffset (parent group transforms) on top.
      return {
        resolved: {
          svg: layer.outerSvg || layer.innerSvg,
          transformOffset: layer.inheritedTransformOffset,
        },
        inferredStyle: extractPrimarySvgStyle(layer.innerSvg),
        canvasLayer: layer,
      };
    }
    return {
      resolved: { d: input.d, svg: input.svg },
      inferredStyle: extractPrimarySvgStyle(input.svg),
    };
  }

  async function optionalUpsertAndCleanup(params: {
    tabId?: string;
    targetLayerId?: string;
    targetName?: string;
    parentId?: string;
    role?: 'backdrop' | 'lighting' | 'foreground';
    innerSvg: string;
    defsSvg?: string;
    replaceSource?: boolean;
    sourceLayerIds?: string[];
  }): Promise<{
    upsertedLayerId?: string;
    deletedSourceLayerIds?: string[];
    upsertError?: string;
  }> {
    if (!params.targetLayerId) {
      return {};
    }
    const upsertRes = await executeForTab(
      {
        type: 'upsert_layer',
        id: params.targetLayerId,
        ...(params.targetName ? { name: params.targetName } : {}),
        ...(params.parentId ? { parentId: params.parentId } : {}),
        ...(params.role ? { role: params.role } : {}),
        innerSvg: params.innerSvg,
        ...(params.defsSvg ? { defsSvg: params.defsSvg } : {}),
      },
      params.tabId
    );
    if (!upsertRes.ok) {
      return { upsertError: upsertRes.error || `Failed to upsert "${params.targetLayerId}"` };
    }

    const deletedSourceLayerIds: string[] = [];
    if (params.replaceSource && params.sourceLayerIds && params.sourceLayerIds.length > 0) {
      const uniqueSources = Array.from(new Set(params.sourceLayerIds)).filter(
        (id) => id && id !== params.targetLayerId
      );
      for (const srcId of uniqueSources) {
        const delRes = await executeForTab(
          {
            type: 'delete_layer',
            layerId: srcId,
          },
          params.tabId
        );
        if (delRes.ok) deletedSourceLayerIds.push(srcId);
      }
    }

    return {
      upsertedLayerId: params.targetLayerId,
      ...(deletedSourceLayerIds.length > 0 ? { deletedSourceLayerIds } : {}),
    };
  }

  // 5.1 boolean_path
  studioServer.tool(
    'boolean_path',
    'Pure-JS Illustrator Pathfinder boolean operations (`unite`, `subtract`, `intersect`, `exclude`) across 2+ raw SVG paths or existing canvas layers. Returns clean closed SVG `<path>` + `d` + `bbox`, and optionally auto-upserts when `targetLayerId` is passed. `replaceSource` defaults strictly to false (non-destructive). WHEN TO USE: merging continuous organic, fluid, and structural systems (magma + overflowing lava, taproot + branch roots, tree trunks + branches, merged ducts/pipes, vessel/teapot/dallah + spout, mug + handle, hollow/outline icons) via `boolean_path(operation: "unite")` into ONE seamless contour with zero internal dividing stroke lines — then pair `boolean_path(unite)` -> `carve_shaded_region` to paint multi-zone colors, gradients, and form shadows strictly inside that unified outline (ZERO `<clipPath>`). Also use `subtract`/`intersect` for window/arch cutouts and cleanly trimming excess overhangs. WHEN NOT TO USE: open stroked linework (booleans require closed shapes).',
    {
      ...OptionalTabIdField,
      operation: z.enum(['unite', 'subtract', 'intersect', 'exclude']),
      inputs: z.array(PathInputSchema).min(2),
      style: StyleOptionsSchema,
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional layer ID to directly upsert the resulting path onto the Studio canvas.'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      replaceSource: z
        .boolean()
        .optional()
        .describe('Defaults strictly to false (non-destructive). When true (with targetLayerId), deletes source canvas layers referenced by layerId after upserting.'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const resolvedInputs: GeometryPathInput[] = [];
          const sourceLayerIds: string[] = [];
          let primaryInferredStyle: GeometryStyleOptions = {};

          for (let i = 0; i < args.inputs.length; i++) {
            const item = args.inputs[i];
            const res = await resolvePathInput(item, targetTabId);
            resolvedInputs.push(res.resolved);
            if (item.layerId) sourceLayerIds.push(item.layerId);
            if (i === 0) primaryInferredStyle = res.inferredStyle;
          }

          const mergedStyle: GeometryStyleOptions = {
            ...primaryInferredStyle,
            ...(args.style ?? {}),
          };
          const result = runBooleanPaths({
            operation: args.operation,
            inputs: resolvedInputs,
            style: mergedStyle,
          });

          // Never upsert an empty layer or delete source layers when a boolean produces empty geometry (e.g., disjoint intersect)
          if (!result.d) {
            return formatToolResult({
              ok: true,
              data: {
                operation: args.operation,
                ...result,
                empty: true,
                ...(args.targetLayerId
                  ? {
                      skippedUpsertReason:
                        'Boolean operation produced empty geometry; skipped canvas upsert and preserved source layers.',
                    }
                  : {}),
              },
            });
          }

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: args.replaceSource ?? false,
            sourceLayerIds,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({
            ok: true,
            data: {
              operation: args.operation,
              ...result,
              ...canvasSync,
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 5.1b clip_layer_to_artboard
  studioServer.tool(
    'clip_layer_to_artboard',
    'Geometrically trim/intersect overflowing vector geometry strictly inside the document artboard `[0, 0, width, height]` via Paper.js boolean intersection (ZERO `<clipPath>`, 100% EPS-10 compliant) on non-pattern documents (`isPattern !== true`), or on pattern documents when `forceOnPattern: true` is passed. Deletes shapes lying 100% off-artboard, preserves in-bounds shapes untouched, and expands/intersects overflowing strokes cleanly inside `[0, 0, width, height]`. Omit `layerId` to clip all overflowing top-level non-backdrop layers in one call. Skips non-destructively on seamless pattern documents (`isPattern: true`) unless `forceOnPattern: true` is explicitly set.',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe(
          'Optional layer ID to clip. When omitted, automatically targets all overflowing top-level non-backdrop layers.'
        ),
      mode: z
        .enum(['boolean', 'clipPath'])
        .optional()
        .describe(
          'Always executes pure Paper.js geometric boolean intersection (ZERO `<clipPath>`); retained for backward compatibility.'
        ),
      forceOnPattern: z
        .boolean()
        .optional()
        .describe(
          'Defaults to false. Set to true to allow clipping edge-crossing motifs strictly to `[0, 0, width, height]` even on `isPattern: true` documents.'
        ),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      const mode: 'boolean' | 'clipPath' = args.mode ?? 'boolean';

      return runSerialized(targetTabId, async () => {
        try {
          const inspectRes = await executeForTab<{
            artboard?: { width: number; height: number };
            isPattern?: boolean;
            layers?: Array<{
              id: string;
              name?: string;
              parentId?: string | null;
              role?: string;
            }>;
            boundingBoxes?: Array<{
              layerId: string;
              x: number;
              y: number;
              width: number;
              height: number;
            }>;
          }>(
            {
              type: 'inspect_scene',
              includeImage: false,
              includeLayerTree: true,
            },
            targetTabId,
            45_000,
            { suppressActivityEvent: true }
          );

          if (!inspectRes.ok || !inspectRes.data?.artboard) {
            return formatToolResult({
              ok: false,
              error: inspectRes.error || 'Failed to inspect document artboard before clipping.',
            });
          }

          const { artboard, isPattern, layers = [], boundingBoxes = [] } = inspectRes.data;

          if (isPattern === true && args.forceOnPattern !== true) {
            return formatToolResult({
              ok: true,
              data: {
                skipped: true,
                isPattern: true,
                artboard,
                reason:
                  'Document is a seamless pattern (isPattern: true); edge-crossing motifs are preserved intact and clipped cleanly at export. Pass forceOnPattern: true to clip on canvas anyway.',
              },
            });
          }

          const TOL = 1;
          const boxById = new Map(boundingBoxes.map((b) => [b.layerId, b]));
          let candidateLayerIds: string[];

          if (args.layerId) {
            candidateLayerIds = [args.layerId];
          } else {
            const topLevelNonBackdrops = layers.filter(
              (l) => !l.parentId && l.id !== 'BG_Backdrop' && l.role !== 'backdrop'
            );
            const hasMeasuredBoxes = boundingBoxes.some((b) => b.width > 0 || b.height > 0);
            if (hasMeasuredBoxes) {
              candidateLayerIds = topLevelNonBackdrops
                .filter((l) => {
                  const box = boxById.get(l.id);
                  if (!box || (box.width <= 0 && box.height <= 0)) return false;
                  return (
                    box.x < -TOL ||
                    box.y < -TOL ||
                    box.x + box.width > artboard.width + TOL ||
                    box.y + box.height > artboard.height + TOL
                  );
                })
                .map((l) => l.id);
            } else {
              // Headless fallback when DOM boundingBoxes are unavailable: inspect all top-level non-backdrops
              candidateLayerIds = topLevelNonBackdrops.map((l) => l.id);
            }
          }

          const processedLayers: Array<{
            layerId: string;
            changed: boolean;
            clippedShapeCount: number;
            removedShapeCount: number;
            preservedShapeCount: number;
            fallbackClipPathCount: number;
          }> = [];
          let totalShapesClipped = 0;
          let totalShapesRemoved = 0;
          let totalShapesPreserved = 0;
          let lastAuditStatus: unknown = undefined;
          let anyChanged = false;

          for (const lid of candidateLayerIds) {
            const detailsRes = await executeForTab<{
              id: string;
              name?: string;
              parentId?: string | null;
              role?: string;
              outerSvg?: string;
              transform?: Record<string, unknown>;
              inheritedTransformOffset?: GeometryTransformOffset;
            }>(
              { type: 'get_layer_svg', layerId: lid, includeChildren: false },
              targetTabId,
              30_000,
              { suppressActivityEvent: true }
            );

            if (!detailsRes.ok || !detailsRes.data?.outerSvg) {
              if (args.layerId) {
                return formatToolResult({
                  ok: false,
                  error: detailsRes.error || `Layer "${lid}" not found for artboard clipping.`,
                });
              }
              continue;
            }

            const clipResult = clipSvgLayerToArtboard({
              layerOuterSvg: detailsRes.data.outerSvg,
              artboard,
              mode,
              clipIdPrefix: lid,
              ...(detailsRes.data.inheritedTransformOffset
                ? { inheritedTransformOffset: detailsRes.data.inheritedTransformOffset }
                : {}),
            });

            if (clipResult.changed) {
              const upsertRes = await executeForTab<{ auditStatus?: unknown }>(
                {
                  type: 'upsert_layer',
                  id: lid,
                  ...(detailsRes.data.name ? { name: detailsRes.data.name } : {}),
                  ...(detailsRes.data.parentId ? { parentId: detailsRes.data.parentId } : {}),
                  ...(detailsRes.data.role ? { role: detailsRes.data.role } : {}),
                  innerSvg: clipResult.innerSvg,
                  ...(clipResult.defsSvg ? { defsSvg: clipResult.defsSvg } : {}),
                  ...(detailsRes.data.transform ? { transform: detailsRes.data.transform } : {}),
                },
                targetTabId,
                45_000,
                { suppressActivityEvent: true }
              );
              if (!upsertRes.ok) {
                return formatToolResult({
                  ok: false,
                  error: `Failed to save clipped layer "${lid}": ${upsertRes.error || 'Unknown error'}`,
                });
              }
              lastAuditStatus = upsertRes.data?.auditStatus;
              anyChanged = true;
            }

            processedLayers.push({
              layerId: lid,
              changed: clipResult.changed,
              clippedShapeCount: clipResult.clippedShapeCount,
              removedShapeCount: clipResult.removedShapeCount,
              preservedShapeCount: clipResult.preservedShapeCount,
              fallbackClipPathCount: clipResult.fallbackClipPathCount,
            });
            totalShapesClipped += clipResult.clippedShapeCount;
            totalShapesRemoved += clipResult.removedShapeCount;
            totalShapesPreserved += clipResult.preservedShapeCount;
          }

          if (anyChanged && targetTabId) {
            emitBridgeTabActivity(targetTabId, 'clip_layer_to_artboard');
          }

          return formatToolResult({
            ok: true,
            data: {
              mode,
              artboard,
              clippedLayerCount: processedLayers.filter((p) => p.changed).length,
              totalShapesClipped,
              totalShapesRemoved,
              totalShapesPreserved,
              processedLayers,
              ...(lastAuditStatus !== undefined ? { auditStatus: lastAuditStatus } : {}),
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 5.2 round_and_offset
  studioServer.tool(
    'round_and_offset',
    'Round sharp polygon/path corners by `cornerRadius` (clamped safely on acute corners) and/or generate parallel outer (`+`) or inner (`-`) offset paths for bevels, frames, and wall thickness with zero outward corner overshoot. Returns clean `<path>` + `d` + `bbox`; optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false. WHEN TO USE: chamfered/rounded architectural frames, inset borders, plaques, and thickened outlines. WHEN NOT TO USE: smooth freeform curves through control points (use `spline_path`).',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      cornerRadius: z.number().min(0).max(2000).optional(),
      offsetDistance: z
        .number()
        .min(-2000)
        .max(2000)
        .optional()
        .describe('Positive expands outward; negative insets inward.'),
      join: z.enum(['round', 'miter', 'bevel']).optional(),
      miterLimit: z.number().min(1).max(100).optional(),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      replaceSource: z
        .boolean()
        .optional()
        .describe('Defaults strictly to false (non-destructive).'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle } = await resolvePathInput(args.input, targetTabId);
          const result = runRoundAndOffset({
            input: resolved,
            cornerRadius: args.cornerRadius,
            offsetDistance: args.offsetDistance,
            join: args.join,
            miterLimit: args.miterLimit,
            style: { ...inferredStyle, ...(args.style ?? {}) },
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: args.replaceSource ?? false,
            sourceLayerIds: args.input.layerId ? [args.input.layerId] : [],
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 5.3 project_shadow (Canonical Shadow Tool — Explicit Known Receiver Required, ZERO Fake #E2E8F0 Fallback)
  studioServer.tool(
    'project_shadow',
    'Canonical shadow tool for 100% OPAQUE EPS-10 cast shadows and contact AO anchored flush to a flat or sloped baseline. STRICT KNOWN-BACKGROUND CONTRACT: always requires an explicit opaque receiving surface via `surfaceColor: "#RRGGBB"` OR a resolvable `receiverLayerId` / `receiverLayerIds` / `clipToLayerId` — hard-fails with `UNSUPPORTED_UNKNOWN_BACKGROUND` instead of fabricating fake transparency over `#E2E8F0`. RECEIVER-BAKED MODE (recommended for lit, gradient, or tiled/seam receivers): pass `receiverLayerId` or `receiverLayerIds` with `shadowType: "cast" | "contact" | "both"`, `softnessPx`, and optional `contact`; recomputes atomically from preserved original receiver geometry/paint (`base -> lights[] -> shadows[]`) keeping disconnected seams separate (zero `unary_union` inflation). Preview with `apply: false` (default in receiver-baked mode); commit atomically with `apply: true`. Returns compact stats (no raw SVG dump in receiver-baked mode). LEGACY SEPARATE-LAYER MODE: pass `targetLayerId` with `surfaceColor` or `clipToLayerId` (keeps all existing compatibility params including `preserveTexture`, `textureLinesLayerId`, `baseline`, `clipPolygon`, `mode: "reflection"`).',
    {
      ...OptionalTabIdField,
      source: PathInputSchema,
      receiverLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Receiver layer ID to bake cast/contact shadow directly onto using preserved original geometry/paint (`base -> lights[] -> shadows[]`).'),
      receiverLayerIds: z
        .array(z.string().min(1).max(80))
        .min(1)
        .max(20)
        .optional()
        .describe('Multiple receiver layer IDs (e.g. floor + separate unmerged seam layers) to bake atomically in one call.'),
      shadowId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Stable shadow effect ID for idempotent replacement on receiver layer(s).'),
      shadowType: z
        .enum(['cast', 'contact', 'both'])
        .optional()
        .describe('Shadow composition in receiver-baked mode: "cast", "contact", or "both" (default "both" when receiverLayerId(s) provided).'),
      softnessPx: z
        .number()
        .min(0)
        .max(300)
        .optional()
        .describe('Gaussian penumbra softness in px for receiver-baked cast shadows (default 26).'),
      contact: z
        .object({
          cx: z.number().optional(),
          cy: z.number().optional(),
          rx: z.number().positive().optional(),
          ry: z.number().positive().optional(),
          color: z.string().optional(),
          strength: z.number().min(0).max(1).optional(),
          cutoffSigma: z.number().min(0.6).max(6).optional(),
        })
        .optional()
        .describe('Optional contact AO ellipse override in receiver-baked mode (auto-centered at source base anchor if omitted).'),
      replaceShadows: z
        .boolean()
        .optional()
        .describe('When true in receiver-baked mode, replaces all existing shadow effects on the receiver(s) (lights preserved).'),
      removeEffectIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Optional effect IDs to remove from receiver(s) before recomputing.'),
      clearEffects: z
        .boolean()
        .optional()
        .describe('When true in receiver-baked mode, restores original unbaked receiver geometry/paint.'),
      budget: z
        .object({
          maxPaths: z.number().int().min(1).optional(),
          maxGradientDefs: z.number().int().min(1).optional(),
          maxAnchors: z.number().int().min(4).optional(),
          maxEstimatedSvgBytes: z.number().int().min(1024).optional(),
          maxSampleEvaluations: z.number().int().min(16).optional(),
          minRowHeightPx: z.number().min(0.1).max(18).optional(),
          maxRowHeightPx: z.number().min(0.5).max(120).optional(),
          coarseTolRgb: z.number().min(0.25).max(20).optional(),
          localTolRgb: z.number().min(0.25).max(10).optional(),
          stopPruneErrRgb: z.number().min(0.2).max(8).optional(),
          uniformXIntervals: z.number().int().min(8).max(128).optional(),
        })
        .optional()
        .describe('Optional EPS-aware complexity budget caps (fails explicitly with BUDGET_EXCEEDED, never degrades silently).'),
      apply: z
        .boolean()
        .optional()
        .describe('Receiver-baked mode defaults to `false` (non-mutating preview/validation). Pass `apply: true` to commit atomically. Legacy separate-layer mode applies when `targetLayerId` is passed and `apply !== false`.'),
      mode: z.enum(['cast', 'reflection']).optional(),
      baselineY: z
        .number()
        .optional()
        .describe('Horizontal ground/floor Y coordinate (defaults to source bottom Y).'),
      baseline: z
        .object({
          x1: z.number(),
          y1: z.number(),
          x2: z.number(),
          y2: z.number(),
        })
        .optional()
        .describe('Optional sloped surface baseline segment `(x1,y1)->(x2,y2)` instead of flat baselineY.'),
      lightAngleDeg: z
        .number()
        .min(-80)
        .max(80)
        .optional()
        .describe('Horizontal skew/cast light angle in degrees (positive casts right, negative casts left).'),
      stretch: z
        .number()
        .min(0.05)
        .max(3.5)
        .optional()
        .describe('Vertical squash/stretch factor along the receiving plane (default 0.45).'),
      direction: z.enum(['down', 'up']).optional(),
      fill: z.string().optional().describe('Shadow fill color (default #0B1220).'),
      opacity: z.number().min(0.02).max(1).optional().describe('Peak shadow baking strength near the contact base (default 0.28; pre-blended into 100% opaque hex stops, never emitted as live alpha).'),
      blendMode: z
        .enum(['multiply', 'opaque', 'alpha'])
        .optional()
        .describe('Legacy optional compatibility parameter (always defaults to `"opaque"`). All outputs are baked in strict 100% opaque EPS-10 mode with ZERO `mix-blend-mode` and ZERO `opacity < 1`.'),
      surfaceColor: z
        .string()
        .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
        .optional()
        .describe('Explicit opaque `#RRGGBB` color of the receiving surface (required unless `receiverLayerId` / `receiverLayerIds` / `clipToLayerId` resolves a known opaque surface).'),
      softFalloff: z
        .boolean()
        .optional()
        .describe('When true (default for mode="cast"), emits a directional `userSpaceOnUse` 100% opaque `<linearGradient>` fading cleanly to `surfaceColor`.'),
      contactBoost: z
        .boolean()
        .optional()
        .describe('When true (defaults to false), adds a secondary tighter contact-occlusion core along the base anchor in legacy separate-layer mode.'),
      clipToLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional existing Studio layer ID whose united silhouette clips the projected shadow (also auto-samples `surfaceColor` when omitted).'),
      clipPolygon: z
        .array(z.object({ x: z.number(), y: z.number() }))
        .min(3)
        .optional()
        .describe('Optional polygon vertices [{x, y}, ...] clipping the projected shadow strictly inside the receiving surface.'),
      preserveTexture: z
        .boolean()
        .optional()
        .describe('Legacy optional (default false): extracts intersecting seams/textures from `textureLinesLayerId`, trims via Paper.js, and darkens.'),
      textureLinesLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional Studio layer ID containing ONLY surface texture lines/seams (seams-only-layer, never a full floor/deck base slab) for legacy `preserveTexture: true`.'),
      textureDarkenFactor: z
        .number()
        .min(0.05)
        .max(0.85)
        .optional()
        .describe('Optional darkening strength applied to cloned texture elements when `preserveTexture: true` (default 0.28).'),
      style: StyleOptionsSchema,
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Legacy separate shadow layer ID to upsert onto the canvas.'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Parent prop group ID so a separate shadow layer nests cleanly inside the prop `<g>`.'),
      insertBelowSource: z
        .boolean()
        .optional()
        .describe('When true (default) and both targetLayerId and source.layerId are provided, moves the shadow layer directly beneath the source layer.'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const receiverIds = Array.from(
            new Set([
              ...(args.receiverLayerIds ?? []),
              ...(args.receiverLayerId ? [args.receiverLayerId] : []),
            ])
          );

          // ---- PATH A: Receiver-Baked Analytical Shadow Mode (shared sRGB engine) ----
          if (receiverIds.length > 0) {
            const artboardBounds = await resolveTabArtboardSize(targetTabId);
            const shouldApply = args.apply === true;
            const shadowType = args.shadowType ?? 'both';
            const shadowBaseId = (args.shadowId ?? (args.source.layerId ? `shd_${args.source.layerId}` : 'shd_cast')).trim();
            const shadowColor = args.fill ?? args.style?.fill ?? '#27364F';
            const shadowStrength = args.opacity ?? args.style?.opacity ?? 0.54;
            const incomingShadows: ShadowEffectSpec[] = [];

            if (!args.clearEffects) {
              const { resolved, canvasLayer } = await resolvePathInput(args.source, targetTabId);
              const projSurfaceHex = args.surfaceColor ?? '#000000';
              const proj = runProjectShadow({
                source: resolved,
                mode: 'cast',
                baselineY: args.baselineY,
                baseline: args.baseline,
                lightAngleDeg: args.lightAngleDeg,
                stretch: args.stretch,
                direction: args.direction,
                fill: shadowColor,
                opacity: shadowStrength,
                surfaceColor: projSurfaceHex,
                softFalloff: false,
                artboard: artboardBounds,
              });

              if (shadowType === 'cast' || shadowType === 'both') {
                const poly = proj.d ? samplePathDToPolygon(proj.d) : [];
                if (poly.length >= 3) {
                  incomingShadows.push({
                    id: `${shadowBaseId}_cast`,
                    kind: 'cast',
                    polygon: poly,
                    softnessPx: args.softnessPx ?? 26,
                    color: shadowColor,
                    strength: shadowStrength,
                  });
                }
              }

              if (shadowType === 'contact' || shadowType === 'both') {
                const sb = canvasLayer?.boundingBox ?? proj.bbox;
                const cx = args.contact?.cx ?? sb.x + sb.width * 0.5;
                const cy = args.contact?.cy ?? args.baselineY ?? proj.baselineY;
                const rx = args.contact?.rx ?? Math.max(12, sb.width * 0.5);
                const ry = args.contact?.ry ?? Math.max(8, sb.width * 0.14);
                incomingShadows.push({
                  id: `${shadowBaseId}_contact`,
                  kind: 'contact',
                  cx,
                  cy,
                  rx,
                  ry,
                  color: args.contact?.color ?? '#1A263C',
                  strength: args.contact?.strength ?? Math.min(1, shadowStrength + 0.04),
                  cutoffSigma: args.contact?.cutoffSigma ?? 3,
                });
              }
            }

            // Phase 1: Fetch, validate & bake ALL receivers strictly in memory under server-owned hard ceilings
            const receiverInputs = [];
            for (const rid of receiverIds) {
              const receiverLayer = await fetchCanvasLayer(rid, targetTabId);
              receiverInputs.push({
                receiverLayerId: rid,
                currentInnerSvg: receiverLayer.innerSvg,
                currentReferencedDefsSvg: receiverLayer.referencedDefsSvg,
              });
            }
            const bakedResults = bakeReceiversAtomically(receiverInputs, {
              updateShadows: incomingShadows,
              replaceShadows: args.replaceShadows,
              removeEffectIds: args.removeEffectIds,
              clearEffects: args.clearEffects,
              artboard: artboardBounds,
              budget: args.budget,
            });

            // Phase 2: Commit atomically only when apply === true
            if (shouldApply) {
              const combinedDefs = bakedResults.map((b) => b.defsSvg).filter(Boolean).join('\n');
              const removeDefIds = Array.from(new Set(bakedResults.flatMap((b) => b.removeDefIds)));
              const patchRes = await executeForTab<{
                prunedDefsCount?: number;
                auditStatus?: unknown;
              }>(
                {
                  type: 'batch_upsert_layers',
                  layers: bakedResults.map((b) => ({
                    id: b.receiverLayerId,
                    innerSvg: b.innerSvg,
                  })),
                  ...(combinedDefs ? { defsSvg: combinedDefs } : {}),
                  ...(removeDefIds.length > 0 ? { removeDefIds } : {}),
                  pruneUnusedDefs: true,
                },
                targetTabId,
                90_000
              );
              if (!patchRes.ok) {
                return formatToolResult({
                  ok: false,
                  error: patchRes.error || 'Failed to apply receiver-baked shadow atomically.',
                });
              }
            }

            return formatToolResult({
              ok: true,
              data: {
                applied: shouldApply,
                mode: 'receiver-baked',
                shadowType,
                totalPathCount: bakedResults.reduce((s, b) => s + b.pathCount, 0),
                totalGradientCount: bakedResults.reduce((s, b) => s + b.gradientCount, 0),
                totalAnchorCount: bakedResults.reduce((s, b) => s + b.anchorCount, 0),
                totalSampleEvaluations: bakedResults.reduce((s, b) => s + b.sampleEvaluations, 0),
                receivers: bakedResults.map((b) => ({
                  receiverLayerId: b.receiverLayerId,
                  mode: b.mode,
                  pathCount: b.pathCount,
                  gradientCount: b.gradientCount,
                  anchorCount: b.anchorCount,
                  estimatedSvgBytes: b.estimatedSvgBytes,
                  lightCount: b.lightCount,
                  shadowCount: b.shadowCount,
                  removedDefCount: b.removeDefIds.length,
                  errorMetrics: b.errorMetrics,
                  warnings: b.warnings,
                })),
              },
            });
          }

          // ---- PATH B: Legacy Separate Shadow Layer Mode (Explicit Known Background Enforced) ----
          const { resolved, canvasLayer } = await resolvePathInput(args.source, targetTabId);
          let clipInput: GeometryPathInput | undefined;
          let sampledClipSurfaceHex: string | undefined;
          if (!args.clipPolygon && args.clipToLayerId) {
            const clipRes = await resolvePathInput({ layerId: args.clipToLayerId }, targetTabId);
            clipInput = clipRes.resolved;
            if (!args.surfaceColor) {
              sampledClipSurfaceHex = sampleHexColorFromLayer(clipRes.canvasLayer);
            }
          }

          let textureLayerSvg: string | undefined;
          let textureReferencedDefsSvg: string | undefined;
          if (args.preserveTexture && args.textureLinesLayerId) {
            const texLayer = await fetchCanvasLayer(args.textureLinesLayerId, targetTabId);
            textureLayerSvg = texLayer.outerSvg || texLayer.innerSvg;
            textureReferencedDefsSvg = texLayer.referencedDefsSvg;
          }

          const resolvedSurfaceColor = args.surfaceColor ?? sampledClipSurfaceHex;
          if (!resolvedSurfaceColor) {
            return formatToolResult({
              ok: false,
              error:
                'UNSUPPORTED_UNKNOWN_BACKGROUND: project_shadow requires a known opaque receiving surface (`surfaceColor: "#RRGGBB"`, `receiverLayerId`, or a solid `clipToLayerId`). Refusing to fabricate transparency against a fake default background.',
            });
          }

          const artboardBounds = await resolveTabArtboardSize(targetTabId);

          const result = runProjectShadow({
            source: resolved,
            mode: args.mode,
            baselineY: args.baselineY,
            baseline: args.baseline,
            lightAngleDeg: args.lightAngleDeg,
            stretch: args.stretch,
            direction: args.direction,
            fill: args.fill ?? args.style?.fill,
            opacity: args.opacity ?? args.style?.opacity,
            surfaceColor: resolvedSurfaceColor,
            blendMode: args.blendMode ?? 'opaque',
            softFalloff: args.softFalloff,
            contactBoost: args.contactBoost,
            gradientIdPrefix: args.targetLayerId ? `shd_${args.targetLayerId}` : undefined,
            clipPolygon: args.clipPolygon,
            clipInput,
            preserveTexture: args.preserveTexture,
            textureLayerSvg,
            textureReferencedDefsSvg,
            textureDarkenFactor: args.textureDarkenFactor,
            artboard: artboardBounds,
          });

          if (!result.d) {
            return formatToolResult({
              ok: true,
              data: {
                ...result,
                ...(args.targetLayerId
                  ? {
                      skippedUpsertReason:
                        'Projected shadow fell completely outside the clip surface; skipped canvas upsert.',
                    }
                  : {}),
              },
            });
          }

          let upsertedLayerId: string | undefined;
          let orderedBelowSource = false;

          if (args.targetLayerId && args.apply !== false) {
            const parentId = args.parentId ?? canvasLayer?.parentId ?? undefined;
            const upsertRes = await executeForTab(
              {
                type: 'upsert_layer',
                id: args.targetLayerId,
                ...(args.targetName ? { name: args.targetName } : {}),
                ...(parentId ? { parentId } : {}),
                role: 'lighting',
                innerSvg: result.svg,
                ...(result.defsSvg ? { defsSvg: result.defsSvg } : {}),
              },
              targetTabId
            );
            if (!upsertRes.ok) {
              return formatToolResult({
                ok: false,
                error: upsertRes.error || `Failed to upsert shadow layer "${args.targetLayerId}"`,
              });
            }
            upsertedLayerId = args.targetLayerId;

            const shouldInsertBelow = args.insertBelowSource ?? true;
            if (shouldInsertBelow && args.source.layerId && args.source.layerId !== args.targetLayerId) {
              const moveRes = await executeForTab(
                {
                  type: 'move_layer_in_tree',
                  sourceLayerId: args.targetLayerId,
                  targetLayerId: args.source.layerId,
                  position: 'before',
                },
                targetTabId
              );
              orderedBelowSource = moveRes.ok;
            }
          }

          return formatToolResult({
            ok: true,
            data: {
              ...result,
              ...(upsertedLayerId ? { upsertedLayerId, orderedBelowSource } : {}),
            },
          });
        } catch (err) {
          const code = err instanceof ColorCompositingError ? `${err.code}: ` : '';
          return formatToolResult({
            ok: false,
            error: `${code}${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });
    }
  );

  // 5.4 mirror_and_array
  studioServer.tool(
    'mirror_and_array',
    'Mirror-unite half-paths along a vertical/horizontal axis for exact bilateral symmetry, mirror-copy, or generate repeating linear / 1-point harmonic perspective arrays (shutters, tiles, arches, ceiling beams). Optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false. WHEN TO USE: symmetric emblems/furniture, fence posts, columns, receding lamp posts, or evenly spaced window bays. WHEN NOT TO USE: wrapping patterns around a cylinder (use `wrap_to_cylinder`).',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      mode: z.enum(['mirror_unite', 'mirror_copy', 'linear_array', 'perspective_array']),
      axis: z.enum(['vertical', 'horizontal']).optional(),
      axisCoord: z.number().optional(),
      count: z.number().int().min(2).max(100).optional(),
      dx: z.number().optional(),
      dy: z.number().optional(),
      startAnchor: z.object({ x: z.number(), y: z.number() }).optional(),
      endAnchor: z.object({ x: z.number(), y: z.number() }).optional(),
      vp: z.object({ x: z.number(), y: z.number() }).optional(),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      replaceSource: z
        .boolean()
        .optional()
        .describe('Defaults strictly to false (non-destructive).'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle } = await resolvePathInput(args.input, targetTabId);
          const result = runMirrorAndArray({
            input: resolved,
            mode: args.mode,
            axis: args.axis,
            axisCoord: args.axisCoord,
            count: args.count,
            dx: args.dx,
            dy: args.dy,
            startAnchor: args.startAnchor,
            endAnchor: args.endAnchor,
            vp: args.vp,
            style: { ...inferredStyle, ...(args.style ?? {}) },
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: args.replaceSource ?? false,
            sourceLayerIds: args.input.layerId ? [args.input.layerId] : [],
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({
            ok: true,
            data: {
              mode: args.mode,
              ...result,
              ...canvasSync,
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 5.5 expand_stroke
  studioServer.tool(
    'expand_stroke',
    'Convert stroked SVG paths/lines/curves into clean closed filled vector `<path>` silhouettes (Illustrator Expand Stroke). Optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false. WHEN TO USE: turning bold line art, frames, neon tubes, or uniform ribbons into clean filled paths for boolean operations or gradient fills. WHEN NOT TO USE: tapered variable-width curves (use `spline_path` with `startWidth`/`endWidth` + `expandToFilledShape: true`).',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      strokeWidth: z.number().positive().max(2000),
      cap: z.enum(['butt', 'round', 'square']).optional(),
      join: z.enum(['round', 'miter', 'bevel']).optional(),
      miterLimit: z.number().min(1).max(100).optional(),
      fill: z.string().optional(),
      opacity: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Legacy optional field: omit or keep 1 for 100% opaque EPS-10 compliance (opacity < 1 triggers blocking stock audit FAIL).'),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      replaceSource: z
        .boolean()
        .optional()
        .describe('Defaults strictly to false (non-destructive).'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle } = await resolvePathInput(args.input, targetTabId);
          const result = runExpandStroke({
            input: resolved,
            strokeWidth: args.strokeWidth,
            cap: args.cap,
            join: args.join,
            miterLimit: args.miterLimit,
            fill: args.fill ?? args.style?.fill ?? inferredStyle.stroke ?? inferredStyle.fill,
            opacity: args.opacity ?? args.style?.opacity ?? inferredStyle.opacity,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: args.replaceSource ?? false,
            sourceLayerIds: args.input.layerId ? [args.input.layerId] : [],
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 5.6 create_perspective_box
  studioServer.tool(
    'create_perspective_box',
    'OPTIONAL structural helper (never mandatory, and never intended to restrict creative styling or force flat/sealed cubes): 0ms 1-point perspective architectural box/shelf/beam generator. Given vanishing point `vp: {x, y}` and `frontFace: {x, y, width, height}`, returns exact visible-face polygons (auto-culling hidden back/end caps), exact surface line equations `y(x) = m*x + b`, `topCenterLine` (mid-depth tabletop mount line when below eye), horizontal `primaryMountPlane` when `aboveEye: true`, `skewDeg`, and `data-vm-plane`/`data-vm-above-eye`/`data-vm-vp` tags for downstream `mount_on_plane` calls. Set `autoGradient: true` for subtle editorial EPS-10 depth gradients (14–16% lightness shift per visible face, auto-hoisted to `<defs>`). Optionally auto-upserts via `targetLayerId`. WHEN TO USE: optionally scaffolding 1-point rooms, shelves, tables, beams, or cabinetry facing the viewer. WHEN NOT TO USE: 2-point angled corner buildings/furniture (use `create_2pt_perspective_box` or draw custom Bézier architecture directly).',
    {
      ...OptionalTabIdField,
      vp: z.object({ x: z.number(), y: z.number() }),
      frontFace: z.object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      depthRatio: z
        .number()
        .min(0.02)
        .max(0.95)
        .optional()
        .describe('Fraction of distance toward the vanishing point (0.02..0.95, default 0.25).'),
      depthPx: z
        .number()
        .positive()
        .optional()
        .describe('Alternative receding depth in pixels along the ray toward `vp`.'),
      thickness: z
        .number()
        .positive()
        .optional()
        .describe('Optional inner frame/recess wall thickness on the front face.'),
      colors: z
        .object({
          front: z.string().optional(),
          top: z.string().optional(),
          bottom: z.string().optional(),
          left: z.string().optional(),
          right: z.string().optional(),
          inner: z.string().optional(),
        })
        .optional(),
      autoGradient: z
        .boolean()
        .optional()
        .describe('When true, shades each visible face with a subtle editorial EPS-10 <linearGradient> (14-16% lightness shift) hoisted to <defs>. Defaults to false for flat solid faces.'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const result = createPerspectiveBox({
          vp: args.vp,
          frontFace: args.frontFace,
          depthRatio: args.depthRatio,
          depthPx: args.depthPx,
          thickness: args.thickness,
          colors: args.colors,
          autoGradient: args.autoGradient,
          gradientIdPrefix: args.targetLayerId ? `pbox_${args.targetLayerId}` : undefined,
        });

        const canvasSync = await optionalUpsertAndCleanup({
          tabId: targetTabId,
          targetLayerId: args.targetLayerId,
          targetName: args.targetName,
          parentId: args.parentId,
          innerSvg: result.svg,
          defsSvg: result.defsSvg,
        });

        if (canvasSync.upsertError) {
          return formatToolResult({ ok: false, error: canvasSync.upsertError });
        }

        return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 5.7 get_layer_anchors
  studioServer.tool(
    'get_layer_anchors',
    'Query exact 9-point bounding box anchors (topLeft, topCenter, topRight, centerLeft, center, centerRight, bottomLeft, bottomCenter, bottomRight), optional `topCenterLine`, and deduplicated embedded `data-vm-plane` surface equations (accurately preserving `aboveEye` from `data-vm-above-eye`/`data-vm-vp`) for an existing Studio canvas layer. WHEN TO USE: snapping props flush onto existing shelves, tables, or walls via `mount_on_plane`.',
    {
      ...OptionalTabIdField,
      layerId: z.string().min(1),
    },
    async ({ tabId, layerId }) => {
      try {
        const layer = await fetchCanvasLayer(layerId, tabId);
        if (!layer.boundingBox) {
          return formatToolResult({
            ok: false,
            error: `Layer "${layerId}" has no measurable bounding box on the canvas.`,
          });
        }
        const anchors = computeLayerAnchors(layer.boundingBox, layer.innerSvg);
        return formatToolResult({
          ok: true,
          data: {
            layerId: layer.id,
            name: layer.name,
            parentId: layer.parentId,
            ...anchors,
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 5.7b sample_path_points (read-only)
  studioServer.tool(
    'sample_path_points',
    '100% read-only, pure-JS (0ms) geometry sampler that evaluates exact artboard-coordinate points, forward tangent angles (`tangentAngleDeg`), and right-hand perpendicular normal angles (`normalAngleDeg = tangentAngleDeg + 90` in SVG Y-down coordinates) along cubic Bézier, polyline, polygon, rect, circle, or ellipse paths (automatically applying layer & parent transforms when `layerId` is passed). Supports sampling along cumulative arc length via `tValues` (clamped to [0..1]) or `count` (with optional 0-based `pathIndex` for multi-path layers), and/or projecting `nearestTo` target points onto the true path boundary. Never mutates the canvas. WHEN TO USE: Reading exact attachment points on curved branches/stems (for leaves, flowers, fruits), curved vessel walls (for handles, spouts), or polygon/octagon edges (for circuit pins, wires, connectors) — instead of guessing from rectangular bounding boxes. When attaching open stroked internal dividers (e.g., cup wave/water line) to a stroked outer wall, inset endpoints inward by `strokeWidth / 2` from the sampled boundary point so round caps never poke past the outer wall. WHEN NOT TO USE: Simple axis-aligned rectangles or flat horizontal shelves where `get_layer_anchors` is already exact.',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      pathIndex: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Optional 0-based subpath index when `input` contains multiple paths; omit to concatenate all subpaths by cumulative arc length.'),
      tValues: z
        .array(z.number())
        .min(1)
        .max(200)
        .optional()
        .describe('Normalized arc-length parameters in [0..1] to sample along the path (values outside [0..1] are clamped).'),
      count: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('Uniformly sample `count` points along total arc length (ignored if `tValues` is provided).'),
      nearestTo: z
        .array(
          z.object({
            x: z.number(),
            y: z.number(),
          })
        )
        .min(1)
        .max(100)
        .optional()
        .describe('Artboard query points `{ x, y }` to project onto the exact closest point on the path boundary.'),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const { resolved, canvasLayer } = await resolvePathInput(args.input, targetTabId);
        const result = runSamplePathPoints({
          input: resolved,
          pathIndex: args.pathIndex,
          tValues: args.tValues,
          count: args.count,
          nearestTo: args.nearestTo,
        });
        return formatToolResult({
          ok: true,
          data: {
            ...(canvasLayer ? { layerId: canvasLayer.id, name: canvasLayer.name } : {}),
            ...result,
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 5.7c check_path_contact (read-only)
  studioServer.tool(
    'check_path_contact',
    '100% read-only, pure-JS (0ms) deterministic contact & intersection verifier between `source` and `target` geometries (`d`, `layerId`, or `svg`, in artboard coordinates with layer transforms applied). Returns `{ intersects, touching, minDistancePx, thresholdPx, nearestSourcePoint, nearestTargetPoint }`, treating closed-shape interior overlap as intersecting (`minDistancePx: 0`) while evaluating CompoundPaths holistically so objects inside hollow rings/frames are NOT falsely flagged. Never mutates the canvas. WHEN TO USE: Deterministic verification that multi-part assemblies (leaves on branches, handles on cookware/mugs, wires on chips, stems emerging from containers) physically connect with zero accidental air gap before visual inspection. WHEN NOT TO USE: Objects intentionally separated with whitespace or decorative floating accents.',
    {
      ...OptionalTabIdField,
      source: PathInputSchema,
      target: PathInputSchema,
      thresholdPx: z
        .number()
        .min(0)
        .max(500)
        .optional()
        .describe('Maximum boundary distance in artboard pixels considered touching (default: 2).'),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const [srcResolved, tgtResolved] = await Promise.all([
          resolvePathInput(args.source, targetTabId),
          resolvePathInput(args.target, targetTabId),
        ]);
        const result = runCheckPathContact({
          source: srcResolved.resolved,
          target: tgtResolved.resolved,
          thresholdPx: args.thresholdPx,
        });
        return formatToolResult({
          ok: true,
          data: {
            ...(srcResolved.canvasLayer ? { sourceLayerId: srcResolved.canvasLayer.id } : {}),
            ...(tgtResolved.canvasLayer ? { targetLayerId: tgtResolved.canvasLayer.id } : {}),
            ...result,
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 5.8 mount_on_plane
  studioServer.tool(
    'mount_on_plane',
    'OPTIONAL structural helper (never mandatory, and never intended to restrict creative styling or force flat/sealed cubes): 0ms surface-mounting solver that snaps an existing canvas layer (`layerId`) or new `innerSvg` flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)` with zero floating. Supports optional `tuckPx` (defaults to 4px when `aboveEye: true` so objects tuck realistically behind a shelf lip), wall-plane `skewY(skewDeg)`, geometric Paper.js base trimming when `aboveEye: true` (ZERO `<clipPath>`), and slope-matched contact shadows (automatically suppressed when `aboveEye: true` so shadows never bleed onto the shelf front face). Auto-upserts when `targetLayerId` or `layerId` is provided (set `applyToCanvas: false` to compute math only). WHEN NOT TO USE: stepped/multi-level shelves or curved organic host objects where direct hand placement is more accurate.',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Existing canvas layer ID to snap onto the plane.'),
      innerSvg: z
        .string()
        .min(1)
        .optional()
        .describe('New SVG markup to mount (provide `bbox` or let headless parser measure it).'),
      defsSvg: z
        .string()
        .optional()
        .describe('Optional `<defs>` gradient markup referenced by `innerSvg`.'),
      bbox: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        })
        .optional()
        .describe('Optional explicit bounding box for `innerSvg` (auto-measured if omitted).'),
      plane: z.object({
        x1: z.number(),
        y1: z.number(),
        x2: z.number(),
        y2: z.number(),
      }),
      positionT: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Normalized position along the plane segment [0..1] (default 0.5). Ignored if `anchorX` is set.'),
      anchorX: z
        .number()
        .optional()
        .describe('Exact target X coordinate along the surface line (Y is solved via y = m*x + b).'),
      anchorPoint: z.enum(['bottomCenter', 'bottomLeft', 'bottomRight', 'center']).optional(),
      applySkewY: z
        .boolean()
        .optional()
        .describe('When true, skews mounted wall items (frames, plates, posters) to match the plane slope.'),
      aboveEye: z
        .boolean()
        .optional()
        .describe('When true (object sits on a shelf above eye level), geometrically trims the base cleanly at the shelf front edge via Paper.js (ZERO `<clipPath>`), defaults `tuckPx` to 4, and suppresses `contactShadow` automatically.'),
      tuckPx: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe('Optional downward tuck in px behind a shelf front edge (defaults to 4 when `aboveEye: true`, 0 otherwise).'),
      contactShadow: z
        .object({
          enabled: z.boolean(),
          widthRatio: z.number().min(0.2).max(2).optional(),
          heightPx: z.number().min(2).max(200).optional(),
          fill: z.string().optional(),
          opacity: z
            .number()
            .min(0.02)
            .max(1)
            .optional()
            .describe('Legacy optional field: omit or keep 1 for 100% opaque EPS-10 compliance (opacity < 1 triggers blocking stock audit FAIL).'),
        })
        .optional(),
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Target layer ID to upsert (defaults to `layerId` when mounting an existing layer).'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      applyToCanvas: z
        .boolean()
        .optional()
        .describe('Defaults to true when `targetLayerId` or `layerId` is provided; set false to return math & SVG without modifying the canvas.'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          if (!args.layerId && !args.innerSvg) {
            return formatToolResult({
              ok: false,
              error: 'mount_on_plane requires either `layerId` (existing canvas layer) or `innerSvg`.',
            });
          }

          let sourceLayer: CanvasLayerLookup | undefined;
          let objectBBox = args.bbox;
          let baseMarkup = args.innerSvg ?? '';

          if (args.layerId) {
            sourceLayer = await fetchCanvasLayer(args.layerId, targetTabId);
            objectBBox = objectBBox ?? sourceLayer.boundingBox;
            baseMarkup = sourceLayer.innerSvg;
          }

          if (!objectBBox && baseMarkup) {
            // Measure via headless Paper.js if no bbox was explicitly provided
            const measured = runRoundAndOffset({
              input: { svg: baseMarkup },
              cornerRadius: 0,
              offsetDistance: 0,
            });
            objectBBox = measured.bbox;
          }

          if (!objectBBox || (objectBBox.width <= 0 && objectBBox.height <= 0)) {
            return formatToolResult({
              ok: false,
              error: 'Could not determine a valid non-zero bounding box for the mounted object.',
            });
          }

          const effectiveLayerId = args.targetLayerId ?? args.layerId ?? 'mounted_item';
          const mount = computePlaneMount({
            layerId: effectiveLayerId,
            objectBBox,
            plane: args.plane,
            positionT: args.positionT,
            anchorX: args.anchorX,
            anchorPoint: args.anchorPoint,
            applySkewY: args.applySkewY,
            aboveEye: args.aboveEye,
            tuckPx: args.tuckPx,
            contactShadow: args.contactShadow,
          });

          const shouldApply =
            args.applyToCanvas ?? Boolean(args.targetLayerId || args.layerId);

          let wrappedInnerSvg = baseMarkup;
          if (args.innerSvg || args.aboveEye || args.applySkewY || mount.contactShadowSvg) {
            const translatePrefix =
              Math.abs(mount.deltaX) > 0.01 || Math.abs(mount.deltaY) > 0.01
                ? `translate(${mount.deltaX} ${mount.deltaY})`
                : '';
            const combinedTransform = [mount.skewTransformAttr, translatePrefix]
              .filter(Boolean)
              .join(' ');
            const transformedBody = combinedTransform
              ? `<g transform="${combinedTransform}">${baseMarkup}</g>`
              : baseMarkup;
            const clippedBody = mount.clipBoundarySvg
              ? clipSvgMarkupToBoundarySvg({
                  contentSvg: transformedBody,
                  boundarySvg: mount.clipBoundarySvg,
                }).innerSvg
              : transformedBody;
            wrappedInnerSvg = mount.contactShadowSvg
              ? `${mount.contactShadowSvg}\n${clippedBody}`
              : clippedBody;
          }

          let appliedToCanvas = false;
          let upsertedLayerId: string | undefined;

          if (shouldApply) {
            if (
              sourceLayer &&
              !args.innerSvg &&
              !args.defsSvg &&
              (!args.targetLayerId || args.targetLayerId === sourceLayer.id) &&
              !args.aboveEye &&
              !args.applySkewY &&
              !mount.contactShadowSvg
            ) {
              // Fast path: pure translate update on the existing layer
              const curTx = sourceLayer.transform?.x ?? 0;
              const curTy = sourceLayer.transform?.y ?? 0;
              const txRes = await executeForTab(
                {
                  type: 'update_layer_transform',
                  layerId: sourceLayer.id,
                  transform: {
                    x: Math.round((curTx + mount.deltaX) * 100) / 100,
                    y: Math.round((curTy + mount.deltaY) * 100) / 100,
                  },
                },
                targetTabId
              );
              if (!txRes.ok) {
                return formatToolResult({
                  ok: false,
                  error: txRes.error || `Failed to move "${sourceLayer.id}" onto plane`,
                });
              }
              appliedToCanvas = true;
              upsertedLayerId = sourceLayer.id;
            } else {
              // Full upsert path (handles new innerSvg, skewY, aboveEye unique <clipPath>, or contactShadow)
              // When updating an existing layer that had a non-zero transform, wrap its outerSvg or reset transform cleanly
              const bodyToMount =
                sourceLayer && !args.innerSvg
                  ? (() => {
                      const tx = sourceLayer.transform;
                      const hasLocalTx =
                        tx &&
                        (Math.abs(tx.x) > 0.01 ||
                          Math.abs(tx.y) > 0.01 ||
                          Math.abs((tx.scaleX ?? 1) - 1) > 0.001 ||
                          Math.abs((tx.scaleY ?? 1) - 1) > 0.001 ||
                          Math.abs(tx.rotation ?? 0) > 0.01);
                      // Strip outer layer id/data-name/data-vm-role when preserving its local transform
                      // so re-upserting never creates nested duplicate XML IDs.
                      const innerWithOwnTx = hasLocalTx
                        ? sourceLayer.outerSvg.replace(
                            /^<g\b([^>]*)>/i,
                            (_m, attrs: string) => {
                              const cleanedAttrs = attrs
                                .replace(/\s+(?:id|data-name|data-vm-role)\s*=\s*["'][^"']*["']/gi, '')
                                .trim();
                              return cleanedAttrs ? `<g ${cleanedAttrs}>` : '<g>';
                            }
                          )
                        : sourceLayer.innerSvg;
                      const translatePrefix =
                        Math.abs(mount.deltaX) > 0.01 || Math.abs(mount.deltaY) > 0.01
                          ? `translate(${mount.deltaX} ${mount.deltaY})`
                          : '';
                      const combinedTransform = [mount.skewTransformAttr, translatePrefix]
                        .filter(Boolean)
                        .join(' ');
                      const transformed = combinedTransform
                        ? `<g transform="${combinedTransform}">${innerWithOwnTx}</g>`
                        : innerWithOwnTx;
                      const clipped = mount.clipBoundarySvg
                        ? clipSvgMarkupToBoundarySvg({
                            contentSvg: transformed,
                            boundarySvg: mount.clipBoundarySvg,
                          }).innerSvg
                        : transformed;
                      return mount.contactShadowSvg
                        ? `${mount.contactShadowSvg}\n${clipped}`
                        : clipped;
                    })()
                  : wrappedInnerSvg;

              const combinedDefsSvg = [args.defsSvg?.trim(), mount.clipPathDefsSvg?.trim()]
                .filter(Boolean)
                .join('\n');

              const upsertRes = await executeForTab(
                {
                  type: 'upsert_layer',
                  id: effectiveLayerId,
                  ...(args.targetName ? { name: args.targetName } : {}),
                  ...(args.parentId ?? sourceLayer?.parentId
                    ? { parentId: args.parentId ?? sourceLayer?.parentId ?? undefined }
                    : {}),
                  innerSvg: bodyToMount,
                  ...(combinedDefsSvg ? { defsSvg: combinedDefsSvg } : {}),
                  transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
                },
                targetTabId
              );
              if (!upsertRes.ok) {
                return formatToolResult({
                  ok: false,
                  error: upsertRes.error || `Failed to upsert mounted layer "${effectiveLayerId}"`,
                });
              }
              appliedToCanvas = true;
              upsertedLayerId = effectiveLayerId;
            }
          }

          return formatToolResult({
            ok: true,
            data: {
              ...mount,
              appliedToCanvas,
              ...(upsertedLayerId ? { upsertedLayerId } : {}),
              ...(shouldApply ? {} : { innerSvg: wrappedInnerSvg }),
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // =========================================================================
  // 6. Pure-Math Illustrator Form-Building & Organic Tools (100% EPS-10 <path> Output)
  // =========================================================================

  const Point2DSchema = z.object({
    x: z.number(),
    y: z.number(),
  });

  // 6.1 project_to_quad
  studioServer.tool(
    'project_to_quad',
    '2-point / 3-point perspective homography mapper. Solves the exact 3×3 projective transform mapping `sourceRect` to `targetQuad` (`tl`, `tr`, `br`, `bl`), converts primitives to cubic Béziers, adaptively subdivides foreshortened curves within `subdivideTolerancePx`, and preserves/transforms source `url(#...)` `<linearGradient>` and isotropic `<radialGradient>` fills (strictly EPS-10 safe: 100% opaque stops, zero `fx`/`fy` offsets, zero `gradientTransform`). Returns clean SVG/JSON + transformed `defsSvg` and optionally auto-upserts when `targetLayerId` is passed (always non-destructive). WHEN TO USE: projecting flat artwork, posters, tiled grids, windows, screens, signs, or labels onto 2-point/3-point perspective walls, floors, or angled surfaces. WHEN NOT TO USE: flat front-facing artwork, simple 1-point horizontal/vertical boxes (use `create_perspective_box`), or curved cylindrical wrapping (use `wrap_to_cylinder`).',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      sourceRect: z.object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      targetQuad: z.object({
        tl: Point2DSchema,
        tr: Point2DSchema,
        br: Point2DSchema,
        bl: Point2DSchema,
      }),
      subdivideTolerancePx: z
        .number()
        .min(0.25)
        .max(50)
        .optional()
        .describe('Max curve foreshortening deviation in pixels before adaptive Bézier subdivision (default 1.5).'),
      defsSvg: z
        .string()
        .optional()
        .describe('Optional `<defs>` gradient markup referenced by `input.svg` (automatically fetched from canvas when `input.layerId` is used).'),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle, canvasLayer } = await resolvePathInput(args.input, targetTabId);
          const result = runProjectToQuad({
            input: resolved,
            sourceRect: args.sourceRect,
            targetQuad: args.targetQuad,
            subdivideTolerancePx: args.subdivideTolerancePx,
            style: args.style ?? (args.input.d ? inferredStyle : undefined),
            defsSvg: args.defsSvg ?? canvasLayer?.referencedDefsSvg,
            gradientIdPrefix: args.targetLayerId ? `pquad_${args.targetLayerId}` : undefined,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            defsSvg: result.defsSvg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 6.2 spline_path
  studioServer.tool(
    'spline_path',
    'Pen-Tool smooth cubic Bézier curve builder using cusp-free, loop-free centripetal Catmull-Rom interpolation with clean tangency breaks at `corner: true` vertices. Optionally converts the curve into a closed filled EPS-10 ribbon (`expandToFilledShape: true`) with uniform `strokeWidth` or smooth variable-width taper (`startWidth` -> `endWidth`) simplified via `simplifyTolerancePx` (default 0.75px) for lean Illustrator anchor counts. Returns clean SVG/JSON by default and optionally auto-upserts via `targetLayerId`. WHEN TO USE: organic silhouettes, tapered spouts/handles, leaves, drapery folds, cables, rivers, arches, or smooth calligraphic strokes through control waypoints. WHEN NOT TO USE: rigid straight-edged architecture or exact circles/ellipses where raw `<rect>`/`<polygon>`/`<circle>` or `create_perspective_box` are simpler.',
    {
      ...OptionalTabIdField,
      points: z
        .array(
          z.object({
            x: z.number(),
            y: z.number(),
            corner: z
              .boolean()
              .optional()
              .describe('When true, breaks smooth tangency at this anchor to create a crisp corner vertex.'),
          })
        )
        .min(2),
      closed: z.boolean().optional().describe('Close the spline smoothly with Z (default false).'),
      tension: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Curve smoothness factor in [0..1] (0 = straight segments, 0.5 = canonical centripetal Catmull-Rom).'),
      strokeWidth: z.number().positive().max(2000).optional(),
      startWidth: z
        .number()
        .positive()
        .max(2000)
        .optional()
        .describe('Optional ribbon width at the start of the spline when `expandToFilledShape: true` (enables smooth taper from `startWidth` to `endWidth`).'),
      endWidth: z
        .number()
        .positive()
        .max(2000)
        .optional()
        .describe('Optional ribbon width at the end of the spline when `expandToFilledShape: true` (defaults to `strokeWidth` if omitted).'),
      expandToFilledShape: z
        .boolean()
        .optional()
        .describe('When true, converts the stroked spline into a closed filled EPS-10 `<path>` (uniform via `expand_stroke`, or smoothly tapered when `startWidth`/`endWidth` differ).'),
      simplifyTolerancePx: z
        .number()
        .min(0)
        .max(20)
        .optional()
        .describe('Curve fitting tolerance in px for tapered ribbons (default 0.75; 0 disables simplification).'),
      cap: z.enum(['butt', 'round', 'square']).optional(),
      join: z.enum(['round', 'miter', 'bevel']).optional(),
      fill: z.string().optional(),
      stroke: z.string().optional(),
      opacity: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Legacy optional field: omit or keep 1 for 100% opaque EPS-10 compliance (opacity < 1 triggers blocking stock audit FAIL).'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const result = runSplinePath({
          points: args.points,
          closed: args.closed,
          tension: args.tension,
          strokeWidth: args.strokeWidth,
          startWidth: args.startWidth,
          endWidth: args.endWidth,
          expandToFilledShape: args.expandToFilledShape,
          simplifyTolerancePx: args.simplifyTolerancePx,
          cap: args.cap,
          join: args.join,
          fill: args.fill,
          stroke: args.stroke,
          opacity: args.opacity,
        });

        const canvasSync = await optionalUpsertAndCleanup({
          tabId: targetTabId,
          targetLayerId: args.targetLayerId,
          targetName: args.targetName,
          parentId: args.parentId,
          innerSvg: result.svg,
          replaceSource: false,
        });

        if (canvasSync.upsertError) {
          return formatToolResult({ ok: false, error: canvasSync.upsertError });
        }

        return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 6.3 revolve_profile
  studioServer.tool(
    'revolve_profile',
    '3D Revolve generator for cylindrical, lathe-turned, and domed objects. Given axis `cx`, `baseY`, camera `pitchDeg`, and radial `profile: [{ y, r, crease? }]` (`y` = height upward above `baseY`), emits pure closed 100% OPAQUE EPS-10 `<path>` silhouettes with monotonic overshoot-free side profiles, curved elliptical bases (`ry = r * sin(pitchDeg)`), opt-in crease rim rings, mathematically clamped internal specular highlights, and self-contained `<defs>` cylindrical gradients derived cleanly from `baseColor`. MULTI-MATERIAL BANDS: pass optional `materialBands: [{ yStart, yEnd, material?, baseColor, seamShadow? }]` to clip curved perspective-accurate bands inside `revolve-body` with 100% opaque seam creases. HOLLOW VESSEL RIM-SANDWICH: whenever top station is open (`r > 0` and `pitchDeg > 0`), returns `rimSandwich: { openingClipPathD, frontRimLipD, frontRimLipSvg }` for clean Z-ordering of emerging stems/tools. STRICT 100% OPAQUE OUTPUT: ALL 4 materials (`ceramic`, `brass`, `wood`, AND `glass` — pass `backdropColor` for glass pre-blending) emit ZERO `opacity < 1`, ZERO `stop-opacity < 1`, and ZERO `mix-blend-mode`. SEMANTIC GROUPING: pass `parentId` so vessel, clipped contents, front rim lip, and cast shadow all live inside ONE semantic top-level prop `<g>`.',
    {
      ...OptionalTabIdField,
      cx: z.number(),
      baseY: z.number(),
      pitchDeg: z
        .number()
        .min(0)
        .max(75)
        .optional()
        .describe('Camera elevation pitch in degrees controlling ellipse foreshortening ry = r * sin(pitchDeg) (default 14).'),
      profile: z
        .array(
          z.object({
            y: z.number().describe('Vertical height above baseY (e.g., 0 at base up to total height at top).'),
            r: z.number().min(0).describe('Horizontal radius at this vertical station.'),
            crease: z
              .boolean()
              .optional()
              .describe('Optional: explicitly emit a subtle horizontal crease/rim ring at this profile station (defaults to false).'),
          })
        )
        .min(2),
      emitRimRings: z
        .boolean()
        .optional()
        .describe('Optional: when true, also emit rim rings at automatic radius inflections (defaults to false so smooth profiles stay stripe-free).'),
      material: z.enum(['glass', 'brass', 'wood', 'ceramic']).optional(),
      lightSide: z.enum(['left', 'right']).optional(),
      highlightInsetRatio: z
        .number()
        .min(0.04)
        .max(0.45)
        .optional()
        .describe('Inward radial margin ratio keeping specular strips strictly inside silhouette (default 0.14).'),
      baseColor: z
        .string()
        .optional()
        .describe('Optional #RRGGBB tint color to derive body, rim, cavity, and crease colors mathematically.'),
      backdropColor: z
        .string()
        .optional()
        .describe('Optional #RRGGBB backdrop color used to pre-blend 100% opaque glass tones (defaults to #E8EEF5).'),
      materialBands: z
        .array(
          z.object({
            yStart: z.number().describe('Lower band height above baseY (same upward coordinate system as profile stations).'),
            yEnd: z.number().describe('Upper band height above baseY (same upward coordinate system as profile stations).'),
            material: z
              .enum(['glass', 'brass', 'wood', 'ceramic'])
              .optional()
              .describe('Optional material preset for this band (defaults to parent vessel material).'),
            baseColor: z.string().describe('#RRGGBB base color to derive the band cylindrical gradient.'),
            seamShadow: z
              .boolean()
              .optional()
              .describe('Emit subtle dark curved 3D seam creases along interior top/bottom boundaries (defaults to true).'),
          })
        )
        .optional()
        .describe('Optional multi-material horizontal bands geometrically intersected to revolve-body (ZERO <clipPath>) with exact curved elliptical seams under the continuous specular highlight.'),
      lightingMood: LightingMoodSchema.optional().describe(
        'Optional warm-key / cool-shadow / bounce lighting ramp preset ("golden-hour" | "cool-daylight" | "overcast" | "studio-warm" | "moonlight") or custom key/shadow/bounce colors.'
      ),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const result = runRevolveProfile({
          cx: args.cx,
          baseY: args.baseY,
          pitchDeg: args.pitchDeg,
          profile: args.profile,
          emitRimRings: args.emitRimRings,
          material: args.material,
          lightSide: args.lightSide,
          highlightInsetRatio: args.highlightInsetRatio,
          baseColor: args.baseColor,
          backdropColor: args.backdropColor,
          materialBands: args.materialBands,
          lightingMood: args.lightingMood,
          gradientIdPrefix: args.targetLayerId ? `rev_${args.targetLayerId}` : undefined,
        });

        const canvasSync = await optionalUpsertAndCleanup({
          tabId: targetTabId,
          targetLayerId: args.targetLayerId,
          targetName: args.targetName,
          parentId: args.parentId,
          innerSvg: result.svg,
          defsSvg: result.defsSvg,
          replaceSource: false,
        });

        if (canvasSync.upsertError) {
          return formatToolResult({ ok: false, error: canvasSync.upsertError });
        }

        return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 6.4 extrude_path
  studioServer.tool(
    'extrude_path',
    'OPTIONAL structural helper (never mandatory, and never intended to restrict creative styling or force flat/sealed cubes): 2.5D Illustrator Extrude & Bevel for rigid shapes, logos, badges, tiles, and slabs. Offsets a closed front path by `vector: { dx, dy }`, computes visible outward-facing side-wall quads shaded smoothly against `lightAngleDeg` between `sideDark` and `sideLit`, and optionally generates directionally lit inner chamfer/bevel facets (`bevelPx`) shaded against `lightAngleDeg` (lit edges toward the light, shadowed edges away from the light). Returns clean SVG/JSON by default and optionally auto-upserts via `targetLayerId` (always non-destructive). WHEN TO USE: optionally creating isometric/oblique slabs, extruded signs, thick buttons, wooden blocks, plaques, or geometric icons. WHEN NOT TO USE: organic hand-drawn forms, 1-point perspective architectural rooms converging to a vanishing point, or round lathe vessels (use `revolve_profile`).',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      vector: z.object({
        dx: z.number(),
        dy: z.number(),
      }),
      bevelPx: z.number().min(0).max(200).optional().describe('Optional inner bevel/chamfer rim width in px (default 0).'),
      lightAngleDeg: z
        .number()
        .min(-360)
        .max(360)
        .optional()
        .describe('Directional light angle in degrees for side-wall shading (default -35, top-right light).'),
      palette: z.object({
        front: z.string(),
        sideLit: z.string(),
        sideDark: z.string(),
        bevelHighlight: z.string().optional(),
      }),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved } = await resolvePathInput(args.input, targetTabId);
          const result = runExtrudePath({
            input: resolved,
            vector: args.vector,
            bevelPx: args.bevelPx,
            lightAngleDeg: args.lightAngleDeg,
            palette: args.palette,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 6.5 create_2pt_perspective_box (Phase 3)
  studioServer.tool(
    'create_2pt_perspective_box',
    'OPTIONAL structural helper (never mandatory, and never intended to restrict creative styling or force flat/sealed cubes): exact 2-point perspective architectural box/building/furniture generator. Given left and right vanishing points (`vpLeft`, `vpRight`) and a vertical front corner (`frontEdge: { x, topY, bottomY }`), emits strictly closed EPS-10 `<path>` faces (auto-culling hidden caps relative to the horizon) AND returns exact `{ tl, tr, br, bl }` quads (`leftQuad`, `rightQuad`, optional `topQuad`/`bottomQuad`) directly compatible with `project_to_quad`. Set `autoGradient: true` for subtle editorial EPS-10 depth gradients (14–16% lightness shift per visible face, auto-hoisted to `<defs>`). Optionally auto-upserts via `targetLayerId`. WHEN TO USE: optionally scaffolding street corner buildings, angled cabinets, 2-point furniture, or packaging boxes. WHEN NOT TO USE: organic or custom-sculpted architecture drawn directly with Bézier paths, or 1-point frontal rooms (use `create_perspective_box`).',
    {
      ...OptionalTabIdField,
      vpLeft: Point2DSchema,
      vpRight: Point2DSchema,
      frontEdge: z.object({
        x: z.number(),
        topY: z.number(),
        bottomY: z.number(),
      }),
      leftWidthRatio: z
        .number()
        .min(0.04)
        .max(0.92)
        .optional()
        .describe('Fraction of distance from frontEdge toward vpLeft (default 0.35).'),
      rightWidthRatio: z
        .number()
        .min(0.04)
        .max(0.92)
        .optional()
        .describe('Fraction of distance from frontEdge toward vpRight (default 0.35).'),
      colors: z
        .object({
          left: z.string().optional(),
          right: z.string().optional(),
          top: z.string().optional(),
          bottom: z.string().optional(),
        })
        .optional(),
      autoGradient: z
        .boolean()
        .optional()
        .describe('When true, shades each visible face with a subtle editorial EPS-10 <linearGradient> hoisted to <defs>. Automatically enabled when `lightingMood` is set.'),
      lightingMood: LightingMoodSchema.optional().describe(
        'Optional warm-key / cool-shadow / bounce lighting preset ("golden-hour" | "cool-daylight" | "overcast" | "studio-warm" | "moonlight") or custom key/shadow/bounce hexes for rich 3-stop temperature-shifted face gradients.'
      ),
      lightSide: z
        .enum(['left', 'right'])
        .optional()
        .describe('Which vertical wall faces the primary key light when `lightingMood` is set (default: "left").'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const result = runCreate2PtPerspectiveBox({
          vpLeft: args.vpLeft,
          vpRight: args.vpRight,
          frontEdge: args.frontEdge,
          leftWidthRatio: args.leftWidthRatio,
          rightWidthRatio: args.rightWidthRatio,
          colors: args.colors,
          autoGradient: args.autoGradient,
          lightingMood: args.lightingMood,
          lightSide: args.lightSide,
          gradientIdPrefix: args.targetLayerId ? `pbox2_${args.targetLayerId}` : undefined,
        });

        const canvasSync = await optionalUpsertAndCleanup({
          tabId: targetTabId,
          targetLayerId: args.targetLayerId,
          targetName: args.targetName,
          parentId: args.parentId,
          innerSvg: result.svg,
          defsSvg: result.defsSvg,
          replaceSource: false,
        });

        if (canvasSync.upsertError) {
          return formatToolResult({ ok: false, error: canvasSync.upsertError });
        }

        return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 6.6 wrap_to_cylinder (Phase 3 + Tapered Profile + Warped Gradients + Cylindrical Shading)
  studioServer.tool(
    'wrap_to_cylinder',
    'Cylindrical & tapered-vessel UV label and artwork wrapper. Maps flat 2D vector artwork inside `sourceRect` cleanly onto the front surface of a cylinder or tapered vessel (`cx`, `radius`, optional `topRadius`/`bottomRadius` or multi-station `profile: [{ y, r }]` matching `revolve_profile`, `topY`, `bottomY`, `pitchDeg`, optional `bottomPitchDeg`, `angleStartDeg` -90..90, `angleEndDeg` -90..90) with exact 2×2 Jacobian tangents (`dR/dv` included) and adaptive Bézier subdivision. Preserves source `url(#...)` `<linearGradient>` and isotropic `<radialGradient>` fills (strictly EPS-10 safe: zero `fx`/`fy`, zero `gradientTransform`), and supports `applyCylindricalShading: true` (+ `lightingMood` / `lightSide`) so solid wrapped graphics shade smoothly across the curved surface. Set `bottomPitchDeg: 0` alongside negative `pitchDeg` (e.g. `-8°`) on tall curved towers resting on flat ground. Returns exact matching `silhouetteD` and `defsSvg`. Optionally auto-upserts via `targetLayerId`.',
    {
      ...OptionalTabIdField,
      input: PathInputSchema,
      sourceRect: z.object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      cylinder: z.object({
        cx: z.number(),
        radius: z.number().positive(),
        topRadius: z.number().positive().optional().describe('Optional tapered radius at topY (when `profile` is omitted).'),
        bottomRadius: z.number().positive().optional().describe('Optional tapered radius at bottomY (when `profile` is omitted).'),
        profile: z
          .array(
            z.object({
              y: z.number().describe('Vertical station height (matches `revolve_profile` upward height or world screenY).'),
              r: z.number().positive().describe('Radius at this station.'),
            })
          )
          .min(2)
          .optional()
          .describe('Optional multi-station tapered radius profile matching `revolve_profile` so labels/stripes hug tapered cups, vases, bottles, and spires with zero overhang.'),
        topY: z.number(),
        bottomY: z.number(),
        pitchDeg: z.number().min(-75).max(75).optional().describe('Top camera pitch in degrees matching revolve_profile (default 14; use negative e.g. -8 when looking up at tall towers).'),
        bottomPitchDeg: z.number().min(-75).max(75).optional().describe('Optional bottom-base pitch in degrees (defaults to `pitchDeg`). Set to `0` on tall towers resting on a flat ground/horizon line so the base stays flush while the roof curves.'),
        angleStartDeg: z.number().min(-90).max(90).optional().describe('Left wrap angle in degrees, -90..90 (default -65).'),
        angleEndDeg: z.number().min(-90).max(90).optional().describe('Right wrap angle in degrees, -90..90 (default 65).'),
      }),
      subdivideTolerancePx: z.number().min(0.25).max(50).optional(),
      defsSvg: z
        .string()
        .optional()
        .describe('Optional `<defs>` gradient markup referenced by `input.svg` (auto-fetched when `input.layerId` is used).'),
      applyCylindricalShading: z
        .boolean()
        .optional()
        .describe('When true, replaces solid hex fills on wrapped closed paths with 100% opaque horizontal cylindrical shading gradients spanning `[cx - R(v), cx + R(v)]`.'),
      lightSide: z.enum(['left', 'right']).optional().describe('Key-light side for `applyCylindricalShading` (default: "left").'),
      lightingMood: LightingMoodSchema.optional().describe('Optional temperature-shifted lighting mood for `applyCylindricalShading`.'),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle, canvasLayer } = await resolvePathInput(args.input, targetTabId);
          const result = runWrapToCylinder({
            input: resolved,
            sourceRect: args.sourceRect,
            cylinder: args.cylinder,
            subdivideTolerancePx: args.subdivideTolerancePx,
            style: args.style ?? (args.input.d ? inferredStyle : undefined),
            defsSvg: args.defsSvg ?? canvasLayer?.referencedDefsSvg,
            gradientIdPrefix: args.targetLayerId ? `wcyl_${args.targetLayerId}` : undefined,
            applyCylindricalShading: args.applyCylindricalShading,
            lightSide: args.lightSide,
            lightingMood: args.lightingMood,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            defsSvg: result.defsSvg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 6.7 blend_paths (Phase 3 + Multi-Stop OKLab Ramps & Stacking Order)
  studioServer.tool(
    'blend_paths',
    'Illustrator Object -> Blend contiguous shape & 100% opaque OKLab multi-stop color morphing (`colorStops`) between `pathA` and `pathB` across `steps` (`2..32`) with optional `easing`, `order` (`AtoB` | `BtoA`), and topology-matched vertex/handle alignment (zero twisting). Emits pure opaque EPS-10 `<path>` elements. Optionally auto-upserts via `targetLayerId`. WHEN TO USE: contiguous/overlapping stepped contour blends or sculpted color steps. WHEN NOT TO USE: wide light beams (use ONE `<polygon>` + `<linearGradient>` instead of separated steps).',
    {
      ...OptionalTabIdField,
      pathA: PathInputSchema,
      pathB: PathInputSchema,
      steps: z.number().int().min(2).max(32),
      easing: z.enum(['linear', 'easeIn', 'easeOut', 'easeInOut']).optional(),
      colorA: z.string().optional(),
      colorB: z.string().optional(),
      colorStops: z
        .array(z.string())
        .min(2)
        .max(16)
        .optional()
        .describe('Optional multi-stop perceptual OKLab hex color ramp (e.g. ["#2C3E7A", "#C46849", "#FFD27D"]) overriding `colorA`/`colorB` for vibrant 100% opaque transitions.'),
      order: z
        .enum(['AtoB', 'BtoA'])
        .optional()
        .describe('Optional stacking order: "AtoB" (default, pathB painted on top) or "BtoA" (pathA painted on top).'),
      opacityA: z
        .number()
        .min(0.05)
        .max(1)
        .optional()
        .describe('Legacy optional field: always emitted 100% opaque for EPS-10 compliance.'),
      opacityB: z
        .number()
        .min(0.05)
        .max(1)
        .optional()
        .describe('Legacy optional field: always emitted 100% opaque for EPS-10 compliance.'),
      strokeWidth: z.number().positive().max(200).optional(),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const resA = await resolvePathInput(args.pathA, targetTabId);
          const resB = await resolvePathInput(args.pathB, targetTabId);
          const result = runBlendPaths({
            pathA: resA.resolved,
            pathB: resB.resolved,
            steps: args.steps,
            easing: args.easing,
            colorA: args.colorA,
            colorB: args.colorB,
            colorStops: args.colorStops,
            order: args.order,
            opacityA: args.opacityA,
            opacityB: args.opacityB,
            strokeWidth: args.strokeWidth,
            inferredStyleA: resA.inferredStyle,
            inferredStyleB: resB.inferredStyle,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 6.8 create_water_reflection (Pure 100% Opaque EPS-10 Continuous Wave-Warped Water Reflection v2)
  studioServer.tool(
    'create_water_reflection',
    'Pure 100% OPAQUE EPS-10 Zero-Raster continuous wave-warped water reflection generator (ZERO `<clipPath>`). Reflects one or more live Studio canvas layers (`sourceLayerId` or `sourceLayerIds`) vertically below `waterlineY`, preserving original colors, strokes, nested group transforms, and optically flipped referenced `<defs>` gradients. Applies adaptive continuous sinusoidal S-wave warping and Paper.js geometric clipping strictly inside `y >= waterlineY` and `[0, artboard.width] × [0, artboard.height]`. ALWAYS bakes 100% opaque fills, strokes, and gradient stops smoothly toward `fadeGradient` (vertical OKLab water ramp + optional horizontal `sunPathX`/`sunPathColor` sun-corridor warmth) or `fadeColor` (default `#1E3A5F`), emitting ZERO `opacity < 1`, ZERO `stop-opacity < 1`, ZERO `mix-blend-mode`, and ZERO `<clipPath>`. Supports optional `shadowZones` (Paper.js geometrically intersected darkened reflection passes) and automatically orders the reflection below the lowest-Z source layer. NEVER manually rewrite heavy Bézier markup generated by this tool — leave it intact or re-invoke it.',
    {
      ...OptionalTabIdField,
      sourceLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Single existing Studio canvas layer/group ID to reflect (use `sourceLayerIds` to reflect multiple layers together).'),
      sourceLayerIds: z
        .array(z.string().min(1).max(80))
        .min(1)
        .optional()
        .describe('Array of existing Studio canvas layer/group IDs to reflect together in Z-order.'),
      waterlineY: z
        .number()
        .describe('Horizontal shoreline / water surface Y coordinate around which the reflection mirrors downward.'),
      verticalScale: z
        .number()
        .min(0.15)
        .max(1)
        .optional()
        .describe('Vertical foreshortening scale of the reflection below waterlineY (default 0.55).'),
      opacity: z
        .number()
        .min(0.05)
        .max(1)
        .optional()
        .describe('Peak reflection strength near waterlineY before fading smoothly downward toward `fadeGradient`/`fadeColor` (default 0.38).'),
      fadeExponent: z
        .number()
        .min(0.8)
        .max(3)
        .optional()
        .describe('Ease-out vertical distance falloff exponent: `effectiveOpacity = opacity * (1 - t)^fadeExponent` (default 1.65; higher = faster dissolve into deep water).'),
      rippleSlices: z
        .number()
        .int()
        .min(0)
        .max(32)
        .optional()
        .describe('Scales continuous sinusoidal wave cycles (default 14; 0 = mirror-calm glass water with zero wave).'),
      waveAmplitudePx: z
        .number()
        .min(0)
        .max(60)
        .optional()
        .describe('Max continuous sinusoidal horizontal Bézier wave amplitude in pixels (default 8).'),
      fadeColor: z
        .string()
        .optional()
        .describe('Single water-tint #RRGGBB hex color toward which the reflection blends as it descends (used when `fadeGradient` is omitted; defaults to `#1E3A5F`).'),
      fadeGradient: z
        .object({
          topColor: z.string().describe('Water surface #RRGGBB hex near `waterlineY`.'),
          bottomColor: z.string().describe('Deep water #RRGGBB hex at the bottom of the reflection.'),
          sunPathX: z.number().optional().describe('Optional artboard X coordinate of the sun reflection corridor on the water.'),
          sunPathColor: z.string().optional().describe('Optional warm #RRGGBB highlight color for the sun corridor.'),
          sunPathWidthPx: z.number().positive().max(2400).optional().describe('Optional Gaussian half-width in px of the sun corridor.'),
        })
        .optional()
        .describe('Optional spatially varying water fade ramp (vertical OKLab blend + optional sun-path corridor warmth) so reflections dissolve seamlessly into graded water.'),
      opaqueBake: z
        .boolean()
        .optional()
        .describe('Always forced `true` for strict 100% opaque EPS-10 compliance (retained for backward compatibility).'),
      shadowZones: z
        .array(
          z.object({
            points: z
              .string()
              .min(5)
              .describe('SVG polygon points string `"x1,y1 x2,y2 x3,y3 ..."` defining a shaded water zone under an overhang/dock/beam.'),
            darkenFactor: z
              .number()
              .min(0.05)
              .max(0.85)
              .optional()
              .describe('Optional darkening factor for reflected solids and gradient stops inside this zone (default 0.30).'),
          })
        )
        .optional()
        .describe('Optional array of shaded water polygon zones: each polygon is mathematically clipped against `y >= waterlineY` and artboard bounds and intersected against reflected paths via Paper.js (ZERO `<clipPath>`, no flat opaque slabs).'),
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional reflection layer ID to auto-upsert onto the Studio canvas (hoists namespaced <defs> automatically).'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      role: z
        .enum(['backdrop', 'lighting', 'foreground'])
        .optional()
        .describe('Semantic layer role on upsert (defaults to "backdrop" to prevent noisy foreground overlap hints).'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const requestedIds = Array.from(
            new Set([
              ...(args.sourceLayerIds ?? []),
              ...(args.sourceLayerId ? [args.sourceLayerId] : []),
            ])
          );
          if (requestedIds.length === 0) {
            return formatToolResult({
              ok: false,
              error: 'create_water_reflection requires either `sourceLayerId` or `sourceLayerIds`.',
            });
          }

          const artboard = await resolveTabArtboardSize(targetTabId);

          const sources = [];
          for (const srcId of requestedIds) {
            const layer = await fetchCanvasLayer(srcId, targetTabId);
            const fallbackBox = { x: 0, y: Math.max(0, args.waterlineY - 400), width: 600, height: 400 };
            sources.push({
              layerId: layer.id,
              outerSvg: layer.outerSvg || layer.innerSvg,
              referencedDefsSvg: layer.referencedDefsSvg,
              bbox: layer.boundingBox ?? fallbackBox,
            });
          }

          const result = runCreateWaterReflection({
            sources,
            waterlineY: args.waterlineY,
            verticalScale: args.verticalScale,
            opacity: args.opacity,
            fadeExponent: args.fadeExponent,
            rippleSlices: args.rippleSlices,
            waveAmplitudePx: args.waveAmplitudePx,
            fadeColor: args.fadeColor,
            fadeGradient: args.fadeGradient,
            opaqueBake: args.opaqueBake,
            shadowZones: args.shadowZones,
            artboard,
            idPrefix: args.targetLayerId,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            role: args.role ?? 'backdrop',
            innerSvg: result.svg,
            defsSvg: result.defsSvg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          // Auto-position newly upserted water reflection directly BELOW the lowest-Z source layer
          // so multi-source reflections never paint on top of foreground props/terraces.
          let orderedBelowSource = false;
          if (args.targetLayerId && !args.parentId && requestedIds.length > 0) {
            let lowestZSourceId = requestedIds[0];
            if (requestedIds.length > 1) {
              try {
                const sceneRes = await executeForTab<{
                  layers?: Array<{ id?: string }>;
                }>(
                  { type: 'inspect_scene' },
                  targetTabId,
                  30_000,
                  { suppressActivityEvent: true }
                );
                if (sceneRes.ok && Array.isArray(sceneRes.data?.layers)) {
                  const idOrder = new Map<string, number>();
                  sceneRes.data.layers.forEach((l, idx) => {
                    if (l?.id) idOrder.set(l.id, idx);
                  });
                  let minIdx = Infinity;
                  for (const id of requestedIds) {
                    const zIdx = idOrder.get(id);
                    if (zIdx !== undefined && zIdx < minIdx) {
                      minIdx = zIdx;
                      lowestZSourceId = id;
                    }
                  }
                }
              } catch {
                // Non-fatal fallback to requestedIds[0]
              }
            }
            if (lowestZSourceId && lowestZSourceId !== args.targetLayerId) {
              const moveRes = await executeForTab(
                {
                  type: 'move_layer_in_tree',
                  sourceLayerId: args.targetLayerId,
                  targetLayerId: lowestZSourceId,
                  position: 'before',
                },
                targetTabId
              );
              orderedBelowSource = moveRes.ok;
            }
          }

          return formatToolResult({
            ok: true,
            data: {
              ...result,
              ...canvasSync,
              ...(orderedBelowSource ? { orderedBelowSource: true } : {}),
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 7. Visual Inspection Shots to Disk (for clients without inline MCP image display, e.g. Gemini Web)
  studioServer.tool(
    'request_visual_inspection',
    'Capture up to 10 auto-cropped, clearly labeled high-res JPEG inspection shots (full canvas, specific layer close-ups, or exact coordinate rects) rendered offscreen directly from the target tab SVG state (never affected by which tab the user is browsing) and save them flat directly into `inspection-shots/` (`01_<label>.jpg` ... `10_<label>.jpg`), notifying the Studio UI with an "Open Folder" banner. Non-occluding high-contrast artboard-pixel coordinate rulers (`showRulers: true` by default on ALL shots, overridable globally or per-shot) and optional dashed bounding-box coordinate labels (`showBboxLabels: true`) are drawn strictly on the offscreen preview canvas and NEVER modify the SVG document. AUTO-CLEANED FLAT WORKFLOW: `clearFolder` defaults to `true` (automatically wipes all previous files and any leftover subdirectories inside `inspection-shots/` before saving the new batch); pass `clearFolder: false` only when intentionally preserving shots across multiple tabs in one session (automatically prefixes filenames as `<TabName>_01_<label>.jpg`). Supports non-destructive per-shot layer isolation (`isolate: true` or `isolateLayerIds: [...]`) with selectable `isolateBackground` (any `#RRGGBB` solid hex color or `"checkerboard"`, defaulting to clean solid light neutral `#F1F5F9`; pass `"#0F172A"` for bright/light-colored 100% opaque clouds, ripples, or highlights) and `[ISOLATED]` in the shot banner so subtle/cluttered objects can be inspected cleanly without background clutter. WORKFLOW REQUIREMENT: (1) After completing the first full pass of an illustration, ALWAYS use the full 10-shot budget (`1 full` + `9 tight layer/rect close-ups` covering curves, seams, shadows, joints, and fine details, using `isolate: true` on 1–3 key overlapping/detailed assets). (2) After applying fixes from Pass 1, run a second verification inspection (up to 10 shots: every repaired region, isolated re-checks as needed, and a `full` shot) instead of assuming fixes worked blindly. Pause after calling this tool and wait for the user to paste the saved screenshots from `inspection-shots/` into chat.',
    {
      ...OptionalTabIdField,
      clearFolder: z
        .boolean()
        .optional()
        .describe(
          'When true (default), wipes all existing files and subdirectories in `inspection-shots/` before saving. Pass false only to preserve shots across tabs (automatically prefixes filenames with the tab name).'
        ),
      showRulers: z
        .boolean()
        .optional()
        .describe(
          'Default artboard-pixel coordinate rulers & subtle dashed gridlines for every shot in this call (defaults to true so exact artboard coordinates are readable even on downscaled screenshots; pass false for clean unannotated previews).'
        ),
      showBboxLabels: z
        .boolean()
        .optional()
        .describe(
          'Default bounding-box outlines & `id [x,y w×h]` coordinate tags for every shot in this call (defaults to false; enable per-call or per-shot when auditing alignment/spacing).'
        ),
      shots: z
        .array(
          z
            .object({
              label: z
                .string()
                .min(1)
                .max(80)
                .describe('Short descriptive shot label shown in the top label bar and filename (e.g. "full_scene", "vase_rim_detail").'),
              mode: z
                .enum(['full', 'layer', 'rect'])
                .describe('"full" captures the entire artboard; "layer" zooms tightly around `layerId` + `paddingPx`; "rect" crops an exact artboard crop region.'),
              layerId: z
                .string()
                .min(1)
                .max(80)
                .optional()
                .describe('Required when `mode === "layer"`. Existing Studio layer/group ID to frame.'),
              paddingPx: z
                .number()
                .min(0)
                .max(2000)
                .optional()
                .describe('Optional padding in artboard pixels around the layer bbox when `mode === "layer"` (default 80).'),
              rect: z
                .object({
                  x: z.number(),
                  y: z.number(),
                  width: z.number().positive(),
                  height: z.number().positive(),
                })
                .optional()
                .describe('Required when `mode === "rect"`. Exact artboard crop region.'),
              isolate: z
                .boolean()
                .optional()
                .describe('When true on a "layer" shot, hides all other layers non-destructively and renders this layer over `isolateBackground` (default `#F1F5F9`) with `[ISOLATED]` in the banner.'),
              isolateLayerIds: z
                .array(z.string().min(1).max(80))
                .min(1)
                .optional()
                .describe('Optional explicit list of layer IDs to isolate together over `isolateBackground` (default `#F1F5F9`; works with "layer", "rect", or "full" modes).'),
              isolateBackground: z
                .string()
                .regex(/^(checkerboard|#[0-9a-fA-F]{6})$/i)
                .optional()
                .describe('Optional per-shot backdrop when isolated: any `#RRGGBB` solid hex (default `"#F1F5F9"`; use `"#0F172A"` for bright/light-colored 100% opaque shapes, clouds, ripples, or highlights) or `"checkerboard"`.'),
              showRulers: z
                .boolean()
                .optional()
                .describe('Per-shot override for artboard coordinate rulers (inherits top-level `showRulers`, which defaults to true).'),
              showBboxLabels: z
                .boolean()
                .optional()
                .describe('Per-shot override for bounding-box coordinate labels (inherits top-level `showBboxLabels`, which defaults to false).'),
            })
            .refine(
              (s) => (s.mode === 'layer' ? Boolean(s.layerId) : s.mode === 'rect' ? Boolean(s.rect) : true),
              'mode "layer" requires `layerId`, and mode "rect" requires `rect`.'
            )
        )
        .min(1)
        .max(10),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const res = await executeForTab<{
          count: number;
          shots: Array<{
            index: number;
            label: string;
            mode: 'full' | 'layer' | 'rect';
            layerId?: string;
            isolateLayerIds?: string[];
            bannerText: string;
            region: { x: number; y: number; width: number; height: number };
            dataUrl: string;
          }>;
        }>(
          {
            type: 'capture_inspection_shots',
            showRulers: args.showRulers ?? true,
            showBboxLabels: args.showBboxLabels ?? false,
            shots: args.shots,
          },
          targetTabId,
          45_000
        );

        if (!res.ok || !res.data || !Array.isArray(res.data.shots) || res.data.shots.length === 0) {
          return formatToolResult({
            ok: false,
            error: res.error || 'Failed to render inspection shots in VectorMotion Studio.',
          });
        }

        const clearFolder = args.clearFolder !== false;
        let filenamePrefix: string | undefined;

        if (!clearFolder) {
          filenamePrefix = getCachedBridgeTabName(targetTabId);
          if (!filenamePrefix) {
            try {
              const listRes = await bridge.executeCommand<{
                tabs?: Array<{ id?: string; tabId?: string; name?: string; isActive?: boolean; active?: boolean }>;
              }>({ type: 'list_document_tabs' }, 10_000);
              const tabs = listRes.data?.tabs ?? [];
              const matched = targetTabId
                ? tabs.find((t) => (t.id ?? t.tabId) === targetTabId)
                : tabs.find((t) => Boolean(t.isActive ?? t.active)) ?? tabs[0];
              if (matched?.name) {
                filenamePrefix = matched.name;
                cacheBridgeTabName(matched.id ?? matched.tabId, matched.name);
              }
            } catch {
              // Best-effort lookup; fall back to tabId if available
            }
          }
          if (!filenamePrefix && targetTabId) {
            filenamePrefix = targetTabId;
          }
        }

        const saved = saveInspectionShotsToDisk(
          res.data.shots.map((s) => ({
            label: s.label,
            dataUrl: s.dataUrl,
          })),
          {
            clearFolder,
            filenamePrefix,
          }
        );

        const folderDisplay = 'inspection-shots/';

        bridge.broadcast({
          kind: 'inspection_shots_ready',
          count: saved.files.length,
          folderPath: saved.folderPath,
          files: saved.files,
        });


        return formatToolResult({
          ok: true,
          data: {
            count: saved.files.length,
            clearFolder,
            folder: folderDisplay,
            folderPath: saved.folderPath,
            files: saved.files,
            shots: res.data.shots.map((s, idx) => ({
              file: saved.files[idx],
              label: s.label,
              mode: s.mode,
              ...(s.layerId ? { layerId: s.layerId } : {}),
              ...(s.isolateLayerIds ? { isolateLayerIds: s.isolateLayerIds } : {}),
              bannerText: s.bannerText,
              region: s.region,
            })),
            note: `Saved ${saved.files.length} labeled inspection shot(s) to ${folderDisplay}. Pause now and wait for the user to open ${folderDisplay} and paste the screenshots into chat before making further edits.`,
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  studioServer.tool(
    'capture_tabs_overview',
    'Render 1 full-artboard preview JPEG per specified tab (or all non-empty open tabs when `tabIds` is omitted) in a single tool call, saving cleanly named files flat into `inspection-shots/` (e.g., `Ramadan_Lanterns_Seamless_Pattern.jpg`). Automatically wipes all previous files and any leftover subdirectories in `inspection-shots/` by default (`clearFolder: true`); pass `clearFolder: false` to keep existing files. Renders strictly offscreen per tab without hijacking the user UI viewport.',
    {
      tabIds: z
        .array(z.string().min(1).max(80))
        .min(1)
        .optional()
        .describe('Optional list of open tab IDs to capture. Omit to capture all non-empty open tabs.'),
      clearFolder: z
        .boolean()
        .optional()
        .describe('When true (default), wipes all existing files and subdirectories in `inspection-shots/` before saving.'),
    },
    async (args) => {
      try {
        const listRes = await bridge.executeCommand<{
          tabs?: Array<{
            id?: string;
            tabId?: string;
            name?: string;
            width?: number;
            height?: number;
            layerCount?: number;
            isEmpty?: boolean;
          }>;
        }>({ type: 'list_document_tabs' });

        if (!listRes.ok || !Array.isArray(listRes.data?.tabs)) {
          return formatToolResult({
            ok: false,
            error: listRes.error || 'Failed to list open tabs for overview capture.',
          });
        }

        const allTabs = listRes.data.tabs
          .map((t) => {
            const id = (t.id ?? t.tabId ?? '').trim();
            const name = (t.name ?? id ?? 'Untitled_Tab').trim() || 'Untitled_Tab';
            const layerCount = typeof t.layerCount === 'number' ? t.layerCount : 0;
            const isEmpty = typeof t.isEmpty === 'boolean' ? t.isEmpty : layerCount === 0;
            return {
              id,
              name,
              width: typeof t.width === 'number' ? t.width : 0,
              height: typeof t.height === 'number' ? t.height : 0,
              layerCount,
              isEmpty,
            };
          })
          .filter((t) => t.id.length > 0);

        const missingTabIds: string[] = [];
        const skippedEmptyTabs: Array<{ tabId: string; tabName: string }> = [];
        let targetTabs: typeof allTabs;

        if (args.tabIds && args.tabIds.length > 0) {
          const byId = new Map(allTabs.map((t) => [t.id, t]));
          targetTabs = [];
          for (const requestedId of args.tabIds) {
            const found = byId.get(requestedId.trim());
            if (found) targetTabs.push(found);
            else missingTabIds.push(requestedId);
          }
        } else {
          targetTabs = [];
          for (const t of allTabs) {
            if (t.isEmpty) {
              skippedEmptyTabs.push({ tabId: t.id, tabName: t.name });
            } else {
              targetTabs.push(t);
            }
          }
        }

        if (targetTabs.length === 0) {
          return formatToolResult({
            ok: false,
            error:
              missingTabIds.length > 0
                ? `None of the requested tabIds were found: ${missingTabIds.join(', ')}`
                : 'No non-empty open tabs found to capture.',
          });
        }

        const renderedInputs: Array<{ tabId: string; tabName: string; width: number; height: number; dataUrl: string }> = [];
        const failedTabs: Array<{ tabId: string; tabName: string; error: string }> = [];

        for (const tab of targetTabs) {
          const shotRes = await bridge.executeCommand<{
            shots?: Array<{ dataUrl?: string }>;
          }>(
            {
              type: 'capture_inspection_shots',
              tabId: tab.id,
              showRulers: false,
              showBboxLabels: false,
              shots: [{ label: tab.name, mode: 'full', showRulers: false, showBboxLabels: false }],
            },
            45_000
          );
          const dataUrl = shotRes.data?.shots?.[0]?.dataUrl;
          if (!shotRes.ok || !dataUrl) {
            failedTabs.push({
              tabId: tab.id,
              tabName: tab.name,
              error: shotRes.error || 'Empty overview image returned',
            });
            continue;
          }
          renderedInputs.push({
            tabId: tab.id,
            tabName: tab.name,
            width: tab.width,
            height: tab.height,
            dataUrl,
          });
        }

        if (renderedInputs.length === 0) {
          return formatToolResult({
            ok: false,
            error: `Failed to render any tab overview shots: ${failedTabs.map((f) => `${f.tabName}: ${f.error}`).join('; ')}`,
          });
        }

        const clearFolder = args.clearFolder !== false;
        const saved = saveTabOverviewShotsToDisk(
          renderedInputs.map((r) => ({ tabName: r.tabName, dataUrl: r.dataUrl })),
          { clearFolder }
        );

        if (typeof bridge.broadcast === 'function') {
          bridge.broadcast({
            kind: 'inspection_shots_ready',
            count: saved.files.length,
            folderPath: saved.folderPath,
            files: saved.files,
          });
        }

        return formatToolResult({
          ok: true,
          data: {
            count: saved.files.length,
            folder: 'inspection-shots/',
            folderPath: saved.folderPath,
            clearFolder,
            files: saved.files,
            capturedTabs: renderedInputs.map((r, idx) => ({
              tabId: r.tabId,
              tabName: r.tabName,
              file: saved.files[idx],
              width: r.width,
              height: r.height,
            })),
            ...(skippedEmptyTabs.length > 0 ? { skippedEmptyTabs } : {}),
            ...(missingTabIds.length > 0 ? { missingTabIds } : {}),
            ...(failedTabs.length > 0 ? { failedTabs } : {}),
          },
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  // 8. Safe Sequential Batch Workflow & Opaque Baking Tools (Recommended: 3–5 per batch, max 10)
  studioServer.tool(
    'batch_gallery_prep',
    'Sequentially prepare up to 10 saved Project Gallery artworks (recommended 3–5 per batch for browser stability) with per-project error isolation: (1) fetch SVG once, (2) write timestamped JSON backup to `workspace/backups/` (default `createBackup: true`), (3) open in Studio tab (default `openTabs: true`), and (4) run Single-Source-of-Truth stock + seam audits and pure-SVG-geometry bbox extraction in Node (zero browser audit lag). Returns compact per-project payload containing `projectId`, `tabId`, `name`, `width`, `height`, `backgroundColor`, `isPattern`, `defsSvg`, `backdropColors`, and ONLY `dirtyLayers` (`[{ layerId, parentId, name, bbox, innerSvg, issues }]`) — clean layer markup is omitted to save ~75% context.',
    {
      projectIds: z
        .array(z.string().min(1).max(120))
        .min(1)
        .max(10)
        .describe('Up to 10 Gallery project IDs to prep sequentially (recommended: 3–5 per batch).'),
      createBackup: z
        .boolean()
        .optional()
        .describe('When true (default), saves a timestamped JSON safety backup to `workspace/backups/` before any edits.'),
      openTabs: z
        .boolean()
        .optional()
        .describe('When true (default), opens each gallery project into a Studio tab and returns its `tabId`.'),
    },
    async (args) => {
      const createBackup = args.createBackup !== false;
      const openTabs = args.openTabs !== false;
      const results: Array<Record<string, unknown>> = [];

      const backupsDir = path.join(REPO_ROOT, 'workspace', 'backups');
      if (createBackup) {
        fs.mkdirSync(backupsDir, { recursive: true });
      }

      for (let idx = 0; idx < args.projectIds.length; idx++) {
        const projectId = args.projectIds[idx];
        try {
          const inspectRes = await executeForTab<Record<string, unknown>>(
            {
              type: 'inspect_gallery_project',
              projectId,
              includeImage: false,
              includeSvgCode: true,
              maxSvgChars: 10_000_000,
              includeLayerTree: false,
              includeAudit: false,
            },
            undefined,
            90_000,
            { suppressActivityEvent: true }
          );
          if (!inspectRes.ok || !inspectRes.data) {
            results.push({
              projectId,
              status: 'error',
              error: inspectRes.error || 'Failed to inspect gallery project.',
            });
            continue;
          }

          const projMeta = inspectRes.data.project as
            | {
                id?: string;
                name?: string;
                width?: number;
                height?: number;
                backgroundColor?: string;
                svgString?: string;
              }
            | undefined;
          const artboard = inspectRes.data.artboard as
            | { width?: number; height?: number; backgroundColor?: string }
            | undefined;

          const name = String(projMeta?.name ?? projectId);
          const svgString = String(
            inspectRes.data.svgCode ?? inspectRes.data.svg ?? projMeta?.svgString ?? ''
          );
          if (!svgString.trim()) {
            results.push({
              projectId,
              name,
              status: 'error',
              error: 'Gallery project returned empty SVG content.',
            });
            continue;
          }

          let backupPath: string | undefined;
          if (createBackup) {
            const slug =
              name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || 'gallery-project';
            const now = new Date();
            const pad2 = (n: number) => String(n).padStart(2, '0');
            const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
            let candidate = path.join(backupsDir, `${slug}-${stamp}.json`);
            if (fs.existsSync(candidate)) {
              candidate = path.join(backupsDir, `${slug}-${stamp}-${idx + 1}.json`);
            }
            const backupPayload = {
              version: 1,
              backedUpAt: now.toISOString(),
              ...inspectRes.data,
            };
            fs.writeFileSync(candidate, JSON.stringify(backupPayload, null, 2), 'utf8');
            backupPath = candidate;
          }

          let tabId: string | undefined;
          if (openTabs) {
            const openRes = await executeForTab<{
              tab?: { id?: string; tabId?: string; name?: string };
              tabId?: string;
            }>(
              { type: 'open_gallery_project', projectId },
              undefined,
              90_000,
              { suppressActivityEvent: true }
            );
            if (!openRes.ok) {
              results.push({
                projectId,
                name,
                status: 'error',
                ...(backupPath ? { backupPath } : {}),
                error: openRes.error || 'Failed to open gallery project in Studio tab.',
              });
              continue;
            }
            tabId = openRes.data?.tab?.id ?? openRes.data?.tab?.tabId ?? openRes.data?.tabId;
            if (tabId) {
              cacheBridgeTabName(tabId, openRes.data?.tab?.name ?? name);
            }
          }

          const analysis = analyzeProjectSvgInNode({
            svgString,
            documentName: name,
            width: artboard?.width ?? projMeta?.width,
            height: artboard?.height ?? projMeta?.height,
            backgroundColor: artboard?.backgroundColor ?? projMeta?.backgroundColor,
          });

          const status =
            analysis.failCount === 0 &&
            analysis.warnCount === 0 &&
            analysis.highSeamDefectCount === 0
              ? 'clean'
              : 'needs_fix';

          results.push({
            projectId,
            ...(tabId ? { tabId } : {}),
            name,
            status,
            ...(backupPath ? { backupPath } : {}),
            width: analysis.width,
            height: analysis.height,
            backgroundColor: analysis.backgroundColor,
            isPattern: analysis.isPattern,
            failCount: analysis.failCount,
            warnCount: analysis.warnCount,
            seamDefectCount: analysis.seamDefectCount,
            highSeamDefectCount: analysis.highSeamDefectCount,
            outOfBoundsCount: analysis.outOfBoundsCount,
            backdropColors: analysis.backdropColors,
            defsSvg: analysis.defsSvg,
            dirtyLayers: analysis.dirtyLayers,
            ...(analysis.rootOrDefsIssues.length > 0
              ? { rootOrDefsIssues: analysis.rootOrDefsIssues }
              : {}),
          });
        } catch (err) {
          results.push({
            projectId,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return formatToolResult({
        ok: true,
        data: {
          count: results.length,
          cleanCount: results.filter((r) => r.status === 'clean').length,
          needsFixCount: results.filter((r) => r.status === 'needs_fix').length,
          errorCount: results.filter((r) => r.status === 'error').length,
          projects: results,
        },
      });
    }
  );

  studioServer.tool(
    'batch_patch_documents',
    'Surgically patch targeted layers and `<defs>` across up to 10 open document tabs sequentially with per-tab error isolation. Preserves each document\'s original layer hierarchy (avoiding `set_document_svg` splitting unnamed `<g>` groups into `*_Part_1`, `*_Part_2`) and defaults `pruneUnusedDefs: true` so leftover `*_Screen` / `*_Multiply` gradients in `<defs>` are removed automatically without breaking Gallery Auto-Save.',
    {
      patches: z
        .array(
          z.object({
            tabId: z.string().min(1).max(80).describe('Target open Studio tab ID.'),
            defsSvg: z
              .string()
              .optional()
              .describe('Optional `<defs>` elements to merge (replaces matching IDs).'),
            removeDefIds: z
              .array(z.string().min(1))
              .optional()
              .describe('Optional explicit `<defs>` IDs to delete (e.g., legacy `*_Screen`/`*_Multiply` gradients).'),
            pruneUnusedDefs: z
              .boolean()
              .optional()
              .describe('When true (default for `batch_patch_documents`), prunes all transitively unreferenced `<defs>` after applying layer/def updates.'),
            upsertLayers: z
              .array(z.object(UpsertLayerShape))
              .optional()
              .describe('Optional layers to create or update surgically in this tab.'),
            deleteLayerIds: z
              .array(z.string().min(1))
              .optional()
              .describe('Optional layer IDs to delete from this tab.'),
          })
        )
        .min(1)
        .max(10),
    },
    async (args) => {
      const results: Array<Record<string, unknown>> = [];

      for (const patch of args.patches) {
        const layersToUpsert = (patch.upsertLayers ?? []).map((item) => ({
          ...item,
          stripWrapperOpacityAndBlend: item.stripWrapperOpacityAndBlend ?? true,
        }));
        const pruneUnusedDefs = patch.pruneUnusedDefs !== false;

        if (
          layersToUpsert.length === 0 &&
          !(patch.defsSvg && patch.defsSvg.trim().length > 0) &&
          !(patch.removeDefIds && patch.removeDefIds.length > 0) &&
          !(patch.deleteLayerIds && patch.deleteLayerIds.length > 0) &&
          !pruneUnusedDefs
        ) {
          results.push({
            tabId: patch.tabId,
            status: 'error',
            error: 'Patch must include at least one of upsertLayers, defsSvg, removeDefIds, deleteLayerIds, or pruneUnusedDefs.',
          });
          continue;
        }

        try {
          const res = await runSerialized(patch.tabId, async () => {
            const MAX_LAYERS_PER_CHUNK = 15;
            const MAX_CHUNK_BYTES = 250 * 1024;
            type PatchLayerItem = (typeof layersToUpsert)[number];
            const chunks: PatchLayerItem[][] = [];
            let cur: PatchLayerItem[] = [];
            let bytes = 0;

            for (const layer of layersToUpsert) {
              const approxBytes = Buffer.byteLength(JSON.stringify(layer), 'utf8');
              if (
                cur.length > 0 &&
                (cur.length >= MAX_LAYERS_PER_CHUNK || bytes + approxBytes > MAX_CHUNK_BYTES)
              ) {
                chunks.push(cur);
                cur = [];
                bytes = 0;
              }
              cur.push(layer);
              bytes += approxBytes;
            }
            if (cur.length > 0) chunks.push(cur);
            if (chunks.length === 0) chunks.push([]);

            let upsertedCount = 0;
            let deletedLayerIds: string[] | undefined;
            let removedDefIds: string[] | undefined;
            let prunedDefsCount: number | undefined;
            let auditStatus: unknown;
            let auditIssues: unknown;

            for (let i = 0; i < chunks.length; i++) {
              const isFirst = i === 0;
              const isLast = i === chunks.length - 1;
              const chunkRes = await executeForTab<{
                results?: Array<Record<string, unknown>>;
                deletedLayerIds?: string[];
                removedDefIds?: string[];
                prunedDefsCount?: number;
                auditStatus?: unknown;
                auditIssues?: unknown;
              }>(
                {
                  type: 'batch_upsert_layers',
                  layers: chunks[i],
                  ...(!isLast ? { skipAudit: true } : {}),
                  ...(isFirst && patch.defsSvg ? { defsSvg: patch.defsSvg } : {}),
                  ...(isLast && patch.deleteLayerIds && patch.deleteLayerIds.length > 0
                    ? { deleteLayerIds: patch.deleteLayerIds }
                    : {}),
                  ...(isLast && patch.removeDefIds && patch.removeDefIds.length > 0
                    ? { removeDefIds: patch.removeDefIds }
                    : {}),
                  ...(isLast && pruneUnusedDefs ? { pruneUnusedDefs: true } : {}),
                },
                patch.tabId,
                90_000,
                { suppressActivityEvent: true }
              );
              if (!chunkRes.ok) {
                return {
                  ok: false as const,
                  error: chunkRes.error || `Patch failed on chunk ${i + 1}/${chunks.length}`,
                };
              }
              upsertedCount += Array.isArray(chunkRes.data?.results)
                ? chunkRes.data!.results.length
                : 0;
              if (isLast) {
                deletedLayerIds = chunkRes.data?.deletedLayerIds;
                removedDefIds = chunkRes.data?.removedDefIds;
                prunedDefsCount = chunkRes.data?.prunedDefsCount;
              }
              auditStatus = chunkRes.data?.auditStatus;
              auditIssues = chunkRes.data?.auditIssues;
            }

            emitBridgeTabActivity(patch.tabId, 'batch_patch_documents');
            return {
              ok: true as const,
              upsertedCount,
              deletedLayerIds,
              removedDefIds,
              prunedDefsCount,
              auditStatus,
              auditIssues,
            };
          });

          if (!res.ok) {
            results.push({
              tabId: patch.tabId,
              status: 'error',
              error: res.error,
            });
          } else {
            results.push({
              tabId: patch.tabId,
              status: 'patched',
              upsertedCount: res.upsertedCount,
              ...(res.deletedLayerIds && res.deletedLayerIds.length > 0
                ? { deletedLayerIds: res.deletedLayerIds }
                : {}),
              ...(res.removedDefIds && res.removedDefIds.length > 0
                ? { removedDefIds: res.removedDefIds }
                : {}),
              ...(typeof res.prunedDefsCount === 'number' && res.prunedDefsCount > 0
                ? { prunedDefsCount: res.prunedDefsCount }
                : {}),
              ...(res.auditStatus !== undefined ? { auditStatus: res.auditStatus } : {}),
              ...(res.auditIssues !== undefined ? { auditIssues: res.auditIssues } : {}),
            });
          }
        } catch (err) {
          results.push({
            tabId: patch.tabId,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return formatToolResult({
        ok: true,
        data: {
          count: results.length,
          patchedCount: results.filter((r) => r.status === 'patched').length,
          errorCount: results.filter((r) => r.status === 'error').length,
          results,
        },
      });
    }
  );

  studioServer.tool(
    'bake_layer_opaque',
    'Surgically pre-blend `opacity < 1`, `fill-opacity`, `stroke-opacity`, `rgba()`, gradient `stop-opacity < 1`, AND `mix-blend-mode` (`multiply` and `screen`) on specific target layer(s) against each layer\'s exact local `targetBgHex` without flattening the entire canvas to a single color. Strips `mix-blend-mode` attributes/styles, clones any referenced gradients under unique opaque IDs so sibling layers sharing those gradients stay untouched, patches ONLY the targeted layers, and prunes orphaned legacy `<defs>` automatically.',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Single-layer shorthand: existing layer ID to bake opaque (pair with `targetBgHex`).'),
      targetBgHex: z
        .string()
        .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
        .optional()
        .describe('Single-layer shorthand: local `#RRGGBB` background hex behind `layerId`.'),
      layers: z
        .array(
          z.object({
            layerId: z.string().min(1).max(80),
            targetBgHex: z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
          })
        )
        .min(1)
        .max(30)
        .optional()
        .describe('Multi-layer array of `{ layerId, targetBgHex }` entries to bake sequentially in one pass.'),
      pruneUnusedDefs: z
        .boolean()
        .optional()
        .describe('When true (default), removes orphaned legacy translucent/`*_Screen`/`*_Multiply` gradients after baking.'),
    },
    async (args) => {
      const targets =
        args.layers && args.layers.length > 0
          ? args.layers
          : args.layerId && args.targetBgHex
            ? [{ layerId: args.layerId, targetBgHex: args.targetBgHex }]
            : [];

      if (targets.length === 0) {
        return formatToolResult({
          ok: false,
          error:
            'bake_layer_opaque requires either `layers: [{ layerId, targetBgHex }]` or single-layer `{ layerId, targetBgHex }`.',
        });
      }

      const targetTabId = resolveTargetTabId(args.tabId);
      const pruneUnusedDefs = args.pruneUnusedDefs !== false;

      return runSerialized(targetTabId, async () => {
        try {
          const docRes = await executeForTab<{
            id?: string;
            name?: string;
            svg?: string;
          }>(
            { type: 'get_document_svg' },
            targetTabId,
            90_000,
            { suppressActivityEvent: true }
          );
          if (!docRes.ok || !docRes.data?.svg) {
            return formatToolResult({
              ok: false,
              error: docRes.error || 'Failed to fetch live document SVG for opaque layer baking.',
            });
          }

          const baked = bakeLayersOpaqueInSvg(docRes.data.svg, targets);
          if (baked.upserts.length === 0) {
            return formatToolResult({
              ok: false,
              error: `None of the requested layer IDs were found: ${baked.missingLayerIds.join(', ')}`,
            });
          }

          const patchRes = await executeForTab<{
            results?: Array<Record<string, unknown>>;
            prunedDefsCount?: number;
            auditStatus?: unknown;
            auditIssues?: unknown;
          }>(
            {
              type: 'batch_upsert_layers',
              layers: baked.upserts.map((u) => ({
                id: u.id,
                innerSvg: u.innerSvg,
                stripWrapperOpacityAndBlend: true,
              })),
              ...(baked.defsSvg ? { defsSvg: baked.defsSvg } : {}),
              pruneUnusedDefs,
            },
            targetTabId,
            90_000
          );

          if (!patchRes.ok) {
            return formatToolResult({
              ok: false,
              error: patchRes.error || 'Failed to apply baked opaque layers to Studio document.',
            });
          }

          return formatToolResult({
            ok: true,
            data: {
              ...(targetTabId ? { tabId: targetTabId } : {}),
              bakedLayers: baked.bakedLayers,
              ...(baked.missingLayerIds.length > 0
                ? { missingLayerIds: baked.missingLayerIds }
                : {}),
              ...(typeof patchRes.data?.prunedDefsCount === 'number'
                ? { prunedDefsCount: patchRes.data.prunedDefsCount }
                : {}),
              auditStatus: patchRes.data?.auditStatus,
              ...(patchRes.data?.auditIssues !== undefined
                ? { auditIssues: patchRes.data.auditIssues }
                : {}),
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  studioServer.tool(
    'batch_finalize_tabs',
    'Sequentially verify and finalize up to 10 open Studio tabs with strict per-tab safety gating and error isolation. Runs BOTH shared core `run_stock_audit` AND `audit_seams` in Node (zero browser audit timeout), blocks finalization whenever `failCount > 0` (and `warnCount > 0` when `strictWarnings: true`; NEVER bypasses with `allowLegacyUnsafe`), validates clean EPS-10 SVG export in memory without writing `.svg` files to `workspace/exports`, preserves Gallery Auto-Save (`saveToGallery: true` default), optionally marks tabs `"ready"` / moves to front, and defaults `captureOverview: true` ONLY when `failCount === 0 && highSeamDefectCount === 0` (capturing 1 lightweight full-scene overview JPEG per passing tab into `inspection-shots/`).',
    {
      tabIds: z
        .array(z.string().min(1).max(80))
        .min(1)
        .max(10)
        .describe('Up to 10 open Studio tab IDs to finalize sequentially (recommended: 3–5 per batch).'),
      exportSvg: z
        .boolean()
        .optional()
        .describe('When true (default), runs strict validation-only `export_clean_svg` in memory (no `.svg` files written to `workspace/exports`).'),
      saveToGallery: z
        .boolean()
        .optional()
        .describe('Defaults to `true` (preserves automatic Project Gallery persistence on every tab mutation).'),
      strictWarnings: z
        .boolean()
        .optional()
        .describe('Defaults to `false`. When true, also blocks finalization if `warnCount > 0`.'),
      markReady: z
        .boolean()
        .optional()
        .describe('When true (default false), sets passing tabs to status `"ready"`.'),
      moveToFront: z
        .boolean()
        .optional()
        .describe('When true (default false), moves passing tabs to the front of the tab bar.'),
      captureOverview: z
        .boolean()
        .optional()
        .describe('Optional override for saving 1 full-scene overview JPEG per passing tab to `inspection-shots/`. When omitted, defaults to `true` ONLY when `failCount === 0 && highSeamDefectCount === 0`.'),
      includeVisualInspection: z
        .boolean()
        .optional()
        .describe('Alias for `captureOverview`.'),
      clearInspectionFolder: z
        .boolean()
        .optional()
        .describe('When true (default), clears `inspection-shots/` once before saving this batch\'s overview JPEGs.'),
    },
    async (args) => {
      const exportSvg = args.exportSvg !== false;
      const saveToGallery = args.saveToGallery !== false;
      const strictWarnings = args.strictWarnings === true;
      const markReady = args.markReady === true;
      const moveToFront = args.moveToFront === true;
      const explicitOverview = args.captureOverview ?? args.includeVisualInspection;
      const clearInspectionFolder = args.clearInspectionFolder !== false;

      const results: Array<Record<string, unknown>> = [];
      const overviewCaptures: Array<{
        resultIndex: number;
        tabName: string;
        dataUrl: string;
      }> = [];

      for (const tabId of args.tabIds) {
        try {
          const docRes = await executeForTab<{
            id?: string;
            name?: string;
            artboard?: { width?: number; height?: number; backgroundColor?: string };
            svg?: string;
          }>(
            { type: 'get_document_svg' },
            tabId,
            90_000,
            { suppressActivityEvent: true }
          );

          if (!docRes.ok || !docRes.data?.svg) {
            results.push({
              tabId,
              status: 'error',
              error: docRes.error || 'Failed to read document SVG from tab.',
            });
            continue;
          }

          const title = String(docRes.data.name ?? getCachedBridgeTabName(tabId) ?? tabId);
          cacheBridgeTabName(tabId, title);

          const analysis = analyzeProjectSvgInNode({
            svgString: docRes.data.svg,
            documentName: title,
            width: docRes.data.artboard?.width,
            height: docRes.data.artboard?.height,
            backgroundColor: docRes.data.artboard?.backgroundColor,
          });

          const blockedByFail = analysis.failCount > 0;
          const blockedByWarn = strictWarnings && analysis.warnCount > 0;

          if (blockedByFail || blockedByWarn) {
            const blockingIssues = analysis.stockReport.issues
              .filter((i) => i.severity === 'FAIL' || (strictWarnings && i.severity === 'WARN'))
              .slice(0, 20)
              .map((i) => ({
                severity: i.severity,
                code: i.code,
                layerId: i.layerId,
                message: i.message,
              }));

            results.push({
              tabId,
              title,
              status: 'needs_fix',
              failCount: analysis.failCount,
              warnCount: analysis.warnCount,
              seamDefectCount: analysis.seamDefectCount,
              highSeamDefectCount: analysis.highSeamDefectCount,
              exportValidated: false,
              galleryAutoSaved: saveToGallery,
              blockingIssues,
            });
            continue;
          }

          let exportValidated = false;
          let svgBytes: number | undefined;
          if (exportSvg) {
            const expRes = await executeForTab<{ svg?: string }>(
              {
                type: 'export_clean_svg',
                backgroundMode: 'solid',
                clipToArtboard: true,
                allowLegacyUnsafe: false,
                microstockEps10Safe: false,
                flattenOpacity: false,
              },
              tabId,
              90_000,
              { suppressActivityEvent: true }
            );
            if (!expRes.ok) {
              results.push({
                tabId,
                title,
                status: 'needs_fix',
                failCount: analysis.failCount,
                warnCount: analysis.warnCount,
                seamDefectCount: analysis.seamDefectCount,
                highSeamDefectCount: analysis.highSeamDefectCount,
                exportValidated: false,
                galleryAutoSaved: saveToGallery,
                error: expRes.error || 'Clean SVG export validation failed.',
              });
              continue;
            }
            exportValidated = true;
            if (typeof expRes.data?.svg === 'string') {
              svgBytes = Buffer.byteLength(expRes.data.svg, 'utf8');
            }
          }

          const shouldCaptureOverview =
            explicitOverview !== undefined
              ? explicitOverview
              : analysis.failCount === 0 && analysis.highSeamDefectCount === 0;

          let overviewCaptureError: string | undefined;
          let capturedDataUrl: string | undefined;
          if (shouldCaptureOverview) {
            const capRes = await executeForTab<{
              shots?: Array<{ label: string; dataUrl: string }>;
            }>(
              {
                type: 'capture_inspection_shots',
                showRulers: false,
                showBboxLabels: false,
                shots: [{ label: 'overview', mode: 'full', showRulers: false, showBboxLabels: false }],
              },
              tabId,
              90_000,
              { suppressActivityEvent: true }
            );
            if (capRes.ok && capRes.data?.shots?.[0]?.dataUrl) {
              capturedDataUrl = capRes.data.shots[0].dataUrl;
            } else {
              overviewCaptureError =
                capRes.error || 'Overview inspection shot returned no image.';
            }
          }

          let markedReady = false;
          if (markReady) {
            const statusRes = await bridge.executeCommand({
              type: 'set_tab_status',
              tabId,
              status: 'ready',
            });
            markedReady = statusRes.ok;
          }

          let movedToFront = false;
          if (moveToFront) {
            const moveRes = await bridge.executeCommand({
              type: 'reorder_tabs',
              moveToFront: [tabId],
            });
            movedToFront = moveRes.ok;
          }

          const entry: Record<string, unknown> = {
            tabId,
            title,
            status: 'finalized',
            failCount: analysis.failCount,
            warnCount: analysis.warnCount,
            seamDefectCount: analysis.seamDefectCount,
            highSeamDefectCount: analysis.highSeamDefectCount,
            exportValidated,
            ...(svgBytes !== undefined ? { svgBytes } : {}),
            galleryAutoSaved: saveToGallery,
            ...(markedReady ? { markedReady: true } : {}),
            ...(movedToFront ? { movedToFront: true } : {}),
            ...(overviewCaptureError ? { overviewCaptureError } : {}),
          };
          const resultIndex = results.push(entry) - 1;
          if (capturedDataUrl) {
            overviewCaptures.push({
              resultIndex,
              tabName: title,
              dataUrl: capturedDataUrl,
            });
          }
        } catch (err) {
          results.push({
            tabId,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      let inspectionFolderPath: string | undefined;
      if (overviewCaptures.length > 0) {
        const saved = saveTabOverviewShotsToDisk(
          overviewCaptures.map((c) => ({ tabName: c.tabName, dataUrl: c.dataUrl })),
          { clearFolder: clearInspectionFolder }
        );
        inspectionFolderPath = saved.folderPath;
        for (let i = 0; i < overviewCaptures.length; i++) {
          const cap = overviewCaptures[i];
          if (saved.files[i]) {
            results[cap.resultIndex].overviewShot = saved.files[i];
          }
        }
        if (typeof bridge.broadcast === 'function') {
          bridge.broadcast({
            kind: 'inspection_shots_ready',
            count: saved.files.length,
            folderPath: saved.folderPath,
            files: saved.files,
          });
        }
      }

      return formatToolResult({
        ok: true,
        data: {
          count: results.length,
          finalizedCount: results.filter((r) => r.status === 'finalized').length,
          needsFixCount: results.filter((r) => r.status === 'needs_fix').length,
          errorCount: results.filter((r) => r.status === 'error').length,
          ...(inspectionFolderPath ? { inspectionFolderPath } : {}),
          tabs: results,
        },
      });
    }
  );

  studioServer.tool(
    'batch_update_tabs',
    'Sequentially update tab status (`"none" | "in_progress" | "ready" | "needs_attention"`), ordering (`moveToFront`, `moveToBack`, `toIndex`), and/or title (`newName`) across multiple open Studio tabs in one call with per-tab error isolation.',
    {
      updates: z
        .array(
          z.object({
            tabId: z.string().min(1).max(80),
            status: TabStatusZod.optional(),
            moveToFront: z.boolean().optional(),
            moveToBack: z.boolean().optional(),
            toIndex: z.number().int().min(0).optional(),
            newName: z.string().min(1).max(120).optional(),
          })
        )
        .min(1)
        .max(20),
    },
    async (args) => {
      const results: Array<Record<string, unknown>> = [];

      for (const update of args.updates) {
        const applied: string[] = [];
        try {
          if (
            update.status === undefined &&
            update.moveToFront !== true &&
            update.moveToBack !== true &&
            typeof update.toIndex !== 'number' &&
            !update.newName
          ) {
            results.push({
              tabId: update.tabId,
              status: 'error',
              error: 'No update field provided (pass status, moveToFront, moveToBack, toIndex, or newName).',
            });
            continue;
          }

          if (update.newName) {
            const renameRes = await bridge.executeCommand({
              type: 'rename_tab',
              tabId: update.tabId,
              newName: update.newName,
            });
            if (!renameRes.ok) {
              throw new Error(renameRes.error || 'rename_tab failed');
            }
            cacheBridgeTabName(update.tabId, update.newName);
            applied.push(`rename:${update.newName}`);
          }

          if (update.status !== undefined) {
            const statusRes = await bridge.executeCommand({
              type: 'set_tab_status',
              tabId: update.tabId,
              status: update.status,
            });
            if (!statusRes.ok) {
              throw new Error(statusRes.error || 'set_tab_status failed');
            }
            applied.push(`status:${update.status}`);
          }

          if (update.moveToFront === true) {
            const moveRes = await bridge.executeCommand({
              type: 'reorder_tabs',
              moveToFront: [update.tabId],
            });
            if (!moveRes.ok) {
              throw new Error(moveRes.error || 'reorder_tabs(moveToFront) failed');
            }
            applied.push('moveToFront');
          } else if (update.moveToBack === true) {
            const moveRes = await bridge.executeCommand({
              type: 'reorder_tabs',
              moveToBack: [update.tabId],
            });
            if (!moveRes.ok) {
              throw new Error(moveRes.error || 'reorder_tabs(moveToBack) failed');
            }
            applied.push('moveToBack');
          } else if (typeof update.toIndex === 'number') {
            const moveRes = await bridge.executeCommand({
              type: 'reorder_tabs',
              tabId: update.tabId,
              toIndex: update.toIndex,
            });
            if (!moveRes.ok) {
              throw new Error(moveRes.error || 'reorder_tabs(toIndex) failed');
            }
            applied.push(`toIndex:${update.toIndex}`);
          }

          results.push({
            tabId: update.tabId,
            status: 'updated',
            applied,
          });
        } catch (err) {
          results.push({
            tabId: update.tabId,
            status: 'error',
            applied,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return formatToolResult({
        ok: true,
        data: {
          count: results.length,
          updatedCount: results.filter((r) => r.status === 'updated').length,
          errorCount: results.filter((r) => r.status === 'error').length,
          results,
        },
      });
    }
  );

  studioServer.tool(
    'audit_layout_precision',
    'Deterministic 0ms hybrid layout precision auditor running directly in Node.js (zero external APIs, zero browser audit timeouts). Catches 6 exact geometric alignment & containment defects across both managed sub-layers AND direct child primitives inside single `<g>` containers: `CONTAINMENT_OVERFLOW` (inner shapes spilling outside parent container), `ROUNDED_CORNER_BLEED` (sharp child corners poking outside rounded `<rect rx>` / curved arc parent corners — clip-aware), `FLUSH_EDGE_UNDERFLOW` (2–45px unintended gap short of a flush edge), `CENTER_ALIGNMENT_DRIFT` (3–35px off-center drift inside badges/circles/cards), `GRID_ALIGNMENT_DRIFT` (misaligned baselines or uneven inter-item gaps in multi-card/icon rows/columns), and opt-in `BILATERAL_ASYMMETRY` (left/right or top/bottom mirror drift on layers tagged `data-vm-symmetric="x|y"` or passed via `symmetryLayerIds`, with optional explicit `axisCoord`). Honors strict `data-vm-inside`, `data-vm-flush`, `data-vm-symmetric`, and `data-vm-grid` authoring tags plus conservative auto-detection on untagged containers.',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Optional semantic group ID to audit exclusively (omit to audit the entire target document).'),
      checks: z
        .array(z.enum(['containment', 'flush', 'alignment', 'symmetry']))
        .min(1)
        .optional()
        .describe('Optional subset of check categories to run: containment (overflow + rounded corner bleed), flush (edge underflow), alignment (center + grid drift), symmetry (opt-in bilateral symmetry). Omit to run all enabled checks.'),
      symmetryLayerIds: z
        .array(z.string().min(1).max(120))
        .min(1)
        .optional()
        .describe('Optional list of layer IDs to run bilateral symmetry verification on (in addition to any layers tagged `data-vm-symmetric="x|y"`).'),
      symmetryAxis: z
        .enum(['x', 'y'])
        .optional()
        .describe('Mirror axis for `symmetryLayerIds` (`"x"` mirrors left/right across a vertical axis, `"y"` mirrors top/bottom across a horizontal axis; defaults to `"x"`).'),
      axisCoord: z
        .number()
        .finite()
        .optional()
        .describe('Optional explicit mirror axis coordinate in artboard pixels (X coordinate when `symmetryAxis === "x"`, Y coordinate when `"y"`). Defaults to each tested layer bbox center; pass explicit center X/Y when testing icons with one-sided protrusions.'),
      tolerancePx: z
        .number()
        .min(0.5)
        .max(20)
        .optional()
        .describe('Base geometric tolerance in artboard pixels (default 2.0).'),
      maxDefects: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Maximum number of defects returned, sorted by severity and pixel magnitude (default 30).'),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const docRes = await executeForTab<{
          svg?: string;
          artboard?: { width?: number; height?: number };
        }>(
          { type: 'get_document_svg' },
          targetTabId,
          90_000,
          { suppressActivityEvent: true }
        );
        if (!docRes.ok || !docRes.data?.svg) {
          return formatToolResult({
            ok: false,
            error: docRes.error || 'Failed to fetch live document SVG for layout precision audit.',
          });
        }

        const report = analyzeLayoutPrecisionInNode({
          svgString: docRes.data.svg,
          width: docRes.data.artboard?.width,
          height: docRes.data.artboard?.height,
          options: {
            ...(args.layerId ? { layerId: args.layerId } : {}),
            ...(args.checks ? { checks: args.checks } : {}),
            ...(args.symmetryLayerIds ? { symmetryLayerIds: args.symmetryLayerIds } : {}),
            ...(args.symmetryAxis ? { symmetryAxis: args.symmetryAxis } : {}),
            ...(args.axisCoord !== undefined ? { axisCoord: args.axisCoord } : {}),
            ...(args.tolerancePx !== undefined ? { tolerancePx: args.tolerancePx } : {}),
            ...(args.maxDefects !== undefined ? { maxDefects: args.maxDefects } : {}),
          },
        });

        return formatToolResult({
          ok: true,
          data: report,
        });
      } catch (err) {
        return formatToolResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  );

  studioServer.tool(
    'fit_or_align_to_target',
    'Deterministic 0ms pure-JS preventive placement, alignment, fitting, and geometric EPS-10 clipping helper (ZERO `<clipPath>`). Centers, edge-aligns, flush-fits, or fits-inside any existing layer (`layerId`) or raw `innerSvg` against a `targetLayerId` or `targetRect` (including rounded `rx`/`ry` rects). Correctly transforms deltas and Paper.js boolean clip geometry into the destination `parentId` local coordinate space (via inverse parent matrix), anchors `flush*`/`fitInside` scaling to the target edge/center (never `(0,0)`), optionally insets for target stroke width (`insetForTargetStroke: true`), optionally geometrically intersects artwork against the target silhouette (`clipToTarget: true` via Paper.js, ZERO `<clipPath>`), and optionally applies `data-vm-inside`/`data-vm-flush` tags (`tagConstraints: true`, automatically stripped on `export_clean_svg`).',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Existing Studio layer ID to align/fit (mutually exclusive with `innerSvg`).'),
      innerSvg: z
        .string()
        .min(1)
        .optional()
        .describe('Raw SVG fragment to align/fit before inserting (provide when aligning newly authored markup instead of an existing `layerId`).'),
      defsSvg: z
        .string()
        .optional()
        .describe('Optional `<defs>` gradient markup needed by `innerSvg`.'),
      sourceBBox: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        })
        .optional()
        .describe('Optional explicit source bounding box override (auto-computed from geometry when omitted).'),
      targetLayerId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Existing Studio layer ID whose geometry defines the target bounds and optional clip silhouette (mutually exclusive with `targetRect`).'),
      targetRect: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
          rx: z.number().min(0).optional(),
          ry: z.number().min(0).optional(),
        })
        .optional()
        .describe('Explicit target rectangle in artboard coordinates (optionally rounded with `rx`/`ry` for geometric rounded-rect intersection).'),
      mode: z
        .enum([
          'center',
          'centerX',
          'centerY',
          'alignTop',
          'alignBottom',
          'alignLeft',
          'alignRight',
          'flushTop',
          'flushBottom',
          'flushLeft',
          'flushRight',
          'fitInside',
        ])
        .describe('Placement mode: center/centerX/centerY, alignTop/Bottom/Left/Right (translation only), flushTop/Bottom/Left/Right (snaps edge + spans parallel axis cleanly), or fitInside (scales & centers inside target minus paddingPx).'),
      paddingPx: z
        .number()
        .min(0)
        .max(1000)
        .optional()
        .describe('Optional inner inset padding in artboard pixels (default 0).'),
      preserveAspectRatio: z
        .boolean()
        .optional()
        .describe('Preserve aspect ratio when scaling in `fitInside` or `flush*` modes (default true for `fitInside`, false for `flush*`).'),
      insetForTargetStroke: z
        .boolean()
        .optional()
        .describe('When true (default false) and `targetLayerId` has a stroke, insets the effective target rect by half the target stroke width so inner fills do not cover borders.'),
      clipToTarget: z
        .boolean()
        .optional()
        .describe('When true (default false), geometrically intersects the aligned artwork against the target container silhouette (or rounded `targetRect`) via Paper.js with ZERO `<clipPath>`.'),
      tagConstraints: z
        .boolean()
        .optional()
        .describe('When true (default true when `targetLayerId` is provided), tags the output wrapper with `data-vm-inside` and/or `data-vm-flush` for deterministic auditing (auto-stripped on export).'),
      outputLayerId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Destination layer ID to upsert on canvas (defaults to `layerId` when modifying an existing layer).'),
      outputName: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Optional display name for the upserted layer.'),
      parentId: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Optional destination parent group ID (inherits existing parent when modifying `layerId` without specifying `parentId`).'),
      applyToCanvas: z
        .boolean()
        .optional()
        .describe('When true (default true whenever `outputLayerId` or `layerId` is provided), immediately upserts the aligned layer and any `<defs>` onto the canvas.'),
    },
    async (args) => {
      if (!args.layerId && !args.innerSvg) {
        return formatToolResult({
          ok: false,
          error: 'fit_or_align_to_target requires either `layerId` or `innerSvg`.',
        });
      }
      if (!args.targetLayerId && !args.targetRect) {
        return formatToolResult({
          ok: false,
          error: 'fit_or_align_to_target requires either `targetLayerId` or `targetRect`.',
        });
      }

      const targetTabId = resolveTargetTabId(args.tabId);

      return runSerialized(targetTabId, async () => {
        try {
          const docRes = await executeForTab<{ svg?: string }>(
            { type: 'get_document_svg' },
            targetTabId,
            90_000,
            { suppressActivityEvent: true }
          );
          if (!docRes.ok || !docRes.data?.svg) {
            return formatToolResult({
              ok: false,
              error: docRes.error || 'Failed to fetch live document SVG for fit_or_align_to_target.',
            });
          }

          const computed = computeFitOrAlignToTarget({
            documentSvg: docRes.data.svg,
            layerId: args.layerId,
            innerSvg: args.innerSvg,
            defsSvg: args.defsSvg,
            sourceBBox: args.sourceBBox,
            targetLayerId: args.targetLayerId,
            targetRect: args.targetRect,
            mode: args.mode,
            paddingPx: args.paddingPx,
            preserveAspectRatio: args.preserveAspectRatio,
            insetForTargetStroke: args.insetForTargetStroke,
            clipToTarget: args.clipToTarget,
            tagConstraints: args.tagConstraints,
            outputLayerId: args.outputLayerId,
            parentId: args.parentId,
          });

          const shouldApply =
            args.applyToCanvas !== false && Boolean(args.outputLayerId || args.layerId);
          let appliedToCanvas = false;

          if (shouldApply) {
            const upsertRes = await executeForTab(
              {
                type: 'batch_upsert_layers',
                ...(computed.defsSvg ? { defsSvg: computed.defsSvg } : {}),
                layers: [
                  {
                    id: computed.outputLayerId,
                    ...(args.outputName ? { name: args.outputName } : {}),
                    ...(computed.parentId ? { parentId: computed.parentId } : {}),
                    innerSvg: computed.innerSvg,
                  },
                ],
              },
              targetTabId,
              90_000
            );
            if (!upsertRes.ok) {
              return formatToolResult({
                ok: false,
                error: upsertRes.error || 'Failed to apply aligned layer onto canvas.',
              });
            }
            appliedToCanvas = true;
          }

          return formatToolResult({
            ok: true,
            data: {
              ...computed,
              appliedToCanvas,
            },
          });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 9.1 carve_shaded_region (Phase 2A — Multi-Overlay Geometric Clip-Shading, ZERO <clipPath>)
  studioServer.tool(
    'carve_shaded_region',
    'Illustrator Pathfinder multi-overlay geometric clip-shading tool (STRICTLY ZERO `<clipPath>`, ZERO `opacity < 1`). Intersects (or subtracts) an array of oversized shadow, terminator, bounce-light, highlight, or surface-band overlays cleanly against a single closed `host` silhouette (`layerId`, `d`, or `svg`), preserving each overlay\'s own 100% opaque `#RRGGBB` or `url(#...)` gradient fill/stroke and automatically clamping to artboard bounds. SEAMLESS MULTI-ZONE WORKFLOW: pair `boolean_path(operation: "unite")` -> `carve_shaded_region` to carve smooth multi-zone color transitions (e.g., magma -> lava flow, bark shading, core shadow + rim light) strictly inside ONE unified silhouette with zero internal borders or overhang bleed. Optionally auto-upserts via `targetLayerId` (nest inside the host prop group with `parentId`).',
    {
      ...OptionalTabIdField,
      host: PathInputSchema,
      overlays: z
        .array(
          z.object({
            layerId: z.string().min(1).max(80).optional().describe('Optional existing Studio layer ID to use as overlay geometry.'),
            d: z.string().min(1).optional().describe('Raw SVG path `d` attribute for this overlay.'),
            svg: z.string().min(1).optional().describe('Raw SVG fragment for this overlay.'),
            fill: z.string().optional().describe('100% opaque `#RRGGBB` or `url(#gradId)` fill override.'),
            stroke: z.string().optional().describe('Optional 100% opaque `#RRGGBB` stroke.'),
            strokeWidth: z.number().positive().max(200).optional(),
            fillRule: z.enum(['nonzero', 'evenodd']).optional(),
            defsSvg: z.string().optional().describe('Optional `<defs>` gradient markup referenced by this overlay.'),
            id: z.string().min(1).max(80).optional(),
            dataRole: z.string().min(1).max(48).optional().describe('Optional semantic role tag (e.g. "form-shadow", "rim-light", "bounce").'),
          })
        )
        .min(1)
        .max(40),
      operation: z
        .enum(['intersect', 'subtract'])
        .optional()
        .describe('"intersect" (default): clip overlays strictly inside `host`. "subtract": carve `host` out of overlays.'),
      clampToArtboard: z
        .boolean()
        .optional()
        .describe('When true (default), also clips carved output inside `[0..width, 0..height]` to prevent OUT_OF_BOUNDS defects.'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const hostRes = await resolvePathInput(args.host, targetTabId);
          const resolvedOverlays = [];
          for (const ov of args.overlays) {
            if (ov.layerId) {
              const ovRes = await resolvePathInput({ layerId: ov.layerId }, targetTabId);
              resolvedOverlays.push({
                svg: ovRes.resolved.svg,
                d: ovRes.resolved.d,
                fill: ov.fill,
                stroke: ov.stroke,
                strokeWidth: ov.strokeWidth,
                fillRule: ov.fillRule,
                defsSvg: ov.defsSvg ?? ovRes.canvasLayer?.referencedDefsSvg,
                id: ov.id,
                dataRole: ov.dataRole,
              });
            } else {
              resolvedOverlays.push({
                d: ov.d,
                svg: ov.svg,
                fill: ov.fill,
                stroke: ov.stroke,
                strokeWidth: ov.strokeWidth,
                fillRule: ov.fillRule,
                defsSvg: ov.defsSvg,
                id: ov.id,
                dataRole: ov.dataRole,
              });
            }
          }

          const artboard =
            args.clampToArtboard !== false ? await resolveTabArtboardSize(targetTabId) : undefined;
          const result = runCarveShadedRegion({
            host: hostRes.resolved,
            overlays: resolvedOverlays,
            operation: args.operation,
            artboard,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            defsSvg: result.defsSvg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 9.2 generate_surface_detail (Phase 2C — Deterministic Architectural Texture Generator)
  studioServer.tool(
    'generate_surface_detail',
    'Deterministic, anchor-capped, 100% opaque EPS-10 architectural surface texture generator (ZERO `<clipPath>`, ZERO `<pattern>`, ZERO `opacity < 1`, artboard-clamped). Generates full-coverage perspective-projected (`targetQuad`) or Paper.js silhouette-clipped (`host`) `terracotta_tiles`, `ashlar_stone`, `cobble_stone`, `wood_planks`, or `shutter_louvers` with subtle OKLab color variation, dark recessed crevices, and sunlit top bevels. Default caps: `maxPaths: 120, maxAnchors: 1600`. Optionally auto-upserts via `targetLayerId`.',
    {
      ...OptionalTabIdField,
      pattern: z.enum(['terracotta_tiles', 'ashlar_stone', 'cobble_stone', 'wood_planks', 'shutter_louvers']),
      targetQuad: z
        .object({
          tl: Point2DSchema,
          tr: Point2DSchema,
          br: Point2DSchema,
          bl: Point2DSchema,
        })
        .optional()
        .describe('Perspective destination quad `{ tl, tr, br, bl }` (e.g., from `create_2pt_perspective_box`).'),
      host: PathInputSchema.optional().describe('Optional closed host silhouette (`layerId`, `d`, or `svg`) to geometrically clip the generated surface detail into via Paper.js.'),
      rows: z.number().int().min(1).max(32).optional(),
      columns: z.number().int().min(1).max(32).optional(),
      baseColor: z.string().describe('Primary surface material #RRGGBB color.'),
      shadowColor: z.string().optional().describe('Optional crevice/under-lip shadow #RRGGBB (auto-derived cool shadow if omitted).'),
      highlightColor: z.string().optional().describe('Optional sunlit edge/bevel #RRGGBB (auto-derived warm tint if omitted).'),
      variation: z.number().min(0).max(0.45).optional().describe('Per-tile/plank OKLab color variation 0..0.45 (default 0.14).'),
      seed: z.number().int().optional().describe('Deterministic PRNG seed (default 2025).'),
      maxPaths: z.number().int().min(8).max(300).optional().describe('Path cap (default 120, max 300).'),
      maxAnchors: z.number().int().min(64).max(4000).optional().describe('Anchor cap (default 1600, max 4000).'),
      clampToArtboard: z.boolean().optional().describe('Clamp generated detail inside `[0..width, 0..height]` (default true).'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          if (!args.targetQuad && !args.host) {
            return formatToolResult({
              ok: false,
              error: 'generate_surface_detail requires either `targetQuad` or `host`.',
            });
          }
          const hostRes = args.host ? await resolvePathInput(args.host, targetTabId) : undefined;
          const artboard =
            args.clampToArtboard !== false ? await resolveTabArtboardSize(targetTabId) : undefined;
          const result = runGenerateSurfaceDetail({
            pattern: args.pattern,
            targetQuad: args.targetQuad,
            host: hostRes?.resolved,
            rows: args.rows,
            columns: args.columns,
            baseColor: args.baseColor,
            shadowColor: args.shadowColor,
            highlightColor: args.highlightColor,
            variation: args.variation,
            seed: args.seed,
            maxPaths: args.maxPaths,
            maxAnchors: args.maxAnchors,
            artboard,
          });

          const canvasSync = await optionalUpsertAndCleanup({
            tabId: targetTabId,
            targetLayerId: args.targetLayerId,
            targetName: args.targetName,
            parentId: args.parentId,
            innerSvg: result.svg,
            replaceSource: false,
          });

          if (canvasSync.upsertError) {
            return formatToolResult({ ok: false, error: canvasSync.upsertError });
          }

          return formatToolResult({ ok: true, data: { ...result, ...canvasSync } });
        } catch (err) {
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  );

  // 9.3 apply_lighting (Canonical Lighting Tool — Shared sRGB Prototype Engine, Atomic Preview/Apply)
  studioServer.tool(
    'apply_lighting',
    'Canonical lighting tool for 100% OPAQUE EPS-10 radial glows, multi-light compositing, narrow hotspots, and surface-aware lighting on known receiver layer(s). ALWAYS recomputes from preserved original receiver geometry/paint in deterministic order (`base -> lights[] -> shadows[]`) so repeated or updated calls never double-shade or erase shadows baked on the same receiver. Prefers 1 native `userSpaceOnUse` `<radialGradient>` (zero `fx`/`fy`) for a single isotropic light on a uniform solid receiver, and uses source-aware locally adaptive horizontal `<linearGradient>` strips otherwise (keeps disconnected shapes separate, preserves holes, ZERO `<clipPath>`, ZERO `opacity < 1`). Hard-fails explicitly on unknown/transparent backgrounds (`UNSUPPORTED_UNKNOWN_BACKGROUND`), unsupported SVG features, or budget breaches (`BUDGET_EXCEEDED`). Preview with `apply: false` (default); commit atomically with `apply: true`. Returns compact stats only (no huge SVG dump). For geometric overlay clipping use `carve_shaded_region`; for cast/contact shadows use `project_shadow`.',
    {
      ...OptionalTabIdField,
      receiverLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Single existing receiver layer ID to light.'),
      receiverLayerIds: z
        .array(z.string().min(1).max(80))
        .min(1)
        .max(20)
        .optional()
        .describe('Multiple existing receiver layer IDs to light atomically in one call.'),
      lights: z
        .array(
          z.object({
            id: z.string().min(1).max(80).optional(),
            cx: z.number(),
            cy: z.number(),
            rx: z.number().positive(),
            ry: z.number().positive(),
            color: z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
            strength: z.number().min(0).max(1),
            cutoffSigma: z.number().min(0.6).max(6).optional(),
          })
        )
        .max(16)
        .optional()
        .describe('Radial/point light specs (`cx, cy, rx, ry, color: "#RRGGBB", strength: 0..1`).'),
      replaceLights: z
        .boolean()
        .optional()
        .describe('When true, replaces all existing light effects on the receiver(s) while preserving shadows.'),
      removeEffectIds: z
        .array(z.string().min(1))
        .optional()
        .describe('Optional effect IDs to remove before recomputing.'),
      clearEffects: z
        .boolean()
        .optional()
        .describe('When true, restores original unbaked receiver geometry/paint and clears lights & shadows.'),
      budget: z
        .object({
          maxPaths: z.number().int().min(1).optional(),
          maxGradientDefs: z.number().int().min(1).optional(),
          maxAnchors: z.number().int().min(4).optional(),
          maxEstimatedSvgBytes: z.number().int().min(1024).optional(),
          maxSampleEvaluations: z.number().int().min(16).optional(),
          minRowHeightPx: z.number().min(0.1).max(18).optional(),
          maxRowHeightPx: z.number().min(0.5).max(120).optional(),
          coarseTolRgb: z.number().min(0.25).max(20).optional(),
          localTolRgb: z.number().min(0.25).max(10).optional(),
          stopPruneErrRgb: z.number().min(0.2).max(8).optional(),
          uniformXIntervals: z.number().int().min(8).max(128).optional(),
        })
        .optional()
        .describe('Optional EPS-aware complexity budget caps (fails explicitly with BUDGET_EXCEEDED, never degrades silently).'),
      apply: z
        .boolean()
        .optional()
        .describe('Default `false` (non-mutating preview/validation). Pass `apply: true` to commit all receivers atomically.'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const receiverIds = Array.from(
            new Set([
              ...(args.receiverLayerIds ?? []),
              ...(args.receiverLayerId ? [args.receiverLayerId] : []),
            ])
          );
          if (receiverIds.length === 0) {
            return formatToolResult({
              ok: false,
              error:
                'UNSUPPORTED_UNKNOWN_BACKGROUND: apply_lighting requires `receiverLayerId` or `receiverLayerIds` identifying known opaque receiving surface(s). Cannot bake outward glow against an unknown or transparent background.',
            });
          }

          const shouldApply = args.apply === true;
          const incomingLights = (args.lights ?? []).map((l, idx) => ({
            id: (l.id ?? `light_${idx + 1}`).trim(),
            kind: 'radial' as const,
            cx: l.cx,
            cy: l.cy,
            rx: l.rx,
            ry: l.ry,
            color: l.color,
            strength: l.strength,
            ...(l.cutoffSigma !== undefined ? { cutoffSigma: l.cutoffSigma } : {}),
          }));

          const artboard = await resolveTabArtboardSize(targetTabId);

          // Phase 1: Fetch, validate & bake ALL receivers strictly in memory under server-owned hard ceilings
          const receiverInputs = [];
          for (const rid of receiverIds) {
            const layer = await fetchCanvasLayer(rid, targetTabId);
            receiverInputs.push({
              receiverLayerId: rid,
              currentInnerSvg: layer.innerSvg,
              currentReferencedDefsSvg: layer.referencedDefsSvg,
            });
          }
          const bakedResults = bakeReceiversAtomically(receiverInputs, {
            updateLights: incomingLights,
            replaceLights: args.replaceLights,
            removeEffectIds: args.removeEffectIds,
            clearEffects: args.clearEffects,
            artboard,
            budget: args.budget,
          });

          // Phase 2: Commit atomically only when apply === true
          if (shouldApply) {
            const combinedDefs = bakedResults.map((b) => b.defsSvg).filter(Boolean).join('\n');
            const removeDefIds = Array.from(new Set(bakedResults.flatMap((b) => b.removeDefIds)));
            const patchRes = await executeForTab<{
              prunedDefsCount?: number;
              auditStatus?: unknown;
            }>(
              {
                type: 'batch_upsert_layers',
                layers: bakedResults.map((b) => ({
                  id: b.receiverLayerId,
                  innerSvg: b.innerSvg,
                })),
                ...(combinedDefs ? { defsSvg: combinedDefs } : {}),
                ...(removeDefIds.length > 0 ? { removeDefIds } : {}),
                pruneUnusedDefs: true,
              },
              targetTabId,
              90_000
            );
            if (!patchRes.ok) {
              return formatToolResult({
                ok: false,
                error: patchRes.error || 'Failed to apply lighting atomically.',
              });
            }
          }

          return formatToolResult({
            ok: true,
            data: {
              applied: shouldApply,
              totalPathCount: bakedResults.reduce((s, b) => s + b.pathCount, 0),
              totalGradientCount: bakedResults.reduce((s, b) => s + b.gradientCount, 0),
              totalAnchorCount: bakedResults.reduce((s, b) => s + b.anchorCount, 0),
              totalSampleEvaluations: bakedResults.reduce((s, b) => s + b.sampleEvaluations, 0),
              receivers: bakedResults.map((b) => ({
                receiverLayerId: b.receiverLayerId,
                mode: b.mode,
                pathCount: b.pathCount,
                gradientCount: b.gradientCount,
                anchorCount: b.anchorCount,
                estimatedSvgBytes: b.estimatedSvgBytes,
                lightCount: b.lightCount,
                shadowCount: b.shadowCount,
                removedDefCount: b.removeDefIds.length,
                errorMetrics: b.errorMetrics,
                warnings: b.warnings,
              })),
            },
          });
        } catch (err) {
          const code = err instanceof ColorCompositingError ? `${err.code}: ` : '';
          return formatToolResult({
            ok: false,
            error: `${code}${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });
    }
  );
}
