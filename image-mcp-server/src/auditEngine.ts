import type {
  ImageAuditCheckItem,
  ImageAuditState,
  ImageSceneRecord,
  ImageSettings,
} from './sessionState.js';

export interface LiveImagePixelMetrics {
  width: number;
  height: number;
  /** Fraction of pixels where R=G=B >= 245 or Luma >= 240 or 2 channels >= 250. */
  clippedWhiteRatio: number;
  /** Max blowout ratio across 4x4 grid tiles (catches localized glare hotspots). */
  maxTileBlowoutRatio: number;
  worstGlareTile?: string;
  /** Fraction of edge border pixels within tolerance of pure black (0..1). */
  pureBlackEdgeRatio: number;
  /** Fraction of outer corner/edge pixels with alpha === 0 (for transparent PNG). */
  transparentCornerAlphaZeroRatio: number;
  /** Fraction of pixels with alpha > 16 (ensures transparent PNG is not empty). */
  visibleSubjectRatio: number;
  /** Fraction of lit pixels (alpha > 24 && luma > 28) to recognize crisp thin HUDs on pure black. */
  brightPixelRatio: number;
  avgLuminance: number;
  avgSaturation: number;
}

const NETWORK_CODE_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bfetch\s*\(/, label: 'fetch()' },
  { regex: /\bXMLHttpRequest\b/, label: 'XMLHttpRequest' },
  { regex: /\bWebSocket\b/, label: 'WebSocket' },
  {
    regex: /https?:\/\/(?!www\.w3\.org\/(?:2000\/svg|1999\/xlink|2000\/xmlns)(?:[\s"'`<>/?#]|$))/i,
    label: 'external URL',
  },
  { regex: /\bimport\s*\(/, label: 'dynamic import()' },
];

const TEXT_CODE_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bfillText\s*\(/, label: 'ctx.fillText()' },
  { regex: /\bstrokeText\s*\(/, label: 'ctx.strokeText()' },
  { regex: /\bTextGeometry\b/, label: 'THREE.TextGeometry' },
];

const NONDETERMINISTIC_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bMath\.random\s*\(/, label: 'Math.random()' },
  { regex: /\bDate\.now\s*\(/, label: 'Date.now()' },
  { regex: /\bperformance\.now\s*\(/, label: 'performance.now()' },
];

export function measureImageRgbaBufferMetrics(
  rgba: Uint8Array,
  width: number,
  height: number
): LiveImagePixelMetrics {
  const totalPixels = Math.max(1, width * height);
  let clippedCount = 0;
  let lumSum = 0;
  let satSum = 0;
  let visibleCount = 0;
  let brightCount = 0;

  const tileCols = 4;
  const tileRows = 4;
  const tileCounts = new Int32Array(tileCols * tileRows);
  const tileClipped = new Int32Array(tileCols * tileRows);

  for (let y = 0; y < height; y++) {
    const tr = Math.min(tileRows - 1, Math.floor((y * tileRows) / height));
    for (let x = 0; x < width; x++) {
      const tc = Math.min(tileCols - 1, Math.floor((x * tileCols) / width));
      const tIdx = tr * tileCols + tc;
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const a = rgba[idx + 3];

      if (a > 16) visibleCount++;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (a > 24 && luma > 28) brightCount++;
      lumSum += luma;

      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      satSum += maxC > 0 ? (maxC - minC) / maxC : 0;

      const highChCount = (r >= 250 ? 1 : 0) + (g >= 250 ? 1 : 0) + (b >= 250 ? 1 : 0);
      tileCounts[tIdx]++;
      if (a > 24 && (luma >= 240 || highChCount >= 2)) {
        clippedCount++;
        tileClipped[tIdx]++;
      }
    }
  }

  let maxTileBlowoutRatio = 0;
  let worstGlareTile: string | undefined;
  const rowLabels = ['Top', 'Upper-Mid', 'Lower-Mid', 'Bottom'];
  const colLabels = ['Left', 'Center-Left', 'Center-Right', 'Right'];
  for (let r = 0; r < tileRows; r++) {
    for (let c = 0; c < tileCols; c++) {
      const i = r * tileCols + c;
      const cnt = Math.max(1, tileCounts[i]);
      const ratio = tileClipped[i] / cnt;
      if (ratio > maxTileBlowoutRatio) {
        maxTileBlowoutRatio = ratio;
        worstGlareTile = `${rowLabels[r]}-${colLabels[c]}`;
      }
    }
  }

  const borderSampleOffsets: Array<[number, number]> = [];
  const stepX = Math.max(1, Math.floor(width / 48));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    borderSampleOffsets.push([x, 2], [x, Math.max(0, height - 3)]);
  }
  for (let y = 0; y < height; y += stepY) {
    borderSampleOffsets.push([2, y], [Math.max(0, width - 3), y]);
  }

  let blackHits = 0;
  let alphaZeroHits = 0;
  for (const [bx, by] of borderSampleOffsets) {
    const idx = (by * width + bx) * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const a = rgba[idx + 3];
    if (r <= 4 && g <= 4 && b <= 4) blackHits++;
    if (a === 0) alphaZeroHits++;
  }

  const borderTotal = Math.max(1, borderSampleOffsets.length);
  return {
    width,
    height,
    clippedWhiteRatio: clippedCount / totalPixels,
    maxTileBlowoutRatio,
    worstGlareTile,
    pureBlackEdgeRatio: blackHits / borderTotal,
    transparentCornerAlphaZeroRatio: alphaZeroHits / borderTotal,
    visibleSubjectRatio: visibleCount / totalPixels,
    brightPixelRatio: brightCount / totalPixels,
    avgLuminance: lumSum / totalPixels,
    avgSaturation: satSum / totalPixels,
  };
}

export function runImageCodeAudit(
  scene: ImageSceneRecord | null,
  settings: ImageSettings,
  liveMetrics?: LiveImagePixelMetrics
): ImageAuditState {
  const checkedAt = new Date().toISOString();
  if (!scene || !scene.code.trim()) {
    return {
      status: 'fail',
      checkedAt,
      summary: 'No image scene code loaded.',
      backgroundPurityOk: null,
      framingIssues: ['No scene code is loaded in the active tab.'],
      checks: [
        { id: 'scene_present', label: 'Scene Module Contract', status: 'fail', detail: 'Active tab has no scene code.' },
      ],
    };
  }

  const code = scene.code;
  const checks: ImageAuditCheckItem[] = [];
  const framingIssues: string[] = [];

  const hasCreateScene = /\bfunction\s+createScene\s*\(/.test(code) || /\bcreateScene\s*=/.test(code);
  checks.push({
    id: 'module_contract',
    label: 'Scene Module Contract',
    status: hasCreateScene ? 'pass' : 'fail',
    detail: hasCreateScene
      ? `Exports createScene() for ${scene.engine} (${settings.width}×${settings.height} ${settings.format.toUpperCase()}).`
      : 'Missing required createScene(ctx, vmVideo, tracker) entry function.',
  });

  if (scene.engine === '3d-webgl') {
    const usesTracker = /\btracker\.(track|addDisposer)\b/.test(code) || /\bdispose\s*\(/.test(code);
    checks.push({
      id: 'gpu_disposal',
      label: 'GPU Resource Disposal',
      status: usesTracker ? 'pass' : 'warn',
      detail: usesTracker
        ? 'Tracks/disposes WebGL geometries, materials, or textures cleanly.'
        : 'Wrap created THREE objects/materials/textures with tracker.track() to avoid leaks.',
    });
  } else {
    checks.push({ id: 'gpu_disposal', label: 'GPU Resource Disposal', status: 'skip', detail: '2D Canvas uses zero GPU VRAM buffers.' });
  }

  const netHits = NETWORK_CODE_PATTERNS.filter((p) => p.regex.test(code)).map((p) => p.label);
  checks.push({
    id: 'zero_network',
    label: '100% Procedural / Zero External URLs',
    status: netHits.length === 0 ? 'pass' : 'fail',
    detail: netHits.length === 0 ? 'No external network requests or URLs detected.' : `Forbidden external access: ${netHits.join(', ')}`,
  });

  const textHits = TEXT_CODE_PATTERNS.filter((p) => p.regex.test(code)).map((p) => p.label);
  checks.push({
    id: 'zero_text',
    label: 'Zero Text / Watermarks',
    status: textHits.length === 0 ? 'pass' : 'fail',
    detail: textHits.length === 0 ? 'No baked-in text or watermarks detected.' : `Microstock text detected: ${textHits.join(', ')}`,
  });

  const nondetHits = NONDETERMINISTIC_PATTERNS.filter((p) => p.regex.test(code)).map((p) => p.label);
  checks.push({
    id: 'determinism',
    label: 'Deterministic Seeded Math',
    status: nondetHits.length === 0 ? 'pass' : 'fail',
    detail:
      nondetHits.length === 0
        ? 'Uses deterministic math (seededRandom / frame.phase) only.'
        : `Non-deterministic APIs found (${nondetHits.join(', ')}). Replace with vmVideo.math.seededRandom(seed).`,
  });

  if (scene.engine === '2d-canvas') {
    const fixedSmallCanvasMatches = [...code.matchAll(/\.width\s*=\s*(\d{2,4})\s*;\s*[^;\n]{0,80}\.height\s*=\s*(\d{2,4})/g)]
      .filter((m) => {
        const w = Number(m[1]);
        const h = Number(m[2]);
        return w > 0 && h > 0 && Math.max(w, h) <= 1024;
      });
    const usesFullStretchDraw = /\bdrawImage\s*\([^)]*,\s*0\s*,\s*0\s*,\s*(?:width|W|ctx\.width)\s*,\s*(?:height|H|ctx\.height)/.test(code);
    const hasUpscaleRisk = fixedSmallCanvasMatches.length > 0 && usesFullStretchDraw;
    checks.push({
      id: 'native_resolution_purity',
      label: 'Native Resolution Purity (Zero Upscale)',
      status: hasUpscaleRisk ? 'warn' : 'pass',
      detail: hasUpscaleRisk
        ? `Small fixed offscreen canvas (${fixedSmallCanvasMatches[0][1]}×${fixedSmallCanvasMatches[0][2]}) appears stretched to full ${settings.width}×${settings.height} via drawImage — this causes softness/blur on 5K–10K exports. Draw natively at target (width, height) or tile seamlessly.`
        : `No small offscreen canvas full-frame upscale detected for ${settings.width}×${settings.height}.`,
    });
    if (hasUpscaleRisk) {
      framingIssues.push(`Offscreen canvas ${fixedSmallCanvasMatches[0][1]}×${fixedSmallCanvasMatches[0][2]} stretched to full export size.`);
    }
  }

  // Warn if opaque JPG titles resemble DSLR natural-material photos (high Adobe/Shutterstock rejection risk)
  if (settings.format === 'jpg' && settings.backgroundMode !== 'transparent') {
    const titleSample = `${scene.title} ${scene.description ?? ''}`;
    const photoBaitRegex = /\b(35mm|dslr|photograph|calacatta|marble\s+slab|terrazzo|travertine|plaster\s+wall|real\s+stone)\b/i;
    const match = titleSample.match(photoBaitRegex);
    if (match) {
      checks.push({
        id: 'photo_bait_check',
        label: 'Illustration Positioning (No Fake-Photo Bait)',
        status: 'warn',
        detail: `Title/description contains photographic term "${match[0]}". VectorMotion exports must be positioned and submitted as Illustrations/Graphic Resources (avoid faking camera photos on Adobe Stock / Shutterstock).`,
      });
    }
  }

  let backgroundPurityOk: boolean | null = null;
  const isTransitionMatte =
    settings.backgroundMode === 'black' &&
    /\bvmVideo\.transitions\b|\bdrawLumaWipe2D\b|\bcreateTransitionShutter3D\b|\bdrawPaintStrokeOrSplatter\b/.test(code);

  if (liveMetrics) {
    // 1. Visibility check (allow crisp thin HUDs/lines on pure black)
    const isEmptyBlack =
      settings.backgroundMode === 'black' &&
      liveMetrics.avgLuminance < 0.35 &&
      (liveMetrics.brightPixelRatio ?? 0) < 0.001;
    if (liveMetrics.visibleSubjectRatio < 0.005 || isEmptyBlack) {
      checks.push({
        id: 'subject_visibility',
        label: 'Visible Content & Density',
        status: 'fail',
        detail: `Rendered frame looks empty (visible pixels ${(liveMetrics.visibleSubjectRatio * 100).toFixed(1)}%, avg luma ${liveMetrics.avgLuminance.toFixed(1)}).`,
      });
      framingIssues.push('Rendered image appears empty or invisible.');
    } else {
      checks.push({
        id: 'subject_visibility',
        label: 'Visible Content & Density',
        status: 'pass',
        detail: `Healthy subject presence (${(liveMetrics.visibleSubjectRatio * 100).toFixed(1)}% non-empty, avg luma ${liveMetrics.avgLuminance.toFixed(1)}/255).`,
      });
    }

    // 2. Background purity check
    if (settings.backgroundMode === 'transparent') {
      const ok = liveMetrics.transparentCornerAlphaZeroRatio >= 0.85;
      backgroundPurityOk = ok;
      checks.push({
        id: 'background_purity',
        label: 'Transparent Alpha Edge Purity',
        status: ok ? 'pass' : 'fail',
        detail: ok
          ? `Outer frame edges cleanly transparent (${(liveMetrics.transparentCornerAlphaZeroRatio * 100).toFixed(1)}% alpha === 0).`
          : `Transparent PNG edges are opaque or clipped (${(liveMetrics.transparentCornerAlphaZeroRatio * 100).toFixed(1)}% alpha===0). Ensure background uses clearRect / alpha:0 and subject stays padded inside borders.`,
      });
      if (!ok) framingIssues.push('Outer edge pixels are not alpha === 0 in transparent mode.');
    } else if (settings.backgroundMode === 'black') {
      const ok = isTransitionMatte || liveMetrics.pureBlackEdgeRatio >= 0.85;
      backgroundPurityOk = ok;
      checks.push({
        id: 'background_purity',
        label: isTransitionMatte ? 'Luma Matte (#000000 -> #FFFFFF)' : 'Pure Black (#000000) Overlay Edge',
        status: ok ? 'pass' : 'warn',
        detail: isTransitionMatte
          ? `Transition matte frame detected (border black ${(liveMetrics.pureBlackEdgeRatio * 100).toFixed(1)}%).`
          : ok
            ? `Pure black Screen/Add overlay borders (${(liveMetrics.pureBlackEdgeRatio * 100).toFixed(1)}% #000000).`
            : `Edges show gray/tint leakage (${(liveMetrics.pureBlackEdgeRatio * 100).toFixed(1)}% pure black). Keep edges near #000000 so overlays blend seamlessly.`,
      });
    } else {
      backgroundPurityOk = true;
      checks.push({ id: 'background_purity', label: 'Studio Backdrop Check', status: 'pass', detail: 'Full studio composition rendered cleanly.' });
    }

    // 3. Regional 4x4 Glare & Highlight Clipping Check
    if (isTransitionMatte) {
      checks.push({
        id: 'glare_balance',
        label: 'Regional 4×4 Glare Balance',
        status: 'pass',
        detail: 'Skipped glare cap for intentional #FFFFFF luma-matte wipe frame.',
      });
    } else {
      const blowoutPct = liveMetrics.clippedWhiteRatio * 100;
      const tileBlowoutPct = liveMetrics.maxTileBlowoutRatio * 100;
      const glareFail = blowoutPct > 12 || tileBlowoutPct > 35;
      const glareWarn = !glareFail && (blowoutPct > 6 || tileBlowoutPct > 18);
      checks.push({
        id: 'glare_balance',
        label: 'Regional 4×4 Glare Balance',
        status: glareFail ? 'fail' : glareWarn ? 'warn' : 'pass',
        detail: glareFail
          ? `Clipped highlight blowout ${blowoutPct.toFixed(1)}% overall (peak ${tileBlowoutPct.toFixed(1)}% in ${liveMetrics.worstGlareTile || 'tile'}). Reduce bloom/emissive/light intensity.`
          : glareWarn
            ? `Mild hotspot in ${liveMetrics.worstGlareTile || 'tile'} (${tileBlowoutPct.toFixed(1)}%). Consider lowering key intensity.`
            : `Clean dynamic range (overall blowout ${blowoutPct.toFixed(1)}%, max 4×4 tile ${tileBlowoutPct.toFixed(1)}%).`,
      });
      if (glareFail) framingIssues.push(`Localized glare hotspot in ${liveMetrics.worstGlareTile || 'frame'}.`);
    }
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  const status: ImageAuditState['status'] = fails > 0 ? 'fail' : warns > 0 ? 'warn' : 'pass';
  const summary =
    fails > 0
      ? `${fails} blocking issue(s) found — fix before finalizing.`
      : warns > 0
        ? `Passed with ${warns} warning(s).`
        : liveMetrics
          ? `PASS: All ${checks.filter((c) => c.status === 'pass').length} commercial stock image checks passed.`
          : `Code audit passed (${checks.filter((c) => c.status === 'pass').length} checks). Run Capture Preview for pixel & alpha audit.`;

  return { status, checkedAt, summary, backgroundPurityOk, framingIssues, checks };
}
