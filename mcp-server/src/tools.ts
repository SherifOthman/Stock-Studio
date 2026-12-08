import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StudioWebSocketBridge } from './bridge.js';
import {
  clipSvgLayerToArtboard,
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
import {
  getInspectionShotsDir,
  saveInspectionShotsToDisk,
  saveTabOverviewShotsToDisk,
} from './inspectionManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

/**
 * Official MCP Server Instructions — VectorMotion Studio v1.0 (Freedom-First + Strict EPS-10).
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio MCP Server v1.0 for commercial Adobe Illustrator SVG / .AI / EPS-10 production (Strict 100% Opaque EPS-10 Pure Vector Standard — ZERO live opacity, ZERO mix-blend-mode, ZERO SVG filters).

## 1. Full Creative Freedom, Buyer-Ready Layering & Shading Restraint
- No forced flat-2D or template style. Draw freely with \`batch_upsert_layers\` / \`upsert_layer\` using smooth cubic/quadratic Bézier curves (\`C\`/\`Q\`), rich multi-stop opaque gradients, organic forms, and fine detail appropriate to the user's request.
- **LOGICAL BUYER-READY LAYER HIERARCHY & MANDATORY SEMANTIC TOP-LEVEL GROUPING:**
  - Organize artwork into clean, intuitive top-level semantic groups (e.g., \`BG_Sky\`, \`BG_Environment\`, \`Hero_*\`, \`Prop_*\`, \`Midground_*\`, \`FG_*\`), keeping each complete standalone asset together with its cast shadows and sub-parts inside ONE parent \`<g id="...">\` via \`parentId\` or \`group_layers\` so microstock buyers can easily edit or animate individual objects.
  - NEVER leave generic names like \`Group_2\`, \`Layer_1\`, or \`Asset_*\`, NEVER randomly merge unrelated objects, NEVER create bloated or chaotically nested layer trees, and NEVER leave loose root-level \`Shadow_*\` layers or split prop fragments at root level.
  - Keep flat single-shape layers flat (NO redundant single-child wrapper \`<g>\` without transform/clip).
  - NEVER end stroked paths directly on artboard boundary edges — keep strokes at least 1px inside \`[1, width-1] × [1, height-1]\` or closed-clipped so Illustrator's EPS \`%%BoundingBox\` lands strictly on exact artboard dimensions (e.g. \`5334×3000\`).
- **PROPORTIONAL SHADING & EFFECT RESTRAINT:** Apply opaque gradients, surface-blended shadows, opaque glows, and 3D helpers strictly in proportion to the scene's lighting, scale, and visual style. Do NOT over-render or cram unnecessary effects onto surfaces where clean minimal shading reads better.
- **LEGACY SAFETY BACKUP:** Always call \`backup_gallery_project\` BEFORE modifying any existing/legacy gallery project so a timestamped JSON copy is safely preserved in \`workspace/backups/\`.
- Check open tabs (\`list_document_tabs\` / \`inspect_scene\`) and the saved Project Gallery (\`list_gallery_projects\` / \`inspect_gallery_project\`) before starting a new illustration so you never duplicate an existing concept or overwrite live work; open a fresh tab with \`create_document_tab\` for brand-new ideas, or call \`open_gallery_project\` to reopen a saved/accidentally closed tab and resume editing seamlessly. Gallery access is strictly read / inspect / backup / reopen-only (deleting saved gallery projects is permanently disabled). MCP tracks \`mcpActiveTabId\` independently of human UI tab browsing (default artboard \`5334×3000\`, \`16:9-4k\`).

## 2. Mandatory 100% Opaque EPS-10 Rules & Lighting Guide (Hard-Blocked on Export)
- **STRICTLY BANNED (Audit = FAIL, Export = HARD-BLOCKED):**
  - NO live transparency of any kind: \`opacity < 1\`, \`fill-opacity < 1\`, \`stroke-opacity < 1\`, \`stop-opacity < 1\`, \`rgba()\`, \`#RGBA\`, \`#RRGGBBAA\`, or \`transparent\`.
  - NO CSS \`mix-blend-mode\` (\`screen\`, \`multiply\`, \`overlay\`, etc.) and NO legacy \`*_Screen\` / \`*_Multiply\` blend naming conventions.
  - NO \`<filter>\`, \`<fe*>\` blurs/drop-shadows, \`<mask>\`, \`<image>\`, or live \`<text>\`/\`<tspan>\`.
- **RADIAL GRADIENTS — ZERO FOCAL OFFSET:** NEVER set \`fx\` different from \`cx\` or \`fy\` different from \`cy\` on any \`<radialGradient>\` (Illustrator inverts \`fy - cy\` on SVG import and displaces glows off-canvas). Always omit \`fx\`/\`fy\` and center \`cx\`/\`cy\`/\`r\` directly on the light source.
- **GRADIENT STROKES — FORBIDDEN:** NEVER apply \`stroke="url(#...)"\` to open or stroked paths (Illustrator's Expand Stroke breaks gradient matrices). Use closed tapered filled \`<path>\` shapes (via \`spline_path(..., expandToFilledShape: true)\`) or solid \`#RRGGBB\` strokes instead.
- **OPAQUE EPS-10 LIGHTING & SHADOW CRAFT RULES (Mandatory — Zero Floating Glows, Zero Flat Water Slabs, Zero BBox Bloat):**
  1. **No Floating Glow Discs (Baked Surface Glow):** NEVER place standalone \`<circle>\`/\`<ellipse>\` radial glows over gradient walls, skies, floors, or water (an opaque single-hex edge clashes against varying gradients). Bake warm/cool light directly into the receiving surface's own \`<radialGradient gradientUnits="userSpaceOnUse">\` centered on the light source (\`cx\`/\`cy\`/\`r\`, zero \`fx\`/\`fy\` offset). For multi-pane windows, split glass panes cleanly along mullions so each pane carries its own baked radial gradient. For soffit/recessed downlights, bake warm downward light directly into the upper shadow/concrete band.
  2. **Clipped Texture Darkening Under Opaque Shadows:** Match the outer stop of opaque shadow gradients to the exact local surface hex so edges dissolve cleanly. When an opaque shadow crosses surface seams or textures (wood planks, deck slats, concrete joints, floor tiles), re-draw intersecting texture lines inside a \`<clipPath>\` matching the shadow polygon, darkened ~25–30%, geometrically trimmed to the shadow's bounds (or pass \`preserveTexture: true\` + \`textureLinesLayerId\` to \`project_shadow\`) so every prop stays cleanly isolatable.
  3. **No Flat Slab Shadows Over Water Reflections:** NEVER place a wide solid opaque dark polygon over \`Lake_*Reflection\` layers (it erases ripples and reflections). Instead, either use tight contact shadows strictly under overhanging beams/aprons, OR darken reflection shapes directly inside the reflection pass via \`create_water_reflection(..., opaqueBake: true, shadowZones: [...])\`.
  4. **Legacy File Cleanup Standard Workflow:** (a) save a backup first (\`backup_gallery_project\`), (b) replace floating/translucent glows with **Baked Surface Glow**, (c) replace prop/surface shadows with **Clipped Texture Darkening**, (d) regenerate water reflections with \`opaqueBake: true\` (and \`shadowZones\` where overhangs shade the water), and (e) verify \`0 FAIL / 0 WARN\` via \`run_stock_audit\` and export strictly without \`allowLegacyUnsafe\`.
  5. **Strict Artboard Bounds (Geometric Trimming):** NEVER leave path vertices, strokes, or Bézier control points extending outside \`[0..width, 0..height]\`; mathematically trim/clip geometry to artboard bounds instead of relying solely on \`Artboard_Clip\` (which can still leave oversized bounding boxes in Illustrator).
  - **Glass & Cross-Object Sunlight:** Use crisp layered opaque vector geometry (pre-tinted opaque glass gradients, bright opaque bevel/rim strips) and paint cross-object sunlit zones directly onto each receiving surface instead of draping translucent washes across contrasting walls/furniture.
- Close filled \`<path>\` geometry cleanly with \`Z\` (or set \`fill="none"\` for open strokes), and ensure every \`url(#id)\` reference exists in \`<defs>\`.

## 3. Accurate Tool Expectations (All 100% Opaque Pure Vector)
- \`revolve_profile\`: Use for 3D turned/cylindrical vessels (pots, vases, glasses, bottles, lanterns), nesting vessel + sub-parts inside ONE semantic top-level prop \`<g>\` via \`parentId\`. Emits 100% opaque body, rim, cavity, crease, and specular gradients (pass \`backdropColor\` for \`material: "glass"\`). Always use the \`rimSandwich\` Z-order for open vessels holding stems/tools.
- \`wrap_to_cylinder\`: Use for wrapping facades, labels, or patterns onto curved cylinders/towers (use \`bottomPitchDeg: 0\` with negative top \`pitchDeg\` for tall towers on a flat ground line).
- \`create_water_reflection\`: Always use for waterfront reflections instead of hand-drawing flat mirrored rectangles; always bakes 100% opaque EPS-10 zero-raster fills and gradients smoothly toward \`fadeColor\` clamped strictly inside artboard bounds (zero opacity, zero blend modes), and supports optional \`shadowZones\` to darken reflections under overhangs without flat opaque slabs. **NO MANUAL REWRITES OF GENERATED REFLECTIONS:** Never manually rewrite heavy Bézier markup produced by \`create_water_reflection\`; leave it intact or re-invoke it if parameters need adjustment.
- \`project_to_quad\`: Use to map detailed flat artwork/facades onto angled 2-point walls.
- \`spline_path\`: Use for smooth tapered organic strokes (trunks, branches, cables, ribbons) — pass \`expandToFilledShape: true\` whenever applying a gradient fill.
- \`project_shadow\`: Solid flat-base objects only (\`softFalloff: true\` 100% opaque directional gradient by default, \`contactBoost: false\` default). ALWAYS pass \`surfaceColor: "#RRGGBB"\` matching the floor/table surface so the shadow fades seamlessly into the surface with ZERO opacity and ZERO blend modes, optionally pass \`preserveTexture: true\` + \`textureLinesLayerId\` to clip & darken intersecting deck/plank/tile seams cleanly inside the shadow, and pass \`parentId\` to keep the shadow nested inside its parent prop group. For multi-legged furniture (chairs, tables, benches), draw one unified 100% opaque surface-blended gradient shadow polygon anchored to the feet inside the furniture group.
- Keep roof soffits (\`bottom\` overhang faces) behind upper-floor walls so they never slice across upper windows.
- Structural box/mount/extrude helpers (\`create_perspective_box\`, \`create_2pt_perspective_box\`, \`mount_on_plane\`, \`extrude_path\`, with optional \`autoGradient: true\`) are strictly OPTIONAL and never mandatory. When you choose to use perspective boxes on connected structures, keep a Unified Perspective System and Ground Everything First.

## 4. Mandatory Post-Edit Visual Verification & Strict Export Gate
- After finishing Pass 1 OR applying visual fixes to any scene (new or existing), ALWAYS run \`run_stock_audit\` (must return \`status: "PASS"\` with \`0 FAIL\` — zero live opacity, zero \`stop-opacity < 1\`, zero \`mix-blend-mode\`, zero \`<filter>\`, zero \`<mask>\`, and zero warnings) + \`audit_seams\` AND call \`request_visual_inspection\` (up to the 10-shot budget: \`1 full\` overview + tight close-ups of every edited area, joint, shadow, and detail). \`export_clean_svg\` hard-blocks export whenever any live transparency, blend mode, mask, or filter remains. ALWAYS pause for the user to paste screenshots and run Pass 2 verification before declaring the artwork finished.`;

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
    'Create and target a brand-new blank document tab (recommended before starting a new illustration when the active tab already has artwork). Updates `mcpActiveTabId` and emits `ai:tab_activity` (follows live only when Follow AI is ON; works silently in background when OFF). Defaults strictly to 16:9-4k (5334×3000, 16 MP universal stock-safe artboard). Set `isPattern: true` for seamless edge-bleeding pattern tiles so motifs may cross artboard edges without false out-of-bounds audit warnings and clip cleanly per-layer to `[0, 0, width, height]` on export. STRICT 100% OPAQUE EPS-10 & CRAFT RULES FOR ALL SUBSEQUENT LAYERS: (1) Buyer-ready semantic hierarchy: organize top-level groups (`BG_Sky`, `BG_Environment`, `Hero_*`, `Prop_*`, `Midground_*`, `FG_*`), keeping each standalone asset + its cast shadow and sub-parts in ONE parent `<g>`, never leave generic names (`Group_2`, `Layer_1`), keep single-shape layers flat. (2) ZERO live transparency (`opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`), ZERO `mix-blend-mode` (`screen`, `multiply`, etc., and no `*_Screen`/`*_Multiply` IDs), ZERO `<filter>` / `<mask>`. (3) Opaque EPS-10 Lighting & Shadow Craft Rules: [a] No Floating Glow Discs — bake light directly into the receiving surface\'s own `userSpaceOnUse` radialGradient (split multi-pane windows along mullions; bake soffit lights into the upper shadow/concrete band); [b] Clipped Texture Darkening Under Opaque Shadows — match outer shadow stop to local surface hex and re-draw intersecting deck/plank/tile seams darkened ~25-30% inside a shadow `<clipPath>` (or use `project_shadow` with `preserveTexture: true`); [c] No Flat Slab Shadows Over Water Reflections — use tight beam contact shadows or `create_water_reflection(..., opaqueBake: true, shadowZones: [...])`; [d] Legacy File Cleanup Workflow — `backup_gallery_project` first, then Baked Surface Glow, Clipped Texture Darkening, `opaqueBake: true` reflections, `run_stock_audit` 0 FAIL/0 WARN, export without `allowLegacyUnsafe`; [e] Strict Artboard Bounds — mathematically trim vertices, strokes, and Bézier control points inside `[0..width, 0..height]` instead of relying solely on `Artboard_Clip`. (4) NEVER offset radialGradient `fx`/`fy` from `cx`/`cy`, NEVER use `stroke="url(#...)"`, and NEVER manually rewrite heavy Bézier markup generated by `create_water_reflection`. (5) ALWAYS run `run_stock_audit` (`0 FAIL`) + `audit_seams` + `request_visual_inspection` and pause for screenshots before finishing.',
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
      'WHEN NOT TO USE: Do not call repeatedly mid-edit while still building a single artwork.',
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
      'WHEN TO USE: Mark completed, audit-passing deliverables as `"ready"` (emerald green — automatically clears once the user exports the tab) so finished work stands out clearly from drafts; mark actively worked tabs as `"in_progress"` (sky) when juggling multiple open tabs; mark tabs that have a visual caveat or await user feedback as `"needs_attention"` (amber); or use `"none"` to clear. Pair with `reorder_tabs({ moveToFront: [...], status: "ready" })` when finishing multi-tab batches. ' +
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

  // 2. Illustrator Layer & Nested Hierarchy Authoring
  studioServer.tool(
    'upsert_layer',
    'Create or update an Illustrator `<g>` layer or sub-layer with 100% OPAQUE EPS-10 pure vector SVG geometry (NO `opacity < 1`, NO `fill-opacity`/`stroke-opacity`/`stop-opacity < 1`, NO `rgba()`, NO `mix-blend-mode`, NO `*_Screen`/`*_Multiply` blend markers, NO `<image>`, `<filter>`, `<text>`, `<mask>`, or `Layer_`/`Asset_`/`Group_2` prefixes). MANDATORY OPAQUE EPS-10 CRAFT RULES: (1) No Floating Glow Discs (Baked Surface Glow) — NEVER place standalone radial glow circles/ellipses over gradient walls, skies, floors, or water; bake light directly into the receiving surface\'s own `userSpaceOnUse` radialGradient (`fx`/`fy` omitted, centered on light source), split multi-pane windows along mullions, and bake soffit lights into the upper shadow/concrete band. (2) Clipped Texture Darkening Under Opaque Shadows — match outer shadow gradient stops to local surface hex and re-draw intersecting deck/plank/tile lines darkened ~25-30% inside a shadow `<clipPath>` trimmed to shadow bounds (or use `project_shadow` with `preserveTexture: true`). (3) No Flat Slab Shadows Over Water Reflections — NEVER put a wide solid opaque polygon over `Lake_*Reflection` layers; use tight beam contact shadows or `create_water_reflection(..., opaqueBake: true, shadowZones: [...])`. (4) Legacy Cleanup Workflow — `backup_gallery_project` first, then Baked Surface Glow, Clipped Texture Darkening, `opaqueBake: true` reflections, `run_stock_audit` 0 FAIL/0 WARN, export without `allowLegacyUnsafe`. (5) Strict Artboard Bounds — mathematically trim all path vertices, strokes, and control points inside `[0..width, 0..height]` instead of relying solely on `Artboard_Clip`, NEVER use `stroke="url(#...)"`, keep buyer-ready semantic grouping (`parentId`), and NEVER manually rewrite `create_water_reflection` markup.',
    {
      ...OptionalTabIdField,
      ...UpsertLayerShape,
    },
    async ({ tabId, ...args }) =>
      formatToolResult(await executeForTab({ type: 'upsert_layer', ...args }, tabId))
  );

  studioServer.tool(
    'batch_upsert_layers',
    'Create or update multiple Illustrator `<g>` layers/sub-layers in a single tool call (automatically chunked safely for heavy multi-layer payloads; returns per-layer bboxes and inline `auditStatus`/`auditIssues`). MANDATORY OPAQUE EPS-10 CRAFT RULES: (1) STRICTLY ZERO `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`, `mix-blend-mode`, `*_Screen`/`*_Multiply`, `<filter>`, `<mask>`, `stroke="url(#...)"`, or radialGradient `fx`/`fy` offsets. (2) No Floating Glow Discs — bake light directly into each receiving surface\'s own `userSpaceOnUse` radialGradient (split multi-pane windows along mullions; bake soffit downlights into the upper shadow/concrete band). (3) Clipped Texture Darkening Under Opaque Shadows — match outer shadow stop to local surface hex and clip darkened (~25-30%) intersecting plank/tile seams inside a shadow `<clipPath>` trimmed to shadow bounds (or use `project_shadow` with `preserveTexture: true`). (4) No Flat Slab Shadows Over Water Reflections — use tight beam contact shadows or `create_water_reflection(..., opaqueBake: true, shadowZones: [...])`. (5) Legacy Cleanup Workflow — `backup_gallery_project` first, fix glows/shadows/reflections, verify `0 FAIL / 0 WARN` via `run_stock_audit`, export without `allowLegacyUnsafe`. (6) Strict Artboard Bounds — geometrically trim all vertices, strokes, and control points inside `[0..width, 0..height]` rather than relying solely on `Artboard_Clip`; maintain clean semantic top-level groups and NEVER manually rewrite `create_water_reflection` markup.',
    {
      ...OptionalTabIdField,
      layers: z.array(z.object(UpsertLayerShape)).min(1),
    },
    async ({ tabId, layers }) => {
      const targetTabId = resolveTargetTabId(tabId);
      const MAX_LAYERS_PER_CHUNK = 3;
      const MAX_CHUNK_BYTES = 180 * 1024;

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
        return formatToolResult(
          await executeForTab({ type: 'batch_upsert_layers', layers }, targetTabId, 90_000)
        );
      }

      return runSerialized(targetTabId, async () => {
        const aggregatedResults: Array<Record<string, unknown>> = [];
        const outOfBoundsByLayerId = new Map<string, Record<string, unknown>>();
        let finalAuditStatus: unknown = undefined;
        let finalAuditIssues: unknown = undefined;

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          try {
            const res = await executeForTab<{
              results?: Array<Record<string, unknown>>;
              auditStatus?: unknown;
              auditIssues?: unknown;
              outOfBoundsLayers?: Array<Record<string, unknown>>;
            }>(
              { type: 'batch_upsert_layers', layers: chunk },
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

        return formatToolResult({
          ok: true,
          data: {
            results: aggregatedResults,
            chunksExecuted: chunks.length,
            ...(finalAuditStatus !== undefined ? { auditStatus: finalAuditStatus } : {}),
            ...(finalAuditIssues !== undefined ? { auditIssues: finalAuditIssues } : {}),
            ...(aggregatedOutOfBounds.length > 0
              ? { outOfBoundsLayers: aggregatedOutOfBounds }
              : {}),
          },
        });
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
    'Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, no external APIs). Reports 6 objective defect checks: OUT_OF_BOUNDS, STRAY_OR_EMPTY_PATH, INTRA_GROUP_OCCLUSION, CONTAINMENT_VIOLATION (high — elements tagged data-vm-inside="parentId" spilling outside parent silhouette), MITER_STEP_MISMATCH (medium — 2–30px vertical step mismatches at shared architectural/furniture corner edges; skips natural/organic layers), and SLOPED_SURFACE_FLAT_SHADOW (medium — horizontal shadow ellipses crossing sloped planes).',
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
    'Run the commercial stock and strict 100% Opaque EPS-10 compliance audit. Deterministically flags as blocking FAIL: `SEMI_TRANSPARENT_OPACITY` (ANY `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `rgba()`/`transparent`), `BLEND_MODE_EFFECT` (ANY `mix-blend-mode` including `screen`/`multiply`, plus legacy `*_Screen`/`*_Multiply` IDs), `EPS10_RASTER_RISK` (`stop-opacity < 1`, translucent gradient groups, `<mask>`), `SVG_FILTER_EFFECT`, `EMBEDDED_RASTER_IMAGE`, `LIVE_TEXT_ELEMENT`, `OPEN_FILLED_PATH`, `BROKEN_URL_REF`. Also flags warnings: `RADIAL_GRADIENT_FOCAL_OFFSET`, `GRADIENT_STROKE_ON_PATH`, `REDUNDANT_WRAPPER_OR_LOOSE_SHADOW`, `ARTBOARD_BLEED_CLIP_OR_RECT`, `OUT_OF_BOUNDS_GEOMETRY`, and `LOOSE_ROOT_FRAGMENT`. OPAQUE CRAFT CHECKLIST BEFORE EXPORT: confirm (1) Baked Surface Glow (no floating glow discs over gradients), (2) Clipped Texture Darkening under opaque shadows, (3) no flat opaque shadow slabs over `Lake_*Reflection` layers, (4) legacy files backed up via `backup_gallery_project` and cleaned without `allowLegacyUnsafe`, and (5) all path vertices/strokes/control points geometrically trimmed inside `[0..width, 0..height]`. Resolve all FAILs and warnings before calling `export_clean_svg`.',
    {
      ...OptionalTabIdField,
    },
    async ({ tabId }) =>
      formatToolResult(await executeForTab({ type: 'run_stock_audit' }, tabId))
  );

  studioServer.tool(
    'flatten_for_illustrator',
    'Bake legacy semi-transparent fills/strokes, `stop-opacity < 1` gradient stops, and translucent `<g opacity < 1>` groups into 100% opaque `#RRGGBB` colors against `canvasBgHex`, strip ALL `mix-blend-mode` attributes and SVG filters, and report `remainingRasterTriggers`. Note: for multi-colored scenes, prefer manual per-layer opaque pre-blending against each local backdrop color rather than global single-color flattening.',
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
    'Export the target Vector document as a 100% opaque commercial Adobe Illustrator SVG (`backgroundMode: "solid"` default, exact nested semantic top-level group IDs, pure transforms, per-layer `[0, 0, width, height]` artboard clipping with zero bleed, pruned orphan `<defs>`, and stripped internal `data-vm-*` metadata). HARD-BLOCKED BY DEFAULT: refuses export (`isError: true`) if ANY live transparency (`opacity < 1`, `stop-opacity < 1`, `rgba()`), `mix-blend-mode`, `*_Screen`/`*_Multiply` marker, `<mask>`, or `<filter>` remains, unless `allowLegacyUnsafe: true` is explicitly passed for inspecting/archiving uncleaned legacy files.',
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
        .describe('Optional: bake semi-transparent fills/stops opaque against the artboard background (defaults to false; author scenes 100% opaque instead).'),
      includeHiddenLayers: z.boolean().optional(),
      clipToArtboard: z
        .boolean()
        .optional()
        .describe('Optional: clip overflowing top-level groups per-layer to exact `[0, width] x [0, height]` bounds (defaults strictly to true).'),
      allowLegacyUnsafe: z
        .boolean()
        .optional()
        .describe('Explicit override (default false): set true ONLY when intentionally exporting an uncleaned legacy file that still contains opacity < 1, mix-blend-mode, or filters.'),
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
    'Pure-JS Illustrator Pathfinder boolean operations (`unite`, `subtract`, `intersect`, `exclude`) across 2+ raw SVG paths or existing canvas layers. Returns clean closed SVG `<path>` + `d` + `bbox`, and optionally auto-upserts when `targetLayerId` is passed. `replaceSource` defaults strictly to false (non-destructive). WHEN TO USE: merging overlapping shapes into one clean silhouette, punching window/arch cutouts, or trimming geometry cleanly. For hollow/outline icons or multi-part silhouettes (e.g., teapot/dallah spout + body, mug + handle, merged badges), use `boolean_path(operation: "unite")` from the start to merge connected closed shapes into one clean outline without internal crossing seams. WHEN NOT TO USE: open stroked linework (booleans require closed shapes).',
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
    'Trim or clip overflowing vector geometry strictly inside the document artboard `[0, 0, width, height]` on non-pattern documents (`isPattern !== true`), or on pattern documents when `forceOnPattern: true` is passed. In default `mode: "boolean"`, geometrically intersects overflowing closed filled paths against `[0, 0, width, height]` for pure EPS-10 cleanliness with zero `<clipPath>` stacking-context side effects, deletes shapes lying 100% off-artboard, preserves in-bounds shapes untouched, and falls back to direct leaf `clip-path` only for overflowing open strokes. In `mode: "clipPath"`, applies an exact artboard `<clipPath>` directly on overflowing leaf shapes without creating isolated `<g clip-path>` wrapper groups. Omit `layerId` to clip all overflowing top-level non-backdrop layers in one call. Skips non-destructively on seamless pattern documents (`isPattern: true`) unless `forceOnPattern: true` is explicitly set.',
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
          '"boolean" (default): geometrically intersects overflowing closed filled shapes against the artboard. "clipPath": applies a direct leaf artboard <clipPath> without wrapper groups.'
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

  // 5.3 project_shadow (Always Non-Destructive + 100% Opaque Surface-Blended EPS-10 Standard)
  studioServer.tool(
    'project_shadow',
    'Project a solid flat-base layer/path union silhouette into ONE clean 100% OPAQUE directional cast shadow anchored flush to a flat or sloped baseline, with optional surface clipping via `clipToLayerId` or `clipPolygon` so shadows never spill off tabletops or ledges. STRICT 100% OPAQUE EPS-10 OUTPUT (ZERO OPACITY, ZERO MIX-BLEND-MODE): always pre-blends the shadow tint against `surfaceColor` (ALWAYS pass `surfaceColor: "#RRGGBB"` matching the exact floor/table surface hex!) into a 100% opaque `#RRGGBB` solid or 100% opaque `<linearGradient>` fading cleanly to `surfaceColor` with ZERO `stop-opacity < 1` and ZERO `mix-blend-mode`. Supports opt-in `contactBoost` (defaults to `false`) and auto-hoists `<defs>` on upsert. SEMANTIC GROUPING: pass `parentId` so the shadow lives inside its parent prop group — NEVER leave loose root-level `Shadow_*` layers. WHEN TO USE: solid, flat-base grounded objects whose bottom rests on one plane. WHEN NOT TO USE: multi-legged 3D furniture (draw one unified 100% opaque surface-blended gradient shadow polygon anchored to the feet inside the furniture group instead) or multi-colored water reflections (use `create_water_reflection`).',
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
      opacity: z.number().min(0.02).max(1).optional().describe('Peak shadow strength near the contact base (default 0.28).'),
      blendMode: z
        .enum(['multiply', 'opaque', 'alpha'])
        .optional()
        .describe('Legacy optional compatibility parameter. All outputs are baked in strict 100% opaque EPS-10 mode against `surfaceColor` with ZERO `mix-blend-mode` and ZERO `opacity < 1`.'),
      surfaceColor: z
        .string()
        .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
        .optional()
        .describe('Hex `#RRGGBB` color of the receiving floor/table surface so the 100% opaque shadow gradient fades seamlessly into the surface (auto-sampled from `clipToLayerId` when omitted).'),
      softFalloff: z
        .boolean()
        .optional()
        .describe('When true (default for mode="cast"), emits a directional `userSpaceOnUse` 100% opaque `<linearGradient>` fading cleanly to `surfaceColor` (zero `stop-opacity`, zero `mix-blend-mode`). Set false for crisp solid-color opaque shadow fills.'),
      contactBoost: z
        .boolean()
        .optional()
        .describe('When true (defaults to false), adds a secondary tighter contact-occlusion core along the base anchor. Leave false for one clean single directional gradient shadow path without double-shadow artifacts.'),
      clipToLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional existing Studio layer ID whose united silhouette clips the projected shadow so it stays strictly on that surface (also auto-samples `surfaceColor` when omitted).'),
      clipPolygon: z
        .array(z.object({ x: z.number(), y: z.number() }))
        .min(3)
        .optional()
        .describe('Optional polygon vertices [{x, y}, ...] clipping the projected shadow strictly inside the receiving surface.'),
      preserveTexture: z
        .boolean()
        .optional()
        .describe('Optional (default false): when true alongside `textureLinesLayerId`, extracts intersecting surface seams/textures (<line>/<path>/<polyline>/<polygon>/<rect>), geometrically trims coordinates to shadow bounds, skips full base slabs (>=90% coverage), darkens colors/gradients by `textureDarkenFactor`, and clips them inside a `<clipPath>` matching the shadow path (100% opaque, zero mix-blend-mode).'),
      textureLinesLayerId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional Studio layer ID containing surface texture lines/seams (wood planks, deck slats, concrete joints, tiles) to clone and darken inside the shadow when `preserveTexture: true`.'),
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
        .describe('Optional shadow layer ID to auto-upsert onto the Studio canvas (automatically hoists gradient and clipPath <defs>).'),
      targetName: z.string().min(1).max(80).optional(),
      parentId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Parent prop group ID so the shadow nests cleanly inside the prop `<g>` rather than floating loose at root.'),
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
            blendMode: args.blendMode,
            softFalloff: args.softFalloff,
            contactBoost: args.contactBoost,
            gradientIdPrefix: args.targetLayerId ? `shd_${args.targetLayerId}` : undefined,
            clipPolygon: args.clipPolygon,
            clipInput,
            preserveTexture: args.preserveTexture,
            textureLayerSvg,
            textureReferencedDefsSvg,
            textureDarkenFactor: args.textureDarkenFactor,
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
    'OPTIONAL structural helper (never mandatory, and never intended to restrict creative styling or force flat/sealed cubes): 0ms surface-mounting solver that snaps an existing canvas layer (`layerId`) or new `innerSvg` flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)` with zero floating. Supports optional `tuckPx` (defaults to 4px when `aboveEye: true` so objects tuck realistically behind a shelf lip), wall-plane `skewY(skewDeg)`, unique `<clipPath id="clip-mount-${layerId}">` when `aboveEye: true`, and slope-matched contact shadows (automatically suppressed when `aboveEye: true` so shadows never bleed onto the shelf front face). Auto-upserts when `targetLayerId` or `layerId` is provided (set `applyToCanvas: false` to compute math only). WHEN NOT TO USE: stepped/multi-level shelves or curved organic host objects where direct hand placement is more accurate.',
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
        .describe('Optional multi-material horizontal bands clipped strictly to revolve-body with exact curved elliptical seams under the continuous specular highlight.'),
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

  // 6.8 create_water_reflection (Pure 100% Opaque EPS-10 Continuous Wave-Warped Water Reflection)
  studioServer.tool(
    'create_water_reflection',
    'Pure 100% OPAQUE EPS-10 Zero-Raster continuous wave-warped water reflection generator. Reflects one or more live Studio canvas layers (`sourceLayerId` or `sourceLayerIds`) vertically below `waterlineY`, preserving all original colors, strokes, nested group transforms, and optically flipped referenced `<defs>` gradients (namespaced cleanly with ZERO duplicate element IDs). Converts source primitives into cubic Béziers and applies adaptive continuous sinusoidal S-wave warping. Strictly clamps the `waterline_clip` `<rect>` inside `[0, artboard.width] × [0, artboard.height]` so wave padding NEVER causes EPS-10 artboard bleed. ALWAYS bakes 100% opaque fills, strokes, and gradient stops smoothly toward `fadeColor` (or deep water `#1E3A5F`) based on vertical distance below `waterlineY` — emitting ZERO `opacity < 1`, ZERO `stop-opacity < 1`, and ZERO `mix-blend-mode`. NEVER manually rewrite heavy Bézier markup generated by this tool — leave it intact or re-invoke `create_water_reflection` if parameters need adjustment.',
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
        .describe('Peak reflection strength near waterlineY before fading smoothly downward toward `fadeColor` (default 0.38).'),
      fadeExponent: z
        .number()
        .min(0.8)
        .max(3)
        .optional()
        .describe('Ease-out vertical distance falloff exponent in `opaqueBake: true` mode: `effectiveOpacity = opacity * (1 - t)^fadeExponent` (default 1.65; higher = faster dissolve into deep water).'),
      rippleSlices: z
        .number()
        .int()
        .min(0)
        .max(32)
        .optional()
        .describe('Scales continuous sinusoidal wave cycles (default 14; 0 = mirror-calm glass water with zero wave) and controls flush opacity bands if `opaqueBake: false`.'),
      waveAmplitudePx: z
        .number()
        .min(0)
        .max(60)
        .optional()
        .describe('Max continuous sinusoidal horizontal Bézier wave amplitude in pixels (default 8).'),
      fadeColor: z
        .string()
        .optional()
        .describe('Water-tint #RRGGBB hex color toward which the reflection blends as it descends (recommended: match your deep water hex; defaults to `#1E3A5F` in `opaqueBake: true` mode).'),
      opaqueBake: z
        .boolean()
        .optional()
        .describe('Defaults to `true` for commercial EPS-10 Zero-Raster safety: pre-blends all reflected fills, strokes, and gradient stops into 100% opaque `#RRGGBB` vectors with zero alpha transparency or Illustrator 300 DPI rasterization. Pass `false` for legacy alpha mode.'),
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
        .describe('Optional array of shaded water polygon zones (`opaqueBake: true`): each polygon is mathematically clipped against `y >= waterlineY` and artboard bounds via Sutherland-Hodgman and rendered as a sibling single-level `<clipPath>` darkened reflection pass (no nested clipPaths, no flat opaque slabs).'),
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
    'Capture up to 10 auto-cropped, clearly labeled high-res JPEG inspection shots (full canvas, specific layer close-ups, or exact coordinate rects) rendered offscreen directly from the target tab SVG state (never affected by which tab the user is browsing) and save them flat directly into `inspection-shots/` (`01_<label>.jpg` ... `10_<label>.jpg`), notifying the Studio UI with an "Open Folder" banner. AUTO-CLEANED FLAT WORKFLOW: `clearFolder` defaults to `true` (automatically wipes all previous files and any leftover subdirectories inside `inspection-shots/` before saving the new batch); pass `clearFolder: false` only when intentionally preserving shots across multiple tabs in one session (automatically prefixes filenames as `<TabName>_01_<label>.jpg`). Supports non-destructive per-shot layer isolation (`isolate: true` or `isolateLayerIds: [...]`) with selectable `isolateBackground` (any `#RRGGBB` solid hex color or `"checkerboard"`, defaulting to clean solid light neutral `#F1F5F9`; pass `"#0F172A"` for bright/translucent clouds, ripples, or glints) and `[ISOLATED]` in the shot banner so translucent/subtle/cluttered objects can be inspected cleanly without background clutter. Does NOT modify the SVG document. WORKFLOW REQUIREMENT: (1) After completing the first full pass of an illustration, ALWAYS use the full 10-shot budget (`1 full` + `9 tight layer/rect close-ups` covering curves, seams, shadows, joints, and fine details, using `isolate: true` on 1–3 key translucent/overlapping assets). (2) After applying fixes from Pass 1, run a second verification inspection (up to 10 shots: every repaired region, isolated re-checks as needed, and a `full` shot) instead of assuming fixes worked blindly. Pause after calling this tool and wait for the user to paste the saved screenshots from `inspection-shots/` into chat.',
    {
      ...OptionalTabIdField,
      clearFolder: z
        .boolean()
        .optional()
        .describe(
          'When true (default), wipes all existing files and subdirectories in `inspection-shots/` before saving. Pass false only to preserve shots across tabs (automatically prefixes filenames with the tab name).'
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
              shots: [{ label: tab.name, mode: 'full' }],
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
}
