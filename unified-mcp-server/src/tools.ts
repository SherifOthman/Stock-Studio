import { examples, workflow, renderHealth } from './studioGuidance.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HubBackendRouter, type StudioDomain } from './hubClient.js';
import {
  classifyErrorKind,
  createDiagnosticId,
  emitDiagnostic,
  getDiagnosticContext,
  isDiagnosticsEnabled,
  summarizeMcpContent,
  updateDiagnosticContext,
  utf8ByteLength,
} from '../../shared/mcpDiagnostics.mjs';

export const HUB_MCP_INSTRUCTIONS = `VectorMotion Unified Hub MCP (Single URL Routing All 3 Studios: SVG · Video · Image).

For new work, inspect open tabs, create a separate blank tab and pass its tabId explicitly. Never delete existing artwork. Use get_studio_capabilities and get_sdk_examples before guessing library calls. Check get_render_health before heavy operations. Use get_quality_report and inspect actual previews before recommending approval. Missing pixel checks are incomplete. Never claim platform acceptance or export without the user's request.

## Corridor Rule (ZERO Confusion, Strict Separation):
1. **ALWAYS call \`select_studio(studio)\` FIRST** based on the user's intent (or whenever switching from one medium to another):
   - \`"image"\` -> High-res 5K–10K procedural **Illustrations / Graphic Resources** (never fake DSLR photos): isolated Transparent PNG cutouts/overlays, crisp 3D architectural geometry, fluted/ribbed glass & curved neon optical streaks. Avoid soft marble/terrazzo/film-burn shaders; always inspect a zoomed (\`mode: "zoom"\`) crop before approval.
   - \`"video"\` -> 4K seamless looping 3D WebGL & 2D Canvas motion graphics, smoke/flame/gradient loops, VFX overlays, brush wipes.
   - \`"svg"\` -> Pure 100% opaque EPS-10 vector illustrations & icons for Adobe Illustrator.
2. \`select_studio\` switches the app UI to that studio tab automatically and returns **ONLY** that studio's instructions, live tabs, and native tool names/params. Strictly obey ONLY the instructions of the active studio corridor — never mix SVG EPS-10 rules into Video/Image or vice versa.
3. Call any tool inside the active studio via the typed shortcut tools (\`img_*\`, \`vid_*\`, \`svg_*\`), \`studio_call(studio, tool, args)\`, or \`studio_batch(studio, calls)\`. **Minimize tool calls:** send all SVG layers and \`<defs>\` in **one** \`svg_batch_upsert_layers\` call (backend auto-chunks internally) and combine multi-step writes into a single \`studio_batch\` call rather than repeated small calls. Never guess native tool schemas — call \`get_tool_schema\` if you need exact parameter definitions. **Batch rule:** when authoring multiple Video scenes inside \`studio_batch\`, pass \`renderDraft: false\` on each scene build first and trigger \`vid_request_inspection\` at the end (strictly \`<= 10\` files total in the unified review folder) so batches never time out.`;

export function registerUnifiedHubTools(
  server: McpServer,
  router: HubBackendRouter
): void {
  // Mark all query, catalog, audit, and inspection tools as read-only so Gemini/ChatGPT
  // can auto-run them without prompting for permission on every step.
  const queries = new Set([
    'get_studio_capabilities',
    'get_sdk_examples',
    'get_render_health',
    'get_hub_status',
    'get_quality_report',
    'get_tool_schema',
    'img_list_catalog',
    'vid_list_catalog',
    'svg_run_audits',
    'svg_request_inspection',
    'img_request_inspection',
    'vid_request_inspection',
  ]);
  const idempotentWrites = new Set([
    'select_studio',
    'svg_batch_upsert_layers',
    'img_set_status',
    'vid_set_status',
  ]);
  const annotationsFor = (name: string) => queries.has(name)
    ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    : idempotentWrites.has(name)
      ? { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      : { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  const originalTool = server.tool.bind(server);
  const registerTool: McpServer['tool'] = ((
    name: string,
    description: string,
    schema: z.ZodRawShape,
    cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> }>
  ) =>
    originalTool(
      name,
      description,
      schema,
      annotationsFor(name),
      (async (args: Record<string, unknown>) => {
        if (isDiagnosticsEnabled()) {
          updateDiagnosticContext({
            toolName: name,
            ...(typeof args?.studio === 'string' && (args.studio === 'svg' || args.studio === 'video' || args.studio === 'image')
              ? { studio: args.studio }
              : {}),
            ...(Array.isArray(args?.calls) ? { batchSize: args.calls.length } : Array.isArray(args?.layers) ? { batchSize: args.layers.length } : {}),
          });
        }
        try {
          const result = await cb(args);
          if (isDiagnosticsEnabled() && result) {
            const existing = getDiagnosticContext();
            const firstErrText = result.isError && !existing?.error
              ? result.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text
              : undefined;
            updateDiagnosticContext({
              isError: Boolean(result.isError),
              contentSummary: summarizeMcpContent(result.content),
              ...(firstErrText ? { error: firstErrText, errorKind: classifyErrorKind(firstErrText, 'tool_error') } : {}),
            });
          }
          return result;
        } catch (err) {
          if (isDiagnosticsEnabled()) {
            const msg = err instanceof Error ? err.message : String(err);
            updateDiagnosticContext({
              isError: true,
              error: msg,
              errorKind: classifyErrorKind(msg, 'tool_error'),
            });
          }
          throw err;
        }
      }) as never
    )) as McpServer['tool'];

  const studioEnum = z.enum(['svg', 'video', 'image']);

  const json = (value: unknown) => ({content: [{type:'text' as const, text:JSON.stringify(value)}]});

  registerTool('get_studio_capabilities', 'Current native tools, recommended order and engine selection for one studio.', {studio: studioEnum}, async ({studio}) => {
    const target = studio as StudioDomain;
    const available = (await router.getToolSchemas(target)).map(t => t.name);
    return json({studio, available, workflow:workflow[target].filter(t=>available.includes(t)),
      engines:target === 'svg' ? ['Editable SVG paths and groups'] : ['2d-canvas for graphic overlays, paths and gradients','3d-webgl for lit geometry and perspective']});
  });

  registerTool('get_sdk_examples', 'Minimal original SDK examples. Use these as contracts, then design your own composition.', {
    studio:studioEnum, engine:z.enum(['2d-canvas','3d-webgl']).optional()
  }, async ({studio,engine}) => json(studio === 'svg'
    ? {workflow:workflow.svg, path:'<path d="M0 0 L80 0 Q100 0 100 20 L100 80 L0 80 Z" fill="#2563EB"/>', tips:'Use semantic groups, closed shapes, opaque fills and audit before export.'}
    : {studio, examples:engine ? {[String(engine)]:examples[engine as keyof typeof examples]} : examples,
       tips:'Precompute geometry in createScene. Use frame.phase for periodic motion. Track owned resources. No external imports.'}));

  registerTool('get_render_health','Local runner occupancy, backend connections, and fastLaneAvailable status (fast-lane previews & audits safely auto-yield active 4K exports).',{},async () =>
    json({runner:await renderHealth(),studios:await router.checkAllHealth(),mode:process.env.VM_RENDER_MODE === 'performance'?'performance':'stable',fastLaneAvailable:true}));

  registerTool('get_quality_report','Run technical checks on one tab. Image and video checks use a render slot. Always review an actual preview separately.', {
    studio:studioEnum, tabId:z.string().min(1)
  }, async ({studio,tabId}) => {
    const target = studio as StudioDomain;
    const checks = target === 'svg' ? ['run_stock_audit','audit_seams'] : ['audit_'+target+'_scene'];
    const reports: unknown[] = [];
    for (const tool of checks) {
      const result = await router.callStudioTool(target,tool,target === 'svg'
        ? {tabId,...(tool === 'audit_seams'?{includeLayoutPrecision:true}:{})}
        : {tabId,includePixelProbe:true},
        { internalReason: 'quality_report' });
      if (result.isError) return result;
      const body = result.content.filter(c=>c.type === 'text').map(c=>c.text).join('\n');
      try { reports.push(JSON.parse(body)); } catch { reports.push(body); }
    }
    return json({studio,tabId,reports,visualReview:'required',unchecked:['Final exported file','Marketplace eligibility']});
  });

  registerTool(
    'select_studio',
    'MANDATORY CORRIDOR GATE: Enter `"svg"`, `"video"`, or `"image"` studio based on user request. Switches app UI tab automatically and loads ONLY that studio\'s rules, tools, and open tabs so the other studios stay completely out of context.',
    {
      studio: studioEnum.describe('Target studio corridor: "image", "video", or "svg".'),
    },
    async ({ studio }) => {
      const target = studio as StudioDomain;
      try {
        const res = await router.enterStudioCorridor(target);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{
            type: 'text' as const,
            text: JSON.stringify({
              ok: false,
              studio: target,
              error: `Backend ${target} MCP server offline: ${err instanceof Error ? err.message : String(err)}. Start all 3 servers via Launcher.`,
            }),
          }],
        };
      }
    }
  );

  registerTool(
    'get_hub_status',
    'Check online connectivity of SVG (4110), Video (4120), and Image (4130) studios plus the currently selected corridor.',
    {},
    async () => {
      const studios = await router.checkAllHealth();
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ ok: true, activeCorridor: router.getActiveStudio(), studios }, null, 2),
        }],
      };
    }
  );

  registerTool(
    'get_tool_schema',
    'Fetch full parameter schema and description for specific native tools inside `"svg"`, `"video"`, or `"image"` (optional `toolNames` filter).',
    {
      studio: studioEnum,
      toolNames: z.array(z.string().min(1).max(80)).max(25).optional(),
    },
    async ({ studio, toolNames }) => {
      const target = studio as StudioDomain;
      const names = toolNames as string[] | undefined;
      const tools = await router.getToolSchemas(target, names);
      const missing = names?.filter(name => !tools.some(tool => tool.name === name)) ?? [];
      return {
        isError: missing.length > 0,
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: !missing.length, studio: target, tools, missing }) }],
      };
    }
  );

  registerTool(
    'studio_call',
    'Execute ANY native tool inside `"svg"`, `"video"`, or `"image"` studio (e.g. `audit_image_scene`, `render_final_video`, `carve_shaded_region`, `boolean_path`, `delete_video_catalog_entry`).',
    {
      studio: studioEnum,
      tool: z.string().min(1).max(80).describe('Exact native tool name returned by select_studio.'),
      args: z.record(z.unknown()).optional().describe('JSON arguments object for the native tool.'),
    },
    async ({ studio, tool, args }) => {
      return router.callStudioTool(
        studio as StudioDomain,
        String(tool),
        (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      );
    }
  );

  registerTool(
    'studio_batch',
    'Execute a sequence of native tool calls inside ONE target studio in a single turn. Stops on the first failure. Earlier steps are not rolled back.',
    {
      studio: studioEnum,
      calls: z
        .array(
          z.object({
            tool: z.string().min(1).max(80),
            args: z.record(z.unknown()).optional(),
          })
        )
        .min(1)
        .max(20),
    },
    async ({ studio, calls }) => {
      const target = studio as StudioDomain;
      const list = calls as Array<{ tool: string; args?: Record<string, unknown> }>;
      const results: Array<{ index: number; tool: string; isError?: boolean; output: string }> = [];
      const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
      const diagEnabled = isDiagnosticsEnabled();
      const parentId = getDiagnosticContext()?.requestId;
      for (let i = 0; i < list.length; i++) {
        const step = list[i];
        const stepStart = Date.now();
        const stepReqId = diagEnabled ? createDiagnosticId('bitem') : undefined;
        const stepReqBytes = diagEnabled ? utf8ByteLength({ name: step.tool, arguments: step.args ?? {} }) : 0;
        let res;
        try {
          res = await router.callStudioTool(target, step.tool, step.args ?? {}, {
            requestId: stepReqId,
            parentId,
            skipProxyLog: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (diagEnabled) {
            const errorKind = classifyErrorKind(msg, 'transport_error');
            emitDiagnostic({
              service: 'hub',
              kind: 'batch_item',
              origin: 'internal',
              requestId: stepReqId,
              parentId,
              studio: target,
              toolName: step.tool,
              batchIndex: i,
              batchSize: list.length,
              status: errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error',
              durationMs: Date.now() - stepStart,
              reqBytes: stepReqBytes,
              resBytes: 0,
              errorKind,
              error: msg,
            });
          }
          results.push({ index: i, tool: step.tool, isError: true, output: String(err) });
          break;
        }
        for (const item of res.content) if (item.type === 'image') images.push(item);
        const output = res.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        if (diagEnabled) {
          const errorKind = res.isError ? classifyErrorKind(output, 'tool_error') : undefined;
          emitDiagnostic({
            service: 'hub',
            kind: 'batch_item',
            origin: 'internal',
            requestId: stepReqId,
            parentId,
            studio: target,
            toolName: step.tool,
            batchIndex: i,
            batchSize: list.length,
            status: res.isError
              ? (errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error')
              : 'ok',
            durationMs: Date.now() - stepStart,
            reqBytes: stepReqBytes,
            resBytes: utf8ByteLength(res),
            contentSummary: summarizeMcpContent(res.content),
            ...(errorKind ? { errorKind } : {}),
            ...(res.isError ? { error: output } : {}),
          });
        }
        results.push({
          index: i,
          tool: step.tool,
          isError: res.isError,
          output,
        });
        if (res.isError) break;
      }
      const isError = results.some(step => step.isError);
      const hasSuccess = results.some(step => !step.isError);
      if (diagEnabled) {
        const failedStep = results.find(step => step.isError);
        const completedCount = results.filter(step => !step.isError).length;
        const skippedCount = list.length - results.length;
        const errKind = failedStep ? classifyErrorKind(failedStep.output, 'tool_error') : undefined;
        updateDiagnosticContext({
          batchSize: list.length,
          completedCount,
          skippedCount,
          ...(isError && hasSuccess ? { statusOverride: 'partial_error' } : {}),
          ...(failedStep ? {
            errorKind: errKind,
            error: `studio_batch failed at step ${failedStep.index} (${failedStep.tool}); ${completedCount} ok, ${skippedCount} skipped`,
          } : {}),
        } as never);
      }
      return {
        isError,
        content: [{ type: 'text' as const, text: JSON.stringify({
          ok: !isError, studio: target, results, skipped: list.length - results.length
        }) }, ...images],
      };
    }
  );

  // --- Image Fast-Path Shortcuts (routes cleanly to port 4130) ---
  registerTool(
    'img_create_or_update',
    '[Image Studio] Upload/update 2D Canvas or 3D WebGL image scene code + auto settings + audit + optional 1-call inspection shots.',
    {
      tabId: z.string().optional(),
      sceneId: z.string().optional(),
      title: z.string().min(1).max(120),
      engine: z.enum(['3d-webgl', '2d-canvas']),
      code: z.string().min(10).max(250_000),
      description: z.string().optional(),
      niche: z.string().optional(),
      tags: z.array(z.string()).optional(),
      settings: z.record(z.unknown()).optional(),
      runAudit: z.boolean().optional(),
      includePixelProbe: z.boolean().optional(),
      inspectionShots: z.array(z.record(z.unknown())).max(10).optional(),
      inspectionPhases: z.array(z.number()).max(4).optional(),
      clearDraftsFolder: z.boolean().optional(),
    },
    async (args) => router.callStudioTool('image', 'create_or_update_image_scene', args)
  );

  registerTool(
    'img_request_inspection',
    '[Image Studio] Capture up to 10 full overview + zoomed close-up inspection JPEGs into drafts/.',
    {
      tabId: z.string().optional(),
      clearFolder: z.boolean().optional(),
      phases: z.array(z.number()).max(4).optional(),
      shots: z.array(z.record(z.unknown())).max(10).optional(),
    },
    async (args) => router.callStudioTool('image', 'request_image_inspection', args)
  );

  registerTool(
    'img_set_status',
    '[Image Studio] Mark an approved image tab `"ready"` for 6K-10K export.',
    { status: z.enum(['in_progress', 'ready']), tabId: z.string().optional() },
    async (args) => router.callStudioTool('image', 'set_image_tab_status', args)
  );

  registerTool(
    'img_list_catalog',
    '[Image Studio] List saved Image Studio catalog entries.',
    { query: z.string().optional(), engine: z.enum(['3d-webgl', '2d-canvas']).optional(), limit: z.number().optional() },
    async (args) => router.callStudioTool('image', 'list_image_catalog', args)
  );

  // --- Video Fast-Path Shortcuts (routes cleanly to port 4120) ---
  registerTool(
    'vid_create_or_update',
    '[Video Studio] Upload/update 3D WebGL or 2D Canvas video scene code + settings + audit + optional 1-call draft inspection pack.',
    {
      tabId: z.string().optional(),
      sceneId: z.string().optional(),
      title: z.string().min(1).max(120),
      engine: z.enum(['3d-webgl', '2d-canvas']),
      code: z.string().min(10).max(250_000),
      description: z.string().optional(),
      niche: z.string().optional(),
      tags: z.array(z.string()).optional(),
      settings: z.record(z.unknown()).optional(),
      runAudit: z.boolean().optional(),
      includePixelProbe: z.boolean().optional(),
      renderDraft: z.boolean().optional(),
      clearDraftsFolder: z.boolean().optional(),
      captureKeyframeStrip: z.boolean().optional(),
      keyframePercents: z.array(z.number().min(0).max(100)).max(8).optional(),
      includeSeamCompare: z.boolean().optional(),
      openDraftsFolder: z.boolean().optional(),
    },
    async (args) => router.callStudioTool('video', 'create_or_update_scene', args)
  );

  registerTool(
    'vid_request_inspection',
    '[Video Studio] Render 480p @ 24fps draft MP4 + 3x3 contact sheet + optional keyframes (<= 10 files).',
    {
      tabId: z.string().optional(),
      clearFolder: z.boolean().optional(),
      draftResolution: z.enum(['360p', '480p']).optional(),
      extraKeyframeIndices: z.array(z.number()).optional(),
    },
    async (args) => router.callStudioTool('video', 'request_video_inspection', args)
  );

  registerTool(
    'vid_set_status',
    '[Video Studio] Mark an approved video tab `"ready"` for 4K export.',
    { status: z.enum(['in_progress', 'ready']), tabId: z.string().optional() },
    async (args) => router.callStudioTool('video', 'set_video_tab_status', args)
  );

  registerTool(
    'vid_list_catalog',
    '[Video Studio] List saved Video Studio catalog entries.',
    { query: z.string().optional(), engine: z.enum(['3d-webgl', '2d-canvas']).optional(), limit: z.number().optional() },
    async (args) => router.callStudioTool('video', 'list_video_catalog', args)
  );

  // --- SVG Fast-Path Shortcuts (routes cleanly to port 4110) ---
  registerTool(
    'svg_create_tab',
    '[SVG Studio] Create a new EPS-10 SVG document tab.',
    { name: z.string().optional(), width: z.number().optional(), height: z.number().optional(), backgroundColor: z.string().optional() },
    async (args) => router.callStudioTool('svg', 'create_document_tab', args)
  );

  registerTool(
    'svg_batch_upsert_layers',
    '[SVG Studio] Insert or update all SVG vector layers & <defs> in ONE single call (backend auto-chunks internally — do NOT split into multiple calls).',
    { tabId: z.string().optional(), defsSvg: z.string().optional(), layers: z.array(z.record(z.unknown())).min(1).max(150) },
    async (args) => router.callStudioTool('svg', 'batch_upsert_layers', args)
  );

  registerTool(
    'svg_apply_lighting',
    '[SVG Studio] Native circular/elliptical gradient on original solid shapes, one overlapping light per shape. No added paths, strips, or raster. Preview apply:false, commit apply:true; refuses unsupported effects without mutation.',
    {
      tabId: z.string().optional(),
      receiverLayerId: z.string().min(1).max(80).optional(),
      receiverLayerIds: z.array(z.string().min(1).max(80)).min(1).max(20).optional(),
      lights: z.array(z.record(z.unknown())).max(16).optional(),
      replaceLights: z.boolean().optional(),
      removeEffectIds: z.array(z.string().min(1)).optional(),
      clearEffects: z.boolean().optional(),
      budget: z.record(z.unknown()).optional(),
      apply: z.boolean().optional(),
    },
    async (args) => router.callStudioTool('svg', 'apply_lighting', args)
  );

  registerTool(
    'svg_project_shadow',
    '[SVG Studio] Independent movable shadow layer using Paper.js: cast (native linear), contact (native ellipse), both (cast plus contact boost). Pass solid receiverLayerId or matching surfaceColor and distinct targetLayerId; optional clipToLayerId. Never bake or fragment receivers.',
    {
      tabId: z.string().optional(),
      source: z.record(z.unknown()),
      receiverLayerId: z.string().min(1).max(80).optional(),
      receiverLayerIds: z.array(z.string().min(1).max(80)).min(1).max(20).optional(),
      shadowId: z.string().min(1).max(80).optional(),
      shadowType: z.enum(['cast', 'contact', 'both']).optional(),
      mode: z.enum(['cast', 'reflection']).optional(),
      baselineY: z.number().optional(),
      baseline: z.record(z.unknown()).optional(),
      lightAngleDeg: z.number().optional(),
      stretch: z.number().optional(),
      direction: z.enum(['down', 'up']).optional(),
      softnessPx: z.number().optional(),
      contact: z.record(z.unknown()).optional(),
      fill: z.string().optional(),
      opacity: z.number().optional(),
      surfaceColor: z.string().optional(),
      softFalloff: z.boolean().optional(),
      contactBoost: z.boolean().optional(),
      clipToLayerId: z.string().optional(),
      clipPolygon: z.array(z.record(z.unknown())).optional(),
      preserveTexture: z.boolean().optional(),
      textureLinesLayerId: z.string().optional(),
      textureDarkenFactor: z.number().optional(),
      replaceShadows: z.boolean().optional(),
      removeEffectIds: z.array(z.string().min(1)).optional(),
      clearEffects: z.boolean().optional(),
      budget: z.record(z.unknown()).optional(),
      apply: z.boolean().optional(),
      targetLayerId: z.string().optional(),
      targetName: z.string().optional(),
      parentId: z.string().optional(),
      insertBelowSource: z.boolean().optional(),
    },
    async (args) => router.callStudioTool('svg', 'project_shadow', args)
  );

  registerTool(
    'svg_carve_shaded_region',
    '[SVG Studio] Pure Paper.js geometric boolean overlay clipping (`intersect` / `subtract`) flush inside any curved/angled host silhouette (ZERO <clipPath>, ZERO overhangs). NOT a light-physics tool — use `svg_apply_lighting` for lights/glows and `svg_project_shadow` for cast/contact shadows.',
    {
      tabId: z.string().optional(),
      host: z.record(z.unknown()),
      overlays: z.array(z.record(z.unknown())).min(1).max(40),
      operation: z.enum(['intersect', 'subtract']).optional(),
      clampToArtboard: z.boolean().optional(),
      targetLayerId: z.string().optional(),
      targetName: z.string().optional(),
      parentId: z.string().optional(),
    },
    async (args) => router.callStudioTool('svg', 'carve_shaded_region', args)
  );

  registerTool(
    'svg_fit_or_align',
    '[SVG Studio] Align, flush-fit, or geometrically clip inner artwork/grids inside a target layer or rounded rect (`clipToTarget: true`, `insetForTargetStroke: true`, ZERO <clipPath>).',
    {
      tabId: z.string().optional(),
      layerId: z.string().optional(),
      innerSvg: z.string().optional(),
      defsSvg: z.string().optional(),
      targetLayerId: z.string().optional(),
      targetRect: z.record(z.unknown()).optional(),
      mode: z.enum([
        'center',
        'centerX',
        'centerY',
        'alignTop',
        'alignBottom',
        'alignLeft',
        'alignRight',
        'flushTop',
        'flushBottom',
        'flushLeft',
        'flushRight',
        'fitInside',
      ]),
      paddingPx: z.number().optional(),
      preserveAspectRatio: z.boolean().optional(),
      insetForTargetStroke: z.boolean().optional(),
      clipToTarget: z.boolean().optional(),
      tagConstraints: z.boolean().optional(),
      outputLayerId: z.string().optional(),
      targetLayerIdOut: z.string().optional().describe('Legacy alias for outputLayerId'),
      parentId: z.string().optional(),
    },
    async ({targetLayerIdOut, ...args}) => router.callStudioTool('svg', 'fit_or_align_to_target', {
      ...args, outputLayerId: args.outputLayerId ?? targetLayerIdOut,
    })
  );

  registerTool(
    'svg_run_audits',
    '[SVG Studio] Run EPS-10 stock audit + seam audit + layout precision audit (`CONTAINMENT_OVERFLOW`, `ROUNDED_CORNER_BLEED`, `FLUSH_EDGE_UNDERFLOW`) on the active SVG document.',
    { tabId: z.string().optional(), layerId: z.string().optional() },
    async (args) => {
      const stock = await router.callStudioTool('svg', 'run_stock_audit', args, { internalReason: 'svg_run_audits' });
      const seams = await router.callStudioTool('svg', 'audit_seams', {
        ...args,
        includeLayoutPrecision: true,
      }, { internalReason: 'svg_run_audits' });
      return {
        isError: stock.isError || seams.isError,
        content: [
          { type: 'text' as const, text: `STOCK AUDIT:\n${stock.content.filter(c => c.type === 'text').map(c => c.text).join('\n')}\n\nSEAM + LAYOUT PRECISION AUDIT:\n${seams.content.filter(c => c.type === 'text').map(c => c.text).join('\n')}` },
        ],
      };
    }
  );

  registerTool(
    'svg_request_inspection',
    '[SVG Studio] Capture up to 10 labeled full & close-up inspection JPEGs for SVG review.',
    {
      tabId: z.string().optional(),
      clearFolder: z.boolean().optional(),
      showRulers: z.boolean().optional(),
      shots: z.array(z.record(z.unknown())).max(10),
    },
    async (args) => router.callStudioTool('svg', 'request_visual_inspection', args)
  );
}
