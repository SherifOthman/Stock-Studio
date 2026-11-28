---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow

Operate **VectorMotion Studio** strictly in **pure Adobe Illustrator Vector Mode** (static commercial SVG / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & Universal 16 MP Stock Artboard Rule
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Always Default to 16 MP+ Stock Presets:**
  - Landscape 16:9: `16:9-4k` = **`5334×3000`** (~16.0 MP)
  - Classic 3:2 Stock: `3:2-stock` = **`5000×3334`** (~16.67 MP)
  - Square 1:1: `1:1-3k` = **`4000×4000`** (16.0 MP)
  - Portrait 9:16: `9:16-4k` = **`3000×5334`** (~16.0 MP)
  - One file passes Adobe Stock (`>= 15 MP`), Shutterstock/Vecteezy (`4–25 MP`), and Freepik (`>= 2000px` short side). **NEVER** shrink to `3840×2160`.

## 2. Commercial Illustrator Craft, Contrast & Zero Invisible Clutter
- **100% Original Geometry:** Author crisp Bézier paths and geometric primitives directly. Never copy third-party icon libraries. Reuse private `workspace/my-kit/` components via `list_kit` & `insert_from_kit` when appropriate, and save reusable hero props with `save_to_kit`.
- **Contrast & Separation:** Never place dark foreground objects against dark backgrounds without a clear tonal step or rim highlight (`>= 25%` luminance separation).
- **Zero Invisible Clutter:** Never add near-invisible background shadow/recess rectangles whose color barely differs from the backdrop (avoids bloated selection boxes).
- **Flat Shading + Real EPS-10 Gradients:** Actively combine crisp **multi-plane flat shading** (base silhouette + darker shadow facet + lighter highlight edge + structural details + solid ground shadow) with smooth **EPS-10 opaque-stop gradients** (`stop-opacity="1"`, via `update_layer_paint` or `<defs>`). Keep matching corner radii (`rx`/`ry`) on stacked bevel/highlight rectangles.
- **Strictly Forbidden:** Humans or human figures, live `<text>`/`<tspan>`, embedded `<image>` rasters, `opacity`/`fill-opacity`/`stroke-opacity`/`stop-opacity` < 1, `<filter>`/blur/drop-shadow, and alpha `<mask>` hazards.

## 3. Human-Like Naming & Zero Unnecessary Clipping
- Use natural, clean English layer names without numeric prefixes (e.g., `Background`, `Twilight_Window`, `Desk_Lamp`, `Solar_Panels` — **NEVER** `00_Background`, `Layer_1`, `Asset_`, or `Group_2`).
- Use `parentId` on `upsert_layer` (or nested `<g id="..." data-name="...">`) for logical sub-layers.
- Keep all geometry cleanly inside the artboard bounds so no `<clipPath>` is needed (`export_clean_svg` `clipToArtboard: false`).
- Prefer `batch_upsert_layers` when creating/updating multiple related layers for 3× faster building.

## 4. Mandatory Multi-Pass Visual Critique Loop
1. **Incremental Build:** Build on the default 16 MP artboard (`5334×3000`, unless explicitly asked otherwise): Background (`apply_generator` or `upsert_layer`) → Midground → Hero Subjects (`batch_upsert_layers`) → Foreground Accents.
2. **Full-Canvas Visual & Math QA Review:** Call `inspect_scene()` AND `audit_seams()`. Always read `visualCritique.defects`, `seamAudit.defects`, `spatialDiagnostics` (`overlaps`, `occlusions`, `outOfBounds`), and `audit.compositionHints` (including WCAG contrast checks).
3. **Zoomed-In Hero Inspection:** Call `inspect_scene({ region: { layerId: "<HeroGroupId>", padding: 80 } })` on **every** major hero object or problem group flagged by `visualCritique` / `audit_seams` to inspect seams, protruding corners, floating parts, contrast, or rough silhouettes up close.
4. **Surgical Refinement (Same Turn):** Fix **all** `high` and `medium` defects immediately in the same turn using `get_layer_svg`, `upsert_layer`, `batch_upsert_layers`, `update_layer_path`, `update_layer_paint`, `align_layers`, `batch_update_transforms`, `recolor_layer`, and `move_layer_in_tree`.
5. **Final Gate:** Re-run `inspect_scene()` + `audit_seams()` after final edits and confirm `run_stock_audit()` returns `status === "PASS"` (0 hard EPS-10 blockers) and `visualCritique.verdict === "PASS"`.
