import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { VideoStudioWebSocketBridge } from './bridge.js';
import { checkVideoBinaries, MAX_GEMINI_VISUAL_ITEMS } from './ffmpegBuilder.js';
import { openVideoOutputFolderInOS } from './outputPaths.js';
import { VideoRenderPipeline } from './renderPipeline.js';
import type { VideoSessionStore, VideoSettings } from './sessionState.js';
import { findVideoStarterById, loadVideoStartersCatalog } from './startersCatalog.js';
import {
  appendVideoCatalogEntry,
  deleteVideoCatalogEntry,
  filterVideoCatalog,
  getVideoCatalogPath,
  loadVideoCatalog,
} from './videoCatalog.js';

/**
 * Concise, video-only MCP instructions so AI video sessions never load SVG vector rules.
 */
export const VIDEO_MCP_INSTRUCTIONS = `You are operating VectorMotion Video Studio MCP Server (\`vectormotion-video\`, Port 4120) — an AI-first programmatic 2D Motion Graphics and 3D Procedural Video production studio for commercial microstock (Adobe Stock, Shutterstock, Pond5, Envato).

## Core Operating Discipline
- **One Video Per Session:** Focus on conceptualizing, auditing, visually inspecting, refining, and exporting ONE high-craft commercial video per session so quality stays broadcast-grade.
- **Check Catalog Before Brainstorming:** Always call \`list_video_catalog\` at the start of brainstorming so you NEVER repeat a concept, niche, or visual composition already produced.
- **100% Procedural & Original:** Author clean, deterministic 2D Canvas or 3D Three.js/GLSL scenes via \`export function createScene(ctx, vmVideo, tracker)\` driven strictly by exact frame index (\`frame.frameIndex\`, \`frame.t\`, \`frame.phase\`, \`frame.threeAct\`). Zero external URLs, zero \`Math.random()\`, zero \`Date.now()\`, zero text/watermarks (\`fillText\`/\`strokeText\`/\`TextGeometry\` forbidden).
- **Use Built-In \`vmVideo\` SDK:** Prefer \`vmVideo.math\`, \`vmVideo.easing\`, \`vmVideo.loop\`, \`vmVideo.color\`, \`vmVideo.canvas2d\`, and \`vmVideo.three\` (\`buildStudioLightingRig\`, \`createMaterialPreset\`, \`cameraRig\`) + \`tracker.track(...)\` for leak-free GPU disposal.

## Bloom vs Background Mode Rules
- **\`studio\` (Default — ~80% of market):** Full luxury studio backdrop with bloom & ACES tone-mapping. Exported as \`MP4 H.264\` (BT.709).
- **\`black\` (\`#000000\`):** Pure black floor for luminous Screen/Add overlays; bloom & additive glow are encouraged while keeping outer 2% border pure black. Exported as \`MP4 H.264\`.
- **\`greenscreen\` (\`#00FF00\`):** Pure chroma key green for opaque foreground overlays. Bloom/glow is **intentionally disabled** so zero halo bleeds onto \`#00FF00\`. Exported as \`MP4 H.264\`.
- **\`transparent\`:** True alpha channel (\`alpha === 0\` background). Bloom & opaque post-passes are **intentionally disabled** so alpha stays 100% clean. Exported as \`MOV ProRes 4444\` (\`yuva444p10le\`).

## Fast Compound Workflow & Gemini Web Chat Max-10 Inspection Protocol
1. **Brainstorm (Catalog-Aware):** Call \`list_video_catalog\` (and optionally \`list_video_starters\`).
2. **Compound Author + Audit (+ Optional Draft):** Call \`create_or_update_scene\` with \`settings\`, \`code\`, \`niche\`, \`tags\`, \`runAudit: true\`, and optionally \`renderDraft: true\` to update settings, hot-reload the scene, run automated checks, and render a draft in **ONE single MCP call**.
3. **Visual Inspection (Strict <=10 Items for Gemini Web Chat):** Call \`request_video_inspection\` to save flat, auto-wiped numbered files into \`<VIDEO_OUTPUT_DIR>\\drafts\\\`:
   - **Default 2-item pack** (fastest, lowest drag-and-drop friction): \`01_draft_preview.mp4\` + \`02_contact_sheet_3x3.jpg\`.
   - **Targeted deep check** (optional): pass \`includeSeamCompare: true\` (side-by-side \`F0 vs F-end\`) and/or crisp 720p \`keyframePercents\` (e.g. \`[0, 50, 99]\`, automatically composited over a checkerboard for \`transparent\` alpha). Total files are strictly hard-capped at **<= 10 items**.
   - **ALWAYS print the exact numbered Windows file paths** (e.g. \`D:\\VectorMotion-Videos\\drafts\\01_draft_preview.mp4\`) so the user can drag-and-drop them straight into chat.
4. **Final Production Export:** Only after user approval, call \`render_final_video\` (\`1080p\`/\`4K\`, \`30/60fps\`, BT.709 H.264 MP4 or 10-bit ProRes 4444 MOV). Final exports are automatically appended to \`video-catalog.json\`.
- **Strict Isolation:** This server controls Video Studio ONLY. It never mutates SVG Studio documents or galleries.`;

const settingsPatchSchema = z.object({
  resolution: z.enum(['1080p', '4k']).optional(),
  fps: z.union([z.literal(30), z.literal(60)]).optional(),
  durationSec: z.number().min(2).max(30).optional(),
  loopMode: z.enum(['seamless', 'oneshot-3act']).optional(),
  introSec: z.number().min(0).max(15).optional(),
  outroSec: z.number().min(0).max(12).optional(),
  backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).optional(),
  format: z.enum(['mp4-h264', 'mov-prores4444']).optional(),
});

export function registerVideoStudioTools(
  server: McpServer,
  sessionStore: VideoSessionStore,
  bridge: VideoStudioWebSocketBridge,
  renderPipeline?: VideoRenderPipeline
): void {
  const pipeline = renderPipeline ?? new VideoRenderPipeline(sessionStore, bridge);

  server.tool(
    'get_video_status',
    'Get current Video Studio session state, active scene metadata, export settings, render job progress, artifacts, audit summary, catalog count, bridge connectivity, output paths, and FFmpeg/FFprobe binary availability.',
    {},
    async () => {
      const snapshot = sessionStore.getSnapshot();
      const health = bridge.getHealth();
      const environment = await checkVideoBinaries();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                bridgeConnected: health.wsConnected,
                tunnelActive: health.tunnelActive,
                tunnelUrl: health.tunnelUrl,
                environment,
                ...snapshot,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'list_video_catalog',
    'Read-only compact list of previously exported commercial videos stored in <VIDEO_OUTPUT_DIR>/video-catalog.json. Call this at the start of brainstorming so you never repeat past concepts.',
    {
      query: z.string().max(120).optional().describe('Optional search text across title, niche, summary, tags, and filename.'),
      engine: z.enum(['3d-webgl', '2d-canvas']).optional(),
      niche: z.string().max(64).optional(),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).optional(),
      limit: z.number().int().min(1).max(100).default(30),
    },
    async ({ query, engine, niche, backgroundMode, limit }) => {
      const all = loadVideoCatalog();
      const entries = filterVideoCatalog(all, { query, engine, niche, backgroundMode, limit });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                totalCount: all.length,
                returnedCount: entries.length,
                catalogPath: getVideoCatalogPath(),
                entries,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'record_video_catalog_entry',
    'Manually add or update a metadata-only entry in <VIDEO_OUTPUT_DIR>/video-catalog.json (final renders also record automatically).',
    {
      id: z.string().min(1).max(80).optional(),
      title: z.string().min(1).max(120),
      engine: z.enum(['3d-webgl', '2d-canvas']),
      niche: z.string().max(64).default(''),
      summary: z.string().max(320).default(''),
      tags: z.array(z.string().max(40)).max(16).default([]),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).default('studio'),
      resolution: z.enum(['1080p', '4k']).default('1080p'),
      fps: z.union([z.literal(30), z.literal(60)]).default(30),
      durationSec: z.number().min(2).max(30).default(10),
      loopMode: z.enum(['seamless', 'oneshot-3act']).default('seamless'),
      exportFilename: z.string().min(1).max(200),
    },
    async (args) => {
      const saved = appendVideoCatalogEntry(args);
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                count: saved.count,
                catalogPath: saved.catalogPath,
                entry: saved.entry,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'delete_video_catalog_entry',
    'Delete a metadata entry from <VIDEO_OUTPUT_DIR>/video-catalog.json by its id (does not delete exported video files on disk).',
    {
      id: z.string().min(1).max(80),
    },
    async ({ id }) => {
      const res = deleteVideoCatalogEntry(id);
      if (res.deleted) {
        bridge.broadcastStateSync();
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: true, ...res }, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    'list_video_starters',
    'List built-in commercial 2D and 3D procedural benchmark starter scenes available to load or reference.',
    {},
    async () => {
      const starters = await loadVideoStartersCatalog();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                count: starters.length,
                starters: starters.map((s) => ({
                  id: s.id,
                  title: s.title,
                  engine: s.engine,
                  description: s.description,
                  recommendedDurationSec: s.recommendedDurationSec,
                  recommendedLoopMode: s.recommendedLoopMode,
                  recommendedBackgroundMode: s.recommendedBackgroundMode,
                  recommendedIntroSec: s.recommendedIntroSec,
                  recommendedOutroSec: s.recommendedOutroSec,
                  tags: s.tags,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'load_video_starter',
    'Load one of the built-in 2D or 3D starter benchmark scenes into Video Studio, apply its recommended timing/background settings, and sync live to the UI.',
    {
      starterId: z.string().min(1).max(64),
    },
    async ({ starterId }) => {
      const starter = await findVideoStarterById(starterId);
      if (!starter) {
        const available = (await loadVideoStartersCatalog()).map((s) => s.id);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Unknown starterId "${starterId}". Available: ${available.join(', ')}`,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const settings = sessionStore.updateSettings({
        durationSec: starter.recommendedDurationSec,
        loopMode: starter.recommendedLoopMode,
        backgroundMode: starter.recommendedBackgroundMode,
        introSec: starter.recommendedIntroSec,
        outroSec: starter.recommendedOutroSec,
      });
      const scene = sessionStore.setScene({
        sceneId: starter.id,
        title: starter.title,
        engine: starter.engine,
        code: starter.code,
        description: starter.description,
        tags: starter.tags,
      });
      bridge.broadcastStateSync();

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                scene: {
                  sceneId: scene.sceneId,
                  title: scene.title,
                  engine: scene.engine,
                  updatedAt: scene.updatedAt,
                  codeBytes: Buffer.byteLength(scene.code, 'utf8'),
                },
                settings,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  const compoundSceneSchema = {
    sceneId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(120),
    engine: z.enum(['3d-webgl', '2d-canvas']),
    code: z.string().min(10).max(250_000),
    description: z.string().max(300).optional(),
    niche: z.string().max(64).optional().describe('Commercial stock niche (e.g., finance, ai-tech, luxury-abstract, medical).'),
    tags: z.array(z.string().max(40)).max(16).optional().describe('Short searchable metadata tags for the video catalog.'),
    settings: settingsPatchSchema
      .optional()
      .describe('Optional Video Studio export/timing settings to apply in the same single tool call.'),
    runAudit: z
      .boolean()
      .optional()
      .describe('When true, runs audit_video_scene immediately after updating the scene.'),
    includePixelProbe: z
      .boolean()
      .optional()
      .describe('When runAudit is true, whether to run headless 320x180 pixel checks (default true).'),
    renderDraft: z
      .boolean()
      .optional()
      .describe('When true, also renders the inspection package (01_draft_preview.mp4 + 02_contact_sheet_3x3.jpg + optional keyframes) in the same call.'),
    captureKeyframeStrip: z
      .boolean()
      .optional()
      .describe('Shorthand to also generate the 3x3 contact sheet & optional keyframes when renderDraft is true (default true).'),
    keyframePercents: z
      .array(z.number().min(0).max(100))
      .max(8)
      .optional()
      .describe('Optional 720p keyframe percentages (0-100) to capture alongside the draft (strictly capped <=10 total items).'),
    includeSeamCompare: z
      .boolean()
      .optional()
      .describe('When renderDraft is true on a seamless loop, also save a side-by-side F0 vs F-end seam comparison JPG.'),
    openDraftsFolder: z
      .boolean()
      .optional()
      .describe('When renderDraft is true, open/focus the drafts/ folder in Explorer/Finder (default true).'),
  };

  const handleCompoundSetScene = async (args: {
    sceneId?: string;
    title: string;
    engine: '3d-webgl' | '2d-canvas';
    code: string;
    description?: string;
    niche?: string;
    tags?: string[];
    settings?: Partial<VideoSettings>;
    runAudit?: boolean;
    includePixelProbe?: boolean;
    renderDraft?: boolean;
    captureKeyframeStrip?: boolean;
    keyframePercents?: number[];
    includeSeamCompare?: boolean;
    openDraftsFolder?: boolean;
  }) => {
    const updatedSettings = args.settings
      ? sessionStore.updateSettings(args.settings)
      : sessionStore.getSnapshot().settings;

    const scene = sessionStore.setScene({
      sceneId: args.sceneId,
      title: args.title,
      engine: args.engine,
      code: args.code,
      description: args.description,
      niche: args.niche,
      tags: args.tags,
    });
    bridge.broadcastStateSync();

    let auditResult: Awaited<ReturnType<VideoRenderPipeline['runSceneAudit']>> | undefined;
    if (args.runAudit) {
      auditResult = await pipeline.runSceneAudit({
        includePixelProbe: args.includePixelProbe !== false,
      });
    }

    let inspectionResult:
      | Awaited<ReturnType<VideoRenderPipeline['captureInspectionPackage']>>
      | undefined;
    if (args.renderDraft) {
      inspectionResult = await pipeline.captureInspectionPackage({
        includeDraftVideo: true,
        includeContactSheet: args.captureKeyframeStrip !== false,
        includeSeamCompare: args.includeSeamCompare,
        keyframePercents: args.keyframePercents,
        clearFolder: true,
        openDraftsFolder: args.openDraftsFolder,
      });
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              ok: true,
              scene: {
                sceneId: scene.sceneId,
                title: scene.title,
                engine: scene.engine,
                niche: scene.niche,
                tags: scene.tags,
                updatedAt: scene.updatedAt,
                codeBytes: Buffer.byteLength(scene.code, 'utf8'),
              },
              settings: updatedSettings,
              ...(auditResult ? { audit: auditResult } : {}),
              ...(inspectionResult ? { inspection: inspectionResult } : {}),
            },
            null,
            2
          ),
        },
      ],
    };
  };

  server.tool(
    'create_or_update_scene',
    'PREFERRED COMPOUND TOOL: Author/update the 2D or 3D scene, optionally apply export/timing settings, run audit_video_scene, and capture a flat-wiped draft/inspection package in ONE single MCP call.',
    compoundSceneSchema,
    handleCompoundSetScene
  );

  server.tool(
    'set_video_scene',
    'Alias of create_or_update_scene: author or update the active deterministic 2D Canvas or 3D WebGL scene module and hot-reload it live in Video Studio.',
    compoundSceneSchema,
    handleCompoundSetScene
  );

  // Backwards-compatible alias preserved for Milestone 1 clients/tests
  server.tool(
    'set_video_scene_draft',
    'Alias of create_or_update_scene: load or update the active deterministic 2D Canvas or 3D WebGL scene module in the current Video Studio session.',
    compoundSceneSchema,
    handleCompoundSetScene
  );

  server.tool(
    'update_video_settings',
    'Update Video Studio output settings (resolution, fps, durationSec, loopMode, introSec, outroSec, backgroundMode, format) and sync live to the Video Studio UI.',
    {
      resolution: z.enum(['1080p', '4k']).optional(),
      fps: z.union([z.literal(30), z.literal(60)]).optional(),
      durationSec: z.number().min(2).max(30).optional(),
      loopMode: z.enum(['seamless', 'oneshot-3act']).optional(),
      introSec: z.number().min(0).max(15).optional(),
      outroSec: z.number().min(0).max(12).optional(),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).optional(),
      format: z.enum(['mp4-h264', 'mov-prores4444']).optional(),
    },
    async (args) => {
      const updated = sessionStore.updateSettings(args);
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: true, settings: updated }, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    'audit_video_scene',
    'Run the automated commercial Video Audit Engine (Pillar 1 scene/zero-text/determinism hygiene, Pillar 2 seamless loop MAE seam check, Pillar 3 alpha===0 / #00FF00 chroma / exposure purity).',
    {
      includePixelProbe: z
        .boolean()
        .default(true)
        .describe('When true, captures 320x180 headless frames to verify loop seam MAE and alpha/chroma purity.'),
    },
    async ({ includePixelProbe }) => {
      const result = await pipeline.runSceneAudit({ includePixelProbe });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    'request_video_inspection',
    `Video-native visual inspection pack (hard-capped <= ${MAX_GEMINI_VISUAL_ITEMS} items for Gemini Web Chat drag-and-drop). Wipes stale files in <VIDEO_OUTPUT_DIR>/drafts/ by default, saves numbered flat files (default 2-item pack: 01_draft_preview.mp4 + 02_contact_sheet_3x3.jpg, plus optional F0-vs-Fend seam compare and crisp 720p keyframes with checkerboard alpha), opens/focuses drafts/ in Explorer, and returns exact file paths.`,
    {
      purpose: z
        .string()
        .max(200)
        .optional()
        .describe('Short reason for this inspection pass (e.g., "Check loop seam and lighting contrast").'),
      includeDraftVideo: z.boolean().default(true).describe('Include 01_draft_preview.mp4 (640x360 @ 15fps).'),
      includeContactSheet: z.boolean().default(true).describe('Include 02_contact_sheet_3x3.jpg (3x3 timestamped grid).'),
      includeSeamCompare: z
        .boolean()
        .default(false)
        .describe('When loopMode is seamless, also include side-by-side F0 vs F-end seam comparison JPG.'),
      keyframePercents: z
        .array(z.number().min(0).max(100))
        .max(10)
        .optional()
        .describe('Optional timeline percentages (0-100) for crisp 720p keyframe stills (checkerboard behind transparent alpha).'),
      keyframeFrames: z
        .array(z.number().int().min(0))
        .max(10)
        .optional()
        .describe('Optional exact frame indices for crisp 720p keyframe stills.'),
      clearFolder: z
        .boolean()
        .default(true)
        .describe('Wipe previous draft/inspection files in drafts/ first so the folder stays clean and flat.'),
      openDraftsFolder: z
        .boolean()
        .default(true)
        .describe('Automatically open or bring to foreground the drafts/ folder in Explorer/Finder.'),
    },
    async (args) => {
      const result = await pipeline.captureInspectionPackage(args);
      return {
        isError: !result.ok,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    'render_video_draft',
    'Render a fast 640x360 @ 15fps Draft Preview MP4 (01_draft_preview.mp4) + timestamped 3x3 Contact Sheet JPG (02_contact_sheet_3x3.jpg) into the auto-cleaned drafts/ folder for inspection before 1080p/4K export.',
    {},
    async () => {
      const result = await pipeline.renderDraft();
      return {
        isError: !result.ok && !result.cancelled,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  const handleRenderFinal = async () => {
    const result = await pipeline.renderFinal();
    return {
      isError: !result.ok && !result.cancelled,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  };

  server.tool(
    'render_final_video',
    'Render the full production master (1080p/4K, 30/60fps, BT.709 H.264 MP4 or 10-bit ProRes 4444 alpha MOV) into exports/, verify via FFprobe, and automatically append metadata to video-catalog.json.',
    {},
    handleRenderFinal
  );

  // Backwards-compatible alias
  server.tool(
    'render_video_final',
    'Alias of render_final_video: render the full production master into exports/, run FFprobe verification, and auto-record to video-catalog.json.',
    {},
    handleRenderFinal
  );

  server.tool(
    'cancel_video_render',
    'Immediately cancel any active Draft or Final video render and terminate FFmpeg + headless Chromium cleanly with zero orphan processes.',
    {},
    async () => {
      const result = await pipeline.cancelActiveRender();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: true, ...result }, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    'open_video_output_folder',
    'Open the configured Video Studio output folder (root, drafts, or exports) in the local OS file manager.',
    {
      bucket: z.enum(['root', 'drafts', 'exports']).default('root'),
    },
    async ({ bucket }) => {
      const result = await openVideoOutputFolderInOS(bucket);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: result.opened, ...result }, null, 2),
          },
        ],
      };
    }
  );
}
