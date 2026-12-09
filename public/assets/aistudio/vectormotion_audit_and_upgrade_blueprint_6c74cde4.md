# VectorMotion Studio — Deep System Audit, Live Benchmark & EPS-10 Refactor/Upgrade Blueprint

> [!IMPORTANT]
> **STRICT READ-ONLY MODE RESPECTED:** Zero source files in the repository were modified (`git status --short` confirmed clean). Every finding below is backed directly by source-code inspection (Step 1) and live browser execution on the untouched current system (Step 2).

---

## Executive Summary

VectorMotion Studio already possesses an unusually strong mathematical foundation — Paper.js boolean operations, exact 3×3 projective homography (`project_to_quad`), 2-point perspective math (`create_2pt_perspective_box`), centripetal Catmull-Rom tapered ribbons (`spline_path`), lathe-turned 3D profiles (`revolve_profile`), and deterministic Node/Browser auditing (`stockAudit.ts`, `seamAudit.ts`, `layoutPrecisionAudit.ts`).

However, our read-only audit and live 16 MP (`5334×3000`) benchmark uncovered **three severe systemic issues** holding output back from true Adobe Illustrator commercial quality and breaking strict EPS-10 compliance:

1. **Stale Compiled MCP Server (`mcp-server/dist/`):** Antigravity's `mcp_config.json` executes `node mcp-server/dist/index.js` (last compiled **Dec 5**), while `mcp-server/src/tools.ts` was updated **Dec 9**. As a result, the live MCP server is missing **14 existing tools**, injects **obsolete `*_Screen` / `*_Multiply` / `opacity < 1` instructions**, and its `revolve_profile` tool immediately triggers **6 blocking `FAIL` errors** in the frontend's own `run_stock_audit`.
2. **Systemic `<clipPath>` Violations Across 7 Engines + Export:** Under your strict EPS-10 rule (**ZERO `<clipPath>`**, ZERO `opacity < 1`, ZERO blend modes, ZERO `<mask>`, ZERO `<filter>`), **7 vector tools + `exportCleanSvg` actively emit `<clipPath>`**, while `stockAudit.ts` treats `<clipPath>` as a non-blocking info note instead of a blocking `FAIL`.
3. **Specific Geometric, Shading & Performance Ceilings:** `wrap_to_cylinder` cannot wrap tapered forms; `project_to_quad` and `wrap_to_cylinder` strip gradients to flat hex; `revolve_profile` shades with grey-desaturated RGB luminance instead of temperature-shifted lighting; `blend_paths` destroys sharp corners via blind 48-point resampling; `project_shadow` bleeds outside artboard bounds and erases floor textures; `create_water_reflection` ignores Z-order and fades to a single flat hex; and `batch_upsert_layers` / `LeftPanel.tsx` / `capture_inspection_shots` incur severe $O(N^2)$ DOM parsing and `<defs>` cloning overhead.

---

## Step 1 — Deep Read-Only Audit (Architecture, Bugs & Performance)

### 1.1 Complete Tool Inventory & Stale-Build Split

| Subsystem | Implemented in `src/` | Live in `dist/` (Antigravity MCP) | Status & Assessment |
| :--- | :---: | :---: | :--- |
| **Document & Tab Management** (`list/create/switch/rename/delete_tab`, `reorder_tabs`, `set_tab_status`, `batch_update_tabs`) | 8 tools | 5 tools | `reorder_tabs`, `set_tab_status`, `batch_update_tabs` missing in `dist/` |
| **Gallery & Batch Cleanup** (`list/inspect/open/backup/scan_gallery_*`, `batch_gallery_prep`, `batch_patch_documents`, `batch_finalize_tabs`, `bake_layer_opaque`) | 9 tools | 3 tools | 6 newest batch/opaque tools missing in `dist/` |
| **Core SVG Authoring** (`clear_canvas`, `set_artboard`, `set_document_svg`, `upsert_layer`, `batch_upsert_layers`, `get_layer_svg`, `batch_get_layers`, `undo_last`, transform/paint/path/shape/group/reorder/kit) | 28 tools | 28 tools | Works well, but `dist/` lacks `batch_upsert_layers` `defsSvg`/`pruneUnusedDefs`/`deleteLayerIds` |
| **Geometry & Paper.js Engine** (`boolean_path`, `clip_layer_to_artboard`, `round_and_offset`, `project_shadow`, `mirror_and_array`, `expand_stroke`, `sample_path_points`, `check_path_contact`) | 8 tools | 6 tools | `sample_path_points` & `check_path_contact` missing in `dist/` |
| **3D, Perspective & Form Engines** (`create_perspective_box`, `create_2pt_perspective_box`, `get_layer_anchors`, `mount_on_plane`, `project_to_quad`, `spline_path`, `revolve_profile`, `extrude_path`, `wrap_to_cylinder`, `blend_paths`, `create_water_reflection`) | 11 tools | 11 tools | Core geometry math is strong; shading, gradient preservation, & `<clipPath>` need refactor |
| **Alignment & Auditing** (`inspect_scene`, `audit_seams`, `run_stock_audit`, `audit_layout_precision`, `fit_or_align_to_target`, `flatten_for_illustrator`, `export_clean_svg`, `request_visual_inspection`, `capture_tabs_overview`) | 9 tools | 7 tools | `audit_layout_precision` & `fit_or_align_to_target` missing in `dist/`; `dist/` lacks `showRulers`/`showBboxLabels` |
| **Procedural Generators** (`apply_generator` + **orphaned** `runGenerateOrganicAsset`) | 1 tool (+1 dead) | 1 tool | `runGenerateOrganicAsset` (`cloud_bank`, `foliage_cluster`, `water_ripples`) in [vectorToolsEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L1084-L1715) is **630 lines of dead/unregistered code** |
| **TOTAL** | **74 tools** | **60 tools** | **14 existing tools are invisible to Antigravity** because `mcp-server/dist/` is stale |

### 1.2 What Already Works Well (Do NOT Break or Rewrite)

- **Exact Homography & 2-Point Perspective Math:** [solveHomography](file:///d:/Projects/Stock%20Stuido/mcp-server/src/formEngine.ts#L183-L280) and [runCreate2PtPerspectiveBox](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L245-L440) produce razor-sharp vanishing-point convergence with zero seam gaps between faces.
- **Centripetal Catmull-Rom Tapered Splines:** [runSplinePath](file:///d:/Projects/Stock%20Stuido/mcp-server/src/formEngine.ts#L887-L995) (`expandToFilledShape: true`) outputs cusp-free, clean closed ribbons (24 anchors for a full gnarled olive tree trunk).
- **Lathe Silhouette Math in `revolve_profile`:** Monotonic side curves and elliptical foreshortening (`ry = r * sin(pitchDeg)`) in [formEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/formEngine.ts#L1271-L1395) produce accurate 3D vessel profiles.
- **Node-Side Shared Audit Engine (`nodeAuditEngine.ts`) & `exportCleanSvg` Hygiene:** Sharing `stockAudit.ts`, `seamAudit.ts`, and `layoutPrecisionAudit.ts` between browser and Node via [nodeAuditEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/nodeAuditEngine.ts#L1-L105), plus [scrubExportHygiene](file:///d:/Projects/Stock%20Stuido/src/core/export/exportCleanSvg.ts#L39-L92) stripping internal `data-vm-*` metadata and comments, is a clean architecture.
- **Per-Tab WebSocket Serialization & Re-Entrant Mutex:** [StudioWebSocketBridge.runSerializedForTab](file:///d:/Projects/Stock%20Stuido/mcp-server/src/bridge.ts#L299-L360) prevents race conditions across concurrent tab edits.
- **Visual Inspection Ruler & Isolation Renderer:** [computeRulerLayout](file:///d:/Projects/Stock%20Stuido/src/adapters/renderAdapter.ts#L194-L234) and [drawCoordinateRulerOverlay](file:///d:/Projects/Stock%20Stuido/src/adapters/renderAdapter.ts#L241-L360) are well-engineered and non-occluding.

### 1.3 EPS-10 Compliance Audit — Every `<clipPath>` & Opacity Leak Found

Under your **NON-NEGOTIABLE EPS-10 constraint** (ZERO `<clipPath>`, ZERO `opacity < 1`, ZERO `stop-opacity < 1`, ZERO `mix-blend-mode`, ZERO `<mask>`, ZERO `<filter>`), the current codebase has **9 explicit violation sites**:

1. **[stockAudit.ts:1693-1716](file:///d:/Projects/Stock%20Stuido/src/core/audit/stockAudit.ts#L1693-L1716):** Explicitly downgrades `<clipPath>` to a non-blocking `infoSummary` (`CLIP_OR_MASK_COMPLEXITY`) instead of a blocking `FAIL`.
2. **[svgEngine.ts:4191-4320](file:///d:/Projects/Stock%20Stuido/src/core/document/svgEngine.ts#L4191-L4320) & [exportCleanSvg.ts:111](file:///d:/Projects/Stock%20Stuido/src/core/export/exportCleanSvg.ts#L111):** `exportCleanSvg` defaults `clipToArtboard: true`, which injects an `Artboard_Clip` `<clipPath>` onto overflowing layers instead of geometrically intersecting paths to `[0..width, 0..height]`.
3. **[formEngine.ts:1775-1778](file:///d:/Projects/Stock%20Stuido/mcp-server/src/formEngine.ts#L1775-L1778):** `revolve_profile` emits `<clipPath id="${bodyClipId}">` for `materialBands` (and `rimSandwich` instructs agents to wrap contents in `<clipPath>`).
4. **[geometryEngine.ts:1429-1433](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L1429-L1433):** `project_shadow(preserveTexture: true)` emits `<clipPath id="${clipPathId}">` around shadowed texture lines — even though Paper.js is already open inside the same `withPaperScope` block and could trim/intersect those lines geometrically with zero `<clipPath>`.
5. **[geometryEngine.ts:2276-2550](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L2276-L2550):** `clip_layer_to_artboard` still exposes `mode: 'clipPath'` alongside `mode: 'boolean'`.
6. **[vectorToolsEngine.ts:3102-3224](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L3102-L3224):** `create_water_reflection` ALWAYS emits `<clipPath id="..._waterline_clip">` (plus sibling `<clipPath>` for `shadowZones` in `src/`, and translucent `opacity` + `stop-opacity` bands when `opaqueBake: false`).
7. **[layoutAlignEngine.ts:576-625](file:///d:/Projects/Stock%20Stuido/mcp-server/src/layoutAlignEngine.ts#L576-L625):** `fit_or_align_to_target(clipToTarget: true)` emits `<clipPath>`.
8. **[perspectiveMath.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/perspectiveMath.ts#L643-L760):** `mount_on_plane` emits `<clipPath>` for plane-clipped mounted artwork.
9. **[vectorToolsEngine.ts:1023-1067](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L1023-L1067) & [geometryEngine.ts:123-125](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L123-L125):** `blend_paths` still accepts `opacityA` / `opacityB < 1`, and `buildPathElement` emits `opacity="..."` whenever `< 0.999`.

### 1.4 Conflicting Instructions Across 3 Files

| Instruction Source | Current Policy | Conflict |
| :--- | :--- | :--- |
| [instructions.md](file:///C:/Users/eleml/.gemini/antigravity/mcp/vectormotion-studio/instructions.md) (cached from stale `dist/`) | Explicitly tells AI to use `*_Screen`, `*_Multiply`, `mix-blend-mode`, and `opacity="0.22"` | **Direct contradiction** with `stockAudit.ts` (which `FAIL`s all of these) and user's EPS-10 rule |
| [tools.ts:60-123](file:///d:/Projects/Stock%20Stuido/mcp-server/src/tools.ts#L60-L123) (`STUDIO_MCP_INSTRUCTIONS`) & [vectormotion-art-director/SKILL.md](file:///d:/Projects/Stock%20Stuido/.agents/skills/vectormotion-art-director/SKILL.md) | Enforces 100% opaque fills/gradients, **but still recommends `<clipPath>`** for shadows, reflections, `fit_or_align_to_target`, and `rimSandwich` | **Violates** strict ZERO `<clipPath>` EPS-10 policy |
| [stock-vector-artist/SKILL.md](file:///C:/Users/eleml/.gemini/config/skills/stock-vector-artist/SKILL.md) | References legacy `draw_shape` / `VectorCraft` tool names & `4096×2728` canvas | Confuses tool discovery and artboard default (`5334×3000`) |

### 1.5 Performance, Memory & Latency Bottlenecks Identified

| Bottleneck | Exact Code Location | Measured / Structural Impact |
| :--- | :--- | :--- |
| **1. $O(N^2)$ Full SVG Parse/Serialize + Tiny Chunks** | [tools.ts:1208](file:///d:/Projects/Stock%20Stuido/mcp-server/src/tools.ts#L1208) (`MAX_LAYERS_PER_CHUNK = 3`) + [commandBus.ts:1669-1742](file:///d:/Projects/Stock%20Stuido/src/core/commands/commandBus.ts#L1669-L1742) | A single 18-layer `batch_upsert_layers` splits into **6 sequential WebSocket roundtrips**, triggering **~48 full `DOMParser` + `XMLSerializer` cycles**, 6 offscreen `getBBox()` DOM reflows, 6 full `runStockAudit` runs, 6 React full-canvas remounts, and 6 Undo snapshots. |
| **2. `LeftPanel` Clones Entire `<defs>` Into Every Row (DOM ID Collision!)** | [LeftPanel.tsx:91-125, 163](file:///d:/Projects/Stock%20Stuido/src/features/sidebar/LeftPanel.tsx#L91-L125) | Every layer row renders an inline `<svg dangerouslySetInnerHTML={{ __html: `${defsMarkup}${layer.thumbnailMarkup}` }} />`. A 60-layer scene with 40 gradients injects **2,400 duplicate `<linearGradient id="...">` elements** into the live DOM *ahead* of `CanvasStage`, causing global SVG `url(#id)` resolution collisions and massive React re-parse lag on every edit. |
| **3. Heavy 5334×3000 JSDOM Canvas Allocated Per Paper.js Call** | [geometryEngine.ts:70-85](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L70-L85) (`withPaperScope`) | Every `boolean_path`, `spline_path`, `project_to_quad`, `wrap_to_cylinder`, `project_shadow`, and `blend_paths` constructs a fresh `PaperScope` and calls `scope.setup(new scope.Size(5334, 3000))` (allocating a 16 MP virtual canvas) and tears it down. |
| **4. `capture_inspection_shots` Re-Runs `prepareExportSvg` 10× Sequentially** | [commandBus.ts:2709-2825](file:///d:/Projects/Stock%20Stuido/src/core/commands/commandBus.ts#L2709-L2825) + [renderAdapter.ts:825-831](file:///d:/Projects/Stock%20Stuido/src/adapters/renderAdapter.ts#L825-L831) | Capturing 10 inspection shots parses, cleans, normalizes IDs, and re-serializes the exact same immutable `doc.svgString` **10 separate times** sequentially, and rasterizes the full SVG 10 times. |
| **5. `run_stock_audit` & `audit_seams` Still Route Through Browser Main Thread** | [tools.ts:1816-1854](file:///d:/Projects/Stock%20Stuido/mcp-server/src/tools.ts#L1816-L1854) | Even though [nodeAuditEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/nodeAuditEngine.ts) runs both audits in Node in ~5ms, the standalone MCP tools still bounce over WebSocket to the browser and trigger offscreen `mountOffscreenSvgForDoc` layout reflows. |
| **6. Unbounded Multi-MB Undo Heap** | [useStudioStore.ts:868](file:///d:/Projects/Stock%20Stuido/src/store/useStudioStore.ts#L868) (`MAX_HISTORY = 150`) | Stores up to **150 full `StudioDocument` clones per tab** (including full `svgString`). With 8–10 tabs of 1 MB SVGs, undo history alone consumes **~1.2 GB of JS heap**. |
| **7. Double `getBBox()` Reflows in `CanvasStage`** | [CanvasStage.tsx:366, 403](file:///d:/Projects/Stock%20Stuido/src/features/canvas/CanvasStage.tsx#L363-L418) | `refreshThumbnailBBoxes` calls `gEl.getBBox()` twice per layer plus `svgEl.getCTM()` / `gEl.getCTM()` on every SVG update, and `inspect_scene` returns **1,801 lines of JSON** for just 22 layers. |

---

## Step 2 — Live Benchmark Test Evidence (Zero Code Changes)

We ran Vite (`http://localhost:3000/`) against the live untouched MCP server (`ws://localhost:4110`) and built a complex 16 MP (`5334×3000`, 22-layer) commercial scene — **"Mediterranean Cliffside Lighthouse Golden Hour"** — exercising `batch_upsert_layers`, `revolve_profile`, `wrap_to_cylinder`, `create_2pt_perspective_box`, `project_to_quad`, `spline_path`, `blend_paths`, `project_shadow`, `create_water_reflection`, `run_stock_audit`, `audit_seams`, and `request_visual_inspection`.

````carousel
![01 Full Scene Overview — 5334×3000 Benchmark](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/01_full_scene.jpg)
<!-- slide -->
![02 Lighthouse Detail — wrap_to_cylinder overhang & flat stripes on tapered tower](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/02_lighthouse_tower_detail.jpg)
<!-- slide -->
![03 Harbor Cafe — crisp 2-point perspective & project_to_quad arches, flat window fills & 8 false-positive miter defects](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/03_harbor_cafe_2pt_perspective.jpg)
<!-- slide -->
![04 Sailboat & Water Reflection — Z-order painted over foreground terrace/amphora + flat blue fadeColor mismatch + clipPath](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/04_sailboat_and_water_reflection.jpg)
<!-- slide -->
![05 Foreground Terrace & Amphora Shadow — shadow erases tile grout lines & bleeds 32px past y=3000](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/05_amphora_shadow_terrace.jpg)
<!-- slide -->
![06 Lighthouse Beacon Blend — blend_paths destroyed sharp quad corners into rounded blobby pills](/C:/Users/eleml/.gemini/antigravity/brain/4415abd6-96da-4a45-9650-719ed145c046/benchmark-shots/06_lighthouse_beacon_blend.jpg)
````

### Live Benchmark Findings (Hard Evidence)

| Tool / Stage | Observed Live Behavior & Exact Defects |
| :--- | :--- |
| **`batch_upsert_layers` (4 layers)** | Split 4 layers into **`chunksExecuted: 2`** (`MAX_LAYERS_PER_CHUNK=3`), executing 2 full roundtrips + 2 audits + 2 DOM remounts. |
| **`revolve_profile` (Tower & Amphora)** | **Immediate `run_stock_audit` `FAIL` (6 blockers):** live `dist/` emitted `opacity="0.28"`, `opacity="0.52"`, and `style="mix-blend-mode: screen"` (`*_Highlight_Screen`). Visually, its luminance-only `tintHex` ramp shaded the sunlit limestone tower with muddy neutral gray (`#756E65`) instead of cool atmospheric violet-slate. |
| **`wrap_to_cylinder` (Lighthouse Stripes)** | **Geometric overhang & flat paint (Shot 02):** Only models a constant radius (`r=124`), so the top red band protrudes +24px into mid-air outside the tapered tower (`r=100`) while the bottom band stops short of `r=152`. Also strips gradients to flat `#c4533c`, looking pasted-on. |
| **`create_2pt_perspective_box` + `project_to_quad` (Harbor Café)** | **Perspective geometry is razor-sharp (Shot 03)** — arches, shutters, and mullions converge accurately to `vpLeft`/`vpRight`. **Walls hit:** (a) Paper.js strips `url(#gradient)` fills to flat solid hex, leaving windows/shutters flat; (b) `audit_seams` fired **8 false-positive `MITER_STEP_MISMATCH` defects** because the projected cornice strip shares `x=2995` with the wall corner. |
| **`blend_paths` (Lighthouse Beacon)** | **Corner destruction & path bloat (Shot 06):** Feeding two crisp 4-vertex quads produced 7 wavy, melted hot-dog shapes with 16 five-decimal-place cubic curves per step because `runBlendPaths` blindly resamples to 48 uniform points + `simplify(0.6)`. |
| **`create_water_reflection` (Sailboat)** | **3 defects (Shot 04):** (a) Auto-upserted at the top of the SVG stack, painting the water reflection *over* the foreground terrace wall and amphora; (b) emitted `<clipPath id="BG_Sailboat_Reflection_waterline_clip">` (violating strict ZERO `<clipPath>`); (c) fading all pixels toward one flat `fadeColor` (`#203F64`) turned bright golden sail reflections into a harsh dark-blue cutout over warm sunlit water. |
| **`project_shadow` (Terracotta Amphora)** | **3 defects (Shot 05):** (a) Projected shadow extended **32px outside the artboard** (`bottom = 3032.55`, triggering `audit_seams` HIGH `OUT_OF_BOUNDS`); (b) completely erased the floor tile grout lines underneath; (c) outer stop matched a single `surfaceColor` (`#CC9370`), leaving a visible seam against the gradient floor. |
| **`spline_path` (Olive Tree Trunk)** | **Clean 24-anchor closed tapered ribbon**, fast and accurate — *except* using `parentId + targetLayerId` wrapped the single `<path>` in a child `<g>`, triggering `run_stock_audit` `WARN: REDUNDANT_WRAPPER_OR_LOOSE_SHADOW` (same bug on `project_shadow`). |
| **Hand-Authored Organic & Architectural Detail** | Look at Shot 01: the olive canopy, pink bougainvillea, cypress cones, and 4-polygon cliff read as **"AI-looking stacked smooth shapes"** because an LLM typing raw SVG coordinates token-by-token cannot realistically author 120 interlocking backlit olive leaves, individual terracotta roof tile courses, weathered limestone crevices, or tight ambient-occlusion shadow slivers cleanly inside a single call. |

---

## Step 3 — Complete Refactor & Upgrade Blueprint

### 3.1 True Ceiling Assessment: How Far Can a 100% Opaque, ZERO-`<clipPath>` EPS-10 Engine Go?

**No — what we saw in Step 2 is NOWHERE NEAR the ceiling of a 100% opaque, ZERO-`<clipPath>` EPS-10 engine.**

In Adobe Illustrator commercial microstock (top-selling editorial landscapes, architectural scenes, product illustrations, and botanical vectors on Adobe Stock / Shutterstock), the absolute highest-earning files are built using **pure closed Bézier paths + multi-stop opaque gradients + Pathfinder Intersect/Subtract (boolean-clipped shading planes) + Blend-Tool stepped contours** — with **ZERO transparency, ZERO blend modes, and ZERO clipping masks**.

The visual leap from "stacked AI primitives" (Shot 01) to "Illustrator editorial artwork" comes from **four geometric/shading techniques that are 100% EPS-10 native**:

1. **Boolean-Interlocked Form Shading (Illustrator Pathfinder Divide/Intersect):** Instead of stacking unclipped polygons or `<clipPath>` masks, every cast shadow, sunlit bevel, window recess, rock crevice, and surface texture seam is **mathematically intersected** against its host silhouette into clean, flush, closed `<path>` pieces with zero overhang and zero `<clipPath>`.
2. **Temperature-Shifted Atmospheric Color Modeling:** Real golden-hour / studio Illustrator art shifts shadow hue toward cool ambient sky/bounce tones and highlights toward warm key-light tones (never linear grey RGB dimming), with secondary bounced rim light on shadow edges.
3. **High-Density Interlocking Micro-Detail (Botanical, Architectural, Geological):** Individual backlit leaf clusters, perspective roof tile courses, recessed window frames with sill shadows, and stratified rock facets generated deterministically in Node (Paper.js) rather than hand-typed as 3-lobe blobs.
4. **Smooth Corner-Preserving Multi-Stop Blends (Illustrator Object → Blend):** Stepping 8–16 opaque closed paths with perceptual color ramps creates true painterly volumetric transitions (light beams, soft atmospheric haze, ceramic glow, organic cheek/petal shading) that open as 100% pure editable vectors in Illustrator EPS-10.

---

### 3.2 Bug Fixes, Cleanup & Performance Refactor (Phase 1 — Foundation First)

Before adding any new creative tools, we should execute a clean, zero-regression stabilization and performance refactor:

#### A. Build, MCP Sync & Strict EPS-10 Compliance Gate
1. **Rebuild & Auto-Sync `mcp-server/dist/` (or point stdio config to `tsx` / add build check):** Eliminate the 14-tool drift and stale `instructions.md` immediately so Antigravity always runs the live `src/` tools and strict opaque EPS-10 instructions.
2. **Unify All 3 Instruction Sources** (`STUDIO_MCP_INSTRUCTIONS`, `vectormotion-art-director/SKILL.md`, and remove/align stale `stock-vector-artist` references) around one exact contract: **100% opaque `#RRGGBB` + 100% opaque `<linearGradient>`/`<radialGradient>` (`stop-opacity="1"`), STRICTLY ZERO `<clipPath>`, ZERO `opacity < 1`, ZERO `mix-blend-mode`, ZERO `<mask>`, ZERO `<filter>`, default `5334×3000`.**
3. **Make `<clipPath>` a Blocking `FAIL` in [stockAudit.ts](file:///d:/Projects/Stock%20Stuido/src/core/audit/stockAudit.ts#L1693-L1716):** Promote `<clipPath>` / `clip-path="..."` from `infoSummary` to a blocking `FAIL` (`EPS10_CLIP_PATH_BANNED`), and update [exportCleanSvg.ts](file:///d:/Projects/Stock%20Stuido/src/core/export/exportCleanSvg.ts) / [prepareExportSvg](file:///d:/Projects/Stock%20Stuido/src/core/document/svgEngine.ts#L4191) to **never inject `Artboard_Clip` `<clipPath>`** (instead relying on geometric Paper.js artboard clipping during authoring/finalization).
4. **Remove All Remaining `<clipPath>` & `opacity < 1` Emitters Across All 7 Engines:**
   - `revolve_profile` ([formEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/formEngine.ts)): Replace `materialBands` `<clipPath>` with exact Paper.js `band.intersect(bodyPath)` closed paths! Replace `rimSandwich` `<clipPath>` advice with geometric intersection (`boolean_path` intersect) + `frontRimLipSvg`.
   - `project_shadow` ([geometryEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L1426-L1434)): In `preserveTexture: true`, replace `<clipPath>` with exact Paper.js geometric clipping of texture seams/grout paths directly against the shadow silhouette (already open in the same Paper scope!) AND auto-clamp projected shadows to `[0..artboard.width, 0..artboard.height]` via Paper.js intersection so shadows never bleed off-canvas.
   - `create_water_reflection` ([vectorToolsEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L3090-L3225)): Replace `waterline_clip` and `shadowZones` `<clipPath>` wrappers with pure Paper.js geometric clipping (`intersect` against `[0, waterlineY, artW, artH - waterlineY]` and `shadowZone` polygons), remove the legacy `opaqueBake: false` translucent branch, and auto-insert the reflection layer immediately below `sourceLayerId`.
   - `fit_or_align_to_target` ([layoutAlignEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/layoutAlignEngine.ts#L576-L625)) & `mount_on_plane` ([perspectiveMath.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/perspectiveMath.ts)): Replace `clipToTarget` / plane `<clipPath>` hoisting with Paper.js geometric `intersect` clipping against the target silhouette/rounded-rect/quad.
   - `clip_layer_to_artboard` ([geometryEngine.ts](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L2276-L2550)): Remove `mode: 'clipPath'`, making exact Paper.js geometric `'boolean'` clipping the sole path.
   - `blend_paths` ([vectorToolsEngine.ts:1023](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L1023)) & `buildPathElement`: Enforce opaque `opacity = 1` strictly (strip `opacityA`/`opacityB < 1`).

#### B. Audit False-Positive & Tool Bug Fixes
1. **Fix `MITER_STEP_MISMATCH` False Positives in [seamAudit.ts](file:///d:/Projects/Stock%20Stuido/src/core/audit/seamAudit.ts):** Ignore projected trim/cornice/facade overlays sharing an X corner with their parent wall box when one shape is strictly contained vertically inside the other's wall span (eliminating all 8 false positives seen on `Hero_Harbor_Cafe`).
2. **Fix `REDUNDANT_WRAPPER_OR_LOOSE_SHADOW` Self-Contradiction:** Either allow named semantic child layers created by tool helpers (`*_Shadow`, `*_Trunk`, etc.) inside a parent `<g>`, OR offer an `appendToLayerId` mode on `project_shadow` / `spline_path` / `boolean_path` so single paths merge cleanly into their owning semantic group without creating single-child wrapper `<g>` nodes.
3. **Fix `LOOSE_ROOT_FRAGMENT` Terrain False Positives in [stockAudit.ts](file:///d:/Projects/Stock%20Stuido/src/core/audit/stockAudit.ts):** Treat wide terrain/ground/cliff/horizon layers (`Midground_*`, `Ground_*`, `Terrain_*`, or width > 40% of artboard) like backdrops for overlap checks so buildings/props sitting on a cliff aren't flagged as "ungrouped fragments".
4. **Fix `blend_paths` Corner Destruction ([vectorToolsEngine.ts:978-1068](file:///d:/Projects/Stock%20Stuido/mcp-server/src/vectorToolsEngine.ts#L978-L1068)):** When both paths have identical topology/corner counts (e.g., two 4-vertex quads or matched Bézier anchor counts), interpolate vertices & cubic handles **directly 1-to-1** (preserving razor-sharp corners and clean 4-point paths!). Only fall back to uniform resampling when topologies differ — and preserve sharp corner angles (`< 155°`) instead of running destructive `simplify(0.6)`.
5. **Delete or Refactor Dead `runGenerateOrganicAsset` Code:** Remove the 630 lines of unreachable, opacity-using dead code in `vectorToolsEngine.ts` (replacing it cleanly in Phase 2 Upgrade D with a strict opaque EPS-10 organic engine).

#### C. Performance & Memory Refactor (Estimated 5×–10× Speedup)
1. **Single-Pass `batch_upsert_layers` DOM Mutation ([commandBus.ts:1661-1743](file:///d:/Projects/Stock%20Stuido/src/core/commands/commandBus.ts#L1661-L1743) + [tools.ts:1208](file:///d:/Projects/Stock%20Stuido/mcp-server/src/tools.ts#L1208)):**
   - Parse `doc.svgString` **ONCE**, apply `defsSvg` + all `layers` + `deleteLayerIds` + `removeDefIds`/`pruneUnusedDefs` in memory on the single DOM tree, and serialize **ONCE** (turns $O(N^2)$ into $O(N)$!).
   - Raise `MAX_LAYERS_PER_CHUNK` from `3` to `15` (keeping the byte guard at `250 KB`), eliminating 80% of WebSocket roundtrips and redundant undo/audit/render cycles.
   - Defer inline `runStockAudit` on intermediate chunks — run it ONLY once on the final chunk, and compute bboxes/audits in Node (`nodeAuditEngine.ts`) instead of forcing offscreen browser `getBBox()` reflows on every write!
2. **Fix `LeftPanel.tsx` `<defs>` Cloning & Global DOM ID Collisions ([LeftPanel.tsx:91-125](file:///d:/Projects/Stock%20Stuido/src/features/sidebar/LeftPanel.tsx#L91-L125)):**
   - Stop injecting `${defsMarkup}` into every single 28×28 sidebar thumbnail `<svg>`. Instead, either render thumbnails via a single shared hidden `<svg id="__vm_shared_defs">` + namespaced/referenced rendering, OR rasterize lightweight cached `data:` / canvas thumbnails throttled via `requestIdleCallback` (zero DOM ID collisions, ~90% fewer DOM nodes!).
3. **Reuse Lightweight Pooled Paper.js Scope ([geometryEngine.ts:70-85](file:///d:/Projects/Stock%20Stuido/mcp-server/src/geometryEngine.ts#L70-L85)):**
   - Paper.js math does not need a 5334×3000 backing canvas per call! Reuse a single lightweight `1×1` pooled `PaperScope` and call `scope.project.clear()` in `finally` (saves ~15–40ms and tens of MB of GC churn per geometry call).
4. **Move `run_stock_audit` & `audit_seams` to Node-First Execution ([tools.ts:1816-1854](file:///d:/Projects/Stock%20Stuido/mcp-server/src/tools.ts#L1816-L1854)):**
   - Fetch `get_document_svg` once (or cache the latest SVG hash in the bridge) and run `analyzeProjectSvgInNode` directly in Node (~5ms, zero browser main-thread lockup).
5. **Cache Prepared SVG Once Per `capture_inspection_shots` Batch ([renderAdapter.ts:825](file:///d:/Projects/Stock%20Stuido/src/adapters/renderAdapter.ts#L825)):**
   - Run `prepareExportSvg` **once** before the 10-shot loop (and reuse the rasterized base `HTMLImageElement` for non-isolated crops where resolution permits), cutting 10-shot inspection time by 60–75%.
6. **Cap History Heap & Remove Double `getBBox()` Calls:**
   - Bound `MAX_HISTORY` by memory budget (e.g., max 40 snapshots or 25 MB per tab) in [useStudioStore.ts](file:///d:/Projects/Stock%20Stuido/src/store/useStudioStore.ts#L868), eliminate the duplicate `gEl.getBBox()` call in [CanvasStage.tsx:403](file:///d:/Projects/Stock%20Stuido/src/features/canvas/CanvasStage.tsx#L403), and add a `compact: true` default on `inspect_scene` so 22 layers return ~120 lines instead of 1,801.

---

### 3.3 High-Impact Quality Upgrades (Phase 2 — Jumping 2–3 Levels to Illustrator Grade)

After Phase 1 makes the engine fast, clean, and 100% `<clipPath>`-free, these **5 targeted upgrades** directly eliminate every "AI/flat-stacked" ceiling observed in Step 2:

#### Upgrade 1: Geometric Clip-Shading & Form-Carving (`carve_shaded_region` / Multi-Shape Paper.js Boolean Clipper)
- **What ceiling it breaks:** Right now, `boolean_path` unites all inputs into ONE monochrome path, so you cannot clip a multi-element shading group (cast shadow + darkened tile grout + sunlit rim strip + inner bevel) cleanly inside a host silhouette without `<clipPath>`.
- **How it works:** Accepts a `host` silhouette (`layerId` or `d`) + an array of `overlays` (`[{ d | svg, fill, defsSvg? }]`) and computes exact Paper.js `overlay.intersect(host)` (or `subtract`) **per individual overlay element**, preserving each element's own `fill="url(#...)"` or `#RRGGBB` and emitting pure closed `<path ... Z>` elements with exact shared borders!
- **100% EPS-10 Proof:** Emits ONLY closed `<path d="... Z">` with 100% opaque fills/gradients — **ZERO `<clipPath>`, ZERO `opacity < 1`, ZERO seam gaps**.
- **Zero-Regression Guarantee:** Brand-new standalone helper (`carve_shaded_region`) that shares Paper.js internals with `boolean_path`; existing `boolean_path` stays untouched.

#### Upgrade 2: Temperature-Aware Material Lighting & Perceptual Gradient Ramps (Upgrading `revolve_profile`, `create_2pt_perspective_box`, & `blend_paths`)
- **What ceiling it breaks:** Eliminates the muddy neutral-gray shadows seen on `Lighthouse_Tower_Revolve` (Shot 02) and flat 2-color linear RGB banding in `blend_paths` (Shot 06).
- **How it works:**
  - Add an optional `lightingMood` / `{ keyLightHex, ambientShadowHex, bounceHex }` parameter to `revolve_profile` and `create_2pt_perspective_box`: converts `baseColor` to HSL/OKLab, shifts lit stops warm toward `keyLightHex`, shifts core shadow stops cool toward `ambientShadowHex`, and adds a subtle reflected `bounceHex` rim stop at 92–100% — matching hand-painted Illustrator lighting!
  - Upgrade `blend_paths` with `colorStops: string[]` (multi-stop OKLab color interpolation) + corner-preserving 1-to-1 topology morphing + `order: 'AtoB' | 'BtoA'` so 10–16 opaque steps act as a **100% EPS-10 Illustrator Blend-Tool volumetric shader** (soft light cones, smooth atmospheric gradients, sculpted cheeks/petals/ceramics).
- **100% EPS-10 Proof:** Outputs only 100% opaque `#RRGGBB` stops and closed paths (`stop-opacity="1"`, `opacity="1"`).
- **Zero-Regression Guarantee:** All new parameters are optional with safe backward-compatible defaults.

#### Upgrade 3: Tapered Profile Wrapping (`wrap_to_profile`) & Gradient-Preserving Perspective Warps
- **What ceiling it breaks:** Fixes the protruding red lighthouse stripes in Shot 02 (`wrap_to_cylinder` constant-radius bug) AND fixes flat monochrome projected windows/facades in Shot 03 (`project_to_quad` stripping gradients).
- **How it works:**
  - Extend `wrap_to_cylinder` with an optional `profile: [{ y, r }]` (or `topRadius` + `bottomRadius`) matching `revolve_profile` stations so wrapped stripes, windows, masonry, and labels conform **to the exact tapered `r(y)` silhouette** with 0px overhang!
  - Add **cylindrical shading modulation** (`applyCylindricalShading: true` + `lightSide` + `ambientShadowHex`) to `wrap_to_cylinder` so wrapped bands automatically receive matching left-to-right cylindrical `<linearGradient>` shading instead of flat stickers!
  - Preserve `url(#gradId)` fills in `project_to_quad` and `wrap_to_cylinder` by reading the raw SVG element's `fill` attribute before Paper.js import AND transforming `userSpaceOnUse` gradient endpoints `(x1,y1)->(x2,y2)` through the homography/cylinder map into cloned namespaced `<defs>`!
- **100% EPS-10 Proof:** Emits pure closed cubic Bézier `<path>` + opaque `<linearGradient>`/`<radialGradient>` (zero `fx`/`fy` offset, zero `<clipPath>`).
- **Zero-Regression Guarantee:** Additive optional parameters; existing constant-radius `wrap_to_cylinder` and solid-fill `project_to_quad` calls behave identically (just cleaner).

#### Upgrade 4: Deterministic Illustrator-Grade Organic & Architectural Detail Generators (Strict 100% Opaque EPS-10)
- **What ceiling it breaks:** Solves the single biggest "AI-looking" visual gap visible in Shot 01 — replacing 3-lobe canopy blobs, featureless roofs, smooth cones, and 4-polygon cliffs with rich, interlocking commercial vector detail without burning 15,000 LLM output tokens on hand-typed coordinates.
- **How it works (3 focused, deterministic seeded Paper.js tools):**
  1. **`generate_botanical_cluster`:** Generates 3–4 depth-ordered opaque layers (`deep_core` -> `mid_clusters` -> `individual_silhouette_leaves` -> `backlit_sun_rim_leaves`) for **olive/oak/pine/cypress/bougainvillea/palm** foliage along a user-supplied guide contour or branch spline — crisp individual curved leaf silhouettes with negative-space sky gaps and dappled golden-rim accents!
  2. **`generate_surface_detail`:** Generates perspective-mapped **terracotta roof tile courses**, **weathered ashlar/cobble stone masonry**, **wood deck planks/seams**, or **shutter louvers** directly inside any `targetQuad` (using `solveHomography`!) or clipped geometrically via Paper.js inside any `hostLayerId` — with per-tile subtle hue/value variation and micro-shadow underside edges!
  3. **`generate_terrain_strata`:** Given a ridge contour spline and sun direction, carves interlocking sunlit cliff faces, jagged stratified rock ledges, shadow crevices, and rim highlights cleanly intersected inside the cliff silhouette.
- **100% EPS-10 Proof:** 100% closed opaque Bézier paths & opaque multi-stop gradients; ZERO `<clipPath>`, ZERO `opacity < 1`, ZERO `<pattern>` paint servers, ZERO `<use>`/`<symbol>` (every motif is expanded inline as clean vector paths!).
- **Zero-Regression Guarantee:** Purely additive new tools; replaces the dead unregistered `runGenerateOrganicAsset`.

#### Upgrade 5: Context-Aware, `<clipPath>`-Free Water Reflection (`create_water_reflection` v2)
- **What ceiling it breaks:** Fixes all 3 Shot 04 defects (`<clipPath>` violation, Z-order painting over foreground, and flat dark-blue reflection mismatch over warm golden sunlit water).
- **How it works:**
  - Replace `waterline_clip` `<clipPath>` with exact Paper.js geometric clipping at `y >= waterlineY` and `[0..artW, 0..artH]`.
  - Accept `fadeGradient: { topColor, bottomColor }` (or horizontal `sunPathX` + `sunPathColor`) so reflected shapes blend smoothly into the **actual local water color** (golden-peach near the sun path, deep Mediterranean blue away from it!).
  - Auto-position the reflection layer directly **below** the lowest `sourceLayerId` in SVG stacking order (never on top of foreground props!).
- **100% EPS-10 Proof:** 100% opaque closed wave-warped paths, zero `<clipPath>`, zero `opacity < 1`, zero blend modes.
- **Zero-Regression Guarantee:** Keeps existing parameter names compatible while upgrading internal clipping, Z-order, and optional `fadeGradient`.

---

### 3.4 Phased Execution Roadmap (Small, Testable Milestones)

| Milestone | Scope | Verification Gate (Browser + Automated Tests) |
| :--- | :--- | :--- |
| **Phase 1A — Build Sync & Zero-`<clipPath>` Gate** | Rebuild `mcp-server/dist/` (or wire live build), unify strict EPS-10 instructions, promote `<clipPath>` to blocking `FAIL` in `stockAudit.ts`, remove `Artboard_Clip` injection from `exportCleanSvg.ts`. | `npm test` passes; `list_document_tabs` & all 74 tools live in MCP; `run_stock_audit` immediately catches any `<clipPath>` as `FAIL`. |
| **Phase 1B — Core Engine EPS-10 & Bug Cleanup** | Remove `<clipPath>` & `opacity < 1` from `revolve_profile`, `project_shadow`, `create_water_reflection`, `fit_or_align_to_target`, `mount_on_plane`, `clip_layer_to_artboard`, `blend_paths`; auto-clamp `project_shadow` to artboard; fix `blend_paths` corner preservation; fix `seamAudit` miter false positives & `stockAudit` terrain/wrapper false positives; delete dead `runGenerateOrganicAsset`. | Unit tests verify 0 `<clipPath>` & 0 `opacity < 1` across every tool output; re-running lighthouse/amphora/beacon/cafe tools in browser yields **0 FAIL / 0 WARN / 0 false-positive seam defects**. |
| **Phase 1C — Performance & DOM Stability Refactor** | Single-pass `batch_upsert_layers` + larger chunk limit (`15`), fix `LeftPanel.tsx` `<defs>` duplication/ID collision, pool `withPaperScope` (`1×1` scope), Node-first `run_stock_audit`/`audit_seams`, single-prep `capture_inspection_shots`, cap `MAX_HISTORY`, remove duplicate `getBBox()` & add compact `inspect_scene`. | Benchmark a 30-layer batch insert + 10-shot inspection in browser: measure before/after latency & verify zero gradient ID flicker in `CanvasStage`. |
| **Phase 2A — Boolean Clip-Shading + Temperature Lighting** | Add `carve_shaded_region` (multi-overlay Paper.js geometric clip-shading), upgrade `revolve_profile` / `create_2pt_perspective_box` with temperature-shifted lighting mood ramps, and upgrade `blend_paths` with multi-stop OKLab ramps. | Visual browser check on turned vessels, clipped tile shadows, and volumetric light cones with **0 `<clipPath>`** and **0 FAIL / 0 WARN**. |
| **Phase 2B — Tapered Wrapping, Gradient Warp & Water v2** | Add tapered `profile` + cylindrical shading to `wrap_to_cylinder`, preserve transformed gradients in `project_to_quad`/`wrap_to_cylinder`, and ship `<clipPath>`-free Z-ordered `create_water_reflection` v2 with local `fadeGradient`. | Visual browser check on tapered lighthouse stripes, shaded 2-point windows, and golden-water sailboat reflection. |
| **Phase 2C — Deterministic Organic & Surface Detail Engines + Final Benchmark** | Ship `generate_botanical_cluster`, `generate_surface_detail` (roof tiles, stone masonry, planks), and `generate_terrain_strata` (all 100% opaque EPS-10, zero `<clipPath>`). Re-generate the exact **"Mediterranean Cliffside Lighthouse Golden Hour"** benchmark scene and compare side-by-side against Step 2 screenshots! | Side-by-side visual comparison proves 2–3× jump in Illustrator-grade detail, cohesive shading, **0 FAIL / 0 WARN / 0 `<clipPath>`**, and passes `export_clean_svg` + `audit-eps10.mjs` compatibility checks. |

---

> [!NOTE]
> **Ready for Your Approval:** Please review this blueprint and confirm:
> 1. Do you approve enforcing **STRICTLY ZERO `<clipPath>`** as a blocking `FAIL` in `stockAudit.ts` and removing `<clipPath>` from all 7 tools + `exportCleanSvg` (replacing every one with exact Paper.js geometric intersection)?
> 2. Should we proceed with **Phase 1A -> 1B -> 1C** first (stabilize, fix bugs, sync `dist/`, boost speed) and verify in the browser before starting **Phase 2A -> 2B -> 2C** (high-impact quality upgrades)?
