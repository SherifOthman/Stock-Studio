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
 * Transport-agnostic MCP tool registration.
 * Can be mounted on stdio (Antigravity) or Streamable HTTP (Gemini Web / Vercel) without changes.
 */
export function registerStudioTools(server: McpServer, bridge: StudioWebSocketBridge): void {
  server.tool(
    'set_artboard',
    'Resize or configure the artboard preset, dimensions, and background mode/color.',
    {
      preset: z
        .enum([
          '16:9-4k',
          '9:16-4k',
          '1:1-3k',
          '4:3-4k',
          '4k-uhd',
          '1080p',
          '4k-vertical',
          '1080p-vertical',
        ])
        .optional(),
      width: z.number().int().min(100).max(8000).optional(),
      height: z.number().int().min(100).max(8000).optional(),
      backgroundMode: z.enum(['solid', 'black', 'chroma-green', 'transparent']).optional(),
      backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    },
    async (args) => formatToolResult(await bridge.executeCommand({ type: 'set_artboard', ...args }))
  );

  server.tool(
    'set_document_svg',
    'Replace the entire active Studio SVG document with a complete SVG string.',
    {
      svg: z.string().min(10),
      name: z.string().min(1).max(120).optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'set_document_svg', ...args }))
  );

  server.tool(
    'upsert_layer',
    'Create or update a top-level <g> layer with clean SVG geometry, optional <defs>, and transform.',
    {
      id: z.string().min(1).max(80),
      name: z.string().min(1).max(80).optional(),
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
    'update_layer_transform',
    'Update position (x, y), scale (scaleX, scaleY), rotation, or origin of an existing layer.',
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
    'Replace a fill/stroke color inside a layer with a new #RRGGBB hex color.',
    {
      layerId: z.string().min(1),
      fromColor: z.string().min(3),
      toColor: z.string().min(3),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'recolor_layer', ...args }))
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
    'Delete a layer by its ID.',
    {
      layerId: z.string().min(1),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'delete_layer', ...args }))
  );

  server.tool(
    'search_online_assets',
    'Search open-source vector icons via Iconify (e.g., lucide, tabler, solar, fluent-emoji-flat).',
    {
      query: z.string().min(1).max(80),
      limit: z.number().int().min(1).max(60).optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'search_online_assets', ...args }))
  );

  server.tool(
    'download_online_asset',
    'Download an Iconify SVG icon by prefix and name, optionally inserting it directly onto the canvas.',
    {
      prefix: z.string().min(1),
      name: z.string().min(1),
      source: z.enum(['user', 'ai', 'gallery']).optional(),
      insertIntoCanvas: z.boolean().optional(),
      color: z.string().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'download_online_asset', ...args }))
  );

  server.tool(
    'insert_library_asset',
    'Insert an existing asset from the Studio library onto the canvas.',
    {
      assetId: z.string().min(1),
      x: z.number().optional(),
      y: z.number().optional(),
      scale: z.number().min(0.1).max(5).optional(),
      targetSize: z.number().min(10).max(4000).optional(),
      color: z.string().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'insert_library_asset', ...args }))
  );

  server.tool(
    'inspect_scene',
    'Inspect the live Studio canvas: returns a real PNG image preview (full artboard or zoomed-in region crop), spatial & overlap diagnostics, bounding boxes, layer metadata, and stock audit.',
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
      const { snapshotBase64, ...meta } = data;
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
        text: JSON.stringify(meta, null, 2),
      });

      return { content };
    }
  );

  server.tool(
    'run_stock_audit',
    'Run the commercial stock & EPS-10 compliance audit on the current Studio document.',
    {},
    async () => formatToolResult(await bridge.executeCommand({ type: 'run_stock_audit' }))
  );

  server.tool(
    'export_clean_svg',
    'Export the current Studio document as a clean, Adobe Illustrator-compatible SVG string with pure transforms and solid #RRGGBB colors.',
    {
      backgroundMode: z.enum(['solid', 'black', 'chroma-green', 'transparent']).optional(),
      flattenOpacity: z.boolean().optional(),
      includeHiddenLayers: z.boolean().optional(),
    },
    async (args) =>
      formatToolResult(await bridge.executeCommand({ type: 'export_clean_svg', ...args }))
  );

  // Private Local Kit Tools (workspace/my-kit/)
  server.tool(
    'save_to_kit',
    'Save a reusable SVG element or component into the private local kit (workspace/my-kit/) as .svg + metadata .json.',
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
    'Insert a saved SVG component from workspace/my-kit/ onto the active Studio canvas as a top-level layer.',
    {
      id: z.string().min(1).max(80),
      layerId: z.string().min(1).max(80).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scaleX: z.number().optional(),
      scaleY: z.number().optional(),
    },
    async ({ id, layerId, x, y, scaleX, scaleY }) => {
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
          innerSvg,
          transform,
        })
      );
    }
  );
}
