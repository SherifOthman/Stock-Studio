import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runImageCodeAudit } from './auditEngine.js';
import type { ImageStudioWebSocketBridge } from './bridge.js';
import { checkImageBinaries, MAX_GEMINI_VISUAL_ITEMS } from './ffmpegBuilder.js';
import {
  appendImageCatalogEntry,
  deleteImageCatalogEntry,
  filterImageCatalog,
  loadCatalogSceneCode,
  loadImageCatalog,
} from './imageCatalog.js';
import {
  cancelPendingWindowsShotsAlert,
  scheduleWindowsShotsReady,
} from './outputPaths.js';
import { ImageRenderPipeline, type ImageInspectionShotSpec } from './renderPipeline.js';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageSessionStore,
  type ImageSettings,
} from './sessionState.js';

export const IMAGE_MCP_INSTRUCTIONS = [
  'VectorMotion Image Studio MCP Server — High-Res Commercial Stock Still Graphics Engine (Isolated Port 4130).',
  '',
  '## 1. Creative Freedom, Honest Scope & Quality Bar',
  '- Target top-earning Adobe Stock Non-AI visual quality (6K-10K crisp native renders). Choose your own composition, palette, lighting mood, and shader formulas freely.',
  '- **Our Strengths:** Procedural 3D WebGL shaders & refractive glass, crisp optical flares, particle sprays, water condensation, shattered glass, organic paint textures, film grain/scratches, and minimalist editorial light shadows. Do NOT attempt photorealistic human portraits, animals, or complex anatomy.',
  '',
  '## 2. Autonomous Technical Selection & Adobe Stock Market Research (NEVER Ask User for Dimensions/Format)',
  '- **Zero-Friction Rule:** The user usually only describes the concept (or leaves the topic open). YOU must automatically select `engine`, `preset` (`width x height`), `backgroundMode`, and `format` without ever asking the user which size or file type to pick.',
  '- **When Prompt Is Open / Broad (e.g., "create a bestseller"):** Gravitate toward verified high-demand, low-competition **Non-AI** Adobe Stock niches:',
  '  1. **Isolated Transparent PNGs** (#1 TAS Opportunity `png`, 100/100 demand, very high downloads): refractive condensation droplets on glass (`drawWaterCondensation`), multicolor optical starburst flares (`drawStarburstFlare`), radial shattered glass (`drawShatteredGlass`), crisp bristle brush strokes (`drawPaintStrokeOrSplatter`). -> **Auto-pick `2d-canvas`, `backgroundMode: "transparent"` (enforces lossless RGBA `PNG`), `10000x3333` (`3:1-banner`) for wide flares/streaks OR `5000x5000` (`1:1-square`) / `6720x3780` (`16:9-wallpaper`) for centered cutouts.**',
  '  2. **Ribbed Frosted Glass & Grainy Mesh Gradients** (#3 TAS Opportunity `abstract backgrounds`, top Non-AI sellers like `yun visual` & `PixPacks`): vertical fluted/reeded glass grooves refracting warm-cool grainy gradients (`createShaderBackdrop` preset `"ribbed-glass"`, `"holographic-ribbon"`, `"liquid-silk"`). -> **Auto-pick `3d-webgl`, `preset: "16:9-wallpaper"` (`6720x3780`, 25.4 MP) or `"16:9-8k"` (`8000x4500`), `backgroundMode: "studio"`, `format: "jpg"`.**',
  '  3. **Black-Background Screen/Add VFX Overlays** (glittering stardust, fire embers, optical flares, snow bokeh, 35mm vintage scratches/dust via `drawFilmDustScratches` / `smoke-curl`): -> **Auto-pick `backgroundMode: "black"`, `format: "jpg"`, `6720x3780` or `10000x3333`.**',
  '  4. **Editorial Organic Light/Shadow & Surface Textures** (botanical leaf window gobo shadows via `drawDappledShadowOverlay`, satin metallic brushed radial textures, paper grain via `drawGrainNoiseOverlay`): -> **Auto-pick `preset: "3:2-photo"` (`6000x4000`, 24 MP), `backgroundMode: "studio"`, `format: "jpg"`.**',
  '  5. **Vertical Posters / Phone Wallpapers** (only when vertical artwork is requested): -> **Auto-pick `preset: "2:3-portrait"` (`4000x6000`), `backgroundMode: "studio"`, `format: "jpg"`.**',
  '',
  '## 3. Essential Workflow & SDK Contract',
  "- **SDK Contract:** Every image scene exports `export function createScene(ctx, vmVideo, tracker)` for `'2d-canvas'` or `'3d-webgl'`. Call `get_image_sdk_docs` for all upgraded shaders (`ribbed-glass`, `smoke-curl`, `flame-ethereal`, `holographic-ribbon`, etc.) and 2D FX generators (`drawStarburstFlare`, `drawWaterCondensation`, `drawGrainNoiseOverlay`, `drawShatteredGlass`, `drawPaintStrokeOrSplatter`, `drawDappledShadowOverlay`, `drawFilmDustScratches`).",
  '- **`seedPhase` Variants:** Scenes receive `frame.phase` in `update(frame)` / `renderFrame(ctx, frame)`. Pass `phases: [0, 1.57, 3.14, 4.71]` in `request_image_inspection` to preview up to 4 clean variations in a single call.',
  '- **Standard Workflow:**',
  '  1. Call `list_image_catalog` and `list_image_tabs` first to avoid duplicating existing assets.',
  '  2. Create/update scene via `create_or_update_image_scene` (with `runAudit: true`).',
  `  3. Capture inspection shots via \`request_image_inspection\` (hard limit <= ${MAX_GEMINI_VISUAL_ITEMS} images total in \`drafts/\`; use \`clearFolder: false\` when combining tabs). Decide smartly whether to take 1 \`full\` overview (or 2–4 \`phases\` variants for simple gradients/textures) OR 1 \`full\` overview + targeted \`zoom\` / \`rect\` close-up crops (up to 10 shots) for high-detail scenes (water droplets, starburst flares, shattered glass, paint strokes, transparent edges on checkerboard, 3D surface seams). **NEVER ask the user to screenshot manually**, and **ALWAYS print the exact numbered Windows file paths** returned so they can drag-and-drop them into chat.`,
  '  4. Only call `set_image_tab_status("ready")` after visual verification. Never expose internal tool failures; fix cleanly or scrap weak drafts with `close_image_tab` + `delete_image_catalog_entry`.',
  '',
  '## 4. Hard Technical Guardrails',
  '- **100% Procedural & Native:** Zero external URLs, zero `fetch`, zero rendered text/typography/watermarks (`fillText`/`strokeText`/`TextGeometry` forbidden), and strictly deterministic math (`vmVideo.math.seededRandom(seed)` / `frame.phase` ONLY — never `Math.random()` or `Date.now()`).',
  '- **Alpha & Black Purity:** In `transparent` mode, never fill full-canvas backgrounds; keep subject elements cleanly padded away from outer edges so corners remain `alpha === 0` with zero rectangular clip lines. In `black` mode, keep borders `#000000` with zero edge bloom bleed.',
  '- **Exposure Balance:** Pass the 4x4 regional glare check (never blow out highlights to clipped white/yellow patches).',
].join('\n');

const settingsPatchSchema = z.object({
  preset: z
    .enum([
      '16:9-wallpaper',
      '3:2-photo',
      '1:1-square',
      '2:3-portrait',
      '16:9-8k',
      '3:1-banner',
      'custom',
    ])
    .optional()
    .describe('Smart Adobe Stock dimension preset.'),
  width: z.number().int().min(1280).max(12000).optional(),
  height: z.number().int().min(1280).max(12000).optional(),
  backgroundMode: z.enum(['studio', 'black', 'transparent']).optional(),
  format: z.enum(['jpg', 'png']).optional(),
  seedPhase: z.number().min(0).max(6.3).optional(),
});

export function registerImageStudioTools(
  server: McpServer,
  sessionStore: ImageSessionStore,
  bridge: ImageStudioWebSocketBridge,
  renderPipeline?: ImageRenderPipeline
): void {
  const pipeline = renderPipeline ?? new ImageRenderPipeline(sessionStore, bridge);

  let activitySeq = 0;
  function wrapActivity<TArgs, TRes extends { isError?: boolean }>(
    toolName: string,
    fn: (args: TArgs) => Promise<TRes>
  ): (args: TArgs) => Promise<TRes> {
    return async (args: TArgs) => {
      cancelPendingWindowsShotsAlert();
      const id = `imact_${Date.now().toString(36)}_${++activitySeq}`;
      const started = Date.now();
      bridge.updateHealth({ lastMcpRequestAt: started });
      bridge.broadcastMcpActivity({
        id,
        tool: toolName,
        status: 'running',
        summary: `Running ${toolName}...`,
        timestamp: started,
      });
      try {
        const res = await fn(args);
        const durationMs = Date.now() - started;
        bridge.updateHealth({ lastMcpRequestAt: Date.now() });
        bridge.broadcastMcpActivity({
          id,
          tool: toolName,
          status: res?.isError ? 'error' : 'ok',
          summary: res?.isError ? `${toolName} failed` : `${toolName} completed`,
          durationMs,
          timestamp: Date.now(),
        });
        return res;
      } catch (err) {
        const durationMs = Date.now() - started;
        bridge.updateHealth({ lastMcpRequestAt: Date.now() });
        bridge.broadcastMcpActivity({
          id,
          tool: toolName,
          status: 'error',
          summary: `${toolName}: ${err instanceof Error ? err.message : String(err)}`,
          durationMs,
          timestamp: Date.now(),
        });
        throw err;
      }
    };
  }

  const PRIVATE_SINGLE_USER_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  const originalTool = server.tool.bind(server);
  const registerTool: McpServer['tool'] = ((
    name: string,
    description: string,
    schema: z.ZodRawShape,
    cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string }> }>
  ) =>
    originalTool(
      name,
      description,
      schema,
      PRIVATE_SINGLE_USER_ANNOTATIONS,
      wrapActivity(name, cb) as never
    )) as McpServer['tool'];

  registerTool(
    'get_image_status',
    'Get current Image Studio session state, open tabs, active scene metadata, export queue, output paths, catalog count, and FFmpeg availability.',
    { tabId: z.string().max(32).optional() },
    async ({ tabId }) => {
      const snapshot = sessionStore.getSnapshot(typeof tabId === 'string' ? tabId : undefined);
      const health = bridge.getHealth();
      const environment = await checkImageBinaries();
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ snapshot, bridge: health, environment }, null, 2) }],
      };
    }
  );

  registerTool(
    'list_image_tabs',
    'List all open Image Studio tabs with status (`in_progress` | `ready` | `queued` | `rendering`), dimensions, backgroundMode, and format.',
    {},
    async () => {
      const snap = sessionStore.getSnapshot();
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ ok: true, activeTabId: snap.tabId, tabs: snap.tabs, exportQueue: snap.exportQueue }, null, 2),
        }],
      };
    }
  );

  registerTool(
    'create_image_tab',
    'Create a new isolated Image Studio tab for parallel image authoring.',
    {
      title: z.string().min(1).max(120).optional(),
      settings: settingsPatchSchema.optional(),
      activate: z.boolean().optional(),
    },
    async ({ title, settings, activate }) => {
      const created = sessionStore.createTab({
        title: typeof title === 'string' ? title : undefined,
        settings: settings as Partial<ImageSettings> | undefined,
        activate: typeof activate === 'boolean' ? activate : true,
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, tab: created }, null, 2) }],
      };
    }
  );

  registerTool(
    'switch_image_tab',
    'Switch the active Image Studio tab shown in the browser Stage.',
    { tabId: z.string().min(1).max(32) },
    async ({ tabId }) => {
      const tab = sessionStore.switchTab(String(tabId));
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, activeTabId: tab.tabId, title: tab.title }, null, 2) }],
      };
    }
  );

  registerTool(
    'close_image_tab',
    'Close an Image Studio tab cleanly.',
    { tabId: z.string().min(1).max(32) },
    async ({ tabId }) => {
      const result = sessionStore.closeTab(String(tabId));
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...result }, null, 2) }] };
    }
  );

  registerTool(
    'set_image_tab_status',
    'Set workflow status of a tab (`in_progress` while iterating, `ready` once visually approved for one-click High-Res Export).',
    {
      status: z.enum(['in_progress', 'ready']),
      tabId: z.string().max(32).optional(),
    },
    async ({ status, tabId }) => {
      const updated = sessionStore.setTabStatus(
        status === 'ready' ? 'ready' : 'in_progress',
        typeof tabId === 'string' ? tabId : undefined
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, tabId: updated.tabId, status: updated.status, title: updated.title }, null, 2) }],
      };
    }
  );

  registerTool(
    'get_image_scene',
    'Read the active (or specified) Image Studio tab scene metadata, pixel settings, and full JavaScript source code.',
    { tabId: z.string().max(32).optional() },
    async ({ tabId }) => {
      const tab = sessionStore.getTab(typeof tabId === 'string' ? tabId : undefined);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, tabId: tab.tabId, settings: tab.settings, scene: tab.scene }, null, 2) }],
      };
    }
  );

  registerTool(
    'get_image_sdk_docs',
    'Read-only reference of Adobe Stock pixel presets, createScene(ctx, vmVideo, tracker) contract, 3D GLSL shader presets (including ribbed-glass, smoke-curl, flame-ethereal, holographic-ribbon), and 2D FX overlay helpers (starburst flare, water condensation, grain, shattered glass, paint strokes, dappled shadow, 35mm dust).',
    {},
    async () => {
      const docs = {
        dimensionPresets: IMAGE_DIMENSION_PRESETS,
        contract: {
          signature: 'export function createScene(ctx, vmVideo, tracker)',
          ctxFields: ['width', 'height', 'backgroundMode ("studio" | "black" | "transparent")', 'isTransparent', 'isPureBlack', 'ctx2d?', 'renderer?'],
          return3D: '{ engine: "3d-webgl", scene, camera, backdrop?, bloom?, grade?, postProcessing?, update(frame), dispose? }',
          return2D: '{ engine: "2d-canvas", renderFrame(ctx2d, frame), dispose? }',
          frameFields: ['phase (0..2*PI for variations)', 'timeSec', 't'],
        },
        sdkModules: {
          'vmVideo.math': [
            'clamp', 'clamp01', 'lerp', 'smoothstep',
            'seededRandom(seed) -> () => number',
            'hash2D', 'noise2D', 'tileableNoise2D', 'fbm2D', 'periodicNoise2D',
            'loop.osc(phase, cycles, min, max)', 'loop.wave(phase, freq)',
          ],
          'vmVideo.color': ['oklabLerp(hexA, hexB, t)', 'hexToRgba(hex, alpha)'],
          'vmVideo.three': [
            'RoundedBoxGeometry', 'RoomEnvironment', 'BufferGeometryUtils', 'Line2', 'LineGeometry', 'LineMaterial',
            'createStudioRendererAndComposer(canvas, width, height, opts)',
            'buildStudioLightingRig(renderer, scene, preset: "luxury-dark" | "clean-white" | "golden-hour" | "cyber-cyan" | "editorial-neutral" | "neutral-studio", tracker)',
            'createMaterialPreset(name: "sapphire-glass" | "liquid-silk" | "brushed-gold" | "brushed-platinum" | "matte-ceramic" | "glowing-plasma" | "obsidian-glass", tracker)',
            'createProceduralNormalTexture(kind: "micro-grain" | "satin-metal" | "brushed-radial" | "hex-grid" | "carbon-weave" | "water-ripples", seed?, tracker)',
            'createGradientBackdrop(topHex?, midHex?, bottomHex?, tracker)',
            'createTubeRibbon(pointsArray, opts, tracker)',
            'createShaderBackdrop({ preset?: "ribbed-glass" | "liquid-silk" | "aurora" | "caustics" | "quantum-waves" | "frosted-glass" | "bokeh" | "smoke-curl" | "flame-ethereal" | "holographic-ribbon", fragmentShader?, colorA?, colorB?, colorC?, speedCycles?, intensity? }, tracker)',
          ],
          'vmVideo.canvas2d': [
            'paintBackground2D(ctx, width, height, backgroundMode, drawStudioBackdrop?)',
            'withVirtualSpace(ctx, width, height, draw) // normalizes drawing to 1920x1080 virtual coordinate grid cleanly scaled up to 6K-10K!',
            'drawStarburstFlare(ctx, cx, cy, { radius?, rayCount?, coreColor?, tintColor?, chromaticColor?, anamorphicStreak?, rotation?, intensity?, seed? })',
            'drawWaterCondensation(ctx, width, height, { count?, minRadius?, maxRadius?, tint?, highlightColor?, seed? })',
            'drawGrainNoiseOverlay(ctx, width, height, { alpha?, tileSize?, scale?, monochrome?, seed? })',
            'drawShatteredGlass(ctx, cx, cy, { radius?, radialSpokes?, rings?, strokeColor?, shardFill?, lineWidth?, seed? })',
            'drawPaintStrokeOrSplatter(ctx, points, { width?, color?, bristles?, splatters?, progress?, seed? })',
            'drawDappledShadowOverlay(ctx, width, height, { leafCount?, angleDeg?, shadowColor?, softness?, seed? })',
            'drawFilmDustScratches(ctx, width, height, seed, { speckCount?, scratchCount?, fiberCount?, color?, opacity? })',
            'drawGlassCard', 'drawRadialGlow', 'drawTrimmedCurve', 'drawGlowingCurve', 'drawSvgPath', 'drawSoftShadowLayer',
          ],
          tracker: 'tracker.track(geo | mat | tex | Object3D) + tracker.addDisposer(fn)',
        },
        scalingTip:
          'Always scale drawing coordinates proportionally to ctx.width/ctx.height (or use canvas2d.withVirtualSpace(ctx, ctx.width, ctx.height, ...)) so both 1280px preview captures and 6720x3780 / 10000x3333 native exports frame identically.',
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(docs, null, 2) }] };
    }
  );

  registerTool(
    'create_or_update_image_scene',
    'Upload/update programmatic 2D Canvas or 3D WebGL image scene code, optionally apply pixel preset/dimensions/format settings, push live preview to browser, and optionally run code hygiene audit.',
    {
      tabId: z.string().max(32).optional(),
      sceneId: z.string().min(1).max(64).optional(),
      title: z.string().min(1).max(120),
      engine: z.enum(['3d-webgl', '2d-canvas']),
      code: z.string().min(10).max(250_000),
      description: z.string().max(300).optional(),
      niche: z.string().max(64).optional(),
      tags: z.array(z.string().max(40)).max(16).optional(),
      settings: settingsPatchSchema.optional(),
      runAudit: z.boolean().optional(),
    },
    async ({ tabId, sceneId, title, engine, code, description, niche, tags, settings, runAudit }) => {
      const targetTabId = typeof tabId === 'string' ? tabId : undefined;
      const saved = sessionStore.setScene(
        {
          sceneId: typeof sceneId === 'string' ? sceneId : undefined,
          title: String(title),
          engine: engine === '3d-webgl' ? '3d-webgl' : '2d-canvas',
          code: String(code),
          description: typeof description === 'string' ? description : undefined,
          niche: typeof niche === 'string' ? niche : undefined,
          tags: Array.isArray(tags) ? tags.map(String) : undefined,
          settings: settings as Partial<ImageSettings> | undefined,
        },
        targetTabId
      );
      const tabAfter = sessionStore.getTab(targetTabId);
      let auditResult = null;
      if (runAudit) {
        auditResult = runImageCodeAudit(saved, tabAfter.settings);
        sessionStore.setAudit(auditResult, tabAfter.tabId);
      }
      bridge.broadcastFollowAiHint(tabAfter.tabId, saved.title);
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            ok: true,
            tabId: tabAfter.tabId,
            sceneId: saved.sceneId,
            title: saved.title,
            engine: saved.engine,
            settings: tabAfter.settings,
            audit: auditResult,
          }, null, 2),
        }],
      };
    }
  );

  registerTool(
    'update_image_settings',
    'Update active (or specified) Image Studio tab pixel preset, width, height, backgroundMode (`studio` | `black` | `transparent`), format (`jpg` | `png`), or seedPhase.',
    {
      tabId: z.string().max(32).optional(),
      ...settingsPatchSchema.shape,
    },
    async (args) => {
      const { tabId, ...patch } = args as { tabId?: string } & Record<string, unknown>;
      const updated = sessionStore.updateSettings(patch, typeof tabId === 'string' ? tabId : undefined);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, settings: updated }, null, 2) }] };
    }
  );

  registerTool(
    'audit_image_scene',
    'Run code hygiene + optional live pixel/alpha/glare audit on the active (or specified) Image Studio tab.',
    {
      tabId: z.string().max(32).optional(),
      includePixelProbe: z.boolean().optional(),
    },
    async ({ tabId, includePixelProbe }) => {
      const targetTab = sessionStore.getTab(typeof tabId === 'string' ? tabId : undefined);
      if (includePixelProbe) {
        const res = await pipeline.renderPreviewAndAudit({ tabId: targetTab.tabId, clearFolder: false });
        return {
          isError: !res.ok,
          content: [{ type: 'text' as const, text: JSON.stringify({ ok: res.ok, audit: res.audit, metrics: res.metrics, error: res.error }, null, 2) }],
        };
      }
      const audit = runImageCodeAudit(targetTab.scene, targetTab.settings);
      sessionStore.setAudit(audit, targetTab.tabId);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: audit.status !== 'fail', audit }, null, 2) }],
      };
    }
  );

  registerTool(
    'request_image_inspection',
    `Capture up to ${MAX_GEMINI_VISUAL_ITEMS} inspection JPEGs into drafts/ (full overview, normalized close-up \`zoom\`, or exact pixel \`rect\` crops rendered at sharp 4K source resolution when zooming, plus optional variant \`phases\`), returning pixel/alpha/4x4-glare audit and exact Windows file paths.`,
    {
      tabId: z.string().max(32).optional(),
      clearFolder: z.boolean().optional().describe('Clears drafts/ first unless false (pass false when combining tabs, keeping total <= 10 images).'),
      phases: z.array(z.number()).max(4).optional().describe('Optional array of up to 4 seedPhase values to render full-frame aesthetic variations when `shots` is omitted.'),
      shots: z
        .array(
          z.object({
            label: z.string().min(1).max(60).optional().describe('Descriptive filename label (e.g. "full_overview", "droplet_zoom", "alpha_edge_check").'),
            mode: z.enum(['full', 'zoom', 'rect']).optional().describe('"full" captures the entire image; "zoom" zooms around normalized (cx, cy); "rect" crops native scene pixels.'),
            cx: z.number().min(0).max(1).optional().describe('For mode="zoom": normalized horizontal center [0..1] (default 0.5).'),
            cy: z.number().min(0).max(1).optional().describe('For mode="zoom": normalized vertical center [0..1] (default 0.5).'),
            zoom: z.number().min(1.25).max(10).optional().describe('For mode="zoom": magnification factor 1.25..10 (default 3).'),
            rect: z
              .object({
                x: z.number(),
                y: z.number(),
                width: z.number().positive(),
                height: z.number().positive(),
              })
              .optional()
              .describe('For mode="rect": crop box in native scene coordinates.'),
            phase: z.number().min(0).max(6.3).optional().describe('Optional seedPhase override for this shot.'),
            checkerboard: z.boolean().optional().describe('Composite transparent pixels over dark checkerboard (defaults true in transparent mode).'),
          })
        )
        .max(MAX_GEMINI_VISUAL_ITEMS)
        .optional()
        .describe(`Up to ${MAX_GEMINI_VISUAL_ITEMS} inspection shots (combine full overview + close-up zoom/rect crops intelligently based on scene complexity).`),
    },
    async ({ tabId, clearFolder, phases, shots }) => {
      const targetTab = sessionStore.getTab(typeof tabId === 'string' ? tabId : undefined);
      const res = await pipeline.renderPreviewAndAudit({
        tabId: targetTab.tabId,
        clearFolder: typeof clearFolder === 'boolean' ? clearFolder : undefined,
        phases: Array.isArray(phases) ? phases.map(Number) : undefined,
        shots: Array.isArray(shots) ? (shots as ImageInspectionShotSpec[]) : undefined,
      });
      if (!res.ok) {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: res.error }, null, 2) }] };
      }
      const dirs = sessionStore.getSnapshot(targetTab.tabId).outputDirs;
      const count = res.files?.length ?? 1;
      bridge.broadcastShotsCaptured(targetTab.tabId, count, dirs.draftsDir);
      scheduleWindowsShotsReady('VectorMotion Image — Shots Ready', count, 'shot');
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            ok: true,
            tabId: res.tabId,
            draftsDir: dirs.draftsDir,
            files: res.files,
            metrics: res.metrics,
            audit: res.audit,
            elapsedSec: res.elapsedSec,
          }, null, 2),
        }],
      };
    }
  );

  registerTool(
    'render_final_image',
    'Queue high-res native 6K-10K JPG or Transparent PNG export into exports/ FIFO queue (non-blocking by default).',
    {
      tabId: z.string().max(32).optional(),
      preset: settingsPatchSchema.shape.preset,
      width: settingsPatchSchema.shape.width,
      height: settingsPatchSchema.shape.height,
      backgroundMode: settingsPatchSchema.shape.backgroundMode,
      format: settingsPatchSchema.shape.format,
      seedPhase: settingsPatchSchema.shape.seedPhase,
      waitForCompletion: z.boolean().optional(),
    },
    async (args) => {
      const { tabId, waitForCompletion, ...patch } = args as { tabId?: string; waitForCompletion?: boolean } & Record<string, unknown>;
      const enqueued = pipeline.enqueueFinalExport({ tabId, settingsPatch: patch });
      if (waitForCompletion) {
        const finalRes = await enqueued.promise;
        return {
          isError: !finalRes.ok,
          content: [{ type: 'text' as const, text: JSON.stringify(finalRes, null, 2) }],
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            ok: true,
            status: 'queued',
            jobId: enqueued.jobId,
            tabId: enqueued.tabId,
            queuePosition: enqueued.queuePosition,
            note: 'Poll progress via get_image_status or list_image_tabs.',
          }, null, 2),
        }],
      };
    }
  );

  registerTool(
    'list_image_catalog',
    'List saved VectorMotion Image Studio catalog assets (call before starting new work to avoid repeating concepts).',
    {
      query: z.string().max(80).optional(),
      engine: z.enum(['3d-webgl', '2d-canvas']).optional(),
      niche: z.string().max(64).optional(),
      status: z.enum(['draft', 'exported']).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async ({ query, engine, niche, status, limit }) => {
      const all = loadImageCatalog();
      const filtered = filterImageCatalog(all, {
        query: typeof query === 'string' ? query : undefined,
        engine: engine === '3d-webgl' || engine === '2d-canvas' ? engine : undefined,
        niche: typeof niche === 'string' ? niche : undefined,
        status: status === 'draft' || status === 'exported' ? status : undefined,
      });
      const sliced = filtered.slice(0, typeof limit === 'number' ? limit : 50);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, totalCount: all.length, matchedCount: filtered.length, entries: sliced }, null, 2) }],
      };
    }
  );

  registerTool(
    'load_catalog_image',
    'Reopen a past catalog image into an Image Studio tab so you can inspect, iterate, or create size/color variants.',
    {
      id: z.string().min(1).max(80),
      targetTabId: z.string().max(32).optional(),
      createNewTab: z.boolean().optional(),
    },
    async ({ id, targetTabId, createNewTab }) => {
      const entry = loadImageCatalog().find((e) => e.id === String(id));
      if (!entry) {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: `Catalog image "${id}" not found.` }) }] };
      }
      const code = loadCatalogSceneCode(entry.id);
      if (!code) {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: `Saved scene code missing for "${id}".` }) }] };
      }
      let useTabId = typeof targetTabId === 'string' ? targetTabId : undefined;
      if (createNewTab) {
        useTabId = sessionStore.createTab({ title: entry.title, activate: true }).tabId;
      }
      sessionStore.setScene({
        sceneId: entry.id,
        title: entry.title,
        engine: entry.engine,
        code,
        description: entry.summary,
        niche: entry.niche,
        tags: entry.tags,
        settings: {
          preset: entry.preset,
          width: entry.width,
          height: entry.height,
          backgroundMode: entry.backgroundMode,
          format: entry.format,
          seedPhase: entry.seedPhase,
        },
      }, useTabId);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, loadedId: entry.id, title: entry.title }, null, 2) }] };
    }
  );

  registerTool(
    'delete_image_catalog_entry',
    'Permanently delete a rejected or weak catalog entry (plus its saved code & thumbnail) so abandoned drafts never clutter the Catalog.',
    { id: z.string().min(1).max(80) },
    async ({ id }) => {
      const result = deleteImageCatalogEntry(String(id));
      bridge.broadcastStateSync();
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: result.removed, ...result }, null, 2) }] };
    }
  );

  registerTool(
    'cancel_image_render',
    'Cancel an active inspection capture or pending/active final image export.',
    {
      jobId: z.string().max(64).optional(),
      tier: z.enum(['draft', 'final']).optional(),
    },
    async ({ jobId, tier }) => {
      const res = await pipeline.cancelActiveRender({
        jobId: typeof jobId === 'string' ? jobId : undefined,
        tier: tier === 'draft' || tier === 'final' ? tier : undefined,
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
    }
  );
}
