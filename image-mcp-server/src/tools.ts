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
  IMAGE_SHOTS_QUIET_DELAY_MS,
  noteImageMcpToolEnd,
  noteImageMcpToolStart,
  scheduleWindowsShotsReady,
} from './outputPaths.js';
import { ImageRenderPipeline, type ImageInspectionShotSpec } from './renderPipeline.js';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageSessionStore,
  type ImageSettings,
} from './sessionState.js';

export const IMAGE_MCP_INSTRUCTIONS = [
  'Declare supportedBackgroundModes as a literal array on the returned scene using only modes the code actually implements (studio, black, transparent). For fixed backgrounds declare lockedBackgroundMode and set matching settings. Opaque black overlays use Screen blending, not alpha. Verify real transparency before delivery.',
  'VectorMotion Image Studio MCP Server — High-Res Commercial Stock Still Graphics Engine (Isolated Port 4130).',
  '',
  '## 1. Creative Breadth & Commercial Quality Bar',
  '- Target top-earning commercial Non-AI still stock quality (6K–10K native renders).',
  '- Explore the full range of commercial still graphics without falling into narrow clichés: architectural & product staging, tactile PBR materials (marble, terrazzo, concrete, ceramic, brass, linen), isolated transparent PNG cutouts & VFX elements, botanical/organic forms, Voronoi/CSG sculptures, optical prisms/caustics, editorial shadows, and high-res textures/backdrops. When web search is available in chat, check current real-world stock demand before ideating. Do NOT attempt photorealistic human portraits or animals.',
  '',
  '## 2. Autonomous Technical Selection (Zero-Friction)',
  '- Never ask the user for dimensions or format — auto-select `engine`, `preset` (`16:9-wallpaper`, `3:2-photo`, `1:1-square`, `2:3-portrait`, `16:9-8k`, `3:1-banner`), `backgroundMode` (`studio` | `black` | `transparent`), and `format` (`png` for `transparent`, `jpg` for `studio`/`black`).',
  '',
  '## 3. Workflow & 1-Call Efficiency',
  '- Call `list_image_catalog` and `list_image_tabs` first to avoid duplicating past assets.',
  '- Call `get_image_sdk_docs` once when needed — it returns the complete compact SDK cheatsheet in a single call.',
  `- Use \`create_or_update_image_scene\` with \`runAudit: true\` and optional \`inspectionShots\` / \`inspectionPhases\` / \`clearDraftsFolder\` to upload code + run pixel audit + capture inspection JPEGs (<= ${MAX_GEMINI_VISUAL_ITEMS} total in \`drafts/\`) in ONE tool call. **NEVER ask the user to screenshot manually**, and **ALWAYS print the exact numbered Windows file paths** returned.`,
  '- Only call `set_image_tab_status("ready")` after visual verification. Scrap weak drafts with `close_image_tab` + `delete_image_catalog_entry`.',
  '',
  '## 4. Hard Technical Guardrails',
  '- **100% Offline Procedural:** Zero external URLs, zero `fetch`, zero rendered text/typography/watermarks (`fillText`/`strokeText`/`TextGeometry` forbidden), strictly deterministic math (`vmVideo.math.seededRandom(seed)` / `frame.phase` ONLY — never `Math.random()` or `Date.now()`), and full GPU disposal via `tracker.track()`.',
  '- **Alpha & Black Purity:** In `transparent` mode, never fill full-canvas backgrounds; keep subject elements cleanly padded inside outer edges so borders remain `alpha === 0`. In `black` mode, keep borders `#000000` with zero edge bloom bleed.',
  '- **Exposure Balance:** Pass the 4×4 regional glare check (never blow out highlights into clipped patches).',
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
  width: z.number().int().min(2000).max(10000).optional(),
  height: z.number().int().min(2000).max(10000).optional(),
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
      noteImageMcpToolStart();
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
      } finally {
        noteImageMcpToolEnd();
      }
    };
  }

  // Unknown and delegated operations may mutate state. Leave their hints unspecified.
  const queries = new Set(['list_document_tabs', 'list_image_tabs', 'list_video_tabs',
    'list_image_catalog', 'list_video_catalog', 'get_hub_status', 'get_tool_schema']);
  const annotationsFor = (name: string) => queries.has(name)
    ? { readOnlyHint: true, openWorldHint: false }
    : { readOnlyHint: false };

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
      annotationsFor(name),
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
      bridge.broadcastStateSync();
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
      bridge.broadcastStateSync();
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
      bridge.broadcastStateSync();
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
      bridge.broadcastStateSync();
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

  const inspectionShotSchema = z.object({
    label: z.string().min(1).max(60).optional().describe('Descriptive filename label (e.g. "full_overview", "droplet_zoom", "alpha_edge_check").'),
    mode: z.enum(['full', 'zoom', 'rect']).optional().describe('"full" captures entire image; "zoom" zooms around normalized (cx, cy); "rect" crops native scene pixels.'),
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
  });

  registerTool(
    'get_image_sdk_docs',
    'Compact 1-call cheatsheet of Image Studio presets and the complete offline `vmVideo` SDK (Three.js r187 addons, CSG, Voronoi, Pre-Baked Physics, PBR Textures, Bio-Sims, Transitions, 4 Commercial Kits, 2D FX, PERF_LIMITS).',
    {},
    async () => {
      const docs = {
        ok: true,
        presets: IMAGE_DIMENSION_PRESETS,
        contract: 'export function createScene(ctx, vmVideo, tracker) -> 3D:{engine:"3d-webgl",scene,camera,backdrop?,bloom?,ao?,dof?,grade?,postProcessing?,update(frame),dispose?} | 2D:{engine:"2d-canvas",renderFrame(ctx2d,frame),dispose?}',
        ctx: 'width,height,backgroundMode("studio"|"black"|"transparent"),isTransparent,isPureBlack,renderer?,ctx2d? | frame: phase(0..2*PI),t,timeSec',
        postProcessing: 'false | {enabled?,ao?:false|true|{radius:0.35,blendIntensity:0.82,samples:12,maxResolution:1280},bloom?:false|{strength:0.24,radius:0.38,threshold:0.92},dof?:false|{focus:10,aperture:0.00025,maxblur:0.008},grade?:false|{exposure:1,contrast:1.06,vignetteStrength:0.28,chromaticAberration:0.0007,halation:0,filmGrain:0}} (opt-in GTAOPass ao=false by default for 6K-10K safety; auto-bypassed in transparent)',
        perfLimits: 'vmVideo.perfLimits: MAX_REFLECTOR_RES=1024, MAX_RD_GRID=256, DEFAULT_MC_RES=48, MAX_MC_RES=64, MAX_PHYSICS_BODIES=120, MAX_PHYSICS_STEPS=600, MAX_PBR_TEX_RES=2048',
        modules: {
          math: 'clamp,clamp01,lerp,smoothstep,seededRandom(seed),hash2D,noise2D,tileableNoise2D,fbm2D,periodicNoise2D,stagger,spring | easing: linear..easeInBack,easeOutBack,easeInOutBack | color: oklabLerp,oklabRamp,hexToRgba',
          three: [
            'Addons: THREE,RoundedBoxGeometry,RoomEnvironment,BufferGeometryUtils,Line2,LineGeometry,LineMaterial,MarchingCubes,SVGLoader,Reflector,BokehPass,GTAOPass,RectAreaLightUniformsLib',
            'Env: buildStudioLightingRig / createStudioEnvironment(renderer,scene,preset,tracker,{addSoftboxLights:true,castShadows?:false}) presets: luxury-dark|clean-white|golden-hour|cyber-cyan|editorial-neutral|neutral-studio|architectural-softbox|warm-daylight|editorial-rim|satin-darkroom|white-cyclorama',
            'Helpers: createMaterialPreset, createShaderBackdrop({preset:"ribbed-glass"|"liquid-silk"|"aurora"|"caustics"|"quantum-waves"|"frosted-glass"|"bokeh"|"smoke-curl"|"flame-ethereal"|"holographic-ribbon"}), createGradientBackdrop, createTubeRibbon, createParticleField, createProceduralNormalTexture',
            'New3D: createMarchingCubesField({resolution,material,scale,isolation},tracker), extrudeSvgPaths(svgStr,{depth,bevelThickness,bevelSize,scale,center,material},tracker), createReflectiveFloor({width,height,resolution<=1024,color,y},tracker)',
            'cameraRig: orbit, crane, handheld, macroDolly, rackFocus',
          ],
          csg: 'normalizeForCsg(geo), boolean(geoA,geoB,"subtract"|"intersect"|"union",opts?,tracker?), mesh(meshA,meshB,op,mat?,tracker?)',
          voronoi: 'generate({count,width,height,seed,relaxIterations,margin}), draw2D(ctx,diagram,opts), createExtrudedGroup(diagram,opts,tracker)',
          physics: 'bakeRigidBodySim({bodies:[{shape:"sphere"|"box"|"cylinder"|{kind|type:"sphere"|"box"|"cylinder",radius?,halfExtents?:[hx,hy,hz],size?:[w,h,d]|n,height?},mass?,position?:[x,y,z],velocity?:[vx,vy,vz],angularVelocity?:[ax,ay,az]}],durationSec,stepRate,gravity?:number|[gx,gy,gz],groundY?,containerBoundsXZ?:number|[hx,hz],restitution?,friction?,jitterSeed?}) -> {sampleBody(i,timeSec),applyToObjects(meshes,timeSec)}',
          textures: 'createPbrTextureSet / createPbrMaterial(preset:"veined-marble"|"brushed-brass"|"brushed-steel"|"terrazzo"|"architectural-concrete"|"fluted-ceramic"|"woven-linen"|"fine-paper", {size:512,seed,repeat,baseColor,accentColor,normalStrength}, tracker) (true 4D seamless tileable PBR maps)',
          bio: 'createSimplexNoise(seed), bakeReactionDiffusion({gridSize<=256,iterations,feed,kill,seed,colorA,colorB,colorC},tracker), generateCurlFlowPaths, generateLSystem->{segments,toGroup}, createHarmonicMembrane',
          transitions: 'drawLumaWipe2D(ctx,w,h,progress,{style,backgroundMode,fillColor,accentColor,divisions,angleDeg,inOut}), createTransitionShutter3D',
          kits: '3D: createProductPedestal, createFlutedColumn, createCycloramaSweep, createArchitecturalArch, createStudioLightbox, createBotanicalFrond, createOpticalPrism, createCausticPlane | 2D(no text): drawKineticHudRing, drawTelemetryEqualizer, drawDataNodeGraph, drawMinimalChartCard',
          canvas2d: 'paintBackground2D, withVirtualSpace(ctx,w,h,draw), drawStarburstFlare, drawWaterCondensation, drawGrainNoiseOverlay, drawShatteredGlass, drawPaintStrokeOrSplatter, drawDappledShadowOverlay, drawFilmDustScratches, drawGlassCard, drawRadialGlow, drawTrimmedCurve, drawGlowingCurve, drawSvgPath, drawSoftShadowLayer',
        },
        rules: 'Scale 2D proportionally (or via withVirtualSpace) and never rasterize onto small fixed offscreen canvases (e.g. 512x512) upscaled to 5K-10K; draw vector paths or scale offscreen canvases to target (width, height). Track all WebGL geos/mats/tex/RTs via tracker.track(); zero external URLs (W3C SVG/XML xmlns namespaces allowed for extrudeSvgPaths), zero text APIs, zero Math.random().',
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(docs, null, 2) }] };
    }
  );

  registerTool(
    'create_or_update_image_scene',
    'Upload/update programmatic 2D Canvas or 3D WebGL image scene code, apply preset/dimensions/format settings, run code or live pixel audit, and optionally capture inspection shots in ONE call.',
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
      includePixelProbe: z.boolean().optional().describe('When true (or when inspectionShots/inspectionPhases are provided), runs live headless pixel/alpha/glare audit in the same call.'),
      inspectionShots: z
        .array(inspectionShotSchema)
        .max(MAX_GEMINI_VISUAL_ITEMS)
        .optional()
        .describe(`Optional up to ${MAX_GEMINI_VISUAL_ITEMS} inspection shots to capture immediately in this same call (saves separate audit + inspection calls).`),
      inspectionPhases: z
        .array(z.number())
        .max(4)
        .optional()
        .describe('Optional up to 4 seedPhase values to render full-frame inspection variations immediately in this same call.'),
      clearDraftsFolder: z
        .boolean()
        .optional()
        .describe('When capturing inspection shots in this call, clears drafts/ first unless false (default true).'),
    },
    async ({
      tabId,
      sceneId,
      title,
      engine,
      code,
      description,
      niche,
      tags,
      settings,
      runAudit,
      includePixelProbe,
      inspectionShots,
      inspectionPhases,
      clearDraftsFolder,
    }) => {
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
      bridge.broadcastFollowAiHint(tabAfter.tabId, saved.title);
      bridge.broadcastStateSync();

      const wantsRenderCapture =
        Boolean(includePixelProbe) ||
        (Array.isArray(inspectionShots) && inspectionShots.length > 0) ||
        (Array.isArray(inspectionPhases) && inspectionPhases.length > 0);

      if (wantsRenderCapture) {
        const res = await pipeline.renderPreviewAndAudit({
          tabId: tabAfter.tabId,
          clearFolder: typeof clearDraftsFolder === 'boolean' ? clearDraftsFolder : undefined,
          phases: Array.isArray(inspectionPhases) ? inspectionPhases.map(Number) : undefined,
          shots: Array.isArray(inspectionShots)
            ? (inspectionShots as ImageInspectionShotSpec[])
            : undefined,
        });
        if (!res.ok) {
          return {
            isError: true,
            content: [{
              type: 'text' as const,
              text: JSON.stringify({
                ok: false,
                tabId: tabAfter.tabId,
                sceneId: saved.sceneId,
                error: res.error,
              }, null, 2),
            }],
          };
        }
        const dirs = sessionStore.getSnapshot(tabAfter.tabId).outputDirs;
        const count = res.files?.length ?? 0;
        if (count > 0 && (Array.isArray(inspectionShots) || Array.isArray(inspectionPhases))) {
          bridge.broadcastShotsCaptured(tabAfter.tabId, count, dirs.draftsDir);
          scheduleWindowsShotsReady(
            'VectorMotion Image — Shots Ready',
            count,
            'shot',
            IMAGE_SHOTS_QUIET_DELAY_MS,
            (total, unitLabel) => {
              if (bridge.isConnected()) {
                bridge.broadcastShotsAlertReady(total, unitLabel);
                return true;
              }
              return false;
            }
          );
        }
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
              draftsDir: dirs.draftsDir,
              files: res.files,
              metrics: res.metrics,
              audit: res.audit,
              elapsedSec: res.elapsedSec,
            }, null, 2),
          }],
        };
      }

      let auditResult = null;
      if (runAudit) {
        auditResult = runImageCodeAudit(saved, tabAfter.settings);
        sessionStore.setAudit(auditResult, tabAfter.tabId);
        bridge.broadcastStateSync();
      }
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
      bridge.broadcastStateSync();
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
      bridge.broadcastStateSync();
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
      const count = res.files?.length ?? 0;
      if (count > 0) {
        bridge.broadcastShotsCaptured(targetTab.tabId, count, dirs.draftsDir);
        scheduleWindowsShotsReady(
          'VectorMotion Image — Shots Ready',
          count,
          'shot',
          IMAGE_SHOTS_QUIET_DELAY_MS,
          (total, unitLabel) => {
            if (bridge.isConnected()) {
              bridge.broadcastShotsAlertReady(total, unitLabel);
              return true;
            }
            return false;
          }
        );
      }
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
      bridge.broadcastStateSync();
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
