import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { VideoStudioWebSocketBridge } from './bridge.js';
import { checkVideoBinaries, MAX_GEMINI_VISUAL_ITEMS } from './ffmpegBuilder.js';
import {
  noteVideoMcpToolEnd,
  noteVideoMcpToolStart,
  openVideoOutputFolderInOS,
} from './outputPaths.js';
import { VideoRenderPipeline } from './renderPipeline.js';
import type { VideoSessionStore, VideoSettings } from './sessionState.js';
import {
  appendVideoCatalogEntry,
  deleteVideoCatalogEntry,
  filterVideoCatalog,
  getVideoCatalogPath,
  loadCatalogSceneCode,
  loadVideoCatalog,
} from './videoCatalog.js';

/**
 * Concise Video MCP Instructions: strict technical guardrails + workflow facts, full creative freedom.
 */
export const VIDEO_MCP_INSTRUCTIONS = `Declare supportedBackgroundModes as a literal array on the returned scene using only modes the code actually implements (studio, black, greenscreen, transparent). For fixed backgrounds declare lockedBackgroundMode and set matching settings. Opaque black overlays use Screen blending, not alpha. Verify real transparency before delivery.
You operate VectorMotion Video Studio MCP (\`vectormotion-video\`, Port 4120) — a commercial procedural 3D WebGL & 2D Canvas studio for microstock and video editors (Adobe Stock, Shutterstock, Pond5, Envato).

## 1. Creative Breadth & Commercial Quality Bar
- Target Cinema 4D / Redshift / After Effects commercial quality. Avoid flat, repetitive, or amateur motion.
- Keep concepts diverse and original across commercial categories: architectural/product staging, tactile PBR surfaces, editorial transitions/luma wipes, kinetic typography-free HUD/data graphics, botanical/organic art, rigid-body physics, reaction-diffusion/curl-noise flows, optical VFX, and seamless motion backdrops. When web search is available in chat, check current real-world stock demand before ideating. Do NOT attempt photorealistic live-action human faces or animals.

## 2. Autonomous Technical Selection (Zero-Friction)
- Never ask the user for resolution, fps, aspect ratio, duration, or format — select them automatically (\`4k\` default, \`16:9\` or \`9:16\` for vertical/Reels, \`30\` or \`60fps\`, \`5–15s\`, \`mp4-h264\` for \`studio\`/\`black\`/\`greenscreen\`, and \`mov-prores4444\` only when true cutout \`transparent\` alpha is explicitly needed).

## 3. Workflow & 1-Call Efficiency
1. Call \`list_video_catalog\` and \`list_video_tabs\` first to avoid duplicating existing concepts.
2. Call \`get_video_sdk_docs\` once when needed — it returns the complete compact SDK cheatsheet in a single call.
3. Build/update via \`create_or_update_scene\` (use \`runAudit: true\` + \`renderDraft: true\` to combine authoring, audit, and inspection in one call for single-scene edits). **Batch rule:** when creating or updating **multiple scenes** via \`studio_batch\` or back-to-back calls, pass \`renderDraft: false\` on each build first, then run \`request_video_inspection\` in a final step (keeping total files in the unified review folder strictly \`<= 10\`) to avoid timeouts. **NEVER ask the user to screenshot manually**, and **ALWAYS print the exact numbered Windows file paths** returned.
4. Only call \`set_video_tab_status(status: "ready")\` after visual approval. When scrapping a weak draft, call BOTH \`close_video_tab\` and \`delete_video_catalog_entry\` (never auto-close \`ready\`, \`queued\`, or \`rendering\` tabs).

## 4. Non-Negotiable Technical Guardrails
- **Microstock Compliance:** 100% offline procedural (zero external URLs/fetch/CDNs), zero rendered text/typography/watermarks (\`fillText\`/\`strokeText\`/\`TextGeometry\`/\`FontLoader\` forbidden), strictly deterministic math (\`frame.phase\` / \`frame.timeSec\` / \`vmVideo.math.seededRandom\` / pre-baked \`vmVideo.physics\` only — never \`Math.random()\` or wall-clock time), and full GPU disposal via \`tracker.track()\` / \`dispose()\`.
- **Seamless Loops:** When \`loopMode === "seamless"\`, drive all motion by integer harmonics of \`frame.phase\` (\`0..2π\`) or periodic noise so \`t=0\` and end wrap match (\`MAE ≈ 0\`).
- **Chroma & Alpha Purity:** In \`greenscreen\`, keep background pure \`#00FF00\` with zero bloom/DOF bleed or feathered edges. In \`transparent\`, preserve \`alpha === 0\` around borders.
- **Performance & Exposure:** Precompute physics bakes, reaction-diffusion, CSG booleans, Voronoi, and LUTs once in \`createScene()\` so per-frame \`update()\`/\`renderFrame()\` stays O(1) and avoids \`20000ms\` timeouts. Calibrate ACES lighting & bloom to pass the 4×4 regional glare check.`;

const settingsPatchSchema = z.object({
  resolution: z.enum(['1080p', '4k']).optional(),
  aspectRatio: z.enum(['16:9', '9:16']).optional(),
  fps: z.union([z.literal(30), z.literal(60)]).optional(),
  durationSec: z.number().min(5).max(30).optional(),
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

  let activitySeq = 0;
  function wrapActivity<TArgs, TRes extends { isError?: boolean }>(
    toolName: string,
    fn: (args: TArgs) => Promise<TRes>
  ): (args: TArgs) => Promise<TRes> {
    return async (args: TArgs) => {
      noteVideoMcpToolStart();
      const id = `vmact_${Date.now().toString(36)}_${++activitySeq}`;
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
        noteVideoMcpToolEnd();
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
    'get_video_status',
    'Get current Video Studio session state, open tabs, active scene metadata, export queue & ETA, wake-lock status, artifacts, audit summary, catalog count, bridge connectivity, and FFmpeg/FFprobe availability.',
    {
      tabId: z.string().max(32).optional().describe('Optional tabId (defaults to active tab).'),
    },
    async ({ tabId }) => {
      const snapshot = sessionStore.getSnapshot(typeof tabId === 'string' ? tabId : undefined);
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

  // =========================================================================
  // Multi-Tab Alternating Video Session Tools
  // =========================================================================

  registerTool(
    'list_video_tabs',
    'List all open Video Studio tabs with their status (`in_progress` | `ready` | `queued` | `rendering`), engine, resolution, aspect ratio, audit status, and activeTabId.',
    {},
    async () => {
      const snap = sessionStore.getSnapshot();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                activeTabId: snap.activeTabId,
                tabs: snap.tabs,
                exportQueue: snap.exportQueue,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  registerTool(
    'create_video_tab',
    'Create a new Video Studio tab for parallel/alternating video production so finalized videos can sit ready or export sequentially while you build the next scene.',
    {
      title: z.string().max(80).optional(),
      settings: settingsPatchSchema.optional(),
      switchTo: z.boolean().default(true).describe('Whether to immediately switch active focus to the new tab (default true).'),
    },
    async (args) => {
      const tab = sessionStore.createTab({
        title: typeof args.title === 'string' ? args.title : undefined,
        settings: args.settings as Partial<VideoSettings> | undefined,
        switchTo: args.switchTo !== false,
      });
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                tabId: tab.tabId,
                title: tab.title,
                activeTabId: sessionStore.getActiveTabId(),
                tabs: sessionStore.listTabs(),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  registerTool(
    'switch_video_tab',
    'Switch the active Video Studio tab by tabId and sync the live preview UI.',
    {
      tabId: z.string().min(1).max(32),
    },
    async ({ tabId }) => {
      const tab = sessionStore.switchTab(String(tabId));
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                activeTabId: tab.tabId,
                title: tab.title,
                status: tab.status,
                hasScene: Boolean(tab.scene),
                settings: tab.settings,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  registerTool(
    'close_video_tab',
    'Close an open Video Studio tab by tabId cleanly (cannot leave 0 tabs; closing the last tab resets a fresh workspace tab). Use this when scrapping an abandoned draft (paired with `delete_video_catalog_entry` so broken work never clutters the Catalog) or when the user asks. Never close `ready`, `queued`, or `rendering` tabs automatically.',
    {
      tabId: z.string().min(1).max(32),
    },
    async ({ tabId }) => {
      const result = sessionStore.closeTab(String(tabId));
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ok: true, ...result, tabs: sessionStore.listTabs() }, null, 2),
          },
        ],
      };
    }
  );

  registerTool(
    'set_video_tab_status',
    'Update a video tab workflow badge (`in_progress` or `ready`) so visually inspected & approved videos stand out as ready for sequential 4K export in the UI.',
    {
      tabId: z.string().max(32).optional().describe('Target tabId (defaults to active tab).'),
      status: z.enum(['in_progress', 'ready']),
    },
    async ({ tabId, status }) => {
      const tab = sessionStore.setTabStatus(
        status as 'in_progress' | 'ready',
        typeof tabId === 'string' ? tabId : undefined
      );
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                tabId: tab.tabId,
                title: tab.title,
                status: tab.status,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // =========================================================================
  // Saved Projects & Catalog Tools
  // =========================================================================

  registerTool(
    'list_video_catalog',
    'Read-only list of saved & exported commercial videos stored in <VIDEO_OUTPUT_DIR>/video-catalog.json. Call this before brainstorming so you never repeat past concepts.',
    {
      query: z.string().max(120).optional().describe('Optional search text across title, niche, summary, tags, and filename.'),
      engine: z.enum(['3d-webgl', '2d-canvas']).optional(),
      niche: z.string().max(64).optional(),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).optional(),
      limit: z.number().int().min(1).max(100).default(30),
    },
    async ({ query, engine, niche, backgroundMode, limit }) => {
      const all = loadVideoCatalog();
      const entries = filterVideoCatalog(all, {
        query: typeof query === 'string' ? query : undefined,
        engine: engine as '3d-webgl' | '2d-canvas' | undefined,
        niche: typeof niche === 'string' ? niche : undefined,
        backgroundMode: backgroundMode as VideoSettings['backgroundMode'] | undefined,
        limit: Number(limit) || 30,
      });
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

  registerTool(
    'record_video_catalog_entry',
    'Manually add or update an entry in <VIDEO_OUTPUT_DIR>/video-catalog.json (scenes & final exports also save automatically).',
    {
      id: z.string().min(1).max(80).optional(),
      title: z.string().min(1).max(120),
      engine: z.enum(['3d-webgl', '2d-canvas']),
      niche: z.string().max(64).default(''),
      summary: z.string().max(320).default(''),
      tags: z.array(z.string().max(40)).max(16).default([]),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).default('studio'),
      resolution: z.enum(['1080p', '4k']).default('1080p'),
      aspectRatio: z.enum(['16:9', '9:16']).default('16:9'),
      fps: z.union([z.literal(30), z.literal(60)]).default(30),
      durationSec: z.number().min(5).max(30).default(10),
      loopMode: z.enum(['seamless', 'oneshot-3act']).default('seamless'),
      exportFilename: z.string().min(1).max(200),
      code: z.string().min(10).max(250_000).optional(),
    },
    async (args) => {
      const saved = appendVideoCatalogEntry(args as unknown as Parameters<typeof appendVideoCatalogEntry>[0]);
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

  registerTool(
    'delete_video_catalog_entry',
    'Permanently remove a scrapped, flawed, or unwanted video entry from video-catalog.json along with its saved source file & thumbnail (does not delete already exported MP4/MOV files in exports/). Always call this when abandoning a bad concept so it does not confuse the user in the Catalog.',
    {
      id: z.string().min(1).max(80),
    },
    async ({ id }) => {
      const res = deleteVideoCatalogEntry(String(id));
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

  registerTool(
    'load_catalog_scene',
    'Reopen a saved or exported commercial video scene from video-catalog.json + catalog-scenes/<id>.js into the target/active tab (or a new tab).',
    {
      id: z.string().min(1).max(80),
      tabId: z.string().max(32).optional().describe('Optional target tabId (defaults to active tab).'),
      newTab: z.boolean().optional().describe('When true, opens the saved project in a new tab.'),
    },
    async ({ id, tabId, newTab }) => {
      const entry = loadVideoCatalog().find((e) => e.id === String(id).trim());
      if (!entry) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: false, error: `Catalog entry "${id}" not found.` }, null, 2),
            },
          ],
        };
      }
      const savedCode = loadCatalogSceneCode(entry.id);
      if (!savedCode) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Catalog entry "${entry.id}" has metadata only (no saved source file in catalog-scenes/).`,
                  entry,
                },
                null,
                2
              ),
            },
          ],
        };
      }
      const candidateTab = newTab
        ? null
        : sessionStore.getTabState(typeof tabId === 'string' && tabId ? tabId : undefined);
      const isBusyExportTab =
        candidateTab && (candidateTab.status === 'rendering' || candidateTab.status === 'queued');
      const targetTabId =
        newTab || isBusyExportTab
          ? sessionStore.createTab({ title: entry.title, switchTo: true }).tabId
          : candidateTab!.tabId;
      const settings = sessionStore.updateSettings(
        {
          resolution: entry.resolution,
          aspectRatio: entry.aspectRatio ?? '16:9',
          fps: entry.fps,
          durationSec: entry.durationSec,
          loopMode: entry.loopMode,
          backgroundMode: entry.backgroundMode,
        },
        targetTabId
      );
      const scene = sessionStore.setScene(
        {
          sceneId: entry.id,
          title: entry.title,
          engine: entry.engine,
          code: savedCode,
          description: entry.summary,
          niche: entry.niche,
          tags: entry.tags,
          saveToCatalogDraft: false,
        },
        targetTabId
      );
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                tabId: targetTabId || sessionStore.getActiveTabId(),
                entry,
                settings,
                scene: {
                  sceneId: scene.sceneId,
                  title: scene.title,
                  engine: scene.engine,
                  updatedAt: scene.updatedAt,
                  codeBytes: Buffer.byteLength(scene.code, 'utf8'),
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // =========================================================================
  // Scene Authoring, SDK Docs, Audit & Inspection
  // =========================================================================

  registerTool(
    'get_video_scene',
    'Read-only inspection of a Video Studio tab including metadata, settings, audit status, and full source `code` so you can surgically edit existing scenes without rewriting from scratch.',
    {
      tabId: z.string().max(32).optional().describe('Optional tabId (defaults to active tab).'),
    },
    async ({ tabId }) => {
      const snapshot = sessionStore.getSnapshot(typeof tabId === 'string' ? tabId : undefined);
      return {
        isError: !snapshot.scene,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              snapshot.scene
                ? {
                    ok: true,
                    tabId: snapshot.activeTabId,
                    scene: snapshot.scene,
                    settings: snapshot.settings,
                    audit: snapshot.audit,
                  }
                : {
                    ok: false,
                    error: 'No video scene loaded in this tab. Call load_catalog_scene or create_or_update_scene first.',
                  },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  registerTool(
    'get_video_sdk_docs',
    'Compact 1-call cheatsheet of the complete offline `vmVideo` SDK (Three.js r187 addons, CSG, Voronoi, Pre-Baked Physics, PBR Textures, Bio-Sims, Transitions, 4 Commercial Kits, Camera/Post-FX, 2D Canvas, PERF_LIMITS).',
    {},
    async () => {
      const docs = {
        ok: true,
        contract: 'export function createScene(ctx, vmVideo, tracker) -> 3D:{engine:"3d-webgl",scene,camera,backdrop?,bloom?,ao?,dof?,grade?,postProcessing?,update(frame),dispose?} | 2D:{engine:"2d-canvas",renderFrame(ctx2d,frame),dispose?}',
        ctx: 'width,height,fps,durationSec,loopMode("seamless"|"oneshot-3act"),introSec,outroSec,backgroundMode("studio"|"black"|"greenscreen"|"transparent"),isTransparent,isGreenscreen,isPureBlack,renderer?,ctx2d?',
        frame: 'frameIndex,totalFrames,t([0..1)),phase(0..2*PI),timeSec,threeAct:{intro,hold,outro,envelope,holdElapsedSec,act}',
        postProcessing: 'false | {enabled?,ao?:false|true|{radius:0.35,blendIntensity:0.82,samples:12,maxResolution:1280},bloom?:false|{strength:0.24,radius:0.38,threshold:0.92},dof?:false|{focus:10,aperture:0.00025,maxblur:0.008},grade?:false|{exposure:1,contrast:1.06,vignetteStrength:0.28,chromaticAberration:0.0007,halation:0,filmGrain:0}} (opt-in GTAOPass ao=false by default for GPU speed; auto-bypassed in transparent/greenscreen)',
        perfLimits: 'vmVideo.perfLimits: MAX_REFLECTOR_RES=1024, MAX_RD_GRID=256, DEFAULT_MC_RES=48, MAX_MC_RES=64, MAX_PHYSICS_BODIES=120, MAX_PHYSICS_STEPS=600, MAX_PBR_TEX_RES=2048',
        modules: {
          math: 'clamp,clamp01,lerp,smoothstep,seededRandom(seed),hash2D,noise2D,tileableNoise2D,fbm2D,periodicNoise2D(phase,y?,r?,seed?),stagger(t,i,delay,dur,ease?),spring(t,{stiffness,damping,mass})',
          loop: 'angle(t,cycles,off),sin(t,c,amp,off),cos(t,c,amp,off),wave(t,min,max,c,off),pingPong(t,c),lissajous3D(t,radii,cycles,off)',
          easing: 'linear,easeInOutSine,easeInCubic,easeOutCubic,easeInOutCubic,easeOutQuart,easeInOutQuart,easeOutQuint,easeOutExpo,easeInBack,easeOutBack,easeInOutBack',
          color: 'oklabLerp(hexA,hexB,t),oklabRamp(stops,steps),hexToRgba(hex,a)',
          three: [
            'Addons: THREE,RoundedBoxGeometry,RoomEnvironment,BufferGeometryUtils,Line2,LineGeometry,LineMaterial,MarchingCubes,SVGLoader,Reflector,BokehPass,GTAOPass,RectAreaLightUniformsLib',
            'Env: buildStudioLightingRig / createStudioEnvironment(renderer,scene,preset,tracker,{addSoftboxLights:true,castShadows?:false}) presets: luxury-dark|clean-white|golden-hour|cyber-cyan|editorial-neutral|neutral-studio|architectural-softbox|warm-daylight|editorial-rim|satin-darkroom|white-cyclorama',
            'Helpers: createMaterialPreset(name,tracker), createShaderBackdrop({preset:"liquid-silk"|"aurora"|"caustics"|"quantum-waves"|"frosted-glass"|"bokeh"|"ribbed-glass"|"smoke-curl"|"flame-ethereal"|"holographic-ribbon",colorA,colorB,colorC,speedCycles,intensity},tracker), createGradientBackdrop, createTubeRibbon, createParticleField, createProceduralNormalTexture',
            'New3D: createMarchingCubesField({resolution,material,scale,isolation},tracker)->{field,updateBlobs}, extrudeSvgPaths(svgStr,{depth,bevelThickness,bevelSize,scale,center,material},tracker), createReflectiveFloor({width,height,resolution,color,y},tracker)',
            'cameraRig: orbit(cam,phase,opts), crane(cam,phase,opts), handheld(cam,phase,opts), macroDolly(cam,t,opts), rackFocus(cam,target)',
          ],
          csg: 'normalizeForCsg(geo), boolean(geoA,geoB,"subtract"|"intersect"|"union",opts?,tracker?), mesh(meshA,meshB,op,mat?,tracker?), Brush, Evaluator, MeshBVH',
          voronoi: 'generate({count,width,height,seed,relaxIterations,margin}), draw2D(ctx,diagram,{inset,fillFn,strokeStyle,lineWidth}), createExtrudedGroup(diagram,{worldWidth,depth,bevelThickness,inset,depthFn,materialFactory},tracker)',
          physics: 'bakeRigidBodySim({bodies:[{shape:"sphere"|"box"|"cylinder"|{kind|type:"sphere"|"box"|"cylinder",radius?,halfExtents?:[hx,hy,hz],size?:[w,h,d]|n,height?},mass?,position?:[x,y,z],velocity?:[vx,vy,vz],angularVelocity?:[ax,ay,az]}],durationSec,stepRate,gravity?:number|[gx,gy,gz],groundY?,containerBoundsXZ?:number|[hx,hz],restitution?,friction?,jitterSeed?}) -> {sampleBody(i,timeSec),applyToObjects(meshes,timeSec)} (O(1) deterministic seek)',
          textures: 'createPbrTextureSet / createPbrMaterial(preset:"veined-marble"|"brushed-brass"|"brushed-steel"|"terrazzo"|"architectural-concrete"|"fluted-ceramic"|"woven-linen"|"fine-paper", {size:512,seed,repeat,baseColor,accentColor,normalStrength}, tracker) (true 4D seamless tileable PBR maps)',
          bio: 'createSimplexNoise(seed)->{noise2D,noise3D,noise4D,periodicNoise3D}, bakeReactionDiffusion({gridSize,iterations,feed,kill,seed,colorA,colorB,colorC},tracker)->{albedoMap,normalMap,heightMap,field}, generateCurlFlowPaths({count,steps,stepSize,noiseScale,spread,seed}), generateLSystem({axiom,rules,iterations,angleDeg,stepLength,seed})->{segments,toGroup(mat,tracker)}, createHarmonicMembrane({width,depth,segX,segZ,amplitude,material},tracker)->{mesh,update(phase)}',
          transitions: 'drawLumaWipe2D(ctx,w,h,progress,{style:"split-doors"|"diagonal-blinds"|"radial-iris"|"ink-brush"|"geometric-mosaic"|"prism-shutter",backgroundMode,fillColor,accentColor,divisions,angleDeg,inOut}), createTransitionShutter3D({count,width,height,style:"louvers"|"split-monoliths"|"flip-tiles",material},tracker)->{group,update(p)}',
          kits: '3D: createProductPedestal, createFlutedColumn, createCycloramaSweep, createArchitecturalArch, createStudioLightbox, createBotanicalFrond, createOpticalPrism, createCausticPlane | 2D(no text): drawKineticHudRing, drawTelemetryEqualizer, drawDataNodeGraph, drawMinimalChartCard',
          canvas2d: 'paintBackground2D, withVirtualSpace, drawDotGrid, drawRoundedTopBar, drawGlassCard, drawRadialGlow, buildSmoothCurve/sampleSmoothCurve, sampleCatmullRom, drawTrimmedCurve, drawGlowingCurve, drawSvgPath, drawSoftShadowLayer, drawStarburstFlare, drawWaterCondensation, drawGrainNoiseOverlay, drawShatteredGlass, drawPaintStrokeOrSplatter, drawDappledShadowOverlay, drawFilmDustScratches, drawArrowhead, drawHudArc, drawAmbientParticles2D',
        },
        rules: 'Bake heavy math (physics, RD, CSG, Voronoi, LUTs) once in createScene(); track all GPU meshes/geos/mats/tex/RTs via tracker.track(); zero external URLs (W3C SVG/XML xmlns namespaces allowed for extrudeSvgPaths), zero text APIs, zero Math.random().',
      };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(docs, null, 2) }],
      };
    }
  );

  const compoundSceneSchema = {
    tabId: z.string().max(32).optional().describe('Optional target tabId (defaults to active tab).'),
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
      .describe('When true, runs audit_video_scene (including 4x4 regional glare check) immediately after updating the scene.'),
    includePixelProbe: z
      .boolean()
      .optional()
      .describe('When runAudit is true, whether to run headless 320x180 pixel checks (default true).'),
    renderDraft: z
      .boolean()
      .optional()
      .describe('When true, also renders the bandwidth-optimized inspection pack (~350-700 KB) in drafts/.'),
    clearDraftsFolder: z
      .boolean()
      .optional()
      .describe('When renderDraft is true, wipe drafts/ first (default true). Set false on a second tab to compare tabs together (capped <= 10 items).'),
    captureKeyframeStrip: z
      .boolean()
      .optional()
      .describe('Shorthand to also generate the 3x3 contact sheet when renderDraft is true (default true).'),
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

  registerTool(
    'create_or_update_scene',
    'Author/update a deterministic 2D Canvas or 3D WebGL scene (targeting active or specified `tabId`), auto-save to disk workspace + catalog, optionally apply settings (`16:9` or `9:16`), run audit_video_scene, and capture a crisp low-bandwidth 480p@24fps draft inspection package in ONE call.',
    compoundSceneSchema,
    async (args) => {
      const targetTabId = typeof args.tabId === 'string' && args.tabId.trim() ? args.tabId.trim() : undefined;
      const updatedSettings = args.settings
        ? sessionStore.updateSettings(args.settings as Partial<VideoSettings>, targetTabId)
        : sessionStore.getTabState(targetTabId).settings;

      const scene = sessionStore.setScene(
        {
          sceneId: typeof args.sceneId === 'string' ? args.sceneId : undefined,
          title: String(args.title),
          engine: args.engine as '3d-webgl' | '2d-canvas',
          code: String(args.code),
          description: typeof args.description === 'string' ? args.description : undefined,
          niche: typeof args.niche === 'string' ? args.niche : undefined,
          tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
        },
        targetTabId
      );
      bridge.broadcastStateSync();

      const resolvedTabId = targetTabId || sessionStore.getActiveTabId();

      let auditResult: Awaited<ReturnType<VideoRenderPipeline['runSceneAudit']>> | undefined;
      if (args.runAudit) {
        auditResult = await pipeline.runSceneAudit({
          tabId: resolvedTabId,
          includePixelProbe: args.includePixelProbe !== false,
        });
      }

      let inspectionResult:
        | Awaited<ReturnType<VideoRenderPipeline['captureInspectionPackage']>>
        | undefined;
      if (args.renderDraft) {
        inspectionResult = await pipeline.captureInspectionPackage({
          tabId: resolvedTabId,
          includeDraftVideo: true,
          includeContactSheet: args.captureKeyframeStrip !== false,
          includeSeamCompare: Boolean(args.includeSeamCompare),
          keyframePercents: Array.isArray(args.keyframePercents)
            ? (args.keyframePercents as number[])
            : undefined,
          clearFolder: args.clearDraftsFolder !== false,
          openDraftsFolder: args.openDraftsFolder as boolean | undefined,
        });
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                tabId: resolvedTabId,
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
    }
  );

  registerTool(
    'update_video_settings',
    'Update Video Studio output settings (resolution, aspectRatio, fps, durationSec, loopMode, introSec, outroSec, backgroundMode, format) on a tab and sync live to the UI.',
    {
      tabId: z.string().max(32).optional(),
      resolution: z.enum(['1080p', '4k']).optional(),
      aspectRatio: z.enum(['16:9', '9:16']).optional(),
      fps: z.union([z.literal(30), z.literal(60)]).optional(),
      durationSec: z.number().min(5).max(30).optional(),
      loopMode: z.enum(['seamless', 'oneshot-3act']).optional(),
      introSec: z.number().min(0).max(15).optional(),
      outroSec: z.number().min(0).max(12).optional(),
      backgroundMode: z.enum(['studio', 'black', 'greenscreen', 'transparent']).optional(),
      format: z.enum(['mp4-h264', 'mov-prores4444']).optional(),
    },
    async (args) => {
      const { tabId, ...patch } = args as { tabId?: string } & Partial<VideoSettings>;
      const updated = sessionStore.updateSettings(patch, tabId);
      bridge.broadcastStateSync();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { ok: true, tabId: tabId || sessionStore.getActiveTabId(), settings: updated },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  registerTool(
    'audit_video_scene',
    'Run the automated commercial Video Audit Engine (Pillar 1 source hygiene, Pillar 2 seamless loop MAE seam check, Pillar 3 exposure, chroma/alpha purity & 4x4 regional tile glare check).',
    {
      tabId: z.string().max(32).optional(),
      includePixelProbe: z
        .boolean()
        .default(true)
        .describe('When true, captures 320x180 headless frames across key timestamps to verify loop seam MAE, motion, purity, and 4x4 regional glare.'),
    },
    async ({ tabId, includePixelProbe }) => {
      const result = await pipeline.runSceneAudit({
        tabId: typeof tabId === 'string' ? tabId : undefined,
        includePixelProbe: Boolean(includePixelProbe),
      });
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

  registerTool(
    'request_video_inspection',
    `Video-native visual inspection pack (hard-capped <= ${MAX_GEMINI_VISUAL_ITEMS} items for Gemini Web Chat, bandwidth-optimized ~350-700 KB draft). Supports multi-tab \`clearFolder: false\` prefixing and returns exact \`fileSizeKb\` per item.`,
    {
      tabId: z.string().max(32).optional(),
      draftResolution: z
        .enum(['360p', '480p', '720p'])
        .optional()
        .describe('Draft MP4 resolution preset (default "480p" = 854x480 @ 24fps).'),
      purpose: z
        .string()
        .max(200)
        .optional()
        .describe('Short reason for this inspection pass (e.g., "Check loop seam and lighting contrast").'),
      includeDraftVideo: z.boolean().default(true).describe('Include 01_draft_preview.mp4 (480p @ 24fps by default).'),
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
        .describe('Wipe previous draft/inspection files in drafts/ first (true by default; set false to keep earlier tab previews prefixed and capped <= 10 items).'),
      openDraftsFolder: z
        .boolean()
        .default(true)
        .describe('Automatically open or bring to foreground the drafts/ folder in Explorer/Finder.'),
    },
    async (args) => {
      const result = await pipeline.captureInspectionPackage(args as Parameters<VideoRenderPipeline['captureInspectionPackage']>[0]);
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

  registerTool(
    'render_video_draft',
    'Render a crisp bandwidth-optimized 480p @ 24fps Draft Preview MP4 + timestamped 3x3 Contact Sheet JPG into drafts/ independently of any active 4K Final Export queue.',
    {
      tabId: z.string().max(32).optional(),
      draftResolution: z.enum(['360p', '480p', '720p']).optional(),
    },
    async (args) => {
      const result = await pipeline.renderDraft({
        tabId: typeof args?.tabId === 'string' ? args.tabId : undefined,
        draftResolution: args?.draftResolution as '360p' | '480p' | '720p' | undefined,
      });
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

  registerTool(
    'render_final_video',
    'Enqueue one or multiple video tabs into the non-blocking sequential FIFO Final Export Queue (1080p/4K, 16:9/9:16, 30/60fps, BT.709 H.264 MP4 or 10-bit ProRes 4444 alpha MOV) with automatic Windows anti-sleep wake lock and catalog archival. Poll progress & ETA via `get_video_status`.',
    {
      tabId: z.string().max(32).optional().describe('Single target tabId to export (defaults to active tab).'),
      tabIds: z
        .array(z.string().min(1).max(32))
        .max(10)
        .optional()
        .describe('Optional array of tabIds to queue sequentially one after another.'),
      async: z
        .boolean()
        .default(true)
        .describe('When true (default), enqueues background export(s) and returns immediately with jobId(s).'),
    },
    async ({ tabId, tabIds, async: runAsync }) => {
      if (Array.isArray(tabIds) && tabIds.length > 0) {
        const results = tabIds.map((id) => pipeline.enqueueFinalExport({ tabId: String(id) }));
        const okCount = results.filter((r) => r.ok).length;
        return {
          isError: okCount === 0,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: okCount > 0,
                  queuedCount: okCount,
                  jobs: results,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (runAsync !== false) {
        const queued = pipeline.startFinalRenderAsync({
          tabId: typeof tabId === 'string' ? tabId : undefined,
        });
        return {
          isError: !queued.ok,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(queued, null, 2),
            },
          ],
        };
      }

      const result = await pipeline.renderFinal({
        tabId: typeof tabId === 'string' ? tabId : undefined,
      });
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

  registerTool(
    'cancel_video_render',
    'Cancel active Draft or Final video renders (or a specific queued jobId) and terminate FFmpeg + headless Chromium cleanly with zero orphan processes.',
    {
      jobId: z.string().max(64).optional(),
      tier: z.enum(['draft', 'final']).optional(),
    },
    async (args) => {
      const result = await pipeline.cancelActiveRender({
        jobId: typeof args?.jobId === 'string' ? args.jobId : undefined,
        tier: args?.tier as 'draft' | 'final' | undefined,
      });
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

  registerTool(
    'open_video_output_folder',
    'Open the configured Video Studio output folder (root, drafts, or exports) in the local OS file manager.',
    {
      bucket: z.enum(['root', 'drafts', 'exports']).default('root'),
    },
    async ({ bucket }) => {
      const result = await openVideoOutputFolderInOS(bucket as 'root' | 'drafts' | 'exports');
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
