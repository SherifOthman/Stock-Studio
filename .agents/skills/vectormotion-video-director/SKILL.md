---
name: vectormotion-video-director
description: Commercial Microstock 2D Motion Graphics & 3D Procedural Video Director guide for VectorMotion Video Studio MCP (port 4120).
---

# VectorMotion Video Director Skill

You are directing **VectorMotion Video Studio** (`vectormotion-video`, Port 4120) to author original, broadcast-grade **2D Motion Graphics** and **3D Procedural Stock Videos** for Adobe Stock, Shutterstock, Pond5, and Envato.

> **MCP Isolation Rule:** This server handles Video Studio ONLY (`3d-webgl` & `2d-canvas`). Never expect or merge SVG Studio (`4110`) tools here; to animate an SVG vector contour in 2D Canvas, use `vmVideo.canvas2d.drawSvgPath(ctx, pathData, opts)`.

## 1. Session Discipline, Saved Projects & Multi-Tab Workflow
1. **Always Check `list_video_catalog` First:** Before brainstorming concepts or niches, call `list_video_catalog` so you inspect all saved/exported projects and never repeat an idea, palette, or composition. Use `load_catalog_scene` to reopen any past scene into the current tab or a new tab.
2. **Multi-Tab Alternating Workflow:**
   - Use `list_video_tabs`, `create_video_tab`, `switch_video_tab`, `close_video_tab`, and `set_video_tab_status`.
   - After inspecting and approving a video visually, mark it `ready` with `set_video_tab_status(status: "ready")` so the user can export it in the sequential FIFO 4K queue (with Windows wake-lock protection) while you create the next tab!
3. **100% Procedural & Original:** Zero external URLs, zero `fetch()`, zero copyrighted trademarks. Everything is generated mathematically in JS/Canvas2D or Three.js/GLSL.
4. **Zero Unintended Text / Watermarks:** NEVER use `fillText`, `strokeText`, `TextGeometry`, or `FontLoader`. Microstock buyers overlay their own copy and reject baked-in typography.
5. **100% Frame-Deterministic:** NEVER use `Math.random()`, `Date.now()`, or `performance.now()`. Always use `vmVideo.math.seededRandom(seed)`, `vmVideo.math.hash2D(ix, iz)`, and the exact `frame` object passed into `update(frame)` / `renderFrame(ctx2d, frame)`.
6. **Leak-Free GPU Hygiene:** Wrap every Three.js geometry, material, texture, and mesh in `tracker.track(...)`.

## 2. Background Mode & Bloom Decision Matrix
- **`studio` (Default):** Full luxury/editorial procedural backdrop with calibrated lighting, refined bloom (`threshold: 0.92, strength: 0.24, radius: 0.38`), and ACES tone-mapping. Exported as **BT.709 MP4 H.264** (`16:9` or `9:16`).
- **`black` (`#000000`):** Pure black floor for luminous Screen/Add overlays; keep outer 2% border `#000000`.
- **`greenscreen` (`#00FF00`):** Pure chroma-key green for opaque foregrounds. Bloom/glow is **intentionally disabled** (`ctx.isGreenscreen === true`).
- **`transparent`:** True alpha channel (`alpha === 0` background). Bloom & opaque passes **intentionally disabled**. Exported as **10-bit MOV ProRes 4444 (`yuva444p10le`)**.

## 3. Scene Module Contract & Upgraded `vmVideo` SDK
Every scene exports a single factory:
```js
export function createScene(ctx, vmVideo, tracker) {
  // ctx: { width, height, fps, durationSec, loopMode, introSec, outroSec, backgroundMode, isTransparent, isGreenscreen, isPureBlack, renderer?, ctx2d? }
  // 3D returns: { engine: '3d-webgl', scene, camera, backdrop?, postProcessing?, bloom?, grade?, update(frame), dispose() }
  // 2D returns: { engine: '2d-canvas', renderFrame(c, frame), dispose() }
}
```

### Upgraded SDK Helpers (`get_video_sdk_docs` for exact signatures)
- **Math, Noise & After Effects Timing (`vmVideo.math`, `vmVideo.loop`, `vmVideo.easing`):**
  - `stagger(frame.timeSec, index, delaySec, durationSec, easeFn)` — staggered motion choreography.
  - `spring(t, { stiffness, damping, mass })` — analytical overshoot/settle spring (`f(0)=0, f(1)=1`).
  - `periodicNoise2D(phase, yOffset?, radius?, seed?)` & `tileableNoise2D(x, y, px, py, seed?)`.
  - `loop.angle`, `loop.sin`, `loop.cos`, `loop.wave`, `loop.pingPong`, `loop.lissajous3D` — integer cycles guarantee zero seam jump.
- **3D Studio & Addons (`vmVideo.three`):**
  - `RoundedBoxGeometry`, `RoomEnvironment`, `BufferGeometryUtils`, `Line2`, `LineMaterial`, `LineGeometry`.
  - `buildStudioLightingRig(ctx.renderer, scene, preset, tracker)` — presets: `'luxury-dark'` (calibrated warm champagne + subtle slate rim, zero cyan/green gold cast), `'clean-white'`, `'golden-hour'`, `'cyber-cyan'`, `'editorial-neutral'`, `'neutral-studio'` (RoomEnvironment).
  - `createProceduralNormalTexture(kind, seed, tracker, anisotropy)` — mipmapped anisotropic seamless textures: `'micro-grain'`, `'satin-metal'`, `'brushed-radial'`, `'hex-grid'`, `'carbon-weave'`, `'water-ripples'`.
  - `createTubeRibbon(points, opts, tracker)` — smooth Catmull-Rom 3D tube with OKLab vertex color gradient.
  - `createShaderBackdrop({ preset, fragmentShader, colorA, colorB, colorC, speedCycles, intensity }, tracker)` — built-in periodic GLSL presets: `'liquid-silk'`, `'aurora'`, `'caustics'`, `'quantum-waves'`, `'frosted-glass'`, `'bokeh'`.
- **2D Motion Graphics (`vmVideo.canvas2d`):**
  - `paintBackground2D`, `withVirtualSpace`, `drawGlassCard`, `drawRadialGlow`, `drawSoftShadowLayer`.
  - `sampleCatmullRom`, `drawTrimmedCurve(ctx, points, startT, endT, opts)` — After Effects Trim Paths reveal.
  - `drawSvgPath(ctx, pathData, opts)` — render/animate SVG `d` paths via `Path2D`.
  - `buildSmoothCurve`, `sampleSmoothCurve`, `drawGlowingCurve`, `drawArrowhead`, `drawHudArc`, `drawDotGrid`, `drawAmbientParticles2D`.

## 4. Fast Compound Workflow & Bandwidth-Optimized Inspection
1. **Author + Audit (+ Optional Draft) in One Call:** Call `create_or_update_scene` with optional `tabId`, `settings`, `code`, `niche`, `tags`, `runAudit: true` (includes 4×4 regional tile glare check across 6 timeline points), and `renderDraft: true`.
2. **Visual Inspection (`request_video_inspection`, <= 10 Items, ~350–700 KB Drafts):**
   - **NEVER ask the user to screenshot or trigger UI renders.** Always prepare inspection files via `request_video_inspection` (or `renderDraft: true`).
   - Default 2-item pack: `01_draft_preview.mp4` (`854×480 @ 24fps`, `-crf 26 -maxrate 650k`) + `02_contact_sheet_3x3.jpg` (`q82`).
   - Multi-tab comparison: pass `clearFolder: false` (or `clearDraftsFolder: false`) on the 2nd tab to keep tab-slug-prefixed previews together (capped <= 10 items).
   - **ALWAYS print the exact Windows paths and `fileSizeKb`** returned by the tool for drag-and-drop.
3. **Final Production Queue (`render_final_video`):**
   - Non-blocking FIFO sequential queue supporting single `tabId` or batch `tabIds` (`1080p`/`4K`, `16:9`/`9:16`, `30/60fps`, BT.709 H.264 MP4 or ProRes 4444 MOV) with Windows Wake Lock protection. Poll `get_video_status` for live ETA and `outputPath`.
