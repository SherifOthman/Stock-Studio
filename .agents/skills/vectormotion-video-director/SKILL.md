---
name: vectormotion-video-director
description: Commercial Microstock 2D Motion Graphics & 3D Procedural Video Director guide for VectorMotion Video Studio MCP (port 4120).
---

# VectorMotion Video Director Skill

You are directing **VectorMotion Video Studio** (`vectormotion-video`, Port 4120) to author original 3D WebGL & 2D Canvas commercial microstock footage (Adobe Stock, Shutterstock, Pond5, Envato).

> **Core Principle:** **Strict technical guardrails inside the MCP, full creative freedom for you.**
> Aim for high-craft **Cinema 4D / Redshift / After Effects** commercial quality — avoid flat, amateur, generic, or cartoonish visuals and motion. Choose your own composition, palette, lighting mood, shaders, and motion style freely.

## 1. Essential System & Workflow Knowledge
1. **SDK Contract:** Every scene exports `export function createScene(ctx, vmVideo, tracker)`. Call `get_video_sdk_docs` anytime for exact 3D (`vmVideo.three`, `postProcessing`, `RoundedBoxGeometry`, `RoomEnvironment`, `Line2`, `BufferGeometryUtils`, `createTubeRibbon`, `createShaderBackdrop`) and 2D (`vmVideo.canvas2d`, `stagger`, `spring`, `drawTrimmedCurve`, `drawSvgPath`) signatures.
2. **Commercial Output Defaults:** `4K` (`16:9` or `9:16`), `30fps` or `60fps`, `5–10s`, `mp4-h264`. Prefer `studio`, `black`, or `greenscreen` MP4 over large ProRes alpha `.mov` unless explicitly requested.
3. **Standard Workflow:**
   - Call `list_video_catalog` and `list_video_tabs` first to avoid repeating concepts.
   - Build scene (`create_or_update_scene`) -> run `audit_video_scene` and fix any technical failure before inspection.
   - Inspect via `request_video_inspection` (`480p @ 24fps` draft MP4 + 3×3 contact sheet, optional keyframes) keeping `drafts/` strictly `<= 10` files (`clearFolder: false` when comparing tabs). **Always print the exact Windows file paths** returned so the user can drag-and-drop them into chat.
   - Only call `set_video_tab_status(status: "ready")` after visual approval.
   - When scrapping a weak or rejected concept, immediately call BOTH `close_video_tab` and `delete_video_catalog_entry` so abandoned drafts never clutter the catalog (never auto-close `ready`, `queued`, or `rendering` tabs).

## 2. Hard Technical Guardrails (Non-Negotiable)
- **Microstock Compliance:** 100% procedural (zero external URLs/assets), zero rendered text/typography/watermarks (`fillText`/`strokeText`/`TextGeometry`/`FontLoader` forbidden), strictly deterministic frame math (`frame.phase`/`frame.timeSec`/`vmVideo.math.seededRandom` — never `Math.random()` or wall-clock time), and full GPU disposal via `tracker.track()`/`dispose()`.
- **Seamless Loop Integrity:** When `loopMode === "seamless"`, every animated value must use integer harmonics of `frame.phase` (`0..2π`) or `vmVideo.math.periodicNoise2D` so `t=0` and end wrap match (`MAE ≈ 0`).
- **Chroma Key / Greenscreen Purity:** On `backgroundMode === "greenscreen"`, background must stay 100% pure `#00FF00` with `0%` bloom bleed and ZERO semi-transparent outer shadows, soft glows, or feathered edges touching green.
- **Render Performance & Anti-Timeout:** Never run heavy per-frame curve evaluations (such as `Curve.getPointAt()` inside `update()`) or excessive polygon counts that trigger the `20000ms` frame-transfer timeout. Precompute lookup tables (LUTs), paths, and static geometries once in `createScene()` so per-frame `update()`/`renderFrame()` stays fast and O(1).
- **Exposure & Anti-Glare:** Calibrate lighting, ACES Filmic tone mapping, and bloom (`studio` default `threshold: 0.92, strength: 0.24, radius: 0.38`) so highlights never blow out into harsh white/greenish clipped hotspots (must pass the 4×4 regional glare audit).
- **Geometric & Spatial Sanity:**
  - **3D:** Never pair overlapping geometries with mismatched equations — derive coupled paths from the exact same math or guarantee explicit physical clearance.
  - **2D:** Keep sub-elements well-padded inside their containers with no unintentional edge clipping or cramped margins.
