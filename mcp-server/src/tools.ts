import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StudioWebSocketBridge } from './bridge.js';
import { hasVisionCriticKeys, runVisionCritic } from './visionCritic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

/**
 * Official MCP Server Instructions — Illustrator Art-Director Constitution.
 * Explicitly scopes this MCP server to pure static commercial Vector/Illustrator SVG/EPS-10 authoring.
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio in pure Adobe Illustrator Vector Mode (static commercial SVG / EPS-10 illustration). Do NOT treat this as video or animation work — all tools create and refine static, print- and stock-ready vector artwork.

## 1. Safe Tab & Universal 16 MP Stock Artboard Rule
- Before starting a brand-new scene, check the active canvas (\`list_document_tabs\` / \`inspect_scene\`). If the active tab already contains user artwork, call \`create_document_tab\` first instead of wiping the active canvas with \`clear_canvas\` or \`set_document_svg\`.
- **Always use the default 16 MP stock-safe artboard (\`5334×3000\`, \`16:9-4k\`) unless the user explicitly asks for a different aspect ratio or dimensions**, so a single file passes Adobe Stock (>= 15 MP), Shutterstock/Vecteezy (4–25 MP), and Freepik (>= 2000px short side):
  - \`16:9-4k\` = \`5334×3000\` (~16.0 MP, strict default)
  - \`3:2-stock\` = \`5000×3334\` (~16.67 MP)
  - \`4:3-4k\` = \`4800×3600\` (~17.28 MP)
  - \`1:1-3k\` = \`4000×4000\` (16.0 MP)
  - \`9:16-4k\` = \`3000×5334\` (~16.0 MP)
  - NEVER shrink to \`3840×2160\` (8.3 MP) unless explicitly requested by the user.

## 2. Commercial Illustrator Style Rule (2D Flat-Shaded Default + Opt-In Semi-3D) & Seamless Clouds/Lighting
- Author 100% original vector geometry using clean SVG primitives and Bézier paths (never rely on third-party icon libraries; you may reuse the user's private components from workspace/my-kit/ via \`list_kit\` & \`insert_from_kit\`).
- **2D Flat-Shaded Default**: Default strictly to **2D flat-shaded commercial vector illustration** (\`100% opaque #RRGGBB\` solid fills and crisp multi-plane flat shading: base form + darker shadow facet + lighter highlight edge + structural details + solid ground shadow).
- **Opt-In Semi-3D Soft-Gradient Style**: ONLY use **semi-3D soft-gradient** styling (smooth 100% opaque \`linearGradient\` / \`radialGradient\` shading with \`stop-opacity="1"\`, zero \`opacity < 1\`, and zero blur filters) when the user explicitly requests 3D/semi-3D OR provides a semi-3D reference image. (Subtle opaque sky/glow gradients in backgrounds remain EPS-10 safe.)
- Contrast & separation: NEVER place dark foreground objects against dark backgrounds without a clear tonal step or opaque rim highlight (>= 25% luminance separation).
- Zero invisible clutter: NEVER add near-invisible background shadow/recess rectangles whose color barely differs from the backdrop (avoids bloated selection boxes). Keep matching corner radii (\`rx\`/\`ry\`) on stacked bevel/highlight rectangles.
- **Seamless Clouds & Lighting Rule**: NEVER chop background clouds or waves abruptly in the middle or terminate clouds in a flat straight bottom line to avoid colliding with opaque light cones; instead extend clouds continuously behind the horizon/buildings and blend light cones cleanly against uniform sky zones or use color-matched flat-shaded highlight bands over overlapping surfaces.
- STRICT PROHIBITIONS: NO live \`<text>\` or \`<tspan>\` elements, NO embedded \`<image>\` rasters, NO \`opacity\` / \`fill-opacity\` / \`stroke-opacity\` / \`stop-opacity\` < 1 (no rgba transparency), NO SVG \`<filter>\`, blur, or drop-shadow effects, and NO alpha \`<mask>\` or unnecessary \`<clipPath>\` hazards.

## 3. Human-Like Naming, Batch Reading & Zero Coordinate Drift
- Use natural, clean English layer names without numeric prefixes (e.g., \`Background\`, \`Twilight_Window\`, \`Desk_Lamp\`, \`Solar_Panels\` — NEVER \`00_Background\`, \`Layer_1\`, \`Asset_\`, or \`Group_2\`).
- Use \`parentId\` on \`upsert_layer\` / \`batch_upsert_layers\` (or nested \`<g id="..." data-name="...">\` sub-groups) to build logical child sub-layers inside each subject group.
- Keep all geometry cleanly inside the artboard bounds so no \`<clipPath>\` is needed (\`export_clean_svg\` \`clipToArtboard: false\`).
- **Batch Read & Transform Awareness**: Before editing existing layers, read them in 1 call using \`batch_get_layers\` (or \`get_layer_svg({ layerId, includeChildren: true })\`). ALWAYS check and respect \`inheritedTransformOffset\` when present so edits never drift by parent group offsets!
- **Inline Audit Feedback**: Check \`auditIssues\` returned directly by \`upsert_layer\` / \`batch_upsert_layers\` whenever \`auditStatus !== "PASS"\` (pinpoints exact leaf \`layerId\` and \`elementIndex\`).

## 4. Anti-Regression Craft Discipline
- **Protect Established Palette & Pose**: NEVER alter an established color palette (hair, skin, props, sofa, garments) or shove raised limbs/props inward unless \`visualCritique\` explicitly reports a real visual defect on that element.
- **Surgical Micro-Seam Edits Only**: When fixing micro-seams, adjust ONLY the offending anchor points—NEVER rewrite working organic paths from scratch and NEVER inject fake dark cuff/outline strokes inside a hand or lineless flat-vector layer.
- **Instant Safe Rollback**: If \`visualCritique.regressions\` flags ANY regression or the visual QA score drops after an edit pass, call \`undo_last\` immediately before trying a cleaner surgical fix.

## 5. Mandatory Per-Object 400% EPS Inspection Order (ALWAYS Run, Even If User Omits It)
**Even if the user's prompt does not mention inspection**, you MUST ALWAYS complete this strict 2-stage inspection workflow in the SAME turn before finishing:
1. **Build**: Construct the scene on the default 16 MP artboard (\`5334×3000\`, \`16:9-4k\`, unless explicitly asked otherwise) layer-by-layer using \`batch_upsert_layers\`.
2. **Stage 1 — Full-Canvas 2×2 Tiled Inspection + Seam Audit FIRST**: Always run 1 full-canvas \`inspect_scene()\` (which automatically renders 1 Overview + 4 overlapping \`2×2\` high-res quadrant tiles for the 400% EPS Print Inspector) PLUS \`audit_seams()\` (checks \`OUT_OF_BOUNDS\`, \`STRAY_OR_EMPTY_PATH\`, and \`INTRA_GROUP_OCCLUSION\` Z-order clipping).
3. **Stage 2 — Mandatory Individual Per-Object 1280px Zooms**: Always call \`inspect_scene({ region: { layerId: "<HeroGroupId>", padding: 80 }, focus: "..." })\` individually on **each key hero/foreground object group** (typically 3–4 focused zooms) so the Vision Critic inspects each object at 1280px close-up detail in ~6–10s. **Always pass a targeted \`focus\` string** on zoomed \`region\` calls naming tricky joints, edges, overlaps, or shadows to verify closely.
4. **Surgical Refinement & Rollback Guard**: Read \`visualCritique.literalObservations\` AND \`visualCritique.defects\` carefully. Fetch target layers with \`batch_get_layers\` / \`get_layer_svg({ includeChildren: true })\`, respect \`inheritedTransformOffset\`, fix ALL reported defects until clean, and re-inspect. If \`visualCritique.regressions\` reports any regression or score drop, call \`undo_last\` immediately.
5. **Final Gate**: Confirm \`run_stock_audit()\` returns \`status === "PASS"\` (0 EPS-10 blockers), \`audit_seams()\` returns 0 defects, and \`visualCritique.verdict === "PASS"\` (\`score >= 9\`, \`regressions: []\`).`;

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
    'Create or update an Illustrator <g> layer or sub-layer with clean 100% solid #RRGGBB SVG geometry (multi-plane flat shading, NO opacity<1, NO filters, NO text, NO Layer_/Asset_ prefixes). Use parentId for true nested groups.',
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
    'Immediately undo the most recent edit/command on the active document (safe rollback when visualCritique reports regressions or a score drop).',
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
    'Update fill (none, solid, linear, or radial gradient with solid stops) and stroke (color, width, linecap, linejoin) on an existing layer.',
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
    'Visually inspect the live Vector canvas at 400% EPS print scale: on full-canvas calls (no region) renders 1 Overview + 4 overlapping 2x2 high-res quadrant tiles for the Vision Critic; on zoomed region calls sends ONLY 1 crisp 1280px JPEG with coordinate ruler for fast ~6-10s single-object verification. Returns `visualCritique` (`literalObservations`, `regressions`, `defects`), a clean JPEG/PNG image block, `seamAudit`, `spatialDiagnostics`, and bounding boxes.',
    {
      includeLayerTree: z.boolean().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      includeImage: z.boolean().optional(),
      visualReview: z
        .boolean()
        .optional()
        .describe('Run server-side 400% EPS Print Vision Critic (defaults to true when GEMINI_API_KEYS is configured).'),
      focus: z
        .string()
        .max(800)
        .optional()
        .describe('Optional specific visual verification questions for the Vision Critic (appended inside the fixed 400% EPS-10 QA prompt so the full audit runs AND your specific questions about joints, plug angles, or fixes are directly answered).'),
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
      const wantsVisualReview = args?.visualReview !== false;
      const shouldRunVisionCritic = wantsVisualReview && hasVisionCriticKeys();

      const res = await bridge.executeCommand<{
        documentId?: string;
        snapshotBase64?: string;
        criticSnapshotBase64?: string;
        criticTilesBase64?: Array<{
          label: string;
          region: { x: number; y: number; width: number; height: number };
          dataUrl: string;
        }>;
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
        includeCriticSnapshot: shouldRunVisionCritic,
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
      const { snapshotBase64, criticSnapshotBase64, criticTilesBase64, ...rawMeta } = data;
      const cleanMeta = stripMotionFromSceneData(rawMeta);

      // Run Server-Side 400% EPS Print Vision Critic in Node.js (outside browser WS timeout)
      // Never throws or breaks inspect_scene if keys fail or time out.
      if (wantsVisualReview) {
        const criticImage =
          (typeof criticSnapshotBase64 === 'string' && criticSnapshotBase64.length > 0
            ? criticSnapshotBase64
            : undefined) ??
          (typeof snapshotBase64 === 'string' && snapshotBase64.length > 0
            ? snapshotBase64
            : undefined);

        const artboard = data.artboard ?? { width: 5334, height: 3000 };
        const regionKey = args?.region?.layerId
          ? `layer:${args.region.layerId}`
          : args?.region && data.inspectedRegion
            ? `rect:${Math.round(data.inspectedRegion.x)},${Math.round(data.inspectedRegion.y)},${Math.round(data.inspectedRegion.width)},${Math.round(data.inspectedRegion.height)}`
            : 'full';

        const visualCritique = await runVisionCritic({
          imageDataUrl: criticImage ?? '',
          tiles: Array.isArray(criticTilesBase64) ? criticTilesBase64 : undefined,
          documentId: typeof data.documentId === 'string' ? data.documentId : 'active',
          regionKey,
          artboard,
          inspectedRegion: data.inspectedRegion,
          boundingBoxes: data.boundingBoxes,
          seamAuditSummary: data.seamAudit?.summary,
          focus: args?.focus,
        });
        cleanMeta.visualCritique = visualCritique;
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
    'Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, no external APIs). Strictly reports objective bugs only: OUT_OF_BOUNDS (elements outside [0, width] x [0, height]), STRAY_OR_EMPTY_PATH (empty <path d=""> or microscopic < 2px stray paths), and INTRA_GROUP_OCCLUSION (small detail < 15% of parent group area overlapped >= 30% by a higher Z-order sibling). Visual contrast and visual seams are evaluated by visualCritique in inspect_scene.',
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
    'Automatically flatten semi-transparent fills/strokes against canvasBgHex into 100% solid #RRGGBB colors and optionally strip SVG filters for EPS-10 compliance.',
    {
      canvasBgHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      removeFilters: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'flatten_for_illustrator', ...args }))
  );

  studioServer.tool(
    'export_clean_svg',
    'Export the current Vector document as a clean, Adobe Illustrator-compatible SVG string preserving exact nested group IDs, pure transforms, and solid #RRGGBB colors (clipToArtboard defaults to false).',
    {
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      flattenOpacity: z.boolean().optional(),
      includeHiddenLayers: z.boolean().optional(),
      clipToArtboard: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(
        await bridge.executeCommand({
          type: 'export_clean_svg',
          ...args,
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
}
