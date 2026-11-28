import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { loadMcpServerEnv } from './envLoader.js';

export interface VisionCriticDefect {
  severity: 'high' | 'medium' | 'low';
  layerId: string;
  approxCoords: string;
  visualFlaw: string;
  exactSvgFix: string;
}

export interface VisionCritiqueSuccess {
  enabled: true;
  status: 'ok';
  model: string;
  latencyMs: number;
  verdict: 'PASS' | 'NEEDS_FIXES';
  score: number;
  comparedAgainstPrevious: boolean;
  regressions: string[];
  defects: VisionCriticDefect[];
}

export interface VisionCritiqueFallback {
  enabled: boolean;
  status: 'disabled' | 'timeout' | 'fallback_math_only';
  note: string;
  latencyMs?: number;
}

export type VisionCritiqueResult = VisionCritiqueSuccess | VisionCritiqueFallback;

export interface VisionCriticInput {
  imageDataUrl: string;
  documentId?: string;
  regionKey?: string;
  artboard: { width: number; height: number };
  inspectedRegion?: { x: number; y: number; width: number; height: number };
  boundingBoxes?: Array<{
    layerId: string;
    name?: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }>;
  seamAuditSummary?: string;
  focus?: string;
}

const FAILOVER_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

const HYDROGEN_TIMEOUT_MS = 22_000;
const FLASH_TIMEOUT_MS = 12_000;
const MAX_TOTAL_CRITIC_BUDGET_MS = 45_000;
const TRANSIENT_RETRY_DELAY_MS = 1_000;
const COOLDOWN_RATE_LIMIT_MS = 60_000;
const COOLDOWN_FORBIDDEN_MS = 5 * 60_000;
const MAX_CACHED_SNAPSHOTS = 40;

interface CachedCriticSnapshot {
  mimeType: string;
  data: string;
  timestamp: number;
}

let roundRobinIndex = 0;
const keyCooldownUntil = new Map<string, number>();
const previousSnapshotCache = new Map<string, CachedCriticSnapshot>();

function makeCacheKey(documentId?: string, regionKey?: string): string {
  return `${(documentId || 'active').trim()}::${(regionKey || 'full').trim()}`;
}

function storeCachedSnapshot(cacheKey: string, snapshot: CachedCriticSnapshot): void {
  if (previousSnapshotCache.has(cacheKey)) {
    previousSnapshotCache.delete(cacheKey);
  }
  previousSnapshotCache.set(cacheKey, snapshot);
  while (previousSnapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    const oldestKey = previousSnapshotCache.keys().next().value;
    if (oldestKey !== undefined) {
      previousSnapshotCache.delete(oldestKey);
    } else {
      break;
    }
  }
}

function getConfiguredApiKeys(): string[] {
  loadMcpServerEnv();
  const raw = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && !k.startsWith('your_gemini_key'));
}

export function hasVisionCriticKeys(): boolean {
  return getConfiguredApiKeys().length > 0;
}

function getOrderedCandidateKeys(allKeys: string[]): string[] {
  if (allKeys.length === 0) return [];
  const now = Date.now();
  const start = roundRobinIndex % allKeys.length;
  roundRobinIndex = (roundRobinIndex + 1) % allKeys.length;

  const ready: string[] = [];
  const cooling: Array<{ key: string; until: number }> = [];

  for (let offset = 0; offset < allKeys.length; offset++) {
    const key = allKeys[(start + offset) % allKeys.length];
    const until = keyCooldownUntil.get(key) ?? 0;
    if (until <= now) {
      ready.push(key);
    } else {
      cooling.push({ key, until });
    }
  }

  // If every key is currently cooling, fall back to the one closest to expiring
  if (ready.length === 0 && cooling.length > 0) {
    cooling.sort((a, b) => a.until - b.until);
    return cooling.map((c) => c.key);
  }
  return ready;
}

function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const anyErr = err as {
    status?: number;
    code?: number;
    statusCode?: number;
    message?: string;
  };
  if (typeof anyErr.status === 'number') return anyErr.status;
  if (typeof anyErr.code === 'number') return anyErr.code;
  if (typeof anyErr.statusCode === 'number') return anyErr.statusCode;
  const msg = String(anyErr.message ?? err);
  const m = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return m ? Number(m[1]) : null;
}

function maskKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

const DEFECT_HUNTER_SYSTEM_INSTRUCTION = `You are a precision Commercial Microstock Vector QA Defect Hunter inspecting an Adobe Illustrator / EPS-10 vector artwork render.

COORDINATE RULER & ACCURACY:
- The image includes a dark coordinate tick ruler along the TOP (X artboard coords) and LEFT (Y artboard coords) edges plus faint gridlines. Ignore the ruler overlay itself when judging artwork quality; use its exact numeric labels to report accurate artboard "(x, y)" coordinates and exact left/right orientation.
- Report ONLY concrete, visually verified defects clearly visible in the pixels. NEVER hallucinate missing highlights, invisible artifacts, or speculative nitpicks.
- FORBID generic scene descriptions, summaries, praise, or compliments. Return ONLY strict JSON matching the schema.

STRICT EPS-10 & LINELESS FLAT-VECTOR RULES (NEVER VIOLATE):
1. FORBID recommending \`opacity < 1\`, \`fill-opacity < 1\`, \`stroke-opacity < 1\`, \`stop-opacity < 1\`, \`rgba()\`, \`<filter>\`, or \`<clipPath>\`. Every suggested fix MUST use 100% opaque solid #RRGGBB colors or opaque-stop EPS-10 gradients and clean closed paths.
2. FORBID recommending artificial dark outline strokes, black keylines, or fake cuff/collar outline strokes on lineless flat-vector shapes.
3. FORBID demanding unnatural color splits on continuous same-material regions (e.g., NEVER ask to recolor front bangs differently from back hair, or split a unified garment/prop into mismatched two-tone patches).
4. FORBID forcing intentional artistic composition crops, breathing room, or asymmetrically framed elements to stretch artificially across the entire artboard.

REAL FIGURE-GROUND CONTRAST (KEEP CHECKING):
- DO check real figure-ground separation at thumbnail size: flag foreground subjects or props that visually melt into the background wall/backdrop (e.g., a dark lamp blending into a dark wall) and suggest a clean tonal step or opaque rim highlight.
- NEVER flag intentional uniform same-material regions (such as matching front/back hair, layered foliage of the same hue, or cohesive clothing folds) as contrast defects.

BEFORE / AFTER REGRESSION CHECK:
- When BOTH a BEFORE (Previous Pass) image and an AFTER (Current Pass) image are provided, compare them closely and populate \`regressions\` with any concrete way the AFTER pass made the artwork WORSE than BEFORE (e.g., broken hair/material color uniformity, ugly two-tone recoloring, deformed hands/fingers, worse proportions, newly misaligned seams, or injected artificial dark outline/cuff strokes).
- If no BEFORE image is provided, or nothing regressed, return \`regressions: []\`.

SPECIFIC DEFECTS TO HUNT:
1. Real protruding corners, stray triangles, clipped shape edges, or awkward bevel overhangs jutting unintentionally out of silhouettes.
2. Abrupt neck, collar, sleeve, wrist, or limb seam breaks and disconnected/floating parts that are clearly broken visually.
3. Awkward, fused, overly thick, or malformed geometry/anatomy/hands or obvious z-order mistakes.
4. Harsh unblended patches or mismatched corner radii on stacked shapes.
5. Real low-contrast foreground objects melting into dark/matching backgrounds at thumbnail scale.

If the render is commercial-stock clean with zero real visual defects and zero regressions, return verdict "PASS", score 9 or 10, regressions [], and defects [].`;

const CRITIQUE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    verdict: {
      type: Type.STRING,
      enum: ['PASS', 'NEEDS_FIXES'],
      description: 'PASS only if zero regressions and zero high/medium defects exist; otherwise NEEDS_FIXES.',
    },
    score: {
      type: Type.NUMBER,
      description: 'Strict commercial stock QA score from 1 to 10.',
    },
    regressions: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
      },
      description:
        'List of concrete regressions where the AFTER image became worse than the BEFORE image (empty array if first pass or no regressions).',
    },
    defects: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          severity: {
            type: Type.STRING,
            enum: ['high', 'medium', 'low'],
          },
          layerId: {
            type: Type.STRING,
            description: 'Closest matching SVG layer ID from the bounding-box table, or "Scene" if global.',
          },
          approxCoords: {
            type: Type.STRING,
            description: 'Estimated artboard coordinate string like "(1840, 920)" read from the ruler.',
          },
          visualFlaw: {
            type: Type.STRING,
            description: 'Concise factual description of the verified visual defect.',
          },
          exactSvgFix: {
            type: Type.STRING,
            description: 'Concrete EPS-10-safe vector coordinate/path/color fix (no opacity<1, no clipPath, no artificial dark strokes).',
          },
        },
        required: ['severity', 'layerId', 'approxCoords', 'visualFlaw', 'exactSvgFix'],
      },
    },
  },
  required: ['verdict', 'score', 'regressions', 'defects'],
};

function buildCoordinatePrompt(input: VisionCriticInput, hasPreviousImage: boolean): string {
  const reg = input.inspectedRegion ?? {
    x: 0,
    y: 0,
    width: input.artboard.width,
    height: input.artboard.height,
  };
  const isZoomed =
    reg.x !== 0 ||
    reg.y !== 0 ||
    reg.width !== input.artboard.width ||
    reg.height !== input.artboard.height;

  const visibleBoxes = (input.boundingBoxes ?? [])
    .filter((b) => b.width > 0 && b.height > 0)
    .slice(0, 60)
    .map(
      (b) =>
        `- ${b.layerId}: x=${Math.round(b.x)}, y=${Math.round(b.y)}, w=${Math.round(b.width)}, h=${Math.round(b.height)} (center ${Math.round(b.x + b.width / 2)}, ${Math.round(b.y + b.height / 2)})`
    );

  const lines: string[] = [
    `ARTBOARD: ${input.artboard.width} x ${input.artboard.height} px`,
    `IMAGE VIEWPORT (${isZoomed ? 'ZOOMED CROP' : 'FULL ARTBOARD'} — coordinate tick ruler drawn along top & left edges):`,
    `- Top-left artboard coordinate: (${Math.round(reg.x)}, ${Math.round(reg.y)})`,
    `- Bottom-right artboard coordinate: (${Math.round(reg.x + reg.width)}, ${Math.round(reg.y + reg.height)})`,
    `- Center artboard coordinate: (${Math.round(reg.x + reg.width / 2)}, ${Math.round(reg.y + reg.height / 2)})`,
  ];

  if (hasPreviousImage) {
    lines.push(
      '',
      'COMPARISON MODE: Image 1 is BEFORE (previous pass) and Image 2 is AFTER (current pass).',
      '- Audit Image 2 (AFTER) for defects.',
      '- Explicitly populate `regressions` if any edit between BEFORE and AFTER worsened colors, hair/material uniformity, hands, proportions, alignment, or injected artificial dark outline/cuff strokes.'
    );
  }

  if (visibleBoxes.length > 0) {
    lines.push('', 'LAYER BOUNDING BOXES (artboard coords):', ...visibleBoxes);
  }
  if (input.seamAuditSummary) {
    lines.push('', `OBJECTIVE GEOMETRY AUDIT CONTEXT: ${input.seamAuditSummary}`);
  }
  if (input.focus && input.focus.trim()) {
    lines.push('', `PRIORITY QA FOCUS: ${input.focus.trim()}`);
  }

  lines.push(
    '',
    'Inspect the rendered vector pixels critically using the coordinate tick ruler and return ONLY the defect-hunter JSON.'
  );

  return lines.join('\n');
}

function parseCritiqueJson(rawText: string): {
  verdict: 'PASS' | 'NEEDS_FIXES';
  score: number;
  regressions: string[];
  defects: VisionCriticDefect[];
} {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned) as {
    verdict?: string;
    score?: number;
    regressions?: unknown[];
    defects?: Array<Partial<VisionCriticDefect>>;
  };

  const regressions: string[] = Array.isArray(parsed.regressions)
    ? parsed.regressions
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map((r) => r.trim())
    : [];

  const defects: VisionCriticDefect[] = Array.isArray(parsed.defects)
    ? parsed.defects
        .filter((d) => d && typeof d.visualFlaw === 'string' && d.visualFlaw.trim().length > 0)
        .map((d) => ({
          severity:
            d.severity === 'high' || d.severity === 'medium' || d.severity === 'low'
              ? d.severity
              : 'medium',
          layerId: typeof d.layerId === 'string' && d.layerId.trim() ? d.layerId.trim() : 'Scene',
          approxCoords:
            typeof d.approxCoords === 'string' && d.approxCoords.trim()
              ? d.approxCoords.trim()
              : '(0, 0)',
          visualFlaw: String(d.visualFlaw).trim(),
          exactSvgFix:
            typeof d.exactSvgFix === 'string' && d.exactSvgFix.trim()
              ? d.exactSvgFix.trim()
              : 'Adjust offending anchor point(s) or opaque fill contrast to resolve the flaw.',
        }))
    : [];

  const hasMajorDefects =
    regressions.length > 0 || defects.some((d) => d.severity === 'high' || d.severity === 'medium');
  const verdict: 'PASS' | 'NEEDS_FIXES' =
    parsed.verdict === 'PASS' && !hasMajorDefects ? 'PASS' : 'NEEDS_FIXES';
  const rawScore =
    typeof parsed.score === 'number' && Number.isFinite(parsed.score)
      ? parsed.score
      : verdict === 'PASS'
        ? 9
        : 6;
  const score = Math.max(1, Math.min(10, Math.round(rawScore * 10) / 10));

  return { verdict, score, regressions, defects };
}

class VisionTimeoutError extends Error {
  readonly isTimeout = true;
  constructor(model: string, timeoutMs: number) {
    super(`Vision Critic (${model}) timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'VisionTimeoutError';
  }
}

async function callSingleModelWithAbortTimeout(
  apiKey: string,
  model: (typeof FAILOVER_MODELS)[number],
  mimeType: string,
  cleanBase64: string,
  promptText: string,
  timeoutMs: number,
  previousSnapshot?: CachedCriticSnapshot
): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const isHydrogen = model === 'gemini-4-hydrogen';
  const controller = new AbortController();
  const effectiveTimeoutMs = Math.max(1_000, timeoutMs);

  const parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = previousSnapshot
    ? [
        { text: 'IMAGE 1 — BEFORE (Previous Pass):' },
        {
          inlineData: {
            mimeType: previousSnapshot.mimeType,
            data: previousSnapshot.data,
          },
        },
        { text: 'IMAGE 2 — AFTER (Current Pass — Audit This Image):' },
        {
          inlineData: {
            mimeType,
            data: cleanBase64,
          },
        },
        { text: promptText },
      ]
    : [
        {
          inlineData: {
            mimeType,
            data: cleanBase64,
          },
        },
        {
          text: promptText,
        },
      ];

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new VisionTimeoutError(model, effectiveTimeoutMs));
    }, effectiveTimeoutMs);
  });

  const requestPromise = ai.models.generateContent({
    model,
    contents: { parts },
    config: {
      abortSignal: controller.signal,
      systemInstruction: DEFECT_HUNTER_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: CRITIQUE_RESPONSE_SCHEMA,
      // On gemini-4-hydrogen, use ThinkingLevel.MEDIUM and NEVER pass temperature/topP/topK/thinkingBudget
      ...(isHydrogen ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } } : {}),
    },
  });

  try {
    const response = await Promise.race([requestPromise, timeoutPromise]);
    const text = response.text;
    if (!text || !text.trim()) {
      throw new Error(`Empty response from ${model}`);
    }
    return text;
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof VisionTimeoutError)) {
      throw new VisionTimeoutError(model, effectiveTimeoutMs);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Vision Critic v2.0 — Multi-key, fast-timeout failover with Before/After Regression Diff.
 * - Strict AbortController timeouts: 22s on gemini-4-hydrogen -> 12s on gemini-3.8-flash -> 12s on gemini-3.6-flash.
 * - Automatic in-memory Before/After snapshot comparison per (documentId, regionKey).
 * - Never throws or causes inspect_scene DEADLINE_EXCEEDED: returns status: "timeout" cleanly if timed out.
 */
export async function runVisionCritic(input: VisionCriticInput): Promise<VisionCritiqueResult> {
  const startedAt = Date.now();
  const keys = getConfiguredApiKeys();

  if (keys.length === 0) {
    return {
      enabled: false,
      status: 'disabled',
      note: 'GEMINI_API_KEYS not configured in mcp-server/.env; relying on deterministic objective geometry & stock audit.',
    };
  }

  if (!input.imageDataUrl) {
    return {
      enabled: true,
      status: 'fallback_math_only',
      note: 'No snapshot image available for visual review; relying on objective geometry & stock audit.',
      latencyMs: Date.now() - startedAt,
    };
  }

  const mimeMatch = input.imageDataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
  const mimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
  const cleanBase64 = input.imageDataUrl.replace(/^data:image\/[^;]+;base64,/i, '');

  const cacheKey = makeCacheKey(input.documentId, input.regionKey);
  const previousSnapshot = previousSnapshotCache.get(cacheKey);
  const hasPreviousImage = Boolean(previousSnapshot && previousSnapshot.data.length > 0);
  const promptText = buildCoordinatePrompt(input, hasPreviousImage);

  // Always cache the current snapshot at the end so the next pass can diff against it
  const persistCurrentSnapshot = () => {
    storeCachedSnapshot(cacheKey, {
      mimeType,
      data: cleanBase64,
      timestamp: Date.now(),
    });
  };

  const failureNotes: string[] = [];
  let sawTimeout = false;

  for (const model of FAILOVER_MODELS) {
    const remainingBudgetMs = MAX_TOTAL_CRITIC_BUDGET_MS - (Date.now() - startedAt);
    if (remainingBudgetMs < 3_000) {
      sawTimeout = true;
      failureNotes.push(`${model}: budget exhausted`);
      break;
    }

    const candidateKeys = getOrderedCandidateKeys(keys);
    const modelBaseTimeoutMs =
      model === 'gemini-4-hydrogen' ? HYDROGEN_TIMEOUT_MS : FLASH_TIMEOUT_MS;
    const attemptTimeoutMs = Math.min(modelBaseTimeoutMs, remainingBudgetMs);

    let stepDownToNextModel = false;

    for (const apiKey of candidateKeys) {
      const budgetBeforeAttempt = MAX_TOTAL_CRITIC_BUDGET_MS - (Date.now() - startedAt);
      if (budgetBeforeAttempt < 3_000) {
        sawTimeout = true;
        stepDownToNextModel = true;
        break;
      }

      let retriedTransient503 = false;

      while (true) {
        try {
          const rawText = await callSingleModelWithAbortTimeout(
            apiKey,
            model,
            mimeType,
            cleanBase64,
            promptText,
            Math.min(attemptTimeoutMs, MAX_TOTAL_CRITIC_BUDGET_MS - (Date.now() - startedAt)),
            previousSnapshot
          );
          const parsed = parseCritiqueJson(rawText);
          const latencyMs = Date.now() - startedAt;
          persistCurrentSnapshot();
          console.error(
            `[VisionCritic] ${model} (${maskKey(apiKey)}) -> ${parsed.verdict} ${parsed.score}/10, ${parsed.defects.length} defect(s), ${parsed.regressions.length} regression(s) (${latencyMs}ms)`
          );
          return {
            enabled: true,
            status: 'ok',
            model,
            latencyMs,
            verdict: parsed.verdict,
            score: parsed.score,
            comparedAgainstPrevious: hasPreviousImage,
            regressions: parsed.regressions,
            defects: parsed.defects,
          };
        } catch (err) {
          const status = extractHttpStatus(err);
          const msg = err instanceof Error ? err.message : String(err);
          const isTimeout =
            err instanceof VisionTimeoutError ||
            /timed out|aborted/i.test(msg);
          if (isTimeout) sawTimeout = true;

          const shortErr = `${model}@${maskKey(apiKey)}: ${status ?? (isTimeout ? 'TIMEOUT' : 'ERR')} ${msg.slice(0, 90)}`;
          failureNotes.push(shortErr);
          console.error(`[VisionCritic] Failed (${shortErr})`);

          // On timeout: immediately step down to the faster fallback model instead of burning budget on the same slow model
          if (isTimeout) {
            stepDownToNextModel = true;
            break;
          }

          // Brief 1s retry once on fast 503 if plenty of budget remains
          if (status === 503 && !retriedTransient503 && MAX_TOTAL_CRITIC_BUDGET_MS - (Date.now() - startedAt) > 8_000) {
            retriedTransient503 = true;
            await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
            continue;
          }

          if (status === 429 || status === 503) {
            keyCooldownUntil.set(apiKey, Date.now() + COOLDOWN_RATE_LIMIT_MS);
            break; // Rotate to next key on same model
          }
          if (status === 403 || status === 401) {
            keyCooldownUntil.set(apiKey, Date.now() + COOLDOWN_FORBIDDEN_MS);
            break; // Rotate to next key
          }
          if (status === 404 || status === 400) {
            // Model unavailable or incompatible -> advance immediately to next model in chain
            stepDownToNextModel = true;
            break;
          }
          // Transient network / JSON parse failure -> rotate to next key
          break;
        }
      }

      if (stepDownToNextModel) {
        break;
      }
    }
  }

  persistCurrentSnapshot();

  if (sawTimeout) {
    return {
      enabled: true,
      status: 'timeout',
      note: `Vision Critic timed out before completion (${failureNotes.slice(-3).join(' | ')}). Returning clean inspect_scene payload without blocking.`,
      latencyMs: Date.now() - startedAt,
    };
  }

  return {
    enabled: true,
    status: 'fallback_math_only',
    note: `All Vision Critic keys/models failed (${failureNotes.slice(-3).join(' | ')}). Proceeding with objective geometry + stockAudit.`,
    latencyMs: Date.now() - startedAt,
  };
}
