import type { DeliverableAuditCheck } from './ffmpegBuilder.js';
import type {
  VideoAuditCheckItem,
  VideoAuditState,
  VideoBackgroundMode,
  VideoEngineMode,
  VideoLoopMode,
} from './sessionState.js';

export interface PixelFrameSample {
  frameIndex: number;
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface LoopAuditResult {
  check: VideoAuditCheckItem;
  loopDeltaMae: number | null;
}

export interface PurityAndFramingAuditResult {
  checks: VideoAuditCheckItem[];
  backgroundPurityOk: boolean;
  framingIssues: string[];
}

// =========================================================================
// Pillar 1: Scene Contract & Commercial Microstock Hygiene Audit
// =========================================================================

export function auditSceneSource(
  code: string,
  engine: VideoEngineMode
): VideoAuditCheckItem[] {
  const checks: VideoAuditCheckItem[] = [];
  const trimmed = code.trim();

  // 1a. Contract export check
  const hasCreateScene = /\bcreateScene\b/.test(trimmed);
  const hasEngineHook =
    engine === '2d-canvas' ? /\brenderFrame\b/.test(trimmed) : /\bupdate\b/.test(trimmed);
  checks.push({
    id: 'contract_export',
    label: 'Scene Module Contract',
    status: hasCreateScene && hasEngineHook ? 'pass' : 'fail',
    detail:
      hasCreateScene && hasEngineHook
        ? `Valid ${engine} createScene module`
        : `Missing ${!hasCreateScene ? 'createScene' : engine === '2d-canvas' ? 'renderFrame' : 'update'} hook`,
  });

  // 1b. Disposal hygiene check
  const hasDispose = /\bdispose\s*\(/.test(trimmed) || /\btracker\.track\s*\(/.test(trimmed);
  checks.push({
    id: 'resource_disposal',
    label: 'GPU Resource Disposal',
    status: hasDispose ? 'pass' : 'warn',
    detail: hasDispose
      ? 'Uses dispose() or SDK ResourceTracker'
      : 'No dispose() or tracker.track() detected — add cleanup to prevent VRAM leaks',
  });

  // 1c. Zero external network calls / zero external asset URLs
  const hasNetwork =
    /\bfetch\s*\(|\bXMLHttpRequest\b|https?:\/\/[a-zA-Z0-9.-]+/.test(trimmed);
  checks.push({
    id: 'zero_network',
    label: '100% Procedural / Zero External URLs',
    status: hasNetwork ? 'fail' : 'pass',
    detail: hasNetwork
      ? 'Detected external URL or network API call (must be 100% local procedural)'
      : 'Zero network calls or external assets',
  });

  // 1d. Strict zero unintended text / letters / watermarks
  const hasTextApi =
    /\bfillText\s*\(|\bstrokeText\s*\(|\bTextGeometry\b|\bFontLoader\b/.test(trimmed);
  checks.push({
    id: 'zero_text',
    label: 'Zero Text / Watermarks',
    status: hasTextApi ? 'fail' : 'pass',
    detail: hasTextApi
      ? 'Detected text rendering API (fillText/strokeText/TextGeometry) — microstock clips must be typography-free'
      : 'Zero text or watermark rendering APIs',
  });

  // 1e. Determinism check (no Math.random / Date.now inside procedural code)
  const hasNondeterminism = /\bMath\.random\s*\(|\bDate\.now\s*\(|\bperformance\.now\s*\(/.test(
    trimmed
  );
  checks.push({
    id: 'determinism',
    label: 'Deterministic Frame Math',
    status: hasNondeterminism ? 'warn' : 'pass',
    detail: hasNondeterminism
      ? 'Uses Math.random() or Date.now() — prefer vmVideo.math.seededRandom() & frame.t/phase'
      : 'Pure deterministic frame-indexed math',
  });

  return checks;
}

// =========================================================================
// Pillar 2: Seamless Loop Continuity Audit (MAE pixel-delta t=0 vs t=1.0)
// =========================================================================

export function computeRgbaMae(bufA: Uint8Array, bufB: Uint8Array): number {
  const len = Math.min(bufA.length, bufB.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(bufA[i] - bufB[i]);
  }
  return sum / len;
}

export function auditLoopContinuity(params: {
  loopMode: VideoLoopMode;
  frameStart: PixelFrameSample | null;
  frameLoopEnd: PixelFrameSample | null;
  framePenultimate?: PixelFrameSample | null;
  frameMidStepA?: PixelFrameSample | null;
  frameMidStepB?: PixelFrameSample | null;
}): LoopAuditResult {
  if (params.loopMode !== 'seamless') {
    return {
      loopDeltaMae: null,
      check: {
        id: 'loop_continuity',
        label: 'Seamless Loop Seam',
        status: 'skip',
        detail: 'Skipped (timing mode is One-Shot 3-Act)',
      },
    };
  }

  if (!params.frameStart || !params.frameLoopEnd) {
    return {
      loopDeltaMae: null,
      check: {
        id: 'loop_continuity',
        label: 'Seamless Loop Seam',
        status: 'warn',
        detail: 'Loop frames not captured — run pixel audit with headless renderer active',
      },
    };
  }

  const mae = computeRgbaMae(params.frameStart.rgba, params.frameLoopEnd.rgba);
  let wrapNote = '';
  let wrapJumpFail = false;

  if (params.framePenultimate && params.frameMidStepA && params.frameMidStepB) {
    const wrapStepMae = computeRgbaMae(params.framePenultimate.rgba, params.frameStart.rgba);
    const midStepMae = Math.max(
      0.25,
      computeRgbaMae(params.frameMidStepA.rgba, params.frameMidStepB.rgba)
    );
    const ratio = wrapStepMae / midStepMae;
    wrapNote = ` · wrap/mid ratio ${ratio.toFixed(2)}×`;
    if (wrapStepMae > 10 && ratio > 4.5) {
      wrapJumpFail = true;
    }
  }

  const status: VideoAuditCheckItem['status'] =
    mae <= 2.5 && !wrapJumpFail ? 'pass' : mae <= 6.0 && !wrapJumpFail ? 'warn' : 'fail';

  return {
    loopDeltaMae: Number(mae.toFixed(3)),
    check: {
      id: 'loop_continuity',
      label: 'Seamless Loop Continuity',
      status,
      detail: `t=0 vs t=1.0 MAE=${mae.toFixed(2)}/255${wrapNote}`,
    },
  };
}

// =========================================================================
// Pillar 3: Framing, Exposure & Background Purity Audit
// =========================================================================

export function auditFramePurityAndFraming(params: {
  frames: PixelFrameSample[];
  backgroundMode: VideoBackgroundMode;
}): PurityAndFramingAuditResult {
  const { frames, backgroundMode } = params;
  const checks: VideoAuditCheckItem[] = [];
  const framingIssues: string[] = [];

  if (frames.length === 0) {
    return {
      checks: [
        {
          id: 'background_purity',
          label: 'Background Purity',
          status: 'warn',
          detail: 'No rendered frames sampled yet',
        },
      ],
      backgroundPurityOk: true,
      framingIssues,
    };
  }

  // Use the middle frame for exposure/subject presence and check perimeter across all sampled frames
  let minBorderZeroAlphaRatio = 1;
  let maxSubjectAlphaRatio = 0;
  let minPureGreenBorderRatio = 1;
  let maxGreenBleedRatio = 0;
  let minPureBlackBorderRatio = 1;
  let avgLumaTotal = 0;
  let clippedWhiteRatioMax = 0;
  let subjectBorderTouchRatioMax = 0;

  for (const frame of frames) {
    const { width, height, rgba } = frame;
    const totalPixels = Math.max(1, width * height);
    const borderMarginX = Math.max(2, Math.floor(width * 0.02));
    const borderMarginY = Math.max(2, Math.floor(height * 0.02));

    let borderCount = 0;
    let borderZeroAlpha = 0;
    let subjectVisible = 0;
    let borderPureGreen = 0;
    let borderGreenBleed = 0;
    let borderPureBlack = 0;
    let borderSubjectTouch = 0;
    let lumaSum = 0;
    let clippedWhite = 0;

    for (let y = 0; y < height; y++) {
      const isBorderY = y < borderMarginY || y >= height - borderMarginY;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        const a = rgba[idx + 3];

        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumaSum += luma;
        if (r >= 252 && g >= 252 && b >= 252 && a > 200) clippedWhite++;
        if (a > 16) subjectVisible++;

        const isBorder = isBorderY || x < borderMarginX || x >= width - borderMarginX;
        if (isBorder) {
          borderCount++;
          if (a === 0) borderZeroAlpha++;
          if (a > 16) borderSubjectTouch++;

          const isPureGreen = r <= 8 && g >= 247 && b <= 8;
          if (isPureGreen) {
            borderPureGreen++;
          } else if (g > 180 && (r > 12 || b > 12 || g < 247)) {
            // Bloom/glow halo bleeding onto chroma green background
            borderGreenBleed++;
          }

          if (r <= 8 && g <= 8 && b <= 8) {
            borderPureBlack++;
          }
        }
      }
    }

    const safeBorder = Math.max(1, borderCount);
    minBorderZeroAlphaRatio = Math.min(minBorderZeroAlphaRatio, borderZeroAlpha / safeBorder);
    maxSubjectAlphaRatio = Math.max(maxSubjectAlphaRatio, subjectVisible / totalPixels);
    minPureGreenBorderRatio = Math.min(minPureGreenBorderRatio, borderPureGreen / safeBorder);
    maxGreenBleedRatio = Math.max(maxGreenBleedRatio, borderGreenBleed / safeBorder);
    minPureBlackBorderRatio = Math.min(minPureBlackBorderRatio, borderPureBlack / safeBorder);
    avgLumaTotal += lumaSum / totalPixels;
    clippedWhiteRatioMax = Math.max(clippedWhiteRatioMax, clippedWhite / totalPixels);
    subjectBorderTouchRatioMax = Math.max(
      subjectBorderTouchRatioMax,
      borderSubjectTouch / safeBorder
    );
  }

  const avgLuma = avgLumaTotal / frames.length;
  let backgroundPurityOk = true;

  if (backgroundMode === 'transparent') {
    const alphaPass = minBorderZeroAlphaRatio >= 0.85 && maxSubjectAlphaRatio >= 0.005;
    backgroundPurityOk = alphaPass;
    checks.push({
      id: 'transparent_alpha',
      label: 'Transparent Alpha (alpha === 0)',
      status: alphaPass ? 'pass' : 'fail',
      detail: alphaPass
        ? `Border alpha===0: ${(minBorderZeroAlphaRatio * 100).toFixed(1)}% · Subject coverage: ${(maxSubjectAlphaRatio * 100).toFixed(1)}%`
        : minBorderZeroAlphaRatio < 0.85
          ? `Opaque background detected! Border alpha===0 is only ${(minBorderZeroAlphaRatio * 100).toFixed(1)}% (disable opaque post-passes/backdrops)`
          : 'No visible subject pixels detected in transparent frame',
    });
  } else if (backgroundMode === 'greenscreen') {
    const greenPass = minPureGreenBorderRatio >= 0.80 && maxGreenBleedRatio <= 0.05;
    backgroundPurityOk = greenPass;
    checks.push({
      id: 'greenscreen_purity',
      label: 'Chroma Green (#00FF00) Purity',
      status: greenPass ? 'pass' : 'fail',
      detail: greenPass
        ? `Pure #00FF00 border: ${(minPureGreenBorderRatio * 100).toFixed(1)}% · Bloom bleed: ${(maxGreenBleedRatio * 100).toFixed(2)}%`
        : `Greenscreen contamination detected (pure #00FF00: ${(minPureGreenBorderRatio * 100).toFixed(1)}%, bloom bleed: ${(maxGreenBleedRatio * 100).toFixed(1)}%)`,
    });
  } else if (backgroundMode === 'black') {
    const blackPass = minPureBlackBorderRatio >= 0.75;
    backgroundPurityOk = blackPass;
    checks.push({
      id: 'black_purity',
      label: 'Pure Black (#000000) Floor',
      status: blackPass ? 'pass' : 'warn',
      detail: blackPass
        ? `Pure #000000 border: ${(minPureBlackBorderRatio * 100).toFixed(1)}% (Screen/Add ready)`
        : `Border black purity ${(minPureBlackBorderRatio * 100).toFixed(1)}% — lower ambient glow near frame edges`,
    });
  } else {
    checks.push({
      id: 'studio_background',
      label: 'Studio Backdrop Exposure',
      status: avgLuma >= 3 && clippedWhiteRatioMax <= 0.65 ? 'pass' : 'fail',
      detail: `Avg luma ${avgLuma.toFixed(1)}/255 · Clipped white ${(clippedWhiteRatioMax * 100).toFixed(1)}%`,
    });
  }

  // Framing & Exposure check
  if (avgLuma < 2.5 && backgroundMode !== 'transparent') {
    framingIssues.push('Frame appears completely dark/blackout (avg luma < 2.5).');
  }
  if (clippedWhiteRatioMax > 0.65) {
    framingIssues.push(
      `Blown-out overexposure detected (${(clippedWhiteRatioMax * 100).toFixed(1)}% clipped white pixels).`
    );
  }
  if (backgroundMode === 'transparent' && subjectBorderTouchRatioMax > 0.45) {
    framingIssues.push(
      `Transparent subject clips outer 2% border (${(subjectBorderTouchRatioMax * 100).toFixed(1)}% edge contact).`
    );
  }

  checks.push({
    id: 'framing_exposure',
    label: 'Framing & Exposure',
    status: framingIssues.length === 0 ? 'pass' : 'warn',
    detail:
      framingIssues.length === 0
        ? `Balanced framing & exposure (luma ${avgLuma.toFixed(1)}/255)`
        : framingIssues.join(' '),
  });

  return { checks, backgroundPurityOk, framingIssues };
}

export function combineVideoAuditReport(params: {
  sourceChecks: VideoAuditCheckItem[];
  loopResult?: LoopAuditResult;
  purityResult?: PurityAndFramingAuditResult;
  deliverableChecks?: DeliverableAuditCheck[];
}): VideoAuditState {
  const checks: VideoAuditCheckItem[] = [...params.sourceChecks];
  if (params.loopResult) checks.push(params.loopResult.check);
  if (params.purityResult) checks.push(...params.purityResult.checks);
  if (params.deliverableChecks) checks.push(...params.deliverableChecks);

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const status: VideoAuditState['status'] = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';

  const failLabels = checks.filter((c) => c.status === 'fail').map((c) => c.label);
  const warnLabels = checks.filter((c) => c.status === 'warn').map((c) => c.label);

  const summary = hasFail
    ? `Failed: ${failLabels.join(', ')}`
    : hasWarn
      ? `Passed with warnings: ${warnLabels.join(', ')}`
      : `All ${checks.filter((c) => c.status === 'pass').length} commercial video checks passed.`;

  return {
    status,
    checkedAt: new Date().toISOString(),
    summary,
    loopDeltaMae: params.loopResult?.loopDeltaMae ?? null,
    backgroundPurityOk: params.purityResult?.backgroundPurityOk ?? null,
    framingIssues: params.purityResult?.framingIssues ?? [],
    checks,
  };
}
