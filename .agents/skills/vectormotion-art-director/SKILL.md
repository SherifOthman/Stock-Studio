---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow

Operate **VectorMotion Studio** strictly in **pure Adobe Illustrator Vector Mode** (commercial Adobe Stock, Freepik & Shutterstock SVG / `.AI` / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & Default 16 MP Stock Artboard
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Default 16 MP stock-safe artboard (`5334×3000`, `16:9-4k`) unless the user explicitly asks for a different aspect ratio or dimensions:**
  - Landscape 16:9 (Default): `16:9-4k` = **`5334×3000`** (~16.0 MP)
  - Classic 3:2 Stock: `3:2-stock` = **`5000×3334`** (~16.67 MP)
  - Standard 4:3: `4:3-4k` = **`4800×3600`** (~17.28 MP)
  - Square 1:1: `1:1-3k` = **`4000×4000`** (16.0 MP)
  - Portrait 9:16: `9:16-4k` = **`3000×5334`** (~16.0 MP)

## 2. Phase 1 — Strict 100% Opaque EPS-10 Craft & Lighting Rules
- **100% Original Geometry:** Author crisp Bézier paths and geometric primitives directly. Reuse private `workspace/my-kit/` components via `list_kit` & `insert_from_kit` when appropriate, and save reusable hero props with `save_to_kit`.
- **Full Artistic Freedom (100% Opaque Pure Vector, ZERO `<clipPath>`):** Choose any vector illustration style appropriate to the brief using **ONLY 100% opaque `#RRGGBB` fills/strokes and 100% opaque `<linearGradient>` / `<radialGradient>` (`stop-opacity="1"`)**.
- **HARD BANS (`run_stock_audit` = `FAIL`, `export_clean_svg` = HARD-BLOCKED):**
  - ZERO live transparency: `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`, `#RGBA`, `#RRGGBBAA`, or `transparent`.
  - ZERO CSS `mix-blend-mode` (`screen`, `multiply`, `overlay`, etc.) and ZERO legacy `*_Screen` / `*_Multiply` blend markers.
  - ZERO `<clipPath>` / `clip-path`, ZERO SVG `<filter>` / `<fe*>` blurs or drop-shadows, ZERO `<mask>`, ZERO embedded raster `<image>`, and ZERO live `<text>` / `<tspan>`.
  - ZERO `<use>`, `<symbol>`, or `<pattern>` paint servers (expand repeated motifs into plain inline vector paths — `data-vm-pattern="true"` seamless-pattern metadata is separate and allowed).
  - ZERO unclosed filled `<path>` (always end with `Z`, or set `fill="none"` for open strokes), ZERO `stroke="url(#...)"`, and NEVER offset `<radialGradient>` `fx`/`fy` from `cx`/`cy`.
- **5 Opaque EPS-10 Lighting & Shadow Craft Rules (Mandatory):**
  1. **No Floating Glow Discs (Baked Surface Glow):** Never place standalone `<circle>`/`<ellipse>` radial glows over gradient walls, skies, floors, or water (an opaque single-hex edge clashes against varying gradients). Bake warm/cool light directly into the receiving surface's own `<radialGradient gradientUnits="userSpaceOnUse">` centered on the light source (`cx`, `cy`, `r`, zero `fx`/`fy` offset). Split multi-pane windows cleanly along mullions so each pane carries its own baked radial gradient; bake soffit/recessed downlights directly into the upper shadow/concrete band.
  2. **Geometric Texture Darkening Under Opaque Shadows (ZERO `<clipPath>`):** Match the outer stop of opaque shadow gradients to the exact local surface hex so edges dissolve seamlessly. When an opaque shadow crosses surface seams or textures (wood planks, deck slats, concrete joints, floor tiles), call `project_shadow(preserveTexture: true, textureLinesLayerId: "<seams-only-layer>")` — **always pass a seams/texture-lines layer rather than a full floor/deck base slab** — so intersecting lines are mathematically trimmed/intersected to shadow bounds and darkened ~28% as pure closed/trimmed EPS-10 paths with ZERO `<clipPath>`.
  3. **No Flat Slab Shadows Over Water Reflections (ZERO `<clipPath>`):** Never place a wide solid opaque dark polygon over `Lake_*Reflection` layers (it erases ripples and reflections). Instead, use tight contact shadows strictly under overhanging beams/aprons, OR darken reflection shapes directly inside the reflection pass via `create_water_reflection(opaqueBake: true, shadowZones: [{ points: "x1,y1 x2,y2 ...", darkenFactor: 0.30 }])` (mathematically intersected pure vector paths, ZERO `<clipPath>`).
  4. **Strict Artboard Bounds (Geometric Trimming):** Never leave path vertices, strokes, or Bézier control points extending outside `[0..width, 0..height]`; mathematically trim/clip geometry via `clip_layer_to_artboard` (pure Paper.js boolean intersection — NEVER `<clipPath>` / `Artboard_Clip`).
  5. **Glass & Cross-Object Sunlight:** Use crisp layered opaque vector geometry (pre-tinted opaque glass gradients, opaque bevel/rim strips) and paint cross-object sunlit zones directly onto each receiving surface instead of draping translucent washes across contrasting objects.

## 3. Phase 2 — Commercial Layer, Group & Expand Hygiene (Adobe Stock, Freepik & Shutterstock)
- **Semantic Unique Top-Level `<g id="...">` Names (`WARN` if violated):** Use clean descriptive English IDs (`BG_Sky`, `BG_Mountains`, `Hero_Cabin`, `Prop_Lantern`, `FG_Foliage`). NEVER use generic names (`Layer_1`, `Layer_6`, `Group_2`, `Asset_*`, `Item_1`), numeric prefixes (`00_`), or duplicate `id` values.
- **Self-Contained Buyer-Ready Prop Groups (`WARN` if violated):** Nest every prop together with its sub-parts and opaque cast shadow inside ONE parent `<g id="...">` via `parentId` or `group_layers` so a designer can select and move one prop cleanly in Illustrator. Never leave loose root-level `Shadow_*` layers or redundant single-child `<g>` wrappers.
- **Zero Hidden, Stray, Zero-Area, or Ghost Clutter (`WARN` if violated):**
  - ZERO hidden elements (`display="none"`, `visibility="hidden"`, `visibility="collapse"`, or inline style equivalents).
  - ZERO stray single-point paths (`d="M x y"` with no draw commands), ZERO empty `d=""` paths (`FAIL`), ZERO zero-area primitives (`width="0"`, `r="0"`, `rx="0"`, zero-length `<line>`), and ZERO unpainted ghost shapes (`fill="none"` with no visible stroke).
  - Always close filled shapes cleanly: `Z` on filled `<path>` (`FAIL`), and closed `<polygon>` instead of filled open `<polyline>` (Shutterstock `WARN`).
- **Coordinate Safety & Surgical Patching:** Read existing layers in 1 call with `batch_get_layers` (or `batch_gallery_prep` for multi-project cleanup), respect `inheritedTransformOffset`, and prefer `batch_patch_documents` / `batch_upsert_layers` (with `removeDefIds` & `pruneUnusedDefs: true`) over `set_document_svg` so unnamed `<g>` groups are never split into `*_Part_1`/`*_Part_2` and leftover `*_Screen`/`*_Multiply` `<defs>` are cleaned automatically.

## 4. Exact Geometry, Water Reflection, Opaque Baking & 0ms Perspective Toolkit
- **`bake_layer_opaque`:** Surgically pre-blends `opacity < 1`, `fill-opacity`, `stroke-opacity`, `rgba()`, gradient `stop-opacity < 1`, AND `mix-blend-mode` (`multiply` and `screen`) on specific target layers against each layer's local `targetBgHex` (cloning shared gradients under unique opaque IDs and pruning orphaned legacy `<defs>` automatically) without flattening the whole canvas to one color.
- **`project_shadow`:** 100% opaque surface-blended cast shadow (`blendMode: "opaque"` default even when `surfaceColor` is omitted) onto flat/sloped baselines (always pass `surfaceColor`, pass `preserveTexture: true` + `textureLinesLayerId: "<seams-only-layer>"` when crossing textured planks/tiles, and pass `parentId` to nest inside the prop group). Use ONLY for flat single-plane floors/walls; do not use for stepped/curved surfaces.
- **`create_water_reflection`:** Continuous wave-warped 100% opaque EPS-10 water reflections (`opaqueBake: true` default, optional single-level `shadowZones`). **NEVER manually rewrite generated reflection markup** — leave it intact or re-invoke `create_water_reflection`.
- **`boolean_path`, `round_and_offset`, `mirror_and_array`, `expand_stroke`, `spline_path` (`expandToFilledShape: true` for gradient strokes), `revolve_profile` (`parentId`, `backdropColor` for glass, `rimSandwich`), `wrap_to_cylinder`, `project_to_quad`:** Pure opaque EPS-10 vector helpers.
- **0ms Perspective, Mounting & Precision Alignment (`create_perspective_box`, `create_2pt_perspective_box`, `get_layer_anchors`, `mount_on_plane`, `fit_or_align_to_target`):**
  - Use `fit_or_align_to_target` to mathematically center, edge-align, flush-snap, fit inside padding, or geometrically intersect (`clipToTarget: true` via Paper.js, ZERO `<clipPath>`) inner artwork against any target layer or rounded `targetRect({ x, y, width, height, rx, ry })` (with automatic inverse-parent-matrix local-space conversion and stroke-inset awareness) instead of hand-guessing coordinates.
  - Tag inner shapes with optional authoring constraints (`data-vm-inside="parentLayerId"`, `data-vm-flush="top|bottom|left|right|all"`, `data-vm-symmetric="x|y"`, `data-vm-grid="groupName"`) so `audit_seams` and `audit_layout_precision` verify containment, rounded-corner bleed, flush edges, center/grid drift, and symmetry deterministically (`export_clean_svg` strips all `data-vm-*` attributes automatically; `MITER_STEP_MISMATCH` exempts rounded cards and rotated elements/ancestors such as clock hands).
- **Precision Visual Overlays (`showRulers` & `showBboxLabels`):** `request_visual_inspection` draws non-occluding high-contrast artboard-pixel rulers and subtle dashed gridlines in outward canvas gutters by default (`showRulers: true` on every shot; pass `showBboxLabels: true` for dashed bbox labels when diagnosing tight grids/cards; `batch_finalize_tabs` and `capture_tabs_overview` keep `showRulers: false`).

## 5. Standard Commercial Stock Workflows
### (a) High-Throughput Batch Cleanup Workflow (Recommended: 3–5 Projects/Tabs per Batch, Max 10)
1. **Batch Prep (`batch_gallery_prep`):** Call `batch_gallery_prep({ projectIds })` — sequentially backs up each project to `workspace/backups/`, opens tabs, runs shared stock + seam audits in Node, and returns compact `defsSvg`, `backdropColors`, and **ONLY** `dirtyLayers` (with pure-SVG-geometry `bbox` and `innerSvg`; clean layers are omitted to save ~75% context).
2. **Surgical Fixes (`bake_layer_opaque` + `batch_patch_documents` + Opaque Helpers):**
   - Call `bake_layer_opaque({ tabId, layers: [{ layerId, targetBgHex }] })` to convert legacy translucent, `multiply`, and `screen` layers against their local background hexes.
   - Call `batch_patch_documents({ patches: [{ tabId, defsSvg, removeDefIds, pruneUnusedDefs: true, upsertLayers, deleteLayerIds }] })` to fix multiple tabs in one call while keeping layer trees intact and auto-pruning orphaned `*_Screen`/`*_Multiply` `<defs>`.
   - Use `project_shadow(preserveTexture: true)` and `create_water_reflection(opaqueBake: true, shadowZones: [...])` where shadows/water reflections need opaque rebuilding.
3. **Batch Finalize (`batch_finalize_tabs`):** Call `batch_finalize_tabs({ tabIds, markReady: true, moveToFront: true })` — runs BOTH shared core `run_stock_audit` AND `audit_seams` sequentially per tab in Node, strictly blocks on `failCount > 0` (and `warnCount > 0` if `strictWarnings: true`; NEVER bypasses with `allowLegacyUnsafe`), validates clean SVG export in memory (keeping Gallery Auto-Save intact without writing disk `.svg` files), and auto-captures 1 clean full-scene overview JPEG (`showRulers: false`) per passing tab into `inspection-shots/` whenever `failCount === 0 && highSeamDefectCount === 0`.
4. **Batch Tab Organization (`batch_update_tabs`):** Update tab statuses (`'none' | 'in_progress' | 'ready' | 'needs_attention'`), tab ordering (`moveToFront`, `moveToBack`, `toIndex`), or titles (`newName`) sequentially across multiple tabs with per-tab error isolation.

### (b) New Commercial Stock Illustration
1. **Setup:** Check open tabs/gallery; open a fresh tab on the default **16 MP (`5334×3000`, `16:9-4k`)** artboard (unless asked otherwise).
2. **Build:** Author clean semantic self-contained prop groups (`parentId`), using `fit_or_align_to_target` for exact centering, flush edges, padding fits, and rounded-corner clipping, and applying Baked Surface Glow, `project_shadow(preserveTexture: true, textureLinesLayerId: "<seams-only-layer>")`, `create_water_reflection(opaqueBake: true, shadowZones: [...])`, and strict `[0..width, 0..height]` geometric bounds trimming.
3. **Audit & Inspect:** Run `run_stock_audit()` (must return `status: "PASS"`, **`0 FAIL` and `0 WARN`**), `audit_seams()` (0 high defects), `audit_layout_precision()` (0 overflow / rounded-corner bleed / underflow / drift defects), and `request_visual_inspection()` (1 full overview + close-ups up to 10-shot budget, with artboard coordinate rulers ON by default). Pause for user screenshots and Pass 2 verification.
4. **Export:** Call `export_clean_svg` (strict all-`FAIL` opaque gate, without `allowLegacyUnsafe`).

### (c) Single-File Legacy File Cleanup Workflow
1. **Mandatory Safety Backup:** Call `backup_gallery_project` FIRST (or `batch_gallery_prep` for 2+ files) so a timestamped JSON snapshot is preserved in `workspace/backups/`.
2. **Opaque Craft Upgrade:** Replace floating/translucent glows with **Baked Surface Glow**, bake local translucent/`multiply`/`screen` layers with `bake_layer_opaque`, replace translucent/flat shadows with **Clipped Texture Darkening** (`project_shadow` with `preserveTexture: true` on seams-only layer), and regenerate water reflections with `create_water_reflection(opaqueBake: true, shadowZones: [...])`.
3. **Commercial Hygiene Cleanup:** Rename generic `Layer_N`/`Group_N` IDs, group loose shadows with props, remove hidden/stray/zero-area/unpainted ghost elements, inline any `<use>`/`<symbol>`/`<pattern>`, close all filled paths with `Z` (and `<polygon>` for filled polylines), prune unused legacy `<defs>`, and geometrically trim geometry inside `[0..width, 0..height]`.
4. **Verify & Export:** Confirm `run_stock_audit()` returns **`0 FAIL / 0 WARN`** + `audit_seams()` + `audit_layout_precision()` + visual verification, then export strictly via `export_clean_svg` (never passing `allowLegacyUnsafe`).
