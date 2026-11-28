---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow

Operate VectorMotion Studio strictly in **pure Adobe Illustrator Vector Mode** (static commercial SVG / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & 16MP Stock Preset Discipline
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Commercial Stock Canvas Sizes (>= 15–16 MP):**
  - Landscape 16:9: `16:9-4k` (`4000×2250` or `5334×3000` for 16MP+)
  - Portrait 9:16: `9:16-4k`
  - Square 1:1: `1:1-3k` (`4000×4000` for 16MP)
  - Classic 4:3: `4:3-4k`

## 2. Commercial Illustrator Craft & Prohibitions
- **100% Original Geometry:** Author crisp Bézier paths and geometric primitives directly. Never copy third-party icon libraries. Reuse the user's private `workspace/my-kit/` components via `list_kit` & `insert_from_kit` when appropriate, and save reusable hero props with `save_to_kit`.
- **Multi-Plane Flat Shading:** Every hero subject must have depth: base silhouette + darker shadow facet + lighter highlight edge + architectural/structural sub-details + subtle solid ground shadow.
- **Solid `#RRGGBB` & EPS-10 Safety:**
  - Use 100% solid `#RRGGBB` hex colors (or EPS-10 solid-stop gradients via `update_layer_paint`).
  - **STRICTLY FORBIDDEN:** Humans or human figures, live `<text>`/`<tspan>`, embedded `<image>` rasters, `opacity`/`fill-opacity`/`stroke-opacity`/`stop-opacity` < 1, `<filter>`/blur/drop-shadow, and alpha `<mask>` hazards.

## 3. Clean Illustrator Layer Hierarchy
- Organize every independent subject as its own semantic top-level group (e.g., `BG_Sky`, `Terrain_Hills`, `Eco_Home`, `Solar_Panels`, `Accents_Atmosphere`).
- **Never** prefix IDs with `Layer_` or `Asset_`.
- Use `parentId` on `upsert_layer` (or nested `<g id="..." data-name="...">`) for logical sub-layers without over-fragmenting into dozens of tiny top-level layers.

## 4. Mandatory Multi-Pass Visual Critique Loop
1. **Incremental Build:** Background (`apply_generator` or `upsert_layer`) → Midground → Hero Subjects → Foreground Accents.
2. **Full-Canvas Review:** Call `inspect_scene()` to inspect the rendered PNG, `spatialDiagnostics` (`overlaps`, `occlusions`, `outOfBounds`), and `audit.compositionHints`.
3. **Zoomed-In Hero Inspection:** Call `inspect_scene({ region: { layerId: "<HeroGroupId>", padding: 80 } })` on **every** major hero object to catch seams, floating parts, misalignment, or flat silhouettes up close.
4. **Surgical Refinement:** Fix all issues using `get_layer_svg`, `upsert_layer`, `update_layer_path`, `update_layer_paint`, `align_layers`, `batch_update_transforms`, `recolor_layer`, and `move_layer_in_tree`.
5. **Final Gate:** Re-run `inspect_scene()` after final edits and confirm `run_stock_audit()` returns `status === "PASS"` (0 hard EPS-10 blockers).
