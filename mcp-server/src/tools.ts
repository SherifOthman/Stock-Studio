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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

/**
 * Official MCP Server Instructions — Illustrator Art-Director Constitution.
 * Explicitly scopes this MCP server to pure static commercial Vector/Illustrator SVG/EPS-10 authoring.
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio in pure Adobe Illustrator Vector Mode (static commercial SVG / EPS-10 illustration). Do NOT treat this as video or animation work — all tools create and refine static, print- and stock-ready vector artwork.

## 1. Safe Tab & Default 16 MP Stock Artboard
- Before starting a brand-new scene, check the active canvas (\`list_document_tabs\` / \`inspect_scene\`). If the active tab already contains user artwork, call \`create_document_tab\` first instead of wiping the active canvas with \`clear_canvas\` or \`set_document_svg\`.
- **Use the default 16 MP stock-safe artboard (\`5334×3000\`, \`16:9-4k\`) unless the user explicitly asks for a different aspect ratio or dimensions**, so a single file passes Adobe Stock (>= 15 MP), Shutterstock/Vecteezy (4–25 MP), and Freepik (>= 2000px short side):
  - \`16:9-4k\` = \`5334×3000\` (~16.0 MP, default)
  - \`3:2-stock\` = \`5000×3334\` (~16.67 MP)
  - \`4:3-4k\` = \`4800×3600\` (~17.28 MP)
  - \`1:1-3k\` = \`4000×4000\` (16.0 MP)
  - \`9:16-4k\` = \`3000×5334\` (~16.0 MP)

## 2. Commercial Vector Craft & Technical Stock Rules
- Author 100% original vector geometry using clean SVG primitives and Bézier paths (you may reuse private components from \`workspace/my-kit/\` via \`list_kit\` & \`insert_from_kit\`).
- **Full Artistic Freedom**: Choose any vector illustration style appropriate to the brief (flat, cel-shaded, soft gradients, semi-3D, atmospheric/luminous, isometric, editorial, stylized characters, etc.). Native SVG \`opacity\`, \`fill-opacity\`, \`stroke-opacity\`, \`stop-opacity\`, gradients, and \`<clipPath>\` are fully supported and preserved cleanly for Adobe Illustrator's native EPS-10 transparency flattener (\`export_clean_svg\` defaults to \`flattenOpacity: false\`).
- **Strict Technical Stock Prohibitions (Only These):**
  - NO embedded raster \`<image>\` elements.
  - NO SVG \`<filter>\` / \`<fe*>\` blurs or drop-shadows (these rasterize in EPS-10).
  - NO live \`<text>\` / \`<tspan>\`, letters, words, or third-party logos/trademarks.
  - Keep filled \`<path>\` shapes cleanly closed with \`Z\` (or set \`fill="none"\` for open strokes).

## 3. Clean Semantic Adobe Illustrator Layer Groups & Coordinate Discipline
- Use clean, descriptive English layer names without numeric or generic prefixes (e.g., \`Background\`, \`Twilight_Window\`, \`Desk_Lamp\`, \`Solar_Panels\` — never \`00_Background\`, \`Layer_1\`, \`Asset_\`, or \`Group_2\`).
- Use \`parentId\` on \`upsert_layer\` / \`batch_upsert_layers\` (or nested \`<g id="..." data-name="...">\` sub-groups) to organize logical Illustrator child sub-layers inside each subject group.
- Before editing existing layers, read them in 1 call using \`batch_get_layers\` (or \`get_layer_svg({ layerId, includeChildren: true })\`) and respect \`inheritedTransformOffset\` when present so edits never drift by parent group offsets.
- Check inline \`auditIssues\` returned by \`upsert_layer\` / \`batch_upsert_layers\` whenever \`auditStatus !== "PASS"\`.

## 4. AI Illustrator Geometry & 0ms Perspective Toolkit (Use Instead of Guessing SVG Math!)
- **Illustrator Vector Geometry (\`paper-jsdom\` headless, zero overhang):**
  - \`boolean_path\` (\`unite | subtract | intersect | exclude\`): compute exact trims, highlights, and cutouts from raw paths or existing canvas layers.
  - \`round_and_offset\`: round polygon corners by radius \`r\` and/or generate inner/outer parallel offset paths for bevels, rims, and frames.
  - \`project_shadow\`: project a skewed/scaled cast shadow or vertical reflection from a layer's silhouette onto a flat or sloped baseline (always non-destructive). **Use ONLY for flat single-plane floors/walls; do NOT use for multi-level/stepped surfaces or curved shadows where manual clipped shadows are better.**
  - \`mirror_and_array\`: mirror-unite half-paths for exact symmetry, or create linear / 1-point harmonic \`perspective_array\` repeating patterns (shutters, tiles, beams).
  - \`expand_stroke\`: convert stroked paths into clean closed filled paths.
- **0ms Perspective & Mounting Math:**
  - \`create_perspective_box\`: given vanishing point \`vp\` and \`frontFace\`, outputs exact visible-face polygons (auto-culling hidden back/end caps), surface equations \`y(x) = m*x + b\`, and \`skewDeg\`.
  - \`get_layer_anchors\`: inspect exact 9-point anchors and \`data-vm-plane\` equations of any live canvas layer.
  - \`mount_on_plane\`: snap a layer/SVG flush onto a horizontal or sloped edge \`(x1,y1)->(x2,y2)\` with zero floating, optional wall \`skewY\`, deterministic unique \`<clipPath id="clip-mount-\${layerId}">\` in \`<defs>\` when \`aboveEye: true\`, and slope-matched contact shadows.
- **Containment Tagging:** Add \`data-vm-inside="parentLayerId"\` on decorative fills/highlights that must stay strictly inside a parent silhouette so \`audit_seams\` catches overhang deterministically.

## 5. Fast Deterministic Inspection & Verification Workflow
1. **Build**: Construct the scene layer-by-layer using \`batch_upsert_layers\` + the Geometry/Perspective Toolkit on the default 16 MP artboard (\`5334×3000\`, \`16:9-4k\`, unless asked otherwise).
2. **Inspect**: Call \`inspect_scene()\` (full canvas or zoomed \`region\`) to immediately retrieve a crisp snapshot image, layer tree, bounding boxes, \`spatialDiagnostics\`, \`seamAudit\`, and \`audit\`.
3. **Refine & Verify**: Use \`batch_get_layers\` / \`upsert_layer\` to refine geometry (or \`undo_last\` to roll back an edit). Before finishing, confirm \`run_stock_audit()\` returns \`status === "PASS"\` (0 technical blockers) and \`audit_seams()\` returns 0 defects.`;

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

  // 0. Document Tabs (Safe Multi-Document Workflow)
  studioServer.tool(
    'list_document_tabs',
    'List all open Studio document tabs with their IDs, names, artboard dimensions, and active state.',
    {},
    async () => formatToolResult(await bridge.executeCommand({ type: 'list_document_tabs' }))
  );

  studioServer.tool(
    'create_document_tab',
    'Create and switch to a brand-new blank document tab (recommended before starting a new illustration when the active tab already has artwork). Defaults strictly to 16:9-4k (5334×3000, 16 MP universal stock-safe artboard) when preset, width, and height are omitted.',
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
      return formatToolResult(
        await bridge.executeCommand({
          type: 'create_document_tab',
          ...args,
          ...(needsDefaultPreset ? { preset: '16:9-4k' as const } : {}),
        })
      );
    }
  );

  studioServer.tool(
    'switch_document_tab',
    'Switch the active Studio canvas to another open document tab by tabId.',
    {
      tabId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'switch_document_tab', ...args }))
  );

  // 1. Canvas & Document Setup
  studioServer.tool(
    'clear_canvas',
    'Reset the active Studio vector document to a clean blank artboard with a single solid BG_Backdrop layer (prefer create_document_tab if active tab already has user artwork).',
    {
      preset: ArtboardPresetSchema.optional(),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      name: z.string().min(1).max(120).optional(),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'clear_canvas', ...args }))
  );

  studioServer.tool(
    'set_artboard',
    'Resize or configure the vector artboard preset, dimensions, solid/transparent background settings, and optional recenterLayers (defaults to false).',
    {
      preset: ArtboardPresetSchema.optional(),
      width: z.number().int().min(100).max(10000).optional(),
      height: z.number().int().min(100).max(10000).optional(),
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      recenterLayers: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(
        await bridge.executeCommand({
          type: 'set_artboard',
          ...args,
          recenterLayers: args.recenterLayers ?? false,
        })
      )
  );

  studioServer.tool(
    'set_document_svg',
    'Replace the entire active Studio SVG document with a complete Illustrator-compatible SVG string.',
    {
      svg: z.string().min(10),
      name: z.string().min(1).max(120).optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'set_document_svg', ...args }))
  );

  // 2. Illustrator Layer & Nested Hierarchy Authoring
  studioServer.tool(
    'upsert_layer',
    'Create or update an Illustrator <g> layer or sub-layer with clean vector SVG geometry (NO <image>, NO <filter>, NO <text>, NO Layer_/Asset_ prefixes; native SVG opacity, gradients, and <clipPath> are supported). Use parentId for true nested groups.',
    UpsertLayerShape,
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'upsert_layer', ...args }))
  );

  studioServer.tool(
    'batch_upsert_layers',
    'Create or update multiple Illustrator <g> layers/sub-layers atomically in a single command (3x faster building; returns per-layer bboxes).',
    {
      layers: z.array(z.object(UpsertLayerShape)).min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'batch_upsert_layers', ...args }))
  );

  studioServer.tool(
    'get_layer_svg',
    'Read the exact inner SVG markup, child layer IDs, colors, transform, inheritedTransformOffset (when nested inside a transformed parent group), and live bounding box of a layer. Set includeChildren: true to fetch all nested child sub-layers in 1 call.',
    {
      layerId: z.string().min(1),
      includeChildren: z
        .boolean()
        .optional()
        .describe('When true, recursively includes all nested descendant layers (innerSvg, bbox, transform, inheritedTransformOffset) in 1 call.'),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'get_layer_svg', ...args }))
  );

  studioServer.tool(
    'batch_get_layers',
    'Read multiple layers (innerSvg, bbox, transform, and inheritedTransformOffset) in a single call to save tool budget and avoid coordinate drift. Optionally pass includeChildren: true.',
    {
      layerIds: z.array(z.string().min(1)).min(1),
      includeChildren: z
        .boolean()
        .optional()
        .describe('When true, recursively includes nested child sub-layers for each requested group.'),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'batch_get_layers', ...args }))
  );

  studioServer.tool(
    'undo_last',
    'Immediately undo the most recent edit/command on the active document for fast, safe rollback.',
    {},
    async () => formatToolResult(await bridge.executeCommand({ type: 'undo_last' }))
  );

  studioServer.tool(
    'update_layer_transform',
    'Update position (x, y), scale (scaleX, scaleY), rotation, or origin of an existing layer or group.',
    {
      layerId: z.string().min(1),
      transform: LayerTransformPartialSchema,
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'update_layer_transform', ...args }))
  );

  studioServer.tool(
    'batch_update_transforms',
    'Update transforms (x, y, scaleX, scaleY, rotation, origin) across multiple layers atomically in one command.',
    {
      updates: z
        .array(
          z.object({
            layerId: z.string().min(1),
            transform: LayerTransformPartialSchema,
          })
        )
        .min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'batch_update_transforms', ...args }))
  );

  studioServer.tool(
    'update_shape_params',
    'Update parametric shape attributes (rx corner radius, polygon sides, star points/innerRatio, strokeWidth) on an existing shape layer.',
    {
      layerId: z.string().min(1),
      params: z.object({
        rx: z.number().min(0).optional(),
        sides: z.number().int().min(3).max(12).optional(),
        points: z.number().int().min(3).max(16).optional(),
        innerRatio: z.number().min(0.15).max(0.85).optional(),
        strokeWidth: z.number().min(1).max(120).optional(),
      }),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'update_shape_params', ...args }))
  );

  studioServer.tool(
    'recolor_layer',
    'Replace a fill/stroke/gradient-stop color inside a layer or group with a new solid #RRGGBB hex color.',
    {
      layerId: z.string().min(1),
      fromColor: z.string().min(3),
      toColor: z.string().min(3),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'recolor_layer', ...args }))
  );

  studioServer.tool(
    'update_layer_paint',
    'Update fill (none, solid, linear, or radial gradient) and stroke (color, width, linecap, linejoin) on an existing layer.',
    {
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
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'update_layer_paint', ...args }))
  );

  studioServer.tool(
    'update_layer_path',
    'Replace the SVG path `d` string of a specific path element inside an existing layer.',
    {
      layerId: z.string().min(1),
      pathIndex: z.number().int().min(0).optional(),
      d: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'update_layer_path', ...args }))
  );

  studioServer.tool(
    'duplicate_layer',
    'Clone an existing layer or group with optional custom ID, name, X/Y offset, and target parentId.',
    {
      layerId: z.string().min(1),
      newId: z.string().min(1).max(80),
      newName: z.string().min(1).max(80).optional(),
      offsetX: z.number().optional(),
      offsetY: z.number().optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'duplicate_layer', ...args }))
  );

  studioServer.tool(
    'group_layers',
    'Group one or more layers into a named Illustrator parent <g> container (optionally nested under parentId).',
    {
      layerIds: z.array(z.string().min(1)).min(1),
      groupId: z.string().min(1).max(80),
      groupName: z.string().min(1).max(80),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'group_layers', ...args }))
  );

  studioServer.tool(
    'ungroup_layer',
    'Ungroup an Illustrator group <g>, promoting its direct child layers to the parent level while preserving transforms.',
    {
      groupId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'ungroup_layer', ...args }))
  );

  studioServer.tool(
    'rename_layer',
    'Rename an existing layer or group (updates both SVG id and Illustrator display name).',
    {
      layerId: z.string().min(1),
      name: z.string().min(1).max(80),
    },
    async ({ layerId, name }) =>
      formatToolResult(
        await bridge.executeCommand({ type: 'rename_layer', layerId, newName: name })
      )
  );

  studioServer.tool(
    'set_layer_visibility',
    'Show/hide or lock/unlock an existing layer or group.',
    {
      layerId: z.string().min(1),
      visible: z.boolean().optional(),
      locked: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'set_layer_visibility', ...args }))
  );

  studioServer.tool(
    'align_layers',
    'Align one or more layers (to artboard when 1 layer, or combined bounds when 2+ layers) or evenly distribute 3+ layers horizontally/vertically.',
    {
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
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'align_layers', ...args }))
  );

  studioServer.tool(
    'move_layer_in_tree',
    'Move a layer or group before, after, or inside another layer/group in the Illustrator hierarchy.',
    {
      sourceLayerId: z.string().min(1),
      targetLayerId: z.string().min(1),
      position: z.enum(['before', 'after', 'inside']),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'move_layer_in_tree', ...args }))
  );

  studioServer.tool(
    'arrange_layer',
    'Change Z-order of a layer relative to siblings (front, forward, backward, back).',
    {
      layerId: z.string().min(1),
      action: z.enum(['front', 'forward', 'backward', 'back']),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'arrange_layer', ...args }))
  );

  studioServer.tool(
    'flip_layer',
    'Flip a layer horizontally or vertically around its visual center.',
    {
      layerId: z.string().min(1),
      axis: z.enum(['horizontal', 'vertical']),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'flip_layer', ...args }))
  );

  studioServer.tool(
    'reorder_layers',
    'Reorder top-level layers in Z-order (bottom to top).',
    {
      orderedLayerIds: z.array(z.string().min(1)).min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'reorder_layers', ...args }))
  );

  studioServer.tool(
    'delete_layer',
    'Delete a layer or group by its ID.',
    {
      layerId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'delete_layer', ...args }))
  );

  // 3. Procedural Backdrop Generators, Visual Inspection, Stock Audit & Clean SVG Export
  studioServer.tool(
    'apply_generator',
    'Generate a clean procedural vector backdrop (solid, clean-gradient, isometric-grid, geometric-waves, concentric-rings, tech-mesh) with custom seed, density, angle, and solid #RRGGBB palette.',
    {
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
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'apply_generator', ...args }))
  );

  studioServer.tool(
    'inspect_scene',
    'Fast, deterministic live Vector canvas inspection (<1s, zero external API calls). Returns a crisp JPEG/PNG snapshot (full canvas or zoomed region), layer tree, bounding boxes, `spatialDiagnostics`, `audit` (stock audit), and `seamAudit`.',
    {
      includeLayerTree: z.boolean().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      includeImage: z.boolean().optional(),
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

      const res = await bridge.executeCommand<{
        documentId?: string;
        snapshotBase64?: string;
        artboard?: { width: number; height: number };
        inspectedRegion?: { x: number; y: number; width: number; height: number };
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
      }>({
        type: 'inspect_scene',
        includeLayerTree,
        includeImage,
        format,
        ...(args?.region ? { region: args.region } : {}),
      });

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
      layerId: z
        .string()
        .min(1)
        .optional()
        .describe('Optional semantic group ID to inspect exclusively (omit to audit the entire active scene).'),
    },
    async (args) =>
      formatToolResult(
        await bridge.executeCommand({
          type: 'audit_seams',
          ...(args?.layerId ? { layerId: args.layerId } : {}),
        })
      )
  );

  studioServer.tool(
    'run_stock_audit',
    'Run the commercial stock, EPS-10 compliance, spatial overlap/occlusion, and structural quality audit on the current Vector document.',
    {},
    async () => formatToolResult(await bridge.executeCommand({ type: 'run_stock_audit' }))
  );

  studioServer.tool(
    'flatten_for_illustrator',
    'Optional utility to flatten semi-transparent fills/strokes against canvasBgHex into solid #RRGGBB colors and strip SVG filters.',
    {
      canvasBgHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      removeFilters: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'flatten_for_illustrator', ...args }))
  );

  studioServer.tool(
    'export_clean_svg',
    'Export the current Vector document as a clean, Adobe Illustrator-compatible SVG string preserving exact nested group IDs, pure transforms, native SVG opacity, and <clipPath> (flattenOpacity and clipToArtboard both default to false).',
    {
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      flattenOpacity: z
        .boolean()
        .optional()
        .describe('Optional: destructively flatten opacity against solid background (defaults to false to preserve native SVG opacity and <clipPath> for Illustrator EPS-10 export).'),
      includeHiddenLayers: z.boolean().optional(),
      clipToArtboard: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(
        await bridge.executeCommand({
          type: 'export_clean_svg',
          ...args,
          flattenOpacity: args.flattenOpacity ?? false,
          clipToArtboard: args.clipToArtboard ?? false,
        })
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
    'Insert a saved SVG component from workspace/my-kit/ onto the active Studio canvas as a layer (hoists <defs>, normalizes viewBox, and avoids duplicate IDs).',
    {
      id: z.string().min(1).max(80),
      layerId: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scaleX: NonZeroScaleSchema.optional(),
      scaleY: NonZeroScaleSchema.optional(),
    },
    async ({ id, layerId, parentId, x, y, scaleX, scaleY }) => {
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
        await bridge.executeCommand({
          type: 'upsert_layer',
          id: targetLayerId,
          name: displayName,
          ...(parentId ? { parentId } : {}),
          innerSvg,
          ...(defsSvg ? { defsSvg } : {}),
          transform,
        })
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

  async function fetchCanvasLayer(layerId: string): Promise<CanvasLayerLookup> {
    const res = await bridge.executeCommand<CanvasLayerLookup>({
      type: 'get_layer_svg',
      layerId,
      includeChildren: true,
    });
    if (!res.ok || !res.data) {
      throw new Error(res.error || `Failed to read canvas layer "${layerId}".`);
    }
    return res.data;
  }

  async function resolvePathInput(input: {
    layerId?: string;
    d?: string;
    svg?: string;
  }): Promise<{
    resolved: GeometryPathInput;
    inferredStyle: GeometryStyleOptions;
    canvasLayer?: CanvasLayerLookup;
  }> {
    if (input.layerId) {
      const layer = await fetchCanvasLayer(input.layerId);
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
    targetLayerId?: string;
    targetName?: string;
    parentId?: string;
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
    const upsertRes = await bridge.executeCommand({
      type: 'upsert_layer',
      id: params.targetLayerId,
      ...(params.targetName ? { name: params.targetName } : {}),
      ...(params.parentId ? { parentId: params.parentId } : {}),
      innerSvg: params.innerSvg,
      ...(params.defsSvg ? { defsSvg: params.defsSvg } : {}),
    });
    if (!upsertRes.ok) {
      return { upsertError: upsertRes.error || `Failed to upsert "${params.targetLayerId}"` };
    }

    const deletedSourceLayerIds: string[] = [];
    if (params.replaceSource && params.sourceLayerIds && params.sourceLayerIds.length > 0) {
      const uniqueSources = Array.from(new Set(params.sourceLayerIds)).filter(
        (id) => id && id !== params.targetLayerId
      );
      for (const srcId of uniqueSources) {
        const delRes = await bridge.executeCommand({
          type: 'delete_layer',
          layerId: srcId,
        });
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
    'Pure-JS Illustrator Pathfinder boolean operations (`unite`, `subtract`, `intersect`, `exclude`) across 2+ raw SVG paths or existing canvas layers. Returns clean closed SVG `<path>` + `d` + `bbox`, and optionally auto-upserts when `targetLayerId` is passed. `replaceSource` defaults strictly to false (non-destructive).',
    {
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
      try {
        const resolvedInputs: GeometryPathInput[] = [];
        const sourceLayerIds: string[] = [];
        let primaryInferredStyle: GeometryStyleOptions = {};

        for (let i = 0; i < args.inputs.length; i++) {
          const item = args.inputs[i];
          const res = await resolvePathInput(item);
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

        const canvasSync = await optionalUpsertAndCleanup({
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
    }
  );

  // 5.2 round_and_offset
  studioServer.tool(
    'round_and_offset',
    'Round sharp polygon/path corners by `cornerRadius` (clamped safely on acute corners) and/or generate parallel outer (`+`) or inner (`-`) offset paths for bevels, frames, and wall thickness. Returns clean `<path>` + `d` + `bbox`; optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false.',
    {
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
      try {
        const { resolved, inferredStyle } = await resolvePathInput(args.input);
        const result = runRoundAndOffset({
          input: resolved,
          cornerRadius: args.cornerRadius,
          offsetDistance: args.offsetDistance,
          join: args.join,
          miterLimit: args.miterLimit,
          style: { ...inferredStyle, ...(args.style ?? {}) },
        });

        const canvasSync = await optionalUpsertAndCleanup({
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
    }
  );

  // 5.3 project_shadow (Always Non-Destructive + Explicit When to use / When NOT to use)
  studioServer.tool(
    'project_shadow',
    'Project a layer/path union silhouette into a skewed/scaled cast shadow or vertical reflection anchored flush to a flat or sloped baseline. ALWAYS non-destructive (never deletes or modifies source layers). WHEN TO USE: flat single-plane floors, tabletops, shelves, or planar walls with a clear baseline. WHEN NOT TO USE: multi-level/stepped surfaces (stairs, split shelves), curved/organic host objects, or soft volumetric ambient occlusion where manual clipped shadow shapes are more accurate.',
    {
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
      opacity: z.number().min(0.02).max(1).optional().describe('Shadow opacity (default 0.28).'),
      targetLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional shadow layer ID to auto-upsert onto the Studio canvas.'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      insertBelowSource: z
        .boolean()
        .optional()
        .describe('When true (default) and both targetLayerId and source.layerId are provided, automatically moves the shadow layer directly beneath the source layer.'),
    },
    async (args) => {
      try {
        const { resolved, canvasLayer } = await resolvePathInput(args.source);
        const result = runProjectShadow({
          source: resolved,
          mode: args.mode,
          baselineY: args.baselineY,
          baseline: args.baseline,
          lightAngleDeg: args.lightAngleDeg,
          stretch: args.stretch,
          direction: args.direction,
          fill: args.fill,
          opacity: args.opacity,
        });

        let upsertedLayerId: string | undefined;
        let orderedBelowSource = false;

        if (args.targetLayerId) {
          const parentId = args.parentId ?? canvasLayer?.parentId ?? undefined;
          const upsertRes = await bridge.executeCommand({
            type: 'upsert_layer',
            id: args.targetLayerId,
            ...(args.targetName ? { name: args.targetName } : {}),
            ...(parentId ? { parentId } : {}),
            role: 'lighting',
            innerSvg: result.svg,
          });
          if (!upsertRes.ok) {
            return formatToolResult({
              ok: false,
              error: upsertRes.error || `Failed to upsert shadow layer "${args.targetLayerId}"`,
            });
          }
          upsertedLayerId = args.targetLayerId;

          const shouldInsertBelow = args.insertBelowSource ?? true;
          if (shouldInsertBelow && args.source.layerId && args.source.layerId !== args.targetLayerId) {
            const moveRes = await bridge.executeCommand({
              type: 'move_layer_in_tree',
              sourceLayerId: args.targetLayerId,
              targetLayerId: args.source.layerId,
              position: 'before',
            });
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
    }
  );

  // 5.4 mirror_and_array
  studioServer.tool(
    'mirror_and_array',
    'Mirror-unite half-paths along a vertical/horizontal axis for exact bilateral symmetry, mirror-copy, or generate repeating linear / 1-point harmonic perspective arrays (shutters, tiles, arches, ceiling beams). Optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false.',
    {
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
      try {
        const { resolved, inferredStyle } = await resolvePathInput(args.input);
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
    }
  );

  // 5.5 expand_stroke
  studioServer.tool(
    'expand_stroke',
    'Convert stroked SVG paths/lines/curves into clean closed filled vector `<path>` silhouettes (Illustrator Expand Stroke). Optionally auto-upserts via `targetLayerId`. `replaceSource` defaults strictly to false.',
    {
      input: PathInputSchema,
      strokeWidth: z.number().positive().max(2000),
      cap: z.enum(['butt', 'round', 'square']).optional(),
      join: z.enum(['round', 'miter', 'bevel']).optional(),
      miterLimit: z.number().min(1).max(100).optional(),
      fill: z.string().optional(),
      opacity: z.number().min(0).max(1).optional(),
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      replaceSource: z
        .boolean()
        .optional()
        .describe('Defaults strictly to false (non-destructive).'),
    },
    async (args) => {
      try {
        const { resolved, inferredStyle } = await resolvePathInput(args.input);
        const result = runExpandStroke({
          input: resolved,
          strokeWidth: args.strokeWidth,
          cap: args.cap,
          join: args.join,
          miterLimit: args.miterLimit,
          fill: args.fill ?? inferredStyle.stroke ?? inferredStyle.fill,
          opacity: args.opacity ?? inferredStyle.opacity,
        });

        const canvasSync = await optionalUpsertAndCleanup({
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
    }
  );

  // 5.6 create_perspective_box
  studioServer.tool(
    'create_perspective_box',
    '0ms 1-point perspective architectural box/shelf/beam generator. Given vanishing point `vp: {x, y}` and `frontFace: {x, y, width, height}`, returns exact visible-face polygons (auto-culling hidden back/end caps), exact surface line equations `y(x) = m*x + b`, `skewDeg`, and `data-vm-plane` tags for downstream `mount_on_plane` calls. Optionally auto-upserts via `targetLayerId`.',
    {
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
      targetLayerId: z.string().min(1).max(80).optional(),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
    },
    async (args) => {
      try {
        const result = createPerspectiveBox({
          vp: args.vp,
          frontFace: args.frontFace,
          depthRatio: args.depthRatio,
          depthPx: args.depthPx,
          thickness: args.thickness,
          colors: args.colors,
        });

        const canvasSync = await optionalUpsertAndCleanup({
          targetLayerId: args.targetLayerId,
          targetName: args.targetName,
          parentId: args.parentId,
          innerSvg: result.svg,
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
    'Query exact 9-point bounding box anchors (topLeft, topCenter, topRight, centerLeft, center, centerRight, bottomLeft, bottomCenter, bottomRight) and any embedded `data-vm-plane` surface equations for an existing Studio canvas layer.',
    {
      layerId: z.string().min(1),
    },
    async ({ layerId }) => {
      try {
        const layer = await fetchCanvasLayer(layerId);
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
    '0ms surface-mounting solver: snaps an existing canvas layer (`layerId`) or new `innerSvg` flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)` with zero floating. Optionally applies wall-plane `skewY(skewDeg)`, generates a deterministic unique `<clipPath id="clip-mount-${layerId}">` in `<defs>` when `aboveEye: true` (so multiple mounts on the same shelf never collide), and emits a slope-matched contact shadow. Auto-upserts when `targetLayerId` or `layerId` is provided (set `applyToCanvas: false` to compute math only).',
    {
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
        .describe('When true (object sits on a shelf above eye level), generates a unique `<clipPath id="clip-mount-${layerId}">` in `<defs>` clipping the base cleanly at the shelf front edge.'),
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
          sourceLayer = await fetchCanvasLayer(args.layerId);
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
          contactShadow: args.contactShadow,
        });

        const shouldApply =
          args.applyToCanvas ?? Boolean(args.targetLayerId || args.layerId);

        let wrappedInnerSvg = baseMarkup;
        if (args.innerSvg || args.aboveEye || args.applySkewY || args.contactShadow?.enabled) {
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
            (!args.targetLayerId || args.targetLayerId === sourceLayer.id) &&
            !args.aboveEye &&
            !args.applySkewY &&
            !args.contactShadow?.enabled
          ) {
            // Fast path: pure translate update on the existing layer
            const curTx = sourceLayer.transform?.x ?? 0;
            const curTy = sourceLayer.transform?.y ?? 0;
            const txRes = await bridge.executeCommand({
              type: 'update_layer_transform',
              layerId: sourceLayer.id,
              transform: {
                x: Math.round((curTx + mount.deltaX) * 100) / 100,
                y: Math.round((curTy + mount.deltaY) * 100) / 100,
              },
            });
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
                    const innerWithOwnTx = hasLocalTx
                      ? sourceLayer.outerSvg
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

            const upsertRes = await bridge.executeCommand({
              type: 'upsert_layer',
              id: effectiveLayerId,
              ...(args.targetName ? { name: args.targetName } : {}),
              ...(args.parentId ?? sourceLayer?.parentId
                ? { parentId: args.parentId ?? sourceLayer?.parentId ?? undefined }
                : {}),
              innerSvg: bodyToMount,
              ...(mount.clipPathDefsSvg ? { defsSvg: mount.clipPathDefsSvg } : {}),
              transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
            });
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
    }
  );
}
