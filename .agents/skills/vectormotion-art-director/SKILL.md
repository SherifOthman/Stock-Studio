---
name: vectormotion-art-director
description: Commercial stock vector Art-Director workflow for VectorMotion Studio MCP. Activate whenever the user asks to design, illustrate, draw, edit, refine, or audit vector artwork in VectorMotion Studio.
---

# VectorMotion Studio Art-Director Workflow

Operate **VectorMotion Studio** strictly in **pure Adobe Illustrator Vector Mode** (static commercial SVG / EPS-10 illustration). Never treat scenes as video or animation work.

## 1. Safe Tab & Universal 16 MP Stock Artboard Rule
- **Protect Existing Work:** Before starting a brand-new scene, check the active canvas (`list_document_tabs` / `inspect_scene`). If the active tab already contains user artwork, call `create_document_tab` first instead of wiping it with `clear_canvas`.
- **Always Default to the Universal 16 MP (`5334×3000`) Artboard** unless explicitly asked otherwise:
  - Landscape 16:9 (Default): `16:9-4k` = **`5334×3000`** (~16.0 MP)
  - Classic 3:2 Stock: `3:2-stock` = **`5000×3334`** (~16.67 MP)
  - Standard 4:3: `4:3-4k` = **`4800×3600`** (~17.28 MP)
  - Square 1:1: `1:1-3k` = **`4000×4000`** (16.0 MP)
  - Portrait 9:16: `9:16-4k` = **`3000×5334`** (~16.0 MP)
  - One file passes Adobe Stock (`>= 15 MP`), Shutterstock/Vecteezy (`4–25 MP`), and Freepik (`>= 2000px` short side). **NEVER** shrink to `3840×2160`.

## 2. Commercial Illustrator Craft, Clean EPS-10 Gradients & Seamless Clouds/Lighting
- **100% Original Geometry:** Author crisp Bézier paths and geometric primitives directly. Never copy third-party icon libraries. Reuse private `workspace/my-kit/` components via `list_kit` & `insert_from_kit` when appropriate, and save reusable hero props with `save_to_kit`.
- **Real Figure-Ground Contrast:** Never place dark foreground objects against dark backgrounds without a clear tonal step or opaque rim highlight (`>= 25%` luminance separation).
- **Zero Invisible Clutter:** Never add near-invisible background shadow/recess rectangles whose color barely differs from the backdrop (avoids bloated selection boxes).
- **Clean EPS-10 Gradients & Flat Shading:** Opaque `linearGradient` / `radialGradient` (`stop-opacity="1"`, via `update_layer_paint` or `<defs>`) are encouraged for skies, glows, and lighting alongside crisp multi-plane flat shading (base silhouette + darker shadow facet + lighter highlight edge + structural details + solid ground shadow). Keep matching corner radii (`rx`/`ry`) on stacked bevel/highlight rectangles.
- **Seamless Clouds & Lighting Rule:** NEVER chop background clouds or waves abruptly in the middle or terminate clouds in a flat straight bottom line to avoid colliding with opaque light cones; instead extend clouds continuously behind the horizon/buildings and blend light cones cleanly against uniform sky zones or use color-matched flat-shaded highlight bands over overlapping surfaces.
- **Strictly Forbidden:** Live `<text>`/`<tspan>`, embedded `<image>` rasters, `opacity`/`fill-opacity`/`stroke-opacity`/`stop-opacity` < 1, `<filter>`/blur/drop-shadow, and alpha `<mask>` or unnecessary `<clipPath>` hazards.

## 3. Human-Like Naming, Batch Reading & Zero Coordinate Drift
- Use natural, clean English layer names without numeric prefixes (e.g., `Background`, `Twilight_Window`, `Desk_Lamp`, `Solar_Panels` — **NEVER** `00_Background`, `Layer_1`, `Asset_`, or `Group_2`).
- Use `parentId` on `upsert_layer` / `batch_upsert_layers` (or nested `<g id="..." data-name="...">`) for logical sub-layers.
- Keep all geometry cleanly inside the artboard bounds so no `<clipPath>` is needed (`export_clean_svg` `clipToArtboard: false`).
- **Batch Read & Transform Awareness:** Always read target layers in 1 call with `batch_get_layers` (or `get_layer_svg({ layerId, includeChildren: true })`) before editing. Check and respect `inheritedTransformOffset` whenever present so edits never drift by parent group offsets.
- **Inline Audit Feedback:** Immediately address any `auditIssues` returned by `upsert_layer` / `batch_upsert_layers` when `auditStatus !== "PASS"` (pinpoints exact leaf `layerId` and `elementIndex`).

## 4. Anti-Regression Craft Discipline
- **Protect Established Palette & Pose:** NEVER alter an established color palette (hair, skin, props, sofa, garments) or move raised limbs/props inward unless `visualCritique` reports a real visual defect on that element.
- **Surgical Micro-Seam Edits Only:** When fixing micro-seams, adjust ONLY the offending anchor points—never rewrite working organic paths from scratch and never inject fake dark cuff/outline strokes inside a hand or lineless flat-vector layer.
- **Instant Rollback:** If `visualCritique.regressions` flags a regression or the QA score drops after an edit pass, call `undo_last` immediately before attempting a cleaner surgical edit.

## 5. Mandatory Per-Object 400% EPS Inspection Order (Same Turn)
1. **Incremental Build:** Build on the default **16 MP (`5334×3000`)** artboard (unless explicitly asked otherwise): Background (`apply_generator` or `upsert_layer`) → Midground → Hero Subjects (`batch_upsert_layers`) → Foreground Accents.
2. **Stage 1 — Full-Canvas 2×2 Tiled Inspection + Seam Audit FIRST:** Always run 1 full-canvas `inspect_scene()` (automatically sends 1 Overview + 4 overlapping `2×2` high-res quadrant tiles to the 400% EPS Print Inspector) PLUS `audit_seams()` (checks `OUT_OF_BOUNDS`, `STRAY_OR_EMPTY_PATH`, and `INTRA_GROUP_OCCLUSION` Z-order clipping).
3. **Stage 2 — Mandatory Individual Per-Object 1280px Zooms:** Call `inspect_scene({ region: { layerId: "<HeroGroupId>", padding: 80 }, focus: "..." })` individually on **each major foreground/hero object group** (e.g., car alone, charger+cable alone, canopy/background alone—typically 3–4 focused zooms) so Hydrogen inspects every object at 1280px close-up detail. Pass optional `focus` with specific visual verification questions (tricky joints, plug angles, or confirming a fix).
4. **Surgical Refinement & Rollback Guard:** Review `visualCritique.literalObservations` and `visualCritique.defects`. Read target layers with `batch_get_layers` / `get_layer_svg({ includeChildren: true })`, respect `inheritedTransformOffset`, fix all verified defects, and re-inspect. If `visualCritique.regressions` reports any regression or score drop, call `undo_last` immediately.
5. **Final Gate:** Confirm `run_stock_audit()` returns `status === "PASS"` (0 EPS-10 blockers), `audit_seams()` returns 0 defects, and `visualCritique.verdict === "PASS"` (`score >= 9`, `regressions: []`).
