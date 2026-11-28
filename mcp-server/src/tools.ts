import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StudioWebSocketBridge } from './bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KIT_DIR = path.join(REPO_ROOT, 'workspace', 'my-kit');

/**
 * Official MCP Server Instructions — Illustrator Art-Director Constitution.
 * Explicitly scopes this MCP server to pure static commercial Vector/Illustrator SVG/EPS-10 authoring.
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio in pure Adobe Illustrator Vector Mode (static commercial SVG / EPS-10 illustration). Do NOT treat this as video or animation work — all tools create and refine static, print- and stock-ready vector artwork.

## 1. Commercial Illustrator Quality Standards
- Author 100% original vector geometry using clean SVG primitives and Bézier paths (never copy or rely on third-party icon libraries; you may reuse the user's private components from workspace/my-kit/ via list_kit & insert_from_kit).
- Build rich multi-plane flat vector shading on every hero subject: base form + darker shadow facet + lighter highlight edge + crisp structural/architectural sub-details (aim for >= 25 thoughtful vector elements across the scene).
- Use 100% solid #RRGGBB hex colors (and clean solid-stop gradients if desired).
- STRICT PROHIBITIONS: NO humans or human figures, NO live <text> or <tspan> elements, NO embedded <image> rasters, NO opacity / fill-opacity / stroke-opacity / stop-opacity < 1 (no rgba transparency), NO SVG <filter>, blur, or drop-shadow effects, and NO alpha <mask> hazards.

## 2. Strict Adobe Illustrator Layering Hierarchy
- Organize every independent subject into its own cleanly named top-level semantic parent group (e.g., BG_Sky, BG_Landscape, Hero_Observatory, Props_Trees, Accents_Atmosphere — at least 3 distinct top-level groups).
- Use the optional \`parentId\` parameter on \`upsert_layer\` (or nested \`<g id="..." data-name="...">\` sub-groups) to build logical child sub-layers inside each subject group (e.g., \`Hero_Observatory\` -> \`Observatory_Base\`, \`Observatory_Dome\`, \`Observatory_Highlights\`).
- NEVER dump unrelated subjects into a single flat layer. Every object must remain independently selectable, editable, and cleanly named in Adobe Illustrator.

## 3. Mandatory Multi-Pass Visual Critique Workflow
Before finishing ANY illustration, you MUST complete this iterative review loop:
1. **Clean Start & Incremental Build**: Call \`clear_canvas\` for a new illustration, then construct the composition incrementally layer-by-layer and group-by-group (background -> midground -> hero subjects -> foreground accents).
2. **Full-Canvas Visual Review**: Call \`inspect_scene()\` to visually inspect the rendered PNG and review \`spatialDiagnostics\` (\`overlaps\`, \`occlusions\`, \`outOfBounds\`) and bounding boxes.
3. **Mandatory Zoomed-In Hero Inspection**: Call \`inspect_scene({ region: { layerId: "<HeroGroupId>", padding: 80 } })\` on EVERY hero object to inspect fine geometry, proportions, alignment, shading facets, and seams up close.
4. **Surgical Refinement**: Fix every visual defect, misalignment, clipping edge, or flat silhouette using \`get_layer_svg\`, \`upsert_layer\`, \`align_layers\`, \`update_layer_transform\`, \`recolor_layer\`, \`duplicate_layer\`, \`group_layers\`, and \`reorder_layers\`.
5. **Final Verification & Audit Gate**: Re-run \`inspect_scene()\` after your final edits and call \`run_stock_audit()\`, confirming \`status === "PASS"\` (0 critical blockers and 0 quality/spatial warnings) before concluding.`;

function ensureKitDir(): void {
  fs.mkdirSync(KIT_DIR, { recursive: true });
}

function sanitizeKitId(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'kit_item';
}

function extractInnerSvg(svgMarkup: string): string {
  const trimmed = svgMarkup.trim();
  const match = trimmed.match(/^<svg\b[^>]*>([\s\S]*)<\/svg>$/i);
  return match ? match[1].trim() : trimmed;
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
  // 1. Canvas & Document Setup
  server.tool(
    'clear_canvas',
    'Reset the Studio vector document to a clean blank artboard with a single solid BG_Backdrop layer for starting a new illustration.',
    {
      preset: z.enum(['16:9-4k', '9:16-4k', '1:1-3k', '4:3-4k']).optional(),
      width: z.number().int().min(100).max(8000).optional(),
      height: z.number().int().min(100).max(8000).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      name: z.string().min(1).max(120).optional(),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'clear_canvas', ...args }))
  );

  server.tool(
    'set_artboard',
    'Resize or configure the vector artboard preset, dimensions, and solid/transparent background settings.',
    {
      preset: z.enum(['16:9-4k', '9:16-4k', '1:1-3k', '4:3-4k']).optional(),
      width: z.number().int().min(100).max(8000).optional(),
      height: z.number().int().min(100).max(8000).optional(),
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'set_artboard', ...args }))
  );

  server.tool(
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
  server.tool(
    'upsert_layer',
    'Create or update an Illustrator <g> layer or sub-layer with clean solid SVG geometry, optional <defs>, optional transform, and optional parentId for true nested groups.',
    {
      id: z.string().min(1).max(80),
      name: z.string().min(1).max(80).optional(),
      parentId: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe('Optional existing parent group ID to nest this layer inside (true Illustrator sub-layer).'),
      innerSvg: z.string(),
      defsSvg: z.string().optional(),
      transform: z
        .object({
          x: z.number().optional(),
          y: z.number().optional(),
          scaleX: z.number().optional(),
          scaleY: z.number().optional(),
          rotation: z.number().optional(),
          originX: z.number().optional(),
          originY: z.number().optional(),
        })
        .optional(),
      insertIndex: z.number().int().min(0).optional(),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'upsert_layer', ...args }))
  );

  server.tool(
    'get_layer_svg',
    'Read the exact inner SVG markup, child layer IDs, colors, transform, and live bounding box of a single layer for surgical edits.',
    {
      layerId: z.string().min(1),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'get_layer_svg', ...args }))
  );

  server.tool(
    'update_layer_transform',
    'Update position (x, y), scale (scaleX, scaleY), rotation, or origin of an existing layer or group.',
    {
      layerId: z.string().min(1),
      transform: z.object({
        x: z.number().optional(),
        y: z.number().optional(),
        scaleX: z.number().optional(),
        scaleY: z.number().optional(),
        rotation: z.number().optional(),
        originX: z.number().optional(),
        originY: z.number().optional(),
      }),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'update_layer_transform', ...args }))
  );

  server.tool(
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

  server.tool(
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

  server.tool(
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

  server.tool(
    'ungroup_layer',
    'Ungroup an Illustrator group <g>, promoting its direct child layers to the parent level while preserving transforms.',
    {
      groupId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'ungroup_layer', ...args }))
  );

  server.tool(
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

  server.tool(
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

  server.tool(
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

  server.tool(
    'reorder_layers',
    'Reorder top-level layers in Z-order (bottom to top).',
    {
      orderedLayerIds: z.array(z.string().min(1)).min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'reorder_layers', ...args }))
  );

  server.tool(
    'delete_layer',
    'Delete a layer or group by its ID.',
    {
      layerId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'delete_layer', ...args }))
  );

  // 3. Visual Inspection, Stock Audit & Clean SVG Export
  server.tool(
    'inspect_scene',
    'Visually inspect the live Vector canvas: returns a real PNG image preview (full artboard or zoomed-in region crop via layerId/coords), spatial & overlap diagnostics, bounding boxes, nested layer hierarchy, and commercial stock audit.',
    {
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
    },
    async (args) => {
      const res = await bridge.executeCommand<{
        snapshotBase64?: string;
        [key: string]: unknown;
      }>({ type: 'inspect_scene', ...(args?.region ? { region: args.region } : {}) });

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

      if (typeof snapshotBase64 === 'string' && snapshotBase64.length > 0) {
        const cleanBase64 = snapshotBase64.replace(/^data:image\/\w+;base64,/, '');
        try {
          const snapshotPath = path.join(os.tmpdir(), 'vectormotion-studio-preview.png');
          fs.writeFileSync(snapshotPath, Buffer.from(cleanBase64, 'base64'));
        } catch {
          // Non-fatal on restricted filesystems
        }
        content.push({
          type: 'image',
          data: cleanBase64,
          mimeType: 'image/png',
        });
      }

      content.push({
        type: 'text',
        text: JSON.stringify(cleanMeta, null, 2),
      });

      return { content };
    }
  );

  server.tool(
    'run_stock_audit',
    'Run the commercial stock, EPS-10 compliance, spatial overlap/occlusion, and structural quality audit on the current Vector document.',
    {},
    async () => formatToolResult(await bridge.executeCommand({ type: 'run_stock_audit' }))
  );

  server.tool(
    'export_clean_svg',
    'Export the current Vector document as a clean, Adobe Illustrator-compatible SVG string preserving exact nested group IDs, pure transforms, and solid #RRGGBB colors.',
    {
      backgroundMode: z.enum(['solid', 'transparent']).optional(),
      flattenOpacity: z.boolean().optional(),
      includeHiddenLayers: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'export_clean_svg', ...args }))
  );

  // 4. Private Reusable Local Kit Tools (workspace/my-kit/)
  server.tool(
    'save_to_kit',
    'Save an original reusable SVG component into the private local kit (workspace/my-kit/) as .svg + metadata .json.',
    {
      id: z.string().min(1).max(80),
      name: z.string().min(1).max(120),
      category: z.string().min(1).max(60).optional(),
      tags: z.array(z.string()).optional(),
      svg: z.string().min(5),
    },
    async ({ id, name, category, tags, svg }) => {
      ensureKitDir();
      const safeId = sanitizeKitId(id);
      const svgPath = path.join(KIT_DIR, `${safeId}.svg`);
      const metaPath = path.join(KIT_DIR, `${safeId}.json`);
      const metadata = {
        id: safeId,
        name,
        category: category || 'general',
        tags: tags || [],
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(svgPath, svg.trim() + '\n', 'utf8');
      fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');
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

  server.tool(
    'list_kit',
    'List reusable SVG components saved in the private local kit (workspace/my-kit/).',
    {
      category: z.string().optional(),
    },
    async ({ category }) => {
      ensureKitDir();
      const files = fs.readdirSync(KIT_DIR).filter((f) => f.endsWith('.json'));
      const items = files
        .map((file) => {
          try {
            return JSON.parse(fs.readFileSync(path.join(KIT_DIR, file), 'utf8')) as {
              id: string;
              name: string;
              category?: string;
              tags?: string[];
              updatedAt?: string;
            };
          } catch {
            return null;
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .filter((item) => !category || item.category === category);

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

  server.tool(
    'insert_from_kit',
    'Insert a saved SVG component from workspace/my-kit/ onto the active Studio canvas as a layer (optionally nested inside parentId).',
    {
      id: z.string().min(1).max(80),
      layerId: z.string().min(1).max(80).optional(),
      parentId: z.string().min(1).max(80).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scaleX: z.number().optional(),
      scaleY: z.number().optional(),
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
      const innerSvg = extractInnerSvg(rawSvg);
      let displayName = safeId;
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { name?: string };
          if (meta.name) displayName = meta.name;
        } catch {
          // ignore malformed meta
        }
      }
      const targetLayerId = layerId || `Kit_${safeId}`;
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
          transform,
        })
      );
    }
  );
}
