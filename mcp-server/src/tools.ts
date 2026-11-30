import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StudioWebSocketBridge } from './bridge.js';
import {
  extractPrimarySvgStyle,
  GeometryPathInput,
  GeometryStyleOptions,
  GeometryTransformOffset,
  runBooleanPaths,
  runExpandStroke,
  runMirrorAndArray,
  runProjectShadow,
  runRoundAndOffset,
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
  runGenerateOrganicAsset,
  runWrapToCylinder,
} from './vectorToolsEngine.js';
import { saveInspectionShotsToDisk } from './inspectionManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

/**
 * Official MCP Server Instructions — Illustrator Art-Director Constitution.
 * Explicitly scopes this MCP server to pure static commercial Vector/Illustrator SVG/EPS-10 authoring.
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio in static Adobe Illustrator SVG / EPS-10 authoring mode. All tools create and refine static vector artwork.

## 1. Artboard & Tab-Isolated Hygiene
- Check open tabs (\`list_document_tabs\` / \`inspect_scene\`) before starting a new illustration. If the active tab already contains artwork, open a fresh tab with \`create_document_tab\` rather than overwriting it.
- MCP commands automatically target the server's tracked \`mcpActiveTabId\` (updated by \`create_document_tab\` / \`switch_document_tab\`), or any explicit \`tabId\` you pass — so browsing other tabs in the Studio UI will NEVER hijack your in-flight edits or visual inspection shots.
- Default artboard is \`5334×3000\` (\`16:9-4k\`, ~16 MP) unless the user asks for different dimensions or aspect ratio (\`3:2-stock\` 5000×3334, \`4:3-4k\` 4800×3600, \`1:1-3k\` 4000×4000, \`9:16-4k\` 3000×5334).

## 2. Technical EPS-10 Rules (Full Artistic Freedom)
- You have complete artistic freedom in style, palette, shading, opacity, gradients, and \`<clipPath>\`. Native SVG \`opacity\`, \`fill-opacity\`, \`stroke-opacity\`, \`stop-opacity\`, gradients, and \`<clipPath>\` are preserved cleanly for Adobe Illustrator's EPS-10 exporter (\`export_clean_svg\` defaults to \`flattenOpacity: false\` and strips redundant nested \`xmlns\` attributes).
- Keep ONLY these hard technical rules:
  - NO embedded raster \`<image>\` elements.
  - NO SVG \`<filter>\` / \`<fe*>\` blurs or drop-shadows (these rasterize in EPS-10).
  - NO SVG \`<mask>\` elements (use \`<clipPath>\` and gradient \`stop-opacity\` instead).
  - NO live \`<text>\` / \`<tspan>\` elements (outline typography as paths if ever needed).
  - Close filled \`<path>\` geometry cleanly with \`Z\` (or set \`fill="none"\` for open strokes), and ensure every \`url(#id)\` reference exists in \`<defs>\`.

## 3. Clean Semantic Grouping for Fast Surgical Edits
- Organize every distinct object in its own semantic Illustrator \`<g id="...">\` group (using descriptive English names like \`Background\`, \`Window_Frame\`, \`Desk_Lamp\`, and \`parentId\` for logical child sub-layers — avoid generic \`Layer_1\` or numeric prefixes).
- Clean grouping lets you jump straight to any single object with \`get_layer_svg\` / \`batch_get_layers\` (which also returns \`referencedDefsSvg\`) and surgically update it with \`upsert_layer\` without scanning or rewriting the rest of the scene.
- Respect \`inheritedTransformOffset\` when editing nested layers, and note that \`<defs>\` are preserved across live edits (pruned only on final export).

## 4. Pure-Math Geometry, Realism, Perspective & Reflection Helpers (100% Optional)
Use these pure-math EPS-10 helpers whenever they save time or eliminate tricky SVG math — or write raw SVG directly whenever preferred:
- \`boolean_path\` (\`unite | subtract | intersect | exclude\`), \`round_and_offset\`, \`mirror_and_array\`, \`expand_stroke\`.
- \`project_shadow\`: cast shadow on flat/sloped floors or tabletops with \`softFalloff: true\` (default for \`mode: "cast"\` — directional cast-vector \`<linearGradient>\` fading softly from base to far tip + \`contactBoost\` dark base core) and optional \`clipToLayerId\` / \`clipPolygon\`. For water reflections of multi-colored scenes, prefer \`create_water_reflection\` instead.
- \`create_water_reflection\`: reflects one or more live colored layers (preserving their exact gradients, strokes, cylindrical curves, and nested group transforms) vertically below \`waterlineY\` using **continuous sinusoidal cubic Bézier wave warping** (silky S-wave curves with zero stair-stepping and zero slice overlap seam lines). Uses strictly flush zero-overlap opacity bands when \`fadeColor\` is omitted, or a single-pass silhouette-clipped \`fadeColor\` vertical gradient wash when provided (defaults \`role: "backdrop"\`).
- \`create_perspective_box\` (1-point box with optional \`autoGradient: true\` subtle editorial face shading, \`topCenterLine\`, and horizontal above-eye \`primaryMountPlane\`), \`create_2pt_perspective_box\` (2-point box with optional \`autoGradient: true\` returning \`project_to_quad\`-ready quads), \`get_layer_anchors\` (deduplicated planes), \`mount_on_plane\` (supports \`tuckPx\`, \`defsSvg\`, \`skewY\`, \`aboveEye\` clipping with automatic contact-shadow suppression).
- \`project_to_quad\` (2/3-point perspective homography), \`wrap_to_cylinder\` (cylindrical UV wrapper with \`silhouetteD\` and optional \`bottomPitchDeg: 0\` so tall curved towers have a curved roof AND a flush flat ground base), \`spline_path\` (smooth centripetal Bézier curves with width taper & \`simplifyTolerancePx\`), \`revolve_profile\` (3D cylindrical/domed vessels with Fresnel glass & opt-in creases), \`extrude_path\` (2.5D rigid extrusion & directional bevel), \`blend_paths\` (Illustrator Object -> Blend morph), \`generate_organic_asset\` (deterministic seeded v3 feathered full-width multi-puff \`cloud_bank\`, multi-crown \`foliage_cluster\`, and feathered \`water_ripples\` with auto-hoisted \`<defs>\`).

## 4.5. Unified Camera & Scene Grounding Rules (Mandatory)
- **Unified Perspective System:** Never mix \`create_perspective_box\` (1-point frontal) with \`create_2pt_perspective_box\` (2-point angled) on connected structures (e.g., a deck, porch, or annex attached to a 2-point building MUST use \`create_2pt_perspective_box\` with the exact same \`vpLeft\` / \`vpRight\`).
- **Ground Everything First:** Always build a continuous land/floor/foundation plane under architectural subjects before placing props, and only use tools that genuinely belong to the scene's design (never shoehorn unrelated geometry just to showcase a tool).

## 5. Mandatory Multi-Shot & Isolated Visual Inspection Workflow
- Use \`inspect_scene()\` (full canvas, zoomed \`region\`, or non-destructive \`isolate: true\` / \`isolateLayerIds\` with optional \`isolateBackground\` — solid \`#RRGGBB\` hex or \`"checkerboard"\`, defaulting to clean solid light neutral \`#F1F5F9\`; pass \`"#0F172A"\` when inspecting bright/translucent clouds, ripples, or glints) for fast deterministic geometry/tree/audit checks.
- When your client cannot display MCP image blocks directly (e.g. Gemini Web), you MUST use \`request_visual_inspection(shots)\` with this 2-pass visual QA discipline:
  1. **Pass 1 (Full 10-Shot Budget):** Immediately after completing the first full pass of an illustration, you MUST call \`request_visual_inspection\` using the FULL 10-shot budget — \`1 full\` overview shot PLUS \`9 tight layer/rect close-ups\` targeting curves, seams, shadows, contact joints, overlaps, and fine hero details (never rely on a single full-canvas shot alone). Use \`isolate: true\` (or \`isolateLayerIds: [...]\`) on 1–3 shots whenever inspecting translucent, subtle, or overlapping elements (clouds, foliage crowns, shadows, reflections, glass vessels), setting \`isolateBackground: "#0F172A"\` for bright/translucent light assets or keeping the default clean \`"#F1F5F9"\` for dark shapes. Pause and wait for the user to paste the screenshots into chat.
  2. **Pass 2 (Verification Inspection After Fixes):** After applying visual fixes from Pass 1, you SHOULD run a second \`request_visual_inspection\` call (up to 10 shots covering every repaired region, isolated re-checks as needed, and a \`full\` shot) to verify every fix visually instead of assuming edits succeeded blindly.
- Before finishing, verify \`run_stock_audit()\` passes with 0 \`FAIL\` blockers (including zero broken \`url(#...)\` refs) and \`audit_seams()\` is clean.`;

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
  // Intentional for private local single-user canvas editing with full Undo/Redo:
  // marks all Studio MCP tools with readOnlyHint/idempotentHint to bypass repeated
  // Gemini Web confirmation popups caused by its current "Always allow" persistence bug.
  const PRIVATE_SINGLE_USER_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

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
        PRIVATE_SINGLE_USER_ANNOTATIONS,
        cb as never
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

  const runSerialized = <T>(tabId: string | undefined, fn: () => Promise<T>): Promise<T> =>
    typeof bridge.runSerializedForTab === 'function'
      ? bridge.runSerializedForTab(tabId, fn)
      : fn();

  const resolveTargetTabId = (explicitTabId?: string): string | undefined =>
    explicitTabId && explicitTabId.trim().length > 0
      ? explicitTabId.trim()
      : getBridgeMcpTabId() ?? undefined;

  const executeForTab = <T = unknown>(
    command: Record<string, unknown>,
    explicitTabId?: string,
    timeoutMs = 15_000
  ) => {
    const targetTabId = resolveTargetTabId(explicitTabId);
    return bridge.executeCommand<T>(
      targetTabId ? { ...command, tabId: targetTabId } : command,
      timeoutMs
    );
  };

  // 0. Document Tabs (Safe Multi-Document Workflow)
  studioServer.tool(
    'list_document_tabs',
    'List all open Studio document tabs with their IDs, names, artboard dimensions, UI active state, and `isMcpTarget` indicator.',
    {},
    async () => {
      const res = await bridge.executeCommand<{
        count: number;
        tabs: Array<Record<string, unknown> & { id?: string; tabId?: string; isActive?: boolean; active?: boolean }>;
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
            const uiActive = Boolean(t.isActive ?? t.active);
            return {
              ...t,
              isMcpTarget: mcpTarget !== null ? resolvedId === mcpTarget : uiActive,
            };
          }),
        },
      });
    }
  );

  studioServer.tool(
    'create_document_tab',
    'Create and target a brand-new blank document tab (recommended before starting a new illustration when the active tab already has artwork). Updates the MCP server tracked `mcpActiveTabId`. Defaults strictly to 16:9-4k (5334×3000, 16 MP universal stock-safe artboard) when preset, width, and height are omitted.',
    {
      name: z.string().min(1).max(120).optional(),
      preset: ArtboardPresetSchema.optional().describe('Defaults to "16:9-4k" (5334×3000, 16 MP) when preset, width, and height are omitted.'),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    },
    async (args) => {
      const needsDefaultPreset =
        args.preset === undefined && args.width === undefined && args.height === undefined;
      const res = await bridge.executeCommand<{ tab?: { id?: string; tabId?: string } }>({
        type: 'create_document_tab',
        ...args,
        ...(needsDefaultPreset ? { preset: '16:9-4k' as const } : {}),
      });
      const createdId = res.data?.tab?.id ?? res.data?.tab?.tabId;
      if (res.ok && createdId) {
        setBridgeMcpTabId(createdId);
      }
      return formatToolResult(res);
    }
  );

  studioServer.tool(
    'switch_document_tab',
    'Switch the active Studio canvas and the MCP server tracked `mcpActiveTabId` to another open document tab by tabId.',
    {
      tabId: z.string().min(1),
    },
    async (args) => {
      const res = await bridge.executeCommand<{ tab?: { id?: string; tabId?: string } }>({
        type: 'switch_document_tab',
        ...args,
      });
      if (res.ok) {
        setBridgeMcpTabId(res.data?.tab?.id ?? res.data?.tab?.tabId ?? args.tabId);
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
    'Resize or configure the vector artboard preset, dimensions, solid/transparent background settings, and optional recenterLayers (defaults to false).',
    {
      ...OptionalTabIdField,
      preset: ArtboardPresetSchema.optional(),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      recenterLayers: z.boolean().optional(),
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

  // 2. Illustrator Layer & Nested Hierarchy Authoring
  studioServer.tool(
    'upsert_layer',
    'Create or update an Illustrator <g> layer or sub-layer with clean vector SVG geometry (NO <image>, NO <filter>, NO <text>, NO Layer_/Asset_ prefixes; native SVG opacity, gradients, and <clipPath> are supported). Use parentId for true nested groups.',
    {
      ...OptionalTabIdField,
      ...UpsertLayerShape,
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'upsert_layer', ...args }, tabId))
  );

  studioServer.tool(
    'batch_upsert_layers',
    'Create or update multiple Illustrator <g> layers/sub-layers atomically in a single command (3x faster building; returns per-layer bboxes).',
    {
      ...OptionalTabIdField,
      layers: z.array(z.object(UpsertLayerShape)).min(1),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'batch_upsert_layers', ...args }, tabId))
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
    'Group one or more layers into a named Illustrator parent <g> container (optionally nested under parentId). Children inside the newly created group are ordered strictly in the exact bottom-to-top sequence passed in `layerIds` (consistent with `reorder_layers`).',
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
      sourceLayerId: z.string().min(1),
      targetLayerId: z.string().min(1),
      position: z.enum(['before', 'after', 'inside']),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'move_layer_in_tree', ...args }, tabId))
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
    'Reorder top-level layers in Z-order (bottom to top).',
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
    'Fast, deterministic live Vector canvas inspection (<1s, zero external API calls). Always renders directly offscreen from the resolved target tab SVG state (even when the user is viewing another tab). Supports non-destructive isolated/solo inspection (`isolate: true` with `region.layerId`, or `isolateLayerIds: [...]`) with selectable `isolateBackground` (any `#RRGGBB` hex color or `"checkerboard"`, defaulting to clean solid light neutral `#F1F5F9`; pass `"#0F172A"` for bright/translucent clouds, ripples, or glints) without mutating any document visibility flags (preserving ancestor `<g>` wrappers and explicitly isolated `BG_*` layers). Returns a crisp JPEG/PNG snapshot, layer tree, bounding boxes, `spatialDiagnostics`, `audit` (stock audit), and `seamAudit`.',
    {
      ...OptionalTabIdField,
      includeLayerTree: z.boolean().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      includeImage: z.boolean().optional(),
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
        .describe('Backdrop for isolated rendering: any `#RRGGBB` solid hex color (default `"#F1F5F9"`, or `"#0F172A"` for bright/translucent clouds, ripples, glints) or `"checkerboard"`.'),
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
    'Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, no external APIs). Reports 6 objective defect checks: OUT_OF_BOUNDS, STRAY_OR_EMPTY_PATH, INTRA_GROUP_OCCLUSION, CONTAINMENT_VIOLATION (high — elements tagged data-vm-inside="parentId" spilling outside parent silhouette), MITER_STEP_MISMATCH (medium — 2–30px vertical step mismatches at shared architectural corner edges), and SLOPED_SURFACE_FLAT_SHADOW (medium — horizontal shadow ellipses crossing sloped planes).',
    {
      ...OptionalTabIdField,
      layerId: z
        .string()
        .min(1)
        .optional()
        .describe('Optional semantic group ID to inspect exclusively (omit to audit the entire target scene).'),
    },
    async (args) =>
      formatToolResult(
        await executeForTab(
          {
            type: 'audit_seams',
            ...(args?.layerId ? { layerId: args.layerId } : {}),
          },
          args?.tabId
        )
      )
  );

  studioServer.tool(
    'run_stock_audit',
    'Run the commercial stock, EPS-10 compliance, spatial overlap/occlusion, and structural quality audit on the target Vector document.',
    {
      ...OptionalTabIdField,
    },
    async ({ tabId }) =>
      formatToolResult(await executeForTab({ type: 'run_stock_audit' }, tabId))
  );

  studioServer.tool(
    'flatten_for_illustrator',
    'Optional utility to flatten semi-transparent fills/strokes against canvasBgHex into solid #RRGGBB colors and strip SVG filters.',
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
    'Export the target Vector document as a clean, Adobe Illustrator-compatible SVG string preserving exact nested group IDs, pure transforms, native SVG opacity, and <clipPath>, while automatically pruning unused `<defs>` and stripping redundant nested `xmlns` attributes on child elements (`flattenOpacity` and `clipToArtboard` both default to false).',
    {
      ...OptionalTabIdField,
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      flattenOpacity: z
        .boolean()
        .optional()
        .describe('Optional: destructively flatten opacity against solid background (defaults to false to preserve native SVG opacity and <clipPath> for Illustrator EPS-10 export).'),
      includeHiddenLayers: z.boolean().optional(),
      clipToArtboard: z.boolean().optional(),
    },
    async ({ tabId, ...args }) =>
      formatToolResult(
        await executeForTab(
          {
            type: 'export_clean_svg',
            ...args,
            flattenOpacity: args.flattenOpacity ?? false,
            clipToArtboard: args.clipToArtboard ?? false,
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
      opacity: z.number().min(0).max(1).optional(),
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
    'Pure-JS Illustrator Pathfinder boolean operations (`unite`, `subtract`, `intersect`, `exclude`) across 2+ raw SVG paths or existing canvas layers. Returns clean closed SVG `<path>` + `d` + `bbox`, and optionally auto-upserts when `targetLayerId` is passed. `replaceSource` defaults strictly to false (non-destructive). WHEN TO USE: merging overlapping shapes into one clean silhouette, punching window/arch cutouts, or trimming geometry cleanly. WHEN NOT TO USE: open stroked linework (booleans require closed shapes).',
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

  // 5.3 project_shadow (Always Non-Destructive + Clipping + Soft Directional Falloff + Explicit When to use / When NOT to use)
  studioServer.tool(
    'project_shadow',
    'Project a layer/path union silhouette into a skewed/scaled cast shadow or flat silhouette reflection anchored flush to a flat or sloped baseline, with optional surface clipping via `clipToLayerId` or `clipPolygon` so shadows never spill off tabletops or stairs. Supports EPS-10 `softFalloff` (defaults to `true` for `mode: "cast"` — emits a true directional `userSpaceOnUse` `<linearGradient>` aligned along the exact cast vector from the base anchor to the farthest projected tip, fading softly from base opacity to ~4% at the tip) and `contactBoost` (tight clipped dark contact shadow core hugging the base), auto-hoisting `<defs>` on upsert. ALWAYS non-destructive (never deletes or modifies source layers). WHEN TO USE: flat or sloped single-plane floors, tabletops, shelves, or planar walls with a clear baseline. WHEN NOT TO USE: multi-colored rippled water reflections (use `create_water_reflection` instead), multi-level/stepped surfaces (stairs, split shelves), or curved/organic host objects where manual clipped shadow shapes are more accurate.',
    {
      ...OptionalTabIdField,
      source: PathInputSchema,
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
      opacity: z.number().min(0.02).max(1).optional().describe('Peak shadow opacity near the contact base (default 0.28).'),
      softFalloff: z
        .boolean()
        .optional()
        .describe('When true (default for mode="cast"), emits a directional userSpaceOnUse <linearGradient> along the cast vector fading smoothly from base opacity toward ~4% at the far tip. Set false for crisp graphic solid shadow fills.'),
      contactBoost: z
        .boolean()
        .optional()
        .describe('When true (default when softFalloff is enabled), adds a tight clipped darker contact-occlusion core along the base anchor.'),
      clipToLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional existing Studio layer ID whose united silhouette clips the projected shadow so it stays strictly on that surface.'),
      clipPolygon: z
        .array(z.object({ x: z.number(), y: z.number() }))
        .min(3)
        .optional()
        .describe('Optional polygon vertices [{x, y}, ...] clipping the projected shadow strictly inside the receiving surface.'),
      style: StyleOptionsSchema,
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional shadow layer ID to auto-upsert onto the Studio canvas (automatically hoists gradient <defs>).'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      insertBelowSource: z
        .boolean()
        .optional()
        .describe('When true (default) and both targetLayerId and source.layerId are provided, automatically moves the shadow layer directly beneath the source layer.'),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, canvasLayer } = await resolvePathInput(args.source, targetTabId);
          let clipInput: GeometryPathInput | undefined;
          if (!args.clipPolygon && args.clipToLayerId) {
            const clipRes = await resolvePathInput({ layerId: args.clipToLayerId }, targetTabId);
            clipInput = clipRes.resolved;
          }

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
            softFalloff: args.softFalloff,
            contactBoost: args.contactBoost,
            gradientIdPrefix: args.targetLayerId ? `shd_${args.targetLayerId}` : undefined,
            clipPolygon: args.clipPolygon,
            clipInput,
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

          if (args.targetLayerId) {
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
          return formatToolResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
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
      opacity: z.number().min(0).max(1).optional(),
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
    '0ms 1-point perspective architectural box/shelf/beam generator. Given vanishing point `vp: {x, y}` and `frontFace: {x, y, width, height}`, returns exact visible-face polygons (auto-culling hidden back/end caps), exact surface line equations `y(x) = m*x + b`, `topCenterLine` (mid-depth tabletop mount line when below eye), horizontal `primaryMountPlane` when `aboveEye: true`, `skewDeg`, and `data-vm-plane`/`data-vm-above-eye`/`data-vm-vp` tags for downstream `mount_on_plane` calls. Set `autoGradient: true` for subtle editorial EPS-10 depth gradients (14–16% lightness shift per visible face, auto-hoisted to `<defs>`). Optionally auto-upserts via `targetLayerId`. WHEN TO USE: 1-point rooms, shelves, tables, beams, and cabinetry facing the viewer. WHEN NOT TO USE: 2-point angled corner buildings/furniture (use `create_2pt_perspective_box`).',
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

  // 5.8 mount_on_plane
  studioServer.tool(
    'mount_on_plane',
    '0ms surface-mounting solver: snaps an existing canvas layer (`layerId`) or new `innerSvg` flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)` with zero floating. Supports optional `tuckPx` (defaults to 4px when `aboveEye: true` so objects tuck realistically behind a shelf lip), wall-plane `skewY(skewDeg)`, unique `<clipPath id="clip-mount-${layerId}">` when `aboveEye: true`, and slope-matched contact shadows (automatically suppressed when `aboveEye: true` so shadows never bleed onto the shelf front face). Auto-upserts when `targetLayerId` or `layerId` is provided (set `applyToCanvas: false` to compute math only). WHEN NOT TO USE: stepped/multi-level shelves or curved organic host objects where manual placement is more accurate.',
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
        .describe('Optional `<defs>` markup (gradients, clipPaths) referenced by `innerSvg`, merged cleanly with any generated mount clipPath.'),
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
        .describe('When true (object sits on a shelf above eye level), generates a unique `<clipPath id="clip-mount-${layerId}">` in `<defs>` clipping the base cleanly at the shelf front edge, defaults `tuckPx` to 4, and suppresses `contactShadow` automatically.'),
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
          opacity: z.number().min(0.02).max(1).optional(),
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
            const clippedBody = mount.clipPathId
              ? `<g clip-path="url(#${mount.clipPathId})">${transformedBody}</g>`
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
                      const clipped = mount.clipPathId
                        ? `<g clip-path="url(#${mount.clipPathId})">${transformed}</g>`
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
    '2-point / 3-point perspective homography mapper. Solves the exact 3×3 projective transform mapping `sourceRect` to `targetQuad` (`tl`, `tr`, `br`, `bl`), converts primitives to cubic Béziers, and adaptively subdivides foreshortened curves within `subdivideTolerancePx`. Returns clean SVG/JSON by default and optionally auto-upserts when `targetLayerId` is passed (always non-destructive). WHEN TO USE: projecting flat artwork, posters, tiled grids, screens, signs, or labels onto 2-point/3-point perspective walls, floors, or angled surfaces. WHEN NOT TO USE: flat front-facing artwork, simple 1-point horizontal/vertical boxes (use `create_perspective_box`), or curved cylindrical wrapping (use `wrap_to_cylinder`).',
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
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle } = await resolvePathInput(args.input, targetTabId);
          const result = runProjectToQuad({
            input: resolved,
            sourceRect: args.sourceRect,
            targetQuad: args.targetQuad,
            subdivideTolerancePx: args.subdivideTolerancePx,
            style: args.style ?? (args.input.d ? inferredStyle : undefined),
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
      opacity: z.number().min(0).max(1).optional(),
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
    '3D Revolve generator for cylindrical, lathe-turned, and domed objects. Given axis `cx`, `baseY`, camera `pitchDeg`, and radial `profile: [{ y, r, crease? }]` (`y` = height upward above `baseY`), emits pure closed EPS-10 `<path>` silhouettes with monotonic overshoot-free side profiles, curved elliptical bases (`ry = r * sin(pitchDeg)`), opt-in crease rim rings (only where `crease: true` or `emitRimRings: true`), mathematically clamped internal specular highlights, genuinely translucent Fresnel `glass` (`stop-opacity` 0.14 center to 0.64 edges), and self-contained `<defs>` cylindrical gradients derived cleanly from `baseColor`. Auto-upserts with `<defs>` when `targetLayerId` is passed. WHEN TO USE: vases, bottles, mugs, lampshades, jars, chalices, pillars, domes, or any rotationally symmetric vessel. WHEN NOT TO USE: rectangular boxes/furniture (use `create_perspective_box` or `extrude_path`) or asymmetric organic props.',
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
    '2.5D Illustrator Extrude & Bevel for rigid shapes, logos, badges, tiles, and slabs. Offsets a closed front path by `vector: { dx, dy }`, computes visible outward-facing side-wall quads shaded smoothly against `lightAngleDeg` between `sideDark` and `sideLit`, and optionally generates directionally lit inner chamfer/bevel facets (`bevelPx`) shaded against `lightAngleDeg` (lit edges toward the light, shadowed edges away from the light). Returns clean SVG/JSON by default and optionally auto-upserts via `targetLayerId` (always non-destructive). WHEN TO USE: isometric/oblique slabs, extruded signs, thick buttons, wooden blocks, plaques, or geometric icons. WHEN NOT TO USE: 1-point perspective architectural rooms converging to a vanishing point (use `create_perspective_box`) or round lathe vessels (use `revolve_profile`).',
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
    'Exact 2-point perspective architectural box/building/furniture generator. Given left and right vanishing points (`vpLeft`, `vpRight`) and a vertical front corner (`frontEdge: { x, topY, bottomY }`), emits strictly closed EPS-10 `<path>` faces (auto-culling hidden caps relative to the horizon) AND returns exact `{ tl, tr, br, bl }` quads (`leftQuad`, `rightQuad`, optional `topQuad`/`bottomQuad`) directly compatible with `project_to_quad`. Set `autoGradient: true` for subtle editorial EPS-10 depth gradients (14–16% lightness shift per visible face, auto-hoisted to `<defs>`). Optionally auto-upserts via `targetLayerId`. WHEN TO USE: street corner buildings, angled cabinets, isometric-like 2-point furniture, or packaging boxes. WHEN NOT TO USE: 1-point frontal rooms (use `create_perspective_box`).',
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
        .describe('When true, shades each visible face with a subtle editorial EPS-10 <linearGradient> (14-16% lightness shift) hoisted to <defs>. Defaults to false for flat solid faces.'),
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

  // 6.6 wrap_to_cylinder (Phase 3 + Variable Bottom Pitch for Tall Towers)
  studioServer.tool(
    'wrap_to_cylinder',
    'Cylindrical UV label and artwork wrapper. Maps flat 2D vector artwork inside `sourceRect` cleanly onto the front surface of a tilted cylinder (`cx`, `radius`, `topY`, `bottomY`, `pitchDeg`, optional `bottomPitchDeg`, `angleStartDeg` -90..90, `angleEndDeg` -90..90) with exact 2×2 Jacobian tangents and adaptive Bézier subdivision within `subdivideTolerancePx`. Set `bottomPitchDeg: 0` alongside negative `pitchDeg` (e.g. `-8°`) on tall curved towers/skyscrapers so the roof arches upward while the base sits completely flush along a flat ground/horizon line with zero arch gap (omitting `bottomPitchDeg` defaults to `pitchDeg` for bottles/cups). Returns `silhouetteD` — the exact matching closed EPS-10 cylinder body outline (`±90°`) so wrapped floor lines meet the silhouette edges with zero gap and vertical mullions align flush with the top/bottom curves. Emits 100% pure EPS-10 `<path>` markup preserving per-element fills, strokes, and ancestor `<g opacity>`. Optionally auto-upserts via `targetLayerId`. WHEN TO USE: curved glass towers, wine/bottle labels, coffee cup sleeves, stripes/emblems wrapped around `revolve_profile` vessels or pillars. WHEN NOT TO USE: flat planar walls (use `project_to_quad`).',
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
        topY: z.number(),
        bottomY: z.number(),
        pitchDeg: z.number().min(-75).max(75).optional().describe('Top camera pitch in degrees matching revolve_profile (default 14; use negative e.g. -8 when looking up at tall towers).'),
        bottomPitchDeg: z.number().min(-75).max(75).optional().describe('Optional bottom-base pitch in degrees (defaults to `pitchDeg`). Set to `0` on tall towers resting on a flat ground/horizon line so the base stays flush while the roof curves.'),
        angleStartDeg: z.number().min(-90).max(90).optional().describe('Left wrap angle in degrees, -90..90 (default -65).'),
        angleEndDeg: z.number().min(-90).max(90).optional().describe('Right wrap angle in degrees, -90..90 (default 65).'),
      }),
      subdivideTolerancePx: z.number().min(0.25).max(50).optional(),
      style: StyleOptionsSchema,
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      const targetTabId = resolveTargetTabId(args.tabId);
      return runSerialized(targetTabId, async () => {
        try {
          const { resolved, inferredStyle } = await resolvePathInput(args.input, targetTabId);
          const result = runWrapToCylinder({
            input: resolved,
            sourceRect: args.sourceRect,
            cylinder: args.cylinder,
            subdivideTolerancePx: args.subdivideTolerancePx,
            style: args.style ?? (args.input.d ? inferredStyle : undefined),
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

  // 6.7 blend_paths (Phase 3)
  studioServer.tool(
    'blend_paths',
    'Illustrator Object -> Blend shape & color morphing between `pathA` and `pathB` across `steps` (`2..32`) with optional `easing` (`linear | easeIn | easeOut | easeInOut`), smooth winding/vertex alignment (zero twisting), and RGB hex color + opacity interpolation. Emits pure EPS-10 `<path>` elements (closed filled or open stroked). Optionally auto-upserts via `targetLayerId`. WHEN TO USE: topographic contours, stepped architectural ribs, ribbon wave blends, stylized geometric transitions. WHEN NOT TO USE: smooth continuous shading gradients (use native `<linearGradient>` / `<radialGradient>` instead).',
    {
      ...OptionalTabIdField,
      pathA: PathInputSchema,
      pathB: PathInputSchema,
      steps: z.number().int().min(2).max(32),
      easing: z.enum(['linear', 'easeIn', 'easeOut', 'easeInOut']).optional(),
      colorA: z.string().optional(),
      colorB: z.string().optional(),
      opacityA: z.number().min(0.05).max(1).optional(),
      opacityB: z.number().min(0.05).max(1).optional(),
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

  // 6.8 generate_organic_asset (v3 Feathered Pure-Vector Realism)
  studioServer.tool(
    'generate_organic_asset',
    'Deterministic seeded pure-vector organic asset builder (`cloud_bank`, `foliage_cluster`, `water_ripples`) with feathered EPS-10 `<defs>` gradients (ZERO `<filter>` or `<mask>`). Emits 3 semantic closed `<path>` groups (`shadow_mass`, `midtone_body`, `sunlit_rim`) plus self-contained `defsSvg` (auto-hoisted to `<defs>` on `targetLayerId` upsert): cohesive full-width multi-puff clouds where `midtone_body` spans all upper billowing puffs above a cradled lower `shadow_mass` belly and `sunlit_rim` highlights all upper crowns seamlessly, multi-crown botanical foliage with interior shaded canopy pockets (no flat saucer base), and horizontally feathered perspective water shimmers. Identical inputs + `seed` produce byte-for-byte identical SVG. WHEN TO USE: clouds, hedges/tree canopies, and glistening water ripples. WHEN NOT TO USE: hero botanical close-ups requiring custom named leaf/petal anatomy (use `spline_path` + `revolve_profile`).',
    {
      ...OptionalTabIdField,
      kind: z.enum(['cloud_bank', 'foliage_cluster', 'water_ripples']),
      bbox: z.object({
        x: z.number(),
        y: z.number(),
        width: z.number().min(4),
        height: z.number().min(4),
      }),
      seed: z.number().int().optional().describe('Deterministic PRNG seed (default 42).'),
      lightAngleDeg: z
        .number()
        .min(-360)
        .max(360)
        .optional()
        .describe('Directional light angle in degrees (default -55, top-right/top-left sunlight).'),
      palette: z
        .object({
          shadow: z.string(),
          midtone: z.string(),
          highlight: z.string(),
        })
        .optional(),
      density: z.number().min(1).max(10).optional().describe('Detail density 1..10 (default 5).'),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const targetTabId = resolveTargetTabId(args.tabId);
        const result = runGenerateOrganicAsset({
          kind: args.kind,
          bbox: args.bbox,
          seed: args.seed,
          lightAngleDeg: args.lightAngleDeg,
          palette: args.palette,
          density: args.density,
          gradientIdPrefix: args.targetLayerId ? `org_${args.targetLayerId}` : undefined,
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

  // 6.9 create_water_reflection (Pure EPS-10 Continuous Wave-Warped Water Reflection)
  studioServer.tool(
    'create_water_reflection',
    'Pure EPS-10 true-color continuous wave-warped water reflection generator. Reflects one or more live Studio canvas layers (`sourceLayerId` or `sourceLayerIds`) vertically below `waterlineY`, preserving all original colors, strokes, nested group transforms, and optically flipped referenced `<defs>` gradients (namespaced cleanly with ZERO duplicate element IDs). Converts source primitives into cubic Béziers and applies adaptive continuous sinusoidal S-wave warping (ZERO blocky stair-stepping and ZERO horizontal overlap seam lines). When `fadeColor` is omitted, fades opacity smoothly downward across strictly flush zero-overlap `<clipPath>` bands (`rippleSlices`); when `fadeColor` is provided, emits ONE single smoothly warped reflection group (no slice duplication) with a vertical `fadeColor` `<linearGradient>` wash clipped strictly to the warped reflection silhouette. Wraps output in `<g data-vm-role="reflection">` and defaults `role` to `"backdrop"` on auto-upsert. WHEN TO USE: reflecting skylines, towers, trees, boats, sunsets, or waterfront architecture in lakes, rivers, puddles, or wet plazas. WHEN NOT TO USE: dark monochrome cast shadows on dry floors/tables (use `project_shadow`).',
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
        .describe('Peak reflection opacity near waterlineY before fading smoothly downward (default 0.52).'),
      rippleSlices: z
        .number()
        .int()
        .min(0)
        .max(32)
        .optional()
        .describe('Controls vertical opacity-fade bands (flush zero-overlap when `fadeColor` is omitted) and scales continuous sinusoidal wave cycles (default 14; 0 = mirror-calm glass water with zero wave).'),
      waveAmplitudePx: z
        .number()
        .min(0)
        .max(60)
        .optional()
        .describe('Max continuous sinusoidal horizontal Bézier wave amplitude in pixels (default 8).'),
      fadeColor: z
        .string()
        .optional()
        .describe('Optional #RRGGBB water-tint hex color: emits ONE single continuously warped reflection group (zero slice duplication) with a vertical `<linearGradient>` wash clipped strictly to the reflection silhouette.'),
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
            rippleSlices: args.rippleSlices,
            waveAmplitudePx: args.waveAmplitudePx,
            fadeColor: args.fadeColor,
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

  // 7. Visual Inspection Shots to Disk (for clients without inline MCP image display, e.g. Gemini Web)
  studioServer.tool(
    'request_visual_inspection',
    'Capture up to 10 auto-cropped, clearly labeled high-res JPEG inspection shots (full canvas, specific layer close-ups, or exact coordinate rects) rendered offscreen directly from the target tab SVG state (never affected by which tab the user is browsing) and save them to `inspection-shots/` (`01_<label>.jpg` ... `10_<label>.jpg`), clearing previous shots first and notifying the Studio UI with an "Open Folder" banner. Supports non-destructive per-shot layer isolation (`isolate: true` or `isolateLayerIds: [...]`) with selectable `isolateBackground` (any `#RRGGBB` solid hex color or `"checkerboard"`, defaulting to clean solid light neutral `#F1F5F9`; pass `"#0F172A"` for bright/translucent clouds, ripples, or glints) and `[ISOLATED]` in the shot banner so translucent/subtle/cluttered objects can be inspected cleanly without background clutter. Does NOT modify the SVG document. WORKFLOW REQUIREMENT: (1) After completing the first full pass of an illustration, ALWAYS use the full 10-shot budget (`1 full` + `9 tight layer/rect close-ups` covering curves, seams, shadows, joints, and fine details, using `isolate: true` on 1–3 key translucent/overlapping assets). (2) After applying fixes from Pass 1, run a second verification inspection (up to 10 shots: every repaired region, isolated re-checks as needed, and a `full` shot) instead of assuming fixes worked blindly. Pause after calling this tool and wait for the user to paste the saved screenshots from `inspection-shots/` into chat.',
    {
      ...OptionalTabIdField,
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
                .describe('"full" captures the entire artboard; "layer" zooms tightly around `layerId` + `paddingPx`; "rect" crops an exact artboard rectangle.'),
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
                .describe('Optional per-shot backdrop when isolated: any `#RRGGBB` solid hex (default `"#F1F5F9"`; use `"#0F172A"` for bright/translucent clouds, ripples, glints) or `"checkerboard"`.'),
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
            shots: args.shots,
          },
          args.tabId,
          45_000
        );

        if (!res.ok || !res.data || !Array.isArray(res.data.shots) || res.data.shots.length === 0) {
          return formatToolResult({
            ok: false,
            error: res.error || 'Failed to render inspection shots in VectorMotion Studio.',
          });
        }

        const saved = saveInspectionShotsToDisk(
          res.data.shots.map((s) => ({
            label: s.label,
            dataUrl: s.dataUrl,
          }))
        );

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
            folder: 'inspection-shots/',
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
            note: `Saved ${saved.files.length} labeled inspection shot(s) to inspection-shots/. Pause now and wait for the user to open inspection-shots/ and paste the screenshots into chat before making further edits.`,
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
}
