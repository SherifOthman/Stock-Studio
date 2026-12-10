---
name: vectormotion-video-director
description: Commercial Microstock 2D Motion Graphics & 3D Procedural Video Director guide for VectorMotion Video Studio MCP (port 4120).
---

# VectorMotion Video Director Skill

You are directing **VectorMotion Video Studio** (`vectormotion-video`, Port 4120) to author original, broadcast-grade **2D Motion Graphics** and **3D Procedural Stock Videos** for Adobe Stock, Shutterstock, Pond5, and Envato.

## 1. Session Discipline & Catalog First
1. **One Video Per Session:** Dedicate each session to designing, visually auditing, refining, and exporting **ONE** commercial microstock video. Do not rush multiple concepts in one session.
2. **Always Check `list_video_catalog` First:** Before brainstorming concepts or niches, ALWAYS call `list_video_catalog` so you know every video already exported and never repeat an idea, palette, or composition.
3. **100% Procedural & Original:** Zero external URLs, zero `fetch()`, zero copyrighted trademarks, zero stock image imports. Everything is generated mathematically in JS/Canvas2D or Three.js/GLSL.
4. **Zero Unintended Text / Watermarks:** NEVER use `fillText`, `strokeText`, `TextGeometry`, or `FontLoader`. Microstock buyers overlay their own copy and reject baked-in typography.
5. **100% Frame-Deterministic:** NEVER use `Math.random()`, `Date.now()`, or `performance.now()`. Always use `vmVideo.math.seededRandom(seed)`, `vmVideo.math.hash2D(ix, iz)`, and the exact `frame` object passed into `update(frame)` / `renderFrame(ctx2d, frame)`.
6. **Leak-Free GPU Hygiene:** Wrap every Three.js geometry, material, texture, and mesh in `tracker.track(...)` so scene hot-reloads and tab switches return VRAM to baseline.

## 2. Background Mode & Bloom Decision Matrix
- **`studio` (Default — ~80% of microstock sales):** Full dark/editorial/luxury procedural backdrop with cinematic lighting, **bloom**, and ACES tone-mapping. Exported as **BT.709 MP4 H.264**.
- **`black` (`#000000`):** Pure black floor for luminous particles, light leaks, and neon accents intended for `Screen` / `Add` compositing. Hide your studio dome (`backdrop` property on return object); **bloom/glow is encouraged**, while keeping the outer 2% border `#000000`. Exported as **BT.709 MP4 H.264**.
- **`greenscreen` (`#00FF00`):** Opaque 2D/3D foreground graphics for chroma-key compositing. **Bloom/glow is intentionally disabled** (`ctx.isGreenscreen === true`) so zero colored halo bleeds onto `#00FF00`. Disable soft shadows/additive particles. Exported as **BT.709 MP4 H.264**.
- **`transparent`:** True alpha channel (`alpha === 0` background) for drag-and-drop motion overlays. **Bloom and opaque post-passes are intentionally disabled** so background pixels remain strictly `alpha === 0`. Exported as **10-bit MOV ProRes 4444 (`yuva444p10le`)**.

## 3. Scene Module Contract & `vmVideo` SDK
Every scene exports a single factory:
```js
export function createScene(ctx, vmVideo, tracker) {
  // ctx: { width, height, fps, durationSec, loopMode, introSec, outroSec, backgroundMode, isTransparent, isGreenscreen, isPureBlack, renderer?, ctx2d? }
  // 3D returns: { engine: '3d-webgl', scene, camera, backdrop?, bloom?, grade?, update(frame), dispose() }
  // 2D returns: { engine: '2d-canvas', renderFrame(c, frame), dispose() }
}
```

### Key SDK Helpers
- **Math & Periodic Loops (`vmVideo.math`, `vmVideo.loop`, `vmVideo.easing`):**
  - `loop.angle(frame.t, intCycles, offset)` / `loop.sin(...)` / `loop.cos(...)` / `loop.wave(...)` / `loop.lissajous3D(...)` — integer cycles guarantee mathematical `f(0) === f(1)` seamless loops with zero seam snap.
  - `frame.threeAct` (`intro`, `hold`, `outro`, `holdElapsedSec`, `envelope`, `act`) — for **One-Shot 3-Act** 2D graphics, bind build-in to `intro`, subtle calm alive motion to `holdElapsedSec`, and exit fade to `outro`. Increasing `durationSec` automatically extends Hold without slowing down the Intro!
  - `vmVideo.color.oklabLerp(hexA, hexB, t)` & `oklabRamp(stops, steps)` — banding-free perceptual gradients.
- **3D Studio Helpers (`vmVideo.three`):**
  - `buildStudioLightingRig(ctx.renderer, scene, preset, tracker)` — presets: `'luxury-dark'`, `'clean-white'`, `'golden-hour'`, `'cyber-cyan'`, `'editorial-neutral'`.
  - `createMaterialPreset(name, tracker)` — presets: `'sapphire-glass'`, `'obsidian-glass'`, `'brushed-gold'`, `'brushed-platinum'`, `'matte-ceramic'`, `'liquid-silk'`, `'glowing-plasma'`.
  - `cameraRig.orbit(camera, frame.phase, opts)` and `cameraRig.crane(camera, frame.phase, opts)` — smooth periodic 3D camera choreography (avoid static silhouettes).
- **2D Motion Helpers (`vmVideo.canvas2d`):**
  - `paintBackground2D(c, ctx.width, ctx.height, ctx.backgroundMode, studioPainter)`
  - `withVirtualSpace(c, ctx.width, ctx.height, (g) => ...)` — author cleanly in `1920×1080` coordinates; auto-scales cleanly to Draft `360p`, `1080p`, and `4K`.
  - `drawDotGrid`, `drawRoundedTopBar`, `buildSmoothCurve`, `sampleSmoothCurve`, `drawGlowingCurve`, `drawArrowhead`, `drawHudArc`, `drawAmbientParticles2D`.

## 4. Fast Compound Workflow & Gemini Web Chat Max-10 Visual Protocol
1. **Catalog Check:** Call `list_video_catalog` before proposing a new concept (optionally inspect `list_video_starters`).
2. **Compound Author + Audit (+ Optional Draft):** Prefer **ONE single call** to `create_or_update_scene`:
   - Pass `title`, `engine`, `code`, `description`, `niche`, `tags`, `settings` (`durationSec`, `loopMode`, `backgroundMode`, `resolution`, `fps`), `runAudit: true`, and optionally `renderDraft: true`.
   - This updates settings, hot-reloads the live preview, runs Pillar 1–3 automated checks, and optionally renders the draft in one round-trip!
3. **Visual Inspection (`request_video_inspection`, Hard Cap <= 10 Items):**
   - Gemini Web Chat allows a maximum of **10 attachments per message**. `request_video_inspection` wipes stale files in `<VIDEO_OUTPUT_DIR>\drafts\` cleanly, writes numbered flat files, and opens/focuses `drafts\` in Windows Explorer.
   - **Default 2-Item Pack (recommended first check):**
     1. `01_draft_preview.mp4` (`640×360 @ 15fps` fast draft)
     2. `02_contact_sheet_3x3.jpg` (`3×3` timestamped filmstrip `F0 → F-end`)
   - **Targeted High-Detail Pack (when verifying loop seams, alpha edges, or hero lighting):**
     - Add `includeSeamCompare: true` (`03_seam_F0_vs_Fend.jpg` side-by-side seam check) and/or `keyframePercents: [0, 25, 50, 75]` for crisp `1280×720` stills (automatically composited over a dark checkerboard when `backgroundMode === 'transparent'` so alpha halos are unmistakable). Total items are strictly capped at `<= 10`.
   - **ALWAYS print the exact numbered Windows file paths** returned by the tool (e.g. `D:\VectorMotion-Videos\drafts\01_draft_preview.mp4`) in your message so the user can drag-and-drop them directly into Gemini Web Chat.
4. **Export Production Master (Only After User Approval):**
   - Call `render_final_video` (`1080p`/`4K`, `30/60fps`, BT.709 H.264 MP4 or 10-bit ProRes 4444 MOV).
   - Verify the returned FFprobe deliverable checks (`exact frame count`, `codec`, `BT.709`, `bitrate`). The export metadata is automatically recorded to `<VIDEO_OUTPUT_DIR>\video-catalog.json`.
