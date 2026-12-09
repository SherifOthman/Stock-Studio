---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow (v2.0)

Operate **VectorMotion Studio** strictly in **pure Adobe Illustrator Vector Mode** (commercial Adobe Stock, Freepik & Shutterstock SVG / `.AI` / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & Default 16 MP Stock Artboard
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Default 16 MP stock-safe artboard (`5334×3000`, `16:9-4k`) unless the user explicitly asks for a different aspect ratio:**
  - Landscape 16:9 (Default): `16:9-4k` = **`5334×3000`** (~16.0 MP)
  - Classic 3:2 Stock: `3:2-stock` = **`5000×3334`** (~16.67 MP)
  - Standard 4:3: `4:3-4k` = **`4800×3600`** (~17.28 MP)
  - Square 1:1: `1:1-3k` = **`4000×4000`** (16.0 MP)
  - Portrait 9:16: `9:16-4k` = **`3000×5334`** (~16.0 MP)

## 2. Strict 100% Opaque EPS-10 Rules & ZERO `<clipPath>` Discipline
- **Full Artistic Freedom (100% Opaque Pure Vector, ZERO `<clipPath>`):** Author crisp Bézier paths, temperature-shifted gradients, sculpted shadows, and rich textures using **ONLY 100% opaque `#RRGGBB` fills/strokes and 100% opaque `<linearGradient>` / `<radialGradient>` (`stop-opacity="1"`)**.
- **HARD BANS (`run_stock_audit` = `FAIL`, `export_clean_svg` = HARD-BLOCKED):**
  - ZERO live transparency: `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`, `#RGBA`, `#RRGGBBAA`, or `transparent`.
  - ZERO CSS `mix-blend-mode` (`screen`, `multiply`, `overlay`, etc.) and ZERO legacy `*_Screen` / `*_Multiply` markers.
  - ZERO `<clipPath>` / `clip-path` (ALL clipping uses pure Paper.js boolean intersection), ZERO `<filter>` / `<fe*>`, ZERO `<mask>`, ZERO embedded `<image>`, and ZERO live `<text>` / `<tspan>`.
  - ZERO `<use>`, `<symbol>`, or `<pattern>` paint servers (expand repeated motifs into plain inline vector paths — `data-vm-pattern="true"` seamless-pattern metadata is separate and allowed).
  - ZERO unclosed filled `<path>` (always end with `Z`; set `fill="none"` for open strokes), ZERO `stroke="url(#...)"`, and NEVER offset `<radialGradient>` `fx`/`fy` from `cx`/`cy` (always omit `fx`/`fy`).
- **5 Opaque EPS-10 Lighting & Shadow Craft Rules (Mandatory):**
  1. **No Floating Glow Discs (Baked Surface Glow):** Bake warm/cool light directly into the receiving surface's own `<radialGradient gradientUnits="userSpaceOnUse">` centered on the light source (`cx`, `cy`, `r`, zero `fx`/`fy`). Split multi-pane windows along mullions so each pane carries its own baked radial gradient.
  2. **Geometric Texture Darkening Under Shadows:** Match outer shadow gradient stops to the local surface hex. When a shadow crosses planks/tiles/seams, call `project_shadow(preserveTexture: true, textureLinesLayerId: "<seams-only-layer>")` — Paper.js trims & darkens intersecting lines with ZERO `<clipPath>`.
  3. **No Flat Slab Shadows Over Water Reflections:** Darken reflections directly inside `create_water_reflection(..., shadowZones: [...])` (Paper.js geometric intersection, ZERO `<clipPath>`) instead of placing dark opaque slabs over water.
  4. **Strict Artboard Bounds (Geometric Trimming):** Keep all geometry inside `[0..width, 0..height]`; trim any overflows via `clip_layer_to_artboard` (pure Paper.js boolean intersection, ZERO `<clipPath>`).
  5. **Warm-Key / Cool-Shadow Color Temperature:** Avoid muddy grey darkening. Use `lightingMood` presets (`'golden-hour' | 'cool-daylight' | 'overcast' | 'studio-warm' | 'moonlight'`) or custom `{ keyLightHex, ambientShadowHex, bounceHex }` and multi-stop OKLab ramps so sunlit planes glow warm and shadows shift cool with bounce fill.

## 3. Illustrator-Grade Craft Playbook (Phase 2 Toolkit)
Combine these deterministic, 100% opaque EPS-10 engines instead of drawing flat stacked primitives:
- **Multi-Overlay Geometric Clip-Shading (`carve_shaded_region`):** Pass any closed `host` silhouette + an array of oversized shadow, terminator, bounce-light, and rim-highlight `overlays` (solid `#RRGGBB` OR `url(#...)` gradients) to intersect or subtract flush inside the host via Paper.js with ZERO `<clipPath>` and automatic artboard clamping.
- **Temperature-Shifted 3D Vessels & Architecture (`revolve_profile`, `create_2pt_perspective_box`):** Pass `lightingMood` (and `lightSide`) to generate warm-key / cool-shadow / bounce-lit cylindrical and architectural gradients automatically. Use `materialBands` and `rimSandwich` for turned vessels; pass `backdropColor` for opaque glass; group vessel + contents + shadow under one `parentId`.
- **Tapered Wrapping & Gradient-Preserving Perspective (`wrap_to_cylinder`, `project_to_quad`):**
  - `wrap_to_cylinder` supports tapered `cylinder.profile` (matching `revolve_profile` stations) or `topRadius`/`bottomRadius`, preserves source `url(#...)` gradients across the warp, and supports `applyCylindricalShading: true` (+ `lightingMood`) so wrapped labels/windows shade seamlessly with the vessel/tower. Use `bottomPitchDeg: 0` with negative `pitchDeg` for tall towers on flat ground.
  - `project_to_quad` preserves and transforms source `url(#...)` `<linearGradient>` and isotropic `<radialGradient>` fills (zero `fx`/`fy`, zero `gradientTransform`) across 2-point/3-point planes.
- **Perceptual Multi-Stop Blends (`blend_paths`):** Pass `colorStops: ["#...", "#...", "#..."]` for vibrant OKLab multi-stop transitions and `order: "BtoA"` to control Z-stacking without muddy RGB midpoints.
- **Waterfront Reflections v2 (`create_water_reflection`):** Pass `fadeGradient: { topColor, bottomColor, sunPathX?, sunPathColor?, sunPathWidthPx? }` so reflections dissolve seamlessly into vertically graded water with sun-corridor warmth, auto-ordered below the lowest-Z source layer, with ZERO `<clipPath>`. **Never manually rewrite generated reflection markup** — re-invoke the tool if adjustments are needed.
- **Deterministic Procedural Detail Generators (Anchor-Capped, 100% Opaque, Artboard-Clamped):**
  - `generate_botanical_cluster`: Depth-layered organic foliage (`olive | oak | pine | cypress | bougainvillea | palm`) emitted in 4 groups (`deep-core`, `mid-clusters`, `silhouette-leaves`, `sun-rim-leaves`).
  - `generate_surface_detail`: Perspective-projected (`targetQuad`) or silhouette-clipped (`host`) architectural textures (`terracotta_tiles | ashlar_stone | cobble_stone | wood_planks | shutter_louvers`) with OKLab color variation and crisp crevices.
  - `generate_terrain_strata`: Chiseled cliffs, coastal rocks, and mountain strata from `ridgePoints` + `baseY` or a closed `host` silhouette with directional sunlit facets, shadow crevices, and rim highlights.
  - Default caps (`maxPaths: 120, maxAnchors: 1600`, compact 1–2 decimal coordinates) keep exported SVGs crisp and fast in Adobe Illustrator.
- **Precision Alignment, Shadows & Opaque Baking:** `fit_or_align_to_target` (with Paper.js geometric `clipToTarget: true`, ZERO `<clipPath>`), `project_shadow`, `bake_layer_opaque`, `spline_path(expandToFilledShape: true)`, `boolean_path`, `round_and_offset`, `mirror_and_array`, `expand_stroke`.

## 4. Commercial Layer, Group & Expand Hygiene (Adobe Stock, Freepik & Shutterstock)
- **Semantic Unique Top-Level `<g id="...">` Names (`WARN` if violated):** Descriptive English IDs (`BG_Sky`, `BG_Cliffs`, `Hero_Villa`, `Prop_OliveTree`, `FG_Foliage`). NEVER `Layer_1`, `Group_2`, `Asset_*`, `Item_1`, numeric prefixes (`00_`), or duplicate IDs.
- **Self-Contained Buyer-Ready Prop Groups:** Nest every prop + sub-parts + opaque cast shadow inside ONE parent `<g id="...">` via `parentId` or `group_layers`. Keep single-shape layers flat.
- **Zero Hidden, Stray, Zero-Area, or Ghost Clutter:** No `display="none"`/`visibility="hidden"`, no stray single-point/empty paths, no zero-area primitives, no unpainted ghosts, and closed `<polygon>` instead of filled `<polyline>`.
- **Precision Visual & Automated Audits:** Use `audit_layout_precision` (supports `data-vm-inside`, `data-vm-flush`, `data-vm-symmetric`, `data-vm-grid` — stripped on export) and `request_visual_inspection` (artboard coordinate rulers ON by default; pass `showBboxLabels: true` when inspecting tight layouts).

## 5. Standard Commercial Stock Workflows
### (a) High-Throughput Batch Cleanup (3–5 Tabs/Batch, Max 10)
1. `batch_gallery_prep({ projectIds })` -> backs up to `workspace/backups/`, opens tabs, audits in Node, returns only `dirtyLayers`.
2. Fix surgically via `bake_layer_opaque`, `batch_patch_documents` (up to 15 layers/chunk, auto-pruning orphan `<defs>`), `project_shadow`, and `create_water_reflection`.
3. `batch_finalize_tabs({ tabIds, markReady: true, moveToFront: true })` -> verifies `0 FAIL` + seam checks + clean export + overview shot (`showRulers: false`).
4. `batch_update_tabs({ updates })` to organize statuses, titles, and tab order.

### (b) New Commercial Stock Illustration
1. Confirm fresh tab on default `5334×3000` (`16:9-4k`) artboard, cohesive palette, and `lightingMood`.
2. Build semantic self-contained prop groups (`parentId`) combining Phase 2 craft tools (`carve_shaded_region`, `revolve_profile`, `create_2pt_perspective_box`, tapered `wrap_to_cylinder`, `project_to_quad`, `blend_paths`, `generate_botanical_cluster`, `generate_surface_detail`, `generate_terrain_strata`, `project_shadow`, `create_water_reflection`).
3. Verify `run_stock_audit()` (`0 FAIL`, `0 WARN`) + `audit_seams()` + `audit_layout_precision()` + `request_visual_inspection()` (1 full + up to 9 close-ups, pause for user screenshots & Pass 2 verification).
4. Export via `export_clean_svg` (strict all-`FAIL` gate, never pass `allowLegacyUnsafe`).

### (c) Legacy File Cleanup (Single File)
1. Call `backup_gallery_project` FIRST.
2. Upgrade to 100% opaque craft (Baked Surface Glow, `bake_layer_opaque`, geometric `project_shadow`, `create_water_reflection`) + commercial hygiene cleanup.
3. Verify `0 FAIL / 0 WARN` + `audit_seams()` + `audit_layout_precision()` + visual verification -> `export_clean_svg`.
