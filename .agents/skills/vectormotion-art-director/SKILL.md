---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow

Operate **VectorMotion Studio** strictly in **pure Adobe Illustrator Vector Mode** (static commercial SVG / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & Default 16 MP Stock Artboard
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Default 16 MP stock-safe artboard (`5334×3000`, `16:9-4k`) unless the user explicitly asks for a different aspect ratio or dimensions:**
  - Landscape 16:9 (Default): `16:9-4k` = **`5334×3000`** (~16.0 MP)
  - Classic 3:2 Stock: `3:2-stock` = **`5000×3334`** (~16.67 MP)
  - Standard 4:3: `4:3-4k` = **`4800×3600`** (~17.28 MP)
  - Square 1:1: `1:1-3k` = **`4000×4000`** (16.0 MP)
  - Portrait 9:16: `9:16-4k` = **`3000×5334`** (~16.0 MP)

## 2. Commercial Vector Craft & 100% Opaque EPS-10 Standard (Non-Negotiable)
- **100% Original Geometry:** Author crisp Bézier paths and geometric primitives directly. Reuse private `workspace/my-kit/` components via `list_kit` & `insert_from_kit` when appropriate, and save reusable hero props with `save_to_kit`.
- **Full Artistic Freedom (100% Opaque Pure Vector):** Choose any vector illustration style appropriate to the brief (flat, cel-shaded, gradients, semi-3D, atmospheric/luminous, isometric, editorial, stylized characters, etc.) using **100% opaque `#RRGGBB` fills/strokes, 100% opaque `<linearGradient>` / `<radialGradient>`, and pure vector `<clipPath>`**.
- **STRICTLY BANNED (Hard-Blocked on Export):**
  - NO live transparency: `opacity < 1`, `fill-opacity < 1`, `stroke-opacity < 1`, `stop-opacity < 1`, `rgba()`, `#RGBA`, `#RRGGBBAA`, or `transparent`.
  - NO CSS `mix-blend-mode` (`screen`, `multiply`, `overlay`, etc.) and NO legacy `*_Screen` / `*_Multiply` blend markers.
  - NO SVG `<filter>` / `<fe*>` blurs or drop-shadows, NO `<mask>`, NO embedded raster `<image>`, and NO live `<text>` / `<tspan>`.
  - Keep filled `<path>` shapes closed with `Z` (or set `fill="none"` for open strokes), and NEVER offset `<radialGradient>` `fx`/`fy` from `cx`/`cy`.
- **100% Opaque EPS-10 Lighting Guide (How to Create Soft Lighting & Shadows Without Transparency):**
  - **Cast & Contact Shadows:** Pre-blend the shadow color against the exact receiving surface color (`surfaceColor`) into a 100% opaque `#RRGGBB` solid or 100% opaque `<linearGradient>` fading from `preBlendedShadow` to `surfaceColor`. Across two contrasting surfaces (e.g., floor + rug), clip/split cleanly per surface into two opaque shadow shapes inside the prop group.
  - **Soft Glows & Halos (Lamps, Candles, Sun, Windows):** Use a 100% opaque `<radialGradient>` centered strictly on the light source (`cx`, `cy`, `r`, zero `fx`/`fy` offset) whose outer `100%` stop matches the exact backdrop hex behind it — or bake sun/sky warmth directly into the background gradient stops.
  - **Glass, Water & Specular Highlights:** Use crisp layered opaque vector geometry — pre-tinted opaque glass gradients, bright opaque bevels/rim strips, and faceted specular bands. For water reflections, use `create_water_reflection` with `fadeColor` matching the water tone (100% opaque pre-blended output).
  - **Cross-Object Lighting & Sunbeams:** Never drape a translucent wash across contrasting walls and furniture. Paint the sunlit zone directly on each receiving surface as a pre-brightened opaque color or clipped lit-zone polygon per surface.

## 3. Clean Semantic Adobe Illustrator Layer Groups & Coordinate Discipline
- Use natural, clean English layer names without numeric or generic prefixes (e.g., `Background`, `Twilight_Window`, `Desk_Lamp`, `Solar_Panels` — never `00_Background`, `Layer_1`, `Asset_`, or `Group_2`).
- Use `parentId` on `upsert_layer` / `batch_upsert_layers` (or nested `<g id="..." data-name="...">`) for logical Illustrator sub-layers.
- Read existing layers in 1 call with `batch_get_layers` (or `get_layer_svg({ layerId, includeChildren: true })`) before editing, and respect `inheritedTransformOffset` whenever present so coordinates never drift.
- Check inline `auditIssues` returned by `upsert_layer` / `batch_upsert_layers` whenever `auditStatus !== "PASS"`.

## 4. AI Illustrator Geometry & 0ms Perspective Toolkit
- **Illustrator Vector Geometry (`paper-jsdom` headless, zero overhang):**
  - `boolean_path` (`unite | subtract | intersect | exclude`): clean trims, highlights, and cutouts from raw paths or live canvas layers.
  - `round_and_offset`: round sharp corners (`cornerRadius`) and/or generate inner/outer parallel offset paths (`offsetDistance`) for bevels and frames.
  - `project_shadow`: project a 100% opaque surface-blended cast shadow onto a flat/sloped baseline (always pass `surfaceColor` matching the floor/table hex; always non-destructive). **Use ONLY for flat single-plane floors/walls; do NOT use for multi-level/stepped surfaces or curved shadows where manual clipped opaque shadows are better.**
  - `mirror_and_array`: mirror-unite half-paths for exact symmetry, or create linear / 1-point harmonic `perspective_array` repeating patterns.
  - `expand_stroke`: convert stroked paths into clean closed filled vector paths.
- **0ms Perspective & Mounting Math:**
  - `create_perspective_box`: generate exact visible-face polygons for 1-point perspective boxes/shelves/beams (auto-culling unseen back/end caps) plus surface line equations `y(x) = m*x + b` and `skewDeg`.
  - `get_layer_anchors`: read exact 9-point anchors and `data-vm-plane` equations for any live canvas layer.
  - `mount_on_plane`: snap a layer/SVG flush onto a horizontal or sloped surface line `(x1,y1)->(x2,y2)` with zero floating, optional wall `skewY`, deterministic unique `<clipPath id="clip-mount-${layerId}">` in `<defs>` when `aboveEye: true`, and opaque slope-matched contact shadows.
- **Containment Tagging:** Add `data-vm-inside="parentLayerId"` on fills/highlights that must stay strictly inside a parent silhouette so `audit_seams` catches overhang deterministically.

## 5. Fast Deterministic Inspection, Legacy Safety Backup & Verification Workflow
1. **Safety Backup Before Legacy Edits:** Always call `backup_gallery_project` before modifying any legacy gallery project so a timestamped JSON copy is preserved in `workspace/backups/`.
2. **Build:** Construct the scene on the default **16 MP (`5334×3000`, `16:9-4k`)** artboard (unless asked otherwise) using `batch_upsert_layers` and the Geometry/Perspective Toolkit.
3. **Inspect:** Call `inspect_scene()` (full-canvas or zoomed `region`) to immediately retrieve a crisp snapshot, layer tree, bounding boxes, `spatialDiagnostics`, `seamAudit`, and `audit`.
4. **Verify & Export:** Confirm `run_stock_audit()` returns `status === "PASS"` (0 technical blockers — zero live opacity, zero blend modes, zero filters) and `audit_seams()` returns 0 defects before calling `export_clean_svg`. Use `undo_last` to roll back an edit if needed.
